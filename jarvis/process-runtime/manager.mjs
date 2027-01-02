import { OperationPermits } from './operation-permits.mjs';
import { releaseAuthorization, transientRepositoryRead } from './release-sync.mjs';
import { HealthInspector } from './health-inspector.mjs';
import { cachedManagementSnapshot } from '../dsh/original-management.mjs';
import { LaunchLock, StopFences } from './operation-changes.mjs';
import { ensureWorkspaceBoundary } from './workspace-boundary.mjs';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hasRecoverableWork } from './delegation-activity.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProcessPeer, CONVERSATION_RPC_TIMEOUT_MS } from './ipc.mjs';
import { NativeWire } from './native-wire.mjs';
import { DelegatedGithubDrafts } from './github-draft.mjs';
import { DshBridge, installBridgeLifecycleGuard } from './dsh-bridge.mjs';
import { NativeHost, canonicalWorkerSkill, installNativeLifecycleGuard, workspaceGitEnvironment } from './native-host.mjs';
import { NativeJournal, nativeHash } from './native-journal.mjs';
import { bridgeShellJournal } from './shell-recovery.mjs';
import { beginStartup, cancelStartup, finishStartup, restoreStartup, startupSnapshot, updateStartup } from './startup-progress.mjs';
import { readOriginalAdoption } from './original-adoption.mjs';
import * as runtimeApi from '../../lib/process-runtime.js';
import { delegationRpcFailure, unwrapDelegationReply, inspectParentSelection, inspectGithubSource, GithubSourceFact, readExecutionSummary, ProcessRuntime, sameDelegationParent,
  verifiedCurrentLineages, verifiedDelegationArtifacts, verifiedProducerLineages } from '../../lib/process-runtime.js';
import { Engine, failureStatus, key, latestAssignment, liveTicket, reportReference, reviewGrantSet, reviewRecovering, withReviewTransport } from '../../lib/index.js';
import { z } from 'zod';
import { fingerprint } from '../../lib/jarvis-gateway.js';
import { lockSync } from 'proper-lockfile';
import { ArtifactBatches } from './artifact-batch.mjs';
import { deploymentIdsAgree, readOperationDeployment, verifyLiveProductionObservation } from '../workspace-hub/host-repo-broker.mjs';
import { COPY_SEED_FAILED_FILE, COPY_SEED_FILE, DelegationRequestSchema, HistoryQuerySchema, HistoryPageSchema, GithubDraftRequestSchema, GithubDraftReceiptSchema, GithubDraftInspectionRequestSchema, GithubDraftObservationSchema, GithubDraftSeedSchema,
  GithubDraftHistorySchema, DeliveredGithubFileRequestSchema, DeliveredGithubFileSchema, WORKER_TOOL_NAMES, WorkerSkillsSchema, normalizeEngineConfig, Store } from '../../lib/process-runtime.js';

const childEntry = fileURLToPath(new URL('./child.mjs', import.meta.url));
const roles = new Set(['jarvis', 'router', 'worker']);
const canonicalSkills = skills => [...new Set((skills ?? []).map(canonicalWorkerSkill))];
const roleNames = new Map([
  ['qa', 'sj-qa-verifier'], ['verifier', 'sj-qa-verifier'], ['review', 'sj-quality-reviewer'],
  ['reviewer', 'sj-quality-reviewer'], ['dev', 'sj-developer'], ['author', 'sj-developer'],
  ['release', 'sj-release-ops'], ['releaser', 'sj-release-ops'], ['coordinator', 'sj-coordinator'],
  ['requirements', 'sj-requirements'],
]);
function roleSet(config) {
  const declared = [config.roleSkill, config.role].filter(name => typeof name === 'string')
    .map(name => roleNames.get(name) ?? name);
  return canonicalSkills([...(config.workerSkills ?? []), ...declared]).filter(name => name.startsWith('sj-'));
}
const hasRole = (config, role) => roleSet(config).includes(role);

function policyMatters(store) {
  const row = store?.settingReadOnly ? store.settingReadOnly('projects-matters') : store?.setting?.('projects-matters');
  return row?.value?.matters;
}

function candidateBinding({ repoId, baseRef, baseSha, headSha, candidateTreeSha, acceptanceSpecDigest }) {
  return { repoId, baseRef, baseSha, headSha, candidateTreeSha, acceptanceSpecDigest };
}

const pullKey = ({ repoId, prNumber }) => JSON.stringify([repoId, prNumber]);

// Start at the author's nearest coordinator. Never borrow a verifier from a
// sibling project just because that department happens to be running.
export function verificationDepartments(instances, instanceId, authorInstanceId, assigned = [], permitted = () => true) {
  const denied = () => new Error('无法确认独立测试或质量审核的负责部门。');
  const parents = id => instances.get(id)?.config.allowedParents ?? [];
  const children = id => (instances.get(id)?.config.delegationTargets ?? [])
    .filter(edge => edge.tools.includes('read') && parents(edge.instanceId).includes(id)).map(edge => edge.instanceId);
  const ancestors = start => {
    const result = new Set([start]);
    for (const id of result) for (const parent of parents(id)) if (children(parent).includes(id)) result.add(parent);
    return result;
  };
  const author = instances.get(authorInstanceId)?.config;
  if (!author || roleSet(author).some(name => name !== 'sj-developer' && name !== 'sj-coordinator')) throw denied();
  const path = ancestors(authorInstanceId), owners = ancestors(instanceId);
  if (!path.has(instanceId) && !owners.has(authorInstanceId) && ![...path].some(id => owners.has(id))) throw denied();
  for (const coordinator of path) {
    if (!owners.has(coordinator) && !path.has(instanceId)) {
      if (hasRole(instances.get(coordinator).config, 'sj-coordinator')) throw denied();
      continue;
    }
    const direct = children(coordinator);
    const pool = new Set(direct);
    // Only descend through unambiguous non-project intermediaries.
    for (const id of pool) if (!hasRole(instances.get(id).config, 'sj-coordinator'))
      for (const child of children(id)) pool.add(child);
    const select = name => {
      let matches = [...pool].filter(id => !path.has(id) &&
        hasRole(instances.get(id).config, name) && permitted(id) === true);
      const active = matches.filter(id => assigned.includes(id));
      if (active.length) matches = active;
      else if (matches.some(id => direct.includes(id))) matches = matches.filter(id => direct.includes(id));
      if (matches.length > 1) throw denied();
      return matches[0];
    };
    const qaInstanceId = select('sj-qa-verifier'), reviewInstanceId = select('sj-quality-reviewer');
    if (qaInstanceId && reviewInstanceId && qaInstanceId !== reviewInstanceId) return { qaInstanceId, reviewInstanceId };
    if (qaInstanceId || reviewInstanceId || hasRole(instances.get(coordinator).config, 'sj-coordinator')) throw denied();
  }
  throw denied();
}

const incompleteChanges = () => new Error('合并请求的改动清单不完整，请重新读取。');

function checkChangedPath(path) {
  if (typeof path !== 'string' || path.length > 1000 || !path.trim() || !path.isWellFormed() || /[\\:\x00-\x1f\x7f\u2028\u2029]/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..')) throw incompleteChanges();
}

const VALID_PR_FILE_STATUSES = new Set(['added', 'modified', 'removed', 'renamed', 'copied', 'changed', 'unchanged']);

// Check every explicit claim before considering a rename count or a second reader.
function checkedFileStatus(rawStatus) {
  if (typeof rawStatus !== 'string' || rawStatus.trim() !== rawStatus) throw incompleteChanges();
  const status = rawStatus.toLowerCase();
  if (!VALID_PR_FILE_STATUSES.has(status)) throw incompleteChanges();
  return status === 'changed' ? 'modified' : status;
}

// A remote row establishes provenance. Unlike a companion list supplied
// during review it must describe the change, even for an ordinary file.
function remoteFile(file) {
  if (!file || typeof file !== 'object' || Array.isArray(file) || 'oldPath' in file || 'newPath' in file)
    throw incompleteChanges();
  const status = checkedFileStatus(file.status);
  if ((status === 'renamed') !== (file.previous_filename !== undefined)) throw incompleteChanges();
  return { filename: file.filename, previous_filename: file.previous_filename, status };
}

// Keep uniqueness across pages as well as within a single response.
export function pullChangedEntries(files, count, seen) {
  return checkedEntries(files, count, remoteFile, seen);
}

function checkedEntries(files, count, parse = stageFile, { names = new Set(), sources = new Set() } = {}) {
  if (!Array.isArray(files) || !Number.isSafeInteger(count) || count < 1 || files.length !== count) throw incompleteChanges();
  const entries = [];
  for (const file of files) {
    const { filename, previous_filename, status } = parse(file);
    checkChangedPath(filename);
    if (names.has(filename)) throw incompleteChanges();
    names.add(filename);
    if (status === 'renamed' || previous_filename !== undefined) {
      checkChangedPath(previous_filename);
      if (previous_filename === filename || sources.has(previous_filename)) throw incompleteChanges();
      sources.add(previous_filename);
      entries.push({ filename, previous_filename, status: 'renamed' });
    } else entries.push(status === undefined ? { filename } : { filename, status });
  }
  return entries;
}

function expandedPaths(entries) {
  return new Set(entries.flatMap(({ filename, previous_filename }) =>
    previous_filename === undefined ? [filename] : [previous_filename, filename]));
}

export function changedPathsForPull(files, count) {
  return [...expandedPaths(pullChangedEntries(files, count))];
}

function stageFile(path) {
  if (typeof path === 'string') return { filename: path };
  if (!path || typeof path !== 'object' || Array.isArray(path)) throw incompleteChanges();
  const status = 'status' in path ? checkedFileStatus(path.status) : undefined;
  if ('oldPath' in path || 'newPath' in path) {
    if ('filename' in path || 'previous_filename' in path || status !== undefined && status !== 'renamed')
      throw incompleteChanges();
    return { status: 'renamed', previous_filename: path.oldPath, filename: path.newPath };
  }
  if (status !== undefined && (status === 'renamed') !== (path.previous_filename !== undefined))
    throw incompleteChanges();
  return { filename: path.filename, previous_filename: path.previous_filename, status };
}

function isProvenEntry({ status }) {
  // checkedEntries also assigns 'renamed' to a validated source/destination pair.
  return VALID_PR_FILE_STATUSES.has(status);
}

function structuredChanges(entries) {
  const names = new Set(), renames = new Map();
  for (const { filename, previous_filename } of entries) {
    names.add(filename);
    if (previous_filename !== undefined) renames.set(filename, previous_filename);
  }
  return { all: expandedPaths(entries), names, renames };
}

function stageChanges({ changedFilePaths, pull }) {
  const count = pull?.changedFiles, declared = pull?.renamedFiles;
  const origins = new Map(), explicitStatuses = new Map(), deferredExpanded = [];
  let destinations, hasFullProvenance = false, mostRenames = 0;
  for (const paths of [changedFilePaths, pull?.changedFilePaths]) {
    if (paths === undefined) continue;
    if (!Array.isArray(paths) || !Number.isSafeInteger(count) || count < 1) throw incompleteChanges();
    if (paths.length > count) {
      // Validate the paths and their uniqueness, but never count this as
      // evidence of which files were renamed, even if both readers agree.
      if (paths.length > count * 2) throw incompleteChanges();
      for (const path of paths) checkChangedPath(path);
      const all = new Set(paths);
      if (all.size !== paths.length) throw incompleteChanges();
      deferredExpanded.push(all);
      continue;
    }
    if (paths.length !== count) throw incompleteChanges();
    const entries = checkedEntries(paths, count);
    // The evidence must cover a whole list from one reader. Two partial
    // sources cannot vouch for the missing entries in one another.
    hasFullProvenance ||= entries.every(isProvenEntry);
    const names = new Set();
    let listRenameCount = 0;
    for (const { filename, previous_filename, status } of entries) {
      names.add(filename);
      // A path alone makes no status claim. A rename always does, even
      // when the observer supplied only its source and destination.
      if (status !== undefined) {
        if (explicitStatuses.has(filename) && explicitStatuses.get(filename) !== status) throw incompleteChanges();
        explicitStatuses.set(filename, status);
      }
      if (previous_filename === undefined) continue;
      if (origins.has(filename) && origins.get(filename) !== previous_filename) throw incompleteChanges();
      origins.set(filename, previous_filename);
      listRenameCount++;
    }
    if (names.size !== count || destinations && !isDeepStrictEqual(destinations, names)) throw incompleteChanges();
    destinations = names;
    mostRenames = Math.max(mostRenames, listRenameCount);
  }
  if (!destinations && !deferredExpanded.length) return;
  if (origins.size !== new Set(origins.values()).size ||
      destinations && declared !== undefined && (origins.size !== declared || mostRenames !== declared))
    throw incompleteChanges();
  const all = destinations ? new Set([...destinations, ...origins.values()]) : deferredExpanded[0];
  if (deferredExpanded.some(paths => !isDeepStrictEqual(paths, all))) throw incompleteChanges();
  if (!destinations) return { all };
  const entries = { all, names: destinations, renames: origins };
  // A current partial list must replay an exact proof. As history it
  // constrains only the expanded path set, like a stored legacyDigest.
  return declared === undefined && !hasFullProvenance ? { all, unverified: entries } : entries;
}

function compareSavedChanges(saved, entries) {
  const previous = stageChanges(saved), current = structuredChanges(entries);
  if (!previous || saved.pull.changedFiles !== entries.length ||
      !isDeepStrictEqual(previous.all, current.all) ||
      previous.names && !isDeepStrictEqual(previous, current) ||
      saved.pull.renamedFiles && saved.pull.renamedFiles !== current.renames.size) throw incompleteChanges();
}

// A retained proof can outlive its observation. Check both the destination
// digest and the rename pairs before using it to explain extra paths.
function retainedChanges(saved, all, structured) {
  if (!Array.isArray(saved.renames) || saved.renames.some(pair => !Array.isArray(pair) || pair.length !== 2))
    throw incompleteChanges();
  const renames = new Map(saved.renames), sources = new Set(renames.values());
  const names = structured?.names ?? new Set([...all].filter(path => !sources.has(path) || renames.has(path)));
  if (names.size !== saved.changedFiles || fingerprint([...names].sort()) !== saved.destinations ||
      renames.size !== saved.renames.length || sources.size !== renames.size ||
      [...renames].some(([name, source]) => !names.has(name) || !all.has(source) || source === name) ||
      structured && !isDeepStrictEqual(structured.renames, renames)) throw incompleteChanges();
  return { all, names, renames };
}

function checkEarlierChanges(ticket, candidate, changes) {
  if (!ticket || !candidate?.pull) return;
  const coordinates = ({ target, pull }) => {
    if (['repoId', 'prNumber'].some(key => target?.[key] != null && pull?.[key] != null && target[key] !== pull[key]))
      throw incompleteChanges();
    // A verification target identifies the PR. Only the observed pull
    // identifies the Git comparison, even if the target has extra fields.
    return [target?.repoId ?? pull?.repoId, target?.prNumber ?? pull?.prNumber,
      pull?.baseSha, pull?.headSha, pull?.candidateTreeSha];
  };
  const current = coordinates(candidate);
  if (current.some(value => value == null)) return;
  const id = JSON.stringify(current);
  const all = changes?.all ?? new Set();
  const proofs = [];
  let renamedFiles = candidate.pull.renamedFiles;
  let structured = changes?.names && changes, digest;
  for (const assignment of ticket.assignments ?? []) {
    for (const review of assignment.resultReviews ?? []) {
      // A refresh can replace the observation while retaining its checked
      // path digest. Use the same sorted expansion as BusinessVerification.
      const saved = review.candidateDiffs?.[id];
      if (saved !== undefined) {
        digest ??= fingerprint([...all].sort());
        // Both generations of legacy digests constrain the path set.
        // Neither a plain digest nor a counted legacy digest proves a rename.
        if (typeof saved === 'string') {
          if (saved !== digest) throw incompleteChanges();
        } else {
          if (!saved || saved.changedFiles !== candidate.pull.changedFiles) throw incompleteChanges();
          if ('legacyDigest' in saved) {
            if (saved.legacyDigest !== digest) throw incompleteChanges();
          } else {
            if (saved.digest !== digest) throw incompleteChanges();
            proofs.push(saved);
          }
        }
      }
      for (const earlier of review.verification?.observation?.candidates ?? []) {
        if (earlier === candidate || !isDeepStrictEqual(coordinates(earlier), current)) continue;
        const previous = stageChanges(earlier);
        if (!previous) continue;
        if (earlier.pull.changedFiles !== candidate.pull.changedFiles || !isDeepStrictEqual(previous.all, all) ||
            previous.names && structured && !isDeepStrictEqual(previous, structured)) throw incompleteChanges();
        // For a ticket review, an expanded list contributes only its path
        // digest, just as in checkPullDiff. It cannot establish rename pairs.
        if (previous.names) structured = previous;
        else if ((!earlier.target?.repoId || !earlier.target?.prNumber) && earlier.pull.renamedFiles) {
          // Preserve the separate pull-only format's nonzero count check.
          renamedFiles ??= earlier.pull.renamedFiles;
          if (earlier.pull.renamedFiles !== renamedFiles) throw incompleteChanges();
        }
      }
    }
  }
  for (const proof of proofs) structured = retainedChanges(proof, all, structured ?? changes?.unverified);
  if (structured && renamedFiles !== undefined && structured.renames.size !== renamedFiles) throw incompleteChanges();
  return structured;
}

export function checkStageFiles(observation, production, ticket) {
  if (!observation || observation.candidates !== undefined && !Array.isArray(observation.candidates)) throw incompleteChanges();
  for (const candidate of observation.candidates ?? []) {
    const pull = candidate?.pull, count = pull?.changedFiles;
    if (!candidate) throw incompleteChanges();
    const changes = stageChanges(candidate);
    const live = production || candidate?.released?.action === 'deploy';
    if ((live || pull?.renamedFiles) && (!Number.isSafeInteger(count) || count <= 0 || !changes))
      throw incompleteChanges();
    const verified = checkEarlierChanges(ticket, candidate, changes);
    if (changes && !changes.names) {
      if (!verified || verified.names.size !== count || !isDeepStrictEqual(changes.all, verified.all) ||
          (changes.unverified ? !isDeepStrictEqual(changes.unverified, verified) : !verified.renames.size))
        throw incompleteChanges();
    }
    if (!live) continue;
    const profile = candidate.projectProfile;
    if (profile?.environment !== undefined && profile.environment !== 'production')
      throw new Error('项目指定的环境与生产环境不符，请重新核对。');
    for (const manifest of [candidate.assetManifest, profile?.assetSnapshots]) {
      if (manifest === undefined) continue;
      if (manifest?.build?.environment !== 'production' ||
          manifest.deployed !== undefined && manifest.deployed?.environment !== 'production' ||
          manifest.environment !== undefined && manifest.environment !== 'production')
        throw new Error('静态文件清单与生产环境不符，请重新核对。');
    }
  }
}

// Older successful recoveries recorded the provider ID only in the result.
// A later acceptance check must bind to that same deployment, even if the
// provider has since deployed the same commit again.
export function deploymentIdForReview(expectedAfter, result) {
  const ids = [expectedAfter?.deploymentId, result?.deploymentId, result?.observedDeploymentId,
    result?.snapshot?.deploymentId, result?.evidence?.deploymentId];
  if (!deploymentIdsAgree(...ids)) throw new Error('无法核对这次上线的记录，请重新验证。');
  return ids.find(id => id != null);
}

// Development reports and earlier reviews can attest only to build outputs.
// A deployment observation must be read again for this exact operation.
export function candidateAssets(development, saved, live, expected) {
  const invalid = () => new Error('构建或上线后的静态文件清单不一致，请重新核对。');
  const build = development?.build ?? saved?.build;
  if (development?.build && saved?.build && !isDeepStrictEqual(development.build, saved.build)) throw invalid();
  if (!expected) {
    if (live !== undefined) throw invalid();
    return build ? { build } : undefined;
  }
  const snapshot = verifyLiveProductionObservation(live, expected);
  if (snapshot.assetManifest !== undefined && live.assetManifest !== undefined &&
      !isDeepStrictEqual(snapshot.assetManifest, live.assetManifest)) throw invalid();
  const manifest = snapshot.assetManifest ?? live.assetManifest;
  if (manifest === undefined) return build ? { build } : undefined;
  const deployed = manifest?.files ? manifest : manifest?.deployed;
  if (!build || !deployed || !Array.isArray(deployed.files) || deployed.environment !== 'production' ||
      deployed.repository !== undefined && deployed.repository !== expected.repository ||
      deployed.repoId !== expected.repoId || deployed.headSha !== expected.headSha ||
      deployed.baseSha !== expected.baseSha || deployed.projectId !== build.projectId ||
      deployed.commitSha !== undefined && deployed.commitSha !== expected.revision ||
      deployed.operationId !== undefined && deployed.operationId !== expected.operationId) throw invalid();
  return { build, deployed };
}

// Rounds are owner assignment indexes along an authenticated delegation
// lineage. Arrival order, file timestamps and worker-supplied dates are not
// evidence of which round superseded another.
function compareRound(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}
export function currentStageRecord(rows, instanceId, kind, target, candidate) {
  const matches = rows.filter(row => row.binding.instanceId === instanceId && row[kind] &&
    (!target || row[kind].prNumber === target.prNumber && row[kind].binding?.repoId === target.repoId &&
      isDeepStrictEqual(row[kind].binding, candidateBinding(candidate))));
  if (matches.length > 1) throw new Error('同一项验证有多份记录，请核实对应的版本。');
  return matches[0];
}

// The child replies only after its report transaction and TaskFiles index
// commit. Tickets without a repository never call the publication adapter.
class ReportingNativeHost extends NativeHost {
  constructor(ctx, config, peer, { reportCommitted, ...options }) {
    super(ctx, config, peer, options);
    this.reportCommitted = reportCommitted;
  }
  async owner(method, input, signal) {
    if (!this.reportCommitted || method !== 'tool' || input.name !== 'orchestrator_report' ||
        input.args?.state !== 'ready' || !input.args.artifacts?.length) return super.owner(method, input, signal);
    const binding = this.bindings.get(input.sessionId);
    const ticketId = binding?.policy.ticketId, assignmentId = binding?.assignmentId;
    if (!ticketId || !assignmentId || binding.role !== 'worker' || binding.parent || input.assignmentId !== assignmentId)
      throw new Error('工单或负责人已变化，请重新确认后再提交。');
    const result = await super.owner(method, input, signal);
    if (result?.reported === true && !result.department_wait)
      await this.reportCommitted({ ticketId, assignmentId });
    return result;
  }
}

// Older runtime bundles do not export the parent-help reader. In that case
// read all four records from one owner snapshot and reject ambiguous bindings.
function pendingSupplyAttempt(db, action) {
  const { ticketId, assignmentId, decisionId, delegationId, childInstanceId, childAssignmentId,
    requestId, revision, attempt, operation, repoId, headSha, path } = action;
  const card = key('parent-help', delegationId, requestId, String(revision), childAssignmentId);
  const name = 'process-delegation:supply-action:' + key(ticketId, decisionId, delegationId, operation, repoId, headSha, path);
  if (action.id !== key('supply-action', card, name, String(attempt))) return;
  const rows = db.prepare(`SELECT t.value ticket, a.value attempts, h.value help, b.value branch
    FROM ticket t JOIN kv a ON a.key=? JOIN kv h ON h.key=? JOIN kv b
      ON b.key GLOB 'process-delegation:out:*' AND json_extract(b.value,'$.request.delegationId')=?
    WHERE t.id=? LIMIT 2`).all(name, 'process-delegation:help:' + card, delegationId, ticketId);
  if (rows.length !== 1) return;
  const row = rows[0], ticket = JSON.parse(row.ticket), attempts = JSON.parse(row.attempts);
  const assignment = latestAssignment(ticket), help = JSON.parse(row.help), branch = JSON.parse(row.branch);
  const { request, snapshot } = branch, pending = attempts.at(-1);
  if (attempts.length !== attempt || pending?.status !== 'pending' || !isDeepStrictEqual(pending.action, action) ||
      !liveTicket(ticket) || ticket.id !== ticketId || ticket.decisionId !== decisionId ||
      assignment?.id !== assignmentId || assignment.state === 'ended' || !branch.submitAttempted ||
      branch.finished || branch.stopped || branch.replacement || branch.handoff ||
      request.path.at(-1) !== action.instanceId || request.parentTicketId !== ticketId ||
      request.parentAssignmentId !== assignmentId || request.parentDecisionId !== decisionId ||
      request.targetInstanceId !== childInstanceId || request.taskContext?.materialMode !== 'pull' ||
      request.taskContext.researchSource || !request.tools.includes('read') ||
      help.id !== card || help.superseded || help.decision || help.ticketId !== ticketId || help.assignmentId !== assignmentId ||
      help.delegationId !== delegationId || help.request.id !== requestId || help.request.revision !== revision ||
      help.request.assignmentId !== childAssignmentId || help.request.status !== 'open' ||
      !isDeepStrictEqual(help.request.supply, { operation, repoId, headSha, path }) ||
      snapshot?.status === 'stopped' || snapshot?.assignmentId !== childAssignmentId ||
      snapshot.childInstanceId !== childInstanceId || snapshot.delegationId !== delegationId ||
      snapshot.parentTicketId !== ticketId || snapshot.parentAssignmentId !== assignmentId ||
      !snapshot.help?.requests.some(entry => isDeepStrictEqual(entry, help.request))) return;
  return pending.action;
}

function managementReady(owner) {
  return owner?.phase === 'ready' && owner.active && !owner.closing && !owner.ended && !owner.peer.closed && owner.child.connected;
}
// Losing IPC does not confirm exit. Give the original child time to exit on
// its own, then require confirmation even when forced termination fails.
async function waitForChildExit(owner, child, onForce) {
  let kill, deadline;
  try {
    await Promise.race([owner.exited, new Promise((_, reject) => {
      kill = setTimeout(() => {
        if (owner.child !== child || owner.ended || child.exitCode !== null || child.signalCode) return;
        try { onForce?.(); child.kill('SIGKILL'); } catch (error) { reject(error); }
      }, 6000);
      deadline = setTimeout(() => reject(new Error('Child exit or cleanup was not confirmed')), 12000);
    })]);
  } finally { clearTimeout(kill); clearTimeout(deadline); }
}
function statToken(file) {
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) return 'missing';
  if (!st.isFile() || st.nlink !== 1n) throw new Error('Unverified inspection file');
  // SQLite updates reader marks in shared memory during a read-only SELECT.
  // Track replacement and resizing there, and all writes in the database and WAL.
  if (file.endsWith('-shm')) return [st.dev, st.ino, st.size].join(':');
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
}

// Only the bundled child speaks this Store format. Project the original binding,
// its Core consumption receipts and the current assignment in one read transaction.
// A custom child entry remains the authority for its own lifecycle protocol.
function stoppedDelegationStamp(item) {
  const { stateDir, workspace } = item.config;
  if (relative(stateDir, realpathSync.native(stateDir)) || relative(workspace, realpathSync.native(workspace)))
    throw new Error('State directory belongs to another instance or workspace');
  const file = name => statToken(join(stateDir, name));
  const main = file('orchestrator.sqlite'), wal = file('orchestrator.sqlite-wal'), shm = file('orchestrator.sqlite-shm');
  const journal = file('orchestrator.sqlite-journal');
  const bindings = [file('process-instance.json'), file('task-files.json'), file('lifecycle-cleanup.json'), file('original-adoption.json')];
  if (main === 'missing' && [journal, wal, shm].some(token => token !== 'missing'))
    throw new Error('Organization database needs recovery before inspection');
  // Only the normal lifecycle may recover a rollback journal or rebuild
  // missing WAL metadata. An inconclusive snapshot must not block a wake.
  if (journal !== 'missing' || (wal === 'missing') !== (shm === 'missing')) return;
  return JSON.stringify([main, wal, shm, ...bindings,
    item.generation, item.stopEpoch, item.explicitlyStopped]);
}

export function readStoppedDelegation(config, source, request, grant, explicitlyStopped) {
  const { stateDir, workspace, instanceId } = config;
  const file = join(stateDir, 'orchestrator.sqlite'), marker = join(stateDir, 'process-instance.json');
  const adoption = readOriginalAdoption(stateDir, instanceId);
  if (existsSync(marker)) {
    const owner = JSON.parse(readFileSync(marker, 'utf8'));
    if (owner.instanceId !== instanceId || !isAbsolute(owner.workspace) || relative(owner.workspace, workspace))
      throw new Error('State directory belongs to another instance or workspace');
  } else if (existsSync(file) && !adoption) throw new Error('Existing Core state has no organization ownership or trusted adoption record');
  const related = config.allowedParents.includes(source);
  const base = { delegationId: request.delegationId, parentTicketId: request.parentTicketId,
    parentAssignmentId: request.parentAssignmentId, childInstanceId: instanceId };
  // Absence is not a terminal receipt. Only a manual stop allows a passive
  // snapshot without proof that the original command has finished.
  const missing = () => {
    if (!related) throw new Error('Historical delegation does not match the original parent binding');
    if (!request.tools.length || !request.tools.every(tool => config.workerTools.includes(tool) && grant?.tools.includes(tool)))
      throw new Error('Delegation relationship, path or tools are not allowed');
    if (explicitlyStopped) return { ...base, status: 'missing', receipts: {}, artifacts: [] };
  };
  if (!existsSync(file)) return missing();
  // immutable ignores WAL commits. Use it only on a fully checkpointed Store.
  const uri = pathToFileURL(file).href + (existsSync(file + '-wal') ? '?mode=ro' : '?mode=ro&immutable=1');
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN');
    const store = Object.create(Store.prototype, { db: { value: db } });
    const schema = store.get('schema');
    // Only the original writable owner can perform a schema migration.
    if (schema === 10 || schema === 11) return;
    if (schema !== undefined && schema !== 12) throw new Error('Unsupported organization schema');
    const row = store.get('process-delegation:in:' + request.delegationId);
    if (!row) return missing();
    if (row.source !== source || !sameDelegationParent(row.request, request))
      throw new Error(related ? 'Delegation identity or permission conflict' : 'Historical delegation does not match the original parent binding');
    if (related && !request.tools.length) throw new Error('Delegation relationship, path or tools are not allowed');
    const byId = (table, column = 'id') => {
      let lookup;
      return id => {
        lookup ??= db.prepare('SELECT value FROM ' + table + ' WHERE ' + column + '=?');
        const record = lookup.get(id);
        return record && JSON.parse(record.value);
      };
    };
    store.tickets = {
      get: byId('ticket'),
      list: () => db.prepare('SELECT value FROM ticket').all().map(record => JSON.parse(record.value)),
    };
    store.decisions = {
      get: byId('decision'),
      byThread: thread => db.prepare('SELECT value FROM decision WHERE thread=? ORDER BY rowid').all(thread)
        .map(record => JSON.parse(record.value)),
    };
    store.triggers = { get: byId('trigger'), disposition: byId('disposition') };
    store.threads = { get: byId('thread', 'key') };
    // Let Store.settings() apply the same defaults and validation as the original Engine.
    store.settingsVersions = { current: () => store.get('settings-version:' + store.get('settings-revision')) };
    if (!explicitlyStopped && !['routed', 'failed', 'stopped'].includes(row.phase)) return;
    const result = stoppedSnapshot(config, store, row, base, grant, explicitlyStopped);
    if (!result) return;
    if (!explicitlyStopped && (!['completed', 'stopped', 'failed'].includes(result.status) ||
        Object.values(result.receipts).includes('pending') || result.awaitingWorker?.length || result.departmentWaits?.length)) return;
    if (!related && !['completed', 'stopped'].includes(result.status))
      throw new Error('Historical lifecycle controls require an ended original task');
    return result;
  } finally { db.close(); }
}

// Match InboundDelegations.snapshot. An exit, a stopped process, and an applied
// command are three different facts. Only a durable admission fence itself
// certifies non-execution on a query.
function stoppedSnapshot(config, store, row, base, grant, explicitlyStopped) {
  const { request: original, commands } = row, { taskContext } = original;
  const engine = new Engine({ repo: store, policy: () => {
    const settings = store.settings();
    return { version: key('mandate-v3', JSON.stringify({ rules: settings.policy.rules, mode: settings.eval.mode, sources: settings.policy.sources })) };
  }, resultReview: { context: () => downstream.reviewContext(row, grant, config) } });
  const consumption = command => command?.trigger && engine.commandReceipt(command.trigger.id)?.consumption;
  const { receipt, ticket } = runtimeApi.verifiedDelegationSubmission(store, engine, row, config.instanceId);
  // A routed submit may still be waiting for its Router decision. A failed
  // Worker report on an open ticket can also require recovery. Check both
  // under the same transaction, before projecting or caching a result.
  if (!explicitlyStopped && (ticket && !ticket.ended ||
      row.phase === 'routed' && (!receipt || receipt.outcome === 'applied' && !ticket))) return;
  const assignment = ticket && latestAssignment(ticket), report = assignment?.report;
  const downstream = ticket && stoppedResults(store, ticket, assignment, config.instanceId);
  const receipts = {}, awaitingWorker = [];
  const waiting = new Set(ticket?.undelivered), pendingTriggers = new Set();
  let hasControl = false;
  for (const input of ticket?.inputs ?? []) if (waiting.has(input.id) && input.kind === 'trigger') {
    pendingTriggers.add(input.triggerId);
    if ((input.human || input.delegated) && !input.context) hasControl = true;
  }
  for (const [id, command] of Object.entries(commands)) {
    receipts[id] = command.trigger ? id.startsWith('note:v1:') ? 'denied'
      : (id === original.commandId ? receipt : consumption(command))?.outcome ?? 'pending'
      : command.noteReceipt ?? command.helpReceipt ?? (row.phase === 'stopped'
        ? command.request.operation === 'stop' ? 'applied' : 'ignored' : row.phase === 'failed' ? 'unavailable' : 'pending');
    if (receipts[id] !== 'applied') continue;
    const answer = command.request.help;
    if (answer && ticket) {
      const input = ticket.inputs.find(item => item.kind === 'worker-help' && item.answer.id === answer.id && item.answer.revision === answer.revision);
      if (!input?.readAt || waiting.has(input.id)) awaitingWorker.push(id);
    } else if (command.trigger && pendingTriggers.has(command.trigger.id)) awaitingWorker.push(id);
  }
  const rejected = receipts[original.commandId] && !['pending', 'applied'].includes(receipts[original.commandId]);
  const question = ticket?.attention && !ticket.attention.answeredBy && ticket.attention;
  const failedLaunch = assignment?.state === 'pending' && !assignment.startedAt && !assignment.deliveredAt &&
    report?.state === 'failed' && report.undeliveredAtFailure?.length === ticket.undelivered.length &&
    report.undeliveredAtFailure.every((id, i) => ticket.undelivered[i] === id);
  const failure = ['blocked', 'failed'].includes(report?.state);
  const stalled = failure && (!hasControl || failedLaunch) && failureStatus(ticket, reportReference(assignment),
    { recovering: () => downstream.recovering(engine) }, 'delegation') === 'current' && report;
  const pendingReview = ticket && assignment && report?.state === 'waiting' && !hasControl &&
    liveTicket(ticket) && assignment.state !== 'ended' ? engine.pendingReview(ticket) : undefined;
  const stalledReview = pendingReview?.modelFailure && !reviewRecovering(pendingReview) &&
    !downstream.recovering(engine) ? pendingReview.modelFailure : undefined;
  const status = row.phase === 'stopped' || ticket?.ended?.outcome === 'stopped' ? 'stopped'
    : ticket?.ended?.outcome === 'completed' ? 'completed'
    : row.phase === 'failed' || rejected || stalled?.state === 'failed' || !!stalledReview ? 'failed'
    : stalled?.state === 'blocked' || question ? 'blocked' : ticket ? 'running' : 'pending';
  const summary = status === 'running' && failure ? row.error
    : stalledReview && status === 'failed'
      ? `子部门任务路由复核失败（${typeof stalledReview.cause === 'string' ? stalledReview.cause : stalledReview.code}），自动重试已耗尽，请核对并重试或继续处理：\n${report?.summary ?? ''}`
    : failedLaunch && status === 'failed'
      ? 'Worker did not start. Review unconsumed inputs before continuing: ' + JSON.stringify(report.undeliveredAtFailure) + '\n' + report.summary
      : report?.summary ?? row.error;
  const help = ticket?.workerHelp;
  const researchVerification = status === 'completed' && taskContext?.researchSource && assignment &&
    store.get('process-runtime:research-verification:' + assignment.id);
  const resultLink = (delegationId, assignmentId) => {
    if (!taskContext || !ticket.assignments.some(item => item.id === assignmentId))
      throw new Error('Artifact path has no matching original receiving assignment');
    return { delegationId, parentInstanceId: row.source, parentTicketId: original.parentTicketId,
      parentAssignmentId: original.parentAssignmentId, parentDecisionId: original.parentDecisionId, tools: original.tools,
      childInstanceId: config.instanceId, childTicketId: ticket.id, childAssignmentId: assignmentId, childDecisionId: ticket.decisionId,
      scope: taskContext.scope, strength: taskContext.strength, assignment: taskContext.assignment };
  };
  const snapshot = { ...base, status, receipts,
    ...(ticket && liveTicket(ticket) && ['running', 'blocked'].includes(status) && { noteProtocol: 1 }),
    ...(row.admissionFence && { admissionFence: row.admissionFence, executionStopped: true }),
    ...(taskContext?.materialMode === 'pull' && { help: { sequence: help?.sequence ?? 0, requests: help?.requests ?? [],
      ...(help?.failureAfterRead && help.failureAfterRead === help.sequence && { failureAfterRead: help.sequence }),
      ...(help?.transferCount && { transferCount: help.transferCount }) } }),
    ...(failedLaunch && status === 'failed' && { launchFailure: { inputIds: report.undeliveredAtFailure,
      inputRevision: fingerprint(ticket.inputs), assignmentId: assignment.id } }),
    ...(awaitingWorker.length && { awaitingWorker }), ...(researchVerification && { researchVerification }),
    ...(ticket && { ticketId: ticket.id, assignmentId: assignment?.id }),
    ...(assignment && taskContext && { lineage: [resultLink(original.delegationId, assignment.id)] }),
    ...(summary && { summary }), ...(question && { question: { id: question.id, text: question.question } }) };
  if (!ticket) return { ...snapshot, artifacts: [] };
  // Reuse the business runtime's actual tree, decision, receipt and artifact
  // composition. Its normal constructor opens writable Stores and starts recovery.
  const runtime = Object.assign(Object.create(ProcessRuntime.prototype), { config, store, inbound: { resultLink },
    original: downstream, delegated: downstream, taskFiles: { links: () => stoppedArtifactLinks(config, store, ticket) } });
  const result = runtime.delegationResult(snapshot);
  verifiedDelegationArtifacts(result);
  return result;
}

// The public Store only decodes JSON. Enforce the same persisted bindings as
// the original owner before a downstream response can become review evidence.
const stoppedTools = z.array(z.enum(WORKER_TOOL_NAMES));
const stoppedCapabilities = z.strictObject({ version: z.union([z.literal(1), z.literal(2)]), tools: stoppedTools, skills: WorkerSkillsSchema });
const bindingId = z.string().min(1).max(200);
const decisionText = max => z.string().trim().min(1).max(max);
const stoppedDecisions = z.array(z.strictObject({
  title: decisionText(120), situation: decisionText(400), options: z.array(decisionText(160)).max(5).optional(),
  chosen: decisionText(240), rationale: decisionText(400), evidence: decisionText(200).optional(),
  id: bindingId, at: z.iso.datetime(), tier: z.literal('L1'), actorRole: z.literal('department'), actorName: bindingId,
  instanceId: bindingId, ticketId: bindingId, assignmentId: bindingId,
}).refine(item => item.id === 'dec-' + key('worker-decision', item.instanceId, item.ticketId, item.assignmentId,
  item.title, item.situation, JSON.stringify(item.options ?? []), item.chosen, item.rationale, item.evidence ?? '')));
