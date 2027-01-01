import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { UserError } from '../config.mjs';
import { releaseAuthorization, withReleaseAuthorization } from '../process-runtime/release-sync.mjs';
import { redactServerLog as redactTokens } from './server-log-filter.mjs';

// The local launcher uses top-level await. The service is loaded on demand
// and a test store can be supplied even without the launcher or store files.
let defaultStore, loadError;
try { defaultStore = await import('./self-update.mjs'); }
catch (error) { loadError = error; }
const checking = '正在检查运行状态';
const waitingPhase = phase => phase === 'queued' || phase === 'draining';
const frozenPhases = new Set(['stopping', 'backing_up', 'switching', 'starting', 'verifying', 'rolling_back', 'releasing']);
const verifying = Object.freeze({ code: 'SELF_UPDATE_VERIFYING', message: '新版本正在做启动后的安全检查，请稍等几秒再操作。' });
const recovery = Object.freeze({ code: 'SELF_UPDATE_NEEDS_RECOVERY', message: '上次更新尚未核对完成，请先完成恢复检查后再修改数据。' });
const transactionId = tx => tx?.txId ?? tx?.id ?? tx?.transactionId;
const emptyCounts = { activeWorkers: 0, activeEvals: 0, activeShells: 0, openTickets: 0, waitingHuman: 0 };
const unknownCounts = { ...emptyCounts, blocking: true, queryError: true, summary: checking };

// Watchdog writes use atomic replacement. Include file identity for replacements
// with the same size and timestamp, and cache only the fields used for admission.
function fileFlag(path, select) {
  let previous, value;
  return () => {
    const file = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!file) { previous = undefined; return false; }
    if (!previous || previous.ino !== file.ino || previous.size !== file.size ||
        previous.mtimeNs !== file.mtimeNs || previous.ctimeNs !== file.ctimeNs) {
      const record = JSON.parse(readFileSync(path, 'utf8'));
      if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('Invalid update record');
      value = select(record);
      previous = file;
    }
    return value;
  };
}

const recoveryRequired = state => state.needsRecovery === true || state.lastResult?.needsRecovery === true;

function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/.test(value) || value.includes('..'))
    throw new UserError('编号不正确，请刷新页面后重试。');
  return value;
}

function waitingForPerson(ticket, waiting) {
  if (ticket.waitsForPerson === true || waiting.has(ticket.id) || ticket.delivery || ticket.attention && !ticket.attention.answeredBy) return true;
  // Older instances do not list waitingTasks. Match the original waitsForPerson rule.
  const last = ticket.assignments?.at(-1), report = last?.report;
  if (report?.state === 'ready' && !['active', 'queued'].includes(last.execution?.disposition)) return true;
  return ['blocked', 'failed'].includes(report?.state) && !ticket.inputs?.some(input =>
    input.kind === 'trigger' && (input.human || input.delegated) && !input.context && input.at > report.at);
}

function shellCount(work) {
  // The native host records both the invocation and the dispatch of the same tool.
  const invocations = new Map(), dispatches = new Map();
  let jobs = 0;
  for (const item of work) {
    if (item.kind === 'job' || item.kind === 'background-job') jobs++;
    if (item.kind !== 'native-tool' || !['bash', 'pwsh'].includes(item.title)) continue;
    const key = JSON.stringify([item.sessionId ?? item.sessionKey, item.title]);
    const counts = item.id?.startsWith('native-invocation:') ? invocations : dispatches;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const key of new Set([...invocations.keys(), ...dispatches.keys()]))
    jobs += Math.max(invocations.get(key) ?? 0, dispatches.get(key) ?? 0);
  return jobs;
}

const count = value => Array.isArray(value) ? value.length : Number(value ?? 0);
const inProgress = item => ['pending', 'running'].includes(item?.state ?? item?.status);

function delegationBusy(row) {
  if (row.stopped && row.snapshot?.executionStopped !== true) return true;
  if (row.finished) return false;
  const snapshot = row.snapshot ?? row;
  if (Object.values(snapshot.receipts ?? {}).includes('pending')) return true;
  if (snapshot.awaitingWorker?.length && !(snapshot.status === 'failed' && snapshot.launchFailure)) return true;
  // An outbound binding exists before the first child acknowledgement.
  if (row.request && !row.snapshot) return true;
  return inProgress(snapshot);
}

