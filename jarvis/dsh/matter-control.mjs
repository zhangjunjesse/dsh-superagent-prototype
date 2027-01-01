import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, posix, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { commandId, key, latestAssignment, ticketStage } from '../../lib/jarvis-gateway.js';
import { UserError } from '../config.mjs';
import { releaseCandidate } from '../store.mjs';
import {
  sameWorkerEntry, structuredConversion, workerFileTarget, workerParentState, workerShellTarget,
} from '../process-runtime/worker-execution.mjs';
import { signReuseProof, verifyHostAttestedConstraints } from '../workspace-hub/material-grant-store.mjs';
import { ensureWorkMatterLinks } from './work-matter-ledger.mjs';
import { describeRemoteObservation } from '../workspace-hub/host-repo-broker.mjs';
import {
  PROJECTS_MATTERS_SETTING_ID as setting, LIMITS, MILESTONES, isWorkRef, getMatterById, mutateMatter,
  matterRequirements, executeProjectTool, projectWriteToolName, reworkRequest, requirementReceiptFor, clearStandaloneRelease,
  requiresRemoteBranchWrite,
} from '../projects-matters.mjs';

const matterControlActions = new Set(['pause', 'resume', 'cancel', 'complete', 'reopen', 'review', 'answer']);
const terminal = new Set(['done', 'cancelled']);
const ended = new Set(['completed', 'closed', 'merged', 'dropped', 'stopped', 'rejected', 'cancelled']);
const hosts = new WeakMap();
const hostFor = runtime => {
  if (!hosts.has(runtime)) hosts.set(runtime, { ghosts: [], running: new Map() });
  return hosts.get(runtime);
};
const conflict = (message = '事项已变化，请刷新后重新确认。') => { throw new UserError(message, 409); };
const notReady = () => { throw new UserError('暂时无法核实任务状态，请检查团队是否正在运行。', 503); };
const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const requestPattern = /^[\w:-]{8,160}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const query = (store, requestId) => store.db.prepare('SELECT * FROM work_control_outbox WHERE request_id=?').get(requestId);
const readable = runtime => !runtime.executionHeld && !runtime.closing && !!runtime.store?.db?.isOpen;
function writable(runtime, checkAccess) {
  if (!readable(runtime) || hostFor(runtime).closed) notReady();
  runtime.assertWriteAllowed?.();
  if (runtime.isDraining?.() || runtime.isPreflighting?.()) conflict('系统正在准备升级，请稍后再试。');
  const origin = checkAccess?.();
  if (origin && (origin.source !== 'user' || !origin.userMessageId || origin.autonomy))
    throw new UserError('只有你能在当前对话中操作事项。', 403);
  return origin;
}
function currentBinding(store) {
  const binding = store.sessionBinding();
  if (binding?.status !== 'ready') conflict('对话正在切换，请稍后再试。');
  return { conversationId: binding.conversationId, generation: binding.generation, sessionId: binding.dshSessionId };
}
function assertSession(store, command) {
  if (!isDeepStrictEqual(currentBinding(store), command.binding)) conflict('对话已切换，请重新确认。');
}
function assertPermission(runtime) {
  if (!runtime.allowed?.('jarvis_work_query') || !runtime.allowed('jarvis_work_submit'))
    throw new UserError('请先允许查询和交办任务。', 403);
}
function verifyOrigin(store, origin, binding) {
  if (!origin) return;
  const turn = store.turn(origin.userMessageId);
  if (turn?.source !== 'user' || turn.user !== origin.text || turn.status !== 'streaming' ||
      turn.generation !== binding.generation || turn.dshSessionId !== binding.sessionId ||
      turn.conversationId !== binding.conversationId || origin.conversationId !== binding.conversationId)
    throw new UserError('请在原对话中重新确认这次操作。', 403);
  return turn;
}

// Run the existing domain validation and transitions on an isolated revision.
// No SQLite transaction is held over an await. Only commit the complete change
// after the owner has confirmed the corresponding action.
function draftOf(store) {
  const original = store.setting(setting);
  let row = structuredClone(original);
  const draft = {
    db: store.db, atomic: fn => store.atomic(fn), turn: id => store.turn(id), turns: () => [],
    sessionBinding: () => store.sessionBinding(),
    setting: id => id === setting ? structuredClone(row) : store.setting(id),
    save(id, revision, value) {
      if (id !== setting || revision !== row.revision) conflict();
      row = { revision: revision + 1, value };
      return structuredClone(row);
    },
  };
  return { draft, revision: original.revision, get value() { return row.value; } };
}
function checkRevision(store, revision) {
  if (!Number.isSafeInteger(revision) || revision !== store.setting(setting).revision) conflict();
}
function savePlan(store, revision, value) {
  // Capturing an in-flight user's end authorization does not advance revision.
  const { turnEndScopes } = store.setting(setting).value;
  if (turnEndScopes) value.turnEndScopes = turnEndScopes;
  return store.save(setting, revision, value);
}

// A split creates independent delivery scopes. No implicit release or other
// external permission is created by naming a milestone.
export async function splitSiblingMatters(runtime, input, { checkAccess } = {}) {
  const { store } = runtime;
  const origin = writable(runtime, checkAccess);
  const binding = currentBinding(store);
  verifyOrigin(store, origin, binding);
  const { projectId, matterId, revision, milestones, requestId } = input;
  if (typeof requestId !== 'string' || !requestPattern.test(requestId) ||
      Object.keys(input).some(key => !['projectId','matterId','milestones','revision','requestId'].includes(key)) ||
      !Array.isArray(milestones) || milestones.length < 2 ||
      milestones.length > LIMITS.maxBatchIds || new Set(milestones.map(item => item?.targetMilestone)).size !== milestones.length ||
      milestones.some(item => !MILESTONES.includes(item?.targetMilestone) || Object.keys(item).some(key =>
        !['title', 'scope', 'targetMilestone', 'acceptanceCriteria'].includes(key))))
    throw new UserError('请分别写清每项要交付的成果和目标阶段。');
  const evidence = { input, binding, turnId: origin?.userMessageId ?? null };
  const previous = query(store, requestId);
  if (previous) {
    if (previous.action !== 'split' || !isDeepStrictEqual(JSON.parse(previous.payload), evidence)) conflict();
    return JSON.parse(previous.result);
  }
  checkRevision(store, revision);
  const { draft } = draftOf(store);
  const project = draft.setting(setting).value.projects.find(row => row.id === projectId);
  const source = matterId ? getMatterById(store, matterId)?.matter : null;
  if (project?.mode !== 'sj' || matterId && (!source || source.projectId !== projectId ||
      source.conversationId && source.conversationId !== binding.conversationId)) conflict('请先选中同一个协作项目。');
  const matterIds = [];
  for (const milestone of milestones) {
    const id = 'm-' + randomUUID();
    await mutateMatter(draft, { revision: draft.setting(setting).revision, action: 'create', id, projectId,
      scope: source?.scope, acceptanceCriteria: source?.acceptanceCriteria, depIds: source?.depIds,
      ...milestone, involvement: 'deep' });
    matterIds.push(id);
  }
  const current = writable(runtime, checkAccess);
  if (current?.userMessageId !== origin?.userMessageId) conflict('对话已切换，请重新确认。');
  verifyOrigin(store, current, binding);
  return store.atomic(() => {
    assertSession(store, evidence);
    checkRevision(store, revision);
    store.enqueueMatterControl({ requestId, matterId: matterId || matterIds[0], action: 'split', payload: evidence });
    const saved = savePlan(store, revision, draft.setting(setting).value);
    if (source) for (const id of matterIds) store.inheritConstraints(source.id, id);
    const result = { matterIds, revision: saved.revision };
    store.db.prepare("UPDATE work_control_outbox SET state='done', result=? WHERE request_id=?").run(JSON.stringify(result), requestId);
    if (origin) store.recordSiblingConstraints(requestId);
    return result;
  });
}

export async function restoreMatterHistory(runtime) {
  writable(runtime);
  installMaterialSources(runtime);
  const report = await rebuildMatterDecisions(runtime);
  await recoverMatterControls(runtime);
  return report;
}
export function rebuildMatterDecisions(runtime) {
  const system = hostFor(runtime).system ?? runtime.getSystem?.();
  const sources = [...(system?.manager?.instances?.values() ?? [])].map(item => item.config);
  return runtime.store.rebuildMatterDecisions(sources);
}

const executing = new Set(['running', 'working', 'executing']);
const parked = new Set(['parked', 'suspended', 'paused', 'held']);
const onHold = row => row && (row.suspended === true || row.parked === true || row.paused === true ||
  row.suspendedAt != null || row.parkedAt != null || row.pausedAt != null ||
  [row.state, row.status, row.stage, row.action].some(value => parked.has(value)));

function activeAfterPause(runtime, item, matterId) {
  const { execution, assignment, stage } = item;
  if (![item.status, execution?.status, execution?.state].some(state => executing.has(state))) return false;
  if ([item, execution, execution?.assignment ?? assignment, stage].some(onHold)) return false;
  // Suspended DSH workers retain a running assignment in the ticket snapshot.
  // Only suppress it when the exact assignment is fenced and its owner is idle.
  const manager = hostFor(runtime).system?.manager;
  const instanceId = execution?.instanceId ?? item.owner?.instanceId;
  const ticketId = execution?.ticketId ?? item.ticketId;
  const assignmentId = execution?.assignmentId ?? assignment?.id;
  if (instanceId && ticketId && assignmentId && manager?.launchLock?.revisions &&
      manager.launchLock.revisions({ instanceId, ticketId }).notPausedOrStopped === false) {
    const bindings = manager.instances?.get(instanceId)?.native?.bindings;
    if (bindings) {
      const workers = [...bindings.values()].filter(row => row.role === 'worker' && !row.parent &&
        row.policy?.ticketId === ticketId && row.assignmentId === assignmentId);
      if (workers.length) return workers.some(row => row.agent?.status !== 'idle');
      const paused = pausedCommand(runtime.store, matterId, item.workRef);
      if (paused?.fences?.some(fence => fence.instanceId === instanceId && fence.ticketId === ticketId &&
          fence.assignmentId === assignmentId)) return false;
    }
  }
  return true;
}

function ghostQuestionState(item) {
  const pendingQuestion = item.pendingQuestion || item.question;
  const unanswered = pendingQuestion && !pendingQuestion.answeredBy && pendingQuestion.answered !== true &&
    pendingQuestion.active !== false && !pendingQuestion.answeredAt && !onHold(pendingQuestion) &&
    !['answered', 'resolved', 'closed', 'cancelled', 'inactive'].includes(pendingQuestion.status);
  const waitingHuman = pendingQuestion ? unanswered : item.waitingHuman || item.unanswered ||
    ['waitingHuman', 'waiting_user'].includes(item.status) ||
    item.stage?.stage === 'person' && ['answer', 'review'].includes(item.stage.action);
  return { pendingQuestion, waitingHuman };
}

// TaskVisibility uses read-only SQLite snapshots, including the offline owners.
// Scanning never asks the gateway to mint a target token or wake a department.
function ghostWorks(runtime, tasks, binding) {
  const found = new Map();
  const matters = runtime.store.setting(setting).value.matters;
  const byId = new Map(matters.map(matter => [matter.id, matter]));
  const owners = new Map();
  const changing = new Set(runtime.store.db.prepare(`SELECT json_extract(payload,'$.workRef') AS workRef
    FROM work_control_outbox WHERE action IN ('pause','resume') AND state IN ('pending','waiting')`)
    .all().map(row => row.workRef));
  for (const matter of matters) {
    if (matter.conversationId && matter.conversationId !== binding.conversationId) continue;
    for (const ref of matter.workRefs ?? []) {
      if (!owners.has(ref)) owners.set(ref, []);
      owners.get(ref).push(matter);
    }
  }
  let cursor = 0;
  do {
    const page = tasks.list({ conversationId: binding.conversationId, limit: '20', cursor: String(cursor) });
    for (const item of page.items) {
      if (!isWorkRef(item.workRef) || item.conversationId !== binding.conversationId || ended.has(item.status)) continue;
      const { waitingHuman, pendingQuestion } = ghostQuestionState(item);
      const durable = runtime.store.mattersForWork(item.workRef, binding.conversationId);
      const linked = [...new Set([...(owners.get(item.workRef) ?? []), ...durable.map(id => byId.get(id)).filter(Boolean)])];
      if (linked.some(matter => !terminal.has(matter.status) && matter.status !== 'paused')) continue;
      const paused = linked.find(matter => matter.status === 'paused');
      if (paused && changing.has(item.workRef)) continue;
      // Only ticket-backed open works can be answered/stopped; ticketless Router issues have no targetToken.
      const hasTicket = item.ticketId !== null;
      const blocked = ['blocked', 'failed'].includes(item.status) && hasTicket;
      if (!waitingHuman && !(paused ? activeAfterPause(runtime, item, paused.id)
          : (hasTicket && (executing.has(item.status) || ['queued', 'routing'].includes(item.status))) || blocked)) continue;
      for (const matter of linked.length ? linked : [null]) {
        if (paused && matter.status !== 'paused') continue;
        const matterId = matter?.id ?? 'unlinked';
        found.set(matterId + '/' + item.workRef, {
          matterId, workRef: item.workRef, title: matter?.title || item.title, department: item.execution?.name || item.owner?.name,
          reason: paused ? (waitingHuman ? '事项已暂停，团队仍在等你回答' : '事项已暂停，团队仍在处理')
            : waitingHuman ? '团队还在等你回答'
              : blocked ? (linked.length ? '事项已结束，旧任务仍未关闭' : '这项任务仍未关闭')
                : linked.length ? '事项已结束，团队仍在处理' : '这项工作没有关联的事项',
          ...(waitingHuman && { pendingQuestion: pendingQuestion?.text || item.statusLabel || '等待回答', questionId: pendingQuestion?.id }),
        });
      }
    }
    if (page.nextCursor == null) break;
    if (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= cursor) notReady();
    cursor = page.nextCursor;
  } while (true);
  return [...found.values()];
}

export async function scanGhostMatterWorks(runtime, tasks = hostFor(runtime).tasks) {
  if (!readable(runtime) || !tasks?.list) return [];
  const binding = currentBinding(runtime.store);
  const ghosts = ghostWorks(runtime, tasks, binding);
  Object.assign(hostFor(runtime), { tasks, ghosts, binding });
  return ghosts;
}

