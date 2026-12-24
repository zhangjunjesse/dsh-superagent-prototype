/** Isolated, installed DSH. The model adapter delegates a fixed workload. Commands go through the
 * actual Worker tool registry, three business processes, authorization and the local shell.
 * No user state, remote model, credentials or network service are required. */
import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { available, nativeFixture } from './native-host-fixture.mjs';

const ids = ['root', 'management', 'development'];
const goal = 'Run the bounded shell authorization checks in the isolated development task directory.';
const count = 147;
const skip = !available || process.platform === 'win32';
function evidencePath(prefix) {
  const run = process.env.JARVIS_OPERATION_PERMIT_RUN ?? '';
  if (run && !/^check-[a-zA-Z0-9]+$/.test(run)) throw new Error('Invalid permission test run directory');
  const root = resolve('.artifacts/operation-permit-process', run);
  mkdirSync(root, { recursive: true });
  return join(mkdtempSync(join(root, prefix + '-')), 'evidence.json');
}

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

async function startWorker(t, legacy, metrics = false) {
  const f = await nativeFixture(t, { managementOnly: true, realCapabilities: true, bashCapabilities: true,
    inherited: [], local: [], allowedTools: [] });
  const rootDir = realpathSync.native(f.directory);
  const instances = ids.map((instanceId, i) => ({
    instanceId, model: f.config.model, maxWorkers: 1, workerTools: ['read', 'bash'],
    stateDir: join(rootDir, 'organizations', instanceId, 'state'), workspace: join(rootDir, 'organizations', instanceId, 'work'),
    ...(i && { parents: [ids[i - 1]] }), ...(i < 2 && { children: [ids[i + 1]] }),
  }));
  const Manager = await f.managerClass();
  const entry = join(f.modules, 'jarvis/process-runtime/operation-permit-metrics-fixture.mjs');
  if (metrics) copyFileSync(new URL('./operation-permit-metrics-fixture.mjs', import.meta.url), entry);
  const manager = new Manager(f.ctx, { rootDir: join(rootDir, 'organizations'), instances }, metrics ? { entry } : {});
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), stopRouter = Promise.withResolvers();
  f.beforeClose(async () => { release.resolve(); stopRouter.resolve(); await manager.close(); });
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
    if (tools.includes('jarvis_work_submit') && text === goal && !step)
      return yield* call('jarvis_work_submit', { operation: 'new', request: { quote: goal, summary: goal } });
    if (tools.includes('delegation_prepare')) {
      if (!step) return yield* call('delegation_context_read', { section: 'source', offset: 0 });
      const ancestors = JSON.parse(text).ancestor_constraints ?? [];
      if (step <= ancestors.length)
        return yield* call('delegation_context_read', { section: 'ancestor_assignment', ancestorIndex: step - 1, offset: 0 });
      if (step === ancestors.length + 1) return yield* call('delegation_prepare', { summary: goal });
    } else if (tools.includes('orchestrator_route') && text && !step) {
      const input = JSON.parse(text), target = ids[ids.indexOf(owner) + 1];
      assert.ok(owner);
      if (input.kind === 'candidate' && input.dispatch?.operation === 'stop') {
        await stopRouter.promise;
        return yield* call('orchestrator_route', { decisions: [{ kind: 'stop', trigger_id: input.trigger_id,
          ticket_id: input.dispatch.target_ticket_id, reason: 'User stopped this isolated work.' }] });
      }
      if (input.kind === 'candidate') return yield* call('orchestrator_route', { decisions: [{
        kind: 'accept', trigger_id: input.trigger_id, title: 'Isolated approval at ' + owner,
        worktree_name: 'permit-work', acknowledgement: 'Accepted the isolated command check.',
        ...(target && { target_instance_id: target }),
      }] });
    } else if (owner === 'development' && manager.instance(owner).native.bindings.get(sessionId).role === 'worker' && tools.includes('bash')) {
      entered.resolve(f.ctx.agents.get(sessionId));
      if (!request.signal.aborted) {
        request.signal.addEventListener('abort', release.resolve, { once: true });
        await release.promise;
      }
    }
    yield* reply('Retain the current authorized assignment.');
  });
  if (legacy) await manager.operationPermits.disable();
  for (const id of ids) await manager.start(id);
  const pids = manager.status().instances.map(item => item.pid);
  assert.equal(new Set(pids).size, 3);
  assert.ok(pids.every(pid => Number.isInteger(pid) && pid !== process.pid));
  assert.equal((await manager.chat('root', { id: 'permit-test', text: goal })).status, 'complete');
  const timer = setTimeout(() => entered.reject(new Error('Worker did not start: ' + f.errors.map(String))), 25000);
  const agent = await entered.promise.finally(() => clearTimeout(timer));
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
  const directory = ticket.execution.directory;
  const events = observe(manager), starts = new Map();
  const times = new AsyncLocalStorage();
  // Observe the original provider and lock. Do not read command contents or
  // pause the lock holder. This probe is installed identically in both groups.
  if (metrics) {
    const journal = manager.instance('development').native.shell;
    const start = journal.start.bind(journal), enter = manager.launchLock.run.bind(manager.launchLock);
    journal.start = input => {
      const row = times.getStore(), at = performance.now();
      const result = start(input);
      row.journalMs = performance.now() - at;
      row.preparingAt = performance.now();
      return result;
    };
    manager.launchLock.run = run => {
      const row = times.getStore(), at = performance.now();
      row.preparationMs = at - row.preparingAt;
      return enter(() => {
        row.lockWaitMs = performance.now() - at;
        const acquired = performance.now();
        try { return run(); }
        finally { row.lockedMs = performance.now() - acquired; }
      });
    };
  }
  const runtime = f.ctx.subprocess, spawn = runtime.spawn.bind(runtime);
  runtime.spawn = spec => {
    const id = spec.argv.join(' ').match(/permit-[0-9]+[.]txt/)?.[0];
    const handle = spawn(spec);
    if (id) {
      const list = starts.get(id) ?? [];
      list.push(performance.now()); starts.set(id, list);
    }
    return handle;
  };
  const execute = (n, signal = AbortSignal.timeout(15000), pause = false) => f.ctx.tools.execute({
    agent, name: 'bash', callId: 'probe-' + n, signal, arguments: {
      description: 'Record command ' + n, workdir: directory,
      command: (pause ? 'sleep 1 && ' : '') + 'echo ' + n + ' >> permit-' + n + '.txt',
    },
  });
  const timing = {};
  if (!metrics) f.beforeClose(() => {
    const path = evidencePath('boundary');
    const outputs = Object.fromEntries([...starts.keys()].map(file =>
      [file, existsSync(join(directory, file)) ? readFileSync(join(directory, file), 'utf8') : null]));
    writeFileSync(path, JSON.stringify({ name: t.name, pids, timing, events, starts: Object.fromEntries(starts),
      outputs, stats: manager.operationPermits.stats() }, null, 2));
    t.diagnostic(path);
  });
  return { f, manager, times, execute, pids, directory, events, starts, stopRouter, timing };
}

