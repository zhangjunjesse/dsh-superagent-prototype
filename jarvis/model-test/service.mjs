import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { getMatterById, matterRequirements, PROJECTS_MATTERS_SETTING_ID } from '../projects-matters.mjs';
import { UserError } from '../config.mjs';
import { ModelTestLedger } from './ledger.mjs';
import { runVerification } from './runner.mjs';
import { Block, models, receipt, requestLimits, requireThat } from './provider.mjs';
import { vaultClient } from './vault-client.mjs';

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/);
const revision = z.number().int().nonnegative();
const purpose = z.enum(['acceptance', 'development']);
const binding = z.strictObject({
  enabled: z.literal(true), model: z.enum(models), connectionId: id,
  grants: z.array(z.strictObject({ instanceId: id, purpose })).min(1).max(60),
  budgetFen: z.number().int().min(1).max(1000000), maxRequests: z.number().int().min(1).max(100000),
});
const mutations = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('bind'), binding, revision }),
  ...['create','disable'].map(action => z.strictObject({ action: z.literal(action), revision })),
  ...['rotate','remove'].map(action => z.strictObject({ action: z.literal(action), connectionId: id, revision })),
]);
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest = /^[a-f0-9]{64}$/;
const pin = /^sha256:[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fields = ['id','sopRevision','channel','role','entry','action','expected','instanceId'];
const describe = row => Object.fromEntries(fields.map(key => [key, row[key]]));
const messages = Object.freeze({
  unavailable: '专用凭据服务未连接，请检查本机服务账户及配对状态。',
  isolation: '隔离测试环境不可用，未启动候选程序。',
  missing: '请到项目管理的测试环境绑定模型连接。不要在对话中发送密钥。',
  identity: '项目身份已变更，请核对原项目。',
  invalid: '测试设置无效，请核对部门、用途、模型和额度。',
  conflict: '项目测试设置已更新，请刷新后再操作。',
  denied: '本次派工没有该测试用途的授权。',
  plan_missing: '项目缺少匹配的受信测试步骤、环境或候选版本。',
  budget: '剩余额度不足以预留本轮最高费用或调用次数，已停止新增请求。',
  unsupported_request: '模型请求与项目测试授权不一致，已阻止发送。',
  revoked: '原工单或连接已变更，后续请求已停止。',
  cancelled: '已取消凭据录入。',
  unknown: '存在结果未知的请求，已保留预扣额度，待核对且不会自动重发。',
  interrupted: '验证曾中断，已保留调用记录，请先核对结果。',
  unverified: '缺少与本次真实请求相符的页面和业务证据，不能验收。',
  running: '该项验证已启动，请查询原作业，勿重复提交。',
  verified: '已核实隔离环境中的真实请求和本项业务结果。仍需完成原工单的其余验收。',
});
const codeOf = e => e instanceof Block && Object.hasOwn(messages, e.code) ? e.code : 'unverified';
function result({ status, code, id, evidence }) {
  const state = status === 'verified' ? 'verified' : ['unknown','running','interrupted'].includes(status) ? 'pending'
    : status === 'unverified' ? 'unverified' : 'blocked';
  return { status: state, code, message: messages[code] ?? messages.unverified, ...(id && { jobId: id }),
    ...(evidence && { evidenceRef: JSON.parse(evidence).evidence }) };
}
function publicError(error) {
  const code = codeOf(error);
  return new UserError(messages[code], code === 'conflict' ? 409 : code === 'unavailable' ? 503 : 400);
}
const safeScope = input => Object.fromEntries(['instanceId','ticketId','assignmentId','decisionId','rootTicketId',
  'rootAssignmentId','workRef','matterId','requirementsRevision','acceptanceId'].map(k => [k, input[k]]));

export class ModelTests {
  // Keep project ownership independent of the optional SQLite ledger. Until
  // startup succeeds a managed project cannot fall back to an ordinary plan.
  static unavailablePlan(store, config, plan) {
    const projects = new Set(Array.isArray(config.projects) ? config.projects.map(row => row?.projectId) : []);
    return original => {
      const projectId = getMatterById(store, original.matterId)?.matter.projectId;
      if (projectId && projects.has(projectId)) throw new Block('unavailable');
      if (plan !== undefined) return plan(original);
    };
  }
  #active = new Map();
  #editing = new Set();
  #closed = false;
  #reconciling = false;
  #maintenance;
  constructor({ stateDir, store, config = {}, departments, plan, observer }, adapters = {}) {
    this.store = store;
    this.departments = departments;
    this.projects = structuredClone(config.projects ?? []);
    this.originalPlan = plan;
    this.originalObserver = observer;
    this.vault = adapters.vault ?? vaultClient(config);
    this.isolated = adapters.isolated ?? (() => false);
    this.run = adapters.run ?? runVerification;
    // Persist each loss of project authority in the same commit as the
    // project edit, even if another process immediately restores the project.
    // Only IDs and creation stamps enter this queue. Cleanup is replay-safe.
    store.db.exec(`CREATE TABLE IF NOT EXISTS model_test_revocations(
        id TEXT NOT NULL, created TEXT NOT NULL, purge INTEGER NOT NULL, PRIMARY KEY(id,created));
      CREATE TRIGGER IF NOT EXISTS model_test_lifecycle AFTER UPDATE OF value ON settings
      WHEN OLD.id='projects-matters' AND (OLD.value -> 'projects' IS NOT NEW.value -> 'projects'
        OR OLD.value -> 'trash' IS NOT NEW.value -> 'trash')
      BEGIN
        INSERT INTO model_test_revocations(id,created,purge)
        SELECT p ->> 'id',p ->> 'createdAt', NOT EXISTS (
          SELECT 1 FROM json_each(NEW.value,'$.trash') t WHERE t.value -> 'project' ->> 'id'=p ->> 'id'
            AND t.value -> 'project' ->> 'createdAt'=p ->> 'createdAt')
          AND NOT EXISTS (SELECT 1 FROM json_each(NEW.value,'$.projects') n WHERE n.value ->> 'id'=p ->> 'id'
            AND n.value ->> 'createdAt'=p ->> 'createdAt')
        FROM (SELECT value p,1 active FROM json_each(OLD.value,'$.projects')
              UNION ALL SELECT value -> 'project',0 FROM json_each(OLD.value,'$.trash') WHERE value ->> 'kind'='project')
        WHERE p ->> 'id' IS NOT NULL AND p ->> 'createdAt' IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM json_each(NEW.value,'$.projects') n WHERE n.value ->> 'id'=p ->> 'id'
            AND n.value ->> 'createdAt'=p ->> 'createdAt' AND n.value ->> 'mode'='sj')
          AND (active=1 OR NOT EXISTS (SELECT 1 FROM json_each(NEW.value,'$.trash') t
            WHERE t.value -> 'project' ->> 'id'=p ->> 'id' AND t.value -> 'project' ->> 'createdAt'=p ->> 'createdAt'))
          AND (p ->> 'mode'='sj' OR NOT EXISTS (
            SELECT 1 FROM json_each(NEW.value,'$.projects') n WHERE n.value ->> 'id'=p ->> 'id'))
        ON CONFLICT(id,created) DO UPDATE SET purge=max(purge,excluded.purge);
      END;`);
    this.ledger = new ModelTestLedger(join(stateDir, 'project-model-tests.sqlite'));
  }
  #lifecycle() {
    if (this.#closed) return;
    const db = this.store.db;
    for (const { id, created, purge } of db.prepare('SELECT * FROM model_test_revocations').all()) {
      this.ledger.retire(id, created, purge);
      for (const row of this.#active.values()) if (row.project === id) row.stop.abort();
      db.prepare('DELETE FROM model_test_revocations WHERE id=? AND created=? AND purge=?').run(id, created, purge);
    }
  }
  start() {
    if (this.#maintenance || this.#closed) return;
    const check = () => this.reconcile().catch(() => {}); // Holds survive a disconnected service.
    this.#maintenance = setInterval(check, 60000);
    this.#maintenance.unref();
    void check();
  }
  async reconcile() {
    this.#lifecycle();
    if (this.#closed || this.#reconciling || !this.vault.lookup || !this.vault.available()) return;
    this.#reconciling = true;
    try {
      for (const project of this.ledger.orphans()) {
        if (this.#closed) break;
        if (this.#editing.has(project)) continue;
        this.#editing.add(project);
        try { await this.#cleanup(project); }
        finally { this.#editing.delete(project); }
      }
      if (this.#closed) return;
      for (const row of this.ledger.pendingCalls()) {
        if (this.#closed) break;
        try {
          const data = await this.vault.lookup(row.id);
          if (this.#closed || !data || data.call !== row.id) continue;
          const parsed = receipt(data, row.model, { ...row, input: row.maxInput, output: row.maxOutput }, true);
          this.ledger.settle(row.id, parsed);
        } catch { /* Unknown costs retain their hold until the paired service can prove usage. */ }
      }
    } finally { this.#reconciling = false; }
  }
  #project(projectId) {
    this.#lifecycle();
    const row = this.store.setting(PROJECTS_MATTERS_SETTING_ID).value.projects.find(p => p.id === projectId);
    requireThat(!this.#closed && row?.mode === 'sj' && !!row.createdAt && id.safeParse(projectId).success, 'identity');
    return row;
  }
  #profile(projectId) {
    const matches = this.projects.filter(p => p.projectId === projectId);
    return matches.length === 1 ? matches[0] : null;
  }
  // Only published, exact SOP entries from the host can establish a new plan.
  // A pre-existing plan is authoritative, including its production and rework obligations.
  plan = original => {
    const prior = this.originalPlan?.(original);
    if (this.originalPlan && !prior?.checks) return prior;
    const entry = getMatterById(this.store, original.matterId);
    if (!entry?.project) return prior;
    const profile = this.#profile(entry.project.id);
    if (!profile) return prior;
    if (prior) {
      const ids = new Set(prior.modelChecks);
      for (const step of prior.checks) {
        if (profile.scenarios.some(s => s.id === step.id)) ids.add(step.id);
      }
      return ids.size ? { ...prior, modelChecks: [...ids] } : prior;
    }
    if (original.targetMilestone === '更新生产' || !commit.test(profile.commit) || !original.requiredChecks.length) return;
    const checks = [];
    for (const key of original.requiredChecks) {
      const matches = profile.scenarios.filter(row => row.id === key);
      if (matches.length !== 1) return;
      checks.push(describe(matches[0]));
    }
    return { requirementsRevision: original.requirementsRevision, version: profile.commit, checks, modelChecks: checks.map(s => s.id) };
  };
  verificationProjects() {
    return [...new Set([...this.projects.map(p => p.projectId), ...this.ledger.projectIds()])];
  }
  mark(view) {
    const waiting = this.ledger.waiting();
    if (!waiting.length) return view;
    return { ...view, matters: view.matters.map(m => {
      const rows = waiting.filter(row => row.project === m.projectId && row.matter === m.id && row.work === m.activeWorkRef);
      if (!rows.length || ['paused','done','cancelled'].includes(m.status)) return m;
      const { matter, project } = getMatterById(this.store, m.id) ?? {};
      if (!matter || project?.mode !== 'sj') return m;
      const req = matterRequirements(matter, project, this.plan);
      for (const row of rows) {
        const scope = JSON.parse(row.scope), binding = JSON.parse(row.binding);
        if (scope.created !== project.createdAt || scope.requirementsRevision !== req?.requirementsRevision ||
            scope.version !== req?.plan?.version || !req.plan.checks.some(step => isDeepStrictEqual(step, scope.step))) continue;
        if (row.status === 'recheck' && binding?.enabled && binding.grants.some(g =>
          g.instanceId === scope.instanceId && g.purpose === scope.purpose)) return { ...m, modelTestResume: true };
        return { ...m, modelTestRequired: true };
      }
      return m;
    }) };
  }
  view(projectId) {
    const project = this.#project(projectId);
    const settings = this.ledger.project(projectId, project.createdAt);
    const departments = this.departments().filter(d => d.id !== 'root').map(({ id, name }) => ({ id, name }));
    const available = this.vault.available();
    const ready = available && !!this.#profile(projectId) && this.isolated();
    const reason = !available ? messages.unavailable : !this.#profile(projectId) ? messages.plan_missing
      : !ready ? '请核对本机 Docker 和专用测试宿主。启用通用文件或命令工具的组织不能在此宿主发起付费请求。' : this.ledger.garbage(projectId).length ? '有旧连接待清理，请重新核对凭据服务。' : undefined;
    return { projectId, ...settings, available, ready, reason, departments, connections: this.ledger.accounts(projectId),
      models, ...this.ledger.view(projectId, departments) };
  }
  async #cleanup(project) {
    for (const { handle } of this.ledger.garbage(project)) {
      try {
        await this.vault.remove(handle);
        this.ledger.forget(handle);
      } catch { /* Durable orphan record, never usable as a binding. */ }
    }
  }
  async change(projectId, raw, owner) {
    const parsed = mutations.safeParse(raw);
    requireThat(parsed.success, 'invalid');
    const input = parsed.data, { action, connectionId } = input;
    const project = this.#project(projectId);
    requireThat(this.ledger.project(projectId, project.createdAt).revision === input.revision, 'conflict');
    // Disabling must work during a long credential window or an offline cleanup.
    // The edit will have a stale revision and cannot resurrect this binding.
    if (action === 'disable') {
      this.ledger.update(projectId, project.createdAt, input);
      for (const row of this.#active.values()) if (row.project === projectId) row.stop.abort();
      return this.view(projectId);
    }
    requireThat(!this.#editing.has(projectId), 'conflict');
    this.#editing.add(projectId);
    try {
      const checkGrant = () => {
        if (action !== 'bind') return;
        const allowed = new Set(this.departments().filter(d => d.id !== 'root').map(d => d.id));
        requireThat(input.binding.grants.every(g => allowed.delete(g.instanceId)), 'invalid');
      };
      let handle;
      if (action !== 'disable' && action !== 'remove') requireThat(this.vault.available(), 'unavailable');
      if (connectionId) requireThat(this.ledger.connection(projectId, connectionId), 'missing');
      if (action === 'create' || action === 'rotate') {
        requireThat(action !== 'create' || this.ledger.accounts(projectId).length < 30, 'invalid');
        handle = randomUUID();
        this.ledger.track(projectId, handle);
        await this.vault.create(handle, projectId);
      }
      if (action === 'bind') {
        checkGrant();
        const account = this.ledger.connection(projectId, input.binding.connectionId);
        requireThat(account, 'missing');
        await this.vault.status(account.handle);
        checkGrant();
      }
      requireThat(typeof owner === 'function' && owner() === true, 'denied');
      requireThat(this.#project(projectId).createdAt === project.createdAt, 'identity');
      const generation = this.ledger.authorization(projectId);
      const saved = this.ledger.update(projectId, project.createdAt, input, handle);
      if (action === 'bind') this.ledger.readyForRecheck(projectId, [...this.#active.keys()]);
      for (const row of this.#active.values()) {
        if (row.project !== projectId || generation === this.ledger.authorization(projectId)) continue;
        if (row.resume) {
          if (action === 'bind' && saved.enabled) row.resume();
          else if (action === 'disable' || action === 'remove') row.stop.abort();
        } else row.stop.abort();
      }
    } finally {
      try { if (!this.#closed && this.vault.available()) await this.#cleanup(projectId); }
      finally { this.#editing.delete(projectId); }
    }
    return this.view(projectId);
  }
  async api(projectId, input, owner) {
    try {
      requireThat(typeof owner === 'function' && owner() === true, 'denied');
      return input === undefined ? this.view(projectId) : await this.change(projectId, input, owner);
    }
    catch (error) { throw publicError(error); }
  }

  #resolve(input) {
    this.#lifecycle();
    const { matter, project } = getMatterById(this.store, input.matterId) ?? {};
    requireThat(project && project.mode === 'sj' && matter.activeWorkRef === input.workRef &&
      !['paused','cancelled','done'].includes(matter.status), 'revoked');
    const requirements = matterRequirements(matter, project, this.plan);
    const plan = requirements?.plan;
    const step = plan?.checks.find(s => s.id === input.acceptanceId);
    requireThat(step && plan.modelChecks?.includes(step.id) && step.channel === 'browser' && step.id !== plan.productionCheckId && step.instanceId === input.instanceId &&
      requirements.requirementsRevision === input.requirementsRevision && isDeepStrictEqual(step, input.step), 'plan_missing');
    const profile = this.#profile(project.id);
    const matches = profile?.scenarios.filter(s => isDeepStrictEqual(describe(s), step));
    const version = plan.version;
    requireThat(matches?.length === 1 && isAbsolute(profile.repository) && commit.test(version) &&
      (!profile.commit || profile.commit === version) && version === input.version &&
      pin.test(profile.image) && pin.test(matches[0].applicationImage) && purpose.safeParse(matches[0].purpose).success, 'plan_missing');
    const scope = { ...safeScope(input), version, step: describe(step), purpose: matches[0].purpose, projectId: project.id, created: project.createdAt };
    requireThat(Object.values(scope).every(v => !!v), 'plan_missing');
    return { scope, scenario: matches[0], profile, id: 'test-' + hash(scope) };
  }
  #grant(scope) {
    const { binding } = this.ledger.project(scope.projectId, scope.created);
    const revision = this.ledger.authorization(scope.projectId);
    if (!binding?.enabled) return { revision };
    requireThat(this.departments().some(d => d.id === scope.instanceId) &&
      binding.grants.some(g => g.instanceId === scope.instanceId && g.purpose === scope.purpose));
    const account = this.ledger.connection(scope.projectId, binding.connectionId);
    requireThat(account, 'missing');
    return { binding, revision, handle: account.handle };
  }
  async #wait(active, signal) {
    const { promise, resolve } = Promise.withResolvers();
    active.resume = resolve;
    const timer = setTimeout(resolve, 300000);
    signal.addEventListener('abort', resolve, { once: true });
    try { await promise; signal.throwIfAborted(); }
    finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', resolve);
      delete active.resume;
    }
  }
  execute = async (input, guard) => {
    let key, active;
    try {
      guard.check();
      const { scope, scenario, profile, id } = this.#resolve(input);
      const project = scope.projectId;
      if (this.#active.has(id)) return result({ status: 'running', code: 'running', id });
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, guard.signal]);
      signal.throwIfAborted();
      let grant = this.#grant(scope);
      const old = this.ledger.begin(id, project, scope.created, scope, grant.revision, grant.binding ? 'running' : 'waiting');
      if (old) return result(old);
      key = id;
      active = { project, stop };
      this.#active.set(id, active);
      if (!grant.binding) {
        await this.#wait(active, signal);
        guard.check();
        requireThat(this.#resolve(input).id === id, 'revoked');
        grant = this.#grant(scope);
        if (!grant.binding) return result(this.ledger.finish(id, 'waiting', 'missing'));
        const prior = this.ledger.begin(id, project, scope.created, scope, grant.revision, 'running');
        if (prior) return result(prior);
      }
      const { revision, binding, handle } = grant;
      const verify = () => {
        requireThat(!signal.aborted && !this.#closed && this.#resolve(input).id === id &&
          this.#grant(scope).revision === revision, 'revoked');
      };
      verify();
      requireThat(this.vault.available(), 'unavailable');
      requireThat(this.isolated(), 'isolation');
      await this.vault.status(handle);
      verify();
      let step, rounds = 0, running = false, closed = false;
      const forward = async ({ stepId, round, body }, runnerSignal) => {
        const dispatch = runnerSignal ? AbortSignal.any([signal, runnerSignal]) : signal;
        requireThat(!dispatch.aborted, 'revoked');
        requireThat(!closed && !running && typeof stepId === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(stepId) &&
          (!step || step === stepId) && round === rounds + 1, 'denied');
        step = stepId;
        running = true;
        try {
          verify();
          const price = requestLimits(body, binding.model);
          let call;
          const callId = randomUUID();
          const output = await this.vault.request({ id: handle, callId, body, signal: dispatch,
            release: commitRequest => guard.send(() => {
              verify();
              requireThat(!call && !closed && !dispatch.aborted, 'revoked');
              requireThat(this.isolated(), 'isolation');
              call = this.ledger.reserve(id, project, scope.created, revision, step, round, price, callId);
              commitRequest();
            }) });
          requireThat(call, 'unknown');
          this.ledger.settle(call, receipt(output, binding.model, price));
          rounds++;
          return output;
        } finally { running = false; }
      };
      let proof;
      try {
        proof = await this.run({ repository: profile.repository, commit: scope.version, image: profile.image, scenario,
          acceptanceId: scope.acceptanceId, model: binding.model, signal, forward });
      } finally { closed = true; }
      guard.check();
      verify();
      requireThat(proof?.verified === true && !running && rounds > 0 && proof.rounds === rounds && proof.stepId === step &&
        proof.observed === scope.step.expected && digest.test(proof.requestRef) && digest.test(proof.responseRef) &&
        proof.requestRef !== proof.responseRef, 'unverified');
      const evidence = { observed: proof.observed, requestRef: proof.requestRef, responseRef: proof.responseRef,
        evidence: 'model-' + hash([id, step, rounds, proof.requestRef, proof.responseRef]) };
      return result(this.ledger.finish(id, 'verified', 'verified', evidence));
    } catch (err) {
      const code = active?.stop.signal.aborted || guard.signal.aborted ? 'revoked' : codeOf(err);
      if (!key || this.#closed) return result({ status: 'blocked', code });
      const status = code === 'unverified' ? 'unverified' : code === 'revoked' ? 'disabled' : 'blocked';
      return result(this.ledger.finish(key, status, code));
    } finally { if (key) this.#active.delete(key); }
  };
  evidence = async query => {
    const { workRef, requirements: req, producers } = query;
    const required = new Set(req?.plan?.modelChecks);
    if (!required.size) return this.originalObserver?.(query);
    if (!Array.isArray(producers)) return;
    const entry = getMatterById(this.store, req.matterId);
    if (!entry?.project || entry.project.mode !== 'sj' || entry.matter.activeWorkRef !== workRef) return;
    const rows = this.ledger.evidence(workRef, req.matterId);
    const jobs = [];
    for (const { id, proof, scope } of rows) {
      if (!required.has(scope.step.id) || scope.version !== req.plan.version ||
          scope.rootTicketId !== query.ticketId || scope.rootAssignmentId !== query.assignmentId ||
          scope.projectId !== entry.project.id || scope.created !== entry.project.createdAt ||
          scope.purpose !== 'acceptance' || scope.requirementsRevision !== req.requirementsRevision ||
          !req.plan.checks.some(step => isDeepStrictEqual(scope.step, step))) continue;
      const producer = producers.find(p => ['instanceId','ticketId','assignmentId'].every(key => p[key] === scope[key]));
      if (!producer) continue;
      const { instanceId, ...step } = scope.step;
      const version = scope.version;
      jobs.push({ id, workRef, producer, matterId: scope.matterId, version, requirementsRevision: scope.requirementsRevision,
        environment: 'isolated-browser', production: false, finished: true,
        operations: [{ ...step, jobId: id, version, producer, frontendVersion: version, backendVersion: version,
          ...proof, outcome: 'passed' }] });
    }
    // A generic observer may supply only other steps. Losing the project
    // profile or restarting the service cannot change the original obligation.
    if (jobs.length !== required.size || new Set(jobs.map(job => job.operations[0].id)).size !== required.size) return;
    const queryDigest = hash(query), version = req.plan.version;
    if (required.size !== req.plan.checks.length) {
      const prior = await this.originalObserver?.(structuredClone(query));
      if (prior?.queryDigest !== queryDigest || prior.version !== version || !Array.isArray(prior.jobs)) return;
      for (const job of prior.jobs) {
        if (!Array.isArray(job?.operations) || !job.operations.length) return;
        const operations = job.operations.filter(op => !required.has(op?.id));
        if (operations.length) jobs.push({ ...job, operations });
      }
    }
    return { queryDigest, version, jobs };
  };
  close() {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#maintenance);
    for (const row of this.#active.values()) row.stop.abort();
    this.ledger.close();
  }
}