// A Follow may use a numeric primary thread or a repository-qualified PR.
// Do not match on the number alone: two repositories can both have PR #5.
function followedMergeSet(ticket, versions) {
  const matched = new Set();
  for (const follow of ticket.follows ?? []) {
    const pull = /^(?:github:|github-pr:([\w.-]+\/[\w.-]+)#)([1-9]\d*)$/.exec(follow.thread);
    if (!pull) continue;
    if (follow.thread === ticket.sourcePullThread && !follow.own && !follow.role && !ticket.completionPolicy &&
        ticket.follows.some(row => row.own && /^(?:github:\d+|github-pr:)/.test(row.thread))) continue;
    const saved = ticket.pullRepositories?.[follow.thread];
    const repoId = follow.repoId ?? saved?.repoId;
    const slug = (follow.repository ?? saved?.repository ?? pull[1])?.toLowerCase();
    // For legacy numeric threads, Core resolves the identity from saved
    // grants or checkout bindings. Require an unambiguous match here too.
    const candidates = versions.filter(row => row.prNumber === Number(pull[2]) &&
      (!repoId || row.repoId === repoId) && (!slug || row.repository.toLowerCase() === slug));
    const [row] = candidates;
    if (candidates.length !== 1 || matched.has(row) || !!row.settled !== !!follow.closed ||
        follow.closed && (follow.closed.outcome !== 'merged' || !Number.isFinite(Date.parse(follow.closed.at)))) return;
    matched.add(row);
  }
  return matched;
}

function waitingForMergeConsent(ticket, stage, pending, settled) {
  if (pending.some(row => row.action !== 'merge')) return false;
  const matches = followedMergeSet(ticket, [...pending, ...settled]);
  if (!matches) return false;
  if (stage.status === 'verified_waiting_user_confirm') return true;
  // Older Core versions classify the whole ticket as idle while an already
  // approved merge waits for the last open Follow. Recheck the independent
  // gates without counting that prior consent. All targets, remote states,
  // follows, context digests and review evidence remain exactly as recorded.
  if (stage.stage !== 'idle' || !settled.length || matches.size !== pending.length + settled.length) return false;
  const projection = structuredClone(ticket);
  const review = latestAssignment(projection).resultReviews.at(-1);
  for (const candidate of review.verification.observation.candidates) {
    if (candidate.released?.action === 'merge') delete candidate.explicitReleaseApproval;
    else if (candidate.explicitReleaseApproval) return false;
  }
  return ticketStage(projection).status === 'verified_waiting_user_confirm';
}

// TaskVisibility selects the current assignment. Read the independent review
// directly from the ticket owner, keeping worker and browser input out of it.
function ticketCandidates(runtime, matter, { instanceId, ticketId, assignmentId }) {
  const { system } = hostFor(runtime);
  const config = system?.manager?.instances?.get(instanceId)?.config;
  if (!ticketId || !assignmentId || !config?.stateDir || config.instanceId !== instanceId) return;
  const file = join(realpathSync(config.stateDir), 'orchestrator.sqlite');
  if (realpathSync(file) !== file || system.rootDir &&
      file !== join(realpathSync(system.rootDir), 'instances', instanceId, 'state', 'orchestrator.sqlite')) return;
  const db = new DatabaseSync(file, { readOnly: true });
  let ticket;
  try {
    const row = db.prepare('SELECT value FROM ticket WHERE id=?').get(ticketId);
    if (!row) return;
    ticket = JSON.parse(row.value);
  } finally { db.close(); }
  const assignment = latestAssignment(ticket), review = assignment?.resultReviews?.at(-1);
  const verification = review?.verification;
  if (ticket.id !== ticketId || ticket.ended || ticket.cancellation || ticket.mandate?.strength !== 'explicit' ||
      assignment?.id !== assignmentId || assignment.state !== 'running' || assignment.execution?.userCancelled ||
      !verification || review.decision || !Number.isSafeInteger(verification.revision) || verification.revision < 1 ||
      verification.revision !== review.verificationRevision ||
      assignment.report?.summary !== review.summary || assignment.report?.at > review.at) return;
  const stage = ticketStage(ticket);
  if (stage.status !== 'verified_waiting_user_confirm' &&
      (stage.stage !== 'idle' || ticket.acceptanceSpec?.targetMilestone !== 'merged')) return;
  const { observation, verifiedGateReceipts } = verification;
  const { candidates } = observation;
  if (!Array.isArray(candidates) || !candidates.length || !Array.isArray(verifiedGateReceipts) ||
      verifiedGateReceipts.length !== candidates.length) return;
  // Independent reviewers can finish in any order. A receipt is usable once,
  // for exactly one repository and PR in this review.
  const pullKey = ({ repoId, prNumber }) => JSON.stringify([repoId, prNumber]);
  const receipts = new Map(verifiedGateReceipts.map(row => [pullKey(row), row]));
  const registry = runtime.workspaceHub?.repositories?.registryFor(instanceId) ?? runtime.repoRegistry;
  const versions = [], settled = [];
  for (const candidate of candidates) {
    const id = pullKey(candidate.target);
    const receipt = receipts.get(id);
    if (!receipt) return;
    receipts.delete(id);
    const version = verifiedReleaseCandidate(runtime, registry, matter, ticket, candidate, receipt, verification);
    if (!version) return;
    if (version.settled) settled.push(version);
    else versions.push(version);
  }
  // Never invite another release of a completed sibling. Keep its identity
  // so a summary naming the whole batch can still be checked precisely.
  if (!versions.length) return;
  if (ticket.acceptanceSpec.targetMilestone === 'merged' && !waitingForMergeConsent(ticket, stage, versions, settled)) return;
  const action = versions.some(row => row.action === 'merge') ? 'merge' : 'deploy';
  const sort = (a, b) => pullKey(a).localeCompare(pullKey(b));
  return { pending: versions.filter(row => row.action === action).sort(sort),
    settled: settled.sort(sort).map(({ repository, prNumber, action }) => ({ repository, prNumber, action })) };
}

function verifiedReleaseCandidate(runtime, registry, matter, ticket, candidate, receipt, verification) {
  const { queryDigest, observation } = verification;
  const { target, pull, qa, review: quality, projectProfile, assetManifest, changedFilePaths, mergedCommit, merge, released } = candidate;
  const evidence = [target, pull, qa, quality, projectProfile, assetManifest];
  const evidenceDigest = key(queryDigest, JSON.stringify([...evidence, changedFilePaths]));
  // Earlier reviews did not include changed paths. Never accept their shorter
  // digest for evidence containing a path list.
  const legacy = changedFilePaths === undefined && pull.changedFilePaths === undefined &&
    receipt.evidenceDigest === key(queryDigest, JSON.stringify(evidence));
  if (!queryDigest || receipt.verified !== true || receipt.queryDigest !== queryDigest ||
      !legacy && receipt.evidenceDigest !== evidenceDigest || receipt.prNumber !== target.prNumber ||
      receipt.repoId !== target.repoId || receipt.baseRef !== target.baseRef ||
      receipt.acceptanceSpecDigest !== ticket.acceptanceSpec.acceptanceSpecDigest ||
      ['baseSha', 'headSha', 'candidateTreeSha'].some(field => receipt[field] !== pull[field])) return;
  const repo = registry?.getProjectRepository(target.repoId);
  if (!repo || !matter.projectId || repo.repoId !== target.repoId ||
      (runtime.workspaceHub?.projectId?.(repo.projectId) ?? repo.projectId) !== matter.projectId) return;
  const targetAction = ticket.acceptanceSpec.targetMilestone === 'deployed_prod' ? 'deploy' : 'merge';
  const validRef = value => typeof value === 'string' && value.length > 0 && value.length <= 500 &&
    value.trim() === value && value.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
  const approvalMatches = (approval, action) => approval?.action === action && approval.manual === true &&
    validRef(approval.userId) && isDeepStrictEqual(approval.binding, qa.binding) &&
    Object.keys(approval).every(field => ['binding', 'action', 'userId', 'manual', 'prNumber'].includes(field)) &&
    (approval.prNumber === target.prNumber || approval.prNumber === undefined &&
      !observation.candidates.some(other => other !== candidate && isDeepStrictEqual(other.qa?.binding, qa.binding)));
  if (merge && (!mergedCommit || !approvalMatches(merge.approval, 'merge') ||
      merge.evidenceRef !== mergedCommit.evidenceRef)) return;
  // A finished merge may carry its evidence only in released. A production
  // release always needs the separate approval and evidence for the merge.
  if (mergedCommit && !merge && !(targetAction === 'merge' && released?.action === 'merge')) return;
  if (released) {
    // A missing or stale approval can itself put a ticket into the waiting
    // stage. Require the exact approval AND successful result before skipping.
    if (!isDeepStrictEqual(released.binding, qa.binding) || !validRef(released.evidenceRef) ||
        released.action === 'merge' && mergedCommit && released.evidenceRef !== mergedCommit.evidenceRef ||
        released.action === 'deploy' && (!mergedCommit || released.evidenceRef === merge.evidenceRef)) return;
    if (released.action === targetAction) {
      if (!approvalMatches(candidate.explicitReleaseApproval, targetAction)) return;
      // A completed sibling must retain the exact independent verification
      // record that Core required at release, including its evidence digest.
      const expected = { ...qa.binding, verified: true, prNumber: target.prNumber, queryDigest, evidenceDigest };
      if (JSON.stringify(receipt) !== JSON.stringify(expected)) return;
      return { ...releaseCandidate({ ...receipt, repository: repo.slug, action: targetAction }), repoId: target.repoId, settled: true };
    }
    if (released.action !== 'merge' || !mergedCommit) return;
  }
  const action = mergedCommit ? 'deploy' : 'merge';
  return { ...releaseCandidate({ ...receipt, repository: repo.slug, action }), repoId: target.repoId };
}

function currentReleaseCandidates(runtime, matter, value = runtime.store.setting(setting).value) {
  const saved = value.matters.find(row => row.id === matter.id && row.createdAt === matter.createdAt);
  const binding = runtime.store.sessionBinding();
  if (!saved || binding?.status !== 'ready' || terminal.has(saved.status) ||
      saved.conversationId !== binding.conversationId || saved.projectId !== matter.projectId) return;
  try {
    // A standalone host-reviewed matter can have a stored candidate before
    // dispatch. Never use it as a fallback for missing or stale ticket proof.
    if (!saved.activeWorkRef && !saved.workRefs?.length)
      return saved.releaseCandidate && !saved.releaseCandidates ? { pending: [releaseCandidate(saved.releaseCandidate)], settled: [] } : undefined;
    const workRef = saved.activeWorkRef;
    if (!workRef || workRef !== matter.activeWorkRef || !saved.workRefs.includes(workRef)) return;
    const { conversationId } = binding;
    const item = hostFor(runtime).tasks?.detail(workRef, { conversationId })?.item;
    if (!item || item.workRef !== workRef || item.conversationId !== conversationId ||
        ended.has(item.status) || item.matter && item.matter.id !== matter.id) return;
    const owner = { instanceId: item.owner.instanceId, ticketId: item.ticketId, assignmentId: item.assignment?.id };
    const candidates = ticketCandidates(runtime, saved, owner);
    if (!item.execution?.instanceId || item.execution.instanceId === owner.instanceId) return candidates;
    const delegated = ticketCandidates(runtime, saved, item.execution);
    if (!candidates || !delegated || isDeepStrictEqual(candidates, delegated)) return candidates ?? delegated;
  } catch {
    // Missing, unreadable or invalid proof leaves the matter visible but
    // prevents both the confirmation card and approval at commit time.
    return;
  }
}

// A refused resume can be newer than the pause. resumeChecks records the
// complete set of operation IDs before probing, and sets observations only
// on success. Preserve failures from later steps, such as missing materials.
function pausedRemoteControl(ledger, matter, command, control) {
  const workRef = matter.activeWorkRef ?? (matter.workRefs?.length === 1 ? matter.workRefs[0] : undefined);
  const refs = command.pausedWorkRefs ?? [workRef];
  if (command.pausedWorkRefs ? workRef || !isDeepStrictEqual(refs, matter.workRefs) : !workRef || command.workRef !== workRef)
    return control;
  if (command.createdAt !== matter.createdAt ||
      command.binding?.conversationId !== matter.conversationId || !command.externalIds?.length ||
      command.observations || command.sent || command.receipt) return control;
  const operations = command.externalIds.map(id => ledger.getOperation(id));
  if (operations.some(op => !refs.includes(op?.workRef))) return control;
  const details = operations.map(describeRemoteObservation).join('');
  const outstanding = unresolvedOperations(ledger, refs);
  if (!outstanding.length && operations.every(op => ['observed', 'not_applied'].includes(op.state))) {
    return { ...control, state: 'paused', status: '已暂停', reason: '已核实远端结果，可继续推进。' + details };
  }
  if (outstanding.some(op => op.result?.errorCode === 'PR_EXTRAS_FAILED'))
    return { ...control, reason: details + '合并请求已创建，但部分信息未保存，请先核对。' };
  return details ? { ...control, reason: details + '继续前请先核实外部结果。' } : control;
}

export function matterControlView(runtime, view) {
  const { store } = runtime;
  if (!store?.db?.isOpen || !view?.matters || !store.matterDecisions) return view;
  const host = hostFor(runtime);
  const value = store.setting(setting).value;
  const controls = new Map(store.db.prepare(`SELECT matter_id, json_extract(payload,'$.workRef') AS workRef, result,
      CASE WHEN state='paused_unknown' OR (action='resume' AND state='failed') THEN payload END AS paused
    FROM work_control_outbox
    WHERE rowid IN (SELECT max(rowid) FROM work_control_outbox WHERE action!='split' GROUP BY matter_id)`)
    .all().map(row => [row.matter_id, row]));
  const groups = new Map();
  for (const { payload, result } of store.db.prepare("SELECT payload,result FROM work_control_outbox WHERE action='split' AND state='done'").iterate()) {
    const { matterIds } = JSON.parse(result);
    const ids = [JSON.parse(payload).input.matterId, ...matterIds].filter(Boolean);
    for (const id of ids) groups.set(id, [...new Set([...(groups.get(id) ?? []), ...ids.filter(other => other !== id)])]);
  }
  const cancelling = new Set(store.db.prepare(`SELECT matter_id, json_extract(payload,'$.workRef') AS workRef
    FROM work_control_outbox WHERE action='cancel' AND state IN ('pending','waiting')`)
    .all().map(row => `${row.matter_id}/${row.workRef}`));
  const visibleMatterIds = new Set(view.matters.map(matter => matter.id));
  const ghostWorks = host.binding?.conversationId === store.sessionBinding()?.conversationId
    ? host.ghosts.filter(ghost => !(cancelling.has(`${ghost.matterId}/${ghost.workRef}`) && visibleMatterIds.has(ghost.matterId)))
    : [];
  return { ...view, ghostWorks,
    matters: view.matters.map(matter => {
      const decisions = [...(matter.decisions ?? [])];
      for (const entry of store.matterDecisions(matter.id, value)) {
        if (!decisions.some(prior => prior.id === entry.id && prior.workRef === entry.workRef)) decisions.push(entry);
      }
      const grant = store.autonomyGrant(matter.id, value);
      const reuse = store.reuseChoices(matter.id, { summary: true });
      const row = controls.get(matter.id);
      let control = row && JSON.parse(row.result ?? '{"state":"pending"}');
      if (control && row?.workRef && !control.workRef) control = { ...control, workRef: row.workRef };
      if (row?.paused && runtime.externalOperationLedger && matter.status === 'paused')
        control = pausedRemoteControl(runtime.externalOperationLedger, matter, JSON.parse(row.paused), control);
      const { pending: candidates, settled } = currentReleaseCandidates(runtime, matter, value) ?? {};
      return { ...matter, decisions, decisionCount: decisions.length,
        releaseCandidate: candidates?.length === 1 ? releaseCandidate(candidates[0]) : undefined,
        releaseCandidates: candidates?.length > 1 ? candidates : undefined,
        settledReleaseCandidates: settled?.length ? settled : undefined,
        ...(!matter.activeQuestionId && (matter.workRefs?.length || candidates) && ['更新生产', '合并 main'].includes(matter.targetMilestone)
          && { requiresReleaseConfirmation: true }),
        ...(matter.involvement === 'auto' && { autonomyGrant: { ...matter.autonomyGrant, ...(grant ?? { valid: false, remaining: 0 }) },
          autonomyGranted: !!grant?.valid && grant.remaining > 0 }),
        ...(reuse.length && { pendingReuse: reuse }),
        ...(groups.has(matter.id) && { siblingMatterIds: groups.get(matter.id) }),
        ...(control && { control }), ...(row?.paused && control?.state === 'paused' && { shortSub: control.reason }) };
    }) };
}

function record(store, command, result) {
  const updated = store.db.prepare(`UPDATE work_control_outbox SET state=?,payload=?,result=?,updated_at=? WHERE request_id=?`)
    .run(result.state, JSON.stringify(command), JSON.stringify(result), Date.now(), command.input.requestId);
  if (updated.changes !== 1) conflict();
  return result;
}

function assertWorkOwner(runtime, command, workRef) {
  const service = runtime.gateway?.service();
  const work = service?.work?.(workRef) ?? service?.ledger?.work?.(workRef) ?? service?.legacy?.()?.ledger?.work?.(workRef);
  const conversation = work?.conversation_id ?? work?.conversationId;
  if (!conversation || conversation !== command.binding.conversationId) conflict('找不到当前对话中对应的工作。');
  return service;
}
async function inspect(runtime, command, workRef) {
  assertPermission(runtime);
  assertSession(runtime.store, command);
  const service = assertWorkOwner(runtime, command, workRef);
  return checkedWork(await service.query({ operation: 'get', workRef }), workRef);
}
function checkedWork(item, workRef) {
  if (item?.workRef !== workRef || !item.status || ['not_found', 'unavailable', 'unknown'].includes(item.status)) notReady();
  return item;
}

function requireEnded(action, item) {
  if (!ended.has(item.status))
    conflict(action === 'pause' ? '请先选中要操作的工作。' : '还有其他工作在进行，请逐项确认后再结束事项。');
}

// Earlier inspections may predate a ticket waking while a peer was queried
// or an external operation reconciled. Read the ticket owners again without
// yielding between this snapshot and saving the matter.
function verifyEndedHistory(runtime, command, refs) {
  assertPermission(runtime);
  for (const ref of refs) assertWorkOwner(runtime, command, ref);
  const service = runtime.gateway.service();
  const { tasks } = hostFor(runtime);
  let items;
  if (service.submissionHints) items = service.submissionHints(refs, { includeStatus: true });
  else if (tasks?.list) {
    const query = new URLSearchParams({ conversationId: command.binding.conversationId });
    for (const ref of refs) query.append('workRef', ref);
    const page = tasks.list(query);
    if (!page.available) notReady();
    items = page.items;
  } else notReady(); // Sequential or parallel async queries cannot guarantee a current snapshot.
  const current = new Map(items.map(item => [item.workRef, item]));
  for (const ref of refs) requireEnded(command.input.action, checkedWork(current.get(ref), ref));
}

function fencesFor(runtime, command, workRef) {
  const { tasks } = hostFor(runtime);
  const detail = tasks?.detail(workRef, { conversationId: command.binding.conversationId })?.item;
  if (!detail?.ticketId || detail.workRef !== workRef || detail.conversationId !== command.binding.conversationId) notReady();
  const targets = [{ instanceId: detail.owner.instanceId, ticketId: detail.ticketId, assignmentId: detail.assignment?.id }];
  for (const edge of detail.delegations ?? []) {
    if (!edge.childTicketId || ended.has(edge.status)) continue;
    targets.push({ instanceId: edge.to.instanceId, ticketId: edge.childTicketId, assignmentId: edge.childAssignmentId });
  }
  return targets.map(target => ({ ...target, workRef,
    operationId: 'jc_' + digest([command.input.requestId, workRef, target]).slice(0, 32),
    decisionId: 'matter-pause-' + command.input.requestId }));
}
function changeFences(runtime, fences, phase) {
  if (!fences?.length) return;
  const manager = hostFor(runtime).system?.manager;
  if (!manager?.launchLock || !manager.operationStops || !manager.operationPermits) notReady();
  for (const { instanceId, ticketId, operationId, decisionId } of fences) {
    const owner = manager.instances.get(instanceId);
    if (!owner) notReady();
    const scope = { instanceId, ticketId };
    // pause/resume each serialize with LaunchLock.run in their own durable
    // SQLite statement. The independent stop record covers both boundaries.
    if (phase === 'pending' && manager.launchLock.revisions(scope).notPausedOrStopped) manager.launchLock.pause(scope);
    manager.operationStops.change(instanceId, { operationId, ticketId, decisionId, phase },
      ticket => manager.operationPermits.revoke(owner, ticket));
    if (phase === 'settled') manager.launchLock.resume(scope);
  }
}

// The persistent stop fence and OperationPermits invalidation share the same
// launch lock. A fresh execution epoch gets a fresh fence, even after a restart.
function fenceWork(runtime, command, workRef) {
  const next = fencesFor(runtime, command, workRef);
  const all = command.fences ??= [];
  for (const fence of next) if (!all.some(row => row.operationId === fence.operationId)) all.push(fence);
  record(runtime.store, command, { state: 'pending', reason: '正在暂停新操作' });
  changeFences(runtime, all, 'pending');
}

async function interruptLocalWork(runtime, command) {
  const { system } = hostFor(runtime);
  const manager = system.manager;
  const checks = [];
  for (const { instanceId, ticketId, assignmentId } of command.fences) {
    const owner = manager.instances.get(instanceId);
    const native = owner?.native;
    if (!owner || assignmentId && !native?.bindings && owner.phase !== 'stopped') notReady();
    const workers = [...(native?.bindings?.values() ?? [])].filter(binding =>
      !binding.parent && binding.role === 'worker' && binding.policy?.ticketId === ticketId);
    for (const binding of workers) {
      if (!assignmentId || binding.assignmentId !== assignmentId) conflict('执行任务已更换，请重新核对。');
      // A user cancellation keeps the inbox and lets DshExecutor suspend the
      // workspace. Its native cancel helper is reserved for internal shutdown.
      binding.agent.cancel({ kind: 'user' }, { keepInbox: true });
      checks.push((async () => {
        await native.drainBackground(binding.id, '用户暂停了事项', true);
        await binding.agent.whenIdle();
        if (binding.agent.status !== 'idle' || owner.native !== native || binding.assignmentId !== assignmentId) notReady();
      })());
    }
  }
  let timeout;
  try {
    await Promise.race([Promise.all(checks), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new UserError('仍在等待团队保存修改，确认后会显示已暂停。', 503)), 5000);
    })]);
  } finally { clearTimeout(timeout); }
  const db = runtime.workspaceHub?.db;
  if (!db) return;
  for (const target of command.fences) {
    const { workRef, instanceId, ticketId, assignmentId } = target;
    const current = db.prepare('SELECT * FROM ticket_workspaces WHERE workRef=? AND instanceId=? AND ticketId=?')
      .get(workRef, instanceId, ticketId);
    if (!current) continue;
    if (!current.mountId && !current.checkpoint) conflict('还没确认保存所有修改，请核对原工作。');
    if (!assignmentId || !manager.workspaceAllocator) notReady();
    const result = current.mountId && await manager.workspaceAllocator.releaseTicketWorkspace({
      workRef, instanceId, ticketId, assignmentId, ticketDir: current.ticketDir, saveWipEpoch: command.epoch,
    });
    const saved = db.prepare('SELECT mountId,checkpoint FROM ticket_workspaces WHERE ticketDir=?').get(current.ticketDir);
    if (!saved || saved.mountId || !saved.checkpoint || !JSON.parse(saved.checkpoint).length ||
        !JSON.parse(saved.checkpoint).every(row => row.wipRef?.startsWith('refs/sj/wip/' + workRef + '/') && row.wipCommitSha))
      conflict('还没确认保存所有修改，工作目录仍需核对。');
    if (result?.managed && !result.checkpoints?.length) notReady();
  }
}

function ledgerFor(runtime) {
  const ledger = runtime.externalOperationLedger;
  if (!ledger) notReady();
  return ledger;
}
// Startup and interactive recovery share the same account selection and read
// paths. A remote observation never creates a write permit or restarts a job.
export async function reconcileRemoteOperation(runtime, op) {
  const ledger = ledgerFor(runtime);
  const observers = runtime.config?.systemManagement?.externalObservers;
  const merge = op.kind === 'gh_pr_merge';
  if (!merge && op.kind !== 'prod_deploy') throw new TypeError('Unexpected external operation');
  let broker;
  if (!(merge ? observers?.inspectPull : observers?.inspectProductionDeployment)) {
    try {
      const repositories = runtime.workspaceHub?.repositories;
      broker = repositories?.registryFor ? { registry: repositories.registryFor(op.orgId) }
        : await runtime.repoBrokerForRecovery?.(op.orgId);
    } catch {
      // Missing credentials or repository access leaves the operation unknown.
    }
  }
  if (runtime.closing || runtime.externalOperationLedger !== ledger || runtime.writeFreezeReason?.()) notReady();
  const options = { broker, observers, secretResolver: runtime.config?.workspaceHub?.secretResolver ?? runtime.workspaceHub?.secretResolver };
  return merge ? ledger.reconcilePullOperation(op.operationId, options) : ledger.reconcileDeployOperation(op.operationId, options);
}

const observationText = command => (command.observations ?? []).map(row => row.description).join('');

function unresolvedOperations(ledger, refs) {
  return refs.flatMap(workRef => ledger.getUnresolvedOperations({ workRef, includeIncompletePulls: true }));
}

function rememberOperations(command, operations, prior = []) {
  command.externalIds = [...new Set([...(command.externalIds ?? []), ...prior, ...operations.map(op => op.operationId)])];
}

function markInterrupted(ledger, operations) {
  for (const op of operations) ledger.markUnknown(op.operationId, { requireRemoteInspection: true });
}

async function reconcileWorkOperations(runtime, workRef, pending) {
  // A repository broker may scan the whole work. Inspect every interrupted
  // merge and deployment first, including attempts from older profiles.
  const others = new Set();
  for (const op of pending) {
    if (op.state === 'conflict') continue;
    if (['prod_deploy', 'gh_pr_merge'].includes(op.kind)) await reconcileRemoteOperation(runtime, op);
    else others.add(op.orgId);
  }
  for (const orgId of others) {
    const broker = await runtime.repoBrokerForRecovery?.(orgId);
    if (broker) await broker.reconcilePendingOperations({ workRef, orgId });
  }
}

async function resumeChecks(runtime, command, workRefs) {
  const { workRef, input } = command;
  const externalLedger = ledgerFor(runtime);
  const paused = workRef && pausedCommand(runtime.store, input.matterId, workRef);
  // A pause without a selected work covers all its references. Selecting one
  // for resume must not silently discard an interrupted operation on another.
  if (!workRefs && paused?.pausedWorkRefs) command.pausedWorkRefs = paused.pausedWorkRefs;
  const refs = workRefs ?? command.pausedWorkRefs ?? [workRef];
  for (const ref of refs) if (ref !== workRef) assertWorkOwner(runtime, command, ref);
  const pending = unresolvedOperations(externalLedger, refs);
  // A startup check can have resolved the operation between pause and resume.
  // Retain its evidence even if it is no longer in the outstanding list.
  rememberOperations(command, pending, paused?.externalIds);
  for (const [ref, operations] of Map.groupBy(pending, op => op.workRef)) {
    if (!refs.includes(ref)) conflict('找不到原来的操作记录，请先核对。');
    await reconcileWorkOperations(runtime, ref, operations);
  }
  const observations = [];
  for (const operationId of command.externalIds) {
    const observed = externalLedger.getOperation(operationId);
    if (!refs.includes(observed?.workRef)) conflict('找不到原来的操作记录，请先核对。');
    const description = describeRemoteObservation(observed);
    if (observed?.state === 'conflict') conflict(description + '远端结果与预期不符，请先核对。');
    if (!['observed', 'not_applied', 'failed'].includes(observed?.state)) conflict(description + '外部结果待核实，暂时不能继续。');
    observations.push({ operationId, kind: observed.kind, state: observed.state, description });
  }
  if (unresolvedOperations(externalLedger, refs).length)
    conflict('外部结果待核实，暂时不能继续。');
  return observations;
}

function actionFor(input) {
  if (input.delete) return 'delete';
  if (input.action === 'complete') return input.markDone ? 'mark_done' : 'close_early';
  if (input.action === 'review') return input.decision;
  if (input.action === 'answer') return 'record_decision';
  return input.action;
}