function ticketBusy(ticket, waiting) {
  const last = ticket.assignments?.at(-1);
  if (ticket.cancellation || last?.report?.routerRelay?.pending || ['active', 'queued'].includes(last?.execution?.disposition)) return true;
  if (!waiting) return !!ticket.undelivered?.length || inProgress(ticket) || ticket.assignments?.some(assignment =>
    inProgress(assignment) && assignment.execution?.disposition !== 'waiting' && assignment.report?.state !== 'waiting');
  if (!ticket.undelivered?.length || ticket.delivery) return false;
  // A failed launch cancels its dispatch and retains the original inputs for
  // an explicit retry. Any new input still needs to be delivered.
  const retained = last?.report?.undeliveredAtFailure;
  return !(last?.state === 'pending' && !last.startedAt && !last.deliveredAt && last.report?.state === 'failed' &&
    retained?.length === ticket.undelivered.length && retained.every((id, i) => id === ticket.undelivered[i]));
}

function liveCounts(state) {
  const { active, tickets, activity, delegations } = state;
  const summary = !Array.isArray(tickets);
  if (!Array.isArray(active) || activity?.error || activity && !Array.isArray(activity.work) ||
      summary && (!Number.isSafeInteger(state.openTickets) || !Number.isSafeInteger(state.waitingHuman) ||
        state.waitingHuman < 0 || state.openTickets < state.waitingHuman))
    throw new Error('Incomplete organization state');
  const work = activity?.work ?? [];
  if (work.some(item => item.kind === 'unknown')) throw new Error('Unknown activity');
  const waiting = new Set(activity?.runtime?.waitingTasks?.map(task => task.ticketId));
  const open = summary ? [] : tickets.filter(ticket => !ticket.ended);
  const waitingTickets = new Set(open.filter(ticket => waitingForPerson(ticket, waiting)));
  const waitingHuman = summary ? state.waitingHuman : waitingTickets.size;
  const openTickets = summary ? state.openTickets : open.length;
  // state.active only carries foreground request identities. The original executor
  // reports Worker turns, assessments and shell jobs in the read-only snapshot.
  const workerTasks = work.filter(item => item.kind === 'ticket' && item.reasons?.some(reason =>
    reason.startsWith('worker_') || reason.startsWith('background_') || reason === 'continuation_backoff'));
  const assessments = work.filter(item => item.kind === 'assessment');
  const sessions = (requests, tasks) => new Set([
    ...requests.map(row => row.sessionKey ?? row),
    ...tasks.map(item => item.sessionId ?? item.id ?? item),
  ]).size;
  const workers = active.filter(row => row?.role === 'worker');
  const activeWorkers = Math.max(count(state.activeWorkers), sessions(workers, workerTasks));
  const activeEvals = Math.max(count(state.evaluating), count(state.activeEvals),
    sessions(active.filter(row => row?.role === 'router' || row?.role === 'jarvis'), assessments));
  const activeShells = Math.max(count(state.activeShells), shellCount(work), state.runningCommands?.length ?? 0,
    active.filter(row => row?.role === 'shell').length,
    workers.reduce((count, row) => count + (row.runningCommands?.length ?? 0), 0));
  // A durable open ticket alone does not indicate running work. In particular,
  // no new human reply can be required to finish a drain.
  const executing = work.some(item => item.kind !== 'daily-chat' && (item.kind !== 'ticket' ||
    item.reasons?.some(reason => reason !== 'open_ticket' && reason !== 'waiting_for_person')));
  const queued = count(state.queuedCommands) > 0 || count(state.queuedTriggers ?? state.pendingTriggers) > 0 || count(state.activeDelegations) > 0 ||
    delegations?.incoming?.some(delegationBusy) || delegations?.outgoing?.some(delegationBusy);
  const assigned = count(state.runningAssignments) > 0 || open.some(ticket => ticketBusy(ticket, waitingTickets.has(ticket)));
  const blocking = state.blocking === true || executing || activeWorkers > 0 || activeEvals > 0 || activeShells > 0 || !!queued || assigned;
  return { activeWorkers, activeEvals, activeShells, openTickets, waitingHuman, blocking,
    summary: blocking ? '正在处理任务' : waitingHuman ? '等你回复' : '空闲' };
}

async function inspectRunning(manager, id) {
  const timeoutMs = 2500;
  let timer;
  try {
    // The IPC deadline releases the pending request in the manager. Bound
    // custom managers that do not implement the timeout option as well.
    const request = manager.state(id, { readOnly: true, summaryOnly: true, timeoutMs });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Organization state timed out')), timeoutMs);
    });
    return liveCounts(await Promise.race([request, timeout]));
  } catch { return unknownCounts; }
  finally { clearTimeout(timer); }
}