const stoppedWaits = z.array(z.strictObject({
  id: bindingId, ownerInstanceId: bindingId, ownerOrganizationName: bindingId, ticketId: bindingId, assignmentId: bindingId,
  decisionId: bindingId, reviewId: bindingId, responsibility: z.string().min(1).max(2000), requiredTools: stoppedTools.min(1).max(30),
  instructions: z.string().min(1).max(100000), summary: z.string().min(1).max(1_000_000), at: z.string().min(1),
})).max(60);
const helpText = decisionText(1000), digest = z.string().regex(/^[a-f0-9]{64}$/);
const stoppedHelp = z.strictObject({
  sequence: z.number().int().nonnegative(), transferCount: z.number().int().nonnegative().optional(),
  failureAfterRead: z.number().int().positive().optional(),
  requests: z.array(z.strictObject({
    preparation: z.strictObject({ source: helpText, action: helpText, inputDigest: digest, dependencyLockDigest: digest.nullable(),
      conditionsDigest: digest, outputId: helpText.optional(), independent: z.literal(true).optional() }).optional(),
    missing: helpText, purpose: helpText.optional(), version: helpText.optional(), checks: z.array(helpText).optional(),
    searched: z.array(helpText).optional(), continuing: helpText.optional(), id: z.string().min(1), assignmentId: z.string().min(1),
    revision: z.number().int().positive(), sequence: z.number().int().positive(), status: z.enum(['open', 'answered', 'resolved']),
    forwarded: z.literal(true).optional(), superseded: z.literal(true).optional(),
  })),
});
const draftOwner = { instanceId: bindingId, ticketId: bindingId, assignmentId: bindingId, receipt: GithubDraftReceiptSchema };
const objectSha = z.string().regex(/^[a-f0-9]{40}$/), byteCount = z.number().int().nonnegative();
const draftCheck = z.strictObject({ ...draftOwner, path: z.string().min(1).max(4096), blobSha: objectSha, bytes: byteCount });
const gitEntry = z.strictObject({ mode: z.enum(['100644', '100755', '120000', '160000']), sha: objectSha }).nullable();
const changedPath = z.strictObject({
  path: z.string().min(1).refine(path => Buffer.byteLength(path) <= 320), status: z.enum(['A', 'M', 'D', 'T']),
  before: gitEntry, after: gitEntry, bytes: byteCount.optional(), untrustedText: z.string().max(1024).optional(),
}).refine(({ status, before, after, bytes, untrustedText: text }) => {
  const regular = ['100644', '100755'].includes(after?.mode);
  if ((status === 'A') !== (before === null) || (status === 'D') !== (after === null) || regular !== (bytes !== undefined)) return false;
  return text === undefined || regular && Buffer.byteLength(text) === bytes && bytes <= 1024 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text) &&
    createHash('sha1').update('blob ' + bytes + '\0').update(text).digest('hex') === after.sha;
});
const draftReceipt = z.strictObject({ ...draftOwner, evidence: z.strictObject({
  baseSha: objectSha, candidateSha: objectSha, truncated: z.boolean(), changes: z.array(changedPath).max(8),
}).optional() }).refine(({ evidence, receipt }) => !evidence || evidence.baseSha === receipt.baseSha &&
  evidence.candidateSha === receipt.candidateSha &&
  evidence.changes.reduce((sum, file) => sum + Buffer.byteLength(file.untrustedText ?? ''), 0) <= 2048);

function verifyStoppedResult({ request, snapshot, accepted, commands }) {
  const fence = snapshot.admissionFence;
  if (fence && (fence.revision !== 1 || fence.submitId !== request.commandId || fence.requestHash !== fingerprint(request) ||
      snapshot.status !== 'stopped' || snapshot.executionStopped !== true || snapshot.ticketId || snapshot.assignmentId ||
      accepted || snapshot.receipts[request.commandId])) throw new Error('Invalid non-admission proof');
  if (snapshot.awaitingWorker?.some(id => !snapshot.ticketId || snapshot.receipts[id] !== 'applied' ||
      id !== request.commandId && !commands[id])) throw new Error('Invalid undelivered command binding');
  if (snapshot.launchFailure && (snapshot.status !== 'failed' || !snapshot.ticketId || !snapshot.assignmentId ||
      snapshot.launchFailure.assignmentId !== snapshot.assignmentId || !snapshot.launchFailure.inputRevision))
    throw new Error('Invalid Worker launch failure');
  if (request.taskContext?.materialMode !== 'pull') return;
  if (!snapshot.help) {
    if (snapshot.ticketId && snapshot.assignmentId && ['completed', 'stopped', 'failed', 'blocked'].includes(snapshot.status))
      throw new Error('Missing final Worker help checkpoint');
    return;
  }
  const { requests, sequence, transferCount = 0, failureAfterRead } = stoppedHelp.parse(snapshot.help);
  if (failureAfterRead !== undefined && (failureAfterRead !== sequence ||
      !requests.some(item => item.status === 'answered') || requests.some(item => item.status === 'open')))
    throw new Error('Failure did not follow the current Worker help answers');
  if (new Set(requests.map(item => item.id)).size !== requests.length ||
      new Set(requests.map(item => item.sequence)).size !== requests.length ||
      requests.some(item => item.sequence > sequence || item.revision > item.sequence ||
        item.status !== 'resolved' && item.assignmentId !== snapshot.assignmentId ||
        item.superseded && (!item.forwarded || item.status !== 'resolved')) ||
      Math.max(0, ...requests.map(item => item.sequence)) !== sequence ||
      requests.reduce((n, item) => n + item.revision, transferCount) !== sequence)
    throw new Error('Worker help checkpoint has a gap or a stale assignment');
}

// Read only this ticket's outgoing rows. Preserve target order for parallel
// results, registration order for files, and the prior paths for earlier rounds.
function stoppedResults(store, ticket, assignment, instanceId) {
  const bindings = store.db.prepare(`SELECT key, value FROM kv WHERE lower(key) GLOB 'process-delegation:out:*'
    AND json_extract(value,'$.request.parentTicketId')=? ORDER BY rowid`).all(ticket.id)
    .map(record => ({ name: record.key, ...JSON.parse(record.value) })).filter(row => !row.supply);
  const ordered = [...bindings].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const find = (...target) => ordered.find(row => row.name === 'process-delegation:out:' + key(ticket.id, assignment.id, ...target));
  const single = assignment && find();
  const parallel = assignment?.executionTargets?.length > 1;
  const current = !assignment ? [] : parallel ? assignment.executionTargets.map(id => find(id)).filter(Boolean)
    : single ? [single] : ordered.filter(row => row.request.parentAssignmentId === assignment.id);
  const results = current.flatMap(row => row.snapshot ?? []);
  const route = store.get('process-delegation:route:' + ticket.origin.triggerId);
  const routeTarget = typeof route === 'string' ? route : route?.target;
  const targetsOf = item => {
    if (item?.executionTargets && item.executionTargets.length > 1) return [...item.executionTargets];
    const singleTarget = item?.executionTarget ?? routeTarget;
    return singleTarget && singleTarget !== 'local' ? [singleTarget] : [];
  };
  const isRemote = (_ticket, item = assignment) => targetsOf(item).length > 0;
  const target = assignment?.executionTarget ?? routeTarget;
  const remote = parallel || target && target !== 'local';
  const rounds = new Map(), activeRound = new Map();
  for (const [index, item] of ticket.assignments.entries()) {
    if (item !== assignment && item.endedReason !== 'continuedAfterReview') continue;
    rounds.set(item.id, index);
    const itemTargets = targetsOf(item);
    for (const id of itemTargets.length ? itemTargets : [instanceId]) activeRound.set(id, index);
  }
  const producerEntries = [];
  for (const row of ordered) {
    const round = rounds.get(row.request.parentAssignmentId);
    if (runtimeApi.documentWork(row.request.delegatedWork) || row.error || row.stopped || row.snapshot?.status !== 'completed' ||
        row.request.parentDecisionId !== ticket.decisionId || round === undefined ||
        row.request.parentAssignmentId !== assignment?.id && !row.handoff?.stopped?.executionStopped) continue;
    const rowPaths = [...verifiedCurrentLineages(row.snapshot), ...verifiedProducerLineages(row.snapshot)];
    for (const path of rowPaths) {
      const leaf = path.at(-1);
      if (!leaf || rowPaths.some(other => other.some(step => step.parentTicketId === leaf.childTicketId &&
          step.parentAssignmentId === leaf.childAssignmentId && step.parentInstanceId === leaf.childInstanceId))) continue;
      activeRound.set(leaf.childInstanceId, Math.max(round, activeRound.get(leaf.childInstanceId) ?? -1));
      producerEntries.push({ producerId: leaf.childInstanceId, path, round });
    }
  }
  const producerPaths = [...new Map(producerEntries
    .filter(entry => activeRound.get(entry.producerId) === entry.round)
    .map(entry => [fingerprint(entry.path), entry.path])).values()];
  const paths = new Map(), decisions = new Map(), artifacts = new Map();
  const local = stoppedDecisions.parse(store.get('worker-decisions:' + ticket.id) ?? []);
  for (const decision of local) {
    if (decision.instanceId !== instanceId || decision.ticketId !== ticket.id ||
        !ticket.assignments.some(item => item.id === decision.assignmentId))
      throw new Error('Worker decision has no matching original assignment');
  }
  for (const row of ordered) {
    const { snapshot, request } = row;
    if (!snapshot) continue;
    if (snapshot.delegationId !== request.delegationId || snapshot.parentTicketId !== request.parentTicketId ||
        snapshot.parentAssignmentId !== request.parentAssignmentId || snapshot.childInstanceId !== request.targetInstanceId)
      throw new Error('Child response does not match the fixed assignment');
    verifyStoppedResult(row);
    const files = verifiedDelegationArtifacts(snapshot);
    // Decision history follows the same fixed receiving task and path rules
    // as artifact history, even when that producer supplied no files.
    if (snapshot.decisionLineages)
      verifiedDelegationArtifacts({ ...snapshot, artifacts: [], artifactLineages: snapshot.decisionLineages });
    if (snapshot.producerLineages) verifiedProducerLineages(snapshot);
    artifacts.set(snapshot, files);
    const links = [...snapshot.lineage ?? [], ...snapshot.parallelLinks ?? []];
    const chains = new Map(), parents = new Set();
    for (const link of links) {
      chains.set(link.childInstanceId, [...chains.get(link.parentInstanceId) ?? [], link]);
      parents.add(link.parentInstanceId);
    }
    const leaves = [...chains.values()].filter(path => !parents.has(path.at(-1).childInstanceId));
    for (const path of [...leaves, ...snapshot.artifactLineages ?? [], ...snapshot.decisionLineages ?? [],
      ...snapshot.producerLineages ?? []]) {
      const first = path[0];
      if (!first || first.parentInstanceId !== instanceId || first.parentDecisionId !== request.parentDecisionId ||
          first.parentTicketId !== ticket.id || first.delegationId !== request.delegationId ||
          first.parentAssignmentId !== request.parentAssignmentId || fingerprint(first.tools) !== fingerprint(request.tools) ||
          request.taskContext && ['scope', 'strength', 'assignment'].some(field => first[field] !== request.taskContext[field]))
        throw new Error('Child lineage changed the accepted parent scope or grant');
    }
    const matches = (item, link) => item.instanceId === link.childInstanceId && item.ticketId === link.childTicketId;
    for (const path of [...leaves, ...snapshot.artifactLineages ?? []])
      if (files.some(item => matches(item, path.at(-1)))) paths.set(fingerprint(path), path);
    const decisionPaths = [...leaves, ...snapshot.decisionLineages ?? []];
    const history = stoppedDecisions.parse(snapshot.workerDecisions ?? []);
    if (new Set(history.map(item => item.id)).size !== history.length) throw new Error('Worker decision has no matching delegated producer');
    for (const item of history) {
      if (!(item.instanceId === snapshot.childInstanceId && item.ticketId === snapshot.ticketId && item.assignmentId === snapshot.assignmentId) &&
          !decisionPaths.some(path => matches(item, path.at(-1)) && item.assignmentId === path.at(-1).childAssignmentId))
        throw new Error('Worker decision has no matching delegated producer');
    }
    // A normalizing parse must not change a decision already committed by
    // the producer. The live owner compares the original fingerprints too.
    if (history.some((item, i) => fingerprint(item) !== fingerprint(snapshot.workerDecisions[i])))
      throw new Error('Child response withdrew a committed Worker decision');
    for (const path of decisionPaths) if (snapshot.workerDecisions?.some(item =>
      matches(item, path.at(-1)) && item.assignmentId === path.at(-1).childAssignmentId)) decisions.set(fingerprint(path), path);
    if (snapshot.githubDraftReceipt !== undefined) snapshot.githubDraftReceipt = draftReceipt.parse(snapshot.githubDraftReceipt);
    if (snapshot.githubDraftFileVerification) snapshot.githubDraftFileVerification = draftCheck.parse(snapshot.githubDraftFileVerification);
    for (const draft of [snapshot.githubDraftReceipt, snapshot.githubDraftFileVerification]) if (draft &&
        !leaves.some(path => matches(draft, path.at(-1)) && draft.assignmentId === path.at(-1).childAssignmentId))
      throw new Error('Draft receipt does not belong to the current delegated producer');
    const holds = stoppedWaits.parse(snapshot.departmentWaits ?? []);
    if (new Set(holds.map(wait => wait.id)).size !== holds.length) throw new Error('Department wait does not belong to the fixed receiving assignment path');
    for (const wait of holds) if (!links.some(link => wait.ownerInstanceId === link.childInstanceId &&
        wait.ticketId === link.childTicketId && wait.assignmentId === link.childAssignmentId && wait.decisionId === link.childDecisionId))
      throw new Error('Department wait does not belong to the fixed receiving assignment path');
  }
  const waits = store.keys('process-department:wait:').map(name => store.get(name)).filter(wait =>
    wait.ticketId === ticket.id && liveTicket(ticket) && ticket.decisionId === wait.decisionId && assignment?.id === wait.assignmentId &&
    assignment.state !== 'ended' && assignment.resultReviews?.some(review => review.id === wait.reviewId && !review.decision) &&
    !assignment.resultReviews.at(-1)?.decision);
  const proof = (field, name) => {
    if (remote) return results.find(child => child[field])?.[field];
    const value = store.get(name);
    if (value) {
      if (value.instanceId !== instanceId || value.ticketId !== ticket.id || value.assignmentId !== assignment.id)
        throw new Error('Stored draft receipt does not belong to this Worker assignment');
      return (field === 'githubDraftReceipt' ? draftReceipt : draftCheck).parse(value);
    }
    return value;
  };
  return {
    results: () => results,
    remote: isRemote,
    producerLineages: () => producerPaths,
    artifacts: () => bindings.flatMap(row => artifacts.get(row.snapshot) ?? []),
    artifactLineages: () => [...paths.values()],
    decisionLineages: () => [...decisions.values()],
    designApprovalForTicket(current) {
      return current && new runtimeApi.ScopedRouter(store, instanceId).designApproval(current);
    },
    workerDecisionsForTicket() {
      const all = [...local, ...ordered.flatMap(row => row.snapshot?.workerDecisions ?? [])];
      return [...new Map(all.map(item => [item.id, item])).values()].sort((a, b) => a.at.localeCompare(b.at));
    },
    // Incoming machine triggers carry their handoff in taskContext. Only
    // Gateway "new" commands can establish a predecessorWorkRef.
    predecessorArtifacts: () => [],
    departmentWaitsForTicket: () => [...waits, ...results.flatMap(child => child.departmentWaits ?? [])],
    githubDraftReceipt: (id, aid) => proof('githubDraftReceipt', 'process-runtime:github-draft:receipt:' + key(id, aid)),
    githubDraftFileVerification: (id, aid) => proof('githubDraftFileVerification',
      'process-runtime:github-draft:file-check:' + JSON.stringify([id, aid])),
    recovering(engine) {
      const intent = store.get('process-retry:intent:' + key('explicit-retry', ticket.id, assignment.id));
      if (intent && liveTicket(ticket) && assignment.state !== 'ended' && ['pending', 'prepared'].includes(intent.phase) && intent.ticketId === ticket.id &&
          intent.assignmentId === assignment.id && intent.context === fingerprint([ticket.decisionId, ticket.mandate, ticket.origin,
            assignment.id, assignment.executionTarget, ...(assignment.executionTargets?.length ? [assignment.executionTargets] : []), assignment.continuation]))
        return !current.some(row => row.request.parentDecisionId === ticket.decisionId && row.replacement?.operationId === intent.id && row.replacement.needsDecision);
      const review = assignment.resultReviews?.at(-1), report = assignment.report;
      return reviewRecovering(engine.pendingReview(ticket)) || waits.length > 0 || remote && current.some(row =>
        !row.stopped && !row.replacement && row.request.parentDecisionId === ticket.decisionId && row.request.parentAssignmentId === assignment.id &&
        (row.handoff?.stopping || reviewRecovering(review) && row.reviewId === review.id && review.summary === report.summary &&
          report.at <= review.at || row.error && row.retryAt !== undefined &&
          report.summary === 'Child connection or command outcome is unavailable. The fixed task will be queried again; no replacement task was created.'));
    },
    reviewContext({ request: original, source }, grant, config) {
      const stored = store.get('process-runtime:worker-capabilities:' + ticket.id);
      const saved = stored && stoppedCapabilities.parse(stored);
      const basis = ticket.mandate.basis;
      let ceiling = config.workerTools;
      if (basis.via === 'delegation') {
        const authority = runtimeApi.delegationAuthority(source, original);
        const granted = stoppedTools.optional().parse(store.get('process-delegation:granted-tools:' + original.delegationId));
        ceiling = config.allowedParents.includes(source) && fingerprint(authority) === fingerprint(basis.delegation)
          ? original.tools.filter(name => grant?.tools.includes(name) && (!granted || granted.includes(name))) : [];
      }
      const tools = reviewGrantSet(ceiling.filter(name => config.workerTools.includes(name) &&
        (!saved || saved.tools.includes(name))), saved?.tools);
      const skills = canonicalSkills(config.workerSkills).filter(name => !saved || canonicalSkills(saved.skills).includes(name));
      const evidence = child => child && fingerprint([child.delegationId, child.childInstanceId, child.ticketId, child.assignmentId,
        child.status, child.summary, verifiedDelegationArtifacts(child), ...[child.githubDraftReceipt, child.githubDraftFileVerification,
          child.admissionFence, child.launchFailure, child.researchVerification, child.help, child.designApproval].filter(Boolean)]);
      const row = single, first = parallel ? current[0] : row;
      const authority = parallel ? { targets: assignment.executionTargets, tools, ...(current.length && {
        result: results.length !== current.length ? undefined : current.length === 1 && !first.parallelTarget
          ? evidence(first.snapshot) : fingerprint(results.map(evidence)), stopped: current.some(item => item.stopped) }) }
        : { target, tools, ...(row && { result: evidence(row.snapshot), stopped: row.stopped }) };
      const delegation = withReviewTransport(authority, { error: parallel ? current.find(item => item.error)?.error : row?.error,
        ...(first?.handoff?.recoveryGeneration && { recoveryGeneration: first.handoff.recoveryGeneration }) });
      return { delegation, capabilities: { tools, skills } };
    },
  };
}

function stoppedArtifactLinks(config, store, ticket) {
  const file = join(config.stateDir, 'task-files.json');
  const index = existsSync(file) && JSON.parse(readFileSync(file, 'utf8'));
  if (index && (index.version !== 1 || !index.tasks || Array.isArray(index.tasks))) throw new Error('Invalid task file index');
  // A committed report may precede publication of its HTTP index.
  const task = store.get('process-task-files:publish:' + ticket.id) ?? index?.tasks?.[ticket.id];
  if (!task) return [];
  const canonical = path => existsSync(path) ? realpathSync.native(path) : resolve(path);
  if (!isAbsolute(task.workspace) || !ticket.execution?.directory || !isAbsolute(ticket.execution.directory) ||
      relative(canonical(task.workspace), canonical(ticket.execution.directory)) || !Array.isArray(task.artifacts))
    throw new Error('Invalid task workspace binding');
  const versions = task.versions ?? [], bundle = task.currentBundle;
  if (bundle && task.artifacts.some(item => !versions.some(version => version.path === item.path &&
      version.assignmentId === bundle.assignmentId && version.version.bundle === bundle.bundle)))
    throw new Error('Invalid current artifact bundle');
  const prefix = '/jarvis/api/system/' + encodeURIComponent(config.instanceId) + '/artifacts/' + encodeURIComponent(ticket.id) + '/';
  return [...versions, ...task.artifacts.filter(item => !versions.some(version => version.path === item.path))].map(item => {
    const { version, assignmentId } = item;
    if (version && (version.path !== item.path || !ticket.assignments.some(entry => entry.id === assignmentId)))
      throw new Error('Invalid artifact assignment binding');
    const path = item.path.split('/').map(encodeURIComponent).join('/');
    const url = prefix + (version ? '@version/' + encodeURIComponent(assignmentId) + '/' + (version.bundle ?? version.sha256) + '/' : '') + path;
    return { title: item.title ?? item.path, url, downloadUrl: url + '?download=1', ...(version && { assignmentId, version }) };
  });
}

// A stopped process alone cannot prove that its host-side work has drained.
// Consult the same admission and shell records used for recovery, without
// constructing a bridge, assuming ownership or replaying any input.
function stoppedSessions({ instanceId, stateDir, workspace }) {
  const sessions = new Set(), bridge = join(stateDir, 'dsh-bridge-state.json');
  let identitiesMatch = true;
  if (existsSync(bridge)) {
    const state = JSON.parse(readFileSync(bridge, 'utf8'));
    const normalized = path => process.platform === 'win32' ? path.toLowerCase() : path;
    const namespace = nativeHash([instanceId, normalized(stateDir), normalized(workspace)]);
    const hash = text => createHash('sha256').update(text).digest('hex');
    if (state.version !== 1 || state.instanceId !== instanceId || state.workspace !== workspace || state.namespace !== namespace ||
        ![state.sessions, state.requests].every(rows => rows && typeof rows === 'object' && !Array.isArray(rows))) return false;
    const shell = bridgeShellJournal(state, () => { throw new Error('Read-only inspection'); });
    for (const [key, row] of Object.entries(state.sessions)) {
      if (key !== hash(row.sessionKey) || !roles.has(row.role) || row.sessionId !== `sjp-${namespace.slice(0, 24)}-${key.slice(0, 32)}` ||
          shell.bySession(row.sessionId).length) return false;
      sessions.add(row.sessionId);
    }
    for (const [key, row] of Object.entries(state.requests)) {
      if (row.state !== 'settled' || key !== nativeHash([row.sessionKey, row.requestId]) ||
          row.messageId !== 'sjp:' + nativeHash([namespace, row.sessionKey, row.requestId]) ||
          state.sessions[hash(row.sessionKey)]?.role !== row.role || !/^[a-f0-9]{64}$/.test(row.fingerprint) ||
          !['complete', 'cancelled', 'failed'].includes(row.result?.status) || typeof row.result.text !== 'string') return false;
    }
  }
  const file = join(stateDir, 'native-host.sqlite');
  // Never open an active native journal as immutable or create its WAL files.
  // Orphaned sidecars can also contain work whose main file is no longer here.
  if (['-wal', '-shm', '-journal'].some(suffix => statToken(file + suffix) !== 'missing')) return false;
  if (statToken(file) !== 'missing') {
    const journal = new NativeJournal(pathToFileURL(file).href + '?mode=ro&immutable=1', { instanceId, stateDir, workspace }, { readOnly: true });
    try {
      journal.db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      if (journal.db.prepare(`SELECT 1 FROM deliveries WHERE state NOT IN ('acknowledged','revoked')
          OR json_extract(value,'$.state') IS NOT state OR json_extract(value,'$.id') IS NOT id
          OR json_extract(value,'$.hash') IS NOT hash OR json_extract(value,'$.input.sessionId') IS NULL
          OR json_extract(value,'$.input.sessionId') NOT IN (SELECT id FROM sessions)
          LIMIT 1`).get() || journal.db.prepare(`SELECT 1 FROM shell_attempts_v1
            WHERE pending IS NOT 0 OR json_extract(value,'$.sweep')=1 LIMIT 1`).get()) return false;
      if (NativeHost.prototype.uncertainBackground.call({ journal }).length) return false;
      const bindings = new Map();
      for (const { id, value } of journal.db.prepare('SELECT id, value FROM sessions').all()) {
        const row = JSON.parse(value);
        if (typeof id !== 'string' || !id || typeof row?.id !== 'string' || !row.id) return false;
        // Check live work under both identities, but never certify a mismatch.
        if (id !== row.id) identitiesMatch = false;
        sessions.add(id);
        sessions.add(row.id);
        bindings.set(id, row);
      }
      for (const row of bindings.values()) {
        if (!isAbsolute(row.cwd) || !['orchestrator', 'worker'].includes(row.role)) return false;
        if (row.parent !== undefined) {
          const parent = bindings.get(row.parent);
          if (row.role !== 'worker' || parent?.role !== 'worker' || parent.parent !== undefined || relative(parent.cwd, row.cwd)) return false;
        } else if (row.role === 'worker' && !/^worker-.+/.test(row.id)) return false;
      }
    } finally { journal.close(); }
  }
  return { sessions, identitiesMatch };
}
const renameWait = new Int32Array(new SharedArrayBuffer(4));
function replaceAtomic(source, destination) {
  // Windows readers and indexing software can briefly deny replacing an
  // existing file. Keep the atomic rename and bound the synchronous retry.
  for (let attempt = 0; ; attempt++) {
    try { renameSync(source, destination); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
      Atomics.wait(renameWait, 0, 0, (attempt + 1) * 10);
    }
  }
}
const within = (root, path) => { const rel = relative(root, path); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)); };
function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Runtime directories must be absolute');
  mkdirSync(path, { recursive: true });
  return realpathSync(path);
}
function canonicalTarget(path) {
  const absolute = resolve(path);
  const missing = [];
  let ancestor = absolute;
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    missing.unshift(basename(ancestor));
    ancestor = parent;
  }
  return existsSync(ancestor) ? resolve(realpathSync(ancestor), ...missing) : absolute;
}
function normalized(config, rootDir) {
  if (!config || !/^[a-z][a-z0-9-]{0,47}$/.test(config.instanceId || '')) throw new Error('Invalid instance ID');
  for (const path of [config.stateDir, config.workspace]) {
    if (typeof path !== 'string' || !isAbsolute(path) || !within(rootDir, canonicalTarget(path))) throw new Error('Instance directories must stay within runtime root');
  }
  Store.ensureDirectory(config.stateDir);
  const stateDir = realpathSync(config.stateDir), workspace = directory(config.workspace);
  if (!within(rootDir, stateDir) || !within(rootDir, workspace)) throw new Error('Instance directories must stay within runtime root');
  if (within(stateDir, workspace) || within(workspace, stateDir)) throw new Error('Instance state and workspace must be separate');
  const model = config.model;
  if (!model || typeof model.provider !== 'string' || !model.provider || typeof model.model !== 'string' || !model.model) throw new Error('An existing DSH provider and model are required');
  if (Object.keys(model).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))) throw new Error('Provider credentials belong to DSH, not the instance');
  const workerTools = config.workerTools ?? ['read'];
  if (!Array.isArray(workerTools) || workerTools.some(name => !WORKER_TOOL_NAMES.includes(name))) throw new Error('Unsupported Worker tools');
  const roleModels = config.roleModels ?? {};
  if (!roleModels || typeof roleModels !== 'object' || Array.isArray(roleModels) || Object.keys(roleModels).some(role => !['worker', 'router'].includes(role))) throw new Error('Invalid role models');
  for (const value of Object.values(roleModels)) if (!value || !value.provider || !value.model || Object.keys(value).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))) throw new Error('Invalid role model reference');
  const workerSkills = WorkerSkillsSchema.parse(config.workerSkills ?? []);
  const maxWorkers = config.maxWorkers ?? 3;
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16) throw new Error('maxWorkers must be 1–16');
  const organizationName = String(config.organizationName || config.instanceId), description = String(config.description || organizationName);
  if (organizationName.length > 200 || description.length > 2000) throw new Error('Instance name or description is too long');
  for (const relation of ['children', 'parents']) {
    if (config[relation] !== undefined && (!Array.isArray(config[relation]) || config[relation].some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id)))) throw new Error(`Invalid instance ${relation}`);
  }
  return { instanceId: config.instanceId, organizationName, description,
    ...(typeof config.roleSkill === 'string' && { roleSkill: config.roleSkill }),
    ...(typeof config.role === 'string' && { role: config.role }),
    brainName: String(config.brainName || '贾维斯'), stateDir, workspace, engine: normalizeEngineConfig(config.engine), model: { ...model }, roleModels: structuredClone(roleModels), workerSkills: [...new Set(workerSkills)], workerTools: [...new Set(workerTools)], maxWorkers };
}

function delegationGraph(instances, rawInstances) {
  const relations = new Map(rawInstances.map(raw => [raw.instanceId, { children: [...new Set(raw.children ?? [])], parents: [...new Set(raw.parents ?? [])] }]));
  for (const [id, relation] of relations) for (const target of [...relation.children, ...relation.parents]) {
    if (id === target) throw new Error('An instance cannot delegate to itself');
    if (!instances.has(target)) throw new Error('Unknown instance in delegation relationship');
  }
  // A one-sided declaration is unavailable, but it must not hide a configured cycle.
  const edges = new Map([...relations].map(([id, relation]) => [id, new Set(relation.children)]));
  for (const [id, relation] of relations) for (const parent of relation.parents) edges.get(parent).add(id);
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visiting.has(id)) throw new Error('Delegation relationships cannot contain a cycle');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const child of edges.get(id)) visit(child);
    visiting.delete(id); visited.add(id);
  }
  for (const id of instances.keys()) visit(id);
  for (const [id, item] of instances) {
    item.config.allowedParents = relations.get(id).parents.filter(parent => relations.get(parent).children.includes(id));
    item.config.delegationTargets = relations.get(id).children.filter(child => relations.get(child).parents.includes(id)).map(child => {
      const target = instances.get(child).config;
      // These host-owned hints trigger preflight even for opaque department IDs.
      // They do not add skills to the child's own execution permissions.
      const roleSkills = WorkerSkillsSchema.parse(roleSet(target));
      const workerSkills = canonicalSkills(target.workerSkills);
      return { instanceId: child, organizationName: target.organizationName, description: target.description,
        roleSkills, workerSkills,
        tools: item.config.workerTools.filter(tool => target.workerTools.includes(tool)) };
    });
  }
}

// Check without starting a department. A slow adapter cannot outlive its original parent chain.
export async function verifyOperationParents(manager, source, { tool, parent }, operationId) {
  const owners = new Map();
  const verify = async () => {
    const seen = new Set(), check = item => {
      const id = item.config.instanceId, bound = owners.get(id);
      if (manager.closing || manager.reconfiguring || manager.instances.get(id) !== item ||
          manager.topologyTransitions.has(id) || manager.capabilityTransitions.has(id) || manager.capabilityHolds.get(id)?.frozen ||
          !item.peer || item.pullProtocol !== 1 || !['running', 'starting'].includes(item.phase) ||
          bound && (bound.generation !== item.generation || bound.peer !== item.peer || bound.stopEpoch !== item.stopEpoch))
        throw new Error('The original material authorization owner changed');
      if (!bound) owners.set(id, { generation: item.generation, peer: item.peer, stopEpoch: item.stopEpoch, item });
    };
    let receiver = source, edge = parent;
    while (edge) {
      check(receiver);
      const target = manager.instances.get(edge.instanceId), id = receiver.config.instanceId;
      if (!target || seen.has(id) || !receiver.config.allowedParents.includes(edge.instanceId))
        throw new Error('Invalid material operation authority');
      check(target);
      seen.add(id);
      manager.operationStops?.check(edge.instanceId, edge.ticketId);
      const request = { receiver: id, tool, parent: edge };
      const prior = owners.get(id);
      if (prior.grant && nativeHash(request) !== prior.grant) throw new Error('The original material grant changed');
      prior.grant = nativeHash(request);
      if (operationId && target.operationProtocol === 2) request.watchLaunch = true;
      const binding = operationId && manager.operationPermits.bindParent(operationId, target, edge.ticketId, edge);
      const answer = await target.peer.call('taskMaterials.permit', request, 5000);
      binding?.(answer?.epoch);
      if (answer?.authorized !== true) throw new Error('The operation was not authorized');
      receiver = target;
      edge = answer.parent;
    }
    if (parent && (seen.size + 1 !== owners.size || owners.get(receiver.config.instanceId)?.grant))
      throw new Error('The original material authority chain changed');
    for (const owner of owners.values()) check(owner.item);
  };
  await verify();
  return verify;
}

function configuration(rawInstances, rootDir) {
  if (!Array.isArray(rawInstances)) throw new Error('Instance configuration must be an array');
  const instances = new Map();
  for (const raw of rawInstances) {
    const instance = normalized(raw, rootDir);
    if (instances.has(instance.instanceId)) throw new Error('Duplicate instance ID');
    for (const previous of instances.values()) {
      for (const first of [instance.stateDir, instance.workspace]) for (const second of [previous.config.stateDir, previous.config.workspace]) {
        if (within(first, second) || within(second, first)) throw new Error('Instances cannot share or nest state/workspace directories');
      }
    }
    instances.set(instance.instanceId, { config: instance, phase: 'stopped', generation: 0, stopEpoch: 0, child: null, peer: null, bridge: null, native: null, operation: null, sleepReason: undefined, sleepAt: undefined });
  }
  delegationGraph(instances, rawInstances);
  for (const { config } of instances.values()) ensureWorkspaceBoundary(config.workspace);
  return instances;
}

const sameConfiguration = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const metadata = config => ({ organizationName: config.organizationName, brainName: config.brainName, description: config.description,
  delegationTargets: config.delegationTargets.map(({ instanceId, organizationName, description }) => ({ instanceId, organizationName, description })) });
// A running Router binds its descriptors. Keep that generation's names while accepting the existing catalog's additive targets and permission updates.
function ownerTargets(config, ownerMetadata) {
  return config.delegationTargets.map(target => {
    const prior = ownerMetadata?.delegationTargets.find(item => item.instanceId === target.instanceId);
    return prior ? { ...target, organizationName: prior.organizationName, description: prior.description } : target;
  });
}
function metadataPending(item) {
  if (!item.child || !item.runtimeMetadata) return false;
  const current = metadata(item.config), known = new Set(item.runtimeMetadata.delegationTargets.map(target => target.instanceId));
  return !sameConfiguration(item.runtimeMetadata, { ...current, delegationTargets: current.delegationTargets.filter(target => known.has(target.instanceId)) });
}
function delegationLimits(instances, config) {
  return config.allowedParents.map(sourceInstanceId => ({
    sourceInstanceId, tools: instances.get(sourceInstanceId).config.delegationTargets.find(target => target.instanceId === config.instanceId).tools,
  }));
}
// A never-started, stopped child cannot own an in-flight delegated execution.
// Its initial tool selection changes the parent's future catalog, not the
// permissions of any existing parent Worker. The business owner independently
// refuses catalog changes for a target with any saved task/assignment binding.
function initialChildCatalogChange(previous, next, id, configuredIds) {
  const item = previous.get(id), config = next.get(id)?.config;
  if (!item || !config || !sameConfiguration(item.config, { ...config, delegationTargets: item.config.delegationTargets })) return false;
  const targets = new Map(config.delegationTargets.map(target => [target.instanceId, target]));
  if (targets.size !== item.config.delegationTargets.length) return false;
  let changed = false;
  for (const target of item.config.delegationTargets) {
    const current = targets.get(target.instanceId);
    if (!current || !sameConfiguration(target, { ...current, tools: target.tools })) return false;
    if (sameConfiguration(target.tools, current.tools)) continue;
    const child = previous.get(target.instanceId);
    if (!child || child.phase !== 'stopped' || child.generation !== 0 || child.startup || child.child || child.bridge || child.native
      || child.operation || child.cleanupPending || configuredIds && !configuredIds.includes(target.instanceId)) return false;
    changed = true;
  }
  return changed;
}
// An online addition can introduce new children, but cannot rewrite any existing
// grant, change its order, or change the configuration of an existing instance.
function onlyAddsChildren(previous, next) {
  if (!previous.size || next.size <= previous.size) return false;
  for (const [id, item] of previous) {
    const config = next.get(id)?.config;
    if (!config) return false;
    const delegationTargets = config.delegationTargets.filter(target => previous.has(target.instanceId));
    if (!sameConfiguration(item.config, { ...config, delegationTargets })) return false;
  }
  return [...next].every(([id, item]) => previous.has(id) || item.config.allowedParents.length > 0);
}
const capabilityFingerprint = instances => nativeHash(instances.map(item => ({ instanceId: item.instanceId,
  ownerId: item.ownerId, generation: item.generation, work: item.work.map(work => [work.kind, work.id]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) }))
  .sort((a, b) => a.instanceId.localeCompare(b.instanceId)));
const confirmedCapabilityWork = (fresh, expected) => fresh.instances.every(item => {
  const prior = expected.instances?.find(row => row.instanceId === item.instanceId);
  return prior && prior.ownerId === item.ownerId && prior.generation === item.generation && item.work.every(work => prior.work.some(old => old.id === work.id && old.kind === work.kind));
});
const capabilityConflict = (message, blockers) => Object.assign(new Error(message), { status: 409, ...(Array.isArray(blockers) ? { blockers } : {}) });
function normalizeTopologyBlocker(task, instances, fallbackInstanceId = '', fallbackOrganization = '') {
  const instanceId = typeof task?.instanceId === 'string' && task.instanceId ? task.instanceId : fallbackInstanceId;
  const org = instances?.get?.(instanceId)?.config?.organizationName;
  const organization = typeof task?.organization === 'string' && task.organization
    ? task.organization
    : (typeof task?.name === 'string' && task.name ? task.name : (org || fallbackOrganization || instanceId || '未知组织'));
  const ticketId = typeof task?.ticketId === 'string' && task.ticketId ? task.ticketId : null;
  const kind = typeof task?.kind === 'string' && task.kind ? task.kind : 'work';
  const title = String(task?.title || task?.kind || '未结束工作').slice(0, 200);
  const status = typeof task?.status === 'string' && task.status ? task.status : 'unknown';
  return { kind, instanceId, organization, ticketId, title, status };
}
function topologyBlocked(tasks, instances) {
  const status = { awaiting_input: '等待人工', blocked: '等待处理', stopping: '取消收尾中', running: '执行中', queued: '排队中', preparing: '交接中' };
  const blockers = tasks.map(task => normalizeTopologyBlocker(task, instances));
  const labels = blockers.slice(0, 12).map(task => `${task.organization}：${task.title}（${status[task.status] || task.status || '待收尾'}${task.ticketId ? `，工单 ${task.ticketId}` : ''}）`);
  return capabilityConflict(`请等待相关组织的旧工单与会话结束后再移动：${labels.join('；')}${blockers.length > 12 ? `；另有 ${blockers.length - 12} 项` : ''}。旧工单继续沿原路径处理。`, blockers);
}