function validate(input) {
  const { matterId, action, mode, requestId, workRef, decision } = input;
  if (!idPattern.test(matterId) || !matterControlActions.has(action) || typeof requestId !== 'string' || !requestPattern.test(requestId)
    || workRef !== undefined && !isWorkRef(workRef) || !Number.isSafeInteger(input.revision)) throw new UserError('请核对事项和操作编号。');
  const options = {
    pause: ['mode', 'confirmedForce', 'reason'], resume: ['modelTestResume', 'confirmedRelease', 'releaseCandidate', 'releaseCandidates'],
    cancel: ['delete', 'ghostWork', 'reason'], complete: ['markDone', 'reason'], reopen: ['ghostWork'],
    review: ['decision', 'reason', 'nextMilestone', 'confirmedRelease', 'releaseCandidate', 'releaseCandidates'],
    answer: ['questionId', 'optionId', 'optionIndex', 'answer', 'confirmedRelease', 'releaseCandidate', 'releaseCandidates'],
  };
  if (Object.keys(input).some(key => !['matterId', 'workRef', 'action', 'requestId', 'revision', ...options[action]].includes(key)) ||
      ['confirmedForce', 'modelTestResume', 'delete', 'ghostWork', 'markDone', 'confirmedRelease']
        .some(key => Object.hasOwn(input, key) && typeof input[key] !== 'boolean') ||
      mode !== undefined && !['safe', 'force'].includes(mode) ||
      action === 'review' && !['accept_advance', 'accept_done', 'rework'].includes(decision) ||
      input.ghostWork && (!workRef || input.delete) ||
      ['answer', 'reason', 'questionId', 'optionId'].some(key => input[key] !== undefined &&
        (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 2000)) ||
      decision === 'rework' && !input.reason) throw new UserError('请核对本次操作的内容。');
  if (mode === 'force' && input.confirmedForce !== true) conflict('请再次确认是否要强行中断，外部结果可能需要核实。');
}

// Only a selected work can be stopped. Pausing a selected work leaves its
// history alone, but pausing just the matter requires all work to have ended.
function requiresEndedHistory(action, workRef) {
  return action === 'cancel' || action === 'complete' || (action === 'pause' && !workRef);
}

function findWork(matter, input) {
  if (input.ghostWork) return input.workRef;
  if (input.workRef && (!matter.workRefs.includes(input.workRef) || matter.activeWorkRef && input.workRef !== matter.activeWorkRef))
    conflict('所选工作与当前事项不一致。');
  if (!matter.activeWorkRef && !input.workRef && matter.workRefs.length > 1) {
    if (input.action === 'reopen' || requiresEndedHistory(input.action)) return;
    conflict('请先选中要操作的工作。');
  }
  return input.workRef || matter.activeWorkRef || matter.workRefs[0];
}

function hasLivePeers(store, matter, workRef, binding) {
  const owners = new Set(store.mattersForWork(workRef, binding.conversationId));
  return store.setting(setting).value.matters.some(other => other.id !== matter.id &&
    (!other.conversationId || other.conversationId === binding.conversationId) &&
    (owners.has(other.id) || other.workRefs?.includes(workRef)) && !terminal.has(other.status));
}

function checkedMatter(runtime, command) {
  const { store } = runtime, { input, binding, workRef } = command;
  assertSession(store, command);
  const found = getMatterById(store, input.matterId);
  const matter = found?.matter;
  if (input.ghostWork) {
    if (command.sent?.operation === 'stop') {
      const linked = store.mattersForWork(workRef, binding.conversationId);
      if (matter ? !terminal.has(matter.status) && matter.status !== 'paused' || !linked.includes(matter.id) : linked.length) conflict();
    } else if (!ghostWorks(runtime, hostFor(runtime).tasks, binding)
      .some(ghost => ghost.matterId === input.matterId && ghost.workRef === workRef)) conflict('团队的工作状态已变化，请重新查看。');
    if (found && !matter.workRefs.includes(workRef) &&
        !store.mattersForWork(workRef, binding.conversationId).includes(matter.id)) conflict();
    if (!found && input.matterId === 'unlinked') return {};
  }
  if (!matter) throw new UserError('找不到这个事项。', 404);
  if (matter.conversationId && matter.conversationId !== binding.conversationId ||
      command.createdAt !== undefined && command.createdAt !== matter.createdAt || workRef !== findWork(matter, input)) conflict();
  if (workRef && (input.ghostWork || ['pause', 'resume', 'answer', 'review'].includes(input.action)) &&
      hasLivePeers(store, matter, workRef, binding)) conflict('这项工作还关联其他进行中的事项，请先核对影响范围。');
  return found;
}
const historicalRelease = /已(?:经)?(?:在?生产)?(?:合并|更新生产|发布到?生产|部署到?生产|上线)/gu;

function selectedOption(input, matter) {
  return input.optionId ? matter?.options?.find(row => row.id === input.optionId) : matter?.options?.[input.optionIndex];
}

function requiresConfirmation(input, matter, text, { questionText, workRef } = {}) {
  if (input.decision === 'accept_advance' && !input.nextMilestone)
    throw new UserError('请先选择下一步要交付的成果。');
  const action = value => {
    if (typeof value !== 'string' || !value) return undefined;
    const merge = /合并|\bmerge\b|gh_pr_merge/iu.test(value);
    const deploy = /更新生产|发布到?生产|部署到?生产|上线|prod_deploy|\bdeploy\b/iu.test(value);
    if (merge && deploy) conflict('请分别确认合并和上线，每次只确认一项操作。');
    return merge ? 'merge' : deploy ? 'deploy' : undefined;
  };
  const option = selectedOption(input, matter);
  if (input.nextMilestone) {
    const milestoneAction = action(input.nextMilestone);
    if (milestoneAction) return milestoneAction;
  }
  if (!['answer', 'resume'].includes(input.action)) return;
  // A plan may name its end goal before any version exists. A stored
  // candidate, even one we cannot verify, must never use this exception.
  const explicit = option?.requiresReleaseConfirmation || matter?.requiresReleaseConfirmation ||
    matter?.releaseCandidate || matter?.releaseCandidates;
  if (input.action === 'answer' && !workRef && !explicit) return;
  const clarification = input.action === 'answer' && workRef && matter?.activeQuestionId;
  const question = clarification && [questionText, matter.needAction].filter(Boolean).join(' ');
  const prompt = question && question.replace(historicalRelease, '');
  const direct = action([text, option?.title, prompt].filter(Boolean).join(' '));
  if (clarification) return direct || (explicit && (option || prompt === question) && 'candidate');
  return direct || action(matter?.needAction) || action(matter?.targetMilestone) || (explicit && 'candidate');
}

