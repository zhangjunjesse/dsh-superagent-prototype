import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { duplexPair } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const business = new URL('./process-runtime/child.mjs', import.meta.url).href;
const runtimeModule = new URL('../src/process-runtime/runtime.ts', import.meta.url).href;
const bundle = new URL('../lib/process-runtime.js', import.meta.url).href;

// Test-only entry. Run today's TypeScript without rebuilding lib in a shared
// checkout. Expose the initialized owner for exercising its actual callbacks.
// No transport, permission check, DSH service or manager handler is replaced.
async function businessOwner() {
  registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      return resolved.url === bundle ? { ...resolved, url: runtimeModule, format: 'module' } : resolved;
    },
    load(url, context, next) {
      if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform', sourceUrl: url }) };
      const mod = next(url, context);
      if (url === business) return { ...mod, source: mod.source + '\nexport { peer, runtime };' };
      return mod;
    },
  });
  const owner = await import(business);
  const { verifiedGateReceipt } = await import('../src/core/stage.ts');
  const { readStageObservation } = await import('../src/process-runtime/business-verification.ts');
  Object.assign(owner.peer.handlers, {
    'probe.observe': input => owner.runtime.host.businessEvidence.observeStage(input),
    'probe.workerSkills': () => owner.runtime.config.workerSkills,
    'probe.preflight': input => readStageObservation(owner.runtime.host.businessEvidence, input),
    'probe.catalog': async ({ refresh, ids }) => {
      const { runtime } = owner;
      if (refresh) await runtime.original.refreshDelegationCatalog();
      const ticket = { acceptanceSpec: { targetMilestone: 'pr_ready' }, assignments: [{ id: 'initial' }] };
      return ids.map(id => {
        const target = runtime.config.delegationTargets.find(t => t.instanceId === id);
        return { id, roleSkills: target.roleSkills, workerSkills: target.workerSkills,
          preflight: runtime.delegated.needsPreflight(ticket, [id]) };
      });
    },
    'probe.policy': input => owner.runtime.host.ticketPolicy(input),
    'probe.profile': ({ ticketId, assignmentId, originId, originTriggerId, workRef }) => {
      const original = owner.runtime.original;
      const trigger = { source: 'jarvis', id: originTriggerId, meta: { workRef }, dispatch: { commandId: originId } };
      const ticket = { id: ticketId, decisionId: 'profile-' + ticketId, origin: { triggerId: originTriggerId },
        mandate: { basis: { scope: { workRef } } }, assignments: [{ id: assignmentId, state: 'running' }] };
      Object.assign(ticket, original.ticketPolicy(ticket, trigger)?.fixed);
      return original.taskPromptContext({ ticket, trigger, role: 'orchestrator', version: { revision: 1 } })
        .projectProfile?.projectId;
    },
    'probe.record': ticket => owner.runtime.store.tickets.save(ticket),
    'probe.publishDemo': ({ ticket, proof, path = 'verification/demo.json' }) => {
      const files = owner.runtime.taskFiles, directory = join(owner.runtime.config.workspace, 'tasks', ticket.id);
      mkdirSync(directory, { recursive: true });
      ticket.execution = { directory };
      owner.runtime.store.tickets.save(ticket);
      mkdirSync(join(directory, 'verification'), { recursive: true });
      writeFileSync(join(directory, path), JSON.stringify(proof));
      files.register(ticket.id, [{ path }]);
      return process.pid;
    },
    'probe.release': input => owner.runtime.host.businessEvidence.beforeRelease(input),
    'probe.material': input => owner.runtime.host.verifyHostAttestedConstraints(input),
    'probe.gate': ({ ticket, candidate, queryDigest }) => verifiedGateReceipt(ticket, candidate, queryDigest),
    'probe.protected': input => owner.runtime.host.mustNotTouch(input),
    'probe.list': input => owner.runtime.taskFiles.listFinalizedArtifacts(input),
    'probe.listError': input => {
      try { owner.runtime.taskFiles.listFinalizedArtifacts(input); return null; }
      catch (error) { return { message: error.message, code: error.code ?? null }; }
    },
    'probe.supply': async (action, signal) => {
      const supply = owner.runtime.host.supplyAction;
      const response = await supply.executeSupplyAction(action, signal);
      supply.inspect(action, Buffer.from(response.data, 'base64'));
      return response;
    },
  });
}

