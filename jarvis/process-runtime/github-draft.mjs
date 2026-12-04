import { randomUUID } from 'node:crypto';
import { transferDraftPack } from './github-draft-pack.mjs';

const inspectTimeoutMs = 120_000;
const deliveryTimeoutMs = 240_000;

// The owner rechecks the live bindings up to the group, once per hop. A write
// also registers its intent and rechecks the chain before it can proceed.
export function requestDraftAuthorization(peer, input) {
  return peer.call('githubDraft.authorize', input, input.phase === 'inspect' ? inspectTimeoutMs : deliveryTimeoutMs);
}

/** Routes a bound worker request to its direct parent's connection. No credential crosses an instance boundary. */
export class DelegatedGithubDrafts {
  #pending = new Map();
  constructor(instance, unavailable) {
    this.instance = instance;
    this.unavailable = unavailable;
  }
  #check(item, generation, peer) {
    if (!item || item.phase !== 'running' || !peer || item.peer !== peer || item.generation !== generation ||
        this.unavailable(item.config.instanceId)) throw new Error('The department is stopped, moving, or no longer owns this request');
  }
  async #trace(source, generation, request, fileRead = false) {
    const chain = [], seen = new Set();
    let item = source, ticketId = request.ticketId, assignmentId = request.assignmentId, child;
    for (;;) {
      const peer = item.peer, current = item.generation, id = item.config.instanceId;
      this.#check(item, item === source ? generation : current, peer);
      if (seen.has(id) || seen.size >= 61) throw new Error('Invalid draft delivery ancestry');
      seen.add(id);
      const method = fileRead ? 'githubDraft.fileBinding' : 'githubDraft.binding';
      const binding = await peer.call(method, { request, ticketId, assignmentId, ...(child && { child }) }, 15000);
      this.#check(item, current, peer);
      chain.push({ item, peer, generation: current, ticketId, assignmentId, child });
      if (!binding?.parent) {
        if (chain.length < 2 || typeof binding?.operationId !== 'string' || !/^[a-f0-9]{64}$/.test(binding.operationId) ||
            (fileRead ? binding.registration?.operationId !== binding.operationId : typeof binding.allowPush !== 'boolean'))
          throw new Error('A delegated draft requires an admitted user grant on its original ticket');
        for (const entry of chain) this.#check(entry.item, entry.generation, entry.peer);
        return fileRead ? { chain, operationId: binding.operationId, registration: binding.registration }
          : { chain, operationId: binding.operationId, allowPush: binding.allowPush };
      }
      child = binding.parent;
      const parent = this.instance(child.parentInstanceId);
      if (child.childInstanceId !== id || child.childTicketId !== ticketId || child.childAssignmentId !== assignmentId ||
          !item.config.allowedParents.includes(child.parentInstanceId) ||
          !parent?.config.delegationTargets.some(target => target.instanceId === id))
        throw new Error('The original direct department relationship changed');
      item = parent;
      ticketId = child.parentTicketId;
      assignmentId = child.parentAssignmentId;
    }
  }
  async #withOrder(source, generation, request, run) {
    const trace = await this.#trace(source, generation, request), owner = trace.chain[1], token = randomUUID();
    this.#pending.set(token, { source, generation, request, trace, owner });
    try {
      const checkPush = () => this.authorize(owner.item, owner.generation, { token, phase: 'push' }, false);
      return await run(owner, { operationId: trace.operationId, token }, checkPush);
    } finally { this.#pending.delete(token); }
  }
  inspect(source, generation, request) {
    const { repository, head, base } = request;
    return this.#withOrder(source, generation, request, (owner, lease) =>
      owner.peer.call('githubDraft.inspect', { branches: { repository, head, base }, ...lease }, inspectTimeoutMs));
  }
  async readDeliveredFile(source, generation, { ticketId, assignmentId, repository, head, base, candidateSha, path }) {
    const request = { ticketId, assignmentId, repository, head, base };
    const trace = await this.#trace(source, generation, request, true);
    const { chain, registration } = trace, group = chain.at(-1);
    const owner = chain.slice(0, 2).find(entry => entry.item.config.instanceId === registration.ownerInstanceId);
    if (!owner || owner === group || registration.ticketId !== group.ticketId || registration.candidateSha !== candidateSha ||
        registration.repository.toLowerCase() !== repository.toLowerCase() || registration.head !== head || registration.base !== base)
      throw new Error('原单登记的连接、研发派工路径或已交付版本与本次读取不符。');
    const result = await owner.peer.call('githubDraft.readIssuedFile', { groupInstanceId: group.item.config.instanceId, registration, path }, 120000);
    const current = await this.#trace(source, generation, request, true);
    if (!this.#sameTrace(trace, current) || current.registration.ownerInstanceId !== registration.ownerInstanceId ||
        current.registration.candidateSha !== candidateSha || current.registration.baseSha !== registration.baseSha ||
        current.registration.workRef !== registration.workRef || current.registration.ticketId !== registration.ticketId)
      throw new Error('文件核验期间，原工单的派工或交付登记已变化。');
    const receipt = result?.receipt;
    if (result?.path !== path || receipt?.operationId !== trace.operationId || receipt.repository.toLowerCase() !== repository.toLowerCase() ||
        receipt.head !== head || receipt.base !== base || receipt.candidateSha !== candidateSha || receipt.baseSha !== registration.baseSha)
      throw new Error('连接所属方返回的文件未绑定指定原工单和固定提交。');
    return result;
  }
  #sameTrace(first, current) {
    return first.operationId === current.operationId && first.chain.length === current.chain.length &&
      first.chain.every((entry, i) => entry.peer === current.chain[i].peer && entry.generation === current.chain[i].generation &&
        entry.ticketId === current.chain[i].ticketId && entry.assignmentId === current.chain[i].assignmentId);
  }
  deliver(source, generation, request) {
    return this.#withOrder(source, generation, request, (owner, lease) =>
      owner.peer.call('githubDraft.perform', { request, ...lease }, deliveryTimeoutMs));
  }
  prepare(source, generation, request) {
    const { repository, head, base } = request;
    return this.#withOrder(source, generation, request, async (owner, lease, authorize) => {
      await authorize();
      const result = await owner.peer.call('githubDraft.seed', { branches: { repository, head, base }, ...lease }, deliveryTimeoutMs);
      if (result.operationId !== lease.operationId) throw Error('The project checkout belongs to a different order');
      await transferDraftPack(owner.item.config.stateDir, source.config.stateDir, result.seed, authorize);
      return result;
    });
  }
  deliverLocal(source, generation, request) {
    return this.#withOrder(source, generation, request, async (owner, lease, authorize) => {
      await authorize();
      const proof = await source.peer.call('githubDraft.export', { request, operationId: lease.operationId }, 240000);
      if (proof.operationId !== lease.operationId) throw Error('The local commit belongs to a different order');
      await transferDraftPack(source.config.stateDir, owner.item.config.stateDir, proof.pack, authorize);
      return owner.peer.call('githubDraft.performLocal', { request, proof, ...lease }, deliveryTimeoutMs);
    });
  }
  async authorize(owner, generation, input, registerWrite = true) {
    const lease = this.#pending.get(input?.token);
    if (!lease || lease.owner.item !== owner || lease.owner.generation !== generation ||
        !['inspect', 'create', 'push'].includes(input.phase)) throw new Error('No active draft delivery for this connection owner');
    this.#check(owner, generation, lease.owner.peer);
    const current = await this.#trace(lease.source, lease.generation, lease.request);
    if (this.#pending.get(input.token) !== lease || !this.#sameTrace(lease.trace, current))
      throw new Error('The original draft delivery execution changed');
    if (input.phase === 'push' && !current.allowPush) throw new Error('The original ticket permits remote commits only');
    if (registerWrite && input.phase !== 'inspect' && lease.request.candidateSha) {
      const group = current.chain.at(-1);
      // The original order must be able to find in-flight writes even if the worker never returns.
      const ack = await group.peer.call('githubDraft.remember', { hop: { request: lease.request, ticketId: group.ticketId,
        assignmentId: group.assignmentId, child: group.child }, operationId: current.operationId,
        ownerInstanceId: owner.config.instanceId }, 15000);
      if (!ack?.registered) throw new Error('The original group could not record the pending write');
      for (const entry of current.chain) this.#check(entry.item, entry.generation, entry.peer);
      const confirmed = await this.#trace(lease.source, lease.generation, lease.request);
      if (this.#pending.get(input.token) !== lease || !this.#sameTrace(current, confirmed))
        throw new Error('The original execution changed before the write');
      if (input.phase === 'push' && !confirmed.allowPush) throw new Error('The original ticket permits remote commits only');
      return { authorized: true, allowPush: confirmed.allowPush };
    }
    return { authorized: true, allowPush: current.allowPush };
  }
  async history(group, generation, input) {
    const peer = group.peer;
    this.#check(group, generation, peer);
    const record = await peer.call('githubDraft.historyBinding', input, 15000);
    this.#check(group, generation, peer);
    if (!record || record.operationId !== input.operationId) throw new Error('原集团工单没有登记这次交付。');
    const owner = this.instance(record.ownerInstanceId);
    if (!owner?.peer || owner.phase !== 'running') return { operationId: record.operationId, state: 'unavailable',
      message: '管理部实例未运行，等待恢复后核对 GitHub。' };
    const ownerPeer = owner.peer, ownerGeneration = owner.generation;
    this.#check(owner, ownerGeneration, ownerPeer);
    const result = await ownerPeer.call('githubDraft.observe', { groupInstanceId: group.config.instanceId, record }, 90000);
    this.#check(owner, ownerGeneration, ownerPeer);
    this.#check(group, generation, peer);
    if (result.operationId !== record.operationId) throw new Error('管理部读回了其他工单的交付记录。');
    return result;
  }
}
