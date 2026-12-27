import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../store.mjs';
import { getMatterById, matterRequirements } from '../projects-matters.mjs';
import { apply, createJarvisHandler } from '../dsh/index.mjs';
import { JarvisRuntime } from '../dsh/runtime.mjs';
import { ModelTests } from './service.mjs';
import { requestLimits, Block } from './provider.mjs';

const model = 'deepseek-flash';
const step = { id: 'browser-live', sopRevision: 'sop-1', channel: 'browser', role: 'user',
  entry: '/app', action: 'submit', expected: 'one new row', instanceId: 'qa' };
const body = { model, messages: [{ role: 'user', content: 'unrecorded-test-content' }], max_tokens: 1600 };
const stamp = '2026-12-23T00:00:00.000Z';
const grants = [{ instanceId: 'qa', purpose: 'acceptance' }];
const guard = () => ({ signal: new AbortController().signal, check() {}, send(start) { this.check(); start(); } });
const scenario = { ...step, applicationImage: 'sha256:' + '2'.repeat(64), files: ['index.html'], purpose: 'acceptance' };
const config = { projects: [{ projectId: 'p-1', repository: '/unused', commit: 'a'.repeat(40),
  image: 'sha256:' + '1'.repeat(64), scenarios: [scenario] }] };
function harness(t, profile = config) {
  const stateDir = mkdtempSync(join(tmpdir(), 'project-verification-'));
  const store = new Store(join(stateDir, 'jarvis.sqlite'));
  const save = fn => {
    const { revision, value } = store.setting('projects-matters');
    fn(value);
    store.save('projects-matters', revision, value);
  };
  save(state => {
    for (const i of [1, 2]) {
      state.projects.push({ id: 'p-' + i, name: 'project ' + i, createdAt: stamp, mode: 'sj' });
      state.matters.push({ id: 'm-' + i, projectId: 'p-1', title: 'verify ' + i, createdAt: stamp,
        status: 'active', targetMilestone: '提交待审 PR', acceptanceCriteria: step.id,
        workRefs: ['JW-' + i], activeWorkRef: 'JW-' + i });
    }
  });
  const events = [], accounts = new Set();
  const hooks = {};
  const vault = {
    available: () => true,
    async create(id) { accounts.add(id); },
    async status(id) { assert(accounts.has(id)); },
    async remove(id) { accounts.delete(id); },
    async request({ id, body, release }) {
      assert(accounts.has(id));
      await hooks.prepared?.();
      release(() => events.push(id));
      const number = events.length;
      await hooks.sent?.();
      return { id: 'receipt-' + number, model: body.model,
        choices: [{ message: { role: 'assistant', content: 'unrecorded-test-reply' } }],
        usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 }, ...hooks.reply };
    },
  };
  const run = async options => {
    if (hooks.run) return hooks.run(options);
    const rounds = hooks.rounds ?? 1;
    for (let round = 1; round <= rounds; round++) {
      await options.forward({ stepId: 'step-1', round, body: hooks.body ?? body });
    }
    return { verified: true, rounds, stepId: 'step-1', observed: step.expected,
      requestRef: 'a'.repeat(64), responseRef: 'b'.repeat(64), ...hooks.proof };
  };
  const create = () => new ModelTests({ stateDir, store, config: profile,
    departments: () => [{ id: 'qa', name: 'QA' }, { id: 'dev', name: 'R&D' }] }, { vault, run, isolated: () => true });
  let service = create();
  t.after(() => { service.close(); store.db.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const update = (action, data = {}) => service.api('p-1', { action, revision: service.view('p-1').revision, ...data }, () => true);
  async function bind(extra = {}) {
    let account = service.view('p-1').connections[0];
    if (!account) account = (await update('create')).connections[0];
    return update('bind', { binding: { connectionId: account.id, enabled: true, model, grants, budgetFen: 1000, maxRequests: 5, ...extra } });
  }
  function input(i = 1) {
    const { matter, project } = getMatterById(store, 'm-' + i);
    const original = matterRequirements(matter, project, service.plan);
    return { instanceId: step.instanceId, acceptanceId: step.id, ticketId: 'ticket' + i, decisionId: 'decision' + i,
      assignmentId: 'assignment' + i, rootAssignmentId: 'ra' + i, rootTicketId: 'root' + i,
      workRef: matter.activeWorkRef, matterId: matter.id, requirementsRevision: original.requirementsRevision,
      version: original.plan.version, step };
  }
  return { get service() { return service; }, restart() { service.close(); service = create(); },
    input, save, stateDir, bind, update, hooks, events, accounts, vault, store };
}

test('a failed model verification database blocks dispatch only for configured projects', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'model-startup-'));
  // SQLite must fail to open this directory as a database. Leave the main store usable.
  mkdirSync(join(stateDir, 'project-model-tests.sqlite'));
  const noop = () => () => {}, warnings = [], disposers = [];
  const close = async () => { for (const dispose of disposers.splice(0).reverse()) await dispose(); };
  t.after(async () => {
    await close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const ready = t.mock.method(JarvisRuntime.prototype, 'ready');
  const start = businessPlan => apply({
    on: noop, effect: fn => disposers.push(fn()), logger: { info() {}, warn: message => warnings.push(message) },
    tools: { get: () => undefined }, llm: {}, sessionPersistence: { flush: async () => {} },
    webServer: { host: '127.0.0.1', register: noop },
    sessionController: {
      modelCatalog: async () => ({ groups: [] }),
      resolveAgent: async id => ({ agent: { id, cancel() {}, whenIdle: async () => {}, session: { snapshotEvents: () => [] },
        ctx: { on: noop, tools: { schemas: () => [], guard: noop }, systemPrompt: { section: noop } } } }),
    },
  }, { stateDir, workspace: stateDir, systemManagement: { modelTest: config, businessPlan } });
  await start();
  assert.ok(warnings.some(message => message.includes('模型验证')));
  const { store } = ready.mock.calls[0].this;
  const { revision, value } = store.setting('projects-matters');
  for (const i of [1, 2]) {
    value.projects.push({ id: 'p-' + i, name: 'project ' + i, createdAt: stamp, mode: 'sj' });
    value.matters.push({ id: 'm-' + i, projectId: 'p-' + i, title: 'verify ' + i, createdAt: stamp,
      status: i === 1 ? 'plan' : 'active', targetMilestone: '提交待审 PR', acceptanceCriteria: step.id, workRefs: [] });
  }
  store.save('projects-matters', revision, value);
  const context = (...ids) => ready.mock.calls.at(-1).this.gateway.extractUserContext({
    conversationId: 'current', contextTagIds: ids.map(id => 'matter:' + id),
  });
  assert.throws(() => context('m-1'), { status: 409 });
  assert.throws(() => context('m-2', 'm-1'), { status: 409 });
  const ordinary = context('m-2').requirements;
  assert.equal(ordinary.matterId, 'm-2');
  assert.deepEqual(ordinary.requiredChecks, [step.id]);
  assert.equal(ordinary.plan, undefined);
  await close();

  // Recovery must preserve an independent host plan without allowing it to
  // replace a model test on the managed project.
  const plan = ({ requirementsRevision }) => ({ requirementsRevision, version: config.projects[0].commit, checks: [step] });
  await start(plan);
  assert.throws(() => context('m-1'), { status: 409 });
  assert.deepEqual(context('m-2').requirements.plan, plan(ordinary));
  await close();
  rmSync(join(stateDir, 'project-model-tests.sqlite'), { recursive: true });
  await start(plan);
  assert.deepEqual(context('m-1').requirements.plan.modelChecks, [step.id]);
  assert.deepEqual(context('m-2').requirements.plan, plan(ordinary));
});

