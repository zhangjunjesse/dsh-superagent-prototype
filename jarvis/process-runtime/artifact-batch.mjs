/** Private, process-bound control for a series of ordinary artifact.transfer reads. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PullGrantRequestSchema, ArtifactWireTransferSchema, ArtifactHostChunkSchema } from '../../lib/process-runtime.js';
import { nativeHash } from './native-journal.mjs';

const key = z.object({ version: z.literal(1), requestId: z.string().uuid(), leaseId: z.string().uuid() }).strict();
const remaining = z.number().int().positive().max(590000);
const open = key.omit({ leaseId: true }).extend({ remaining, first: ArtifactWireTransferSchema, manifest: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const envelope = key.extend({ remaining: remaining.max(30000), transfer: ArtifactWireTransferSchema }).strict();
const expires = (end, cap, reserve = 0) => {
  const left = Math.min(cap, Math.floor(end - performance.now() - reserve));
  if (left < 1) throw new Error('Artifact transfer deadline exhausted');
  return left;
};
const margin = 20;

// Use the same transfer policy on both sides of IPC. Explain a repository
// handoff refusal directly, without exposing schema paths or a JSON diagnostic.
function validateArtifactPurpose(schema, value) {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const refusal = result.error.issues.find(issue => issue.params?.reason === 'repository-payload');
  if (refusal) throw new Error(refusal.message);
  throw result.error;
}

/** Race the caller's original admission with IPC. Cancellation sends a separate authenticated request. */
async function cancellable(promise, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}

/** Runs in the receiving process. Never send new fields into the legacy transfer schema. */
export async function openArtifactLease(peer, grant, budget) {
  const requestId = randomUUID(), deadline = performance.now() + Math.min(240000, budget.remaining() - 30000);
  const offer = { ...grant, version: 1, requestId, remaining: budget.remaining() - margin };
  let receipt;
  try {
    receipt = await peer.call('artifact.batch.open', validateArtifactPurpose(open, offer), expires(deadline, 15000));
  } catch (error) {
    if (!grant.first.pull && error.code === 'PROCESS_RPC_FAILED' && error.message === 'Unsupported IPC operation') return;
    throw error;
  }
  const identity = key.parse(receipt);
  if (identity.requestId !== requestId) throw new Error('Artifact batch request identity changed');
  const release = async success => {
    let result;
    try {
      if (!success) {
        const cancelled = await peer.call('artifact.batch.cancel', identity, Math.min(3000, budget.remaining(true)));
        if (cancelled?.cancelled !== true) throw new Error('Artifact cancellation unconfirmed');
      }
    } finally {
      result = await peer.call('artifact.batch.close', identity, Math.min(10000, budget.remaining(true)));
      if (result?.closed !== true) throw new Error('Artifact lease cleanup unconfirmed');
    }
    return success && result.confirmed === true;
  };
  let closing;
  const close = async success => {
    const confirmed = await (closing ??= release(success));
    if (success && !confirmed) throw new Error('Artifact lease was revoked or its final authorization is unconfirmed');
  };
  try {
    budget.remaining();
    const ready = await cancellable(peer.call('artifact.batch.ready', identity, expires(deadline, 240000)), budget.signal);
    if (ready?.supported === false) {
      if (grant.first.pull) throw new Error('Producer does not support authenticated pull transfers');
      await close(false);
      return;
    }
    if (ready?.ready !== true) throw new Error('Artifact owner did not confirm readiness');
    budget.remaining();
    return {
      async read(transfer) {
        const timeout = Math.min(30000, budget.remaining()), end = performance.now() + timeout;
        const payload = validateArtifactPurpose(envelope, { ...identity, remaining: timeout - margin, transfer });
        const chunk = await cancellable(peer.call('artifact.transfer', payload, expires(end, timeout)), budget.signal);
        budget.remaining(); expires(end, timeout);
        return chunk;
      },
      close,
    };
  } catch (error) { await close(false); throw error; }
}

// Bind both sides of the existing ancestry. An unrelated new child has no bearing on this grant.
function revision(manager, source, target) {
  const related = new Map();
  const collect = item => {
    const { instanceId, allowedParents } = item.config;
    if (related.has(instanceId)) return;
    related.set(instanceId, item.config);
    for (const id of allowedParents) collect(manager.instance(id));
  };
  collect(source); collect(target);
  return nativeHash([...related].map(([id, config]) => [id, config.stateDir, config.workspace, config.workerTools,
    config.workerSkills, config.allowedParents, config.delegationTargets.filter(edge => related.has(edge.instanceId))
      .map(edge => [edge.instanceId, edge.tools])]));
}

