import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { COPY_SEED_FAILED_FILE } from '../../lib/process-runtime.js';
import { defaultIsPidAlive } from './macos-control.mjs';
import {
  acquireUpdateLock, atomicSwitchReleaseLink, cancelTransaction, computeSnapshotIntegrity, createPrecisionBackup, createTransaction,
  detectRunningRelease, readJson, readSelfUpdateState, readSelfUpdateSummary, recoverInterruptedUpdate, registerStagedRelease,
  resolveRuntimePaths, resolveSelfUpdatePaths, restorePrecisionBackup, spawnUpdateWorker, updateTransactionMode, UPDATER_PROTECTED_FILES,
  verifyPrecisionBackup, writeDrainProbe, writeJsonAtomic,
} from './self-update.mjs';
import { restorableExpectedChildren, runUpdateTransaction, verifyService } from './self-update-worker.mjs';

// The service and its HTTP replies are controlled. Both release links, state,
// transaction locks, SQLite data, backups and recovery run against real files.
function fixture(t, { customState = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'superjarvis-update-worker-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolveSelfUpdatePaths(home);
  const runtimeFile = join(home, 'runtime.json');
  const dataDir = join(home, customState ? 'custom-state' : 'jarvis-state');
  const stateDir = join(dataDir, 'superjarvis');
  const profile = join(home, 'profiles/jarvis/node_modules/dsh-superagent');
  const baseline = join(home, 'old-package');
  const targetReleaseId = 'candidate-one';
  const snapshotPath = join(paths.releasesDir, targetReleaseId, 'snapshot');
  for (const dir of [stateDir, baseline, snapshotPath]) mkdirSync(dir, { recursive: true });
  writeJsonAtomic(join(home, 'launch.json'), {
    profile: 'jarvis', port: 41257, nodePath: process.execPath,
    dshPackage: process.env.JARVIS_DSH_PACKAGE ?? join(home, 'dsh'),
  });
  if (customState) writeJsonAtomic(join(home, 'profiles/jarvis/cordis.patch.yml'), [
    { insert: [{ id: 'jarvis', name: 'dsh-superagent/jarvis', config: { stateDir: dataDir } }] },
  ]);
  for (const dir of [baseline, snapshotPath]) writeJsonAtomic(join(dir, 'package.json'), { name: 'dsh-superagent' });
  atomicSwitchReleaseLink(home, baseline);
  const fromReleaseId = detectRunningRelease(home).releaseId;
  const manifest = {
    releaseId: targetReleaseId, commit: 'a'.repeat(40), branch: 'feature', snapshotPath,
    integritySha256: computeSnapshotIntegrity(snapshotPath), stagedAt: new Date().toISOString(),
  };
  for (const suffix of ['', '-meta']) writeJsonAtomic(join(paths.releasesDir, targetReleaseId + suffix, 'release-manifest.json'), manifest);
  registerStagedRelease(home, manifest);
  function data(value) {
    const db = new DatabaseSync(join(dataDir, 'user.sqlite'));
    try {
      if (value) {
        db.exec('CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, text TEXT)');
        db.prepare('INSERT OR REPLACE INTO messages VALUES(1, ?)').run(value);
      }
      return db.prepare('SELECT text FROM messages WHERE id=1').get().text;
    } finally { db.close(); }
  }
  data('original');
  const calls = [], signals = [], live = new Set([56780]);
  const getTx = () => readJson(paths.transactionFile);
  const state = () => readSelfUpdateState(home);
  const queue = (mode = 'immediate', confirmBusy) => createTransaction(home, {
    action: 'apply', fromReleaseId, targetReleaseId, mode, confirmBusy,
  });
  const rollback = (restoreBackup = false) => createTransaction(home, {
    action: 'rollback', fromReleaseId: targetReleaseId, targetReleaseId: fromReleaseId, restoreBackup, mode: 'immediate',
  });
  const links = expected => {
    assert.equal(realpathSync(paths.currentLink), expected);
    assert.equal(realpathSync(profile), expected);
  };
  let pid = 56780;
  const runtime = () => ({ pid, localShutdown: 1, startedAt: new Date(Date.now() - 1000).toISOString() });
  writeJsonAtomic(runtimeFile, runtime());
  const deps = {
    nodePath: process.execPath, pollMs: 2, candidateGraceMs: 0, verifyTimeoutMs: 500, minSoakMs: 0,
    writerGraceMs: 20, writerPollMs: 2, childGraceMs: 15, lockStaleMs: 20,
    inspectState: async () => ({ status: 'running', ...readJson(runtimeFile) }),
    readPsCommand: () => '',
    readPsStartedAt: () => '2026-01-01T00:00:00.000Z',
    killPid: () => assert.fail('No child process signal expected'),
    isPidAlive: id => live.has(id),
    probePort: async () => false,
    stopService: async (dir, opts) => {
      assert.equal(dir, home);
      assert.deepEqual(opts, { graceMs: 30_000, restarting: true });
      assert.equal(getTx().phase, 'stopping');
      calls.push('stop');
      live.delete(pid);
      rmSync(runtimeFile);
      return { status: 'stopped', pid };
    },
    startService: async (dir, opts) => {
      assert.equal(dir, home);
      assert.ok(['starting', 'rolling_back'].includes(getTx().phase) ||
        (getTx().phase === 'failed' && readJson(paths.stateFile).recovery?.txId === getTx().id));
      assert.equal(opts.nodePath, process.execPath);
      assert.equal(readJson(join(home, 'launcher.lock')).lockId, opts.launcherLockId);
      const release = detectRunningRelease(home);
      links(release.snapshotPath);
      calls.push('start-' + release.releaseId);
      const child = {
        pid: ++pid,
        kill(signal) {
          signals.push([this.pid, signal]);
          if (signal === 'SIGKILL' || !this.ignoreTerm) live.delete(this.pid);
        },
      };
      live.add(pid);
      opts.onSpawn(child);
      writeJsonAtomic(runtimeFile, runtime());
      return { status: 'started', pid };
    },
    fetchImpl: async (url, { redirect }) => {
      assert.equal(redirect, 'error');
      const installed = detectRunningRelease(home);
      if (url === 'http://127.0.0.1:41257/jarvis/') {
        return new Response('<html></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      assert.equal(url, 'http://127.0.0.1:41257/jarvis/api/health');
      return Response.json({ ...readJson(runtimeFile), ready: true, app: 'jarvis', runtime: 'dsh',
        ...(!installed.isLegacyBaseline && { releaseId: installed.releaseId }) });
    },
  };
  const run = async (tx, overrides = {}) => {
    const result = await runUpdateTransaction(home, tx.id, { ...deps, ...overrides });
    assert.equal(existsSync(paths.lockFile), false);
    assert.equal(existsSync(join(home, 'launcher.lock')), false);
    assert.equal(existsSync(paths.drainProbeFile), false);
    assert.equal(getTx().phase, result.phase);
    return result;
  };
  return { home, stateDir, paths, baseline, fromReleaseId, targetReleaseId, snapshotPath, runtimeFile,
    getTx, state, data, queue, rollback, links, calls, signals, live, deps, run };
}

function addOldChoices(f, ...otherChoices) {
  const state = readJson(f.paths.stateFile);
  state.staged.push({ releaseId: 'obsolete', stagedFromReleaseId: 'past' }, ...otherChoices);
  writeJsonAtomic(f.paths.stateFile, state);
}

test('completed apply and manual rollback retire all choices, even those prepared on the restored baseline', async t => {
  const f = fixture(t);
  const original = { releaseId: 'prepared-before-switch', stagedFromReleaseId: f.fromReleaseId };
  addOldChoices(f, original);
  assert.equal((await f.run(f.queue())).phase, 'completed');
  assert.deepEqual(readJson(f.paths.stateFile).staged, []);
  addOldChoices(f, original);
  assert.equal((await f.run(f.rollback())).phase, 'completed');
  assert.deepEqual(readJson(f.paths.stateFile).staged, []);
  assert.equal(readSelfUpdateSummary(f.home).pendingCount, 0);
  f.links(f.baseline);
});

test('apply waits for a fresh zero and confirmed root recovery, verifies both links and commits a restorable backup', async t => {
  const f = fixture(t);
  writeJsonAtomic(join(f.stateDir, 'root-runtime-intent.json'), { desiredRunning: true, confirmed: true });
  const processes = join(f.stateDir, 'processes.json');
  const root = { instanceId: 'root', phase: 'running' };
  writeJsonAtomic(processes, { hostPid: 56780, instances: [root] });
  const tx = f.queue('drain');
  writeDrainProbe(f.home, { blockingCount: 0 });
  utimesSync(f.paths.drainProbeFile, 1, 1);
  const waited = [];
  const samples = [
    { updatedAt: new Date(0).toISOString() }, { startedAt: 'an earlier owner' }, { pid: 42 }, { txId: 'another-update' },
    { pid: 56780, startedAt: readJson(f.runtimeFile).startedAt, updatedAt: new Date().toISOString() },
  ];
  const result = await f.run(tx, {
    delay: async () => {
      const phase = f.getTx().phase;
      waited.push(phase);
      if (phase === 'draining') {
        assert.deepEqual(f.calls, []);
        assert.ok(samples.length);
        writeDrainProbe(f.home, { blockingCount: 0, txId: tx.id, ...samples.shift() });
      } else {
        assert.equal(phase, 'verifying');
        const state = waited.length <= 7 ? 'starting' : 'ready';
        writeJsonAtomic(processes, { hostPid: 56781, instances: [{ ...root, startup: { state } }] });
      }
    },
  });
  assert.equal(result.phase, 'completed');
  assert.deepEqual(waited, [...Array(5).fill('draining'), ...Array(5).fill('verifying')]);
  assert.deepEqual(f.calls, ['stop', 'start-' + f.targetReleaseId]);
  f.links(f.snapshotPath);
  const state = f.state();
  assert.equal(state.current.releaseId, f.targetReleaseId);
  assert.equal(state.previous.releaseId, f.fromReleaseId);
  assert.equal(state.previous.backupId, result.backupId);
  assert.equal(verifyPrecisionBackup(f.home, result.backupId).fromReleaseId, f.fromReleaseId);
  assert.deepEqual(state.staged, []);
  assert.equal(state.history.at(-1).releaseId, f.targetReleaseId);
  assert.equal(state.lastResult.status, 'completed');
  assert.equal(state.lastResult.activeReleaseId, f.targetReleaseId);
});

test('a real detached CLI worker owns the lock while draining and cancels without touching the service', { timeout: 15_000 }, async t => {
  const f = fixture(t);
  writeJsonAtomic(f.runtimeFile, { pid: process.pid });
  const tx = f.queue('drain');
  writeDrainProbe(f.home, { blockingCount: 1 });
  const worker = spawnUpdateWorker(f.home, tx.id);
  assert.equal(f.getTx().workerPid, worker.pid);
  async function until(check) {
    for (let i = 0; i < 250; i++) {
      if (check()) return;
      await delay(20);
    }
    assert.fail(readFileSync(f.paths.workerLogFile, 'utf8') || 'The worker failed to settle');
  }
  try {
    await until(() => f.getTx().phase === 'draining');
    assert.equal(readJson(f.paths.lockFile).pid, worker.pid);
    assert.throws(() => acquireUpdateLock(f.home), { status: 409 });
    cancelTransaction(f.home, tx.id);
    await until(() => !existsSync(f.paths.lockFile) && readFileSync(f.paths.workerLogFile, 'utf8').includes('cancelled'));
  } finally {
    if (f.getTx().phase === 'draining') cancelTransaction(f.home, tx.id);
  }
  f.links(f.baseline);
  assert.equal(readJson(f.runtimeFile).pid, process.pid);
  assert.equal(f.state().lastResult.status, 'cancelled');
});

test('drain can switch to immediate, and cancellation is refused once stopping', async t => {
  const f = fixture(t), tx = f.queue('drain', false);
  writeDrainProbe(f.home, { blockingCount: 4 });
  const result = await f.run(tx, {
    delay: async () => {
      if (f.getTx().phase === 'draining') updateTransactionMode(f.home, tx.id, 'immediate');
    },
    stopService: async (...args) => {
      assert.throws(() => cancelTransaction(f.home, tx.id), { status: 409 });
      assert.throws(() => updateTransactionMode(f.home, tx.id, 'immediate'), { status: 409 });
      return f.deps.stopService(...args);
    },
  });
  assert.equal(result.mode, 'immediate');
  assert.equal(result.confirmBusy, true);
  assert.equal(result.phase, 'completed');
});

test('a dead service cannot keep the worker waiting on an obsolete nonzero probe', async t => {
  const f = fixture(t), tx = f.queue('drain');
  f.live.clear();
  writeDrainProbe(f.home, { blockingCount: 7 });
  writeJsonAtomic(f.paths.lockFile, { pid: 99999999 });
  assert.equal((await f.run(tx)).phase, 'completed');
});

test('a five second old idle sample cannot authorize shutdown while its owner remains alive', async t => {
  const f = fixture(t);
  const owner = { ...readJson(f.runtimeFile), startedAt: new Date(Date.now() - 60_000).toISOString() };
  writeJsonAtomic(f.runtimeFile, owner);
  const tx = f.queue('drain');
  writeDrainProbe(f.home, { ...owner, txId: tx.id, blockingCount: 0, updatedAt: new Date(Date.now() - 5000).toISOString() });
  const result = await f.run(tx, {
    delay: async () => {
      assert.equal(f.getTx().phase, 'draining');
      cancelTransaction(f.home, tx.id);
    },
  });
  assert.equal(result.phase, 'cancelled');
  assert.deepEqual(f.calls, []);
});

for (const reason of ['busy', 'expired', 'cancelled', 'immediate']) {
  test('drain rechecks before stopping when the idle probe changes during hashing: ' + reason, async t => {
    const f = fixture(t), tx = f.queue('drain');
    const idle = () => writeDrainProbe(f.home, { blockingCount: 0, txId: tx.id, updatedAt: new Date().toISOString() });
    idle();
    let invalidated = false, waits = 0;
    // Interrupt the actual file hash deterministically, without replacing the
    // digest check or relying on the machine being slow enough to trigger it.
    const open = fs.openSync;
    const hook = t.mock.method(fs, 'openSync', (file, ...args) => {
      if (!invalidated && file === join(f.snapshotPath, 'package.json') && f.getTx().phase === 'draining') {
        invalidated = true;
        if (reason === 'expired') utimesSync(f.paths.drainProbeFile, 1, 1);
        else writeDrainProbe(f.home, { txId: tx.id, blockingCount: 1 });
      }
      return open(file, ...args);
    });
    syncBuiltinESMExports();
    let result;
    try {
      result = await f.run(tx, {
        delay: async () => {
          if (f.getTx().phase !== 'draining') return;
          assert.equal(++waits, 1);
          assert.equal(invalidated, true);
          assert.equal(existsSync(join(f.home, 'launcher.lock')), false);
          assert.deepEqual(f.calls, []);
          if (reason === 'cancelled') cancelTransaction(f.home, tx.id);
          else if (reason === 'immediate') updateTransactionMode(f.home, tx.id, 'immediate');
          else idle();
        },
      });
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(waits, 1);
    assert.equal(result.phase, reason === 'cancelled' ? 'cancelled' : 'completed', result.error);
    assert.deepEqual(f.calls, reason === 'cancelled' ? [] : ['stop', 'start-' + f.targetReleaseId]);
  });
}

test('snapshot changes while draining fail before stop, even when switching to immediate', async t => {
  const f = fixture(t), tx = f.queue('drain');
  writeDrainProbe(f.home, { blockingCount: 1 });
  const result = await f.run(tx, {
    delay: async () => {
      writeFileSync(join(f.snapshotPath, 'unverified'), 'changed');
      updateTransactionMode(f.home, tx.id, 'immediate');
    },
  });
  assert.equal(result.phase, 'failed');
  assert.equal(f.state().lastResult.failedPhase, 'draining');
  assert.match(f.state().lastResult.error, /校验/);
  assert.deepEqual(f.calls, []);
  f.links(f.baseline);
});

test('an immediate update without confirmation refuses work that began during the final owner check', async t => {
  const f = fixture(t), tx = f.queue('immediate', false);
  assert.equal(f.getTx().confirmBusy, false);
  const probe = count => writeDrainProbe(f.home, { txId: tx.id, pid: 56780, blockingCount: count });
  probe(0);
  f.live.add(1234);
  writeJsonAtomic(join(f.stateDir, 'processes.json'), { instances: [{ instanceId: 'root', pid: 1234 }] });
  let changed = false;
  const result = await f.run(tx, {
    readPsStartedAt: pid => {
      assert.equal(pid, 1234);
      changed = true;
      probe(1);
      return f.deps.readPsStartedAt(pid);
    },
  });
  assert.equal(changed, true);
  assert.equal(result.phase, 'cancelled');
  assert.equal(f.state().lastResult.code, 'SELF_UPDATE_BUSY_CHANGED');
  assert.equal(f.state().lastResult.needsRecovery, false);
  assert.equal(readSelfUpdateSummary(f.home).needsRecovery, false);
  assert.equal(f.state().staged[0].releaseId, f.targetReleaseId);
  assert.deepEqual(f.calls, []);
  assert.deepEqual([...f.live], [56780, 1234]);
  f.links(f.baseline);
});

for (const reason of ['missing', 'stale', 'blocking', 'malformed', 'wrong transaction', 'owner exited', 'no owner']) {
  test('unconfirmed immediate update requires a fresh idle sample: ' + reason, async t => {
    const f = fixture(t), tx = f.queue('immediate', false);
    if (reason === 'owner exited') f.live.clear();
    if (reason === 'no owner') rmSync(f.runtimeFile);
    if (reason === 'malformed') writeFileSync(f.paths.drainProbeFile, '{bad json');
    if (reason === 'stale') writeDrainProbe(f.home, { blockingCount: 0, updatedAt: new Date(Date.now() - 5000).toISOString() });
    if (reason === 'blocking') writeDrainProbe(f.home, { blockingCount: 0, hasBlockingWork: true });
    if (reason === 'wrong transaction') writeDrainProbe(f.home, { blockingCount: 0, txId: 'another' });
    const result = await f.run(tx);
    assert.equal(result.phase, 'cancelled');
    assert.equal(result.result.code, 'SELF_UPDATE_BUSY_CHANGED');
    assert.equal(result.result.needsRecovery, false);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.signals, []);
    f.links(f.baseline);
  });
}

for (const confirmBusy of [false, true, undefined]) {
  test('immediate update proceeds with a fresh idle sample or approval: ' + confirmBusy, async t => {
    const f = fixture(t), tx = f.queue('immediate', confirmBusy);
    assert.equal(tx.confirmBusy, confirmBusy ?? true);
    writeDrainProbe(f.home, { txId: tx.id, pid: 56780, blockingCount: tx.confirmBusy ? 1 : 0 });
    assert.equal((await f.run(tx)).phase, 'completed');
    f.links(f.snapshotPath);
  });
}

test('stop timeout preserves the old owner, files, and staged release and never escalates', async t => {
  const f = fixture(t);
  addOldChoices(f);
  const result = await f.run(f.queue(), { stopService: async () => { throw new Error('stop timeout'); } });
  assert.equal(result.phase, 'failed');
  assert.equal(f.state().lastResult.error, 'stop timeout');
  assert.equal(f.state().lastResult.failedPhase, 'stopping');
  assert.equal(f.state().lastResult.needsRecovery, false);
  assert.equal(f.state().staged.length, 1);
  assert.deepEqual(readJson(f.paths.stateFile).staged.map(item => item.releaseId), [f.targetReleaseId]);
  assert.equal(f.live.has(readJson(f.runtimeFile).pid), true);
  assert.equal(result.backupId, undefined);
  assert.deepEqual(f.signals, []);
  assert.deepEqual(f.calls, []);
  f.links(f.baseline);
});

for (const status of ['stopping', 'stopped', 'conflict', 'unknown', 'different owner']) {
  test('a stop error requires recovery when the old owner is ' + status, async t => {
    const f = fixture(t);
    let inspected = false;
    const result = await f.run(f.queue(), {
      stopService: async () => { throw new Error('stop timeout'); },
      inspectState: async home => {
        assert.equal(home, f.home);
        inspected = true;
        if (status === 'unknown') throw new Error('unavailable');
        return status === 'different owner' ? { status: 'running', pid: 98765 } : { status };
      },
    });
    assert.equal(result.phase, 'failed');
    assert.equal(inspected, true);
    assert.equal(f.state().lastResult.needsRecovery, true);
    assert.equal(readSelfUpdateSummary(f.home).needsRecovery, true);
    assert.equal(f.state().lastResult.failedPhase, 'stopping');
    assert.equal(f.state().lastResult.activeReleaseId, null);
    assert.match(result.error, /stop timeout.*请检查服务状态/);
    assert.throws(() => f.queue(), { status: 409 });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.signals, []);
    f.links(f.baseline);
  });
}

test('verification defaults to ten seconds from the first healthy observation and at least three samples', async t => {
  const f = fixture(t);
  const release = detectRunningRelease(f.home);
  for (const [pollMs, count] of [[1000, 11], [5500, 3]]) {
    let time = 0, healthy = 0;
    await verifyService(f.home, release, { pid: 56780 }, false, {
      pollMs, now: () => time, delay: async ms => { time += ms; }, isPidAlive: f.deps.isPidAlive,
      fetchImpl: async (...args) => {
        if (time < pollMs) return new Response(null, { status: 503 });
        if (args[0].endsWith('/api/health')) healthy++;
        return f.deps.fetchImpl(...args);
      },
    });
    assert.ok(time - pollMs >= 10_000);
    assert.equal(healthy, count);
  }
});

test('verification retains the original startup identity even if shutdown metadata disappears', async t => {
  const f = fixture(t), pid = 56780;
  const release = { releaseId: f.fromReleaseId, isLegacyBaseline: true };
  for (const status of [200, 503]) {
    for (const initial of [{ startedAt: 't', localShutdown: 1 }, { startedAt: 't' }, { localShutdown: 1 }]) {
      writeJsonAtomic(f.runtimeFile, { pid, ...initial });
      await assert.rejects(verifyService(f.home, release, { pid }, false, {
        ...f.deps, fetchImpl: () => {
          writeJsonAtomic(f.runtimeFile, { pid, startedAt: initial.startedAt });
          return Response.json({ pid, ready: status === 200, verificationState: status === 200 ? 'ready' : 'failed' }, { status });
        },
      }), /无法确认正在运行的服务身份/);
    }
  }
  writeJsonAtomic(f.runtimeFile, { pid });
  await verifyService(f.home, release, { pid }, false, f.deps);
  rmSync(f.runtimeFile);
  let samples = 0;
  await assert.rejects(verifyService(f.home, release, { pid }, false, {
    ...f.deps, fetchImpl: async (url, opts) => {
      if (url.endsWith('health')) writeJsonAtomic(f.runtimeFile, { pid, ...(!samples++ && { startedAt: 'first' }) });
      return f.deps.fetchImpl(url, opts);
    },
  }), /无法确认正在运行的服务身份/);
  assert.equal(samples, 2);
});

test('verification without a release callback fails immediately on either service recovery signal', async t => {
  const f = fixture(t), release = detectRunningRelease(f.home);
  for (const health of [{ verificationState: 'failed' }, { verificationState: 'ready', needsRecovery: true }]) {
    let requests = 0;
    await assert.rejects(verifyService(f.home, release, { pid: 56780 }, false, {
      ...f.deps,
      fetchImpl: async () => {
        requests++;
        return Response.json({ ...readJson(f.runtimeFile), ready: true, ...health }, { status: health.needsRecovery ? 200 : 503 });
      },
    }), /未能恢复正常运行/);
    assert.equal(requests, 1);
  }
});

test('the worker commits only after the full soak and the candidate confirms writable services are ready', async t => {
  const f = fixture(t);
  let time = 0, samples = 0;
  const releasePolls = [];
  const result = await f.run(f.queue(), {
    now: () => time, pollMs: 10, minSoakMs: 50, delay: async ms => { time += ms; },
    startService: async (...args) => {
      assert.equal(f.getTx().phase, 'starting');
      return f.deps.startService(...args);
    },
    fetchImpl: async (...args) => {
      assert.equal(f.state().lastResult, null);
      assert.equal(readJson(f.paths.stateFile).currentReleaseId, f.fromReleaseId);
      assert.equal(f.state().history.length, 0);
      const response = await f.deps.fetchImpl(...args);
      if (!args[0].endsWith('/api/health')) return response;
      const phase = f.getTx().phase;
      let verificationState;
      if (phase === 'verifying') {
        samples++;
        verificationState = 'verifying';
      } else {
        assert.equal(phase, 'releasing');
        assert.equal(readSelfUpdateSummary(f.home).activePhase, 'releasing');
        verificationState = ['verifying', 'releasing', 'ready'][releasePolls.length];
        releasePolls.push(time);
      }
      return Response.json({ ...await response.json(), verificationState });
    },
  });
  assert.equal(result.phase, 'completed');
  assert.equal(samples, 6);
  assert.deepEqual(releasePolls, [50, 60, 70]);
  assert.equal(time, 70);
  assert.equal(f.state().lastResult.status, 'completed');
  assert.equal(f.state().history.length, 1);
});

for (const failure of ['failed', 'needs recovery', 'timeout', 'unknown state', 'not ready', 'root stopped', 'root held', 'wrong owner']) {
  test('release ' + failure + ' rolls back without publishing a completed result', async t => {
    const f = fixture(t);
    let time = 0, polls = 0;
    const root = failure.startsWith('root');
    if (root) writeJsonAtomic(join(f.stateDir, 'root-runtime-intent.json'), { desiredRunning: true, confirmed: true });
    const result = await f.run(f.queue(), {
      now: () => time, pollMs: 10, delay: async ms => { time += ms; }, releaseTimeoutMs: 30,
      fetchImpl: async (url, opts) => {
        const response = await f.deps.fetchImpl(url, opts);
        if (!url.endsWith('/api/health')) return response;
        const phase = f.getTx().phase;
        const health = await response.json();
        if (root) writeJsonAtomic(join(f.stateDir, 'processes.json'), {
          hostPid: health.pid, instances: [{ instanceId: 'root',
            phase: phase === 'releasing' && failure === 'root stopped' ? 'stopped' : 'running',
            executionHeld: phase === 'verifying' || (phase === 'releasing' && failure === 'root held'),
          }],
        });
        if (phase !== 'releasing') return Response.json(health);
        polls++;
        if (polls === 1) f.data('candidate opened writable storage');
        if (failure === 'failed') {
          return Response.json({ ...health, verificationState: 'failed', ready: false }, { status: 503 });
        }
        if (failure === 'needs recovery') return Response.json({ ...health, verificationState: 'ready', needsRecovery: true });
        if (failure === 'timeout') return Response.json({ ...health, verificationState: 'releasing' });
        if (failure === 'unknown state') return Response.json({ ...health, verificationState: 'unknown' });
        if (failure === 'not ready') return Response.json({ ...health, verificationState: 'ready', ready: false });
        if (failure === 'wrong owner') return Response.json({ ...health, verificationState: 'ready', pid: 56789 });
        return Response.json({ ...health, verificationState: 'ready' });
      },
    });
    const immediateFailure = ['failed', 'needs recovery', 'wrong owner'].includes(failure);
    assert.equal(polls, immediateFailure ? 1 : 3);
    assert.equal(result.phase, 'rolled_back', result.error);
    const { history, current, lastResult } = f.state();
    assert.deepEqual(history, []);
    assert.equal(current.releaseId, f.fromReleaseId);
    assert.equal(lastResult.failedPhase, 'releasing');
    assert.equal(lastResult.status, 'rolled_back');
    assert.equal(f.data(), 'original');
    assert.deepEqual(f.signals, [[56781, 'SIGTERM']]);
    f.links(f.baseline);
  });
}

for (const failure of ['crash', 'health drop', 'missing pid', 'bad HTML', 'wrong MIME', 'root drop']) {
  test('mid-soak ' + failure + ' triggers rollback even after three good samples', async t => {
    const f = fixture(t, { customState: failure === 'root drop' });
    if (failure === 'root drop') writeJsonAtomic(join(f.stateDir, 'root-runtime-intent.json'), { desiredRunning: true, confirmed: true });
    let time = 0, healthy = 0;
    const result = await f.run(f.queue(), {
      now: () => time, pollMs: 10, minSoakMs: 60,
      delay: async ms => {
        time += ms;
        if (failure === 'crash' && time === 30) f.live.delete(56781);
      },
      fetchImpl: async (url, opts) => {
        const candidate = f.getTx().phase === 'verifying';
        const drop = candidate && time >= 30;
        if (failure === 'root drop') writeJsonAtomic(join(f.stateDir, 'processes.json'), {
          hostPid: candidate ? 56781 : 56782,
          instances: [{ instanceId: 'root', phase: drop ? 'stopped' : 'running' }],
        });
        if (candidate && !drop && url.endsWith('/api/health')) healthy++;
        if (drop && failure === 'health drop') return new Response(null, { status: 503 });
        if (drop && failure === 'missing pid') {
          return Response.json({ ready: true, releaseId: f.targetReleaseId, startedAt: readJson(f.runtimeFile).startedAt });
        }
        if (drop && url.endsWith('/jarvis/')) {
          if (failure === 'bad HTML') return new Response('not a page', { headers: { 'content-type': 'text/html' } });
          if (failure === 'wrong MIME') return new Response('<html></html>');
        }
        return f.deps.fetchImpl(url, opts);
      },
    });
    assert.equal(result.phase, 'rolled_back');
    assert.equal(healthy, 3);
    assert.equal(f.state().lastResult.failedPhase, 'verifying');
    assert.equal(time, 90);
    assert.equal(f.state().lastResult.activeReleaseId, f.fromReleaseId);
    f.links(f.baseline);
  });
}

test('backup failure restarts the stopped version without attempting a data restore', async t => {
  const f = fixture(t);
  const result = await f.run(f.queue(), {
    createPrecisionBackup: () => { throw new Error('backup failed'); },
    restorePrecisionBackup: () => assert.fail('No backup was created'),
  });
  assert.equal(result.phase, 'failed');
  assert.equal(result.backupId, undefined);
  assert.equal(f.state().lastResult.failedPhase, 'backing_up');
  assert.deepEqual(f.calls, ['stop', 'start-' + f.fromReleaseId]);
  assert.equal(f.state().lastResult.error, 'backup failed');
  assert.equal(f.state().lastResult.activeReleaseId, f.fromReleaseId);
  f.links(f.baseline);
});

for (const action of ['apply', 'rollback']) {
  test(action + ' checks the new backup database before publishing its ID or switching either link', async t => {
    const f = fixture(t);
    if (action === 'rollback') {
      await f.run(f.queue());
      f.data('latest');
      f.calls.length = 0;
    }
    const tx = action === 'apply' ? f.queue() : f.rollback(true);
    const live = join(f.home, 'jarvis-state/user.sqlite');
    const original = readFileSync(live);
    const damaged = Buffer.from(original);
    // Damage a b-tree page before copying so the manifest and its hashes
    // are valid, but the backup cannot pass SQLite's structural check.
    const pageSize = damaged.readUInt16BE(16);
    assert.ok(pageSize > 1 && pageSize < damaged.length);
    damaged[pageSize] = 0xff;
    const result = await f.run(tx, {
      createPrecisionBackup: (...args) => {
        writeFileSync(live, damaged);
        try { return createPrecisionBackup(...args); }
        finally { writeFileSync(live, original); }
      },
      atomicSwitchReleaseLink: () => assert.fail('Unverified backup allowed a link switch'),
      restorePrecisionBackup: () => assert.fail('Unverified backup allowed a restore'),
    });
    assert.equal(result.phase, 'failed');
    assert.match(result.error, /数据库检查失败.*user\.sqlite/);
    assert.equal(result.result.failedPhase, 'backing_up');
    assert.equal(result.switchAttempted, false);
    assert.ok(!Object.hasOwn(f.getTx(), 'backupId'));
    assert.deepEqual(f.calls, ['stop', 'start-' + tx.fromReleaseId]);
    assert.equal(f.state().lastResult.activeReleaseId, tx.fromReleaseId);
    f.links(tx.fromRelease.snapshotPath);
    assert.deepEqual(readFileSync(live), original);
  });
}

test('a failed backup followed by failed release of the original needs no missing backup during recovery', async t => {
  const f = fixture(t);
  await f.run(f.queue());
  f.data('new messages');
  const result = await f.run(f.rollback(true), {
    createPrecisionBackup: () => { throw new Error('disk full'); },
    fetchImpl: async (url, opts) => {
      const response = await f.deps.fetchImpl(url, opts);
      if (!url.endsWith('/api/health')) return response;
      const verificationState = f.getTx().phase === 'releasing' ? 'failed' : 'verifying';
      return Response.json({ ...await response.json(), verificationState });
    },
  });
  assert.equal(result.phase, 'failed');
  assert.equal(result.interruptedPhase, 'releasing');
  assert.equal(result.result.failedPhase, 'backing_up');
  assert.equal(result.result.needsRecovery, true);
  assert.equal(result.switchAttempted, false);
  assert.equal(result.backupId, undefined);
  f.live.clear();
  rmSync(f.runtimeFile);
  const recovered = await recoverInterruptedUpdate(f.home, { ...f.deps, inspectState: async () => ({ status: 'stopped' }) });
  assert.equal(recovered.status, 'recovered');
  assert.equal(recovered.activeReleaseId, f.targetReleaseId);
  assert.equal(f.data(), 'new messages');
  f.links(f.snapshotPath);
});

for (const corrupt of [false, true]) {
  test('backup and restart both fail, recovery verifies the untouched original SQLite data' + (corrupt ? ' and rejects corruption' : ''), async t => {
    const f = fixture(t);
    const result = await f.run(f.queue(), {
      createPrecisionBackup: () => {
        assert.equal(f.getTx().phase, 'backing_up');
        assert.ok(!Object.hasOwn(f.getTx(), 'backupId'));
        throw new Error('disk full');
      },
      startService: async () => { throw new Error('old service failed'); },
      restorePrecisionBackup: () => assert.fail('No backup was created'),
    });
    assert.equal(result.phase, 'failed');
    assert.match(result.error, /disk full.*old service failed/);
    assert.equal(result.switchAttempted, false);
    assert.ok(!Object.hasOwn(f.getTx(), 'backupId'));
    assert.ok(!f.getTx().candidateStartAttempted);
    assert.equal(f.state().needsRecovery, true);
    f.links(f.baseline);
    if (corrupt) writeFileSync(join(f.home, 'jarvis-state/user.sqlite'), 'corrupt database');
    const recovery = recoverInterruptedUpdate(f.home, { ...f.deps, inspectState: async () => ({ status: 'stopped' }) });
    if (corrupt) {
      await assert.rejects(recovery, /数据库|SQLite/);
      assert.equal(f.state().needsRecovery, true);
      assert.deepEqual(f.calls, ['stop']);
    } else {
      const restored = await recovery;
      assert.equal(restored.status, 'recovered');
      assert.equal(restored.activeReleaseId, f.fromReleaseId);
      assert.equal(f.state().needsRecovery, false);
      assert.equal(f.data(), 'original');
      assert.deepEqual(f.calls, ['stop', 'start-' + f.fromReleaseId]);
    }
    f.links(f.baseline);
  });
}

test('backup waits for the captured management PID and the directory lock even when shutdown drops the row', async t => {
  const f = fixture(t, { customState: true });
  const file = join(f.stateDir, 'processes.json');
  writeJsonAtomic(file, { instances: [{ instanceId: 'root', managementPid: 76544 }] });
  f.live.add(76544);
  mkdirSync(f.stateDir + '.lock');
  const order = [];
  const result = await f.run(f.queue(), {
    writerGraceMs: 1000,
    stopService: async (...args) => {
      rmSync(file);
      return f.deps.stopService(...args);
    },
    delay: async () => {
      if (f.getTx().phase !== 'stopping') return;
      if (!order.length) {
        rmSync(f.stateDir + '.lock', { recursive: true });
        order.push('unlocked');
      } else {
        f.live.delete(76544);
        order.push('writer exited');
      }
    },
    createPrecisionBackup: (...args) => {
      order.push('backup');
      return createPrecisionBackup(...args);
    },
  });
  assert.equal(result.phase, 'completed');
  assert.deepEqual(order, ['unlocked', 'writer exited', 'backup']);
});

for (const busy of ['writer', 'lock']) {
  test('an old ' + busy + ' that survives stop blocks backup and service restart', async t => {
    const f = fixture(t);
    if (busy === 'writer') {
      writeJsonAtomic(join(f.stateDir, 'processes.json'), { instances: [{ instanceId: 'root', pid: 76544 }] });
      f.live.add(76544);
    } else mkdirSync(f.stateDir + '.lock');
    let copied = false;
    const result = await f.run(f.queue(), {
      createPrecisionBackup: () => { copied = true; },
    });
    assert.equal(result.phase, 'failed');
    assert.equal(f.state().lastResult.needsRecovery, true);
    assert.equal(copied, false);
    assert.deepEqual(f.calls, ['stop']);
    f.links(f.baseline);
  });
}

for (const kind of ['verified', 'unverified', 'resistant', 'changed owner', 'reused PID', 'reused after TERM', 'lingering lock']) {
  test('automatic restore checks candidate writers after shutdown (' + kind + ')', async t => {
    const f = fixture(t, { customState: true });
    const child = 76544, sent = [];
    const lock = f.stateDir + '.lock';
    let restored = false;
    const result = await f.run(f.queue(), {
      startService: async (home, opts) => {
        if (f.getTx().phase === 'rolling_back') return f.deps.startService(home, opts);
        await f.deps.startService(home, { ...opts, onSpawn(host) {
          const kill = host.kill.bind(host);
          host.kill = signal => {
            // A final snapshot can drop an exiting writer before SQLite closes.
            assert.ok(f.getTx().trackedPids.some(entry => entry.pid === child && entry.role === 'child' && entry.instanceId === 'root'));
            if (kind === 'verified') writeJsonAtomic(join(f.stateDir, 'processes.json'), { instances: [] });
            kill(signal);
          };
          opts.onSpawn(host);
        } });
        f.data('unfinished migration');
        f.live.add(child);
        writeJsonAtomic(join(f.stateDir, 'processes.json'), {
          hostPid: 56781, instances: [{ instanceId: 'root', pid: child, startedAt: f.deps.readPsStartedAt(child) }],
        });
        mkdirSync(lock);
        writeFileSync(join(f.home, 'launch.json'), '{broken');
        throw new Error('failed after spawning writer');
      },
      readPsCommand: pid => {
        assert.equal(pid, child);
        const outside = kind === 'unverified' || (kind === 'changed owner' && sent.length);
        return process.execPath + ' ' + join(outside ? '/unrelated' : f.snapshotPath, 'jarvis/process-runtime/child.mjs');
      },
      readPsStartedAt: pid => pid === child && (kind === 'reused PID' || (kind === 'reused after TERM' && sent.length))
        ? '2026-01-01T00:01:00.000Z' : f.deps.readPsStartedAt(pid),
      killPid: (pid, signal) => {
        sent.push([pid, signal]);
        if (signal === 'SIGKILL' && kind !== 'resistant') {
          f.live.delete(pid);
          if (kind !== 'lingering lock') rmSync(lock, { recursive: true });
        }
      },
      restorePrecisionBackup: (...args) => {
        restored = true;
        assert.equal(f.live.has(child), false);
        assert.equal(existsSync(lock), false);
        return restorePrecisionBackup(...args);
      },
    });
    const recovered = kind === 'verified';
    assert.equal(result.phase, recovered ? 'rolled_back' : 'failed', result.error);
    assert.equal(restored, recovered);
    assert.equal(f.data(), recovered ? 'original' : 'unfinished migration');
    assert.equal(!!readJson(f.paths.stateFile).lastResult.needsRecovery, !recovered);
    const expected = [[child, 'SIGTERM'], [child, 'SIGKILL']];
    if (kind === 'unverified' || kind === 'reused PID') assert.deepEqual(sent, []);
    else if (kind === 'changed owner' || kind === 'reused after TERM') assert.deepEqual(sent, expected.slice(0, 1));
    else assert.deepEqual(sent, expected);
    if (recovered) f.links(f.baseline);
  });
}

test('manual restore refuses a different data directory before shutting down the current version', async t => {
  const f = fixture(t, { customState: true });
  await f.run(f.queue());
  writeJsonAtomic(join(f.home, 'profiles/jarvis/cordis.patch.yml'), [
    { insert: [{ id: 'jarvis', name: 'dsh-superagent/jarvis', config: { stateDir: join(f.home, 'other-state') } }] },
  ]);
  const result = await f.run(f.rollback(true));
  assert.equal(result.phase, 'failed');
  assert.match(result.error, /数据目录/);
  assert.deepEqual(f.calls, ['stop', 'start-' + f.targetReleaseId]);
  f.links(f.snapshotPath);
});

test('manual rollback checks again for a new writer immediately before restoring data', async t => {
  const f = fixture(t);
  await f.run(f.queue());
  f.data('newer');
  let restored = false;
  const result = await f.run(f.rollback(true), {
    atomicSwitchReleaseLink: (...args) => {
      atomicSwitchReleaseLink(...args);
      f.live.add(76544);
      writeJsonAtomic(join(f.stateDir, 'processes.json'), { instances: [{ instanceId: 'root', pid: 76544 }] });
    },
    restorePrecisionBackup: () => { restored = true; },
  });
  assert.equal(result.phase, 'failed');
  assert.equal(f.state().lastResult.needsRecovery, true);
  assert.equal(restored, false);
  assert.equal(f.data(), 'newer');
});

test('a failure during link replacement is compensated before the old service restarts', async t => {
  const f = fixture(t);
  const result = await f.run(f.queue(), {
    atomicSwitchReleaseLink: (home, target, options) => {
      assert.equal(options.profile, 'jarvis');
      atomicSwitchReleaseLink(home, target, options);
      if (target === f.snapshotPath) throw new Error('interrupted switch');
    },
  });
  assert.equal(result.phase, 'rolled_back');
  assert.deepEqual(f.calls, ['stop', 'start-' + f.fromReleaseId]);
  assert.equal(f.state().lastResult.error, 'interrupted switch');
  assert.equal(f.state().lastResult.failedPhase, 'switching');
  f.links(f.baseline);
});

test('a candidate startup timeout kills only the captured child, restores SQLite and the old service, and redacts logs', async t => {
  const f = fixture(t);
  addOldChoices(f);
  const result = await f.run(f.queue(), {
    startService: async (home, opts) => {
      if (f.getTx().phase === 'rolling_back') {
        assert.equal(f.getTx().restoredBackupId, f.getTx().backupId);
        assert.equal(f.data(), 'original');
        return f.deps.startService(home, opts);
      }
      await f.deps.startService(home, { ...opts, onSpawn(child) { child.ignoreTerm = true; opts.onSpawn(child); } });
      f.data('failed migration');
      writeFileSync(join(home, 'launch.json'), '{broken');
      writeFileSync(join(home, 'server.err.log'), 'candidate failed, http://127.0.0.1:41257/?token=hidden-secret\n');
      throw new Error('startup timeout token=do_not_save');
    },
  });
  assert.equal(result.phase, 'rolled_back');
  assert.deepEqual(f.signals, [[56781, 'SIGTERM'], [56781, 'SIGKILL']]);
  assert.deepEqual([...f.live], [56782]);
  assert.equal(f.data(), 'original');
  assert.equal(readJson(join(f.home, 'launch.json')).profile, 'jarvis');
  f.links(f.baseline);
  const { lastResult, history, staged } = f.state();
  assert.deepEqual(history, []);
  assert.equal(staged.length, 1);
  assert.equal(staged[0].releaseId, f.targetReleaseId);
  assert.deepEqual(readJson(f.paths.stateFile).staged, staged);
  assert.equal(lastResult.status, 'rolled_back');
  assert.equal(lastResult.failedPhase, 'starting');
  assert.equal(lastResult.restoredReleaseId, f.fromReleaseId);
  assert.equal(lastResult.activeReleaseId, f.fromReleaseId);
  assert.equal(lastResult.targetReleaseId, f.targetReleaseId);
  assert.match(lastResult.error, /startup timeout token=<REDACTED>/);
  assert.match(lastResult.logTail, /candidate failed.*token=<REDACTED>/);
  assert.doesNotMatch(JSON.stringify(f.state()), /hidden-secret|do_not_save/);
});

test('an unregistered child hanging before health is reaped through its launch handle', { timeout: 10_000 }, async t => {
  const f = fixture(t);
  let child;
  t.after(() => {
    if (child?.pid && child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
  });
  const result = await f.run(f.queue(), {
    candidateGraceMs: 100,
    isPidAlive: id => child?.pid === id ? defaultIsPidAlive(id) : f.live.has(id),
    startService: async (home, opts) => {
      if (f.getTx().phase === 'rolling_back') return f.deps.startService(home, opts);
      child = spawn(process.execPath, ['-e', `
        process.on('SIGTERM', () => {});
        setTimeout(() => process.exit(2), 8000);
        process.stdout.write('booting');
      `], { cwd: home, stdio: ['ignore', 'pipe', 'ignore'] });
      opts.onSpawn(child);
      const saved = f.getTx();
      assert.equal(saved.phase, 'starting');
      assert.equal(saved.candidatePid, child.pid);
      assert.ok(saved.trackedPids.some(entry => entry.pid === child.pid && entry.role === 'host'));
      assert.ok(saved.trackedPids.some(entry => entry.pid === 56780 && entry.role === 'host'));
      await once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
      assert.equal(existsSync(f.runtimeFile), false);
      throw new Error('launch timeout before registration');
    },
  });
  assert.equal(result.phase, 'rolled_back');
  assert.equal(result.error, 'launch timeout before registration');
  assert.equal(child.signalCode, 'SIGKILL');
  assert.equal(defaultIsPidAlive(child.pid), false);
  f.links(f.baseline);
});

test('a failed PID journal write still stops the unregistered candidate before restoring the backup', async t => {
  const f = fixture(t);
  const tx = f.queue();
  const result = await f.run(tx, {
    startService: async (home, opts) => {
      if (f.getTx().phase === 'rolling_back') return f.deps.startService(home, opts);
      const initial = f.getTx();
      writeJsonAtomic(f.paths.transactionFile, { ...initial, workerPid: 99999999 });
      try {
        await f.deps.startService(home, opts);
      } finally {
        writeJsonAtomic(f.paths.transactionFile, initial);
      }
    },
    restorePrecisionBackup: (...args) => {
      assert.ok(f.getTx().trackedPids.some(entry => entry.pid === 56781 && entry.role === 'host'));
      assert.equal(f.live.has(56781), false);
      assert.equal(existsSync(f.runtimeFile), false);
      return restorePrecisionBackup(...args);
    },
  });
  assert.equal(result.phase, 'rolled_back');
  assert.match(result.error, /更新状态已改变/);
  assert.deepEqual(f.signals, [[56781, 'SIGTERM']]);
  assert.equal(result.restoredBackupId, result.backupId);
  f.links(f.baseline);
});

for (const reason of ['wrong version', 'missing version', 'stale owner', 'crash', 'HTTP timeout', 'HTML error', 'root failed', 'root blocked', 'root timeout']) {
  test('verification restores the prior release on ' + reason, async t => {
    const f = fixture(t);
    if (reason.startsWith('root')) writeJsonAtomic(join(f.stateDir, 'root-runtime-intent.json'), { desiredRunning: true, confirmed: true });
    const result = await f.run(f.queue(), {
      verifyTimeoutMs: 300,
      fetchImpl: async (url, options) => {
        const recovering = f.getTx().phase === 'rolling_back';
        if (reason.startsWith('root')) {
          const state = recovering ? 'ready' : reason === 'root failed' ? 'failed' : reason === 'root blocked' ? 'blocked' : 'starting';
          writeJsonAtomic(join(f.stateDir, 'processes.json'), {
            hostPid: recovering ? 56782 : 56781,
            instances: [{ instanceId: 'root', phase: 'running', startup: { state } }],
          });
        }
        if (!recovering) {
          if (reason === 'crash') f.live.clear();
          if (reason === 'HTTP timeout') throw new Error('timeout');
          if (reason === 'HTML error' && url.endsWith('/jarvis/')) return new Response(null, { status: 500 });
          if (reason === 'wrong version') return Response.json({ ready: true, releaseId: 'another-version' });
          if (reason === 'missing version') return Response.json({ ready: true });
          if (reason === 'stale owner') return Response.json({ ready: true, releaseId: f.targetReleaseId, pid: 999 });
        }
        return f.deps.fetchImpl(url, options);
      },
    });
    assert.equal(result.phase, 'rolled_back');
    assert.deepEqual(f.signals, reason === 'crash' ? [] : [[56781, 'SIGTERM']]);
    assert.equal(f.state().lastResult.activeReleaseId, f.fromReleaseId);
    f.links(f.baseline);
  });
}

for (const restore of [false, true]) {
  test('manual rollback ' + (restore ? 'restores the earlier backup on request' : 'keeps newer data by default'), async t => {
    const f = fixture(t);
    const applied = await f.run(f.queue());
    f.data('new messages');
    const tx = restore ? f.rollback(true) : f.rollback();
    const result = await f.run(tx);
    assert.equal(result.phase, 'completed');
    assert.notEqual(result.backupId, applied.backupId);
    assert.equal(verifyPrecisionBackup(f.home, result.backupId).fromReleaseId, f.targetReleaseId);
    assert.equal(f.data(), restore ? 'original' : 'new messages');
    f.links(f.baseline);
    const state = f.state();
    assert.equal(state.current.releaseId, f.fromReleaseId);
    assert.equal(state.previous.releaseId, f.targetReleaseId);
    assert.equal(state.lastResult.action, 'rollback');
    assert.equal(state.lastResult.activeReleaseId, f.fromReleaseId);
    assert.equal(state.history.length, 2);
  });
}

test('a failed manual rollback recovers the immediately preceding backup, preserving newer data', async t => {
  const f = fixture(t);
  await f.run(f.queue());
  f.data('latest');
  const result = await f.run(f.rollback(true), {
    startService: (...args) => {
      if (f.getTx().phase === 'starting') {
        assert.equal(f.data(), 'original');
        throw new Error('rollback target would not boot');
      }
      return f.deps.startService(...args);
    },
  });
  assert.equal(result.phase, 'rolled_back');
  assert.equal(f.data(), 'latest');
  assert.equal(f.state().lastResult.restoredReleaseId, f.targetReleaseId);
  f.links(f.snapshotPath);
});

for (const outcome of ['ready', 'failed', 'needs recovery', 'timeout']) {
  test('automatic rollback waits for the managed original to resume writing: ' + outcome, async t => {
    const f = fixture(t);
    const applied = await f.run(f.queue());
    f.data('new messages');
    writeJsonAtomic(join(f.stateDir, 'root-runtime-intent.json'), { desiredRunning: true, confirmed: true });
    const phases = [];
    let time = 0, polls = 0;
    const result = await f.run(f.rollback(true), {
      now: () => time, pollMs: 10, delay: async ms => { time += ms; }, releaseTimeoutMs: 30,
      startService: async (...args) => {
        const started = await f.deps.startService(...args);
        if (f.getTx().phase === 'starting') throw new Error('target failed to start');
        return started;
      },
      fetchImpl: async (url, opts) => {
        const response = await f.deps.fetchImpl(url, opts);
        if (!url.endsWith('/api/health')) return response;
        const tx = f.getTx(), health = await response.json();
        assert.equal(health.releaseId, f.targetReleaseId);
        assert.equal(f.state().lastResult.txId, applied.id);
        assert.equal(tx.failedPhase, 'starting');
        assert.equal(tx.restoredBackupId, tx.backupId);
        phases.push(tx.phase);
        let verificationState = 'verifying';
        if (tx.phase === 'releasing') {
          polls++;
          verificationState = polls === 1 || outcome === 'timeout' ? 'releasing' : outcome === 'failed' ? 'failed' : 'ready';
        }
        writeJsonAtomic(join(f.stateDir, 'processes.json'), {
          hostPid: health.pid, instances: [{ instanceId: 'root', phase: 'running', executionHeld: verificationState !== 'ready' }],
        });
        return Response.json({ ...health, verificationState, needsRecovery: polls > 1 && outcome === 'needs recovery' });
      },
    });
    assert.deepEqual(phases, [...Array(3).fill('rolling_back'), ...Array(outcome === 'timeout' ? 3 : 2).fill('releasing')]);
    const success = outcome === 'ready';
    assert.equal(result.phase, success ? 'rolled_back' : 'failed', result.error);
    assert.equal(result.restoredBackupId, result.backupId);
    assert.equal(result.result.failedPhase, 'starting');
    assert.match(result.error, /target failed to start/);
    assert.equal(result.result.activeReleaseId, success ? f.targetReleaseId : null);
    assert.equal(readSelfUpdateSummary(f.home).needsRecovery, !success);
    assert.equal(f.data(), 'new messages');
    f.links(f.snapshotPath);
  });
}

for (const failure of ['restore', 'restart', 'health', 'replacement owner']) {
  test('incomplete recovery blocks another transaction on ' + failure + ' failure', async t => {
    const f = fixture(t);
    const result = await f.run(f.queue(), {
      startService: (...args) => {
        if (f.getTx().phase === 'starting') {
          if (failure === 'replacement owner') {
            f.live.add(11111);
            writeJsonAtomic(f.runtimeFile, { pid: 11111 });
          }
          throw new Error('candidate failed');
        }
        if (failure === 'restart') throw new Error('previous failed');
        return f.deps.startService(...args);
      },
      restorePrecisionBackup: (...args) => {
        if (failure === 'restore') throw new Error('bad backup');
        return restorePrecisionBackup(...args);
      },
      fetchImpl: (...args) => failure === 'health' ? Response.json({ ready: true, releaseId: 'wrong' }) : f.deps.fetchImpl(...args),
    });
    assert.equal(result.phase, 'failed');
    assert.equal(f.state().lastResult.needsRecovery, true);
    assert.equal(f.state().lastResult.activeReleaseId, null);
    assert.match(f.state().lastResult.error, /candidate failed.*恢复未完成/);
    assert.equal(f.state().lastResult.failedPhase, 'starting');
    assert.throws(() => f.queue(), { status: 409 });
    assert.deepEqual(f.signals, []);
    assert.equal(verifyPrecisionBackup(f.home, result.backupId).fromReleaseId, f.fromReleaseId);
  });
}

for (const kind of ['root', 'child']) {
  test('verification preserves redacted ' + kind + ' startup error detail when rollback occurs', async t => {
    const f = fixture(t, { customState: true });
    writeJsonAtomic(join(f.stateDir, 'root-runtime-intent.json'), {
      version: 1, instanceId: 'root', desiredRunning: true, confirmed: true, at: '2026-12-30T00:00:00Z',
    });
    if (kind === 'child') {
      const qaStateDir = join(f.stateDir, 'instances/qa/state');
      mkdirSync(qaStateDir, { recursive: true });
      const db = new DatabaseSync(join(qaStateDir, 'orchestrator.sqlite'));
      try {
        db.exec('CREATE TABLE IF NOT EXISTS ticket(id TEXT PRIMARY KEY, open INTEGER); CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT);');
        db.prepare('INSERT OR REPLACE INTO ticket VALUES(?, 1)').run('t-qa');
      } finally { db.close(); }
      writeJsonAtomic(join(f.stateDir, 'system-config.json'), {
        nodes: [{ id: 'root', parent: null }, { id: 'qa', parent: 'root' }],
      });
      writeJsonAtomic(join(f.stateDir, 'processes.json'), {
        hostPid: 56780,
        at: new Date().toISOString(),
        instances: [{ instanceId: 'root', phase: 'running' }, { instanceId: 'qa', phase: 'running' }],
      });
    }
    let time = 0;
    const result = await f.run(f.queue(), {
      now: () => time, pollMs: 10, delay: async ms => { time += ms; },
      fetchImpl: async (url, opts) => {
        if (url.endsWith('/api/health')) {
          const base = await f.deps.fetchImpl(url, opts);
          const health = await base.json();
          const phase = f.getTx().phase;
          const at = new Date().toISOString();
          if (kind === 'root' && phase === 'verifying') {
            writeJsonAtomic(join(f.stateDir, 'processes.json'), {
              hostPid: health.pid,
              at,
              instances: [{ instanceId: 'root', phase: 'failed', error: '自定义内容冲突 ?token=' + 't'.repeat(43) }],
            });
          } else if (kind === 'child' && phase === 'verifying') {
            writeJsonAtomic(join(f.stateDir, 'processes.json'), {
              hostPid: health.pid,
              at,
              instances: [{ instanceId: 'root', phase: 'running', executionHeld: true, startup: { state: 'ready' } }],
            });
          } else if (kind === 'child' && phase === 'releasing') {
            writeJsonAtomic(join(f.stateDir, 'processes.json'), {
              hostPid: health.pid,
              at,
              instances: [
                { instanceId: 'root', phase: 'running', executionHeld: false, startup: { state: 'ready' } },
                { instanceId: 'qa', phase: 'failed', error: '技能缺失 ?token=' + 'q'.repeat(43) },
              ],
            });
          } else {
            const rootOk = { instanceId: 'root', phase: 'running', executionHeld: false, startup: { state: 'ready' } };
            const childOk = { instanceId: 'qa', phase: 'running', executionHeld: false, startup: { state: 'ready' } };
            writeJsonAtomic(join(f.stateDir, 'processes.json'), {
              hostPid: health.pid,
              at,
              instances: kind === 'child' ? [rootOk, childOk] : [rootOk],
            });
          }
          return Response.json(health);
        }
        return f.deps.fetchImpl(url, opts);
      },
    });
    assert.equal(result.phase, 'rolled_back');
    if (kind === 'root') {
      assert.match(result.error, /集团启动失败：自定义内容冲突/);
      assert.doesNotMatch(result.error, /t{20}/);
    } else {
      assert.match(result.error, /部门 qa 启动失败：技能缺失/);
      assert.doesNotMatch(result.error, /q{20}/);
    }
  });
}

test('runUpdateTransaction default releaseTimeoutMs tolerates slow releasing above 30s and explicit verifyTimeoutMs caps releasing', async t => {
  for (const scenario of ['recovers at 45s', 'times out after 180s', 'explicit verifyTimeoutMs caps release']) {
    const f = fixture(t);
    const { verifyTimeoutMs: _omit, ...baseDeps } = f.deps;
    let time = 0, releaseStartedAt;
    const tx = f.queue();
    const result = await runUpdateTransaction(f.home, tx.id, {
      ...baseDeps,
      ...(scenario === 'explicit verifyTimeoutMs caps release' ? { verifyTimeoutMs: 3000 } : {}),
      minSoakMs: 0, pollMs: 500, now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async (url, opts) => {
        const res = await f.deps.fetchImpl(url, opts);
        if (!url.endsWith('/api/health')) return res;
        const health = await res.json();
        const phase = f.getTx().phase;
        if (phase === 'releasing') {
          releaseStartedAt ??= time;
          const elapsed = time - releaseStartedAt;
          const ready = scenario === 'recovers at 45s' && elapsed >= 45_000;
          return Response.json({ ...health, verificationState: ready ? 'ready' : 'releasing' });
        }
        return Response.json({ ...health, verificationState: phase === 'rolling_back' ? 'ready' : 'verifying' });
      },
    });
    assert.ok(releaseStartedAt !== undefined, scenario + ': ' + JSON.stringify({ phase: result.phase, error: result.error, result: result.result }));
    const releasingDuration = time - releaseStartedAt;
    if (scenario === 'recovers at 45s') {
      assert.equal(result.phase, 'completed', result.error);
      assert.ok(releasingDuration >= 45_000 && releasingDuration < 180_000, `Expected ~45s releasing, got ${releasingDuration}`);
    } else if (scenario === 'times out after 180s') {
      assert.equal(result.phase, 'rolled_back');
      assert.equal(result.result.failedPhase, 'releasing');
      assert.match(result.error, /验证超时/);
      assert.ok(releasingDuration >= 180_000, `Expected >= 180s releasing timeout, got ${releasingDuration}`);
    } else {
      assert.equal(result.phase, 'rolled_back');
      assert.equal(result.result.failedPhase, 'releasing');
      assert.ok(releasingDuration >= 2000 && releasingDuration < 30_000, `Expected capped releasing timeout ~3s, got ${releasingDuration}`);
    }
  }
});

test('managedRecovery defaults verifyTimeoutMs to 180s while keeping non-managed defaults at 60s and honoring explicit overrides', async t => {
  const f = fixture(t);
  const managedRelease = { releaseId: f.targetReleaseId, isLegacyBaseline: false };
  const legacyRelease = { releaseId: f.fromReleaseId, isLegacyBaseline: true };
  const healthBody = (release, state) => Response.json({
    ...readJson(f.runtimeFile),
    ready: true,
    app: 'jarvis',
    runtime: 'dsh',
    ...(!release.isLegacyBaseline && { releaseId: release.releaseId }),
    ...(state !== undefined && { verificationState: state }),
  });

  // 1. Succeeds when verificationState turns 'ready' at 75_000 ms (past old 60s limit, within 180s).
  let time = 0;
  await verifyService(f.home, managedRelease, { pid: 56780 }, false, {
    isPidAlive: f.deps.isPidAlive,
    pollMs: 5000,
    now: () => time,
    delay: async ms => { time += ms; },
    fetchImpl: async url => url.endsWith('/api/health')
      ? healthBody(managedRelease, time >= 75_000 ? 'ready' : 'releasing')
      : new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  });
  assert.ok(time >= 85_000 && time < 180_000, `Expected completion around 85s, got ${time}`);

  // 2. Times out at 180_000 ms (bounded) when never ready.
  time = 0;
  await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
    isPidAlive: f.deps.isPidAlive,
    pollMs: 5000,
    now: () => time,
    delay: async ms => { time += ms; },
    fetchImpl: async url => url.endsWith('/api/health')
      ? healthBody(managedRelease, 'releasing')
      : new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
  }), /验证超时/);
  assert.ok(time >= 180_000 && time <= 185_000, `Expected ~180s timeout, got ${time}`);

  // 3. Respects explicit verifyTimeoutMs (both 3s and 45s) and explicit releaseTimeoutMs (90s) on managedRecovery.
  for (const [opts, expected] of [
    [{ verifyTimeoutMs: 3000, pollMs: 500 }, [3000, 10_000]],
    [{ verifyTimeoutMs: 45_000, pollMs: 5000 }, [45_000, 55_000]],
    [{ releaseTimeoutMs: 90_000, pollMs: 5000 }, [90_000, 100_000]],
  ]) {
    time = 0;
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive,
      ...opts,
      now: () => time,
      delay: async ms => { time += ms; },
      fetchImpl: async url => url.endsWith('/api/health')
        ? healthBody(managedRelease, 'releasing')
        : new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    }), /验证超时/);
    assert.ok(time >= expected[0] && time <= expected[1], `Expected timeout in ${expected}, got ${time}`);
  }

  // 4. Legacy baseline (no beginRelease) and beginRelease-present modes still default to 60_000 ms.
  time = 0;
  await assert.rejects(verifyService(f.home, legacyRelease, { pid: 56780 }, false, {
    isPidAlive: f.deps.isPidAlive,
    pollMs: 5000,
    now: () => time,
    delay: async ms => { time += ms; },
    fetchImpl: async () => new Response(null, { status: 503 }),
  }), /验证超时/);
  assert.ok(time >= 60_000 && time < 70_000, `Expected legacy baseline 60s timeout, got ${time}`);

  time = 0;
  await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
    isPidAlive: f.deps.isPidAlive,
    pollMs: 5000,
    now: () => time,
    delay: async ms => { time += ms; },
    fetchImpl: async () => new Response(null, { status: 503 }),
  }, () => true), /验证超时/);
  assert.ok(time >= 60_000 && time < 70_000, `Expected verifying 60s timeout, got ${time}`);
});