function approvalFor(runtime, command, matter, text, options) {
  const { input, binding, workRef } = command;
  const expected = requiresConfirmation(input, matter, text, { ...options, workRef });
  if (!expected && !input.confirmedRelease && input.releaseCandidate === undefined && input.releaseCandidates === undefined) return;
  if (!expected || input.confirmedRelease !== true) conflict('请先确认要合并或发布的版本。');
  const { pending: observed, settled = [] } = (matter ? currentReleaseCandidates(runtime, matter) : undefined) ?? {};
  const listed = input.releaseCandidates === undefined ? [input.releaseCandidate] : input.releaseCandidates;
  const summary = [text, selectedOption(input, matter)?.title, matter.needAction, options?.questionText].filter(Boolean).join(' ');
  const numbers = [...summary.matchAll(/(?:\bPR|合并请求)\s*#?\s*([1-9]\d*)/giu)].map(match => Number(match[1]));
  const known = new Set([...(observed ?? []), ...settled].map(candidate => candidate.prNumber));
  if (!observed || !Array.isArray(listed) || observed.length !== listed.length ||
      input.releaseCandidates !== undefined && input.releaseCandidate !== undefined ||
      numbers.length && !observed.some(candidate => numbers.includes(candidate.prNumber)) ||
      numbers.some(number => !known.has(number)))
    conflict('要合并或发布的版本已变化，请刷新事项后重新确认。');
  const remaining = new Set(observed);
  // A neutral option with an explicit confirmation flag takes its action
  // from the verified version, never the browser payload.
  const requiredAction = expected === 'candidate' ? observed[0]?.action : expected;
  return listed.map(item => {
    const candidate = releaseCandidate(item);
    const match = observed.find(row => (item.repoId === undefined || item.repoId === row.repoId) &&
      isDeepStrictEqual(releaseCandidate(row), candidate));
    if (candidate.action !== requiredAction || !remaining.delete(match))
      conflict('要合并或发布的版本已变化，请刷新事项后重新确认。');
    return { ...candidate, repoId: match.repoId, matterId: matter.id, workRef, requestId: input.requestId, userId: 'local-user',
      conversationId: binding.conversationId, generation: binding.generation, manual: true, source: 'user' };
  });
}

// Verify the live observation a second time after all asynchronous checks.
// Never turn an old boolean stored in an outbox command into an approval.
function commitApproval(runtime, command, questionText) {
  if (!command.input.confirmedRelease) return;
  const matter = getMatterById(runtime.store, command.input.matterId)?.matter;
  const text = command.input.action === 'resume' ? '' : controlText(command, matter);
  const approvals = approvalFor(runtime, command, matter, text, { questionText });
  runtime.store.recordReleaseApprovals(approvals);
}

async function planChange(runtime, command, found, turn) {
  const { input, workRef } = command;
  const { matter } = found;
  const { store } = runtime;
  const plan = draftOf(store), { draft } = plan;
  const change = data => mutateMatter(draft, { id: input.matterId, revision: plan.revision, ...data }, { deletedBy: turn ? 'jarvis' : 'user', workRef });
  if (input.ghostWork && input.action === 'cancel') return null;
  if (input.ghostWork && input.action === 'reopen' && matter?.status === 'paused') {
    if (matter.activeWorkRef && matter.activeWorkRef !== workRef) conflict('事项已换到另一项工作，请先核对。');
    if (requiresConfirmation({ action: 'resume' }, matter, '')) conflict('请从事项确认要继续的版本。');
    await change({ action: 'resume' });
  } else if (!matter) {
    const info = await inspect(runtime, command, workRef);
    const id = command.recoveredId ??= 'm-' + randomUUID();
    await change({ action: 'create', title: (info.title || workRef).slice(0, LIMITS.maxMatterTitleChars), id });
  } else if (input.modelTestResume) {
    const tests = hostFor(runtime).services?.modelTests;
    if (!workRef || matter.activeQuestionId || !tests?.mark({ matters: [matter] }).matters[0].modelTestResume) conflict('请先核对原任务和测试连接。');
    await change({ action: 'update', status: 'active' });
  } else if (input.action === 'answer' && !matter.options.length && matter.activeQuestionId) {
    if (!input.answer || !workRef || input.questionId !== matter.activeQuestionId) conflict('请回答当前问题。');
    await change({ action: 'add_log', logText: '已提交你的答复，等待团队处理。' });
  } else if (input.action === 'review') {
    if (matter.status !== 'attention' || matter.activeQuestionId || matter.pendingVerificationWorkRefs?.includes(workRef) ||
        matter.actionType !== 'accept' && (matter.actionType || matter.options.length || !workRef ||
          matter.manualAcceptanceWorkRef !== workRef && !/待你?验收|请你?验收|可以验收|提交验收|交付验收/u.test([matter.shortSub, matter.needAction].join(' '))))
      conflict('请等待团队提交验收结果。');
    if (input.decision === 'rework') {
      if (!workRef) conflict('请先核对原工作。');
      const request = reworkRequest(matter, '退回修改：' + input.reason, found.project);
      if (!request) conflict('请说明要改什么。');
      const { revision, ...rework } = request;
      await change({ action: 'update', status: 'active' });
      const revised = plan.value.matters.find(item => item.id === matter.id);
      Object.assign(revised, { rework, requirementsEpoch: revision, shortSub: ('已退回修改：' + request.reason).slice(0, LIMITS.maxShortSubChars) });
    } else await change({ action: input.decision, nextMilestone: input.nextMilestone });
  } else if (turn && ['cancel', 'complete'].includes(input.action)) {
    const op = input.action === 'cancel' ? 'cancel_matter' : actionFor(input);
    await executeProjectTool(draft, projectWriteToolName, { op, id: input.matterId }, { userTurn: turn });
  } else {
    const action = actionFor(input);
    await change({ action, optionId: input.optionId, optionIndex: input.optionIndex, nextMilestone: input.nextMilestone,
      reason: input.action === 'answer' ? input.answer : input.reason });
  }
  const changed = plan.value.matters.find(row => row.id === (command.recoveredId ?? input.matterId));
  if (matter && changed) {
    // Only a successful commitApproval saves this draft. A status edit
    // alone must never consume a pending standalone confirmation.
    if (!workRef && input.confirmedRelease === true) clearStandaloneRelease(changed);
    // Older domain actions treated a resume or a decision as fresh consent.
    for (const key of ['autonomyGrant', 'autoContinueCount', 'countedAutonomyIds']) {
      if (matter[key] === undefined) delete changed[key];
      else changed[key] = matter[key];
    }
  }
  return { ...plan, changed };
}

function controlText(command, matter) {
  const { input } = command;
  if (input.action === 'answer') {
    const option = selectedOption(input, matter);
    return option?.replyText || option?.title || input.answer;
  }
  if (input.action === 'review') {
    if (input.decision === 'accept_advance') return '我已验收当前成果，请继续完成「' + input.nextMilestone + '」。';
    if (input.decision === 'rework') return '验收未通过，请退回修改。' + input.reason;
    return '我已验收通过。';
  }
  if (input.modelTestResume) return '项目测试连接已配置。请核对当前授权，只继续尚未发送的模型验证，结果未知的请求不要重发。';
  if (input.action === 'resume') {
    const evidence = observationText(command);
    return '继续「' + matter.title + '」，先核对已完成的操作和保存的工作，只处理剩余要求。' +
      (evidence ? '不要重复合并或部署。' + evidence.slice(0, 4000) : '');
  }
  return '停止这项工作。';
}

function checkScope(runtime, command, plan, checkAccess) {
  const origin = writable(runtime, checkAccess);
  assertSession(runtime.store, command);
  if (command.turnId && command.turnId !== origin?.userMessageId) conflict('请重新确认这次操作。');
  if (plan) checkRevision(runtime.store, plan.revision);
  return origin;
}

// Read the original owner's command, never create a new reservation to find
// out what happened across an IPC disconnect. No target token is persisted.
async function recoverReceipt(runtime, command) {
  const { sent, workRef, binding } = command;
  const service = assertWorkOwner(runtime, command, workRef);
  const missing = () => record(runtime.store, command, { state: 'failed', submitted: false,
    reason: '团队没有收到这次请求。原工作已保留，请刷新后重新确认。' });
  const resolved = await service.resolveMatterSubmission?.(command);
  writable(runtime);
  assertSession(runtime.store, command);
  if (service !== runtime.gateway.service() || service.resolveMatterSubmission && !resolved) notReady();
  if (resolved?.status === 'not_submitted') return missing();
  const identity = resolved?.identity ?? service.identity;
  if (!identity || !resolved && !service.ledger?.command) notReady();
  const id = commandId(identity, sent);
  // A local GatewayService submits synchronously to its own authoritative
  // ledger. The organization adapter has already checked the original owner.
  const stored = resolved ? resolved.stored : service.ledger.command(id);
  if (!stored && !resolved) return missing();
  const saved = stored?.command;
  if (!saved || saved.id !== id || saved.operation !== sent.operation ||
      saved.origin?.userMessageId !== sent.userMessageId || saved.origin?.conversationId !== binding.conversationId ||
      saved.origin?.generation !== binding.generation || saved.origin?.sessionId !== binding.sessionId ||
      saved.origin?.selectedWorkRef !== workRef || saved.origin?.source !== 'user' ||
      typeof saved.quote !== 'string' || digest(saved.quote) !== sent.quoteDigest ||
      sent.scope && !isDeepStrictEqual(sent.scope, requirementReceiptFor(saved.origin.userContext?.requirements)) ||
      saved.questionId !== command.input.questionId || !isWorkRef(saved.workRef) ||
      (sent.operation === 'new' ? saved.predecessorWorkRef !== workRef || saved.workRef === workRef : saved.workRef !== workRef))
    return record(runtime.store, command, { state: 'failed',
      reason: '团队收到的请求与这次操作不一致。已保留原工作，请先核对团队进度。' });
  if (stored.transport === 'rejected' || stored.consumption && stored.consumption.outcome !== 'applied')
    return record(runtime.store, command, { state: 'failed', submitted: true,
      reason: '团队未接受这次操作，请刷新后核对原工作。' });
  if (resolved?.owner === 'root') service.rememberSubmission('root', saved.origin, saved);
  command.receipt = { status: 'replayed', commandId: id, workRef: saved.workRef, receivedAt: saved.receivedAt,
    ...(saved.predecessorWorkRef && { predecessorWorkRef: saved.predecessorWorkRef }) };
  record(runtime.store, command, { state: 'pending', reason: '已核实团队收到请求，正在更新事项。' });
}

async function settleRejectedReceipt(runtime, command, plan, checkAccess) {
  if (!command.sent || !command.receipt?.commandId) return;
  const { sent, workRef, binding } = command;
  const service = assertWorkOwner(runtime, command, workRef);
  if (!service.resolveMatterSubmission && !service.ledger?.command) return;
  let resolved;
  if (service.resolveMatterSubmission) {
    try { resolved = await service.resolveMatterSubmission(command, { readOnly: true }); }
    catch { return; }
  }
  writable(runtime);
  assertSession(runtime.store, command);
  if (service !== runtime.gateway.service()) notReady();
  if (service.resolveMatterSubmission && resolved?.status !== 'found') return;
  const identity = resolved?.identity ?? service.rootIdentity ?? service.identity;
  if (!identity) return;
  const id = commandId(identity, sent);
  if (id !== command.receipt.commandId) return;
  const stored = resolved ? resolved.stored : service.ledger.command(id);
  const saved = stored?.command;
  if (!saved || saved.id !== id || saved.operation !== sent.operation ||
      saved.origin?.userMessageId !== sent.userMessageId || saved.origin?.conversationId !== binding.conversationId ||
      saved.origin?.generation !== binding.generation || saved.origin?.sessionId !== binding.sessionId ||
      saved.origin?.selectedWorkRef !== workRef || saved.origin?.source !== 'user' ||
      typeof saved.quote !== 'string' || digest(saved.quote) !== sent.quoteDigest ||
      sent.scope && !isDeepStrictEqual(sent.scope, requirementReceiptFor(saved.origin.userContext?.requirements)) ||
      saved.questionId !== command.input.questionId || !isWorkRef(saved.workRef) ||
      (sent.operation === 'new' ? saved.predecessorWorkRef !== workRef || saved.workRef === workRef : saved.workRef !== workRef) ||
      saved.workRef !== (command.receipt.workRef ?? workRef))
    return;
  if (stored.consumption ? !stored.consumption.outcome || stored.consumption.outcome === 'applied'
      : stored.transport !== 'rejected')
    return;
  let latest;
  try { latest = await inspect(runtime, command, workRef); }
  catch (error) {
    if (error instanceof UserError && error.status === 503) return;
    throw error;
  }
  if (ended.has(latest.status) || latest.status === 'cancelling') return { info: latest };
  checkScope(runtime, command, plan, checkAccess);
  const reason = sent.operation === 'stop'
    ? '团队未能完成这次停止请求，原工作仍未结束，请刷新后重试。'
    : '团队未能接受这次操作，原工作仍未结束，请刷新后核对。';
  return { result: record(runtime.store, command, { state: 'failed', submitted: true, reason }) };
}

// Only the host's immutable publication index can supply a version. The
// optional human-readable title is a hint, never an authority for its bytes.
function materialSources(runtime, matter, { bind = false, original } = {}) {
  const { store } = runtime;
  const session = store.sessionBinding();
  if (!matter?.projectId || session?.status !== 'ready' || !session.dshSessionId ||
      matter.conversationId && matter.conversationId !== session.conversationId) return [];
  const system = hostFor(runtime).system ?? runtime.getSystem?.();
  const grants = system?.materialGrants ?? system?.manager?.materialGrants ?? runtime.openWorkspaceHub?.()?.materialGrants;
  if (!grants?.db?.isOpen) return [];
  const rows = grants.db.prepare(`SELECT instanceId,ticketId,assignmentId,bundle,path,workRef,matterId,visibility,finalizedAt
    FROM artifact_versions WHERE projectKey=? AND (visibility='project_shared' OR (matterId=? AND visibility='matter_lineage'))
    ORDER BY finalizedAt DESC,id`).all(matter.projectId, matter.id);
  const indexes = new Map(), candidates = [];
  for (const row of rows) {
    const { instanceId, ticketId, assignmentId, workRef, finalizedAt } = row;
    if (original && (original.instanceId !== instanceId || original.ticketId !== ticketId ||
        original.assignmentId !== assignmentId || original.version.bundle !== row.bundle || original.version.path !== row.path)) continue;
    if (!store.mattersForWork(workRef, session.conversationId).includes(row.matterId)) continue;
    try {
      const live = grants.resolveVisibility?.(workRef);
      if (live === 'restricted_ops' || row.matterId !== matter.id && live && live !== 'project_shared') continue;
      const artifact = grants.resolveArtifactVersion(row);
      if (original && !isDeepStrictEqual(artifact, original)) continue;
      const consumer = grants.authenticatedConsumer(undefined, artifact);
      if (consumer.receiver !== '@conversation' || consumer.ticketId !== workRef) continue;
      const grantId = bind ? grants.issueBoundMaterialGrants(consumer, { artifacts: [artifact], writable: false })[0] : undefined;
      if (bind && !grantId || !grants.authorizeMaterialGrant({ ...consumer, artifact, grantId })?.grantId) continue;
      if (!indexes.has(instanceId)) {
        const dir = system?.manager?.instances?.get(instanceId)?.config?.stateDir;
        let tasks;
        try { if (dir) tasks = JSON.parse(readFileSync(join(dir, 'task-files.json'), 'utf8')).tasks; }
        catch { /* Old versions remain usable by path after the report changes. */ }
        indexes.set(instanceId, tasks);
      }
      const version = indexes.get(instanceId)?.[ticketId]?.versions?.find(item => item.assignmentId === assignmentId &&
        item.path === row.path && item.version?.bundle === row.bundle && item.version.sha256 === artifact.version.sha256);
      candidates.push({ artifact, workRef, finalizedAt, local: row.matterId === matter.id,
        title: typeof version?.title === 'string' ? version.title : undefined });
    } catch (error) {
      if (error.code !== 'MATERIAL_DENIED' && error.status !== 403) throw error;
    }
  }
  return candidates;
}

const textFileLimit = 2 * 1024 * 1024;
const replayLimits = { text: 8 * 1024 * 1024, edits: 200 };
const inspectLimit = () => conflict('这次成果核对超出限制，请缩小文件或分批交付。');
function inspectionBudget() {
  const deadline = performance.now() + 2000;
  return {
    buffer: Buffer.allocUnsafe(65536), bytes: 64 * 1024 * 1024, ...replayLimits,
    onLimit: inspectLimit,
    check() { if (performance.now() > deadline) inspectLimit(); },
    chargeText(size) {
      this.check();
      if (size > textFileLimit || size > this.text) inspectLimit();
      this.text -= size;
    },
  };
}

// Classify bytes independently of the reported tool and filename. The UTF-8
// decoder carries incomplete characters across chunks, even beyond the
// replay limit. Lack of a retained string does not establish binary content.
function inspectBytes(fd, budget, captureText) {
  budget.check();
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > budget.bytes) inspectLimit();
  const size = Number(before.size), hash = createHash('sha256');
  budget.bytes -= size;
  const capture = captureText && size <= textFileLimit;
  if (capture) budget.chargeText(size);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let text = '', binary = false;
  for (let offset = 0; offset < size;) {
    budget.check();
    const count = readSync(fd, budget.buffer, 0, Math.min(size - offset, budget.buffer.length), offset);
    if (!count) conflict('成果文件有变化，请重新核对。');
    const chunk = budget.buffer.subarray(0, count);
    hash.update(chunk);
    offset += count;
    if (binary) continue;
    if (chunk.includes(0)) { binary = true; continue; }
    try {
      const decoded = decoder.decode(chunk, { stream: offset < size });
      if (capture) text += decoded;
    } catch (error) {
      if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
      binary = true;
    }
  }
  const after = fstatSync(fd, { bigint: true });
  if (['dev','ino','size','mtimeNs','ctimeNs','nlink'].some(key => before[key] !== after[key]))
    conflict('成果文件有变化，请重新核对。');
  budget.check();
  return { size, sha256: hash.digest('hex'), binary, text: capture && !binary ? text : undefined };
}

// A material ref is scoped to this consumer and the complete immutable
// version (the same identity MaterialFetch uses in its verified receipt).
function materialRef({ instanceId, ticketId, assignmentId }, artifact) {
  const { path, sha256, size, bundle } = artifact.version;
  const identity = JSON.stringify([artifact.instanceId, artifact.ticketId, artifact.assignmentId, { path, sha256, size, bundle }]);
  return digest([instanceId, ticketId, assignmentId, identity]);
}

function readBoundOriginal(grants, binding, { artifact, sourceAssetId }, pulls, budget, captureText) {
  budget.check();
  if (artifact.version.size > budget.bytes) inspectLimit();
  const { instanceId: receiver, ticketId, assignmentId } = binding;
  const request = { receiver, ticketId, assignmentId, artifact };
  const initial = grants.authorizeMaterialGrant({ ...request, budget });
  const { immutablePath, grantId } = initial;
  const pull = pulls.find(row => {
    if (row.status !== 'ready' || !Number.isSafeInteger(row.verified) || row.verified <= 0 ||
        row.ticketId !== ticketId || row.assignmentId !== assignmentId ||
        row.pathsByRef?.[sourceAssetId] !== immutablePath) return false;
    const index = row.artifacts.findIndex(item => isDeepStrictEqual(item, artifact));
    return index >= 0 && row.direct?.[index]?.grantId === grantId && row.files?.[index]?.path === immutablePath &&
      materialRef(binding, row.files[index]) === sourceAssetId;
  });
  if (!pull) return;
  const fd = openSync(immutablePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const recheck = () => {
      budget.check();
      return grants.authorizeMaterialGrant({ ...request, grantId, fd, budget });
    };
    // Bind the classification to the same immutable version at the path
    // and both descriptor checks. A verified false means UTF-8, not unknown.
    let knownBinary;
    const validate = receipt => {
      const { verifiedSha256, verifiedSize, verifiedBinary } = receipt;
      if (receipt.grantId !== grantId || receipt.immutablePath !== immutablePath ||
          verifiedSha256 !== undefined && verifiedSha256 !== artifact.version.sha256 ||
          verifiedSize !== undefined && verifiedSize !== artifact.version.size ||
          verifiedBinary !== undefined && (typeof verifiedBinary !== 'boolean' ||
            knownBinary !== undefined && knownBinary !== verifiedBinary))
        conflict('原件有变化，请重新核对。');
      knownBinary ??= verifiedBinary;
      return verifiedSha256 === artifact.version.sha256 && verifiedSize === artifact.version.size &&
        typeof verifiedBinary === 'boolean';
    };
    const pathVerified = validate(initial), descriptorVerified = validate(recheck());
    const reuseInspection = pathVerified && descriptorVerified &&
      (knownBinary || !captureText || initial.verifiedSize > textFileLimit);
    const { sha256: sourceSha256, size, text, binary } = reuseInspection
      ? { sha256: initial.verifiedSha256, size: initial.verifiedSize, binary: knownBinary }
      : inspectBytes(fd, budget, captureText);
    if (knownBinary !== undefined && binary !== knownBinary) conflict('原件有变化，请重新核对。');
    knownBinary = binary;
    validate(recheck());
    if (size !== artifact.version.size || sourceSha256 !== artifact.version.sha256) return;
    const resource = 'ticket/' + ticketId + '/material/' + pull.stamp.revision + '.' + pull.stamp.id + '.' + sourceAssetId;
    return { text, size, binary, immutablePath, resource, sourceAssetId, sourceSha256, grantId, verified: pull.verified };
  } finally { closeSync(fd); }
}

// Shell execution reports a non-zero exit as a successful tool response
// with a status marker. A command that is still running proves nothing.
function completedTool(call, result, texts) {
  const { message, meta } = result;
  if (result.error || message?.isError !== false || meta?.denied || meta?.timedOut ||
      meta?.exitCode != null && meta.exitCode !== 0 || call.args.run_in_background) return false;
  if (!['bash', 'pwsh'].includes(call.name)) return true;
  return !texts.some(text => /(?:^|\n)\[(?:exit code: (?!0\])|timed out after |stopped: |killed by signal: |still running after |sandbox: file access denied)/i.test(text));
}

// A shell result can merely acknowledge launch. The native Session also
// registers foreground commands, which settle before their tool result.
function applyJobLifetimes(history, jobs, cwd, budget) {
  const byCall = new Map(), byJob = new Map(), registered = new Map();
  const settledByJob = new Map(), settledByCall = new Map();
  for (const step of history) {
    budget.check();
    if (step.callId) byCall.set(step.callId, step);
    if (step.jobId) byJob.set(step.jobId, step);
  }
  for (const job of jobs) {
    budget.check();
    const { jobId, callId } = job;
    if (job.type === 'job/settled') {
      if (jobId) settledByJob.set(jobId, job);
      if (callId) settledByCall.set(callId, job);
      continue;
    }
    const args = reportedArguments(job.args ?? job.toolCall?.arguments);
    const request = job.workdir != null || job.directory != null
      ? { workdir: job.workdir, directory: job.directory, ...args } : args;
    const observed = job.meta?.cwd ?? job.cwd ?? directoryPath(job.meta?.directory);
    let step = byCall.get(callId) ?? byJob.get(jobId);
    if (!step || registered.has(step) || step.start > job.index ||
        (job.kind === 'bash' || job.kind === 'pwsh') && job.kind !== step.name ||
        callId && step.callId !== callId || jobId && step.jobId && step.jobId !== jobId) {
      // A registration can survive a missing call or result in the snapshot.
      // Keep it as a possible writer, never as evidence of a conversion.
      step = { name: job.kind === 'pwsh' ? 'pwsh' : 'bash', callId, start: job.index, time: job.time,
        args: { command: job.command ?? job.label, ...args }, background: true, ok: false,
        ...resolveStepCwds(cwd, request, observed) };
      history.push(step);
    } else if (observed != null || (request?.workdir ?? request?.cwd ?? request?.directory) !== undefined) {
      // A registration can supply additional evidence about where the
      // process ran. It cannot erase a conflicting request or result.
      includeCwd(step, resolveStepCwds(cwd, request, observed));
    }
    step.rootCallId ??= job.rootCallId;
    step.observedCwd ||= observed;
    if (job.meta?.directory) step.jobDirectory = job.meta.directory;
    registered.set(step, job);
  }
  for (const step of history) {
    budget.check();
    const job = registered.get(step);
    if (!job && !step.jobId && !step.background && (step.notStarted || !step.args.run_in_background)) continue;
    // A registered process takes precedence over a dispatch error.
    delete step.notStarted;
    const jobId = job?.jobId ?? step.jobId;
    const settled = settledByJob.get(jobId) ?? settledByCall.get(step.callId);
    const matched = settled && settled.index > (job?.index ?? step.start) &&
      (!jobId || !settled.jobId || settled.jobId === jobId) &&
      (!step.callId || !settled.callId || settled.callId === step.callId) &&
      ['owner', 'kind', 'startedAt', 'rootCallId'].every(key =>
        job?.[key] == null || settled[key] == null || job[key] === settled[key]) &&
      (!settled.status || ['completed', 'failed', 'killed'].includes(settled.status)) &&
      settled.cause !== 'teardown' && settled.producerReported !== false;
    if (!matched) {
      step.end = Infinity;
      step.backgroundInFlight = true;
      step.ok = false;
      continue;
    }
    if (step.background || settled.index > step.end || settled.status && settled.status !== 'completed') step.ok = false;
    step.end = Math.max(step.end ?? step.start, settled.index);
    step.settledTime = settled.time;
  }
}

const preDispatchErrors = new Map([
  ['INVALID_ARGS', 'ToolArgsError'], ['UNKNOWN_TOOL', 'ToolNotFoundError'],
  ['ABORTED_BEFORE_DISPATCH', 'AbortError'],
]);

function reportedArguments(raw) {
  if (typeof raw === 'string' && Buffer.byteLength(raw) > replayLimits.text) return;
  try {
    const args = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (args && typeof args === 'object' && !Array.isArray(args)) return args;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

// A report is an observation point, never authorization. Associate each
// result with its call and distinguish concurrent calls from later ones.
function reportingWorker(native, { ticketId, assignmentId }) {
  if (!native || native.closed || native.closing || native.lifecycleStopping || native.isCurrent?.() === false) return;
  for (const [execution, invocation] of native.nativeInvocations ?? []) {
    const worker = native.bindings.get(invocation.sessionId);
    if (invocation.name !== 'orchestrator_report' || execution.name !== invocation.name || execution.parent ||
        execution.signal?.aborted || execution.arguments?.state !== 'ready' || worker?.role !== 'worker' || worker.parent ||
        execution.agent !== worker.agent || worker.assignmentId !== assignmentId || worker.policy?.ticketId !== ticketId ||
        worker.policy.assignmentId !== assignmentId || worker.toolInvocations?.get(execution.callId) !== invocation.name) continue;
    return { events: worker.agent.session.snapshotEvents(), cwd: worker.cwd,
      fileTarget: callId => workerFileTarget(worker.agent, ticketId, assignmentId, callId),
      shellTarget: callId => workerShellTarget(worker.agent, ticketId, assignmentId, callId),
      shellDirectories: budget => shellDirectories(native, worker, budget),
      artifacts: execution.arguments.artifacts, derivedFromAsset: execution.arguments.derivedFromAsset };
  }
}

// Only the host record and the correlated event envelope can supply
// identities. Tool arguments never attest their own effects. Keep native
// records, maps and nanosecond fields out of the serialized step digest.
const executionEvidence = Symbol('executionEvidence');
function addEventEvidence(step, event) {
  const { data } = event;
  const evidence = step[executionEvidence];
  for (const row of [event, data, data.meta, data.data, data.message, data.message?.meta]) {
    if (!row) continue;
    if (row.executionPath !== undefined) evidence.paths.push(row.executionPath);
    if (row.targetDir !== undefined) evidence.directories.push(row.targetDir);
    if (row.outputFile !== undefined) evidence.files.push(row.outputFile);
    if (row.afterFile !== undefined) evidence.files.push(row.afterFile);
    if (row.beforeFile !== undefined) (evidence.beforeFiles ??= []).push(row.beforeFile);
    if (row.targetProduced === false || row.produced === false) evidence.unchanged = true;
    if (Number.isSafeInteger(row.startTime)) evidence.startTime = Math.max(evidence.startTime ?? step.time, row.startTime);
    for (const hash of [row.outputHash, row.outputSha256, row.sha256]) {
      if (hash !== undefined) (step.outputDigests ??= []).push(hash);
    }
  }
}

function addLaunchEvidence(step, target) {
  const evidence = step[executionEvidence] ??= { paths: [], directories: [], files: [] };
  evidence.launch = target;
  if (target.outputDigests?.length) (step.outputDigests ??= []).push(...target.outputDigests);
  if (target.outputFile) evidence.files.push(target.outputFile);
  if (target.path && !target.prefixes) evidence.paths.push(target.path);
}

// The assignment root is known before interpreting any relative paths,
// including those of calls that have not yet produced a result.
function workerSteps({ events, cwd, shellDirectories, fileTarget, shellTarget }, budget) {
  const pending = new Map(), history = [], completed = [], jobs = [];
  for (const [index, { type, data, time, seq, sourceEventSeqs }] of events.entries()) {
    budget.check();
    if (type === 'job/registered' || type === 'job/settled') {
      jobs.push({ ...data, type, index, time,
        rootCallId: data.toolCall?.rootCallId ?? data.rootCallId,
        callId: data.toolCall?.callId ?? data.toolCallId ?? data.callId ?? data.toolCall?.rootCallId });
      continue;
    }
    if (type === 'tool/call') {
      if (data.name.startsWith('orchestrator_') && !readTools.has(data.name)) continue;
      const args = reportedArguments(data.arguments);
      if (!args && readOnlyTools.has(data.name)) continue;
      const step = { name: data.name, args: args ?? {}, time, start: index, end: undefined, rootCallId: data.rootCallId,
        callId: data.callId, ...resolveStepCwds(cwd, args), ok: false,
        [executionEvidence]: { paths: [], directories: [], files: [] } };
      addEventEvidence(step, events[index]);
      const target = fileTarget(data.callId);
      if (target) {
        addLaunchEvidence(step, target);
        step.executionPath = target.path;
        const conversion = structuredConversion(data.name, step.args);
        const requested = conversion?.output ?? args?.file_path ?? args?.path;
        step.conflictingRequest = target.name !== data.name || target.requested !== requested ||
          !!conversion && (conversion.ambiguous || typeof conversion.input !== 'string' ||
            toolPath(cwd, conversion.input) !== toolPath(null, target.input));
        const parentState = verifiedFileParent(target);
        if (parentState === 'unsafe') step.parentChanged = true;
        if (parentState === 'missing') step.parentMissing = true;
        if (parentState === 'directory' && !step.conflictingRequest) {
          step.matchesDirectory = dir => target.ancestors.some(entry => matchesAncestor(entry, dir));
        }
      }
      if (!args) {
        step.unparseableArgs = true;
        if (typeof data.arguments === 'string' && Buffer.byteLength(data.arguments) <= replayLimits.text)
          step.rawArguments = data.arguments;
      }
      // Even a failed or unfinished tool can change a file. Keep the full
      // call history separate from the results eligible to prove a read.
      history.push(step);
      pending.set(data.callId, { step, seq });
      continue;
    }
    if (type !== 'tool/result') continue;
    const id = data.message?.toolCallId ?? data.toolCallId ?? data.callId, call = pending.get(id);
    if (!call) continue;
    pending.delete(id);
    const { step } = call;
    step.end = index;
    const ends = [time, events[index].endTime, data.endTime, data.meta?.endTime].filter(Number.isSafeInteger);
    if (ends.length) step.endTime = Math.min(...ends);
    step.rootCallId ??= data.rootCallId;
    step.observedCwd = data.meta?.cwd ?? directoryPath(data.meta?.directory);
    step.resultDirectory = data.meta?.directory;
    Object.assign(step, resolveStepCwds(cwd, step.unparseableArgs ? undefined : step.args, step.observedCwd));
    // A read can return a document containing the shell's launch message.
    // Only tool status text can announce a job, never the bytes being read.
    const content = data.message?.content;
    const texts = readTools.has(step.name) ? [] : Array.isArray(content)
      ? content.map(block => block.text) : [content ?? data.text];
    for (const text of texts) {
      const marker = /(?:started|moved to) background job(?:\s+([\w.-]+))?/i.exec(text);
      if (marker) {
        step.background = true;
        step.jobId = marker[1];
        break;
      }
    }
    if (data.meta?.jobId) step.jobId = data.meta.jobId;
    const linked = Number.isSafeInteger(call.seq) && Array.isArray(sourceEventSeqs) && sourceEventSeqs.includes(call.seq);
    // The host validates the tool schema after parsing JSON. Only a
    // correlated pre-dispatch error proves the body never ran.
    if (!step.executionPath && linked && data.message?.isError === true && data.error?.name &&
        preDispatchErrors.get(data.error.code) === data.error.name &&
        data.meta?.exitCode == null && !data.meta?.timedOut && !shellTarget(id)) step.notStarted = true;
    step.ok = !step.unparseableArgs && Number.isSafeInteger(step.time) && linked && completedTool(step, data, texts);
    step.conversion = conversionArguments(step, budget);
    if (linked) addEventEvidence(step, events[index]);
    completed.push(step);
  }
  applyJobLifetimes(history, jobs, cwd, budget);
  verifyStepDirectories(history, cwd, shellDirectories, shellTarget, budget);
  return { history, completed: completed.filter(step => !step.notStarted) };
}

// Candidate probes share the inspection deadline. Keep a bounded local
// count so only the unique matching replay spends the report's allowance.
const replayLimit = Symbol('replayLimit');
function replayEdits(source, output, edits, budget) {
  let text = source.text, bytes = 0, steps = 0;
  for (const { args: { old_string, new_string, replace_all } } of edits) {
    budget.check();
    if (typeof old_string !== 'string' || !old_string || typeof new_string !== 'string') return false;
    const before = old_string.replaceAll('\r\n', '\n');
    const sample = text.slice(0, 4096);
    const crlf = (sample.split('\r\n').length - 1) * 2 > sample.split('\n').length - 1;
    const normalized = text.replaceAll('\r\n', '\n');
    // Count first. Reject expanding edits before allocating the replacement.
    let count = 0;
    for (let pos = normalized.indexOf(before); pos !== -1; pos = normalized.indexOf(before, pos + before.length)) {
      if (++count > 1 && replace_all !== true) return false;
      if ((count & 1023) === 0) budget.check();
    }
    if (!count || count * before.length === normalized.length) return false;
    const oldSize = Buffer.byteLength(old_string), newSize = Buffer.byteLength(new_string);
    if (++steps > replayLimits.edits || oldSize > textFileLimit || newSize > textFileLimit) return replayLimit;
    const after = new_string.replaceAll('\r\n', '\n');
    const size = Buffer.byteLength(normalized) + count * (Buffer.byteLength(after) - Buffer.byteLength(before));
    bytes += oldSize + newSize + size;
    if (size > textFileLimit || bytes > replayLimits.text) return replayLimit;
    text = normalized.replaceAll(before, after.replaceAll('$', '$$$$'));
    if (crlf) {
      const extra = text.length - text.replaceAll('\n', '').length;
      bytes += extra;
      if (size + extra > textFileLimit || bytes > replayLimits.text) return replayLimit;
      text = text.replaceAll('\n', '\r\n');
    }
  }
  budget.check();
  return text === output.text && { edits: steps, text: bytes };
}

// Only a single foreground invocation with literal arguments can attest
// its input and output. Don't infer either from a comment, a second command,
// inline interpreter code, or a quoted fragment inside an unrelated argument.
function processingArguments(command, budget) {
  if (typeof command !== 'string' || /[\r\n]/.test(command.trim())) return;
  const words = [];
  const literal = /(?:'[^']*'|"[^"$\x60]*"|[^\s"'#$\x60;&|<>()\\])+/gy;
  command = command.trim();
  for (let pos = 0; pos < command.length;) {
    if ((words.length & 255) === 0) budget.check();
    if (command[pos] === '#') break;
    literal.lastIndex = pos;
    const token = literal.exec(command);
    if (!token) return;
    words.push(token[0].replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
    pos = literal.lastIndex;
    if (pos < command.length && !/\s/.test(command[pos])) return;
    while (pos < command.length && /\s/.test(command[pos])) pos++;
  }
  return words;
}

// Parse the roles once, before deciding whether this event touched the
// deliverable. Merely finding two paths in a tool call is not evidence.
const converterNames = new Set(['sips', 'magick', 'convert', 'ffmpeg', 'qpdf', 'gs', 'pdftoppm',
  'cwebp', 'dwebp', 'avifenc', 'pngquant', 'oxipng', 'jpegtran']);
function converterArguments(command, budget) {
  const words = processingArguments(command, budget);
  if (!words?.length) return;
  const program = words.shift().split(/[\\/]/).at(-1).replace(/\.exe$/i, '').toLowerCase();
  if (!converterNames.has(program) ||
      words.some(word => /^(?:--?(?:version|help|check|verify|show-.*|list-.*)|-h)(?:=|$)/i.test(word))) return;

  if (program === 'magick' || program === 'convert') {
    if (program === 'magick' && words[0] === 'convert') words.shift();
    const input = words.shift(), output = words.pop();
    if (!input || input.startsWith('-') || !words.length) return;
    for (let i = 0; i < words.length; i++) {
      if (/^(?:-(?:strip|auto-orient|flip|flop|trim|negate)|\+repage)$/.test(words[i])) continue;
      if (!/^-(?:resize|crop|thumbnail|quality|scale|format|rotate|extent|sample|resample|colorspace|depth|blur|sharpen|compress|background|gravity|filter)$/.test(words[i]) ||
          !words[++i]) return;
    }
    return { input, output };
  }

  if (program === 'ffmpeg') {
    const output = words.pop();
    let input;
    for (let i = 0; i < words.length; i++) {
      const flag = words[i];
      if (/^-(?:y|n|hide_banner|nostdin|nostats|an|vn|sn|dn|shortest|re|copyts)$/.test(flag)) continue;
      // An informational flag such as -filters takes no output. Only
      // consume values belonging to known conversion options.
      if (!/^-(?:i|f|vf|af|filter|filter_complex|map|map_metadata|metadata|c|codec|vcodec|acodec|b|q|crf|preset|tune|r|s|ss|t|to|ar|ac|frames|vframes|pix_fmt|movflags|threads|loglevel|v|framerate|loop|compression_level|fps_mode)(?::[\w:]+)?$/.test(flag) ||
          !words[i + 1]) return;
      const value = words[++i];
      if (flag === '-f' && value === 'null') return;
      if (flag === '-i') {
        if (input) return;
        input = value;
      }
    }
    return { input, output };
  }

  const sips = program === 'sips';
  const flagged = sips || /^(?:cwebp|dwebp|pngquant|oxipng|jpegtran)$/.test(program);
  const outputFlags = sips ? ['--out', '-o'] : flagged ? ['-o', '--output', '--out'] : ['--output'];
  let input, output;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '--') {
      // Everything after -- is positional, including strings that look
      // like output options. Only a final, single input can follow it.
      if (input || !output || i + 2 !== words.length) return;
      input = words[++i];
      continue;
    }
    if (sips && /^(?:-g|--getProperty|--verify)(?:=|$)/i.test(word)) return;
    // oxipng -o <level> is an optimization setting, not its destination.
    if (program === 'oxipng' && word === '-o' && /^(?:[0-6]|max)$/.test(words[i + 1])) { i++; continue; }
    if (outputFlags.includes(word)) {
      if (output || (!flagged && !input) || !words[i + 1]) return;
      output = words[++i];
    } else if ((program === 'gs' && word.startsWith('-sOutputFile=')) || (!flagged && word.startsWith('--output='))) {
      if (output || !input) return;
      output = word.slice(word.indexOf('=') + 1);
    } else if (program === 'gs' && word === '-q') {
      continue;
    } else if (/^(?:-z|--resampleHeightWidth|--padToHeightWidth|--cropToHeightWidth|-s|--setProperty|-resize)$/.test(word)) {
      i += 2;
    } else if (/^(?:-Z|--resampleHeightWidthMax|--resampleWidth|--resampleHeight|--rotate|-r|--flip|-f|-q|-m|--quality|--speed|--min|--max|--strip|-quality|-rotate|-scale-to|-scale-to-x|-scale-to-y|-l)$/.test(word)) {
      i++;
    } else if (/^(?:-quiet|-lossless|-mt|-progressive|-optimize|-strip|-png|-jpeg|-singlefile|--linearize|--compress-streams=.*|--object-streams=.*|--force|--skip-if-larger|-d[\w=]+|-sDEVICE=\w+)$/.test(word)) {
      continue;
    } else if (word.startsWith('-') || output && !flagged) return;
    else if (!input) input = word;
    else if (!flagged && program !== 'gs' && i === words.length - 1) output = word;
    else return;
    if (i >= words.length) return;
  }
  return { input, output };
}

const readTools = new Set(['read', 'read_image', 'orchestrator_read']);
// A search cannot write an output, but it cannot attest a source read either.
const readOnlyTools = new Set([...readTools, 'glob', 'grep', 'search', 'list', 'ls', 'list_files',
  'web_fetch', 'web_search', 'read_project_repository', 'batch_read_project_repository',
  'search_project_repository', 'list_project_repository_tree']);
function conversionArguments({ name, args }, budget) {
  if (name === 'bash' || name === 'pwsh') return converterArguments(args.command, budget);
  return structuredConversion(name, args);
}

// Resolve native paths without ever borrowing the service process's cwd.
// A Windows drive path can also occur in a PowerShell event on another host.
const absoluteToolPath = path => posix.isAbsolute(path) || /^[a-z]:\//i.test(path);
function toolPath(cwd, path) {
  const value = path.replaceAll('\\', '/');
  return !cwd || absoluteToolPath(value) ? posix.normalize(value) : posix.join(cwd.replaceAll('\\', '/'), value);
}

// A shell can follow a link before interpreting "..". Keep the lexical
// spelling too, since some tools normalize their arguments before opening.
function resolvePhysicalPath(baseDir, rawInput, inspectLeafDir = false) {
  const value = rawInput.replaceAll('\\', '/');
  const raw = !baseDir || absoluteToolPath(value) ? value : baseDir.replaceAll('\\', '/') + '/' + value;
  const lex = toolPath(null, raw);
  if (raw.length > 32767 || raw.includes('\0')) return { paths: [lex], ambiguous: true };
  if (!isAbsolute(raw)) return { paths: [lex], physical: lex, ambiguous: false };
  const root = parse(raw).root;
  let current = root, linkChangedNs = 0n, dirCreatedNs = 0n, hops = 0, followedLeaf = false;
  const traversed = [], dirStats = [];
  const base = baseDir && toolPath(null, baseDir);
  try {
    const pending = raw.slice(root.length).split('/').reverse();
    while (pending.length) {
      const part = pending.pop();
      if (!part || part === '.') continue;
      if (part === '..') {
        // A missing component here cannot be treated as a syntactic "..".
        const real = realpathSync.native(current);
        if (!statSync(real).isDirectory()) return { paths: [lex], ambiguous: true };
        current = dirname(real);
        continue;
      }
      current += (current.endsWith('/') ? '' : '/') + part;
      // Neither a later ".." nor another link must hide an intermediate
      // link's replacement time. Follow the raw target before the suffix.
      const directory = inspectLeafDir || pending.length > 0;
      // A tool may name a not-yet-created file. A missing parent or
      // dangling link cannot establish a destination for that file.
      const info = directory || followedLeaf
        ? lstatSync(current, { bigint: true })
        : lstatSync(current, { bigint: true, throwIfNoEntry: false });
      if (!info) break;
      if (info.isSymbolicLink()) {
        if (++hops > 40) return { paths: [lex], ambiguous: true };
        traversed.push(current);
        if (info.ctimeNs > linkChangedNs) linkChangedNs = info.ctimeNs;
        if (!pending.length) followedLeaf = true;
        const target = readlinkSync(current).replaceAll('\\', '/');
        const origin = parse(target).root;
        current = origin || dirname(current);
        pending.push(...target.slice(origin.length).split('/').reverse());
      } else if (directory || info.isDirectory()) {
        if (!info.isDirectory()) return { paths: [lex], ambiguous: true };
        if (base && (base === current || base.startsWith(current + '/'))) continue;
        traversed.push(current);
        // A cleanup names the parent as the last component. Include it in
        // mutation checks without treating it as its own ancestor.
        if (!directory) continue;
        // A link can have been replaced with a directory of the same
        // name. Keep birth distinct from later directory content changes.
        const { birthtimeNs = 0n, mtimeNs = 0n, ctimeNs = 0n } = info;
        const parentPath = posix.dirname(current);
        const parentCtimeNs = parentPath === current ? 0n :
          lstatSync(/^[A-Za-z]:$/.test(parentPath) ? parentPath + '/' : parentPath, { bigint: true }).ctimeNs;
        dirStats.push({ path: current, dev: info.dev, ino: info.ino, birthtimeNs, mtimeNs, ctimeNs, parentPath, parentCtimeNs });
        if (birthtimeNs > dirCreatedNs) dirCreatedNs = birthtimeNs;
        if (ctimeNs > dirCreatedNs) dirCreatedNs = ctimeNs;
      }
    }
    const physical = toolPath(null, inspectLeafDir ? realpathSync.native(lex) : current);
    if (inspectLeafDir && physical !== toolPath(null, current)) return { paths: [lex], ambiguous: true };
    return { paths: [...new Set([lex, physical])], physical, ambiguous: false, traversed, dirStats, dirCreatedNs,
      linkChangedNs, linkChangedAt: Number(linkChangedNs / 1_000_000n) };
  } catch {
    // Broken links, loops and inaccessible parents cannot prove separation.
    return { paths: [lex], ambiguous: true };
  }
}

const directoryHash = /^[a-f0-9]{64}$/;
function directoryPath(value) {
  const path = typeof value === 'string' ? value : value?.cwd ?? value?.path;
  return typeof path === 'string' && !directoryHash.test(path) ? path : undefined;
}

function includeCwd(step, scope) {
  step.cwdAliases = [...new Set([...step.cwdAliases, ...scope.cwdAliases])];
  step.traversed.push(...scope.traversed);
  step.dirStats.push(...scope.dirStats);
  if (scope.dirCreatedNs > step.dirCreatedNs) step.dirCreatedNs = scope.dirCreatedNs;
  if (scope.linkChangedNs > step.linkChangedNs) step.linkChangedNs = scope.linkChangedNs;
  step.linkChangedAt = Math.max(step.linkChangedAt, scope.linkChangedAt);
  step.ambiguousCwd ||= scope.ambiguousCwd;
  if (scope.conflictingCwds || scope.physicalCwd && step.physicalCwd && scope.physicalCwd !== step.physicalCwd)
    step.conflictingCwds = true;
}

// Native shell recovery persists the physical path and device/inode as
// digests. Read completed as well as pending attempts, without changing
// their recovery state. Only the reporting session can supply evidence.
function shellDirectories(native, worker, budget) {
  const records = new Map(), db = native.journal?.db;
  if (db?.isOpen && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shell_attempts_v1'").get()) {
    for (const { value } of db.prepare('SELECT value FROM shell_attempts_v1 WHERE session=?').iterate(worker.id)) {
      budget.check();
      const row = JSON.parse(value);
      if (row.sessionId !== worker.id || row.ticketId !== worker.policy.ticketId ||
          row.assignmentId !== worker.assignmentId || !row.callId) continue;
      const rows = records.get(row.callId) ?? [];
      rows.push(row);
      records.set(row.callId, rows);
    }
  }
  return step => {
    const matches = (records.get(step.callId) ?? []).filter(row => row.name === step.name &&
      (!step.rootCallId || row.rootCallId === step.rootCallId));
    for (const source of [native.shellRecovery, worker.shellRecovery]) {
      if (!source) continue;
      for (const id of new Set([step.callId, step.rootCallId].filter(Boolean))) {
        const row = source.get?.(id) ?? source[id];
        if (row && (!row.sessionId || row.sessionId === worker.id) &&
            (!row.ticketId || row.ticketId === worker.policy.ticketId) &&
            (!row.assignmentId || row.assignmentId === worker.assignmentId)) matches.push(row);
      }
    }
    return matches.map(row => row.directory ?? row.cwd ?? row);
  };
}

function matchesDirectory(path, evidence) {
  if (!path || !directoryHash.test(evidence?.path)) return false;
  try {
    const real = realpathSync.native(path);
    if (digest(process.platform === 'win32' ? real.toLowerCase() : real) !== evidence.path) return false;
    const info = statSync(real, { bigint: true });
    return info.isDirectory() && (!evidence.file || evidence.file === digest([String(info.dev), String(info.ino)]));
  } catch { return false; }
}

function sameExecutionDirectory(path, recorded) {
  if (!path || !recorded) return false;
  try {
    const real = realpathSync.native(path);
    if (real !== recorded.path) return false;
    const info = lstatSync(real, { bigint: true });
    return info.isDirectory() && String(info.dev) === recorded.dev && String(info.ino) === recorded.ino;
  } catch { return false; }
}

function verifiedFileParent(target) {
  const { anchor, parent, postParent } = target;
  if (target.parentChanged || !sameExecutionDirectory(anchor?.requestedDir, anchor) ||
      target.ancestors.some(entry => !sameWorkerEntry(entry))) return 'unsafe';
  const state = workerParentState(target);
  const recorded = parent ?? postParent;
  if (!recorded) return state === 'missing' ? 'missing' : 'unsafe';
  if (state !== 'directory') return 'unsafe';
  return recorded === anchor || sameExecutionDirectory(dirname(target.path), recorded) ? 'directory' : 'unsafe';
}

const normalizeToolPath = path => path.normalize('NFC').toLowerCase().replace(/\/$/, '');

// A link mutation acts on the entry in its parent, not on the final
// component's referent. Keep both lexical and traversed parent spellings.
function directoryEntryPaths(base, value, parent) {
  const arg = value.replaceAll('\\', '/');
  parent ??= resolvePhysicalPath(base, posix.dirname(arg));
  if (parent.ambiguous) return;
  const leaf = posix.basename(arg);
  return [toolPath(base, arg), ...parent.paths.map(dir => toolPath(dir, leaf))].map(normalizeToolPath);
}

// A completed cleanup cannot have changed the meaning of later paths.
// Resolve literal operands only after gathering the execution directories.
function pathMutation(step, budget) {
  if (step.notStarted || readOnlyTools.has(step.name)) return;
  const shell = step.name === 'bash' || step.name === 'pwsh';
  let command = shell ? step.args.command : step.name;
  const end = step.end ?? Infinity;
  if (shell && (step.unparseableArgs || typeof command !== 'string')) return { end };
  if (!/\b(?:ln|unlink|rm|rmdir|mv|rename)\b|\bfs\..*?(?:symlink|unlink|rename)/i.test(command)) return;
  if (step.unparseableArgs || /[*?$%{}\[\]]/.test(command)) return { end };
  const move = shell && directoryChange.exec(command);
  if (move) command = command.slice(move[0].length);
  if (shell && /\b(?:cd|pushd)\s+/i.test(command)) return { end };
  const words = shell && processingArguments(command, budget);
  if (shell && !/^(?:ln|unlink|rm|rmdir|mv|rename)$/i.test(posix.basename(words?.[0] ?? ''))) return { end };
  const paths = shell ? words.slice(1) : Object.values(step.args);
  if (!paths?.length) return { end };
  const bases = step.ambiguousCwd || step.conflictingCwds ? [] :
    move ? [movedDirectory(step.cwd, move)] : step.cwdAliases;
  const names = new Set(), targets = new Set();
  let flags = true;
  for (const path of paths) {
    budget.check();
    if (typeof path !== 'string' || !path || /[*?$%{}\[\]]/.test(path)) return { end };
    if (flags && path === '--') { flags = false; continue; }
    if (flags && path.startsWith('-')) {
      if (path.includes('=')) return { end };
      continue;
    }
    names.add(posix.basename(normalizeToolPath(toolPath(null, path))));
    for (const base of bases) {
      budget.check();
      const entries = directoryEntryPaths(base, path);
      if (!entries) return { end };
      for (const entry of entries) targets.add(entry);
    }
  }
  if (targets.size) return { end, targets };
  return names.size ? { end, names } : { end };
}

function sameFileId(first, second) {
  return String(first.dev) === String(second.dev) && String(first.ino) === String(second.ino);
}

function matchesAncestor(entry, dir) {
  return entry?.directory && !entry.link && !entry.unsafe && toolPath(null, entry.path) === dir.path &&
    sameFileId(entry, dir) && entry.birthtimeNs === String(dir.birthtimeNs);
}

function shellPrefix(recorded, path) {
  const key = posix.relative(toolPath(null, recorded.path), path);
  return recorded.prefixes.get(key);
}

function shellEntryName(recorded, name, budget) {
  if (recorded.entries.has(name) || recorded.named.has(name)) return name;
  // macOS and Windows can return a different spelling of the same name.
  const key = normalizeToolPath(name);
  for (const child of recorded.entries.keys()) {
    budget.check();
    if (normalizeToolPath(child) === key) return child;
  }
  return name;
}

function shellEntryChanged(recorded, path, budget) {
  const root = normalizeToolPath(toolPath(null, recorded.path));
  return path.traversed?.some(dir => {
    budget.check();
    const prefix = shellPrefix(recorded, dir);
    if (prefix) return !sameWorkerEntry(prefix);
    if (normalizeToolPath(posix.dirname(dir)) !== root) return false;
    const name = shellEntryName(recorded, posix.basename(dir), budget);
    const entry = recorded.entries.get(name), target = recorded.named.get(name);
    if (target === null) return true;
    if (!entry) return recorded.entriesComplete === false;
    try {
      const now = lstatSync(dir, { bigint: true });
      if (entry.link !== now.isSymbolicLink() || !sameFileId(entry, now)) return true;
      return target !== undefined && !sameFileId(target, entry.link ? statSync(dir, { bigint: true }) : now);
    } catch { return true; }
  });
}

function shellDirectoryMatches(recorded, dir, budget) {
  const prefix = shellPrefix(recorded, dir.path);
  if (prefix) return matchesAncestor(prefix, dir);
  if (recorded.ancestors.some(entry => matchesAncestor(entry, dir))) return true;
  const root = normalizeToolPath(toolPath(null, recorded.path));
  if (normalizeToolPath(dir.path) === root) return sameFileId(recorded, dir);
  if (normalizeToolPath(dir.parentPath) !== root) return false;
  const name = shellEntryName(recorded, posix.basename(dir.path), budget);
  const entry = recorded.entries.get(name);
  return entry?.link === false && sameFileId(entry, dir);
}

// A literal mkdir can only prepare the converter's own verified destination.
// Do not infer a conversion from an arbitrary shell chain or a session log.
function conversionWithNewParent(recorded, budget) {
  if (typeof recorded.command !== 'string') return;
  const match = /^\s*mkdir\s+-p\s+([^\r\n;&|]+?)\s*&&\s*([^\r\n;&|]+)$/.exec(recorded.command);
  if (!match) return;
  const args = processingArguments(match[1], budget);
  if (args?.length !== 1 || !args[0] || /[*?$%{}\[\]]/.test(args[0])) return;
  const directory = toolPath(recorded.path, args[0]);
  const parent = shellPrefix(recorded, directory);
  if (!parent?.directory || !parent.createdDuringCall || !sameWorkerEntry(parent)) return;
  const conversion = converterArguments(match[2], budget);
  if (conversion?.output && posix.dirname(toolPath(recorded.path, conversion.output)) === directory) return conversion;
}

function verifyStepDirectories(history, cwd, shellDirectories, shellTarget, budget) {
  const shell = step => step.name === 'bash' || step.name === 'pwsh';
  const confirmed = new Set();
  const snapshots = new Map();
  let lookup;
  for (const step of history) {
    if (step.notStarted || readOnlyTools.has(step.name)) continue;
    budget.check();
    const evidence = [step.resultDirectory, step.jobDirectory];
    let observed = !!step.observedCwd && step.cwd === step.physicalCwd;
    if (shell(step)) {
      const recorded = shellTarget(step.callId);
      if (recorded) {
        if (recorded.name !== step.name || recorded.command !== step.args.command ||
            !sameExecutionDirectory(step.physicalCwd, recorded) ||
            recorded.ancestors.some(entry => !sameWorkerEntry(entry)))
          step.ambiguousCwd = true;
        else {
          addLaunchEvidence(step, recorded);
          if (step.ok && !step.conversion) step.conversion = conversionWithNewParent(recorded, budget);
          observed = true;
          snapshots.set(step, recorded);
        }
      }
      lookup ??= shellDirectories(budget);
      evidence.push(...lookup(step));
    }
    for (const directory of evidence) {
      if (!directory) continue;
      const actual = directoryPath(directory);
      if (actual) {
        if (actual !== step.observedCwd) includeCwd(step, resolveStepCwds(cwd, step.args, actual));
      } else if (!matchesDirectory(step.physicalCwd, directory)) step.ambiguousCwd = true;
      else observed = true;
    }
    if (observed) confirmed.add(step);
  }
  const changes = history.map(step => pathMutation(step, budget)).filter(Boolean);
  for (const step of history) {
    if (step.notStarted) continue;
    budget.check();
    const recorded = snapshots.get(step);
    if (recorded) step.matchesDirectory = dir => shellDirectoryMatches(recorded, dir, budget);
    step.pathChanged = path => (recorded && shellEntryChanged(recorded, path, budget)) || changes.some(change => {
      budget.check();
      if (change.end <= step.start) return false;
      if (!change.targets && !change.names) return true;
      return path.traversed?.some(dir => {
        const d = normalizeToolPath(dir);
        if (!change.targets) return change.names.has(posix.basename(d));
        for (const target of change.targets) {
          budget.check();
          if (d === target || d.startsWith(target + '/')) return true;
        }
        return false;
      });
    });
    const request = step.args.workdir ?? step.args.cwd ?? step.args.directory;
    if (readOnlyTools.has(step.name) || confirmed.has(step) || step.ambiguousCwd || request == null && !step.linkChangedAt) continue;
    // A command can replace a link with a normal directory as well.
    if (step.pathChanged(step)) step.ambiguousCwd = true;
    if (step.linkChangedAt) {
      // Session times have millisecond precision. A link created in that
      // same tick cannot establish that a possible overwrite was disjoint.
      if (!Number.isSafeInteger(step.time) || Math.floor(step.linkChangedAt) > step.time) step.ambiguousCwd = true;
      else if (Math.floor(step.linkChangedAt) === step.time) step.sameTickLink = true;
    }
  }
}

function resolveStepCwds(workerCwd, args, metaCwd) {
  const reqDir = args?.workdir ?? args?.cwd ?? args?.directory;
  const directory = value => {
    if (typeof value !== 'string' || !value.trim()) return;
    // workerShellAccess runs realpathSync.native(resolve(workspace, requested)).
    // Only the arguments of the launched process traverse links before "..".
    return resolvePhysicalPath(null, toolPath(workerCwd, value), true);
  };
  const requested = directory(reqDir), observed = directory(metaCwd);
  const primary = observed ?? requested ?? directory(workerCwd);
  const cwdAliases = [...new Set([...primary.paths, ...(requested?.paths ?? [])])];
  const conflictingCwds = !!(observed?.physical && requested?.physical && observed.physical !== requested.physical);
  const ambiguousCwd = primary.ambiguous || !!requested?.ambiguous || !args && !observed ||
    reqDir !== undefined && !requested || metaCwd != null && !observed;
  const linkChangedNs = (requested?.linkChangedNs ?? 0n) > (primary.linkChangedNs ?? 0n)
    ? requested.linkChangedNs : primary.linkChangedNs ?? 0n;
  const scopes = requested && observed ? [observed, requested] : [primary];
  const dirCreatedNs = (requested?.dirCreatedNs ?? 0n) > (primary.dirCreatedNs ?? 0n)
    ? requested.dirCreatedNs : primary.dirCreatedNs ?? 0n;
  return { cwd: primary.paths[0], cwdAliases, physicalCwd: primary.physical, conflictingCwds, ambiguousCwd,
    traversed: scopes.flatMap(path => path.traversed ?? []), dirStats: scopes.flatMap(path => path.dirStats ?? []), dirCreatedNs,
    linkChangedNs, linkChangedAt: Number(linkChangedNs / 1_000_000n) };
}

// The command clock only records milliseconds. Within a tick, compare
// the link identity with the modification time of the actual report file.
function uncertainPath(step, path, mtimeNs, target, conversion) {
  if (path.ambiguous || step?.parentChanged) return true;
  if (step?.pathChanged?.(path)) return true;
  if (path.linkChangedNs > 0n && (
      !Number.isSafeInteger(step.time) || path.linkChangedAt > step.time || path.linkChangedNs > mtimeNs)) return true;
  if (!target || !path.dirStats?.length) return false;
  const declared = step.conversion?.output;
  const isDestination = typeof declared === 'string' && path.physical === toolPath(step.physicalCwd, declared);
  const proof = isDestination && conversion?.file === path.physical ? conversion : undefined;
  let exists;
  for (const dir of path.dirStats) {
    if (target.startsWith(dir.path + '/')) continue;
    // A sibling's presence in the report says nothing about where this
    // call ran. Only launch or result evidence can establish separation.
    if (isDestination && !directoryExistedForCall(step, dir)) return true;
    if (step.ok && (step.matchesDirectory?.(dir) || proof?.fileAttested || proof?.directories.has(dir.path))) continue;
    if (isDestination && dir.ctimeNs > mtimeNs) return true;
    if (exists === undefined) {
      try {
        exists = !!path.physical && !!lstatSync(path.physical, { bigint: true, throwIfNoEntry: false });
      } catch { return true; }
    }
    if (dir.birthtimeNs > mtimeNs) return true;
    const changed = dir.ctimeNs > mtimeNs || Number(dir.ctimeNs / 1_000_000n) >= step.time;
    // A failed call cannot establish a separate write. Adding a decoy can
    // equalize the directory clocks, but moving it also changes its parent.
    if (changed && (!step?.ok || dir.parentCtimeNs > mtimeNs &&
        Number(dir.parentCtimeNs / 1_000_000n) >= step.time)) return true;
    if (!exists) {
      if (changed || Number(dir.birthtimeNs / 1_000_000n) >= step.time) return true;
    } else if (changed && (dir.ctimeNs > dir.mtimeNs || dir.path !== posix.dirname(path.physical))) {
      // Moving an existing directory preserves its birth time. Creating a
      // sibling file can change both clocks on its immediate parent alone.
      return true;
    }
  }
  return false;
}

// The native adapter calls resolve(workspace, requested) before realpath.
// Shell argument traversal has the opposite ordering for an embedded "..".
function nativeFilePath(step) {
  const request = step.args.file_path ?? step.args.path;
  if (step.parentChanged || step.conflictingRequest || step.ambiguousCwd || step.conflictingCwds || !step.physicalCwd ||
      typeof request !== 'string' || !request) return;
  const path = resolvePhysicalPath(null, toolPath(step.physicalCwd, request));
  if (step.executionPath && toolPath(null, step.executionPath) !== path.physical) return;
  return path;
}

function targetsOutput(step, file, mtimeNs, materials) {
  const { name, physicalCwd, conversion, ambiguousCwd, conflictingCwds } = step;
  // Ambiguous calls still fence every possible destination below. They
  // cannot establish which file a transformation actually produced.
  if (ambiguousCwd || conflictingCwds || !physicalCwd || uncertainPath(step, step, mtimeNs)) return false;
  // inspectOutputs has already checked the real path of this file.
  const target = toolPath(null, file);
  const physical = path => {
    const result = resolvePhysicalPath(physicalCwd, path);
    if (!uncertainPath(step, result, mtimeNs)) return result.physical;
  };
  // Writes must remain visible so an overwrite invalidates earlier evidence.
  if (name === 'edit' || name === 'write') {
    const path = nativeFilePath(step);
    return !!path && path.physical === target && !uncertainPath(step, path, mtimeNs);
  }
  const { input, output } = conversion ?? {};
  if (typeof input !== 'string' || !input || typeof output !== 'string' || !output) return false;
  // A material resource is a grant-scoped identifier. Inspect the host
  // file bound to that resource, never a worker-relative ticket/ path.
  const source = physical(materials.get(input) ?? input);
  return !!source && source !== target && physical(output) === target;
}

// A directory change makes relative destinations uncertain. Only peel off
// a single literal directory change for the disjoint-write check, never
// for the positive evidence parser.
const directoryChange = /^\s*(?:cd|pushd)[ \t]+(?:--[ \t]+)?('[^'\r\n]+'|"[^"$\x60\r\n]+"|[^\s"'#$\x60;&|<>()\\]+)[ \t]*(?:&&|;)[ \t]*/i;
function movedDirectory(cwd, move) {
  const arg = move[1];
  const value = /^['"]/.test(arg) ? arg.slice(1, -1) : arg;
  return !cwd || absoluteToolPath(value) ? value : cwd + '/' + value;
}

// A successful transform does not vouch for bytes a later command may
// have replaced. Only accept literal, demonstrably unrelated shell work.
function unrelatedShell(step, matcher, budget) {
  let { command } = step.args;
  if (typeof command !== 'string') return false;
  const move = directoryChange.exec(command);
  if (move) command = command.slice(move[0].length);
  const dir = move ? null : step.cwd;
  const fallback = move ? movedDirectory(step.cwd, move) : step.cwd;
  const disjoint = (path, entryOnly = false) => {
    if (!path || /^[-~]/.test(path) || /[*?$%{}\[\]]/.test(path)) return false;
    if (!dir && !absoluteToolPath(toolPath(null, path)) && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)) return false;
    if (entryOnly && !/[\\/]$/.test(path)) return matcher.unrelatedEntry(path, dir ?? fallback);
    return !matcher.path(path, dir, true, fallback);
  };
  const conversion = move ? converterArguments(command, budget) : step.conversion;
  if (conversion?.input && conversion.output) return disjoint(conversion.output);
  const words = processingArguments(command, budget);
  if (!words?.length) {
    // Allow a simple redirect to a separate literal file. Neither side
    // may contain another command, substitution or redirection.
    const redirect = /^([^<>]+)>>?([^<>]+)$/.exec(command);
    if (!redirect) return false;
    const from = processingArguments(redirect[1], budget), to = processingArguments(redirect[2], budget);
    return ['cat', 'echo', 'printf'].includes(from?.[0]) && to?.length === 1 && disjoint(to[0]);
  }
  const program = words.shift().replace(/^\/(?:usr\/)?bin\//, '');
  if (/^(?:pwd|ls|cat|head|tail|wc|stat|diff|cmp|shasum|sha256sum|echo|true|false|Get-Content|Get-Item|Get-FileHash)$/.test(program))
    return true;
  // A two-argument format conversion can be unrelated to this output,
  // even though it lacks the transformation flags needed to prove reuse.
  if (['cp', 'mv', 'install', 'magick', 'convert'].includes(program)) return words.length === 2 && words.every(word => disjoint(word));
  if (['rm', 'rmdir', 'unlink'].includes(program)) {
    while (/^-[frR]+$/.test(words[0])) words.shift();
    return words.length > 0 && words.every(word => disjoint(word, program !== 'rmdir'));
  }
  if (program === 'tee') return words.length === 1 && disjoint(words[0]);
  if (program === 'dd') {
    const destinations = words.filter(word => word.startsWith('of='));
    return destinations.length === 1 && disjoint(destinations[0].slice(3));
  }
  return false;
}

// Compare every known spelling first. Unknown working directories also
// need a relative suffix check. An unresolved link leaves only the name.
function outputMatcher(cwd, file, step, mtimeNs, conversion) {
  const normalize = normalizeToolPath;
  const output = resolvePhysicalPath(cwd, file);
  const targets = output.paths.map(normalize);
  const ambiguousCwd = step && (step.ambiguousCwd || step.sameTickLink || uncertainPath(step, step, mtimeNs));
  function path(value, dir, ancestor = false, fallback = cwd) {
    if (!value) return false;
    const relativePath = !absoluteToolPath(value.replaceAll('\\', '/'));
    const unknown = !dir && relativePath;
    const base = unknown ? fallback : dir;
    const paths = [resolvePhysicalPath(base, value), resolvePhysicalPath(null, toolPath(base, value))];
    const candidates = paths.flatMap(input => input.paths).map(normalize);
    const suffix = unknown && '/' + normalize(toolPath(null, value));
    return targets.some(target => {
      if (suffix && (target.endsWith(suffix) || ancestor && target.includes(suffix + '/'))) return true;
      if (candidates.some(candidate => candidate === target || ancestor && target.startsWith(candidate + '/'))) return true;
      if (!candidates.some(candidate => posix.basename(candidate) === posix.basename(target))) return false;
      if (ambiguousCwd && relativePath ||
          paths.some(input => uncertainPath(step, input, mtimeNs, toolPath(null, file), conversion))) return true;
      // A bounded scan need not contain the other report's directory. Both
      // path interpretations must agree on this call's pinned destination.
      if (conversion && paths.every(input => input.physical === conversion.file &&
          (conversion.fileAttested || input.dirStats?.some(dir =>
            dir.path === posix.dirname(conversion.file) && step.matchesDirectory?.(dir))))) return false;
      return uncertainPath(step, output, mtimeNs);
    });
  }
  return {
    path,
    executed(value) {
      const canonical = toolPath(null, value);
      // A failed mkdir can leave the verified suffix absent. There is no
      // leaf to resolve in that case, but the actual absolute path is known.
      if (step.parentMissing) return targets.includes(normalize(canonical));
      const resolved = resolvePhysicalPath(null, canonical);
      const ambiguous = uncertainPath(step, resolved, mtimeNs);
      return resolved.paths.map(normalize).some(candidate => targets.some(target =>
        candidate === target || ambiguous && posix.basename(candidate) === posix.basename(target)));
    },
    unrelatedEntry(value, base) {
      const arg = value.replaceAll('\\', '/');
      if (ambiguousCwd && !absoluteToolPath(arg)) return false;
      const parent = resolvePhysicalPath(base, posix.dirname(arg));
      const target = toolPath(null, file);
      if (uncertainPath(step, parent, mtimeNs, target) || uncertainPath(step, output, mtimeNs, target)) return false;
      const entries = directoryEntryPaths(base, arg, parent);
      return entries && !entries.some(entry => targets.some(target => target === entry || target.startsWith(entry + '/')));
    },
    text(value, dir, budget, fallback) {
      const tokens = /(?:'[^']*'|"[^"]*"|[^\s"'=;&|><(),{}])+/g;
      for (const [token] of value.matchAll(tokens)) {
        budget.check();
        const word = token.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double);
        if (path(word, dir, false, fallback)) return true;
      }
      return false;
    },
  };
}

