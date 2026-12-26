import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkSync } from 'proper-lockfile';
import { controlledNativeFactory } from './controlled-native-fixture.mjs';
import { DshBridge } from './dsh-bridge.mjs';
import { concludePreparation, concludedPreparationValid } from './preparation-deadline.mjs';
import { ProcessManager } from './manager.mjs';
import { available, nativeFixture } from './native-host-fixture.mjs';

function* saveSummary(callId, summary) {
  const args = JSON.stringify({ summary });
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id: callId, name: 'delegation_prepare', argumentsDelta: args };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'delegation_prepare', arguments: args } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

function inlineRequest(mode) {
  const sessionKey = 'delegation:' + mode, requestId = 'prepare:' + mode;
  const card = { inlineCardComplete: true, inlineContextComplete: true, source: { text: 'Read', chars: 4 },
    assignment: { text: 'Check', chars: 5 }, source_inputs: [{ text: 'All', chars: 3 }], ancestor_constraints: [] };
  if (mode === 'truncated') card.source_inputs[0].chars++;
  if (mode === 'paged') card.inlineContextComplete = false;
  const inlineBinding = createHash('sha256').update(JSON.stringify([sessionKey, requestId, card])).digest('hex');
  if (mode === 'changed') card.assignment.text = 'Other';
  return { role: 'jarvis', sessionKey, requestId, text: JSON.stringify({ ...card, inlineBinding }), systemPrompt: 'Prepare the task.' };
}

test('only this turn’s complete server card allows a first-step conclusion and requires a durable acknowledgement', () => {
  for (const mode of ['complete', 'truncated', 'paged', 'changed', 'replayed', 'compacted', 'edited', 'flag']) {
    const input = inlineRequest(mode);
    if (mode === 'replayed') input.text = inlineRequest('other').text;
    if (mode === 'flag') input.text = '{"inlineCardComplete":true,"inlineContextComplete":true}';
    const turn = 1, step = 1, callId = 'save', name = 'delegation_prepare', summary = 'Check the file', args = JSON.stringify({ summary });
    const events = [];
    const append = (type, data, sourceEventSeqs) => events.push({ type, data, seq: events.length, sourceEventSeqs });
    append('turn/start', { turn });
    append('user/message', { id: 'initial', content: [{ type: 'text', text: mode === 'edited' ? 'partial' : input.text }] });
    if (mode === 'compacted') append('compaction/start', {});
    append('assistant/message', { turn, step, message: { content: [{ type: 'tool-call', id: callId, name, arguments: args }] } });
    const callSeq = events.length;
    append('tool/call', { turn, step, callId, name, arguments: args });
    const agent = { status: 'running', id: 'session', session: { id: 'session', snapshotEvents: () => events }, inbox: { nextTurn: [], nextStep: [] } };
    const active = { input, agent, admittedTurn: turn, controller: new AbortController(), binding: { sessionId: agent.id },
      row: { messageId: 'initial' }, preparation: { attempts: 1, successes: 1, lastSaved: { callId, summary } } };
    const bridge = { invocations: new Map(), jobRegistries: [], rememberJobs() {}, ownedTurnInputs: () => true };
    let concluded = false;
    concludePreparation(bridge, active, { callId, signal: active.controller.signal, concludeTurn() { concluded = true; } });
    assert.equal(concluded, mode === 'complete', mode);
    if (!concluded) continue;
    agent.status = 'idle';
    append('tool/result', { turn, step, message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId },
      isError: false, content: [{ type: 'text', text: '{"prepared":true}' }] } }, [callSeq]);
    append('turn/end', { turn, reason: { kind: 'completed' } });
    assert.equal(concludedPreparationValid(bridge, active), true);
    events.at(-2).data.message.content[0].text = '{"prepared":true,"extra":true}';
    assert.equal(concludedPreparationValid(bridge, active), false);
    events.splice(-2, 1);
    assert.equal(concludedPreparationValid(bridge, active), false);
  }
});

test('installed DSH saves an inline task in one model step with no context reads', { skip: !available, timeout: 15000 }, async t => {
  const host = await nativeFixture(t, { managementOnly: true, inherited: [], local: [], allowedTools: [] });
  const request = inlineRequest('complete'), calls = [];
  const bridge = new DshBridge(host.ctx, host.config, async call => {
    calls.push(call.name);
    return { prepared: true };
  });
  host.beforeClose(() => bridge.close());
  let steps = 0;
  host.setResponder(async function* (options) {
    if (++steps > 1) return yield { type: 'finish', reason: { kind: 'stop' } };
    assert.ok(options.messages.some(message => message.content.some(block => block.text === request.text)));
    yield* saveSummary('save', 'Check the file');
  });
  const result = await bridge.run(request);
  assert.equal(result.status, 'complete', result.error);
  assert.deepEqual(calls, ['delegation_prepare']);
  assert.equal(steps, 1);
  assert.deepEqual(await bridge.run(request), result);
});