test('mid-soak transient TimeoutError allows one uninterrupted soak reset while failing immediately on stalled 503, external abort, flapping, and real drops', async t => {
  const f = fixture(t);
  // A real socket keeps Node alive while AbortSignal.timeout() is unref'ed.
  // Model a slow response and propagate the probe's own timeout reason.
  const probeTimeouts = [];
  const stalledProbe = async signal => {
    try { await delay(1000, undefined, { signal }); }
    catch (error) {
      probeTimeouts.push(signal.reason?.name);
      throw signal.reason ?? error;
    }
    throw new Error('Probe did not abort within one second');
  };
  const managedRelease = { releaseId: f.targetReleaseId, isLegacyBaseline: false };
  const htmlOk = () => new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
  const healthOk = () => Response.json({
    ...readJson(f.runtimeFile),
    ready: true,
    app: 'jarvis',
    runtime: 'dsh',
    releaseId: f.targetReleaseId,
    verificationState: 'ready',
  });

  // 1. Single TimeoutError on /api/health resets uninterrupted soak from the next healthy sample and preserves beginRelease transition.
  {
    let time = 0, healthCalls = 0, released = 0;
    await verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive, minSoakMs: 60, pollMs: 10, now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async (url, { signal }) => {
        assert.ok(signal instanceof AbortSignal);
        if (url.endsWith('/api/health')) {
          healthCalls++;
          if (healthCalls === 2) throw new DOMException('timed out', 'TimeoutError');
          return healthOk();
        }
        return htmlOk();
      },
    }, () => { released++; return true; });
    assert.equal(released, 1);
    assert.ok(healthCalls >= 5 && time >= 80, `Expected reset soak >= 80ms after t=10 timeout, got time=${time}, calls=${healthCalls}`);
  }

  // 2. Single TimeoutError on /jarvis/ HTML mid-soak recovers and finishes soak.
  {
    let time = 0, pageCalls = 0;
    await verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive, minSoakMs: 60, pollMs: 10, now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async url => {
        if (url.endsWith('/api/health')) return healthOk();
        pageCalls++;
        if (pageCalls === 2) throw new DOMException('timed out', 'TimeoutError');
        return htmlOk();
      },
    });
    assert.ok(pageCalls >= 5 && time >= 80);
  }

  // 3. Immediate failure scenarios mid-soak (stalled 503, JSON 503, external AbortError, double/cross/flapping timeout, page drops, network error).
  for (const kind of [
    'double-health-timeout', 'cross-endpoint-timeout', 'flapping-timeout',
    'stalled-503', 'json-503', 'external-abort', 'network-error',
    'page-503', 'page-bad-mime', 'page-bad-html', 'page-double-timeout',
  ]) {
    let time = 0, healthCalls = 0, pageCalls = 0;
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive,
      minSoakMs: 60,
      pollMs: 10,
      probeTimeoutMs: 15,
      now: () => time,
      delay: async ms => { time += ms; },
      fetchImpl: async (url, { signal }) => {
        if (url.endsWith('/api/health')) {
          healthCalls++;
          if (kind === 'double-health-timeout' && (healthCalls === 2 || healthCalls === 3)) throw new DOMException('timed out', 'TimeoutError');
          if (kind === 'cross-endpoint-timeout' && healthCalls === 3) throw new DOMException('timed out', 'TimeoutError');
          if (kind === 'flapping-timeout' && (healthCalls === 2 || healthCalls === 4)) throw new DOMException('timed out', 'TimeoutError');
          if (kind === 'stalled-503' && healthCalls === 2) {
            return new Response(new ReadableStream({
              start: () => stalledProbe(signal),
            }), { status: 503 });
          }
          if (kind === 'json-503' && healthCalls === 2) return Response.json({ ready: true }, { status: 503 });
          if (kind === 'external-abort' && healthCalls === 2) {
            assert.equal(signal.aborted, false);
            throw new DOMException('aborted', 'AbortError');
          }
          if (kind === 'network-error' && healthCalls === 2) throw new TypeError('fetch failed');
          return healthOk();
        }
        pageCalls++;
        if (kind === 'cross-endpoint-timeout' && pageCalls === 2) throw new DOMException('timed out', 'TimeoutError');
        if (kind === 'page-503' && pageCalls === 2) return new Response('down', { status: 503, headers: { 'content-type': 'text/html' } });
        if (kind === 'page-bad-mime' && pageCalls === 2) return new Response('<html></html>', { headers: { 'content-type': 'text/plain' } });
        if (kind === 'page-bad-html' && pageCalls === 2) return new Response('not-html', { headers: { 'content-type': 'text/html' } });
        if (kind === 'page-double-timeout' && (pageCalls === 2 || pageCalls === 3)) throw new DOMException('timed out', 'TimeoutError');
        return htmlOk();
      },
    }), /未能持续运行/, kind);
    const expectedHealth = kind === 'double-health-timeout' || kind === 'cross-endpoint-timeout' || kind === 'page-double-timeout' ? 3
      : kind === 'flapping-timeout' ? 4 : 2;
    assert.equal(healthCalls, expectedHealth, kind);
  }

  // 4. expectedChildren drop mid-soak, dead PID during timeout, and probeTimeoutMs clamping near deadline fail immediately.
  {
    const processes = join(f.stateDir, 'processes.json');
    const childRow = (id, state = 'ready') => ({ instanceId: id, phase: 'running', startup: { state } });
    writeJsonAtomic(processes, { hostPid: 56780, instances: [childRow('root'), childRow('b')] });
    let time = 0, calls = 0;
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive, expectedChildren: ['b'], minSoakMs: 60, pollMs: 10,
      now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async url => {
        if (url.endsWith('/api/health')) {
          calls++;
          if (calls === 2) writeJsonAtomic(processes, { hostPid: 56780, instances: [childRow('root')] });
          return healthOk();
        }
        return htmlOk();
      },
    }), /未能持续运行.*b/);
  }
  {
    let calls = 0;
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: () => calls < 2, minSoakMs: 60, pollMs: 10,
      fetchImpl: async url => {
        if (url.endsWith('/api/health')) {
          calls++;
          if (calls === 2) throw new DOMException('timed out', 'TimeoutError');
          return healthOk();
        }
        return htmlOk();
      },
    }), /意外退出/);
  }
  {
    const started = performance.now();
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive, verifyTimeoutMs: 25, probeTimeoutMs: 5000, pollMs: 5,
      fetchImpl: (_url, { signal }) => stalledProbe(signal),
    }), /验证超时/);
    assert.ok(performance.now() - started < 1000);
  }
  assert.deepEqual(probeTimeouts, ['TimeoutError', 'TimeoutError']);
});