const pathField = /^(?:(?:input|output|dest|destination|source|target|image|file)?_?(?:files?|paths?)|input|output|target|source|dest|destination|to)$/i;
function mentionsOutput(step, matcher, budget) {
  if (step[executionEvidence]?.paths.some(path => path !== step.executionPath &&
      (typeof path !== 'string' || !path || matcher.path(path, step.cwd)))) return true;
  if ((step.name === 'write' || step.name === 'edit') && step.executionPath &&
      !step.conflictingRequest && !step.unparseableArgs && !step.parentChanged)
    return matcher.executed(step.executionPath);
  if (step.executionPath && matcher.path(step.executionPath, step.cwd)) return true;
  const pending = [['', step.args]];
  while (pending.length) {
    budget.check();
    const [key, value] = pending.pop();
    if (typeof value === 'string') {
      if (pathField.test(key)) {
        if (matcher.path(value, step.cwd)) return true;
      } else {
        // When the origin is uncertain, check both the relative suffix
        // and any link reachable through the tool's apparent directory.
        const shell = key === 'command' && (step.name === 'bash' || step.name === 'pwsh');
        const dir = shell && !/\b(?:cd|pushd)\s+/i.test(value) ? step.cwd : null;
        const move = shell && directoryChange.exec(value);
        const fallback = move ? movedDirectory(step.cwd, move) : step.cwd;
        if (matcher.text(value, dir, budget, fallback)) return true;
      }
    } else if (Array.isArray(value)) {
      for (const item of value) pending.push([key, item]);
    } else if (value && typeof value === 'object') {
      for (const entry of Object.entries(value)) {
        if ((step.name === 'edit' || step.name === 'write') &&
            ['old_string', 'new_string', 'content'].includes(entry[0])) continue;
        pending.push(entry);
      }
    }
  }
  return false;
}