// Fire the actual bridge timers at the model boundary. DSH and its persistence keep their own clock.
function deadlines(t, shortenDrain, preparation = false) {
  const schedule = globalThis.setTimeout;
  const expected = preparation ? 120_000 : 90_000;
  let expire, expired = false;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (shortenDrain && expired && ms === 10_000) return schedule(fn, 5, ...args);
    const handle = schedule(fn, ms, ...args);
    if (ms === expected && !expire) {
      expire = () => { clearTimeout(handle); expired = true; fn(...args); };
    }
    return handle;
  });
  return () => { assert.ok(expire); expire(); };
}

test('a completed ordinary chat can be read again when its final progress update times out', { skip: !available, timeout: 10_000 }, async t => {
  const host = await nativeFixture(t, { managementOnly: true, inherited: [], local: [], allowedTools: [] });
  const bridge = new DshBridge(host.ctx, { ...host.config, instanceId: 'root' }, async () => assert.fail('Unexpected tool'));
  const request = { role: 'jarvis', sessionKey: 'jarvis', requestId: 'ordinary-final-preview', text: 'Read the marker.', systemPrompt: 'Reply with its text.' };
  const text = 'The marker is ready.';
  const publish = Promise.withResolvers(), release = Promise.withResolvers();
  host.beforeClose(() => { release.resolve(); return bridge.close(); });
  host.setResponder(async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const expire = deadlines(t);
  const running = bridge.run(request, { onProgress: () => { publish.resolve(); return release.promise; } });
  try {
    await publish.promise;
    const agent = bridge.sessions.get(request.sessionKey).agent;
    await agent.whenIdle();
    await host.ctx.sessionPersistence.flush();
    // The preview can start while the model is still writing its final message.
    await t.waitFor(() => assert.equal(Object.values(JSON.parse(readFileSync(bridge.file, 'utf8')).requests)[0]?.state, 'settled'));
    expire();
  } finally { release.resolve(); }
  assert.match((await running).error, /deadline/);
  assert.deepEqual(await bridge.run(request), { status: 'complete', text });
  assert.equal(host.modelCalls.length, 1);
});

test('only drained native preparation deadlines carry a confirmed business save or permission for a fresh attempt', { skip: !available, timeout: 30_000 }, async t => {
  const host = await nativeFixture(t, { managementOnly: true, inherited: [], local: [], allowedTools: [] });
  const { DshBridge } = await import(pathToFileURL(join(host.modules, 'jarvis/process-runtime/dsh-bridge.mjs')));
  const callbacks = [];
  let acknowledge = true, holdRead;
  const bridge = new DshBridge(host.ctx, host.config, async call => {
    callbacks.push(call);
    if (call.name === 'delegation_context_read' && holdRead) { holdRead.entered.resolve(); await holdRead.release.promise; }
    return { prepared: acknowledge };
  });
  host.beforeClose(() => bridge.close());
  const scenarios = [
    { name: 'original-confirmed-save', save: true, expected: 'prepared' },
    { name: 'retry-confirmed-save', save: true, retry: true, expected: 'prepared' },
    { name: 'no-save', expected: 'empty' },
    { name: 'owner-cancel-before-timeout', save: true, cancelBefore: true },
    { name: 'native-cancel-before-timeout', save: true, nativeCancel: true },
    { name: 'owner-cancel-while-draining', save: true, cancelAfter: true },
    { name: 'model-still-running', save: true, hang: true },
    { name: 'independent-tool-still-running', save: true, read: true },
    { name: 'registered-job-still-running', save: true, job: true },
    { name: 'unacknowledged-save', save: true, rejected: true },
    { name: 'manual-save-without-model-call', manual: true },
    { name: 'wrong-native-call-source', save: true, wrongSource: true },
  ];
  for (const scenario of scenarios) await t.test(scenario.name, async s => {
    const summary = '  Preserve the original parent assignment.  ', nativeCallId = 'call-' + scenario.name;
    const hash = createHash('sha256').update(JSON.stringify([scenario.name, 2])).digest('hex');
    const sessionKey = scenario.retry ? 'delegation-retry:' + hash : 'delegation:' + scenario.name;
    const requestId = scenario.retry ? 'prepare-retry:' + hash : 'prepare:' + scenario.name;
    const input = { sessionKey, requestId, role: 'jarvis', text: 'Prepare this fixed request', systemPrompt: 'Call delegation_prepare with the original scope.' };
    const requestHash = createHash('sha256').update(JSON.stringify([input.role, input.text, input.systemPrompt])).digest('hex');
    const lookup = { sessionKey, requestId, requestHash };
    const expire = deadlines(s, scenario.hang, true), entered = Promise.withResolvers(), release = Promise.withResolvers();
    acknowledge = !scenario.rejected;
    let steps = 0;
    host.setResponder(async function* (options) {
      assert.deepEqual(options.tools.map(tool => tool.name).sort(), ['delegation_context_read', 'delegation_prepare']);
      if (++steps === 1 && scenario.save) return yield* saveSummary(nativeCallId, summary);
      entered.resolve();
      if (scenario.hang) await release.promise;
      else if (!options.signal.aborted) await new Promise(done => options.signal.addEventListener('abort', done, { once: true }));
    });
    const running = bridge.run(input);
    await entered.promise;
    const active = bridge.active.get(sessionKey), agent = active.agent;
    assert.equal(bridge.preparationReceipt(lookup), null);
    let manualRead, jobs;
    try {
      if (scenario.manual) {
        assert.equal((await host.execute('delegation_prepare', { summary }, agent)).isError, false);
      }
      if (scenario.read) {
        holdRead = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
        manualRead = host.execute('delegation_context_read', { section: 'source' }, agent);
        await holdRead.entered.promise;
      }
      if (scenario.job) {
        jobs = { list: () => [{ id: 'unfinished-job', owner: agent.id, status: 'running' }] };
        bridge.jobRegistries.add(jobs);
      }
      if (scenario.wrongSource) {
        const snapshot = agent.session.snapshotEvents.bind(agent.session);
        s.mock.method(agent.session, 'snapshotEvents', (...args) => snapshot(...args).map(
          event => event.type === 'tool/result' ? { ...event, sourceEventSeqs: [0] } : event));
      }
      if (scenario.cancelBefore) assert.equal(bridge.cancel({ sessionKey, requestId }).cancelled, true);
      if (scenario.nativeCancel) agent.cancel({ kind: 'parent' });
      expire();
      if (scenario.cancelAfter) assert.equal(bridge.cancel({ sessionKey, requestId }).cancelled, false);
      const outcome = await running;
      assert.equal(outcome.status, 'failed');
      assert.match(outcome.error, /deadline exceeded/);
      assert.equal(active.binding.blocked, true);
      if (scenario.hang) {
        assert.equal(bridge.active.get(sessionKey), active);
        await assert.rejects(bridge.run({ ...input, requestId: 'other' }), /active request/);
        release.resolve(); await active.done;
      }
      const { events } = await host.ctx.sessionController.inspect(agent.id);
      const end = events.findLast(event => event.type === 'turn/end');
      assert.equal(end.data.reason.kind, 'aborted');
      const sessionCalls = callbacks.filter(call => call.sessionKey === sessionKey && call.name === 'delegation_prepare');
      assert.equal(sessionCalls.length, Number(Boolean(scenario.save || scenario.manual)));
      if (scenario.save) {
        const call = events.find(event => event.type === 'tool/call' && event.data.name === 'delegation_prepare');
        assert.deepEqual(sessionCalls[0].preparationCall, { sessionId: agent.id, turn: end.data.turn, callId: call.data.callId });
      }
      if (scenario.manual) assert.equal(sessionCalls[0].preparationCall, undefined);
      if (scenario.expected) {
        const expected = { kind: scenario.expected, sessionKey, requestId, sessionId: agent.id, turn: end.data.turn };
        if (scenario.save) Object.assign(expected, { callId: sessionCalls[0].preparationCall.callId, summary: summary.trim() });
        assert.deepEqual(outcome.preparationDeadline, expected);
        assert.equal(end.data.reason.reason.kind, 'hook');
      } else assert.equal(outcome.preparationDeadline, undefined);
      const stateBytes = readFileSync(bridge.file), modified = statSync(bridge.file, { bigint: true }).mtimeNs;
      const modelCalls = host.modelCalls.length, sessionCount = bridge.sessions.size;
      assert.deepEqual(bridge.preparationReceipt(lookup), outcome.preparationDeadline ?? null);
      for (const other of [{ ...lookup, requestHash: '0'.repeat(64) }, { ...lookup, requestId: 'prepare:other' },
        { ...lookup, sessionKey: 'delegation:missing', requestId: 'prepare:missing' }, { ...lookup, instanceId: 'other' }])
        assert.equal(bridge.preparationReceipt(other), null);
      assert.deepEqual(readFileSync(bridge.file), stateBytes);
      assert.equal(statSync(bridge.file, { bigint: true }).mtimeNs, modified);
      assert.equal(host.modelCalls.length, modelCalls); assert.equal(bridge.sessions.size, sessionCount);
      assert.deepEqual(await bridge.run(input), outcome);
      if (!scenario.retry) assert.match((await bridge.run({ ...input, requestId: 'new' })).error, /quarantined/);
    } finally {
      release.resolve(); holdRead?.release.resolve();
      await manualRead; holdRead = undefined;
      if (jobs) bridge.jobRegistries.delete(jobs);
    }
  });
  const token = 'f'.repeat(64);
  for (const [role, requestId] of [['jarvis', 'wrong-id'], ['worker', 'prepare-retry:' + token]]) {
    await assert.rejects(bridge.run({ role, requestId, sessionKey: 'delegation-retry:' + token, text: 'x', systemPrompt: 'x' }), /retry binding/);
  }
});

for (const loss of ['inline', 'none', 'kill', 'disconnect', 'stop', 'late settlement']) test(loss === 'inline' ? 'private child-process IPC saves a complete card in step one and routes the original command once'
  : loss === 'none' ? 'private child-process IPC persists the retry save and submits the original command to Router once'
  : loss === 'late settlement' ? 'the child recovers a late host settlement after its real session.run IPC timer expires'
  : loss === 'stop' ? 'an authenticated child stop during a dropped reply fences the saved summary on restart'
  : 'dropped IPC replies reconcile a drained retry and a saved summary after child ' + loss, { skip: !available, timeout: loss === 'kill' ? 55_000 : 35_000 }, async t => {
  const inline = loss === 'inline', late = loss === 'late settlement', lost = !inline && loss !== 'none' && !late;
  const host = await nativeFixture(t, { managementOnly: true, inherited: [], local: [], allowedTools: [] });
  const directory = resolve('.artifacts/delegation/preparation-deadline-ipc');
  mkdirSync(directory, { recursive: true });
  const rootDir = mkdtempSync(join(directory, 'run-')), timers = new Map(), calls = [], modelSteps = new Map(), lookups = [], dropped = [];
  t.diagnostic('Isolated preparation IPC evidence: ' + rootDir);
  const goal = 'Check the fixture marker under the original assignment.';
  const instances = ['parent', 'child'].map(id => ({ instanceId: id, organizationName: id, brainName: id,
    stateDir: join(rootDir, id, 'state'), workspace: join(rootDir, id, 'work'), model: host.config.model,
    workerTools: ['read'], maxWorkers: 1, ...(id === 'parent' ? { children: ['child'] } : { parents: ['parent'] }) }));
  let candidates = 0, workers = 0;
  const native = controlledNativeFactory(async ({ config, text, policy, tool }) => {
    if (!text.startsWith('{')) return;
    const card = JSON.parse(text);
    if (policy.role === 'orchestrator' && card.kind === 'candidate') {
      assert.equal(config.instanceId, 'child'); candidates++;
      await tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id,
        title: 'Check the fixture marker', worktree_name: 'fixture-check', acknowledgement: 'Accepted the original bounded task.' }] });
    } else if (policy.role === 'worker' && card.ticket_id) {
      workers++;
      await tool('orchestrator_report', { state: 'blocked', summary: 'Waiting for the fixture marker.' });
    }
  });
  const manager = new ProcessManager(host.ctx, { rootDir, instances }, { nativeFactory: native.factory,
    ...(lost || late ? { entry: fileURLToPath(new URL('./preparation-receipt-fixture-child.mjs', import.meta.url)) } : {}), bridgeFactory: (config, relay) => {
    const bridge = new DshBridge(host.ctx, config, async call => {
      const result = await relay(call); calls.push({ call, result }); return result;
    });
    // Capture just the deadline being installed synchronously for this exact IPC request.
    const run = bridge.run.bind(bridge);
    bridge.run = (input, options) => {
      const schedule = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => {
        const handle = schedule(fn, ms, ...args);
        if (ms === 120_000) timers.set(input.sessionKey, () => { clearTimeout(handle); fn(...args); });
        return handle;
      };
      try { return run(input, options); } finally { globalThis.setTimeout = schedule; }
    };
    const read = bridge.preparationReceipt.bind(bridge);
    bridge.preparationReceipt = input => {
      const receipt = read(input);
      lookups.push({ request: input, receipt, generation: manager.instance(config.instanceId).generation });
      return receipt;
    };
    return bridge;
  } });
  host.beforeClose(() => manager.close());
  let modelError;
  host.setResponder(async function* (options) {
    try {
      const child = manager.instance('child'), binding = [...child.bridge.sessions.values()].find(row => row.sessionId === options.sessionId);
      assert.ok(binding);
      assert.deepEqual(options.tools.map(tool => tool.name).sort(), ['delegation_context_read', 'delegation_prepare']);
      const step = (modelSteps.get(binding.sessionKey) ?? 0) + 1; modelSteps.set(binding.sessionKey, step);
      if (inline && step === 1) {
        const { text } = child.bridge.active.get(binding.sessionKey).input;
        const card = JSON.parse(text);
        assert.equal(card.inlineContextComplete, true);
        assert.equal(card.source.text, goal);
        assert.equal(card.assignment.text, goal);
        assert.ok(options.messages.some(message => message.content.some(block => block.text === text)));
        return yield* saveSummary('inline-save', goal);
      }
      if (binding.sessionKey.startsWith('delegation-retry:') && step === 1) {
        const card = JSON.parse(child.bridge.active.get(binding.sessionKey).input.text);
        assert.equal(card.inlineCardComplete, true);
        assert.equal(card.inlineContextComplete, false);
        assert.equal(card.assignment.chars, request.taskContext.assignment.length);
        return yield* saveSummary('retry-save', goal);
      }
      if (late && binding.sessionKey.startsWith('delegation-retry:')) {
        const requestId = child.bridge.active.get(binding.sessionKey).input.requestId;
        child.child.send({ type: 'expire-dropped-preparation-response', requestId });
        // Keep the real turn open until its business child has read the old bridge's still-pending ledger.
        await t.waitFor(() => assert.ok(lookups.some(query => query.request.requestId === requestId && query.receipt === null)), { timeout: 5000 });
      }
      assert.ok(timers.has(binding.sessionKey));
      timers.get(binding.sessionKey)();
      if (!options.signal.aborted) await new Promise(done => options.signal.addEventListener('abort', done, { once: true }));
    } catch (error) { modelError = error; throw error; }
  });
  await manager.start('parent'); await manager.start('child');
  const pids = manager.status().instances.map(row => row.pid);
  assert.equal(new Set([process.pid, ...pids]).size, 3);
  const owner = manager.instance('child'), originalGeneration = owner.generation;
  let crash, staleLookup, stopRequest;
  if (lost) {
    const send = owner.peer.send.bind(owner.peer);
    staleLookup = owner.peer.handlers['session.preparationReceipt'];
    owner.peer.send = message => {
      if (message.type === 'request' && message.method === 'close' && stopRequest) {
        send(message);
        owner.child.send({ type: 'expire-dropped-preparation-response', requestId: stopRequest });
        return;
      }
      const proof = message.type === 'response' && message.value?.preparationDeadline;
      if (!proof) return send(message);
      dropped.push(proof.kind);
      if (proof.kind === 'empty') owner.child.send({ type: 'expire-dropped-preparation-response', requestId: proof.requestId });
      else {
        assert.equal(owner.child.pid, pids[1]);
        if (loss === 'stop') {
          stopRequest = proof.requestId; crash = manager.stop('child');
        } else {
          crash = owner.exited;
          if (loss === 'kill') owner.child.kill();
          else owner.child.disconnect();
        }
      }
    };
  }
  const parent = manager.instance('parent'), request = {
    targetInstanceId: 'child', delegationId: 'ipc-prepare', parentTicketId: 'ticket-parent', parentAssignmentId: 'assignment-parent',
    parentDecisionId: 'decision-parent', operation: 'submit', commandId: 'original-command', text: goal, tools: ['read'], path: ['parent'],
    // Force paging so the retry still reaches its post-save deadline. A complete
    // inline delivery concludes before the second model step that fires this timer.
    taskContext: { scope: goal, strength: 'explicit', assignment: inline ? goal : goal + '\n' + 'Supporting evidence.\n'.repeat(1600),
      source: { triggerId: 'parent-trigger', kind: 'jarvis', actor: { source: 'jarvis', id: 'fixture' }, human: true, at: '2026-01-01T00:00:00.000Z', text: goal } },
  };
  const submit = () => manager.delegate(parent, parent.generation, request);
  assert.equal((await submit()).status, 'pending');
  let child;
  for (let i = 0; i < 300; i++) {
    if (crash) {
      await crash; crash = undefined;
      // A killed Core cannot release its real 30s state-directory lease.
      if (loss === 'kill') {
        const until = Date.now() + 35_000;
        while (checkSync(instances[1].stateDir, { stale: 30_000 })) {
          assert.ok(Date.now() < until, 'the killed business owner retained its state-directory lease');
          await delay(200);
        }
      }
      await manager.start('child'); pids.push(owner.child.pid);
    }
    try { child = await manager.state('child'); } catch (error) { if (crash) continue; throw error; }
    if (modelError) throw modelError;
    if (native.errors.length) throw native.errors[0];
    if (['failed', 'blocked', 'stopped'].includes(child.delegations.incoming[0]?.status)) break;
    await delay(25);
  }
  if (loss === 'stop') {
    assert.ok(['stopped', 'failed'].includes(child.delegations.incoming[0]?.status), JSON.stringify(child.delegations.incoming));
    assert.equal(child.tickets.length, 0); assert.equal(workers, 0); assert.equal(candidates, 0);
    assert.deepEqual(dropped, ['empty', 'prepared']); assert.deepEqual(lookups.map(query => query.receipt?.kind), ['empty']);
    assert.deepEqual([...modelSteps.values()], [1, 2]); assert.notEqual(owner.generation, originalGeneration);
    writeFileSync(join(rootDir, 'result.json'), JSON.stringify({ pids, calls, dropped, lookups, candidates, workers, ticketCount: child.tickets.length }, null, 2));
    return;
  }
  assert.equal(child.delegations.incoming[0]?.status, 'blocked', JSON.stringify(child.delegations.incoming));
  assert.equal(child.tickets.length, 1);
  assert.equal(workers, 1); assert.equal(candidates, 1);
  assert.equal((await submit()).ticketId, child.tickets[0].id);
  const db = new DatabaseSync(join(instances[1].stateDir, 'orchestrator.sqlite'), { readOnly: true });
  let row;
  try {
    const rows = db.prepare("SELECT value FROM kv WHERE key LIKE 'process-delegation:in:%'").all();
    assert.equal(rows.length, 1); row = JSON.parse(rows[0].value);
  } finally { db.close(); }
  assert.equal(row.phase, 'routed'); assert.equal(row.preparation.number, inline ? 1 : 2);
  assert.deepEqual(Object.keys(row.commands), ['original-command']); assert.equal(row.summary, goal);
  assert.equal(calls.length, 1); assert.deepEqual(calls[0].result, { prepared: true });
  assert.deepEqual(row.preparation.saved.call, calls[0].call.preparationCall);
  const persisted = JSON.parse(readFileSync(join(instances[1].stateDir, 'dsh-bridge-state.json'), 'utf8'));
  if (inline) {
    assert.deepEqual([...modelSteps.values()], [1]);
    assert.equal(calls[0].call.name, 'delegation_prepare');
    assert.deepEqual(Object.values(persisted.requests).map(saved => saved.result.status), ['complete']);
    assert.equal(row.preparation.completedNormally, true);
    assert.deepEqual(lookups, []);
    return;
  }
  const evidence = Object.values(persisted.requests).map(saved => saved.result.preparationDeadline);
  assert.deepEqual(evidence.map(item => item.kind), ['empty', 'prepared']);
  assert.notEqual(evidence[0].sessionId, evidence[1].sessionId);
  assert.equal(evidence[1].sessionId, row.preparation.saved.call.sessionId);
  assert.equal(evidence[1].turn, row.preparation.saved.call.turn);
  assert.equal(evidence[1].callId, row.preparation.saved.call.callId);
  assert.ok(Object.values(persisted.sessions).every(session => session.blocked));
  if (lost) {
    assert.deepEqual(dropped, ['empty', 'prepared']);
    assert.deepEqual(lookups.map(query => query.receipt), evidence);
    assert.equal(lookups[0].generation, originalGeneration); assert.equal(lookups[1].generation, owner.generation);
    assert.notEqual(owner.generation, originalGeneration); assert.equal(new Set(pids).size, 3);
    assert.equal(staleLookup(lookups[1].request), null);
  } else if (late) {
    assert.equal(lookups[0].receipt, null);
    assert.deepEqual(lookups.at(-1).receipt, evidence[1]);
    assert.ok(lookups.every(q => q.request.requestId === evidence[1].requestId && q.generation === originalGeneration));
    assert.equal(owner.generation, originalGeneration);
  } else assert.deepEqual(lookups, []);
  assert.deepEqual([...modelSteps.values()], [1, 2]);
  writeFileSync(join(rootDir, 'result.json'), JSON.stringify({ pids, calls, evidence, dropped, lookups, candidates, workers,
    commandIds: Object.keys(row.commands), ticketId: child.tickets[0].id, triggerId: row.commands['original-command'].trigger.id }, null, 2));
});