test('restorableExpectedChildren matches SystemControl restoreRuntime and recoverRestarts semantics', t => {
  assert.ok(UPDATER_PROTECTED_FILES.includes('jarvis/process-runtime/delegation-activity.mjs'));
  const f = fixture(t);
  const paths = resolveRuntimePaths(f.home);
  // 1. Unmanaged / synthetic profiles without system-config.json keep all valid child IDs.
  assert.deepEqual(restorableExpectedChildren(f.home, paths, ['beta', 'root', 'alpha', '../bad', 'alpha']), ['alpha', 'beta']);

  const withDb = (id, fn) => {
    const dir = join(paths.rootDir, 'instances', id, 'state');
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, 'orchestrator.sqlite'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS ticket(id TEXT PRIMARY KEY, open INTEGER); CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT);');
      fn(db);
    } finally { db.close(); }
  };
  const initOrch = (id, openTicket) => withDb(id, db => {
    db.exec('DELETE FROM ticket; DELETE FROM kv;');
    if (openTicket) db.prepare('INSERT OR REPLACE INTO ticket VALUES(?, 1)').run('t-' + id);
  });
  const nodes = [
    { id: 'root', parent: null, kind: 'root' },
    { id: 'parent', parent: 'root', kind: 'instance' },
    { id: 'busy', parent: 'parent', kind: 'instance' },
    { id: 'idle', parent: 'root', kind: 'instance' },
    { id: 'out-delegator', parent: 'root', kind: 'instance' },
    { id: 'in-delegator', parent: 'root', kind: 'instance' },
    { id: 'prev-stopped', parent: 'root', kind: 'instance' },
    { id: 'stopped-parent', parent: 'root', kind: 'instance' },
    { id: 'stopped-grandchild', parent: 'stopped-parent', kind: 'instance' },
    { id: 'restarting', parent: 'root', kind: 'instance' },
  ];
  for (const n of nodes) {
    if (n.id !== 'root') initOrch(n.id, ['busy', 'stopped-grandchild', 'prev-stopped'].includes(n.id));
  }
  withDb('out-delegator', db => db.prepare('INSERT OR REPLACE INTO kv VALUES(?, ?)').run(
    'process-delegation:out:d1', JSON.stringify({ finished: false }),
  ));
  withDb('in-delegator', db => db.prepare('INSERT OR REPLACE INTO kv VALUES(?, ?)').run(
    'process-delegation:in:d2', JSON.stringify({ source: 'root', phase: 'queued', request: { operation: 'submit', path: ['root'] } }),
  ));
  const intent = (id, explicitlyStopped) => writeJsonAtomic(
    join(paths.rootDir, 'instances', id, 'state', 'child-runtime-intent.json'),
    { version: 1, instanceId: id, explicitlyStopped, at: new Date().toISOString() },
  );
  for (const id of ['parent', 'busy', 'idle', 'out-delegator', 'in-delegator', 'stopped-grandchild', 'restarting']) intent(id, false);
  intent('stopped-parent', true);
  // Omit child-runtime-intent.json for prev-stopped and mark it explicitlyStopped in processes.json.
  const validRootIntent = { version: 1, instanceId: 'root', desiredRunning: true, confirmed: true, at: '2026-12-30T00:00:00Z' };
  writeJsonAtomic(join(paths.rootDir, 'root-runtime-intent.json'), validRootIntent);
  const procs = {
    hostPid: 100,
    instances: nodes.map(n => ({ instanceId: n.id, phase: 'running', ...(n.id === 'prev-stopped' && { explicitlyStopped: true }) })),
  };
  writeJsonAtomic(join(paths.rootDir, 'processes.json'), procs);
  const sysCfg = { nodes };
  writeJsonAtomic(join(paths.rootDir, 'system-config.json'), sysCfg);

  // 2. Includes busy (plus unstopped parent), out-delegator, in-delegator; omits idle, prev-stopped, and stopped-parent subtree.
  const allCandidates = nodes.filter(n => n.id !== 'root').map(n => n.id);
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['busy', 'in-delegator', 'out-delegator', 'parent']);

  // 3. Corrupt / empty / non-object system-config.json throws rather than degrading to unmanaged.
  const sysFile = join(paths.rootDir, 'system-config.json');
  for (const bad of ['{broken', '[]', JSON.stringify({ nodes: [] })]) {
    writeFileSync(sysFile, bad);
    assert.throws(() => restorableExpectedChildren(f.home, paths, allCandidates), /无法确认组织配置/);
  }
  rmSync(sysFile);
  symlinkSync(join(paths.rootDir, 'nonexistent-config.json'), sysFile);
  assert.throws(() => restorableExpectedChildren(f.home, paths, allCandidates), /无法确认组织配置/);
  rmSync(sysFile);
  writeJsonAtomic(sysFile, sysCfg);

  // 4. COPY_SEED_FAILED_FILE (even dangling symlink), symlinked orchestrator.sqlite, and SQLITE_BUSY locking.
  const parentSeedFail = join(paths.rootDir, 'instances', 'parent', 'state', COPY_SEED_FAILED_FILE);
  symlinkSync(join(paths.rootDir, 'missing-target'), parentSeedFail);
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['busy', 'in-delegator', 'out-delegator']);
  rmSync(parentSeedFail);

  const busyDbFile = join(paths.rootDir, 'instances', 'busy', 'state', 'orchestrator.sqlite');
  const lockConn = new DatabaseSync(busyDbFile);
  try {
    lockConn.exec('BEGIN EXCLUSIVE');
    assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['busy', 'in-delegator', 'out-delegator', 'parent']);
  } finally {
    lockConn.exec('ROLLBACK');
    lockConn.close();
  }

  const busyDbBak = readFileSync(busyDbFile);
  rmSync(busyDbFile);
  symlinkSync(join(paths.rootDir, 'instances', 'idle', 'state', 'orchestrator.sqlite'), busyDbFile);
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['in-delegator', 'out-delegator']);
  rmSync(busyDbFile);
  writeFileSync(busyDbFile, busyDbBak);

  // 5. Symlinked child-runtime-intent.json and dangling-symlink processes.json fail closed.
  const busyIntent = join(paths.rootDir, 'instances', 'busy', 'state', 'child-runtime-intent.json');
  rmSync(busyIntent);
  symlinkSync(join(paths.rootDir, 'missing-intent.json'), busyIntent);
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['in-delegator', 'out-delegator']);
  rmSync(busyIntent);
  intent('busy', false);

  rmSync(join(paths.rootDir, 'processes.json'));
  symlinkSync(join(paths.rootDir, 'dangling-processes.json'), join(paths.rootDir, 'processes.json'));
  rmSync(busyIntent);
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['in-delegator', 'out-delegator']);
  intent('busy', false);
  rmSync(join(paths.rootDir, 'processes.json'));
  writeJsonAtomic(join(paths.rootDir, 'processes.json'), procs);

  // 6. capabilityApplications: all active holds block affected nodes/root auto-wake; non-failed waiting/stopping/committed/releasing restore desiredRunning.
  writeJsonAtomic(sysFile, {
    nodes,
    capabilityApplications: [{ id: 'cap-failed-busy', instanceId: 'busy', state: 'failed', stage: 'waiting', affected: ['busy'], desiredRunning: ['busy'] }],
  });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['in-delegator', 'out-delegator', 'parent']);
  writeJsonAtomic(sysFile, {
    nodes,
    capabilityApplications: [{ id: 'cap-failed-root', instanceId: 'root', state: 'failed', stage: 'waiting', affected: ['root'], desiredRunning: ['root'] }],
  });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), []);
  writeJsonAtomic(sysFile, {
    nodes,
    capabilityApplications: [
      { id: 'cap-wait-idle', instanceId: 'idle', state: 'waiting', stage: 'waiting', affected: ['idle'], desiredRunning: ['idle'] },
    ],
  });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['busy', 'idle', 'in-delegator', 'out-delegator', 'parent']);
  writeJsonAtomic(sysFile, {
    nodes,
    capabilityApplications: [
      { id: 'cap-wait-root', instanceId: 'root', state: 'waiting', stage: 'waiting', affected: ['root'], desiredRunning: ['root'] },
    ],
  });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), []);
  for (const stage of ['configuring', 'forcing']) {
    writeJsonAtomic(sysFile, {
      nodes,
      capabilityApplications: [
        { id: 'cap-stage-' + stage, instanceId: 'busy', state: 'applying', stage, affected: ['busy'], desiredRunning: ['busy'] },
      ],
    });
    assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['in-delegator', 'out-delegator', 'parent']);
  }
  writeJsonAtomic(sysFile, {
    nodes,
    capabilityApplications: [
      { id: 'cap-wait-stopped', instanceId: 'busy', state: 'waiting', stage: 'waiting', affected: ['busy'], desiredRunning: [] },
    ],
  });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['in-delegator', 'out-delegator', 'parent']);
  writeJsonAtomic(sysFile, sysCfg);

  // 7. autoWakeChildren: false, systemManagement: false, incomplete root-runtime-intent, or corrupt/SQLITE_BUSY KV vs restart-intent.
  withDb('idle', db => db.prepare('INSERT OR REPLACE INTO kv VALUES(?, ?)').run('corrupt-key', '{SQLITE_BUSY'));
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['busy', 'in-delegator', 'out-delegator', 'parent']);
  withDb('idle', db => db.exec('DELETE FROM kv'));

  writeJsonAtomic(join(paths.rootDir, 'instances', 'restarting', 'state', 'restart-intent.json'), {
    version: 1, instanceId: 'restarting', phase: 'requested', desiredRunning: true, configHash: 'a'.repeat(64),
  });
  writeJsonAtomic(join(paths.rootDir, 'instances', 'restarting', 'state', COPY_SEED_FAILED_FILE), { reason: 'ignored-for-restart-intent' });
  const patchFile = join(f.home, 'profiles/jarvis/cordis.patch.yml');
  writeJsonAtomic(patchFile, [
    { insert: [{ id: 'jarvis', name: 'dsh-superagent/jarvis', config: { stateDir: f.dataDir, systemManagement: { autoWakeChildren: false } } }] },
  ]);
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['restarting']);
  writeJsonAtomic(patchFile, [
    { insert: [{ id: 'jarvis', name: 'dsh-superagent/jarvis', config: { stateDir: f.dataDir, systemManagement: false } }] },
  ]);
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['restarting']);
  writeJsonAtomic(patchFile, [
    { insert: [{ id: 'jarvis', name: 'dsh-superagent/jarvis', config: { stateDir: f.dataDir } }] },
  ]);
  writeJsonAtomic(join(paths.rootDir, 'root-runtime-intent.json'), { ...validRootIntent, version: 2 });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['restarting']);
  writeJsonAtomic(join(paths.rootDir, 'root-runtime-intent.json'), { ...validRootIntent, at: 'not-a-date' });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['restarting']);
  writeJsonAtomic(join(paths.rootDir, 'root-runtime-intent.json'), { version: 1, instanceId: 'root', desiredRunning: true, confirmed: true });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['restarting']);

  // Structurally invalid parseable restart-intent.json or non-file (directory) restart-intent.json surfaces errors even when explicitlyStopped.
  writeJsonAtomic(join(paths.rootDir, 'instances', 'stopped-parent', 'state', 'restart-intent.json'), {
    version: 1, instanceId: 'stopped-parent', phase: 'complete', desiredRunning: true, configHash: 'bad',
  });
  const idleRestartDir = join(paths.rootDir, 'instances', 'idle', 'state', 'restart-intent.json');
  mkdirSync(idleRestartDir, { recursive: true });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['idle', 'restarting', 'stopped-parent']);
  rmSync(join(paths.rootDir, 'instances', 'stopped-parent', 'state', 'restart-intent.json'));
  rmSync(idleRestartDir, { recursive: true, force: true });

  // 8. Corrupt processes.json and duplicate instanceId first-row precedence when child-runtime-intent.json is absent.
  writeJsonAtomic(join(paths.rootDir, 'root-runtime-intent.json'), validRootIntent);
  rmSync(join(paths.rootDir, 'instances', 'busy', 'state', 'child-runtime-intent.json'));
  writeJsonAtomic(join(paths.rootDir, 'processes.json'), {
    hostPid: 100,
    instances: [
      ...procs.instances.filter(r => r.instanceId !== 'busy'),
      { instanceId: 'busy', phase: 'running', explicitlyStopped: true },
      { instanceId: 'busy', phase: 'running', explicitlyStopped: false },
    ],
  });
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['in-delegator', 'out-delegator', 'restarting']);
  writeFileSync(join(paths.rootDir, 'processes.json'), '{not-valid-json');
  assert.deepEqual(restorableExpectedChildren(f.home, paths, allCandidates), ['in-delegator', 'out-delegator', 'restarting']);
});

