/** Real DSH and three isolated original runtimes. Only the planner's decisions and
 * the vault and application runner are fixtures. Never sends billable requests. */
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../store.mjs';
import { getMatterById, matterRequirements } from '../projects-matters.mjs';
import { ModelTests } from '../model-test/service.mjs';
import { available, nativeFixture } from './native-host-fixture.mjs';

const ids = ['root', 'management', 'development'];
const goal = 'Run the approved application browser check for the isolated candidate.';
const name = 'run_model_verification';
const step = { id: 'award', role: 'developer', instanceId: 'development', channel: 'browser',
  sopRevision: 'sop1', entry: '/assistant', action: 'add points', expected: 'confirmed' };
const textOf = message => typeof message.content === 'string' ? message.content : message.content.map(block => block.text ?? '').join('');
function* reply(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}
function* call(name, args) {
  const id = crypto.randomUUID(), raw = JSON.stringify(args);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, name, id, argumentsDelta: raw };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id, arguments: raw } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

test('a delegated real-model check uses the original work, department assignment and revocation fence',
  { skip: !available, timeout: 50000 }, async t => {
  const f = await nativeFixture(t, { managementOnly: true, realCapabilities: true, verificationOnly: true,
    inherited: [], local: [], allowedTools: [] });
  const rootDir = realpathSync.native(f.directory);
  const module = file => import(pathToFileURL(join(f.modules, 'jarvis/process-runtime', file)));
  const { SystemControl } = await module('control.mjs');
  const { workerCatalog } = await module('worker-catalog.mjs');
  const { workersIsolated } = await module('model-isolation.mjs');
  const calls = [], accounts = new Set(), model = 'deepseek-flash', version = 'a'.repeat(40);
  let sent = 0, revoked = false;
  const store = new Store(join(rootDir, 'jarvis.sqlite'));
  const save = update => {
    const { revision, value } = store.setting('projects-matters');
    update(value);
    store.save('projects-matters', revision, value);
  };
  const createdAt = new Date().toISOString();
  save(state => {
    state.projects.push({ id: 'p-1', name: 'Isolated project', createdAt, mode: 'sj' });
    state.matters.push({ id: 'm-1', projectId: 'p-1', title: goal, createdAt, status: 'active',
      targetMilestone: '提交待审 PR', acceptanceCriteria: step.id, workRefs: [] });
  });
  const scenario = { ...step, applicationImage: 'sha256:' + '2'.repeat(64), files: ['index.html'], purpose: 'acceptance' };
  const service = new ModelTests({ store, stateDir: rootDir, departments: () => system.nodes,
    config: { projects: [{ projectId: 'p-1', repository: rootDir, commit: version,
      image: 'sha256:' + '1'.repeat(64), scenarios: [scenario] }] } }, {
    isolated: () => workersIsolated(system, f.ctx),
    vault: {
      available: () => true,
      async create(id) { accounts.add(id); },
      async remove(id) { accounts.delete(id); },
      async status(id) { assert.ok(accounts.has(id)); },
      async request({ id, body, release }) {
        assert.ok(accounts.has(id));
        release(() => sent++);
        return { id: 'receipt-' + sent, model: body.model, choices: [{ message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 } };
      },
    },
    run: async options => {
      assert.equal(options.commit, version);
      assert.equal(options.acceptanceId, step.id);
      const stepId = 'browser-step';
      await options.forward({ stepId, round: 1, body: { model, messages: [{ role: 'user', content: 'test' }], max_tokens: 1600 } });
      return { verified: true, rounds: 1, stepId, observed: step.expected, requestRef: 'a'.repeat(64), responseRef: 'b'.repeat(64) };
    },
  });
  const original = getMatterById(store, 'm-1');
  const requirements = matterRequirements(original.matter, original.project, service.plan);
  const { requirementsRevision } = requirements;
  assert.deepEqual(requirements.plan.modelChecks, [step.id]);
  const system = new SystemControl(f.ctx, {
    rootDir: join(rootDir, 'organizations'), defaultModel: f.config.model, validateModel: async () => true,
    capabilityCatalog: workspace => workerCatalog(f.ctx, workspace, workspace, 'jarvis', true),
    managerOptions: {
      businessEvidence: service.evidence,
      modelVerification: async (input, guard) => {
        const { signal, check } = guard;
        check();
        assert.ok(workersIsolated(system, f.ctx));
        calls.push(input);
        assert.equal(signal.aborted, false);
        if (calls.length > 1) {
          manager.operationPermits.revoke(manager.instance('root'), input.rootTicketId);
          revoked = signal.aborted;
        }
        return service.execute(input, guard);
      },
    },
  });
  const { manager } = system;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.beforeClose(async () => { release.resolve(); await system.close(); service.close(); store.db.close(); });
  const stages = new Map();
  f.setResponder(async function* (request) {
    const { sessionId } = request, tools = request.tools.map(tool => tool.name);
    const owner = ids.find(id => manager.instance(id).native?.bindings.has(sessionId));
    const text = request.messages.filter(message => message.role === 'user').map(textOf).reverse().find(value => {
      if (value === goal) return true;
      try {
        const card = JSON.parse(value);
        return card.kind === 'candidate' || card.ticket_id || card.parent_scope;
      } catch { return false; }
    });
    const key = sessionId + ':' + text, step = stages.get(key) ?? 0;
    stages.set(key, step + 1);
    if (tools.includes('delegation_prepare')) {
      if (!step) return yield* call('delegation_context_read', { section: 'source', offset: 0 });
      const ancestors = JSON.parse(text).ancestor_constraints ?? [];
      if (step <= ancestors.length)
        return yield* call('delegation_context_read', { section: 'ancestor_assignment', ancestorIndex: step - 1, offset: 0 });
      if (step === ancestors.length + 1) return yield* call('delegation_prepare', { summary: goal });
    } else if (tools.includes('orchestrator_route') && text && !step) {
      const input = JSON.parse(text), target = ids[ids.indexOf(owner) + 1];
      assert.ok(owner);
      if (input.kind === 'candidate') return yield* call('orchestrator_route', { decisions: [{
        kind: 'accept', trigger_id: input.trigger_id, title: 'Isolated approval at ' + owner,
        worktree_name: 'verify-work', acknowledgement: 'Accepted the isolated application check.',
        ...(target && { target_instance_id: target }),
      }] });
    } else if (owner === 'development' && manager.instance(owner).native.bindings.get(sessionId).role === 'worker') {
      entered.resolve({ agent: f.ctx.agents.get(sessionId), tools, prompt: JSON.stringify(request.messages) });
      if (!request.signal.aborted) {
        request.signal.addEventListener('abort', release.resolve, { once: true });
        await release.promise;
      }
    }
    yield* reply('Retain the current authorized assignment.');
  });
  await system.initialization;
  await system.save({ revision: system.revision, nodes: ids.map((id, i) => ({
    id, parent: ids[i - 1] ?? null, kind: i ? 'instance' : 'root', name: id,
    concurrency: 1, workerTools: [name], model: f.config.model,
  })) });
  const created = await service.api('p-1', { action: 'create', revision: service.view('p-1').revision }, () => true);
  await service.api('p-1', { action: 'bind', revision: created.revision, binding: {
    connectionId: created.connections[0].id, enabled: true, model, budgetFen: 1000, maxRequests: 5,
    grants: [{ instanceId: step.instanceId, purpose: 'acceptance' }],
  } }, () => true);
  for (const id of ids) await system.action(id, 'start', system.revision);
  const pids = manager.status().instances.map(item => item.pid);
  assert.equal(new Set(pids).size, 3);
  assert.ok(pids.every(pid => Number.isInteger(pid) && pid !== process.pid));
  const { workRef } = await manager.gateway('root', { operation: 'submit', input: { operation: 'new', request: { quote: goal, summary: goal } },
    origin: { conversationId: 'process:root', userMessageId: 'check-model', text: goal,
      userContext: { requirements }, source: 'user', at: new Date().toISOString() } });
  assert.match(workRef, /^JW-/);
  save(state => Object.assign(state.matters[0], { activeWorkRef: workRef, workRefs: [workRef] }));
  const timer = setTimeout(() => entered.reject(new Error('Worker did not start: ' + f.errors.map(String))), 25000);
  const { agent, tools, prompt } = await entered.promise.finally(() => clearTimeout(timer));
  let ticket;
  for (let i = 0; i < 100; i++) {
    [ticket] = (await manager.state('development')).tickets;
    if (ticket?.assignments.at(-1)?.state === 'running') break;
    await delay(30);
  }
  assert.equal(ticket.assignments.at(-1).state, 'running');
  assert.equal(agent.id, 'worker-' + ticket.id);
  assert.equal(ticket.mandate.basis.delegation.parentInstanceId, 'management');
  assert.equal((await manager.state('management')).tickets[0].mandate.basis.delegation.parentInstanceId, 'root');
  assert.ok(tools.includes(name), JSON.stringify(tools));
  assert.match(prompt, /Assigned non-production browser acceptance ids.+award/);
  assert.ok(workersIsolated(system, f.ctx));
  const remove = f.ctx.tools.register(f.tool('unmanaged_tool'));
  assert.equal(workersIsolated(system, f.ctx), false);
  remove();
  assert.ok(workersIsolated(system, f.ctx));
  const execute = args => f.ctx.tools.execute({ agent, name, callId: crypto.randomUUID(),
    signal: AbortSignal.timeout(10000), arguments: args });
  await execute({ acceptance_id: 'not-in-plan' });
  await execute({ acceptance_id: step.id, project: 'forged' }).catch(() => {});
  assert.equal(calls.length, 0);
  const result = await execute({ acceptance_id: step.id });
  assert.match(JSON.stringify(result), /"verified"/);
  const [root] = (await manager.state('root')).tickets;
  assert.equal(calls.length, 1);
  assert.equal(sent, 1);
  assert.match(calls[0].workRef, /^JW-/);
  assert.deepEqual(calls[0], {
    workRef, matterId: requirements.matterId, requirementsRevision,
    instanceId: 'development', ticketId: ticket.id, assignmentId: ticket.assignments.at(-1).id,
    decisionId: ticket.decisionId, acceptanceId: step.id, rootTicketId: root.id, rootAssignmentId: root.assignments.at(-1).id,
    version: requirements.plan.version, step,
  });
  assert.deepEqual(service.view('p-1').usage, { requests: 1, heldFen: 0, spentFen: 0.024 });
  const producer = { instanceId: step.instanceId, ticketId: ticket.id, assignmentId: ticket.assignments.at(-1).id };
  const query = { workRef, requirements, ticketId: root.id, assignmentId: root.assignments.at(-1).id, producers: [producer] };
  const evidence = await service.evidence(query);
  assert.equal(evidence.jobs.length, 1);
  const [job] = evidence.jobs;
  assert.deepEqual(job.producer, producer);
  assert.equal(job.version, version);
  assert.ok(JSON.stringify(result).includes(job.operations[0].evidence));
  assert.equal(await service.evidence({ ...query, producers: [] }), undefined);
  await execute({ acceptance_id: step.id }).catch(() => {});
  assert.equal(calls.length, 2);
  assert.ok(revoked);
  assert.equal(service.view('p-1').usage.requests, 1);
  assert.equal(sent, 1, 'revoked upstream grant must prevent the second send');
});