test('installed DSH checkpoint replacements preserve the admitted turn, tool chain and deadline proof',
  { skip: !available, timeout: 20000 }, async t => {
    const host = await nativeFixture(t, { managementOnly: true, inherited: [], local: [], allowedTools: [] });
    const { DshBridge } = await import(pathToFileURL(join(host.modules, 'jarvis/process-runtime/dsh-bridge.mjs')));
    const { TokenMeter } = await host.load('@deepseek-ai/dsh-token-meter');
    const { BasicCompactionEngine } = await host.load('@deepseek-ai/dsh-compaction-basic');
    new TokenMeter(host.ctx);
    const engine = new BasicCompactionEngine(host.ctx, { auto: false });
    const calls = [];
    const bridge = new DshBridge(host.ctx, host.config, async call => {
      calls.push(call);
      return call.name === 'delegation_context_read' ? { text: 'Original scope' } : { prepared: call.sessionKey !== 'delegation:unconfirmed' };
    });
    host.beforeClose(() => bridge.close());
    for (const mode of ['saved', 'empty', 'prepared', 'unconfirmed', 'tampered']) await t.test(mode, async s => {
      const directSave = mode === 'prepared' || mode === 'unconfirmed';
      const input = { role: 'jarvis', sessionKey: 'delegation:' + mode, requestId: 'prepare:' + mode,
        text: 'Original material '.repeat(1000), systemPrompt: 'Prepare the original task.' };
      const expire = deadlines(s, false, true);
      let active, step = 0, summaries = 0;
      // Use the installed meter, compactor, surface replacement, loop and persistence. Only model output is controlled.
      host.setResponder(async function* (options) {
        if (options.purpose === 'compaction') {
          const text = 'Scope '.repeat(++summaries === 1 ? 500 : 1);
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text };
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          return yield { type: 'finish', reason: { kind: 'stop' } };
        }
        active = bridge.active.get(input.sessionKey);
        const { agent } = active;
        if (++step === 1) {
          for (const source of ['superjarvis-process', 'compact-checkpoint']) {
            const selected = agent.session.snapshotEvents().findLast(event => event.data.source?.kind === source);
            await engine.compactRegion(selected.seq, selected.seq, agent, options.signal);
          }
          if (directSave) return yield* saveSummary('save', 'Original scope');
          const id = 'read-' + mode, name = 'delegation_context_read', args = JSON.stringify({ section: 'source' });
          yield { type: 'block-start', index: 0, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args };
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } };
          return yield { type: 'finish', reason: { kind: 'tool-calls' } };
        }
        if (mode === 'saved' && step === 2) return yield* saveSummary('save', 'Original scope');
        if (mode === 'tampered') {
          const snapshot = agent.session.snapshotEvents.bind(agent.session);
          s.mock.method(agent.session, 'snapshotEvents', (...args) => snapshot(...args).map(event =>
            event.data.source?.kind === 'compact-checkpoint' ? { ...event, sourceEventSeqs: [0] } : event));
        }
        expire();
        if (!options.signal.aborted) await new Promise(done => options.signal.addEventListener('abort', done, { once: true }));
      });
      const result = await bridge.run(input);
      assert.equal(summaries, 2, result.error);
      const { events } = await host.ctx.sessionController.inspect(active.agent.id);
      const ownCalls = calls.filter(call => call.sessionKey === input.sessionKey);
      assert.deepEqual(ownCalls.map(call => call.name), directSave ? ['delegation_prepare'] : mode === 'saved'
        ? ['delegation_context_read', 'delegation_prepare'] : ['delegation_context_read']);
      assert.equal(step, 2);
      if (mode === 'saved') {
        assert.equal(result.status, 'complete');
        assert.deepEqual(ownCalls[1].preparationCall, { sessionId: active.agent.id, turn: active.admittedTurn, callId: 'save' });
        verifyCheckpointProvenance(bridge, active, events);
      } else {
        assert.match(result.error, /deadline exceeded/);
        assert.equal(result.preparationDeadline?.kind, ['empty', 'prepared'].includes(mode) ? mode : undefined);
        if (mode === 'prepared') assert.equal(result.preparationDeadline.summary, 'Original scope');
      }
      assert.deepEqual(await bridge.run(input), result);
      assert.equal(step, 2);
    });
  });

