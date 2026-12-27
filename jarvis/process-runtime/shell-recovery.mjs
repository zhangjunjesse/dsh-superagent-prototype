/** Owner-local Shell dispatch evidence. Neither an exit code nor a job settlement proves an external effect. */
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const statuses = new Set(['running', 'stopping', 'completed', 'failed', 'killed']);
const validId = value => typeof value === 'string' && !!value && !value.includes('\0');
const clock = () => Date.now();
const confirmedNonStart = job => !job || (job.settled?.producerReported && job.settled.cause === 'producer' &&
  ['killed', 'failed'].includes(job.settled.status) && job.settled.exitCode === undefined);

function directory(cwd, workdir) {
  const path = resolve(cwd, typeof workdir === 'string' ? workdir : '.');
  try {
    const real = realpathSync.native(path), stat = statSync(real, { bigint: true });
    return { path: digest(process.platform === 'win32' ? real.toLowerCase() : real), file: digest([String(stat.dev), String(stat.ino)]) };
  } catch { return { path: digest(path) }; } // The actual tool still owns validation and denial.
}

const message = row => {
  const job = row.job?.id, reference = /^[a-zA-Z0-9_-]{1,96}$/.test(job ?? '') ? ' 作业 ' + job : '';
  const status = row.job?.settled ? (row.job.settled.producerReported ? '执行方报告 ' + row.job.settled.status : '停止未确认')
    : row.job?.live ? '作业 ' + row.job.live : '作业状态待查';
  return `Shell 证据 ${row.id}，${row.name} #${row.command.slice(0, 12)}，目录 #${row.directory.path.slice(0, 12)}，${new Date(row.updatedAt).toISOString()}，${row.outcome}。${reference} ${status}。请先用原会话授权的作业查询或停止入口及只读工具核对现场和外部结果。未核清前不要重复执行，可继续独立工作、报告缺口或取消。`;
};

function pending(row) {
  if (row.outcome === 'exited' || row.outcome === 'nonzero' || row.outcome === 'not-started') return false;
  // A promoted foreground process and an explicitly background process use
  // the same original producer. Completion is evidence for this invocation
  // only. It grants no authority to infer a PR, merge, release or other effect.
  const settled = row.job?.settled;
  return !(['promoted', 'background'].includes(row.outcome) && settled?.producerReported && settled.cause === 'producer'
    && settled.status === 'completed' && Number.isSafeInteger(settled.exitCode));
}

function validate(row) {
  if (row?.schemaVersion !== 1 || !validId(row.id) || !validId(row.sessionId) || !validId(row.scope) ||
    !['bash', 'pwsh'].includes(row.name) || !['dispatching', 'not-started', 'unknown', 'interrupted', 'tool-error',
      'timed-out', 'signalled', 'promoted', 'background', 'exited', 'nonzero'].includes(row.outcome) || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
    ![row.directory?.path, row.command].every(value => /^[a-f0-9]{64}$/.test(value)) ||
    !Number.isSafeInteger(row.updatedAt) || !Number.isSafeInteger(row.startedAt)) throw new Error('Invalid Shell execution evidence');
  return row;
}