test('one project connection for two work orders, durable usage, isolated evidence and idempotent receipts', async t => {
  const h = harness(t);
  await h.bind();
  h.hooks.rounds = 2;
  const first = h.input();
  const result = await h.service.execute(first, guard());
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.equal(h.events.length, 2);
  h.restart();
  assert.deepEqual(await h.service.execute(first, guard()), result);
  assert.equal((await h.service.execute(h.input(2), guard())).status, 'verified');
  assert.equal(h.events.length, 4);
  assert.equal(new Set(h.events).size, 1);
  const view = h.service.view('p-1');
  assert.deepEqual(view.usage, { requests: 4, heldFen: 0, spentFen: 0.096 });
  assert.equal(h.service.view('p-2').usage.requests, 0);
  const { project, matter } = getMatterById(h.store, 'm-1');
  const query = { workRef: first.workRef, ticketId: first.rootTicketId, assignmentId: first.rootAssignmentId, requirements: matterRequirements(matter, project, h.service.plan),
    producers: [{ instanceId: 'qa', ticketId: 'ticket1', assignmentId: 'assignment1' }] };
  const observations = await h.service.evidence(query);
  assert.deepEqual(query.requirements.plan.modelChecks, [step.id]);
  h.service.originalObserver = async () => observations;
  assert.deepEqual(await h.service.evidence(query), observations);
  assert.equal(await h.service.evidence({ ...query, ticketId: 'other' }), undefined);
  assert.equal(await h.service.evidence({ ...query, assignmentId: 'other' }), undefined);
  assert.equal(observations.jobs.length, 1);
  assert.equal(observations.jobs[0].operations[0].evidence, result.evidenceRef);
  assert.equal(await h.service.evidence({ ...query, producers: [] }), undefined);
  assert.equal(await h.service.evidence({ ...query, workRef: 'JW-2' }), undefined);
  const db = readFileSync(join(h.stateDir, 'project-model-tests.sqlite')).toString('latin1');
  assert.doesNotMatch(db, /unrecorded-test/);
  assert(!JSON.stringify([result, view, observations]).includes(h.events[0]));
});