test('verifyService preserves previous blocker reason across releasing, pageTimedOut, consecutive deadline timeouts, and soak failures', async t => {
  const f = fixture(t);
  const managedRelease = { releaseId: f.fromReleaseId, commit: 'c'.repeat(40), isLegacyBaseline: false };
  const processes = join(f.stateDir, 'processes.json');
  const row = (id, state = 'ready') => ({ instanceId: id, phase: 'running', startup: { state } });
  const htmlOk = () => new Response('<html><body>ok</body></html>', { headers: { 'content-type': 'text/html' } });
  const healthOk = state => Response.json({ ...readJson(f.runtimeFile), ready: true, releaseId: f.fromReleaseId, verificationState: state });

  // 1. releasing === true preserves '这些部门还没有恢复运行 b' when timeouts exit via trailing sleep() reaching deadline.
  {
    writeJsonAtomic(processes, { hostPid: 56780, instances: [row('root')] });
    let time = 0, released = false, postReleaseHealth = 0;
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive, expectedChildren: ['b'], minSoakMs: 0, pollMs: 10, verifyTimeoutMs: 30,
      now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async url => {
        if (url.endsWith('/api/health')) {
          if (!released) return healthOk('verifying');
          postReleaseHealth++;
          if (postReleaseHealth >= 2) throw new DOMException('timed out', 'TimeoutError');
          return healthOk('ready');
        }
        return htmlOk();
      },
    }, () => { released = true; time = 0; return true; }), /验证超时，这些部门还没有恢复运行 b/);
  }

  // 2. releasing === false (healthySamples === 0) preserves child blocker across pageTimedOut and consecutive health timeouts exiting via sleep().
  {
    writeJsonAtomic(processes, { hostPid: 56780, instances: [row('root')] });
    let time = 0, healthCalls = 0, pageCalls = 0;
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive, expectedChildren: ['b'], verifyTimeoutMs: 30, minSoakMs: 0, pollMs: 10,
      now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async url => {
        if (url.endsWith('/api/health')) {
          healthCalls++;
          if (healthCalls >= 3) throw new DOMException('timed out', 'TimeoutError');
          return healthOk('ready');
        }
        pageCalls++;
        if (pageCalls === 2) throw new DOMException('page timed out', 'TimeoutError');
        return htmlOk();
      },
    }), /验证超时，这些部门还没有恢复运行 b/);
  }

  // 3. healthySamples > 0 fails immediately on 2nd timeout mid-soak with '未能持续运行'.
  {
    writeJsonAtomic(processes, { hostPid: 56780, instances: [row('root'), row('b')] });
    let time = 0, calls = 0;
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive, expectedChildren: ['b'], verifyTimeoutMs: 100, minSoakMs: 60, pollMs: 10,
      now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async url => {
        if (url.endsWith('/api/health')) {
          calls++;
          if (calls === 2 || calls === 3) throw new DOMException('timed out', 'TimeoutError');
          return healthOk('ready');
        }
        return htmlOk();
      },
    }), /服务启动后未能持续运行/);
  }

  // 4. First-poll timeout with no prior blocker reports '验证超时，服务没有正常响应。'.
  {
    let time = 0;
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive, verifyTimeoutMs: 10, minSoakMs: 0, pollMs: 10,
      now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async () => { time = 10; throw new DOMException('timed out', 'TimeoutError'); },
    }), /验证超时，服务没有正常响应。/);
  }

  // 5. Healthy post-deadline releasing sample clears prior blocker and timedOutLast so timeout reports generic overrun.
  {
    writeJsonAtomic(processes, { hostPid: 56780, instances: [row('root')] });
    let time = 0, released = false, postReleaseHealth = 0;
    await assert.rejects(verifyService(f.home, managedRelease, { pid: 56780 }, false, {
      isPidAlive: f.deps.isPidAlive, expectedChildren: ['b'], minSoakMs: 0, pollMs: 10, verifyTimeoutMs: 30,
      now: () => time, delay: async ms => { time += ms; },
      fetchImpl: async url => {
        if (url.endsWith('/api/health')) {
          if (!released) return healthOk('verifying');
          postReleaseHealth++;
          if (postReleaseHealth === 2) throw new DOMException('timed out', 'TimeoutError');
          if (postReleaseHealth >= 3) {
            writeJsonAtomic(processes, { hostPid: 56780, instances: [row('root'), row('b')] });
            time = 35;
          }
          return healthOk('ready');
        }
        return htmlOk();
      },
    }, () => { released = true; time = 0; return true; }), /验证超时，未能确认服务持续运行。/);
  }
});