// A truncated argument can establish a possible write, never a successful
// transformation. Only a complete literal destination can rule out a touch.
function malformedWrite(step, matcher, budget) {
  const raw = step.rawArguments;
  if (!raw || matcher.text(raw, step.cwd, budget)) return true;
  // Recover complete fields only for exclusion. A path earlier in the
  // object says nothing about a later, truncated destination.
  let args = reportedArguments(raw + '}');
  if (!args) {
    const comma = raw.lastIndexOf(',');
    const tail = raw.slice(comma + 1).trim();
    const key = /^"(\w+)"\s*:/.exec(tail)?.[1];
    if (comma < 0 || tail && (!key || pathField.test(key) || key === 'command')) return true;
    args = reportedArguments(raw.slice(0, comma) + '}');
  }
  if (!args || mentionsOutput({ ...step, args }, matcher, budget)) return true;
  if (step.name === 'bash' || step.name === 'pwsh')
    return !unrelatedShell({ ...step, args }, matcher, budget);
  return !Object.entries(args).some(([key, value]) => pathField.test(key) &&
    !/^(?:source|input|image)/i.test(key) && typeof value === 'string' && value.trim());
}

function outputHistory(worker, { file, mtimeNs }, materials, conversions, budget) {
  const writes = [], targets = new Set();
  let retryAfter = -1;
  for (const step of worker.history) {
    budget.check();
    if (step.notStarted || readOnlyTools.has(step.name) || step.name.startsWith('orchestrator_')) continue;
    if (targetsOutput(step, file, mtimeNs, materials)) {
      writes.push(step);
      targets.add(step);
      continue;
    }
    const sibling = conversions.get(step);
    const matcher = outputMatcher(worker.cwd, file, step, mtimeNs,
      sibling && sibling.file !== toolPath(null, file) ? sibling : undefined);
    const possible = step.cwdAliases;
    const touches = possible.some(cwd => {
      const call = cwd === step.cwd ? step : { ...step, cwd };
      if (call.unparseableArgs) return malformedWrite(call, matcher, budget);
      return mentionsOutput(call, matcher, budget) ||
        (call.name === 'bash' || call.name === 'pwsh') && !unrelatedShell(call, matcher, budget);
    });
    if (step.unparseableArgs) {
      if (touches) retryAfter = Math.max(retryAfter, step.end ?? Infinity);
    } else if (touches) writes.push(step);
  }
  return { writes, retryAfter, conversions,
    steps: worker.completed.filter(step => step.start > retryAfter && targets.has(step)) };
}

function hasUnverifiedWrite(writes, boundary, edits) {
  const replayed = new Set(edits);
  return writes.some(step => {
    const overlaps = step.start >= boundary.start || (step.end ?? Infinity) > boundary.start;
    return overlaps && step !== boundary && !replayed.has(step);
  });
}

function readBoundSource(step, source) {
  if (step.name === 'orchestrator_read') return step.args.resource === source.resource;
  if (step.name !== 'read' && step.name !== 'read_image') return false;
  const path = nativeFilePath(step);
  // An immutable material read is authorized for the canonical filename.
  // A link that merely points there at report time proves no earlier read.
  return !!path && path.paths[0] === path.physical && path.physical === toolPath(null, source.immutablePath);
}

function observedEdit(worker, source, history, artifact, output, budget) {
  const hint = artifact.derivedFromAsset ?? worker.derivedFromAsset;
  const referenced = hint === source.immutablePath || hint === source.resource;
  if (hint && !referenced && (hint.sourceAssetId !== source.sourceAssetId || hint.sourceSha256 !== source.sourceSha256 ||
      hint.outputSha256 && hint.outputSha256 !== output.sha256)) return;
  const steps = history.steps.filter(call => call.time >= source.verified);
  const last = steps.at(-1);
  if (!last?.ok || last.name === 'write' || last.outputDigests?.some(hash => hash !== output.sha256)) return;
  if (last.conversion && !history.conversions.has(last)) return;
  // A later read doesn't undo earlier changes to the working copy.
  const reads = worker.completed.filter(call => call.ok && call.start > history.retryAfter &&
    call.end < last.start && call.time <= last.time &&
    call.time >= source.verified && readBoundSource(call, source));
  const firstRead = reads[0];
  if (!firstRead) return;
  const transforms = steps.filter(step => step.ok && step.start > firstRead.end && step.time >= firstRead.time);
  if (transforms.at(-1) !== last) return;
  let cost;
  // A report can contain both edits and media conversions. Only charge a
  // candidate for a transformation that could actually have used it.
  if (last.name === 'edit') {
    if (source.binary || output.binary || transforms.some(step => step.name !== 'edit')) return;
    if (source.size > textFileLimit || output.size > textFileLimit) return replayLimit;
    if (source.text === undefined || output.text === undefined) return;
    if (hasUnverifiedWrite(history.writes, firstRead, transforms)) return;
    cost = replayEdits(source, output, transforms, budget);
    if (!cost || cost === replayLimit) return cost;
  } else {
    if (steps.some(step => step.ok && step.name === 'edit')) return;
    const readTime = Math.max(firstRead.time, firstRead.endTime ?? firstRead.time);
    const proof = history.conversions.get(last);
    if (!proof || readTime > proof.end || !proof.produced && readTime > proof.changedAt) return;
    for (const step of transforms) {
      budget.check();
      const input = step.conversion?.input;
      if (input !== source.immutablePath && input !== source.resource) return;
    }
    if (!source.binary && source.size > textFileLimit) return replayLimit;
    if ((!source.binary && !output.binary) || hasUnverifiedWrite(history.writes, last)) return;
    if (transforms.length > replayLimits.edits) return replayLimit;
    cost = { edits: transforms.length, text: 0 };
  }
  budget.check();
  const stepsDigest = digest([firstRead, ...transforms].map(({ conversion, outputDigests, linkChangedNs,
    dirStats, dirCreatedNs, traversed, ...call }) => {
    budget.check();
    return digest({ ...call, linkChangedNs: String(linkChangedNs) });
  }));
  return { source, cost, proof: { transformation: last.name, stepsDigest } };
}

function inspectOutputs(worker, ticket, budget) {
  if (!worker?.artifacts?.length || !ticket.execution?.directory || !isAbsolute(ticket.execution.directory)) return;
  const root = realpathSync(ticket.execution.directory), results = [];
  if (worker.cwd && (!isAbsolute(worker.cwd) || realpathSync(worker.cwd) !== root)) return;
  // Only the authenticated assignment can supply a missing working directory.
  worker.cwd = root;
  Object.assign(worker, workerSteps(worker, budget));
  if (!worker.completed.some(call => call.ok && readTools.has(call.name))) return;
  for (const artifact of [...worker.artifacts].sort((a, b) => a.path.localeCompare(b.path))) {
    const { path } = artifact;
    if (!path || isAbsolute(path) || path.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) return;
    const file = join(root, path);
    if (realpathSync(file) !== file) return;
    const physical = resolvePhysicalPath(root, path);
    if (physical.ambiguous || physical.physical !== toolPath(null, file)) return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      const captureText = worker.completed.some(call => call.name === 'edit' && targetsOutput(call, file, stat.mtimeNs));
      const output = inspectBytes(fd, budget, captureText);
      const current = lstatSync(file, { bigint: true });
      if (!sameFileId(stat, current) || stat.size !== current.size || stat.mtimeNs !== current.mtimeNs ||
          stat.ctimeNs !== current.ctimeNs) return;
      results.push({ artifact, file, output, stat, mtimeNs: stat.mtimeNs, directories: physical.dirStats });
    }
    finally { closeSync(fd); }
  }
  return results;
}

function directoryExistedForCall(step, dir) {
  const born = Number(dir.birthtimeNs / 1_000_000n);
  if (born <= step.time) return true;
  // Only a real directory missing at launch and pinned by the same tool's
  // finally block can be newer than the call event.
  const launch = step[executionEvidence]?.launch;
  if (!launch?.finishedAt || born > launch.finishedAt) return false;
  const entry = launch.prefixes ? shellPrefix(launch, dir.path)
    : launch.ancestors.find(item => toolPath(null, item.path) === dir.path);
  return entry?.createdDuringCall && matchesAncestor(entry, dir);
}