async function inspectOrganizations(system) {
  const { manager } = system;
  const running = manager.status().instances.filter(item => item.phase === 'running');
  const results = new Map(await Promise.all(running.map(async ({ instanceId, generation }) =>
    [instanceId, { generation, counts: await inspectRunning(manager, instanceId) }])));
  // Recheck all organizations together. One can start or restart while a
  // different organization is still replying to the first round of queries.
  const names = new Map(system.nodes?.map(node => [node.id, node.name]));
  return manager.status().instances.map(({ instanceId: id, phase, generation, sleepReason, cleanupPending }) => {
    const row = { id, name: names.get(id) ?? id, phase };
    const result = results.get(id);
    const counts = result && result.generation === generation ? result.counts : undefined;
    if (cleanupPending) return { ...row, ...(counts ?? emptyCounts), blocking: true, summary: '正在清理旧任务进程' };
    if (phase === 'running') return { ...row, ...(counts ?? unknownCounts) };
    if (phase === 'starting' || phase === 'stopping')
      return { ...row, ...emptyCounts, blocking: true, summary: phase === 'starting' ? '正在启动' : '正在停止' };
    return { ...row, ...emptyCounts, blocking: false, summary: sleepReason === 'idle' ? '已休眠' : '已停止' };
  });
}

export class SelfUpdateService {
  constructor({ homePath, packageRoot, runtime, system, workspaceHub, storeApi, startedAt, deferInspection = false }) {
    this.homePath = homePath;
    this.packageRoot = packageRoot;
    this.runtime = runtime;
    this.workspaceHub = workspaceHub;
    this.system = system;
    this.startedAt = startedAt ?? new Date(Date.now() - process.uptime() * 1000).toISOString();
    // Startup checks run before onVerificationReleased registers its callbacks.
    this.releaseWatch = { superseded: false };
    this.available = false;
    if (!storeApi && (!homePath || !existsSync(join(homePath, 'launch.json')))) return;
    this.store = storeApi ?? defaultStore;
    if (!this.store) throw loadError;
    const paths = this.store.resolveSelfUpdatePaths?.(homePath);
    if (paths?.transactionFile && paths.stateFile) {
      this.transactionRecord = fileFlag(paths.transactionFile, tx => ({
        id: transactionId(tx), phase: tx.phase, action: tx.action, previousTransaction: { id: transactionId(tx.previousTransaction) },
      }));
      this.resultRecord = fileFlag(paths.stateFile, state => ({
        recovery: recoveryRequired(state), txId: state.lastResult?.txId, status: state.lastResult?.status,
        recoveredTxId: state.recoveredTxId, resultKey: state.lastResult?.resultId ?? state.lastResult?.id,
      }));
      this.restoreJournalFile = paths.restoreJournalFile;
    }
    this.runningReleaseId = this.store.detectRunningRelease(homePath, packageRoot)?.releaseId;
    if (!this.runningReleaseId) return;
    this.available = true;
    if (!deferInspection) this.startInspection(system, this.startedAt);
  }

  startInspection(system, startedAt, runtime = this.runtime) {
    this.system = system;
    this.runtime = runtime;
    this.startedAt = startedAt ?? this.startedAt;
    if (waitingPhase(this.summary().activePhase)) this.syncDrain(this.readState().transaction);
  }

  releaseId() { return this.runningReleaseId; }
  isDraining() { return !!this.drain || !!this.preflight; }
  isPreflighting() { return !!this.preflight; }
  // A confirmed immediate restart skips the drain. Do not let a new file
  // operation start between its last workspace check and the worker stopping us.
  isWorkspaceUpdatePending() { return this.isDraining() || waitingPhase(this.verificationRecord().phase); }

  // State polling already has a lightweight summary. Do not open the full
  // update history to decide whether to advertise the workspace controls.
  canShowWorkspace(summary) {
    return !this.available || !!(summary?.available && !summary.needsRecovery && !this.releaseFailed &&
      !this.releasePending && !frozenPhases.has(summary.activePhase));
  }

  supersedeRelease(watch) {
    watch.superseded = true;
    // A startup waiting for the freeze to clear must still resume. Only
    // the deferred repository sync belongs to the superseded transaction.
    if (this.releaseComplete) {
      clearTimeout(this.verificationTimer);
      this.verificationTimer = undefined;
      this.releaseWatch = undefined;
    }
  }

