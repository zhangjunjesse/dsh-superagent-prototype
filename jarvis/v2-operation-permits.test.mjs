import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LaunchLock, StopFences } from './process-runtime/operation-changes.mjs';
import { OperationPermits } from './process-runtime/operation-permits.mjs';
import { NativeHost, productionCommand } from './process-runtime/native-host.mjs';
import { RepoRegistry } from './workspace-hub/repo-registry.mjs';
import { SharedTaskStore } from './workspace-hub/shared-task-store.mjs';

const scope = { instanceId: 'root', ticketId: 'task' };
const revisions = ['executionEpoch', 'topologyRevision', 'capabilityRevision', 'repoGrantRevision'];
function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'v2-permit-')));
  const launchLock = new LaunchLock(dir), writer = new LaunchLock(dir);
  const item = { phase: 'running', operationProtocol: 2, pullProtocol: 1, generation: 1, stopEpoch: 0, peer: {},
    config: { stateDir: dir, instanceId: 'root', workerTools: ['read', 'bash'], allowedParents: [],
      delegationTargets: [{ instanceId: 'child', tools: ['read'] }] } };
  const manager = { instances: new Map([['root', item]]), topologyTransitions: new Set(), capabilityTransitions: new Set(),
    capabilityHolds: new Map(), launchLock };
  const permits = new OperationPermits(manager);
  t.after(() => {
    manager.hub?.close();
    launchLock.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = (options = {}) => permits.gate(item, 1).open({
    ticketId: 'task', assignmentId: 'assignment', sessionId: 'worker-task', tool: 'bash', ...options });
  const admitted = options => {
    const entry = open(options);
    entry.accept({ id: entry.id });
    entry.check(false);
    return entry;
  };
  return { dir, launchLock, writer, manager, item, permits, open, admitted };
}

for (const name of revisions) {
  test('a concurrent ' + name + ' change fences a queued shell before its provider runs', t => {
    const { launchLock, writer, admitted } = fixture(t);
    const gate = admitted(), unaffected = admitted({ ticketId: 'unrelated' });
    const run = launchLock.run.bind(launchLock);
    // Inject the write *after* the last unlocked check, through a separate SQLite connection.
    launchLock.run = start => {
      launchLock.run = run;
      writer.bumpRevision(name, scope);
      return run(start);
    };
    let starts = 0;
    assert.throws(() => gate.lock(() => starts++), /授权已变更/);
    assert.equal(starts, 0);
    unaffected.lock(() => starts++);
    admitted().lock(() => starts++);
    assert.equal(starts, 2);
    assert.equal(launchLock.revisions(scope)[name], 1);
  });
}

test('pause survives reopening, resume never revives queued starts, and wider scopes remain in force', t => {
  const { dir, admitted, writer } = fixture(t);
  const old = admitted(), queued = admitted();
  writer.pause(scope);
  const reopened = new LaunchLock(dir);
  try { assert.equal(reopened.revisions(scope).notPausedOrStopped, false); }
  finally { reopened.close(); }
  let starts = 0;
  assert.throws(() => old.lock(() => starts++));
  assert.throws(() => admitted());
  writer.pause({ instanceId: 'root' });
  writer.resume(scope);
  assert.throws(() => admitted());
  writer.resume({ instanceId: 'root' });
  assert.throws(() => queued.lock(() => starts++));
  writer.pause();
  assert.throws(() => admitted({ ticketId: 'other' }));
  writer.resume();
  assert.throws(() => writer.pause({ ticketId: 'bad' }));
  assert.throws(() => writer.bumpRevision('unknown'));
  assert.equal(starts, 0);
  admitted().lock(() => starts++);
  assert.equal(starts, 1);
});

test('a model request keeps its original revisions through authorization, model preparation and first adapter dispatch', async t => {
  const { item, writer, launchLock, permits } = fixture(t);
  const gate = permits.gate(item, 1);
  const sessionId = 'worker-task', signal = new AbortController().signal;
  const binding = { id: sessionId, role: 'worker', assignmentId: 'assignment',
    policy: { ticketId: 'task', assignmentId: 'assignment' } };
  const host = Object.assign(Object.create(NativeHost.prototype), {
    bindings: new Map([[sessionId, binding]]), operationGate: gate, isCurrent: () => true,
    uncertainBackground: () => [], gated: () => false, policy: async () => binding.policy,
  });
  let startCount = 0;
  async function* adapter() {
    assert.equal(launchLock.db.isTransaction, true);
    startCount++;
    yield 'first';
    assert.equal(launchLock.db.isTransaction, false);
    yield 'last';
  }
  const send = () => Array.fromAsync(host.sendRequest(binding, { sessionId, signal }, adapter));
  const prepare = () => host.prepareRequest(binding, signal, () => ({ model: 'selection' }));
  const blocked = Promise.withResolvers(), resume = Promise.withResolvers();
  host.owner = async (method, input) => {
    assert.equal(method, 'authorize');
    assert.equal(input.operation, 'request');
    assert.equal(input.invocationAssignment, binding.assignmentId);
    assert.ok(input.operationId);
    blocked.resolve();
    await resume.promise;
    return { id: input.operationId };
  };
  const prior = prepare();
  await blocked.promise;
  writer.pause(scope);
  writer.resume(scope);
  resume.resolve();
  await assert.rejects(prior, /授权已变更/);
  for (const revision of revisions) {
    await prepare();
    writer.bumpRevision(revision, scope);
    await assert.rejects(send(), /授权已变更/);
  }
  assert.equal(startCount, 0);
  await prepare();
  await assert.rejects(Array.fromAsync(host.sendRequest(binding, { sessionId: 'other', signal }, adapter)), /当前任务/);
  assert.equal(permits.stats().pending, 0);
  await assert.rejects(send());
  await prepare();
  assert.deepEqual(await send(), ['first', 'last']);
  await assert.rejects(send());
  assert.equal(startCount, 1);
  assert.equal(permits.stats().pending, 0);
});

test('Router model permits bind scoped or pre-ticket authority and reject foreign receipts and replay', t => {
  const { item, writer, permits } = fixture(t);
  const gate = permits.gate(item, 1);
  const open = details => gate.openRequest({ role: 'orchestrator', sessionId: 'router/root/work/e1', ...details });
  const scoped = open({ ticketId: 'task', assignmentId: 'assignment' }), candidate = open();
  assert.throws(() => candidate.accept({ id: scoped.id }));
  scoped.accept({ id: scoped.id });
  candidate.accept({ id: candidate.id });
  writer.pause(scope);
  let sent = 0;
  assert.throws(() => scoped.consumePermit(() => sent++));
  candidate.consumePermit(() => sent++);
  assert.throws(() => candidate.consumePermit(() => sent++));
  const obsolete = open();
  obsolete.accept({ id: obsolete.id });
  writer.bumpRevision('topologyRevision', { instanceId: 'root' });
  assert.throws(() => obsolete.consumePermit(() => sent++));
  assert.equal(sent, 1);
  for (const request of [scoped, candidate, obsolete]) request.finish();
  assert.equal(permits.stats().pending, 0);
});

test('production commands require a single named foreground candidate and a separately revocable send', t => {
  const { permits, item, open } = fixture(t);
  const revision = 'b'.repeat(40), command = 'jarvis_prod_deploy --repo-id app --pr 23 --revision ' + revision;
  assert.deepEqual(productionCommand({ command }), { repoId: 'app', prNumber: 23, revision });
  for (const input of ['ssh ttjf-prod', 'ssh user@prod-host', 'scp x user@prod.example:/srv/x', 'ssh.exe ttjf-prod',
    'jarvis_prod_deploy', command + ' && true', command + '\ntrue', command.replace('23', '-1')])
    assert.throws(() => productionCommand({ command: input }));
  assert.throws(() => productionCommand({ command, run_in_background: true }));
  assert.throws(() => productionCommand({ command: 'ssh remote' }, { skillContext: { repoRole: 'release-merge' } }));
  assert.equal(productionCommand({ command: 'git status --porcelain' }), undefined);
  const shell = open(), deploy = open({ deployment: true });
  shell.accept({ id: shell.id });
  deploy.accept({ id: deploy.id });
  shell.lock(() => {});
  shell.finish();
  assert.equal(deploy.deploymentSignal.aborted, false);
  permits.revoke(item, 'task');
  assert.equal(deploy.deploymentSignal.aborted, true);
  assert.throws(() => deploy.consumePermit(() => assert.fail('revoked command was sent')), /授权已变更/);
  deploy.finish();
});

test('an unsupported launch protocol or an instance on hold cannot fall through to an unlocked launch', t => {
  const { open, item, admitted } = fixture(t);
  const gate = admitted();
  item.executionHeld = true;
  let started = false;
  assert.throws(() => gate.lock(() => { started = true; }), /授权已变更/);
  assert.equal(started, false);
  assert.throws(() => open(), /授权已变更/);
  item.executionHeld = false;
  item.operationProtocol = 1;
  assert.throws(() => open(), /授权已变更/);
});

test('the real process starts under the lock exactly once and async or unauthenticated starts are rejected', async t => {
  const { dir, launchLock, writer, open, admitted } = fixture(t);
  writer.db.exec('PRAGMA busy_timeout=1');
  const output = join(dir, 'started'), gate = admitted();
  const start = () => {
    assert.equal(launchLock.db.isTransaction, true);
    assert.throws(() => writer.pause(scope), /locked/);
    return spawn(process.execPath, ['-e', 'require("node:fs").appendFileSync(process.argv[1], "once")', output]);
  };
  assert.throws(() => open().lock(start));
  assert.throws(() => admitted().lock(async () => start()));
  assert.equal(existsSync(output), false);
  const child = gate.lock(start);
  assert.throws(() => gate.lock(start));
  assert.equal(launchLock.db.isTransaction, false);
  assert.equal((await once(child, 'exit'))[0], 0);
  assert.equal(readFileSync(output, 'utf8'), 'once');
  assert.throws(() => admitted().lock(() => { throw new Error('launch failed'); }), /launch failed/);
  writer.pause(scope);
});

test('live host revisions, changed configuration, missing values and disabled cache fail closed', t => {
  const { manager, item, admitted, permits } = fixture(t);
  const current = { executionEpoch: 4, topologyRevision: 't', capabilityRevision: 1, repoGrantRevision: 2, notPausedOrStopped: true };
  manager.readOperationRevisions = selection => {
    assert.deepEqual(selection, scope);
    return current;
  };
  permits.disable();
  let starts = 0;
  for (const key of revisions) {
    const gate = admitted();
    current[key] += 1;
    assert.throws(() => gate.lock(() => starts++));
    const prior = current[key];
    delete current[key];
    assert.throws(() => admitted());
    current[key] = prior;
  }
  const topology = admitted();
  item.config.allowedParents.push('other');
  assert.throws(() => topology.lock(() => starts++));
  const cap = admitted();
  item.config.workerTools.pop();
  assert.throws(() => cap.lock(() => starts++));
  current.notPausedOrStopped = false;
  assert.throws(() => admitted());
  assert.equal(starts, 0);
});

test('real repository policy revocation invalidates the matching ticket even without a notification', t => {
  const { dir, manager, admitted } = fixture(t);
  const hub = manager.hub = new SharedTaskStore({ dataRoot: join(dir, 'hub'), tmutil: false });
  const registry = new RepoRegistry(hub.db);
  manager.workspaceRuntime = { repoRegistry: registry };
  registry.upsertProjectRepository({ repoId: 'repo', projectId: 'project', alias: 'app', slug: 'studio/app' });
  const policy = { orgId: 'root', projectId: 'project', boundRepoIds: ['repo'] };
  registry.setOrgRepoPolicy({ ...policy, repoAccessRole: 'read-verify' });
  hub.snapshotRepoGrants({ ...scope, workRef: 'work', repoId: 'repo', originId: 'origin', userOriginGrant: 'read-verify' });
  const gate = admitted(), unrelated = admitted({ ticketId: 'unrelated' });
  registry.setOrgRepoPolicy({ ...policy, repoAccessRole: 'none' });
  let starts = 0;
  assert.throws(() => gate.lock(() => starts++));
  assert.equal(starts, 0);
  unrelated.lock(() => starts++);
  assert.equal(starts, 1);
});

test('a parent revision invalidates a cached child permit and a new call reloads the chain', async t => {
  const { item, manager, writer, permits, dir } = fixture(t);
  mkdirSync(join(dir, 'operation-epochs'));
  const marker = () => {
    const value = randomUUID();
    writeFileSync(join(dir, 'operation-epochs', value), '');
    return value;
  };
  let queries = 0;
  const parent = { instanceId: 'root', ticketId: 'task', decisionId: 'd', assignmentId: 'a', delegationId: 'delegate' };
  item.peer.call = async (_name, request) => {
    queries++;
    return { round: request.round, authorized: true, binding: parent, epoch: marker(), tools: ['read'] };
  };
  const child = { ...item, peer: {}, config: { ...item.config, instanceId: 'child', allowedParents: ['root'], delegationTargets: [] } };
  manager.instances.set('child', child);
  const epoch = marker();
  const prepare = async () => {
    const gate = permits.gate(child, 1).open({ ticketId: 'child-task', assignmentId: 'c', sessionId: 's', tool: 'read' });
    const input = { ticket: { id: 'child-task', decisionId: 'child-decision' }, assignment: { id: 'c' },
      invocation: { parent, tool: 'read', operations: ['read'] } };
    const verify = await permits.check(child, input, gate.id, epoch);
    verify();
    permits.complete(gate.id, { requirements: [], facts: [] }, input);
    gate.accept({ id: gate.id, contract: marker() });
    return gate;
  };
  const first = await prepare(), second = await prepare();
  assert.equal(queries, 1);
  writer.bumpRevision('repoGrantRevision', scope);
  let starts = 0;
  assert.throws(() => first.lock(() => starts++));
  assert.throws(() => second.lock(() => starts++));
  (await prepare()).lock(() => starts++);
  assert.equal(starts, 1);
  assert.equal(queries, 2);
  // A new scope answer still lists read, but the live edge no longer grants it.
  item.config.delegationTargets[0].tools = ['bash'];
  await assert.rejects(prepare(), /未授权/);
  assert.equal(queries, 3);
});

test('the host checks original tool identity while locked and cannot lose or swap the verifier', t => {
  const { manager, launchLock, admitted } = fixture(t);
  manager.requireHostAttestedConstraints = true;
  let starts = 0;
  assert.throws(() => admitted().lock(() => starts++), { code: 'MUST_REUSE', needsUser: true, status: 'blocked' });
  const calls = [];
  let allowed = true;
  manager.verifyHostAttestedConstraints = input => {
    assert.ok(launchLock.db.isTransaction);
    calls.push(input);
    return allowed;
  };
  admitted().lock(() => starts++);
  const rejected = admitted();
  allowed = false;
  assert.throws(() => rejected.lock(() => starts++), /原件/);
  assert.deepEqual(calls[0], { ...scope, assignmentId: 'assignment', sessionId: 'worker-task', stage: 'tool',
    tool: 'bash', constraintsRequired: true });
  const old = admitted();
  manager.verifyHostAttestedConstraints = () => true;
  assert.throws(() => old.lock(() => starts++));
  manager.verifyHostAttestedConstraints = () => Promise.resolve(true);
  assert.throws(() => admitted().lock(() => starts++));
  delete manager.verifyHostAttestedConstraints;
  delete manager.requireHostAttestedConstraints;
  assert.throws(() => admitted({ materialPolicy: 'must_reuse' }).lock(() => starts++));
  assert.equal(starts, 1);
});

function supplyFixture(t) {
  const { manager, permits, dir, writer } = fixture(t);
  const root = join(dir, 'app');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: process.env.TMPDIR, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } });
  git('init', '-q');
  const path = 'guide.txt';
  writeFileSync(join(root, path), 'committed');
  git('add', '--', path);
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  const headSha = git('rev-parse', 'HEAD').trim();
  writeFileSync(join(root, path), 'workspace');
  const action = { id: 'a1', ...scope, assignmentId: 'job', decisionId: 'decision', childInstanceId: 'child',
    childAssignmentId: 'child-job', delegationId: 'delegation', requestId: 'request', revision: 1, attempt: 1,
    operation: 'git_read', repoId: 'repo', path, headSha };
  const permission = { userOriginGrant: 'read-verify', birthRepoGrant: 'read-verify', parentChainGrant: 'read-verify',
    orgRepoPolicy: { orgId: 'root', repoAccessRole: 'read-verify', boundRepoIds: ['repo'] }, projectId: 'project', workRef: 'work' };
  manager.authorizeSupplyAction = () => ({ supplyAction: { ...action }, permission, root });
  return { permits, manager, writer, action, root, permission, dir };
}