// Boot the official local DSH profile with its installed plugins, without a
// server or a conversation. No provider credentials or external calls are needed.
async function dshContext(root) {
  const dsh = [process.env.JARVIS_DSH_PACKAGE, resolve(project, '../dsh-runtime/lib/node_modules/@deepseek-ai/dsh'),
    resolve(project, '.artifacts/dsh-runtime/lib/node_modules/@deepseek-ai/dsh'),
    join(homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh')]
    .find(dir => dir && existsSync(join(dir, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')));
  assert.ok(dsh, 'Set JARVIS_DSH_PACKAGE to the installed DSH package for the multi-process test.');
  process.env.DSH_HOME = root;
  process.env.DSH_TELEMETRY_DISABLED = '1';
  process.env.JARVIS_DSH_PACKAGE = dsh;
  delete process.env.DEEPSEEK_API_KEY;
  const mods = join(dsh, 'node_modules/@deepseek-ai');
  const { boot, initProfile, loadOverlayPatches } = await import(pathToFileURL(join(mods, 'dsh-app-boot/lib/index.js')));
  const profile = join(root, 'profiles', 'test');
  initProfile(profile, []);
  symlinkSync(join(dsh, 'node_modules'), join(profile, 'node_modules'), 'junction');
  const plugins = (file, names) => loadOverlayPatches('local', file).flatMap(part => part.insert ?? [])
    .filter(plugin => names.split(/\s+/).includes(plugin.id));
  const base = plugins(join(mods, 'dsh-base/cordis.patch.yml'), `
    timer llm deepseek-llm-api-extensions llm-deepseek token-meter session session-title typert typert-loader typert-gateway
    remote-access user-questions agent agent-default-model jobs session-persistence-jsonl attachment-local session-query-sqlite
    working-directory session-projection storage storage-json storage-domain subprocess sandbox sandbox-policy approval
    permission shell-env credentials authorization commands bash-sandbox pwsh-sandbox skill tools system-prompt agent-loop fs-sandbox`);
  const web = plugins(join(mods, 'dsh-web-app/cordis.patch.yml'),
    'workspace file-reference-local session-controller file-upload agent-preset-registry');
  web.find(plugin => plugin.id === 'agent-preset-registry').config.default = 'dsh-superagent-router';
  const presets = plugins(join(project, 'cordis.patch.yml'),
    'dsh-superagent-router-preset dsh-superagent-worker-preset dsh-superagent-worker-child-preset');
  return boot('local', join(profile, 'cordis.patch.yml'), [{ insert: [...base, ...web,
    { id: 'connection', name: '@deepseek-ai/dsh-client-connection' }, ...presets] }],
    undefined, pathToFileURL(join(dsh, 'package.json')).href);
}

const workRef = 'JW-integration', projectKey = 'project', repoId = 'code';
const binding = { instanceId: 'root', ticketId: 'T', assignmentId: 'A' };

async function supplyTest(root, db, allocator, call) {
  const { ensureBareHub, gitRun, syncLocalRepo } = await import('./workspace-hub/index.mjs');
  const { key } = await import('../lib/index.js');
  const hub = allocator.store, userLocalPath = join(root, 'source');
  mkdirSync(userLocalPath);
  const git = (...args) => gitRun(userLocalPath, args);
  await git('init', '-q', '-b', 'main');
  const path = 'guide.txt', text = randomBytes(32).toString('hex');
  writeFileSync(join(userLocalPath, path), text);
  await git('add', path);
  await git('-c', 'user.name=Test', '-c', 'user.email=local@example.invalid', 'commit', '-qm', 'Initial');
  const hubDir = await ensureBareHub(hub.dataRoot, projectKey);
  const { headSha } = await syncLocalRepo(hubDir, userLocalPath);
  const ticketDir = join(root, 'workspace', 'T');
  await allocator.mountTicketSlots({ ...binding, ticketDir, workRef, projectKey, repoId, alias: repoId, hubDir,
    commitSha: headSha, userLocalPath, repoAccessRole: 'read-verify', userOriginGrant: 'read-verify', skipInstall: true });
  const { ticketId, assignmentId } = binding;
  const supply = { operation: 'git_read', repoId, headSha, path };
  const card = key('parent-help', 'edge', 'request', '1', 'B');
  const name = 'process-delegation:supply-action:' + key(ticketId, 'decision', 'edge', supply.operation, repoId, headSha, path);
  const action = { id: key('supply-action', card, name, '1'), ...binding, decisionId: 'decision', delegationId: 'edge',
    childInstanceId: 'qa', childAssignmentId: 'B', requestId: 'request', revision: 1, attempt: 1, ...supply };
  const request = { id: 'request', revision: 1, status: 'open', assignmentId: 'B', supply };
  const edge = { delegationId: 'edge', parentTicketId: ticketId, parentAssignmentId: assignmentId };
  const entries = [
    [name, [{ status: 'pending', action }]],
    ['process-delegation:help:' + card, { id: card, ticketId, assignmentId, delegationId: 'edge', request }],
    ['process-delegation:out:edge', { submitAttempted: true,
      request: { ...edge, path: ['root'], targetInstanceId: 'qa', parentDecisionId: 'decision',
        taskContext: { materialMode: 'pull' }, tools: ['read'] },
      snapshot: { ...edge, childInstanceId: 'qa', assignmentId: 'B', help: { requests: [request] } } }],
  ];
  try {
    for (const [id, value] of entries) db.prepare('INSERT INTO kv(key,value) VALUES (?,?)').run(id, JSON.stringify(value));
    const result = await call('supply', action);
    assert.equal(Buffer.from(result.data, 'base64').toString(), text);
    await assert.rejects(call('supply', action), /已经处理过/);
    await assert.rejects(call('supply', { ...action, path: 'other' }), /授权/);
  } finally {
    for (const [id] of entries) db.prepare('DELETE FROM kv WHERE key=?').run(id);
    await allocator.releaseInstance('root');
  }
  return { userLocalPath, baseSha: headSha };
}

// Use an actual HTTP request over a duplex pair. The test host needs no TCP
// listener, credentials or access to an external production environment.
async function deployRpc(broker, token, deployPermit, revision) {
  const [client, socket] = duplexPair(), port = 43211;
  Object.assign(socket, { localAddress: '127.0.0.1', localPort: port });
  broker.createHttpServer().emit('connection', socket);
  try {
    const req = request({ hostname: '127.0.0.1', port, path: '/rpc/prod-deploy', method: 'POST',
      createConnection: () => client, headers: { Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json', Connection: 'close' } });
    const response = once(req, 'response');
    req.end(JSON.stringify({ deployPermit, args: ['--repo-id', repoId, '--pr', '12', '--revision', revision] }));
    const [res] = await response;
    return { ...JSON.parse((await buffer(res)).toString()), status: res.statusCode };
  } finally { client.destroy(); socket.destroy(); }
}

async function deployTest({ manager, item, daily, hub, call, source, queryDigest }) {
  const { ExternalOperationLedger } = await import('./workspace-hub/repo-registry.mjs');
  const { HostRepoBroker, registerDeploymentPermit } = await import('./process-runtime/host-repo-broker.mjs');
  const { AcceptanceSpecSchema } = await import('../src/core/acceptance-spec.ts');
  const { baseSha, userLocalPath } = source;
  const git = (...args) => execFileSync('git', args, { cwd: userLocalPath, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: tmpdir(),
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  const ref = 'refs/deployments/active';
  git('update-ref', ref, baseSha);
  writeFileSync(join(userLocalPath, 'guide.txt'), 'Updated');
  writeFileSync(join(userLocalPath, 'guide.test.mjs'), "import { readFileSync } from 'node:fs';\n" +
    "import assert from 'node:assert/strict';\nassert.equal(readFileSync('guide.txt','utf8'),'Updated');\n");
  git('add', 'guide.txt', 'guide.test.mjs');
  git('-c', 'user.name=Test', '-c', 'user.email=local@example.invalid', 'commit', '-qm', 'Update guide');
  execFileSync(process.execPath, ['guide.test.mjs'], { cwd: userLocalPath });
  const revision = git('rev-parse', 'HEAD'), prNumber = 12;
  const acceptanceSpec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'read', description: '能看到更新后的说明' }],
    mandatoryIds: ['read'], forbiddenChanges: [], targetMilestone: 'deployed_prod' });
  const version = { repoId, baseRef: 'main', baseSha, headSha: revision, candidateTreeSha: git('rev-parse', 'HEAD^{tree}'),
    acceptanceSpecDigest: acceptanceSpec.acceptanceSpecDigest };
  const target = { repoId, prNumber, baseRef: version.baseRef, authorInstanceId: 'dev', qaInstanceId: 'qa',
    reviewInstanceId: 'quality', isSelfRepo: true };
  const evidence = evidenceRef => ({ criterionId: 'read', verdict: 'passed', evidenceRef });
  const changedFilePaths = git('diff', '--no-renames', '--name-only', baseSha, revision, '--').split('\n');
  assert.equal(changedFilePaths.length, 2);
  const candidate = { target, currentRemoteState: version, pull: { ...version, prNumber, changedFiles: 2, renamedFiles: 0, changedFilePaths, state: 'open',
    isDraft: false, requiredChecks: ['success'], mergeable: true, testsCommitted: true, selfTestEvidence: [evidence('dev/guide')] },
    qa: { instanceId: 'qa', binding: version, verdict: 'passed', suiteEvidence: 'qa/suite', userJourneyEvidence: 'qa/journey',
      evidence: [evidence('qa/guide')] },
    review: { instanceId: 'quality', binding: version, verdict: 'passed', codeEvidence: 'quality/code',
      permissionsEvidence: 'quality/access', testIntegrityEvidence: 'quality/tests' } };
  const proof = await call('gate', { ticket: { acceptanceSpec, joinBarrier: [target], assignments: [] }, candidate, queryDigest });
  assert.equal(proof.verified, true);
  const release = { ...version, repository: 'example/code', matterId: 'alpha', workRef, action: 'deploy', prNumber };
  const scope = { instanceId: 'root', ticketId: binding.ticketId };
  const ledger = new ExternalOperationLedger(hub.db), lock = manager.launchLock;
  let submitted;
  const broker = new HostRepoBroker({ ledger, registry: hub.repoRegistry, orgTreeNodes: [{ id: 'root' }], launchLock: lock,
    beforeRelease(query) {
      const approval = daily.findReleaseApproval(query);
      if (!approval || query.revision !== revision) return false;
      return { allowed: true,
        verifiedGateReceipt: { ...proof, workRef, targetRef: '12', action: 'deploy', revision },
        humanReleaseGrant: { ...approval.binding, ...approval, workRef, targetRef: '12', authorized: true, revision } };
    },
    inspectDeployedRelease: () => ({ revision: git('rev-parse', ref), environment: 'production', repoId,
      repository: release.repository, credentialId: 'acct', operationId: submitted?.operationId }),
    deployProduction(input) {
      assert.equal(lock.db.isTransaction, true);
      submitted = ledger.getOperation(input.operationId);
      git('update-ref', ref, input.revision, input.expectedBefore.revision);
    },
  });
  const token = broker.issueLease({ ...lock.revisions(scope), orgId: 'root', workRef, ticketId: binding.ticketId,
    assignmentId: binding.assignmentId, runId: 'run', fence: 1, allowedRepoIds: [repoId], expiresAt: Date.now() + 60000,
    verifiedGateReceipt: { ...proof, workRef, targetRef: '12', action: 'deploy', revision },
    birthRepoGrant: 'release-merge', userOriginGrant: 'release-merge', allowedActions: ['prod_deploy'],
    checkPermit: () => lock.revisions(scope) });
  const attempt = async () => {
    const permit = manager.operationPermits.gate(item, item.generation).open({ ...binding,
      sessionId: 'worker', tool: 'bash', deployment: true });
    permit.accept({ id: permit.id });
    const active = registerDeploymentPermit({ ...binding, leaseToken: token, repoId, prNumber, revision,
      signal: permit.deploymentSignal, launch: permit.consumePermit });
    try { return await deployRpc(broker, token, active.id, revision); }
    finally { active.finish(); permit.finish(); }
  };
  try {
    assert.equal((await attempt()).status, 403);
    assert.equal(submitted, undefined);
    const { conversationId, generation } = daily.sessionBinding();
    daily.recordReleaseApproval({ ...release, conversationId, generation, requestId: 'approval',
      userId: 'user', source: 'user', manual: true });
    const sent = await attempt();
    assert.equal(sent.status, 200, sent.stderr);
    assert.equal(submitted.state, 'submitted');
    assert.equal(submitted.kind, 'prod_deploy');
    assert.equal(submitted.environment, 'production');
    assert.equal(submitted.expectedBefore.revision, baseSha);
    assert.equal(submitted.expectedAfter.revision, revision);
    assert.equal(git('rev-parse', ref), revision);
    assert.equal(ledger.getOperation(submitted.operationId).state, 'observed');
  } finally { await broker.close(); }
}

async function independentDemo(manager, hub, query, call) {
  const producer = { instanceId: 'qa', ticketId: 'qa-ticket', assignmentId: 'qa-report' };
  const { acceptanceSpec } = query;
  const proof = { authorInstanceId: 'root', acceptanceSpecDigest: acceptanceSpec.acceptanceSpecDigest,
    evidence: [{ criterionId: 'read', verdict: 'passed', evidenceRef: 'qa/guide' }] };
  const ticket = { id: producer.ticketId, decisionId: 'qa-decision', acceptanceSpec,
    origin: { triggerId: 'delegation:qa' }, ended: { outcome: 'completed', by: 'executor', at: new Date().toISOString() },
    mandate: { basis: { via: 'delegation', delegation: { delegationId: 'qa-job', tools: ['read'],
      parentInstanceId: 'root', parentTicketId: binding.ticketId, parentAssignmentId: binding.assignmentId,
      parentDecisionId: query.decisionId } } },
    assignments: [{ id: producer.assignmentId, state: 'ended', acceptanceSpec, report: { state: 'ready' } }] };
  await manager.start('qa');
  const item = manager.instance('qa');
  hub.bindMaterialWork({ ...producer, workRef });
  const pid = await item.peer.call('probe.publishDemo', { ticket, proof }, 15000);
  assert.notEqual(pid, manager.instance('root').child.pid);
  const [published] = hub.finalizeReportedArtifacts({ ...producer, stateDir: item.config.stateDir, workRef });
  assert.equal(published.version.path, 'verification/demo.json');
  const observed = await call('observe', { ...query, producers: [producer] });
  assert.deepEqual(observed.sources, [producer]);
  assert.deepEqual(observed.observation.demo, { ...proof, qaInstanceId: 'qa' });
  const old = { ...producer, ticketId: 'qa-previous', assignmentId: 'qa-earlier' };
  const prior = structuredClone(ticket);
  prior.id = old.ticketId;
  prior.mandate.basis.delegation.parentAssignmentId = 'earlier';
  prior.assignments[0].id = old.assignmentId;
  prior.assignments[0].stageEvidence = { demo: { ...proof, evidence: [] } };
  hub.bindMaterialWork({ ...old, workRef });
  await item.peer.call('probe.record', prior, 5000);
  for (const producers of [[old, producer], [producer, old]]) {
    const refreshed = await call('observe', { ...query, producers });
    assert.deepEqual(refreshed.sources, [producer]);
    assert.deepEqual(refreshed.observation.demo, observed.observation.demo);
  }
  await assert.rejects(call('observe', { ...query, producers: [{ ...producer, assignmentId: 'other' }] }), /无法核对/);
  const [grant] = await call('list', { ...binding, receiver: 'root' });
  assert.equal(grant.originWorkRef, workRef);
  assert.deepEqual(grant.version, published.version);
  const access = hub.authorizeMaterialGrant({ ...binding, receiver: 'root', artifact: published });
  assert.equal(access.readOnlyPath, access.immutablePath);
  assert.equal(access.copiedBytes, 0);
  assert.equal(hub.revokeMaterialGrant(access.grantId), true);
  await assert.rejects(call('observe', { ...query, producers: [producer] }), /授权/);
  assert.deepEqual(await call('list', { ...binding, receiver: 'root' }), []);

  // The default manager must authorize the actual operations department,
  // even without a custom materialAuthority callback.
  const ops = { instanceId: 'ops', ticketId: 'operations', assignmentId: 'release' };
  await manager.start('ops');
  const reader = manager.instance('ops').peer;
  await reader.call('probe.record', { id: ops.ticketId, decisionId: 'release-decision',
    origin: { triggerId: 'delegation:ops' }, mandate: structuredClone(ticket.mandate),
    assignments: [{ id: ops.assignmentId, state: 'running', acceptanceSpec }] }, 5000);
  hub.bindMaterialWork({ ...ops, workRef });
  const privateProducer = { ...producer, ticketId: 'qa-private', assignmentId: 'deployment-data' };
  const privateTicket = structuredClone(ticket);
  privateTicket.id = privateProducer.ticketId;
  Object.assign(privateTicket.assignments[0], { id: privateProducer.assignmentId,
    report: { state: 'ready', materialVisibility: 'restricted_ops' } });
  hub.bindMaterialWork({ ...privateProducer, workRef });
  await item.peer.call('probe.publishDemo', { ticket: privateTicket, proof }, 15000);
  const [restricted] = hub.finalizeReportedArtifacts({ ...privateProducer, stateDir: item.config.stateDir, workRef });
  assert.deepEqual(await call('list', { ...binding, receiver: 'root' }), []);
  const allowed = await reader.call('probe.list', { ...ops, receiver: ops.instanceId }, 5000);
  assert.ok(allowed.some(a => a.ticketId === privateProducer.ticketId));
  assert.equal(hub.authorizeMaterialGrant({ ...ops, receiver: ops.instanceId, artifact: restricted }).copiedBytes, 0);
  manager.launchLock.pause({ instanceId: ops.instanceId, ticketId: ops.ticketId });
  try {
    assert.deepEqual(await reader.call('probe.listError', { ...ops, receiver: ops.instanceId }, 5000),
      { message: '没有这份材料的有效授权，请核对当前任务和可见范围。', code: 'MATERIAL_DENIED' });
  } finally {
    manager.launchLock.resume({ instanceId: ops.instanceId, ticketId: ops.ticketId });
  }
  const stopFence = { operationId: 'jc_' + 'b'.repeat(32), ticketId: ops.ticketId, decisionId: 'release-decision' };
  manager.operationStops.change(ops.instanceId, { ...stopFence, phase: 'pending' }, () => {});
  try {
    assert.deepEqual(await reader.call('probe.listError', { ...ops, receiver: ops.instanceId }, 5000),
      { message: '该派工正在撤销，暂不能启动新命令。', code: 'TICKET_STOP_FENCED' });
  } finally {
    manager.operationStops.change(ops.instanceId, { ...stopFence, phase: 'settled' }, () => {});
  }
  const afterFence = await reader.call('probe.list', { ...ops, receiver: ops.instanceId }, 5000);
  assert.ok(afterFence.some(a => a.ticketId === privateProducer.ticketId));
  return published;
}

async function customObservations(manager, call, ticket, query) {
  const { AcceptanceSpecSchema } = await import('../src/core/acceptance-spec.ts');
  const { fingerprint } = await import('../lib/jarvis-gateway.js');
  const acceptanceSpec = AcceptanceSpecSchema.parse({ criteria: query.acceptanceSpec.criteria,
    mandatoryIds: ['test'], forbiddenChanges: [], targetMilestone: 'deployed_prod' });
  const before = manager.businessEvidence;
  const pull = { changedFiles: 2 };
  const candidate = { pull };
  manager.businessEvidence = Object.assign(async () => assert.fail('expected stage observer'), {
    observeStage: input => ({ observation: { candidates: [candidate] }, sources: [], queryDigest: fingerprint(input) }),
  });
  try {
    const inspect = () => call('preflight', { ...query, acceptanceSpec });
    await call('record', { ...ticket, acceptanceSpec, assignments: [{ ...ticket.assignments[0], acceptanceSpec }] });
    await assert.rejects(inspect(), /改动清单/);
    for (const paths of [[], ['a'], ['a', 'a'], ['a', '../b'], [{ oldPath: 'a', newPath: 'b' }],
      [{ status: 'renamed', filename: 'a' }, 'b']]) {
      pull.changedFilePaths = paths;
      await assert.rejects(inspect(), /改动清单/);
    }
    pull.renamedFiles = 1;
    pull.changedFilePaths = [{ filename: 'docs/a', previous_filename: 'public/a.css' }, 'b'];
    candidate.changedFilePaths = ['b'];
    await assert.rejects(inspect(), /改动清单/);
    candidate.changedFilePaths = ['unrelated', 'b'];
    await assert.rejects(inspect(), /改动清单/);
    candidate.changedFilePaths = ['docs/a', 'b'];
    assert.deepEqual((await inspect()).observation.candidates, [candidate]);
    candidate.changedFilePaths = ['public/a.css', 'docs/a', 'b'];
    const build = { environment: 'production', files: [] };
    for (const environment of ['preview', 'staging', 'development', 'prod', undefined]) {
      const other = { ...build, environment };
      for (const pair of [{ build: other }, { build, deployed: other }]) {
        candidate.assetManifest = pair;
        await assert.rejects(inspect(), /静态文件清单/);
      }
    }
    candidate.assetManifest = { build, deployed: build };
    candidate.projectProfile = { environment: 'preview' };
    await assert.rejects(inspect(), /生产环境/);
    delete candidate.projectProfile;
    assert.deepEqual((await inspect()).observation.candidates, [candidate]);
    delete pull.changedFilePaths;
    candidate.changedFilePaths = [{ oldPath: 'public/a.css', newPath: 'docs/a' }, 'b'];
    assert.deepEqual((await inspect()).observation.candidates, [candidate]);
    delete pull.renamedFiles;
    await call('record', ticket);
    candidate.changedFilePaths = ['b'];
    await assert.rejects(call('preflight', query), /改动清单/);
    delete candidate.changedFilePaths;
    assert.deepEqual((await call('preflight', query)).observation.candidates, [candidate]);
  } finally {
    manager.businessEvidence = before;
    await call('record', ticket);
  }
}

async function projectPolicy(manager, daily, gateway, ledger, hub, call, source) {
  const { registerPromptWorkspace } = await import('./process-runtime/native-host.mjs');
  const { ensureBareHub, syncLocalRepo } = await import('./workspace-hub/index.mjs');
  const { conversationId } = daily.sessionBinding();
  const request = (ticketId, tags) => {
    const quote = '核对项目说明 ' + ticketId;
    const order = gateway.submit({ operation: 'new', request: { quote, summary: quote } },
      { source: 'user', userMessageId: ticketId, conversationId, text: quote, at: new Date().toISOString(),
        userContext: { tags } });
    assert.equal(order.status, 'queued');
    ledger.claim(Date.now() + 60000);
    return { ...binding, ticketId, assignmentId: ticketId + '-assignment', originInstanceId: 'root',
      originTriggerId: 'jarvis:' + order.commandId, workRef: order.workRef, originId: order.commandId };
  };
  const tag = { id: 'matter:alpha', kind: 'matter', name: '说明', contextText: '核对说明' };
  const owner = manager.workspaceRuntime, detach = registerPromptWorkspace(manager);
  manager.workspaceRuntime = { store: daily };
  try {
    const matter = request('project-by-matter', [tag]);
    assert.deepEqual(await call('policy', { ...matter, matterIds: ['alpha'] }), { projectProfile: { projectId: projectKey } });
    assert.equal(await call('profile', matter), projectKey);
    assert.equal(await call('policy', request('mixed', [tag, { ...tag, id: 'proj:other', kind: 'project' }])), null);
    const scoped = request('project-by-scope', []);
    hub.setWorkScopes(scoped.workRef, [{ projectKey, matterId: 'alpha', sources: [] }]);
    assert.deepEqual(await call('policy', scoped), { projectProfile: { projectId: projectKey } });
    hub.addWorkScope(scoped.workRef, { projectKey: 'other', sources: [] });
    assert.equal(await call('policy', scoped), null);
    const multi = request('project-by-repos', []);
    assert.equal(await call('policy', { ...multi, projectIds: ['forged'], matterIds: ['alpha'] }), null);
    const second = 'manual';
    hub.repoRegistry.upsertProjectRepository({ repoId: second, alias: second, slug: 'example/manual',
      projectId: projectKey, credentialId: 'acct' });
    const repositories = [];
    for (const id of [repoId, second]) {
      hub.recordWorkRepoGrant({ workRef: multi.workRef, repoId: id, originId: multi.originId, userOriginGrant: 'read-verify' });
      const hubDir = await ensureBareHub(hub.dataRoot, id);
      const { headSha } = await syncLocalRepo(hubDir, source.userLocalPath);
      repositories.push({ repoId: id, alias: id, hubDir, userLocalPath: source.userLocalPath, commitSha: headSha,
        repoAccessRole: 'read-verify', userOriginGrant: 'read-verify', skipInstall: true });
    }
    assert.deepEqual(await call('policy', multi), { projectProfile: { projectId: projectKey } });
    assert.equal(await call('profile', multi), projectKey);
    const item = manager.instance('root'), ticketDir = join(item.config.workspace, multi.ticketId);
    const mounted = await item.native.dispatch('prepareTicketWorkspace', { ...multi, repositories, ticketDir },
      AbortSignal.timeout(15000));
    assert.equal(mounted.projectId, projectKey);
    assert.deepEqual(mounted.repoScopes, [repoId, second].map(id => ({ projectId: projectKey, repoId: id, repoRole: 'read-verify' })));
    assert.equal(mounted.projectRevision, undefined);
    hub.repoRegistry.upsertProjectRepository({ repoId: 'extra', alias: 'extra', slug: 'example/extra',
      projectId: 'another', credentialId: 'acct' });
    hub.repoRegistry.setOrgRepoPolicy({ orgId: 'root', projectId: 'another', repoAccessRole: 'read-verify' });
    hub.recordWorkRepoGrant({ workRef: multi.workRef, repoId: 'extra', originId: multi.originId, userOriginGrant: 'read-verify' });
    assert.equal(await call('policy', multi), null);
  } finally {
    detach();
    manager.workspaceRuntime = owner;
    await manager.workspaceAllocator.releaseInstance('root');
  }
}

async function publishedPolicy(t, manager, hub, call, daily, source) {
  const { AcceptanceSpecSchema } = await import('../src/core/acceptance-spec.ts');
  const acceptanceSpec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'test', description: '核对测试' }],
    mandatoryIds: ['test'], forbiddenChanges: [], targetMilestone: 'pr_ready' });
  const { acceptanceSpecDigest } = acceptanceSpec;
  const { GatewayLedger, GatewayService } = await import('../lib/jarvis-gateway.js');
  const { ExternalOperationLedger } = await import('./workspace-hub/repo-registry.mjs');
  const identity = { deploymentId: 'root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(manager.instance('root').config.stateDir, 'jarvis-gateway.sqlite'), identity);
  try {
    const gateway = new GatewayService(ledger, { available: () => true, related: () => [] }, identity);
    const quote = '请提交说明和测试';
    const order = gateway.submit({ operation: 'new', request: { quote, summary: quote } },
      { source: 'user', userMessageId: 'new-pr', conversationId: 'c', text: quote, at: new Date().toISOString() });
    assert.equal(order.status, 'queued');
    // Hold the test order in the real Gateway queue, without a model turn.
    ledger.claim(Date.now() + 60000);
    const request = { ...binding, ticketId: 'late-pr', assignmentId: 'dispatch', originInstanceId: 'root',
      originTriggerId: 'jarvis:' + order.commandId, workRef: order.workRef, acceptanceSpecDigest };
    assert.equal(await call('policy', request), null);
    const ticket = { id: request.ticketId, decisionId: 'dispatch-decision', acceptanceSpec,
      origin: { triggerId: request.originTriggerId }, mandate: { basis: { scope: { workRef: order.workRef } } },
      assignments: [{ id: request.assignmentId, state: 'running', acceptanceSpec }] };
    await call('record', ticket);
    const query = { phase: 'preflight', ticketId: request.ticketId, assignmentId: request.assignmentId,
      decisionId: 'dispatch-decision', revision: 0, producers: [], acceptanceSpec };
    assert.deepEqual((await call('observe', query)).observation.candidates, []);
    await t.test('R4-02 and R4-03 verify custom stage file coverage and production manifests over IPC',
      () => customObservations(manager, call, ticket, query));
    await manager.start('dev');
    const author = { instanceId: 'dev', ticketId: 'dev-job', assignmentId: 'development' };
    await manager.instance('dev').peer.call('probe.record', { id: author.ticketId, decisionId: 'dev-decision',
      origin: { triggerId: 'delegation:dev' }, mandate: { basis: { via: 'delegation',
        delegation: { parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId,
          parentDecisionId: query.decisionId, tools: ['read'] } } },
      assignments: [{ id: author.assignmentId, state: 'running', acceptanceSpec }] }, 5000);
    hub.bindMaterialWork({ ...author, workRef: order.workRef });
    const operations = new ExternalOperationLedger(hub.db);
    const after = { slug: 'example/code', base: 'main', head: 'topic', headSha: 'a'.repeat(40) };
    const op = operations.prepareOperation({ orgId: 'dev', workRef: order.workRef, kind: 'gh_pr_create',
      repoId, targetRef: 'topic', assignmentId: 'development', runId: 'development-run', authorityRevision: 1,
      executionEpoch: 1, idempotencyKey: 'late-creation', expectedBefore: { exists: false }, expectedAfter: after });
    operations.markSubmitted(op.operationId, () => true);
    operations.recordReportedPull(op.operationId, 83);
    assert.equal(await call('policy', request), null);
    operations.clearSending(op.operationId);
    const done = await operations.reconcileOperation(op.operationId, () => ({ snapshot: after, evidence: { number: 83 } }));
    assert.equal(done.state, 'observed');
    const expected = [{ repoId, prNumber: 83, baseRef: 'main', authorInstanceId: 'dev',
      qaInstanceId: 'qa', reviewInstanceId: 'quality', isSelfRepo: true }];
    assert.deepEqual((await call('policy', request)).joinBarrier, expected);
    // Coordinator receives only joinBarrier (no verifier/reviewer pullGrants); QA and Quality receive host-attested pullGrants.
    assert.equal((await call('policy', request)).pullGrants, undefined);
    for (const orgId of ['qa', 'quality']) {
      hub.repoRegistry.setOrgRepoPolicy({ projectId: projectKey, orgId, repoAccessRole: 'none' });
      await assert.rejects(call('policy', request), /无法确认独立测试/);
      await assert.rejects(call('observe', { ...query, targets: expected }), /无法确认独立测试/);
      hub.repoRegistry.setOrgRepoPolicy({ projectId: projectKey, orgId, repoAccessRole: 'read-verify' });
    }
    assert.deepEqual((await call('policy', request)).joinBarrier, expected);
    assert.equal((await call('policy', request)).pullGrants, undefined);
    // Un-delegated org calls to ticketPolicy without matching parent delegation are denied,
    // as are spoofed decisionIds on existing saved tickets.
    const parentTicket = { ...ticket, assignments: [{ ...ticket.assignments[0], executionTarget: 'qa', executionTargets: ['qa', 'quality'] }] };
    await call('record', parentTicket);
    await manager.start('qa');
    await manager.start('quality');
    await assert.rejects(manager.instance('qa').peer.call('probe.policy',
      { ...request, instanceId: 'qa', ticketId: 'qa-unauth', assignmentId: 'qa-run', decisionId: 'qa-dec' }, 10000),
      /无法确认这份资料与本次工作的关系/);
    await manager.instance('qa').peer.call('probe.record', {
      id: 'qa-existing', decisionId: 'real-qa-dec', acceptanceSpec,
      origin: { triggerId: 'delegation:qa' }, mandate: { basis: { via: 'delegation',
        delegation: { parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId,
          parentDecisionId: ticket.decisionId, tools: ['read'] } } },
      assignments: [{ id: 'qa-existing-run', state: 'running', acceptanceSpec }],
    }, 5000);
    await assert.rejects(manager.instance('qa').peer.call('probe.policy',
      { ...request, instanceId: 'qa', ticketId: 'qa-existing', assignmentId: 'qa-existing-run', decisionId: 'spoofed-dec' }, 10000),
      /无法确认这份资料与本次工作的关系/);
    // Reusing a ticket from another workRef (independentDemo's JW-integration qa-ticket) is also denied.
    await assert.rejects(manager.instance('qa').peer.call('probe.policy',
      { ...request, instanceId: 'qa', ticketId: 'qa-ticket', assignmentId: 'qa-pr-run', decisionId: 'qa-pr-decision',
        parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId, parentDecisionId: ticket.decisionId }, 10000),
      /无法确认这份资料与本次工作的关系/);
    for (const [roleOrg, role] of [['qa', 'verifier'], ['quality', 'reviewer']]) {
      const rolePolicy = await manager.instance(roleOrg).peer.call('probe.policy',
        { ...request, instanceId: roleOrg, ticketId: roleOrg + '-pr-ticket', assignmentId: roleOrg + '-pr-run', decisionId: roleOrg + '-pr-decision',
          parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId, parentDecisionId: ticket.decisionId }, 10000);
      assert.deepEqual(rolePolicy.joinBarrier, expected);
      assert.deepEqual(rolePolicy.pullGrants, [{
        ticketId: roleOrg + '-pr-ticket', decisionId: roleOrg + '-pr-decision', repoId, repository: 'example/code',
        prNumber: 83, thread: 'github-pr:example/code#83', workRef: request.workRef, role,
      }]);
    }
    // Foreign sub-coordinator branch does not see dev's PR #83; multi-QA selection picks explicit dept-1 when permitted.
    await manager.start('second');
    const foreignCoord = {
      id: 'second-pr-ticket', decisionId: 'second-pr-dec', acceptanceSpec,
      origin: { triggerId: 'delegation:second' }, mandate: { basis: { via: 'delegation',
        delegation: { parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId,
          parentDecisionId: ticket.decisionId, tools: ['read'] } } },
      assignments: [{ id: 'second-pr-run', state: 'running', acceptanceSpec }],
    };
    await manager.instance('second').peer.call('probe.record', foreignCoord, 5000);
    hub.bindMaterialWork({ instanceId: 'second', ticketId: 'second-pr-ticket', assignmentId: 'second-pr-run', workRef: request.workRef });
    assert.equal(await manager.instance('second').peer.call('probe.policy',
      { ...request, instanceId: 'second', ticketId: 'second-pr-ticket', assignmentId: 'second-pr-run', decisionId: 'second-pr-dec' }, 10000), null);
    hub.repoRegistry.setOrgRepoPolicy({ projectId: projectKey, orgId: 'dept-1', repoAccessRole: 'read-verify' });
    try {
      await call('record', { ...ticket, assignments: [{ ...ticket.assignments[0], executionTargets: ['dept-1', 'quality'] }] });
      assert.deepEqual((await call('policy', request)).joinBarrier, [{
        repoId, prNumber: 83, baseRef: 'main', authorInstanceId: 'dev',
        qaInstanceId: 'dept-1', reviewInstanceId: 'quality', isSelfRepo: true,
      }]);
    } finally {
      hub.repoRegistry.setOrgRepoPolicy({ projectId: projectKey, orgId: 'dept-1', repoAccessRole: 'none' });
    }
    await call('record', ticket);
    // Initial single-target trigger-bound routes omit executionTarget on assignments[0]
    // and store the target in parent KV (process-delegation:route:* or process-delegation:out:*).
    const rootDb = new DatabaseSync(join(manager.instance('root').config.stateDir, 'orchestrator.sqlite'));
    const routeKey = 'process-delegation:route:' + request.originTriggerId;
    const outKey = 'process-delegation:out:test-init-route';
    try {
      rootDb.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(routeKey, JSON.stringify({ target: 'second' }));
      assert.deepEqual(await manager.instance('second').peer.call('probe.policy',
        { ...request, instanceId: 'second', ticketId: 'second-init-ticket', assignmentId: 'second-init-run', decisionId: 'second-init-dec',
          parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId, parentDecisionId: ticket.decisionId }, 10000),
        { completionPolicy: { mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] } });
      await assert.rejects(manager.instance('qa').peer.call('probe.policy',
        { ...request, instanceId: 'qa', ticketId: 'qa-init-unauth', assignmentId: 'qa-init-run', decisionId: 'qa-init-dec',
          parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId, parentDecisionId: ticket.decisionId }, 10000),
        /无法确认这份资料与本次工作的关系/);
      rootDb.prepare('DELETE FROM kv WHERE key = ?').run(routeKey);
      rootDb.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(outKey, JSON.stringify({
        request: { parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId, parentDecisionId: ticket.decisionId, targetInstanceId: 'second' },
        commands: {},
      }));
      assert.deepEqual(await manager.instance('second').peer.call('probe.policy',
        { ...request, instanceId: 'second', ticketId: 'second-init-ticket-2', assignmentId: 'second-init-run-2', decisionId: 'second-init-dec-2',
          parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId, parentDecisionId: ticket.decisionId }, 10000),
        { completionPolicy: { mode: 'all_deliverables', reportRequired: true, requiredPulls: [], deliverables: [] } });
      rootDb.prepare('DELETE FROM kv WHERE key = ?').run(outKey);
      rootDb.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(routeKey, JSON.stringify({ target: 'second' }));
      await call('record', { ...ticket, assignments: [ticket.assignments[0], { id: 'cont-run', state: 'running', continuation: { reviewId: 'r1', instructions: 'local' } }] });
      await assert.rejects(manager.instance('second').peer.call('probe.policy',
        { ...request, instanceId: 'second', ticketId: 'second-cont-ticket', assignmentId: 'second-cont-run', decisionId: 'second-cont-dec',
          parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: 'cont-run', parentDecisionId: ticket.decisionId }, 10000),
        /无法确认这份资料与本次工作的关系/);
    } finally {
      rootDb.prepare('DELETE FROM kv WHERE key IN (?, ?)').run(routeKey, outKey);
      rootDb.close();
      await call('record', ticket);
    }
    // The original coordinator has no pinned targets yet. Discovery must
    // actually request the published PR, and a missing birth grant must
    // still stop the host before it contacts a remote repository.
    await assert.rejects(call('observe', query), /仓库读取权限/);
    await assert.rejects(call('observe', { ...query, targets: expected }), /仓库读取权限/);
    for (const change of [{ prNumber: 42 }, { repoId: 'other' }, { qaInstanceId: 'other-qa' },
      { reviewInstanceId: 'dev' }, { baseRef: 'other' }]) {
      await assert.rejects(call('observe', { ...query, targets: [{ ...expected[0], ...change }] }), /工作报告或验收要求已经变化/);
    }
    await t.test('late PR discovery accepts both IPC query shapes and rechecks each permission after network reads',
      sub => publishedObservations(sub, hub, call, { manager, request, author, ticket, query, expected, operations }));
    await t.test('R4-12 resolves original matter tags and the project shared by independently granted mounts',
      () => projectPolicy(manager, daily, gateway, ledger, hub, call, source));
  } finally { ledger.close(); }
}

// Only the keychain and GitHub HTTP boundary are offline. Both stage queries
// pass through the actual child IPC, repository grants, and SQLite owners.
async function publishedObservations(t, hub, call, { manager, request, author, ticket, query, expected, operations }) {
  const repository = 'example/code', credentialId = 'acct', accountId = 31, repositoryId = 32;
  const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40), revision = 'c'.repeat(40), tree = 'd'.repeat(40);
  const repo = { id: repositoryId, full_name: repository };
  const pull = { number: 83, state: 'open', draft: false, mergeable: true, merged: false, changed_files: 1,
    base: { ref: 'main', sha: baseSha, repo }, head: { sha: headSha }, merge_commit_sha: revision };
  const commit = { sha: revision, commit: { tree: { sha: tree } }, parents: [{ sha: baseSha }, { sha: headSha }] };
  const branch = { protected: false, commit: { sha: baseSha } };
  const files = [{ filename: 'public/main.css', status: 'modified', additions: 1 }];
  const responses = new Map([
    ['', repo], ['/pulls/83', pull], ['/commits/' + revision, commit],
    ['/pulls/83/files?per_page=100&page=1', files], ['/branches/main', branch],
    ['/commits/' + headSha + '/check-runs?per_page=100', { check_runs: [], total_count: 0 }],
    ['/commits/' + headSha + '/status?per_page=100', { statuses: [], total_count: 0, sha: headSha }],
  ]);
  hub.snapshotRepoGrants({ ...author, repoId, workRef: request.workRef, originId: request.originTriggerId,
    userOriginGrant: 'branch-write', birthRepoGrant: 'branch-write', remoteGrant: 'branch-write' });
  hub.repoRegistry.upsertCredentialProfile({ id: credentialId, kind: 'keychain-token', label: 'Local',
    verifiedPull: true, accountLogin: 'local', checkedAt: Date.now() });
  const token = randomBytes(30).toString('hex');
  hub.secretResolver = profile => profile.id === credentialId ? token : undefined;
  let revoke = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { origin, pathname, search } = new URL(url);
    assert.equal(origin, 'https://api.github.com');
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    if (pathname === '/user') return Response.json({ id: accountId, login: 'local' });
    assert.ok(pathname.startsWith('/repos/' + repository));
    const suffix = pathname.slice(('/repos/' + repository).length) + search;
    if (revoke && suffix === '/branches/main')
      hub.repoRegistry.setOrgRepoPolicy({ orgId: 'qa', projectId: projectKey, repoAccessRole: 'none' });
    assert.ok(responses.has(suffix), suffix);
    return Response.json(responses.get(suffix));
  });
  const observe = targets => call('preflight', { ...query, targets });
  const original = await observe(undefined), enriched = await observe(expected);
  assert.deepEqual(original.observation.candidates.map(c => c.target), expected);
  assert.deepEqual(enriched.observation, original.observation);
  assert.notEqual(original.queryDigest, enriched.queryDigest);
  revoke = true;
  await assert.rejects(observe(expected), /独立测试|仓库读取权限/);
  revoke = false;
  hub.repoRegistry.setOrgRepoPolicy({ orgId: 'qa', projectId: projectKey, repoAccessRole: 'read-verify' });
  await call('record', { ...ticket, joinBarrier: [] });
  assert.deepEqual((await observe(expected)).observation, original.observation);
  assert.deepEqual((await observe(undefined)).observation, original.observation);
  await call('record', { ...ticket, joinBarrier: expected });
  await assert.rejects(observe(undefined), /工作报告或验收要求已经变化/);
  await assert.rejects(observe([{ ...expected[0], prNumber: 84 }]), /工作报告或验收要求已经变化/);

  await t.test('stageProducers rejects flat verdicts and extra binding keys with file diagnostics while accepting nested qa/quality records', async () => {
    const devBinding = { repoId, baseRef: 'main', baseSha, headSha, candidateTreeSha: tree, acceptanceSpecDigest: request.acceptanceSpecDigest };
    const devArtifact = { prNumber: 83, binding: devBinding,
      selfTestEvidence: [{ criterionId: 'test', verdict: 'passed', evidenceRef: 'dev/test' }] };
    const qaProducer = { instanceId: 'qa', ticketId: 'qa-stage-ticket', assignmentId: 'qa-stage-run' };
    const qrProducer = { instanceId: 'quality', ticketId: 'qr-stage-ticket', assignmentId: 'qr-stage-run' };
    const verifyReview = { id: 'review', at: new Date().toISOString(), contextRef: 'ctx', evidenceRef: 'ev', summary: 'ready', verificationRevision: 1 };
    const verifyTicket = { ...ticket, joinBarrier: expected, assignments: [{
      ...ticket.assignments[0], report: { state: 'waiting', summary: 'ready', at: verifyReview.at }, resultReviews: [verifyReview],
    }] };
    await call('record', verifyTicket);
    const devTicket = { id: author.ticketId, decisionId: 'dev-decision', acceptanceSpec: query.acceptanceSpec,
      origin: { triggerId: 'delegation:dev' }, mandate: { basis: { via: 'delegation',
        delegation: { parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId,
          parentDecisionId: query.decisionId, tools: ['read'] } } },
      assignments: [{ id: author.assignmentId, state: 'ended', acceptanceSpec: query.acceptanceSpec, report: { state: 'ready' } }] };
    await manager.instance('dev').peer.call('probe.publishDemo', { ticket: devTicket, proof: devArtifact, path: 'verification/development.json' }, 15000);
    hub.finalizeReportedArtifacts({ ...author, stateDir: manager.instance('dev').config.stateDir, workRef: request.workRef });

    const leafTicket = ({ instanceId, ticketId, assignmentId }, extra = {}) => ({
      id: ticketId, decisionId: instanceId + '-dec', acceptanceSpec: query.acceptanceSpec,
      origin: { triggerId: 'delegation:' + instanceId }, mandate: { basis: { via: 'delegation',
        delegation: { parentInstanceId: 'root', parentTicketId: request.ticketId, parentAssignmentId: request.assignmentId,
          parentDecisionId: query.decisionId, tools: ['read'] } } },
      assignments: [{ id: assignmentId, state: 'ended', acceptanceSpec: query.acceptanceSpec, report: { state: 'ready' }, ...extra }],
    });
    const publishRole = async (producer, path, proof) => {
      const peer = manager.instance(producer.instanceId).peer;
      hub.bindMaterialWork({ ...producer, workRef: request.workRef });
      await peer.call('probe.publishDemo', { ticket: leafTicket(producer), proof, path }, 15000);
      hub.finalizeReportedArtifacts({ ...producer, stateDir: manager.instance(producer.instanceId).config.stateDir, workRef: request.workRef });
    };
    const stageQuery = { phase: 'verification', ticketId: verifyTicket.id, assignmentId: verifyTicket.assignments[0].id,
      decisionId: verifyTicket.decisionId, reviewId: verifyReview.id, evidenceRef: verifyReview.evidenceRef,
      revision: verifyReview.verificationRevision, acceptanceSpec: query.acceptanceSpec, targets: expected,
      producers: [author, qaProducer, qrProducer] };

    const validQa = { prNumber: 83, binding: devBinding,
      verdict: { instanceId: 'qa', binding: devBinding, verdict: 'passed', suiteEvidence: 'qa/suite',
        corePathEvidence: 'qa/core', evidence: [{ criterionId: 'test', verdict: 'passed', evidenceRef: 'qa/test' }] } };
    const initialQr = { prNumber: 83, binding: devBinding,
      verdict: { instanceId: 'quality', binding: devBinding, verdict: 'passed', reviewMode: 'static',
        codeEvidence: 'qr/code-init', permissionsEvidence: 'qr/perm-init', testIntegrityEvidence: 'qr/test-init' } };
    const validQr = { prNumber: 83, binding: devBinding,
      verdict: { instanceId: 'quality', binding: devBinding, verdict: 'passed', reviewMode: 'static',
        codeEvidence: 'qr/code', permissionsEvidence: 'qr/perm', testIntegrityEvidence: 'qr/test' } };
    await publishRole(qrProducer, 'verification/quality.json', initialQr);

    await publishRole(qaProducer, 'verification/qa.json', { prNumber: 83, binding: devBinding, verdict: 'passed' });
    await assert.rejects(call('observe', stageQuery), /verification\/qa\.json.*顶层 verdict 必须为包含 instanceId/);

    await publishRole(qaProducer, 'verification/qa.json', { prNumber: 83, binding: { ...devBinding, repository: 'example/code' },
      verdict: { instanceId: 'qa', binding: { ...devBinding, repository: 'example/code' }, verdict: 'passed', suiteEvidence: 'qa/s',
        corePathEvidence: 'qa/c', evidence: [{ criterionId: 'test', verdict: 'passed', evidenceRef: 'qa/t' }] } });
    await assert.rejects(call('observe', stageQuery), /verification\/qa\.json.*存在多余字段：repository/);

    await publishRole(qaProducer, 'verification/qa.json', { prNumber: 83, binding: devBinding,
      verdict: { instanceId: 'wrong-qa', binding: devBinding, verdict: 'passed', suiteEvidence: 'qa/s',
        corePathEvidence: 'qa/c', evidence: [{ criterionId: 'test', verdict: 'passed', evidenceRef: 'qa/t' }] } });
    await assert.rejects(call('observe', stageQuery), /verification\/qa\.json.*verdict\.instanceId 必须为当前部门 qa/);

    await publishRole(qaProducer, 'verification/qa.json', validQa);
    await publishRole(qrProducer, 'verification/quality.json', { prNumber: 83, binding: devBinding, verdict: 'passed' });
    await assert.rejects(call('observe', stageQuery), /verification\/quality\.json.*顶层 verdict 必须为包含 instanceId/);

    await publishRole(qrProducer, 'verification/quality.json', validQr);
    const verified = await call('observe', stageQuery);
    assert.equal(verified.observation.candidates[0].qa.verdict, 'passed');
    assert.equal(verified.observation.candidates[0].review.verdict, 'passed');
    await call('record', { ...ticket, joinBarrier: expected });
  });

  const build = { projectId: projectKey, repoId, baseSha, headSha, environment: 'production',
    files: [{ path: 'main.css', source: files[0].filename, sha256: 'e'.repeat(64) }] };
  const preview = { ...build, environment: 'preview' };
  const saved = { ...original.observation.candidates[0], assetManifest: { build, deployed: preview } };
  const assignment = { ...ticket.assignments[0], resultReviews: [{
    id: 'review', verification: { observation: { candidates: [saved] } },
  }] };
  await call('record', { ...ticket, joinBarrier: expected, assignments: [assignment] });
  Object.assign(pull, { merged: true, state: 'closed' });
  branch.commit.sha = revision;
  const manifest = async () => (await observe(expected)).observation.candidates[0].assetManifest;
  assert.deepEqual(await manifest(), { build });
  const facts = { repoId, repositoryId, credentialId, accountId, slug: repository, environment: 'production',
    headSha, baseSha, baseRef: 'main', candidateTreeSha: tree, prNumber: pull.number, deploymentId: 777,
    acceptanceSpecDigest: request.acceptanceSpecDigest, assetManifest: saved.assetManifest };
  const op = operations.prepareOperation({ kind: 'prod_deploy', repoId, workRef: request.workRef, orgId: 'ops',
    targetRef: 'production', environment: 'production', assignmentId: 'deploy', runId: 'deploy-run',
    authorityRevision: 1, executionEpoch: 1, idempotencyKey: 'live-assets',
    expectedBefore: { ...facts, revision: baseSha }, expectedAfter: { ...facts, revision } });
  const deployment = { id: 777, environment: 'production', production_environment: true, sha: revision,
    creator: { id: accountId }, payload: { operationId: op.operationId, assetManifest: saved.assetManifest } };
  const status = { id: 778, environment: 'production', state: 'success' };
  responses.set('/deployments?environment=production&per_page=1', [deployment]);
  responses.set('/deployments/777/statuses?per_page=1', [status]);
  operations.markSubmitted(op.operationId, () => true);
  operations.clearSending(op.operationId);
  const result = await operations.reconcileDeployOperation(op.operationId, {
    broker: { registry: hub.repoRegistry }, secretResolver: hub.secretResolver });
  assert.equal(result.state, 'observed');
  assert.deepEqual(await manifest(), { build });
  status.assetManifest = { deployed: preview };
  await assert.rejects(manifest(), /静态文件清单/);
  const deployed = { ...build, operationId: op.operationId, commitSha: revision };
  status.assetManifest = { deployed };
  assert.deepEqual(await manifest(), { build, deployed });
  deployment.payload.operationId = 'different-operation';
  await assert.rejects(manifest(), /无法核实远端状态|无法核对/);
}

