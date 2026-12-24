import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, renameSync, linkSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ProcessManager } from './manager.mjs';
import { inspectGithubSource, Store } from '../../lib/process-runtime.js';

const artifacts = resolve('.artifacts/delegation/transport');
mkdirSync(artifacts, { recursive: true });
const entry = join(artifacts, 'delegation-fixture-child.mjs');
writeFileSync(entry, `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProcessPeer } from ${JSON.stringify(new URL('./ipc.mjs', import.meta.url).href)};
let config, release;
const received = [];
const peer = new ProcessPeer(process, {
  initialize(input) { config = input; return { pid: process.pid, instanceId: config.instanceId }; },
  chat(input) {
    if (input.inspect) return peer.call('delegation.inspect', input.inspect === 'v1' ? { githubSourceVersion: 1 } : {});
    if (input.release) { release?.(); return { released: true }; }
    return peer.call('delegation.send', input);
  },
  async delegation(envelope) {
    received.push(envelope);
    writeFileSync(join(config.stateDir, 'delegations.json'), JSON.stringify(received));
    if (envelope.request.text === 'hold') await new Promise(resolveHeld => { release = resolveHeld; });
    return { delegationId: envelope.request.delegationId, parentTicketId: envelope.request.parentTicketId,
      parentAssignmentId: envelope.request.parentAssignmentId, childInstanceId: config.instanceId,
      status: 'completed', summary: 'source:' + envelope.sourceInstanceId, receipts: { [envelope.request.commandId]: 'applied' } };
  },
  async 'lifecycle.delegation'(envelope) { return peer.handlers.delegation(envelope); },
  'lifecycle.drain'() { return { stopped: true }; },
  'artifact.authorize'(input) { return { authorized: input.ticketId === 'receive-ticket' }; },
  'artifact.read'() { return { pid: process.pid }; },
  state() { return { config, received }; },
  close() { release?.(); return { stopped: true }; },
});
process.on('disconnect', () => process.exit(0));
`);