function verifyCheckpointProvenance(bridge, active, events) {
  const start = events.findLastIndex(event => event.type === 'turn/start');
  const [first, second] = events.filter(event => event.data.source?.kind === 'compact-checkpoint');
  assert.equal(bridge.ownedInputs(active, [first.data]), false, 'a raw inbox message cannot claim checkpoint status');
  assert.equal(bridge.ownedTurnInputs(active, events, start), true);
  assert.equal(bridge.ownedTurnInputs({ ...active, admittedTurn: active.admittedTurn + 1 }, events, start), false);
  assert.equal(bridge.ownedTurnInputs({ ...active, binding: { ...active.binding, sessionId: 'other' } }, events, start), false);
  const mutations = {
    'missing owner': copy => { copy[first.sourceEventSeqs[2]].data.source.kind = 'runtime-context'; },
    'extra user input': copy => { copy.push({ seq: copy.length, type: 'user/message', data: { id: 'extra', source: { kind: 'web' } } }); },
    'wrong turn': copy => { copy[first.sourceEventSeqs[0]].data.turn++; copy[first.seq + 1].data.turn++; },
    'wrong owner': copy => { copy[first.sourceEventSeqs[2]].data.source.requestId = 'other'; },
    'unrelated command': copy => { copy[first.sourceEventSeqs[0]].data.sourceCommandId = 'manual'; },
    'appended user input': copy => { copy[first.seq].surfaceOp = 'append'; },
    'unlinked summary': copy => { copy[first.seq].sourceEventSeqs[1] = start; },
    'forged content': copy => { copy[first.seq].data.content[1].text = 'different'; },
    'forged summary and content': copy => { copy[first.seq].data.content[1].text = copy[first.seq - 1].data.summary[0].text = 'different'; },
    'different material': copy => { copy[first.seq - 1].data.shadowedSeqs = [start]; },
    'failed commit': copy => { copy[first.seq + 1].data.error = 'failed'; },
    'stale replacement': copy => { copy[second.seq].surfaceOp = first.surfaceOp; },
    'replayed message': copy => { copy[second.seq].data.id = first.data.id; },
    'replayed transaction': copy => {
      for (const seq of [second.sourceEventSeqs[0], second.seq - 1, second.seq + 1]) copy[seq].data.compactionId = first.data.source.compactionId;
      copy[second.seq].data.source.compactionId = first.data.source.compactionId;
    }
  };
  for (const [label, mutate] of Object.entries(mutations)) {
    const copy = JSON.parse(JSON.stringify(events));
    mutate(copy);
    assert.equal(bridge.ownedTurnInputs(active, copy, start), false, label);
  }
}