  observeTransaction(tx) {
    const watch = this.releaseWatch;
    if (!watch || watch.superseded) return;
    const id = transactionId(tx);
    const expected = watch.confirmed ?? watch.origin;
    // A failed lookup leaves the summary ID pinned. Neither a return to
    // the original transaction nor a different check can prove that link.
    if (watch.pendingSummaryId && id !== watch.pendingSummaryId) return this.supersedeRelease(watch);
    if (expected && id && id !== expected.id) {
      if (!watch.confirmed && expected.action === 'recover' && id === expected.previousId) return;
      // recoverInterruptedUpdate starts the host before it publishes the
      // check. Only a linked check can take over that initial recovery freeze.
      if (!watch.handover && !watch.confirmed && watch.awaitingRecovery && tx.phase === 'releasing' &&
          tx.action === 'recover' && transactionId(tx.previousTransaction) === expected.id) {
        watch.pendingSummaryId = undefined;
        watch.origin = watch.handover = { id, action: tx.action, previousId: expected.id };
        return;
      }
      return this.supersedeRelease(watch);
    }
    if (watch.confirmed) return;
    watch.origin ??= { id };
    if (!tx) return;
    watch.origin.action ??= tx.action;
    watch.origin.previousId ??= transactionId(tx.previousTransaction);
    if (frozenPhases.has(tx.phase)) watch.handover = watch.origin;
  }

  readSummary() {
    const view = this.store.readSelfUpdateSummary?.(this.homePath, { packageRoot: this.packageRoot });
    if (view?.transaction) this.observeTransaction(view.transaction);
    if (view?.activeTxId) {
      const watch = this.releaseWatch;
      const expected = watch?.confirmed ?? watch?.origin;
      if (watch?.awaitingRecovery && !watch.handover && view.activePhase === 'releasing' &&
          expected && view.activeTxId !== expected.id) {
        // Record the candidate before the fallible read, including when a
        // previous read failed and another summary arrived in the meantime.
        if (watch.pendingSummaryId && watch.pendingSummaryId !== view.activeTxId) {
          this.supersedeRelease(watch);
          return view;
        }
        watch.pendingSummaryId = view.activeTxId;
        if (this.transactionRecord) this.observeTransaction(this.transactionRecord());
        else this.readState();
      } else {
        this.observeTransaction({ id: view.activeTxId, phase: view.activePhase });
      }
    }
    return view;
  }

  verificationRecord(options) {
    const record = this.readVerificationRecord(options);
    // A held startup can precede publication of the recovery check for
    // any inactive phase. An unreadable result holds writes just as well.
    if (this.releaseWatch && record.recovery && !frozenPhases.has(record.phase))
      this.releaseWatch.awaitingRecovery = true;
    return record;
  }

  readVerificationRecord({ summaryOnly = false } = {}) {
    let transaction;
    try {
      if (this.transactionRecord) {
        const tx = this.transactionRecord();
        this.observeTransaction(tx);
        transaction = { phase: tx?.phase, id: transactionId(tx), action: tx?.action, previousId: transactionId(tx?.previousTransaction) };
        const result = this.resultRecord();
        // Dismissing the visible result must never clear a recovery requirement.
        return { ...transaction,
          resultId: result?.txId, resultKey: result?.resultKey, resultStatus: result?.status, recoveredTxId: result?.recoveredTxId,
          recovery: !!(result?.recovery || this.restoreJournalFile && statSync(this.restoreJournalFile, { throwIfNoEntry: false })) };
      }
      if (!this.available) return {};
      if (summaryOnly) {
        const view = this.readSummary();
        if (view?.available && typeof view.needsRecovery === 'boolean')
          return { phase: view.activePhase, resultStatus: view.lastResult?.status, recovery: recoveryRequired(view) };
      }
      const state = this.readState();
      return { phase: state.transaction?.phase, id: transactionId(state.transaction), action: state.transaction?.action,
        previousId: transactionId(state.transaction?.previousTransaction), recoveredTxId: state.recoveredTxId,
        resultId: state.lastResult?.txId, resultKey: state.lastResult?.resultId ?? state.lastResult?.id,
        resultStatus: state.lastResult?.status, recovery: recoveryRequired(state) };
    } catch (error) {
      // A result read failure freezes writes but cannot undo a transaction we already saw.
      console.error('[self-update] 无法读取更新记录。', redactTokens(error?.message ?? error));
      return { ...transaction, recovery: true, unreadable: true };
    }
  }