test('missing binding publishes only the affected matter, duplicate calls wait, configuration resumes it exactly once', async t => {
  const h = harness(t);
  const first = h.service.execute(h.input(), guard());
  const state = h.service.mark(h.store.setting('projects-matters').value);
  assert.deepEqual(state.matters.map(m => m.modelTestRequired), [true, undefined]);
  assert.equal((await h.service.execute(h.input(), guard())).status, 'pending');
  assert.equal(h.events.length, 0);
  await h.bind();
  assert.equal((await first).status, 'verified');
  assert.equal(h.events.length, 1);
  assert.equal(h.service.view('p-1').pending, 0);
});

test('strict grants, revoked material, wrong department, different project and stale version cannot spend', async t => {
  const h = harness(t);
  const view = await h.bind();
  const connectionId = view.binding.connectionId;
  for (const change of [
    { action: 'bind', binding: { ...view.binding, apiKey: 'should-not-reflect' } },
    { action: 'bind', binding: { ...view.binding, grants: grants.concat(grants) } },
    { action: 'bind', binding: { ...view.binding, grants: [{ instanceId: 'unknown', purpose: 'acceptance' }] } },
    { action: 'rotate', connectionId, body: 'should-not-reflect' },
    { action: 'create', url: 'http://untrusted.invalid' },
  ]) await assert.rejects(h.service.api('p-1', { revision: view.revision, ...change }, () => true), /无效/);
  await assert.rejects(h.service.api('p-2', { revision: 0, action: 'bind', binding: view.binding }, () => true), /绑定/);
  await assert.rejects(h.service.api('p-1', { revision: 0, action: 'disable' }, () => true), /刷新/);
  for (const mismatch of [{ instanceId: 'dev' }, { workRef: 'JW-other' }, { requirementsRevision: '0'.repeat(64) },
    { version: 'f'.repeat(40) }, { step: { ...step, action: 'changed' } }]) {
    assert.equal((await h.service.execute({ ...h.input(), ...mismatch }, guard())).status, 'blocked');
  }
  await h.bind({ grants: [{ instanceId: 'qa', purpose: 'development' }] });
  assert.equal((await h.service.execute(h.input(), guard())).code, 'denied');
  assert.equal(h.events.length, 0);
});

test('prepaid budget and request count are atomic across simultaneous assignments', async t => {
  const h = harness(t);
  await h.bind({ budgetFen: 300 });
  const sent = Promise.withResolvers(), proceed = Promise.withResolvers();
  h.hooks.sent = async () => { sent.resolve(); await proceed.promise; };
  const a = h.service.execute(h.input(), guard());
  await sent.promise;
  assert(h.service.view('p-1').usage.heldFen > 200);
  const second = await h.service.execute(h.input(2), guard());
  assert.equal(second.code, 'budget');
  assert.equal(h.events.length, 1);
  proceed.resolve();
  assert.equal((await a).status, 'verified');
  await h.bind({ maxRequests: 1 });
  assert.equal((await h.service.execute(h.input(2), guard())).code, 'budget');
  assert.equal(h.events.length, 1);
});