test('the exact authorized Git blob and workspace file are distinct, and one attempt survives restart only once', async t => {
  const { manager, permits, action, dir } = supplyFixture(t);
  for (const [operation, text] of [['git_read', 'committed'], ['workspace_read', 'workspace']]) {
    action.operation = operation;
    const response = await permits.executeSupplyAction(action);
    assert.deepEqual(response, { sha256: createHash('sha256').update(text).digest('hex'), size: text.length, data: Buffer.from(text).toString('base64') });
    const reopened = new LaunchLock(dir);
    try {
      const restarted = new OperationPermits({ ...manager, launchLock: reopened });
      action.revision++;
      action.id = randomUUID();
      await assert.rejects(restarted.executeSupplyAction(action), /处理过/);
    } finally { reopened.close(); }
  }
});

test('supply rejects scope substitution, malformed paths, links, wrong HEAD, and revoked permission', async t => {
  const { permits, action, root, permission, writer } = supplyFixture(t);
  for (const patch of [{ repoId: 'other' }, { command: 'ls' }, { attempt: 4 }, { operation: 'git_push' },
    { ticketId: 'other' }, { childAssignmentId: 'another' }, { path: 'other' }])
    await assert.rejects(permits.executeSupplyAction({ ...action, ...patch }));
  for (const path of ['../outside', '.git/config', 'dir\\file', 'name:stream', 'file.', '/outside', 'a//b', 'CON'])
    await assert.rejects(permits.executeSupplyAction({ ...action, path }));
  action.operation = 'workspace_read';
  const head = action.headSha;
  action.headSha = 'a'.repeat(40);
  await assert.rejects(permits.executeSupplyAction(action));
  action.headSha = head;
  linkSync(join(root, 'guide.txt'), join(root, 'linked'));
  action.path = 'linked';
  await assert.rejects(permits.executeSupplyAction(action));
  if (process.platform !== 'win32') {
    symlinkSync('guide.txt', join(root, 'symlink'));
    action.path = 'symlink';
    await assert.rejects(permits.executeSupplyAction(action));
  }
  action.operation = 'git_read';
  action.path = 'guide.txt';
  permission.orgRepoPolicy.repoAccessRole = 'none';
  await assert.rejects(permits.executeSupplyAction(action));
  permission.orgRepoPolicy.repoAccessRole = 'read-verify';
  const pending = permits.executeSupplyAction(action);
  writer.pause(scope);
  await assert.rejects(pending, /授权已变更/);
});