async function revisedOutput(daily, hub, call, hostKey, original, stateDir) {
  const { signReuseProof } = await import('./workspace-hub/material-grant-store.mjs');
  const { conversationId, generation } = daily.sessionBinding();
  const producer = { instanceId: 'root', ticketId: 'retry', assignmentId: 'same-attempt' };
  const ticket = { id: producer.ticketId, decisionId: 'retry-decision', origin: { triggerId: 'jarvis:original' },
    mandate: { basis: { scope: { workRef } } },
    assignments: [{ id: producer.assignmentId, state: 'running', report: { state: 'ready' } }] };
  daily.materialBinding = query => {
    const ref = hub.materialWorkRef(query);
    return ref && hub.materialScope(ref);
  };
  daily.addTurn({ id: 'reuse', conversationId, generation, user: '必须复用原件', source: 'user',
    status: 'streaming', createdAt: new Date().toISOString(), contextTagIds: ['matter:alpha'] });
  daily.attestHostAttestedConstraints({ matterId: 'alpha', userMessageId: 'reuse', must_reuse: ['必须复用原件'], assets: [original] });
  await call('record', ticket);
  hub.bindMaterialWork({ ...producer, workRef });
  const verify = (stage, output) => call('material', { ...producer, stage, outputs: output && [output] });
  assert.equal(await verify('dispatch'), true);
  const grants = hub.materialGrants;
  const { signature } = grants.resolveConstraints(producer).attestation;
  const sha = data => createHash('sha256').update(data).digest('hex');
  const output = text => {
    const data = JSON.stringify({ text });
    const version = { path: 'verification/demo.json', sha256: sha(data), size: Buffer.byteLength(data) };
    return { ...producer, version: { ...version, bundle: sha(JSON.stringify([version])) } };
  };
  const record = file => {
    const outputs = [file];
    const reuseProof = signReuseProof(hostKey, { ...producer, signature, action: 'reuse', outputs });
    return daily.recordDerivedDeliverable({ ...producer, derivedFromAsset: original, outputs, reuseProof }, { hostKey, grants });
  };
  const a = output('draft'), b = output('revised');
  record(a);
  assert.equal(await verify('registration', a), true);
  await assert.rejects(verify('registration', b), /原件|复用/);
  record(b);
  assert.equal(await verify('registration', b), true);
  await assert.rejects(verify('registration', { ...b, version: { ...b.version, bundle: a.version.bundle } }), /原件|复用/);
  await call('publishDemo', { ticket, proof: { text: 'revised' } });
  assert.deepEqual(hub.finalizeReportedArtifacts({ ...producer, workRef, stateDir }), [b]);
  assert.equal(await verify('verification', b), true);
  await assert.rejects(verify('verification', a), /原件|复用/);
}

