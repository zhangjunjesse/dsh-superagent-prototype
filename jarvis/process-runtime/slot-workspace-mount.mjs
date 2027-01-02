import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { assertCoordinateFields, collectWorkAssetScopes, normalizeAssetBranches, normalizeDefaultBranch,
  PROJECTS_MATTERS_SETTING_ID } from '../projects-matters.mjs';
import { ensureBareHub, gitRun, syncLocalRepo, syncRemoteRepo, RepoRegistry, WarmSlotPool, withFileLock,
  resolveCredentialToken, redactCredentialSecrets } from '../workspace-hub/index.mjs';
import { remoteRefKey } from '../workspace-hub/bare-hub.mjs';
import { deliveredCheckpoints, hasWorkspaceRevision, remoteGrantScope, restrictRemoteGrant } from '../workspace-hub/shared-task-store.mjs';
import { evaluateRepoPermission } from '../workspace-hub/repo-registry.mjs';
import { createWorkerRepoShims } from './host-repo-broker.mjs';
import { leaseFile, registerTicketWorkspace } from './worker-execution.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const physical = path => realpathSync.native(path);
const reservedAlias = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
const runtimeKeys = new Set(['TMPDIR', 'TMP', 'TEMP', 'TEST_DATA_DIR', 'PLAYWRIGHT_USER_DATA_DIR', 'SUPERJARVIS_DATA_DIR',
  'DSH_HOME', 'JARVIS_STATE_DIR', 'VITE_CACHE_DIR', 'VITEST_CACHE_DIR', 'SUPERJARVIS_HOME', 'JARVIS_HOME',
  'JARVIS_DATA_DIR', 'SJ_SLOT_INDEX', 'SJ_PORT_BASE', 'PORT', 'DSH_PORT', 'JARVIS_PORT', 'SUPERJARVIS_PORT',
  'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD', 'PLAYWRIGHT_SKIP_BROWSER_GC', 'SUPERJARVIS_SLOT_LEASE_ID']);

function directory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!stat(path)?.isDirectory() || relative(path, physical(path))) throw new Error('工作目录的位置已改变，请检查目录。');
}