test('scoped router stop candidate opens a permit under target stop fence and ticket pause while rejecting invalid or revoked instance state', async t => {
  const { dir, item, writer, manager, permits } = fixture(t);
  manager.operationStops = new StopFences(dir);
  const gate = permits.gate(item, 1);
  const sessionId = 'router/root/JW-stop/e2', signal = new AbortController().signal;
  const basePolicy = {
    sessionId, role: 'orchestrator', cwd: dir, skillDirectory: dir, prompt: 'stop', promptRevision: 1, complete: true,
    skills: [], tools: [], allowedTools: ['read'], environment: '',
    routerRequestSeq: 2, routerRequestId: 'req-2', routerNativeRequestId: 'nreq-2',
    attribution: { ticketId: 'task', assignmentId: 'assignment' },
  };
  const host = Object.assign(Object.create(NativeHost.prototype), {
    bindings: new Map(), operationGate: gate, isCurrent: () => true, workspaceRoots: {},
    uncertainBackground: () => [], gated: () => false,
    owner: async (method, input) => {
      if (method === 'policy') return currentPolicy;
      if (method === 'authorize') return { id: input.operationId };
      throw new Error('Unexpected owner call: ' + method);
    },
    policy: async id => NativeHost.prototype.policy.call(host, id),
    verifyInvocation: NativeHost.prototype.verifyInvocation,
    admitted: async () => {}, capabilityAdmission: () => {},
  });

  // Policy validator rejects forged routerStopCandidate flags.
  let currentPolicy = { ...basePolicy, role: 'worker', complete: false, ticketId: 'task', assignmentId: 'assignment', routerRequestSeq: undefined, routerStopCandidate: true };
  await assert.rejects(host.policy(sessionId), /Invalid original Session policy/);
  currentPolicy = { ...basePolicy, role: 'worker', complete: false, ticketId: 'task', assignmentId: 'assignment', routerStopCandidate: true };
  await assert.rejects(host.policy(sessionId), /无法确认当前分派请求/);
  currentPolicy = { ...basePolicy, routerRequestSeq: undefined, routerStopCandidate: true };
  await assert.rejects(host.policy(sessionId), /Invalid original Session policy/);
  currentPolicy = { ...basePolicy, routerStopCandidate: false };
  await assert.rejects(host.policy(sessionId), /Invalid original Session policy/);

  // Non-stop scoped Router turns remain blocked when the attributed ticket is fenced or paused.
  manager.operationStops.change('root', { operationId: 'jc_' + 'a'.repeat(32), ticketId: 'task', decisionId: 'dec-stop', phase: 'pending' },
    ticketId => permits.revoke(item, ticketId));
  currentPolicy = { ...basePolicy };
  const binding = { id: sessionId, role: 'orchestrator', assignmentId: 'router-request:2', policy: currentPolicy };
  host.bindings.set(sessionId, binding);
  await assert.rejects(host.authorizeRequest(binding, signal), /正在撤销/);

  // Scoped Router stop candidate succeeds even while operationStops is pending and ticket is paused, keeping attribution intact.
  currentPolicy = { ...basePolicy, routerStopCandidate: true };
  binding.policy = currentPolicy;
  writer.pause(scope);
  const authorized = await host.authorizeRequest(binding, signal);
  assert.deepEqual(binding.policy.attribution, { ticketId: 'task', assignmentId: 'assignment' });
  let dispatched = 0;
  authorized.permit.consumePermit(() => { dispatched++; });
  authorized.permit.finish();
  assert.equal(dispatched, 1);

  // Instance-level topology changes still invalidate even a stop-candidate permit before dispatch.
  const invalidated = await host.authorizeRequest(binding, signal);
  writer.bumpRevision('topologyRevision', { instanceId: 'root' });
  assert.throws(() => invalidated.permit.consumePermit(() => { dispatched++; }), /授权已变更/);
  invalidated.permit.finish();
  assert.equal(dispatched, 1);
});

