/** Owner-local Shell dispatch evidence. Neither an exit code nor a job settlement proves an external effect. */
import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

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

// The CAS revision also changes on receipt/metadata writes. Only a change a
// Worker can act on advances the notice version. Normal foreground results
// already reached the model through the tool and need no second message.
function shellStatus(row) {
  if (!pending(row) && !['promoted', 'background'].includes(row.outcome)) return;
  const job = row.job;
  if (!job) return row.outcome;
  if (!job.settled) return job.live ?? 'unknown';
  const { status, producerReported, exitCode } = job.settled;
  return producerReported ? status + (exitCode === undefined ? '' : ' (' + exitCode + ')') : '停止未确认';
}

function annotation(row) {
  const status = shellStatus(row);
  if (!status) return;
  const jobId = row.job?.id ?? row.id, stateVersion = row.stateVersion ?? row.revision;
  const id = 'sj-shell:' + row.id + ':' + digest([jobId, stateVersion]);
  const label = /^[a-zA-Z0-9_.:-]{1,96}$/.test(jobId) ? jobId : row.id;
  const text = `${row.name} ${label} · ${status}` + (pending(row) ? '。请先核对原任务，避免重复执行。' : '');
  return { id, role: 'user', source: { kind: 'superjarvis-shell', form: 'notice', summary: '命令状态更新' },
    content: [{ type: 'text', text }] };
}