// Count actual protocol messages independently of permit-cache counters. Do not capture payloads.
function observe(manager) {
  const events = [], requests = new Map();
  for (const id of ids) {
    const { peer, child } = manager.instance(id), send = peer.send.bind(peer);
    const observeMessage = (message, from) => {
      if (message.type === 'request') {
        const method = message.method === 'native.owner.invoke' ? message.value.method : message.method;
        const row = { id, from, method, frame: message.method, request: message.id, at: performance.now() };
        requests.set(message.id, row); events.push(row);
      } else if (message.type === 'response') {
        const row = requests.get(message.id);
        if (row?.method === 'policy') {
          const value = message.value?.value;
          row.policy = value?.promptRevision !== undefined ? 'full' : value?.operationId ? 'operation' : 'unknown';
        }
        if (row) { row.elapsed = performance.now() - row.at; row.failed = !!message.error; requests.delete(message.id); }
      }
    };
    peer.send = message => { observeMessage(message, 'host'); return send(message); };
    child.prependListener('message', frame => observeMessage(typeof frame === 'string' ? JSON.parse(frame) : frame, 'child'));
  }
  return events;
}

function summary(times) {
  const ordered = [...times].sort((a, b) => a - b);
  return { total: times.reduce((total, item) => total + item, 0), median: ordered[Math.floor(times.length / 2)],
    p95: ordered[Math.ceil(times.length * 0.95) - 1], max: ordered.at(-1) };
}