test('installed DSH concludes only a unique, acknowledged preparation after reading the original material',
  { skip: !available, timeout: 20000 }, async t => {
    const host = await nativeFixture(t, { managementOnly: true, inherited: [], local: [], allowedTools: [] });
    const { DshBridge } = await import(pathToFileURL(join(host.modules, 'jarvis/process-runtime/dsh-bridge.mjs')));
    for (const mode of ['unique', 'same-step', 'unconfirmed', 'owner-stop', 'late-input', 'exception']) await t.test(mode, async () => {
      const input = { role: 'jarvis', sessionKey: 'delegation:' + mode, requestId: 'prepare:' + mode,
        text: 'Read and prepare the fixed source', systemPrompt: 'Keep the original scope.' };
      const names = [];
      const bridge = new DshBridge(host.ctx, host.config, async call => {
        names.push(call.name);
        if (call.name === 'delegation_context_read') return { resource: 'source', text: 'Original scope' };
        if (mode === 'exception') throw new Error('No successful save');
        if (mode === 'owner-stop') bridge.cancel({ sessionKey: input.sessionKey, requestId: input.requestId });
        if (mode === 'late-input') bridge.active.get(input.sessionKey).agent.steer({ id: 'late', role: 'user',
          content: [{ type: 'text', text: 'Late change' }], source: { kind: 'fixture' } });
        return { prepared: mode !== 'unconfirmed' };
      });
      let steps = 0;
      host.setResponder(async function* () {
        const step = ++steps;
        if (step > 2) {
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text: 'End' };
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'End' } };
          return yield { type: 'finish', reason: { kind: 'stop' } };
        }
        const read = ['delegation_context_read', { section: 'source' }];
        const calls = step === 1 ? [read] : [['delegation_prepare', { summary: 'Original scope' }], ...mode === 'same-step' ? [read] : []];
        for (const [index, [name, args]] of calls.entries()) {
          const id = mode + '-' + step + '-' + index, raw = JSON.stringify(args);
          yield { type: 'block-start', index, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index, id, name, argumentsDelta: raw };
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: raw } };
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      });
      try {
        const outcome = await bridge.run(input);
        const agent = bridge.sessions.get(input.sessionKey).agent;
        const { events } = await host.ctx.sessionController.inspect(agent.id);
        assert.deepEqual(names, ['delegation_context_read', 'delegation_prepare', ...mode === 'same-step' ? ['delegation_context_read'] : []]);
        assert.equal(outcome.preparationDeadline, undefined);
        if (['owner-stop', 'late-input'].includes(mode)) assert.notEqual(outcome.status, 'complete');
        else {
          assert.equal(outcome.status, 'complete');
          assert.equal(steps, mode === 'unique' ? 2 : 3);
          assert.equal(events.findLast(e => e.type === 'turn/end').data.reason.kind, 'completed');
          assert.equal(events.filter(e => e.type === 'tool/result').length, names.length);
        }
        assert.equal(agent.status, 'idle');
        assert.deepEqual(await bridge.run(input), outcome);
      } finally { await bridge.close(); }
    });
  });