test('authorizeRequest rejects malformed routerStopCandidate invariants and honors instance-wide pause', async t => {
  const { dir, permits, item, writer } = fixture(t);
  const stops = new StopFences(dir);
  const op = { operationId: 'jc_' + 'c'.repeat(32), ticketId: 'task', decisionId: 'dec-stop' };
  stops.change('root', { ...op, phase: 'pending' }, () => {});
  assert.throws(() => stops.check('root', 'task'), { code: 'TICKET_STOP_FENCED', message: /正在撤销/ });

  const gate = permits.gate(item, item.generation);
  const host = Object.assign(Object.create(NativeHost.prototype), {
    capabilityAdmission() {},
    operationGate: gate,
    bindings: new Map(),
  });
  const validStopPolicy = {
    sessionId: 'router/root/stop/e1',
    role: 'orchestrator',
    complete: true,
    ticketId: 'task',
    assignmentId: 'router-request:1',
    routerRequestSeq: 1,
    routerRequestId: 'req-stop',
    routerNativeRequestId: 'native-stop',
    routerStopCandidate: true,
    attribution: { kind: 'stop', ticketId: 'task' },
  };
  for (const [role, policyPatch] of [
    ['worker', { role: 'worker', complete: false }],
    ['orchestrator', { routerStopCandidate: false }],
    ['orchestrator', { routerRequestSeq: undefined }],
    ['orchestrator', { routerRequestSeq: 0 }],
    ['orchestrator', { routerRequestSeq: -1 }],
    ['orchestrator', { routerRequestSeq: 1.5 }],
    ['orchestrator', { routerRequestSeq: '1' }],
    ['orchestrator', { routerRequestId: '' }],
    ['orchestrator', { routerRequestId: undefined }],
    ['orchestrator', { routerNativeRequestId: '' }],
    ['orchestrator', { routerNativeRequestId: undefined }],
  ]) {
    const binding = {
      id: 'router/root/stop/e1',
      role,
      assignmentId: validStopPolicy.assignmentId,
      policy: { ...validStopPolicy, ...policyPatch },
    };
    host.bindings.set(binding.id, binding);
    await assert.rejects(() => host.authorizeRequest(binding), /无法确认本次模型请求的授权/);
  }

  // Instance-wide LaunchLock pause blocks even scoped router stop candidates before and after openRequest.
  writer.pause({ instanceId: 'root', ticketId: 'task' });
  writer.pause({ instanceId: 'root' });
  assert.throws(() => {
    const p = gate.openRequest({ sessionId: 'router/root/stop/e1', ticketId: undefined, assignmentId: undefined, role: 'orchestrator' });
    p.accept({ id: p.id });
    p.consumePermit(() => { throw new Error('must not run while paused'); });
  }, /授权已变更/);

  writer.resume({ instanceId: 'root' });
  const inFlight = gate.openRequest({ sessionId: 'router/root/stop/e1', ticketId: undefined, assignmentId: undefined, role: 'orchestrator' });
  inFlight.accept({ id: inFlight.id });
  writer.pause({ instanceId: 'root' });
  assert.throws(() => inFlight.consumePermit(() => { throw new Error('must not run after instance pause'); }), /授权已变更/);

  writer.resume({ instanceId: 'root' });
  let dispatched = 0;
  const admitted = gate.openRequest({ sessionId: 'router/root/stop/e1', ticketId: undefined, assignmentId: undefined, role: 'orchestrator' });
  admitted.accept({ id: admitted.id });
  admitted.consumePermit(() => { dispatched++; });
  assert.equal(dispatched, 1);
  assert.throws(() => {
    const blocked = gate.openRequest({ sessionId: 'router/root/other/e1', ticketId: 'task', assignmentId: 'router-request:2', role: 'orchestrator' });
    blocked.accept({ id: blocked.id });
    blocked.consumePermit(() => { throw new Error('must not run when ticket is paused'); });
  }, /正在撤销|授权已变更/);
});