function writeManifest(ticketDir, record) {
  const file = join(ticketDir, leaseFile);
  const temp = file + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

function checkLink(path, target) {
  return stat(path)?.isSymbolicLink() && physical(path) === target && physical(dirname(path)) === dirname(path);
}

function removeLinks(links) {
  for (const [path, target] of links) {
    if (!stat(path)) continue;
    if (!checkLink(path, target)) throw new Error('仓库链接已改变，原文件和工作目录已保留。');
    unlinkSync(path);
  }
}

function coordinates(lease) {
  const { repoId, alias, leaseId, fence, slotPath, commitSha, repoAccessRole, offlineFallback, warning } = lease;
  return { repoId, alias, leaseId, fence, slotPath, commitSha, repoAccessRole,
    ...(offlineFallback && { offlineFallback, warning }) };
}

// Directory names and Git ref components have different rules. Reserve every
// usable alias first, then resolve even a short-hash collision in stable order.
function taskBranchSegment(repo, repos) {
  const usable = alias => !/^[.-]|[. ]$|\.lock$|^@$|[\x00-\x20\x7f~^:?*\\/\[]|\.\.|@\{/.test(alias)
    && Buffer.byteLength(alias) <= 255;
  if (usable(repo.alias)) return repo.alias;
  const key = name => name.normalize('NFC').toLowerCase();
  const reserved = new Set(repos.filter(item => usable(item.alias)).map(item => key(item.alias)));
  const pending = repos.filter(item => !usable(item.alias))
    .sort((a, b) => a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0);
  for (const item of pending) {
    const stem = item.alias.replace(/[^A-Za-z0-9_.-]+|\.{2,}/g, '-').replace(/-+/g, '-').replace(/^[.-]+|[.-]+$/g, '') || 'repo';
    const suffix = createHash('sha256').update(item.repoId).digest('hex').slice(0, 6);
    let segment = stem + '-' + suffix;
    for (let n = 2; reserved.has(key(segment)); n++) segment = stem + '-' + n + '-' + suffix;
    if (item.repoId === repo.repoId) return segment;
    reserved.add(key(segment));
  }
  throw invalidHandoff();
}

function taskBranch(workRef, repo, repos = [repo]) {
  return 'sj/' + workRef + '/' + taskBranchSegment(repo, repos);
}

// The same short branch can exist in several repositories. Preserve the
// host's repository binding even for branches supplied by a PR grant.
function branchBindings(leases) {
  const taskBranchBindings = leases.flatMap(({ repoId, slug, login, taskBranch, boundPrBranch }) => {
    const names = [taskBranch, boundPrBranch].filter(Boolean).map(name => name.replace(/^refs\/heads\//, ''));
    return [...new Set(names)].map(branch => ({ repoId, ...(slug && { repository: slug }), ...(login && { login }), branch }));
  });
  return { taskBranchBindings, taskBranches: [...new Set(taskBranchBindings.map(item => item.branch))] };
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const invalidHandoff = () => new Error('交接的仓库或提交与这项任务不符，请核对仓库和提交编号。');
const safetyRef = ({ workRef, candidateId }) => 'refs/sj/wip/' + workRef + '/after-' + candidateId;

// Only the host's HTTP transport receives the upstream credential. Neither
// the mount manifest nor the worker's Git configuration contains it.
export async function resolveMountedRepoToken(repo, profile, options) {
  if (!repo.credentialId) return;
  if (!profile?.verifiedPull || profile.id !== repo.credentialId) throw new Error('请先确认仓库账号和读取权限。');
  const { token } = await resolveCredentialToken(profile, { ...options, host: 'github.com' });
  return token;
}

// Match the serialized envelope in artifact-contract.ts, including its key.
const CODE_COORDINATES_MAX_BYTES = 4096;
const MAX_PROJECT_REPOSITORIES = 8;
const MAX_CLEANUP_ATTEMPTS = 3;

function slotBusy(error) {
  return error?.code === 'SLOT_BUSY' ||
    (error instanceof AggregateError && error.errors.length > 0 && error.errors.every(slotBusy));
}

function cleanupFailure(errors, message) {
  const failure = new AggregateError(errors, message);
  if (slotBusy(failure)) failure.code = 'SLOT_BUSY';
  return failure;
}

function checkRepoCount(count) {
  if (count > MAX_PROJECT_REPOSITORIES) throw new Error('每项任务最多可以使用 8 个仓库，请减少仓库数量后再试。');
}
function encodeCoordinates(codeCoordinates) {
  const encoded = JSON.stringify({ codeCoordinates });
  if (!Array.isArray(codeCoordinates) || codeCoordinates.length > MAX_PROJECT_REPOSITORIES || Buffer.byteLength(encoded) >= CODE_COORDINATES_MAX_BYTES)
    throw new Error('仓库版本信息过长，请缩短别名或分支名称。');
  for (const item of codeCoordinates) {
    if (!item?.repoId) throw invalidHandoff();
    assertCoordinateFields({ ...item, defaultBranch: item.branch });
  }
  return encoded;
}

function revisionCoordinate(lease, headSha, treeSha, baseSha = lease.coordinate?.baseSha ?? lease.commitSha) {
  const { repoId, alias, slug } = lease;
  return { repoId, alias, ...(slug && { slug }), baseSha, headSha, treeSha };
}

async function isAncestor(hub, ancestor, descendant) {
  try {
    await gitRun(hub, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch (error) {
    if (typeof error?.code === 'number') return false;
    throw error;
  }
}

async function validPublishedBase(hub, candidate, headSha, initialBaseSha) {
  if (!oid.test(candidate) || candidate === headSha) return false;
  const commit = (await gitRun(hub, ['rev-parse', '--verify', candidate + '^{commit}']).catch(() => '')).trim();
  return commit === candidate && (initialBaseSha === undefined || await isAncestor(hub, initialBaseSha, candidate))
    && await isAncestor(hub, candidate, headSha);
}

const registeredUpstream = repoId => 'refs/sj-upstream/' + hash(repoId) + '/';

async function upstreamMergeBase(hub, lease, headSha) {
  const { baseBranch, registered, repoId, remoteUrl, userLocalPath } = lease;
  if (!baseBranch) return;
  let ref;
  if (registered) ref = registeredUpstream(repoId) + baseBranch;
  else if (remoteUrl) ref = 'refs/sj-upstream/' + remoteRefKey(hub, remoteUrl) + '/' + baseBranch;
  else if (userLocalPath) ref = 'refs/sj-local/' + baseBranch;
  else return;
  try { await gitRun(hub, ['check-ref-format', ref]); }
  catch (error) { if (typeof error?.code === 'number') return; throw error; }
  const upstreamTip = (await gitRun(hub, ['rev-parse', '--verify', ref + '^{commit}']).catch(() => '')).trim();
  if (!oid.test(upstreamTip)) return;
  // rev-parse also tries refs/heads/<ref>. Only the exact host ref counts.
  const fetched = (await gitRun(hub, ['show-ref', '--verify', '--hash', ref]).catch(() => '')).trim();
  if (fetched !== upstreamTip) return;
  const mb = (await gitRun(hub, ['merge-base', upstreamTip, headSha]).catch(() => '')).trim();
  if (oid.test(mb) && !(mb === headSha && headSha !== upstreamTip)) return mb;
}

// Object IDs have a fixed width in each repository. Check both possible
// outcomes (unchanged inbound version or a new commit) before detaching.
function checkPublicationSize(leases) {
  encodeCoordinates(leases.map(lease => {
    const sha = lease.commitSha ?? lease.coordinate?.headSha ?? '0'.repeat(64);
    const candidate = revisionCoordinate({ ...lease, commitSha: sha }, sha, sha);
    if (!lease.coordinate) return candidate;
    return Buffer.byteLength(JSON.stringify(lease.coordinate)) > Buffer.byteLength(JSON.stringify(candidate))
      ? lease.coordinate : candidate;
  }));
}

// Metadata never selects a repository. Resolve it against the independently
// authorized set, including the exact commit and its tree, before checkout.
async function pinCoordinates(store, repos, codeCoordinates, broker, context) {
  if (codeCoordinates == null) return;
  encodeCoordinates(codeCoordinates);
  const seen = new Set();
  for (const item of codeCoordinates) {
    const repo = repos.find(r => r.repoId === item?.repoId);
    if (!repo || seen.has(item.repoId) || item.alias != null && item.alias !== repo.alias ||
        item.slug != null && item.slug !== repo.slug || ![item.baseSha, item.headSha].every(sha => typeof sha === 'string' && oid.test(sha)) ||
        item.prNumber != null && (!Number.isSafeInteger(item.prNumber) || item.prNumber < 1)) throw invalidHandoff();
    seen.add(item.repoId);
    const hub = join(store.dataRoot, 'repos', repo.projectKey + '.git');
    if (item.branch !== undefined) await gitRun(hub, ['check-ref-format', 'refs/heads/' + item.branch]);
    if (!await hasCoordinate(hub, item)) {
      const result = await synchronize(hub, repo, broker, context, item);
      if (result.offlineFallback) Object.assign(repo, { offlineFallback: true, warning: result.warning });
      if (!await hasCoordinate(hub, item)) throw new Error('本机没有交接所需的提交，请连接仓库后重试。');
    }
    const [head, tree, base] = (await gitRun(hub, ['rev-parse', item.headSha + '^{commit}',
      item.headSha + '^{tree}', item.baseSha + '^{commit}', '--'])).trim().split('\n');
    if (head !== item.headSha || base !== item.baseSha || item.treeSha !== undefined && item.treeSha !== tree) throw invalidHandoff();
    await gitRun(hub, ['merge-base', '--is-ancestor', base, head]);
    repo.commitSha = head;
    repo.coordinate = item;
  }
}

const levels = ['none', 'read-verify', 'branch-write', 'release-merge'];
function narrow(...roles) {
  const result = levels[Math.min(...roles.map(role => levels.indexOf(role)))];
  if (!result || result === 'none') throw new Error('这个工单没有使用该仓库的权限。');
  return result;
}

function grantCeiling(grant, repo, workRef) {
  if (typeof grant === 'string') return narrow(grant);
  if (!grant || grant.workRef != null && grant.workRef !== workRef ||
      grant.repoId != null && grant.repoId !== repo.repoId || grant.projectId != null && grant.projectId !== repo.projectId ||
      [grant.boundRepoIds, grant.repoIds, grant.allowedRepoIds].some(ids => ids != null &&
        (!Array.isArray(ids) || !ids.includes(repo.repoId)))) throw invalidHandoff();
  const roles = [grant.role, grant.repoAccessRole, grant.birthRepoGrant].filter(value => value !== undefined);
  if (!roles.length) throw invalidHandoff();
  return narrow(...roles);
}

function releaseAuthority(options, repo) {
  const grants = {};
  for (const [name, flag] of [['verifiedGateReceipt', 'verified'], ['humanReleaseGrant', 'authorized']]) {
    const grant = repo[name] ?? options.authorization?.repoRoles?.[repo.repoId]?.[name] ?? options[name] ?? options.authorization?.[name];
    if (grant?.[flag] === true && grant.workRef === options.workRef && grant.repoId === repo.repoId &&
        (!grant.orgId || grant.orgId === options.instanceId) && (!grant.assignmentId || grant.assignmentId === options.assignmentId) &&
        (grant.expiresAt == null || grant.expiresAt > Date.now()) && grant.targetRef && oid.test(grant.headSha ?? grant.candidateSha))
      grants[name] = structuredClone(grant);
  }
  const { verifiedGateReceipt: gate, humanReleaseGrant: human } = grants;
  if (human?.targetRef?.startsWith?.('refs/tags/')) return { humanReleaseGrant: human };
  if (!gate || !human || ['targetRef', 'baseRef', 'baseSha', 'headSha', 'candidateTreeSha', 'acceptanceSpecDigest',
    'action', 'revision'].some(key => gate[key] !== human[key])) return {};
  return grants;
}

function authorizeMount(store, options, repo) {
  const { instanceId, ticketId, workRef, originId = workRef } = options;
  const release = releaseAuthority(options, repo);
  const binding = options.authorization?.repoRoles?.[repo.repoId];
  const requested = repo.userOriginGrant ?? binding?.userOriginGrant ?? options.userOriginGrant ?? options.authorization?.userOriginGrant;
  const birth = repo.birthRepoGrant ?? binding?.birthRepoGrant ?? options.birthRepoGrant ?? options.authorization?.birthRepoGrant;
  // Keep a role-only ceiling distinguishable from an explicit action list.
  // Normalizing it on its own would discard an authorized prod_deploy on
  // the second pass from the original order to the mounted ticket.
  const asScope = value => value == null ? undefined :
    { ...(typeof value === 'object' && value), role: grantCeiling(value, repo, workRef) };
  const policy = repo.writePolicy === 'readonly-link' || repo.writable === false ? 'read-verify'
    : repo.remoteRole ?? repo.repoAccessRole;
  const explicit = repo.remoteGrant ?? binding?.remoteGrant ?? lookupRemoteGrant(options.remoteGrants, repo);
  const requestedScope = asScope(requested);
  const supplied = explicit || requestedScope ? restrictRemoteGrant(asScope(explicit), requestedScope) : undefined;
  const headBranch = repo.boundPrBranch ?? binding?.boundPrBranch;
  const authorized = supplied && restrictRemoteGrant(supplied, { role: supplied.role,
    headBranch, baseBranch: binding?.baseBranch, allowPush: binding?.allowPush, allowedActions: binding?.allowedActions });
  const ceiling = restrictRemoteGrant(authorized, { ...repo, role: policy }, asScope(birth ?? 'read-verify'),
    repo.organizationGrant);
  const grants = store.snapshotRepoGrants({ instanceId, ticketId, workRef, repoId: repo.repoId, originId,
    remoteGrant: authorized, birthRepoGrant: ceiling });
  // Local writes only affect the private checkout. Re-evaluate live restrictions
  // without widening the original order or any first-ticket branch binding.
  const remoteGrant = restrictRemoteGrant(grants.remoteGrant, policy, birth == null ? undefined : ceiling);
  const remoteRole = remoteGrant.role;
  const writable = repo.writable ?? (options.tools ? options.tools.some(tool => ['write', 'edit'].includes(tool))
    : !repo.registered && repo.repoAccessRole !== 'read-verify');
  const repoAccessRole = repo.writePolicy === 'readonly-link' || repo.writable === false ? 'read-verify'
    : writable && remoteRole === 'read-verify' ? 'branch-write' : remoteRole;
  return { ...repo, ...release, ...grants, remoteGrant, remoteRole, repoAccessRole,
    boundPrBranch: remoteGrant.headBranch };
}

function brokerScope(options, repo, role) {
  const scope = restrictRemoteGrant(repo.remoteGrant ?? 'read-verify', role);
  return { repoAccessRole: scope.role, userOriginGrant: repo.userOriginGrant,
    birthRepoGrant: repo.birthRepoGrant, workBirthGrant: repo.birthRepoGrant,
    taskBranch: repo.taskBranch ?? taskBranch(options.workRef, repo),
    ...(scope.headBranch && { boundPrBranch: scope.headBranch }),
    ...(scope.baseBranch && { baseBranch: scope.baseBranch }),
    draftOnly: scope.draftOnly, allowPush: scope.allowPush, allowedActions: scope.allowedActions,
    ...releaseAuthority(options, repo) };
}

// A release receipt names the destination branch. A PR selector usually
// names a number or a source branch. Only a matching, verified destination
// may be treated as the base when checking an explicit release authorization.
function scopedOperation(request, scope) {
  if (request.kind !== 'gh_pr_merge' || scope.repoAccessRole !== 'release-merge' ||
      !request.targetRef?.startsWith?.('refs/heads/') || request.baseBranch ||
      ![scope.verifiedGateReceipt, scope.humanReleaseGrant].every(proof => proof?.targetRef === request.targetRef)) return request;
  return { ...request, baseBranch: request.targetRef.slice('refs/heads/'.length), targetRef: undefined };
}

function brokerGrant(options, repo, { leaseId, fence }, valid) {
  const role = narrow(repo.remoteRole ?? repo.repoAccessRole, repo.userOriginGrant, repo.birthRepoGrant);
  const scope = brokerScope(options, repo, role);
  const revisions = { executionEpoch: options.executionEpoch ?? fence, topologyRevision: options.topologyRevision ?? 0,
    capabilityRevision: options.capabilityRevision ?? 0, repoGrantRevision: options.repoGrantRevision ?? repo.updatedAt };
  return {
    orgId: options.instanceId, ticketId: options.ticketId, workRef: options.workRef, assignmentId: options.assignmentId, runId: leaseId, fence,
    ...revisions, allowedRepoIds: [repo.repoId], repoAccessRole: role, taskBranch: scope.taskBranch,
    repoRoles: { [repo.repoId]: scope }, userOriginGrant: repo.userOriginGrant, birthRepoGrant: repo.birthRepoGrant,
    workBirthGrant: repo.birthRepoGrant, ...releaseAuthority(options, repo),
    parentChainGrant: repo.parentChainGrant ?? role, expiresAt: Date.now() + 300_000,
    checkPermit(request) {
      if (!valid() || options.checkPermit?.(request) === false) return false;
      return { ...revisions, notPausedOrStopped: true };
    },
  };
}

// The ticket owns a single credential. The broker verifies the current org
// policy and we also check the exact target against its original slot fence,
// first-ticket grant and original user authorization on every request.
async function attachBroker(broker, options, repositories, leases, active) {
  const repos = leases.map(lease => repositories.find(r => r.repoId === lease.repoId)).filter(repo => repo.registered);
  if (!repos.length) return;
  const repoRoles = Object.fromEntries(repos.map(repo => [repo.repoId, brokerScope(options, repo, repo.remoteRole)]));
  const bindings = new Map();
  for (const repo of repos) {
    const registered = broker.registry?.getProjectRepository(repo.repoId);
    if (broker.registry && (!registered || registered.alias !== repo.alias || repo.slug && registered.slug !== repo.slug ||
        repo.updatedAt != null && registered.updatedAt !== repo.updatedAt)) throw invalidHandoff();
    bindings.set(repo.repoId, { ...registered, ...repo });
  }
  const valid = () => active() && (!broker.registry || repos.every(repo =>
    broker.registry.getProjectRepository(repo.repoId)?.updatedAt === repo.updatedAt));
  const primary = leases[0];
  const issue = () => {
    const grant = brokerGrant(options, repos[0], primary, valid);
    // The shared ceiling is the highest actually authorized role. Both the
    // per-target scope and the live parent policy narrow it for each request.
    grant.parentChainGrant = levels[Math.max(...repos.map(repo => levels.indexOf(repo.remoteRole)))];
    const check = grant.checkPermit;
    grant.allowedRepoIds = [...bindings.keys()];
    grant.repoRoles = repoRoles;
    grant.checkPermit = request => {
      const current = check(request);
      if (!current || !request?.kind) return current;
      const target = bindings.get(request.repoId);
      if (!target || target.projectId !== request.projectId) return false;
      const operation = scopedOperation(request, repoRoles[request.repoId]);
      const result = evaluateRepoPermission({ ...operation, ...current, current, activeOperationPermit: current,
        userOriginGrant: target.userOriginGrant, birthRepoGrant: target.birthRepoGrant, repoRoles,
        orgRepoPolicy: target, parentChainGrant: target.parentChainGrant ?? target.repoAccessRole });
      return result.allowed ? current : false;
    };
    return { token: broker.issueLease(grant), expiresAt: grant.expiresAt };
  };
  let permit = issue();
  const tokens = new Set([permit.token]);
  const deadlines = new Map([[permit.token, permit.expiresAt]]);
  primary.revokeBroker = () => {
    permit = undefined;
    for (const token of tokens) broker.revokeLease(token);
    tokens.clear();
    deadlines.clear();
  };
  const dir = join(primary.shellEnv.TMPDIR, 'broker-' + randomUUID());
  const { env } = createWorkerRepoShims(dir, broker.url, permit.token);
  env.PATH = dir + delimiter + primary.runtimePath;
  const setting = (key, value) => {
    const index = Number(env.GIT_CONFIG_COUNT);
    env['GIT_CONFIG_KEY_' + index] = key;
    env['GIT_CONFIG_VALUE_' + index] = value;
    env.GIT_CONFIG_COUNT = String(index + 1);
  };
  for (const [repoId, binding] of bindings) {
    const url = broker.gitUrl(repoId);
    // git -C repos/X must see X's origin even from the permanent ticket root.
    // Never write a shared worktree's origin or a token to the repository.
    if (leases.length === 1) setting('remote.origin.url', url);
    else {
      const lease = leases.find(item => item.repoId === repoId);
      const gitDir = (await gitRun(lease.slotPath, ['rev-parse', '--absolute-git-dir'])).trim().replaceAll('\\', '/');
      const remote = join(dir, 'origin-' + hash(repoId));
      writeFileSync(remote, '[remote "origin"]\n  url = ' + url + '\n', { mode: 0o600, flag: 'wx' });
      const pattern = gitDir.replace(/[?*\[]/g, char => '[' + char + ']');
      setting('includeIf.gitdir:' + pattern + '.path', remote);
    }
    for (const remote of new Set([binding.remoteUrl, binding.slug && 'https://github.com/' + binding.slug + '.git',
      binding.slug && 'git@github.com:' + binding.slug + '.git'].filter(Boolean))) setting('url.' + url + '.insteadOf', remote);
  }
  const access = {
    get expiresAt() { return permit?.expiresAt ?? 0; },
    renew() {
      if (!permit || !valid()) throw new Error('仓库使用时间已结束，请重新打开任务。');
      permit = issue();
      // A push already in progress may finish with the previous permit.
      tokens.add(permit.token);
      deadlines.set(permit.token, permit.expiresAt);
      for (const [token, expiry] of deadlines) if (expiry <= Date.now()) {
        tokens.delete(token);
        deadlines.delete(token);
      }
    },
    environment(lease, selected) {
      if (!permit) throw new Error('仓库使用时间已结束，请重新打开任务。');
      // No forced selector at ticket root. gh -R chooses any authorized repo.
      const repoId = selected?.repoId ?? (repos.length === 1 ? repos[0].repoId : undefined);
      return { ...lease.shellEnv, ...env, SJ_REPO_LEASE: permit.token, SJ_REPO_ID: repoId };
    },
  };
  for (const lease of leases) lease.brokerPermit = access;
}

function sourceBranch(repo) {
  // The registry stores this marker until the first remote HEAD discovery.
  if (repo.registered && repo.defaultBranchSource === 'guessed' && repo.defaultBranch === 'HEAD') return;
  return normalizeDefaultBranch(repo.defaultBranch);
}

function validateRepos(repositories) {
  const aliases = new Set(), keys = new Set(), ids = new Set();
  if (!Array.isArray(repositories) || !repositories.length) throw new Error('请指定工单使用的仓库。');
  checkRepoCount(repositories.length);
  const repos = repositories.map((raw, index) => {
    const source = raw.defaultBranch == null ? raw : { ...raw, defaultBranch: sourceBranch(raw) };
    assertCoordinateFields(source);
    const projectKey = source.projectKey ?? source.repoKey ?? source.repoId;
    const repoId = source.repoId ?? projectKey, alias = source.alias ?? (index ? repoId : 'main');
    const repoAccessRole = source.repoAccessRole ?? 'read-verify';
    assertCoordinateFields({ repoId, alias });
    if (!projectKey || !repoId || reservedAlias.test(alias) || !['read-verify', 'branch-write', 'release-merge'].includes(repoAccessRole))
      throw new Error('请核对工单的仓库名称和使用权限。');
    const normalized = alias.normalize('NFC').toLowerCase();
    if (aliases.has(normalized) || keys.has(projectKey) || ids.has(repoId.normalize('NFC'))) throw new Error('同一工单不能重复挂载仓库或使用同名目录。');
    aliases.add(normalized);
    keys.add(projectKey);
    ids.add(repoId.normalize('NFC'));
    return { ...source, alias, projectKey, repoId, repoAccessRole };
  });
  return repos;
}

// ProcessManager may spread a result to add allowedProjectIds. Its repositories
// array survives that copy. Neither key adds anything to the IPC payload.
const preparedMounts = new WeakMap();

// The stable directory, its current lease and any paused work are independent.
// Checkpoints are bound to the ticket in hub.sqlite. A Worker cannot select a
// restore ref, change its own role or redirect a future mount by editing JSON.
export class WorkspaceAllocator {
  #mounted = new Map();
  #pending = new Map();
  #partial = new Map();
  #promotions = new Map();
  #closing = false;
  constructor({ store, pool, broker, maxSlots = 6, queueTimeoutMs = 120_000, ...options } = {}) {
    this.pool = pool ?? new WarmSlotPool({ ...options, store, maxSlots });
    this.store = this.pool.store;
    this.broker = broker;
    this.queueTimeoutMs = queueTimeoutMs;
    this.store.db.exec(`CREATE TABLE IF NOT EXISTS workspace_code_handoffs (
      id INTEGER PRIMARY KEY, workRef TEXT NOT NULL, instanceId TEXT NOT NULL, ticketId TEXT NOT NULL,
      assignmentId TEXT NOT NULL, coordinates TEXT NOT NULL, UNIQUE(workRef,instanceId,ticketId,assignmentId)
    );
    CREATE TABLE IF NOT EXISTS workspace_finalizations (
      ticketDir TEXT PRIMARY KEY, instanceId TEXT NOT NULL, ticketId TEXT NOT NULL,
      assignmentId TEXT NOT NULL, mountId TEXT NOT NULL
    )`);
  }

  async mountTicketSlots(options) {
    if (this.#closing) throw new Error('组织正在停止，请稍后再试。');
    const { ticketDir, ticketId, instanceId, workRef } = options;
    if (!ticketId || !instanceId || !workRef || !isAbsolute(ticketDir) || ticketDir !== resolve(ticketDir))
      throw new Error('请指定工单和完整的工作目录。');
    if (this.#pending.has(ticketDir) || this.#mounted.has(ticketDir)) throw new Error('工单正在使用工作目录。');
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const pending = this.#mount({ ...options, signal });
    this.#pending.set(ticketDir, { instanceId, ticketId, assignmentId: options.assignmentId, workRef, controller, pending });
    try { return await pending; }
    finally { this.#pending.delete(ticketDir); }
  }

  async #mount(options) {
    const { ticketDir, instanceId, ticketId, assignmentId, workRef, signal, onQueueWait } = options;
    const partial = this.#partial.get(ticketDir);
    if (partial) await this.#cleanupPartial(ticketDir, partial);
    signal.throwIfAborted();
    const broker = options.broker ?? this.broker;
    if (options.codeCoordinates != null) encodeCoordinates(options.codeCoordinates);
    const repos = validateRepos(options.repositories ?? options.repos ?? [options]).map(repo => {
      const registered = broker?.registry?.getProjectRepository(repo.repoId);
      if (registered) assertCoordinateFields(registered);
      if (registered && (repo.alias !== registered.alias || repo.slug && repo.slug !== registered.slug)) throw invalidHandoff();
      const policy = registered && broker.registry.getOrgRepoPolicy?.(instanceId, registered.projectId);
      const profile = registered?.credentialId && broker.registry.getCredentialProfile?.(registered.credentialId);
      if (repo.required && (registered || repo.registered) && (!policy || policy.repoAccessRole === 'none' ||
          !profile?.verifiedPull))
        throw new Error('请先为项目所需的仓库选择有读取权限的部门和 GitHub 账号。');
      if (policy?.boundRepoIds && !policy.boundRepoIds.includes(repo.repoId)) throw invalidHandoff();
      return registered
        ? { ...repo, registered: true, slug: registered.slug, projectId: registered.projectId, remoteUrl: registered.remoteUrl,
          remoteRole: narrow(repo.remoteRole ?? repo.repoAccessRole, policy?.repoAccessRole ?? 'read-verify'),
          organizationGrant: policy, defaultBranch: sourceBranch({ ...registered, registered: true }),
          defaultBranchSource: registered.defaultBranchSource, login: profile?.accountLogin,
          updatedAt: repo.updatedAt ?? registered.updatedAt } : repo;
    });
    // Size both an unchanged inbound coordinate and a newly published revision
    // per repository before acquiring even the first lease.
    checkPublicationSize(repos.map(repo => {
      const coordinate = options.codeCoordinates?.find(item => item.repoId === repo.repoId) ?? repo.coordinate;
      return { ...repo, coordinate, commitSha: coordinate?.headSha ?? repo.commitSha };
    }));
    for (const repo of repos) Object.assign(repo, authorizeMount(this.store, options, repo),
      { taskBranch: taskBranch(workRef, repo, repos) });
    if (options.codeCoordinates) await pinCoordinates(this.store, repos, options.codeCoordinates, broker, options);
    const defaultRepo = options.defaultRepoId ? repos.find(r => r.repoId === options.defaultRepoId)
      : repos.find(r => r.default || r.isDefault) ?? repos[0];
    if (!defaultRepo) throw new Error('找不到工单的默认仓库。');
    signal?.throwIfAborted();
    directory(ticketDir);
    const interrupted = this.store.claimTicketSuspend(options, repos);
    if (interrupted) await this.#finishInterrupted(ticketDir, interrupted);
    const root = join(ticketDir, 'repo'), multi = repos.length > 1, subdir = join(ticketDir, 'repos');
    if (multi) directory(subdir);
    const db = this.store.db, mountId = randomUUID();
    const { saved, publication } = this.store.transaction(() => {
      const prior = this.store.reserveTicketDirectory({ ticketDir, instanceId, ticketId, workRef, mountId });
      db.prepare('DELETE FROM workspace_finalizations WHERE ticketDir=?').run(ticketDir);
      if ((!prior && stat(join(ticketDir, leaseFile))) || stat(root) || multi && repos.some(r => stat(join(subdir, r.alias))))
        throw new Error('工单目录中已有同名文件，已保留原文件。');
      const saved = JSON.parse(prior?.checkpoint ?? '[]');
      // A post-report write may have affected only one of several repos.
      // Reconstruct its siblings from the verified publication of that mount.
      const previous = saved.length && prior.checkpointMountId && db.prepare(`SELECT checkpoints,coordinates FROM candidate_publication
        WHERE mountId=? AND ticketDir=? AND instanceId=? AND ticketId=? AND workRef=? AND state='committed'
        ORDER BY rowid DESC LIMIT 1`).get(prior.checkpointMountId, ticketDir, instanceId, ticketId, workRef);
      const publication = previous ? JSON.parse(previous.coordinates).codeCoordinates : [];
      const original = previous ? JSON.parse(previous.checkpoints) : saved;
      const matches = item => repos.some(repo => repo.repoId === item.repoId && repo.projectKey === item.projectKey &&
        repo.alias === item.alias);
      if (saved.length && (!saved.every(matches) || original.length !== repos.length || !original.every(matches)))
        throw new Error('仓库绑定已改变，已保留暂停时的文件。');
      return { saved, publication };
    });
    const leases = [], links = new Map();
    const record = { instanceId, ticketId, assignmentId, workRef };
    let revoke, live = false;
    try {
      // Acquire in one global order to prevent AB/BA waits in multi-repo work.
      for (const repo of repos.toSorted((a, b) => a.projectKey < b.projectKey ? -1 : 1)) {
        const { repoId, alias, projectKey, repoAccessRole } = repo;
        const prior = saved.find(item => item.repoId === repoId && item.alias === alias && item.projectKey === projectKey);
        const delivered = publication.find(item => item.repoId === repoId);
        if (saved.length && !prior && !delivered) throw invalidHandoff();
        if (prior && repo.coordinate && repo.commitSha !== prior.commitSha && repo.commitSha !== delivered?.headSha)
          throw invalidHandoff();
        const commitSha = prior?.commitSha ?? delivered?.headSha ?? repo.commitSha;
        const lease = await this.pool.acquireSlot({
          projectKey, commitSha, workRef, role: repoAccessRole, hubDir: repo.hubDir, userLocalPath: repo.userLocalPath,
          subpath: repo.subpath, remoteUrl: repo.remoteUrl, copyEnvFiles: repo.copyEnvFiles ?? false,
          waitForSlot: true, queueTimeoutMs: options.queueTimeoutMs ?? this.queueTimeoutMs, signal, onQueueWait,
          skipInstall: repo.skipInstall ?? options.skipInstall, lightweightReadOnly: repo.lightweightReadOnly ?? options.lightweightReadOnly,
          prepareCommand: repo.prepareCommand ?? options.prepareCommand, env: { ...repo.env, ...options.env },
          restoreWipRef: prior?.wipRef,
        });
        const shellEnv = Object.fromEntries(Object.entries(lease.env).filter(([key]) =>
          runtimeKeys.has(key) || Object.hasOwn(repo.env ?? {}, key) && !/^GIT_|^SUPERJARVIS_/i.test(key)));
        const baseBranch = (repo.remoteGrant?.baseBranch ?? repo.defaultBranch)?.replace(/^refs\/heads\//, '');
        const bound = { ...coordinates({ ...lease, repoId, alias, commitSha, repoAccessRole,
          offlineFallback: repo.offlineFallback, warning: repo.warning }), projectKey, workRef, shellEnv,
          projectId: repo.projectId, slug: repo.slug,
          coordinate: repo.coordinate?.headSha === commitSha && delivered?.headSha !== commitSha
            ? repo.coordinate : delivered ?? repo.coordinate,
          registered: !!repo.registered, remoteUrl: repo.remoteUrl, userLocalPath: repo.userLocalPath, ...(baseBranch && { baseBranch }),
          source: repo.remoteUrl || repo.userLocalPath,
          taskBranch: repo.taskBranch, boundPrBranch: repo.boundPrBranch, login: repo.login,
          runtimePath: lease.env.PATH ?? lease.env.Path ?? process.env.PATH ?? '' };
        leases.push(bound);
        signal?.throwIfAborted();
      }
      leases.sort((a, b) => Number(b.repoId === defaultRepo.repoId) - Number(a.repoId === defaultRepo.repoId));
      if (broker) await attachBroker(broker, options, repos, leases, () => live && this.#mounted.get(ticketDir)?.verify());
      signal?.throwIfAborted();
      const mount = (path, lease) => {
        if (!this.store.isSlotActive(lease) || physical(dirname(path)) !== dirname(path)) throw new Error('工作目录已改变。');
        this.store.pinTicketLink(mountId, path, lease);
        // symlink(2) creates a directory entry atomically and never replaces an
        // existing file. Windows junctions require an absolute target.
        symlinkSync(lease.slotPath, path, process.platform === 'win32' ? 'junction' : 'dir');
        links.set(path, lease.slotPath);
      };
      if (multi) for (const lease of leases) mount(join(subdir, lease.alias), lease);
      mount(root, leases[0]);
      const verify = selected => leases.every(lease => (selected && lease !== selected || this.store.isSlotActive(lease))
        && (lease !== leases[0] || checkLink(root, lease.slotPath)) && (!multi || checkLink(join(subdir, lease.alias), lease.slotPath)));
      const view = { ...record, leases: leases.map(coordinates),
        ...(options.codeCoordinates && { codeCoordinates: options.codeCoordinates }) };
      writeManifest(ticketDir, view);
      revoke = registerTicketWorkspace({ ticketDir, ...record, leases,
        verify: selected => !this.#mounted.get(ticketDir)?.committing && verify(selected) });
      this.#mounted.set(ticketDir, { ...record, mountId, links, leases, verify, revoke: () => {
        live = false;
        for (const lease of leases) lease.revokeBroker?.();
        return revoke();
      } });
      live = true;
      return { ...view, ticketDir, repo: root, ...branchBindings(leases) };
    } catch (error) {
      const partial = { ...record, links, leases, mountId, revoke, released: new Set() };
      this.#partial.set(ticketDir, partial);
      try { await this.#cleanupPartial(ticketDir, partial); }
      catch (cleanup) { throw new AggregateError([error, cleanup], '仓库准备失败，部分目录需要检查。'); }
      throw error;
    }
  }

  #cleanupPartial(ticketDir, partial) {
    return partial.releasing ??= this.#releasePartial(ticketDir, partial)
      .catch(error => {
        this.#boundCleanup(ticketDir, partial, error);
        throw error;
      })
      .finally(() => { partial.releasing = undefined; });
  }

  async #finishInterrupted(ticketDir, entry) {
    try { await this.#unmount(ticketDir, entry); }
    catch (error) {
      // Recovered mounts have no live entry to retry. Keep the journal
      // claimable when a running process still owns the checkout.
      if (slotBusy(error)) this.#releaseClaim(ticketDir, entry.mountId);
      else this.#quarantine(ticketDir, entry);
      throw error;
    }
  }

  #releaseClaim(ticketDir, mountId) {
    this.store.db.prepare(`UPDATE ticket_workspaces SET ownerPid=NULL,ownerStartedAt=NULL
      WHERE ticketDir=? AND mountId=? AND ownerPid=?`).run(ticketDir, mountId, process.pid);
  }

  #quarantine(ticketDir, entry) {
    for (const { leaseId } of entry.leases) {
      if (!entry.released?.has(leaseId)) this.pool.quarantineSlot(leaseId, '保存或归还工作目录失败，已保留原文件。');
    }
    this.#releaseClaim(ticketDir, entry.mountId);
    this.#mounted.delete(ticketDir);
    this.#partial.delete(ticketDir);
  }

  #boundCleanup(ticketDir, entry, error) {
    if (slotBusy(error)) return;
    // A failed publication has already returned every slot and can retry
    // against the complete saved set. Bound retries only for live checkouts.
    if (entry.released?.size === entry.leases.length && entry.checkpoints) return;
    entry.attempts = (entry.attempts ?? 0) + 1;
    const lost = entry.leases.some(lease => !entry.released?.has(lease.leaseId) &&
      !this.store.db.prepare('SELECT 1 FROM slot_leases WHERE leaseId=? AND fence=?').get(lease.leaseId, lease.fence));
    if (lost || entry.attempts >= MAX_CLEANUP_ATTEMPTS) this.#quarantine(ticketDir, entry);
  }

  async #releasePartial(ticketDir, partial) {
    const { links, leases, mountId, revoke, released } = partial;
    for (const lease of leases) lease.revokeBroker?.();
    await revoke?.();
    removeLinks(links);
    const db = this.store.db;
    db.prepare('DELETE FROM ticket_slot_links WHERE mountId=?').run(mountId);
    const results = await Promise.allSettled(leases.map(async ({ leaseId }) => {
      if (released.has(leaseId)) return;
      await this.pool.releaseSlot(leaseId, { scrub: true });
      released.add(leaseId);
    }));
    const failures = results.filter(r => r.status === 'rejected').map(r => r.reason);
    if (failures.length) throw cleanupFailure(failures, '部分工作目录未能归还，请重试。');
    db.prepare('UPDATE ticket_workspaces SET mountId=NULL WHERE ticketDir=? AND mountId=?').run(ticketDir, mountId);
    this.#partial.delete(ticketDir);
  }

  remountTicketSlots(options) { return this.mountTicketSlots(options); }

  #matchingMount({ ticketDir, instanceId, ticketId, assignmentId }) {
    const entry = this.#mounted.get(ticketDir);
    if (!entry || entry.instanceId !== instanceId || entry.ticketId !== ticketId || entry.assignmentId !== assignmentId) return;
    return entry;
  }

  #activeMount(entry, lease) {
    return !!entry && !entry.releasing && !entry.revoked && entry.verify(lease);
  }

  /**
   * Check the live assignment and its links, including the interval between
   * revocation and removal of the persisted slot links.
   * @param {{ ticketDir: string, instanceId: string, ticketId: string, assignmentId: string,
   *   workRef: string }} input Identity of the workspace being prepared.
   * @returns {boolean} Whether the assignment still owns an active checkout.
   */
  isMountedWorkspaceActive(input) {
    const entry = this.#matchingMount(input);
    return entry?.workRef === input.workRef && this.#activeMount(entry);
  }

  /**
   * Check that the exact mount which prepared this result still owns the checkout.
   * @param {{ workRef?: string, repositories?: string[] }} prepared Local result or its shallow copy.
   * @param {{ ticketDir: string, instanceId: string, ticketId: string, assignmentId: string,
   *   workRef: string }} input Current assignment and work identity.
   * @returns {boolean} Whether this allocator still owns the original active mount.
   */
  ownsPreparedWorkspace(prepared, input) {
    const origin = preparedMounts.get(prepared) ?? preparedMounts.get(prepared?.repositories);
    return !!origin && origin.allocator === this && origin.entry === this.#mounted.get(input?.ticketDir) &&
      origin.workRef === input?.workRef && (prepared.workRef === undefined || prepared.workRef === origin.workRef) &&
      this.isMountedWorkspaceActive(input);
  }

  /** Return a copy of the original pins, including any preview retained for recovery. */
  mountedCoordinates(input) {
    const entry = this.#matchingMount(input);
    if (!entry) return;
    const pinned = entry.leases.filter(lease => lease.coordinate).map(({ repoId, coordinate }) =>
      ({ repoId, baseSha: coordinate.baseSha, headSha: coordinate.headSha }));
    return pinned.length ? pinned : undefined;
  }

  /**
   * Resolve the task base for the host's checkout using the same evidence as publication.
   * @param {{ ticketDir: string, instanceId: string, ticketId: string, assignmentId: string,
   *   repoId: string, headSha: string }} input Mounted assignment, repository and checkout commit.
   * @returns {Promise<string | null | undefined>} A verified base, undefined when no pin belongs
   *   to this mount, or null when a pinned checkout has no trustworthy comparison.
   */
  async resolveMountedBaseSha(input) {
    const entry = this.#matchingMount(input);
    const lease = entry?.leases.find(row => row.repoId === input.repoId);
    if (!lease?.coordinate) return undefined;
    const { headSha } = input;
    if (headSha !== lease.commitSha || !oid.test(headSha) || !this.#activeMount(entry, lease)) return null;
    const hub = join(this.store.dataRoot, 'repos', lease.projectKey + '.git');
    const { baseSha } = await this.#publicationRange(hub, entry, lease, headSha);
    if (this.#matchingMount(input) !== entry || !this.#activeMount(entry, lease)) return null;
    if (baseSha === headSha && (lease.coordinate.headSha !== headSha || lease.coordinate.baseSha !== headSha)) return null;
    return baseSha;
  }

  // The host rechecks this binding before each individual supply read. Never
  // use the caller's directory, manifest or a stale copy of a released lease.
  supplyCheckout({ instanceId, ticketId, assignmentId, repoId, headSha }) {
    for (const entry of this.#mounted.values()) {
      if (entry.instanceId !== instanceId || entry.ticketId !== ticketId || entry.assignmentId !== assignmentId ||
          entry.releasing || entry.committing) continue;
      const lease = entry.leases.find(row => row.repoId === repoId);
      if (lease && lease.commitSha === headSha && entry.verify(lease)) {
        return { root: lease.slotPath, projectKey: lease.projectKey, workRef: entry.workRef, leaseId: lease.leaseId };
      }
    }
  }

  #publicationEntry(input) {
    const entry = this.#mounted.get(input.ticketDir);
    if (!this.#activeMount(entry) ||
        ['instanceId','ticketId','assignmentId','workRef'].some(key => !input[key] || entry[key] !== input[key]))
      throw new Error('无法核对工单和当前工作目录，请重新打开工单。');
    return entry;
  }

  #candidate(input) {
    const row = this.store.db.prepare(`SELECT * FROM candidate_publication
      WHERE candidateId=? AND ticketDir=? AND instanceId=? AND ticketId=? AND assignmentId=? AND workRef=?`)
      .get(input.candidateId, input.ticketDir, input.instanceId, input.ticketId, input.assignmentId, input.workRef);
    if (!row) throw new Error('找不到这次提交的仓库版本，请核对后重试。');
    return row;
  }

  // The handle can cross private IPC. Only host-owned SQLite rows, never
  // coordinates or paths returned by the caller, authorize a promotion.
  async stageTicketWorkspacePublication(input) {
    const entry = this.#publicationEntry(input);
    if (entry.staging) return entry.staging;
    if (entry.committing || this.#closing) throw new Error('仓库正在交付或停止，请稍后再试。');
    entry.staging = this.#stagePublication(input.ticketDir, entry);
    try { return await entry.staging; }
    finally { entry.staging = undefined; }
  }

  async #stagePublication(ticketDir, entry) {
    const { instanceId, ticketId, assignmentId, workRef, mountId, leases } = entry;
    const binding = { ticketDir, instanceId, ticketId, assignmentId, workRef };
    checkPublicationSize(leases);
    const existing = this.store.db.prepare("SELECT * FROM candidate_publication WHERE mountId=? AND state='staged'").get(mountId);
    if (existing) {
      await this.#verifyCandidate(entry, JSON.parse(existing.checkpoints));
      return { ...binding, managed: true, candidateId: existing.candidateId, ...JSON.parse(existing.coordinates) };
    }
    const candidateId = randomUUID();
    const wipRef = 'refs/sj/wip/' + workRef + '/candidate-' + candidateId;
    const codeCoordinates = [], checkpoints = [], revisions = [];
    const publishing = leases.some(lease => lease.repoAccessRole !== 'read-verify');
    for (const lease of leases) {
      const { projectKey, repoId, alias, leaseId, fence, commitSha } = lease;
      const saved = await this.pool.stageSlotWip(leaseId, wipRef, fence);
      const checkpoint = { projectKey, repoId, alias, leaseId, fence, commitSha, ...saved };
      if (publishing) {
        const { coordinate, snapshot } = await this.#publish(entry, lease, checkpoint, revisions);
        codeCoordinates.push(coordinate);
        checkpoints.push(snapshot);
      } else checkpoints.push(checkpoint);
    }
    const encoded = encodeCoordinates(codeCoordinates);
    await this.#verifyCandidate(entry, checkpoints);
    this.store.transaction(db => {
      this.#publicationEntry(binding);
      this.store.bindTicketCheckpoints(workRef, checkpoints);
      db.prepare(`INSERT INTO candidate_publication
        (candidateId,mountId,ticketDir,instanceId,ticketId,assignmentId,workRef,coordinates,checkpoints,revisions,state)
        VALUES (?,?,?,?,?,?,?,?,?,?,'staged')`).run(candidateId, mountId, ticketDir, instanceId, ticketId, assignmentId,
          workRef, encoded, JSON.stringify(checkpoints), JSON.stringify(revisions));
    });
    return { ...binding, managed: true, candidateId, codeCoordinates };
  }

  async #verifyCandidate(entry, checkpoints) {
    if (!entry.verify() || checkpoints.length !== entry.leases.length) throw invalidHandoff();
    for (const lease of entry.leases) {
      const item = checkpoints.find(row => row.repoId === lease.repoId && row.leaseId === lease.leaseId &&
        row.fence === lease.fence && row.projectKey === lease.projectKey && row.commitSha === lease.commitSha);
      if (!item) throw invalidHandoff();
      await this.pool.verifySlotWip(lease.leaseId, item, lease.fence);
    }
  }

  async discardTicketWorkspacePublication(input) {
    const entry = this.#mounted.get(input.ticketDir);
    if (entry?.staging || this.#promotions.has(input.candidateId)) throw new Error('正在保存仓库，请稍后再试。');
    // Private snapshots are recovery data. Dropping the candidate makes them
    // ineligible for delivery without deleting any files or public revisions.
    const result = this.store.db.prepare(`DELETE FROM candidate_publication WHERE candidateId=? AND ticketDir=?
      AND instanceId=? AND ticketId=? AND assignmentId=? AND workRef=? AND state='staged'`)
      .run(input.candidateId, input.ticketDir, input.instanceId, input.ticketId, input.assignmentId, input.workRef);
    return { managed: true, discarded: !!result.changes };
  }

  async commitTicketWorkspacePublication(input) {
    const candidate = this.#candidate(input);
    const { candidateId, ticketDir, mountId, instanceId } = candidate;
    const pending = this.#promotions.get(candidateId);
    const keepMounted = input.keepMounted === true;
    if (pending) {
      if (!pending.keepMounted || keepMounted) return pending.promise;
      await pending.promise;
      return this.commitTicketWorkspacePublication(input);
    }
    const mounted = this.#mounted.get(ticketDir);
    const entry = mounted?.mountId === mountId ? mounted : undefined;
    if (entry?.releasing) {
      await entry.releasing;
      return this.commitTicketWorkspacePublication(input);
    }
    if (candidate.state === 'committed') {
      // Check ownership and reserve the release in the same transaction.
      // A later report may still be using this mount for its live preview.
      const orphaned = this.store.transaction(db => {
        if (db.prepare(`SELECT 1 FROM candidate_publication WHERE mountId=?
            AND state IN ('staged','committed') AND rowid>(
              SELECT rowid FROM candidate_publication WHERE candidateId=?)`).get(mountId, candidateId)) return null;
        if (!entry) return this.store.retirePublicationMount(candidate,
          JSON.parse(candidate.checkpoints), removeLinks, keepMounted);
        if (!keepMounted) {
          if (entry.staging || entry.committing) throw invalidHandoff();
          this.#beginPublicationRelease(candidate, entry);
        }
        return [];
      });
      if (!orphaned) return { managed: true, ...JSON.parse(candidate.coordinates), released: false };
      if (!entry || keepMounted) {
        if (!entry) await this.#releaseOrphans(candidate, orphaned);
        this.store.materializeView(candidate.workRef);
        return { managed: true, ...JSON.parse(candidate.coordinates) };
      }
    }
    if (entry && (entry.staging || entry.committing)) throw invalidHandoff();
    const promise = this.#commitPublication(candidate, entry, keepMounted);
    this.#promotions.set(candidateId, { instanceId, promise, keepMounted });
    if (entry) entry.committing = promise;
    try { return await promise; }
    finally {
      if (entry) entry.committing = undefined;
      this.#promotions.delete(candidateId);
    }
  }

  async #verifyArchivedCandidate(candidate, checkpoints) {
    const { candidateId, workRef } = candidate;
    if (!checkpoints.length || new Set(checkpoints.map(item => item.projectKey)).size !== checkpoints.length)
      throw invalidHandoff();
    for (const item of checkpoints) {
      if (item.wipRef !== 'refs/sj/wip/' + workRef + '/candidate-' + candidateId ||
          !oid.test(item.commitSha) || !oid.test(item.wipCommitSha)) throw invalidHandoff();
      await this.pool.verifyArchivedSlotWip({ ...item, workRef });
    }
  }

  async #releaseOrphans(candidate, checkpoints) {
    // A crash during post-publication cleanup may have left a partial
    // suspension. Resume it using the original lease fences and safety ref.
    if (this.store.db.prepare('SELECT 1 FROM ticket_suspend_journal WHERE mountId=?').get(candidate.mountId)) {
      const interrupted = this.store.claimTicketSuspend(candidate, JSON.parse(candidate.checkpoints), candidate.mountId);
      if (interrupted) await this.#finishInterrupted(candidate.ticketDir, interrupted);
    }
    for (const saved of checkpoints) {
      // Retry only an exclusive recovery lease. The pool compares all files,
      // the index and submodules with the snapshot before touching the tree.
      try {
        if (this.store.retryQuarantinedSlot(saved.leaseId)) {
          await this.pool.verifyArchivedSlotWip({ ...saved, workRef: candidate.workRef });
          await this.#releaseCheckout(saved.leaseId, saved);
        }
      } catch {
        // The published snapshot is still valid even if later changes
        // require manual recovery. Do not retry or discard those changes.
        this.pool.quarantineSlot(saved.leaseId, '原工作目录还有未核实的改动，已保留文件，请先检查。');
      }
    }
    this.store.retirePublishedCheckpoints(candidate.candidateId);
  }

  #beginPublicationRelease(candidate, entry) {
    if (entry.wipRef || entry.checkpoints) return;
    this.store.beginTicketSuspend(candidate.ticketDir, candidate.mountId, safetyRef(candidate),
      entry.leases.map(lease => ({ ...coordinates(lease), projectKey: lease.projectKey })));
  }

  async #commitPublication(candidate, entry, keepMounted) {
    const { ticketDir, workRef, mountId, candidateId, coordinates: encoded } = candidate;
    const checkpoints = JSON.parse(candidate.checkpoints);
    const revisions = JSON.parse(candidate.revisions);
    const { codeCoordinates } = JSON.parse(encoded);
    if (encodeCoordinates(codeCoordinates) !== encoded ||
        codeCoordinates.length && (codeCoordinates.length !== checkpoints.length ||
          checkpoints.some(item => !codeCoordinates.some(c => c.repoId === item.repoId && (!c.alias || c.alias === item.alias)))))
      throw invalidHandoff();
    // The report transaction has already committed. Its immutable snapshots
    // are authoritative even if a preview is still writing to the checkout.
    const verify = () => this.#verifyArchivedCandidate(candidate, checkpoints);
    const wipRef = safetyRef(candidate);
    let orphaned = [];
    if (candidate.state !== 'committed') {
      await verify();
      await this.store.promoteWorkspaceRevisions(workRef, revisions, verify, db => {
        const current = this.#candidate(candidate);
        if (current.state === 'committed') return;
        if (!isDeepStrictEqual(candidate, current)) throw invalidHandoff();
        const promoted = db.prepare(`UPDATE candidate_publication SET state='committed'
          WHERE candidateId=? AND mountId=? AND state='staged'`).run(candidateId, mountId);
        if (!promoted.changes) throw invalidHandoff();
        this.#recordPublication(db, ticketDir, candidate, codeCoordinates, encoded);
        if (!entry) {
          orphaned = this.store.retirePublicationMount(candidate, checkpoints, removeLinks, keepMounted);
        } else if (!keepMounted) this.#beginPublicationRelease(candidate, entry);
      });
    }
    // A retained checkout remains writable. A later pause must take a fresh
    // snapshot rather than treating this version as its final checkpoint.
    if (!entry || keepMounted) {
      if (!entry) await this.#releaseOrphans(candidate, orphaned);
      this.store.materializeView(workRef);
      return { managed: true, codeCoordinates };
    }
    entry.wipRef ??= wipRef;
    entry.promotedId = candidateId;
    entry.promotedCheckpoints = checkpoints;
    entry.promoted = codeCoordinates;
    const result = await this.#unmount(ticketDir, entry).catch(error => {
      this.#boundCleanup(ticketDir, entry, error);
      throw error;
    });
    if (revisions.length) this.store.materializeView(workRef);
    return { ...result, released: true };
  }

  #recordPublication(db, ticketDir, entry, codeCoordinates, encoded) {
    const { instanceId, ticketId, workRef, mountId } = entry;
    const assignmentId = entry.assignmentId ?? mountId;
    // Replaying a durable report can finish after the next assignment or
    // another report on the same assignment. Keep the newer handoff current.
    const newer = entry.candidateId && db.prepare(`SELECT max(assignmentId=?) AS sameAssignment
      FROM candidate_publication WHERE ticketDir=? AND state='committed'
      AND rowid>(SELECT rowid FROM candidate_publication WHERE candidateId=?)`)
      .get(assignmentId, ticketDir, entry.candidateId);
    if (codeCoordinates.length && !newer?.sameAssignment) db.prepare(`INSERT INTO workspace_code_handoffs
      (workRef,instanceId,ticketId,assignmentId,coordinates) VALUES (?,?,?,?,?)
      ON CONFLICT(workRef,instanceId,ticketId,assignmentId) DO UPDATE SET coordinates=excluded.coordinates`)
      .run(workRef, instanceId, ticketId, assignmentId, encoded);
    if (newer?.sameAssignment != null) return;
    db.prepare(`INSERT INTO workspace_finalizations
      (ticketDir,instanceId,ticketId,assignmentId,mountId) VALUES (?,?,?,?,?)
      ON CONFLICT(ticketDir) DO UPDATE SET assignmentId=excluded.assignmentId, mountId=excluded.mountId
      WHERE workspace_finalizations.instanceId=excluded.instanceId AND workspace_finalizations.ticketId=excluded.ticketId`)
      .run(ticketDir, instanceId, ticketId, assignmentId, mountId);
  }

  // A host pause may arrive while the ticket is still waiting for a slot.
  // Locate the exact owner in memory, never from a worker-written manifest.
  async pauseTicketSlots(input, options = {}) {
    const byPath = typeof input === 'string';
    const scope = byPath ? { ...options, ticketDir: input } : input;
    if (!byPath && (!scope?.instanceId || !scope.ticketId)) throw invalidHandoff();
    const matches = record => ['instanceId', 'ticketId', 'assignmentId', 'workRef', 'mountId']
      .every(key => scope[key] === undefined || scope[key] === record[key]);
    const paths = new Set();
    for (const entries of [this.#pending, this.#mounted, this.#partial]) {
      for (const [path, record] of entries)
        if ((scope.ticketDir === undefined || scope.ticketDir === path) && matches(record)) paths.add(path);
    }
    if (paths.size > 1) throw invalidHandoff();
    if (!paths.size) return { managed: false };
    const [ticketDir] = paths;
    const entry = this.#mounted.get(ticketDir);
    const pending = this.#pending.get(ticketDir);
    if (pending && matches(pending)) {
      pending.controller.abort();
      await pending.pending.catch(() => {});
    }
    const partial = this.#partial.get(ticketDir);
    if (partial && matches(partial)) await this.#cleanupPartial(ticketDir, partial);
    // A newer turn may have reused the ticket directory during cancellation.
    if (!entry || this.#mounted.get(ticketDir) !== entry || !matches(entry)) return { managed: true, checkpoints: [] };
    // Different departments can pause the same work in the same millisecond.
    const saveWipEpoch = (scope.saveWipEpoch ?? Date.now()) + '-' + entry.mountId;
    return this.unmountTicketSlots(ticketDir, { assignmentId: entry.assignmentId, saveWipEpoch });
  }

  suspendTicketSlots(input, options) { return this.pauseTicketSlots(input, options); }

  async unmountTicketSlots(ticketDir, { saveWipEpoch, publish = false, assignmentId } = {}) {
    const entry = this.#mounted.get(ticketDir);
    if (!entry || assignmentId && assignmentId !== entry.assignmentId) return { managed: false };
    if (entry.staging) await entry.staging.catch(() => {});
    if (entry.committing) {
      const committed = await entry.committing;
      if (this.#mounted.get(ticketDir) !== entry) return committed;
    }
    if (entry.releasing) return entry.releasing;
    if (saveWipEpoch !== undefined && !/^[\w-]+$/.test(String(saveWipEpoch))) throw new Error('暂停编号无效。');
    entry.releasing = this.#unmount(ticketDir, entry, saveWipEpoch, publish).catch(error => {
      entry.releasing = undefined;
      if (entry.revoked) this.#boundCleanup(ticketDir, entry, error);
      throw error;
    });
    return entry.releasing;
  }

  async #releaseCheckout(leaseId, saved) {
    // Reuse the journaled ref, including an unchanged candidate, so the
    // pool revalidates the same bytes under its exclusive removal fence.
    const result = await this.pool.releaseSlot(leaseId, {
      saveWipToRef: saved?.wipRef, saved, killSubprocesses: true, scrub: true,
    });
    if (!result || saved && (result.wipRef !== saved.wipRef || result.wipCommitSha !== saved.wipCommitSha))
      throw new Error('工作目录已改变，无法确认保存结果。');
  }

  async #unmount(ticketDir, entry, epoch, publish) {
    const { instanceId, ticketId, workRef, leases, mountId } = entry;
    if (!entry.promoted && entry.wipRef) {
      const committed = this.store.db.prepare(`SELECT candidateId,coordinates,checkpoints FROM candidate_publication
        WHERE mountId=? AND state='committed' AND (json_extract(checkpoints,'$[0].wipRef')=?
        OR 'refs/sj/wip/' || workRef || '/after-' || candidateId=?)`)
        .get(mountId, entry.wipRef, entry.wipRef);
      if (committed) {
        entry.promoted = JSON.parse(committed.coordinates).codeCoordinates;
        entry.promotedId = committed.candidateId;
        entry.promotedCheckpoints = JSON.parse(committed.checkpoints);
      }
    }
    const publishing = publish && !entry.promoted && leases.some(lease => lease.repoAccessRole !== 'read-verify');
    if (publishing) checkPublicationSize(leases);
    if (publish && epoch === undefined) epoch = mountId;
    const db = this.store.db;
    const wipRef = entry.wipRef ?? (epoch === undefined ? undefined : 'refs/sj/wip/' + workRef + '/' + epoch);
    if (wipRef && !entry.wipRef && !entry.checkpoints) {
      this.store.beginTicketSuspend(ticketDir, mountId, wipRef, leases.map(lease =>
        ({ ...coordinates(lease), projectKey: lease.projectKey })));
      entry.wipRef = wipRef;
    }
    const drained = entry.revoke?.();
    entry.revoked = true;
    removeLinks(entry.links);
    await drained;
    // A failed second repo must never replace the last complete checkpoint
    // with only the first. Retrying uses the same refs and still owns the slots.
    if (!entry.checkpoints) {
      const saved = entry.saved ??= new Map();
      const checkpoints = [];
      if (wipRef) for (const { leaseId, projectKey, commitSha, repoId, alias } of leases) {
        // Inspect only for cleanup, after revocation and process shutdown.
        // Never overwrite the version named by the report.
        const published = entry.promotedCheckpoints?.find(item => item.repoId === repoId && item.leaseId === leaseId);
        const result = saved.get(leaseId) ?? await this.pool.saveSlotWip(leaseId, wipRef, { reuseIfUnchanged: published });
        const reused = published && result?.wipRef === published.wipRef && result.wipCommitSha === published.wipCommitSha;
        if (!result || !reused && result.wipRef !== wipRef || !oid.test(result.wipCommitSha))
          throw new Error('无法确认仓库改动已保存。');
        saved.set(leaseId, result);
        this.store.recordTicketCheckpoint(mountId, [...saved].map(([leaseId, value]) =>
          ({ leaseId, wipRef: value.wipRef, wipCommitSha: value.wipCommitSha })));
        checkpoints.push({ projectKey, commitSha, repoId, alias, wipRef: result.wipRef, wipCommitSha: result.wipCommitSha });
      }
      this.store.finishTicketCheckpoint(ticketDir, mountId, checkpoints, entry.promotedId);
      entry.checkpoints = checkpoints;
    }
    const { checkpoints } = entry;
    const released = entry.released ??= new Set();
    const results = await Promise.allSettled(leases.map(async lease => {
      if (released.has(lease.leaseId)) return;
      await this.#releaseCheckout(lease.leaseId, entry.saved.get(lease.leaseId));
      released.add(lease.leaseId);
    }));
    const failed = results.filter(item => item.status === 'rejected');
    if (failed.length) throw cleanupFailure(failed.map(row => row.reason), '部分仓库未能归还，请检查工作目录。');
    // Expose one complete handoff only after every repository has been saved.
    // Retries reuse the immutable revisions already written by this mount.
    const codeCoordinates = entry.promoted ?? [];
    const snapshots = [];
    if (publishing && checkpoints.length) {
      for (const lease of leases) {
        const checkpoint = checkpoints.find(item => item.repoId === lease.repoId);
        const { coordinate, snapshot } = await this.#publish(entry, lease, checkpoint);
        codeCoordinates.push(coordinate);
        snapshots.push(snapshot);
      }
    }
    const encoded = encodeCoordinates(codeCoordinates);
    // Direct publications lack a candidate to reconstruct missing siblings
    // from, so retain the full set if even one checkout is not covered.
    const covered = publishing && snapshots.length === leases.length &&
      deliveredCheckpoints(snapshots, codeCoordinates).length === leases.length;
    this.store.transaction(() => {
      if (publish && !entry.promoted) this.#recordPublication(db, ticketDir, entry, codeCoordinates, encoded);
      const changed = db.prepare(`UPDATE ticket_workspaces SET mountId=NULL,
        checkpoint=CASE WHEN ? THEN NULL ELSE checkpoint END,
        checkpointMountId=CASE WHEN ? THEN NULL ELSE checkpointMountId END WHERE ticketDir=? AND mountId=?`)
        .run(covered ? 1 : 0, covered ? 1 : 0, ticketDir, mountId);
      if (!changed.changes) throw new Error('工单的工作目录已改变，无法确认保存结果。');
      db.prepare('DELETE FROM ticket_suspend_journal WHERE ticketDir=? AND mountId=? AND releasing=1')
        .run(ticketDir, mountId);
    });
    this.#mounted.delete(ticketDir);
    if (entry.promotedId) this.store.retirePublishedCheckpoints(entry.promotedId);
    writeManifest(ticketDir, { instanceId, ticketId, workRef, leases: [], checkpoints, codeCoordinates });
    return { managed: true, checkpoints, codeCoordinates };
  }

  #observedBases(entry, lease) {
    const { workRef, instanceId, assignmentId } = entry;
    const { db } = this.store;
    if (!assignmentId || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='external_operations'").get()) return [];
    const rows = db.prepare(`SELECT expectedAfterJson, resultJson FROM external_operations
      WHERE workRef=? AND repoId=? AND orgId=? AND assignmentId=?
        AND kind IN ('git_push', 'gh_pr_create', 'gh_pr_edit') AND state='observed' ORDER BY rowid DESC`)
      .all(workRef, lease.repoId, instanceId, assignmentId);
    const observed = [];
    for (const { expectedAfterJson, resultJson } of rows) {
      let after;
      try { after = JSON.parse(expectedAfterJson); } catch { continue; }
      if (typeof after?.baseSha !== 'string' || !oid.test(after.baseSha) || typeof after.base !== 'string') continue;
      const opBase = after.base.replace(/^refs\/heads\//, '');
      if (!opBase || lease.baseBranch && opBase !== lease.baseBranch) continue;
      // The number assigned on creation is normally only in the observed result.
      let result;
      try { result = resultJson ? JSON.parse(resultJson) : undefined; } catch {}
      const rawPr = result?.number ?? result?.evidence?.number ?? result?.prNumber ?? result?.evidence?.prNumber
        ?? after.number ?? after.prNumber;
      const prNumber = rawPr != null && rawPr !== '' && Number.isSafeInteger(Number(rawPr)) && Number(rawPr) > 0
        ? Number(rawPr) : undefined;
      observed.push({ headSha: after.headSha, baseSha: after.baseSha, prNumber });
    }
    return observed;
  }

  async #resolvePublishedBaseSha(hub, entry, lease, headSha, initialBaseSha) {
    const observed = this.#observedBases(entry, lease);
    const validBase = candidate => validPublishedBase(hub, candidate, headSha, initialBaseSha);
    // An edit for this head can explicitly restore the original base.
    for (const row of observed) {
      if (row.headSha === headSha && await validBase(row.baseSha)) return row.baseSha;
    }
    // Only a valid observation supersedes older operations on the same PR
    // or commit. A reset supersedes them even when it adds no forward base.
    const seenHeads = new Set(), seenPrs = new Set(), kept = [];
    for (const row of observed) {
      if (row.headSha === headSha) continue;
      const hasHead = typeof row.headSha === 'string' && oid.test(row.headSha);
      if (hasHead && !await isAncestor(hub, row.headSha, headSha)) continue;
      // A superseded PR observation still links its head to an older push,
      // and an already superseded head can identify an older PR.
      if (row.prNumber != null && seenPrs.has(row.prNumber)) {
        if (hasHead) seenHeads.add(row.headSha);
        continue;
      }
      if (hasHead && seenHeads.has(row.headSha)) {
        if (row.prNumber != null) seenPrs.add(row.prNumber);
        continue;
      }
      if (!await validBase(row.baseSha)) continue;
      if (hasHead) seenHeads.add(row.headSha);
      if (row.prNumber != null) seenPrs.add(row.prNumber);
      kept.push({ baseSha: row.baseSha, headSha: row.headSha, hasHead });
    }
    // A reset also supersedes PR-less pushes on its ancestry. Keep independent
    // lines of a merge and observations without a comparable head.
    const maximal = [];
    for (const record of kept) {
      let superseded = false;
      if (record.hasHead) {
        for (const other of kept) {
          if (other.hasHead && other.headSha !== record.headSha && await isAncestor(hub, record.headSha, other.headSha)) {
            superseded = true;
            break;
          }
        }
      }
      if (!superseded) maximal.push(record);
    }
    const forward = maximal.filter(row => row.baseSha !== initialBaseSha).map(row => row.baseSha);
    const upstream = await upstreamMergeBase(hub, lease, headSha);
    let best = upstream && upstream !== initialBaseSha && await validBase(upstream) ? upstream : undefined;
    for (const candidate of forward) {
      if (!best || (best !== candidate && await isAncestor(hub, best, candidate))) best = candidate;
    }
    return best ?? initialBaseSha;
  }

  async #restoredBaseSha(hub, entry, lease, headSha, history, readOnly) {
    // The preview base belongs to a different history. Check the restored
    // commit itself before reusing a comparison from an older publication.
    if (!readOnly) {
      for (const row of this.#observedBases(entry, lease)) {
        if (row.headSha === headSha && await validPublishedBase(hub, row.baseSha, headSha))
          return { baseSha: row.baseSha, exactObserved: true };
      }
    }
    for (const row of history.toReversed()) {
      const base = row.taskBaseSha ?? row.baseSha;
      if (oid.test(base) && base !== headSha && await isAncestor(hub, base, headSha))
        return { baseSha: base, exactObserved: false };
    }
    if (!readOnly) {
      const mb = await upstreamMergeBase(hub, lease, headSha);
      if (mb && mb !== headSha && await isAncestor(hub, mb, headSha)) return { baseSha: mb, exactObserved: false };
    }
    return { baseSha: headSha, exactObserved: false };
  }

  /** Resolve the full task comparison and, only when needed, the base of the new revision. */
  async #publicationRange(hub, entry, lease, headSha) {
    const { commitSha, coordinate, projectKey } = lease;
    const readOnly = lease.repoAccessRole === 'read-verify';
    let initialBaseSha = coordinate?.baseSha ?? commitSha;
    const followsCheckout = headSha === commitSha || await isAncestor(hub, commitSha, headSha);
    // Follow the restored checkout through later commits. Edits continuing
    // the preview itself still belong to the preview's base.
    const restoreCheckout = coordinate && coordinate.headSha !== commitSha
      ? followsCheckout && (headSha === commitSha || !await isAncestor(hub, coordinate.headSha, headSha))
      : headSha === commitSha && initialBaseSha !== commitSha && !await isAncestor(hub, initialBaseSha, commitSha);
    if (restoreCheckout) {
      const history = this.store.listRevisions(entry.workRef).filter(row =>
        row.kind === 'git-tree' && row.repoKey === projectKey && row.headSha === commitSha);
      const { baseSha, exactObserved } = await this.#restoredBaseSha(hub, entry, lease, commitSha, history, readOnly);
      if (headSha === commitSha) {
        if (readOnly || baseSha === headSha || (!exactObserved && history.length)) return { baseSha };
        return { baseSha, publishBaseSha: baseSha };
      }
      // With no earlier comparison the restored checkout itself is the
      // starting point for new work. The preview may be on another branch.
      initialBaseSha = baseSha;
    }
    const baseSha = readOnly ? initialBaseSha : await this.#resolvePublishedBaseSha(hub, entry, lease, headSha, initialBaseSha);
    if (headSha === commitSha && baseSha === initialBaseSha) return { baseSha };
    // Only an uninterrupted chain can describe this revision as an increment
    // from the mounted commit. A rebase may have replaced it altogether.
    const commitIsAncestor = baseSha === initialBaseSha && followsCheckout
      && (initialBaseSha === commitSha || await isAncestor(hub, initialBaseSha, commitSha));
    return { baseSha, publishBaseSha: commitIsAncestor ? commitSha : baseSha };
  }

  async #publish(entry, lease, checkpoint, revisions) {
    const { workRef, mountId } = entry;
    const { projectKey, commitSha, wipRef, wipCommitSha, alias, repoId } = checkpoint;
    const hub = join(this.store.dataRoot, 'repos', projectKey + '.git');
    // A clean, committed checkout keeps the producer's real Git commit. An
    // unfinished change uses the saved tree instead of dropping those bytes.
    const [head, headTree, savedTree] = (await gitRun(hub, ['rev-parse', wipCommitSha + '^1',
      wipCommitSha + '^1^{tree}', wipCommitSha + '^{tree}'])).trim().split('\n');
    const snapshot = { ...checkpoint, repoAccessRole: lease.repoAccessRole, headSha: head, treeSha: savedTree };
    const readOnly = lease.repoAccessRole === 'read-verify';
    const headSha = await this.pool.publishSlotSubmodules({
      projectKey, workRef, wipRef, wipCommitSha, commitSha, slotPath: lease.slotPath, source: lease.source, readOnly,
      headSha: readOnly ? commitSha : headTree === savedTree ? head : wipCommitSha,
    });
    const treeSha = (await gitRun(hub, ['rev-parse', headSha + '^{tree}'])).trim();
    const { baseSha: effectiveBaseSha, publishBaseSha } = await this.#publicationRange(hub, entry, lease, headSha);
    const result = revisionCoordinate(lease, headSha, treeSha, effectiveBaseSha);
    if (publishBaseSha === undefined) {
      const prior = lease.coordinate;
      const coordinate = prior?.baseSha === effectiveBaseSha && prior.headSha === headSha && prior.treeSha === treeSha
        ? prior : result;
      return { coordinate, snapshot };
    }
    const parentRevSha = publishBaseSha;
    const changed = (await gitRun(hub, ['diff', '--name-only', '-z', publishBaseSha, headSha, '--'])).split('\0').filter(Boolean);
    if (changed.some(name => /(^|\/)(node_modules|\.venv|venv|playwright-report|test-results|\.sj-runtime|\.env(?:\..*)?)(\/|$)|\.sqlite[^/]*$/i.test(name)))
      throw new Error('有本机配置、依赖或测试数据，已保存改动，请检查后再交付。');
    const version = { repoKey: projectKey, headSha, baseSha: publishBaseSha, taskBaseSha: effectiveBaseSha };
    if (!hasWorkspaceRevision(this.store.listRevisions(workRef), version)) {
      const revision = await this.store.publishRevision({ workRef, ...version, kind: 'git-tree', alias,
        parentRevSha, stageOnly: !!revisions, treeSha,
        changedFiles: changed, sourceBinding: { mountId, repoId, alias, projectId: lease.projectId, sourceKey: projectKey } });
      if (revisions) revisions.push(revision);
    }
    return { coordinate: result, snapshot };
  }

  async prepareTicketWorkspace(input, signal) {
    const { ticketDir, instanceId, ticketId, assignmentId } = input;
    const prior = this.#mounted.get(ticketDir);
    if (prior) {
      if (prior.instanceId !== instanceId || prior.ticketId !== ticketId || prior.assignmentId !== assignmentId ||
          prior.workRef !== input.workRef || prior.releasing) throw new Error('仓库仍在被其他任务使用。');
      // A publication can fail after all checkouts have been returned. A new
      // edit must remount its saved trees, never reuse the detached paths.
      if (prior.checkpoints && prior.released?.size === prior.leases.length)
        await this.unmountTicketSlots(ticketDir, { assignmentId });
    }
    if (!this.#mounted.has(ticketDir)) await this.mountTicketSlots({ ...input, signal });
    if (!this.isMountedWorkspaceActive(input)) throw new Error('仓库或权限已变化，请重新核对本次改动。');
    const entry = this.#mounted.get(ticketDir);
    const { leases, workRef } = entry;
    const prepared = { managed: true, workRef, ...branchBindings(leases),
      repositories: leases.length > 1 ? ['repo', ...leases.map(item => 'repos/' + item.alias)] : ['repo'] };
    const origin = { allocator: this, entry, workRef };
    preparedMounts.set(prepared, origin);
    preparedMounts.set(prepared.repositories, origin);
    return prepared;
  }

  // These operations share the native lifecycle's tracked workspace channel.
  // A malformed publication request must never fall through to a release.
  async releaseTicketWorkspace(input) {
    if (input.publication !== undefined) {
      switch (input.publication) {
        case 'stage': return this.stageTicketWorkspacePublication(input);
        case 'commit': return this.commitTicketWorkspacePublication(input);
        case 'discard': return this.discardTicketWorkspacePublication(input);
        default: throw invalidHandoff();
      }
    }
    const { instanceId, ticketId, assignmentId, ticketDir, outcome } = input;
    const entry = this.#mounted.get(ticketDir);
    const published = () => !!this.store.db.prepare(`SELECT 1 FROM workspace_finalizations
      WHERE ticketDir=? AND instanceId=? AND ticketId=? AND assignmentId=?`).get(ticketDir, instanceId, ticketId, assignmentId);
    if (!entry) return { managed: input.finalize === true && published() };
    if (entry.instanceId !== instanceId || entry.ticketId !== ticketId || entry.assignmentId !== assignmentId) return { managed: false };
    if (input.finalize !== true && !['completed', 'merged'].includes(outcome)) return this.pauseTicketSlots(input);
    const epoch = (input.saveWipEpoch ?? Date.now()) + '-' + entry.mountId;
    const result = await this.unmountTicketSlots(ticketDir, { assignmentId, saveWipEpoch: epoch, publish: true });
    if (input.finalize && !published()) throw new Error('仓库已暂停，请恢复工单后再交付。');
    return result;
  }

  async releaseInstance(instanceId) {
    const pending = [...this.#pending.values()].filter(item => item.instanceId === instanceId);
    for (const item of pending) item.controller.abort();
    await Promise.allSettled(pending.map(item => item.pending));
    const results = await Promise.allSettled([
      ...[...this.#promotions.values()].filter(row => row.instanceId === instanceId).map(row => row.promise),
      ...[...this.#mounted].filter(([, item]) => item.instanceId === instanceId)
        .map(([ticketDir, entry]) => this.releaseTicketWorkspace({ ...entry, ticketDir })),
      ...[...this.#partial].filter(([, item]) => item.instanceId === instanceId)
        .map(([ticketDir, entry]) => this.#cleanupPartial(ticketDir, entry)),
    ]);
    const failures = results.filter(r => r.status === 'rejected').map(r => r.reason);
    if (failures.length) throw cleanupFailure(failures, '部分工作目录未能归还，请重试。');
  }

  async close() {
    this.#closing = true;
    const ids = new Set([...this.#mounted.values(), ...this.#pending.values(), ...this.#partial.values(),
      ...this.#promotions.values()].map(row => row.instanceId));
    const results = await Promise.allSettled([...ids].map(id => this.releaseInstance(id)));
    const failures = results.filter(r => r.status === 'rejected').map(r => r.reason);
    if (failures.length) throw cleanupFailure(failures, '部分工作目录未能归还，请重试。');
    this.pool.close();
  }
}

// Authenticate the original work against the Gateway, including forwarded
// assignments whose receiving ticket does not itself have a Gateway workRef.
export function originalOrder(config, triggerId) {
  const file = join(config.stateDir, 'jarvis-gateway.sqlite');
  if (!stat(file)?.isFile()) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare(`SELECT c.value FROM commands c JOIN work_links w ON w.command_id=c.id
      WHERE c.trigger_id=? AND c.transport!='rejected' AND w.work_ref=json_extract(c.value,'$.workRef')`).get(triggerId);
    const command = row && JSON.parse(row.value);
    const identity = db.prepare("SELECT value FROM metadata WHERE key='identity'").get();
    if (identity && command?.operation === 'new' && isDeepStrictEqual(command.identity, JSON.parse(identity.value))) return command;
  } finally { db.close(); }
}

function verifiedTicket(config, input) {
  const db = new DatabaseSync(join(config.stateDir, 'orchestrator.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM ticket WHERE id=?').get(input.ticketId);
    const ticket = row && JSON.parse(row.value);
    const assignment = ticket?.assignments.at(-1);
    return ticket && !ticket.ended && !ticket.cancellation && ticket.execution?.directory === input.ticketDir &&
      ticket.origin.triggerId === input.triggerId && ticket.decisionId === input.decisionId &&
      assignment?.id === input.assignmentId && assignment.state !== 'ended' && ticket;
  } finally { db.close(); }
}

function workOriginKey(store, workRef) {
  const normalized = workRef.normalize('NFC').toUpperCase();
  return store?.projectKey ? store.projectKey('work-origin:' + normalized) : normalized;
}

function parsePinnedProjectIds(raw) {
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every(id => typeof id === 'string' && id.length > 0))
    throw new Error('工单项目绑定记录格式无效。');
  return parsed;
}

function readPinnedOrgProjects(store, workRef) {
  const db = store?.db;
  if (!db || !workRef) return;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_origin_projects'").get()) return;
  const row = db.prepare('SELECT projectIds FROM work_origin_projects WHERE workRef=?').get(workOriginKey(store, workRef));
  return row ? parsePinnedProjectIds(row.projectIds) : undefined;
}

function pinOrgProjects(store, workRef, projectIds) {
  const db = store?.db;
  if (!db || !workRef) return projectIds;
  db.exec('CREATE TABLE IF NOT EXISTS work_origin_projects (workRef TEXT PRIMARY KEY, projectIds TEXT NOT NULL)');
  const key = workOriginKey(store, workRef);
  db.prepare('INSERT OR IGNORE INTO work_origin_projects(workRef,projectIds) VALUES (?,?)').run(key, JSON.stringify(projectIds));
  const row = db.prepare('SELECT projectIds FROM work_origin_projects WHERE workRef=?').get(key);
  if (!row) throw new Error('未能写入工单项目绑定记录。');
  return parsePinnedProjectIds(row.projectIds);
}

function selectedProjects(runtime, command, orgNodes, registry) {
  const context = command.origin.userContext ?? {};
  const projectIds = new Set(), matterIds = new Set(), orgIds = new Set();
  for (const tag of context.tags ?? []) {
    if (tag.kind === 'project' && tag.id?.startsWith('proj:')) projectIds.add(tag.id.slice(5));
    if (tag.kind === 'matter' && tag.id?.startsWith('matter:')) matterIds.add(tag.id.slice(7));
    if (tag.kind === 'org' && tag.id?.startsWith('org:')) {
      const id = tag.id.slice(4);
      if (id && id !== 'root') orgIds.add(id);
    }
  }
  for (const item of context.requirementsBatch ?? (context.requirements ? [context.requirements] : [])) matterIds.add(item.matterId);
  const { workRef, origin: { conversationId } } = command;
  const implicit = !projectIds.size && !matterIds.size && !orgIds.size;
  const linked = implicit && workRef && conversationId
    ? runtime.store.mattersForWork?.(workRef, conversationId) : undefined;
  if (implicit && !linked?.length) return [];
  const data = (runtime.store.settingReadOnly?.(PROJECTS_MATTERS_SETTING_ID) ??
    runtime.store.setting(PROJECTS_MATTERS_SETTING_ID)).value ?? {};
  // Historical links outlive the bounded workRefs list. Only a current
  // link in this conversation can select a repository for an untagged order.
  for (const id of linked ?? []) {
    const matter = data.matters?.find(item => item.id === id);
    if (Array.isArray(matter?.workRefs) && matter.workRefs.includes(workRef) &&
        (!matter.conversationId || matter.conversationId === conversationId)) matterIds.add(id);
  }
  for (const id of matterIds) {
    const matter = (data.matters ?? []).find(m => m.id === id);
    if (!matter || (matter.conversationId && matter.conversationId !== command.origin.conversationId))
      throw new Error('工单对应的事项已改变，请重新核对。');
    if (matter.projectId) projectIds.add(matter.projectId);
  }
  if (!projectIds.size && !matterIds.size && orgIds.size) {
    const store = runtime.workspaceHub;
    const pinned = readPinnedOrgProjects(store, command.workRef);
    if (pinned !== undefined) {
      for (const id of pinned) projectIds.add(id);
    } else {
      const systemNodes = runtime.getSystem?.()?.read?.()?.nodes;
      const parentOf = new Map();
      if (orgNodes instanceof Map && orgNodes.size) {
        for (const [id, entry] of orgNodes) parentOf.set(id, entry?.config?.allowedParents?.[0]);
      } else if (Array.isArray(orgNodes) && orgNodes.length) {
        for (const node of orgNodes) parentOf.set(node.id ?? node.instanceId, node.parent ?? node.allowedParents?.[0]);
      } else if (Array.isArray(systemNodes) && systemNodes.length) {
        for (const node of systemNodes) parentOf.set(node.id, node.parent);
      } else if (Array.isArray(runtime.repoOwners) && runtime.repoOwners.length) {
        for (const owner of runtime.repoOwners) parentOf.set(owner.instanceId, owner.parent);
      }
      const orgTreeMap = new Map([...parentOf.entries()].map(([id, parent]) => [id, parent ?? undefined]));
      for (const parent of [...orgTreeMap.values()]) {
        if (parent && !orgTreeMap.has(parent)) orgTreeMap.set(parent, undefined);
      }
      for (const orgId of orgIds) if (!orgTreeMap.has(orgId)) orgTreeMap.set(orgId, undefined);
      const orgTree = [...orgTreeMap.entries()].map(([id, parent]) => ({ id, ...(parent !== undefined && { parent }) }));
      const reg = store?.repositories?.registry ?? runtime.repoRegistry ??
        (registry && !store?.db ? registry : null) ?? (store?.db ? new RepoRegistry(store.db) : null);
      const resolved = new Set();
      for (const orgId of orgIds) {
        const visited = new Set();
        let cyclic = false;
        for (let cur = orgId; cur && cur !== 'root'; cur = parentOf.get(cur)) {
          if (visited.has(cur)) { cyclic = true; break; }
          visited.add(cur);
        }
        if (cyclic) {
          resolved.clear();
          break;
        }
        let effectiveProjects;
        for (let cur = orgId; cur && cur !== 'root'; cur = parentOf.get(cur)) {
          const owned = (data.projects ?? []).filter(project =>
            project.mode !== 'external' && project.defaultOrgId === cur);
          if (!owned.length) continue;
          const accessible = owned.filter(project => {
            const repos = reg?.listProjectRepositories?.(project.id) ?? [];
            if (!repos.length) return true;
            if (!effectiveProjects) {
              try {
                effectiveProjects = new Set((reg.resolveEffectiveOrgRepos?.(orgId, orgTree) ?? [])
                  .filter(repo => repo.repoAccessRole && repo.repoAccessRole !== 'none')
                  .map(repo => repo.projectId));
              } catch {
                effectiveProjects = new Set();
              }
            }
            return effectiveProjects.has(project.id);
          });
          if (accessible.length === 1) resolved.add(accessible[0].id);
          break;
        }
      }
      const pinnedIds = parentOf.size > 0 || resolved.size > 0
        ? pinOrgProjects(store, command.workRef, [...resolved])
        : [];
      for (const id of pinnedIds) projectIds.add(id);
    }
  }
  if (!projectIds.size && !matterIds.size) return [];
  const scopes = collectWorkAssetScopes(data, { projectIds: [...projectIds], matterIds: [...matterIds] });
  for (const projectId of projectIds) {
    if (!scopes.some(s => s.projectKey === projectId))
      scopes.push({ projectId, projectKey: projectId, scopeId: JSON.stringify([projectId, null]), sources: [] });
  }
  return scopes;
}

// A remote-only project also needs an authenticated fetch before a slot
// exists. This temporary read grant is never given to the Worker.
async function fetchRegistered(hub, repo, broker, context, pinned) {
  const prefix = registeredUpstream(repo.repoId);
  const cachedRef = prefix + (repo.defaultBranch ?? 'HEAD');
  await gitRun(hub, ['check-ref-format', cachedRef]);
  return withFileLock(join(hub, 'fetch.lock'), async () => {
    context.signal.throwIfAborted();
    const grant = brokerGrant(context, { ...repo, remoteRole: 'read-verify' },
      { leaseId: randomUUID(), fence: 0 }, () => !context.signal.aborted);
    const token = broker.issueLease(grant);
    try {
      const url = broker.gitUrl(repo.repoId);
      const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_CONFIG_PARAMETERS: undefined, GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'http.' + url + '.extraHeader', GIT_CONFIG_VALUE_0: 'Authorization: Bearer ' + token,
        GIT_CONFIG_KEY_1: 'http.followRedirects', GIT_CONFIG_VALUE_1: 'false',
        GIT_CONFIG_KEY_2: 'http.' + broker.url + '.proxy', GIT_CONFIG_VALUE_2: '' };
      const args = ['fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--atomic'];
      const options = { env, signal: context.signal };
      try {
        await gitRun(hub, [...args, '--prune', url, '+refs/heads/*:' + prefix + '*'], options);
      } catch (error) {
        context.signal.throwIfAborted();
        if (context.checkPermit?.({}) === false || !error.killed && typeof error.code !== 'number') throw invalidHandoff();
        const failure = redactCredentialSecrets(error.stderr, [token]);
        if (/\b(?:401|403|404|410)\b|authentication failed|permission denied|repository .*not found/i.test(failure))
          throw new Error('仓库访问权限已改变，请重新验证 GitHub 账号。');
        if (pinned && !await hasCoordinate(hub, pinned)) throw invalidHandoff();
        const headSha = pinned?.headSha ?? (await gitRun(hub, ['rev-parse', '--verify', cachedRef + '^{commit}']).catch(() => '')).trim();
        if (!headSha) throw new Error('远程同步失败，本机还没有这个版本。');
        return { headSha, offlineFallback: true, warning: '远程同步失败，先使用上次同步的提交。' };
      }
      // Once the fetch succeeded, no missing branch or failed verification
      // may fall back to a stale copy. Only this repository's refs are pruned.
      const advertisement = await gitRun(hub, ['ls-remote', '--symref', '--', url, 'HEAD', 'refs/heads/*'], options)
        .catch(() => { context.signal.throwIfAborted(); throw new Error('无法确认远程分支，请重新同步仓库。'); });
      const explicit = repo.defaultBranchSource === 'explicit';
      const name = explicit ? repo.defaultBranch :
        normalizeDefaultBranch(/^ref: refs\/heads\/([^\t\r\n]+)\tHEAD$/m.exec(advertisement)?.[1]);
      if (!name) throw new Error('无法确认远程仓库的默认分支，请在项目设置中填写分支名称。');
      assertCoordinateFields({ defaultBranch: name });
      const branches = new Map();
      for (const line of advertisement.split(/\r?\n/)) {
        const [sha, ref] = line.split('\t');
        if (oid.test(sha) && ref?.startsWith('refs/heads/')) branches.set(ref.slice('refs/heads/'.length), sha);
      }
      for (const branch of new Set([name, ...(pinned?.branch ? [pinned.branch] : [])])) {
        const live = branches.get(branch);
        if (!live) throw new Error('远程仓库没有指定的分支，请检查项目设置。');
        const local = (await gitRun(hub, ['show-ref', '--verify', '--hash', prefix + branch]).catch(() => '')).trim();
        if (local !== live) throw new Error('同步期间远程分支发生变化，请重新同步仓库。');
      }
      if (pinned && !await hasCoordinate(hub, pinned)) {
        try { await gitRun(hub, [...args, url, pinned.headSha], options); }
        catch { context.signal.throwIfAborted(); throw invalidHandoff(); }
        if (!await hasCoordinate(hub, pinned)) throw invalidHandoff();
      }
      if (!explicit) Object.assign(repo, { defaultBranch: name, defaultBranchSource: 'remote' });
      return { headSha: pinned?.headSha ?? branches.get(name) };
    } finally { broker.revokeLease(token); }
  });
}

async function hasCoordinate(hub, item) {
  if (![item.headSha, item.baseSha].every(sha => typeof sha === 'string' && oid.test(sha))) throw invalidHandoff();
  for (const sha of [item.headSha, item.baseSha]) {
    try { await gitRun(hub, ['cat-file', '-e', sha + '^{commit}']); }
    catch (error) { if (typeof error.code === 'number') return false; throw error; }
  }
  return true;
}

export async function synchronize(hub, repo, broker, context, pinned) {
  const { remoteUrl, userLocalPath } = repo;
  const defaultBranch = sourceBranch(repo);
  if (repo.registered && remoteUrl) {
    if (!broker) throw new Error('无法确认仓库访问权限。');
    if (repo.defaultBranch !== defaultBranch) repo.defaultBranch = defaultBranch;
    return fetchRegistered(hub, repo, broker, context, pinned);
  }
  let remote;
  if (remoteUrl) {
    remote = await syncRemoteRepo(hub, remoteUrl, { branch: defaultBranch });
    context.signal?.throwIfAborted();
    if (!remote.offlineFallback || remote.headSha && (!pinned || await hasCoordinate(hub, pinned))) return remote;
  }
  if (userLocalPath) {
    if (!isAbsolute(userLocalPath) || !stat(join(userLocalPath, '.git'))) throw new Error('项目没有指定独立的 Git 工作目录。');
    const result = await syncLocalRepo(hub, userLocalPath, { branch: pinned ? undefined : defaultBranch });
    if (pinned && !await hasCoordinate(hub, pinned)) throw invalidHandoff();
    return remote ? { ...result, offlineFallback: true, warning: '远程同步失败，先使用本机仓库中的提交。' } : result;
  }
  if (remote) throw new Error('远程同步失败，本机还没有这个版本。');
  throw invalidHandoff();
}

function lookupRemoteGrant(grants, repo) {
  if (!grants) return;
  const matches = item => item && (!item.repoId || item.repoId === repo.repoId) &&
    (!item.projectId || item.projectId === repo.projectId) &&
    (!item.repository && !item.slug || (item.repository ?? item.slug).toLowerCase() === repo.slug?.toLowerCase());
  if (Array.isArray(grants)) {
    const items = grants.filter(item => (item?.repoId || item?.repository || item?.slug) && matches(item));
    if (items.length > 1) throw invalidHandoff();
    return items[0];
  }
  for (const key of [repo.repoId, repo.slug].filter(Boolean)) {
    if (Object.hasOwn(grants, key)) {
      if (!matches(grants[key])) throw invalidHandoff();
      return grants[key];
    }
  }
  if ((grants.repoId || grants.repository || grants.slug) && matches(grants)) return grants;
}

// A delivery category and a writable local project never authorize GitHub.
// Only the authenticated message proof or that order's exact DraftScope can.
function workGrant(command, source, proof) {
  const { origin, draftInstruction, workRef } = command;
  const order = origin.userContext ?? {};
  const read = remoteGrantScope();
  if (!source.registered || source.writePolicy === 'readonly-link' || order.readOnly || origin.source !== 'user' ||
      ['read', 'read-only'].includes(source.accessMode) || ['none', 'read-verify'].includes(source.defaultRole) ||
      ['read-only', 'prior-draft'].includes(draftInstruction?.kind) ||
      [order.workType, proof.workType].some(kind => ['query', 'read', 'review'].includes(kind)) ||
      proof.remoteWriteAuthorized === false) return read;
  const scoped = lookupRemoteGrant(proof.remoteGrants, source);
  if (proof.remoteGrants && !scoped) return read;
  const explicit = proof.userOriginGrant;
  if (explicit?.repoId && explicit.repoId !== source.repoId) return read;
  const draft = draftInstruction?.kind === 'grant' ? draftInstruction.scope : undefined;
  if (draftInstruction?.kind === 'grant' && (!draft || draft.draft !== true ||
      draft.repository?.toLowerCase() !== source.slug?.toLowerCase())) return read;
  if (!draft && !scoped && proof.remoteWriteAuthorized !== true) return read;
  const role = explicit ? grantCeiling(explicit, source, workRef) : undefined;
  const requested = scoped ? grantCeiling(scoped, source, workRef) : role ?? 'branch-write';
  return restrictRemoteGrant(
    { ...scoped, role: requested },
    role && { ...(typeof explicit === 'object' && explicit), role },
    draft && { role: 'branch-write', headBranch: draft.head, baseBranch: draft.base,
      draftOnly: true, allowPush: draft.allowPush === true, allowedActions: ['git_push', 'gh_pr_create'] },
    draftInstruction?.kind === 'remote-only' ? { role: 'branch-write', allowPush: false } : undefined,
    source.defaultRole === 'branch-write' ? 'branch-write' : undefined);
}

// Invoked after the Gateway commits a new command and again before the
// child persists its Trigger. The database identity, selection and original
// order are authoritative even when this call is replayed after a restart.
export function recordWorkspaceOrigin(runtime, config, triggerId, attest, orgNodes) {
  const command = originalOrder(config, triggerId);
  if (!command || command.triggerId !== triggerId || command.origin.source !== 'user') throw invalidHandoff();
  const store = runtime.workspaceHub;
  const proof = attest(command);
  const since = Date.parse(command.receivedAt);
  const scopes = selectedProjects(runtime, command, orgNodes, runtime.repoRegistry);
  const grants = new Map();
  for (const scope of scopes) {
    const project = scope.projectKey;
    const assets = store.getProjectAssets(project);
    const row = store.db.prepare('SELECT updatedAt FROM project_assets WHERE projectKey=?')
      .get(store.projectKey?.(project) ?? project);
    const registered = runtime.repoRegistry.listProjectRepositories(project);
    const { sources } = mergeGitSources(scope.sources.filter(s => s.kind === 'git'), registered, registered, assets);
    for (const source of sources) {
      if (!source.registered) continue;
      const fresh = Number.isFinite(since) && !(row?.updatedAt > since) && source.updatedAt <= since;
      grants.set(source.repoId, fresh ? workGrant(command, source, proof) : remoteGrantScope());
    }
  }
  if (grants.size) store.transaction(() => {
    store.checkWorkProfile?.(command.workRef, true);
    for (const [repoId, remoteGrant] of grants) store.recordWorkRepoGrant({
      workRef: command.workRef, originId: command.id, repoId, remoteGrant });
  });
  return proof.offlineSourceExports ? { offlineSourceExports: proof.offlineSourceExports } : {};
}

function githubIdentity(source) {
  const ref = source.remoteUrl ?? source.repositoryUrl ?? source.url ?? source.slug;
  return ref?.match(/^(?:(?:https:\/\/|ssh:\/\/git@)github\.com\/|git@github\.com:)?([^/:]+\/[^/]+?)\/?$/i)?.[1]
    .replace(/\.git$/i, '').toLowerCase();
}

export function mergeGitSources(sources, registered, permitted, assets) {
  const remaining = new Set(registered), merged = [];
  // Resolve declarations before applying the org filter. In particular a
  // second, optional source cannot make a required repository disappear.
  const match = asset => {
    const identity = githubIdentity(asset);
    const local = asset.localCheckoutPath ?? asset.localPath;
    const matches = registered.filter(repo => repo.alias.toLowerCase() === asset.alias?.toLowerCase() ||
      repo.repoId === asset.repoId || identity === repo.slug.toLowerCase() || local && local === repo.localCheckoutPath);
    if (matches.length > 1 || matches.length && (identity && matches[0].slug.toLowerCase() !== identity ||
        asset.repoId && matches[0].repoId !== asset.repoId ||
        (asset.remoteUrl || asset.repositoryUrl || asset.url) && !identity ||
        local && matches[0].localCheckoutPath && matches[0].localCheckoutPath !== local))
      throw new Error('项目来源和登记的仓库不一致，请核对仓库地址和别名。');
    return matches[0];
  };
  const policies = new Map();
  for (const item of [...(assets?.repositories ?? []), assets?.repositoryUrl]) {
    if (!item) continue;
    const declaration = typeof item === 'string' ? { repositoryUrl: item } : item;
    const repo = match(declaration);
    if (!repo) {
      if (declaration.required) throw new Error('项目所需的仓库尚未登记，请检查仓库地址和账号。');
      continue;
    }
    const prior = policies.get(repo);
    policies.set(repo, { ...prior, ...declaration, required: prior?.required === true || declaration.required });
  }
  const add = (repo, asset) => {
    if (!remaining.delete(repo)) throw new Error('同一仓库对应多个项目来源，请核对仓库别名。');
    const policy = policies.get(repo);
    const required = repo.required === true || asset?.required === true || policy?.required === true;
    const effective = permitted.find(item => item.repoId === repo.repoId && item.repoAccessRole !== 'none');
    if (!effective) {
      if (required || asset && asset.required !== false) throw new Error('这个部门没有使用项目所需仓库的权限，请检查仓库设置。');
      return;
    }
    merged.push({ ...asset, ...effective, registered: true, localPath: repo.localCheckoutPath ?? asset?.localPath,
      ...(required && { required: true }),
      defaultRole: policy?.defaultRole ?? effective.defaultRole ?? asset?.defaultRole,
      accessMode: policy?.accessMode ?? effective.accessMode ?? asset?.accessMode });
  };
  for (const asset of sources) {
    const repo = match(asset);
    if (repo) add(repo, asset);
    else if (asset.required && githubIdentity(asset)) throw new Error('项目所需的仓库尚未登记，请检查仓库地址和账号。');
    else if (asset.localPath || asset.remoteUrl) merged.push(asset);
    else if (asset.required !== false) throw new Error('缺少项目所需的仓库，请填写本机路径或仓库地址。');
  }
  for (const repo of remaining) add(repo);
  if (registered.length && !merged.length) throw new Error('这个部门没有使用项目仓库的权限。');
  return { sources: merged, multi: registered.length + merged.filter(s => !s.registered).length > 1 };
}

// Resolve the same host-owned project selection used at checkout. A delegation
// may name a commit, but cannot select a different account or a higher role.
export function dispatchRepositories(runtime, origin, triggerId, orgId, nodes, registry) {
  const command = originalOrder(origin, triggerId);
  if (!command) return { repoRequests: [], requiresRepository: false };
  const { workRef } = command, store = runtime.workspaceHub;
  const scopes = selectedProjects(runtime, command, nodes, registry);
  const repoRequests = new Map();
  const permitted = scopes.length ? registry?.resolveEffectiveOrgRepos(orgId, nodes) ?? [] : [];
  for (const scope of scopes) {
    const projectId = scope.projectKey;
    const { sources } = mergeGitSources(scope.sources.filter(s => s.kind === 'git'),
      registry?.listProjectRepositories(projectId) ?? [], permitted.filter(r => r.projectId === projectId),
      store.getProjectAssets(projectId));
    for (const repo of sources) {
      if (!repo.registered) continue;
      const { repoId, credentialId, required, accessMode, writePolicy, defaultRole } = repo;
      const profile = credentialId && registry.getCredentialProfile(credentialId);
      const original = store.workRepoGrant(workRef, repoId, command.id);
      repoRequests.set(repoId, { orgId, projectId, workRef, repoId, required, accessMode, writePolicy, defaultRole,
        action: 'read', userOriginGrant: original?.role ?? 'read-verify', birthRepoGrant: 'read-verify',
        parentChainGrant: repo.parentChainGrant, orgRepoPolicy: repo,
        credentialRevision: [credentialId, profile?.updatedAt, profile?.verifiedPull] });
    }
  }
  return { workRef, requiresRepository: repoRequests.size > 0, repoRequests: [...repoRequests.values()] };
}

async function scopedRepositories(store, scopes, { config, orgTree, since, tools, registry, context, getBroker, codeCoordinates, command }) {
  if (codeCoordinates != null) encodeCoordinates(codeCoordinates);
  const canRead = tools.includes('read') && config.workerTools.includes('read');
  const canWrite = ['write', 'edit'].some(name => tools.includes(name) && config.workerTools.includes(name));
  const permitted = registry?.resolveEffectiveOrgRepos(config.instanceId, orgTree) ?? [];
  const planned = new Map();
  for (const scope of scopes) {
    const id = scope.projectKey, qualified = store.projectKey?.(id) ?? id;
    const assets = normalizeAssetBranches(store.getProjectAssets(id) ?? {});
    const lastChange = store.db.prepare('SELECT updatedAt FROM project_assets WHERE projectKey=?').get(qualified);
    if (!Number.isFinite(since) || lastChange?.updatedAt > since ||
        !isDeepStrictEqual(assets?.sources ?? [], scope.sources) ||
        !isDeepStrictEqual(assets?.repositories ?? [], scope.repositories ?? []) ||
        assets?.repositoryUrl !== scope.repositoryUrl) throw new Error('交办后项目来源有变化，请核对后重新交办。');
    const registeredRepos = registry?.listProjectRepositories(id) ?? [];
    const { sources, multi } = mergeGitSources(scope.sources.filter(s => s.kind === 'git'), registeredRepos,
      permitted.filter(r => r.projectId === id), assets);
    const changed = registeredRepos.length && orgTree.some(node => registry.getOrgRepoPolicy(node.id, id)?.updatedAt > since);
    if (sources.length && !canRead) throw new Error('这个工单没有读取项目仓库的权限。');
    for (const source of sources) {
      const { alias, localPath, remoteUrl } = source;
      const projectKey = source.repoId ?? source.repoKey ?? scope.repoKey ?? (multi
        ? 'source-' + hash([qualified, alias, remoteUrl ?? localPath]).slice(0, 24) : qualified);
      if (source.registered && changed && !store.db.prepare('SELECT 1 FROM ticket_birth_grants WHERE instanceId=? AND ticketId=? AND repoId=?')
        .get(config.instanceId, context.ticketId, source.repoId)) throw new Error('仓库权限已改变，请重新交办。');
      if (source.registered && source.updatedAt > since) throw new Error('交办后项目仓库有变化，请重新交办。');
      const profile = source.credentialId && registry.getCredentialProfile(source.credentialId);
      if (source.registered && source.required && !profile?.verifiedPull)
        throw new Error('请先为项目所需的仓库选择可读取它的 GitHub 账号。');
      if (source.credentialId && !profile?.verifiedPull) throw new Error('请先确认 GitHub 账号能读取这个仓库。');
      if (planned.has(projectKey)) {
        const prior = planned.get(projectKey);
        if (prior.projectId !== id || prior.alias !== alias || prior.remoteUrl !== remoteUrl || prior.userLocalPath !== localPath)
          throw invalidHandoff();
        continue;
      }
      const writable = canWrite && source.writePolicy !== 'readonly-link';
      const remoteRole = !writable || !source.registered || profile && !profile.verifiedPush ||
        ['read-only', 'read'].includes(source.accessMode) || ['none', 'read-verify'].includes(source.defaultRole)
        ? 'read-verify' : source.repoAccessRole;
      const binding = context.authorization?.repoRoles?.[projectKey];
      const original = source.registered && store.workRepoGrant(command.workRef, projectKey, command.id);
      const remoteGrant = original || remoteGrantScope();
      const birth = original && registry.getOrgRepoPolicy(config.instanceId, id)
        ? restrictRemoteGrant(original, remoteRole, binding?.birthRepoGrant, context.birthRepoGrant)
        : remoteGrantScope();
      planned.set(projectKey, { ...source, projectKey, projectId: id, repoId: projectKey, writable, remoteRole,
        repoAccessRole: writable ? 'branch-write' : 'read-verify', userLocalPath: localPath, env: scope.env?.extra,
        userOriginGrant: remoteGrant.role, remoteGrant, birthRepoGrant: birth, boundPrBranch: remoteGrant.headBranch });
    }
  }
  // Check the entire selection before creating a bare hub, synchronizing a
  // remote or taking the first slot in a multi-project order.
  if (!planned.size) return [];
  const repos = validateRepos([...planned.values()]).map(repo => authorizeMount(store, context, repo));
  for (const repo of repos) {
    repo.taskBranch = taskBranch(context.workRef, repo, repos);
    const { projectKey } = repo;
    const hubDir = await ensureBareHub(store.dataRoot, projectKey);
    if (repo.registered && repo.bareHubPath !== hubDir) {
      const result = store.db.prepare('UPDATE project_repositories SET bareHubPath=? WHERE repoId=? AND updatedAt=?')
        .run(hubDir, repo.repoId, repo.updatedAt);
      if (!result.changes) throw invalidHandoff();
    }
    const pinned = codeCoordinates?.find(item => item.repoId === projectKey);
    const discoverBranch = repo.registered && repo.defaultBranchSource !== 'explicit';
    const sync = pinned && !pinned.branch && !discoverBranch && await hasCoordinate(hubDir, pinned) ? {}
      : await synchronize(hubDir, repo, repo.registered && await getBroker(), context, pinned);
    if (discoverBranch && repo.defaultBranchSource === 'remote' && !sync.offlineFallback) {
      const saved = store.db.prepare(`UPDATE project_repositories SET defaultBranch=?,defaultBranchSource='remote'
        WHERE repoId=? AND updatedAt=? AND defaultBranchSource <> 'explicit'`)
        .run(repo.defaultBranch, repo.repoId, repo.updatedAt);
      if (!saved.changes) throw invalidHandoff();
    }
    const commitSha = pinned?.headSha ?? sync.headSha;
    if (!commitSha) throw new Error('没有找到项目仓库的可用版本。');
    if (pinned && !await hasCoordinate(hubDir, pinned)) throw invalidHandoff();
    Object.assign(repo, { hubDir, commitSha, offlineFallback: sync.offlineFallback, warning: sync.warning,
      lightweightReadOnly: !repo.writable && !['bash', 'pwsh'].some(name => tools.includes(name)) });
  }
  return repos;
}

function readHandoffTicket(config, ticketId, read) {
  const db = new DatabaseSync(join(config.stateDir, 'orchestrator.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    const row = db.prepare('SELECT value FROM ticket WHERE id=?').get(ticketId);
    const ticket = row && JSON.parse(row.value);
    if (!ticket || ticket.id !== ticketId) throw invalidHandoff();
    return read(db, ticket);
  } finally { db.close(); }
}

function checkHandoffOrigin(db, ticket, instanceId, origin, command) {
  const basis = ticket.mandate?.basis;
  if (basis?.via !== 'delegation') {
    if (origin.originInstanceId !== instanceId || ticket.origin.triggerId !== command.triggerId) throw invalidHandoff();
    return;
  }
  const row = db.prepare('SELECT value FROM trigger WHERE id=?').get(ticket.origin.triggerId);
  const trigger = row && JSON.parse(row.value);
  const source = trigger?.meta?.taskContext?.source;
  const root = trigger?.meta?.delegationConstraints?.[0]?.parentInstanceId ?? basis.delegation.parentInstanceId;
  if (trigger?.source !== 'delegation' || trigger.meta.delegationId !== basis.delegation.delegationId ||
      trigger.actor?.id !== basis.delegation.parentInstanceId || root !== origin.originInstanceId ||
      source?.kind !== 'jarvis' || source.triggerId !== command.triggerId ||
      source.origin?.deploymentId !== command.identity.deploymentId || source.origin?.principalId !== command.identity.principalId ||
      source.origin?.conversationId !== command.origin.conversationId || source.origin?.userMessageId !== command.origin.userMessageId)
    throw invalidHandoff();
}

// A task without a project never asks for a checkout. Resolve its report
// from the persisted ticket and original gateway command, not report fields.
export function reportedWorkRef(config, instances, ticketId, assignmentId, { active = false } = {}) {
  return readHandoffTicket(config, ticketId, (db, ticket) => {
    const current = ticket.assignments.at(-1);
    if (!ticket.assignments.some(row => row.id === assignmentId && row.report?.state === 'ready') &&
        !(active && !ticket.ended && current?.id === assignmentId && current.state !== 'ended')) return;
    const basis = ticket.mandate?.basis;
    let originInstanceId = config.instanceId, originTriggerId = ticket.origin.triggerId;
    if (basis?.via === 'delegation') {
      const row = db.prepare('SELECT value FROM trigger WHERE id=?').get(originTriggerId);
      const meta = row && JSON.parse(row.value).meta;
      originInstanceId = meta?.delegationConstraints?.[0]?.parentInstanceId ?? basis.delegation.parentInstanceId;
      originTriggerId = meta?.taskContext?.source?.triggerId;
    }
    const owner = instances.get(originInstanceId)?.config;
    if (!owner || !originTriggerId?.startsWith('jarvis:')) return;
    const command = originalOrder(owner, originTriggerId);
    if (!command) return;
    checkHandoffOrigin(db, ticket, config.instanceId, { originInstanceId, originTriggerId }, command);
    return command.workRef;
  });
}

// Follow only the completed outgoing bindings of this ticket. In particular,
// a second branch of the same root work may have published a newer commit
// that this coordinator never requested. Keep read-only review rounds
// transparent by looking back to the last actual producer.
function predecessorCoordinates({ store, instances, command, origin }, config, db, ticket, before, depth = 0) {
  if (depth >= 60) throw invalidHandoff();
  const prior = ticket.assignments.slice(0, before).reverse();
  const handoff = store.db.prepare(`SELECT coordinates FROM workspace_code_handoffs
    WHERE workRef=? AND instanceId=? AND ticketId=? AND assignmentId=?`);
  const coordinates = (instanceId, ticketId, assignmentId) => {
    const row = handoff.get(command.workRef, instanceId, ticketId, assignmentId);
    return row && JSON.parse(row.coordinates).codeCoordinates;
  };
  for (const assignment of prior) {
    if (assignment.state !== 'ended') continue;
    const local = coordinates(config.instanceId, ticket.id, assignment.id);
    if (local && (!assignment.endedReason || ['continuedAfterReview', 'completed', 'retried'].includes(assignment.endedReason))) return local;
    if (assignment.endedReason && assignment.endedReason !== 'continuedAfterReview') continue;
    const results = [];
    const targets = assignment.executionTargets?.length > 1 ? assignment.executionTargets : [undefined];
    for (const target of targets) {
      // Same deterministic key as DelegationExecutor.name. Supplemental help
      // bindings and unrelated parallel work cannot match this identity.
      const key = hash(target ? [ticket.id, assignment.id, target] : [ticket.id, assignment.id]).slice(0, 32);
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get('process-delegation:out:' + key);
      if (!row) continue;
      const { request, snapshot, supply, replacement } = JSON.parse(row.value);
      if (supply || replacement || snapshot?.status !== 'completed') continue;
      if (request.parentTicketId !== ticket.id || request.parentDecisionId !== ticket.decisionId ||
          request.parentAssignmentId !== assignment.id || request.delegationId !== snapshot.delegationId ||
          request.targetInstanceId !== snapshot.childInstanceId || target && target !== snapshot.childInstanceId ||
          request.taskContext?.source?.triggerId !== command.triggerId || snapshot.parentTicketId !== ticket.id ||
          snapshot.parentAssignmentId !== assignment.id || !snapshot.ticketId || !snapshot.assignmentId) throw invalidHandoff();
      let result = coordinates(snapshot.childInstanceId, snapshot.ticketId, snapshot.assignmentId);
      const child = instances?.get(snapshot.childInstanceId)?.config;
      if (!result && child) {
        result = readHandoffTicket(child, snapshot.ticketId, (childDb, childTicket) => {
          const link = childTicket.mandate?.basis?.delegation;
          const index = childTicket.assignments.findIndex(item => item.id === snapshot.assignmentId);
          if (index < 0 || link?.delegationId !== snapshot.delegationId || link.parentInstanceId !== config.instanceId ||
              link.parentTicketId !== ticket.id || link.parentAssignmentId !== assignment.id ||
              link.parentDecisionId !== ticket.decisionId) throw invalidHandoff();
          checkHandoffOrigin(childDb, childTicket, child.instanceId, origin, command);
          return predecessorCoordinates({ store, instances, command, origin }, child, childDb, childTicket, index + 1, depth + 1);
        });
      }
      if (result) results.push(result);
    }
    if (results.some(result => !isDeepStrictEqual(result, results[0]))) throw invalidHandoff();
    if (results.length) return results[0];
  }
}

export function handoffForTicket(runtime, config, input, orgTree, instances) {
  const store = runtime?.workspaceHub;
  const origin = input.workspaceOrigin ?? { originInstanceId: config.instanceId, originTriggerId: input.ticket?.originTriggerId };
  if (!store || !origin.originTriggerId?.startsWith('jarvis:') ||
      !store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_code_handoffs'").get()) return;
  const root = origin.originInstanceId === config.instanceId ? config : instances?.get(origin.originInstanceId)?.config;
  if (!root) throw invalidHandoff();
  const command = originalOrder(root, origin.originTriggerId);
  if (!command) {
    if (input.workspaceOrigin) throw invalidHandoff();
    return;
  }
  if (!store.db.prepare('SELECT 1 FROM workspace_code_handoffs WHERE workRef=? LIMIT 1').get(command.workRef)) return;
  const codeCoordinates = readHandoffTicket(config, input.ticket.id, (db, ticket) => {
    const current = ticket.assignments.at(-1);
    if (ticket.ended || ticket.cancellation || ticket.origin.triggerId !== input.ticket.originTriggerId ||
        ticket.decisionId !== input.ticket.decisionId || current?.id !== input.assignment.id || current.state === 'ended')
      throw invalidHandoff();
    checkHandoffOrigin(db, ticket, config.instanceId, origin, command);
    return predecessorCoordinates({ store, instances, command, origin }, config, db, ticket, ticket.assignments.length - 1);
  });
  if (!codeCoordinates) return;
  encodeCoordinates(codeCoordinates);
  const registry = runtime.repoRegistry;
  const scopes = store.getWorkAssets(command.workRef).scopes;
  for (const target of input.targetInstanceIds) {
    const edge = config.delegationTargets.find(item => item.instanceId === target);
    if (!edge?.tools.includes('read')) throw invalidHandoff();
    const allowed = registry?.resolveEffectiveOrgRepos(target, orgTree) ?? [];
    for (const coordinate of codeCoordinates) {
      const repo = registry?.getProjectRepository(coordinate.repoId);
      if (repo && (!scopes.some(scope => scope.projectKey === repo.projectId) ||
          !allowed.some(item => item.repoId === repo.repoId))) throw invalidHandoff();
    }
  }
  return codeCoordinates;
}

function inboundCoordinates(config, triggerId) {
  const db = new DatabaseSync(join(config.stateDir, 'orchestrator.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM trigger WHERE id=?').get(triggerId);
    const trigger = row && JSON.parse(row.value);
    if (trigger?.source !== 'delegation') return;
    const claims = trigger.meta.taskContext?.materialRequirements?.filter(item => item.codeCoordinates) ?? [];
    if (claims.length > 1) throw invalidHandoff();
    return claims[0]?.codeCoordinates;
  } finally { db.close(); }
}

// Only the private native transport calls this adapter. Never accept a path,
// remote URL, lease, permission or repository list from a model or session.
export async function resolveTicketWorkspace({ runtime, instances, config, input, signal, getBroker, authority }) {
  const origin = instances.get(input.originInstanceId)?.config;
  if (!origin || !input.originTriggerId?.startsWith('jarvis:')) return { managed: false };
  const command = originalOrder(origin, input.originTriggerId);
  const ticket = verifiedTicket(config, input);
  if (!command || (input.workRef && input.workRef !== command.workRef) || !ticket)
    throw new Error('无法确认工单和项目的对应关系，已停止准备仓库。');
  // Older work snapshots omitted the default visibility. A genuine change
  // to a shared or operations-only scope must still invalidate the mount.
  const withVisibility = scope => ({ materialVisibility: 'matter_lineage', ...scope });
  const store = runtime.workspaceHub;
  const registry = store.repositories?.registryFor(config.instanceId) ?? runtime.repoRegistry ?? new RepoRegistry(store.db);
  const scopes = selectedProjects(runtime, command, instances, registry).map(normalizeAssetBranches);
  const { workRef } = command;
  const bindMaterials = () => store.bindMaterialWork?.({ instanceId: config.instanceId, ticketId: ticket.id,
    assignmentId: input.assignmentId, workRef });
  if (!scopes.length) {
    bindMaterials();
    return { managed: false };
  }
  const saved = store.getWorkAssets(workRef).scopes;
  if (saved.length && !isDeepStrictEqual(saved.map(normalizeAssetBranches).map(withVisibility), scopes.map(withVisibility)))
    throw new Error('工单的项目来源已改变，请核对后重新交办。');
  const orgTree = [];
  for (let node = config; node; node = instances.get(node.allowedParents[0])?.config) {
    if (orgTree.some(({ id }) => id === node.instanceId)) throw new Error('组织的上下级关系有误，请检查组织设置。');
    orgTree.push({ id: node.instanceId, parent: node.allowedParents[0] });
  }
  // A review continuation has the same inbound trigger as its predecessor.
  // Prefer the most recent verified publication along this ticket's own path.
  const preceding = ticket.assignments.length > 1 ? handoffForTicket(runtime, config, {
    ticket: { id: ticket.id, decisionId: ticket.decisionId, originTriggerId: input.triggerId },
    assignment: ticket.assignments.at(-1), targetInstanceIds: [],
    workspaceOrigin: { originInstanceId: input.originInstanceId, originTriggerId: input.originTriggerId },
  }, orgTree, instances) : undefined;
  const codeCoordinates = preceding ?? inboundCoordinates(config, input.triggerId);
  const context = { ...authority, instanceId: config.instanceId, assignmentId: input.assignmentId, workRef, signal,
    ticketId: ticket.id, originId: command.id, authorization: ticket.authorization,
    userOriginGrant: authority?.userOriginGrant ?? command.userOriginGrant ?? command.authorization?.userOriginGrant,
    birthRepoGrant: authority?.birthRepoGrant ?? ticket.authorization?.birthRepoGrant,
    verifiedGateReceipt: authority?.verifiedGateReceipt ?? ticket.authorization?.verifiedGateReceipt ?? command.verifiedGateReceipt,
    humanReleaseGrant: authority?.humanReleaseGrant ?? ticket.authorization?.humanReleaseGrant ?? command.humanReleaseGrant,
    checkPermit: request => authority?.checkPermit?.(request) !== false && !!verifiedTicket(config, input) };
  const repositories = await scopedRepositories(store, scopes, {
    config, orgTree, since: Date.parse(command.receivedAt), tools: input.tools, registry, context, getBroker, codeCoordinates, command,
  });
  signal.throwIfAborted();
  if (!repositories.length && codeCoordinates?.length) throw invalidHandoff();
  if (!verifiedTicket(config, input)) throw new Error('工单已经停止或分派给了其他人。');
  if (!saved.length) store.setWorkScopes(workRef, scopes);
  bindMaterials();
  if (!repositories.length) return { managed: false, project: true };
  const broker = repositories.some(repo => repo.registered) ? await getBroker() : undefined;
  return { ...context, managed: true, workRef, repositories, broker, codeCoordinates,
    allowedProjectIds: scopes.map(scope => scope.projectKey) };
}