/** One synchronous owner per instance. CAS protects delayed callbacks and replay never reopens a settled job. */
export function nativeShellJournal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS shell_attempts_v1 (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, scope TEXT NOT NULL, session TEXT NOT NULL,
    pending INTEGER NOT NULL, value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS shell_pending_scope ON shell_attempts_v1(scope,pending);
    CREATE INDEX IF NOT EXISTS shell_pending_session ON shell_attempts_v1(session,pending);`);
  const parse = row => row && validate(JSON.parse(row.value));
  return {
    get: id => parse(db.prepare('SELECT value FROM shell_attempts_v1 WHERE id=?').get(id)),
    bySession: id => db.prepare('SELECT value FROM shell_attempts_v1 WHERE session=? AND pending=1').all(id).map(parse),
    byScope: key => db.prepare('SELECT value FROM shell_attempts_v1 WHERE scope=? AND pending=1').all(key).map(parse),
    save(row) {
      validate(row);
      if (row.revision === 1) db.prepare('INSERT INTO shell_attempts_v1 VALUES(?,?,?,?,?,?)')
        .run(row.id, 1, row.scope, row.sessionId, Number(pending(row)), JSON.stringify(row));
      else if (db.prepare('UPDATE shell_attempts_v1 SET revision=?,pending=?,value=? WHERE id=? AND revision=?')
        .run(row.revision, Number(pending(row)), JSON.stringify(row), row.id, row.revision - 1).changes !== 1)
        throw new Error('Shell execution evidence changed');
    },
  };
}

export function bridgeShellJournal(state, save) {
  const rows = state.shellExecutions ?? {};
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) throw new Error('Invalid bridge Shell journal');
  for (const [key, value] of Object.entries(rows)) if (key !== validate(value).id ||
    !Object.values(state.sessions).some(session => session.role === 'worker' && session.sessionId === value.sessionId)) throw new Error('Invalid bridge Shell owner');
  return {
    get: id => rows[id],
    bySession: id => Object.values(rows).filter(row => row.sessionId === id && pending(row)),
    byScope: key => Object.values(rows).filter(row => row.scope === key && pending(row)),
    save(row) {
      validate(row);
      const old = rows[row.id];
      if ((old?.revision ?? 0) + 1 !== row.revision) throw new Error('Bridge Shell execution evidence changed');
      rows[row.id] = row; state.shellExecutions = rows;
      try { save(); }
      catch (error) { if (old) rows[row.id] = old; else delete rows[row.id]; throw error; }
    },
  };
}

/** Joins only original DSH job events, never tool output, copied Session history, or model-provided evidence. */
export function shellRecovery(journal, registries) {
  const update = (row, changes) => journal.save({ ...row, ...changes, updatedAt: clock(), revision: row.revision + 1 });
  function observe(sessionId, events) {
    for (const event of events) {
      if (!['job/registered', 'job/settled'].includes(event.type)) continue;
      const d = event.data;
      if (d?.owner !== sessionId || !validId(d.jobId) || !Number.isSafeInteger(d.startedAt) || !validId(d.toolCall?.callId)) continue;
      const matching = journal.bySession(sessionId).filter(row =>
        d.kind === row.name && d.toolCall.callId === row.callId && d.toolCall.rootCallId === row.rootCallId &&
        d.startedAt >= row.startedAt && (!row.job || row.job.id === d.jobId && (row.job.startedAt ?? d.startedAt) === d.startedAt));
      if (matching.length !== 1) continue;
      const [row] = matching;
      if (row.job?.settled || row.job?.startedAt !== undefined && event.type === 'job/registered') continue;
      const job = { ...row.job, id: d.jobId, startedAt: d.startedAt, registration: row.job?.registration ?? event.seq };
      if (event.type === 'job/settled') {
        if (!['completed', 'killed', 'failed'].includes(d.status) || !['producer', 'kill', 'teardown'].includes(d.cause) ||
          typeof d.producerReported !== 'boolean' || !Number.isSafeInteger(d.finishedAt) || d.finishedAt < d.startedAt) continue;
        job.settled = { seq: event.seq, status: d.status, cause: d.cause, finishedAt: d.finishedAt, producerReported: d.producerReported };
        // Bash and PowerShell emit this field in the host job envelope. Never use terminal
        // text or a tool response to resolve an interrupted dispatch.
        const code = typeof d.detail === 'string' && /^exit code: (\d+)$/.exec(d.detail);
        if (['bash', 'pwsh'].includes(d.kind) && code && Number.isSafeInteger(Number(code[1]))) job.settled.exitCode = Number(code[1]);
        delete job.live;
      }
      update(row, { job, ...(row.deniedBeforeSpawn && confirmedNonStart(job) && { outcome: 'not-started' }) });
    }
  }
  function inspect(row, save = true) {
    if (!row.job || row.job.settled) return row;
    const active = new Set();
    for (const registry of registries()) {
      for (const job of registry.list(row.sessionId)) if (job.id === row.job.id && job.owner === row.sessionId && job.kind === row.name &&
        (!row.job.startedAt || row.job.startedAt === job.startedAt) && ['running', 'stopping'].includes(job.status)) active.add(job.status);
    }
    // Absence and registry-only terminal views cannot certify producer termination.
    const live = active.size === 1 ? [...active][0] : undefined;
    if (live === row.job.live) return row;
    if (!save) return { ...row, job: { ...row.job, live } };
    update(row, { job: { ...row.job, live } });
    return journal.get(row.id);
  }
  function start({ sessionId, rootSession = sessionId, ticketId, assignmentId, requestId, taskWorkspace, authority, cwd, execution, name, args }) {
    const scope = digest(ticketId ? ['ticket', ticketId] : taskWorkspace ? ['task', directory(taskWorkspace).path] : ['session', rootSession]);
    const command = digest(args.command), dir = directory(cwd, args.workdir);
    // Whitespace cannot be used to erase a conflict. This only tightens a
    // refusal. It never treats a command as read-only or safe to replay.
    const comparable = digest(typeof args.command === 'string' ? args.command.trim() : args.command);
    const candidates = journal.byScope(scope);
    if (taskWorkspace) candidates.push(...journal.bySession(sessionId));
    const conflict = candidates.find(item => (item.command === command || (item.comparable ?? item.command) === comparable) &&
      (item.directory.path === dir.path || dir.file && item.directory.file === dir.file));
    if (conflict) {
      const observed = inspect(conflict);
      if (observed.sessionId !== sessionId) throw new Error('同一工单的原会话尚有 Shell 证据待核，请原执行方核对。可继续独立工作或报告缺口。');
      throw new Error(message(observed));
    }
    const id = randomUUID(), startedAt = clock(), events = execution.agent?.session?.snapshotEvents?.();
    journal.save({ id, schemaVersion: 1, revision: 1, scope, sessionId, rootSession, ticketId, assignmentId, requestId,
      authority: digest(authority ?? null), name, command, comparable, directory: dir, startedAt, updatedAt: startedAt, outcome: 'dispatching',
      callId: execution.callId, rootCallId: execution.rootCallId ?? execution.callId,
      turn: events?.findLast(event => event.type === 'turn/start')?.data.turn, sequence: events?.at(-1)?.seq });
    let denied = false;
    // A synchronously refused provider invocation is the only new proof of
    // non-start. A registered job still has to account for its producer.
    const recordDenial = row => update(row, { deniedBeforeSpawn: true,
      outcome: confirmedNonStart(row.job) ? 'not-started' : 'tool-error' });
    return {
      deniedBeforeSpawn() {
        denied = true;
        const row = journal.get(id);
        if (row.outcome === 'background') recordDenial(row);
      },
      result(value, failed = false) {
        const row = journal.get(id);
        if (denied) return recordDenial(row);
        let outcome = 'unknown';
        if (failed) outcome = execution.signal?.aborted ? 'interrupted' : 'tool-error';
        else if (['promoted', 'background'].includes(value?.kind) && validId(value.jobId)) {
          if (row.job && value.jobId !== row.job.id) throw new Error('Shell job identity changed');
          return update(row, { outcome: value.kind, job: row.job ?? { id: value.jobId } });
        } else if (value?.sandbox?.runnerFailed === true) outcome = 'not-started';
        else if (value?.timedOut === true) outcome = 'timed-out';
        else if (execution.signal?.aborted || value?.aborted === true) outcome = 'interrupted';
        else if (value?.signal) outcome = 'signalled';
        else if (Number.isInteger(value?.exitCode)) outcome = value.exitCode === 0 ? 'exited' : 'nonzero';
        update(row, { outcome, ...(Number.isInteger(value?.exitCode) && { exitCode: value.exitCode }) });
      },
      stopRequested() { update(journal.get(id), { stopRequestedAt: clock() }); },
      waitResult(view) {
        observe(sessionId, execution.agent?.session?.snapshotEvents?.() ?? []);
        const row = journal.get(id);
        if (view?.id && view.id !== row.job.id || view?.owner && view.owner !== sessionId || !statuses.has(view?.status))
          throw new Error('Command cancellation is pending; job identity or state is unknown');
        update(row, { waitStatus: view.status });
        if (!row.job.settled?.producerReported || row.job.settled.status !== view.status)
          throw new Error('Command cancellation is pending; producer settlement is not confirmed');
      },
    };
  }
  return {
    start, observe,
    // A quiet registry cannot settle an interrupted, detached or unacknowledged command.
    pending(ticketId) { return journal.byScope(digest(['ticket', ticketId])).length > 0; },
    notice(sessionId) {
      const rows = journal.bySession(sessionId);
      return rows.length ? '\n' + rows.slice(-4).map(row => message(inspect(row, false))).join('\n') : '';
    },
  };
}