test('lost replies and invalid usage retain the reservation and prohibit a repeat after restart', async t => {
  const h = harness(t);
  await h.bind();
  h.hooks.sent = () => { throw Error('PRIVATE-SENTINEL'); };
  const result = await h.service.execute(h.input(), guard());
  assert.equal(result.code, 'unknown');
  h.restart();
  assert.deepEqual(await h.service.execute(h.input(), guard()), result);
  assert.equal(h.events.length, 1);
  delete h.hooks.sent;
  h.hooks.reply = { usage: { total_tokens: -1 } };
  assert.equal((await h.service.execute(h.input(2), guard())).code, 'unknown');
  const view = h.service.view('p-1');
  assert(view.usage.heldFen > 400);
  assert.doesNotMatch(JSON.stringify([view, result]), /PRIVATE-SENTINEL/);
});

for (const action of ['stop','reassign','rotate','disable','remove']) {
  test('hold the prepared request until the final launch guard, then ' + action, async t => {
    const h = harness(t);
    const { binding } = await h.bind();
    const controller = new AbortController();
    h.hooks.prepared = async () => {
      if (action === 'stop') controller.abort();
      else if (action === 'reassign') h.save(s => { s.matters[0].activeWorkRef = 'JW-3'; s.matters[0].workRefs.push('JW-3'); });
      else await h.update(action, action === 'disable' ? {} : { connectionId: binding.connectionId });
    };
    const result = await h.service.execute(h.input(), { ...guard(), signal: controller.signal });
    assert.notEqual(result.status, 'verified');
    assert.equal(h.events.length, 0);
    assert.equal(h.service.view('p-1').usage.requests, 0);
    if (action === 'rotate') assert.equal(h.accounts.size, 1);
    if (action === 'remove') assert.equal(h.accounts.size, 0);
  });
}
test('an isolated runner cannot claim credit for a different browser step or for no real request', async t => {
  const h = harness(t);
  await h.bind();
  h.hooks.proof = { stepId: 'other' };
  assert.equal((await h.service.execute(h.input(), guard())).status, 'unverified');
  h.hooks.run = async () => ({ verified: true, rounds: 0, observed: step.expected });
  assert.equal((await h.service.execute(h.input(2), guard())).status, 'unverified');
  assert.equal(h.events.length, 1);
});
test('invalid provider input never authorizes a custom URL, header, web tool, stream or other model', () => {
  for (const invalid of [{ model: 'other' }, { url: 'https://example.invalid' }, { headers: {} },
    { tools: [{ type: 'web_search' }] }, { stream: true }, { max_tokens: -1 }]) {
    assert.throws(() => requestLimits({ ...body, ...invalid }, model), Block);
  }
});