function matchesOutputFile(pin, { stat, output }) {
  return pin && sameFileId(pin, stat) && String(pin.mtimeNs) === String(stat.mtimeNs) &&
    (pin.size === undefined || String(pin.size) === String(stat.size)) &&
    (pin.ctimeNs === undefined || String(pin.ctimeNs) === String(stat.ctimeNs)) &&
    (pin.sha256 === undefined || pin.sha256 === output.sha256);
}

function conversionProof(step, row) {
  const file = toolPath(null, row.file);
  const { launch, paths, directories, files, beforeFiles, unchanged, startTime } = step[executionEvidence];
  if (step.conflictingRequest || step.parentChanged || unchanged ||
      paths.some(path => typeof path !== 'string' || !path || toolPath(step.physicalCwd, path) !== file)) return;
  // A recorded invocation must prove a change to this exact operand. A
  // missing shell operand or an incomplete snapshot cannot use event timing.
  const target = launch?.prefixes ? shellPrefix(launch, file) : launch;
  if (launch && (!launch.finishedAt || !target?.produced || target.unsafe || target.link || target.outputUnsafe ||
      !target.afterFile?.sha256 || !matchesOutputFile(target.afterFile, row))) return;
  if (files.some(pin => !matchesOutputFile(pin, row))) return;
  if (beforeFiles?.some(pin => pin?.exists !== false && matchesOutputFile(pin, row))) return;
  const hashes = step.outputDigests ?? [];
  if (hashes.some(hash => hash !== row.output.sha256)) return;
  // Events use milliseconds. Both clocks must predate the call to rule out
  // a write with a preserved mtime. A later ctime always invalidates it.
  const start = startTime ?? step.time;
  const end = Math.min(step.endTime ?? Infinity, launch?.finishedAt ?? Infinity);
  const mtime = Number(row.stat.mtimeNs / 1_000_000n), ctime = Number(row.stat.ctimeNs / 1_000_000n);
  const changedAt = Math.max(mtime, ctime), produced = target?.produced === true;
  if (end < start || ctime > end || !hashes.length && mtime > end || !produced && changedAt < start) return;
  const fileAttested = !!(hashes.length || files.length || produced);
  const verified = new Set();
  for (const pin of directories) {
    if (!pin || typeof pin.path !== 'string' || !pin.path || pin.link ||
        toolPath(step.physicalCwd, pin.path) !== posix.dirname(file)) return;
    const actual = lstatSync(dirname(row.file), { bigint: true });
    if (!actual.isDirectory() || !sameFileId(pin, actual) ||
        pin.birthtimeNs !== undefined && String(pin.birthtimeNs) !== String(actual.birthtimeNs)) return;
    verified.add(posix.dirname(file));
  }
  for (const dir of row.directories) {
    if (!directoryExistedForCall(step, dir)) return;
    if (step.matchesDirectory?.(dir)) verified.add(dir.path);
    if (dir.ctimeNs > row.mtimeNs && !verified.has(dir.path) && !fileAttested) return;
  }
  return { file, fileAttested, directories: verified, produced, changedAt, end };
}

// The report supplies bytes to compare, never an execution identity.
// Validate single-output conversions and siblings by the same rules.
function reportedConversions(worker, outputs, materials, budget) {
  const conversions = new Map();
  const byFile = new Map(outputs.map(row => [toolPath(null, row.file), row]));
  for (const step of worker.completed) {
    budget.check();
    const output = step.conversion?.output;
    if (!step.ok || !step.physicalCwd || typeof output !== 'string' || !output) continue;
    const path = resolvePhysicalPath(step.physicalCwd, output);
    const row = byFile.get(path.physical);
    if (!row || !targetsOutput(step, row.file, row.mtimeNs, materials)) continue;
    const proof = conversionProof(step, row);
    if (proof) conversions.set(step, proof);
  }
  return conversions;
}

function inspectedEdits(worker, outputs, sources, budget) {
  const results = [];
  const materials = new Map(sources.map(source => [source.resource, source.immutablePath]));
  const conversions = reportedConversions(worker, outputs, materials, budget);
  for (const row of outputs) {
    const { artifact, output } = row;
    const history = outputHistory(worker, row, materials, conversions, budget);
    let match, limited = false;
    for (const candidate of sources) {
      budget.check();
      const result = observedEdit(worker, candidate, history, artifact, output, budget);
      if (result === replayLimit) limited = true;
      else if (result) {
        if (match) return;
        match = result;
      }
    }
    if (!match && limited) inspectLimit();
    if (!match) return;
    const { source, proof, cost } = match;
    if (cost.edits > budget.edits || cost.text > budget.text) inspectLimit();
    budget.edits -= cost.edits;
    budget.text -= cost.text;
    results.push({ source, proof, version: { path: artifact.path, sha256: output.sha256, size: output.size } });
  }
  const bundle = digest(results.map(item => item.version));
  for (const row of results) row.version.bundle = bundle;
  return results;
}

// During finalization only, resolveProducer pins the host's committed
// TaskFiles snapshot. This also covers non-text transformations by a trusted
// handoff producer. The grant store checks immutable output bytes and reads
// the same snapshot again before publishing it.
function handoffVersions(stateDir, { ticketId, assignmentId }) {
  const task = JSON.parse(readFileSync(join(stateDir, 'task-files.json'), 'utf8')).tasks?.[ticketId];
  if (task?.currentBundle?.assignmentId !== assignmentId) return;
  return task.versions.filter(row => row.assignmentId === assignmentId && row.version.bundle === task.currentBundle.bundle);
}

function inspectedHandoff(rows, sources) {
  const results = [];
  for (const { version, derivedFromAsset } of rows) {
    const { sourceAssetId, sourceSha256, transformation, outputSha256 } = derivedFromAsset ?? {};
    const source = sources.find(item => item.sourceAssetId === sourceAssetId && item.sourceSha256 === sourceSha256);
    if (!source || typeof transformation !== 'string' || !transformation.trim() ||
        outputSha256 !== undefined && outputSha256 !== version.sha256) return;
    results.push({ version, source, proof: { transformation: transformation.trim() } });
  }
  return results;
}

function inspectDerivedDeliverable(runtime, binding, assets, stage, requested) {
  const budget = inspectionBudget();
  const system = hostFor(runtime).system ?? runtime.getSystem?.();
  const grants = system?.materialGrants ?? system?.manager?.materialGrants ?? runtime.openWorkspaceHub?.()?.materialGrants;
  const { instanceId, ticketId, assignmentId } = binding;
  if (stage === 'verification') {
    const outputs = grants.verificationOutputs(binding);
    return outputs.length ? outputs : undefined;
  }
  const instance = system?.manager?.instances?.get(instanceId);
  const worker = reportingWorker(instance?.native, binding);
  let stateDir, handoff;
  if (worker) {
    if (instance.config.instanceId !== instanceId) return null;
    stateDir = instance.config.stateDir;
  } else {
    try { stateDir = grants.resolveProducer(binding).stateDir; }
    catch { return; } // No live report or committed handoff to inspect.
    handoff = handoffVersions(stateDir, binding);
    if (!handoff?.length) return null;
    const outputs = handoff.map(({ version }) => ({ ...binding, version }));
    // TaskFiles can commit after worker read access ends. Only reuse the
    // proof for that exact bundle, even if other attempts are still stored.
    if (runtime.store.findReuseProof({ ...binding, outputs })) return outputs;
    if (!handoff.every(row => row.derivedFromAsset)) return null;
  }
  const file = join(realpathSync(stateDir), 'orchestrator.sqlite');
  if (realpathSync(file) !== file) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  let ticket, pulls;
  try {
    ticket = JSON.parse(db.prepare('SELECT value FROM ticket WHERE id=?').get(ticketId).value);
    const assignment = ticket.assignments?.at(-1);
    if (ticket.id !== ticketId || ticket.cancellation || assignment?.id !== assignmentId ||
        assignment.execution?.userCancelled || (worker ? assignment.state !== 'running' : assignment.report?.state !== 'ready')) return null;
    pulls = db.prepare(`SELECT value FROM kv WHERE key GLOB 'process-runtime:material-pull:*'
      AND json_extract(value,'$.ticketId')=? AND json_extract(value,'$.assignmentId')=?`)
      .all(ticketId, assignmentId).map(row => JSON.parse(row.value));
  } finally { db.close(); }
  if (!pulls.length) return null;
  const inspected = worker && inspectOutputs(worker, ticket, budget);
  if (worker && !inspected?.length) return null;
  // Inspect in canonical order without changing the signed list of originals.
  const captureText = inspected?.some(({ output }) => output.text !== undefined);
  const sources = assets.map(artifact => ({ artifact, sourceAssetId: materialRef(binding, artifact) }))
    .sort((a, b) => a.sourceAssetId.localeCompare(b.sourceAssetId))
    .map(item => readBoundOriginal(grants, binding, item, pulls, budget, captureText));
  if (sources.some(source => !source)) return null;
  const rows = worker ? inspectedEdits(worker, inspected, sources, budget) : inspectedHandoff(handoff, sources);
  if (!rows?.length || new Set(rows.map(row => row.version.path)).size !== rows.length ||
      sources.some(source => !rows.some(row => row.source === source)) ||
      rows.some(row => row.version.sha256 === row.source.sourceSha256 || !row.version.size)) return null;
  const provenance = rows.map(({ source: { sourceAssetId, sourceSha256, grantId }, proof, version }) =>
    ({ sourceAssetId, sourceSha256, grantId, ...proof, outputPath: version.path, outputSha256: version.sha256 }));
  const outputs = rows.map(({ version }) => ({ ...binding, version }));
  // The staged versions are lookup hints only. Check the independently
  // observed bytes before making any durable statement about this attempt.
  const byPath = (a, b) => a.version.path.localeCompare(b.version.path);
  if (requested && !isDeepStrictEqual([...requested].sort(byPath), [...outputs].sort(byPath))) return null;
  const hostKey = runtime.materialHostKey ?? runtime.config?.systemManagement?.materialHostKey;
  const { signature } = grants.resolveConstraints({ ...binding, stage: 'tool', tool: 'read' }).attestation;
  const reuseProof = signReuseProof(hostKey, { ...binding, signature, action: 'reuse', outputs });
  budget.check();
  runtime.store.atomic(() => {
    recordDerivedDeliverable(runtime, { ...binding, derivedFromAsset: assets, outputs, reuseProof, provenance });
    budget.check();
  });
  return outputs;
}

function installMaterialSources(runtime) {
  if (!runtime.store?.bindMatterConstraintAssets) return;
  runtime.store.materialSources = (matter, options) => materialSources(runtime, matter, options);
  runtime.store.inspectDerivedDeliverable = (binding, assets, stage, requested) =>
    inspectDerivedDeliverable(runtime, binding, assets, stage, requested);
  runtime.store.isPublishedMaterialBundle = ({ instanceId, ticketId, assignmentId, bundle }) => {
    const system = hostFor(runtime).system ?? runtime.getSystem?.();
    const grants = system?.materialGrants ?? system?.manager?.materialGrants ?? runtime.openWorkspaceHub?.()?.materialGrants;
    if (!grants?.db?.isOpen) notReady();
    return !!grants.db.prepare('SELECT 1 FROM artifact_versions WHERE instanceId=? AND ticketId=? AND assignmentId=? AND bundle=?')
      .get(instanceId, ticketId, assignmentId, bundle);
  };
}

export function bindMatterConstraintAssets(runtime, input, { checkAccess } = {}) {
  if (typeof checkAccess !== 'function' || writable(runtime, checkAccess) || input.confirmed !== true)
    throw new UserError('请在事项中选择并确认要复用的原件。', 403);
  assertPermission(runtime);
  currentBinding(runtime.store);
  installMaterialSources(runtime);
  runtime.store.bindMatterConstraintAssets(input);
  return { state: 'done', reason: '已确认原件。' };
}

// Host-side evidence ingestion. Never accept a worker's claim of reuse as
// proof or mint a signature from an HTTP request.
export function recordDerivedDeliverable(runtime, input) {
  writable(runtime);
  const system = hostFor(runtime).system ?? runtime.getSystem?.();
  const grants = system?.materialGrants ?? system?.manager?.materialGrants ?? runtime.openWorkspaceHub?.()?.materialGrants;
  if (!grants) notReady();
  return runtime.store.recordDerivedDeliverable(input, { grants,
    hostKey: runtime.materialHostKey ?? runtime.config?.systemManagement?.materialHostKey });
}

export async function verifyRequiredMaterials(runtime, target, workRef, operation) {
  runtime.store.assertOriginalsBound(target.id);
  const { system, tasks } = hostFor(runtime);
  const key = runtime.materialHostKey ?? runtime.config?.systemManagement?.materialHostKey;
  const missing = () => conflict('未核实要复用的原件或权限，工作仍暂停。请先核对原件。');
  try {
    const grants = system?.materialGrants ?? system?.manager?.materialGrants ?? (await runtime.openWorkspaceHub?.())?.materialGrants;
    if (!key || !grants?.verifyHostAttestedConstraints) missing();
    const signed = await runtime.store.materialConstraintsForWork(target.id, workRef, (target.requirementsEpoch ?? 0) + 1, key);
    const item = tasks?.detail(workRef, { conversationId: target.conversationId })?.item;
    if (!item?.assignment?.id || item.workRef !== workRef || item.conversationId !== target.conversationId) missing();
    const scope = { instanceId: item.owner.instanceId, ticketId: item.ticketId, assignmentId: item.assignment.id, stage: 'dispatch' };
    const policy = grants.resolveConstraints(scope);
    if (!policy || policy.required || policy.missingMaterial ||
        (signed ? policy.attestation?.signature !== signed.signature : !policy.protectedSignature || !policy.mustNotTouch?.length)) missing();
    // A stopped assignment cannot exercise a worker capability. Inspect the
    // immutable bytes as the current conversation owner. No worker permission
    // is granted here. The new assignment must pass its own dispatch checks.
    const current = getMatterById(runtime.store, target.id)?.matter;
    if (current?.status === 'paused' || ended.has(item.status) || operation === 'new') {
      if (signed) verifyHostAttestedConstraints(key, signed, {
        ...signed.constraints, action: 'inspect', stage: 'dispatch',
        verifyAsset(artifact) {
          return materialSources(runtime, current, { original: artifact }).length === 1;
        },
      });
    } else if (grants.verifyHostAttestedConstraints({ ...scope, constraintsRequired: !!signed }) !== true) missing();
    return { constraintsRequired: !!signed, signature: policy.protectedSignature ?? signed.signature };
  } catch { missing(); }
}

// Only the host can create this envelope. It never enters a model message or
// the worker IPC protocol. The receiving host checks its signature against
// the durable dispatch binding, also on the very first worker request.
export function materialDispatch(runtime, service, operation, origin, explicitMatterId) {
  const { store } = runtime;
  if (operation === 'stop') return origin;
  if (!store?.prepareMaterialDispatch || !store.assertMaterialTurnRecorded)
    conflict('无法核实原件和修改要求，请先检查事项。');
  const { conversationId, userContext } = origin;
  const turn = store.turn(origin.userMessageId);
  const selectedWorkRef = origin.selectedWorkRef ?? turn?.selectedWorkRef;
  const scopes = userContext?.requirementsBatch ?? [userContext?.requirements];
  const ids = new Set([explicitMatterId, origin.autonomy?.matterId, ...scopes.map(scope => scope?.matterId),
    ...(selectedWorkRef ? store.mattersForWork(selectedWorkRef, conversationId) : []),
    ...(turn?.contextTagIds ?? []).filter(id => id.startsWith('matter:')).map(id => id.slice(7)),
  ].filter(Boolean));
  installMaterialSources(runtime);
  // Clicks generated by this service have no transcript turn. They still
  // enforce every requirement already attached to the explicit matter.
  if (!explicitMatterId || !origin.userMessageId?.startsWith('matter-control:') || turn)
    store.assertMaterialTurnRecorded(origin, ids);
  if (!ids.size) return origin;
  // A draft can be incomplete before it yields even one signed rule.
  for (const id of ids) store.assertOriginalsBound(id);
  const constrained = [...ids].filter(id => store.constraintsForMatter(id).length);
  if (!constrained.length) return origin;
  if (ids.size !== 1) conflict('原件和修改要求涉及多个事项，请分别交办。');
  const identity = service.rootIdentity ?? service.identity;
  const workRef = operation === 'new' && identity ? 'JW-' + commandId(identity, origin).slice(3, 15) : selectedWorkRef;
  if (!workRef || operation === 'new' && !identity) conflict('无法确认原件对应的工作，请先选中事项。');
  const envelope = store.prepareMaterialDispatch({ conversationId, matterId: constrained[0], workRef },
    { hostKey: runtime.materialHostKey ?? runtime.config?.systemManagement?.materialHostKey });
  return { ...origin, ...envelope };
}

async function send(runtime, command, info, operation, text, plan, checkAccess) {
  const { input, binding, workRef } = command;
  const service = assertWorkOwner(runtime, command, workRef);
  assertPermission(runtime);
  const denial = runtime.gateway.submissionDenied?.(operation);
  if (denial) conflict(denial.reason);
  const user = checkScope(runtime, command, plan, checkAccess);
  const question = operation === 'answer' ? input.questionId : undefined;
  if (question && question !== info.question?.id || operation !== 'stop' && info.question?.id !== question)
    conflict('问题已变化，请先查看最新问题。');
  if (operation !== 'new' && !info.targetToken) conflict('暂时无法操作原任务，请重新查看任务状态。');
  const target = plan?.changed;
  if (target && operation !== 'stop') runtime.store.assertOriginalsBound(target.id);
  const project = target && plan.value.projects.find(row => row.id === target.projectId);
  const requirements = target && operation !== 'stop' && matterRequirements(target, project,
    runtime.config?.systemManagement?.businessPlan, { dispatch: true });
  const constraints = target && operation !== 'stop' ? runtime.store.constraintsForMatter(target.id) : [];
  const context = requirements ? { requirements, targetMilestone: target.targetMilestone } : {};
  if (constraints.length) {
    await verifyRequiredMaterials(runtime, target, workRef, operation);
    checkScope(runtime, command, plan, checkAccess);
    if (!isDeepStrictEqual(constraints, runtime.store.constraintsForMatter(target.id))) conflict();
    const required = constraints.map(row => row.value).join('\n');
    if (required.length > 4000) conflict('原有复用要求太长，请先核对。');
    context.tags = [{ kind: 'matter', id: 'matter:' + target.id, name: target.title, contextText: required }];
  }
  // A click is an explicit, durable user action, separate from the transcript.
  // Never borrow a chat turn or grant remote writes to a continuation.
  const directOrAuthorizedUser = !user || runtime.store.turn(user.userMessageId)?.deliveryAuthority?.remoteWriteAuthorized === true;
  const remoteWriteAdvance = directOrAuthorizedUser && operation === 'new' && input.action === 'review' &&
    input.decision === 'accept_advance' && requiresRemoteBranchWrite(target);
  let origin = { ...binding, source: 'user', userMessageId: remoteWriteAdvance
      ? 'matter-control:' + input.requestId : user?.userMessageId ?? 'matter-control:' + input.requestId,
    text: user?.text ?? text, at: user?.at ?? command.at, selectedWorkRef: workRef,
    ...(remoteWriteAdvance && { remoteWriteAuthorized: true }),
    ...(question && { selectedQuestionId: question }), ...(Object.keys(context).length && { userContext: context }) };
  if (operation === 'answer' && user && !user.text.includes(text)) conflict('请直接回答这条问题。');
  const request = { quote: user?.text ?? text, summary: text.slice(0, 500) };
  const raw = { operation, request, ...(operation === 'new' ? { references: [] } : { targetToken: info.targetToken }),
    ...(question && { questionToken: question }) };
  runtime.store.atomic(() => {
    commitApproval(runtime, command, question && info.question.text);
    origin = materialDispatch(runtime, service, operation, origin, target?.id);
    command.sent = { operation, ...(origin.constraintsRequired && { constraintsRequired: true,
      materialSignatures: origin.materialConstraints.map(rule => rule.signature) }), userMessageId: origin.userMessageId, quoteDigest: digest(request.quote),
      ...(requirements && { scope: requirementReceiptFor(requirements) }) };
    record(runtime.store, command, { state: 'pending', reason: '正在确认团队是否收到请求。' });
  });
  const receipt = await service.submit(raw, origin);
  if (!['queued', 'replayed'].includes(receipt?.status)) {
    if (['denied', 'unsupported', 'conflict', 'needs_clarification'].includes(receipt?.status) ||
        receipt?.status === 'unavailable' && service.operationOwner && !service.operationOwner(origin.userMessageId)) delete command.sent;
    conflict(receipt?.reason || '还没确认是否已提交，请核对原任务。');
  }
  if (!isWorkRef(receipt.workRef) || !receipt.commandId || (operation === 'new'
    ? receipt.predecessorWorkRef !== workRef || receipt.workRef === workRef : receipt.workRef !== workRef)) notReady();
  command.receipt = receipt;
  record(runtime.store, command, { state: 'pending', reason: '团队已收到请求，等待核对。' });
  runtime.gateway.wake?.();
  return receipt;
}

function pausedCommand(store, matterId, workRef) {
  const row = store.db.prepare(`SELECT payload FROM work_control_outbox WHERE matter_id=? AND action='pause'
    AND state IN ('paused','paused_unknown') AND (json_extract(payload,'$.workRef')=?
      OR EXISTS (SELECT 1 FROM json_each(payload,'$.pausedWorkRefs') WHERE value=?))
    ORDER BY rowid DESC LIMIT 1`).get(matterId, workRef, workRef);
  return row && JSON.parse(row.payload);
}