function config() {
  const rootDir = mkdtempSync(join(artifacts, 'manager-'));
  return { rootDir, instances: ['alpha', 'beta', 'gamma'].map(instanceId => ({ instanceId,
    stateDir: join(rootDir, instanceId, 'state'), workspace: join(rootDir, instanceId, 'work'),
    model: { provider: 'controlled', model: 'controlled' }, workerTools: ['read', 'glob'],
    ...(instanceId === 'alpha' ? { children: ['beta'] } : instanceId === 'beta' ? { parents: ['alpha'], organizationName: 'Beta org', description: 'Read beta workspace', workerTools: ['read', 'grep'] } : {}) })) };
}
const idleBridge = () => ({ run: async () => ({ text: 'OK', status: 'complete' }), cancel: async () => {}, close: async () => {} });
test('authenticated cold preflight distinguishes single object, missing, invalid and stopped without opening either owner', async t => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry, autoWakeChildren: true });
  t.after(() => manager.close());
  await manager.start('alpha');
  const beta = manager.instance('beta'), file = join(beta.config.stateDir, 'parent-repository.json');
  const inspect = async () => (await manager.chat('alpha', { inspect: true }))[0];
  assert.deepEqual(await inspect(), { instanceId: 'beta', tools: ['read'], lifecycle: 'cold', parent_repository: { state: 'missing', revision: 0 }, dual_checkout: 'unverified', ci_logs: 'unverified' });
  const selected = { parentId: 'alpha', repository: 'demo/app', commit: 'a'.repeat(40) };
  writeFileSync(file, JSON.stringify({ revision: 3, selected }));
  assert.deepEqual((await inspect()).parent_repository, { state: 'single_commit', revision: 3, repository: 'demo/app', commit: selected.commit });
  writeFileSync(file, JSON.stringify({ revision: 4, selected: { ...selected, parentId: 'gamma' } }));
  assert.deepEqual((await inspect()).parent_repository, { state: 'forbidden' });
  writeFileSync(file, 'invalid');
  assert.deepEqual((await inspect()).parent_repository, { state: 'unknown' });
  beta.explicitlyStopped = true;
  assert.deepEqual(await inspect(), { instanceId: 'beta', tools: [], lifecycle: 'forbidden', parent_repository: { state: 'forbidden' }, dual_checkout: 'unverified', ci_logs: 'unverified' });
  assert.equal(beta.phase, 'stopped');
  assert.ok(!beta.child && !beta.management);
});
test('cold GitHub Source facts use only the current settings revision and never create a journal or a connection', async t => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry, autoWakeChildren: true });
  t.after(() => manager.close());
  await manager.start('alpha');
  const beta = manager.instance('beta'), { workspace, stateDir } = beta.config;
  const marker = join(stateDir, 'process-instance.json'), file = join(stateDir, 'orchestrator.sqlite');
  const check = async () => (await manager.chat('alpha', { inspect: 'v1' }))[0];
  const query = { parent: 'alpha', repository: null };
  const save = (store, github, id = 'beta') => store.saveSettings({ executor: { directory: workspace },
    sources: { jarvis: { enabled: true, config: { deploymentId: id, principalId: 'local-user' } }, github } });
  const connection = { repository: 'secret-org/private', cli: '/private/account/wrapper' };
  writeFileSync(marker, JSON.stringify({ instanceId: 'beta', workspace }));
  writeFileSync(join(stateDir, 'github-connection.json'), JSON.stringify({ status: 'connected', ...connection }));
  assert.equal((await check()).github_source.state, 'unknown');
  const saveRevision = (github, id) => {
    const store = new Store(file);
    try { save(store, github, id); } finally { store.close(); }
  };
  saveRevision({ enabled: false, config: connection });
  const files = readdirSync(stateDir), db = readFileSync(file);
  const cold = await check();
  assert.deepEqual(cold.github_source, { revision: 1, state: 'disabled', saved_at: cold.github_source.saved_at });
  assert.deepEqual(readdirSync(stateDir), files);
  assert.deepEqual(readFileSync(file), db);
  assert.ok(!beta.child && !beta.management);
  assert.equal((await manager.chat('alpha', { inspect: true }))[0].github_source, undefined);
  const store = new Store(file);
  try {
    save(store, { enabled: true, config: connection });
    assert.equal((await check()).github_source.state, 'unknown'); // never infer through a stale checkpoint
    assert.equal(inspectGithubSource(beta.config, query, store.db).revision, 2);
    assert.equal(inspectGithubSource(beta.config, { ...query, parent: 'gamma' }, store.db).state, 'forbidden');
  } finally { store.close(); }
  const current = await check();
  assert.deepEqual(current.github_source, { revision: 2, state: 'configured', saved_at: current.github_source.saved_at,
    account: 'unverified', matches_parent: null });
  assert.doesNotMatch(JSON.stringify(current), /secret-org|wrapper|private/);
  assert.equal(current.ci_logs, 'unverified'); assert.equal(current.dual_checkout, 'unverified');
  writeFileSync(join(stateDir, 'parent-repository.json'), JSON.stringify({ revision: 1,
    selected: { parentId: 'alpha', repository: 'demo/app', commit: 'a'.repeat(40) } }));
  assert.equal((await check()).github_source.matches_parent, false);
  saveRevision({ enabled: true, config: { ...connection, repository: 'Demo/App' } });
  assert.equal((await check()).github_source.matches_parent, true);
  saveRevision({ enabled: true, config: {} });
  assert.equal((await check()).github_source.state, 'missing');
  saveRevision({ enabled: true, config: { ...connection, extra: 'bad' } });
  assert.equal((await check()).github_source.state, 'unknown');
  saveRevision({ enabled: true, config: connection }, 'gamma');
  assert.equal((await check()).github_source.state, 'unknown');
  saveRevision({ enabled: false, config: {} });
  linkSync(file, file + '.link');
  assert.equal((await check()).github_source.state, 'unknown');
  rmSync(file + '.link');
  renameSync(marker, marker + '.old');
  writeFileSync(marker, JSON.stringify({ instanceId: 'gamma', workspace }));
  assert.equal((await check()).github_source.state, 'unknown');
  beta.explicitlyStopped = true;
  assert.equal((await check()).github_source.state, 'forbidden');
  assert.ok(!beta.child && !beta.management);
});
test('a running source cannot return credentials or survive a revoked generation in the inspection', async t => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  t.after(() => manager.close());
  await manager.start('alpha'); await manager.start('beta');
  const beta = manager.instance('beta'), forward = beta.peer.call.bind(beta.peer);
  const fact = { state: 'configured', revision: 1, saved_at: '2026-12-19T00:00:00.000Z', account: 'unverified', matches_parent: null };
  const check = async () => (await manager.chat('alpha', { inspect: 'v1' }))[0];
  let reply = async () => ({ ...fact, cli: '/private/wrapper' });
  beta.peer.call = async (method, request, timeout) => method === 'delegation.githubSource' ? reply() : forward(method, request, timeout);
  assert.deepEqual((await check()).github_source, { state: 'unknown' });
  reply = async () => fact;
  assert.deepEqual((await check()).github_source, fact);
  reply = async () => { beta.stopEpoch++; return fact; };
  const revoked = await check();
  assert.deepEqual(revoked.tools, []);
  assert.deepEqual(revoked.github_source, { state: 'unknown' });
});
test('an artifact read queued during producer startup uses the new live owner without stopping it', async t => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  t.after(() => manager.close());
  await manager.start('alpha');
  const source = manager.instance('alpha'), producer = manager.instance('beta');
  const starting = Promise.withResolvers(), release = Promise.withResolvers(), queued = Promise.withResolvers();
  const start = manager.startInstance.bind(manager), exclusive = manager.exclusive.bind(manager);
  manager.startInstance = async (...args) => { starting.resolve(); await release.promise; return start(...args); };
  manager.exclusive = (item, work, options) => {
    const operation = exclusive(item, work, options);
    if (item === producer && options?.kind === 'management') queued.resolve();
    return operation;
  };
  const ready = manager.start('beta');
  await starting.promise;
  const read = manager.readArtifact(source, source.generation, { ticketId: 'receive-ticket', assignmentId: 'receiver',
    artifact: { instanceId: 'beta', ticketId: 'original-ticket', assignmentId: 'original',
      version: { path: 'page.html', sha256: '2'.repeat(64), size: 1 } } });
  try { await queued.promise; } finally { release.resolve(); }
  const live = (await ready).instances.find(item => item.instanceId === 'beta');
  assert.equal((await read).pid, live.pid);
  assert.equal(producer.phase, 'running');
  assert.equal(producer.child.pid, live.pid);
});
const request = (changes = {}) => ({ targetInstanceId: 'beta', delegationId: 'delegation-1', parentTicketId: 'ticket-1',
  parentAssignmentId: 'assignment-1', parentDecisionId: 'decision-1', operation: 'submit', commandId: 'command-1', text: 'Read the requested file', tools: ['read'], path: ['alpha'], ...changes });
