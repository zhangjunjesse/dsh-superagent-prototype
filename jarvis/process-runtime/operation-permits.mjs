import { randomUUID } from 'node:crypto';
import { currentEpoch } from './operation-changes.mjs';
import * as runtime from '../../lib/process-runtime.js';
import { isDeepStrictEqual } from 'node:util';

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

// Only the shared native host consumes these references. No authority is stored in
// the model, the terminal, or a persisted "last successful check".
export class OperationPermits {
  #entries = new Map();
  #calls = new Map();
  #disabled = false;
  #counts = { requests: 0, hits: 0, shared: 0, invalidations: 0, checks: 0, failures: 0 };
  constructor(manager) { this.manager = manager; }
  stats() { return { ...this.#counts, scopes: this.#entries.size, pending: this.#calls.size }; }
  disable() {
    this.#disabled = true;
    for (const entry of this.#entries.values()) this.#forget(entry);
    for (const call of this.#calls.values()) this.#cancel(call);
  }
  #cancel(call) {
    call.invalid = true;
    call.verification?.abort(obsolete());
  }
  #forget(entry) {
    entry.invalid = true;
    if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
  }
  revokeEpoch(item, epoch) {
    for (const call of this.#calls.values()) {
      if (call.verification && call.owners.some(row => row.item === item &&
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
        item.config.stateDir !== row.config.stateDir) throw obsolete();
  }
  #owner(item, ticketId) {
    const { peer, generation, stopEpoch, config } = item;
    const row = { item, ticketId, peer, generation, stopEpoch, id: config.instanceId, config, protocol: item.operationProtocol };
    this.#current(row);
    return row;
  }
  gate(item, generation) {
    const verifyModel = (input, signal) => this.#verifyModel(item, generation, input, signal);
    return { verifyModel, open: ({ sessionId, ticketId, assignmentId, tool, signal, acceptanceId, assertCurrent }) => {
      if (!supported(item)) return;
      if (generation !== item.generation || !ticketId || !assignmentId || !sessionId) throw obsolete();
      const id = randomUUID(), owner = this.#owner(item, ticketId);
      const call = { item, ticketId, assignmentId, tool, sessionId, signal, owners: [owner], acceptanceId, assertCurrent };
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
        signal?.removeEventListener('abort', finish);
        if (call.entry && !call.entry.loaded && --call.entry.waiters === 0) this.#forget(call.entry);
      };
      signal?.addEventListener('abort', finish, { once: true });
      return { id, check, finish, fullPolicy: this.#disabled, lock: start => this.manager.launchLock.run(start),
        accept: receipt => {
          if (receipt?.id !== id || call.invalid || this.#calls.get(id) !== call) throw obsolete();
          call.contract = receipt.contract;
        } };
    } };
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
    const send = start => this.manager.launchLock.run(() => { check(); return start(); });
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
      entry.tools = new Set(answer.tools.filter(tool => (!entry.tools || entry.tools.has(tool)) &&
        (!['bash', 'pwsh', 'run_model_verification'].includes(tool) || target.tools.includes(tool))));
      if (answer.parent !== undefined) edgeKey(answer.parent);
      edge = answer.parent;
    }
    return true;
  }
  async check(item, input, operationId, epoch) {
    const { ticket, assignment, invocation: { parent, tool } } = input;
    this.manager.operationStops?.check(item.config.instanceId, ticket.id);
    const call = operationId && this.#calls.get(operationId);
    if (operationId && (!call || call.invalid || call.bound || call.item !== item || call.ticketId !== ticket.id ||
        call.assignmentId !== assignment.id || call.tool !== tool)) throw obsolete();
    if (call) {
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
    if (entry && entry.owners[0].epoch !== epoch) { this.#forget(entry); entry = undefined; }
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
