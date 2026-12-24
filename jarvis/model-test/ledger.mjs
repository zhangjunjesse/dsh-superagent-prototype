import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { requireThat } from './provider.mjs';

const statuses = {
  waiting: '等待配置', recheck: '已配置，待原工单重新核验', running: '正在验证', unknown: '待核对费用', verified: '页面与请求已核实',
  unverified: '业务结果未核实', blocked: '验证暂停', interrupted: '执行中断，未重放', disabled: '授权已撤销',
};
const fen = 1000000;
export class ModelTestLedger {
  // Existing dedicated verification profiles keep their billing/revocation UI.
  projectIds() {
    // The ledger creates a project on the first edit or job. An interrupted
    // provisioning can leave only a cleanup row.
    return this.db.prepare('SELECT id FROM projects UNION SELECT project FROM cleanup').all().map(row => row.id);
  }
  constructor(file) {
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, created TEXT NOT NULL, revision INTEGER NOT NULL, binding TEXT);
      CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, handle TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS cleanup(handle TEXT PRIMARY KEY, project TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, department TEXT NOT NULL,
        matter TEXT NOT NULL, work TEXT NOT NULL, status TEXT NOT NULL, code TEXT NOT NULL, at INTEGER NOT NULL,
        revision INTEGER NOT NULL, evidence TEXT, scope TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS job_project ON jobs(project, at);
      CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES jobs, project TEXT NOT NULL,
        connection TEXT NOT NULL, model TEXT NOT NULL, step TEXT NOT NULL, round INTEGER NOT NULL,
        at INTEGER NOT NULL, reserve INTEGER NOT NULL, maxInput INTEGER NOT NULL, maxOutput INTEGER NOT NULL,
        inputRate INTEGER NOT NULL, outputRate INTEGER NOT NULL, cost INTEGER, input INTEGER, output INTEGER,
        responseId TEXT UNIQUE, received INTEGER, UNIQUE(job,step,round));
      CREATE INDEX IF NOT EXISTS call_project ON calls(project,job);
      CREATE TABLE IF NOT EXISTS grant_history(project TEXT NOT NULL, revision INTEGER NOT NULL,
        actor TEXT NOT NULL, binding TEXT, PRIMARY KEY(project,revision));
      CREATE TABLE IF NOT EXISTS audit(project TEXT NOT NULL, revision INTEGER NOT NULL, action TEXT NOT NULL,
        at INTEGER NOT NULL, PRIMARY KEY(project,revision));`);
    // A single DSH owner opens this database. Never replay a job after a crash at the external boundary.
    this.db.exec(`UPDATE jobs SET status=CASE WHEN EXISTS(SELECT 1 FROM calls WHERE job=jobs.id AND cost IS NULL)
       THEN 'unknown' ELSE 'interrupted' END, code='interrupted' WHERE status='running'`);
  }
  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  project(id, created) {
    const row = this.db.prepare('SELECT * FROM projects WHERE id=?').get(id);
    requireThat(!row || row.created === created, 'identity');
    return { revision: row?.revision ?? 0, binding: row?.binding ? JSON.parse(row.binding) : null };
  }
  // Connection list edits use optimistic revision checks but only an edit
  // affecting the active grant can invalidate an in-flight authorization.
  authorization(project) {
    return this.db.prepare(`SELECT coalesce(max(revision),0) AS generation FROM audit
      WHERE project=? AND action IN ('bind','disable','rotate_active','remove_active','retire','purge')`).get(project).generation;
  }
  retire(project, created, purge) {
    this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM projects WHERE id=? AND created=?').get(project, created);
      if (!row) return;
      const binding = JSON.parse(row.binding);
      if (purge) {
        this.db.prepare('INSERT OR IGNORE INTO cleanup SELECT handle,project FROM connections WHERE project=?').run(project);
        this.db.prepare('DELETE FROM connections WHERE project=?').run(project);
      }
      if (binding) binding.enabled = false;
      this.db.prepare('UPDATE projects SET revision=revision+1,binding=? WHERE id=?').run(purge ? null : JSON.stringify(binding), project);
      this.db.prepare("UPDATE jobs SET status='disabled',code='revoked' WHERE project=? AND status IN ('waiting','recheck')").run(project);
      this.db.prepare('INSERT INTO audit VALUES (?,?,?,?)').run(project, row.revision + 1, purge ? 'purge' : 'retire', Date.now());
      this.db.prepare('INSERT INTO grant_history VALUES (?,?,?,?)')
        .run(project, row.revision + 1, 'project-lifecycle', purge ? null : JSON.stringify(binding));
    });
  }
  connection(project, id) {
    return this.db.prepare('SELECT * FROM connections WHERE project=? AND id=?').get(project, id);
  }
  accounts(project) {
    return this.db.prepare('SELECT id FROM connections WHERE project=? ORDER BY rowid').all(project)
      .map(({ id }) => ({ id, name: 'DeepSeek · ' + id.slice(-8) }));
  }
  orphans() { return this.db.prepare('SELECT DISTINCT project FROM cleanup').all().map(r => r.project); }
  readyForRecheck(project, active) {
    this.db.prepare(`UPDATE jobs SET status='recheck' WHERE project=? AND status='waiting'
        AND id NOT IN (SELECT value FROM json_each(?))`).run(project, JSON.stringify(active));
  }
  garbage(project) { return this.db.prepare('SELECT handle FROM cleanup WHERE project=?').all(project); }
  track(project, handle) { this.db.prepare('INSERT INTO cleanup VALUES (?,?)').run(handle, project); }
  forget(handle) { this.db.prepare('DELETE FROM cleanup WHERE handle=?').run(handle); }
  update(project, created, change, handle) {
    return this.transaction(() => {
      const { action, connectionId, revision } = change;
      const current = this.project(project, created);
      requireThat(current.revision === revision, 'conflict');
      let binding = current.binding;
      this.db.prepare('INSERT OR IGNORE INTO projects VALUES (?,?,0,NULL)').run(project, created);
      if (action === 'create') {
        this.db.prepare('INSERT INTO connections VALUES (?,?,?)').run('conn-' + randomUUID(), project, handle);
      } else if (action === 'bind') {
        binding = change.binding;
        requireThat(this.connection(project, binding.connectionId), 'missing');
      } else if (action === 'disable') {
        requireThat(binding, 'missing');
        binding.enabled = false;
      } else if (action === 'rotate' || action === 'remove') {
        const old = this.connection(project, connectionId);
        requireThat(old, 'missing');
        this.track(project, old.handle);
        if (action === 'rotate') this.db.prepare('UPDATE connections SET handle=? WHERE id=?').run(handle, connectionId);
        else {
          if (binding?.connectionId === connectionId) binding = null;
          this.db.prepare('DELETE FROM connections WHERE id=?').run(connectionId);
        }
      } else requireThat(false, 'invalid');
      if (handle) this.forget(handle);
      this.db.prepare('UPDATE projects SET revision=?,binding=? WHERE id=?').run(revision + 1, JSON.stringify(binding), project);
      const audit = connectionId && connectionId === current.binding?.connectionId ? action + '_active' : action;
      this.db.prepare('INSERT INTO audit VALUES (?,?,?,?)').run(project, revision + 1, audit, Date.now());
      this.db.prepare('INSERT INTO grant_history VALUES (?,?,?,?)')
        .run(project, revision + 1, 'dsh-browser-owner', JSON.stringify(binding));
      return binding;
    });
  }
  usage(project) {
    return this.db.prepare(`SELECT count(*) AS requests,coalesce(sum(cost),0) AS spent,
      coalesce(sum(CASE WHEN cost IS NULL THEN reserve ELSE 0 END),0) AS held FROM calls WHERE project=?`).get(project);
  }
  view(project, departments) {
    const { requests, spent, held } = this.usage(project);
    const history = this.db.prepare(`SELECT j.at AS time,j.department, j.status, count(c.id) AS requests, coalesce(sum(c.cost),0) AS total
      FROM jobs j LEFT JOIN calls c ON j.id=c.job WHERE j.project=? GROUP BY j.id ORDER BY time DESC LIMIT 30`)
      .all(project).map(row => ({ time: row.time, requests: row.requests, status: statuses[row.status],
        department: departments.find(d => d.id === row.department)?.name ?? '原部门', costFen: row.total / fen }));
    const { pending } = this.db.prepare("SELECT count(*) pending FROM jobs WHERE project=? AND status IN ('waiting','recheck','unknown','interrupted','blocked')").get(project);
    return { usage: { requests, spentFen: spent / fen, heldFen: held / fen }, pending, history };
  }
  waiting() {
    return this.db.prepare(`SELECT j.matter,j.work,j.project,j.status,j.scope,p.binding
      FROM jobs j JOIN projects p ON j.project=p.id WHERE j.status IN ('waiting','recheck')
      AND NOT EXISTS (SELECT 1 FROM jobs next WHERE next.work=j.work AND next.matter=j.matter
        AND next.scope ->> 'acceptanceId'=j.scope ->> 'acceptanceId' AND next.rowid>j.rowid)`).all();
  }
  job(id) { return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id); }
  begin(id, project, created, scope, revision, status) {
    return this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO projects VALUES (?,?,0,NULL)').run(project, created);
      this.project(project, created);
      requireThat(this.authorization(project) === revision, 'conflict');
      const old = this.job(id);
      if (old) {
        const sent = this.db.prepare('SELECT 1 FROM calls WHERE job=? LIMIT 1').get(id);
        if (sent || !['waiting','blocked','interrupted','disabled','recheck'].includes(old.status)) return old;
        this.db.prepare('UPDATE jobs SET revision=?,status=?,code=?,at=? WHERE id=?').run(revision, status, status, Date.now(), id);
      } else {
        this.db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,NULL,?)').run(id, project, scope.instanceId, scope.matterId,
          scope.workRef, status, status, Date.now(), revision, JSON.stringify(scope));
      }
    });
  }
  finish(id, status, code, evidence) {
    const unknown = this.db.prepare('SELECT 1 FROM calls WHERE job=? AND cost IS NULL').get(id);
    if (unknown) { status = 'unknown'; code = 'unknown'; evidence = undefined; }
    this.db.prepare('UPDATE jobs SET status=?,code=?,evidence=?,at=? WHERE id=?')
      .run(status, code, evidence ? JSON.stringify(evidence) : null, Date.now(), id);
    return this.job(id);
  }
  // The commit precedes the irreversible send. A crash between them conservatively keeps the hold.
  reserve(job, project, created, revision, step, round, price, id) {
    return this.transaction(() => {
      const current = this.project(project, created), { binding } = current;
      const task = this.job(job);
      requireThat(this.authorization(project) === revision && binding?.enabled && task?.status === 'running' &&
        task.project === project && task.revision === revision, 'revoked');
      const used = this.usage(project);
      requireThat(used.requests < binding.maxRequests && used.held + used.spent + price.reserve <= binding.budgetFen * fen, 'budget');

      this.db.prepare(`INSERT INTO calls(id,job,project,connection,model,step,round,at,reserve,maxInput,maxOutput,inputRate,outputRate)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, job, project, binding.connectionId, binding.model, step, round,
          Date.now(), price.reserve, price.input, price.output, price.inputRate, price.outputRate);
      return id;
    });
  }
  settle(id, receipt) {
    const { input, output, cost } = receipt;
    this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM calls WHERE id=?').get(id);
      requireThat(row && input <= row.maxInput && output <= row.maxOutput && cost <= row.reserve &&
        cost === input * row.inputRate + output * row.outputRate, 'unknown');
      if (row.responseId) {
        requireThat(row.responseId === receipt.id && row.cost === cost && row.input === input && row.output === output, 'unknown');
        return;
      }
      this.db.prepare('UPDATE calls SET responseId=?,cost=?,input=?,output=?,received=? WHERE id=? AND cost IS NULL')
        .run(receipt.id, cost, input, output, Date.now(), id);
      this.reconciled(row.job);
    });
  }
  pendingCalls() {
    return this.db.prepare(`SELECT calls.* FROM calls JOIN jobs ON jobs.id=calls.job WHERE cost IS NULL
      AND jobs.status='unknown' ORDER BY calls.at`).all();
  }
  reconciled(id) {
    this.db.prepare(`UPDATE jobs SET status='interrupted',code='interrupted' WHERE id=? AND status='unknown'
      AND NOT EXISTS(SELECT 1 FROM calls WHERE job=? AND cost IS NULL)`).run(id, id);
  }
  evidence(work, matter) {
    return this.db.prepare("SELECT id,evidence,scope FROM jobs WHERE work=? AND matter=? AND status='verified'")
      .all(work, matter).map(row => ({ id: row.id, proof: JSON.parse(row.evidence), scope: JSON.parse(row.scope) }));
  }
  close() { this.db.close(); }
}