async function collectSql(f, manager, events) {
  for (const id of ids) {
    await manager.state(id);
    const pid = manager.instance(id).child.pid;
    const file = join(f.modules, 'jarvis/process-runtime/permit-sql-' + pid + '.json');
    const measurements = JSON.parse(readFileSync(file, 'utf8'));
    for (const event of events.filter(row => row.id === id && row.from === 'host' &&
      (row.method.startsWith('taskMaterials.permit') || ['policy', 'authorize'].includes(row.method)))) {
      const record = measurements[event.request];
      assert.equal(record?.method, event.method);
      if (event.method.startsWith('taskMaterials.permit')) assert.ok(record.calls.get > 0);
      event.sqlite = record;
    }
  }
}

for (const width of [1, 3]) for (const legacy of [true, false]) {
  test('two-level Worker shell permissions, ' + count + ' commands, concurrency ' + width + (legacy ? ' legacy' : ' reused'),
    { skip, timeout: 180000 }, async t => {
      const { f, manager, times, execute, pids, directory, events, starts } = await startWorker(t, legacy, true);
      const evidence = evidencePath((legacy ? 'legacy-' : 'reused-') + width);
      t.diagnostic(evidence);
      const invocations = [];
      let interval, durationMs;
      const measure = async n => {
        const file = 'permit-' + n + '.txt', row = { file, at: performance.now() };
        invocations.push(row);
        const result = await times.run(row, () => execute(n)).catch(error => {
          row.error = error.message;
          throw error;
        });
        if (result.isError) row.error = String(result.value);
        assert.equal(result.isError, false, JSON.stringify(result));
        assert.equal(result.value.exitCode, 0, JSON.stringify(result));
        assert.equal(starts.get(file)?.length, 1, file);
        row.latency = starts.get(file)[0] - row.at;
        for (const key of ['journalMs','preparationMs','lockWaitMs','lockedMs']) assert.ok(row[key] >= 0, key);
        const written = readFileSync(join(directory, file), 'utf8');
        assert.equal(written, n + '\n');
        row.output = written;
      };
      try {
        const before = performance.now();
        for (let i = 0; i < count; i += width)
          await Promise.all(Array.from({ length: width }, (_, offset) => measure(i + offset)));
        durationMs = performance.now() - before;
        interval = events.slice();
        await collectSql(f, manager, interval);
        assert.equal(starts.size, count);
        for (const method of ['policy', 'authorize', 'taskMaterials.check']) {
          const requests = interval.filter(row => row.id === 'development' && row.method === method);
          assert.equal(requests.length, count, method);
          assert.ok(requests.every(row => row.failed === false), method);
          if (method === 'policy') assert.ok(requests.every(row => row.policy === (legacy ? 'full' : 'operation')));
        }
        const stats = manager.operationPermits.stats();
        assert.equal(stats.requests, legacy ? 0 : 2);
        assert.equal(stats.pending, 0);
        assert.equal(stats.hits + stats.shared, legacy ? 0 : count - 1);
        for (const id of ['root', 'management']) {
          const calls = interval.filter(row => row.id === id && row.method.startsWith('taskMaterials.permit'));
          assert.equal(calls.length, legacy ? count * 2 : 1, id);
          assert.ok(calls.every(row => row.method === (legacy ? 'taskMaterials.permit' : 'taskMaterials.permitScope') && row.failed === false));
        }
        t.diagnostic('request to actual spawn (ms): ' + JSON.stringify(summary(invocations.map(row => row.latency))));
      } finally {
        writeFileSync(evidence, JSON.stringify({ legacy, width, pids, durationMs, events: interval ?? events, invocations, starts: Object.fromEntries(starts),
          stats: manager.operationPermits.stats(), latencyMs: summary(invocations.filter(row => row.latency !== undefined).map(row => row.latency)) }, null, 2));
      }
    });
}

async function until(check, interval = 20) {
  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) {
    if (await check()) return;
    await delay(interval);
  }
  assert.fail('Timed out waiting for the requested operation boundary');
}

function assertLegacyChecks(events) {
  assert.deepEqual(events.filter(row => row.method === 'policy' && row.id === 'development').map(row => row.policy), ['full']);
  for (const id of ['management', 'root']) {
    const calls = events.filter(row => row.id === id && row.method.startsWith('taskMaterials.permit'));
    assert.deepEqual(calls.map(row => row.method), ['taskMaterials.permit', 'taskMaterials.permit']);
    assert.ok(calls.every(row => row.failed === false));
  }
}

