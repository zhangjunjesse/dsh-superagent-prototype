import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants as limits } from 'node:buffer';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFile, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { currentEpoch, revisionNames } from './operation-changes.mjs';
import * as runtime from '../../lib/process-runtime.js';
import { isDeepStrictEqual, promisify, types } from 'node:util';

const obsolete = () => new Error('当前派工的授权已变更，命令未启动。');
// During a local source update a previous compiled runtime may still be loaded.
// Activate reuse only after both the owner and the host support launch-time checks.
const supported = item => item?.operationProtocol === 2 && typeof runtime.evaluateTaskMaterialAdmission === 'function';
const edgeFields = ['ticketId', 'assignmentId', 'decisionId', 'instanceId', 'delegationId'];
function edgeKey(edge) {
  const fields = edgeFields.map(key => edge?.[key]);
  if (!fields.every(field => typeof field === 'string' && field.length && field.length <= 200)) throw obsolete();
  return fields;
}

const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const grantQueries = new WeakMap();
// Only read the projects bound to this ticket. The owner registry and original
// ticket grants are used together, never a role supplied by the invoking tool.
function repoRevision(manager, instanceId, ticketId) {
  const db = manager.workspaceRuntime?.repoRegistry?.db;
  if (!db || ticketId === undefined) return;
  let query = grantQueries.get(db);
  if (!query) {
    query = db.prepare(`SELECT birth.repoId,birth.workRef,birth.birthRepoGrant,birth.remoteGrant,
      origin.userOriginGrant,origin.originId,origin.remoteGrant AS originalRemoteGrant,
      repo.projectId,repo.updatedAt,repo.credentialId,repo.alias,repo.remoteUrl,
      policy.orgId,policy.updatedAt AS policyRevision,policy.repoAccessRole,
      policy.boundRepoIdsJson,policy.protectedBranchesJson,policy.constraintsJson
      FROM ticket_birth_grants birth LEFT JOIN work_repo_grants origin USING(workRef,repoId)
      LEFT JOIN project_repositories repo ON repo.repoId=birth.repoId
      LEFT JOIN org_repo_policies policy ON policy.projectId=repo.projectId AND policy.orgId IN (SELECT value FROM json_each(?))
      WHERE birth.instanceId=? AND birth.ticketId=? ORDER BY birth.repoId,policy.orgId`);
    grantQueries.set(db, query);
  }
  const owners = new Set([instanceId]);
  for (const id of owners)
    for (const parent of manager.instances.get(id)?.config.allowedParents ?? []) owners.add(parent);
  return query.all(JSON.stringify([...owners]), instanceId, ticketId);
}

// Neither a Promise resolving to true nor a late rejection is an authorization.
function synchronous(result) {
  if (!types.isPromise(result)) return result;
  void result.catch(() => {});
  throw obsolete();
}

function liveRevisions(manager, item, ticketId) {
  const { instanceId, allowedParents, delegationTargets, workerTools, workerSkills } = item.config;
  const scope = ticketId === undefined ? { instanceId } : { instanceId, ticketId };
  const fence = manager.launchLock.revisions(scope);
  const host = synchronous(manager.readOperationRevisions?.(scope));
  if (!fence.notPausedOrStopped || manager.executionHeld || item.executionHeld || manager.paused || item.paused ||
      manager.readOperationRevisions && host?.notPausedOrStopped !== true) throw obsolete();
  const revision = (name, ...facts) => {
    const values = [fence[name], ...[manager, item, item.config].filter(obj => Object.hasOwn(obj, name)).map(obj => obj[name])];
    if (host) values.push(host[name]);
    if (values.some(v => !(Number.isSafeInteger(v) && v >= 0 || typeof v === 'string' && v.trim()))) throw obsolete();
    return digest([values, facts]);
  };
  return {
    executionEpoch: revision('executionEpoch', item.generation, item.stopEpoch),
    topologyRevision: revision('topologyRevision', allowedParents, delegationTargets?.map(t => t.instanceId)),
    capabilityRevision: revision('capabilityRevision', workerTools, workerSkills, delegationTargets?.map(t => t.tools)),
    repoGrantRevision: revision('repoGrantRevision', repoRevision(manager, instanceId, ticketId)),
    notPausedOrStopped: true,
  };
}

