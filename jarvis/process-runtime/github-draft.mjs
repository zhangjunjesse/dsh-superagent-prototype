import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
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
  constructor(instance, unavailable, { protocol = 1, rootDir, ownerDirectories = () => [] } = {}) {
    this.ownerDirectories = ownerDirectories;
    this.file = rootDir && join(rootDir, 'github-draft-attempts.sqlite');
    this.protocol = protocol;
    this.instance = instance;
    this.unavailable = unavailable;
  }
  // The process manager owns one exclusively locked deployment root. Keep only outstanding attempts,
  // never credentials or commands. The original connection remains the sole issuer and source of truth.
  #journal(run, create = false) {
    if (!this.file || !create && !existsSync(this.file)) return;
    const db = new DatabaseSync(this.file);
    try {
      chmodSync(this.file, 0o600);
      db.exec(`PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS attempts_v1(token TEXT PRIMARY KEY, value TEXT NOT NULL);`);
      return run(db);
    } finally { db.close(); }
  }
  #rows() {
    return this.#journal(db => db.prepare('SELECT value FROM attempts_v1').all().map(row => JSON.parse(row.value))) ?? [];
  }
  // Upgrades can have owner-local submissions from before the shared index existed.
  // Inspect only their operation status and exact resource, never credentials, even for a stopped owner.
  #checkOlderOwners(repositoryId, head) {
    for (const directory of this.ownerDirectories()) {
      const path = join(directory, 'orchestrator.sqlite');
      if (!existsSync(path)) continue;
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        if (db.prepare('SELECT 1 FROM kv WHERE key=?').get('process-runtime:github-draft-pending:v2:' + JSON.stringify([repositoryId, head])) ||
          db.prepare(`SELECT 1 FROM kv WHERE (
            (key GLOB 'process-runtime:github-draft-owner:*' AND json_extract(value,'$.step.kind') IN ('submitted','reported'))
            OR (key GLOB 'process-runtime:github-draft-push:*' AND json_extract(value,'$.step')='submitted'))
            AND json_extract(value,'$.repositoryId')=? AND json_extract(value,'$.request.head')=? LIMIT 1`).get(repositoryId, head))
          throw new Error('该来源分支有写入待原连接核实，不能重复发送。');
      } finally { db.close(); }
    }
  }
  #persist(lease, repositoryId) {
    const { token, owner, trace } = lease;
    const record = { token, repositoryId, head: lease.request.head, operationId: trace.operationId, owner: owner.item.config.instanceId, stateDir: owner.item.config.stateDir,
      hops: trace.chain.map(entry => ({ instanceId: entry.item.config.instanceId, ticketId: entry.ticketId })) };
    this.#journal(db => {
      if (!Number.isSafeInteger(repositoryId) || repositoryId < 1) throw new Error('无法核实远端仓库身份。');
      this.#checkOlderOwners(repositoryId, record.head);
      db.exec('BEGIN IMMEDIATE');
      const conflict = db.prepare(`SELECT token,value FROM attempts_v1 WHERE
        json_extract(value,'$.repositoryId') IS NULL OR
        (json_extract(value,'$.repositoryId')=? AND json_extract(value,'$.head')=?)`).all(repositoryId, record.head);
      if (conflict.some(item => item.token !== token || item.value !== JSON.stringify(record)))
        throw new Error('该来源分支有写入待原连接核实，不能重复发送。');
      db.prepare('INSERT OR IGNORE INTO attempts_v1 VALUES (?,?)').run(token, JSON.stringify(record));
      db.exec('COMMIT');
    }, true);
    return record;
  }
  async #revokeRecord(record, offline) {
    const owner = this.instance(record.owner);
    if (!owner || !owner.peer && !offline || owner.config.instanceId !== record.owner || owner.config.stateDir !== record.stateDir)
      throw new Error('原连接所属部门暂不可用，草稿发送资格撤销待确认。');
    const { token, operationId } = record, { generation, peer } = owner;
    const result = peer ? await peer.call('githubDraft.revokeV2', { token, operationId }, 15000)
      : await offline(owner, { token, operationId });
    if (this.instance(record.owner) !== owner || owner.generation !== generation || owner.peer !== peer ||
        owner.config.stateDir !== record.stateDir || !result?.revoked || result.token !== token || result.operationId !== operationId ||
        !Array.isArray(result.issued) || !result.issued.every(phase => ['push', 'create'].includes(phase)))
      throw new Error('无法核实草稿发送资格的撤销回执。');
    // Acknowledging revocation does not settle a write which already won the race.
    if (result.pending === true || result.issued.length && result.pending !== false)
      this.#journal(db => db.prepare('UPDATE attempts_v1 SET value=? WHERE token=?').run(JSON.stringify({ ...record, revoked: true }), token));
    else this.#journal(db => db.prepare('DELETE FROM attempts_v1 WHERE token=?').run(token));
    return result;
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
      const method = fileRead === 'prior' ? 'githubDraft.priorBindingV2' : fileRead ? 'githubDraft.fileBinding' : 'githubDraft.binding';
      const binding = await peer.call(method, { request, ticketId, assignmentId, ...(child && { child }) }, 15000);
      this.#check(item, current, peer);
      chain.push({ item, peer, generation: current, ticketId, assignmentId, child });
      if (!binding?.parent) {
        if (chain.length < 2 || typeof binding?.operationId !== 'string' || !/^[a-f0-9]{64}$/.test(binding.operationId) ||
            (fileRead ? binding.registration?.operationId !== binding.operationId : typeof binding.allowPush !== 'boolean'))
          throw new Error('A delegated draft requires an admitted user grant on its original ticket');
        for (const entry of chain) this.#check(entry.item, entry.generation, entry.peer);
        return fileRead ? { chain, operationId: binding.operationId, registration: binding.registration, revision: binding.revision }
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
    const lease = { source, generation, request, trace, owner, token };
    this.#pending.set(token, lease);
    try {
      const checkPush = () => this.authorize(owner.item, owner.generation, { token, phase: 'push' }, false);
      return await run(owner, { operationId: trace.operationId, token }, checkPush);
    } finally {
      // Do not leave an unconsumed permit behind after a timeout or transport failure.
      lease.finished = true;
      if (lease.registering) await this.#invalidate(lease);
      this.#pending.delete(token);
    }
  }
  inspect(source, generation, request) {
    const { repository, head, base } = request;
    return this.#withOrder(source, generation, request, (owner, lease) =>
      owner.peer.call('githubDraft.inspect', { branches: { repository, head, base }, ...lease }, inspectTimeoutMs));
  }
  async #readPrior(group, generation, registration, path) {
    const peer = group.peer, owner = this.instance(registration.ownerInstanceId);
    this.#check(group, generation, peer);
    const ownerPeer = owner?.peer, current = owner?.generation;
    this.#check(owner, current, ownerPeer);
    if (path.at(-1)?.parentInstanceId !== owner.config.instanceId || path[0]?.parentInstanceId !== group.config.instanceId)
      throw new Error('前序核验没有经过原连接所属部门。');
    const check = () => {
      this.#check(owner, current, ownerPeer);
      this.#check(group, generation, peer);
      for (const hop of path) {
        const parent = this.instance(hop.parentInstanceId), child = this.instance(hop.childInstanceId);
        if (!parent?.config.delegationTargets.some(t => t.instanceId === hop.childInstanceId && t.tools.includes('read')) ||
            !child?.config.allowedParents.includes(hop.parentInstanceId) || !child.config.workerTools.includes('read') ||
            this.unavailable(hop.parentInstanceId) || this.unavailable(hop.childInstanceId))
          throw new Error('前序核验的部门关系或读取权已改变。');
      }
    };
    check();
    const receipt = await ownerPeer.call('githubDraft.verifyPriorV2', { groupInstanceId: group.config.instanceId, record: registration }, 90000);
    check();
    if (receipt?.operationId !== registration.operationId) throw new Error('前序草稿核验返回了其他工单。');
    return receipt;
  }
  async prior(source, generation, request) {
    const trace = await this.#trace(source, generation, request, 'prior'), group = trace.chain.at(-1);
    const path = trace.chain.slice(1).reverse().map(entry => entry.child);
    const receipt = await this.#readPrior(group.item, group.generation, trace.registration, path);
    const current = await this.#trace(source, generation, request, 'prior');
    if (!this.#sameTrace(trace, current) || trace.revision !== current.revision) throw new Error('前序核验期间派工或授权已改变。');
    const recorded = await group.peer.call('githubDraft.priorRecordV2', { hop: { request, ticketId: group.ticketId,
      assignmentId: group.assignmentId, child: group.child }, revision: trace.revision, path, receipt }, 15000);
    for (const entry of trace.chain) this.#check(entry.item, entry.generation, entry.peer);
    if (!recorded?.recorded || recorded.revision !== trace.revision) throw new Error('前序核验记录无法确认。');
    return receipt;
  }
  async refresh(group, generation, input) {
    const peer = group.peer;
    this.#check(group, generation, peer);
    const binding = await peer.call('githubDraft.priorReviewV2', input, 15000);
    this.#check(group, generation, peer);
    return this.#readPrior(group, generation, binding.registration, binding.path);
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
      owner.peer.call(this.protocol === 2 ? 'githubDraft.performV2' : 'githubDraft.perform', { request, ...lease }, deliveryTimeoutMs));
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
      return owner.peer.call(this.protocol === 2 ? 'githubDraft.performLocalV2' : 'githubDraft.performLocal', { request, proof, ...lease }, deliveryTimeoutMs);
    });
  }
  async #invalidate(lease, offline) {
    lease.revoked = true;
    if (!lease.registering) return;
    if (lease.revocation) return lease.revocation;
    lease.revocation = this.#revokeRecord(lease.registration, offline);
    try {
      const result = await lease.revocation;
      if (lease.finished) this.#pending.delete(lease.token);
      return result;
    } catch (error) { lease.revocation = null; throw error; }
  }
  async revoke(item, ticketId, offline) {
    if (this.protocol !== 2) return;
    const affected = [...this.#pending.values()].filter(lease => lease.trace.chain.some(entry =>
      entry.item === item && (ticketId === undefined || entry.ticketId === ticketId)));
    const persisted = this.#rows().filter(row => !row.revoked && !this.#pending.has(row.token) && row.hops.some(hop =>
      hop.instanceId === item.config.instanceId && (ticketId === undefined || hop.ticketId === ticketId)));
    const results = await Promise.allSettled([...affected.map(lease => this.#invalidate(lease, offline)),
      ...persisted.map(row => this.#revokeRecord(row, offline))]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  async #register(lease, phase, repositoryId) {
    const { token, trace, owner, request } = lease, { operationId } = trace;
    if (lease.revoked) throw new Error('草稿发送资格已撤销。');
    for (const record of this.#rows()) {
      if (this.#pending.has(record.token) || record.repositoryId && (record.repositoryId !== repositoryId || record.head !== request.head)) continue;
      await this.#revokeRecord(record);
    }
    if (lease.revoked || this.#pending.get(token) !== lease) throw new Error('草稿发送资格已撤销。');
    if (lease.registration && lease.registration.repositoryId !== repositoryId) throw new Error('远端仓库身份已改变。');
    lease.registration = this.#persist(lease, repositoryId);
    lease.registering = true;
    try {
      await Promise.all(trace.chain.map(async entry => {
        const { item, generation, peer, ticketId, assignmentId, child } = entry;
        this.#check(item, generation, peer);
        const ack = await peer.call('githubDraft.permitV2', { token, operationId, phase, generation,
          ...(repositoryId && { repositoryId }), ownerInstanceId: owner.item.config.instanceId, hop: { request, ticketId, assignmentId, ...(child && { child }) } }, 15000);
        if (ack?.protocol !== 2 || !ack.registered || ack.token !== token || ack.operationId !== operationId ||
            ack.instanceId !== item.config.instanceId || !/^[a-f0-9]{64}$/.test(ack.revision))
          throw new Error('未核实委派路径上的草稿发送资格。');
      }));
      for (const entry of trace.chain) this.#check(entry.item, entry.generation, entry.peer);
      if (lease.revoked || this.#pending.get(token) !== lease) throw new Error('草稿发送资格已撤销。');
    } catch (error) { await this.#invalidate(lease); throw error; }
  }
  async authorize(owner, generation, input, registerWrite = true) {
    const lease = this.#pending.get(input?.token);
    if (!lease || lease.revoked || lease.owner.item !== owner || lease.owner.generation !== generation ||
        !['inspect', 'create', 'push'].includes(input.phase)) throw new Error('No active draft delivery for this connection owner');
    this.#check(owner, generation, lease.owner.peer);
    const current = await this.#trace(lease.source, lease.generation, lease.request);
    if (this.#pending.get(input.token) !== lease || !this.#sameTrace(lease.trace, current))
      throw new Error('The original draft delivery execution changed');
    if (input.phase === 'push' && !current.allowPush) throw new Error('The original ticket permits remote commits only');
    if (registerWrite && input.checkOnly !== true && input.phase !== 'inspect' && lease.request.candidateSha) {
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
      if (this.protocol === 2) await this.#register(lease, input.phase, input.repositoryId);
      if (lease.revoked) throw new Error('草稿发送资格已撤销。');
      return { authorized: true, allowPush: confirmed.allowPush, ...(input.repositoryId && { repositoryId: input.repositoryId }) };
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
    for (const row of this.#rows()) {
      if (row.operationId !== record.operationId || row.owner !== record.ownerInstanceId || this.#pending.has(row.token)) continue;
      await this.#revokeRecord(row);
    }
    this.#check(owner, ownerGeneration, ownerPeer);
    this.#check(group, generation, peer);
    return result;
  }
}
