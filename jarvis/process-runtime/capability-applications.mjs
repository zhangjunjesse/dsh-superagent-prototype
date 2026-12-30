import { createHash, randomUUID } from 'node:crypto';

const active = item => !['applied', 'cancelled'].includes(item.state);
const clone = value => structuredClone(value);
const now = () => new Date().toISOString();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = (status, message) => Object.assign(new Error(message), { status });

/** Query the original host ledger even for stopped departments. Never copy a
 * request body, target URL, or credentials into a capability snapshot. */
export function pendingExternalOperations(manager, instanceId) {
  const runtime = manager.workspaceRuntime;
  const ledger = runtime?.externalOperationLedger ?? manager.workspaceAllocator?.broker?.ledger;
  if (!ledger) {
    if (runtime?.workspaceHub || runtime?.inFlightOperations?.size) throw failure(503, '暂时查不到仓库操作的结果，请稍后重试。');
    return [];
  }
  const pending = new Map();
  for (const op of ledger.getUnresolvedOperations({ orgId: instanceId, includePrepared: true, includeIncompletePulls: true })) {
    if (op.orgId !== instanceId || !op.operationId) throw failure(503, '无法确认仓库操作属于哪个部门，请稍后重试。');
    pending.set(op.operationId, op.state);
  }
  // A response can be recorded before its sender has released the request.
  for (const id of new Set([...ledger.inFlightOpIds ?? [], ...runtime?.inFlightOperations ?? []])) {
    if (pending.has(id)) continue;
    const op = ledger.getOperation(id);
    if (!op?.orgId) throw failure(503, '无法确认仓库操作属于哪个部门，请稍后重试。');
    if (op.orgId === instanceId) pending.set(id, 'sending');
  }
  return [...pending].map(([operationId, state]) => ({ operationId, state }));
}

/** The reservation precedes the FIFO wait. A completed, idle checkout may
 * belong to a ticket awaiting a person. Its mere existence is not a job. */
export function hasInFlightSlotsOrRouteJobs(manager, instanceId) {
  const owner = manager.instances?.get(instanceId);
  if (owner?.native?.executionTasks?.size || owner?.management?.native?.executionTasks?.size) return true;
  const hub = manager.workspaceRuntime?.workspaceHub ?? manager.workspaceAllocator?.store;
  if (!hub) return false;
  return !!hub.db.prepare(`SELECT 1 FROM ticket_workspaces w WHERE w.instanceId=? AND w.mountId IS NOT NULL AND (
    w.ownerPid IS NULL OR
    NOT EXISTS (SELECT 1 FROM ticket_slot_links l WHERE l.mountId=w.mountId) OR
    EXISTS (SELECT 1 FROM ticket_slot_links l LEFT JOIN slot_leases s USING(slotId,leaseId,fence)
      WHERE l.mountId=w.mountId AND (s.status IS NOT 'leased' OR s.workRef IS NOT w.workRef)) OR
    EXISTS (SELECT 1 FROM ticket_suspend_journal j WHERE j.mountId=w.mountId) OR
    EXISTS (SELECT 1 FROM candidate_publication p WHERE p.mountId=w.mountId AND p.state='staged') OR
    EXISTS (SELECT 1 FROM ticket_slot_links l JOIN slot_preparations p USING(leaseId)
      WHERE l.mountId=w.mountId AND p.status='running')) LIMIT 1`).get(instanceId);
}

function hostWork(manager, instanceId, confirmed = []) {
  const work = pendingExternalOperations(manager, instanceId).map(({ operationId, state }) => ({
    id: 'repository:' + operationId, title: '仓库操作还没确认结果，请先核对。', kind: 'other',
    status: ['prepared', 'submitted', 'sending'].includes(state) ? '正在处理' : '等待确认', reasons: ['external_operation'],
  }));
  // A native tool or a starting Worker already in the owner's manifest can
  // still be stopped through its original cancellation path. The frozen
  // configuration and commit checks below never exempt these operations.
  const tracked = confirmed.some(item => item.kind === 'native-tool' || item.reasons?.includes('workspace_preparing'));
  if (!tracked && hasInFlightSlotsOrRouteJobs(manager, instanceId)) work.push({
    id: 'workspace:' + instanceId, title: '还有任务正在准备或执行，请稍后再试。', kind: 'other',
    status: '正在处理', reasons: ['workspace_job'],
  });
  return work;
}

