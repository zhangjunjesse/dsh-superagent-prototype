import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { nativeShellJournal, shellRecovery } from './shell-recovery.mjs';
import { available, nativeFixture } from './native-host-fixture.mjs';

function archive(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'shell-recovery-')), file = join(cwd, 'state.sqlite');
  const data = { sessionId: 'worker', ticketId: 'ticket', assignmentId: 'a1', execution: { callId: 'shell-1' }, name: 'bash', cwd,
    args: { command: 'secret input', workdir: '.' } };
  let db, journal, evidence;
  const jobs = [];
  function open() {
    db?.close(); db = new DatabaseSync(file);
    journal = nativeShellJournal(db); evidence = shellRecovery(journal, () => [{ list: () => jobs }]);
    return evidence;
  }
  t.after(() => { db.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { data, jobs, open, access: open(), records: () => db.prepare('SELECT * FROM shell_attempts_v1').all().map(row => JSON.parse(row.value)) };
}

test('lost foreground acknowledgment fences the same action through a restart, reassignment and directory alias, preserving independent work', t => {
  const f = archive(t);
  f.access.start(f.data);
  symlinkSync(f.data.cwd, join(f.data.cwd, 'alias'), 'junction');
  const restarted = f.open();
  assert.equal(restarted.pending(f.data.ticketId), true);
  assert.equal(restarted.pending('other'), false);
  assert.throws(() => restarted.start({ ...f.data, args: { command: ' secret input  ' } }), /Shell 证据/);
  assert.throws(() => restarted.start({ ...f.data, sessionId: 'second', assignmentId: 'a2',
    args: { command: 'secret input', workdir: 'alias' } }), /Shell 证据/);
  restarted.start({ ...f.data, args: { command: 'independent' } }).result({ exitCode: 7, stdout: 'secret output' });
  assert.equal(f.records()[1].outcome, 'nonzero');
  assert.ok(!JSON.stringify(f.records()).includes('secret'));
  assert.ok(!restarted.notice('worker').includes(f.data.cwd));
  assert.equal(restarted.notice('second'), '');
});

test('a bridge task directory retains a lost dispatch across a different Worker session', t => {
  const f = archive(t), data = { ...f.data, ticketId: undefined, taskWorkspace: f.data.cwd };
  f.access.start(data);
  assert.throws(() => f.open().start({ ...data, sessionId: 'next' }), /Shell 证据/);
});

for (const kind of ['promoted', 'background']) test(kind + ' needs the original producer exit receipt before the process conflict is retired', t => {
  const f = archive(t), owner = f.data.sessionId;
  f.access.start(f.data).result({ kind, jobId: 'job-1' });
  const data = { jobId: 'job-1', owner, kind: 'bash', toolCall: { callId: 'shell-1', rootCallId: 'shell-1' },
    startedAt: Date.now(), cause: 'producer', producerReported: true, status: 'completed', finishedAt: Date.now(), detail: 'exit code: 0' };
  f.access.observe(owner, [{ type: 'job/settled', data: { ...data, owner: 'foreign' }, seq: 9 }]);
  assert.equal(f.access.pending(f.data.ticketId), true);
  assert.throws(() => f.access.start(f.data), /Shell 证据/);
  f.access.observe(owner, [{ type: 'job/settled', data, seq: 10 }]);
  assert.equal(f.access.pending(f.data.ticketId), false);
  assert.equal(f.records()[0].job.settled.exitCode, 0);
  assert.doesNotThrow(() => f.open().start({ ...f.data, execution: { callId: 'second' } }));
});

for (const kind of ['promoted', 'background']) test('pwsh ' + kind + ' requires its own producer exit to retire the conflict after restart', t => {
  const f = archive(t), attempt = { ...f.data, name: 'pwsh' };
  const owner = attempt.sessionId;
  for (const [label, fields, releases] of [
    ['clean', {}, true],
    ['nonzero', { detail: 'exit code: 7' }, true],
    ['missing', { detail: undefined }, false],
    ['extra', { detail: 'exit code: 0; uncertain' }, false],
    ['teardown', { cause: 'teardown', producerReported: false }, false],
    ['other', { kind: 'bash' }, false],
  ]) {
    const input = { ...attempt, args: { command: label }, execution: { callId: label } };
    const jobId = 'pwsh-' + label;
    f.open().start(input).result({ kind, jobId });
    const startedAt = Date.now(), restarted = f.open();
    assert.throws(() => restarted.start(input), /Shell 证据/);
    restarted.observe(owner, [{ type: 'job/settled', seq: 10, data: { jobId, owner, kind: 'pwsh',
      toolCall: { callId: label, rootCallId: label }, startedAt, cause: 'producer', producerReported: true,
      status: 'completed', finishedAt: startedAt, detail: 'exit code: 0', ...fields } }]);
    const retry = () => f.open().start({ ...input, execution: { callId: label + '-again' } });
    if (releases) assert.doesNotThrow(retry);
    else assert.throws(retry, /Shell 证据/);
  }
});

test('a missing job or foreign or teardown event cannot unlock the original attempt or claim it has stopped', t => {
  const f = archive(t);
  f.access.start(f.data).result({ kind: 'promoted', jobId: 'bash-job' });
  const owner = f.data.sessionId, startedAt = Date.now(), live = { kind: 'bash', owner, id: 'bash-job', startedAt, status: 'running' };
  f.jobs.push(live);
  assert.throws(() => f.access.start(f.data), /running/);
  f.jobs.pop();
  const data = { ...live, jobId: live.id, toolCall: { callId: 'shell-1', rootCallId: 'shell-1' },
    cause: 'teardown', producerReported: false, finishedAt: Date.now(), status: 'failed' };
  for (const fields of [{ owner: 'other' }, { kind: 'pwsh' }, { jobId: 'another' }, { toolCall: { callId: 'shell-1', rootCallId: 'fake' } }])
    f.access.observe(owner, [{ type: 'job/settled', data: { ...data, ...fields }, seq: 3 }]);
  assert.equal(f.records()[0].job.settled, undefined);
  f.access.observe(owner, [{ type: 'job/settled', data, seq: 4 }]);
  f.access.observe(owner, [{ type: 'job/registered', data, seq: 1 }]);
  assert.throws(() => f.open().start(f.data), /停止未确认/);
  assert.equal(f.records()[0].job.settled.seq, 4);
});

test('timeout, cancellation, explicit failure and evidence of non-start remain distinct', t => {
  const f = archive(t);
  for (const [result, expected] of [[{ timedOut: true }, 'timed-out'], [{ aborted: true }, 'interrupted'], [undefined, 'tool-error'],
    [{ signal: 'SIGTERM' }, 'signalled'], [{ sandbox: { runnerFailed: true } }, 'not-started'], [{ exitCode: 0 }, 'exited']]) {
    const data = { ...f.data, args: { command: expected } };
    f.access.start(data).result(result, !result);
    assert.equal(f.records().at(-1).outcome, expected);
    if (['exited', 'not-started'].includes(expected)) f.access.start(data).result({ exitCode: 0 });
    else assert.throws(() => f.access.start(data), /Shell 证据/);
  }
});

test('installed DSH Bash joins a live job to the actual call, denies duplicate startup and preserves job controls', { skip: !available || process.platform === 'win32' }, async t => {
  const f = await nativeFixture(t, { realCapabilities: true, inherited: [], local: [], allowedTools: ['bash', 'job_output', 'job_list', 'job_kill'],
    bashCapabilities: true });
  await f.ensure();
  const rows = () => f.host.journal.db.prepare('SELECT value FROM shell_attempts_v1').all().map(row => JSON.parse(row.value));
  const input = { description: 'Wait for isolated job', command: 'sleep 15', timeoutMs: 50 };
  const started = await f.execute('bash', input);
  assert.equal(started.isError, false, JSON.stringify(started));
  assert.equal(started.value.kind, 'promoted');
  const job = started.value.jobId, owner = f.policy().sessionId;
  assert.equal(await f.transport.executor.pendingShell(owner), true);
  assert.equal(rows()[0].job.id, job);
  assert.equal(rows()[0].assignmentId, f.policy().assignmentId);
  assert.equal(rows()[0].sessionId, owner);
  const retried = await f.execute('bash', input);
  assert.equal(retried.isError, true);
  assert.match(JSON.stringify(retried), /Shell 证据/);
  assert.equal(f.ctx.jobs.list(owner).length, 1);
  assert.equal((await f.execute('job_list')).isError, false);
  assert.equal((await f.execute('job_kill', { job_id: job })).isError, false);
  await f.transport.executor.collectJob(owner, { id: job, name: 'Wait for original job' }, AbortSignal.timeout(5000));
  assert.equal(rows()[0].job.settled.status, 'killed');
  assert.equal(await f.transport.executor.pendingShell(owner), true);
  assert.equal(rows()[0].job.settled.producerReported, true);
  assert.equal(rows()[0].outcome, 'promoted');
  assert.equal((await f.execute('bash', { description: 'Read local shell state', command: 'printf independent' })).value.exitCode, 0);
  assert.equal(rows()[1].outcome, 'exited');
});

test('a promoted bridge command whose producer never confirmed shutdown retains the original job and cannot restart', async t => {
  const { executeWorkerTool } = await import('./worker-execution.mjs');
  const f = archive(t);
  let calls = 0, kills = 0, removes = 0;
  const run = () => executeWorkerTool({ name: 'pwsh', workspace: f.data.cwd, args: { command: 'work' }, check() {},
    startShell: () => f.access.start(f.data), execution: { agent: { id: f.data.sessionId } },
    scope: { jobs: { kill() { kills++; }, wait: async () => ({ status: 'failed', producerReported: false }), remove() { removes++; } } },
    definition: { async execute() {
      assert.equal(f.records().at(-1).outcome, 'dispatching');
      calls++; return { kind: 'promoted', jobId: 'pwsh-live' };
    } } });
  await assert.rejects(run(), /pending/);
  await assert.rejects(run(), /pwsh-live/);
  assert.deepEqual([calls, kills, removes], [1, 1, 0]);
  assert.equal(f.records()[0].waitStatus, 'failed');
  assert.ok(f.records()[0].stopRequestedAt > 0);
});