/** DSH owns this manager; each configured business runtime has its own OS process and durable state. */
export class ProcessManager {
  #artifacts = new ArtifactBatches(this);
  operationPermits = new OperationPermits(this);
  #draftDrains = new Map();
  #processObservers = new Set();
  #spawnTimes = new WeakMap();
  #delegationObservers = new Set();
  #delegationProgress = new Map();
  #stoppedQueries = new WeakMap();
  #constraintVerifier;
  #supplyAuthorizer;
  #readSupplyAttempt;
  #supplyReceipts = new WeakMap();
  #management;
  #customOwner;
  #defaultHealth;
  constructor(ctx, config, { conversationModel, modelCatalog, preset, credentials, getCredentials = () => credentials, executionHeld = false,
    bridgeFactory = (instance, tool) => new DshBridge(ctx, instance, tool,
      { preset, credentials: getCredentials(), ...(instance.instanceId === 'root' ? { conversationModel } : {}) }),
    nativeFactory, workspaceAllocator, taskMaterials, businessEvidence, modelVerification, policyProtocol,
    healthInspector, probeModel, verifyHostAttestedConstraints, authorizeSupplyAction, readPendingSupplyAction,
    entry = childEntry, initialCapabilityHolds = [], lifecycleParticipants = {}, canRecoverInstance = () => true, onInstanceStarted = () => {}, managementIdleMs = 15000, autoWakeChildren = false, canAutoWakeTarget = () => true, wakeTarget = null, businessIdleMs = 15 * 60000 } = {}) {
    this.ctx = ctx; this.rootDir = directory(config.rootDir); this.bridgeFactory = bridgeFactory; this.entry = entry;
    this.#customOwner = !!nativeFactory || entry !== childEntry;
    this.childPolicy = entry === childEntry || policyProtocol === 1;
    this.nativeFactory = nativeFactory ?? ((instance, peer, options) =>
      new ReportingNativeHost(ctx, instance, peer, { ...options, modelCatalog, credentials: getCredentials() }));
    this.workspaceRuntime = lifecycleParticipants.root;
    this.#management = config.systemManagement ?? this.workspaceRuntime?.config?.systemManagement;
    this.workspaceAllocator = workspaceAllocator;
    this.#defaultHealth = new HealthInspector({
      modelCatalog: modelCatalog ?? ctx.sessionController?.modelCatalog?.bind(ctx.sessionController),
      probeModel: probeModel ?? ctx.llm?.probeModel?.bind(ctx.llm)
        ?? (ctx.llm?.resolveModelInfo && (async ({ provider, model }, { signal }) => {
          const info = await ctx.llm.resolveModelInfo(provider, model, signal);
          return info?.provider === provider && info.id === model && info.available !== false && info.disabled !== true;
        })),
    });
    this.healthInspector = healthInspector ?? this.#defaultHealth;
    this.#constraintVerifier = verifyHostAttestedConstraints;
    this.#supplyAuthorizer = authorizeSupplyAction;
    this.#readSupplyAttempt = readPendingSupplyAction ?? runtimeApi.readPendingSupplyAction ?? pendingSupplyAttempt;
    this.workspaceProtocol = !!workspaceAllocator || (!nativeFactory && this.childPolicy && !!this.workspaceRuntime?.openWorkspaceHub);
    this.executionHeld = executionHeld;
    this.pullProtocol = 1; // Negotiated on each new owner, never inferred for restored tasks.
    this.modelVerification = typeof modelVerification === 'function' ? modelVerification : undefined;
    this.businessEvidence = typeof businessEvidence === 'function' ? businessEvidence : undefined;
    this.taskMaterials = typeof taskMaterials === 'function' ? taskMaterials : undefined;
    this.managementIdleMs = Number.isInteger(managementIdleMs) && managementIdleMs > 0 ? managementIdleMs : 15000;
    this.autoWakeChildren = autoWakeChildren === true;
    this.canAutoWakeTarget = typeof canAutoWakeTarget === 'function' ? canAutoWakeTarget : () => true;
    this.wakeTarget = typeof wakeTarget === 'function' ? wakeTarget : null;
    this.businessIdleMs = Number.isInteger(businessIdleMs) && businessIdleMs > 0 ? businessIdleMs : 15 * 60000;
    this.instances = configuration(config.instances ?? [], this.rootDir); this.closing = false; this.reconfiguring = false;
    this.stoppedSettingsCache = new Map();
    this.stoppedSessionEvidence = new WeakMap();
    this.settingsReads = new WeakMap();
    this.configurationRevision = 0;
    this.canRecoverInstance = canRecoverInstance;
    this.onInstanceStarted = onInstanceStarted;
    this.capabilityHolds = new Map(); this.foregroundRequests = new Map(); this.capabilitySnapshots = new Map(); this.capabilityOwnerId = randomUUID(); this.capabilityStopsStarted = new Set();
    this.capabilityTransitions = new Set();
    this.topologyTransitions = new Set();
    this.githubDrafts = new DelegatedGithubDrafts(id => this.instances.get(id), id => this.closing ||
      this.topologyTransitions.has(id) || this.capabilityTransitions.has(id) || this.capabilityHolds.get(id)?.frozen, { protocol: 2, rootDir: this.rootDir,
        ownerDirectories: () => [...this.instances.values()].map(entry => entry.config.stateDir) });
    this.lifecycleParticipants = new Map(Object.entries(lifecycleParticipants)); this.lifecycleOwnerId = randomUUID();
    const holds = Array.isArray(initialCapabilityHolds) ? initialCapabilityHolds : Object.entries(initialCapabilityHolds).map(([instanceId, operationId]) => ({ instanceId, operationId }));
    for (const hold of holds) {
      this.instance(hold.instanceId); this.validateCapabilityOperation(hold.operationId);
      this.capabilityHolds.set(hold.instanceId, { operationId: hold.operationId, frozen: hold.frozen === true });
    }
    this.releaseLock = lockSync(this.rootDir, { stale: 30000, onCompromised: () => { void this.close(); } });
    try {
      if (!executionHeld) this.#openOperationLocks();
      installNativeLifecycleGuard(ctx, [...this.instances.values()].map(item => item.config));
      installBridgeLifecycleGuard(ctx, [...this.instances.values()].map(item => item.config));
      for (const [id, participant] of this.lifecycleParticipants) {
        if (!participant || !['bindLifecycle', 'resumeInstance', 'suspendInstance'].every(method => typeof participant[method] === 'function')) throw new Error('Invalid instance lifecycle participant');
        participant.bindLifecycle({ runtimeId: this.lifecycleOwnerId, state: () => this.lifecycleState(id) });
        participant.setCapabilityHold?.(this.capabilityHolds.get(id));
      }
      for (const item of this.instances.values()) {
        const intent = this.cleanupIntent(item);
        if (intent?.pending) {
          if (intent.suspendInFlight === true) {
            if (!executionHeld) this.saveCleanupIntent(item, false);
          }
          else { item.cleanupPending = true; item.phase = 'failed'; }
        }
      }
      this.restoreStartups();
      this.record();
    } catch (error) { this.launchLock?.close(); this.releaseLock(); throw error; }
    this.initialization = executionHeld ? Promise.resolve() : this.#recoverOperations();
  }
  #openOperationLocks() {
    this.operationStops = new StopFences(this.rootDir);
    this.launchLock = new LaunchLock(this.rootDir);
  }
  #recoverOperations() {
    return Promise.resolve().then(async () => {
      await this.recoverCleanup();
      if (this.closing) return;
      await this.syncRepoRegistry();
      const management = this.workspaceRuntime?.config?.systemManagement;
      if (management?.inspectDeployedRelease && !management.externalObservers?.inspectProductionDeployment) {
        const { productionDeploymentObserver } = await import('./host-repo-broker.mjs');
        management.externalObservers = { ...management.externalObservers,
          inspectProductionDeployment: productionDeploymentObserver(management.inspectDeployedRelease.bind(management)) };
      }
      await this.workspaceRuntime?.reconcilePendingOperations?.(orgId => this.#openRepoService(orgId));
      if (!this.closing) await this.recoverRestarts();
    });
  }
  /** Observe native child creation before initialization can discard an owner handle. */
  observeProcesses(observer) {
    this.#processObservers.add(observer);
    return () => this.#processObservers.delete(observer);
  }
  /** A wake-up hint only. No ticket data or permission crosses this hook. */
  observeDelegations(observer) {
    this.#delegationObservers.add(observer);
    return () => {
      this.#delegationObservers.delete(observer);
      if (!this.#delegationObservers.size) this.#delegationProgress.clear();
    };
  }
  #delegationActivity(source, target, request, result) {
    if (!this.#delegationObservers.size || this.closing || this.reconfiguring || source.phase !== 'running') return;
    // Repeated receipt queries must not turn into another event poll. Keep
    // only small progress fields, never a cached delegation response.
    const key = `${source.config.instanceId}:${source.generation}:${target.config.instanceId}:${target.generation}:${request.delegationId}`;
    const before = this.#delegationProgress.get(key);
    const progress = [result?.status, result?.ticketId, result?.assignmentId, result?.question?.id, result?.help?.sequence, result?.executionStopped];
    if (request.operation === 'query' && before && progress.every((value, i) => value === before[i])) return;
    this.#delegationProgress.set(key, progress);
    if (this.#delegationProgress.size > 512) this.#delegationProgress.delete(this.#delegationProgress.keys().next().value);
    for (const observer of this.#delegationObservers) {
      try { observer(); } catch { /* Feedback polling will recover; the delegation receipt is authoritative. */ }
    }
  }
  #notifyProcessObservers(item, child, owner) {
    const failures = [];
    // One failed observer must not hide this native child from another observer's cleanup.
    for (const observer of [...this.#processObservers]) {
      try { observer(item, child, owner); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
  }
  #canRetryRecovery(item) {
    if (!item?.cleanupPending || !item.recoveryId || item.phase !== 'failed' ||
        (item.explicitlyStopped && item.manualStartEpoch !== item.stopEpoch) || item.child || item.management ||
        this.closing || this.reconfiguring) return false;
    const id = item.config.instanceId;
    if (this.capabilityHolds.has(id) || this.capabilityTransitions.has(id) || this.topologyTransitions.has(id)) return false;
    try {
      // A failed manual stop still owes its original cancellation. Only the
      // stop action may retry it. Unreadable intent never grants recovery.
      if (id === 'root' && !this.canRecoverInstance(id, { manual: true })) return false;
      const intent = this.cleanupIntent(item);
      return !intent?.pending || intent.suspendInFlight === true;
    } catch { return false; }
  }
  lifecycleState(id) {
    const item = this.instances.get(id);
    return { instanceId: id, configured: Boolean(item), phase: item?.phase ?? 'stopped', generation: item?.generation ?? 0,
      cleanupPending: item?.cleanupPending === true, ...(this.#canRetryRecovery(item) ? { canRetryRecovery: true, recoveryId: item.recoveryId } : {}),
      capabilityHold: this.capabilityHolds.get(id),
      capabilityTransitioning: this.capabilityTransitions.has(id), closing: this.closing };
  }
  suspendParticipant(item, reason) {
    const previous = item.participantSuspension;
    if (previous && !previous.settled) return previous.promise;
    const participant = this.lifecycleParticipants.get(item.config.instanceId);
    if (!participant) return Promise.resolve();
    const suspension = { settled: false, promise: undefined };
    // Calling suspend is deliberately synchronous: the participant revokes its
    // lease before any management request or lifecycle operation can be awaited.
    try { suspension.promise = Promise.resolve(participant.suspendInstance(reason)); }
    catch (error) { suspension.promise = Promise.reject(error); }
    suspension.promise = suspension.promise.finally(() => { suspension.settled = true; });
    void suspension.promise.catch(() => {});
    item.participantSuspension = suspension;
    return suspension.promise;
  }
  beginStop(item, reason) {
    this.operationPermits.revoke(item);
    this.#artifacts.revokeOwner(item);
    item.recoveryId = undefined;
    // An idle close or one-shot read may be ahead of this stop in the slot.
    // Its generation can disappear before stopInstance runs. Join its result.
    item.stoppingManagement ??= item.management;
    item.phase = 'stopping'; item.cleanupPending = true;
    if (cancelStartup(item.startup)) this.event(item, 'startup-cancelling', { attemptId: item.startup.id, stage: item.startup.stage, elapsedMs: item.startup.elapsedMs });
    this.suspendParticipant(item, reason);
    if (item.native?.setLifecycleStopping && !item.nativeStopping) {
      // Fence all business owners now. Waiting for their ordered close calls
      // would leave later owners settling turns while earlier ones drain.
      // On IPC loss native admission must stay closed and cancellation must
      // still run. The regular close acknowledgement remains mandatory.
      const fence = item.peer?.call('lifecycle.stopping', {}, 3000).catch(() => {});
      item.nativeStopping = Promise.resolve(item.native.setLifecycleStopping(true, fence));
      void item.nativeStopping.catch(() => {});
    }
    item.bridge?.setLifecycleStopping?.(true);
    this.record();
  }
  instance(id) {
    const instance = this.instances.get(id);
    if (!instance) throw new Error('Unknown SuperJarvis instance');
    return instance;
  }
  #processIdentity(item) {
    const child = item.child ?? item.verification?.child;
    const management = item.management ?? item.pendingManagementCleanup?.owner;
    const pid = child?.pid ?? null;
    const managementPid = management?.ended ? null : management?.child.pid ?? null;
    const pidStartedAt = this.#spawnTimes.get(child);
    // The update worker also accepts processStartedAt from existing writer records.
    return { pid, ...(pid && pidStartedAt && { pidStartedAt, processStartedAt: pidStartedAt }),
      ...(management && { managementPid, managementPhase: management.phase,
        ...(managementPid && { managementStartedAt: this.#spawnTimes.get(management.child) }) }) };
  }
  status({ persistent = false } = {}) {
    return { hostPid: process.pid, instances: [...this.instances.values()].map(item => ({ instanceId: item.config.instanceId,
      ...this.#processIdentity(item), phase: item.phase, generation: item.generation,
      ...(item.executionHeld && { executionHeld: true }),
      ...(!persistent && this.#canRetryRecovery(item) ? { canRetryRecovery: true, recoveryId: item.recoveryId }
        : item.explicitlyStopped ? { explicitlyStopped: true } : {}),
      ...(item.phase === 'stopped' && !item.explicitlyStopped && item.sleepReason === 'idle' ? { sleepReason: item.sleepReason, sleepAt: item.sleepAt } : {}),
      ...(item.startup ? { startup: startupSnapshot(item.startup) } : {}),
      ...(metadataPending(item) ? { metadataPending: true } : {}),
      ...(this.capabilityHolds.has(item.config.instanceId) ? { capabilityHold: { ...this.capabilityHolds.get(item.config.instanceId) } } : {}),
      ...(item.cleanupPending ? { cleanupPending: true } : {}), ...(item.error || item.managementError ? { error: item.error || item.managementError } : {}) })) };
  }
  #assertExecutionAllowed() {
    if (this.executionHeld) throw new Error('Execution is paused during startup verification');
  }
  reconfigure(rawInstances, { persist = () => {} } = {}) {
    this.#assertExecutionAllowed();
    if (this.reconfiguring) throw new Error('Runtime configuration is changing');
    return this.applyConfiguration(configuration(rawInstances, this.rootDir), persist);
  }
  /** Save identity labels and independently selected models without replacing any live or management owner. */
  reconfigureScoped(rawInstances, { persist = () => {} } = {}) {
    this.#assertExecutionAllowed();
    if (this.closing || this.reconfiguring) throw new Error('Runtime configuration is changing or closing');
    const next = configuration(rawInstances, this.rootDir), updates = [];
    if (next.size !== this.instances.size) throw new Error('Scoped organization updates cannot change topology');
    for (const [id, item] of this.instances) {
      const config = next.get(id)?.config;
      const expected = config && { ...item.config, organizationName: config.organizationName, brainName: config.brainName,
        description: config.description, model: config.model, roleModels: config.roleModels,
        delegationTargets: ownerTargets(item.config, metadata(config)) };
      if (!config || !sameConfiguration(expected, config)) throw new Error('Scoped organization updates cannot change directories, topology or permissions');
      if (sameConfiguration(item.config, config)) continue;
      this.capabilityLifecycle(item);
      if (['starting', 'stopping'].includes(item.phase) || item.cleanupPending || item.operation && item.operationKind !== 'management') {
        throw capabilityConflict('相关组织正在启停或清理，请完成后再保存');
      }
      const modelChanged = !sameConfiguration(item.config.model, config.model) || !sameConfiguration(item.config.roleModels, config.roleModels);
      if (modelChanged && (item.phase !== 'stopped' || item.child || item.bridge || item.native)) throw new Error('Changed model instances must be stopped before saving configuration');
      if (['requested', 'restarting'].includes(this.restartIntent(item)?.phase)) throw capabilityConflict('相关组织正在重启，请等待重启完成后再保存');
      updates.push({ item, previous: item.config, config });
    }
    // No asynchronous owner calls in this turn: failed recording/commit rolls both in-memory configuration and status back.
    for (const update of updates) update.item.config = update.config;
    try { this.record(); persist(); this.stoppedSettingsCache.clear(); this.configurationRevision++; }
    catch (error) {
      for (const update of updates) update.item.config = update.previous;
      try { this.record(); } catch { /* Retain the original save failure. */ }
      throw error;
    }
    return this.status();
  }
  applyConfiguration(next, persist) {
    if (this.closing) throw new Error('Runtime manager is closing');
    const previous = this.instances, addition = onlyAddsChildren(previous, next);
    if (!addition && [...previous.values()].some(item => item.management || this.#artifacts.busy(item))) throw new Error('Management owners must be closed before saving configuration');
    const catalogUpdates = [];
    for (const [id, item] of previous) {
      const replacement = next.get(id);
      if (replacement && sameConfiguration(item.config, replacement.config)) {
        next.set(id, item); continue;
      }
      if (addition) {
        this.capabilityLifecycle(item);
        // An outstanding restart binds the complete durable config hash.
        if (['requested', 'restarting'].includes(this.restartIntent(item)?.phase)) {
          throw capabilityConflict('实例正在重启，请等待重启完成后再添加下级');
        }
        // The daily chat lease and in-flight IPCs both refer to this exact owner.
        catalogUpdates.push([item, replacement.config]);
        next.set(id, item); continue;
      }
      if (item.phase !== 'stopped' || item.child || item.bridge || item.native || item.operation || item.cleanupPending) throw new Error('Changed instances must be stopped before saving configuration');
      if (replacement && (item.config.stateDir !== replacement.config.stateDir || item.config.workspace !== replacement.config.workspace) && readdirSync(item.config.stateDir).length) {
        throw new Error('Cannot reassign instance directories after persistent state exists');
      }
      if (replacement) next.set(id, { ...item, config: replacement.config });
    }
    for (const [id, item] of next) for (const [previousId, old] of previous) {
      if (id !== previousId && (within(item.config.stateDir, old.config.stateDir) || within(old.config.stateDir, item.config.stateDir)) && readdirSync(old.config.stateDir).length) {
        throw new Error('Cannot reassign persistent state to another instance');
      }
    }
    for (const [id, item] of next) if (!previous.has(id)) this.restoreChildIntent(item);
    this.instances = next;
    try {
      // Preparing guards can fail before either durable configuration commit.
      // Registered historical ownership remains fail-closed on a caller rollback.
      installNativeLifecycleGuard(this.ctx, [...next.values()].map(item => item.config));
      installBridgeLifecycleGuard(this.ctx, [...next.values()].map(item => item.config));
      this.record();
      if (this.launchLock && (catalogUpdates.length || previous.size !== next.size ||
          [...next].some(([id, row]) => !isDeepStrictEqual(row.config.allowedParents, previous.get(id)?.config.allowedParents))))
        this.bumpRevision('topologyRevision');
      if (this.launchLock && [...next].some(([id, row]) => {
        const prior = previous.get(id)?.config;
        return prior && (row.config.roleSkill !== prior.roleSkill || row.config.role !== prior.role ||
          !isDeepStrictEqual(row.config.workerTools, prior.workerTools) ||
          !isDeepStrictEqual(row.config.workerSkills, prior.workerSkills));
      })) this.bumpRevision('capabilityRevision');
      // The caller atomically commits its durable configuration in this same synchronous turn.
      persist();
      this.stoppedSettingsCache.clear();
      this.configurationRevision++;
    } catch (error) {
      this.instances = previous;
      try { this.record(); } catch { /* The previous in-memory configuration remains authoritative until restart. */ }
      throw error;
    }
    for (const [item, config] of catalogUpdates) item.config = config;
    if (!addition) for (const [id, participant] of this.lifecycleParticipants) participant.setCapabilityHold?.(this.capabilityHolds.get(id));
    return this.status();
  }
  async reconfigureManaged(rawInstances, { persist = () => {}, signal } = {}) {
    signal?.throwIfAborted();
    if (this.closing || this.reconfiguring) throw new Error('Runtime configuration is changing or closing');
    const next = configuration(rawInstances, this.rootDir);
    if (onlyAddsChildren(this.instances, next)) return this.applyConfiguration(next, persist);
    this.reconfiguring = true;
    for (const current of this.instances.values()) this.operationPermits.revoke(current);
    const operation = (async () => {
      // No exclusive lock is held while an authorized holder drains. Historical controls can still finish.
      const previous = this.instances, configs = new Map([...previous].map(([id, item]) => [id, item.config]));
      await this.#artifacts.drain();
      signal?.throwIfAborted();
      for (const item of previous.values()) {
        await this.exclusive(item, async () => {
          signal?.throwIfAborted();
          if (item.pendingManagementCleanup) throw capabilityConflict('管理进程清理未确认，请稍后重试：' + item.managementError);
          const owner = item.management;
          if (!owner) return;
          await this.requireConnectionIdle(item, owner);
          signal?.throwIfAborted();
          try { await this.closeManagement(item); }
          catch (error) { throw capabilityConflict('管理进程清理未确认，请稍后重试：' + error.message); }
        }, { kind: 'management', queue: true });
        signal?.throwIfAborted();
      }
      if (this.instances !== previous || [...previous].some(([id, item]) =>
        item.config !== configs.get(id) || item.operation || item.management || this.#artifacts.busy(item)))
        throw capabilityConflict('管理进程或配置已变化，请重新保存');
      return this.applyConfiguration(next, persist);
    })();
    this.reconfiguration = operation;
    try { return await operation; }
    finally { this.reconfiguring = false; if (this.reconfiguration === operation) this.reconfiguration = undefined; }
  }
  /** Move an existing organization under a fenced, fully inspected graph without replacing its identity. */
  async reconfigureTopology(rawInstances, { persist = () => {}, inspectIds = [], signal } = {}) {
    signal?.throwIfAborted();
    if (this.closing || this.reconfiguring) throw capabilityConflict('组织关系正在更新，请稍后重试');
    const next = configuration(rawInstances, this.rootDir), changed = this.affectedInstances(rawInstances);
    if (next.size !== this.instances.size) throw new Error('A topology move cannot add or remove organizations');
    for (const [id, item] of this.instances) {
      const config = next.get(id)?.config;
      if (!config || !sameConfiguration(item.config, { ...config, organizationName: item.config.organizationName,
        brainName: item.config.brainName, description: item.config.description,
        allowedParents: item.config.allowedParents, delegationTargets: item.config.delegationTargets })) {
        throw new Error('A topology move cannot change instance identity, workspace or Worker permissions');
      }
    }
    const items = [...new Set([...changed, ...inspectIds])].map(id => this.instance(id));
    for (const item of items) {
      this.capabilityLifecycle(item);
      if (item.operation || this.#artifacts.busy(item) || item.cleanupPending || !['running', 'stopped'].includes(item.phase)
        || ['requested', 'restarting'].includes(this.restartIntent(item)?.phase)) throw capabilityConflict('相关组织正在启停、重启或清理，请完成后再移动');
    }
    const operationId = `topology:${randomUUID()}`, owners = [], applied = [], originals = new Map(items.map(item => [item, item.config]));
    this.reconfiguring = true;
    for (const current of this.instances.values()) this.operationPermits.revoke(current);
    for (const item of items) {
      const id = item.config.instanceId;
      this.capabilityTransitions.add(id);
    }
    const configure = async (owner, instances) => {
      const config = instances.get(owner.item.config.instanceId).config;
      const result = await owner.peer.call('topology.configure', { operationId, allowedParents: config.allowedParents,
        delegationTargets: ownerTargets(config, owner.metadata), delegationLimits: delegationLimits(instances, config) });
      if (!result?.configured || result.instanceId !== config.instanceId) throw new Error('Organization topology acknowledgement differs from its owner');
    };
    let committed = false;
    try {
      const blockers = [];
      for (const item of items) {
        const id = item.config.instanceId;
        let peer = item.peer, metadata = item.runtimeMetadata, native = item.native;
        if (item.phase === 'stopped' && existsSync(join(item.config.stateDir, 'orchestrator.sqlite'))) {
          const management = await this.managementOwner(item);
          try {
            signal?.throwIfAborted();
            await this.requireConnectionIdle(item, management);
            signal?.throwIfAborted();
          } catch (error) {
            // This owner has not joined the topology cleanup list yet.
            this.idleManagement(item, management);
            throw error;
          }
          clearTimeout(management.idleTimer); peer = management.peer; metadata = management.metadata; native = management.native;
        }
        if (peer) {
          const owner = { item, peer, metadata, generation: item.generation, prepared: false };
          owners.push(owner);
          const snapshot = await peer.call('topology.activity', {});
          signal?.throwIfAborted();
          if (snapshot?.instanceId !== id || !Array.isArray(snapshot.tasks) || typeof snapshot.busy !== 'boolean') throw new Error('Unconfirmed organization topology work');
          blockers.push(...snapshot.tasks.map(task => normalizeTopologyBlocker(task, this.instances, id, item.config.organizationName)));
          if (snapshot.busy && !snapshot.tasks.length) throw new Error('Unconfirmed organization topology work');
        } else if (item.phase !== 'stopped') throw new Error('Organization topology owner is unavailable');
        for (const port of [native, item.bridge, this.lifecycleParticipants.get(id)]) if (port?.capabilityActivity) {
          const activity = await port.capabilityActivity();
          signal?.throwIfAborted();
          if (!activity || !Array.isArray(activity.work) || typeof activity.busy !== 'boolean') throw new Error('Unconfirmed native organization work');
          blockers.push(...activity.work.map(task => normalizeTopologyBlocker(task, this.instances, id, item.config.organizationName)));
          if (activity.busy && !activity.work.length) throw new Error('Unconfirmed native organization work');
        }
        for (const task of this.foregroundRequests.values()) if (task.instanceId === id) blockers.push(normalizeTopologyBlocker(task, this.instances, id, item.config.organizationName));
      }
      if (blockers.length) throw topologyBlocked(blockers, this.instances);
      for (const owner of owners) {
        owner.prepareSent = true;
        const snapshot = await owner.peer.call('topology.prepare', { operationId });
        signal?.throwIfAborted();
        owner.prepared = snapshot?.prepared === true;
        if (snapshot?.busy) {
          if (!Array.isArray(snapshot.tasks) || !snapshot.tasks.length) throw new Error('Unconfirmed organization topology work');
          throw topologyBlocked(snapshot.tasks.map(task => normalizeTopologyBlocker(task, this.instances, owner.item.config.instanceId, owner.item.config.organizationName)), this.instances);
        }
        if (!owner.prepared || snapshot?.instanceId !== owner.item.config.instanceId || !Array.isArray(snapshot.tasks)) throw new Error('Unconfirmed organization topology freeze');
      }
      for (const item of items) {
        const id = item.config.instanceId, hold = { operationId, frozen: true };
        this.topologyTransitions.add(id);
        item.bridge?.setCapabilityHold?.(hold); item.native?.setCapabilityHold?.(hold); this.lifecycleParticipants.get(id)?.setCapabilityHold?.(hold);
      }
      await Promise.all(items.map(item => this.githubDrafts.revoke(item)));
      signal?.throwIfAborted();
      for (const owner of owners) {
        applied.push(owner);
        await configure(owner, next);
        signal?.throwIfAborted();
      }
      // Every affected original owner is still frozen; commit and manager policy change share one turn.
      if (this.launchLock) this.bumpRevision('topologyRevision');
      for (const item of items) item.config = next.get(item.config.instanceId).config;
      try { this.record(); persist(); committed = true; this.stoppedSettingsCache.clear(); this.configurationRevision++; }
      catch (error) { for (const [item, config] of originals) item.config = config; this.record(); throw error; }
      for (const owner of owners) if (owner.metadata) owner.metadata.delegationTargets = ownerTargets(owner.item.config, owner.metadata)
        .map(({ instanceId, organizationName, description }) => ({ instanceId, organizationName, description }));
      return this.status();
    } catch (error) {
      if (!committed) for (const owner of applied.reverse()) {
        try { await configure(owner, this.instances); }
        catch (rollback) {
          owner.item.error = `Organization topology rollback needs cleanup: ${rollback.message}`;
          if (owner.item.phase === 'running') await this.stopInstance(owner.item).catch(() => {});
        }
      }
      throw error;
    } finally {
      for (const owner of owners) {
        try { if (owner.prepareSent) await owner.peer.call('topology.release', { operationId }); }
        catch (error) {
          owner.item.error = `Organization topology release needs cleanup: ${error.message}`;
          if (owner.item.phase === 'running') await this.stopInstance(owner.item).catch(() => {});
        }
        if (owner.item.management) await this.closeManagement(owner.item).catch(() => {});
      }
      for (const item of items) {
        const id = item.config.instanceId;
        item.bridge?.setCapabilityHold?.(undefined); item.native?.setCapabilityHold?.(undefined); this.lifecycleParticipants.get(id)?.setCapabilityHold?.(undefined);
        this.topologyTransitions.delete(id); this.capabilityTransitions.delete(id);
      }
      this.reconfiguring = false;
    }
  }
  /** Include parents whose derived delegation catalog changes with a child's capabilities. */
  affectedInstances(rawInstances) {
    const next = configuration(rawInstances, this.rootDir), ids = new Set([...this.instances.keys(), ...next.keys()]);
    return [...ids].filter(id => !this.instances.has(id) || !next.has(id) || !sameConfiguration(this.instances.get(id).config, next.get(id).config) && !initialChildCatalogChange(this.instances, next, id)
      || !sameConfiguration(delegationLimits(this.instances, this.instance(id).config), delegationLimits(next, next.get(id).config)));
  }
  async freezeIdleCapabilities(ids, operationId) {
    this.capabilityOwner(ids, operationId);
    // Seal only new foreground turns during the last check. Admitted turns keep their leases.
    for (const id of ids) { this.operationPermits.revoke(this.instance(id)); this.capabilityTransitions.add(id); }
    try {
      if ((await this.capabilityActivity(ids)).busy) return false;
      let keepFrozen = false;
      try {
        keepFrozen = !(await this.freezeCapabilityWork(ids, operationId)).busy;
        if (keepFrozen) return true;
      } finally {
        if (!keepFrozen) await this.unfreezeCapabilityWork(ids, operationId);
      }
      return false;
    } finally { for (const id of ids) this.capabilityTransitions.delete(id); }
  }
  async configureCapabilities(ids, operationId, rawInstances, persist) {
    const items = this.capabilityOwner(ids, operationId);
    const next = configuration(rawInstances, this.rootDir);
    if (next.size !== this.instances.size) throw new Error('Worker settings cannot change the organization tree');
    for (const [id, item] of this.instances) {
      const config = next.get(id)?.config;
      if (!config) throw new Error('Missing organization during Worker configuration');
      const expected = ids.includes(id) ? { ...item.config, workerTools: config.workerTools, workerSkills: config.workerSkills,
        delegationTargets: item.config.delegationTargets.map(target => {
          const current = config.delegationTargets.find(t => t.instanceId === target.instanceId);
          return { ...target, tools: current?.tools, roleSkills: current?.roleSkills, workerSkills: current?.workerSkills };
        }) }
        : initialChildCatalogChange(this.instances, next, id, ids) ? { ...item.config, delegationTargets: config.delegationTargets } : item.config;
      if (!sameConfiguration(expected, config) || !ids.includes(id) && !sameConfiguration(delegationLimits(this.instances, item.config), delegationLimits(next, config))) {
        throw new Error('Worker settings cannot change an unfrozen organization or its delegation grant');
      }
    }
    for (const item of items) {
      const id = item.config.instanceId, config = next.get(id).config;
      if (!this.capabilityHolds.get(id)?.frozen) throw new Error('Worker capability configuration requires a frozen owner');
      const input = { operationId, workerTools: config.workerTools, workerSkills: canonicalSkills(config.workerSkills),
        delegationTargets: config.delegationTargets, delegationLimits: delegationLimits(next, config) };
      const configure = async (peer, ownerMetadata) => {
        const result = await peer.call('capabilities.configure', { ...input, delegationTargets: ownerTargets(config, ownerMetadata) });
        if (!result?.configured || result.instanceId !== id) throw new Error('Worker capability acknowledgement differs from the target');
      };
      await this.exclusive(item, async () => {
        if (item.phase === 'running' && item.peer && !item.cleanupPending) {
          const peer = item.peer, generation = item.generation;
          await configure(peer, item.runtimeMetadata);
          if (item.peer !== peer || item.generation !== generation || item.phase !== 'running') throw new Error('Worker owner changed during configuration');
          await item.bridge?.configureCapabilities?.(input);
        } else {
          if (item.phase !== 'stopped' || item.child || item.cleanupPending) throw new Error('Worker capability owner is not available');
          if (!existsSync(join(item.config.stateDir, 'orchestrator.sqlite'))) return;
          const owner = await this.managementOwner(item);
          clearTimeout(owner.idleTimer);
          try {
            await owner.peer.call('capabilities.hold', { operationId, held: true, frozen: true });
            await configure(owner.peer, owner.metadata);
          } finally { await this.releaseReader(item, owner); }
        }
      }, { kind: 'management', queue: true });
    }
    // All participating owners are frozen. A failed durable commit leaves them fenced for idempotent retry.
    if (this.launchLock) for (const instanceId of ids) this.bumpRevision('capabilityRevision', { instanceId });
    persist();
    for (const [id, item] of this.instances) if (ids.includes(id) || initialChildCatalogChange(this.instances, next, id, ids)) item.config = next.get(id).config;
    await this.syncRepoRegistry();
  }
  validateCapabilityOperation(operationId) {
    if (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 200) throw new Error('Invalid capability operation identity');
  }
  capabilityOwner(ids, operationId) {
    this.validateCapabilityOperation(operationId);
    return [...new Set(ids)].map(id => {
      const item = this.instance(id), hold = this.capabilityHolds.get(id);
      if (hold?.operationId !== operationId) throw new Error('Capability maintenance belongs to another operation');
      return item;
    });
  }
  capabilityLifecycle(item, operationId) {
    const hold = this.capabilityHolds.get(item.config.instanceId);
    if (hold && hold.operationId !== operationId) throw new Error('Instance is held while Worker capabilities are being applied');
  }
  async sendCapabilityHold(item) {
    const hold = this.capabilityHolds.get(item.config.instanceId);
    item.bridge?.setCapabilityHold?.(hold); item.native?.setCapabilityHold?.(hold); this.lifecycleParticipants.get(item.config.instanceId)?.setCapabilityHold?.(hold);
    if (item.operation) await item.operation.catch(() => {});
    if (item.phase === 'running' && item.peer) {
      const peer = item.peer, generation = item.generation;
      await peer.call('capabilities.hold', { operationId: hold.operationId, held: true, ...(hold.frozen ? {} : { frozen: false }) });
      if (hold.frozen) await peer.call('capabilities.freeze', { operationId: hold.operationId });
      if (item.peer !== peer || item.generation !== generation) throw new Error('Instance changed during capability admission hold');
    }
  }
  async holdCapabilities(ids, operationId) {
    this.validateCapabilityOperation(operationId);
    const items = [...new Set(ids)].map(id => this.instance(id));
    for (const item of items) {
      const previous = this.capabilityHolds.get(item.config.instanceId);
      if (previous && previous.operationId !== operationId) throw new Error('Instance already belongs to another capability operation');
    }
    for (const item of items) this.capabilityHolds.set(item.config.instanceId, this.capabilityHolds.get(item.config.instanceId) ?? { operationId, frozen: false });
    this.record();
    for (const item of items) await this.sendCapabilityHold(item);
    return this.capabilityActivity(ids);
  }
  async freezeCapabilityWork(ids, operationId) {
    const items = this.capabilityOwner(ids, operationId);
    for (const item of items) {
      const hold = this.capabilityHolds.get(item.config.instanceId); this.operationPermits.revoke(item); hold.frozen = true;
      item.bridge?.setCapabilityHold?.(hold); item.native?.setCapabilityHold?.(hold); this.lifecycleParticipants.get(item.config.instanceId)?.setCapabilityHold?.(hold);
    }
    this.record();
    await Promise.all(items.map(item => this.githubDrafts.revoke(item)));
    for (const item of items) await this.sendCapabilityHold(item);
    return this.capabilityActivity(ids);
  }
  async unfreezeCapabilityWork(ids, operationId) {
    const items = this.capabilityOwner(ids, operationId);
    for (const item of items) {
      const hold = this.capabilityHolds.get(item.config.instanceId);
      hold.frozen = false;
    }
    // A lost acknowledgement from one organization must not leave the others frozen.
    const results = await Promise.allSettled(items.map(async item => {
      const hold = this.capabilityHolds.get(item.config.instanceId);
      item.bridge?.setCapabilityHold?.(hold); item.native?.setCapabilityHold?.(hold); this.lifecycleParticipants.get(item.config.instanceId)?.setCapabilityHold?.(hold);
      if (item.phase === 'running' && item.peer) await item.peer.call('capabilities.hold', { operationId, held: true, frozen: false });
    }));
    this.record();
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), '部分组织未确认解除切换冻结，请重试同步 Worker 设置');
  }
  async capabilityActivity(ids) {
    const instances = [];
    for (const id of [...new Set(ids)]) instances.push(await this.instanceCapabilityActivity(this.instance(id)));
    const activity = { busy: instances.some(item => item.busy), instances, fingerprint: capabilityFingerprint(instances) };
    this.capabilitySnapshots.set(activity.fingerprint, activity);
    if (this.capabilitySnapshots.size > 32) this.capabilitySnapshots.delete(this.capabilitySnapshots.keys().next().value);
    return activity;
  }
  async instanceCapabilityActivity(item, { hostOnly = false } = {}) {
    const id = item.config.instanceId, peer = item.peer, generation = item.generation;
    const row = { instanceId: id, name: item.config.organizationName, running: item.phase === 'running', phase: item.phase,
      generation, ownerId: this.capabilityOwnerId, busy: false, work: [], ...(this.capabilityHolds.has(id) ? { capabilityHold: { ...this.capabilityHolds.get(id) } } : {}) };
    if (item.operation || ['starting', 'stopping'].includes(item.phase) || item.cleanupPending || item.phase === 'failed') {
      row.work.push({ id: `lifecycle:${generation}`, title: item.error ?? '实例生命周期或会话清理尚未完成', kind: 'lifecycle', status: item.phase });
    }
    if (this.#artifacts.busy(item)) row.work.push({ id: `handoff:${generation}`, title: '正在交接已登记制品', kind: 'lifecycle', status: 'transferring' });
    for (const active of this.foregroundRequests.values()) if (active.instanceId === id) row.work.push({ ...active });
    try {
      if (item.bridge && (!hostOnly || item.bridge.capabilityActivity)) { row.bridge = await item.bridge.capabilityActivity(); row.work.push(...row.bridge.work); }
      if (item.native && (!hostOnly || item.native.capabilityActivity)) { row.native = await item.native.capabilityActivity(); row.work.push(...row.native.work); }
      const participant = this.lifecycleParticipants.get(id);
      if (participant?.capabilityActivity) {
        row.participant = await participant.capabilityActivity();
        if (!row.participant || !Array.isArray(row.participant.work) || typeof row.participant.busy !== 'boolean') throw new Error('Invalid lifecycle participant capability activity response');
        row.work.push(...row.participant.work);
        if (row.participant.busy && !row.participant.work.length) row.work.push({ id: `participant-unknown:${generation}`, kind: 'unknown', title: '无法确认日常会话工作状态' });
      }
      if (!hostOnly && item.phase === 'running' && peer) {
        row.runtime = await peer.call('capabilities.activity', { operationId: row.capabilityHold?.operationId });
        if (!row.runtime || !Array.isArray(row.runtime.tasks) || typeof row.runtime.busy !== 'boolean') throw new Error('Invalid runtime capability activity response');
        row.work.push(...row.runtime.tasks.map(task => ({ ...task, id: `runtime:${task.id}`, kind: task.kind })));
        if (row.runtime.busy && !row.runtime.tasks.length) row.work.push({ id: `runtime-unknown:${generation}`, kind: 'unknown', title: '组织执行状态尚未确认' });
      }
      if (item.peer !== peer || item.generation !== generation) throw new Error('Instance changed during capability activity inspection');
    } catch (error) {
      row.error = error.message; row.work.push({ id: `unknown:${generation}`, title: '无法确认组织工作状态', kind: 'unknown' });
    }
    row.busy = row.work.length > 0;
    return row;
  }
  async cancelCapabilityWork(ids, operationId, expected) {
    const items = this.capabilityOwner(ids, operationId);
    const confirmed = typeof expected === 'string' ? this.capabilitySnapshots.get(expected) : expected;
    let fresh;
    try {
      fresh = await this.freezeCapabilityWork(ids, operationId);
      if (!confirmed || !confirmedCapabilityWork(fresh, confirmed)) throw capabilityConflict('Capability work changed; confirm the current affected work before stopping it');
      if (fresh.instances.some(item => item.error || item.work.some(work => work.kind === 'unknown' || work.kind === 'lifecycle'))) throw capabilityConflict('Capability work cannot be safely confirmed while an owner is unavailable');
    } catch (error) {
      if (this.capabilityStopsStarted.has(operationId)) { error.status = 503; error.capabilityStopStarted = true; }
      else await this.unfreezeCapabilityWork(ids, operationId).catch(() => {});
      throw error;
    }
    let stoppingStarted = false;
    try {
      for (const item of items) {
        const activity = fresh.instances.find(row => row.instanceId === item.config.instanceId);
        stoppingStarted = true;
        this.capabilityStopsStarted.add(operationId);
        if (activity.runtime) await item.peer.call('capabilities.stop', { operationId, fingerprint: activity.runtime.fingerprint });
        if (activity.bridge) await item.bridge.cancelCapabilityWork(operationId, activity.bridge);
        if (activity.native) await item.native.cancelCapabilityWork(operationId, confirmed.instances.find(row => row.instanceId === item.config.instanceId)?.native);
        if (activity.participant) await this.lifecycleParticipants.get(item.config.instanceId).cancelCapabilityWork(operationId, confirmed.instances.find(row => row.instanceId === item.config.instanceId)?.participant);
      }
      const remaining = await this.capabilityActivity(ids);
      if (remaining.busy) throw Object.assign(new Error('已确认工作的停止尚未完成，请稍后重试；Worker 配置尚未应用'), { capabilityActivity: remaining });
      return remaining;
    } catch (error) {
      if (stoppingStarted) { error.status = 503; error.capabilityStopStarted = true; }
      throw error;
    }
  }
  async releaseCapabilities(ids, operationId) {
    const items = this.capabilityOwner(ids, operationId);
    for (const item of items) {
      // Native permissions must be ready before releasing the owner's queued
      // dispatch; it can run immediately, before the IPC acknowledgement arrives.
      item.bridge?.setCapabilityHold?.(undefined); item.native?.setCapabilityHold?.(undefined); this.lifecycleParticipants.get(item.config.instanceId)?.setCapabilityHold?.(undefined);
      if (item.phase === 'running' && item.peer) await item.peer.call('capabilities.hold', { operationId, held: false });
      else await this.releaseStoppedCapabilityHold(item, operationId);
      this.capabilityHolds.delete(item.config.instanceId);
    }
    this.capabilityStopsStarted.delete(operationId);
    this.record();
  }
  async releaseStoppedCapabilityHold(item, operationId) {
    await this.exclusive(item, async () => {
      if (item.phase !== 'stopped' || item.child || item.bridge || item.native || item.cleanupPending) throw new Error('Instance must be fully stopped before releasing its persisted capability hold');
      // A never-initialized instance cannot contain a durable hold. Preserve
      // that state instead of creating a Store merely to clear an absent key.
      if (!existsSync(join(item.config.stateDir, 'orchestrator.sqlite'))) return;
      const owner = await this.managementOwner(item);
      clearTimeout(owner.idleTimer);
      try { await owner.peer.call('capabilities.hold', { operationId, held: false }); }
      finally { await this.releaseReader(item, owner); }
    }, { kind: 'management', queue: true });
  }
  record() {
    const file = join(this.rootDir, 'processes.json'), temporary = `${file}.${randomUUID()}.tmp`;
    // Recovery IDs belong to the current owner only. Persist the original
    // explicit stop fence until a later start finishes its preflight.
    writeFileSync(temporary, JSON.stringify({ at: new Date().toISOString(), ...this.status({ persistent: true }) }, null, 2));
    replaceAtomic(temporary, file);
  }
  saveChildIntent(item, explicitlyStopped) {
    this.#stoppedQueries.delete(item);
    const instanceId = item.config.instanceId;
    if (instanceId !== 'root') {
      const file = join(item.config.stateDir, 'child-runtime-intent.json'), temporary = `${file}.${randomUUID()}.tmp`;
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ version: 1, instanceId, explicitlyStopped, at: new Date().toISOString() }));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      replaceAtomic(temporary, file);
    }
    item.explicitlyStopped = explicitlyStopped;
  }
  restoreChildIntent(item, previous, damagedSnapshot = false) {
    const instanceId = item.config.instanceId;
    if (instanceId === 'root') { item.explicitlyStopped = previous?.explicitlyStopped === true; return; }
    const file = join(item.config.stateDir, 'child-runtime-intent.json');
    if (!existsSync(file)) {
      // Migrate the legacy stop bit once. An unreadable legacy snapshot cannot establish consent.
      if (previous?.explicitlyStopped === true || damagedSnapshot) {
        if (this.executionHeld) item.explicitlyStopped = true;
        else this.saveChildIntent(item, true);
      }
      return;
    }
    try {
      const record = JSON.parse(readFileSync(file, 'utf8'));
      if (record?.version !== 1 || record.instanceId !== instanceId || typeof record.explicitlyStopped !== 'boolean')
        throw new Error('Invalid child runtime intent');
      item.explicitlyStopped = record.explicitlyStopped;
    } catch {
      item.explicitlyStopped = true;
      item.error = 'Child runtime intent unreadable; explicit start required';
    }
  }
  restoreStartups() {
    const file = join(this.rootDir, 'processes.json');
    let rows = [], damaged = false;
    if (existsSync(file)) {
      try {
        const previous = JSON.parse(readFileSync(file, 'utf8'));
        if (!Array.isArray(previous?.instances) || previous.instances.some(row => typeof row?.instanceId !== 'string'))
          throw new Error('Invalid process status snapshot');
        rows = previous.instances;
      } catch {
        damaged = true;
        copyFileSync(file, `${file}.${randomUUID()}.invalid`);
      }
    }
    for (const item of this.instances.values()) {
      const prevRow = rows.find(row => row.instanceId === item.config.instanceId);
      this.restoreChildIntent(item, prevRow, damaged);
      const saved = prevRow?.startup;
      item.startup = restoreStartup(saved);
      if (this.autoWakeChildren && !item.explicitlyStopped && prevRow?.phase === 'stopped' &&
          prevRow.sleepReason === 'idle' && typeof prevRow.sleepAt === 'string' && Number.isFinite(Date.parse(prevRow.sleepAt))) {
        item.sleepReason = 'idle'; item.sleepAt = prevRow.sleepAt;
      }
      if (['starting','cancelling'].includes(saved?.state) && item.startup) this.event(item, 'startup-interrupted', { generation: item.startup.generation,
        attemptId: item.startup.id, stage: item.startup.stage, elapsedMs: item.startup.elapsedMs });
    }
  }
  finishStartup(item, state) {
    if (finishStartup(item.startup, state)) this.event(item, `startup-${state}`, { attemptId: item.startup.id,
      stage: item.startup.stage, elapsedMs: item.startup.elapsedMs });
  }
  event(item, event, extra = {}) {
    if (this.executionHeld) { this.record(); return; }
    appendFileSync(join(item.config.stateDir, 'lifecycle.jsonl'), JSON.stringify({ at: new Date().toISOString(), instanceId: item.config.instanceId,
      generation: item.generation, hostPid: process.pid, pid: item.child?.pid ?? null, event, ...extra }) + '\n');
    this.record();
  }
  async exclusive(item, work, { kind = 'lifecycle', queue = false, delegationRead = false } = {}) {
    if (item.operation && !queue && item.operationKind !== 'management') throw new Error('Instance lifecycle operation already in progress');
    // Retire reads at enqueue time. A delayed query may finish its own callers
    // but cannot repopulate the cache beyond a write, resume or lifecycle change.
    if (!delegationRead) this.#stoppedQueries.delete(item);
    const previous = item.operation;
    const operation = (previous ? previous.catch(() => {}) : Promise.resolve()).then(work);
    item.operation = operation; item.operationKind = kind;
    try { return await operation; } finally { if (item.operation === operation) item.operation = null; }
  }
  #workspaceEnvironment(item) {
    const dataRoot = this.workspaceRuntime?.workspaceHub?.dataRoot ?? this.workspaceAllocator?.store?.dataRoot;
    const workspacesRoot = join(this.rootDir, 'workspaces');
    return workspaceGitEnvironment({ ...item.config, dataRoot,
      ...(existsSync(workspacesRoot) && { workspacesRoot }) }, childEnvironment());
  }

  #repoServices = new Map();
  #materialOwner;

  get materialGrants() {
    return this.#management?.materialGrants ?? this.#materials()?.materialGrants;
  }

  #materials() {
    const hub = this.workspaceRuntime?.workspaceHub ?? this.workspaceAllocator?.store;
    if (hub?.bindMaterialConsumer && hub !== this.#materialOwner) {
      this.#materialOwner = hub;
      hub.bindMaterialConsumer(binding => this.#consumerAuthority(hub, binding));
    }
    if (this.workspaceRuntime?.store) hub?.bindMaterialBrowser?.(this.workspaceRuntime.store);
    return hub;
  }

  #consumerAuthority(hub, { receiver: instanceId, ticketId, assignmentId, evidenceOnly = false }) {
    const item = this.instances.get(instanceId);
    if (this.closing || this.executionHeld || this.reconfiguring || !item || item.cleanupPending ||
        !['starting', 'running'].includes(item.phase) && !(evidenceOnly && item.phase === 'stopped') ||
        item.explicitlyStopped && !evidenceOnly || !item.config.workerTools.includes('read') ||
        this.topologyTransitions.has(instanceId) || this.capabilityTransitions.has(instanceId) ||
        this.capabilityHolds.get(instanceId)?.frozen) return;
    const binding = { instanceId, ticketId };
    this.operationStops.check(instanceId, ticketId);
    const revisions = this.launchLock.revisions(binding);
    if (!revisions.notPausedOrStopped) return;
    const workRef = hub.materialWorkRef({ ...binding, assignmentId });
    if (!workRef) return;
    const db = new DatabaseSync(join(item.config.stateDir, 'orchestrator.sqlite'), { readOnly: true });
    try {
      db.exec('BEGIN');
      const row = db.prepare('SELECT value FROM ticket WHERE id=?').get(ticketId);
      const ticket = row && JSON.parse(row.value);
      const assignment = ticket && (evidenceOnly ? ticket.assignments.find(a => a.id === assignmentId) : latestAssignment(ticket));
      if (ticket?.id !== ticketId || assignment?.id !== assignmentId ||
          !evidenceOnly && (!liveTicket(ticket) || assignment.state === 'ended')) return;
      const store = Object.create(Store.prototype, { db: { value: db } });
      const permissions = store.get('process-runtime:worker-capabilities:' + ticketId);
      if (permissions && !permissions.tools?.includes('read')) return;
      const link = ticket.mandate?.basis?.delegation;
      if (ticket.mandate?.basis?.via === 'delegation' && !link) return;
      if (link) {
        const parent = this.instances.get(link.parentInstanceId);
        const edge = parent?.config.delegationTargets.find(target => target.instanceId === instanceId);
        const granted = store.get('process-delegation:granted-tools:' + link.delegationId);
        if (!edge?.tools.includes('read') || !link.tools?.includes('read') ||
            !item.config.allowedParents.includes(link.parentInstanceId) || granted && !granted.includes('read')) return;
      }
      const authorityRevision = revisions.executionEpoch + revisions.topologyRevision +
        revisions.capabilityRevision + revisions.repoGrantRevision;
      const workspace = ticket.execution?.directory;
      // The ticket can be bound while its workspace is still waiting for a slot.
      // Direct reads need no destination. Only grant a copy into a live, canonical directory.
      const canCopy = !evidenceOnly && !!workspace && isAbsolute(workspace)
        && lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory() === true
        && !relative(workspace, realpathSync.native(workspace))
        && !store.get('process-delegation:pull-v1:' + ticketId)
        && ['write', 'edit'].some(tool => item.config.workerTools.includes(tool) && (!permissions || permissions.tools.includes(tool))
          && (!link || link.tools.includes(tool)));
      const extra = this.#management?.materialAuthority?.({ instanceId, ticketId, assignmentId, workRef });
      if (extra?.then) throw new Error('暂时无法核实资料权限。');
      const ops = canonicalSkills(item.config.workerSkills).includes('sj-release-ops') &&
        (!permissions || canonicalSkills(permissions.skills).includes('sj-release-ops')) && extra?.restrictedOps !== false;
      const operationId = ops && (extra?.operationId ?? fingerprint(['restricted_ops', instanceId, ticketId, assignmentId, workRef]));
      const lineage = this.#materialLineage(item, ticket, workRef);
      return { ...hub.materialScope(workRef), canRead: true, authorityRevision, lineage, canCopy,
        ...(canCopy && { workspace }),
        ...(operationId && { restrictedOps: true, operationId }) };
    } finally { db.close(); }
  }

  #materialLineage(item, ticket, workRef, visited = new Set()) {
    const { instanceId } = item.config;
    if (visited.has(instanceId)) return [];
    visited.add(instanceId);
    if (ticket.mandate?.basis?.via === 'delegation') {
      const edge = ticket.mandate.basis.delegation;
      if (!edge || !item.config.allowedParents.includes(edge.parentInstanceId) || !edge.tools?.includes('read')) return [];
      const parent = this.instances.get(edge.parentInstanceId);
      if (!parent?.config.delegationTargets.some(target => target.instanceId === instanceId && target.tools.includes('read')))
        return [];
      const source = this.#ownerTicket(edge.parentInstanceId, edge.parentTicketId);
      if (source.decisionId !== edge.parentDecisionId || !source.assignments.some(a => a.id === edge.parentAssignmentId) ||
          this.#materials()?.materialWorkRef({ instanceId: edge.parentInstanceId,
            ticketId: edge.parentTicketId, assignmentId: edge.parentAssignmentId }) !== workRef) return [];
      return this.#materialLineage(parent, source, workRef, visited);
    }
    const ledger = join(item.config.stateDir, 'jarvis-gateway.sqlite');
    if (!existsSync(ledger)) return [];
    const db = new DatabaseSync(ledger, { readOnly: true });
    try {
      const read = db.prepare(`SELECT c.value FROM work_links w JOIN commands c ON c.id=w.command_id
        WHERE w.work_ref=? AND c.transport!='rejected'`);
      const lineage = [], current = JSON.parse(read.get(workRef)?.value ?? 'null');
      if (!current?.origin?.conversationId || current.triggerId !== ticket.origin.triggerId) return [];
      let ref = current.predecessorWorkRef;
      while (ref && lineage.length < 8 && !lineage.includes(ref)) {
        const previous = JSON.parse(read.get(ref)?.value ?? 'null');
        if (previous?.workRef !== ref || previous.operation !== 'new' ||
            !isDeepStrictEqual(previous.identity, current.identity) ||
            previous.origin?.conversationId !== current.origin.conversationId) break;
        lineage.push(ref);
        ref = previous.predecessorWorkRef;
      }
      return lineage;
    } finally { db.close(); }
  }

  #ownerError(item, message) {
    const error = new Error(message);
    return this.closing || item.phase === 'stopping' ? Object.assign(error, { code: 'LIFECYCLE_STOPPING' }) : error;
  }

  #checkOwner(item, child, generation) {
    const id = item.config.instanceId;
    if (this.closing || this.executionHeld || this.instances.get(id) !== item || item.generation !== generation ||
        item.child !== child || !child.connected || item.cleanupPending || item.explicitlyStopped ||
        !['starting', 'running'].includes(item.phase) || this.topologyTransitions.has(id) ||
        this.capabilityTransitions.has(id) || this.capabilityHolds.get(id)?.frozen)
      throw this.#ownerError(item, '工作已停止或权限已变化，请重新核对。');
  }

  #ownerTicket(instanceId, ticketId) {
    const { stateDir } = this.instance(instanceId).config;
    const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'), { readOnly: true });
    try {
      const row = db.prepare('SELECT value FROM ticket WHERE id=?').get(ticketId);
      const ticket = row && JSON.parse(row.value);
      if (ticket?.id !== ticketId || !ticket) throw new Error('找不到本次工单。');
      return ticket;
    } finally { db.close(); }
  }

  #assignmentTargets(ownerId, ticket, assignment) {
    if (!assignment) return [];
    if (assignment.executionTargets?.length) return assignment.executionTargets.filter(t => t && t !== 'local');
    if (assignment.executionTarget) return assignment.executionTarget !== 'local' ? [assignment.executionTarget] : [];
    if (assignment.continuation || (ticket?.assignments?.length && ticket.assignments[0]?.id !== assignment.id)
      || !ticket?.origin?.triggerId) return [];
    const { stateDir } = this.instance(ownerId).config;
    const dbPath = join(stateDir, 'orchestrator.sqlite');
    if (!existsSync(dbPath)) return [];
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get('process-delegation:route:' + ticket.origin.triggerId);
      if (row?.value) {
        const route = JSON.parse(row.value);
        if (typeof route === 'string') return route && route !== 'local' ? [route] : [];
        if (Array.isArray(route?.targets) && route.targets.length)
          return route.targets.filter(t => typeof t === 'string' && t && t !== 'local');
        if (typeof route?.target === 'string' && route.target && route.target !== 'local') return [route.target];
      }
      const outRows = db.prepare(
        `SELECT value FROM kv WHERE lower(key) GLOB 'process-delegation:out:*'
         AND json_extract(value,'$.request.parentTicketId')=? AND json_extract(value,'$.request.parentAssignmentId')=?`
      ).all(ticket.id, assignment.id);
      const targets = [];
      for (const outRow of outRows) {
        const record = JSON.parse(outRow.value);
        if (!record.supply && !record.stopped && record.request?.parentDecisionId === ticket.decisionId
          && typeof record.request?.targetInstanceId === 'string'
          && record.request.targetInstanceId && record.request.targetInstanceId !== 'local')
          targets.push(record.request.targetInstanceId);
      }
      return [...new Set(targets)];
    } finally { db.close(); }
  }

  #grantReceiver(hub, binding, writable = false) {
    if (!hub?.issueBoundMaterialGrants || !hub.materialWorkRef(binding)) return;
    const authority = this.#consumerAuthority(hub, { ...binding, receiver: binding.instanceId });
    if (authority) hub.issueBoundMaterialGrants(binding, { writable: writable && authority.canCopy });
  }

  // A single private pipe per generation. Never dispatch a method name on an arbitrary object.
  #policyPipe(item, child, generation, socket) {
    let pending = '', seq = 0, busy = false;
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on('data', async part => {
      pending += part;
      if (busy || pending.length > 8 * 1024 * 1024) return socket.destroy();
      if (!pending.endsWith('\n')) return;
      busy = true;
      let response;
      try {
        const frame = JSON.parse(pending);
        pending = '';
        if (frame.seq !== ++seq) return socket.destroy();
        const check = () => this.#checkOwner(item, child, generation);
        check();
        const value = await this.#policyRequest(item, child, frame.method, frame.input, check);
        check();
        response = JSON.stringify({ seq, value: value ?? null });
        if (response.length > 8 * 1024 * 1024) throw new Error('资料清单过大，请分批核对。');
      } catch (error) {
        const code = ['MATERIAL_DENIED', 'TICKET_STOP_FENCED', 'LIFECYCLE_STOPPING'].includes(error?.code) ? error.code : undefined;
        response = JSON.stringify({ seq, error: String(error.message ?? '未能核实权限。').slice(0, 500), ...(code && { code }) });
      } finally { busy = false; }
      if (!socket.destroyed) socket.write(response + '\n');
    });
  }

  async #policyRequest(item, child, method, input, check) {
    const { instanceId } = item.config;
    if (!this.#materials() && this.workspaceProtocol) this.workspaceRuntime?.openWorkspaceHub?.();
    const hub = this.#materials(), access = this.materialGrants;
    const denied = () => new Error('无法确认这份资料与本次工作的关系。');
    if (method === 'inspectSupply') {
      const receipts = this.#supplyReceipts.get(child), proof = receipts?.get(input.action?.id);
      if (!proof || !isDeepStrictEqual(proof, input)) throw denied();
      receipts.delete(input.action.id);
      return true;
    }
    // Initial dispatch can precede the ticket and its workspace. The pipe
    // checks the live owner on both sides of the lookup. Expose only IDs.
    if (method === 'resolveMatterProject') {
      const matterId = input?.matterId;
      if (typeof matterId !== 'string' || !matterId.trim()) return null;
      const store = this.workspaceRuntime?.store;
      const selected = store?.matterRecord ? store.matterRecord(matterId) : policyMatters(store)?.find(row => row.id === matterId);
      const matter = selected ?? await this.#management?.resolveMatterProject?.(matterId);
      const projectId = typeof matter === 'string' ? matter : matter?.projectId;
      return typeof projectId === 'string' && projectId && !projectId.startsWith('work:') ? { projectId } : null;
    }
    if (method === 'materialScope') {
      const workRef = input?.workRef;
      if (typeof workRef !== 'string' || !workRef.trim()) return null;
      const scope = hub?.materialScope?.(workRef) ?? access?.materialScope?.(workRef);
      return scope?.workRef === workRef ? { workRef, matterId: scope.matterId, projectKey: scope.projectKey } : null;
    }
    const { ticketId, assignmentId } = input;
    if (![ticketId, assignmentId].every(id => typeof id === 'string' && id)) throw denied();
    const binding = { instanceId: input.instanceId ?? input.receiver, ticketId, assignmentId };
    if (binding.instanceId !== instanceId && !['materialPolicy', 'verificationOutputs', 'verifyHostAttestedConstraints'].includes(method))
      throw denied();
    if (method === 'ticketPolicy') {
      if (!hub && !this.#management?.resolveTicketPolicy && !this.workspaceRuntime?.store) return;
      const { originalOrder } = await import('./slot-workspace-mount.mjs');
      check();
      const owner = this.instance(input.originInstanceId).config;
      const order = originalOrder(owner, input.originTriggerId);
      if (!order || input.workRef && input.workRef !== order.workRef) throw denied();
      const workRef = order.workRef;
      let ticket;
      try { ticket = this.#ownerTicket(instanceId, ticketId); } catch {}
      if (ticket) {
        if (input.decisionId && ticket.decisionId !== input.decisionId) throw denied();
        let existingWorkRef;
        try { existingWorkRef = this.#workForStage(hub, ticket, instanceId, assignmentId); } catch { throw denied(); }
        if (existingWorkRef && existingWorkRef !== workRef) throw denied();
        const edge = ticket.mandate?.basis?.via === 'delegation' ? ticket.mandate.basis.delegation : undefined;
        if (edge) {
          if (input.parentInstanceId && input.parentInstanceId !== edge.parentInstanceId
            || input.parentTicketId && input.parentTicketId !== edge.parentTicketId
            || input.parentAssignmentId && input.parentAssignmentId !== edge.parentAssignmentId
            || input.parentDecisionId && input.parentDecisionId !== edge.parentDecisionId
            || !this.instances.get(instanceId)?.config.allowedParents?.includes(edge.parentInstanceId)) throw denied();
          let parent;
          try { parent = this.#ownerTicket(edge.parentInstanceId, edge.parentTicketId); } catch { throw denied(); }
          if (parent.decisionId !== edge.parentDecisionId) throw denied();
          let parentWorkRef;
          try { parentWorkRef = this.#workForStage(hub, parent, edge.parentInstanceId, edge.parentAssignmentId); } catch { throw denied(); }
          if (parentWorkRef && parentWorkRef !== workRef) throw denied();
        }
      }
      let parentTicket, parentAssignment;
      if (!ticket && instanceId !== input.originInstanceId) {
        const { parentInstanceId, parentTicketId, parentAssignmentId, parentDecisionId } = input;
        if (![parentInstanceId, parentTicketId, parentAssignmentId].every(v => typeof v === 'string' && v)
          || !this.instances.get(instanceId)?.config.allowedParents?.includes(parentInstanceId)) throw denied();
        try { parentTicket = this.#ownerTicket(parentInstanceId, parentTicketId); } catch { throw denied(); }
        if (parentDecisionId && parentTicket.decisionId !== parentDecisionId) throw denied();
        parentAssignment = parentTicket.assignments.find(a => a.id === parentAssignmentId);
        const parentTargets = this.#assignmentTargets(parentInstanceId, parentTicket, parentAssignment);
        if (!parentAssignment || parentAssignment.state === 'ended' || !parentTargets.includes(instanceId)
          || this.#workForStage(hub, parentTicket, parentInstanceId, parentAssignmentId) !== workRef) throw denied();
      }
      // No consumer authorization is possible before the child commits its ticket.
      hub?.bindMaterialWork?.({ ...binding, workRef });
      const projectId = this.#orderProject(hub, order, instanceId);
      const scope = { ...binding, ...(ticket && { ticket }), ...(parentTicket && { parentTicket,
        parentInstanceId: input.parentInstanceId, parentAssignment }), originInstanceId: input.originInstanceId,
        workRef, decisionId: ticket?.decisionId ?? input.decisionId,
        acceptanceSpecDigest: input.acceptanceSpecDigest, ...(projectId && { projectId }) };
      const policy = this.workspaceRuntime?.store?.resolveTicketPolicy?.(scope) ?? this.#management?.resolveTicketPolicy?.(scope);
      if (policy?.then || projectId && policy?.projectProfile && policy.projectProfile.projectId !== projectId) throw denied();
      const fixed = policy ?? this.#ticketPolicy(hub, scope);
      return projectId && !fixed?.projectProfile ? { ...fixed, projectProfile: { projectId } } : fixed;
    }
    if (method === 'supplyScope') {
      const { supply } = input;
      const scope = this.#management?.supplyScope?.(binding, supply);
      if (scope) return scope;
      const checkout = supply && this.workspaceAllocator?.supplyCheckout?.({ ...binding, repoId: supply.repoId, headSha: supply.headSha });
      if (!checkout || checkout.workRef !== hub.materialWorkRef(binding)) throw denied();
      return supply;
    }
    if (!access && method !== 'discardReuseProof') throw denied();
    let workRef = hub?.materialWorkRef?.(binding);
    if (binding.instanceId !== instanceId) {
      if (!workRef || method === 'verifyHostAttestedConstraints' && input.stage !== 'verification' ||
          !this.#producerOf(instanceId, binding, workRef)) throw denied();
    } else if (hub?.bindMaterialWork && !workRef) {
      const { reportedWorkRef } = await import('./slot-workspace-mount.mjs');
      check();
      workRef = reportedWorkRef(item.config, this.instances, ticketId, assignmentId, { active: true });
      if (workRef) hub.bindMaterialWork({ ...binding, workRef });
    }
    switch (method) {
      case 'materialPolicy':
      case 'missingMaterial': {
        const policy = hub?.materialPolicy?.(binding) ?? access.materialPolicy?.(binding);
        if (policy?.then || !policy && hub) throw denied();
        if (method === 'missingMaterial') return policy?.missingMaterial ?? null;
        return { constraintsRequired: policy?.constraintsRequired ?? false, mustNotTouch: policy?.mustNotTouch ?? [] };
      }
      case 'verifyHostAttestedConstraints':
        if (!['dispatch','registration','verification'].includes(input.stage)) throw denied();
        if (input.stage === 'dispatch') this.#grantReceiver(hub, binding);
        return this.verifyHostAttestedConstraints(input);
      case 'discardReuseProof':
        if (typeof input.bundle !== 'string' || !/^[a-f0-9]{64}$/.test(input.bundle)) throw denied();
        return this.discardReuseProof({ ...binding, bundle: input.bundle });
      case 'verificationOutputs':
        return hub?.verificationOutputs?.(binding) ?? access.verificationOutputs?.(binding) ?? [];
      case 'listFinalizedArtifacts': {
        if (hub && !workRef) return [];
        this.#grantReceiver(hub, binding, true);
        return access.listFinalizedArtifacts({ receiver: instanceId, ticketId, assignmentId }).map(artifact => {
          const { instanceId, ticketId, assignmentId, version: { bundle, path } } = artifact;
          return hub?.resolveFinalizedArtifact?.({ instanceId, ticketId, assignmentId, bundle, path }) ?? artifact;
        });
      }
      case 'authorizeMaterialGrant': {
        const { artifact, grantId, writable } = input;
        const consumer = { receiver: instanceId, ticketId, assignmentId };
        let budgetExceeded = false, grant;
        const bytes = input.budget?.bytes;
        if (input.budget !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0)) throw denied();
        const budget = bytes === undefined ? undefined : { bytes, check, onLimit() { budgetExceeded = true; } };
        try {
          grant = access.authorizeMaterialGrant({ ...consumer, artifact, grantId, writable, ...(budget && { budget }) });
        } catch (error) {
          if (budgetExceeded) return { budgetExceeded: true };
          throw error;
        }
        if (budgetExceeded) return { budgetExceeded: true };
        if (!grant?.grantId) throw denied();
        const version = { instanceId: artifact.instanceId, ticketId: artifact.ticketId, assignmentId: artifact.assignmentId,
          bundle: artifact.version.bundle, path: artifact.version.path };
        const finalized = hub?.resolveFinalizedArtifact?.(version) ?? access.resolveFinalizedArtifact?.(version) ??
          access.listFinalizedArtifacts(consumer).find(row => row.instanceId === artifact.instanceId &&
            row.ticketId === artifact.ticketId && row.assignmentId === artifact.assignmentId &&
            isDeepStrictEqual(row.version, artifact.version));
        return { ...grant, finalized, ...(budget && { remainingBytes: budget.bytes }) };
      }
      default: throw denied();
    }
  }

  // Resolve targets from host-owned publications. A coordinate in a query
  // can narrow a published handoff but cannot grant access to a new repo.
  #publishedPulls(hub, scope) {
    const { workRef, instanceId, ticket, codeCoordinates = [] } = scope;
    const db = hub?.db, registry = hub?.repositories?.registryFor(instanceId) ?? hub?.repoRegistry;
    if (!workRef || !db || !registry) return [];
    const invalid = () => new Error('无法核对这次工作的仓库和合并请求。');
    const published = new Map();
    const add = (producer, repoId, prNumber, slug, base) => {
      const repo = registry.getProjectRepository(repoId);
      const baseRef = base ?? repo?.defaultBranch;
      if (!repo || !Number.isSafeInteger(prNumber) || prNumber < 1 || !baseRef ||
          slug?.toLowerCase() !== repo.slug.toLowerCase() || !producer.instanceId) throw invalid();
      const target = { repoId, prNumber, baseRef, authorInstanceId: producer.instanceId, isSelfRepo: repo.isSelfRepo !== false };
      const id = pullKey(target), prior = published.get(id);
      if (prior && !isDeepStrictEqual(prior.target, target)) throw invalid();
      if (!prior) published.set(id, { target, repo, producers: [] });
      published.get(id).producers.push(producer);
    };
    const has = name => db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name);
    if (has('external_operations')) {
      const rows = db.prepare(`SELECT o.repoId,o.orgId AS instanceId,o.assignmentId,o.resultJson,o.expectedAfterJson,
          b.ticketId FROM external_operations o LEFT JOIN material_work_bindings b ON b.instanceId=o.orgId
          AND b.assignmentId=o.assignmentId AND b.workRef=o.workRef
        WHERE o.workRef=? AND o.kind='gh_pr_create' AND o.state='observed' ORDER BY o.rowid`).all(workRef);
      for (const row of rows) {
        const result = JSON.parse(row.resultJson), facts = JSON.parse(row.expectedAfterJson);
        const prNumber = result?.number ?? result?.evidence?.number ?? result?.prNumber ?? result?.evidence?.prNumber ?? facts.number;
        if (!facts.base) throw invalid();
        add(row, row.repoId, prNumber, facts.slug, facts.base);
      }
    }
    // PullRegistry and the workspace publisher can also learn a PR opened
    // elsewhere. Require the original repository grant and exact work binding.
    const handoff = has('workspace_code_handoffs') && db.prepare(`SELECT coordinates FROM workspace_code_handoffs
      WHERE workRef=? AND instanceId=? AND ticketId=? AND assignmentId=?`);
    const owners = db.prepare(`SELECT b.instanceId,b.ticketId,b.assignmentId,g.repoId,g.remoteGrant
      FROM material_work_bindings b JOIN ticket_birth_grants g USING(instanceId,ticketId,workRef)
      WHERE b.workRef=? AND g.birthRepoGrant IN ('branch-write','release-merge')`).all(workRef);
    for (const row of owners) {
      const config = this.instances.get(row.instanceId)?.config;
      if (!config || !existsSync(join(config.stateDir, 'orchestrator.sqlite'))) continue;
      const author = this.#ownerTicket(row.instanceId, row.ticketId);
      const assignment = author.assignments.find(a => a.id === row.assignmentId);
      if (!assignment || author.cancellation) continue;
      const repo = registry.getProjectRepository(row.repoId);
      if (!repo) continue;
      const base = JSON.parse(row.remoteGrant ?? 'null')?.baseBranch ?? author.projectProfile?.branch;
      const register = (prNumber, slug, baseRef = base) => {
        const prior = published.get(pullKey({ repoId: row.repoId, prNumber }));
        add(row, row.repoId, prNumber, slug, baseRef ?? prior?.target.baseRef);
      };
      for (const grant of author.pullGrants ?? []) {
        if (grant.repoId !== row.repoId || grant.role !== 'author' || grant.workRef !== workRef ||
            grant.ticketId !== author.id || grant.decisionId !== author.decisionId) continue;
        register(grant.prNumber, grant.repository);
      }
      for (const follow of author.follows ?? []) {
        if (!follow.own || follow.role && follow.role !== 'author' || follow.workRef && follow.workRef !== workRef) continue;
        const saved = author.pullRepositories?.[follow.thread];
        if ((follow.repoId ?? saved?.repoId) !== row.repoId || !follow.verifiedAuthor && !saved?.verifiedAuthor) continue;
        const number = /^(?:github:|github-pr:[^#]+#)([1-9]\d*)$/.exec(follow.thread)?.[1];
        if (number) register(Number(number), follow.repository ?? saved?.repository);
      }
      const saved = handoff && handoff.get(workRef, row.instanceId, row.ticketId, row.assignmentId);
      if (!saved || !hasRole(config, 'sj-developer')) continue;
      for (const coordinate of JSON.parse(saved.coordinates).codeCoordinates) {
        if (coordinate.repoId !== row.repoId || coordinate.headSha === coordinate.baseSha) continue;
        const candidates = [...codeCoordinates, ...ticket?.assignments.at(-1)?.verificationCandidates ?? []];
        const supplied = candidates.find(c => c.repoId === row.repoId && c.headSha === coordinate.headSha &&
          c.baseSha === coordinate.baseSha && (!c.slug || c.slug === repo.slug));
        const prNumber = coordinate.prNumber ?? supplied?.prNumber;
        if (prNumber) register(prNumber, coordinate.slug ?? repo.slug);
      }
    }
    // A coordinator sees only publications in its own branch of this work.
    return [...published.values()].filter(({ target, producers }) => {
      if (ticket ? target.authorInstanceId === instanceId : scope.parentInstanceId && target.authorInstanceId === scope.parentInstanceId)
        return true;
      const cfg = this.instance(instanceId).config;
      const isStageLeaf = !hasRole(cfg, 'sj-coordinator') && !hasRole(cfg, 'sj-release-ops') && !cfg.delegationTargets.length;
      if (isStageLeaf && (ticket?.mandate?.basis?.via === 'delegation' || (!ticket && scope.parentTicket))) {
        const ownerId = ticket ? ticket.mandate.basis.delegation.parentInstanceId : scope.parentInstanceId;
        const ownerTicketId = ticket ? ticket.mandate.basis.delegation.parentTicketId : scope.parentTicket.id;
        const ownerTicket = scope.parentTicket ?? this.#ownerTicket(ownerId, ownerTicketId);
        if (ownerTicket?.joinBarrier?.length
          && !ownerTicket.joinBarrier.some(item => item.repoId === target.repoId && item.prNumber === target.prNumber))
          return false;
        return producers.some(p => p.ticketId && this.#producerOf(ownerId, p, workRef, ownerTicketId));
      }
      if (!ticket) return instanceId === scope.originInstanceId;
      return producers.some(p => p.ticketId && this.#producerOf(instanceId, p, workRef, ticket.id));
    });
  }

  // The original Gateway command, never the child's proposed IDs, selects
  // the project. A coordinator can need its profile before any PR or checkout.
  #orderProject(hub, { id, workRef, origin }, instanceId) {
    const context = origin.userContext;
    const projects = new Set(), matterIds = new Set();
    for (const tag of context?.tags ?? []) {
      if (tag.kind === 'project' && tag.id?.startsWith('proj:')) projects.add(tag.id.slice(5));
      if (tag.kind === 'matter' && tag.id?.startsWith('matter:')) matterIds.add(tag.id.slice(7));
    }
    if (context?.requirements) matterIds.add(context.requirements.matterId);
    for (const row of context?.requirementsBatch ?? []) matterIds.add(row.matterId);
    const material = hub?.materialScope?.(workRef);
    if (material?.projectKey && !material.projectKey.startsWith('work:')) projects.add(material.projectKey);
    if (matterIds.size) {
      const matters = policyMatters(this.workspaceRuntime?.store);
      for (const matterId of matterIds) {
        if (!matters && material?.matterId === matterId) continue;
        const matter = matters?.find(row => row.id === matterId);
        if (!matter || matter.conversationId && matter.conversationId !== origin.conversationId)
          throw new Error('工单对应的事项已改变，请重新核对。');
        if (!matter.projectId) return;
        projects.add(matter.projectId);
      }
    }
    // A coordinator with an explicit selection needs no checkout. Otherwise
    // only a complete set of permitted original grants can identify a project.
    if (!projects.size && hub?.workRepoGrant) {
      if (hub.getWorkAssets?.(workRef)?.scopes?.length) return;
      const grants = hub.db.prepare('SELECT repoId FROM work_repo_grants WHERE workRef=? AND originId=?').all(workRef, id);
      if (grants.length) {
        const registry = hub.repositories?.registryFor(instanceId) ?? hub.repoRegistry;
        const permitted = registry?.resolveEffectiveOrgRepos(instanceId, this.#orgTree()) ?? [];
        for (const grant of grants) {
          const repo = permitted.find(row => row.repoId === grant.repoId);
          if (!repo?.projectId) return;
          projects.add(repo.projectId);
        }
      }
    }
    const [projectId] = projects;
    if (projects.size === 1 && projectId && !projectId.startsWith('work:')) return projectId;
  }

  #ticketPolicy(hub, scope) {
    const { instanceId, originInstanceId, ticket, ticketId, decisionId, workRef, acceptanceSpecDigest, parentAssignment } = scope;
    if (!acceptanceSpecDigest || !hub?.db) return;
    const cfg = this.instances.get(instanceId)?.config;
    const isCoordOrReleaser = !!cfg && (hasRole(cfg, 'sj-coordinator') || hasRole(cfg, 'sj-release-ops') || (cfg.delegationTargets?.length ?? 0) > 0);
    const assigned = (ticket && latestAssignment(ticket)) ?? parentAssignment;
    const assignedOwner = ticket ? instanceId : scope.parentInstanceId;
    const assignedTicket = ticket ?? scope.parentTicket;
    const selected = assignedOwner && assignedTicket && assigned ? this.#assignmentTargets(assignedOwner, assignedTicket, assigned) : [];
    const joinBarrier = [], pullGrants = [];
    const resolvedDecisionId = ticket?.decisionId ?? decisionId;
    for (const { target, repo } of this.#publishedPulls(hub, scope)) {
      const permitted = id => {
        const registry = hub.repositories?.registryFor(id) ?? hub.repoRegistry;
        return registry?.resolveEffectiveOrgRepos(id, this.#orgTree()).some(r =>
          r.repoId === repo.repoId && r.projectId === repo.projectId && r.slug === repo.slug);
      };
      const departments = verificationDepartments(this.instances, instanceId, target.authorInstanceId, selected, permitted);
      if (!isCoordOrReleaser && instanceId !== target.authorInstanceId
        && instanceId !== departments.qaInstanceId && instanceId !== departments.reviewInstanceId) continue;
      joinBarrier.push({ ...target, ...departments });
      const role = instanceId === departments.qaInstanceId ? 'verifier'
        : instanceId === departments.reviewInstanceId ? 'reviewer' : undefined;
      if (role && ticketId && resolvedDecisionId && workRef) {
        const repository = repo.slug.toLowerCase();
        pullGrants.push({ ticketId, decisionId: resolvedDecisionId, repoId: target.repoId, repository, prNumber: target.prNumber,
          thread: `github-pr:${repository}#${target.prNumber}`, workRef, role });
      }
    }
    const completionPolicy = !ticket && isCoordOrReleaser && originInstanceId && instanceId !== originInstanceId
      ? { mode: 'all_deliverables', reportRequired: true,
          requiredPulls: joinBarrier.map(({ repoId, prNumber }) => ({ repoId, prNumber })), deliverables: [] }
      : undefined;
    if (joinBarrier.length || completionPolicy) {
      return {
        ...(joinBarrier.length && { joinBarrier }),
        ...(pullGrants.length && { pullGrants }),
        ...(completionPolicy && { completionPolicy }),
      };
    }
  }

  #producerRound(owner, binding, workRef, ownerTicketId) {
    let { instanceId, ticketId, assignmentId } = binding;
    const visited = new Set(), round = [];
    while (!visited.has(instanceId)) {
      visited.add(instanceId);
      const ticket = this.#ownerTicket(instanceId, ticketId);
      const index = ticket.assignments.findIndex(a => a.id === assignmentId);
      if (index === -1) return;
      round.unshift(index);
      if (instanceId === owner) {
        if ((!ownerTicketId || ownerTicketId === ticketId) &&
            this.#materials()?.materialWorkRef({ instanceId, ticketId, assignmentId }) === workRef) return round;
        return;
      }
      const edge = ticket.mandate?.basis?.delegation;
      if (!edge || !this.instance(instanceId).config.allowedParents.includes(edge.parentInstanceId)) return;
      instanceId = edge.parentInstanceId;
      ticketId = edge.parentTicketId;
      assignmentId = edge.parentAssignmentId;
      if (this.#ownerTicket(instanceId, ticketId).decisionId !== edge.parentDecisionId) return;
    }
  }

  #producerOf(owner, binding, workRef, ownerTicketId) {
    return !!this.#producerRound(owner, binding, workRef, ownerTicketId);
  }

  discardReuseProof(input) {
    const hub = this.#materials(), access = this.materialGrants;
    return hub?.discardReuseProof?.(input) ?? access?.discardReuseProof?.(input) ??
      this.workspaceRuntime?.store?.discardReuseProofs?.(input) ?? 0;
  }

  verifyHostAttestedConstraints(input) {
    const hub = this.#materials();
    if (this.#constraintVerifier && this.#constraintVerifier(input) !== true) return false;
    if (this.materialGrants?.verifyHostAttestedConstraints) return this.materialGrants.verifyHostAttestedConstraints(input) === true;
    if (hub?.verifyHostAttestedConstraints) return hub.verifyHostAttestedConstraints(input) === true;
    return !!this.#constraintVerifier || !input.constraintsRequired;
  }

  authorizeSupplyAction(action) {
    if (this.#supplyAuthorizer) return this.#supplyAuthorizer(action);
    const { instanceId, ticketId, childInstanceId, repoId } = action;
    const item = this.instance(instanceId), child = this.instance(childInstanceId);
    if (!child.config.allowedParents.includes(instanceId) ||
        [instanceId, childInstanceId].some(id => this.topologyTransitions.has(id) ||
          this.capabilityTransitions.has(id) || this.capabilityHolds.get(id)?.frozen)) return;
    const db = new DatabaseSync(join(item.config.stateDir, 'orchestrator.sqlite'), { readOnly: true });
    let supplyAction;
    try { supplyAction = this.#readSupplyAttempt(db, action); }
    finally { db.close(); }
    if (!isDeepStrictEqual(supplyAction, action)) return;
    const checkout = this.workspaceAllocator?.supplyCheckout(action);
    if (!checkout) return;
    const { root, workRef, projectKey, leaseId } = checkout, hub = this.workspaceAllocator.store;
    const registry = hub.repositories?.registryFor(instanceId) ?? hub.repoRegistry;
    const policy = registry?.resolveEffectiveOrgRepos(instanceId, this.#orgTree()).find(r => r.repoId === repoId);
    const grants = hub.db.prepare(`SELECT birthRepoGrant,userOriginGrant FROM ticket_birth_grants
      JOIN work_repo_grants USING(workRef,repoId) WHERE instanceId=? AND ticketId=? AND workRef=? AND repoId=?`)
      .get(instanceId, ticketId, workRef, repoId);
    if (!policy || !grants || policy.credentialId && !registry.getCredentialProfile(policy.credentialId)?.verifiedPull) return;
    const admin = readFileSync(join(root, '.git'), 'utf8').trimEnd();
    if (!admin.startsWith('gitdir: ')) return;
    const gitDir = realpathSync.native(resolve(root, admin.slice(8)));
    if (dirname(gitDir) !== join(hub.dataRoot, 'repos', projectKey + '.git', 'worktrees')) return;
    return { supplyAction, root, gitDir, permission: { ...grants, workRef, repoId, leaseId, projectId: policy.projectId,
      parentChainGrant: policy.parentChainGrant, orgRepoPolicy: policy } };
  }

  executeSupplyAction(action, signal) {
    return this.operationPermits.executeSupplyAction(action, signal);
  }

  bumpRevision(name, scope = {}) {
    if (!['topologyRevision', 'capabilityRevision', 'repoGrantRevision'].includes(name) || !this.launchLock)
      throw new Error('无法更新部门权限，请确认服务已启动。');
    const revision = this.launchLock.bumpRevision(name, scope);
    for (const [id, item] of this.instances)
      if (!scope.instanceId || id === scope.instanceId) this.operationPermits.revoke(item, scope.ticketId);
    return revision;
  }

  async pauseTicketWorkspace(input) {
    const { instanceId, ticketId } = input, item = this.instance(instanceId);
    if (!this.launchLock || !ticketId) throw new Error('无法确认要暂停的工单。');
    const scope = { instanceId, ticketId };
    if (this.launchLock.revisions(scope).notPausedOrStopped) this.launchLock.pause(scope);
    this.operationPermits.revoke(item, ticketId);
    return this.workspaceAllocator?.pauseTicketSlots(input) ?? { managed: false };
  }

  resumeTicketWorkspace({ instanceId, ticketId }) {
    const item = this.instance(instanceId);
    if (!this.launchLock || !ticketId || this.closing || item.explicitlyStopped)
      throw new Error('无法确认要恢复的工单。');
    this.operationStops.check(instanceId, ticketId);
    this.operationPermits.revoke(item, ticketId);
    return this.launchLock.resume({ instanceId, ticketId });
  }

  #orgTree() {
    return [...this.instances.values()].map(({ config }) => ({ id: config.instanceId, parent: config.allowedParents[0] }));
  }

  async #checkStartup(item, result) {
    const node = item.config;
    const healthInspector = this.healthInspector?.checkStartup ? this.healthInspector : this.#defaultHealth;
    const workspaceHub = this.#materials();
    const warmSlotPool = this.workspaceRuntime?.warmSlotPool ?? this.workspaceAllocator?.pool;
    const execution = result.execution ?? readExecutionSummary(node.stateDir, {
      deploymentId: node.instanceId, principalId: 'local-user',
    });
    const roleSkills = canonicalSkills(node.workerSkills).filter(name => name.startsWith('sj-'));
    // Only inspect existing mounts and resume points. Other projects may
    // legitimately have no bare checkout until their first assignment.
    const repositories = result.repositories ?? execution?.repositories ?? workspaceHub?.db?.prepare(`
      SELECT DISTINCT s.projectKey AS repoKey, s.initialSha AS commitSha FROM ticket_workspaces w
        JOIN ticket_slot_links l USING(mountId) JOIN slot_leases s USING(slotId,leaseId,fence)
        WHERE w.instanceId=?
      UNION SELECT json_extract(c.value,'$.projectKey'),json_extract(c.value,'$.commitSha')
        FROM ticket_workspaces w,json_each(w.checkpoint) c
        WHERE w.instanceId=? AND json_extract(c.value,'$.projectKey') IS NOT NULL`)
      .all(node.instanceId, node.instanceId) ?? [];
    // A standalone bridge used without a model service has no catalog or
    // reachability probe. Never suppress a configured inspector's rejection.
    if (healthInspector instanceof HealthInspector && healthInspector.checkStartup === HealthInspector.prototype.checkStartup &&
        !healthInspector.options.probeModel && (!healthInspector.options.modelCatalog || this.#customOwner) &&
        !repositories.length) return;
    const health = await healthInspector.checkStartup({ node, execution, roleSkills, repositories, workspaceHub, warmSlotPool });
    if (!health.ok) throw new Error(health.message);
    if (item.config !== node) throw new Error('检查期间部门设置已变化，请重新启动。');
  }

  async #dispatchScope(source, target, request) {
    const runtime = this.workspaceRuntime, orgId = target.config.instanceId;
    const triggerId = request.taskContext?.source?.triggerId;
    const origin = this.instances.get(request.path[0])?.config;
    const useOrder = origin && this.workspaceProtocol && runtime && triggerId?.startsWith('jarvis:');
    const resolve = useOrder && (await import('./slot-workspace-mount.mjs')).dispatchRepositories;
    if (useOrder && !runtime.workspaceHub) runtime.openWorkspaceHub?.();
    const hub = runtime?.workspaceHub ?? this.workspaceAllocator?.store;
    const repoRegistry = hub?.repositories?.registryFor(orgId) ?? runtime?.repoRegistry ?? hub?.repoRegistry
      ?? this.workspaceAllocator?.broker?.registry;
    return () => {
      const nodes = this.#orgTree();
      const scope = resolve && hub ? resolve(runtime, origin, triggerId, orgId, nodes, repoRegistry)
        : { requiresRepository: false, repoRequests: [] };
      const registered = new Set(scope.repoRequests.map(row => row.repoId));
      for (const requirement of request.taskContext?.materialRequirements ?? []) {
        if (requirement.targetInstanceId && requirement.targetInstanceId !== orgId) continue;
        if (scope.workRef && requirement.kind === 'repository' && requirement.required) {
          const repo = scope.repoRequests.find(r =>
            r.orgRepoPolicy.slug.toLowerCase() === requirement.repository.toLowerCase());
          if (!repo) throw new Error('这个部门没有读取所需仓库的权限，请先核对项目和仓库设置。');
          repo.required = true;
        }
        for (const { repoId } of requirement.codeCoordinates ?? []) {
          if (!registered.has(repoId) && repoRegistry?.getProjectRepository?.(repoId))
            throw new Error('交接的仓库不在这项任务的授权范围内，请核对后再派工。');
        }
      }
      const binding = { instanceId: source.config.instanceId, ticketId: request.parentTicketId };
      this.operationStops?.check(binding.instanceId, binding.ticketId);
      const revisions = this.launchLock?.revisions(binding);
      if (revisions && !revisions.notPausedOrStopped) throw new Error('任务已暂停，请恢复后再派工。');
      return { nodes, repoRegistry, ...scope, revisions };
    };
  }

  // Only committed owner settings may change the default repository policy.
  // A requested Worker configuration can remain pending for a long time.
  syncRepoRegistry(isAuthorized = releaseAuthorization()) {
    // A deferred attempt must use current owners and the same policy checks.
    const sync = async () => {
      if (this.closing || this.executionHeld || !this.workspaceRuntime?.syncRepoRegistry) return;
      const hub = this.workspaceRuntime.workspaceHub;
      // Startup will refresh the current owners after the freeze clears.
      // Don't open the policy tables while that work is still deferred.
      if (hub && !isAuthorized && this.workspaceRuntime.writeFreezeReason?.()) return;
      const policySnapshot = () => hub?.repoRegistry && hub.db.prepare(`
        SELECT projectId,orgId,updatedAt,repoAccessRole,boundRepoIdsJson,protectedBranchesJson,constraintsJson
        FROM org_repo_policies ORDER BY orgId,projectId`).all();
      let before, result, started = false;
      try {
        const owners = [...this.instances.values()].map(({ config }) => ({
          instanceId: config.instanceId, stateDir: config.stateDir, parent: config.allowedParents[0],
          workerTools: [...config.workerTools],
        }));
        before = policySnapshot();
        const refresh = () => {
          // The runtime can write synchronously before returning its promise.
          started = true;
          return this.workspaceRuntime.syncRepoRegistry(owners, isAuthorized, sync);
        };
        result = await (hub?.refreshRepositoryOwners ? hub.refreshRepositoryOwners(refresh) : refresh());
        return result;
      } catch (error) {
        if (!isAuthorized || started || !transientRepositoryRead(error)) throw error;
        return { retryAfterRelease: sync, readError: error };
      } finally {
        // A deferred write cannot change the revision. Another read here
        // could fail and replace the runtime's retry with that exception.
        if (started && !result?.retryAfterRelease && this.launchLock && before && hub.db.isOpen &&
            !isDeepStrictEqual(before, policySnapshot()))
          this.bumpRevision('repoGrantRevision');
      }
    };
    return sync();
  }

  async #openRepoService(orgId) {
    const runtime = this.workspaceRuntime;
    if (this.workspaceAllocator?.broker) return this.workspaceAllocator.broker;
    if (!this.#repoServices.has(orgId)) this.#repoServices.set(orgId, (async () => {
      const { HostRepoBroker, productionDeploymentOptions } = await import('./host-repo-broker.mjs');
      const { resolveMountedRepoToken } = await import('./slot-workspace-mount.mjs');
      if (this.closing || !runtime.workspaceHub) throw new Error('仓库服务正在关闭。');
      // A retry can encounter a write made by another department. Recheck
      // that operation with its owner's account, even for the same repoId.
      const resolveRegistry = targetOrgId => runtime.workspaceHub?.repositories?.registryFor(targetOrgId)
        ?? (targetOrgId === orgId ? runtime.repoRegistry : undefined);
      const secretResolver = runtime.config?.workspaceHub?.secretResolver ?? runtime.workspaceHub.secretResolver;
      const management = this.#management;
      const resolveRepoToken = (repo, profile) => resolveMountedRepoToken(repo, profile, { secretResolver });
      const broker = new HostRepoBroker({ db: runtime.workspaceHub.db, orgId, secretResolver,
        registry: resolveRegistry(orgId), resolveRegistry,
        resolveToken: runtime.config?.workspaceHub?.resolveRepoToken ?? resolveRepoToken,
        launchLock: this.launchLock, beforeRelease: query => this.#beforeRelease(query),
        ...productionDeploymentOptions(management),
        ledger: runtime.externalOperationLedger, inFlightOperations: runtime.inFlightOperations,
        inFlightOpIds: runtime.inFlightOperations, orgTreeNodes: () => this.#orgTree() });
      await broker.start();
      return broker;
    })().catch(error => { this.#repoServices.delete(orgId); throw error; }));
    return this.#repoServices.get(orgId);
  }

  // A PR can outlive its checkout. Recheck both the original ticket binding
  // and current department access, without renewing the Worker's write lease.
  async #readRepositoryPull(item, generation, child, input, observe, target) {
    const { repoId, repository, number, ticketId } = input ?? {};
    const runtime = this.workspaceRuntime, orgId = item.config.instanceId;
    const denied = () => new Error('无法确认这张工单的仓库读取权限，请检查仓库和账号设置。');
    if (!this.workspaceProtocol || typeof ticketId !== 'string' || !ticketId ||
        (repoId !== undefined && (typeof repoId !== 'string' || !repoId)) ||
        (repository !== undefined && (typeof repository !== 'string' || !repository)) ||
        !Number.isSafeInteger(number) || number < 1) throw denied();
    const checkOwner = () => {
      if (this.closing || item.generation !== generation || item.child !== child || this.instances.get(orgId) !== item ||
          !['starting', 'running'].includes(item.phase) || item.cleanupPending || this.topologyTransitions.has(orgId))
        throw denied();
      this.operationStops?.check(orgId, ticketId);
    };
    checkOwner();
    const { runHostGhCommand } = await import('../workspace-hub/credential-resolver.mjs');
    checkOwner();
    const hub = runtime?.workspaceHub ?? runtime?.openWorkspaceHub?.() ?? this.workspaceAllocator?.store;
    const select = () => {
      checkOwner();
      const registry = hub?.repositories?.registryFor(orgId) ?? runtime?.repoRegistry ?? hub?.repoRegistry ?? this.workspaceAllocator?.broker?.registry;
      if (!hub || !registry) throw denied();
      // Older follows have only a slug, or just a number for the default repo.
      // Resolve against this ticket's original scope before checking current access.
      const grants = new Set(hub.db.prepare(`SELECT g.repoId FROM ticket_birth_grants g
        JOIN ticket_workspaces w USING(instanceId,ticketId,workRef)
        WHERE g.instanceId=? AND g.ticketId=?`).all(orgId, ticketId).map(row => row.repoId));
      // A delegating parent may never have mounted its own checkout. The
      // stage observer can read only the PR actually published for this
      // ticket by the assigned author. Ordinary pull RPCs have no target.
      let delegatedSlug;
      if (observe && target && !grants.has(repoId) && target.repoId === repoId &&
          target.prNumber === number && target.authorInstanceId !== orgId) {
        const ticket = this.#ownerTicket(orgId, ticketId);
        const assignmentId = latestAssignment(ticket)?.id;
        if (!liveTicket(ticket) || !item.config.workerTools.includes('read')) throw denied();
        const workRef = this.#workForStage(hub, ticket, orgId, assignmentId);
        if (!workRef) throw denied();
        const scope = { instanceId: orgId, ticket, workRef, acceptanceSpecDigest: ticket.acceptanceSpec?.acceptanceSpecDigest,
          codeCoordinates: input.codeCoordinates };
        const allowed = ticket.joinBarrier?.length ? ticket.joinBarrier : this.#ticketPolicy(hub, scope)?.joinBarrier;
        if (!allowed?.some(t => isDeepStrictEqual(t, target))) throw denied();
        const publication = this.#publishedPulls(hub, scope).find(({ target: t }) =>
          t.repoId === repoId && t.prNumber === number && t.baseRef === target.baseRef &&
          t.authorInstanceId === target.authorInstanceId);
        const original = hub.db.prepare(`SELECT 1 FROM ticket_birth_grants b JOIN work_repo_grants w USING(workRef,repoId)
          WHERE b.instanceId=? AND b.ticketId=? AND b.workRef=? AND b.repoId=?`);
        if (!publication?.producers.some(p => p.ticketId && original.get(p.instanceId, p.ticketId, workRef, repoId) &&
            this.#producerOf(orgId, p, workRef, ticketId))) throw denied();
        delegatedSlug = publication.repo.slug;
        grants.add(repoId);
      }
      const matches = registry.resolveEffectiveOrgRepos(orgId, this.#orgTree()).filter(repo =>
        grants.has(repo.repoId) && (!repoId || repo.repoId === repoId) &&
        (!delegatedSlug || repo.slug === delegatedSlug) &&
        (!repository || repo.slug.toLowerCase() === repository.toLowerCase()) &&
        (repoId || repository || repo.isDefault || grants.size === 1));
      const [repo] = matches;
      if (matches.length !== 1 || !repo.credentialId) throw denied();
      const profile = registry.getCredentialProfile(repo.credentialId);
      if (!profile?.verifiedPull || profile.id !== repo.credentialId) throw denied();
      return { repoId: repo.repoId, repository: repo.slug, profile };
    };
    const selected = select();
    const check = () => { if (!isDeepStrictEqual(selected, select())) throw denied(); };
    const read = async path => {
      check();
      const result = await runHostGhCommand(selected.profile, ['api', 'repos/' + selected.repository + path,
        '--hostname', 'github.com', '--method', 'GET'], { host: 'github.com', timeoutMs: 25_000, beforeExecute: check,
        secretResolver: runtime?.config?.workspaceHub?.secretResolver ?? hub.secretResolver });
      check();
      if (result.code) {
        if (result.status === 404 || /\bHTTP 404\b/.test(result.stderr)) return { notFound: true };
        throw new Error('无法读取合并请求，请核对仓库账号和访问权限。');
      }
      return JSON.parse(result.stdout);
    };
    const pull = await read('/pulls/' + number);
    if (pull.notFound) return pull;
    if (pull?.number !== number || pull.base?.repo?.full_name?.toLowerCase() !== selected.repository.toLowerCase()) throw denied();
    return observe ? observe(pull, read, selected.repository) : pull;
  }

  #workForStage(hub, ticket, instanceId, assignmentId) {
    const binding = { instanceId, ticketId: ticket.id, assignmentId };
    const current = hub?.materialWorkRef?.(binding);
    if (current) return current;
    const refs = new Set([ticket.mandate.basis.scope?.workRef, ...ticket.assignments.map(a =>
      hub?.materialWorkRef?.({ ...binding, assignmentId: a.id }))].filter(Boolean));
    if (refs.size > 1) throw new Error('无法确认当前工作对应的事项。');
    return [...refs][0];
  }

  #stageOwner(item, child, generation, query) {
    this.#checkOwner(item, child, generation);
    const { instanceId } = item.config;
    const ticket = this.#ownerTicket(instanceId, query.ticketId);
    const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1);
    const preflight = query.phase === 'preflight';
    const changed = () => new Error('工作报告或验收要求已经变化。');
    if (!liveTicket(ticket) || ticket.decisionId !== query.decisionId || assignment?.id !== query.assignmentId ||
        assignment.state === 'ended' || !isDeepStrictEqual(ticket.acceptanceSpec, query.acceptanceSpec) ||
        !isDeepStrictEqual(ticket.completionPolicy, query.completionPolicy) ||
        !isDeepStrictEqual(ticket.projectProfile, query.projectProfile) ||
        (preflight ? (ticket.pullRevision ?? 0) !== query.revision
          : !review || review.decision || review.id !== query.reviewId || review.evidenceRef !== query.evidenceRef ||
            review.verificationRevision !== query.revision || assignment.report?.state !== 'waiting'))
      throw changed();
    const binding = { instanceId, ticketId: ticket.id, assignmentId: assignment.id };
    const hub = this.#materials();
    const workRef = this.#workForStage(hub, ticket, instanceId, assignment.id);
    const matterId = workRef && hub?.materialScope?.(workRef)?.matterId;
    // An early ticket can predate publication. Accept an enriched preflight
    // query only if the host independently derives the exact same targets.
    // Preserve the original IPC request for the response digest.
    let targets = ticket.joinBarrier;
    if (!targets?.length && workRef && ticket.acceptanceSpec && ticket.acceptanceSpec.targetMilestone !== 'demo_only') {
      const published = this.#ticketPolicy(hub, { workRef, instanceId, ticket,
        codeCoordinates: query.codeCoordinates, acceptanceSpecDigest: ticket.acceptanceSpec.acceptanceSpecDigest });
      targets = published?.joinBarrier;
      if (ticket.completionPolicy?.mode === 'stage_handoff') {
        targets = targets?.filter(t => [t.authorInstanceId, t.qaInstanceId, t.reviewInstanceId].includes(instanceId)
          && ticket.completionPolicy.requiredPulls.some(p => pullKey(p) === pullKey(t)));
      }
    }
    if (!isDeepStrictEqual(ticket.joinBarrier, query.targets)) {
      if (!preflight || ticket.joinBarrier?.length) throw changed();
      if (query.targets !== undefined && (!Array.isArray(query.targets) ||
          query.targets.length && !isDeepStrictEqual(targets, query.targets))) throw changed();
    }
    return { ticket, assignment, review, workRef, matterId, binding, targets, codeCoordinates: query.codeCoordinates };
  }

  async #observeStage(item, child, generation, input) {
    const query = input.query ?? input;
    const owner = this.#stageOwner(item, child, generation, query);
    const { workRef, matterId, targets } = owner;
    const check = () => {
      const latest = this.#stageOwner(item, child, generation, query);
      if (latest.workRef !== workRef || latest.matterId !== matterId) throw new Error('验收对应的项目或事项已变化。');
      if (!isDeepStrictEqual(latest.ticket.joinBarrier, owner.ticket.joinBarrier) || !isDeepStrictEqual(latest.targets, targets))
        throw new Error('待验证的版本或负责部门已变化，请重新核对。');
    };
    const production = owner.ticket.acceptanceSpec?.targetMilestone === 'deployed_prod';
    if (this.businessEvidence?.observeStage) {
      const response = structuredClone(await this.businessEvidence.observeStage(structuredClone(query)));
      check();
      checkStageFiles(response?.observation, production, owner.ticket);
      return response;
    }
    const action = input.action ?? (query.acceptanceSpec?.targetMilestone === 'deployed_prod' ? 'deploy' : 'merge');
    const observations = this.#stageProducers(owner, query);
    const sources = new Map(), candidates = [], handoffs = [];
    const recordSource = binding => {
      const { instanceId } = binding;
      if (sources.has(instanceId) && !isDeepStrictEqual(sources.get(instanceId), binding))
        throw new Error('验证记录来自不同的工作安排。');
      sources.set(instanceId, binding);
    };
    const source = (instanceId, type, target, candidate) => {
      const row = currentStageRecord(observations, instanceId, type, target, candidate);
      if (!row) return;
      recordSource(row.binding);
      return row[type];
    };
    let demo;
    if (query.acceptanceSpec?.targetMilestone === 'demo_only') {
      const qa = observations.filter(row => row.demo && hasRole(this.instance(row.binding.instanceId).config, 'sj-qa-verifier'));
      if (qa.length === 1) {
        const { instanceId } = qa[0].binding;
        const value = source(instanceId, 'demo');
        if (value.authorInstanceId !== item.config.instanceId && !observations.some(row => row.binding.instanceId === value.authorInstanceId))
          throw new Error('无法确认演示成果的原始制作部门。');
        demo = { ...value, qaInstanceId: instanceId };
      }
    }
    const handoff = query.completionPolicy?.mode === 'stage_handoff';
    for (const target of targets ?? []) {
      let dev;
      const remote = await this.#candidateRemote(item, generation, child, owner, target, candidate => {
        dev = source(target.authorInstanceId, 'development', target, candidate) ??
          (handoff ? this.#developmentHandoff(owner, target, candidate) : undefined);
        return dev;
      });
      check();
      const { pull, currentRemoteState, repository, mergedCommit } = remote;
      const binding = candidateBinding(pull);
      const approval = this.#approval({ workRef, matterId, repository, ...binding, prNumber: target.prNumber, action });
      const candidate = { target, pull, currentRemoteState, changedFilePaths: pull.changedFilePaths, explicitReleaseApproval: approval };
      if (remote.assetManifest) candidate.assetManifest = remote.assetManifest;
      if (query.phase !== 'preflight') {
        const qa = source(target.qaInstanceId, 'qa', target, binding);
        const quality = source(target.reviewInstanceId, 'quality', target, binding);
        if (qa) { candidate.qa = qa.verdict; candidate.qaReportRef = qa.reportRef; }
        if (quality) candidate.review = quality.verdict;
      }
      if (mergedCommit) {
        const prior = this.#approval({ workRef, matterId, repository, ...binding, prNumber: target.prNumber, action: 'merge' });
        if (prior) candidate.merge = { approval: prior, evidenceRef: mergedCommit.evidenceRef };
        candidate.mergedCommit = mergedCommit;
        if (action === 'merge') candidate.released = { binding, action, evidenceRef: mergedCommit.evidenceRef };
        else {
          const op = remote.deployment;
          if (op) candidate.released = { action, binding, evidenceRef: op.operationId };
        }
      }
      if (dev?.handoff && dev.handoff.snapshotSha === pull.headSha && pull.state === 'open' && !mergedCommit)
        handoffs.push({ ...dev.handoff, repoId: target.repoId, prNumber: target.prNumber, remoteHeadSha: pull.headSha });
      candidates.push(candidate);
    }
    const deliverables = (query.completionPolicy?.deliverables ?? []).flatMap(required => {
      const matches = observations.flatMap(row => (row.completion?.deliverables ?? []).filter(
        proof => proof.id === required.id && proof.kind === required.kind).map(proof => ({ row, proof })));
      if (matches.length !== 1) return [];
      const { row, proof } = matches[0];
      if (required.kind === 'deployment' && !candidates.some(c => c.released?.action === 'deploy' &&
          c.released.evidenceRef === proof.evidenceRef)) return [];
      if (required.kind === 'post_merge' && !candidates.some(c => c.mergedCommit)) return [];
      if (required.kind === 'verification' && !candidates.some(c => c.qa?.instanceId === row.binding.instanceId) &&
          demo?.qaInstanceId !== row.binding.instanceId) return [];
      recordSource(row.binding);
      return [proof];
    });
    check();
    const observation = { candidates, ...(demo && { demo }) };
    checkStageFiles(observation, production, owner.ticket);
    return { observation, sources: [...sources.values()],
      ...(query.completionPolicy && { completion: { handoffs, deliverables } }), queryDigest: fingerprint(query) };
  }

  #stageProducers(owner, query) {
    const records = [], hub = this.#materials(), active = new Map();
    for (const binding of query.producers ?? []) {
      const { instanceId, ticketId, assignmentId } = binding;
      const ticket = this.#ownerTicket(instanceId, ticketId);
      const assignment = ticket.assignments.find(a => a.id === assignmentId);
      const local = instanceId === owner.binding.instanceId && ticketId === owner.ticket.id;
      const round = local ? [ticket.assignments.indexOf(assignment)] : owner.workRef &&
        this.#producerRound(owner.binding.instanceId, binding, owner.workRef, owner.ticket.id);
      if (!assignment || !round) throw new Error('无法核对这份验证记录的来源和验收要求。');
      const prior = active.get(instanceId);
      const order = prior ? compareRound(round, prior.round) : 1;
      if (order < 0) continue;
      if (order > 0) active.set(instanceId, { round, rows: new Map() });
      active.get(instanceId).rows.set(fingerprint(binding), { binding, ticket, assignment, local });
    }
    for (const { binding, ticket, assignment, local } of [...active.values()].flatMap(group => [...group.rows.values()])) {
      const { instanceId } = binding;
      if ((!local && assignment.report?.state !== 'ready') || ticket.cancellation ||
          assignment.acceptanceSpec?.acceptanceSpecDigest !== query.acceptanceSpec?.acceptanceSpecDigest)
        throw new Error('无法核对这份验证记录的来源和验收要求。');
      // Only structured fields in the producing owner's committed snapshot or
      // its immutable, authorized report bundle count. Never parse free text.
      const add = (kind, data, ref, sourceLabel) => {
        for (const value of Array.isArray(data) ? data : [data]) {
          if (!value || typeof value !== 'object')
            throw new Error(`验证记录格式不正确（${sourceLabel}）：必须为 JSON 对象或对象数组。`);
          if (kind === 'qa' || kind === 'quality') {
            const verdict = value.verdict;
            if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict))
              throw new Error(`验证部门或候选版本与记录不一致（${sourceLabel}）：顶层 verdict 必须为包含 instanceId、binding 与 verdict("passed"|"failed") 的对象，不能直接写字符串。`);
            if (verdict.instanceId !== instanceId)
              throw new Error(`验证部门或候选版本与记录不一致（${sourceLabel}）：verdict.instanceId 必须为当前部门 ${instanceId}。`);
            const allowedKeys = ['repoId', 'baseRef', 'baseSha', 'headSha', 'candidateTreeSha', 'acceptanceSpecDigest'];
            const extraKeys = value.binding && typeof value.binding === 'object' && !Array.isArray(value.binding)
              ? Object.keys(value.binding).filter(k => !allowedKeys.includes(k)) : [];
            if (extraKeys.length || !isDeepStrictEqual(verdict.binding, value.binding))
              throw new Error(`验证部门或候选版本与记录不一致（${sourceLabel}）：binding 与 verdict.binding 必须完全一致且仅含 ${allowedKeys.join('/')} 6 个字段${extraKeys.length ? `（存在多余字段：${extraKeys.join(', ')}）` : ''}。`);
          }
          records.push({ binding, [kind]: { ...value, ...(kind === 'qa' && ref && { reportRef: ref }) } });
        }
      };
      const structured = assignment.stageEvidence ?? assignment.report?.stageEvidence;
      for (const kind of ['development', 'qa', 'quality', 'demo', 'completion'])
        if (structured?.[kind]) add(kind, structured[kind], undefined, `stageEvidence.${kind}`);
      for (const artifact of hub?.verificationOutputs?.(binding) ?? []) {
        const { path, sha256 } = artifact.version;
        const match = /^(?:.*\/)?verification\/(development|qa|quality|demo|completion)\.json$/.exec(path);
        if (!match) continue;
        this.#grantReceiver(hub, owner.binding);
        add(match[1], this.#readEvidence(owner.binding, artifact), sha256, path);
      }
    }
    return records;
  }

  #readEvidence(binding, artifact) {
    const { size, sha256 } = artifact.version;
    if (size > 1024 * 1024) throw new Error('验证记录过大，请分开提交。');
    const request = { receiver: binding.instanceId, ticketId: binding.ticketId, assignmentId: binding.assignmentId, artifact };
    const grant = this.materialGrants.authorizeMaterialGrant(request);
    const bytes = readFileSync(grant.immutablePath);
    if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha256)
      throw new Error('验证文件已经变化。');
    this.materialGrants.authorizeMaterialGrant({ ...request, grantId: grant.grantId });
    return JSON.parse(bytes.toString('utf8'));
  }

  // Reviewers consume the original development bundle through their own
  // grants. A sibling's self-test cannot become the reviewer's own verdict.
  #developmentHandoff(owner, target, candidate) {
    const { instanceId, ticketId, assignmentId } = owner.binding;
    if (!owner.workRef || ![target.qaInstanceId, target.reviewInstanceId].includes(instanceId)) return;
    const hub = this.#materials();
    this.#grantReceiver(hub, owner.binding);
    const versions = this.materialGrants.listFinalizedArtifacts({ receiver: instanceId, ticketId, assignmentId });
    const matches = [], parent = owner.ticket.mandate.basis.delegation;
    let current;
    for (const artifact of versions) {
      if (artifact.instanceId !== target.authorInstanceId || hub.materialWorkRef(artifact) !== owner.workRef ||
          !/(?:^|\/)verification\/development\.json$/.test(artifact.version.path)) continue;
      const round = parent && this.#producerRound(parent.parentInstanceId, artifact, owner.workRef, parent.parentTicketId);
      if (parent && !round || current && compareRound(round, current) < 0) continue;
      if (round && (!current || compareRound(round, current) > 0)) {
        current = round;
        matches.length = 0;
      }
      const content = this.#readEvidence(owner.binding, artifact);
      for (const row of Array.isArray(content) ? content : [content]) {
        if (row?.prNumber === target.prNumber && isDeepStrictEqual(row.binding, candidateBinding(candidate))) matches.push(row);
      }
    }
    if (matches.length > 1) throw new Error('发现多份研发自测记录，请核实对应的候选版本。');
    return matches[0];
  }

  async #candidateRemote(item, generation, child, owner, target, readDevelopment) {
    const { repoId, prNumber, baseRef } = target;
    const invalid = () => new Error('无法核对合并请求、检查结果或候选版本，请重新验证。');
    const remote = await this.#readRepositoryPull(item, generation, child,
      { ticketId: owner.ticket.id, repoId, number: prNumber, codeCoordinates: owner.codeCoordinates }, async (pr, read, repository) => {
        const headSha = pr.head?.sha, baseSha = pr.base?.sha, commitSha = pr.merge_commit_sha;
        if (pr.base?.ref !== baseRef || ![headSha, baseSha, commitSha].every(sha => /^[a-f0-9]{40}$/.test(sha)))
          throw invalid();
        const commit = await read('/commits/' + commitSha);
        const candidateTreeSha = commit.commit?.tree?.sha;
        if (commit.sha !== commitSha || !candidateTreeSha) throw invalid();
        if (!Number.isSafeInteger(pr.changed_files) || pr.changed_files < 1 || pr.changed_files > 3000)
          throw incompleteChanges();
        const changedFilePaths = [], seen = { names: new Set(), sources: new Set() };
        let testFilesChanged = 0;
        for (let page = 1; changedFilePaths.length < pr.changed_files; page++) {
          const rows = await read('/pulls/' + prNumber + '/files?per_page=100&page=' + page);
          if (!Array.isArray(rows) || !rows.length || rows.length > 100 ||
              changedFilePaths.length + rows.length > pr.changed_files) throw incompleteChanges();
          const entries = pullChangedEntries(rows, rows.length, seen);
          changedFilePaths.push(...entries);
          testFilesChanged += entries.filter(({ status, filename }, index) =>
            ['added', 'modified'].includes(status) && rows[index].additions > 0 &&
            /(?:^|\/)(?:tests?\/|__tests__\/|test_[^/]+\.|[^/]+[._-](?:test|spec)\.)/i.test(filename)).length;
        }
        const renamedFiles = changedFilePaths.filter(entry => entry.status === 'renamed').length;
        let pull, mergedCommit, deployment, assetManifest;
        if (pr.merged === true) {
          const saved = owner.review?.verification?.observation?.candidates?.find(c =>
            c.target.repoId === repoId && c.target.prNumber === prNumber);
          if (!saved || saved.pull.headSha !== headSha || saved.pull.candidateTreeSha !== candidateTreeSha ||
              saved.pull.baseRef !== baseRef || saved.pull.acceptanceSpecDigest !== owner.ticket.acceptanceSpec?.acceptanceSpecDigest)
            throw invalid();
          compareSavedChanges(saved, changedFilePaths);
          pull = { ...saved.pull, changedFilePaths, renamedFiles };
          const development = readDevelopment(pull);
          mergedCommit = { sha: commitSha, treeSha: candidateTreeSha, evidenceRef: repository + '/commit/' + commitSha };
          const op = owner.workRef && this.#deployedOperation(owner.workRef, target, candidateBinding(pull), commitSha);
          let live, expected;
          if (op) {
            const expectedAfter = JSON.parse(op.expectedAfterJson);
            if (expectedAfter.slug !== repository || !op.operationId || op.environment !== 'production') throw invalid();
            const { credentialId, accountId, repositoryId } = expectedAfter;
            const { deploymentId } = op;
            expected = { ...candidateBinding(pull), operationId: op.operationId, revision: commitSha,
              repository, credentialId, accountId, repositoryId, deploymentId, submittedAt: op.submittedAt };
            const inspect = this.#management?.inspectDeployedRelease;
            const signal = AbortSignal.timeout(10000);
            if (inspect) {
              live = await inspect.call(this.#management, { ...expected, environment: 'production', prNumber,
                ticketId: expectedAfter.ticketId, orgId: op.orgId, workRef: owner.workRef, assignmentId: op.assignmentId, signal });
            } else {
              if (this.#management?.deployProduction) throw invalid();
              const hub = this.#materials();
              const registry = hub.repositories?.registryFor(op.orgId) ?? hub.repoRegistry;
              live = await readOperationDeployment({ ...op, kind: 'prod_deploy', repoId,
                expectedBefore: JSON.parse(op.expectedBeforeJson), expectedAfter }, { signal, broker: { registry },
                secretResolver: this.workspaceRuntime?.config?.workspaceHub?.secretResolver ?? hub.secretResolver });
            }
            signal.throwIfAborted();
            if (!isDeepStrictEqual(this.#deployedOperation(owner.workRef, target, candidateBinding(pull), commitSha), op))
              throw invalid();
            deployment = op;
          }
          assetManifest = candidateAssets(development?.assetManifest, saved.assetManifest, live, expected);
        } else {
          if (commit.parents?.length !== 2 || commit.parents[0]?.sha !== baseSha || commit.parents[1]?.sha !== headSha) throw invalid();
          const [runs, status] = await Promise.all([
            read('/commits/' + headSha + '/check-runs?per_page=100'), read('/commits/' + headSha + '/status?per_page=100'),
          ]);
          if (!Array.isArray(runs.check_runs) || runs.total_count !== runs.check_runs.length ||
              !Array.isArray(status.statuses) || status.total_count !== status.statuses.length || status.sha !== headSha)
            throw invalid();
          const statusCheckRollup = [
            ...runs.check_runs.map(run => ({ name: run.name, headSha: run.head_sha, status: run.status, conclusion: run.conclusion })),
            ...status.statuses.map(row => ({ context: row.context, state: row.state, headSha })),
          ];
          const binding = { repoId, baseRef, baseSha, headSha, candidateTreeSha,
            acceptanceSpecDigest: owner.ticket.acceptanceSpec?.acceptanceSpecDigest };
          const development = readDevelopment(binding);
          assetManifest = candidateAssets(development?.assetManifest);
          pull = { ...binding, prNumber, changedFilePaths, changedFiles: changedFilePaths.length, renamedFiles,
            state: pr.state, isDraft: pr.draft, mergeable: pr.mergeable, testFilesChanged, statusCheckRollup,
            selfTestEvidence: development?.selfTestEvidence ?? [] };
          if (development && !isDeepStrictEqual(candidateBinding(pull), development.binding)) throw invalid();
        }
        const latest = await read('/pulls/' + prNumber);
        const branch = await read('/branches/' + encodeURIComponent(baseRef));
        if (latest.changed_files !== pr.changed_files) throw incompleteChanges();
        if (latest.head?.sha !== headSha || latest.base?.sha !== baseSha || latest.base?.ref !== baseRef ||
            latest.merge_commit_sha !== commitSha || latest.merged !== pr.merged || latest.state !== pr.state ||
            latest.draft !== pr.draft || latest.mergeable !== pr.mergeable || !branch.commit?.sha) throw invalid();
        if (!mergedCommit) {
          const required = branch.protection?.required_status_checks?.contexts;
          if (Array.isArray(required)) pull.requiredChecks = required;
          else if (branch.protected === false) pull.requiredChecks = [];
          else throw invalid();
        }
        return { pull, currentRemoteState: { ...candidateBinding(pull), currentBaseSha: branch.commit.sha },
          repository, mergedCommit, deployment, assetManifest };
      }, target);
    if (!remote?.pull) throw invalid();
    return remote;
  }

  #approval(query) {
    if (!query.workRef || !query.matterId) return;
    const store = this.workspaceRuntime?.store;
    const lookup = store?.findReleaseApproval ? store : this.#management;
    if (!lookup?.findReleaseApproval) return;
    const approval = lookup.findReleaseApproval(query);
    if (approval?.manual !== true || !approval.userId || approval.action !== query.action || !approval.binding) return;
    const binding = approval.binding;
    if (!isDeepStrictEqual(binding, candidateBinding(query))) return;
    const prNumber = approval.prNumber ?? query.prNumber;
    return { binding, action: approval.action, manual: true, userId: approval.userId,
      ...(Number.isSafeInteger(prNumber) && prNumber > 0 ? { prNumber } : {}) };
  }

  #deployedOperation(workRef, target, binding, revision) {
    const rows = this.#materials()?.db.prepare(`SELECT operationId,orgId,assignmentId,environment,submittedAt,expectedBeforeJson,expectedAfterJson,resultJson FROM external_operations
      WHERE kind='prod_deploy' AND state='observed' AND workRef=? AND repoId=? ORDER BY rowid DESC`)
      .all(workRef, target.repoId) ?? [];
    for (const row of rows) {
      const facts = JSON.parse(row.expectedAfterJson);
      if (facts.environment === 'production' && facts.prNumber === target.prNumber && facts.revision === revision &&
          isDeepStrictEqual(candidateBinding(facts), binding))
        return { ...row, deploymentId: deploymentIdForReview(facts, JSON.parse(row.resultJson)) };
    }
  }

  async #releaseRemote(item, child, generation, { ticketId, assignmentId, reviewId, action, target }) {
    this.#checkOwner(item, child, generation);
    const ticket = this.#ownerTicket(item.config.instanceId, ticketId);
    const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1);
    const candidate = review?.verification?.observation.candidates?.find(c =>
      c.target.repoId === target.repoId && c.target.prNumber === target.prNumber);
    if (!candidate || !liveTicket(ticket) || review.decision || assignment.id !== assignmentId || review.id !== reviewId ||
        review.verificationRevision !== review.verification.revision || candidate.explicitReleaseApproval?.action !== action)
      throw new Error('无法确认本次合并或上线的授权。');
    const remote = await this.#candidateRemote(item, generation, child, { ticket, review }, candidate.target,
      () => ({ binding: candidateBinding(candidate.pull), selfTestEvidence: candidate.pull.selfTestEvidence }));
    // A different page order (or a historical flat list) may describe the
    // same files. Compare the full diff before comparing all remaining facts.
    const { changedFilePaths, renamedFiles } = remote.pull;
    compareSavedChanges(candidate, changedFilePaths);
    if (!isDeepStrictEqual({ ...candidate.pull, changedFilePaths, renamedFiles }, remote.pull))
      throw new Error('检查结果已变化，请重新验证。');
    this.#checkOwner(item, child, generation);
    return remote.currentRemoteState;
  }

  async #beforeRelease(query) {
    const denied = () => new Error('这次合并或上线缺少独立验证记录或你的确认。');
    const { orgId, workRef, repoId, repository, action, targetRef, revision } = query;
    const hub = this.#materials();
    let binding = { instanceId: orgId, ticketId: query.ticketId, assignmentId: query.assignmentId };
    const seen = new Set();
    while (!seen.has(binding.instanceId)) {
      seen.add(binding.instanceId);
      const item = this.instance(binding.instanceId), { child, generation } = item;
      this.#checkOwner(item, child, generation);
      const ticket = this.#ownerTicket(binding.instanceId, binding.ticketId);
      const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1);
      if (runtimeApi.documentWork(runtimeApi.delegatedWorkOf(ticket))) throw denied();
      if (!liveTicket(ticket) || assignment?.id !== binding.assignmentId || !workRef || hub?.materialWorkRef(binding) !== workRef)
        throw denied();
      const targets = ticket.joinBarrier?.filter(t => t.repoId === repoId &&
        (query.prNumber ? t.prNumber === query.prNumber : t.baseRef === query.baseRef)) ?? [];
      if (review && !review.decision && targets.length === 1) {
        const { prNumber } = targets[0];
        const verified = await item.peer.call('authorizeRelease', { ticketId: ticket.id, assignmentId: assignment.id,
          reviewId: review.id, action, target: { repoId, prNumber } }, 65000);
        this.#checkOwner(item, child, generation);
        const current = this.#ownerTicket(binding.instanceId, ticket.id);
        const active = latestAssignment(current), latest = active?.resultReviews?.at(-1), record = latest?.verification;
        const receipt = record?.verifiedGateReceipts?.find(row => row.repoId === repoId && row.prNumber === prNumber);
        const observed = record?.observation.candidates?.find(c => c.target.repoId === repoId && c.target.prNumber === prNumber);
        if (!liveTicket(current) || current.decisionId !== ticket.decisionId || active?.id !== assignment.id ||
            latest?.id !== review.id || latest.decision || record?.revision !== latest.verificationRevision ||
            !receipt?.verified || !receipt.evidenceDigest || receipt.queryDigest !== record.queryDigest ||
            !isDeepStrictEqual(candidateBinding(receipt), verified) || !observed ||
            (action === 'deploy' ? !revision || observed.mergedCommit?.sha !== revision : !!observed.mergedCommit)) throw denied();
        const matterId = hub.materialScope(workRef)?.matterId;
        const approval = this.#approval({ workRef, matterId, repository, ...verified, prNumber, action });
        if (!approval || !isDeepStrictEqual(approval, observed.explicitReleaseApproval)) throw denied();
        const common = { workRef, action, targetRef, prNumber, revision };
        return { allowed: true, verifiedGateReceipt: { ...receipt, ...common },
          humanReleaseGrant: { ...verified, ...common, authorized: true, userId: approval.userId } };
      }
      const edge = ticket.mandate?.basis?.delegation;
      if (!edge || !item.config.allowedParents.includes(edge.parentInstanceId) ||
          this.#ownerTicket(edge.parentInstanceId, edge.parentTicketId).decisionId !== edge.parentDecisionId) throw denied();
      binding = { instanceId: edge.parentInstanceId, ticketId: edge.parentTicketId, assignmentId: edge.parentAssignmentId };
    }
    throw denied();
  }

  async #githubSubscriptions(item, start) {
    const previous = item.unsubscribeGithub;
    item.unsubscribeGithub = undefined;
    const token = item.githubSubscriptionToken = Symbol();
    const { child, generation, config: { instanceId, stateDir } } = item;
    const isCurrent = () => !this.closing && this.instances.get(instanceId) === item && item.child === child &&
      item.githubSubscriptionToken === token && item.generation === generation && item.phase === 'running' && !item.cleanupPending;
    const switching = Promise.withResolvers();
    item.githubSwitching = switching.promise;
    try {
      await previous?.();
      if (start && isCurrent()) item.unsubscribeGithub = this.workspaceRuntime?.subscribeGithubRepositories?.({
        instanceId, stateDir, orgTree: () => this.#orgTree(), isCurrent,
        notificationIdentity: () => item.githubNotificationIdentity,
        deliverGithubNotification: async input => {
          if (!isCurrent()) return { ok: false };
          try {
            const result = await item.peer.call('deliverGithubNotification', input, 120_000);
            if (!isCurrent()) return { ok: false };
            return result === true || result?.ok === true ? { ok: true }
              : { ok: false, permanent: result?.permanent === true, error: '部门暂时未收到这条通知。' };
          } catch { return { ok: false, error: '部门暂时无法接收通知。' }; }
        },
      });
    } finally {
      if (item.githubSubscriptionToken === token) item.githubSwitching = undefined;
      switching.resolve();
    }
  }

  async #syncGithubSettings(item, request, response) {
    if (this.closing || !(response?.status >= 200 && response.status < 300)) return;
    const path = request.path?.split('?', 1)[0];
    if (!/^(?:settings|github)(?:\/|$)/.test(path)) return;
    const job = path === 'github/connection' && response.body?.job;
    // Connection setup returns before Settings.save. The status read (or
    // offline owner's final idle check) observes the durable connection.
    if (job && ['checking', 'saving'].includes(job.status)) return;
    if (['GET', 'HEAD'].includes(request.method) && (job?.status !== 'connected' ||
        job.id && item.syncedGithubJob === job.id)) return;
    await this.syncRepoRegistry();
    if (item.phase === 'running') await this.#githubSubscriptions(item, true);
    item.syncedGithubJob = job?.status === 'connected' ? job.id : undefined;
  }

  #ticketWorkspaces(item, generation, child) {
    const { instanceId } = item.config;
    const current = () => item.generation === generation && item.child === child && this.instances.get(instanceId) === item;
    // A child can replay a committed publication after losing its IPC reply,
    // before any department has requested a fresh checkout on this host.
    const openAllocator = (runtime, WorkspaceAllocator) => {
      if (this.workspaceAllocator) return this.workspaceAllocator;
      const pool = runtime?.warmSlotPool;
      if (!pool || pool.store !== runtime.workspaceHub) throw new Error('项目工作目录尚未就绪，请稍后再试。');
      pool.env = childEnvironment();
      pool.maxSlots = Math.max(6, ...[...this.instances.values()].map(i => i.config.maxWorkers ?? 0));
      this.workspaceAllocator = new WorkspaceAllocator({ pool, queueTimeoutMs: 120_000 });
      return this.workspaceAllocator;
    };
    return {
      prepareTicketWorkspace: async (input, signal) => {
        const scope = { instanceId, ticketId: input.ticketId };
        const revisions = this.launchLock.revisions(scope);
        const check = () => {
          signal.throwIfAborted();
          if (!current() || this.closing || !['starting', 'running'].includes(item.phase) ||
              this.capabilityHolds.get(instanceId)?.frozen || this.topologyTransitions.has(instanceId))
            throw new Error('组织正在停止或更改设置，请稍后再试。');
          this.operationStops?.check(instanceId, input.ticketId);
          const live = this.launchLock.revisions(scope);
          if (!live.notPausedOrStopped || !isDeepStrictEqual(live, revisions))
            throw new Error('这张工单已暂停或重新开始，请重新打开任务。');
        };
        check();
        const runtime = this.workspaceRuntime;
        if (!runtime?.workspaceHub && runtime?.openWorkspaceHub) runtime.openWorkspaceHub();
        let binding;
        if (runtime?.workspaceHub) {
          const { WorkspaceAllocator, resolveTicketWorkspace } = await import('./slot-workspace-mount.mjs');
          check();
          const topology = () => nativeHash(item.config.allowedParents);
          const capabilities = () => nativeHash(item.config.workerTools);
          const topologyRevision = topology(), capabilityRevision = capabilities();
          const ticket = this.#ownerTicket(instanceId, input.ticketId);
          const document = runtimeApi.documentWork(runtimeApi.delegatedWorkOf(ticket));
          if (document) {
            const assignment = latestAssignment(ticket);
            if (assignment?.id !== input.assignmentId || !runtimeApi.delegatedDocumentHandoff(ticket, assignment, 'binding'))
              throw new Error('找不到本次文档工作的原始委派。');
            input = { ...input, tools: input.tools.filter(name => name === 'read'), prepareCommand: undefined };
          }
          binding = await resolveTicketWorkspace({ runtime, input, instances: this.instances, config: item.config, signal,
            getBroker: () => this.#openRepoService(instanceId),
            authority: { ...revisions, checkPermit: () => {
              check();
              return topologyRevision === topology() && capabilityRevision === capabilities();
            } } });
          check();
          if (!this.verifyHostAttestedConstraints({ stage: 'dispatch', ...scope, assignmentId: input.assignmentId }))
            throw new Error('无法核实必须使用的原件，请先核对任务要求。');
          if (!binding.managed) return binding;
          if (document) {
            if (!runtimeApi.documentCoordinates(binding.codeCoordinates)
              || binding.repositories.some(repo => repo.writable || repo.repoAccessRole !== 'read-verify'))
              throw new Error('方案工作只能读取原始版本的仓库。');
            binding = { ...binding, repositories: binding.repositories.map(repo =>
              ({ ...repo, skipInstall: true, prepareCommand: undefined })) };
          }
          openAllocator(runtime, WorkspaceAllocator);
        }
        if (!this.workspaceAllocator) throw new Error('项目工作目录尚未就绪，请稍后再试。');
        const request = { ...input, ...binding, instanceId,
          env: { ...input.environment, GIT_CEILING_DIRECTORIES: this.#workspaceEnvironment(item).GIT_CEILING_DIRECTORIES },
          onQueueWait: ({ position, waitedMs }) => this.event(item, 'workspace-wait', {
            title: '等待工作目录', ticketId: input.ticketId, assignmentId: input.assignmentId, position, waitedMs,
          }) };
        const result = await this.workspaceAllocator.prepareTicketWorkspace(request, signal);
        try { check(); }
        catch (error) {
          await this.workspaceAllocator.releaseTicketWorkspace({ ...request, saveWipEpoch: Date.now() });
          throw error;
        }
        return binding?.allowedProjectIds ? { ...result, allowedProjectIds: binding.allowedProjectIds } : result;
      },
      releaseTicketWorkspace: async input => {
        if (!current()) throw new Error('组织已经重新启动，不能归还其他任务的目录。');
        if (!this.workspaceAllocator && ['commit', 'discard'].includes(input.publication) && this.workspaceRuntime) {
          const { WorkspaceAllocator } = await import('./slot-workspace-mount.mjs');
          if (!current() || this.closing) throw new Error('组织正在停止，请稍后再试。');
          if (!this.workspaceRuntime.workspaceHub) this.workspaceRuntime.openWorkspaceHub();
          openAllocator(this.workspaceRuntime, WorkspaceAllocator);
        }
        const allocator = this.workspaceAllocator;
        if (input.publication !== undefined) {
          if (!allocator || !input.assignmentId || !input.ticketId || !input.ticketDir || !input.workRef)
            throw new Error('无法确认要交付的工单和仓库。');
          const request = { instanceId, ticketId: input.ticketId, assignmentId: input.assignmentId, ticketDir: input.ticketDir,
            workRef: input.workRef, candidateId: input.candidateId };
          switch (input.publication) {
            case 'stage': {
              if (this.closing || !['starting', 'running'].includes(item.phase) || this.topologyTransitions.has(instanceId))
                throw new Error('组织正在停止或更改设置，请稍后再试。');
              this.operationStops?.check(instanceId, input.ticketId);
              const staged = await allocator.stageTicketWorkspacePublication(request);
              if (!current()) {
                await allocator.discardTicketWorkspacePublication(staged);
                throw new Error('组织已经重新启动，请重新提交。');
              }
              return { managed: true, candidateId: staged.candidateId };
            }
            case 'commit': {
              const result = await allocator.commitTicketWorkspacePublication({ ...request, keepMounted: input.keepMounted === true });
              if (result.managed) await this.#finalizeReport(item, request);
              return result;
            }
            case 'discard': return allocator.discardTicketWorkspacePublication(request);
            default: throw new Error('无法确认这次仓库操作。');
          }
        }
        const result = await allocator?.releaseTicketWorkspace({ ...input, instanceId });
        if (result?.managed && input.outcome === 'completed')
          await this.#finalizeReport(item, { ticketId: input.ticketId, assignmentId: input.assignmentId });
        return { managed: !!result?.managed };
      },
    };
  }

  async #finalizeReport(item, { ticketId, assignmentId, workRef }) {
    const { instanceId, stateDir } = item.config;
    if (!ticketId || !assignmentId || !existsSync(join(stateDir, 'task-files.json'))) return;
    if (!this.#materials() && this.workspaceProtocol) this.workspaceRuntime?.openWorkspaceHub?.();
    const hub = this.#materials();
    if (!hub?.finalizeReportedArtifacts) return;
    if (!workRef) workRef = hub.materialWorkRef?.({ instanceId, ticketId, assignmentId });
    if (!workRef) {
      const { reportedWorkRef } = await import('./slot-workspace-mount.mjs');
      workRef = reportedWorkRef(item.config, this.instances, ticketId, assignmentId);
      if (workRef) hub.bindMaterialWork({ instanceId, ticketId, assignmentId, workRef });
    }
    if (workRef) {
      const binding = { instanceId, ticketId, assignmentId, workRef };
      const authority = this.#management?.materialAuthority?.(binding);
      if (authority?.then) throw new Error('暂时无法核实资料权限。');
      hub.finalizeReportedArtifacts({ ...binding, stateDir, materialVisibility: authority?.materialVisibility ?? authority?.visibility });
    }
  }

  #forkOwner(item, prefix = '') {
    let stdout, stderr;
    try {
      ensureWorkspaceBoundary(item.config.workspace);
      stdout = openSync(join(item.config.stateDir, prefix + 'stdout.log'), 'a');
      stderr = openSync(join(item.config.stateDir, prefix + 'stderr.log'), 'a');
      const policy = !prefix && this.childPolicy;
      const child = fork(this.entry, [], { cwd: item.config.workspace, execPath: process.execPath, execArgv: [],
        windowsHide: true, stdio: ['ignore', stdout, stderr, 'ipc', ...(policy ? ['pipe'] : [])], serialization: 'advanced',
        env: { ...this.#workspaceEnvironment(item), ...(this.workspaceProtocol && { SUPERJARVIS_WORKSPACE_PROTOCOL: '1' }),
          ...(this.workspaceProtocol && this.workspaceRuntime?.recordWorkspaceOrigin && { SUPERJARVIS_WORKSPACE_ORIGIN: '1' }),
          ...(!prefix && this.workspaceRuntime?.subscribeGithubRepositories && { SUPERJARVIS_GITHUB_COLLECTOR: '1' }) } });
      // A verified root keeps its original child through promotion. A new
      // fork always gets its own timestamp, even when the OS reuses a PID.
      if (child.pid) {
        this.#spawnTimes.set(child, new Date().toISOString());
        if (policy) this.#policyPipe(item, child, item.generation, child.stdio[4]);
      }
      return child;
    } finally { if (stdout !== undefined) closeSync(stdout); if (stderr !== undefined) closeSync(stderr); }
  }
  #forkBusiness(item) {
    try { return this.#forkOwner(item); }
    catch (error) { item.phase = 'failed'; item.error = error.message; this.finishStartup(item, 'failed'); throw error; }
  }
  #businessConfig(item) {
    const hold = this.capabilityHolds.get(item.config.instanceId);
    return { ...item.config, workerSkills: canonicalSkills(item.config.workerSkills),
      pullProtocol: this.pullProtocol, operationProtocol: 2, modelVerification: !!this.modelVerification,
      ...(this.childPolicy && { policyProtocol: 1, materialProtocol: this.workspaceProtocol || this.materialGrants ? 1 : 0 }),
      lockRoot: this.rootDir, delegationLimits: delegationLimits(this.instances, item.config), ...(hold && { capabilityHold: { ...hold } }) };
  }
  // Start the actual business child, but do not give it host execution or
  // management callbacks. Its read-only IPC endpoint is the only live owner.
  async #startVerification(item, verifyExecution) {
    if (this.closing || item.cleanupPending || item.child || item.management || item.explicitlyStopped ||
        relative(item.config.workspace, realpathSync(item.config.workspace))) throw new Error('Cannot verify the saved root owner');
    item.phase = 'starting';
    item.executionHeld = true;
    item.startup = beginStartup(++item.generation);
    const child = item.child = this.#forkBusiness(item);
    const peer = item.peer = new ProcessPeer(child);
    const owner = item.verification = { child, peer,
      wire: new NativeWire(peer, 'verification', 'native.owner', () => { throw new Error('No execution during verification'); }) };
    // Losing the channel immediately invalidates readiness. Only a process
    // exit (or failed spawn) proves that the child's resources are gone.
    const interrupted = new Promise(resolve => {
      owner.interrupt = () => {
        resolve();
        if (item.verification === owner && !this.closing && item.phase !== 'failed') {
          item.phase = 'failed';
          item.error = '集团在版本检查期间退出，请检查运行日志。';
          this.record();
        }
      };
    });
    owner.exited = new Promise(resolve => {
      owner.exit = () => {
        if (owner.ended) return;
        owner.ended = true;
        peer.close();
        owner.interrupt();
        resolve();
      };
      owner.error = () => child.pid ? owner.interrupt() : owner.exit();
      child.once('disconnect', owner.interrupt);
      child.once('exit', owner.exit);
      child.once('close', owner.exit);
      child.once('error', owner.error);
    });
    try {
      this.#notifyProcessObservers(item, child, 'business');
      this.record();
      const result = await Promise.race([interrupted,
        peer.call('initialize', { ...this.#businessConfig(item), executionHeld: true }, 240000)]);
      if (this.closing || owner.ended || result?.pid !== child.pid || result?.instanceId !== item.config.instanceId ||
          result.executionHeld !== true || !result.execution || !child.connected) throw new Error('Verification owner not confirmed');
      // Validate saved models and installed tools against the child's actual
      // settings before telling the watchdog the root has finished startup.
      owner.execution = result.execution;
      await Promise.race([interrupted, verifyExecution?.(owner.execution)]);
      await Promise.race([interrupted, this.#checkStartup(item, result)]);
      if (this.closing || owner.ended || peer.closed || !child.connected) throw new Error('Verification owner exited');
      item.phase = 'running';
      this.finishStartup(item, 'ready');
      return this.status();
    } catch (error) {
      item.phase = 'failed';
      item.error ||= error?.message || String(error);
      this.finishStartup(item, 'failed');
      await this.#closeVerification(item);
      throw error;
    }
  }
  async #closeVerification(item) {
    const owner = item.verification;
    if (!owner) return;
    const { peer, child, wire } = owner;
    if (child.connected && !peer.closed) await peer.call('close', {}, 5000).catch(() => {});
    wire.close();
    peer.close();
    if (child.connected) child.disconnect();
    await waitForChildExit(owner, child);
    item.verification = undefined;
    item.executionHeld = false;
    item.peer = null;
    item.child = null;
  }
  async releaseExecutionHold() {
    if (!this.executionHeld || this.closing) return;
    this.#openOperationLocks();
    for (const item of this.instances.values()) {
      if (this.cleanupIntent(item)?.suspendInFlight) this.saveCleanupIntent(item, false);
      if (item.config.instanceId !== 'root' && item.explicitlyStopped &&
          !existsSync(join(item.config.stateDir, 'child-runtime-intent.json'))) this.saveChildIntent(item, true);
    }
    this.executionHeld = false;
    const root = this.instances.get('root');
    if (root?.verification) {
      await this.exclusive(root, async () => {
        // Run the same prior-owner cleanup, permission checks, and session
        // installation as an ordinary start, then promote the verified PID.
        const owner = root.verification;
        root.peer = null;
        root.child = null;
        root.phase = 'stopped';
        try { await this.startInstance(root, root.stopEpoch, undefined, false, undefined, owner); }
        catch (error) {
          if (root.verification) await this.#closeVerification(root);
          root.phase = 'failed'; root.error = error.message; this.record();
          throw error;
        }
      });
    }
    this.initialization = this.#recoverOperations();
    await this.initialization;
  }
  start(id, { capabilityOperationId, guard, manual = false, executionHeld = false, verifyExecution } = {}) {
    if (this.reconfiguring) throw new Error('Runtime configuration is changing');
    if (this.executionHeld || executionHeld) {
      if (!executionHeld || !this.executionHeld || manual || id !== 'root' || this.closing || !this.canRecoverInstance(id))
        throw new Error('Organization execution is paused during startup verification');
      const root = this.instance(id);
      return this.exclusive(root, () => this.#startVerification(root, verifyExecution));
    }
    this.stoppedSettingsCache.delete(id);
    const item = this.instance(id);
    this.capabilityLifecycle(item, capabilityOperationId);
    const stopEpoch = item.stopEpoch, previousManagement = item.management;
    if (item.phase !== 'running') this.#artifacts.revokeOwner(item);
    return this.exclusive(item, () => {
      // Keep the durable stop fence until preflight succeeds. A newer user
      // start only permits another manual retry of that failed preflight.
      if (manual && item.explicitlyStopped && item.stopEpoch === stopEpoch) item.manualStartEpoch = stopEpoch;
      return this.startInstance(item, stopEpoch, guard, manual, previousManagement);
    });
  }
  async startInstance(item, stopEpoch = item.stopEpoch, guard, manual = false, previousManagement, verified) {
    this.#stoppedQueries.delete(item);
    this.#assertExecutionAllowed();
    guard?.();
    if (this.closing) throw new Error('Runtime manager is closing');
    if (item.stopEpoch !== stopEpoch) throw new Error('Instance start was superseded by an explicit stop');
    if (item.child && item.phase === 'running' && !item.cleanupPending) return this.status();
    // A timed-out participant, native drain or bound child stop retains ownership.
    // Retry every old owner before creating another business generation.
    // The lifecycle slot may have waited for an idle close which already
    // detached its generation. This start must still observe that outcome.
    item.stoppingManagement ??= previousManagement;
    await this.#finishPriorCleanup(item);
    if (this.closing) throw new Error('Runtime manager is closing');
    if (item.stopEpoch !== stopEpoch) throw new Error('Instance start was superseded by an explicit stop');
    guard?.();
    if (guard) this.capabilityLifecycle(item);
    if (guard && !manual && item.explicitlyStopped) throw new Error('Automatic start cannot supersede an explicit stop');
    try {
      if (relative(item.config.workspace, realpathSync(item.config.workspace))) throw new Error('Instance workspace changed');
      ensureWorkspaceBoundary(item.config.workspace);
    } catch (error) {
      item.phase = 'failed'; item.error = error.message;
      throw error;
    }
    if (item.explicitlyStopped || item.config.instanceId !== 'root' && !existsSync(join(item.config.stateDir, 'child-runtime-intent.json')))
      this.saveChildIntent(item, false);
    item.sleepReason = undefined; item.sleepAt = undefined;
    item.phase = 'starting'; item.error = undefined;
    if (!verified) item.generation++;
    item.nativeStopping = undefined;
    item.runtimeMetadata = metadata(item.config);
    item.startup = beginStartup(item.generation);
    const generation = item.generation;
    item.operationProtocol = undefined;
    this.saveCleanupIntent(item, true, { preserveDepartmentWaits: true, suspendInFlight: true });
    const child = verified?.child ?? this.#forkBusiness(item);
    if (verified) {
      if (!child.connected || child.exitCode !== null || verified.ended) throw new Error('Verification owner exited');
      verified.wire.close();
      verified.peer.close();
      child.off('disconnect', verified.interrupt);
      child.off('exit', verified.exit);
      child.off('close', verified.exit);
      child.off('error', verified.error);
      item.verification = undefined;
      item.executionHeld = false;
    }
    item.child = child;
    let bridge;
    try {
      if (!verified) this.#notifyProcessObservers(item, child, 'business');
      bridge = item.bridge = this.bridgeFactory(item.config, input => {
      if (item.generation !== generation || !item.peer || !['starting', 'running'].includes(item.phase)) throw new Error('Instance generation is no longer active');
      return item.peer.call('tool', input, 30000);
    }); } catch (error) {
      child.on('error', () => {}); child.kill(); item.child = null; item.phase = 'failed';
      this.finishStartup(item, 'failed');
      item.error = error.message; this.event(item, 'initialization-failed'); throw error;
    }
    bridge.setCapabilityHold?.(this.capabilityHolds.get(item.config.instanceId));
    const githubReady = Promise.withResolvers();
    // Wait for the running source to identify itself before subscribing.
    item.githubNotificationIdentity = { accountLogin: '', repoSlug: '' };
    const transfers = new Map();
    child.once('disconnect', () => {
      for (const controller of transfers.values()) controller.abort();
      transfers.clear();
    });
    const transfer = async (id, timeout, run) => {
      if (!id || typeof id !== 'string' || transfers.has(id)) throw new Error('这次材料请求无效或正在处理中。');
      const controller = new AbortController();
      transfers.set(id, controller);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
      try {
        const value = await run(signal);
        signal.throwIfAborted();
        return value;
      } finally { transfers.delete(id); }
    };
    item.peer = new ProcessPeer(child, {
      'session.run': input => {
        if (item.generation !== generation || !['starting', 'running'].includes(item.phase)) throw new Error('Instance generation is no longer active');
        if (!input || !roles.has(input.role)) throw new Error('Invalid Session role');
        const peer = item.peer;
        return bridge.run(input, { admissionOperationId: this.capabilityHolds.get(item.config.instanceId)?.operationId, onProgress: update => {
          if (item.generation !== generation || item.peer !== peer || item.phase !== 'running') throw new Error('Instance generation is no longer active');
          return peer.call('progress', update, 5000);
        } });
      },
      'session.cancel': input => bridge.cancel(input),
      'session.preparationReceipt': input => {
        if (this.closing || item.generation !== generation || item.child !== child || item.bridge !== bridge ||
            !['starting', 'running'].includes(item.phase)) return null;
        return bridge.preparationReceipt?.(input) ?? null;
      },
      'delegation.catalog': () => this.delegationCatalog(item, generation).catch(delegationRpcFailure),
      cancelMaterial: ({ id }) => {
        transfers.get(id)?.abort();
        this.#supplyReceipts.get(child)?.delete(id);
      },
      executeSupplyAction: async action => {
        if (this.closing || action?.instanceId !== item.config.instanceId || item.generation !== generation ||
            item.child !== child || item.phase !== 'running') throw new Error('部门已停止，请重新确认补交请求。');
        const result = await transfer(action.id, 60000, signal => this.executeSupplyAction(action, signal));
        this.#checkOwner(item, child, generation);
        let receipts = this.#supplyReceipts.get(child);
        if (!receipts) this.#supplyReceipts.set(child, receipts = new Map());
        receipts.set(action.id, { action, size: result.size, sha256: result.sha256 });
        const timer = setTimeout(() => receipts.delete(action.id), 60000);
        timer.unref();
        return result;
      },
      resumeCopy: input => {
        const access = this.materialGrants;
        const check = () => {
          this.#checkOwner(item, child, generation);
          if (!access || access !== this.materialGrants || input.receiver !== item.config.instanceId)
            throw new Error('这份资料的读取权限已经变化。');
        };
        check();
        const { receiver, ticketId, assignmentId, artifacts, deadline } = input;
        const now = Date.now();
        const remaining = Number.isSafeInteger(deadline) ? Math.min(590000, deadline - now) : 0;
        if (!Number.isSafeInteger(remaining) || remaining < 1) throw new Error('交接时间已用完。');
        return transfer(input.id, remaining, signal =>
          access.resumeCopy({ receiver, ticketId, assignmentId, artifacts, deadline: now + remaining, check, signal }));
      },
      observeStage: input => this.#observeStage(item, child, generation, input),
      beforeRelease: input => this.#releaseRemote(item, child, generation, input),
      readRepositoryPull: input => this.#readRepositoryPull(item, generation, child, input),
      'workspace.recordOrigin': ({ triggerId, ticketId, assignmentId }) => {
        if (!this.workspaceProtocol || this.closing || item.generation !== generation || item.child !== child ||
            !['starting', 'running'].includes(item.phase)) throw new Error('组织已停止，请重新打开任务。');
        return this.workspaceRuntime?.recordWorkspaceOrigin(item.config, triggerId,
          ticketId && assignmentId ? { ticketId, assignmentId } : undefined, this.#orgTree());
      },
      'delegation.inspect': input => this.inspectDelegation(item, generation, input?.githubSourceVersion === 1).catch(delegationRpcFailure),
      'githubNotifications.mode': async input => {
        if (this.closing || item.generation !== generation || item.child !== child ||
            !['starting', 'running'].includes(item.phase) || item.cleanupPending) throw new Error('组织正在停止。');
        // A polling decision can arrive before initialization returns. Wait
        // for the actual subscription instead of guessing during startup.
        if (input?.accountLogin !== undefined || input?.repoSlug !== undefined) {
          item.githubNotificationIdentity = {
            accountLogin: typeof input.accountLogin === 'string' ? input.accountLogin.toLowerCase() : '',
            repoSlug: typeof input.repoSlug === 'string' ? input.repoSlug.toLowerCase() : '',
          };
        }
        await githubReady.promise;
        if (item.githubSwitching) await item.githubSwitching;
        if (this.closing || item.generation !== generation || item.child !== child ||
            item.phase !== 'running' || item.cleanupPending) throw new Error('组织正在停止。');
        return item.unsubscribeGithub?.isManaged?.() === true;
      },
      'taskMaterials.stop': input => {
        if (item.generation !== generation || item.child !== child) throw new Error('Obsolete stop owner');
        return this.operationStops.change(item.config.instanceId, input, ticket => this.operationPermits.revoke(item, ticket));
      },
      'taskMaterials.revoke': input => {
        if (item.generation !== generation || item.child !== child) throw new Error('Obsolete permission owner');
        this.operationPermits.revokeEpoch(item, input.epoch);
      },
      'taskMaterials.check': async ({ operationId, epoch, ...input }) => {
        // The adapter only sees the executing department and its actual action. It cannot grant a tool.
        const assertCurrent = () => {
          const { invocation, targetInstanceIds, assignment } = input ?? {};
          const source = item.config.instanceId, tool = invocation?.tool, parent = invocation?.parent;
          if (this.closing || item.generation !== generation || item.child !== child || !['starting', 'running'].includes(item.phase) ||
              this.capabilityHolds.get(source)?.frozen || !Array.isArray(targetInstanceIds) || targetInstanceIds.length !== 1 ||
              targetInstanceIds[0] !== source || !tool || !input.ticket?.id || assignment?.state !== 'running' || !assignment.id ||
              !Array.isArray(input.declaredRequirements) || input.declaredRequirements.some(row => row.targetInstanceId && row.targetInstanceId !== source) ||
              WORKER_TOOL_NAMES.includes(tool) && !item.config.workerTools.includes(tool))
            throw new Error('The executing Worker is no longer authorized');
          if (parent) {
            const edge = this.instances.get(parent.instanceId)?.config.delegationTargets.find(target => target.instanceId === source);
            if (!edge || !item.config.allowedParents.includes(parent.instanceId) || !edge.tools.length ||
                WORKER_TOOL_NAMES.includes(tool) && !edge.tools.includes(tool)) throw new Error('The original parent permission changed');
          }
        };
        assertCurrent();
        const cached = await this.operationPermits.check(item, input, operationId, epoch);
        const verify = cached ?? await verifyOperationParents(this, item, input.invocation, operationId);
        assertCurrent();
        const result = this.taskMaterials ? await this.taskMaterials(structuredClone(input)) : { requirements: input.declaredRequirements, facts: [] };
        await verify();
        assertCurrent();
        this.operationPermits.complete(operationId, result, input);
        return result;
      },
      'taskMaterials': async input => {
        if (item.generation !== generation || item.child !== child || !['starting', 'running'].includes(item.phase))
          throw new Error('Instance generation is no longer active');
        let codeCoordinates;
        const originTriggerId = input.workspaceOrigin?.originTriggerId ?? input.ticket?.originTriggerId;
        if (this.workspaceProtocol && this.workspaceRuntime && originTriggerId?.startsWith('jarvis:')) {
          if (!this.workspaceRuntime.workspaceHub) this.workspaceRuntime.openWorkspaceHub?.();
          const { handoffForTicket } = await import('./slot-workspace-mount.mjs');
          if (item.generation !== generation || item.child !== child || this.closing) throw new Error('组织正在停止。');
          codeCoordinates = handoffForTicket(this.workspaceRuntime, item.config, input, this.#orgTree(), this.instances);
        }
        const handoff = codeCoordinates ? { codeCoordinates } : {};
        if (input.codeCoordinatesOnly) return { requirements: [], facts: [], ...handoff };
        if (this.taskMaterials) {
          const bundle = await this.taskMaterials(input);
          return bundle && codeCoordinates ? { ...bundle, ...handoff } : bundle;
        }
        // A host without an external material adapter must still distinguish
        // an explicit no-prerequisite contract from an unavailable adapter.
        // Declared prerequisites remain fail-closed because no local fact can
        // attest them here.
        const requirements = Array.isArray(input?.declaredRequirements) ? input.declaredRequirements : [];
        return { requirements, facts: [], ...handoff };
      },
      'businessEvidence': async input => {
        const current = () => item.generation === generation && item.child === child && item.config.instanceId === 'root'
          && ['starting', 'running'].includes(item.phase);
        if (!current()) throw new Error('Business evidence requires the current root owner');
        const value = await this.businessEvidence?.(input);
        if (!current()) throw new Error('Business evidence owner changed');
        return value ?? null;
      },
      'delegation.historyIndex': input => this.delegationHistoryIndex(item, generation, input),
      'delegation.send': input => this.delegate(item, generation, input).catch(delegationRpcFailure),
      'githubDraft.deliver': async input => GithubDraftReceiptSchema.parse(await this.githubDrafts.deliver(item, generation, GithubDraftRequestSchema.parse(input))),
      'githubDraft.prepare': async input => GithubDraftSeedSchema.parse(await this.githubDrafts.prepare(item, generation, GithubDraftInspectionRequestSchema.parse(input))),
      'githubDraft.deliverLocal': async input => GithubDraftReceiptSchema.parse(await this.githubDrafts.deliverLocal(item, generation, GithubDraftRequestSchema.parse(input))),
      'githubDraft.inspectRequest': async input => GithubDraftObservationSchema.parse(await this.githubDrafts.inspect(item, generation, GithubDraftInspectionRequestSchema.parse(input))),
      'githubDraft.readDeliveredFile': async input => DeliveredGithubFileSchema.parse(await this.githubDrafts.readDeliveredFile(item, generation, DeliveredGithubFileRequestSchema.parse(input))),
      'githubDraft.priorV2': async input => GithubDraftReceiptSchema.parse(await this.githubDrafts.prior(item, generation, GithubDraftInspectionRequestSchema.parse(input))),
      'githubDraft.refreshV2': async input => GithubDraftReceiptSchema.parse(await this.githubDrafts.refresh(item, generation, input)),
      'githubDraft.revokeV2': input => {
        if (item.generation !== generation || item.child !== child || !input || typeof input.ticketId !== 'string' || !input.ticketId ||
            Object.keys(input).length !== 1) throw new Error('Invalid draft revocation scope');
        return this.githubDrafts.revoke(item, input.ticketId);
      },
      'githubDraft.authorize': input => this.githubDrafts.authorize(item, generation, input),
      'githubDraft.history': async input => GithubDraftHistorySchema.parse(await this.githubDrafts.history(item, generation, input)),
      ...this.#artifacts.handlers(item, generation),
      'artifact.transfer': input => this.readArtifact(item, generation, input),
      'runtime.restart': () => this.requestRestart(item, generation),
      'runtime.startup': update => {
        if (item.generation !== generation || item.child !== child || item.phase !== 'starting') throw new Error('Startup generation is no longer active');
        this.event(item, 'startup-progress', updateStartup(item.startup, update));
        return { recorded: true };
      },
    });
    try {
      const adoption = readOriginalAdoption(item.config.stateDir, item.config.instanceId);
      if (this.childPolicy) {
        item.pullProtocol = this.pullProtocol;
        item.operationProtocol = 2;
      }
      item.native = this.nativeFactory(item.config, item.peer, { adoption, operationGate: this.operationPermits.gate(item, generation),
        reportCommitted: report => this.#finalizeReport(item, report),
        ...(this.workspaceProtocol && { workspaceAllocator: this.#ticketWorkspaces(item, generation, child),
          dataRoot: this.workspaceRuntime?.workspaceHub?.dataRoot ?? this.workspaceAllocator?.store?.dataRoot }),
        capabilityHold: this.capabilityHolds.get(item.config.instanceId),
        isCurrent: () => item.generation === generation && item.child === child && ['starting', 'running', 'stopping'].includes(item.phase) });
    } catch (error) {
      githubReady.resolve();
      item.peer.close(); child.on('error', () => {}); child.kill(); item.child = null; item.phase = 'failed';
      item.error = error.message; this.finishStartup(item, 'failed');
      await Promise.resolve(bridge.close()).catch(() => {}); item.bridge = null; throw error;
    }
    child.once('disconnect', () => { if (item.child === child) { this.operationPermits.revoke(item); this.#artifacts.revokeOwner(item); } });
    child.once('error', error => { item.error = error.message; });
    item.exited = new Promise(resolveExit => {
      let ended = false;
      const finish = (code, signal) => {
        if (ended) return;
        ended = true;
        if (item.child === child) { this.#artifacts.revokeOwner(item); item.peer?.close('Instance process exited'); }
        // Invalidate all model/tool callbacks before allowing another generation to start.
        if (item.child === child) {
          if (item.phase !== 'stopping') { item.phase = 'failed'; item.error = `Instance exited (${code ?? signal ?? 'unknown'})`; }
          if (item.phase !== 'stopping') this.finishStartup(item, 'failed');
          item.cleanupPending = true;
          if (item.phase !== 'stopping') item.recoveryId = randomUUID();
        }
        const native = item.native;
        const suspension = this.suspendParticipant(item, 'Instance process exited');
        const closeNative = async () => {
          try {
            try { if (item.child === child) await this.#githubSubscriptions(item, false); }
            finally { await native?.close(); }
          } finally {
            if (item.child === child) await this.workspaceAllocator?.releaseInstance?.(item.config.instanceId);
          }
        };
        Promise.allSettled([suspension, Promise.resolve().then(() => bridge.close()), closeNative()]).then(results => {
          if (item.child === child) {
            const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
            item.child = null; item.peer = null;
            item.bridge = results[1].status === 'rejected' ? bridge : null;
            item.native = results[2].status === 'rejected' ? native : null;
            // The business owner must still verify its durable outgoing child
            // bindings, including after a crash or lost close acknowledgement.
            if (errors.length) { item.error = `Session cleanup failed: ${errors.map(error => error.message).join('; ')}`; item.phase = 'failed'; }
            this.event(item, 'exit', { code, signal });
          }
          resolveExit();
        });
      };
      // Windows file stdio may omit close after an intentional disconnect. Failed spawn may omit exit.
      child.once('exit', finish);
      child.once('close', finish);
      child.once('error', () => { if (!child.pid) finish(null, 'spawn-error'); });
    });
    this.event(item, 'start');
    try {
      const result = verified
        ? await item.peer.call('releaseExecutionHold', {}, 240000)
        : await item.peer.call('initialize', this.#businessConfig(item), 240000);
      if (this.closing || item.child !== child || item.generation !== generation || item.phase !== 'starting' || result?.pid !== child.pid || result?.instanceId !== item.config.instanceId || child.exitCode !== null) throw new Error('Instance initialization identity mismatch');
      item.artifactBatch = result.artifactBatch;
      item.pullProtocol = result.pullProtocol;
      item.operationProtocol = result.operationProtocol;
      item.peer.historyIndexVersion = result.historyIndexVersion;
      const startingPeer = item.peer;
      await this.#checkStartup(item, result);
      guard?.();
      if (this.closing || this.instances.get(item.config.instanceId) !== item || item.child !== child ||
          item.generation !== generation || item.phase !== 'starting' || item.stopEpoch !== stopEpoch ||
          item.peer !== startingPeer || startingPeer.closed || !child.connected || child.exitCode !== null)
        throw new Error('启动检查期间部门已停止或重新启动。');
      item.phase = 'running'; this.record();
      const participant = this.lifecycleParticipants.get(item.config.instanceId);
      if (participant) {
        const isCurrent = () => this.instances.get(item.config.instanceId) === item && item.generation === generation && item.child === child && item.phase === 'running' && !item.cleanupPending && !this.closing;
        await participant.resumeInstance({ runtimeId: this.lifecycleOwnerId, generation, isCurrent });
        if (!isCurrent()) throw new Error('Instance changed while resuming its lifecycle participant');
      }
      await this.syncRepoRegistry();
      await this.#githubSubscriptions(item, true);
      githubReady.resolve();
      this.finishStartup(item, result.ready === false ? 'blocked' : 'ready');
      if (result.ready !== false) this.event(item, 'ready');
      // The owner must persist a confirmed run before its last restart/Worker
      // recovery promise can be consumed, including retries after initialization.
      this.onInstanceStarted(item.config.instanceId);
      this.completeRestart(item);
      this.scheduleBusinessIdle(item);
      return this.status();
    } catch (error) {
      githubReady.resolve();
      item.error = error.message;
      if (item.startup?.state !== 'cancelling') this.finishStartup(item, 'failed');
      let failure = error;
      try {
        await this.stopInstance(item, { preserveDepartmentWaits: true, suspendInFlight: true });
      } catch (cleanup) {
        // The caller's error identity denotes a cancelled delegation only.
        failure = new Error(`${error.message}; Cleanup pending: ${cleanup.message}`, { cause: cleanup });
        if (error.code !== undefined) failure.code = error.code;
      }
      item.phase = 'failed'; this.record(); throw failure;
    }
  }
  scheduleBusinessIdle(item) {
    clearTimeout(item.businessIdleTimer);
    item.businessIdleTimer = undefined;
    if (!this.autoWakeChildren || item.config.instanceId === 'root' || this.closing || item.phase !== 'running') return;
    const generation = item.generation, peer = item.peer, id = item.config.instanceId;
    const current = () => item.businessIdleTimer === timer && this.instances.get(id) === item && item.generation === generation
      && item.phase === 'running' && peer && item.peer === peer && !this.closing;
    const idleAllowed = () => current() && !this.#artifacts.busy(item) && !this.reconfiguring && !item.cleanupPending && !item.explicitlyStopped
      && !this.capabilityHolds.has(id) && !this.capabilityTransitions.has(id) && !this.topologyTransitions.has(id);
    const timer = item.businessIdleTimer = setTimeout(async () => {
      try {
        if (!idleAllowed() || item.operation) return;
        const activity = await this.instanceCapabilityActivity(item);
        if (activity.busy || !idleAllowed() || item.operation) return;
        await this.exclusive(item, async () => {
          if (!idleAllowed()) return;
          const operationId = randomUUID();
          let closing = false;
          try {
            // The child fences admission and rechecks live work locally. A fresh
            // timer, topology change or hold invalidates the earlier observation.
            this.operationPermits.revoke(item);
            const result = await peer.call('idle.prepare', { operationId }, 5000);
            if (result?.prepared !== true || !idleAllowed()) return;
            this.saveCleanupIntent(item, true, { preserveDepartmentWaits: true, suspendInFlight: true });
            closing = true;
            await this.stopInstance(item, { preserveDepartmentWaits: true, suspendInFlight: true });
            if (item.phase === 'stopped' && !item.explicitlyStopped && !item.cleanupPending) {
              item.sleepReason = 'idle'; item.sleepAt = new Date().toISOString();
              this.event(item, 'idle-sleep', { reason: 'idle', idleMs: this.businessIdleMs });
            }
          } finally {
            if (!closing && item.peer === peer && item.phase === 'running') await peer.call('topology.release', { operationId });
          }
        }, { kind: 'idle' });
      } catch (error) {
        if (current()) this.event(item, 'idle-check-failed', { error: error.message });
      } finally {
        if (current()) this.scheduleBusinessIdle(item);
      }
    }, this.businessIdleMs);
    timer.unref?.();
  }
  isActivatableTarget(source, target) {
    if (this.executionHeld || !this.autoWakeChildren || this.closing || this.reconfiguring || !target) return false;
    const id = target.config.instanceId;
    if (target.phase !== 'stopped' || target.cleanupPending || target.explicitlyStopped) return false;
    if (this.capabilityHolds.has(id) || this.capabilityTransitions.has(id) || this.topologyTransitions.has(id) || this.topologyTransitions.has(source.config.instanceId)) return false;
    if (!target.config.allowedParents.includes(source.config.instanceId)) return false;
    if (existsSync(join(target.config.stateDir, COPY_SEED_FAILED_FILE))) return false;
    return this.canAutoWakeTarget(id) !== false;
  }
  hasPendingIncomingDelegation(target, request) {
    return hasRecoverableWork(target.config.stateDir, request);
  }
  async ensureRunningForDelegation(source, target, guard) {
    const id = target.config.instanceId;
    if (target.operation) await target.operation.catch(() => {});
    guard();
    if (target.phase === 'failed' && !target.child && this.cleanupIntent(target)?.suspendInFlight === true) {
      // Reap a crashed generation without materializing a management owner first.
      await this.exclusive(target, async () => {
        guard();
        await this.stopInstance(target, { preserveDepartmentWaits: true, suspendInFlight: true });
      });
      guard();
    }
    if (target.phase === 'stopped' && this.isActivatableTarget(source, target)) {
      if (this.wakeTarget) await this.wakeTarget(id, guard);
      else await this.start(id, { guard });
    }
    const deadline = Date.now() + 30000;
    while (!this.closing && Date.now() < deadline) {
      if (target.operation && target.phase === 'starting') await target.operation.catch(() => {});
      guard();
      if (target.phase !== 'running' || !target.peer || target.cleanupPending) break;
      try {
        const value = await target.peer.call('delegation.readiness', {}, 3000);
        if (value?.ready === true) {
          this.scheduleBusinessIdle(target);
          return;
        }
      } catch {}
      await delay(100);
    }
  }
  ready(id) { const item = this.instance(id); if (item.phase !== 'running' || !item.peer) throw new Error('SuperJarvis instance is not running'); return item; }
  // A selected repository is already scoped to this parent. Never disclose a child's unrelated repository.
  async inspectDelegation(source, generation, includeGithub = false) {
    const parent = source.config.instanceId;
    if (this.closing || this.instances.get(parent) !== source || source.generation !== generation || !['starting', 'running'].includes(source.phase))
      throw this.#ownerError(source, 'Delegation source generation is no longer active');
    const original = source.config, sourcePeer = source.peer, epoch = source.stopEpoch, guards = new Map();
    const facts = await Promise.all(source.config.delegationTargets.map(async ({ instanceId, tools }) => {
      const target = this.instances.get(instanceId);
      const allowed = target?.config.allowedParents.includes(parent) && !this.reconfiguring
        && !this.topologyTransitions.has(parent) && !this.topologyTransitions.has(instanceId)
        && !this.capabilityHolds.has(instanceId) && !this.capabilityTransitions.has(instanceId)
        && !target.cleanupPending && !target.explicitlyStopped;
      const usable = allowed && (target.phase === 'running' && target.peer || this.isActivatableTarget(source, target));
      const mutual = usable ? tools.filter(tool => source.config.workerTools.includes(tool) && target.config.workerTools.includes(tool)) : [];
      const fact = { instanceId, lifecycle: !allowed ? 'forbidden' : !usable ? 'unknown' : target.phase === 'running' ? 'running' : 'cold',
        tools: mutual, parent_repository: mutual.includes('read') ? inspectParentSelection(target.config.stateDir, parent) : { state: usable || !allowed ? 'forbidden' : 'unknown' },
        dual_checkout: 'unverified', ci_logs: 'unverified' };
      if (!includeGithub) return fact;
      if (!mutual.includes('read')) return { ...fact, github_source: { state: usable || !allowed ? 'forbidden' : 'unknown' } };
      const query = { parent, repository: fact.parent_repository.state === 'single_commit' ? fact.parent_repository.repository : null };
      const currentPeer = () => target.peer ?? (managementReady(target.management) ? target.management.peer : undefined);
      const config = target.config, peer = currentPeer(), targetEpoch = target.stopEpoch;
      const { phase, generation: ownerGeneration } = target;
      guards.set(instanceId, () => this.instances.get(instanceId) === target && target.config === config &&
        target.generation === ownerGeneration && target.phase === phase && peer === currentPeer()
        && !peer?.closed && target.stopEpoch === targetEpoch && !target.cleanupPending && !target.explicitlyStopped &&
        !this.capabilityHolds.has(instanceId) && !this.capabilityTransitions.has(instanceId) && !this.topologyTransitions.has(instanceId));
      let github_source = { state: 'unknown' };
      if (peer) {
        try { github_source = GithubSourceFact.parse(await peer.call('delegation.githubSource', query, 1000)); }
        catch { /* Old or busy owners cannot confirm a current local Source. */ }
      } else if (fact.lifecycle === 'cold' && !target.operation) github_source = inspectGithubSource(config, query);
      return { ...fact, github_source };
    }));
    if (this.closing || this.reconfiguring || this.instances.get(parent) !== source || source.config !== original
      || source.peer !== sourcePeer || source.stopEpoch !== epoch || source.generation !== generation || !['starting', 'running'].includes(source.phase))
      throw this.#ownerError(source, 'Delegation source generation changed during inspection');
    // A second target may have delayed the response after the first one released its grant.
    return facts.map(fact => guards.get(fact.instanceId)?.() === false ? { instanceId: fact.instanceId, tools: [],
      lifecycle: 'unknown', parent_repository: { state: 'unknown' }, github_source: { state: 'unknown' },
      dual_checkout: 'unverified', ci_logs: 'unverified' } : fact);
  }
  async delegationHistoryIndex(recipient, generation, input) {
    const query = HistoryQuerySchema.parse(input), parent = this.instances.get(query.parent), target = recipient.config.instanceId;
    const peer = parent?.peer, parentGeneration = parent?.generation, recipientPeer = recipient.peer;
    const allowed = () => !this.closing && !this.reconfiguring && parent && this.instances.get(query.parent) === parent &&
      this.instances.get(target) === recipient && parent.peer === peer && recipientPeer && recipient.peer === recipientPeer &&
      recipient.phase === 'running' &&
      parent.generation === parentGeneration && recipient.generation === generation && recipient.config.allowedParents.includes(query.parent) &&
      parent.config.delegationTargets.some(child => child.instanceId === target && child.tools.length) &&
      [parent, recipient].every(item => !item.cleanupPending && !item.explicitlyStopped &&
        !this.capabilityTransitions.has(item.config.instanceId) && !this.capabilityHolds.get(item.config.instanceId)?.frozen &&
        !this.topologyTransitions.has(item.config.instanceId));
    // Bottom-up restore may reach a durable submit before its parent has started.
    // No history crosses this boundary. The recipient revalidates its original
    // command and uses the complete assignment it already holds.
    const cold = parent?.phase === 'stopped' || parent?.phase === 'starting';
    if (!allowed() || !cold && (parent.phase !== 'running' || !peer))
      throw new Error('Delegation history requires a current authorized parent and recipient');
    if (cold) return null;
    if (peer.historyIndexVersion !== 2 || recipientPeer.historyIndexVersion !== 2) return null;
    const result = await peer.call('delegation.historyIndex', { target, query }, 3000);
    if (!allowed() || parent.phase !== 'running') throw new Error('Delegation history authority changed during read');
    return result == null ? null : HistoryPageSchema.parse(result);
  }
  async delegationCatalog(source, generation, { recordMetadata = true } = {}) {
    const ownsSource = () => !this.closing && this.instances.get(source.config.instanceId) === source
      && source.generation === generation && ['starting', 'running'].includes(source.phase);
    if (!ownsSource()) throw this.#ownerError(source, 'Delegation source generation is no longer active');
    const ready = await Promise.all(source.config.delegationTargets.map(async capability => {
      const id = capability.instanceId, target = this.instances.get(id);
      if (!capability.tools.length || !target) return;
      if (this.autoWakeChildren && target.phase === 'starting' && target.operation && !target.explicitlyStopped) {
        // A concurrent cold start cannot consume the catalog RPC's entire 15s window.
        const controller = new AbortController();
        try { await Promise.race([target.operation.catch(() => {}), delay(3000, undefined, { signal: controller.signal })]); }
        finally { controller.abort(); }
      }
      const peer = target.peer;
      const available = () => peer && this.instances.get(id) === target && target.peer === peer && target.phase === 'running'
        && !target.cleanupPending && !this.capabilityHolds.has(id) && !this.topologyTransitions.has(id)
        && !this.topologyTransitions.has(source.config.instanceId) && target.config.allowedParents.includes(source.config.instanceId);
      if (available()) {
        try {
          const value = await peer.call('delegation.readiness', {}, 3000);
          if (value?.ready === true && available()) return id;
        } catch { /* A target that cannot confirm admission is omitted from this selection. */ }
        return;
      }
      if (this.isActivatableTarget(source, target)) return id;
    }));
    if (!ownsSource()) throw this.#ownerError(source, 'Delegation source generation is no longer active');
    const targets = ownerTargets(source.config, source.runtimeMetadata);
    if (recordMetadata && source.runtimeMetadata) source.runtimeMetadata.delegationTargets = targets.map(({ instanceId, organizationName, description }) => ({ instanceId, organizationName, description }));
    return { targets, readyInstanceIds: ready.filter(Boolean) };
  }
  registerResearchReader(read) {
    if (this.researchReader) throw new Error('Research source owner is already connected');
    this.researchReader = read;
    return () => { if (this.researchReader === read) this.researchReader = undefined; };
  }
  #canReadStopped(item) {
    return this.entry === childEntry && !this.executionHeld && item.phase === 'stopped' &&
      !item.child && !item.peer && !item.bridge && !item.native && !item.cleanupPending && !item.pendingManagementCleanup;
  }
  #queryStopped(source, target, request) {
    const sourceId = source.config.instanceId, config = target.config, revision = this.configurationRevision;
    const id = JSON.stringify([sourceId, request.delegationId]);
    let cache = this.#stoppedQueries.get(target);
    if (!cache) this.#stoppedQueries.set(target, cache = new Map());
    const prior = cache.get(id);
    const { commandId, text, questionId, ...binding } = request;
    // The tuple locates data, never grants authority. A forged assignment,
    // changed lineage, or different material cannot join even an in-flight read.
    // Compare the complete parsed parent data without rehashing long inputs.
    if (prior && prior.config === config && prior.revision === revision && prior.source === source.config &&
        isDeepStrictEqual(prior.binding, binding) && (!prior.stamp ||
          performance.now() < prior.expires && prior.stamp === stoppedDelegationStamp(target)))
      return prior.result.then(value => structuredClone(value));
    const entry = { config, revision, source: source.config, binding };
    const forget = () => { if (cache.get(id) === entry) cache.delete(id); };
    entry.result = this.exclusive(target, () => {
      if (!this.#canReadStopped(target) || this.cleanupIntent(target)?.pending) return;
      if (target.config !== config || source.config !== entry.source || this.instances.get(config.instanceId) !== target ||
          this.instances.get(sourceId) !== source) throw new Error('Delegation instance generation is no longer active');
      const grant = source.config.delegationTargets.find(item => item.instanceId === config.instanceId);
      const stamp = stoppedDelegationStamp(target);
      if (!stamp) return;
      const snapshot = readStoppedDelegation(config, sourceId, request, grant, target.explicitlyStopped === true);
      if (!snapshot) return;
      if (stamp !== stoppedDelegationStamp(target)) throw new Error('Delegation binding changed during query');
      entry.stamp = stamp;
      entry.expires = performance.now() + 500;
      setTimeout(forget, 500).unref();
      return snapshot;
    }, { kind: 'management', queue: true, delegationRead: true });
    cache.set(id, entry);
    if (cache.size > 32) cache.delete(cache.keys().next().value);
    return entry.result.finally(() => { if (!entry.stamp) forget(); }).then(value => structuredClone(value));
  }
  async delegate(source, sourceGeneration, input, { managementOwner } = {}) {
    const request = DelegationRequestSchema.parse(input), control = ['query', 'stop'].includes(request.operation);
    const current = (item, generation, peer) => {
      if (item.generation !== generation || !item.peer || peer && item.peer !== peer ||
          (this.closing || item.phase !== 'running') && !(control && ['running', 'stopping', 'failed'].includes(item.phase)))
        throw this.#ownerError(item, 'Delegation instance generation is no longer active');
    };
    if (managementOwner) {
      if (!control || source.management !== managementOwner || !managementOwner.active || managementOwner.ended) throw new Error('Management-only delegation permits bound cleanup controls only');
    } else current(source, sourceGeneration);
    const sourceId = source.config.instanceId;
    if (request.path.at(-1) !== sourceId) throw new Error('Delegation path must end at the authenticated source instance');
    const capability = source.config.delegationTargets.find(target => target.instanceId === request.targetInstanceId);
    const target = this.instances.get(request.targetInstanceId);
    // A historical query or stop is checked against the receiving ticket's immutable parent binding.
    if (!target || !control && (!capability || !target.config.allowedParents.includes(sourceId))) throw new Error('Delegation relationship is not mutually allowed');
    const readStopped = request.operation === 'query' && this.#canReadStopped(target);
    if (!readStopped) this.#stoppedQueries.delete(target);
    const sourceOwner = source.peer, sourceEpoch = source.stopEpoch, targetEpoch = target.stopEpoch;
    const guard = (fencing = false) => {
      // Model/config validation, resolving an existing operation, and readiness
      // are all asynchronous. Recheck authority before the fork and the send.
      if (this.closing || this.reconfiguring || this.instances.get(sourceId) !== source || source.phase !== 'running'
        || source.peer !== sourceOwner || source.generation !== sourceGeneration || source.stopEpoch !== sourceEpoch
        || this.instances.get(request.targetInstanceId) !== target || target.stopEpoch !== targetEpoch
        || (fencing ? !target.explicitlyStopped || target.phase !== 'stopped' || target.cleanupPending : target.explicitlyStopped))
        throw this.#ownerError(source, 'Delegation instance generation is no longer active');
      if ([sourceId, request.targetInstanceId].some(id => this.capabilityTransitions.has(id) || this.capabilityHolds.get(id)?.frozen)
        || request.operation === 'submit' && this.capabilityHolds.has(request.targetInstanceId))
        throw capabilityConflict('Worker 配置正在切换，请稍后再派工');
      for (const [index, id] of request.path.entries()) {
        const childId = request.path[index + 1] ?? request.targetInstanceId, parent = this.instances.get(id), child = this.instances.get(childId);
        if (this.topologyTransitions.has(id) || this.topologyTransitions.has(childId)) throw capabilityConflict('组织关系正在移动，请稍后再派工');
        if (!parent?.config.delegationTargets.some(target => target.instanceId === childId) || !child?.config.allowedParents.includes(id))
          throw new Error('Delegation lineage no longer matches the current direct organization relationships');
      }
      const grant = source.config.delegationTargets.find(child => child.instanceId === request.targetInstanceId);
      if (request.operation === 'submit' && !request.tools.every(tool => grant?.tools.includes(tool)))
        throw new Error('Delegation tools exceed the parent and child intersection');
    };
    // Only a real submit can ask for a negative admission. Queries never mutate
    // missing bindings. The receiving owner checks absence and fences atomically.
    if (request.operation === 'submit' && this.autoWakeChildren && target.explicitlyStopped && target.phase === 'stopped'
        && request.tools.length && !request.taskContext?.researchSource && !request.taskContext?.source.text.startsWith('[RSI-')) {
      guard(true);
      return this.exclusive(target, async () => {
        guard(true);
        const owner = await this.managementOwner(target);
        try {
          guard(true);
          if (request.taskContext?.materialMode === 'pull' && owner.pullProtocol !== 1)
            throw new Error('The stopped recipient does not support on-demand material requests');
          const result = await owner.peer.call('lifecycle.fenceMissing', { sourceInstanceId: sourceId, request }, 30000).then(unwrapDelegationReply);
          guard(true);
          return result;
        } finally { await this.releaseReader(target, owner); }
      }, { kind: 'management', queue: true });
    }
    if (!control) guard();
    // The child verifies the immutable identity and grant of each follow-up. Its execution policy intersects that grant with current permissions.
    if (request.operation === 'submit' && (!capability.tools.length || !request.tools.length)) throw new Error('Delegation submission requires shared read-only tools');
    const context = request.taskContext;
    if (context?.researchSource) throw new Error('Only the host may supply a research snapshot');
    // Leave the serialized read before waking the child. Startup itself needs
    // that lifecycle slot. An inconclusive read must follow the original
    // recovery path, including the exact persisted parent binding check.
    let result = readStopped ? await this.#queryStopped(source, target, request) : undefined;
    if (result === undefined && !managementOwner && this.autoWakeChildren && target.phase !== 'running'
      && (!control || (request.operation === 'query' && source.phase === 'running' && !this.closing && !target.explicitlyStopped
        && target.config.allowedParents.includes(sourceId) && this.hasPendingIncomingDelegation(target, request)))) {
      await this.ensureRunningForDelegation(source, target, guard);
    } else if (target.phase === 'running') {
      // Periodic receipt polling alone is not new demand for a finished owner.
      if (request.operation !== 'query') this.scheduleBusinessIdle(target);
      if (target.operationKind === 'idle' && target.operation) await target.operation;
    }
    // Cold wake may have replaced an earlier recipient. Use the protocol negotiated with this actual owner.
    if (!control && context?.materialMode === 'pull' && target.pullProtocol !== 1)
      throw new Error('The receiving department does not support on-demand material requests');
    if (request.operation === 'submit' && context?.source.text.startsWith('[RSI-RESEARCH/') &&
        context.source.text.includes('[RSI-SOURCE/')) {
      if (sourceId !== 'root' || request.path.length !== 1 || request.targetInstanceId !== 'development' ||
          !request.tools.includes('read') || !this.researchReader) throw new Error('Research source requires a direct authorized development task');
      const reader = this.researchReader, owner = source.peer, recipient = target.peer, epoch = target.generation;
      if (await owner.call('research.authorize', request, 10000) !== true) throw new Error('No current parent assignment for research source');
      current(source, sourceGeneration, owner);
      current(target, epoch, recipient);
      if (reader !== this.researchReader || this.instances.get(sourceId) !== source ||
          this.instances.get(request.targetInstanceId) !== target ||
          [sourceId, request.targetInstanceId].some(id => this.topologyTransitions.has(id) ||
            this.capabilityTransitions.has(id) || this.capabilityHolds.has(id)) ||
          !source.config.delegationTargets.some(item => item.instanceId === request.targetInstanceId && request.tools.every(tool => item.tools.includes(tool))) ||
          !target.config.allowedParents.includes(sourceId)) throw new Error('Research source authorization changed');
      context.researchSource = reader(context.source);
      // Check the stored bytes against the approved digest before they cross the process boundary.
      DelegationRequestSchema.parse(request);
    }
    if (!control) guard();
    const targetGeneration = target.generation, targetPeer = target.peer;
    if (result === undefined && control && target.phase !== 'running') {
      result = await this.exclusive(target, async () => {
        // A query queued behind a restart must use the replacement live owner, not stop that newly ready generation.
        if (target.phase === 'running' && target.peer && !target.cleanupPending)
          return target.peer.call('lifecycle.delegation', { sourceInstanceId: sourceId, request }, 30000).then(unwrapDelegationReply);
        if (target.phase !== 'stopped' || target.child || target.bridge || target.native || target.cleanupPending) {
          // A passive read after a crash must preserve the dead owner's children.
          // Only a previously recorded destructive cleanup may drain those bindings.
          const intent = this.cleanupIntent(target);
          await this.stopInstance(target, {
            preserveDepartmentWaits: intent?.preserveDepartmentWaits === true,
            suspendInFlight: !intent?.pending || intent.suspendInFlight === true,
          });
        }
        const owner = await this.managementOwner(target);
        let snapshot;
        try {
          snapshot = await owner.peer.call('lifecycle.delegation', { sourceInstanceId: sourceId, request }, 30000).then(unwrapDelegationReply);
          return snapshot;
        } finally {
          // After a host restart a finished recipient can stay stopped without an
          // idle-sleep marker. Share the owner only, rechecking the binding on every RPC.
          if (request.operation === 'query' && !managementOwner && source.phase === 'running'
              && target.phase === 'stopped' && !target.explicitlyStopped && !target.cleanupPending && !target.error && !target.managementError
              && !this.closing && !this.reconfiguring && !this.topologyTransitions.has(sourceId)
              && !this.topologyTransitions.has(request.targetInstanceId)
              && managementReady(owner)
              && ['completed', 'failed'].includes(snapshot?.status)) this.idleManagement(target, owner);
          else await this.releaseReader(target, owner);
        }
      }, { kind: 'management', queue: true });
    } else if (result === undefined) {
      current(target, targetGeneration);
      if (request.operation === 'submit') {
        const healthInspector = this.healthInspector?.checkDispatch ? this.healthInspector : this.#defaultHealth;
        const revision = this.configurationRevision, parent = source.config, child = target.config;
        const getScope = await this.#dispatchScope(source, target, request);
        guard();
        current(target, targetGeneration, targetPeer);
        const scope = getScope();
        const health = await healthInspector.checkDispatch({ source, target, request, ...scope });
        if (!health.ok) throw new Error(health.message);
        guard();
        current(target, targetGeneration, targetPeer);
        if (revision !== this.configurationRevision || parent !== source.config || child !== target.config ||
            targetPeer.closed || target.cleanupPending || target.executionHeld || target.error ||
            target.startup && (target.startup.state !== 'ready' || target.startup.generation !== targetGeneration) ||
            !isDeepStrictEqual(scope, getScope()))
          throw new Error('部门或仓库权限已变化，请重新确认后再派工。');
        const binding = { instanceId: sourceId, ticketId: request.parentTicketId, assignmentId: request.parentAssignmentId };
        const hub = this.#materials();
        if (scope.workRef) hub?.bindMaterialWork?.({ ...binding, workRef: scope.workRef });
        this.#grantReceiver(hub, binding);
        if (!this.verifyHostAttestedConstraints({ stage: 'dispatch', instanceId: sourceId,
          ticketId: request.parentTicketId, assignmentId: request.parentAssignmentId }))
          throw new Error('无法核实必须使用的原件，请核对任务要求后再派工。');
      }
      result = unwrapDelegationReply(await (control ? targetPeer.call('lifecycle.delegation', { sourceInstanceId: sourceId, request }, 30000)
        : target.native ? target.native.wire.call('delegation', { sourceInstanceId: sourceId, request }) : targetPeer.call('delegation', { sourceInstanceId: sourceId, request })));
      current(target, targetGeneration, targetPeer);
      if (result?.ticketId && result.assignmentId && request.operation === 'submit') {
        const hub = this.#materials();
        const workRef = hub?.materialWorkRef?.({ instanceId: sourceId, ticketId: request.parentTicketId,
          assignmentId: request.parentAssignmentId });
        if (workRef && result.parentTicketId === request.parentTicketId && result.delegationId === request.delegationId &&
            result.childInstanceId === request.targetInstanceId) {
          const binding = { instanceId: result.childInstanceId, ticketId: result.ticketId, assignmentId: result.assignmentId };
          hub.bindMaterialWork({ ...binding, workRef });
          this.#grantReceiver(hub, binding, true);
        }
      }
    }
    if (managementOwner) {
      if (source.management !== managementOwner || managementOwner.ended) throw new Error('Delegation cleanup owner changed');
    } else {
      current(source, sourceGeneration, sourceOwner);
      this.#delegationActivity(source, target, request, result);
    }
    return result;
  }
  /** An authenticated receiver must prove a current task grant; the producer resolves only its own registered version. */
  async readArtifact(source, generation, raw) {
    return this.#artifacts.read(source, generation, raw);
  }
  /** A one-shot caller only closes its own generation when no batch still has it borrowed. */
  async releaseReader(item, owner) {
    if (item.management !== owner || owner.readers?.size) return;
    if (owner.connectionPending) this.idleManagement(item, owner);
    else await this.closeManagement(item);
  }
  async conversationCall(id, method, input, { generation } = {}) {
    const item = this.ready(id), peer = item.peer, expected = item.generation;
    if (item.executionHeld) {
      if (method === 'feedback') input = { ...input, readOnly: true };
      else if (method !== 'conversation') throw new Error('Execution is paused during startup verification');
    }
    if (method === 'chat' && (this.capabilityHolds.get(id)?.frozen || this.capabilityTransitions.has(id))) throw capabilityConflict('Worker 配置正在切换，请稍后发送');
    if (generation !== undefined && generation !== expected) throw new Error('Instance generation changed');
    if (method === 'chat' || method === 'gateway' && input?.operation === 'submit') {
      this.scheduleBusinessIdle(item);
      if (item.operationKind === 'idle' && item.operation) await item.operation;
      if (item.generation !== expected || item.peer !== peer || item.phase !== 'running') throw new Error('Instance generation changed');
    }
    const key = method === 'chat' ? `${id}:${randomUUID()}` : undefined;
    if (method === 'chat') this.foregroundRequests.set(key, { instanceId: id, id: `conversation:${input?.id ?? key}`, title: String(input?.text ?? '日常对话').slice(0, 200), kind: 'conversation', status: 'running' });
    try {
      const result = await peer.call(method, input,
        id === 'root' && method === 'chat' ? CONVERSATION_RPC_TIMEOUT_MS : undefined);
      if (item.generation !== expected || item.peer !== peer || item.phase !== 'running') throw new Error('Instance generation changed');
      return result;
    } finally { if (key) this.foregroundRequests.delete(key); }
  }
  chat(id, input, options) { return this.conversationCall(id, 'chat', input, options); }
  conversation(id, { generation, ...input } = {}) { return this.conversationCall(id, 'conversation', input, { generation }); }
  feedback(id, input, options) { return this.conversationCall(id, 'feedback', input, options); }
  // Resolve the grant against the durable owning command and the current
  // execution, including when the corresponding business process is offline.
  workspaceExportOwner(id, workRef, conversationId) {
    const item = this.instances.get(id);
    if (!item || this.executionHeld || this.closing) return;
    const read = (name, query) => {
      const file = join(item.config.stateDir, name);
      if (!existsSync(file) || realpathSync.native(file) !== file) return;
      const db = new DatabaseSync(file, { readOnly: true });
      try { db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF'); return query(db); }
      finally { db.close(); }
    };
    const row = read('jarvis-gateway.sqlite', db => db.prepare(`SELECT w.value AS link, c.value AS command
      FROM work_links w JOIN commands c ON w.command_id=c.id WHERE w.work_ref=? AND c.transport!='rejected'`).get(workRef));
    if (!row) return;
    const link = JSON.parse(row.link), command = JSON.parse(row.command);
    if (link.workRef !== workRef || link.conversationId !== conversationId || link.commandId !== command.id ||
        command.operation !== 'new' || command.workRef !== workRef || command.origin.source !== 'user' ||
        command.origin.conversationId !== conversationId || !link.ticketId) return;
    const record = read('orchestrator.sqlite', db => db.prepare('SELECT value FROM ticket WHERE id=?').get(link.ticketId));
    if (!record) return;
    const ticket = JSON.parse(record.value), assignment = latestAssignment(ticket);
    if (!liveTicket(ticket) || ticket.cancellation || ticket.origin.triggerId !== command.triggerId ||
        ticket.id !== link.ticketId || !assignment || assignment.state === 'ended') return;
    return { commandId: command.id, userMessageId: command.origin.userMessageId, ticketId: ticket.id, assignmentId: assignment.id };
  }
  async gateway(id, input, options) {
    const runtime = this.workspaceProtocol && this.workspaceRuntime;
    const capture = runtime?.recordWorkspaceOrigin && input?.operation === 'submit' &&
      input.input?.operation === 'new' && input.origin?.source === 'user';
    const config = capture && this.ready(id).config;
    if (capture) input = runtime.captureWorkspaceOrder(config, input);
    const result = await this.conversationCall(id, 'gateway', input, options);
    if (capture && result?.commandId && ['queued', 'replayed'].includes(result.status))
      await runtime.recordWorkspaceOrigin(config, 'jarvis:' + result.commandId, undefined, this.#orgTree());
    return result;
  }
  stopChat(id, input, options) { return this.conversationCall(id, 'stopChat', input, options); }
  #observing = new WeakMap();
  #stateReads = new WeakMap();
  // A newly closed admission gate needs observations taken after that gate.
  // In-flight callers keep their own cache and cannot evict the new reads.
  invalidateStateReads() {
    this.#stoppedQueries = new WeakMap();
    this.#observing = new WeakMap();
    this.#stateReads = new WeakMap();
  }
  // Share only the current generation and deadline. A provider that never
  // settles must not pin a stale promise or prevent the next observation.
  #observeOnce(cache, peer, key, timeoutMs, read) {
    let pending = cache.get(peer);
    if (!pending) cache.set(peer, pending = new Map());
    const previous = pending.get(key);
    if (previous) return previous;
    let timer;
    const operation = read();
    const result = Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Organization state observation timed out')), timeoutMs);
    })]).finally(() => {
      clearTimeout(timer);
      pending.delete(key);
      if (!pending.size) cache.delete(peer);
    });
    pending.set(key, result);
    return result;
  }
  observeHost(item, timeoutMs) {
    return this.#observeOnce(this.#observing, item.peer, timeoutMs, timeoutMs,
      () => this.instanceCapabilityActivity(item, { hostOnly: true }));
  }
  state(id, { readOnly = false, summaryOnly = false, timeoutMs } = {}) {
    try {
      const item = this.ready(id);
      if (typeof readOnly !== 'boolean' || typeof summaryOnly !== 'boolean' || summaryOnly && !readOnly ||
          timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647))
        throw new Error('Invalid state options');
      if (!readOnly && !item.executionHeld) return this.#readState(item, {}, timeoutMs);
      timeoutMs ??= 2500;
      const input = { readOnly: true, ...(summaryOnly && { summaryOnly }) };
      return this.#observeOnce(this.#stateReads, item.peer, summaryOnly + ':' + timeoutMs, timeoutMs,
        () => this.#readState(item, input, timeoutMs));
    } catch (error) { return Promise.reject(error); }
  }
  async #readState(item, input, timeoutMs) {
    const { peer, generation } = item;
    // Both transports own their request deadlines and release their pending
    // entries on timeout. The outer deadline also bounds host-only observers.
    const wire = item.native?.wire ?? item.verification?.wire;
    const request = wire ? wire.call('state', input, undefined, timeoutMs) : peer.call('state', input, timeoutMs);
    const [result, host] = await Promise.all([request, input.readOnly && !item.executionHeld ? this.observeHost(item, timeoutMs) : undefined]);
    if (item.peer !== peer || item.generation !== generation || item.phase !== 'running') throw new Error('Instance generation changed');
    if (host) {
      if (host.error) throw new Error(host.error);
      return { ...result, activity: { ...result.activity, work: [...(result.activity?.work ?? []), ...host.work] } };
    }
    return result;
  }
  management(id, request, { inspection = true, revision = this.configurationRevision, purpose = 'settings', signal, guard } = {}) {
    if (this.executionHeld) return Promise.reject(new Error('Execution is paused during startup verification'));
    if (this.closing || this.reconfiguring) return Promise.reject(new Error('Runtime configuration is changing or closing'));
    const item = this.instance(id);
    const read = request?.method === 'GET' && request.path === 'settings' && request.body === undefined;
    const inspect = read && inspection && request.inspection !== false &&
      (item.phase !== 'stopped' || this.participantAllowsInspection(item));
    // A shared read must never inherit another caller's cancellation or version.
    const share = read && !signal && !guard;
    const pending = share && this.settingsReads.get(item);
    // Joining only the current queue tail prevents a later read from crossing a
    // write or lifecycle operation, even when the configuration has not changed.
    if (pending && pending.operation === item.operation && pending.revision === revision && pending.config === item.config &&
        pending.purpose === purpose && pending.inspect === inspect) return pending.result.then(value => structuredClone(value));
    const result = this.exclusive(item, async () => {
      signal?.throwIfAborted();
      guard?.();
      let value;
      if (item.phase !== 'running') {
        value = await this.manageStopped(item, request, { inspection: inspect, revision, purpose, signal, guard });
      } else {
        const { peer, native, generation } = item;
        value = await (native ? native.wire.call('management', request, signal) : peer.call('management', request, undefined, signal));
        if (item.peer !== peer || item.generation !== generation || item.phase !== 'running') throw new Error('Instance changed while managing configuration');
      }
      await this.#syncGithubSettings(item, request, value);
      return value;
    }, { kind: 'management', queue: true });
    if (!share) return result;
    const current = { operation: item.operation, result, config: item.config, revision, purpose, inspect };
    this.settingsReads.set(item, current);
    return result.finally(() => { if (this.settingsReads.get(item) === current) this.settingsReads.delete(item); });
  }
  participantAllowsInspection(item) {
    const id = item.config.instanceId, participant = this.lifecycleParticipants.get(id);
    if (!participant) return true;
    try {
      let reliable = true;
      const state = participant.instanceState(() => { reliable = false; });
      if (reliable && state?.instanceId === id && state.runtimeId === this.lifecycleOwnerId &&
          state.generation === item.generation && state.phase === 'stopped' && state.cleanupPending === false) return true;
    } catch { /* An unverified daily participant cannot certify a clean stop. */ }
    this.stoppedSettingsCache.delete(id);
    return false;
  }
  stoppedSettingsSignature(item) {
    const { instanceId: id, stateDir, workspace } = item.config;
    if (this.closing || this.reconfiguring || this.instances.get(id) !== item || item.phase !== 'stopped' || item.error || item.managementError ||
        item.child || item.peer || item.bridge || item.native || item.cleanupPending || item.management?.connectionPending ||
        item.management && (item.management.ended || item.management.phase !== 'ready') ||
        this.capabilityHolds.has(id) || this.capabilityTransitions.has(id) || this.topologyTransitions.has(id) ||
        !this.participantAllowsInspection(item)) return null;
    try {
      if (relative(stateDir, realpathSync.native(stateDir)) || relative(workspace, realpathSync.native(workspace))) return null;
      const stamp = name => statToken(join(stateDir, name));
      if (stamp('orchestrator.sqlite') === 'missing' || [COPY_SEED_FILE, COPY_SEED_FAILED_FILE, 'original-adoption.json']
        .some(name => stamp(name) !== 'missing')) return null;
      const files = ['process-instance.json', 'child-runtime-intent.json', 'lifecycle-cleanup.json', 'restart-intent.json',
        'dsh-bridge-state.json', ...['orchestrator.sqlite', 'jarvis-gateway.sqlite', 'native-host.sqlite']
          .flatMap(file => [file, file + '-wal', file + '-shm', file + '-journal'])];
      const stamps = files.map(stamp);
      if (this.cleanupIntent(item)?.pending || ['requested', 'restarting', 'failed'].includes(this.restartIntent(item)?.phase)) return null;
      if (existsSync(join(stateDir, 'child-runtime-intent.json'))) {
        const intent = JSON.parse(readFileSync(join(stateDir, 'child-runtime-intent.json'), 'utf8'));
        if (intent?.version !== 1 || intent.instanceId !== id || intent.explicitlyStopped !== Boolean(item.explicitlyStopped)) return null;
      }
      const sig = JSON.stringify([this.configurationRevision, item.config, item.generation, item.stopEpoch, item.explicitlyStopped, stamps]);
      let evidence = this.stoppedSessionEvidence.get(item);
      if (evidence?.sig !== sig) {
        const saved = stoppedSessions(item.config);
        if (!saved || files.some((file, index) => stamp(file) !== stamps[index])) return null;
        evidence = { sig, ...saved };
        if (saved.identitiesMatch) this.stoppedSessionEvidence.set(item, evidence);
      }
      // Only durable evidence can be reused. A live job or inbox can change
      // without touching a single settings file.
      let idle = evidence.identitiesMatch;
      for (const session of evidence.sessions) {
        const agent = this.ctx.agents?.get(session);
        if (agent && (agent.status !== 'idle' || agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length)) idle = false;
        if (this.ctx.get?.('jobs')?.list(session).some(job => ['running', 'stopping'].includes(job.status))) idle = false;
      }
      return idle ? sig : null;
    } catch { return null; }
  }
  inspectStopped(item, { fullSettings = false, signature } = {}) {
    if (item.operation && !signature) return;
    try {
      const before = signature ?? this.stoppedSettingsSignature(item);
      if (!before) return;
      const { stateDir, instanceId, workspace, engine } = item.config;
      const view = readExecutionSummary(stateDir, { deploymentId: instanceId, principalId: 'local-user' },
        { workspace, engine, fullSettings });
      if (view && before === this.stoppedSettingsSignature(item)) return view;
    } catch { /* The management owner handles incomplete or unreadable state. */ }
  }
  async manageStopped(item, request, { inspection = true, revision = this.configurationRevision, purpose = 'settings', signal, guard } = {}) {
    if (item.pendingManagementCleanup?.recoveryId && !this.closing) await this.#retryManagementCleanup(item);
    if (this.closing || item.child || item.bridge || item.native || item.cleanupPending || !['stopped', 'failed'].includes(item.phase)) throw new Error('Instance must be fully stopped for offline management');
    const id = item.config.instanceId;
    const method = String(request?.method ?? 'GET').toUpperCase();
    const isSettingsRead = inspection && request?.inspection !== false && request?.method === 'GET' && request.path === 'settings' && request.body === undefined;
    const isMutating = method !== 'GET' && method !== 'HEAD';
    if (isMutating) {
      this.#stoppedQueries.delete(item);
      this.stoppedSettingsCache.delete(id);
    }
    const before = isSettingsRead && this.stoppedSettingsSignature(item);
    if (isSettingsRead && !before) this.stoppedSettingsCache.delete(id);
    let cache;
    const remember = response => {
      cache.responses.set(purpose, structuredClone(response));
      this.stoppedSettingsCache.set(id, cache);
    };
    if (before) {
      cache = this.stoppedSettingsCache.get(id);
      if (cache?.revision !== revision || cache?.sig !== before) {
        this.stoppedSettingsCache.delete(id);
        cache = { sig: before, revision, responses: new Map() };
      }
      if (cache.responses.has(purpose)) return structuredClone(cache.responses.get(purpose));
      const summary = !item.management && this.inspectStopped(item, { fullSettings: true, signature: before });
      if (summary?.settings) {
        // Match the JSON transport of the original management service.
        const response = { status: 200, body: JSON.parse(JSON.stringify(summary.settings)) };
        remember(response);
        return response;
      }
    }
    const snapshot = await cachedManagementSnapshot(this, item, request, { inspection, revision, purpose, signal, guard });
    if (snapshot) return snapshot;
    signal?.throwIfAborted();
    guard?.();
    const owner = await this.managementOwner(item);
    clearTimeout(owner.idleTimer);
    const pathname = typeof request?.path === 'string' ? request.path.split('?', 1)[0] : undefined;
    const connection = ['github/connection', 'github/connection/cancel'].includes(pathname);
    try {
      // Opening an offline owner can take time even after the queue drains.
      signal?.throwIfAborted();
      guard?.();
      if (connection && isMutating) owner.connectionPending = true;
      const result = await (owner.native ? owner.native.wire.call('management', request, signal) : owner.peer.call('management', request, 240000, signal));
      if (connection && result?.status === 200) {
        owner.connectionPending = ['checking', 'saving'].includes(result.body?.job?.status);
        owner.connectionMisses = 0;
      }
      if (before && result?.status === 200) {
        // A successful owner response does not prove that damaged pointers or
        // metadata were repaired. Recheck them and the pre-read file signature.
        if (this.inspectStopped(item, { signature: before })) remember(result);
        else this.stoppedSettingsCache.delete(id);
      }
      return result;
    } catch (error) {
      if (isSettingsRead) this.stoppedSettingsCache.delete(id);
      throw error;
    } finally {
      if (isMutating) this.stoppedSettingsCache.delete(id);
      this.idleManagement(item, owner);
    }
  }
  // All offline readers share the lifecycle slot. Never lend a retiring generation.
  async managementOwner(item, signal) {
    this.#assertExecutionAllowed();
    if (managementReady(item.management)) return item.management;
    if (item.management) await this.closeManagement(item);
    return this.openManagement(item, signal);
  }
  async openManagement(item, signal) {
    this.#assertExecutionAllowed();
    signal?.throwIfAborted();
    if (item.pendingManagementCleanup) throw capabilityConflict('管理进程清理未确认，请稍后重试：' + item.managementError);
    const adoption = readOriginalAdoption(item.config.stateDir, item.config.instanceId);
    const child = this.#forkOwner(item, 'management-');
    const owner = { child, id: randomUUID(), active: true, ended: false, connectionMisses: 0, phase: 'starting', native: undefined, peer: undefined, metadata: metadata(item.config) };
    item.management = owner;
    owner.exited = new Promise(resolveExit => {
      const end = (code, signal) => {
        if (owner.ended) return;
        owner.ended = true;
        this.#artifacts.revokeManagement(owner);
        owner.peer?.close('Management owner exited');
        if (owner.closing || item.management !== owner) { resolveExit(); return; }
        // A crashed reader may have no future caller. Retire its host even if a
        // revoked lease is still unwinding. Never wait for our own exit below.
        owner.phase = 'failed';
        owner.exitError = new Error(`Management owner exited unexpectedly (${code ?? signal ?? 'unknown'})`);
        void this.closeManagement(item).catch(error => this.#reportManagementFailure(item, error)).finally(resolveExit);
      };
      child.once('disconnect', () => this.#artifacts.revokeManagement(owner));
      child.once('exit', end); child.once('close', end);
      child.once('error', () => { if (!child.pid) end(null, 'spawn-error'); });
    });
    const denied = () => { throw new Error('Management-only instance cannot execute Sessions or delegation'); };
    const peer = owner.peer = new ProcessPeer(child, { 'session.run': denied, 'session.cancel': denied,
      'taskMaterials.stop': input => {
        if (item.management !== owner || !owner.active || owner.ended) throw new Error('Obsolete management stop owner');
        return this.operationStops.change(item.config.instanceId, input, ticket => this.operationPermits.revoke(item, ticket));
      },
      'delegation.send': input => this.delegate(item, item.generation, input, { managementOwner: owner }).catch(delegationRpcFailure),
      'runtime.restart': () => ({ running: false, effect: 'next-start' }) });
    try {
      this.#notifyProcessObservers(item, child, 'management');
      owner.native = this.nativeFactory(item.config, peer, { adoption, managementOnly: true, isCurrent: () => owner.active && !owner.ended });
      this.event(item, 'management-open', { managementPid: child.pid });
      let abort;
      const initialized = await new Promise((resolve, reject) => {
        abort = () => reject(new Error('Artifact management opening cancelled'));
        signal?.addEventListener('abort', abort, { once: true });
        peer.call('initializeManagement', { ...item.config, pullProtocol: this.pullProtocol, operationProtocol: 2, delegationLimits: delegationLimits(this.instances, item.config) }, 240000).then(resolve, reject);
      }).finally(() => signal?.removeEventListener('abort', abort));
      signal?.throwIfAborted();
      if (initialized?.pid !== child.pid || initialized?.instanceId !== item.config.instanceId) throw new Error('Management instance identity mismatch');
      owner.artifactBatch = initialized.artifactBatch;
      owner.pullProtocol = initialized.pullProtocol;
      owner.phase = 'ready'; this.record(); return owner;
    } catch (error) {
      try { if (item.management === owner) await this.closeManagement(item); }
      catch (cleanup) { throw new AggregateError([error, cleanup], `${error.message} (cleanup failed: ${cleanup.message})`); }
      throw error;
    }
  }
  async requireConnectionIdle(item, owner) {
    if (owner.connectionPending && !owner.ended && !await this.managementIdle(item, owner)) {
      this.idleManagement(item, owner);
      throw capabilityConflict('管理进程的连接检查、保存或清理尚未完成，请稍后重试');
    }
  }
  async managementIdle(item, owner, expiring = false) {
    // Most owners have only served reads. A missing connection endpoint on
    // these owners must never renew their lease.
    if (!owner.connectionPending) return true;
    let check;
    try {
      check = await (owner.native
        ? owner.native.wire.call('management', { method: 'GET', path: 'github/connection' }, undefined, 5000)
        : owner.peer.call('management', { method: 'GET', path: 'github/connection' }, 5000));
    } catch { /* A lost response is not proof that a connection job finished. */ }
    if (item.management !== owner || !managementReady(owner) || owner.readers?.size) return false;
    if (check?.status !== 200) {
      // Reconfiguration always needs positive confirmation. For idle expiry,
      // allow transient failures for four checks (one minute by default),
      // then use the owner's graceful shutdown to drain the unobservable job.
      if (!expiring || ++owner.connectionMisses < 4) return false;
      try { this.event(item, 'management-connection-unavailable', { managementPid: owner.child.pid }); }
      catch { /* A diagnostic write cannot extend the expired lease. */ }
      return true;
    }
    owner.connectionMisses = 0;
    owner.connectionPending = ['checking', 'saving'].includes(check.body?.job?.status);
    if (!owner.connectionPending) await this.#syncGithubSettings(item, { method: 'GET', path: 'github/connection' }, check);
    return !owner.connectionPending;
  }
  idleManagement(item, owner) {
    if (this.closing || item.management !== owner || owner.ended || owner.phase !== 'ready' || owner.readers?.size) return;
    clearTimeout(owner.idleTimer);
    owner.idleTimer = setTimeout(() => {
      if (this.closing || item.management !== owner) return;
      if (item.operation || this.reconfiguring) { this.idleManagement(item, owner); return; }
      void this.exclusive(item, async () => {
        if (this.closing || item.management !== owner || owner.ended || owner.phase !== 'ready' || owner.readers?.size) return;
        if (!await this.managementIdle(item, owner, true)) { this.idleManagement(item, owner); return; }
        if (item.management !== owner || owner.readers?.size || this.reconfiguring) { this.idleManagement(item, owner); return; }
        await this.closeManagement(item);
      }, { kind: 'management' }).catch(error => this.#reportManagementFailure(item, error));
    }, this.managementIdleMs);
    owner.idleTimer.unref?.();
  }
  #reportManagementFailure(item, error) {
    item.managementError = error.message;
    try { this.record(); } catch { /* Keep the original failure available in memory. */ }
  }
  async #retryManagementCleanup(item) {
    const pending = item.pendingManagementCleanup;
    if (!pending) return;
    if (pending.owner && !pending.owner.ended) await waitForChildExit(pending.owner, pending.owner.child);
    await pending.native?.close();
    if (item.pendingManagementCleanup !== pending) return;
    item.pendingManagementCleanup = undefined;
    item.managementError = undefined;
    // A concurrent stop owns its own cleanup fence and revokes this recovery ID.
    if (pending.recoveryId && pending.recoveryId === item.recoveryId) {
      item.recoveryId = undefined;
      item.cleanupPending = false;
      item.phase = 'stopped';
      this.record();
    }
  }
  async closeManagement(item) {
    const owner = item.management;
    if (!owner) return this.#retryManagementCleanup(item);
    if (owner.closing) return owner.closing;
    if (!owner.ended && owner.readers?.size) throw capabilityConflict('制品交接尚未排空，请稍后重试');
    // A management owner has no business generation to resume. A rejected
    // session flush must fail the caller, but the failed runtime cannot be reused.
    owner.closing = this.#retireManagement(item, owner);
    return owner.closing;
  }
  async #retireManagement(item, owner) {
    const failures = [], canClose = !owner.ended && owner.phase !== 'failed' && owner.child.connected;
    clearTimeout(owner.idleTimer);
    owner.phase = 'closing';
    // Even a local status-write failure must not strand the child or its journal.
    try { this.record(); } catch (error) { failures.push(error); }
    if (canClose) {
      try { await owner.peer.call('close', {}, 30000); }
      catch (error) { failures.push(error); }
    }
    owner.active = false;
    owner.peer.close();
    if (owner.child.connected) owner.child.disconnect();
    // Start the exit deadline alongside persistence. On a crash the exit
    // handler itself awaits this cleanup, so never join it once it has run.
    const exit = owner.ended ? undefined : waitForChildExit(owner, owner.child, () => {
      failures.push(new Error('Management owner did not exit after disconnect'));
    }).catch(error => { failures.push(error); });
    let retryNative;
    try { await owner.native?.close(); }
    catch (error) {
      failures.push(error);
      retryNative = owner.native;
      try { owner.native.releaseManagementReader?.(); } catch (failure) { failures.push(failure); }
    }
    await exit;
    if (retryNative || !owner.ended) {
      // Never lend a rejected generation again. A replacement must wait for
      // both the original child's exit and the original host's persistence.
      const recoveryId = item.phase === 'stopped' && !item.cleanupPending ? randomUUID() : undefined;
      if (recoveryId) { item.phase = 'failed'; item.recoveryId = recoveryId; }
      item.pendingManagementCleanup = { native: retryNative, owner: owner.ended ? undefined : owner, recoveryId };
      item.cleanupPending = true;
      item.managementError = failures.map(error => error.message).join('; ');
    }
    if (item.management === owner) item.management = undefined;
    const errors = owner.exitError ? [owner.exitError, ...failures] : failures;
    owner.phase = errors.length ? 'failed' : 'closed';
    if (!errors.length) item.managementError = undefined;
    try {
      this.event(item, 'management-close', { managementPid: owner.child.pid,
        ...(errors.length && { error: errors.map(error => error.message).join('; ') }) });
    } catch (error) { failures.push(error); }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('; '));
  }
  async releaseManagement(id) {
    const items = id === undefined ? [...this.instances.values()] : [this.instance(id)];
    for (const item of items) await this.exclusive(item, () => this.closeManagement(item), { kind: 'management', queue: true });
  }
  restartIntent(item) {
    const file = join(item.config.stateDir, 'restart-intent.json');
    if (!existsSync(file)) return undefined;
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value.version !== 1 || value.instanceId !== item.config.instanceId || !['requested', 'restarting', 'failed', 'complete', 'cancelled'].includes(value.phase) ||
      typeof value.configHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.configHash) || value.desiredRunning !== true ||
      ['requested', 'restarting'].includes(value.phase) && value.configHash !== nativeHash(item.config)) throw new Error('Invalid organization restart intent');
    return value;
  }
  cleanupIntent(item) {
    const file = join(item.config.stateDir, 'lifecycle-cleanup.json');
    if (!existsSync(file)) return undefined;
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value.version !== 1 || value.instanceId !== item.config.instanceId || typeof value.pending !== 'boolean'
      || value.preserveDepartmentWaits !== undefined && typeof value.preserveDepartmentWaits !== 'boolean'
      || value.suspendInFlight !== undefined && typeof value.suspendInFlight !== 'boolean') throw new Error('Invalid organization cleanup intent');
    return value;
  }
  saveCleanupIntent(item, pending, { preserveDepartmentWaits = false, suspendInFlight = false } = {}) {
    const file = join(item.config.stateDir, 'lifecycle-cleanup.json'), temporary = `${file}.${randomUUID()}.tmp`, fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify({ version: 1, instanceId: item.config.instanceId, generation: item.generation, pending, operationId: randomUUID(),
      ...(preserveDepartmentWaits ? { preserveDepartmentWaits: true } : {}),
      ...(suspendInFlight ? { suspendInFlight: true } : {}), at: new Date().toISOString() })); fsyncSync(fd); }
    finally { closeSync(fd); }
    replaceAtomic(temporary, file);
  }
  async drainStoredDelegations(item, { preserveDepartmentWaits = false, suspendInFlight = false } = {}) {
    const intent = this.cleanupIntent(item);
    if (!intent?.pending) return;
    // An explicit stop can supersede a restart while its business peer is
    // closing. Honor the newer drain obligation, including after a host crash.
    if (intent.suspendInFlight !== true) {
      suspendInFlight = false;
      preserveDepartmentWaits = intent.preserveDepartmentWaits === true;
    }
    if (!suspendInFlight && existsSync(join(item.config.stateDir, 'orchestrator.sqlite'))) {
      const owner = await this.managementOwner(item);
      try { await owner.peer.call('lifecycle.drain', preserveDepartmentWaits ? { preserveDepartmentWaits: true } : {}, 30000); }
      finally { await this.closeManagement(item); }
    }
    if (this.cleanupIntent(item)?.operationId === intent.operationId) this.saveCleanupIntent(item, false);
  }
  #finishPriorCleanup(item) {
    const intent = this.cleanupIntent(item);
    return this.stopInstance(item, {
      preserveDepartmentWaits: intent?.preserveDepartmentWaits === true,
      suspendInFlight: intent?.suspendInFlight === true,
    });
  }
  retryPendingCleanup(id, recoveryId) {
    const item = this.instance(id), stopEpoch = item.stopEpoch;
    const stale = () => recoveryId !== undefined && (item.recoveryId !== recoveryId || !this.#canRetryRecovery(item));
    if (stale()) return false;
    if (!item.cleanupPending) return true;
    if (this.closing || this.reconfiguring) throw new Error('Runtime configuration is changing or closing');
    this.capabilityLifecycle(item);
    this.stoppedSettingsCache.delete(id);
    return this.exclusive(item, async () => {
      // Management calls may have preceded this operation. Consume the exact
      // failure under the lifecycle lock before any owner is asked to drain.
      if (stale()) return false;
      if (this.closing || item.stopEpoch !== stopEpoch) throw new Error('Instance start was superseded by a stop');
      if (!item.cleanupPending) return true;
      if (!this.#canRetryRecovery(item)) throw new Error('Pending cleanup cannot be retried by starting this instance');
      item.recoveryId = undefined;
      await this.#finishPriorCleanup(item);
      if (item.cleanupPending || this.closing || item.stopEpoch !== stopEpoch) throw new Error('Instance cleanup still pending or superseded');
      return true;
    });
  }
  async recoverCleanup() {
    for (const item of this.stopOrder()) {
      if (this.closing) return;
      if (!item.cleanupPending) continue;
      try { await this.exclusive(item, () => this.#finishPriorCleanup(item)); }
      catch (error) { item.error = `Pending cleanup could not recover: ${error.message}`; this.record(); }
    }
  }
  stopOrder() {
    const ordered = [], visited = new Set();
    const visit = item => {
      if (visited.has(item)) return;
      visited.add(item);
      for (const parent of item.config.allowedParents) visit(this.instance(parent));
      ordered.push(item);
    };
    for (const item of this.instances.values()) visit(item);
    return ordered;
  }
  saveRestart(item, value) {
    const file = join(item.config.stateDir, 'restart-intent.json'), temporary = `${file}.${randomUUID()}.tmp`, fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
    replaceAtomic(temporary, file);
  }
  requestRestart(item, generation) {
    if (this.closing || item.generation !== generation || item.phase !== 'running') throw new Error('Restart request belongs to an inactive instance');
    this.capabilityLifecycle(item);
    const previous = this.restartIntent(item);
    if (previous && ['requested', 'restarting'].includes(previous.phase)) return { requested: true, id: previous.id };
    const intent = { version: 1, id: randomUUID(), instanceId: item.config.instanceId, generation, desiredRunning: true,
      configHash: nativeHash(item.config), phase: 'requested', at: new Date().toISOString() };
    this.saveRestart(item, intent);
    const timer = item.restartTimer = setTimeout(() => {
      if (this.closing || item.generation !== generation || item.phase !== 'running') return;
      void Promise.resolve().then(async () => {
        // The original restart HTTP/management response must finish on its
        // current owner before that same owner is fenced and replaced.
        if (item.operation) await item.operation.catch(() => {});
        if (this.closing || item.generation !== generation || item.phase !== 'running') return;
        const current = this.restartIntent(item);
        if (!current || current.id !== intent.id || current.phase !== 'requested') return;
        this.saveRestart(item, { ...intent, phase: 'restarting' });
        return this.restart(item.config.instanceId);
      }).catch(error => {
        item.error = error.message;
        try {
          const current = this.restartIntent(item);
          if (current?.id === intent.id && ['requested', 'restarting'].includes(current.phase)) this.saveRestart(item, { ...intent, phase: 'failed', error: error.message });
          this.record();
        }
        catch (failure) { item.error = `Restart recovery record failed: ${failure.message}; ${error.message}`; }
      });
    }, 0); timer.unref?.();
    return { requested: true, id: intent.id };
  }
  completeRestart(item) {
    const intent = this.restartIntent(item);
    if (intent && ['requested', 'restarting', 'failed'].includes(intent.phase) && intent.configHash === nativeHash(item.config)) this.saveRestart(item, { ...intent, phase: 'complete', completedAt: new Date().toISOString() });
  }
  cancelRestart(item) {
    clearTimeout(item.restartTimer); item.restartTimer = undefined;
    const intent = this.restartIntent(item);
    if (intent && ['requested', 'restarting'].includes(intent.phase)) this.saveRestart(item, { ...intent, phase: 'cancelled', cancelledAt: new Date().toISOString() });
  }
  async recoverRestarts() {
    for (const item of this.instances.values()) {
      if (this.closing) return;
      try {
        const intent = this.restartIntent(item);
        if (!intent || !['requested', 'restarting'].includes(intent.phase)) continue;
        if (item.explicitlyStopped || !this.canRecoverInstance(item.config.instanceId)) continue;
        this.saveRestart(item, { ...intent, phase: 'restarting' });
        await this.restart(item.config.instanceId, { capabilityOperationId: this.capabilityHolds.get(item.config.instanceId)?.operationId });
      } catch (error) { item.error = `Pending restart could not recover: ${error.message}`; this.record(); }
    }
  }
  stop(id, { capabilityOperationId } = {}) {
    this.#assertExecutionAllowed();
    if (this.reconfiguring) throw new Error('Runtime configuration is changing');
    this.stoppedSettingsCache.delete(id);
    const item = this.instance(id); this.capabilityLifecycle(item, capabilityOperationId);
    this.saveChildIntent(item, true);
    item.sleepReason = undefined; item.sleepAt = undefined;
    clearTimeout(item.businessIdleTimer); item.businessIdleTimer = undefined;
    this.cancelRestart(item); item.stopEpoch++;
    if (item.child || item.phase === 'running' || item.phase === 'starting' || item.cleanupPending || existsSync(join(item.config.stateDir, 'orchestrator.sqlite'))) {
      this.saveCleanupIntent(item, true, { preserveDepartmentWaits: false, suspendInFlight: false });
    }
    this.beginStop(item, 'Organization runtime stopped');
    return this.exclusive(item, () => this.stopInstance(item, { preserveDepartmentWaits: false, suspendInFlight: false }), { queue: true });
  }
  // Startup itself must revoke old permits before it may create the business peer.
  // Gather simultaneous hops by original owner and use only its existing private revocation RPC.
  async #revokeOfflineDraft(item, request, stopping) {
    const { instanceId, stateDir } = item.config, generation = item.generation;
    let drain = this.#draftDrains.get(item);
    if (!drain) {
      drain = { requests: new Map(), locked: false };
      this.#draftDrains.set(item, drain);
      const run = async () => {
        const check = owner => {
          if (this.instances.get(instanceId) !== item || item.generation !== generation || item.config.stateDir !== stateDir ||
              item.peer || item.child || item.bridge || item.native || item.management !== owner ||
              owner && (owner.phase !== 'ready' || owner.ended || owner.closing || !owner.active))
            throw new Error('草稿撤销期间原连接所属部门已变化。');
        };
        if (item.management && !managementReady(item.management)) await this.closeManagement(item);
        const existing = item.management, file = join(stateDir, 'orchestrator.sqlite');
        check(existing);
        if (!statSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file)
          throw new Error('无法核实原草稿连接所属部门的数据。');
        const owner = existing ?? await this.openManagement(item);
        try {
          const results = new Map();
          for (const [token, input] of drain.requests) {
            check(owner);
            results.set(token, await owner.peer.call('githubDraft.revokeV2', input, 15000));
            check(owner);
          }
          return results;
        } finally {
          if (!existing && item.management === owner) await this.closeManagement(item);
        }
      };
      drain.work = Promise.resolve().then(() => {
        // A stop/start already owns its own lifecycle slot. Waiting behind that slot would deadlock.
        if (drain.locked) return run();
        if (item.operation || this.reconfiguring) throw capabilityConflict('原草稿连接正在变更，撤销待重试。');
        return this.exclusive(item, run, { kind: 'management' });
      }).finally(() => this.#draftDrains.delete(item));
    }
    drain.locked ||= stopping === item;
    drain.requests.set(request.token, request);
    return (await drain.work).get(request.token);
  }
  async stopInstance(item, { preserveDepartmentWaits = false, suspendInFlight = false } = {}) {
    this.#stoppedQueries.delete(item);
    clearTimeout(item.businessIdleTimer); item.businessIdleTimer = undefined;
    if (item.phase !== 'stopping') this.beginStop(item, 'Organization runtime stopped');
    const failures = [];
    const attempt = async operation => { try { await operation(); return true; } catch (error) { failures.push(error); return false; } };
    const child = item.child;
    const bridge = item.bridge;
    await Promise.all([
      attempt(() => this.#githubSubscriptions(item, false)),
      attempt(() => this.githubDrafts.revoke(item, undefined,
        (owner, request) => this.#revokeOfflineDraft(owner, request, item))),
      attempt(() => item.nativeStopping),
    ]);
    item.nativeStopping = undefined;
    // Start every owner's cancellation before awaiting any individual drain.
    const suspension = attempt(() => item.participantSuspension?.promise);
    const previousOwner = item.stoppingManagement;
    item.stoppingManagement = undefined;
    const management = attempt(async () => {
      await this.#artifacts.drainOwner(item);
      if (previousOwner && previousOwner !== item.management) {
        // Report the joined failure once. Still retire any successor in this slot.
        const closed = await attempt(() => previousOwner.closing);
        if (!closed && !item.management) return;
      }
      await this.closeManagement(item);
    });
    const bridgeClosed = attempt(() => bridge?.close()).then(closed => { if (closed && item.bridge === bridge) item.bridge = null; });
    if (child) {
      this.event(item, 'stop');
      // The business owner first stops or suspends its exact durable child bindings while
      // its native ports and IPC still exist. A failed acknowledgement is retryable.
      const closeArgs = {
        ...(preserveDepartmentWaits ? { preserveDepartmentWaits: true } : {}),
        ...(suspendInFlight ? { suspendInFlight: true } : {}),
      };
      const closing = attempt(() => item.peer.call('close', closeArgs, 30000));
      const [closed] = await Promise.all([closing, suspension, management, bridgeClosed]);
      if (closed) {
        const native = item.native;
        if (await attempt(() => native?.close())) item.native = null;
        item.peer?.close();
        if (child.connected) child.disconnect();
      }
      if (closed || !child.connected || child.exitCode !== null) await attempt(() => waitForChildExit(item, child));
    } else await Promise.all([suspension, management, bridgeClosed]);
    if (!item.child) {
      if (item.bridge && await attempt(() => item.bridge.close())) item.bridge = null;
      if (item.native && await attempt(() => item.native.close())) item.native = null;
      await attempt(() => this.workspaceAllocator?.releaseInstance?.(item.config.instanceId));
      if (!item.pendingManagementCleanup) await attempt(() => this.drainStoredDelegations(item, { preserveDepartmentWaits, suspendInFlight }));
    }
    if (failures.length || item.child || item.bridge || item.native || item.management || item.pendingManagementCleanup) {
      item.phase = 'failed'; item.cleanupPending = true;
      item.recoveryId = randomUUID();
      item.error = `Instance cleanup pending: ${failures.map(error => error.message).join('; ') || 'An owner remains active'}`;
      this.finishStartup(item, 'failed');
      this.record(); throw new Error(item.error);
    }
    item.cleanupPending = this.cleanupIntent(item)?.pending === true;
    item.phase = item.cleanupPending ? 'stopping' : 'stopped'; item.error = undefined; item.managementError = undefined;
    this.finishStartup(item, 'cancelled');
    this.record();
  }
  restart(id, { capabilityOperationId, manual = false, guard } = {}) {
    this.#assertExecutionAllowed();
    if (this.reconfiguring) throw new Error('Runtime configuration is changing');
    this.stoppedSettingsCache.delete(id);
    const item = this.instance(id);
    this.capabilityLifecycle(item, capabilityOperationId);
    const stopEpoch = item.stopEpoch;
    this.saveCleanupIntent(item, true, { preserveDepartmentWaits: true, suspendInFlight: true });
    if (!item.operation || item.operationKind === 'management') this.beginStop(item, 'Organization runtime restarting');
    return this.exclusive(item, async () => {
      if (manual && item.explicitlyStopped && item.stopEpoch === stopEpoch) item.manualStartEpoch = stopEpoch;
      await this.stopInstance(item, { preserveDepartmentWaits: true, suspendInFlight: true });
      return this.startInstance(item, stopEpoch, guard, manual);
    });
  }
  async close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    if (this.executionHeld) {
      // The verification child holds only read connections. Normal stop would
      // start management owners to settle old work and modify their journals.
      this.closePromise = (async () => {
        const root = this.instances.get('root');
        root?.verification?.interrupt();
        if (root?.operation) await root.operation.catch(() => {});
        if (root?.verification) {
          await this.#closeVerification(root);
          root.phase = 'stopped';
          this.record();
        }
        this.launchLock?.close(); this.launchLock = undefined;
        this.releaseLock?.(); this.releaseLock = null;
      })().catch(error => { this.closePromise = undefined; throw error; });
      return this.closePromise;
    }
    for (const item of this.instances.values()) {
      clearTimeout(item.businessIdleTimer); item.businessIdleTimer = undefined;
      this.beginStop(item, 'Runtime manager closing');
    }
    this.closePromise = (async () => {
      await Promise.resolve(this.reconfiguration).catch(() => {});
      const errors = [];
      // Host shutdown suspends running instances non-destructively unless an explicit
      // manual stop was already pending durable drain acknowledgement.
      for (const item of this.stopOrder()) {
        if (item.operation) await item.operation.catch(() => {});
        const intent = this.cleanupIntent(item);
        const explicitCancel = intent?.pending === true && intent?.suspendInFlight !== true;
        try {
          await this.stopInstance(item, {
            preserveDepartmentWaits: !explicitCancel,
            suspendInFlight: !explicitCancel,
          });
        } catch (error) { errors.push(error); }
      }
      try {
        await this.workspaceAllocator?.close?.();
        if (!this.workspaceAllocator?.close) this.workspaceRuntime?.warmSlotPool?.close();
      } catch (error) { errors.push(error); }
      for (const [orgId, service] of this.#repoServices) {
        try { await (await service).close(); this.#repoServices.delete(orgId); }
        catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('; '));
      this.launchLock?.close(); this.launchLock = undefined;
      this.releaseLock?.(); this.releaseLock = null;
    })().catch(error => { this.closePromise = undefined; throw error; });
    return this.closePromise;
  }
}

function childEnvironment() {
  // Provider keys and host auth tokens are not inherited by business processes.
  // HOME is required for configured CLI accounts on macOS/Linux. Without it,
  // `gh` cannot locate the operator's authenticated hosts.yml/keyring and every
  // child department reports `gh auth login` despite having GitHub enabled.
  const allowed = ['SystemRoot', 'WINDIR', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'LANG', 'LC_ALL', 'TZ'];
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.some(name => name.toLowerCase() === key.toLowerCase())));
}