  needsRecovery() { return !!(this.releaseFailed || this.verificationRecord({ summaryOnly: true }).recovery); }

  verificationState() {
    const { phase, recovery } = this.verificationRecord({ summaryOnly: true });
    if (this.releaseFailed || recovery) return 'failed';
    if (phase !== 'releasing' && frozenPhases.has(phase)) return 'verifying';
    if (this.releasePending || phase === 'releasing' && !this.releaseComplete) return 'releasing';
    return 'ready';
  }

  // Only the startup callback may initialize the writers during 'releasing'.
  // External callers remain frozen until the watchdog commits the result.
  recordedFreezeReason({ initializing = false } = {}) {
    const record = this.verificationRecord();
    // Latch a successor even if the original transaction reappears before
    // the runtime's final authorization check.
    const authorized = releaseAuthorization(this)?.(record);
    if (record.recovery || this.releaseFailed) return recovery;
    if (authorized === false) return verifying;
    if (initializing && record.phase === 'releasing') return null;
    return frozenPhases.has(record.phase) ? verifying : null;
  }

  writeFreezeReason() {
    return this.recordedFreezeReason() ?? (this.releasePending ? verifying : null);
  }

  isWriteFrozen() { return this.writeFreezeReason() !== null; }
  isVerifying() { return this.isWriteFrozen(); }

  // The watchdog lives outside this process. Only a held startup needs a
  // timer. Keep admission closed until the original owners are ready again.
  onVerificationReleased(resume, ready, afterRelease) {
    if (this.closed || this.releasePending || this.releasing) return;
    this.releasePending = true;
    const watch = this.releaseWatch;
    const poll = callback => {
      if (this.closed) return;
      this.verificationTimer = setTimeout(callback, 250);
      this.verificationTimer.unref();
    };
    const settleRecord = () => {
      let record = this.verificationRecord();
      // The worker commits the result before the final transaction write.
      // Let the store reconcile that crash window even without a browser.
      // A recovery replaces its temporary transaction with the original one.
      // The result names the original via recoveredTxId, not lastResult.txId.
      const recovered = record.action === 'recover' && record.phase === 'releasing' &&
        record.resultStatus === 'recovered' && (record.recoveredTxId == null || record.recoveredTxId === record.previousId);
      if (!record.recovery && record.id && (record.resultId === record.id || recovered) && frozenPhases.has(record.phase)) {
        this.summary();
        record = this.verificationRecord();
      }
      return record;
    };
    let pending = afterRelease, readFailures = 0;
    const matchesRelease = record => {
      const { handover, confirmed } = watch;
      if (!handover) {
        if (!record.id && !record.phase) return true;
        if (record.phase === 'failed') return !record.recovery && record.id &&
          record.resultStatus === 'recovered' && record.recoveredTxId === record.id;
      }
      // A successful recovery puts the previous failed transaction back.
      if (handover?.action === 'recover') return record.resultStatus === 'recovered' &&
        record.id === handover.previousId && (record.recoveredTxId == null || record.recoveredTxId === record.id);
      return (handover ?? confirmed).id === record.id && ['completed', 'rolled_back'].includes(record.phase);
    };
    // Pin the committed result across preflight retries. A queued or failed
    // successor may allow ordinary writes but cannot authorize this one.
    const isAuthorized = (record = this.verificationRecord()) => {
      if (record.unreadable) return false;
      if (this.releaseWatch !== watch || this.closed || this.releaseFailed || this.releasePending) return false;
      if (!isDeepStrictEqual(record, watch.confirmed)) watch.superseded = true;
      return !watch.superseded;
    };
    const warn = error => {
      const message = '升级后仓库同步失败：' + redactTokens(error?.message ?? error);
      const logger = this.runtime?.ctx?.logger;
      if (logger?.warn) logger.warn(message);
      else console.error('[self-update]', message);
    };
    const notifyReleased = async () => {
      this.verificationTimer = undefined;
      try { await syncReleased(); }
      finally { if (!this.verificationTimer) this.releaseWatch = undefined; }
    };
    const syncReleased = async () => {
      if (this.closed || watch.superseded || typeof pending !== 'function') return;
      const record = settleRecord();
      if (watch.superseded) return;
      if (record.unreadable) return poll(notifyReleased);
      const { handover, confirmed } = watch;
      if (this.releaseFailed || record.recovery || (confirmed && !isAuthorized(record))) return;
      if (frozenPhases.has(record.phase)) {
        if (handover && handover.id === record.id) poll(notifyReleased);
        return;
      }
      if (!matchesRelease(record)) return;
      watch.confirmed ??= record;
      if (!isAuthorized()) {
        if (!watch.superseded) poll(notifyReleased);
        return;
      }
      try {
        const result = await withReleaseAuthorization(this, isAuthorized, pending);
        pending = result?.retryAfterRelease;
        if (result?.readError) {
          warn(result.readError);
          if (++readFailures >= 3) return;
        }
      } catch (error) {
        warn(error);
        return;
      }
      if (!watch.superseded && typeof pending === 'function') poll(notifyReleased);
    };
    const check = () => {
      if (this.closed) return;
      const record = settleRecord();
      if (record.recovery || watch.handover && !record.phase ||
          frozenPhases.has(record.phase) && record.phase !== 'releasing') {
        return poll(check);
      }
      // A plain boot may retain a recovered transaction. Pin the full result
      // before resuming so it cannot adopt another update while starting up.
      if (!watch.handover) watch.confirmed = record;
      this.verificationTimer = undefined;
      this.releasing = Promise.resolve().then(async () => {
        let released = false;
        try {
          if (this.closed) return;
          await resume();
          if (this.closed) return;
          await ready?.();
          this.releaseComplete = true;
          this.releasePending = false;
          released = true;
        } catch (error) {
          this.releaseFailed = true;
          this.releaseWatch = undefined;
          this.releasePending = false;
          const detail = redactTokens(error?.stack ?? error?.message ?? error);
          console.error('[self-update] release verification failed:', detail);
          this.runtime?.ctx?.logger?.warn?.('升级后未能恢复所有任务，已暂停修改数据，请检查服务日志。' + detail);
        }
        if (released) notifyReleased();
      });
    };
    check();
  }