function requiresConstraints(source) {
  return source?.constraintsRequired === true || source?.requireHostAttestedConstraints === true ||
    source?.hostAttestedConstraints != null || source?.materialPolicy === 'must_reuse' || source?.policy === 'must_reuse';
}

function verifyHostAttestedConstraints(manager, call) {
  const verify = manager.verifyHostAttestedConstraints;
  const required = call.requiresConstraints || [manager, call.item, call.item.config].some(requiresConstraints);
  if (verify !== call.verifier) throw obsolete();
  if (verify === undefined && !required) return;
  const { ticketId, assignmentId, tool, sessionId, path } = call;
  if (typeof verify !== 'function' || types.isAsyncFunction(verify) ||
      synchronous(verify.call(manager, { stage: 'tool', instanceId: call.item.config.instanceId,
        ticketId, assignmentId, tool, sessionId, ...(path !== undefined && { path }),
        ...(required && { constraintsRequired: true }) })) !== true)
    throw Object.assign(new Error('还没核实必须复用的原件和来源，已暂停这步操作。请核对指定的原件。'),
      { code: 'MUST_REUSE', status: 'blocked', needsUser: true });
}

const id = z.string().min(1).max(200).refine(value => !value.includes('\0') && value.trim() === value);
const supply = z.strictObject({
  id, instanceId: id, ticketId: id, assignmentId: id, decisionId: id, delegationId: id, childInstanceId: id,
  childAssignmentId: id, requestId: id, revision: z.int().positive(), attempt: z.int().min(1).max(3),
  operation: z.enum(['git_read', 'workspace_read']), repoId: id.refine(value => !/[\\/:*?"<>|\x00-\x1f\x7f]|[.]$/.test(value)),
  headSha: z.string().regex(/^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  path: z.string().min(1).max(1000).refine(path => path.isWellFormed() && !path.startsWith('-')
    && !/[\\:*?"<>|\x00-\x1f\x7f]/.test(path) && path.split('/').every(part =>
    part && !/[. ]$/.test(part) && !/^(?:\.git|\.sj-workspace-lease\.json|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i.test(part))),
});
const run = promisify(execFile), read = promisify(readFile);
const maxBytes = Math.floor(limits.MAX_STRING_LENGTH / 4) * 3;
const denied = () => new Error('无法核实补交资料的授权、文件位置或版本，请重新确认。');
function supplyRoot(grant) {
  const root = grant.root;
  if (!root || !isAbsolute(root) || !lstatSync(root).isDirectory() || relative(root, realpathSync.native(root))) throw denied();
  return root;
}
// Callers can select a specific authorized file. They cannot supply argv, a
// shell, environment, flags, or a ref expression. Git may not fetch missing
// objects, invoke hooks, use external diff drivers or read user credentials.
function inspectGit(root, gitDir, args, signal) {
  const directory = gitDir ?? join(root, '.git');
  if (!isAbsolute(directory) || !lstatSync(directory).isDirectory() || relative(directory, realpathSync.native(directory))) throw denied();
  return run('git', ['--no-pager', '--no-replace-objects', '--literal-pathspecs', '--git-dir=' + directory, '--work-tree=' + root,
    '-c', 'protocol.allow=never', '-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', ...args],
  { signal, windowsHide: true, cwd: dirname(process.execPath), encoding: 'buffer', maxBuffer: maxBytes,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: process.env.TMPDIR,
      GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' } })
    .then(({ stdout }) => stdout, () => { throw denied(); });
}
function fileIdentity(file, stat) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxBytes) || relative(file, realpathSync.native(file))) throw denied();
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}
async function inspectWorkspace(root, action, launch, signal) {
  const file = join(root, action.path);
  const identity = () => fileIdentity(file, lstatSync(file, { bigint: true }));
  const before = identity();
  const fd = launch(() => openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const check = () => {
      if (identity() !== before || fileIdentity(file, fstatSync(fd, { bigint: true })) !== before) throw denied();
    };
    check();
    const data = await read(fd, { signal });
    check();
    return data;
  } finally { closeSync(fd); }
}

// Only the shared native host consumes these references. No authority is stored in
// the model, the terminal, or a persisted "last successful check".
export class OperationPermits {
  #entries = new Map();
  #calls = new Map();
  #disabled = false;
  #counts = { requests: 0, hits: 0, shared: 0, invalidations: 0, checks: 0, failures: 0 };
  constructor(manager) { this.manager = manager; }
  // The manager creates and retires its lock after constructing this service.
  get launchLock() { return this.manager.launchLock; }
  stats() { return { ...this.#counts, scopes: this.#entries.size, pending: this.#calls.size }; }
  disable() {
    this.#disabled = true;
    for (const entry of this.#entries.values()) this.#forget(entry);
    for (const call of this.#calls.values()) this.#cancel(call);
  }
  #cancel(call) {
    call.invalid = true;
    call.verification?.abort(obsolete());
    call.deployment?.abort(obsolete());
  }
  #forget(entry) {
    entry.invalid = true;
    if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
  }
  revokeEpoch(item, epoch) {
    for (const call of this.#calls.values()) {
      if ((call.verification || call.deployment) && call.owners.some(row => row.item === item &&
          (row.epoch === epoch || call.item === item && call.contract === epoch))) this.#cancel(call);
    }
    for (const entry of this.#entries.values()) {
      if (entry.owners.some(row => row.item === item && row.epoch === epoch)) {
        this.#counts.invalidations++;
        this.#forget(entry);
      }
    }
  }
  revoke(item, ticketId) {
    for (const entry of this.#entries.values()) {
      if (!entry.owners.some(row => row.item === item && (!ticketId || row.ticketId === ticketId))) continue;
      this.#counts.invalidations++;
      this.#forget(entry);
    }
    for (const call of this.#calls.values()) {
      if (call.owners.some(row => row.item === item && (!ticketId || row.ticketId === ticketId))) this.#cancel(call);
    }
  }
  bindParent(id, item, ticketId, edge) {
    const call = this.#calls.get(id);
    if (!call || call.invalid || !call.bound) throw obsolete();
    let row = call.owners.find(owner => owner.item === item);
    if (!row) {
      row = this.#owner(item, ticketId);
      row.edge = edge;
      call.owners.push(row);
    }
    if (row.ticketId !== ticketId) throw obsolete();
    return epoch => {
      this.#current(row);
      if (call.invalid || (row.epoch && row.epoch !== epoch) ||
          row.protocol === 2 && !currentEpoch(row.config.stateDir, epoch)) throw obsolete();
      row.epoch = epoch;
    };
  }
  #current(row) {
    const { item, peer, generation, stopEpoch, id } = row, m = this.manager;
    m.operationStops?.check(id, row.ticketId);
    if (m.closing || m.reconfiguring || m.instances.get(id) !== item || item.peer !== peer || !peer || peer.closed ||
        peer.channel?.connected === false || item.generation !== generation || item.stopEpoch !== stopEpoch ||
        !['starting','running'].includes(item.phase) || item.pullProtocol !== 1 || item.operationProtocol !== row.protocol ||
        m.topologyTransitions.has(id) || m.capabilityTransitions.has(id) || m.capabilityHolds.get(id)?.frozen ||
        item.config.stateDir !== row.stateDir || item.config.instanceId !== id || m.launchLock !== row.lock ||
        m.readOperationRevisions !== row.readRevisions) throw obsolete();
    const live = liveRevisions(m, item, row.ticketId);
    if (revisionNames.some(key => live[key] !== row.revisions[key])) throw obsolete();
  }
  #owner(item, ticketId) {
    const { peer, generation, stopEpoch, config } = item;
    const row = { item, ticketId, peer, generation, stopEpoch, id: config.instanceId, config, protocol: item.operationProtocol,
      stateDir: config.stateDir, lock: this.launchLock, readRevisions: this.manager.readOperationRevisions,
      revisions: liveRevisions(this.manager, item, ticketId) };
    this.#current(row);
    return row;
  }
  #assertPermit(call, check, start) {
    if (types.isAsyncFunction(start) || types.isGeneratorFunction(start) || typeof start !== 'function') throw obsolete();
    // The Router can be processing a candidate with no ticket yet, including
    // a request to supply missing proof. It has no Worker tool authority.
    if (!call.routerRequest) verifyHostAttestedConstraints(this.manager, call);
    check(true);
    return start();
  }
  // The authenticated parent must resolve the exact outstanding attempt,
  // checkout lease and live policy independently of the child's request.
  async executeSupplyAction(supplyAction, signal) {
    const parsed = supply.safeParse(supplyAction);
    if (!parsed.success) throw denied();
    const action = Object.freeze(parsed.data);
    const { instanceId, ticketId, assignmentId, childInstanceId, operation, repoId, headSha } = action;
    const { instances, authorizeSupplyAction, verifyHostAttestedConstraints: verifier } = this.manager;
    const item = instances.get(instanceId);
    if (!supported(item) || !authorizeSupplyAction || types.isAsyncFunction(authorizeSupplyAction) ||
        childInstanceId === instanceId) throw denied();
    const owner = this.#owner(item, ticketId);
    const call = { item, ticketId, assignmentId, tool: operation, sessionId: 'supply-' + action.id, verifier };
    const { evaluateRepoPermission } = await import('../workspace-hub/repo-registry.mjs');
    let pinned;
    const check = () => {
      signal?.throwIfAborted();
      this.#current(owner);
      if (authorizeSupplyAction !== this.manager.authorizeSupplyAction || !item.config.workerTools.includes('read') ||
          !item.config.delegationTargets.some(target => target.instanceId === childInstanceId && target.tools.includes('read'))) throw denied();
      const grant = synchronous(authorizeSupplyAction.call(this.manager, action));
      const permission = grant?.permission;
      if (!isDeepStrictEqual(grant?.supplyAction, action) || !permission?.userOriginGrant || !permission.birthRepoGrant ||
          !permission.projectId || !permission.workRef || permission.repoId != null && permission.repoId !== repoId ||
          !evaluateRepoPermission({ ...permission, orgId: instanceId, assignmentId, repoId, kind: 'read', action: 'read',
            current: owner.revisions, activeOperationPermit: owner.revisions }).allowed) throw denied();
      const binding = { root: supplyRoot(grant), gitDir: grant.gitDir, permission };
      if (pinned && !isDeepStrictEqual(pinned, binding)) throw denied();
      pinned ??= structuredClone(binding);
      this.#current(owner);
    };
    check();
    this.launchLock.consumeSupplyAttempt(action);
    const launch = start => this.launchLock.run(() => this.#assertPermit(call, check, start));
    const { root, gitDir } = pinned;
    const git = args => launch(() => inspectGit(root, gitDir, args, signal));
    const checkHead = async () => {
      if ((await git(['rev-parse', '--verify', 'HEAD'])).toString().trim() !== headSha) throw denied();
    };
    let bytes;
    if (operation === 'git_read') {
      // Exclude symlink blobs and submodules and bind cat-file to the object
      // already resolved under the exact commit, even across two Git processes.
      const entry = (await git(['ls-tree', '-z', headSha, '--', action.path])).toString();
      const match = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t/.exec(entry);
      if (!match || entry.slice(match[0].length) !== action.path + '\0') throw denied();
      bytes = await git(['cat-file', 'blob', match[1]]);
    } else {
      await checkHead();
      bytes = await inspectWorkspace(root, action, launch, signal);
      await checkHead();
    }
    const result = { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, data: bytes.toString('base64') };
    return launch(() => result);
  }
  gate(item, generation) {
    const verifyModel = (input, signal) => this.#verifyModel(item, generation, input, signal);
    const open = (input, request) => {
      const { sessionId, ticketId, assignmentId, tool, signal, acceptanceId, assertCurrent } = input;
      const routerRequest = request && input.role === 'orchestrator';
      const constrained = [input, this.manager, item, item.config].some(requiresConstraints);
      // Returning no permit here would send the native caller down its unlocked launch path.
      if (!supported(item)) throw obsolete();
      if (generation !== item.generation || !sessionId || !tool || !routerRequest && (!ticketId || !assignmentId) ||
          routerRequest && (ticketId !== undefined && !ticketId || assignmentId !== undefined && !ticketId)) throw obsolete();
      signal?.throwIfAborted();
      const id = randomUUID(), owner = this.#owner(item, ticketId);
      const call = { item, ticketId, assignmentId, tool, sessionId, signal, owners: [owner], acceptanceId, assertCurrent, routerRequest,
        verifier: this.manager.verifyHostAttestedConstraints, requiresConstraints: constrained };
      if (['write', 'edit'].includes(tool)) call.path = input.path;
      if (input.deployment) call.deployment = new AbortController();
      this.#calls.set(id, call);
      const check = final => {
        signal?.throwIfAborted();
        this.#current(owner);
        if (call.invalid || this.#calls.get(id) !== call) throw obsolete();
        // A non-pull ticket stays on its native per-invocation authorization.
        if (call.bound && (!call.ready || !call.contract)) throw obsolete();
        if (final && call.bound && !currentEpoch(owner.config.stateDir, call.contract)) throw obsolete();
        call.verify?.(final);
      };
      const finish = () => {
        if (!this.#calls.delete(id)) return;
        call.verification?.abort(obsolete());
        call.deployment?.abort(obsolete());
        signal?.removeEventListener('abort', finish);
        if (call.entry && !call.entry.loaded && --call.entry.waiters === 0) this.#forget(call.entry);
      };
      signal?.addEventListener('abort', finish, { once: true });
      const consumePermit = start => this.launchLock.run(() => {
        if (!call.accepted || call.attempted || call.invalid || this.#calls.get(id) !== call) throw obsolete();
        call.attempted = true;
        return this.#assertPermit(call, check, start);
      });
      return { id, check, finish, fullPolicy: request || this.#disabled, lock: consumePermit, consumePermit,
        ...(call.deployment && { deploymentSignal: call.deployment.signal }),
        accept: receipt => {
          if (receipt?.id !== id || call.invalid || call.accepted || this.#calls.get(id) !== call) throw obsolete();
          call.accepted = true;
          call.requiresConstraints ||= requiresConstraints(receipt);
          call.contract = receipt.contract;
        } };
    };
    return { verifyModel, open: input => open(input, false),
      openRequest: input => open({ ...input, tool: 'agent/request' }, true) };
  }
  // A bound, one-use native call authorizes a job. Every potentially billable send still needs this
  // live chain, the original material contract and the host's independent project policy and budget.
  async #verifyModel(item, generation, { id, contract, sessionId, selection }, signal) {
    const call = this.#calls.get(id), tool = 'run_model_verification';
    if (!this.manager.modelVerification || item.generation !== generation || !call || call.item !== item ||
        !call.bound || !call.ready || call.invalid || call.verification || call.tool !== tool || call.sessionId !== sessionId ||
        !selection || selection.ticketId !== call.ticketId || selection.assignmentId !== call.assignmentId ||
        selection.decisionId !== call.decisionId || selection.instanceId !== item.config.instanceId ||
        !call.acceptanceId || selection.acceptanceId !== call.acceptanceId || !call.assertCurrent || !call.signal) throw obsolete();
    const root = call.owners.at(-1);
    if (root.id !== 'root' || call.owners.some(row => row.protocol !== 2)) throw obsolete();
    const authority = root.edge ?? { assignmentId: call.assignmentId, decisionId: call.decisionId };
    call.contract = contract;
    call.verification = new AbortController();
    const active = AbortSignal.any([signal, call.signal, call.verification.signal]);
    const check = () => {
      active.throwIfAborted();
      if (call.invalid || this.#calls.get(id) !== call || !currentEpoch(item.config.stateDir, contract)) throw obsolete();
      call.assertCurrent();
      for (const [index, row] of call.owners.entries()) {
        if (!row.item.config.workerTools.includes(tool)) throw obsolete();
        if (index > 0) {
          const child = call.owners[index - 1];
          if (!child.item.config.allowedParents.includes(row.id) ||
              !row.item.config.delegationTargets.some(t => t.instanceId === child.id && t.tools.includes(tool))) throw obsolete();
        }
      }
      call.verify(true);
    };
    check();
    const proof = await root.peer.call('modelVerification.scope', { ticketId: root.ticketId,
      assignmentId: authority.assignmentId, decisionId: authority.decisionId, selection }, 5000);
    check();
    if (!proof?.matterId || !proof.requirementsRevision || !proof.version || !proof.workRef || proof.step?.id !== call.acceptanceId ||
        proof.step.instanceId !== item.config.instanceId || proof.step.channel !== 'browser')
      return { status: 'blocked', code: 'plan_missing', message: '缺少已核准的模型验证步骤或候选版本，未发出真实请求。' };
    const send = start => this.launchLock.run(() => this.#assertPermit(call, check, start));
    try {
      return await this.manager.modelVerification({
        instanceId: item.config.instanceId, ticketId: call.ticketId, assignmentId: call.assignmentId, decisionId: call.decisionId,
        acceptanceId: call.acceptanceId, rootTicketId: root.ticketId, rootAssignmentId: authority.assignmentId,
        workRef: proof.workRef, matterId: proof.matterId, requirementsRevision: proof.requirementsRevision,
        version: proof.version, step: proof.step,
      }, { signal: active, check, send });
    } catch {
      // A transport exception can carry secrets, or follow a paid operation. Return neither the exception nor a retry hint.
      throw new Error('Model verification receipt unavailable');
    }
  }
  #ownersCurrent(owners) {
    for (const row of owners) {
      this.#current(row);
      if (row.protocol === 2 && !currentEpoch(row.config.stateDir, row.epoch)) throw obsolete();
    }
  }
  #verify(entry) {
    if (this.#disabled || entry.invalid || this.#entries.get(entry.key) !== entry) throw obsolete();
    for (const row of entry.owners) this.#current(row);
  }
  async #load(entry, first) {
    let edge = first;
    const seen = new Set(entry.owners.map(row => row.id));
    while (edge) {
      edgeKey(edge);
      const from = entry.owners.at(-1), item = this.manager.instances.get(edge.instanceId);
      if (!item || seen.has(edge.instanceId) || !from.config.allowedParents.includes(edge.instanceId)) throw obsolete();
      if (!supported(item)) return false;
      const row = this.#owner(item, edge.ticketId);
      row.edge = edge;
      const target = row.config.delegationTargets.find(t => t.instanceId === from.id);
      if (!target?.tools?.length) throw obsolete();
      seen.add(row.id);
      // Register *before* sending so a stop can also invalidate the in-flight reply.
      entry.owners.push(row);
      const round = randomUUID();
      this.#counts.requests++;
      const answer = await row.peer.call('taskMaterials.permitScope', { round, receiver: from.id, parent: edge }, 5000);
      this.#verify(entry);
      if (!answer || answer.round !== round || !isDeepStrictEqual(answer.binding, edge)) throw obsolete();
      if (answer.dynamic === true) return false;
      row.epoch = answer.epoch;
      if (!currentEpoch(row.config.stateDir, row.epoch)) throw obsolete();
      if (answer.authorized !== true || !Array.isArray(answer.tools) || !answer.tools.length ||
          !answer.tools.every(tool => typeof tool === 'string' && tool)) throw obsolete();
      entry.tools = new Set(answer.tools.filter(tool => (!entry.tools || entry.tools.has(tool)) && target.tools.includes(tool)));
      if (answer.parent !== undefined) edgeKey(answer.parent);
      edge = answer.parent;
    }
    return true;
  }
  async check(item, input, operationId, epoch) {
    const { ticket, assignment, invocation: { parent, tool } } = input;
    this.manager.operationStops?.check(item.config.instanceId, ticket.id);
    const call = operationId && this.#calls.get(operationId);
    const constrained = [ticket, assignment, input.invocation, input].some(requiresConstraints);
    if (!call && (constrained || [this.manager, item, item.config].some(requiresConstraints))) throw obsolete();
    if (operationId && (!call || call.invalid || call.bound || call.item !== item || call.ticketId !== ticket.id ||
        call.assignmentId !== assignment.id || call.tool !== tool)) throw obsolete();
    if (call) {
      call.requiresConstraints ||= constrained;
      call.bound = true;
      call.decisionId = ticket.decisionId;
      call.owners[0].epoch = epoch;
      call.verify = () => this.#ownersCurrent(call.owners);
      call.verify();
    }
    // Keep the original per-operation protocol for legacy clients, unbound
    // actions and business adapters with their own side-effect authorization.
    if (!call || !parent || this.#disabled || !supported(this.manager.instances.get(parent.instanceId))) return;
    const key = JSON.stringify([item.config.instanceId, item.generation, item.stopEpoch, ticket.id, assignment.id,
      ticket.decisionId, ticket.scope, ticket.strength, ...edgeKey(parent)]);
    let entry = this.#entries.get(key);
    if (entry) {
      try {
        if (entry.owners[0].epoch !== epoch) throw obsolete();
        this.#verify(entry);
      } catch { this.#forget(entry); entry = undefined; }
    }
    if (!entry) {
      entry = { key, waiters: 0, owners: [{ ...this.#owner(item, ticket.id), epoch }] };
      this.#entries.set(key, entry);
      entry.ready = this.#load(entry, parent).then(usable => {
        if (!usable) this.#forget(entry);
        entry.loaded = true;
        return usable;
      }, error => { this.#counts.failures++; this.#forget(entry); throw error; });
    } else if (entry.loaded) this.#counts.hits++;
    else this.#counts.shared++;
    call.entry = entry;
    entry.waiters++;
    const ready = await entry.ready;
    if (call.invalid || this.#calls.get(operationId) !== call) throw obsolete();
    if (!ready) return;
    call.owners = entry.owners;
    call.verify = () => {
      if (call.invalid || call.signal?.aborted) throw obsolete();
      try {
        this.#verify(entry);
        for (const row of entry.owners)
          if (!currentEpoch(row.config.stateDir, row.epoch)) throw obsolete();
      } catch (error) { this.#forget(entry); throw error; }
      if (!entry.tools.has(tool)) throw new Error('原派工未授权使用该工具。');
      this.#counts.checks++;
    };
    call.verify();
    return call.verify;
  }
  complete(id, bundle, input) {
    if (!id) return;
    const call = this.#calls.get(id);
    if (!call || call.invalid || !call.bound) throw obsolete();
    const verify = call.verify;
    call.requiresConstraints ||= requiresConstraints(bundle) || bundle?.requirements?.some(requiresConstraints);
    const target = call.item.config.instanceId;
    // An unscoped requirement applies to shell tools. Keep optional and other
    // tools' facts out of the launch decision. The owner checks the full bundle.
    const requirements = structuredClone((bundle?.requirements ?? []).filter(row =>
      (!row.targetInstanceId || row.targetInstanceId === target) && (!row.tool || row.tool === call.tool)
      && input.invocation.operations.includes(row.operation)));
    const ids = new Set(requirements.map(row => row.id));
    const facts = structuredClone((bundle?.facts ?? []).filter(fact => ids.has(fact.requirementId)));
    call.verify = final => {
      verify?.(final);
      if (final && requirements.length && runtime.evaluateTaskMaterialAdmission(requirements, facts, Date.now(), target).status !== 'ready')
        throw new Error('启动时所需资料已失效，请重新核实。');
    };
    call.ready = true;
  }
}