export async function resumeMatter(runtime, command, info, plan, checkAccess) {
  const { store } = runtime, { input, workRef } = command;
  command.observations = await resumeChecks(runtime, command);
  checkScope(runtime, command, plan, checkAccess);
  if (info.question) {
    if (plan.changed.activeWorkRef !== workRef) plan.changed.options = [];
    Object.assign(plan.changed, { status: 'attention', activeQuestionId: info.question.id, needAction: info.question.text,
      actionType: 'clarify', shortSub: '团队还在等待你的回答。' });
    return;
  }
  const operation = ended.has(info.status) && info.canSubmit === false ? 'new' : 'append';
  if (operation === 'append' && !info.canSubmit) conflict('原任务暂时不能继续，请先核对状态。');
  if (input.modelTestResume && operation !== 'append') conflict('原验证任务已经结束。');
  store.inheritConstraints(input.matterId);
  // The original append goes through DshExecutor.resumeTicketWorkspace.
  // WorkspaceAllocator verifies and restores its own per-repository WIP refs.
  await send(runtime, command, info, operation, controlText(command, plan.changed), plan, checkAccess);
}

function finish(runtime, command, plan, result) {
  const { store } = runtime;
  const { workRef, input, receipt } = command;
  return store.atomic(() => {
    writable(runtime);
    assertSession(store, command);
    if (plan) checkRevision(store, plan.revision);
    if (plan?.history) {
      verifyEndedHistory(runtime, command, plan.history);
      if (input.action !== 'pause' && unresolvedOperations(ledgerFor(runtime), plan.history).length)
        return record(store, command, { state: 'waiting', reason: '团队已停止，外部结果待核实。' });
    }
    if (plan?.interrupted?.length) markInterrupted(ledgerFor(runtime), plan.interrupted);
    if (!command.sent) commitApproval(runtime, command);
    // Returning to an open question selects its owner without submitting a new message.
    const resumed = input.action === 'resume' && (receipt || plan?.changed?.activeQuestionId);
    if (plan) {
      if (workRef) ensureWorkMatterLinks(store, workRef, command.binding.conversationId);
      const { changed } = plan;
      if (changed && (command.recoveredId || input.ghostWork || receipt?.workRef || resumed)) {
        const ref = receipt?.workRef ?? workRef;
        if (receipt && ref !== workRef) {
          store.db.prepare('INSERT INTO work_lineage(work_ref, predecessor_work_ref, matter_id) VALUES (?,?,?)')
            .run(ref, workRef, changed.id);
        }
        changed.activeWorkRef = ref;
        changed.conversationId = command.binding.conversationId;
        if (!changed.workRefs.includes(ref)) changed.workRefs = [...changed.workRefs, ref].slice(-LIMITS.maxWorkRefsPerMatter);
        const scope = command.sent?.scope;
        if (scope?.requirementsRevision && scope.matterId === changed.id) {
          const { requirementsRevision, planDigest } = scope;
          if (planDigest) (changed.planDigests ??= {})[requirementsRevision] ??= planDigest;
          const scopes = changed.verificationScopes ??= [];
          if (!scopes.some(row => row.workRef === ref && row.requirementsRevision === requirementsRevision))
            scopes.push({ workRef: ref, requirementsRevision, ...(planDigest && { planDigest }) });
          if (command.sent.operation === 'new' && !changed.verificationWorkRefs?.includes(ref)) {
            const pending = changed.pendingVerificationWorkRefs ??= [];
            if (!pending.includes(ref)) pending.push(ref);
          }
        }
      }
      if (changed && result.state === 'paused_unknown') changed.shortSub = result.reason;
      savePlan(store, plan.revision, plan.value);
      if (changed && ['resume', 'reopen'].includes(input.action)) store.inheritConstraints(changed.id);
    }
    // Keep both stop records until the owner has durably accepted the resume.
    // Retrying this final step only settles the same immutable fence IDs.
    if (workRef && (resumed || command.reattachedPaused ||
        ['cancel','complete'].includes(input.action))) {
      const paused = pausedCommand(store, input.matterId, workRef);
      if (paused) changeFences(runtime, paused.fences, 'settled');
    }
    const evidence = observationText(command);
    return record(store, command, { ...result, ...(evidence && { reason: evidence + (result.reason ?? '') }),
      matterId: command.recoveredId || input.matterId,
      ...(workRef && { workRef: receipt?.workRef ?? workRef }),
      ...(receipt && { commandId: receipt.commandId, submitted: true }) });
  });
}
async function pauseWork(runtime, command, plan, checkAccess, interrupt) {
  const { workRef, input } = command;
  const externalLedger = ledgerFor(runtime);
  const refs = plan.history ?? [workRef];
  if (plan.history) command.pausedWorkRefs = refs;
  const before = interrupt ? externalLedger.getActiveSubmittedOperations({ workRef }) : [];
  checkScope(runtime, command, plan, checkAccess);
  if (interrupt) fenceWork(runtime, command, workRef);
  const active = refs.flatMap(ref => externalLedger.getActiveSubmittedOperations({ workRef: ref }));
  rememberOperations(command, before.concat(active));
  if (input.mode !== 'force' && active.length) {
    return record(runtime.store, command, { state: 'waiting', mode: 'safe', reason: '等当前这步完成后暂停' });
  }
  if (interrupt) {
    markInterrupted(externalLedger, active);
    await interruptLocalWork(runtime, command);
  } else {
    // No worker to interrupt. Change the ledger only with a verified pause.
    plan.interrupted = active;
  }
  const unknown = unresolvedOperations(externalLedger, refs);
  rememberOperations(command, unknown);
  return finish(runtime, command, plan, unknown.length
    ? { state: 'paused_unknown', status: '暂停待核实', reason: '已请求暂停 · 外部结果待核实', mode: input.mode ?? 'safe' }
    : { state: 'paused', mode: input.mode ?? 'safe', reason: !interrupt && workRef ? '原工作已结束，继续时会关联原工作。' : '已暂停' });
}

async function stopWork(runtime, command, info, plan, checkAccess) {
  const { workRef } = command;
  const externalLedger = ledgerFor(runtime);
  // The result of a cancellation is independent of the outcome of a deployment.
  // Mark it uncertain before interrupting the worker and never issue it again.
  const active = externalLedger.getActiveSubmittedOperations({ workRef });
  checkScope(runtime, command, plan, checkAccess);
  rememberOperations(command, active);
  if (command.sent && !command.receipt && !ended.has(info.status) && info.status !== 'cancelling') {
    const retired = await recoverReceipt(runtime, command);
    if (retired) return retired;
    checkScope(runtime, command, plan, checkAccess);
  }
  if (!ended.has(info.status) && !command.sent && info.status !== 'cancelling') {
    if (!info.targetToken) return record(runtime.store, command, { state: 'waiting', reason: '团队尚未接单，正在等候停止确认。' });
    markInterrupted(externalLedger, active);
    await send(runtime, command, info, 'stop', controlText(command), plan, checkAccess);
    info = await inspect(runtime, command, workRef);
  }
  if (!ended.has(info.status)) {
    if (info.status !== 'cancelling' && command.receipt) {
      const settled = await settleRejectedReceipt(runtime, command, plan, checkAccess);
      if (settled?.result) return settled.result;
      if (settled?.info) info = settled.info;
    }
    if (!ended.has(info.status)) return record(runtime.store, command, { state: 'waiting', reason: '已请求停止，等待团队确认。' });
  }
  return settleEnded(runtime, command, plan, checkAccess);
}

async function settleEnded(runtime, command, plan, checkAccess) {
  const { input, workRef } = command;
  const refs = plan?.history ?? [workRef];
  const pause = input.action === 'pause';
  if (!pause && (unresolvedOperations(ledgerFor(runtime), refs).length || command.externalIds?.length)) {
    try { command.observations = await resumeChecks(runtime, command, refs); }
    catch (error) { return record(runtime.store, command, { state: 'waiting',
      reason: '团队已停止，' + (error instanceof UserError ? error.message : '外部结果待核实。') }); }
  }
  checkScope(runtime, command, plan, checkAccess);
  if (pause) return pauseWork(runtime, command, plan, checkAccess, false);
  return finish(runtime, command, plan, { state: 'done', reason: input.delete ? '已确认停止，事项已移入回收站。' : '已确认停止。' });
}

async function runCommand(runtime, command, checkAccess, turn) {
  const { store } = runtime;
  const { input, workRef } = command;
  const found = checkedMatter(runtime, command);
  const { matter } = found;
  if (command.sent && !command.receipt && command.sent.operation !== 'stop') {
    const retired = await recoverReceipt(runtime, command);
    if (retired) return retired;
  }
  let prefetched;
  if (workRef && !input.ghostWork && !command.sent && ['cancel', 'complete'].includes(input.action) &&
      hasLivePeers(store, matter, workRef, command.binding)) {
    try { prefetched = await inspect(runtime, command, workRef); }
    catch (error) {
      if (error instanceof UserError && error.status === 503) conflict('这项工作还关联其他进行中的事项，请先核对影响范围。');
      throw error;
    }
    if (!ended.has(prefetched.status)) conflict('这项工作还关联其他进行中的事项，请先核对影响范围。');
  }
  const checkHistory = !input.ghostWork && matter.workRefs.length > 1 && requiresEndedHistory(input.action, workRef);
  if (checkHistory && !workRef) assertPermission(runtime);
  const plan = await planChange(runtime, command, found, turn);
  checkScope(runtime, command, plan, checkAccess);
  const info = workRef ? prefetched ?? await inspect(runtime, command, workRef) : undefined;
  if (checkHistory) {
    plan.history = matter.workRefs;
    for (const other of plan.history)
      if (other !== workRef) requireEnded(input.action, await inspect(runtime, command, other));
    if (!workRef) assertPermission(runtime);
  }
  if (workRef || checkHistory) checkScope(runtime, command, plan, checkAccess);
  if (checkHistory && !workRef) return settleEnded(runtime, command, plan, checkAccess);
  if (!workRef) return finish(runtime, command, plan, { state: input.action === 'pause' ? 'paused' : 'done' });
  if (input.action === 'pause') {
    if (!ended.has(info.status)) return pauseWork(runtime, command, plan, checkAccess, true);
    return settleEnded(runtime, command, plan, checkAccess);
  }
  if (['cancel', 'complete'].includes(input.action)) return stopWork(runtime, command, info, plan, checkAccess);
  if (input.action === 'resume' && !command.receipt) await resumeMatter(runtime, command, info, plan, checkAccess);
  if (input.action === 'reopen') {
    command.observations = await resumeChecks(runtime, command);
    if (input.ghostWork && matter?.status === 'paused') {
      if (ended.has(info.status)) conflict('这项工作已结束，请刷新后查看。');
      store.assertOriginalsBound(matter.id);
      if (store.constraintsForMatter(matter.id).length)
        await verifyRequiredMaterials(runtime, matter, workRef, 'append');
      checkScope(runtime, command, plan, checkAccess);
      command.reattachedPaused = true;
    }
    if (info.question) Object.assign(plan.changed, { status: 'attention', activeQuestionId: info.question.id,
      needAction: info.question.text, actionType: 'clarify' });
  }
  if (input.action === 'answer' || input.action === 'review') {
    const text = controlText(command, matter);
    if (!command.receipt && input.action === 'answer' && (!text || (matter.activeQuestionId ?? undefined) !== input.questionId ||
        info.question?.id !== input.questionId)) conflict('请重新核对当前问题。');
    if (!command.receipt && input.action === 'answer') approvalFor(runtime, command, matter, text, { questionText: info.question?.text });
    if (!command.receipt && input.decision === 'accept_done' && !ended.has(info.status)) {
      if (!['review', 'ready'].includes(info.status?.action ?? info.result?.state)) conflict('团队还在处理，暂时不能验收。');
    }
    if (!command.receipt && (!ended.has(info.status) || input.decision !== 'accept_done')) {
      command.observations = await resumeChecks(runtime, command);
      const operation = input.questionId ? 'answer' : ended.has(info.status) && info.canSubmit === false ? 'new' : 'append';
      await send(runtime, command, info, operation, text, plan, checkAccess);
    }
    if (input.decision === 'accept_done' && !ended.has(info.status)) {
      if (info.status !== 'cancelling' && command.receipt) {
        const settled = await settleRejectedReceipt(runtime, command, plan, checkAccess);
        if (settled?.result) return settled.result;
        if (settled?.info) info = settled.info;
      }
      if (!ended.has(info.status))
        return record(store, command, { state: 'waiting', reason: '已提交验收意见，等待团队确认工作结束。' });
    }
    if (input.action === 'answer' && input.questionId) {
      Object.assign(plan.changed, { status: 'active', actionType: null, activeQuestionId: null,
        options: [], needAction: '', shortSub: '已提交你的答复，等待团队处理。' });
    }
  }
  return finish(runtime, command, plan, { state: 'done', ...(command.receipt && { reason: '已提交，等待团队处理。' }) });
}

function runOnce(runtime, command, checkAccess, turn) {
  const { running } = hostFor(runtime), key = command.input.requestId;
  if (running.has(key)) return running.get(key);
  const job = runCommand(runtime, command, checkAccess, turn).catch(error => {
    const reason = error instanceof UserError ? error.message : '操作未确认，请核对团队和工作目录的状态。';
    const uncertain = command.sent || command.fences?.length;
    if (readable(runtime)) record(runtime.store, command, { state: uncertain ? 'pending' : 'failed', reason });
    if (error instanceof UserError) throw error;
    throw new UserError(reason, 503);
  }).finally(() => running.delete(key));
  running.set(key, job);
  return job;
}

export async function controlMatter(runtime, input, { checkAccess } = {}) {
  validate(input);
  const { store } = runtime;
  const origin = writable(runtime, checkAccess);
  const binding = currentBinding(store);
  const turn = verifyOrigin(store, origin, binding);
  if (turn && (input.confirmedForce || input.confirmedRelease || input.ghostWork || input.delete))
    throw new UserError('请在事项中亲自确认这次操作。', 403);
  const old = query(store, input.requestId);
  if (old) {
    const saved = JSON.parse(old.payload);
    if (!isDeepStrictEqual(saved.input, input) || !isDeepStrictEqual(saved.binding, binding) || saved.turnId !== turn?.id)
      conflict('这次请求已用于其他操作，请重新确认。');
    if (old.state === 'failed') conflict(JSON.parse(old.result).reason);
    return hostFor(runtime).running.get(input.requestId) ?? JSON.parse(old.result ?? '{"state":"pending"}');
  }
  checkRevision(store, input.revision);
  const matter = getMatterById(store, input.matterId)?.matter;
  if (!matter && !input.ghostWork) throw new UserError('找不到这个事项。', 404);
  const workRef = findWork(matter, input);
  if (turn && (!turn.contextTagIds?.includes('matter:' + input.matterId) && (!workRef || turn.selectedWorkRef !== workRef) ||
      turn.selectedWorkRef && turn.selectedWorkRef !== workRef || turn.selectedQuestionId && turn.selectedQuestionId !== input.questionId))
    throw new UserError('请先选中要操作的事项和工作。', 403);
  if (workRef) assertPermission(runtime);
  const command = { input, binding, turnId: turn?.id, workRef, createdAt: matter?.createdAt, at: new Date().toISOString(),
    epoch: Date.now(), ...(turn && { turnDigest: digest(turn.user), turnAt: origin.at }) };
  const text = ['review', 'answer'].includes(input.action) ? controlText(command, matter) : '';
  // A card can summarize the prompt. Validate an explicit answer against
  // the owner's current question after inspection and again before sending.
  if (!(input.action === 'answer' && input.confirmedRelease && workRef && matter?.activeQuestionId))
    approvalFor(runtime, command, matter, text);
  store.atomic(() => {
    const pending = store.db.prepare(`SELECT * FROM work_control_outbox WHERE state IN ('pending','waiting')
      AND (matter_id=? OR json_extract(payload,'$.workRef')=?)`).get(input.matterId, workRef ?? null);
    if (pending) {
      if (pending.state !== 'waiting' || pending.action !== 'pause' || pending.matter_id !== input.matterId ||
          JSON.parse(pending.payload).workRef !== workRef || input.mode !== 'force' || hostFor(runtime).running.has(pending.request_id))
        conflict('上次操作仍在核对，请稍后再试。');
      const prior = JSON.parse(pending.payload);
      command.fences = prior.fences;
      command.externalIds = prior.externalIds;
      store.db.prepare("UPDATE work_control_outbox SET state='superseded', result=? WHERE request_id=?")
        .run(JSON.stringify({ state: 'superseded', reason: '已改为强行中断。' }), pending.request_id);
    }
    store.enqueueMatterControl({ requestId: input.requestId, matterId: input.matterId, action: input.action, payload: command });
  });
  return runOnce(runtime, command, checkAccess, turn);
}

// Recheck outstanding work, including a stop whose acknowledgement was lost.
// A submitted command is never sent again, even after its process died.
export async function recoverMatterControls(runtime) {
  const host = hostFor(runtime);
  if (!readable(runtime) || host.closed || runtime.writeFreezeReason?.()) return;
  let unresolved = 0;
  for (const row of runtime.store.db.prepare("SELECT * FROM work_control_outbox WHERE state IN ('waiting','pending') ORDER BY rowid").all()) {
    if (host.running.has(row.request_id)) continue;
    try {
      const command = JSON.parse(row.payload);
      const { turnId, binding, input, workRef } = command;
      if (input.action !== row.action || input.matterId !== row.matter_id || input.requestId !== row.request_id) conflict();
      validate(input);
      // No intent, receipt or pause fence has crossed an execution boundary.
      // A completed session switch can invalidate the command without a project edit.
      // currentBinding refuses to decide while the switch is still in progress.
      if (!command.sent && !command.receipt && !command.fences?.length) {
        const changed = input.revision !== runtime.store.setting(setting).revision;
        const active = currentBinding(runtime.store);
        const sessionId = binding?.sessionId ?? binding?.dshSessionId;
        const switched = binding?.conversationId && binding.conversationId !== active.conversationId ||
          sessionId && sessionId !== active.sessionId || binding?.generation != null && binding.generation !== active.generation;
        if (changed || switched) {
          writable(runtime);
          const reason = changed ? '事项已有变化，这次操作未提交。请刷新后重新确认。' : '对话已切换，这次操作未提交。请刷新后重新确认。';
          const result = { state: 'failed', submitted: false, reason };
          runtime.store.db.prepare(`UPDATE work_control_outbox SET state='failed', result=?, updated_at=?
            WHERE request_id=? AND state=? AND payload=?`).run(JSON.stringify(result), Date.now(), row.request_id, row.state, row.payload);
          continue;
        }
      }
      assertSession(runtime.store, command);
      const check = turnId ? () => {
        const turn = runtime.store.turn(turnId);
        if (turn?.source !== 'user' || digest(turn.user) !== command.turnDigest ||
            turn.conversationId !== binding.conversationId || turn.generation !== binding.generation ||
            turn.dshSessionId !== binding.sessionId || turn.selectedWorkRef && turn.selectedWorkRef !== workRef ||
            !turn.contextTagIds?.includes('matter:' + input.matterId) && (!workRef || turn.selectedWorkRef !== workRef) ||
            !runtime.allowed?.(projectWriteToolName)) conflict();
        return { ...binding, source: 'user', userMessageId: turnId, text: turn.user, at: command.turnAt };
      } : undefined;
      check?.();
      await runOnce(runtime, command, check, turnId && runtime.store.turn(turnId));
    } catch { unresolved++; }
  }
  return { unresolved };
}

export function registerMatterControl(runtime, services) {
  const host = hostFor(runtime);
  Object.assign(host, { tasks: services.tasks, system: services.system, services });
  installMaterialSources(runtime);
  return async (path, input, checkAccess) => {
    if (path === '/api/matters/split') return splitSiblingMatters(runtime, input, { checkAccess });
    const match = /^\/api\/matters\/([a-z0-9][a-z0-9_-]{0,63})\/(pause|resume|cancel|complete|reopen|review|answer|reuseChoices|confirmReuseAssets)$/.exec(path);
    if (!match) throw new UserError('未找到这项操作。', 404);
    if ('matterId' in input || 'action' in input) throw new UserError('请只指定一个事项和操作。');
    if (match[2] === 'reuseChoices') {
      if (typeof checkAccess !== 'function' || writable(runtime, checkAccess))
        throw new UserError('请从当前工作区查看原件。', 403);
      assertPermission(runtime);
      currentBinding(runtime.store);
      if (input.revision !== runtime.store.setting(setting).revision) conflict();
      const rules = runtime.store.reuseChoices(match[1]);
      checkAccess();
      return { rules };
    }
    const control = match[2] === 'confirmReuseAssets'
      ? bindMatterConstraintAssets(runtime, { ...input, matterId: match[1] }, { checkAccess })
      : await controlMatter(runtime, { ...input, matterId: match[1], action: match[2] }, { checkAccess });
    checkAccess();
    await scanGhostMatterWorks(runtime);
    const view = await runtime.projectsMatters();
    checkAccess();
    return { ...matterControlView(runtime, services.modelTests?.mark(view) ?? view), control };
  };
}

export function startMatterMonitor(runtime, warn, interval = 30_000) {
  const host = hostFor(runtime);
  let scanning;
  function monitorGhostWorks() {
    if (scanning || host.closed || !readable(runtime) || runtime.writeFreezeReason?.()) return;
    scanning = (async () => {
      await scanGhostMatterWorks(runtime);
      await recoverMatterControls(runtime);
    })().catch(() => warn('暂时无法核对所有事项，稍后会再试。')).finally(() => { scanning = null; });
  }
  const timer = setInterval(() => {
    monitorGhostWorks();
  }, interval);
  timer.unref?.();
  return async () => {
    host.closed = true;
    clearInterval(timer);
    await Promise.allSettled([scanning, ...host.running.values()]);
  };
}