test('project endpoint enforces DSH identity, origin, CSRF, method, scope and ignores no extra fields', async t => {
  const h = harness(t);
  const browserPeer = { principal: { kind: 'owner' } };
  const ctx = { webServer: {}, connection: { browserPeer, admit: req =>
    ({ peer: req.headers.cookie === 'test' ? browserPeer : { principal: { kind: 'owner' } } }),
    requestRejection: req => req.headers.cookie ? undefined : 401 } };
  const server = createServer(createJarvisHandler(ctx, {}, { csrf: 'fixture', modelTests: h.service }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + (ctx.webServer.port = server.address().port) + '/jarvis/api/projects-matters/projects/p-1/model-test';
  const headers = { cookie: 'test', 'x-jarvis-csrf': 'fixture', 'content-type': 'application/json' };
  const input = { method: 'PUT', headers, body: JSON.stringify({ revision: 0, action: 'create' }) };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { cookie: 'api' } })).status, 403);
  assert.equal((await fetch(url, { ...input, headers: { ...headers, cookie: 'api' } })).status, 403);
  assert.equal((await fetch(url, { ...input, headers: { ...headers, origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await fetch(url, { ...input, headers: { ...headers, 'x-jarvis-csrf': 'wrong' } })).status, 403);
  assert.equal((await fetch(url, { ...input, method: 'POST' })).status, 405);
  const rejected = await fetch(url, { ...input, body: JSON.stringify({ action: 'create', revision: 0, key: 'sentinel-value' }) });
  assert.equal(rejected.status, 400);
  assert.doesNotMatch(await rejected.text(), /sentinel-value/);
  assert.equal(h.accounts.size, 0);
  assert.equal((await fetch(url, input)).status, 200);
  const view = await (await fetch(url, { headers })).json();
  assert.equal(view.revision, 1);
  assert.equal(view.connections.length, 1);
  assert(!JSON.stringify(view).includes([...h.accounts][0]));
});

test('emergency disable supersedes a rotation window, stale save cannot re-enable or orphan an account', async t => {
  const h = harness(t);
  const { binding } = await h.bind();
  const enter = Promise.withResolvers(), finish = Promise.withResolvers();
  h.vault.create = async id => { enter.resolve(); await finish.promise; h.accounts.add(id); };
  const rotation = h.update('rotate', { connectionId: binding.connectionId });
  await enter.promise;
  assert.equal((await h.update('disable')).binding.enabled, false);
  finish.resolve();
  await assert.rejects(rotation, /刷新/);
  assert.equal(h.service.view('p-1').binding.enabled, false);
  assert.equal(h.accounts.size, 1);
});
test('no version, stale assignment, lost isolation and wrong grant stop before a request is released', async t => {
  const h = harness(t);
  await h.bind();
  assert.equal((await h.service.execute({ ...h.input(), version: undefined }, guard())).code, 'plan_missing');
  h.hooks.prepared = () => { h.service.isolated = () => false; };
  assert.equal((await h.service.execute(h.input(), guard())).code, 'isolation');
  assert.equal(h.events.length, 0);
  assert.equal(h.service.view('p-1').usage.requests, 0);
});
test('only a matching service receipt resolves the original hold, recovery never resends the model request', async t => {
  const h = harness(t);
  await h.bind();
  h.hooks.sent = () => { throw new Block('unknown'); };
  const request = h.input();
  assert.equal((await h.service.execute(request, guard())).code, 'unknown');
  h.restart();
  const outstanding = h.service.ledger.pendingCalls()[0];
  const usage = { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 };
  const row = { call: 'unrelated', model, id: 'provider-1', usage };
  h.vault.lookup = async () => row;
  await h.service.reconcile();
  assert(h.service.view('p-1').usage.heldFen > 0);
  row.call = outstanding.id;
  await h.service.reconcile();
  await h.service.reconcile();
  assert.deepEqual(h.service.view('p-1').usage, { spentFen: 0.032, heldFen: 0, requests: 1 });
  assert.equal((await h.service.execute(request, guard())).status, 'pending');
  assert.equal(h.events.length, 1);
});
test('changing a project policy does not convert development jobs into independent acceptance', async t => {
  const profile = structuredClone(config);
  profile.projects[0].scenarios[0].purpose = 'development';
  const h = harness(t, profile);
  await h.bind({ grants: [{ instanceId: 'qa', purpose: 'development' }] });
  const input = h.input();
  assert.equal((await h.service.execute(input, guard())).status, 'verified');
  const { project, matter } = getMatterById(h.store, 'm-1');
  assert.equal(await h.service.evidence({ workRef: input.workRef, requirements: matterRequirements(matter, project, h.service.plan),
    producers: [{ instanceId: 'qa', ticketId: input.ticketId, assignmentId: input.assignmentId }] }), undefined);
});

test('a timeout during the vault handshake cancels the request inside the final guard', async t => {
  const h = harness(t);
  await h.bind();
  const timer = new AbortController();
  h.hooks.prepared = () => timer.abort();
  h.hooks.run = async options => options.forward({ stepId: 'one', round: 1, body }, timer.signal);
  assert.equal((await h.service.execute(h.input(), guard())).code, 'revoked');
  assert.equal(h.events.length, 0);
  assert.equal(h.service.view('p-1').usage.requests, 0);
});
test('an unrelated connection edit does not revoke a current grant or make a paid retry possible', async t => {
  const h = harness(t);
  await h.bind();
  h.hooks.prepared = async () => {
    const created = await h.update('create');
    await h.update('remove', { connectionId: created.connections.at(-1).id });
  };
  const input = h.input();
  const result = await h.service.execute(input, guard());
  assert.equal(result.status, 'verified');
  assert.deepEqual(await h.service.execute({ ...input, step: Object.fromEntries(Object.entries(step).reverse()) }, guard()), result);
  assert.equal(h.events.length, 1);
});
test('trash, immediate recovery, external handoff and permanent deletion cannot restore a paid grant', async t => {
  const h = harness(t);
  await h.bind();
  const trash = state => {
    const [project] = state.projects.splice(0, 1);
    state.trash = [{ id: 'trash-1', kind: 'project', project }];
  };
  h.save(trash);
  h.save(state => { state.projects.push(state.trash.pop().project); state.projects.reverse(); });
  h.restart();
  assert.equal(h.service.view('p-1').binding.enabled, false);
  assert.equal(h.accounts.size, 1);
  await h.bind();
  h.save(state => { state.projects[0].mode = 'external'; });
  h.save(state => { state.projects[0].mode = 'sj'; });
  assert.equal(h.service.view('p-1').binding.enabled, false);
  await h.bind();
  h.save(trash);
  h.vault.lookup = async () => undefined;
  await h.service.reconcile();
  assert.equal(h.accounts.size, 1);
  h.save(state => { state.trash = []; });
  h.restart();
  await h.service.reconcile();
  assert.equal(h.accounts.size, 0);
  assert.equal(h.service.ledger.accounts('p-1').length, 0);
  assert.equal(h.events.length, 0);
});
test('mixed plans keep other evidence, but a generic observer can never replace the model job', async t => {
  const h = harness(t);
  await h.bind();
  const other = { ...step, id: 'ordinary' };
  h.service.originalPlan = req => ({ requirementsRevision: req.requirementsRevision, version: config.projects[0].commit,
    checks: [step, other] });
  const input = h.input();
  const { project, matter } = getMatterById(h.store, 'm-1');
  const producer = { instanceId: 'qa', ticketId: 'ticket1', assignmentId: 'assignment1' };
  const query = { workRef: input.workRef, ticketId: input.rootTicketId, assignmentId: input.rootAssignmentId,
    requirements: matterRequirements(matter, project, h.service.plan), producers: [producer] };
  const { createHash } = await import('node:crypto');
  const queryDigest = createHash('sha256').update(JSON.stringify(query)).digest('hex');
  h.service.originalObserver = async () => ({ queryDigest, version: input.version,
    jobs: [{ id: 'ordinary', operations: [{ id: step.id }, { id: other.id }] }] });
  assert.equal(await h.service.evidence(query), undefined);
  assert.equal((await h.service.execute(input, guard())).status, 'verified');
  const proof = await h.service.evidence(query);
  assert.equal(proof.queryDigest, queryDigest);
  assert.deepEqual(proof.jobs.flatMap(job => job.operations.map(op => op.id)), [step.id, other.id]);
  assert.match(proof.jobs[0].id, /^test-/);
});


test('owner logout during native entry cancels a save, old grant history stays auditable across changes', async t => {
  const h = harness(t);
  await assert.rejects(h.service.api('p-1', { revision: 0, action: 'create' }));
  let owner = true;
  h.vault.create = async id => { h.accounts.add(id); owner = false; };
  await assert.rejects(h.service.api('p-1', { revision: 0, action: 'create' }, () => owner));
  assert.equal(h.accounts.size, 0);
  const bound = await h.bind();
  assert.equal((await h.service.execute(h.input(), guard())).status, 'verified');
  await h.bind({ maxRequests: 8 });
  const row = h.service.ledger.db.prepare('SELECT g.* FROM grant_history g JOIN jobs j ON j.project=g.project AND j.revision=g.revision').get();
  assert.equal(row.actor, 'dsh-browser-owner');
  assert.deepEqual(JSON.parse(row.binding), bound.binding);
  assert.equal(h.service.view('p-1').binding.maxRequests, 8);
});
test('a restarted unbilled wait is bound to its original live work and cannot auto-send on save', async t => {
  const h = harness(t);
  const request = h.input();
  const old = h.service.execute(request, guard());
  h.restart();
  await old;
  await h.bind();
  const mark = () => h.service.mark(h.store.setting('projects-matters').value).matters[0];
  assert.equal(mark().modelTestResume, true);
  assert.equal(h.events.length, 0);
  h.save(state => { state.matters[0].activeWorkRef = 'JW-not-the-original'; });
  assert.equal(mark().modelTestResume, undefined);
  h.save(state => { state.matters[0].activeWorkRef = request.workRef; });
  assert.equal((await h.service.execute(request, guard())).status, 'verified');
  assert.equal(mark().modelTestResume, undefined);
  assert.equal(h.events.length, 1);
});


test('the global credential entry does not opt unrelated projects into the dedicated account workflow', async t => {
  const profile = structuredClone(config);
  const h = harness(t, profile);
  assert.deepEqual(h.service.verificationProjects(), ['p-1']);
  profile.projects = [];
  h.restart();
  assert.deepEqual(h.service.verificationProjects(), []);
  profile.projects = config.projects;
  h.restart();
  await h.bind();
  profile.projects = [];
  h.restart();
  assert.deepEqual(h.service.verificationProjects(), ['p-1']);
  assert.equal(h.service.view('p-1').binding.enabled, true);
  assert.deepEqual(h.service.verificationProjects(), ['p-1']);
});