async function assertLegacyCommand({ execute, events, starts, directory, manager }) {
  const at = events.length;
  const result = await execute(3);
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.equal(readFileSync(join(directory, 'permit-3.txt'), 'utf8'), '3\n');
  assert.equal(starts.get('permit-3.txt')?.length, 1);
  assert.equal(manager.operationPermits.stats().scopes, 0);
  assertLegacyChecks(events.slice(at));
}

function assertDenied(result, number, { directory, starts }) {
  const file = 'permit-' + number + '.txt';
  assert.equal(starts.has(file), false, file);
  assert.equal(existsSync(join(directory, file)), false, file);
  assert.ok(result.isError || result.error, JSON.stringify(result));
}

for (const action of ['cancel first', 'cancel all', 'disable', 'disconnect']) {
  test('three subscribers waiting for a real owner answer: ' + action, { skip, timeout: 60000 }, async t => {
    const worker = await startWorker(t, false);
    const { f, manager, execute, directory, starts, events } = worker;
    const release = Promise.withResolvers(), owner = manager.instance('management'), original = owner.peer.call.bind(owner.peer);
    f.beforeClose(() => release.resolve());
    let received = false;
    owner.peer.call = async (method, ...args) => {
      const answer = await original(method, ...args);
      if (method === 'taskMaterials.permitScope') {
        received = true;
        await release.promise;
      }
      return answer;
    };
    const controllers = Array.from({ length: 3 }, () => new AbortController());
    const invoke = n => execute(n, controllers[n].signal).catch(error => ({ error }));
    const first = invoke(0);
    await until(() => received);
    const batch = Promise.all([first, invoke(1), invoke(2)]);
    await until(() => manager.operationPermits.stats().shared === 2);
    if (action === 'cancel first') controllers[0].abort();
    if (action === 'cancel all') controllers.forEach(controller => controller.abort());
    if (action === 'disable') await manager.operationPermits.disable();
    if (action === 'disconnect') {
      owner.child.disconnect();
      assert.equal(owner.child.connected, false);
      assert.equal(owner.child.exitCode, null);
    }
    release.resolve();
    const results = await batch;
    for (const [i, result] of results.entries()) {
      if (i === 0 || action !== 'cancel first') assertDenied(result, i, worker);
      else {
        assert.equal(result.isError, false, JSON.stringify(result));
        assert.equal(readFileSync(join(directory, 'permit-' + i + '.txt'), 'utf8'), i + '\n');
        assert.equal(starts.get('permit-' + i + '.txt')?.length, 1);
      }
    }
    const calls = events.filter(row => row.method.startsWith('taskMaterials.permit'));
    assert.ok(calls.every(row => row.method === 'taskMaterials.permitScope'));
    if (action === 'cancel first') assert.deepEqual(calls.map(row => row.id), ['management', 'root']);
    if (action === 'disable') await assertLegacyCommand(worker);
  });
}

test('a delayed real root reply times out without fallback, and cannot authorize a subsequent command',
  { skip, timeout: 60000 }, async t => {
    const worker = await startWorker(t, false);
    const { manager, execute, events, directory, timing } = worker;
    const peer = manager.instance('root').peer, receive = peer.receive.bind(peer);
    let withheld;
    peer.receive = message => {
      // The observer records the real frame on arrival. Hold delivery to ProcessPeer until its timer fires.
      if (!withheld && message.type === 'response' && events.some(row =>
        row.id === 'root' && row.request === message.id && row.method === 'taskMaterials.permitScope')) {
        withheld = message;
        return;
      }
      return receive(message);
    };
    const before = performance.now();
    const result = await execute(0).catch(error => ({ error }));
    timing.deniedMs = performance.now() - before;
    assert.ok(withheld);
    assert.equal(peer.pending.has(withheld.id), false);
    assertDenied(result, 0, worker);
    assert.equal(manager.operationPermits.stats().failures, 1);
    assert.equal(manager.operationPermits.stats().scopes, 0);
    await receive(withheld);
    assert.equal(manager.operationPermits.stats().scopes, 0);
    const next = await execute(1);
    assert.equal(next.isError, false, JSON.stringify(next));
    assert.equal(readFileSync(join(directory, 'permit-1.txt'), 'utf8'), '1\n');
    assertDenied(result, 0, worker);
    const requests = events.filter(row => row.method.startsWith('taskMaterials.permit'));
    assert.ok(requests.every(row => row.method === 'taskMaterials.permitScope'));
    assert.deepEqual(requests.map(row => row.id), ['management', 'root', 'management', 'root']);
  });