test('native preparation continues only the verified completed Session and preserves independent turns across restart',
  { skip: !available, timeout: 30_000 }, async t => {
    const host = await nativeFixture(t, { managementOnly: true, inherited: [], local: [], allowedTools: [] });
    const { DshBridge } = await import(pathToFileURL(join(host.modules, 'jarvis/process-runtime/dsh-bridge.mjs')));
    const calls = [], open = () => new DshBridge(host.ctx, host.config, async call => { calls.push(call); return { prepared: true }; });
    let bridge = open(), step = 0;
    host.beforeClose(() => bridge.close());
    host.setResponder(async function* () {
      if (++step % 2) return yield* saveSummary('save-' + step, 'Bounded scope ' + step);
      const text = 'Prepared.';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    });
    const sessionKey = 'delegation:origin', digest = createHash('sha256').update(JSON.stringify(sessionKey)).digest('hex');
    const input = { role: 'jarvis', sessionKey, text: 'First assignment', requestId: 'prepare:origin', systemPrompt: 'Prepare only this assignment.' };
    const next = { ...input, requestId: 'prepare-next:' + digest + ':second', text: 'New bounded assignment' };
    await assert.rejects(bridge.run(next), /completed predecessor/);
    assert.equal((await bridge.run(input)).status, 'complete');
    const sessionId = bridge.sessions.get(sessionKey).sessionId;
    await bridge.close();
    bridge = open();
    for (const changed of [{ sessionKey: 'jarvis' }, { sessionKey: 'delegation:foreign' }, { role: 'worker' },
      { requestId: 'prepare-next:' + digest + ':origin' }, { requestId: 'prepare-next:' + digest + ':' },
      { requestId: 'prepare-next:' + digest + ':' + 'x'.repeat(123) }])
      await assert.rejects(bridge.run({ ...next, ...changed }), /continuation binding|Invalid requestId/);
    const second = await bridge.run(next);
    assert.equal(second.status, 'complete', second.error);
    assert.deepEqual(await bridge.run(next), second);
    assert.equal(bridge.sessions.get(sessionKey).sessionId, sessionId);
    assert.deepEqual(calls.map(call => call.requestId), [input.requestId, next.requestId]);
    assert.ok(calls.every(call => call.preparationCall.sessionId === sessionId));
    assert.ok(calls[0].preparationCall.turn < calls[1].preparationCall.turn);
    const { events } = await host.ctx.sessionController.inspect(sessionId);
    assert.deepEqual(events.filter(event => event.type === 'user/message').map(event => event.data.source.requestId), [input.requestId, next.requestId]);
    assert.equal(step, 4);
  });