  summary() {
    if (!this.available) return { available: false };
    try {
      const view = this.readSummary();
      const needsRecovery = this.releaseFailed || recoveryRequired(view) ||
        (this.transactionRecord || typeof view.needsRecovery !== 'boolean') && this.needsRecovery();
      return { ...view, currentReleaseId: this.releaseId(), needsRecovery: !!needsRecovery };
    } catch { return { available: false }; }
  }

  workspaceActivity() {
    try {
      const hub = this.workspaceHub ?? this.runtime?.workspaceHub;
      const work = hub ? hub.getActiveBlockingWork() : [];
      if (Array.isArray(work)) {
        // The host inspects interrupted file operations before returning this
        // list. An abandoned process record is not a live writer. Leases and
        // background jobs still need explicit cleanup even if their parent died.
        const blocking = work.filter(item => item.ownerAlive !== false ||
          item.kind === 'slot' || item.kind === 'runtime');
        return { workspaceBlockingCount: blocking.length,
          ...(blocking.length && { summary: '有工作目录正在修改或写回文件，或有后台任务尚未结束。请等这些操作结束后再升级。' }) };
      }
    } catch { /* A failed inspection cannot establish that files are safe to replace. */ }
    return { workspaceBlockingCount: 0, queryError: true, summary: '无法确认工作目录是否仍在使用，请稍后再试。' };
  }

  assertWorkspaceIdle() {
    const activity = this.workspaceActivity();
    if (activity.queryError || activity.workspaceBlockingCount)
      throw Object.assign(new UserError(activity.summary, 409), { code: 'SELF_UPDATE_WORKSPACE_BUSY' });
  }

  async inspectBusyWork() {
    let organizations = [], queryError = false;
    try {
      if (this.system) organizations = await inspectOrganizations(this.system);
      else if (this.runtime?.lifecycleManaged) queryError = true;
    } catch { queryError = true; }
    const active = this.runtime?.active;
    const chatActive = active?.kind === 'user';
    // Sample after awaiting organization queries. Keep lease IDs and run tokens local.
    const workspace = this.workspaceActivity();
    const blockingCount = organizations.filter(row => row.blocking).length + Number(!!active) +
      Number(queryError || !!workspace.queryError) + workspace.workspaceBlockingCount;
    return { checkedAt: new Date().toISOString(), hasBlockingWork: blockingCount > 0, chatActive, blockingCount,
      activeShellCount: organizations.reduce((count, row) => count + row.activeShells, 0),
      waitingHumanCount: organizations.reduce((count, row) => count + row.waitingHuman, 0),
      organizations, ...(queryError && { queryError: true, summary: checking }), ...workspace };
  }

