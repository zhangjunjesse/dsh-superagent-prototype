import { randomUUID } from 'node:crypto';
import { transferDraftPack } from './github-draft-pack.mjs';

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
  async #trace(source, generation, request) {
    const chain = [], seen = new Set();
    let item = source, ticketId = request.ticketId, assignmentId = request.assignmentId, child;
    for (;;) {
      const peer = item.peer, current = item.generation, id = item.config.instanceId;
      this.#check(item, item === source ? generation : current, peer);
      if (seen.has(id) || seen.size >= 61) throw new Error('Invalid draft delivery ancestry');
      seen.add(id);
      const binding = await peer.call('githubDraft.binding', { request, ticketId, assignmentId, ...(child && { child }) }, 15000);
      this.#check(item, current, peer);
      chain.push({ item, peer, generation: current, ticketId, assignmentId });
      if (!binding?.parent) {
        if (chain.length < 2 || typeof binding?.operationId !== 'string' || !/^[a-f0-9]{64}$/.test(binding.operationId) || typeof binding.allowPush !== 'boolean')
          throw new Error('A delegated draft requires an admitted user grant on its original ticket');
        for (const entry of chain) this.#check(entry.item, entry.generation, entry.peer);
        return { chain, operationId: binding.operationId, allowPush: binding.allowPush };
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
      const checkPush = () => this.authorize(owner.item, owner.generation, { token, phase: 'push' });
      return await run(owner, { operationId: trace.operationId, token }, checkPush);
    } finally { this.#pending.delete(token); }
  }
  inspect(source, generation, request) {
    const { repository, head, base } = request;
    return this.#withOrder(source, generation, request, (owner, lease) =>
      owner.peer.call('githubDraft.inspect', { branches: { repository, head, base }, ...lease }, 120000));
  }
  #sameTrace(first, current) {
    return first.operationId === current.operationId && first.chain.length === current.chain.length &&
      first.chain.every((entry, i) => entry.peer === current.chain[i].peer && entry.generation === current.chain[i].generation &&
        entry.ticketId === current.chain[i].ticketId && entry.assignmentId === current.chain[i].assignmentId);
  }
  deliver(source, generation, request) {
    return this.#withOrder(source, generation, request, (owner, lease) =>
      owner.peer.call('githubDraft.perform', { request, ...lease }, 240000));
  }
  prepare(source, generation, request) {
    const { repository, head, base } = request;
    return this.#withOrder(source, generation, request, async (owner, lease, authorize) => {
      await authorize();
      const result = await owner.peer.call('githubDraft.seed', { branches: { repository, head, base }, ...lease }, 240000);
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
      return owner.peer.call('githubDraft.performLocal', { request, proof, ...lease }, 240000);
    });
  }
  async authorize(owner, generation, input) {
    const lease = this.#pending.get(input?.token);
    if (!lease || lease.owner.item !== owner || lease.owner.generation !== generation ||
        !['inspect', 'create', 'push'].includes(input.phase)) throw new Error('No active draft delivery for this connection owner');
    this.#check(owner, generation, lease.owner.peer);
    const current = await this.#trace(lease.source, lease.generation, lease.request);
    if (this.#pending.get(input.token) !== lease || !this.#sameTrace(lease.trace, current))
      throw new Error('The original draft delivery execution changed');
    if (input.phase === 'push' && !current.allowPush) throw new Error('The original ticket permits remote commits only');
    return { authorized: true, allowPush: current.allowPush };
  }
}