async function received(manager, id) {
  for (let i = 0; i < 150; i++) {
    if ((await manager.state(id)).received.length) return;
    await delay(10);
  }
  assert.fail('Delegation did not reach the target process');
}

test('normalization derives capabilities only from mutual raw relations and tool intersections', async () => {
  const options = config();
  options.instances[0].delegationTargets = [{ instanceId: 'gamma', tools: ['read'] }];
  options.instances[2].allowedParents = ['alpha'];
  const manager = new ProcessManager({}, options, { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  try {
    await manager.start('alpha'); await manager.start('beta'); await manager.start('gamma');
    const alpha = (await manager.state('alpha')).config, beta = (await manager.state('beta')).config, gamma = (await manager.state('gamma')).config;
    assert.deepEqual(alpha.delegationTargets, [{ instanceId: 'beta', organizationName: 'Beta org', description: 'Read beta workspace', tools: ['read'] }]);
    assert.deepEqual(beta.allowedParents, ['alpha']); assert.deepEqual(gamma.allowedParents, []);
    assert.deepEqual(gamma.delegationTargets, []); assert.equal(alpha.maxWorkers, 3);
    assert.equal(Object.hasOwn(alpha, 'children'), false); assert.equal(Object.hasOwn(beta, 'parents'), false);
  } finally { await manager.close(); }
});

test('unknown references, self references and cycles fail before an instance can run', () => {
  for (const change of [
    options => { options.instances[0].children = ['missing']; },
    options => { options.instances[1].parents = ['missing']; },
    options => { options.instances[0].children = ['alpha']; },
    options => { options.instances[0].parents = ['alpha']; },
    options => { options.instances[1].children = ['alpha']; options.instances[0].parents = ['beta']; },
    options => { options.instances[0].children = []; options.instances[0].parents = ['beta']; },
  ]) {
    const options = config(); change(options);
    assert.throws(() => new ProcessManager({}, options, { bridgeFactory: idleBridge, nativeFactory: () => null, entry }), /Unknown instance|itself|cycle/);
  }
  const options = config(); options.instances[1].parents = [];
  const manager = new ProcessManager({}, options, { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  assert.deepEqual(manager.instance('alpha').config.delegationTargets, []);
  return manager.close();
});

test('two actual child processes authenticate the source and enforce immutable lineage, mutual relation and tools', async () => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  try {
    await manager.start('alpha');
    await assert.rejects(manager.chat('alpha', request()), /generation is no longer active/);
    assert.equal(manager.status().instances.find(item => item.instanceId === 'beta').phase, 'stopped');
    await manager.start('beta'); await manager.start('gamma');
    assert.notEqual(manager.status().instances[0].pid, manager.status().instances[1].pid);
    await assert.rejects(manager.chat('alpha', request({ sourceInstanceId: 'gamma' })), /Unrecognized key/);
    await assert.rejects(manager.chat('alpha', request({ path: ['gamma'] })), /authenticated source/);
    await assert.rejects(manager.chat('alpha', request({ path: ['alpha', 'beta'] })), /immutable task lineage/);
    await assert.rejects(manager.chat('alpha', request({ targetInstanceId: 'gamma' })), /not mutually allowed/);
    await assert.rejects(manager.chat('gamma', request({ path: ['gamma'] })), /not mutually allowed/);
    await assert.rejects(manager.chat('alpha', request({ tools: ['glob'] })), /intersection/);
    await assert.rejects(manager.chat('alpha', request({ tools: [] })), /shared read-only tools/);
    const value = await manager.chat('alpha', request());
    assert.equal(value.status, 'completed'); assert.equal(value.summary, 'source:alpha');
    const target = await manager.state('beta');
    assert.equal(target.received.length, 1); assert.equal(target.received[0].sourceInstanceId, 'alpha');
    assert.deepEqual(target.received[0].request, request());
  } finally { await manager.close(); }
});

test('empty parent-child tool intersection rejects submit without running a target task', async () => {
  const options = config(); options.instances[0].workerTools = ['glob'];
  const manager = new ProcessManager({}, options, { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  try {
    await manager.start('alpha'); await manager.start('beta');
    await assert.rejects(manager.chat('alpha', request({ tools: [] })), /shared read-only tools/);
    assert.equal((await manager.state('beta')).received.length, 0);
  } finally { await manager.close(); }
});

test('only authenticated delegation activity wakes observers, and a replacement owner invalidates receipt suppression', async t => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  t.after(() => manager.close());
  await manager.start('alpha'); await manager.start('beta');
  const hints = [];
  const detachBroken = manager.observeDelegations(() => { throw new Error('observer unavailable'); });
  const detach = manager.observeDelegations((...args) => hints.push(args));
  await assert.rejects(manager.chat('alpha', request({ path: ['gamma'] })), /authenticated source/);
  assert.deepEqual(hints, []);
  assert.equal((await manager.chat('alpha', request())).status, 'completed');
  const query = commandId => manager.chat('alpha', request({ operation: 'query', commandId }));
  assert.equal((await query('query-1')).receipts['query-1'], 'applied');
  assert.equal((await query('query-2')).receipts['query-2'], 'applied');
  assert.deepEqual(hints, [[]]);
  assert.equal((await manager.state('beta')).received.length, 3, 'all queries still reached the authenticated owner');
  await manager.stop('beta'); await manager.start('beta');
  assert.equal((await query('new-generation')).status, 'completed');
  assert.deepEqual(hints, [[], []]);
  detach(); detachBroken();
  assert.equal((await manager.chat('alpha', request({ delegationId: 'another', commandId: 'submit-2' }))).status, 'completed');
  assert.deepEqual(hints, [[], []]);
});

test('target stopping during a pending delegation cannot return its late success', async () => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  try {
    await manager.start('alpha'); await manager.start('beta');
    let hints = 0;
    const detach = manager.observeDelegations(() => hints++);
    const pending = manager.chat('alpha', request({ text: 'hold' }));
    const rejected = assert.rejects(pending, /generation is no longer active|closed|disconnected|exited/);
    await received(manager, 'beta'); await manager.stop('beta'); await rejected;
    assert.equal(hints, 0);
    await manager.start('beta');
    assert.equal((await manager.chat('alpha', request({ commandId: 'query-after-restart', operation: 'query' }))).status, 'completed');
    assert.equal(hints, 1);
    detach();
  } finally { await manager.close(); }
});

test('source restart rejects its pending call and late target replies cannot satisfy the new generation', async () => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  try {
    await manager.start('alpha'); await manager.start('beta');
    const pending = manager.chat('alpha', request({ text: 'hold' }));
    const rejected = assert.rejects(pending, /closed|disconnected|exited/);
    await received(manager, 'beta'); await manager.restart('alpha'); await rejected;
    await manager.chat('beta', { release: true });
    const next = await manager.chat('alpha', request({ commandId: 'query-new-generation', operation: 'query' }));
    assert.equal(next.receipts['query-new-generation'], 'applied');
    const record = JSON.parse(readFileSync(join(manager.rootDir, 'processes.json'), 'utf8'));
    assert.equal(record.instances.find(item => item.instanceId === 'alpha').generation, 2);
  } finally { await manager.close(); }
});

test('historyIndex is private to the live recipient, negotiates old peers and fences stale replies', async t => {
  const manager = new ProcessManager({}, config(), { bridgeFactory: idleBridge, nativeFactory: () => null, entry });
  t.after(() => manager.close());
  await manager.start('beta'); await manager.start('gamma');
  const parent = manager.instance('alpha'), recipient = manager.instance('beta'), stranger = manager.instance('gamma');
  const query = { version: 2, delegationId: 'test', ticketId: 'parent-ticket', assignmentId: 'first',
    parent: 'alpha', binding: 'a'.repeat(64), offset: 0 };
  const read = recipient.peer.handlers['delegation.historyIndex'];
  assert.equal(await read(query), null);
  await assert.rejects(manager.delegationHistoryIndex(recipient, recipient.generation - 1, query), /authorized/);
  await assert.rejects(stranger.peer.handlers['delegation.historyIndex'](query), /authorized/);
  parent.explicitlyStopped = true;
  try { await assert.rejects(read(query), /authorized/); }
  finally { parent.explicitlyStopped = false; }
  manager.capabilityHolds.set('alpha', { frozen: true });
  try { await assert.rejects(read(query), /authorized/); }
  finally { manager.capabilityHolds.delete('alpha'); }
  manager.topologyTransitions.add('beta');
  try { await assert.rejects(read(query), /authorized/); }
  finally { manager.topologyTransitions.delete('beta'); }
  await manager.start('alpha');
  assert.equal(await read(query), null);
  await assert.rejects(stranger.peer.handlers['delegation.historyIndex'](query), /authorized/);
  await assert.rejects(read({ ...query, target: 'stranger' }));
  parent.peer.historyIndexVersion = recipient.peer.historyIndexVersion = 2;
  const call = parent.peer.call.bind(parent.peer);
  let moving = false;
  parent.peer.call = async (method, envelope, timeout) => {
    if (method !== 'delegation.historyIndex') return call(method, envelope, timeout);
    assert.deepEqual(envelope, { target: 'beta', query });
    if (moving) manager.topologyTransitions.add('beta');
    return { version: 2, binding: query.binding, revision: 'b'.repeat(64), offset: 0, total: 2, text: '{}' };
  };
  assert.equal((await read(query)).text, '{}');
  moving = true;
  try { await assert.rejects(read(query), /authority changed/); }
  finally { manager.topologyTransitions.delete('beta'); }
  await manager.stop('beta');
  await assert.rejects(read(query), /authorized/);
});

test('a suspended long submit can prepare from its original material before its parent restarts',
  { timeout: 30000 }, async t => {
    const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
    const options = config(), assignment = 'Keep the approved scope. '.repeat(20), reads = [];
    const candidates = [];
    const native = controlledNativeFactory(async ({ text, policy }) => {
      if (policy.role === 'orchestrator' && text.startsWith('{')) {
        const card = JSON.parse(text);
        if (card.kind === 'candidate') candidates.push(card.trigger_id);
      }
    });
    const open = () => new ProcessManager({}, options, { nativeFactory: native.factory, bridgeFactory: (_config, invoke) => ({
      ...idleBridge(),
      async run(input) {
        const page = await invoke({ ...input, name: 'delegation_context_read', args: { section: 'assignment' } });
        await invoke({ ...input, name: 'delegation_prepare', args: { summary: 'Preserve the approved scope.' } });
        reads.push(page.text);
        return { status: 'complete', text: 'Prepared.' };
      },
    }) });
    let manager = open();
    t.after(() => manager.close());
    await manager.start('alpha'); await manager.start('beta');
    const parent = manager.instance('alpha'), entered = Promise.withResolvers(), interrupted = Promise.withResolvers();
    // Suspend between the durable submit and the first optional index response.
    manager.delegationHistoryIndex = () => { entered.resolve(); return interrupted.promise; };
    await manager.delegate(parent, parent.generation, request({ taskContext: { scope: 'Read only', strength: 'explicit', assignment,
      source: { triggerId: 'source', kind: 'jarvis', actor: { source: 'jarvis', id: 'user' }, human: true,
        at: new Date().toISOString(), text: 'Read the requested file' } } }));
    await entered.promise;
    await manager.close();
    interrupted.resolve(null);
    assert.deepEqual(reads, []);
    manager = open();
    await manager.start('beta');
    for (let i = 0; i < 200 && !candidates.length; i++) {
      const incoming = (await manager.state('beta')).delegations.incoming;
      assert.equal(incoming.length, 1);
      assert.notEqual(incoming[0].status, 'failed', incoming[0].summary);
      await delay(25);
    }
    assert.deepEqual(reads, [assignment]);
    assert.equal(candidates.length, 1);
    assert.equal(manager.instance('alpha').phase, 'stopped');
    assert.equal(manager.instance('alpha').generation, 0);
    assert.deepEqual(native.errors, []);
  });

for (const pull of [false, true]) test(pull
  ? 'continued real pull owners keep private prior reports out of both child tools'
  : 'continued real child owners exchange only an attested history index and preserve full evidence at both tools',
  { timeout: 30000 }, async t => {
    const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
    const options = config(), evidence = 'original source 😀 with \\ and "quote"\n'.repeat(45);
    const reads = [];
    let workers = 0, reviews = 0;
    const native = controlledNativeFactory(async ({ config, text, policy, tool }) => {
      if (!text.startsWith('{')) return;
      const card = JSON.parse(text);
      if (policy.role === 'orchestrator') {
        if (card.kind === 'candidate') {
          if (config.instanceId === 'alpha') assert.equal(card.execution_targets[0].readiness.github_source.state, 'disabled');
          await tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id, title: 'Read and validate',
            worktree_name: 'double-read', acknowledgement: 'Accepted original request.', ...(config.instanceId === 'alpha' ? { target_instance_id: 'beta' } : {}) }] });
        } else if (card.kind === 'result_review') {
          const review = await tool('orchestrator_read', { resource: card.read });
          assert.equal(config.instanceId, 'alpha');
          assert.equal(card.producer_state, 'completed');
          assert.equal(card.material_mode === 'pull', pull);
          if (reviews === 0) assert.ok(JSON.parse(review.text).summary.includes(evidence.trim()));
          else assert.ok(JSON.parse(review.text).summary.includes('Validation passed.'));
          await tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
            decision: reviews ? { kind: 'accept', summary: 'Validated the same evidence.' }
              : { kind: 'continue', summary: 'Independent validation remains.', instructions: 'Validate the original marker.', target_instance_id: 'beta' } });
          reviews++;
        }
        return;
      }
      if (!card.ticket_id) return;
      assert.equal(config.instanceId, 'beta');
      if (++workers === 2) {
        const ticket = await tool('orchestrator_read', { resource: 'ticket/' + card.ticket_id });
        const source = await tool('orchestrator_read', { resource: 'trigger/' + ticket.trigger_id });
        const assignment = source.delegation.assignment;
        if (pull) assert.equal(assignment.preferred, undefined);
        const view = pull ? assignment : assignment.preferred;
        const page = await tool('orchestrator_read', { resource: view.read, limit: view.limit });
        if (pull) {
          assert.ok(page.text.includes('Validate the original marker.'));
          assert.ok(!page.text.includes('original source'));
        } else assert.ok(page.text.includes('previous_results[0].summary'));
        assert.equal(page.next_offset, null);
        reads.push('worker');
      }
      await tool('orchestrator_report', { state: 'ready', summary: workers === 1 ? evidence : 'Validation passed.' });
    });
    const manager = new ProcessManager({}, options, { nativeFactory: native.factory, bridgeFactory: (_config, invoke) => ({
      run: async input => {
        const call = (name, args) => invoke({ ...input, name, args });
        const card = JSON.parse(input.text);
        if (workers) {
          const raw = await call('delegation_context_read', { section: 'assignment', limit: 32000 });
          if (pull) {
            assert.equal(card.assignment.preferred, undefined);
            assert.equal(raw.next_offset, null);
            assert.ok(raw.text.includes('Validate the original marker.'));
            assert.ok(!raw.text.includes('original source'));
          } else {
            const { tool, chars, ...args } = card.assignment.preferred;
            const projected = await call(tool, args);
            assert.equal(projected.text.length, chars);
            assert.ok(projected.text.length < raw.text.length);
            assert.equal(projected.text.split('original source').length, 46);
            assert.equal(raw.text.split('original source').length, 91);
          }
          reads.push('preparation');
        }
        await call('delegation_prepare', { summary: 'Follow the same original scope.' });
        return { status: 'complete', text: 'Prepared.' };
      },
      cancel: async () => {}, close: async () => {},
    }) });
    // Only the pre-pull handshake permits sharing indexed raw prior reports.
    if (!pull) manager.pullProtocol = undefined;
    t.after(() => manager.close());
    await manager.start('alpha'); await manager.start('beta');
    const text = 'Read a marker and validate the evidence.';
    await manager.gateway('alpha', { operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'fixed', userMessageId: 'original', text, at: new Date().toISOString(), source: 'user' } });
    for (let i = 0; i < 400 && reviews < 2; i++) { assert.deepEqual(native.errors, []); await delay(25); }
    assert.deepEqual(native.errors, []);
    assert.equal(reviews, 2); assert.equal(workers, 2); assert.deepEqual(reads, ['preparation', 'worker']);
    const state = await manager.state('alpha');
    assert.equal(state.tickets[0].ended.outcome, 'completed');
    assert.equal(state.delegations.outgoing.length, 2);
    assert.ok(state.delegations.outgoing.every(row => !('history' in row.request)));
  });