  readState() {
    const state = this.store.readSelfUpdateState(this.homePath, { packageRoot: this.packageRoot });
    this.observeTransaction(state.transaction);
    return state;
  }

  async status() {
    if (!this.available) return { available: false };
    const busy = await this.inspectBusyWork();
    const state = this.readState();
    this.syncDrain(state.transaction);
    return { ...state, needsRecovery: !!(recoveryRequired(state) || this.needsRecovery()), busy };
  }

  syncDrain(tx) {
    const immediate = tx?.mode === 'immediate' && (tx.confirmBusy === false ||
      tx.confirmBusy === undefined && this.preflight?.txId === transactionId(tx));
    const id = (tx?.mode === 'drain' || immediate) && waitingPhase(tx.phase) ? transactionId(tx) : undefined;
    if (this.drain?.txId === id) return;
    this.stopDrain();
    if (id && !this.closed) {
      if (immediate) this.preflight = { txId: id };
      this.beginDrain(id).catch(() => { /* Next tick retries a failed observation. */ });
    }
  }

  async beginDrain(txId) {
    const drain = this.drain = { txId };
    drain.timer = setInterval(() => {
      if (this.drain !== drain) return;
      const view = this.summary();
      if (!view.available) return;
      if (view.activeTxId !== txId || !waitingPhase(view.activePhase)) {
        this.stopDrain();
        return;
      }
      if (!drain.pending) this.probe(drain).catch(() => { /* Never publish idle on failure. */ });
    }, 1000);
    drain.timer.unref();
    await this.probe(drain);
  }

  async probe(drain) {
    drain.pending = true;
    try {
      const busy = await this.inspectBusyWork();
      // A slow organization may reply after cancellation or a different update.
      if (this.drain !== drain) return;
      this.store.writeDrainProbe(this.homePath, { pid: process.pid, startedAt: this.startedAt, txId: drain.txId,
        updatedAt: busy.checkedAt, blockingCount: busy.blockingCount, hasBlockingWork: busy.hasBlockingWork,
        chatActive: busy.chatActive, organizations: busy.organizations, workspaceBlockingCount: busy.workspaceBlockingCount,
        ...(busy.queryError && { queryError: true }), ...(busy.summary && { summary: busy.summary }) });
    } finally { drain.pending = false; }
  }

  stopDrain() {
    if (!this.drain) return;
    clearInterval(this.drain.timer);
    if (this.preflight?.txId === this.drain.txId) this.preflight = undefined;
    this.drain = undefined;
    try { this.store.clearDrainProbe(this.homePath); }
    catch {
      // The worker checks the transaction id and sample age. Do not let an
      // unlink failure in the timer take down the conversation service.
      this.runtime?.ctx?.logger?.warn('无法清理上次升级的运行记录，请检查工作区的写入权限。');
    }
  }

  assertAvailable() {
    if (!this.available || this.closed) throw new UserError('当前无法升级系统，请稍后重试。', 503);
  }

  apply({ releaseId, mode = 'drain', confirmBusy = false }) {
    return this.start('apply', releaseId, mode, false, confirmBusy);
  }

  rollback({ releaseId, mode = 'drain', restoreBackup = false, confirmBusy = false }) {
    this.assertAvailable();
    if (releaseId === undefined) {
      releaseId = this.readState().previous?.releaseId;
      if (!releaseId) throw new UserError('没有可恢复的上一版本。', 409);
    }
    return this.start('rollback', releaseId, mode, restoreBackup, confirmBusy);
  }

  async start(action, releaseId, mode, restoreBackup, confirmBusy) {
    this.assertAvailable();
    identifier(releaseId);
    if (!['drain', 'immediate'].includes(mode) || typeof restoreBackup !== 'boolean' || typeof confirmBusy !== 'boolean')
      throw new UserError('升级方式或备份选项不正确。');
    if (this.preflight?.txId) this.syncDrain(this.readState().transaction);
    if (this.preflight) throw new UserError('正在检查当前任务，请稍后重试。', 409);
    if (mode === 'immediate' && confirmBusy) this.assertWorkspaceIdle();
    if (mode !== 'immediate' || confirmBusy) return this.launch(action, releaseId, mode, restoreBackup, confirmBusy);
    // This admission lock is independent of any durable drain. A status read,
    // cancellation or failed create must not clear the other lock.
    const lock = this.preflight = {};
    try {
      // A status poll may still be waiting on the host with a child snapshot
      // taken before admission closed. Start a new observation under the lock.
      this.system?.manager?.invalidateStateReads?.();
      const busy = await this.inspectBusyWork();
      this.assertAvailable();
      const active = this.runtime?.active;
      if (active && !busy.hasBlockingWork) {
        busy.chatActive = active.kind === 'user';
        busy.blockingCount++;
        busy.hasBlockingWork = true;
      }
      if (busy.hasBlockingWork) throw Object.assign(new UserError(busy.summary ?? '刚刚有部门开始处理任务，请确认是等任务完成还是立即暂停升级。', 409),
        { code: 'SELF_UPDATE_BUSY_CHANGED', busy });
      return await this.launch(action, releaseId, mode, restoreBackup, confirmBusy, lock);
    } catch (error) {
      if (this.preflight === lock) this.preflight = undefined;
      throw error;
    }
  }