/** Synchronous, safe to repeat immediately before committing a frozen graph. */
export function assertWorkspaceDrained(manager, instanceIds) {
  const blockers = [];
  for (const id of instanceIds) {
    const organization = manager.instances?.get(id)?.config?.organizationName ?? id;
    for (const { kind, title, status } of hostWork(manager, id))
      blockers.push({ instanceId: id, organization, kind, title, status, ticketId: null });
  }
  if (blockers.length) throw Object.assign(failure(409, blockers[0].title), { blockers });
}

// Native cancellation cannot prove the outcome of a remote write or consume
// a queued router request. Keep the owner running so it can finish either.
const mustSettle = work => work.reasons?.some(reason =>
  ['external_operation', 'workspace_job', 'route_job', 'router_request'].includes(reason));

/** Durable, organization-scoped transitions; the original runtime remains the work authority. */
export class CapabilityApplications {
  constructor(control, records = []) {
    this.control = control;
    if (!Array.isArray(records)) throw new Error('Invalid capability application records');
    const seen = new Set(), held = new Set();
    this.records = records.map(record => {
      if (!record || typeof record.id !== 'string' || seen.has(record.id)
        || typeof record.instanceId !== 'string'
        || !['waiting', 'applying', 'failed', 'applied', 'cancelled'].includes(record.state)
        || !['waiting', 'forcing', 'stopping', 'configuring', 'committed', 'releasing', 'cancelling', 'complete'].includes(record.stage)
        || !active(record) && record.stage !== 'complete'
        || active(record) && record.stage === 'complete'
        || record.state === 'waiting' && record.stage !== 'waiting'
        || !Array.isArray(record.affected) || !record.affected.includes(record.instanceId)
        || active(record) && record.affected.some(id => !control.nodes?.some(node => node.id === id))
        || !Array.isArray(record.desiredRunning) || record.desiredRunning.some(id => !record.affected.includes(id))
        || !Array.isArray(record.tools) || !Array.isArray(record.skills)
        || typeof record.savedAt !== 'string') throw new Error('Invalid capability application record');
      const proposed = clone(control.nodes), node = proposed?.find(node => node.id === record.instanceId);
      if (node) {
        node.workerTools = record.tools; node.workerSkills = record.skills;
        control.normalizeNodes(proposed, false);
      }
      seen.add(record.id);
      if (active(record)) for (const id of record.affected) {
        if (held.has(id)) throw new Error('Overlapping pending capability applications');
        held.add(id);
      }
      return clone(record);
    });
    this.busy = null; this.closed = false;
  }
  initialHolds() { return this.records.filter(active).flatMap(item => item.affected.map(instanceId =>
    ({ instanceId, operationId: item.id, frozen: item.stage === 'configuring' }))); }
  pending(id) { return this.records.find(item => active(item) && item.instanceId === id); }
  latest(id) { return this.pending(id) ?? this.records.findLast(item => item.instanceId === id); }
  affected(id) { return this.records.find(item => active(item) && item.affected.includes(id)); }
  assertUnrelated(ids, topologyIds) {
    const blocked = this.records.find(item => active(item) && item.affected.some(id => ids.includes(id) || topologyIds?.includes(id)));
    if (blocked) throw failure(409, '相关组织正在应用 Worker 设置，请先完成或取消待生效设置');
    // A caller with the proposed graph can distinguish a metadata-only save
    // ([]) from a move and include unchanged descendants in the latter.
    if (topologyIds !== undefined) {
      if (topologyIds.length) assertWorkspaceDrained(this.control.manager, new Set([...ids, ...topologyIds]));
      return;
    }
    // Older controls supply only affected ids. Check every possible moved
    // subtree conservatively. A multi-node metadata edit may also match.
    if (this.control.saving && !this.busy && ids.length >= 3) {
      const changed = new Set(ids);
      const nodes = this.control.nodes ?? [];
      const existing = nodes.filter(node => changed.has(node.id));
      const inspect = new Set(existing.filter(node => changed.has(node.parent)).map(node => node.id));
      if (existing.length === changed.size && inspect.size) {
        for (let count = -1; count !== inspect.size;) {
          count = inspect.size;
          for (const node of nodes) if (inspect.has(node.parent)) inspect.add(node.id);
        }
        assertWorkspaceDrained(this.control.manager, new Set([...ids, ...inspect]));
      }
    }
  }
  persist(records = this.records, nodes = this.control.nodes) {
    this.control.commitConfiguration({ revision: this.control.revision + 1, nodes, identities: this.control.identities, capabilityApplications: records });
    this.records = records;
  }
  update(id, change, nodes) {
    const records = this.records.map(item => item.id === id ? { ...item, ...clone(change), updatedAt: now() } : item);
    this.persist(records, nodes);
    return this.records.find(item => item.id === id);
  }
  async exclusive(work) {
    if (this.closed) throw failure(503, '组织设置服务正在关闭');
    if (this.busy || this.control.saving || this.control.actions.size) throw failure(409, '组织设置正在应用，请稍后重试');
    this.control.saving = true;
    const operation = Promise.resolve().then(work); this.busy = operation;
    try { return await operation; }
    finally { if (this.busy === operation) this.busy = null; this.control.saving = false; this.schedule(); }
  }
  schedule() {
    clearTimeout(this.timer);
    if (this.closed || !this.records.some(item => active(item) && item.state !== 'failed')) return;
    this.timer = setTimeout(() => { void this.tick().catch(() => this.schedule()); }, 1000);
    this.timer.unref?.();
  }
  async recover() {
    // Holds are installed in the manager constructor before its own restart recovery.
    await this.control.manager.initialization;
    await this.tick();
  }
  async tick() {
    if (this.closed) return;
    // Automatic recovery waits for a temporary action/save to finish. Manual
    // operations still use exclusive()'s conflict response at the same boundary.
    if (this.busy || this.control.saving || this.control.actions.size) { this.schedule(); return; }
    return this.exclusive(async () => {
      for (const record of this.records.filter(item => active(item) && item.state !== 'failed')) await this.advance(record.id);
    });
  }
  async save(instanceId, input, { signal } = {}) {
    signal?.throwIfAborted();
    return this.exclusive(async () => {
      signal?.throwIfAborted();
      const control = this.control;
      control.assertRevision(input.revision);
      const pending = this.pending(instanceId);
      if (pending) throw failure(409, '当前组织已有待生效设置，请先取消或完成应用');
      const original = control.nodes.find(item => item.id === instanceId);
      const proposed = clone(control.nodes), node = proposed.find(item => item.id === instanceId);
      node.workerTools = input.tools; node.workerSkills = input.skills;
      const normalized = control.normalizeNodes(proposed), target = normalized.find(item => item.id === instanceId);
      await control.checkExecution(target, 'validation', signal);
      signal?.throwIfAborted();
      control.assertRevision(input.revision);
      const affected = control.manager.affectedInstances(control.runtimeConfig(normalized));
      if (!affected.length) return;
      this.assertUnrelated(affected);
      const statuses = control.manager.status().instances;
      if (statuses.some(item => affected.includes(item.instanceId) && ['starting', 'stopping'].includes(item.phase))) throw failure(409, '相关组织正在启停，请稍后再保存');
      const record = { id: randomUUID(), instanceId, state: 'waiting', stage: 'waiting', savedAt: now(),
        tools: target.workerTools, skills: target.workerSkills ?? [],
        previous: { tools: clone(original.workerTools), skills: clone(original.workerSkills ?? []) },
        affected, desiredRunning: statuses.filter(item => affected.includes(item.instanceId) && item.phase === 'running').map(item => item.instanceId) };
      // This is the durable handoff. After it, recovery owns the application
      // and must finish or keep the same pending record and holds.
      signal?.throwIfAborted();
      this.persist([...this.records, record]);
      await this.advance(record.id, signal);
      signal?.throwIfAborted();
    });
  }
  async action(instanceId, input) {
    return this.exclusive(async () => {
      this.control.assertRevision(input.revision);
      let record = this.pending(instanceId);
      if (!record || input.applicationId !== record.id) throw failure(409, '待生效设置已变化，请重新读取');
      if (input.action === 'cancel') {
        if (['forcing', 'configuring', 'committed', 'releasing'].includes(record.stage)) throw failure(409, '配置正在执行已确认的变更，请重试应用');
        record = this.update(record.id, { state: 'applying', stage: 'cancelling', error: undefined });
      } else if (input.action === 'retry') {
        if (record.state !== 'failed') throw failure(409, '该设置无需重试，请重新读取');
        record = this.update(record.id, { state: record.stage === 'waiting' ? 'waiting' : 'applying', error: undefined });
      } else if (input.action === 'apply-now') {
        if (record.stage !== 'waiting' || record.state === 'applying') throw failure(409, '配置已在应用，请重新读取');
        const covered = await this.coverDelegationLimits(record);
        if (covered !== record) throw failure(409, '受影响的组织已更新，请重新查看并确认需要停止的工作');
        const activity = await this.activity(record);
        const confirmation = this.confirmation(record, activity);
        if (!confirmation || input.confirmation !== confirmation) throw failure(409, '相关工作已变化，请重新查看并确认需要停止的工作');
        record = this.update(record.id, { state: 'applying', stage: 'forcing', forceActivity: activity, error: undefined });
      } else throw failure(400, '不支持此设置操作');
      await this.advance(record.id);
    });
  }
  async activity(record) {
    const manager = this.control.manager;
    const activity = await manager.capabilityActivity(record.affected);
    if (!Array.isArray(activity?.instances) || activity.instances.length !== record.affected.length ||
        record.affected.some(id => !activity.instances.some(item => item.instanceId === id && Array.isArray(item.work))))
      throw failure(503, '还没查清所有相关部门的任务状态，请稍后重试。');
    // Do not mutate the manager's confirmed snapshot. Host operations cannot
    // be force-cleared with an earlier business-task confirmation.
    const instances = activity.instances.map(item => {
      const work = hostWork(manager, item.instanceId, item.work);
      return work.length ? { ...item, busy: true, work: [...item.work, ...work] } : item;
    });
    return { ...activity, instances, busy: activity.busy || instances.some(item => item.busy || item.error || item.work.length) };
  }
  confirmation(record, activity) {
    if (!activity || typeof activity.fingerprint !== 'string' || activity.instances.some(item => item.error || item.unknown
      || item.work?.some(work => work.kind === 'unknown' || work.kind === 'lifecycle' || mustSettle(work)))) return undefined;
    return digest({ id: record.id, tools: record.tools, skills: record.skills, fingerprint: activity.fingerprint });
  }
  async restoreRunning(record, signal) {
    for (const id of record.desiredRunning) {
      signal?.throwIfAborted();
      const current = this.control.manager.status().instances.find(item => item.instanceId === id);
      if (this.control.canRecoverInstance?.(id) === false) continue;
      if (current?.phase !== 'running') {
        await this.control.manager.start(id, { capabilityOperationId: record.id });
        signal?.throwIfAborted();
      }
    }
  }
  targetNodes(record) {
    const nodes = clone(this.control.nodes), node = nodes.find(item => item.id === record.instanceId);
    node.workerTools = clone(record.tools); node.workerSkills = clone(record.skills);
    return nodes;
  }
  async coverDelegationLimits(record, signal) {
    const manager = this.control.manager, nodes = this.targetNodes(record);
    const additional = manager.affectedInstances(this.control.runtimeConfig(nodes)).filter(id => !record.affected.includes(id));
    if (!additional.length) return record;
    // A pending intent written by an older host may omit a child's incoming grant.
    this.assertUnrelated(additional);
    const running = manager.status().instances.filter(item => additional.includes(item.instanceId) && item.phase === 'running');
    signal?.throwIfAborted();
    record = this.update(record.id, { affected: [...record.affected, ...additional], desiredRunning: [...record.desiredRunning, ...running.map(item => item.instanceId)] });
    await manager.holdCapabilities(additional, record.id);
    signal?.throwIfAborted();
    return record;
  }
  async advance(id, signal) {
    signal?.throwIfAborted();
    let record = this.records.find(item => item.id === id);
    if (!record || !active(record) || record.state === 'failed' || this.closed) return;
    const control = this.control, manager = control.manager;
    try {
      await manager.holdCapabilities(record.affected, record.id);
      signal?.throwIfAborted();
      if (record.stage === 'cancelling') {
        await this.restoreRunning(record);
        await manager.releaseCapabilities(record.affected, record.id);
        this.update(id, { state: 'cancelled', stage: 'complete', cancelledAt: now(), error: undefined });
        return;
      }
      if (record.stage === 'forcing') {
        const nodes = this.targetNodes(record);
        await control.checkExecution(nodes.find(item => item.id === record.instanceId));
        const current = await this.activity(record);
        if (current.instances.some(item => item.work.some(mustSettle)))
          throw failure(manager.capabilityStopsStarted?.has(id) ? 503 : 409, '还有任务正在处理，请稍后重新核对。');
        await manager.cancelCapabilityWork(record.affected, record.id, record.forceActivity);
        const needsNewScope = manager.affectedInstances(control.runtimeConfig(nodes)).some(instanceId => !record.affected.includes(instanceId));
        record = this.update(id, { state: 'applying', stage: needsNewScope ? 'stopping' : 'configuring', error: undefined });
      }
      // Older versions wrote this stage before stopping the instances. Resume an
      // ordinary drain under the new policy without stopping any remaining owners.
      if (record.stage === 'stopping') {
        await manager.unfreezeCapabilityWork(record.affected, id);
        record = this.update(id, { state: 'waiting', stage: 'waiting', forceActivity: undefined });
      }
      if (record.stage === 'waiting') {
        record = await this.coverDelegationLimits(record, signal);
        signal?.throwIfAborted();
        await this.restoreRunning(record, signal);
        signal?.throwIfAborted();
        const activity = await this.activity(record);
        signal?.throwIfAborted();
        if (activity.busy) return;
        await control.checkExecution(this.targetNodes(record).find(item => item.id === record.instanceId), 'validation', signal);
        signal?.throwIfAborted();
        if (!await manager.freezeIdleCapabilities(record.affected, id)) return;
        try {
          signal?.throwIfAborted();
          if (record.affected.some(instanceId => hostWork(manager, instanceId).length)) {
            await manager.unfreezeCapabilityWork(record.affected, id);
            return;
          }
          record = this.update(id, { state: 'applying', stage: 'configuring', error: undefined });
        }
        catch (error) { await manager.unfreezeCapabilityWork(record.affected, id); throw error; }
      }
      if (record.stage === 'configuring') {
        const nodes = this.targetNodes(record);
        await control.checkExecution(nodes.find(item => item.id === record.instanceId), 'validation', signal);
        signal?.throwIfAborted();
        if (record.affected.some(instanceId => hostWork(manager, instanceId).length)) return;
        await manager.configureCapabilities(record.affected, id, control.runtimeConfig(nodes), () => {
          signal?.throwIfAborted();
          assertWorkspaceDrained(manager, record.affected);
          record = this.update(id, { state: 'applying', stage: 'committed', committedAt: now(), error: undefined }, nodes);
        });
        signal?.throwIfAborted();
      }
      if (record.stage === 'committed' || record.stage === 'releasing') {
        // The acknowledged work has stopped and the new config is committed.
        // Keep admission held, but allow original Session attachment at startup.
        await manager.unfreezeCapabilityWork(record.affected, record.id);
        signal?.throwIfAborted();
        await this.restoreRunning(record, signal);
        signal?.throwIfAborted();
        record = this.update(id, { state: 'applying', stage: 'releasing' });
        await manager.releaseCapabilities(record.affected, record.id);
        signal?.throwIfAborted();
        this.update(id, { state: 'applied', stage: 'complete', appliedAt: now(), error: undefined });
      }
    } catch (error) {
      // Cancellation ends the foreground attempt. Leave its durable stage
      // intact for tick(), just as after an interruption of this owner.
      signal?.throwIfAborted();
      const current = this.records.find(item => item.id === id);
      // Keep the durable stage: retry resumes exactly where the failure occurred.
      this.update(id, { state: 'failed', ...(current.stage === 'forcing' && error.status === 409 ? { stage: 'waiting', forceActivity: undefined } : {}),
        error: error.message || '配置应用失败，请重试' });
      if (!['configuring', 'committed', 'releasing', 'forcing'].includes(current.stage)) {
        try { await this.restoreRunning(current); } catch { /* Hold and failure remain visible; retry owns recovery. */ }
      }
    }
  }
  async view(instanceId) {
    const record = this.latest(instanceId);
    if (!record) return undefined;
    let activity;
    if (active(record)) {
      try { activity = await this.activity(record); }
      catch (error) { activity = { busy: true, instances: record.affected.map(instanceId => ({ instanceId, busy: true, error: error.message })) }; }
    }
    const states = this.control.manager.status().instances;
    const affected = record.affected.map(instanceId => {
      const item = activity?.instances.find(value => value.instanceId === instanceId), status = states.find(value => value.instanceId === instanceId);
      return { instanceId, name: this.control.nodes.find(node => node.id === instanceId)?.name ?? instanceId,
        running: status?.phase === 'running', busy: item?.busy ?? false,
        work: clone(item?.work ?? []), ...(item?.error ? { error: item.error } : {}) };
    });
    const confirmation = active(record) && record.stage === 'waiting' && record.state !== 'applying'
      ? this.confirmation(record, activity) : undefined;
    return { id: record.id, state: record.state, savedAt: record.savedAt,
      ...(record.appliedAt ? { appliedAt: record.appliedAt } : {}), ...(record.error ? { error: record.error } : {}), affected,
      canCancel: active(record) && !['configuring', 'committed', 'releasing', 'forcing'].includes(record.stage),
      canRetry: record.state === 'failed', canApplyNow: !!confirmation, ...(confirmation ? { confirmation } : {}) };
  }
  async close() { this.closed = true; clearTimeout(this.timer); if (this.busy) await this.busy.catch(() => {}); }
}