/** Host-only ownership. Opening and borrowing are serialized locally. No peer authorization holds that lock. */
export class ArtifactBatches {
  #leases = new Map();
  #legacy = new Set();
  #verifications = new Map();
  constructor(manager) { this.manager = manager; }

  handlers(source, generation) {
    return {
      'artifact.permit': raw => this.permit(source, generation, raw),
      'artifact.batch.open': raw => this.open(source, generation, raw),
      'artifact.batch.ready': raw => this.ready(this.find(source, generation, key.parse(raw))),
      'artifact.batch.cancel': raw => {
        const lease = this.find(source, generation, key.parse(raw), true);
        if (lease) this.revoke(lease);
        return { cancelled: true };
      },
      'artifact.batch.close': async raw => {
        const lease = this.find(source, generation, key.parse(raw), true);
        // Cleanup is idempotent. Only a live, quiescent lease can confirm publication.
        const snapshot = lease?.ready && !lease.revoked && !lease.reading ? { ...lease } : undefined;
        try {
          if (snapshot) this.current(snapshot);
        } finally { if (lease) await this.revoke(lease); }
        if (snapshot) this.current(snapshot);
        return { closed: true, confirmed: !!snapshot };
      },
    };
  }
  async permit(source, generation, raw) {
    const request = validateArtifactPurpose(PullGrantRequestSchema, raw);
    const entry = this.#capture(source, generation, { artifact: request.parent });
    const receiver = source.config.instanceId;
    const eligible = () => {
      this.current(entry);
      if (!entry.live || source.pullProtocol !== 1 || entry.target.pullProtocol !== 1 || this.manager.reconfiguring || !source.config.allowedParents.includes(entry.target.config.instanceId)
        || !entry.target.config.delegationTargets.some(edge => edge.instanceId === receiver && edge.tools.includes('read'))
        || !source.config.workerTools.includes('read')) throw new Error('No current parent for the material request');
    };
    eligible();
    const result = await entry.live.call('artifact.checkPull', { receiver, request }, 14000);
    eligible();
    if (result?.authorized !== true) throw new Error('Material grant was not confirmed');
    return { authorized: true };
  }
  busy(item) {
    return [...this.#leases.values(), ...this.#legacy].some(entry => entry.source === item || entry.target === item);
  }
  async drain() {
    const entries = [...this.#leases.values(), ...this.#legacy];
    await Promise.all(entries.map(entry => entry.done));
  }
  revokeOwner(item) {
    for (const lease of this.#leases.values()) if (lease.source === item || lease.target === item) this.revoke(lease);
  }
  revokeManagement(owner) {
    for (const lease of this.#leases.values()) if (lease.owner === owner) this.revoke(lease);
  }
  async drainOwner(item) {
    this.revokeOwner(item);
    // Do not wait under the lifecycle lock for an unopened request queued behind that same lock.
    await Promise.all([...this.#leases.values()].filter(entry => entry.target === item && (entry.owner || entry.live)).map(entry => entry.done));
  }
  #capture(source, generation, input) {
    const { manager } = this;
    if (manager.reconfiguring || manager.closing) throw new Error('Artifact admission is frozen');
    const target = manager.instance(input.artifact.instanceId);
    const entry = { source, generation, sourcePeer: source.peer, sourceEpoch: source.stopEpoch, revision: revision(manager, source, target),
      target, targetEpoch: target.stopEpoch, targetGeneration: target.generation,
      live: target.phase === 'running' ? target.peer : undefined };
    this.current(entry);
    return entry;
  }
  current(entry) {
    const { manager } = this, { source, target } = entry;
    if (entry.revoked || manager.closing || source.generation !== entry.generation || !source.peer || source.peer.closed
      || source.peer !== entry.sourcePeer || source.stopEpoch !== entry.sourceEpoch || source.phase !== 'running'
      || revision(manager, source, target) !== entry.revision)
      throw new Error('Artifact receiver generation or permission changed');
    for (const item of [source, target]) {
      const id = item.config.instanceId;
      if (manager.instances.get(id) !== item || item.cleanupPending || manager.capabilityHolds.get(id)?.frozen
        || manager.capabilityTransitions.has(id) || manager.topologyTransitions.has(id)) throw new Error('Artifact admission is frozen');
    }
    if (target.generation !== entry.targetGeneration || target.stopEpoch !== entry.targetEpoch
      || (entry.live ? target.phase !== 'running' || target.peer !== entry.live || entry.live.closed
        : !['stopped', 'failed'].includes(target.phase) || target.child || target.bridge || target.native))
      throw new Error('Artifact producer generation changed during the read');
    if (entry.owner && (target.management !== entry.owner || entry.owner.ended || entry.owner.closing || entry.owner.peer.closed))
      throw new Error('Artifact production owner changed');
    if (entry.deadline) expires(entry.deadline, 600000);
  }
  open(source, generation, raw) {
    const grant = validateArtifactPurpose(open, raw), entry = this.#capture(source, generation, grant.first);
    if (entry.target.operation && entry.target.operationKind === 'lifecycle')
      throw new Error('Artifact batch cannot start during a lifecycle transition');
    if (source.artifactBatch !== 1 || grant.remaining <= 30000) throw new Error('Artifact batch unavailable or insufficient handoff budget');
    const { requestId, first, manifest } = grant;
    for (const other of this.#leases.values()) if (other.sourcePeer === source.peer && other.identity.requestId === requestId) {
      if (other.revoked || other.manifest !== manifest || nativeHash(other.first) !== nativeHash(first))
        throw new Error('Artifact batch request was rebound');
      return other.identity;
    }
    const identity = { version: 1, requestId, leaseId: randomUUID() };
    const now = performance.now(), deadline = now + grant.remaining;
    const lease = { ...entry, first, manifest, identity, deadline, openingUntil: Math.min(deadline - 30000, now + 240000) };
    lease.done = new Promise(resolve => { lease.finish = resolve; });
    this.#leases.set(identity.leaseId, lease);
    // A lost open acknowledgement must not start or retain an owner.
    this.expire(lease, Math.min(now + 15000, lease.openingUntil));
    return identity;
  }
  expire(lease, end) {
    clearTimeout(lease.timer);
    lease.timer = setTimeout(() => this.revoke(lease), Math.max(1, end - performance.now()));
    lease.timer.unref?.();
  }
  find(source, generation, raw, allowClosed = false) {
    const lease = this.#leases.get(raw.leaseId);
    if (allowClosed && !lease) return;
    if (!lease || lease.source !== source || lease.sourcePeer !== source.peer || lease.generation !== generation
      || lease.identity.requestId !== raw.requestId) throw new Error('Artifact lease does not belong to this receiver');
    return lease;
  }
  revoke(lease) {
    if (!lease.revoked) {
      lease.revoked = true;
      clearTimeout(lease.timer);
      const opening = lease.target.artifactOpening;
      if (opening && ![...this.#leases.values()].some(other => other.target === lease.target && !other.revoked && other.opening))
        opening.abort();
      void (async () => {
        try { await lease.operation; } catch { /* The initiating request carries its own failure. */ }
        const { target, owner } = lease;
        if (owner?.readers?.delete(lease) && !owner.readers.size && target.management === owner) this.manager.idleManagement(target, owner);
        this.#leases.delete(lease.identity.leaseId);
        lease.finish();
      })();
    }
    return lease.done;
  }
  ready(lease) {
    this.current(lease);
    if (lease.opening) return lease.opening;
    this.expire(lease, lease.openingUntil);
    lease.operation = lease.opening = this.#acquire(lease).catch(error => { this.revoke(lease); throw error; });
    return lease.opening;
  }
  async #acquire(lease) {
    const { target, sourcePeer, first, manifest } = lease;
    const allowed = await sourcePeer.call('artifact.authorizeBatch', { first, manifest }, expires(lease.openingUntil, 15000, margin));
    this.current(lease);
    if (allowed?.authorized !== true) throw new Error('Artifact has no current task grant');
    if (!lease.live) await this.manager.exclusive(target, async () => {
      this.current(lease); expires(lease.openingUntil, 240000);
      const opening = target.artifactOpening = new AbortController();
      let owner;
      try { owner = await this.manager.managementOwner(target, opening.signal); }
      finally { if (target.artifactOpening === opening) delete target.artifactOpening; }
      clearTimeout(owner.idleTimer);
      try {
        this.current(lease); expires(lease.openingUntil, 240000);
        if (target.management !== owner || owner.ended || owner.closing || owner.phase !== 'ready')
          throw new Error('Artifact owner did not confirm readiness');
        lease.owner = owner;
        (owner.readers ??= new Set()).add(lease);
      } catch (error) {
        if (!owner.readers?.size && target.management === owner) {
          if ([...this.#leases.values()].some(other => other !== lease && other.target === target && !other.revoked && other.opening))
            this.manager.idleManagement(target, owner);
          else await this.manager.releaseReader(target, owner);
        }
        throw error;
      }
    }, { kind: 'management', queue: true });
    this.current(lease); expires(lease.openingUntil, 240000);
    if (first.pull && (lease.live ? target : lease.owner).pullProtocol !== 1)
      throw new Error('Artifact producer does not support on-demand material requests');
    if ((lease.live ? target : lease.owner).artifactBatch !== 1) return { supported: false };
    lease.ready = true;
    this.expire(lease, lease.deadline);
    return { ready: true };
  }
  async read(source, generation, raw) {
    if (raw && Object.hasOwn(raw, 'transfer')) {
      const input = validateArtifactPurpose(envelope, raw), lease = this.find(source, generation, input), request = input.transfer;
      this.current(lease);
      if (!lease.ready || lease.reading || lease.first.ticketId !== request.ticketId || lease.first.assignmentId !== request.assignmentId
        || lease.first.pull?.scope !== request.pull?.scope || lease.first.pull?.id !== request.pull?.id || lease.first.pull?.revision !== request.pull?.revision
        || request.artifact.instanceId !== lease.target.config.instanceId) throw new Error('Invalid artifact batch transfer binding');
      lease.reading = true;
      const end = Math.min(lease.deadline, performance.now() + input.remaining);
      try { return await (lease.operation = this.#read(lease, request, end)); }
      catch (error) { this.revoke(lease); throw error; }
      finally { lease.reading = false; }
    }
    const input = validateArtifactPurpose(ArtifactWireTransferSchema, raw), target = this.manager.instance(input.artifact.instanceId);
    if (input.pull) throw new Error('On-demand material requests require the authenticated batch protocol');
    const end = performance.now() + 30000;
    if (target.operation && target.phase !== 'running') {
      // A legacy request waiting on startup has no producer binding yet. A stop must still win.
      const epoch = target.stopEpoch, peer = source.peer, receiverEpoch = source.stopEpoch;
      await this.manager.exclusive(target, () => {}, { kind: 'management', queue: true });
      if (target.stopEpoch !== epoch || source.peer !== peer || source.stopEpoch !== receiverEpoch)
        throw new Error('Artifact lifecycle changed before binding');
    }
    const entry = this.#capture(source, generation, input);
    entry.done = new Promise(resolve => { entry.finish = resolve; });
    this.#legacy.add(entry);
    try { return await this.#read(entry, input, end); }
    finally { this.#legacy.delete(entry); entry.finish(); }
  }
  async #read(entry, input, end) {
    const { sourcePeer, target, live } = entry;
    const check = () => { this.current(entry); expires(end, 30000); };
    const authorize = async () => {
      check();
      const decision = await sourcePeer.call('artifact.authorize',
        entry.manifest ? { first: input, manifest: entry.manifest } : input, expires(end, 15000, margin));
      check();
      if (decision?.authorized !== true) throw new Error('Artifact has no current task grant');
    };
    await authorize();
    check();
    const request = { artifact: input.artifact, offset: input.offset, limit: input.limit, ...(input.pull && { pull: input.pull }) };
    const cacheKey = JSON.stringify([target.config.stateDir, input.artifact]);
    const offline = async owner => {
      check();
      const result = ArtifactHostChunkSchema.parse(await owner.peer.call('artifact.readForHost',
        { ...request, verification: this.#verifications.get(cacheKey) }, expires(end, 30000, margin)));
      check();
      if (target.management !== owner || owner.ended || JSON.stringify(result.verification.artifact) !== JSON.stringify(input.artifact))
        throw new Error('Artifact producer verification has a different fixed version');
      return result;
    };
    try {
      const result = live ? { chunk: await live.call('artifact.read', request, expires(end, 30000, margin)) }
        : entry.owner ? await offline(entry.owner) : await this.manager.exclusive(target, async () => {
          check();
          const owner = await this.manager.managementOwner(target);
          try { return await offline(owner); }
          finally { await this.manager.releaseReader(target, owner); }
        }, { kind: 'management', queue: true });
      check();
      await authorize();
      check();
      if (result.verification) {
        this.#verifications.delete(cacheKey); this.#verifications.set(cacheKey, result.verification);
        if (this.#verifications.size > 128) this.#verifications.delete(this.#verifications.keys().next().value);
      }
      return result.chunk;
    } catch (error) { this.#verifications.delete(cacheKey); throw error; }
  }
}