  async launch(action, releaseId, mode, restoreBackup, confirmBusy, lock) {
    const reason = this.writeFreezeReason();
    if (reason) throw Object.assign(new UserError(reason.message, 503), { code: reason.code });
    // This service's updater could not find the candidate's login address during staging.
    if (action === 'apply' && this.readState().staged?.find(item => item.releaseId === releaseId)?.requiresUpdaterBootstrap) {
      throw Object.assign(new UserError('这个版本无法从网页切换，点升级会在启动这一步失败。请在终端用新版的升级命令完成这次切换。', 409),
        { code: 'SELF_UPDATE_NEEDS_BOOTSTRAP' });
    }
    let transaction = this.store.createTransaction(this.homePath, { action, targetReleaseId: releaseId,
      fromReleaseId: this.releaseId(), mode, confirmBusy, restoreBackup, packageRoot: this.packageRoot });
    const txId = transactionId(transaction);
    // Only a successful create proves that a previous transaction ended.
    // Its final heartbeat may still be scheduled when the next one starts.
    this.stopDrain();
    try {
      // An immediate launch without permission to interrupt work still needs
      // a live idle probe when the worker finally enters 'stopping'.
      if (lock) lock.txId = txId;
      if (mode === 'drain' || lock) {
        await this.beginDrain(txId);
        if (this.drain?.txId !== txId) {
          const current = this.readState().transaction;
          if (this.closed || transactionId(current) !== txId || !waitingPhase(current.phase) || current.mode !== 'immediate')
            throw new UserError('升级已停止，请刷新页面查看最新状态。', 409);
          transaction = current;
        }
      }
      await this.store.spawnUpdateWorker(this.homePath, txId);
      return { ok: true, transaction };
    } catch (error) {
      // The real launcher can already have recorded 'failed'. Do not replace
      // its error or cancel a newer transaction after an asynchronous probe.
      try {
        const current = this.readState().transaction;
        if (transactionId(current) === txId && waitingPhase(current.phase)) this.store.cancelTransaction(this.homePath, txId);
      } catch {
        this.runtime?.ctx?.logger?.warn('无法确认升级是否已取消，请查看系统升级记录。');
      } finally { if (this.drain?.txId === txId) this.stopDrain(); }
      throw error;
    }
  }

  switchMode({ transactionId, mode }) {
    this.assertAvailable();
    if (mode !== 'immediate') throw new UserError('只能改为立即升级。');
    this.assertWorkspaceIdle();
    const transaction = this.store.updateTransactionMode(this.homePath, identifier(transactionId), mode);
    // Repeating "immediate" on an unconfirmed transaction grants no new permission.
    this.syncDrain(transaction);
    return { ok: true, transaction };
  }

  cancel({ transactionId }) {
    this.assertAvailable();
    const transaction = this.store.cancelTransaction(this.homePath, identifier(transactionId));
    if (this.drain?.txId === transactionId) this.stopDrain();
    return { ok: true, transaction };
  }

  dismissResult({ resultId }) {
    this.assertAvailable();
    this.store.dismissLastResult(this.homePath, identifier(resultId));
    return { ok: true };
  }

  screenshot(releaseId, filename) {
    this.assertAvailable();
    identifier(releaseId);
    if (typeof filename !== 'string' || !/^[A-Za-z0-9._-]{1,80}\.png$/.test(filename) || filename.includes('..'))
      throw new UserError('截图文件名不正确。');
    return this.store.readScreenshotAsset(this.homePath, releaseId, filename);
  }

  close() {
    this.releaseWatch = undefined;
    this.closed = true;
    clearTimeout(this.verificationTimer);
    this.verificationTimer = undefined;
    this.preflight = undefined;
    this.stopDrain();
    return this.releasing;
  }
}