for (const action of ['stop', 'stop before commit', 'stop during material fetch', 'stop after disabling reuse', 'disable'])
  test('real shell cannot start when ' + action + ' wins during shell preparation',
  { skip, timeout: 60000 }, async t => {
    const worker = await startWorker(t, false);
    const { f, manager, execute } = worker;
    const legacy = action === 'stop after disabling reuse';
    if (legacy) {
      const first = await execute(6);
      assert.equal(first.isError, false, JSON.stringify(first));
      assert.equal(readFileSync(join(worker.directory, 'permit-6.txt'), 'utf8'), '6\n');
      assert.equal(manager.operationPermits.stats().requests, 2);
      await manager.operationPermits.disable();
      assert.equal(manager.operationPermits.stats().scopes, 0);
    }
    const before = worker.events.length;
    const release = Promise.withResolvers();
    let preparing = false;
    f.beforeClose(() => release.resolve());
    if (action === 'stop during material fetch') {
      manager.taskMaterials = async input => {
        preparing = true;
        await release.promise;
        return { requirements: input.declaredRequirements, facts: [] };
      };
    } else {
      const shell = f.ctx.shell, original = shell.execute.bind(shell);
      shell.execute = async spec => {
        preparing = true;
        await release.promise;
        return original(spec);
      };
    }
    const pending = execute(0).catch(error => ({ error }));
    await until(() => preparing);
    if (legacy) assertLegacyChecks(worker.events.slice(before));
    if (action.startsWith('stop')) {
      const state = await manager.state('root');
      const workRef = state.events.items[0].workRef;
      const { targetToken } = await manager.gateway('root', { operation: 'query', input: { operation: 'get', workRef } });
      assert.ok(targetToken);
      const db = new DatabaseSync(join(manager.instance('root').config.stateDir, 'orchestrator.sqlite'), { readOnly: true });
      f.beforeClose(() => db.close());
      const get = db.prepare('SELECT value FROM ticket WHERE id = ?');
      const cancelled = () => {
        const ticket = JSON.parse(get.get(state.tickets[0].id).value);
        return Boolean(ticket.cancellation || ticket.ended?.outcome === 'stopped');
      };
      assert.equal(cancelled(), false);
      const holdRouter = action === 'stop before commit' || legacy;
      if (!holdRouter) worker.stopRouter.resolve();
      const text = 'Stop this isolated shell task';
      const start = performance.now();
      const result = await manager.gateway('root', { operation: 'submit', input: { operation: 'stop', targetToken,
        request: { quote: text, summary: text } }, origin: { conversationId: 'process:root', userMessageId: 'permit-stop',
        selectedWorkRef: workRef, source: 'user', text, at: new Date().toISOString() } });
      const queued = performance.now();
      assert.equal(result.status, 'queued');
      Object.assign(worker.timing, { queueMs: queued - start, routerHeld: holdRouter });
      if (holdRouter) {
        // The host has accepted the user's stop, but the Router hasn't changed the ticket yet.
        assert.equal(cancelled(), false);
        release.resolve();
        assertDenied(await pending, 0, worker);
        if (!legacy) {
          assertDenied(await execute(1).catch(error => ({ error })), 1, worker);
          await manager.operationPermits.disable();
          assertDenied(await execute(2).catch(error => ({ error })), 2, worker);
        }
        worker.stopRouter.resolve();
      }
      await until(cancelled, 2);
      worker.timing.observedCommitMs = performance.now() - start;
      t.diagnostic(JSON.stringify(worker.timing));
    } else {
      await manager.operationPermits.disable();
    }
    release.resolve();
    assertDenied(await pending, 0, worker);
    if (action === 'disable') await assertLegacyCommand(worker);
  });