async function bootstrap(t) {
  const rootDir = mkdtempSync(join(tmpdir(), 'jarvis-ipc-'));
  let manager, ctx, hub, pool, daily;
  t.after(async () => {
    try { await manager?.close(); }
    finally {
      pool?.close();
      hub?.close();
      daily?.close();
      await ctx?.fiber.dispose();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
  ctx = await dshContext(rootDir);
  const { ProcessManager } = await import('./process-runtime/manager.mjs');
  const { SharedTaskStore, WarmSlotPool } = await import('./workspace-hub/index.mjs');
  const { RepoRegistry } = await import('./workspace-hub/repo-registry.mjs');
  const { WorkspaceAllocator } = await import('./process-runtime/slot-workspace-mount.mjs');
  const { Store } = await import('./store.mjs');
  const config = { instanceId: 'root', stateDir: join(rootDir, 'state'), workspace: join(rootDir, 'workspace'),
    model: { provider: 'deepseek-official', model: 'deepseek-flash' }, workerTools: ['read'], maxWorkers: 1 };
  const qa = { ...config, instanceId: 'qa', stateDir: join(rootDir, 'qa'), workspace: join(rootDir, 'qa-work'),
    parents: ['root'], workerSkills: ['sj-independent-test'] };
  const department = (instanceId, role, parent = 'root', children = []) => ({ ...config, instanceId,
    stateDir: join(rootDir, instanceId + '-data'), workspace: join(rootDir, instanceId + '-work'),
    parents: [parent], children, workerSkills: [role] });
  const others = [department('quality', 'sj-quality-review'), department('dev', 'sj-development'), department('ops', 'sj-ops'),
    department('second', 'sj-rd-management', 'root', ['other-qa', 'other-quality', 'other-dev']),
    department('other-qa', 'sj-qa-verifier', 'second'), department('other-quality', 'sj-quality-reviewer', 'second'),
    department('other-dev', 'sj-developer', 'second')];
  const opaque = [department('dept-1', 'sj-independent-test'), department('dept-2', 'sj-quality-reviewer'),
    { ...department('dept-3', 'guide'), roleSkill: 'sj-quality-review' },
    { ...department('dept-4', 'guide'), role: 'sj-qa-verifier' }];
  config.children = ['qa', 'quality', 'dev', 'ops', 'second', ...opaque.map(d => d.instanceId)];
  const hostKey = randomBytes(32);
  daily = new Store(join(rootDir, 'daily.sqlite'));
  const { conversationId, generation } = daily.initializeSessionBinding();
  const { mutateProject, mutateMatter } = await import('./projects-matters.mjs');
  await mutateProject(daily, { revision: 0, id: projectKey, name: '说明', mode: 'sj', action: 'create' });
  await mutateMatter(daily, { revision: daily.setting('projects-matters').revision, id: 'alpha', title: '说明',
    projectId: projectKey, scope: '文档', acceptanceCriteria: '更新说明', targetMilestone: '交互 Demo', action: 'create' });
  const current = daily.setting('projects-matters');
  Object.assign(current.value.matters.find(row => row.id === 'alpha'), { workRefs: [workRef], activeWorkRef: workRef, conversationId });
  daily.save('projects-matters', current.revision, current.value);
  hub = new SharedTaskStore({ dataRoot: join(rootDir, 'hub'), hostKey, tmutil: false, browserStore: daily,
    resolveConstraints: query => daily.resolveMaterialConstraints(query, { hostKey }) });
  hub.repoRegistry = new RepoRegistry({ store: hub });
  hub.repoRegistry.upsertCredentialProfile({ id: 'acct', kind: 'gh-cli', accountLogin: 'local', label: 'Local',
    verifiedPull: true, verifiedPush: true, verifiedAdmin: false, checkedAt: Date.now() });
  hub.repoRegistry.upsertProjectRepository({ repoId, alias: repoId, slug: 'example/code', projectId: projectKey, credentialId: 'acct' });
  hub.repoRegistry.setOrgRepoPolicy({ projectId: projectKey, orgId: 'root', repoAccessRole: 'release-merge' });
  for (const org of opaque) hub.repoRegistry.setOrgRepoPolicy({
    projectId: projectKey, orgId: org.instanceId, repoAccessRole: 'none' });
  pool = new WarmSlotPool({ store: hub, maxSlots: 1 });
  const workspaceAllocator = new WorkspaceAllocator({ pool });
  // Read the installed adapter's local catalog, without network discovery.
  const modelCatalog = async () => {
    const model = await ctx.llm.resolveModelInfo(config.model.provider, config.model.model);
    return { groups: [{ id: model.provider, models: [model] }] };
  };
  manager = new ProcessManager(ctx, { rootDir, instances: [config, qa, ...others, ...opaque] },
    { modelCatalog, workspaceAllocator, policyProtocol: 1, entry: fileURLToPath(import.meta.url) });
  try { await manager.start('root'); }
  catch (error) { t.diagnostic(readFileSync(join(config.stateDir, 'stderr.log'), 'utf8').slice(-1500)); throw error; }
  const item = manager.instance('root');
  assert.equal(item.phase, 'running');
  assert.notEqual(item.child.pid, process.pid);
  const call = (method, input) => item.peer.call('probe.' + method, input, 10000);
  for (const refresh of [false, true]) {
    const ids = [...opaque.map(d => d.instanceId), 'dev'];
    assert.deepEqual(await call('catalog', { refresh, ids }), [
      { id: 'dept-1', roleSkills: ['sj-qa-verifier'], workerSkills: ['sj-qa-verifier'], preflight: true },
      { id: 'dept-2', roleSkills: ['sj-quality-reviewer'], workerSkills: ['sj-quality-reviewer'], preflight: true },
      { id: 'dept-3', roleSkills: ['sj-quality-reviewer'], workerSkills: ['guide'], preflight: true },
      { id: 'dept-4', roleSkills: ['sj-qa-verifier'], workerSkills: ['guide'], preflight: true },
      { id: 'dev', roleSkills: ['sj-developer'], workerSkills: ['sj-developer'], preflight: false },
    ]);
  }
  const offline = manager.instance('dept-3');
  const reader = await manager.managementOwner(offline);
  try {
    assert.deepEqual(await reader.peer.call('probe.workerSkills', {}, 5000), ['guide']);
  } finally { await manager.releaseReader(offline, reader); }
  const router = [...item.native.bindings.values()].find(row => row.role === 'orchestrator');
  assert.ok(router);
  const pending = item.native.authorizeRequest(router, new AbortController().signal);
  assert.equal(manager.operationPermits.stats().pending, 1);
  manager.launchLock.pause({ instanceId: 'root' });
  await assert.rejects(pending, /授权已变更/);
  manager.launchLock.resume({ instanceId: 'root' });
  assert.equal(manager.operationPermits.stats().pending, 0);
  const db = new DatabaseSync(join(config.stateDir, 'orchestrator.sqlite'));
  try {
    const { AcceptanceSpecSchema } = await import('../src/core/acceptance-spec.ts');
    const query = { ...binding, decisionId: 'decision', phase: 'preflight', revision: 0,
      acceptanceSpec: AcceptanceSpecSchema.parse({ criteria: [{ id: 'read', description: '能看到更新后的说明' }],
        mandatoryIds: ['read'], forbiddenChanges: [], targetMilestone: 'demo_only' }) };
    const ticket = { id: binding.ticketId, decisionId: query.decisionId, acceptanceSpec: query.acceptanceSpec,
      origin: { triggerId: 'jarvis:original' }, mandate: { basis: { scope: { workRef } } },
      assignments: [{ id: 'earlier', state: 'ended', endedReason: 'continuedAfterReview' },
        { id: binding.assignmentId, state: 'running', acceptanceSpec: query.acceptanceSpec }] };
    db.prepare('INSERT INTO ticket (id,value) VALUES (?,?)').run(ticket.id, JSON.stringify(ticket));
    hub.bindMaterialWork({ ...binding, assignmentId: 'earlier', workRef });
    hub.bindMaterialWork({ ...binding, workRef });
    assert.equal(await call('material', { ...binding, stage: 'dispatch' }), true);
    assert.deepEqual(await call('list', { ...binding, receiver: 'root' }), []);
    const stage = await call('observe', query);
    assert.deepEqual(stage.observation, { candidates: [] });
    assert.match(stage.queryDigest, /^[a-f0-9]{64}$/);
    await assert.rejects(call('observe', { ...query, revision: 2 }), /工作报告或验收要求已经变化/);
    await assert.rejects(call('release', { ...binding, action: 'merge', target: { repoId: 'code', prNumber: 12 } }),
      /无法确认本次合并或上线的授权/);
    await assert.rejects(item.peer.call('authorizeRelease', { ...binding, action: 'merge', reviewId: 'missing',
      target: { repoId, prNumber: 12 } }), /原指派或报告已变更/);
    const original = await independentDemo(manager, hub, query, call);
    const source = await supplyTest(rootDir, db, workspaceAllocator, call);
    await deployTest({ manager, item, daily, hub, call, source, queryDigest: stage.queryDigest });
    await publishedPolicy(t, manager, hub, call, daily, source);
    daily.addTurn({ id: 'original', conversationId, generation, user: '不得修改 assets/core',
      source: 'user', status: 'streaming', createdAt: new Date().toISOString(), contextTagIds: ['matter:alpha'] });
    assert.deepEqual(await call('protected', binding), ['assets/core']);
    assert.equal(await call('material', { ...binding, stage: 'dispatch' }), true);
    for (const stage of ['registration', 'verification'])
      assert.equal(await call('material', { ...binding, stage, outputs: [] }), true);
    await t.test('R4-09 a revised output for one assignment selects its own signed proof during registration and verification',
      () => revisedOutput(daily, hub, call, hostKey, original, item.config.stateDir));
  } finally {
    db.prepare('DELETE FROM ticket WHERE id=?').run(binding.ticketId);
    db.close();
  }
}

if (process.send) await businessOwner();
else {
  test('a real DSH ProcessManager boots the business child and owns policy and release RPCs', bootstrap);
  test('native requirements role uses the installed card and resources, with historical aliases normalized once', async () => {
    const { canonicalWorkerSkill, sessionSkills } = await import('./process-runtime/native-host.mjs');
    for (const [raw, current] of Object.entries({ 'sj-development': 'sj-developer', 'sj-independent-test': 'sj-qa-verifier',
      'sj-quality-review': 'sj-quality-reviewer', 'sj-ops': 'sj-release-ops', 'sj-release': 'sj-release-ops',
      'sj-group-intake': 'sj-coordinator', 'sj-rd-management': 'sj-coordinator', 'sj-requirements': 'sj-requirements' })) {
      assert.equal(canonicalWorkerSkill(raw), current);
      assert.equal(canonicalWorkerSkill(current), current);
    }
    const policy = { role: 'worker', skills: [], selectedSkills: ['sj-requirements', 'dsh-superagent-sj-requirements'] };
    const result = await sessionSkills(null, policy);
    assert.deepEqual(result.skills.map(c => c.name), ['sj-requirements']);
    const [card] = result.skills;
    assert.match(card.content, /AcceptanceSpec/);
    assert.equal(card.resourceDirectory, join(project, 'skills/sj-roles/sj-requirements'));
    assert.ok(readFileSync(join(card.resourceDirectory, 'references/requirements-analysis.md'), 'utf8').length);
    assert.deepEqual(result.selectedSkills, []);
    assert.deepEqual((await sessionSkills(null, { ...policy, selectedSkills: [], skillContext: {} })).skills, []);
  });
  test('preflight preserves both sides of a rename and rejects incomplete file or asset observations', async () => {
    const { changedPathsForPull, candidateAssets } = await import('./process-runtime/manager.mjs');
    const renamed = { status: 'renamed', previous_filename: 'static/old.js', filename: 'archive/current.txt' };
    assert.deepEqual(changedPathsForPull([renamed, { status: 'removed', filename: 'public/a.svg' }], 2),
      ['static/old.js', 'archive/current.txt', 'public/a.svg']);
    assert.throws(() => changedPathsForPull([{ ...renamed, previous_filename: undefined }], 1));
    assert.throws(() => changedPathsForPull([renamed], 2));
    assert.throws(() => changedPathsForPull([renamed, renamed], 2));
    const expected = { repoId, operationId: 'op', repository: 'example/code', revision: 'c'.repeat(40),
      baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) };
    const build = { projectId: 'project', environment: 'production', repoId, baseSha: expected.baseSha,
      headSha: expected.headSha, files: [{ source: 'static/old.js', path: 'old.js', sha256: null }] };
    const deployed = structuredClone(build);
    const live = { ...expected, environment: 'production', assetManifest: { deployed } };
    assert.deepEqual(candidateAssets({ build }, undefined, live, expected), { build, deployed });
    assert.throws(() => candidateAssets({ build, deployed }, { build: { files: [] } }, live, expected));
  });
  test('only independently observed production files for the current operation can accompany the build', async () => {
    const { candidateAssets } = await import('./process-runtime/manager.mjs');
    const expected = { repoId, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), revision: 'c'.repeat(40),
      repository: 'example/code', operationId: 'op-requested', credentialId: 'acct', accountId: 31, repositoryId: 32 };
    const build = { repoId, baseSha: expected.baseSha, headSha: expected.headSha, projectId: 'project',
      environment: 'production', files: [{ source: 'public/main.js', path: 'main.js', sha256: 'd'.repeat(64) }] };
    const dev = { build, deployed: { ...build, environment: 'preview' } };
    const saved = { build, deployed: { ...build, environment: 'production' } };
    const live = { ...expected, environment: 'production' };
    assert.deepEqual(candidateAssets(dev), { build });
    assert.deepEqual(candidateAssets(dev, saved, live, expected), { build });
    assert.equal(candidateAssets({ deployed: saved.deployed }), undefined);
    const deployed = { ...build, operationId: live.operationId, commitSha: live.revision };
    assert.deepEqual(candidateAssets(dev, saved, { ...live, assetManifest: deployed }, expected), { build, deployed });
    for (const key of ['environment', 'repoId', 'headSha', 'baseSha', 'commitSha', 'operationId', 'projectId']) {
      assert.throws(() => candidateAssets(dev, saved,
        { ...live, assetManifest: { deployed: { ...deployed, [key]: 'different' } } }, expected));
    }
    for (const key of ['environment', 'operationId', 'repoId', 'repository', 'revision', 'credentialId', 'accountId', 'repositoryId']) {
      for (const value of [undefined, 'different'])
        assert.throws(() => candidateAssets(dev, saved, { ...live, [key]: value, assetManifest: deployed }, expected));
    }
  });
  test('each verifier needs a repository grant even if unique or explicitly assigned', async () => {
    const { verificationDepartments } = await import('./process-runtime/manager.mjs');
    const org = (id, skill, parent, children = []) => [id, { config: { workerSkills: [skill],
      allowedParents: parent ? [parent] : [], delegationTargets: children.map(instanceId => ({ instanceId, tools: ['read'] })) } }];
    const instances = new Map([org('root', 'sj-coordinator', null, ['dev', 'qa', 'qr']),
      org('dev', 'sj-developer', 'root'), org('qa', 'sj-independent-test', 'root'), org('qr', 'sj-quality-review', 'root')]);
    const checked = [];
    for (const denied of ['qa', 'qr']) {
      checked.length = 0;
      assert.throws(() => verificationDepartments(instances, 'root', 'dev', ['qa', 'qr'], id => {
        checked.push(id);
        return id !== denied;
      }), /无法确认独立测试/);
      assert.deepEqual(checked, ['qa', 'qr']);
    }
    instances.get('root').config.delegationTargets.push({ instanceId: 'qa2', tools: ['read'] });
    instances.set(...org('qa2', 'sj-qa-verifier', 'root'));
    assert.deepEqual(verificationDepartments(instances, 'root', 'dev', ['qa'], id => id !== 'qa'),
      { qaInstanceId: 'qa2', reviewInstanceId: 'qr' });
    // An ancestor of dev (parent/coordinator) carrying sj-qa-verifier cannot self-verify dev.
    const parentVerifier = new Map([
      org('root', 'sj-coordinator', null, ['lead']),
      ['lead', { config: { roleSkill: 'sj-qa-verifier', allowedParents: ['root'],
        delegationTargets: [{ instanceId: 'dev', tools: ['read'] }, { instanceId: 'qr', tools: ['read'] }] } }],
      org('dev', 'sj-developer', 'lead'),
      org('qr', 'sj-quality-review', 'lead'),
    ]);
    assert.throws(() => verificationDepartments(parentVerifier, 'lead', 'dev', [], () => true), /无法确认独立测试/);
    // Explicit parent selection resolves multi-QA ambiguity cleanly.
    const multiQa = new Map([
      org('root', 'sj-coordinator', null, ['dev', 'qa', 'qa2', 'qr']),
      org('dev', 'sj-developer', 'root'),
      org('qa', 'sj-independent-test', 'root'),
      org('qa2', 'sj-qa-verifier', 'root'),
      org('qr', 'sj-quality-review', 'root'),
    ]);
    assert.deepEqual(verificationDepartments(multiQa, 'qa2', 'dev', ['qa2', 'qr'], () => true),
      { qaInstanceId: 'qa2', reviewInstanceId: 'qr' });
  });
  test('an old verdict for the same PR cannot compete with or replace an exact current binding', async () => {
    const { currentStageRecord } = await import('./process-runtime/manager.mjs');
    const target = { repoId, prNumber: 8 };
    const current = { repoId, baseRef: 'main', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
      candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: 'd'.repeat(64) };
    const row = binding => ({ binding: { instanceId: 'qa' }, qa: { binding, prNumber: 8 } });
    for (const field of Object.keys(current)) {
      const stale = row({ ...current, [field]: 'changed' }), fresh = row(current);
      assert.equal(currentStageRecord([stale, fresh], 'qa', 'qa', target, current), fresh);
      assert.equal(currentStageRecord([stale], 'qa', 'qa', target, current), undefined);
      assert.throws(() => currentStageRecord([fresh, row(current)], 'qa', 'qa', target, current));
    }
  });
}
