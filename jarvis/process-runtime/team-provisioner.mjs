import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { withFileLock } from '../workspace-hub/platform-ops.mjs';

const conflict = message => Object.assign(new Error(message), { status: 409 });
const journalPath = root => join(root, 'team-provision', 'steps.sqlite');
const jobLock = (root, requestId) => join(root, 'team-provision',
  createHash('sha256').update(requestId).digest('hex') + '.lock');

function openJournal(root, readOnly) {
  const directory = join(root, 'team-provision');
  const file = journalPath(root);
  if (!readOnly) mkdirSync(directory, { mode: 0o700, recursive: true });
  if (!lstatSync(directory).isDirectory() || (existsSync(file) && !lstatSync(file).isFile())) {
    throw conflict('团队创建记录的位置已变化，请检查数据目录。');
  }
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    if (!readOnly) {
      chmodSync(file, 0o600);
      db.exec(`PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS team_provisions (
          requestId TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, projectId TEXT,
          state TEXT NOT NULL, steps TEXT NOT NULL, updatedAt INTEGER NOT NULL
        ) STRICT`);
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

// The UI sees counts and the current stage, never project inputs, copy seeds,
// repository credentials, paths or the data used to reconcile a committed step.
function progress({ requestId, projectId, state, steps, updatedAt }) {
  const current = steps.find(s => ['running', 'undoing'].includes(s.state)) ?? steps.find(s => s.state === 'pending');
  const projectName = steps.find(s => s.key === 'plan')?.result?.projectName;
  return { requestId, projectId, projectName, state, updatedAt, completed: steps.filter(s => s.state === 'done').length,
    total: steps.length, stage: current?.key ?? null, label: current?.label ?? null };
}

// Used for display only. Any attempt to undo must still acquire the real lock.
function ownerExited(root, id) {
  const lock = jobLock(root, id);
  try {
    if (!lstatSync(lock).isDirectory()) return false;
    const files = readdirSync(lock);
    if (files.length !== 1 || !/^owner-[a-f0-9-]+\.json$/.test(files[0])) return false;
    const { pid } = JSON.parse(readFileSync(join(lock, files[0]), 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 0);
    return false;
  } catch (error) { return ['ENOENT', 'ESRCH'].includes(error.code); }
}

export function readTeamProvisions(rootDir) {
  if (!existsSync(journalPath(rootDir))) return [];
  const db = openJournal(rootDir, true);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='team_provisions'").get()) return [];
    return db.prepare(`SELECT * FROM team_provisions WHERE state NOT IN ('complete','rolled-back') OR updatedAt >= ?
      ORDER BY updatedAt DESC`).all(Date.now() - 86_400_000)
      .map(row => {
        if (['running', 'rolling-back'].includes(row.state) && ownerExited(rootDir, row.requestId)) {
          row.state = row.state === 'running' ? 'interrupted' : 'rollback-failed';
        }
        return progress({ ...row, steps: JSON.parse(row.steps) });
      });
  } finally { db.close(); }
}

// This local-only descriptor is sufficient to undo a crashed request even
// after the browser has gone away. Never send the fingerprint to the UI.
export function teamRecoveryDescriptor(rootDir, requestId) {
  if (!existsSync(journalPath(rootDir))) throw conflict('找不到这次团队创建记录。');
  const db = openJournal(rootDir, true);
  try {
    const row = db.prepare('SELECT * FROM team_provisions WHERE requestId=?').get(requestId);
    if (!row) throw conflict('找不到这次团队创建记录。');
    const plan = JSON.parse(row.steps).find(s => s.key === 'plan')?.result;
    return { requestId, fingerprint: row.fingerprint, revision: plan?.revision,
      ...(row.projectId && { teamProject: { id: row.projectId, revision: plan?.projectRevision } }) };
  } finally { db.close(); }
}

/**
 * Steps run in dependency order. A mutating step supplies recover() and
 * compensate(). recover() returns null only when the operation is known not
 * to have committed. Any ambiguity must throw. Pure checks and repeatable
 * cache refreshes are explicitly marked repeatable. No input is journaled.
 */
export class TeamProvisioner {
  constructor({ rootDir, requestId, fingerprint, steps, projectId = null, onProgress }) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.trim() !== requestId ||
        requestId.length > 120 || /[\u0000-\u001f\u007f]/.test(requestId) || !/^[a-f0-9]{64}$/.test(fingerprint) ||
        !Array.isArray(steps) || !steps.length || new Set(steps.map(s => s.key)).size !== steps.length ||
        steps.some(s => !s.key || !s.label || typeof s.run !== 'function' ||
          (!s.repeatable && (typeof s.recover !== 'function' || typeof s.compensate !== 'function')))) {
      throw new TypeError('请检查团队创建请求和每一步的恢复方式。');
    }
    Object.assign(this, { rootDir, requestId, fingerprint, steps, projectId, onProgress });
  }

  async #locked(work, create = false) {
    const { rootDir, requestId, fingerprint, steps, projectId } = this;
    const db = openJournal(rootDir, false);
    try {
      return await withFileLock(jobLock(rootDir, requestId), async () => {
        const row = db.prepare('SELECT * FROM team_provisions WHERE requestId=?').get(requestId);
        if (!row && !create) throw conflict('没有找到这次创建记录，请重新预览。');
        const job = row ? { ...row, steps: JSON.parse(row.steps) } : {
          requestId, fingerprint, projectId, state: 'running',
          steps: steps.map(({ key, label }) => ({ key, label, state: 'pending' })),
        };
        if (job.fingerprint !== fingerprint || job.projectId !== projectId || job.steps.length !== steps.length ||
            job.steps.some((s, i) => s.key !== steps[i].key)) {
          throw conflict('这次创建的内容已变化。请核对原来的进度，再重新预览。');
        }
        const save = () => {
          job.updatedAt = Date.now();
          db.prepare(`INSERT INTO team_provisions VALUES (?,?,?,?,?,?)
            ON CONFLICT(requestId) DO UPDATE SET state=excluded.state,steps=excluded.steps,updatedAt=excluded.updatedAt`)
            .run(requestId, fingerprint, projectId, job.state, JSON.stringify(job.steps), job.updatedAt);
          // Progress observers cannot make a committed step fail.
          try { this.onProgress?.(progress(job)); } catch {}
        };
        const results = () => Object.fromEntries(job.steps.filter(s => s.state === 'done').map(s => [s.key, structuredClone(s.result)]));
        return work({ job, save, results });
      }, { directoryOnly: true, timeoutMs: 0 });
    } finally { db.close(); }
  }

  async #recover(record, step, context) {
    const result = step.repeatable ? null : await step.recover(context.results());
    if (result === undefined) throw conflict('还无法确认上一步的结果，请先核实，避免重复创建。');
    record.state = result === null ? 'pending' : 'done';
    record.result = result;
    context.save();
  }

  async #undo(context) {
    const { job, save, results } = context;
    if (job.state === 'rolled-back') return progress(job);
    job.state = 'rolling-back';
    save();
    try {
      for (let i = this.steps.length - 1; i >= 0; i--) {
        const record = job.steps[i], step = this.steps[i];
        if (record.state === 'running') await this.#recover(record, step, context);
        if (record.state === 'pending' || record.state === 'undone') continue;
        if (!step.repeatable) {
          record.state = 'undoing';
          save();
          // Compensation itself is idempotent, including a crash after undo
          // but before the following SQLite commit.
          await step.compensate(structuredClone(record.result), results());
        }
        record.state = 'undone';
        save();
      }
      job.state = 'rolled-back';
      save();
      return progress(job);
    } catch (error) {
      job.state = 'rollback-failed';
      save();
      throw error;
    }
  }

  rollback({ incompleteOnly = false } = {}) {
    return this.#locked(context => {
      if (incompleteOnly && context.job.state === 'complete') {
        throw conflict('团队已经创建完成，请刷新后核对。');
      }
      return this.#undo(context);
    });
  }
  compensate() { return this.rollback(); }

  async #execute({ signal, rollbackOnFailure = true } = {}, create) {
    return this.#locked(async context => {
      const { job, save, results } = context;
      if (['rolling-back', 'rollback-failed'].includes(job.state)) {
        await this.#undo(context);
        throw conflict('上次创建已撤回，请重新预览。');
      }
      if (job.state === 'rolled-back') throw conflict('这次创建已撤回，请重新预览。');
      if (job.state === 'complete') return { progress: progress(job), results: results() };
      job.state = 'running';
      save();
      try {
        for (let i = 0; i < this.steps.length; i++) {
          const step = this.steps[i], record = job.steps[i];
          signal?.throwIfAborted();
          if (record.state === 'running') await this.#recover(record, step, context);
          if (record.state === 'done') {
            await step.verify?.(structuredClone(record.result), results());
            continue;
          }
          record.state = 'running';
          save();
          record.result = (await step.run(results(), signal)) ?? null;
          record.state = 'done';
          save();
          signal?.throwIfAborted();
        }
        job.state = 'complete';
        save();
        return { progress: progress(job), results: results() };
      } catch (cause) {
        job.state = 'interrupted';
        save();
        if (rollbackOnFailure) {
          try { await this.#undo(context); }
          catch (error) {
            throw Object.assign(new AggregateError([cause, error],
              '团队创建中断，部分更改还未撤回。请核实项目和部门状态，再继续撤回。'), { status: 503 });
          }
        }
        throw cause;
      }
    }, create);
  }

  provisionTeam(options) { return this.#execute(options, true); }
  resume(options) { return this.#execute(options, false); }
}

export const TeamSetup = TeamProvisioner;
export function provisionTeam(options, execution) {
  return new TeamProvisioner(options).provisionTeam(execution);
}