test('disabling reuse after a real shell starts preserves one receipt and never replays the command',
  { skip, timeout: 60000 }, async t => {
    const worker = await startWorker(t, false);
    const { manager, execute, starts, directory } = worker;
    const pending = execute(0, undefined, true);
    await until(() => starts.has('permit-0.txt'));
    assert.equal(existsSync(join(directory, 'permit-0.txt')), false);
    await manager.operationPermits.disable();
    const result = await pending;
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.value.exitCode, 0);
    assert.equal(readFileSync(join(directory, 'permit-0.txt'), 'utf8'), '0\n');
    await assertLegacyCommand(worker);
    assert.equal(starts.get('permit-0.txt')?.length, 1);
  });

test('each cached shell admission rechecks its own missing, expired and restored material at launch',
  { skip, timeout: 60000 }, async t => {
    const worker = await startWorker(t, false);
    const { f, manager, execute, starts, directory } = worker;
    const resource = join(directory, 'required.txt');
    const required = { id: 'input', resource, kind: 'artifact', operation: 'execute', tool: 'bash', required: true,
      targetInstanceId: 'development', description: 'Local input for this command', maxAgeMs: 1500 };
    let round = 0, deadline;
    manager.taskMaterials = input => {
      assert.equal(input.invocation.tool, 'bash');
      assert.deepEqual(input.targetInstanceIds, ['development']);
      const n = round++;
      if (n === 0) {
        assert.equal(existsSync(resource), false);
        return { requirements: [required], facts: [] };
      }
      if (n === 1) return { requirements: [], facts: [] }; // Cannot erase an already-bound prerequisite.
      assert.equal(readFileSync(resource, 'utf8'), 'ready');
      const now = Date.now();
      const fact = { requirementId: required.id, resource, targetInstanceId: 'development', state: 'verified',
        observedAt: new Date(now).toISOString(), source: 'host', principal: 'fixture' };
      if (n === 2 || n === 3) {
        deadline = now + (n === 2 ? 700 : required.maxAgeMs);
        if (n === 2) fact.expiresAt = new Date(deadline).toISOString();
        return { requirements: [required], facts: [fact] };
      }
      const expired = new Date(now - 1).toISOString();
      return {
        requirements: [required, { ...required, id: 'optional', required: false }, { ...required, id: 'other-tool', tool: 'pwsh' }],
        facts: [fact, { ...fact, requirementId: 'optional', expiresAt: expired }, { ...fact, requirementId: 'other-tool', expiresAt: expired }],
      };
    };
    const shell = f.ctx.shell, original = shell.execute.bind(shell), delayed = [];
    shell.execute = async spec => {
      if (deadline) {
        delayed.push(round - 1);
        await delay(Math.max(0, deadline - Date.now() + 20));
        deadline = undefined;
      }
      return original(spec);
    };
    for (let n = 0; n < 4; n++) {
      if (n === 2) writeFileSync(resource, 'ready');
      assertDenied(await execute(n).catch(error => ({ error })), n, worker);
    }
    assert.deepEqual(delayed, [2, 3]);
    const restored = await execute(4);
    assert.equal(restored.isError, false, JSON.stringify(restored));
    assert.equal(starts.get('permit-4.txt')?.length, 1);
    assert.equal(readFileSync(join(directory, 'permit-4.txt'), 'utf8'), '4\n');
    assert.equal(round, 5);
    assert.equal(manager.operationPermits.stats().requests, 2);
  });

test('a newly bound required material invalidates an older command still in shell preparation', { skip, timeout: 60000 }, async t => {
  const worker = await startWorker(t, false);
  const { f, manager, execute, directory } = worker;
  const release = Promise.withResolvers(), shell = f.ctx.shell, original = shell.execute.bind(shell);
  let preparing = false;
  f.beforeClose(() => release.resolve());
  shell.execute = async spec => {
    if (!preparing) {
      preparing = true;
      await release.promise;
    }
    return original(spec);
  };
  const old = execute(0).catch(error => ({ error }));
  await until(() => preparing);
  const required = { id: 'new-input', resource: join(directory, 'missing.txt'), kind: 'artifact',
    operation: 'execute', tool: 'bash', required: true, targetInstanceId: 'development', description: 'Required release input' };
  manager.taskMaterials = () => ({ requirements: [required], facts: [] });
  assertDenied(await execute(1).catch(error => ({ error })), 1, worker);
  release.resolve();
  assertDenied(await old, 0, worker);
  assert.equal(manager.operationPermits.stats().requests, 2);
});