function validate(row) {
  if (row?.schemaVersion !== 1 || !validId(row.id) || !validId(row.sessionId) || !validId(row.scope) ||
    !['bash', 'pwsh'].includes(row.name) || !['dispatching', 'not-started', 'unknown', 'interrupted', 'tool-error',
      'timed-out', 'signalled', 'promoted', 'background', 'exited', 'nonzero'].includes(row.outcome) || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
    (row.stateVersion !== undefined && (!Number.isSafeInteger(row.stateVersion) || row.stateVersion < 1 || row.stateVersion > row.revision)) ||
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
    CREATE INDEX IF NOT EXISTS shell_pending_session ON shell_attempts_v1(session,pending);
    CREATE INDEX IF NOT EXISTS shell_sweep_session ON shell_attempts_v1(session)
      WHERE json_extract(value,'$.sweep')=1;
    CREATE INDEX IF NOT EXISTS shell_notice_session ON shell_attempts_v1(session)
      WHERE pending=0 AND json_extract(value,'$.notify')=1;`);
  const parse = row => row && validate(JSON.parse(row.value));
  return {
    get: id => parse(db.prepare('SELECT value FROM shell_attempts_v1 WHERE id=?').get(id)),
    bySession: id => db.prepare('SELECT value FROM shell_attempts_v1 WHERE session=? AND pending=1').all(id).map(parse),
    completedNotices: id => db.prepare(`SELECT value FROM shell_attempts_v1
      WHERE session=? AND pending=0 AND json_extract(value,'$.notify')=1`).all(id).map(parse),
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
    completedNotices: id => Object.values(rows).filter(row => row.sessionId === id && !pending(row) && row.notify),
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
  const update = (row, changes) => {
    const next = { ...row, ...changes, updatedAt: clock(), revision: row.revision + 1 };
    const changed = row.job?.id !== next.job?.id || shellStatus(row) !== shellStatus(next);
    next.stateVersion = (row.stateVersion ?? row.revision) + Number(changed);
    if (changed) next.notify = Boolean(shellStatus(next));
    journal.save(next);
  };
  function observe(sessionId, events, restoredIds) {
    for (const event of events) {
      // A proposal can be rejected or aborted before the loop appends it.
      // Acknowledge only the exact committed annotation, including on replay.
      if (event.type === 'user/message' && event.data?.source?.kind === 'superjarvis-shell') {
        const id = /^sj-shell:([a-f0-9-]{36}):[a-f0-9]{64}$/.exec(event.data.id)?.[1];
        if (id) restoredIds?.add(event.data.id);
        const row = id && journal.get(id);
        if (row?.sessionId === sessionId && row.notify !== false && annotation(row)?.id === event.data.id)
          update(row, { notify: false });
        continue;
      }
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
  // SQLite can acknowledge a live event before the Session's batched JSONL
  // write reaches disk. Only a full restore can prove that event is missing.
  // Replay jobs first so an older notice cannot hide a later unresolved state.
  function restore(sessionId, events) {
    const restoredIds = new Set();
    observe(sessionId, events, restoredIds);
    for (const row of journal.bySession(sessionId)) {
      if (row.notify === false && !restoredIds.has(annotation(row).id)) update(row, { notify: true });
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
  function start({ sessionId, rootSession = sessionId, ticketId, assignmentId, requestId, taskWorkspace, authority, cwd, execution, name, args, sweep }) {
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
    journal.save({ id, schemaVersion: 1, revision: 1, stateVersion: 1, scope, sessionId, rootSession, ticketId, assignmentId, requestId,
      authority: digest(authority ?? null), name, command, comparable, directory: dir, startedAt, updatedAt: startedAt, outcome: 'dispatching', sweep,
      callId: execution.callId, rootCallId: execution.rootCallId ?? execution.callId,
      turn: events?.findLast(event => event.type === 'turn/start')?.data.turn, sequence: events?.at(-1)?.seq });
    let denied = false;
    // A synchronously refused provider invocation is the only new proof of
    // non-start. A registered job still has to account for its producer.
    const recordDenial = row => update(row, { deniedBeforeSpawn: true, sweep: false,
      outcome: confirmedNonStart(row.job) ? 'not-started' : 'tool-error' });
    return {
      id,
      canLaunch() {
        const row = journal.get(id);
        return row?.sweep && !row.providerExited && !row.job?.settled && ['dispatching', 'background', 'promoted'].includes(row.outcome);
      },
      spawned(identity) {
        // Persist immediately. A crash can precede the first tool result.
        update(journal.get(id), { child: identity });
      },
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
    start, observe, restore,
    annotations(sessionId) {
      const rows = [...journal.bySession(sessionId).map(row => inspect(row)), ...journal.completedNotices(sessionId)];
      return rows.filter(row => row.notify !== false).map(annotation).filter(Boolean);
    },
    // A quiet registry cannot settle an interrupted, detached or unacknowledged command.
    pending(ticketId) { return journal.byScope(digest(['ticket', ticketId])).length > 0; },
    notice(sessionId) {
      const rows = journal.bySession(sessionId);
      return rows.length ? '\n' + rows.slice(-4).map(row => message(inspect(row, false))).join('\n') : '';
    },
  };
}

// Keep the normal DSH process group / Linux scope / Windows Job Object. A
// second, per-attempt marker distinguishes identical session names in two
// independent homes. Neither marker contains the command or a credential.
export function workerShellEnvironment(policy, instanceId, sessionId, host = process.env) {
  const env = { ...policy };
  if (/^(1|true)$/i.test(host.SUPERJARVIS_INHERIT_HOST_ENV ?? '')) {
    for (const name of ['PATH', 'GH_TOKEN', 'GIT_CONFIG_GLOBAL']) if (host[name] !== undefined) env[name] = host[name];
  }
  env.SUPERJARVIS_RUN_TOKEN = instanceId + ':' + sessionId;
  return env;
}

const spawnTrace = tracingChannel('child_process.spawn');
const ps = promisify(execFile);
const psOptions = { encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 3000, maxBuffer: 32 * 1024 * 1024 };
const safePid = pid => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid;

function linuxIdentity(pid, read = readFileSync) {
  // comm can contain parentheses and spaces. The first field after it is
  // state (3), followed by ppid, pgrp (5), ... and starttime (22, ticks).
  const stat = read('/proc/' + pid + '/stat', 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  if (!/^[ZXx]$/.test(fields[0]) && /^\d+$/.test(fields[19]))
    return { pid, pgid: Number(fields[2]), startTime: fields[19] };
}

function macIdentity(line) {
  const row = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+\d+:\d+:\d+\s+\d{4})(?:\s+(.*))?$/.exec(line.trimEnd());
  if (row) return { pid: Number(row[1]), pgid: Number(row[2]), startTime: row[3], command: row[4] };
}

function childIdentity(pid, detached) {
  try {
    if (process.platform === 'linux') return linuxIdentity(pid);
    if (process.platform === 'darwin') {
      const row = macIdentity(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pid=,pgid=,lstart='], psOptions));
      if (row?.pid === pid) return row;
    }
  } catch { /* A fast child may have exited. Never signal on PID alone. */ }
  return { pid, ...(detached && { pgid: pid }) };
}

function matchRun(entries, runs) {
  const id = entries.find(field => field.startsWith('SUPERJARVIS_RUN_ID='))?.slice('SUPERJARVIS_RUN_ID='.length);
  const run = id && runs.get(id);
  if (run && entries.includes('SUPERJARVIS_RUN_TOKEN=' + run.token)) return id;
}

export function linuxProcesses(runs, only, read = readFileSync, list = readdirSync, uid = process.getuid()) {
  const found = [];
  const known = new Set([...runs.values()].map(run => run.child?.pid));
  for (const pid of only ? [only] : list('/proc').map(Number)) {
    if (!safePid(pid)) continue;
    try {
      // Other users' environments are normally unreadable. Exclude them
      // by UID first, never by swallowing a permission error for our own
      // user, an already matched descendant or a recorded child.
      if (!only && !known.has(pid)) {
        const ids = /^Uid:\s+(\d+)\s+(\d+)/m.exec(read('/proc/' + pid + '/status', 'utf8'));
        if (ids && Number(ids[1]) !== uid && Number(ids[2]) !== uid) continue;
      }
      const identity = linuxIdentity(pid, read);
      if (!identity) continue;
      const id = matchRun(read('/proc/' + pid + '/environ', 'utf8').split('\0'), runs);
      if (id && linuxIdentity(pid, read)?.startTime === identity.startTime) found.push({ ...identity, id });
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
  }
  return found;
}

export async function macProcesses(runs, only, list = ps) {
  // ps -E appends the launch environment to argv. Compare to the plain
  // command so a token mentioned in an argument cannot select a process.
  // Never return/log the environment, even in an execFile error.
  const args = only ? ['-p', String(only)] : ['-U', String(process.getuid()), '-x'];
  async function rows(env, selection) {
    try {
      const { stdout } = await list('/bin/ps', [env ? '-Eww' : '-ww', ...selection, '-o', 'pid=,pgid=,lstart=,command='], psOptions);
      return stdout.split('\n').map(macIdentity).filter(Boolean);
    } catch (error) {
      if (error.code === 1 && selection[0] === '-p' && !error.stdout && !error.stderr) return [];
      throw Object.assign(new Error('无法读取本机进程列表，未确认后台命令是否全部退出。'),
        { code: error.code, unavailable: ['EPERM', 'EACCES'].includes(error.code) });
    }
  }
  const candidates = (await rows(true, args)).filter(row => safePid(row.pid) && (!only || row.pid === only)
    && row.command?.includes('SUPERJARVIS_RUN_TOKEN=') && row.command.includes('SUPERJARVIS_RUN_ID='));
  if (!candidates.length) return [];
  const plain = new Map((await rows(false, ['-p', candidates.map(row => row.pid).join(',')])).map(row => [row.pid, row]));
  const found = [];
  for (const { pid, pgid, startTime, command } of candidates) {
    const before = plain.get(pid);
    if (before?.startTime !== startTime || before.pgid !== pgid || !before.command || !command.startsWith(before.command + ' ')) continue;
    const id = matchRun(command.slice(before.command.length + 1).split(/\s+/), runs);
    if (id) found.push({ pid, pgid, startTime, id });
  }
  return found;
}

// A PGID is evidence only. An escaped child may share its new group with
// unrelated work. Revalidate token, attempt, PID, start time and group for
// each individual signal, including escalation after the grace interval.
export async function sweepShellProcesses(runs, inspect = process.platform === 'linux' ? linuxProcesses : macProcesses,
  signal = process.kill, pause = delay) {
  let candidates = await inspect(runs);
  if (!candidates.length) return;
  const seen = new Map();
  for (const action of ['SIGTERM', 'SIGKILL', 'SIGKILL']) {
    for (const candidate of candidates) {
      const { id, pid, pgid, startTime } = candidate;
      const run = runs.get(id);
      if (!run || !safePid(pid) || !startTime || !(pgid > 0)) continue;
      if (run.child?.pid === pid && run.child.startTime && run.child.startTime !== startTime) continue;
      if (seen.has(pid) && seen.get(pid) !== startTime) continue;
      seen.set(pid, startTime);
      const [current] = await inspect(runs, pid);
      if (current?.id !== id || current.pid !== pid || current.startTime !== startTime || current.pgid !== pgid) continue;
      try { signal(pid, action); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await pause(action === 'SIGTERM' ? 200 : 75);
    candidates = await inspect(runs);
    if (!candidates.length) return;
  }
  throw new Error('仍有后台命令未确认退出，请稍后重试。');
}

export function workerProcesses(db, instanceId, readOnly = false) {
  const handles = new Map(), draining = new Set();
  const canInspect = process.platform === 'darwin' || process.platform === 'linux';
  return {
    launch(attempt, start) {
      if (draining.has(attempt.id) || !attempt.canLaunch()) throw new Error('这条命令已取消或已结束，无法再次启动。');
      // The ordinary DSH handle owns termination but has no public PID.
      // The Linux scope runner receives the target environment via DSH's
      // private launch file. Record that direct child during this synchronous
      // invocation too. Its identity alone never authorizes a signal.
      let child, detached;
      const trace = { start({ options, process: spawned }) {
        if (!options?.envPairs?.includes('SUPERJARVIS_RUN_ID=' + attempt.id) &&
            !(process.platform === 'linux' && options?.detached && options.args?.includes('--scope') &&
              options.args.some(arg => arg.startsWith('--unit=dsh-subprocess-' + process.pid + '-')) &&
              options.envPairs?.some(field => field.startsWith('DSH_SUBPROCESS_RUNNER=')))) return;
        child = spawned; detached = options.detached;
      } };
      let handle;
      spawnTrace.subscribe(trace);
      try { handle = start(); }
      finally { spawnTrace.unsubscribe(trace); }
      if (handle?.waitForExit && handle.terminate) {
        handles.set(attempt.id, handle);
        const release = async () => {
          if (!await handle.waitForExit() || handles.get(attempt.id) !== handle) return;
          // On Windows the provider's range-exit acknowledgement is the
          // only proof available after restart. Persist it before releasing
          // the handle. A command's own exit code cannot substitute for it.
          if (!canInspect && !readOnly && db.isOpen) db.prepare(`UPDATE shell_attempts_v1 SET revision=revision+1,
            value=json_set(value,'$.revision',revision+1,'$.providerExited',json('true'))
            WHERE id=? AND json_extract(value,'$.sweep')=1`).run(attempt.id);
          handles.delete(attempt.id);
        };
        handle.done.then(release, release).catch(() => {}); // retry on drain
      }
      if (safePid(child?.pid)) attempt.spawned(childIdentity(child.pid, detached));
      return handle;
    },
    async drain(sessions, settled = true) {
      if (readOnly && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shell_attempts_v1'").get()) return;
      const select = "SELECT value FROM shell_attempts_v1 WHERE json_extract(value,'$.sweep')=1";
      const rows = (sessions ? db.prepare(select + ' AND session IN (SELECT value FROM json_each(?))').all(JSON.stringify([...sessions]))
        : db.prepare(select).all()).map(row => validate(JSON.parse(row.value)));
      if (!rows.length) return;
      const runs = new Map(rows.map(row => [row.id, { token: instanceId + ':' + row.sessionId, child: row.child }]));
      for (const id of runs.keys()) draining.add(id);
      const live = [...runs.keys()].map(id => handles.get(id)).filter(Boolean);
      // Each producer and the orphan scan must get a chance to finish even
      // when another provider reports an error. Keep evidence for retry.
      const failures = [];
      for (const handle of live) {
        try { handle.terminate(); } catch (error) { failures.push(error); }
      }
      // Windows uses the provider's Job Object or taskkill tree. Never try
      // to infer ownership from command lines or signal a recycled PID.
      if (canInspect) {
        try { await sweepShellProcesses(runs); }
        catch (error) { failures.push(error); }
      } else if (rows.some(row => !handles.has(row.id) && row.providerExited !== true && row.outcome !== 'not-started')) {
        failures.push(new Error('缺少进程退出记录，无法确认后台命令是否已经结束。'));
      }
      const signal = AbortSignal.timeout(5000);
      const confirmations = await Promise.allSettled(live.map(async handle => {
        if (!await handle.waitForExit(signal)) throw new Error('后台命令还没有退出。');
      }));
      for (const result of confirmations) if (result.status === 'rejected') failures.push(result.reason);
      // A terminating producer can launch a detached helper after the
      // first scan. Check once more after observing its actual exit.
      if (live.length && canInspect && !failures.length && settled) {
        await sweepShellProcesses(runs);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, '部分后台命令还没有确认退出。');
      // Even an empty scan cannot certify a failed upstream job drain.
      // Keep both the launch fence and the durable sweep marker for retry.
      if (!settled) throw new Error('原任务尚未确认结束，已保留后台命令记录。');
      if (readOnly) return;
      // This bookkeeping never changes pending(), a producer receipt or
      // stateVersion. Release exactly the inspected attempts, not newer calls.
      db.prepare(`UPDATE shell_attempts_v1 SET revision=revision+1,
        value=json_set(value,'$.revision',revision+1,'$.sweep',json('false'))
        WHERE id IN (SELECT value FROM json_each(?)) AND json_extract(value,'$.sweep')=1`)
        .run(JSON.stringify([...runs.keys()]));
      for (const id of runs.keys()) draining.delete(id);
    },
  };
}
