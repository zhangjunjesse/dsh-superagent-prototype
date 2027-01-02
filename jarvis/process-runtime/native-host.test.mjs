import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROUTER_PRESET, WORKER_PRESET } from '../../lib/process-runtime.js';
import { available, nativeFixture } from './native-host-fixture.mjs';

// Create fixtures under the physical temp directory on macOS. A /var alias in the
// child Session header correctly fails the production Worker workspace check.
if (process.platform === 'darwin' && process.env.TMPDIR) {
  const original = process.env.TMPDIR;
  test.before(() => { process.env.TMPDIR = realpathSync.native(original); });
  test.after(() => { process.env.TMPDIR = original; });
}

async function persistedInbox(f, id) {
  const inbox = { 'next-turn': [], 'next-step': [] };
  const { events } = await f.ctx.sessionController.inspect(id);
  for (const event of events) if (event.type === 'agent/inbox/spliced') {
    const { target, start, removedCount = 0, inserted } = event.data;
    inbox[target].splice(start, removedCount, ...inserted);
  }
  return inbox;
}

async function revisionWorkspace(t) {
  const { Context } = await import('@deepseek-ai/cordis');
  const { NativeHost, registerPromptWorkspace } = await import('./native-host.mjs');
  const { WorkspaceAllocator } = await import('./slot-workspace-mount.mjs');
  const { SharedTaskStore, RepoRegistry, ensureBareHub, gitRun, syncLocalRepo } = await import('../workspace-hub/index.mjs');
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-prompt-base-')));
  const ctx = new Context();
  ctx.reflect.provide('subprocess', {});
  ctx.reflect.provide('sessionPersistence', { flush: async () => {} });
  const hub = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const repoRegistry = new RepoRegistry(hub.db), allocator = new WorkspaceAllocator({ store: hub });
  const instanceId = 'qa', projectId = 'project', repoId = 'code', workRef = 'JW-94';
  const config = { instanceId, allowedParents: [], stateDir: root, workspace: root, workerTools: ['read'] };
  const host = new NativeHost(ctx, config, { handlers: {} }, { workspaceAllocator: allocator });
  const manager = { ctx, instances: new Map([[instanceId, { config, native: host }]]),
    workspaceRuntime: { workspaceHub: hub, repoRegistry } };
  const detach = registerPromptWorkspace(manager);
  t.after(async () => {
    detach();
    try { await host.close(); await allocator.close(); }
    finally { hub.close(); await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const local = join(root, 'source');
  mkdirSync(local);
  await gitRun(local, ['init', '-q', '-b', 'main']);
  const commit = async (name, checkout = local) => {
    writeFileSync(join(checkout, name), name);
    await gitRun(checkout, ['add', name]);
    await gitRun(checkout, ['-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '-qm', name]);
    return (await gitRun(checkout, ['rev-parse', 'HEAD'])).trim();
  };
  const a = await commit('base.txt'), b = await commit('other.txt'), headSha = await commit('feature.txt');
  const hubDir = await ensureBareHub(hub.dataRoot, repoId);
  await syncLocalRepo(hubDir, local);
  const publish = (taskBaseSha, baseSha = b) => hub.publishRevision({ workRef, kind: 'git-tree', repoKey: repoId,
    sourceBinding: { projectId, repoId }, headSha, baseSha, parentRevSha: baseSha, taskBaseSha });
  repoRegistry.upsertProjectRepository({ projectId, repoId, alias: 'main', slug: 'org/code' });
  repoRegistry.setOrgRepoPolicy({ orgId: instanceId, projectId, repoAccessRole: 'read-verify' });
  const request = baseSha => ({
    workRef, instanceId, ticketId: 'ticket', assignmentId: 'assignment', ticketDir: join(root, 'ticket'),
    repositories: [{ projectId, repoId, alias: 'main', hubDir, commitSha: headSha, skipInstall: true }],
    codeCoordinates: [{ repoId, headSha, baseSha }],
  });
  const dispatch = input => host.dispatch('prepareTicketWorkspace', input, AbortSignal.timeout(15000));
  const prepare = baseSha => dispatch(request(baseSha));
  return { a, b, headSha, projectId, repoId, manager, allocator, prepare, publish, revisions: () => hub.listRevisions(workRef),
    request, dispatch, local, hubDir, commit, detach };
}

async function resetNativePreview({ a, headSha, manager, allocator, request, local, hubDir, commit }) {
  const { gitRun, syncLocalRepo } = await import('../workspace-hub/index.mjs');
  manager.workspaceAllocator = allocator;
  const input = request(a);
  Object.assign(input.repositories[0], { repoAccessRole: 'branch-write', defaultBranch: 'main', userLocalPath: local });
  const { repo } = await allocator.mountTicketSlots(input);
  await gitRun(local, ['reset', '--hard', a]);
  const newer = await commit('upstream.txt');
  await syncLocalRepo(hubDir, local);
  await gitRun(repo, ['-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'rebase', newer]);
  const preview = await allocator.stageTicketWorkspacePublication(input);
  assert.equal(preview.codeCoordinates[0].baseSha, newer);
  assert.notEqual(preview.codeCoordinates[0].headSha, headSha);
  await allocator.commitTicketWorkspacePublication({ ...preview, keepMounted: true });
  await gitRun(repo, ['reset', '--hard', headSha]);
  await allocator.commitTicketWorkspacePublication({ ...preview, keepMounted: false });
  await gitRun(hubDir, ['update-ref', '-d', 'refs/sj-local/main']);
  return { input, resume: { ...input, codeCoordinates: preview.codeCoordinates } };
}

for (const history of [false, true]) {
  test('restored native workspace retains the inbound base ' + (history ? 'over a different historical base' : 'without history'), async t => {
    const { gitRun } = await import('../workspace-hub/index.mjs');
    const { resolveProjectProfile } = await import('../../src/app/project-profile.ts');
    const workspace = await revisionWorkspace(t);
    const { a, b, headSha, projectId, repoId, allocator, prepare, publish, hubDir } = workspace;
    if (history) await publish(b);
    const { input } = await resetNativePreview(workspace);

    const { leases } = await allocator.remountTicketSlots(input);
    assert.equal(leases[0].commitSha, headSha);
    const mounted = await prepare(a);
    const restored = await allocator.stageTicketWorkspacePublication(input);
    assert.deepEqual(allocator.mountedCoordinates(input), input.codeCoordinates);
    const coordinate = restored.codeCoordinates[0];
    assert.equal(coordinate.baseSha, a);
    assert.equal(coordinate.headSha, headSha);
    const changes = await gitRun(hubDir, ['diff', '--name-only', coordinate.baseSha, coordinate.headSha, '--']);
    assert.deepEqual(changes.trim().split('\n'), ['feature.txt', 'other.txt']);
    assert.deepEqual(mounted.repoScopes, [{ projectId, repoId, repoRole: 'read-verify' }]);
    assert.equal(Object.hasOwn(mounted, 'projectRevision'), false);
    const profile = { projectId, repoId, baseSha: a, headSha };
    assert.deepEqual(resolveProjectProfile(profile, mounted.projectRevision), { ...profile, runbooks: [], assetManifest: [] });
    await allocator.commitTicketWorkspacePublication(restored);
  });
}

for (const matching of [false, true]) {
  test('historical preview uses the restored PR base for prompt and publication ' +
    (matching ? 'before a newer revision on another base' : 'even without a matching revision'), async t => {
    const { ExternalOperationLedger } = await import('../workspace-hub/index.mjs');
    const { resolveProjectProfile } = await import('../../src/app/project-profile.ts');
    const workspace = await revisionWorkspace(t);
    const { a, b, headSha, projectId, repoId, allocator, publish, dispatch } = workspace;
    if (matching) await publish(a);
    await publish(b);
    const { resume } = await resetNativePreview(workspace);
    const ledger = new ExternalOperationLedger(allocator.store.db);
    const expectedAfter = { number: 94, base: 'main', baseSha: a, headSha };
    const { operationId } = ledger.prepareOperation({ kind: 'gh_pr_edit', orgId: resume.instanceId, workRef: resume.workRef,
      assignmentId: resume.assignmentId, repoId, runId: 'run', executionEpoch: 1, authorityRevision: 1,
      idempotencyKey: 'edit', targetRef: 'refs/heads/feature', expectedBefore: { ...expectedAfter, baseSha: b }, expectedAfter });
    ledger.markSubmitted(operationId);
    ledger.clearSending(operationId);
    assert.equal((await ledger.reconcileOperation(operationId, () => expectedAfter)).state, 'observed');

    const mounted = await dispatch(resume);
    assert.equal(allocator.mountedCoordinates(resume)[0].headSha, resume.codeCoordinates[0].headSha);
    const publication = await allocator.stageTicketWorkspacePublication(resume);
    const [coordinate] = publication.codeCoordinates;
    assert.equal(coordinate.headSha, headSha);
    assert.equal(coordinate.baseSha, a);
    assert.equal(Object.hasOwn(mounted, 'projectRevision'), matching);
    const profile = resolveProjectProfile({ projectId, ...coordinate }, mounted.projectRevision);
    assert.equal(profile.baseSha, a);
    assert.equal(profile.headSha, headSha);
    assert.deepEqual(profile.changedFiles, matching ? ['feature.txt', 'other.txt'] : undefined);
    assert.equal(await allocator.resolveMountedBaseSha({ ...resume, repoId, headSha }), a);
    await allocator.commitTicketWorkspacePublication(publication);
  });
}

test('historical preview distinguishes an unresolved checkout from an unrelated mount', async t => {
  const workspace = await revisionWorkspace(t);
  const { allocator, dispatch, repoId, headSha } = workspace;
  // An empty comparison can exist in history, but cannot restore the feature's base.
  await workspace.publish(headSha, headSha);
  const { resume } = await resetNativePreview(workspace);
  enablePromptWrite(workspace, resume);
  const lookup = { ...resume, repoId, headSha };
  assert.equal(await allocator.resolveMountedBaseSha(lookup), undefined);
  const mounted = await dispatch(resume);
  assert.equal(mounted.managed, true);
  assert.deepEqual(mounted.repoScopes, [{ projectId: workspace.projectId, repoId, repoRole: 'branch-write' }]);
  assert.equal(Object.hasOwn(mounted, 'projectRevision'), false);
  assert.equal(await allocator.resolveMountedBaseSha(lookup), null);
  for (const key of ['instanceId', 'ticketId', 'assignmentId', 'repoId', 'ticketDir']) {
    assert.equal(await allocator.resolveMountedBaseSha({ ...lookup, [key]: 'other' }), undefined);
  }
});

for (const history of ['missing', 'zero']) {
  test('a restored checkout with ' + history + ' history delivers the next push to a read-only reviewer', async t => {
    const { ExternalOperationLedger, gitRun } = await import('../workspace-hub/index.mjs');
    const { resolveProjectProfile } = await import('../../src/app/project-profile.ts');
    const workspace = await revisionWorkspace(t);
    const { headSha, projectId, repoId, allocator, dispatch, publish, commit, revisions, request } = workspace;
    if (history === 'zero') await publish(headSha, headSha);
    const { resume } = await resetNativePreview(workspace);
    const { repo, leases } = await allocator.remountTicketSlots(resume);
    assert.equal(leases[0].commitSha, headSha);
    const mounted = await dispatch(resume);
    assert.equal(Object.hasOwn(mounted, 'projectRevision'), false);
    const restored = await allocator.stageTicketWorkspacePublication(resume);
    const initial = resolveProjectProfile({ projectId, ...restored.codeCoordinates[0] }, mounted.projectRevision);
    assert.deepEqual([initial.baseSha, initial.headSha], [headSha, headSha]);
    await allocator.commitTicketWorkspacePublication({ ...restored, keepMounted: true });

    const next = await commit('followup.txt', repo);
    const ledger = new ExternalOperationLedger(allocator.store.db);
    const expectedAfter = { base: 'refs/heads/main', baseSha: headSha, headSha: next, ref: 'refs/heads/feature' };
    const { operationId } = ledger.prepareOperation({ kind: 'git_push', orgId: resume.instanceId, workRef: resume.workRef,
      assignmentId: resume.assignmentId, repoId, runId: 'run', executionEpoch: 1, authorityRevision: 1,
      idempotencyKey: 'push', targetRef: expectedAfter.ref, expectedBefore: { headSha }, expectedAfter });
    ledger.markSubmitted(operationId);
    ledger.clearSending(operationId);
    assert.equal((await ledger.reconcileOperation(operationId, () => expectedAfter)).state, 'observed');
    const publication = await allocator.stageTicketWorkspacePublication(resume);
    const [coordinate] = publication.codeCoordinates;
    assert.deepEqual([coordinate.baseSha, coordinate.headSha], [headSha, next]);
    await allocator.commitTicketWorkspacePublication(publication);
    const revision = revisions().at(-1);
    assert.deepEqual([revision.baseSha, revision.taskBaseSha, revision.parentRevSha, revision.headSha],
      [headSha, headSha, headSha, next]);
    assert.deepEqual(revision.changedFiles, ['followup.txt']);

    const review = { ...request(headSha), ticketId: 'review', assignmentId: 'verify',
      ticketDir: resume.ticketDir + '-review', codeCoordinates: publication.codeCoordinates };
    const reviewer = await dispatch(review);
    assert.deepEqual(reviewer.repoScopes, [{ projectId, repoId, repoRole: 'read-verify' }]);
    assert.equal((await gitRun(join(review.ticketDir, 'repo'), ['rev-parse', 'HEAD'])).trim(), next);
    const profile = resolveProjectProfile({ projectId, ...coordinate }, reviewer.projectRevision);
    assert.deepEqual([profile.baseSha, profile.headSha], [headSha, next]);
    assert.deepEqual(profile.changedFiles, ['followup.txt']);
  });
}

test('standalone native workspace rejects a requested head different from the checkout', async t => {
  const { a, b, allocator, request, dispatch, publish, repoId, headSha } = await revisionWorkspace(t);
  await publish(b);
  const input = request(a);
  delete input.codeCoordinates;
  assert.equal((await dispatch(input)).projectRevision.baseSha, b);
  const mismatch = await dispatch({ ...input, codeCoordinates: [{ repoId, baseSha: a, headSha: b }] });
  assert.equal(Object.hasOwn(mismatch, 'projectRevision'), false);
  assert.equal(await allocator.resolveMountedBaseSha({ ...input, repoId, headSha }), undefined);
});

test('native workspace omits a missing mounted base revision and keeps the pinned project profile usable', async t => {
  const { resolveProjectProfile } = await import('../../src/app/project-profile.ts');
  const { a, b, headSha, projectId, repoId, manager, allocator, prepare, publish } = await revisionWorkspace(t);
  manager.workspaceAllocator = allocator;
  await publish(b);
  const mounted = await prepare(a);
  assert.deepEqual(mounted.repoScopes, [{ projectId, repoId, repoRole: 'read-verify' }]);
  assert.equal(Object.hasOwn(mounted, 'projectRevision'), false);
  const input = { projectId, repoId, baseSha: a, headSha };
  assert.deepEqual(resolveProjectProfile(input, mounted.projectRevision), { ...input, runbooks: [], assetManifest: [] });
  await publish(a);
  const restored = resolveProjectProfile(input, (await prepare(a)).projectRevision);
  assert.deepEqual(restored.changedFiles, ['feature.txt', 'other.txt']);
});

test('native workspace selects the matching task base for A → B → A without changing the IPC response', async t => {
  const { a, b, headSha, projectId, repoId, manager, allocator, prepare, publish, revisions } = await revisionWorkspace(t);
  await publish(a);
  await publish(b);
  for (const baseSha of [a, b, a]) {
    const result = await prepare(baseSha);
    assert.deepEqual(Object.keys(result).sort(), ['managed', 'projectId', 'projectRevision', 'repoScopes',
      'repositories', 'taskBranchBindings', 'taskBranches', 'workRef']);
    const changedFiles = baseSha === a ? ['feature.txt', 'other.txt'] : ['feature.txt'];
    assert.deepEqual(result.projectRevision, { kind: 'git-tree', sourceBinding: { projectId, repoId },
      headSha, baseSha, taskBaseSha: baseSha, changedFiles, changedFileCount: changedFiles.length });
  }
  // With a manager-owned allocator, an input conflicting with the live pin cannot change the diff.
  manager.workspaceAllocator = { mountedCoordinates: () => undefined };
  assert.equal((await prepare(a)).projectRevision.baseSha, b);
  manager.workspaceAllocator = allocator;
  assert.equal((await prepare(b)).projectRevision.baseSha, a);
  assert.deepEqual(revisions().map(row => row.taskBaseSha), [a, b]);
});

function enablePromptWrite({ manager, allocator, projectId }, input) {
  manager.workspaceAllocator = allocator;
  const { native: host, config } = manager.instances.get(input.instanceId);
  config.workerTools = ['read', 'write'];
  manager.workspaceRuntime.repoRegistry.setOrgRepoPolicy({ orgId: input.instanceId, projectId, repoAccessRole: 'branch-write' });
  input.repositories[0].repoAccessRole = 'branch-write';
  return host;
}

async function writablePrompt(t) {
  const workspace = await revisionWorkspace(t);
  const { a, allocator, request, dispatch, repoId, projectId, detach } = workspace;
  const input = request(a);
  const host = enablePromptWrite(workspace, input);
  const prepared = await dispatch(input);
  assert.deepEqual(prepared.repoScopes, [{ repoId, projectId, repoRole: 'branch-write' }]);
  assert.equal(Object.hasOwn(prepared, 'projectRevision'), false);
  return { input, host, allocator, detach, prepare: () => dispatch(input) };
}

for (const phase of ['revoked', 'released']) {
  test('workspace preparation rejects a writable checkout ' + phase + ' during base resolution', async t => {
    const { input, allocator, prepare } = await writablePrompt(t);
    const { pool, store } = allocator;
    const resume = Promise.withResolvers();
    // Pause after revocation but before saving the checkpoint removes the database links.
    const save = pool.saveSlotWip.bind(pool);
    if (phase === 'revoked') t.mock.method(pool, 'saveSlotWip', async (...args) => {
      await resume.promise;
      return save(...args);
    });
    const resolve = allocator.resolveMountedBaseSha.bind(allocator);
    let release;
    t.mock.method(allocator, 'resolveMountedBaseSha', async query => {
      const pending = resolve(query);
      release = allocator.unmountTicketSlots(input.ticketDir, { saveWipEpoch: 'release' });
      if (phase === 'released') await release;
      const base = await pending;
      assert.equal(base, null);
      const lease = store.db.prepare('SELECT s.* FROM ticket_slot_links l JOIN slot_leases s USING(leaseId, fence)').get();
      assert.equal(!!lease && store.isSlotActive(lease), phase === 'revoked');
      return base;
    });
    try {
      await assert.rejects(prepare(), /仓库或权限已变化，请重新核对本次改动/);
    } finally {
      resume.resolve();
      await release;
    }
  });
}

test('workspace preparation checks permissions after resolving a base without a matching revision', async t => {
  const { host, allocator, prepare } = await writablePrompt(t);
  const resolve = allocator.resolveMountedBaseSha.bind(allocator);
  t.mock.method(allocator, 'resolveMountedBaseSha', async query => {
    const base = await resolve(query);
    assert.equal(typeof base, 'string');
    host.config.workerTools = ['read'];
    return base;
  });
  await assert.rejects(prepare(), /仓库或权限已变化，请重新核对本次改动/);
});

test('workspace preparation rejects a release before dispatch returns the prepared response', async t => {
  const { input, host, allocator, prepare } = await writablePrompt(t);
  const track = host.trackExecution.bind(host);
  t.mock.method(host, 'trackExecution', async work => {
    const response = await track(work);
    await allocator.unmountTicketSlots(input.ticketDir);
    return response;
  });
  await assert.rejects(prepare(), /仓库或权限已变化，请重新核对本次改动/);
});

test('workspace preparation rejects a detached manager before dispatch returns', async t => {
  const { host, detach, prepare } = await writablePrompt(t);
  const track = host.trackExecution.bind(host);
  t.mock.method(host, 'trackExecution', async work => {
    const response = await track(work);
    detach();
    return response;
  });
  await assert.rejects(prepare(), { message: '仓库或权限已变化，请重新核对本次改动。' });
});

const runbookDenied = { message: '项目、仓库或发布权限已经变化，请重新核对操作手册。' };

async function releasePrompt(t, alias = 'main') {
  const { a, manager, allocator, request, dispatch, projectId, repoId, detach } = await revisionWorkspace(t);
  const input = request(a);
  const { native: host, config } = manager.instances.get(input.instanceId);
  manager.workspaceAllocator = allocator;
  const repoRole = 'release-merge';
  const grant = repoAccessRole => manager.workspaceRuntime.repoRegistry.setOrgRepoPolicy({
    orgId: input.instanceId, projectId, repoAccessRole,
  });
  grant(repoRole);
  Object.assign(input.repositories[0], { alias, repoAccessRole: repoRole, userOriginGrant: repoRole, birthRepoGrant: repoRole });
  assert.deepEqual((await dispatch(input)).repoScopes, [{ projectId, repoId, repoRole }]);
  const policy = { sessionId: 'release', ticketId: input.ticketId, assignmentId: input.assignmentId, role: 'worker',
    cwd: input.ticketDir, skillDirectory: config.workspace, prompt: '', promptRevision: 1, complete: false,
    skills: [], tools: [], allowedTools: [], skillContext: { projectId, repoId, repoRole, runbook: 'superjarvis-self-update' } };
  t.mock.method(host.wire, 'call', async () => policy);
  return { allocator, input, policy, host, manager, grant, detach,
    prepare: () => dispatch(input), select: () => host.policy(policy.sessionId) };
}

for (const scenario of ['detach', 'close', 'switch', 'later detach', 'later switch', 'switch and re-register', 'manager allocator',
  'host allocator', 'first registration', 'standalone', 'unchanged', 'lazy detach', 'lazy close', 'lazy switch']) {
  test('workspace preparation and release runbook check the entry owner across the first await: ' + scenario, async t => {
    const { registerPromptWorkspace } = await import('./native-host.mjs');
    const { manager, host, allocator, input, policy, grant, detach, prepare, select } = await releasePrompt(t);
    const change = scenario.replace(/^lazy /, '');
    const lazy = change !== scenario;
    const { projectId, repoId, repoRole } = policy.skillContext;
    const switching = change.includes('switch');
    const reregister = change === 'switch and re-register';
    const nextProject = reregister ? 'new-project' : projectId;
    let replacement;
    if (switching) {
      const { DatabaseSync } = await import('node:sqlite');
      const { RepoRegistry } = await import('../workspace-hub/index.mjs');
      const db = new DatabaseSync(':memory:');
      t.after(() => db.close());
      const repoRegistry = new RepoRegistry(db);
      repoRegistry.upsertProjectRepository({ projectId: nextProject, repoId, alias: 'main', slug: 'org/code' });
      repoRegistry.setOrgRepoPolicy({ orgId: input.instanceId, projectId: nextProject, repoAccessRole: repoRole });
      replacement = { ...manager, workspaceRuntime: { ...manager.workspaceRuntime, repoRegistry } };
      if (!reregister) {
        grant('read-verify');
        await assert.rejects(select(), runbookDenied);
      }
    }
    if (change === 'first registration' || change === 'standalone') detach();

    let control;
    const drained = Promise.withResolvers();
    if (change === 'close') {
      const { SystemControl } = await import('./control.mjs');
      detach();
      control = new SystemControl(manager.ctx, { rootDir: join(host.config.workspace, 'control'),
        executionHeld: true, managerOptions: { workspaceAllocator: allocator } });
      await control.initialization;
      control.manager.instances.set(input.instanceId, manager.instances.get(input.instanceId));
      control.manager.workspaceRuntime = manager.workspaceRuntime;
      // Hold shutdown between removing the registration and closing the manager.
      const close = control.parentRepositories.close.bind(control.parentRepositories);
      t.mock.method(control.parentRepositories, 'close', async () => { await drained.promise; await close(); });
    }

    const owner = control?.manager ?? manager;
    if (lazy) {
      owner.workspaceAllocator = undefined;
      host.workspaceAllocator = { prepareTicketWorkspace: allocator.prepareTicketWorkspace.bind(allocator) };
    }
    const workspace = prepare(), skills = select();
    if (lazy) owner.workspaceAllocator = allocator;
    if (change.startsWith('later ')) await Promise.resolve();
    if (change.endsWith('detach') || switching) detach();
    if (switching || change === 'first registration') t.after(registerPromptWorkspace(replacement ?? manager));
    if (reregister) t.after(registerPromptWorkspace(manager));
    if (change === 'manager allocator' || change === 'host allocator') {
      // A different owner can still route to the same valid checkout.
      const target = change === 'manager allocator' ? manager : host;
      target.workspaceAllocator = {
        prepareTicketWorkspace: allocator.prepareTicketWorkspace.bind(allocator),
        isMountedWorkspaceActive: allocator.isMountedWorkspaceActive.bind(allocator),
      };
    }
    const closing = control?.close();
    try {
      if (change === 'unchanged' || change === 'standalone') {
        const prepared = await workspace;
        assert.equal(prepared.managed, true);
        assert.equal(prepared.workRef, input.workRef);
        if (change === 'standalone') {
          assert.equal(prepared.repoScopes, undefined);
          await assert.rejects(skills, runbookDenied);
        } else {
          assert.deepEqual(prepared.repoScopes, [{ projectId, repoId, repoRole }]);
          assert.deepEqual((await skills).skills.map(skill => skill.name), ['superjarvis-self-update']);
        }
        return;
      }
      await Promise.all([
        assert.rejects(workspace, { message: '仓库或权限已变化，请重新核对本次改动。' }),
        assert.rejects(skills, runbookDenied),
      ]);
      if (switching || change === 'first registration') {
        assert.deepEqual((await prepare()).repoScopes, [{ projectId: nextProject, repoId, repoRole }]);
        if (reregister) await assert.rejects(select(), runbookDenied);
        else assert.deepEqual((await select()).skills.map(skill => skill.name), ['superjarvis-self-update']);
      }
    } finally {
      drained.resolve();
      await closing;
    }
  });
}

test('lazy workspace allocation lets the first ProcessManager worker read its checkout and finish', async t => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { ProcessManager } = await import('./manager.mjs');
  const { registerPromptWorkspace } = await import('./native-host.mjs');
  const { controlledNativeFactory, reviewDelegatedResult } = await import('./controlled-native-fixture.mjs');
  const { SharedTaskStore, WarmSlotPool, gitRun } = await import('../workspace-hub/index.mjs');
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-first-worker-')));
  const ctx = new Context();
  ctx.reflect.provide('subprocess', {});
  ctx.reflect.provide('sessionPersistence', { flush: async () => {} });
  const hub = new SharedTaskStore({ dataRoot: join(rootDir, 'hub'), tmutil: false });
  const localPath = join(rootDir, 'source');
  const project = { id: 'demo', assets: { sources: [{ alias: 'system', kind: 'git', localPath }] } };
  const runtime = { openWorkspaceHub: () => hub, workspaceHub: hub, warmSlotPool: new WarmSlotPool({ store: hub }),
    store: { setting: () => ({ value: { projects: [project] } }) }, bindLifecycle() {}, resumeInstance() {}, suspendInstance() {} };
  const instance = { instanceId: 'dev', stateDir: join(rootDir, 'state'), workspace: join(rootDir, 'work'),
    model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read', 'write'], maxWorkers: 1 };
  const manager = new ProcessManager(ctx, { rootDir, instances: [instance] }, {
    lifecycleParticipants: { root: runtime }, bridgeFactory: () => ({ close() {}, setCapabilityHold() {} }),
  });
  const detach = registerPromptWorkspace(manager);
  t.after(async () => {
    detach();
    try { await manager.close(); }
    finally { hub.close(); await ctx.fiber.dispose(); rmSync(rootDir, { recursive: true, force: true, maxRetries: 3 }); }
  });
  mkdirSync(localPath);
  await gitRun(localPath, ['init', '-q', '-b', 'main']);
  writeFileSync(join(localPath, 'version.txt'), 'first checkout');
  await gitRun(localPath, ['add', 'version.txt']);
  await gitRun(localPath, ['-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '-qm', 'version']);
  hub.saveProjectAssets({ projectKey: project.id, ...project.assets });

  const reads = [];
  const sessions = controlledNativeFactory(async ({ policy, text, tool }) => {
    if (!text.startsWith('{')) return;
    const card = JSON.parse(text);
    if (policy.role === 'worker') {
      reads.push(readFileSync(join(policy.cwd, 'repo', 'version.txt'), 'utf8'));
      await tool('orchestrator_report', { state: 'ready', summary: reads.at(-1) });
    } else if (card.kind === 'candidate') {
      await tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id,
        title: 'Read the project version', worktree_name: 'version', acknowledgement: 'Checking the version.' }] });
    } else if (card.kind === 'result_review') {
      await reviewDelegatedResult(tool, card, ({ summary }) => assert.equal(summary, 'first checkout'));
    }
  });
  // Keep the actual child, NativeHost and manager's workspace proxy. Only
  // model sessions use the controlled protocol on the same child connection.
  const createHost = manager.nativeFactory;
  manager.nativeFactory = (config, peer, options) => {
    const host = createHost(config, peer, options);
    const model = sessions.factory(config, { handlers: {}, call: peer.call.bind(peer) }, options);
    const dispatch = host.dispatch.bind(host);
    host.dispatch = (method, ...args) => method.endsWith('Workspace')
      ? dispatch(method, ...args) : model.wire.handler(method, ...args);
    t.after(async () => {
      await model.close();
      assert.deepEqual(sessions.errors, []);
    });
    return host;
  };
  await manager.start('dev');
  assert.equal(manager.workspaceAllocator, undefined);
  const proxy = manager.instances.get('dev').native.workspaceAllocator;
  assert.equal(typeof proxy.prepareTicketWorkspace, 'function');
  assert.equal(proxy.isMountedWorkspaceActive, undefined);
  const text = 'Read the version in the project repository.';
  await manager.gateway('dev', { operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
    origin: { conversationId: 'local', userMessageId: 'first', text, at: new Date().toISOString(), source: 'user',
      userContext: { tags: [{ id: 'proj:demo', kind: 'project', name: 'Demo', contextText: 'Project repository' }] } } });
  const ticket = await t.waitFor(async () => {
    const [current] = (await manager.state('dev')).tickets;
    assert.ok(sessions.errors.length || current?.ended || current?.assignments.at(-1)?.report?.state === 'failed');
    // The ticket can finish while the final session turn is still in flight.
    const state = sessions.instances.get('dev');
    await Promise.all([...state.sessions.values()].map(session => session.turnChain));
    assert.equal(state.cursor, state.journal.length);
    assert.ok([...state.sessions.values()].every(session => session.status === 'idle'));
    return current;
  }, { timeout: 30000 });
  assert.deepEqual(sessions.errors, []);
  assert.equal(ticket?.ended?.outcome, 'completed', ticket?.assignments.at(-1)?.report?.summary);
  assert.deepEqual(reads, ['first checkout']);
  assert.equal(manager.workspaceAllocator.store, hub);
  t.diagnostic(`Worker read ${reads[0]} from repo/version.txt, ticket ${ticket.ended.outcome}`);
});

for (const change of ['different store', 'missing mount check', 'active host allocator', 'during base resolution', 'before return']) {
  test('lazy workspace allocation rejects a different authority: ' + change, async t => {
    const { manager, allocator, host, prepare, input } = await releasePrompt(t);
    const replacement = { store: allocator.store, isMountedWorkspaceActive: allocator.isMountedWorkspaceActive.bind(allocator) };
    if (change === 'different store') replacement.store = { db: allocator.store.db };
    if (change === 'missing mount check') delete replacement.isMountedWorkspaceActive;
    if (change !== 'active host allocator')
      host.workspaceAllocator = { prepareTicketWorkspace: allocator.prepareTicketWorkspace.bind(allocator) };
    manager.workspaceAllocator = undefined;
    const late = change === 'during base resolution' || change === 'before return';
    if (late) {
      const [owner, method] = change === 'before return' ? [host, 'trackExecution'] : [allocator, 'resolveMountedBaseSha'];
      const original = owner[method].bind(owner);
      t.mock.method(owner, method, async (...args) => {
        const result = await original(...args);
        manager.workspaceAllocator = replacement;
        return result;
      });
    }
    const pending = prepare();
    manager.workspaceAllocator = late ? allocator : replacement;
    await assert.rejects(pending, { message: '仓库或权限已变化，请重新核对本次改动。' });
    assert.equal(manager.workspaceAllocator, replacement);
    assert.equal(allocator.isMountedWorkspaceActive(input), true);
  });
}

test('lazy workspace allocation cannot grant an in-flight release runbook request', async t => {
  const { manager, allocator, host, select } = await releasePrompt(t);
  host.workspaceAllocator = { prepareTicketWorkspace: allocator.prepareTicketWorkspace.bind(allocator) };
  manager.workspaceAllocator = undefined;
  const pending = select();
  manager.workspaceAllocator = allocator;
  await assert.rejects(pending, runbookDenied);
  assert.deepEqual((await select()).skills.map(skill => skill.name), ['superjarvis-self-update']);
});

const workspaceChanged = { message: '仓库或权限已变化，请重新核对本次改动。' };

for (const target of ['workspaceHub', 'workspaceRuntime']) {
  for (const phase of ['early', 'late', 'policy']) {
    test(`workspace authority rejects a ${target} swap during ${phase}`, async t => {
      const { DatabaseSync } = await import('node:sqlite');
      const { RepoRegistry } = await import('../workspace-hub/index.mjs');
      const { manager, input, policy, prepare, select } = await releasePrompt(t);
      const { projectId, repoId } = policy.skillContext;
      const runtime = manager.workspaceRuntime, hub = runtime.workspaceHub;
      // The old hub stays readable. A new runtime can even have identical grants.
      const selected = Promise.withResolvers();
      if (phase === 'policy') policy.skills = [{ name: policy.skillContext.runbook, get content() {
        selected.resolve();
        return '发布说明';
      } }];
      const pending = phase === 'policy' ? select() : prepare();
      if (phase === 'late') await Promise.resolve();
      if (phase === 'policy') await selected.promise;
      if (target === 'workspaceRuntime') manager.workspaceRuntime = { ...runtime };
      else {
        const db = new DatabaseSync(':memory:');
        t.after(() => db.close());
        const readOnly = new RepoRegistry(db);
        readOnly.upsertProjectRepository({ projectId, repoId, alias: 'main', slug: 'org/code' });
        readOnly.setOrgRepoPolicy({ orgId: input.instanceId, projectId, repoAccessRole: 'read-verify' });
        runtime.workspaceHub = { db: hub.db, repositories: { registryFor: () => readOnly },
          isSlotActive: hub.isSlotActive.bind(hub), listRevisions: hub.listRevisions.bind(hub) };
      }
      await assert.rejects(pending, phase === 'policy' ? runbookDenied : workspaceChanged);
      const repoRole = target === 'workspaceHub' ? 'read-verify' : 'release-merge';
      assert.deepEqual((await prepare()).repoScopes, [{ projectId, repoId, repoRole }]);
      if (repoRole === 'read-verify') await assert.rejects(select(), runbookDenied);
      else assert.deepEqual((await select()).skills.map(skill => skill.name), [policy.skillContext.runbook]);
    });
  }
}

for (const change of ['cold allocator swap', 'cold remount', 'remount before return']) {
  test('prepared workspace rejects a stale branch after ' + change, async t => {
    const { WorkspaceAllocator } = await import('./slot-workspace-mount.mjs');
    const { manager, host, allocator, input, prepare } = await releasePrompt(t, 'first');
    const next = change === 'cold allocator swap' ? new WorkspaceAllocator({ store: allocator.store }) : allocator;
    const remount = async () => {
      await allocator.unmountTicketSlots(input.ticketDir);
      manager.workspaceAllocator = next;
      await next.mountTicketSlots({ ...input, repositories: [{ ...input.repositories[0], alias: 'second' }] });
    };
    if (change === 'remount before return') {
      const track = host.trackExecution.bind(host);
      t.mock.method(host, 'trackExecution', async work => {
        const response = await track(work);
        await remount();
        return response;
      }, { times: 1 });
    } else {
      manager.workspaceAllocator = undefined;
      host.workspaceAllocator = { async prepareTicketWorkspace(request, signal) {
        const first = !manager.workspaceAllocator;
        manager.workspaceAllocator ??= allocator;
        const result = await manager.workspaceAllocator.prepareTicketWorkspace(request, signal);
        if (first) {
          assert.deepEqual(result.taskBranches, ['sj/JW-94/first']);
          await remount();
        }
        return result;
      } };
    }
    try {
      await assert.rejects(prepare(), workspaceChanged);
      assert.equal(next.isMountedWorkspaceActive(input), true);
      const fresh = await prepare();
      assert.deepEqual(fresh.taskBranches, ['sj/JW-94/second']);
      assert.equal(fresh.repoScopes[0].repoRole, 'release-merge');
    } finally {
      if (next !== allocator) await next.close();
    }
  });
}

test('prepared workspace survives cold openWorkspaceHub and the allowedProjectIds spread without extra IPC fields', async t => {
  const { manager, host, allocator, input, prepare } = await releasePrompt(t);
  const runtime = manager.workspaceRuntime;
  runtime.workspaceHub = undefined;
  runtime.openWorkspaceHub = () => { runtime.workspaceHub = allocator.store; };
  manager.workspaceAllocator = undefined;
  let original;
  host.workspaceAllocator = { async prepareTicketWorkspace(request, signal) {
    runtime.openWorkspaceHub();
    manager.workspaceAllocator = allocator;
    original = await allocator.prepareTicketWorkspace(request, signal);
    return { ...original, allowedProjectIds: ['project'] };
  } };
  const result = await prepare();
  assert.deepEqual(result.allowedProjectIds, ['project']);
  assert.equal(result.repoScopes[0].repoRole, 'release-merge');
  assert.deepEqual(Reflect.ownKeys(original).sort(), ['managed', 'repositories', 'taskBranchBindings', 'taskBranches', 'workRef']);
  assert.deepEqual(Reflect.ownKeys(original.repositories), ['0', 'length']);
  assert.equal(allocator.ownsPreparedWorkspace(original, input), true);
  assert.equal(allocator.ownsPreparedWorkspace(result, input), true);
  assert.equal(allocator.ownsPreparedWorkspace(structuredClone(result), input), false);
  assert.equal(allocator.ownsPreparedWorkspace({ ...result, workRef: 'other' }, input), false);
  await allocator.unmountTicketSlots(input.ticketDir);
  assert.equal(allocator.ownsPreparedWorkspace(result, input), false);
});

test('release runbook is available to the assignment that owns the active release mount', async t => {
  const { select } = await releasePrompt(t);
  assert.deepEqual((await select()).skills.map(skill => skill.name), ['superjarvis-self-update']);
});

test('release runbook rejects a different or missing assignment on an active mount', async t => {
  const { policy, select } = await releasePrompt(t);
  policy.assignmentId = 'old-assignment';
  await assert.rejects(select(), runbookDenied);
  delete policy.assignmentId;
  await assert.rejects(select(), runbookDenied);
});

test('release runbook rejects a revoked mount while its database lease is still active', async t => {
  const { allocator, input, select } = await releasePrompt(t);
  const { pool, store } = allocator;
  const resume = Promise.withResolvers();
  const save = pool.saveSlotWip.bind(pool);
  t.mock.method(pool, 'saveSlotWip', async (...args) => {
    await resume.promise;
    return save(...args);
  });
  const release = allocator.unmountTicketSlots(input.ticketDir, { saveWipEpoch: 'release' });
  try {
    const lease = store.db.prepare('SELECT s.* FROM ticket_slot_links l JOIN slot_leases s USING(leaseId, fence)').get();
    assert.ok(lease && store.isSlotActive(lease));
    await assert.rejects(select(), runbookDenied);
  } finally {
    resume.resolve();
    await release;
  }
});

test('release runbook rejects a released workspace after its database links are removed', async t => {
  const { allocator, input, select } = await releasePrompt(t);
  await allocator.unmountTicketSlots(input.ticketDir);
  assert.equal(allocator.store.db.prepare('SELECT 1 FROM ticket_slot_links').get(), undefined);
  await assert.rejects(select(), runbookDenied);
});

for (const after of ['workspace check', 'skill selection']) {
  for (const change of ['demotion', 'revocation', 'detach', 'unchanged']) {
    test('in-flight release runbook policy after ' + after + ' with ' + change, async t => {
      const { allocator, input, policy, grant, detach, select } = await releasePrompt(t);
      // Resume in the microtask before the caller consumes the checked result.
      // Observe the real mount or saved card without substituting its value.
      const checked = Promise.withResolvers();
      if (after === 'workspace check') {
        const active = allocator.isMountedWorkspaceActive.bind(allocator);
        t.mock.method(allocator, 'isMountedWorkspaceActive', query => {
          const current = active(query);
          if (current) checked.resolve();
          return current;
        });
      } else {
        policy.skills = [{ name: policy.skillContext.runbook, get content() {
          checked.resolve();
          return '发布说明';
        } }];
      }
      const pending = select();
      await checked.promise;
      if (change === 'unchanged') {
        assert.deepEqual((await pending).skills.map(skill => skill.name), ['superjarvis-self-update']);
        return;
      }
      let release;
      if (change === 'demotion') grant('read-verify');
      if (change === 'revocation') release = allocator.unmountTicketSlots(input.ticketDir);
      if (change === 'detach') detach();
      try {
        await assert.rejects(pending, runbookDenied);
      } finally {
        await release;
      }
      await assert.rejects(select(), runbookDenied);
    });
  }
}

test('release runbook selection checks permission before returning to a two-argument caller', async t => {
  const { sessionSkills } = await import('./native-host.mjs');
  const { host, policy, grant } = await releasePrompt(t);
  const result = await sessionSkills(host, policy);
  assert.deepEqual(Object.keys(result).sort(), ['reserved', 'selectedSkills', 'skills']);
  assert.deepEqual(result.skills.map(skill => skill.name), ['superjarvis-self-update']);
  policy.skills = [{ name: policy.skillContext.runbook, get content() {
    grant('read-verify');
    return '发布说明';
  } }];
  await assert.rejects(sessionSkills(host, policy), runbookDenied);
});

test('release runbook selection rejects a manager detached during the initial workspace lookup', async t => {
  const { sessionSkills } = await import('./native-host.mjs');
  const { host, policy, detach } = await releasePrompt(t);
  const pending = sessionSkills(host, policy);
  detach();
  await assert.rejects(pending, runbookDenied);
});

test('native workspace prompts distinguish writable local slots from inherited read-only Git access', { skip: !available, timeout: 30000 }, async t => {
  const f = await nativeFixture(t);
  const { registerPromptWorkspace } = await import(pathToFileURL(join(f.modules, 'jarvis/process-runtime/native-host.mjs')));
  const { WorkspaceAllocator } = await import('./slot-workspace-mount.mjs');
  const { SharedTaskStore, RepoRegistry, ensureBareHub, gitRun, syncLocalRepo } = await import('../workspace-hub/index.mjs');
  const hub = new SharedTaskStore({ dataRoot: join(f.directory, 'hub'), tmutil: false });
  f.beforeClose(() => hub.close());
  const allocator = new WorkspaceAllocator({ store: hub });
  f.host.workspaceAllocator = allocator;
  f.beforeClose(() => allocator.close());
  const { instanceId, workspace } = f.config, projectId = 'superjarvis', repoId = 'code', parent = 'management';
  const registry = new RepoRegistry(hub.db);
  hub.repoRegistry = registry;
  registry.upsertProjectRepository({ projectId, repoId, alias: repoId, slug: 'example/code' });
  const policy = (orgId, repoAccessRole) => registry.setOrgRepoPolicy({ orgId, projectId, repoAccessRole });
  policy(parent, 'branch-write');
  policy(instanceId, 'branch-write');
  // An inherited account narrows the remote view even when both departments allow local edits.
  hub.repositories = { registryFor: () => ({
    resolveEffectiveOrgRepos: (id, nodes) => registry.resolveEffectiveOrgRepos(id, nodes)
      .map(repo => ({ ...repo, credentialId: 'parent-account', repoAccessRole: 'read-verify' })),
  }) };
  const config = Object.assign(f.config, { allowedParents: [parent], workerTools: ['read', 'edit'] });
  f.beforeClose(registerPromptWorkspace({ ctx: f.ctx, workspaceAllocator: allocator, instances: new Map([
    [parent, { config: { instanceId: parent, allowedParents: [] } }], [instanceId, { config, native: f.host }],
  ]) }));
  const userLocalPath = join(f.directory, 'upstream');
  mkdirSync(userLocalPath);
  await gitRun(userLocalPath, ['init', '-q', '-b', 'main']);
  await gitRun(userLocalPath, ['-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'Initial']);
  const hubDir = await ensureBareHub(hub.dataRoot, repoId);
  const { headSha: commitSha } = await syncLocalRepo(hubDir, userLocalPath);
  const prepare = (ticketId, writable) => f.host.dispatch('prepareTicketWorkspace', {
    instanceId, ticketId, assignmentId: ticketId, ticketDir: join(workspace, ticketId), workRef: ticketId,
    repositories: [{ repoId, alias: repoId, hubDir, commitSha, userLocalPath, writable, skipInstall: true,
      remoteRole: 'read-verify', userOriginGrant: 'read-verify', birthRepoGrant: 'read-verify' }],
  }, AbortSignal.timeout(15000));
  const readOnly = [{ projectId, repoId, repoRole: 'read-verify' }];
  assert.deepEqual((await prepare('review', false)).repoScopes, readOnly);
  assert.deepEqual((await prepare('develop', true)).repoScopes, [{ projectId, repoId, repoRole: 'branch-write' }]);
  assert.deepEqual(hub.workRepoGrant('develop', repoId, 'develop'),
    { role: 'read-verify', allowPush: false, allowedActions: [], draftOnly: false });
  config.workerTools = ['read'];
  assert.deepEqual((await prepare('develop', true)).repoScopes, readOnly);
  config.workerTools = ['read', 'write'];
  policy(parent, 'read-verify');
  assert.deepEqual((await prepare('develop', true)).repoScopes, readOnly);
  policy(parent, 'branch-write');
  policy(instanceId, 'read-verify');
  assert.deepEqual((await prepare('develop', true)).repoScopes, readOnly);
});

test('stopping a native lifecycle fences execution immediately while cancellation, history and flush remain usable', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t); await f.ensure();
  const sessionId = f.policy().sessionId, agent = f.ctx.agents.get(sessionId);
  const before = f.toolCalls.length;
  f.host.setLifecycleStopping(true);
  assert.equal((await f.execute('read')).isError, true);
  assert.equal((await f.execute('subagent')).isError, true);
  await assert.rejects(f.ensure(), /stopping/);
  await assert.rejects(f.transport.sessions.deliver({ sessionId, requestId: 'stopped-native-input', text: 'must not run', mode: 'queue' }), /stopping/);
  await assert.rejects(f.transport.executor.runPrepare('must not spawn', f.config.workspace, {}, new AbortController().signal), /stopping/);
  const delivery = new f.coreModule.AgentDelivery(f.ctx);
  await delivery.send(agent, 'direct-stopped-input', 'Direct native producer must not bypass stop', 'queue', new AbortController().signal);
  await agent.whenIdle();
  assert.equal(f.modelCalls.length, 0); assert.equal(f.toolCalls.length, before);
  await f.host.dispatch('cancel', { sessionId, keepInbox: true });
  await f.host.dispatch('whenIdle', { sessionId });
  await f.host.dispatch('stopBackground', { sessionId, reason: 'test lifecycle', keepInbox: true });
  await f.host.dispatch('flush', {});
  assert.ok(Array.isArray(await f.host.dispatch('inspect', { sessionId })));
});

test('lifecycle abort reaches the native journal and transport as a cancelled idle only after the business fence', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] });
  await f.ensure();
  const entered = Promise.withResolvers(), fence = Promise.withResolvers(), stopped = Promise.withResolvers();
  const sessionId = f.policy().sessionId, agent = f.ctx.agents.get(sessionId);
  f.setResponder(async function* (request) {
    entered.resolve();
    if (!request.signal.aborted) await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
    yield { type: 'finish', reason: { kind: 'aborted' } };
  });
  f.transport.executor.listen(event => {
    if (event.kind === 'status' && event.status === 'idle' && event.sessionId === sessionId) stopped.resolve(event);
  });
  await f.transport.sessions.deliver({ sessionId, requestId: 'suspend-worker', text: 'Check the current file.', mode: 'queue' });
  await entered.promise;
  // The event cursor may be replayed by an owner that is no longer closing.
  f.host.lifetime.signal.addEventListener('abort', () => f.ctx.emit('agent/error', {
    agent, turn: 1, step: 1, error: new DOMException('Cancelled during shutdown', 'AbortError'),
  }), { once: true });
  const stopping = f.host.setLifecycleStopping(true, fence.promise);
  try {
    assert.throws(() => f.host.lifecycleAdmission(), /stopping/);
    assert.equal(agent.status, 'running');
    assert.equal(f.host.lifetime.signal.aborted, false);
  } finally { fence.resolve(); }
  await stopping;
  await agent.whenIdle();
  const idle = await stopped.promise;
  assert.deepEqual(idle, { kind: 'status', sessionId, status: 'idle', cancelled: true, lifecycleStopping: true });
  assert.equal(f.observed.find(event => event.kind === 'error' && event.error.name === 'AbortError')?.lifecycleStopping, true);
  const recorded = f.host.journal.events(0).map(row => row.event).filter(event => event.kind === 'status' && event.status === 'idle');
  assert.deepEqual(recorded, [idle]);
});

test('native delivery cannot cross a lifecycle stop while awaiting its original policy', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), original = f.host.policy;
  let first = true;
  f.host.policy = async function (...args) { const value = await original.apply(this, args); if (first) { first = false; entered.resolve(); await release.promise; } return value; };
  t.after(() => { release.resolve(); f.host.policy = original; });
  const sessionId = f.policy().sessionId;
  const delivering = f.transport.sessions.deliver({ sessionId, requestId: 'lifecycle-policy-race', text: 'must not be admitted', mode: { inject: 'Notice' } });
  const rejected = assert.rejects(delivering, /stopping/); await entered.promise;
  f.host.setLifecycleStopping(true); release.resolve(); await rejected;
  assert.equal(f.host.journal.deliveries(sessionId).length, 0);
  assert.equal(f.modelCalls.length, 0);
});

test('failed native background drain retains ownership and can be retried instead of reporting closed', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t); await f.ensure();
  const stopBackground = f.host.executor.stopBackground;
  f.host.executor.stopBackground = async () => { throw new Error('Background cleanup not acknowledged'); };
  await assert.rejects(f.host.close(), /cleanup has not completed/);
  assert.equal(f.host.closed, false); assert.ok(f.host.bindings.size > 0);
  assert.equal((await f.execute('read')).isError, true);
  f.host.executor.stopBackground = stopBackground;
  await f.host.close(); assert.equal(f.host.closed, true); assert.equal(f.host.bindings.size, 0);
});

test('native drain timeout retains the same unfinished cleanup for a later confirmed retry', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t); await f.ensure();
  const release = Promise.withResolvers(), stopBackground = f.host.executor.stopBackground;
  let cancellations = 0;
  f.host.drainTimeoutMs = 25;
  f.host.executor.stopBackground = async (...args) => { cancellations++; await release.promise; return stopBackground(...args); };
  t.after(() => release.resolve());
  await assert.rejects(f.host.close(), /cleanup timed out/);
  assert.equal(f.host.closed, false); assert.ok(f.host.bindings.size > 0);
  release.resolve(); await f.host.close();
  assert.equal(f.host.closed, true); assert.equal(cancellations, 1);
});

test('native file definition does not execute after lifecycle stop during its final authorization await', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { allowedTools: ['read'], local: [], inherited: ['read'] });
  await f.ensure(); writeFileSync(join(f.config.workspace, 'probe.txt'), 'controlled fixture');
  const originalOwner = f.host.owner.bind(f.host), entered = Promise.withResolvers(), release = Promise.withResolvers();
  let authorizations = 0;
  f.host.owner = async (method, input, signal) => {
    const value = await originalOwner(method, input, signal);
    if (method === 'authorize' && input.operation === 'tool' && input.toolName === 'read' && ++authorizations === 2) { entered.resolve(); await release.promise; }
    return value;
  };
  t.after(() => release.resolve());
  const pending = f.execute('read', { file_path: 'probe.txt' }); await entered.promise;
  f.host.setLifecycleStopping(); release.resolve();
  assert.equal((await pending).isError, true);
  assert.equal(f.toolCalls.length, 0, 'Returning an error must not conceal a native tool execution after stop');
});

test('native pre-execution retains its original owner until cancellation settles and cannot borrow a replacement host', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { allowedTools: ['read'], local: [], inherited: ['read'] }); await f.ensure();
  writeFileSync(join(f.config.workspace, 'probe.txt'), 'controlled fixture');
  const agent = f.ctx.agents.get(f.policy().sessionId), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const pause = agent.ctx.on('tools/pre-execute', async (_execution, next) => { entered.resolve(); await release.promise; return next(); });
  f.beforeClose(() => { release.resolve(); pause(); });
  const pending = f.execute('read', { file_path: 'probe.txt' }); await entered.promise;
  f.host.drainTimeoutMs = 25; f.host.setLifecycleStopping();
  await assert.rejects(f.host.close(), /cleanup timed out/); assert.equal(f.host.closed, false);
  release.resolve(); assert.equal((await pending).isError, true); pause();
  await f.host.close(); await f.restartNative(); await f.ensure();
  assert.equal(f.toolCalls.length, 0);
  assert.equal((await f.execute('read', { file_path: 'probe.txt' })).isError, false);
});

test('native cleanup verifies surviving jobs even when the original bounded stop returns successfully', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t); await f.ensure();
  const { Service } = await f.load('@deepseek-ai/cordis'); let live = true;
  class Jobs extends Service {
    constructor() { super(f.ctx, 'jobs'); }
    list(owner) { return live ? [{ id: 'slow-kill', owner, status: 'running' }] : []; }
    async wait() { return { status: 'running' }; }
    kill() {}
  }
  new Jobs(); f.beforeClose(() => { live = false; });
  await assert.rejects(f.host.close(), /cleanup has not completed/);
  assert.equal(f.host.closed, false); assert.ok(f.host.bindings.size > 0);
  live = false; await f.host.close(); assert.equal(f.host.closed, true);
});

test('native cleanup waits for a manually invoked tool body that ignores cancellation', { skip: !available, timeout: 12000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await nativeFixture(t, { allowedTools: ['todo_write'], inherited: [], local: [],
    nativeTools: async (scope, _preset, { toolsModule }) => scope.tools.register(toolsModule.defineTool({ name: 'todo_write', description: 'Controlled long native tool', parameters: {},
      output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
      execute: async () => { entered.resolve(); await release.promise; return { completed: true }; } })) });
  f.beforeClose(() => release.resolve()); await f.ensure();
  const pending = f.execute('todo_write'); await entered.promise;
  f.host.drainTimeoutMs = 25; f.host.setLifecycleStopping();
  await assert.rejects(f.host.close(), /cleanup timed out/); assert.equal(f.host.closed, false);
  release.resolve(); await pending; await f.host.close(); assert.equal(f.host.closed, true);
});

for (const mode of ['throws', 'pending']) test(`native child job cancellation that ${mode} retains its owner until the real producer settles`, { skip: !available, timeout: 18000 }, async t => {
  const f = await nativeFixture(t, { realCapabilities: true, inherited: [], local: [], allowedTools: ['subagent'] }); await f.ensure();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.setResponder(async function* (request) {
    entered.resolve();
    if (!request.signal.aborted) await Promise.race([release.promise, new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }))]);
    yield { type: 'finish', reason: { kind: 'aborted' } };
  });
  const parent = f.ctx.agents.get(f.policy().sessionId);
  const spawned = await f.execute('subagent', { description: 'Retain original job ownership during stop', prompt: 'Return fixture reply' }, parent);
  assert.equal(spawned.isError, false, JSON.stringify(spawned));
  const child = f.ctx.agents.get(spawned.value.subagentId); await entered.promise;
  const done = Promise.withResolvers(); let cancellations = 0;
  const jobId = f.ctx.jobs.start({ owner: child.id, kind: 'native-cancel-postcondition', label: 'Actual unconfirmed producer', run: () => ({ done: done.promise,
    cancel() { cancellations++; if (mode === 'throws') throw new Error('Controlled native producer cancel failure'); } }) });
  const wait = f.ctx.jobs.wait.bind(f.ctx.jobs);
  // Exercise the original bounded-stop timeout with the real registry and
  // producer, using a short observation interval rather than waiting 10s each.
  f.ctx.jobs.wait = (id, timeout, ...rest) => wait(id, Math.min(timeout, 25), ...rest);
  f.beforeClose(() => { done.resolve({ status: 'killed' }); release.resolve(); });
  f.host.setCapabilityHold({ operationId: `cancel-${mode}`, frozen: true });
  const confirmed = await f.host.capabilityActivity();
  assert.ok(confirmed.work.some(work => work.jobId === jobId));
  await assert.rejects(f.host.cancelCapabilityWork(`cancel-${mode}`, confirmed), /cleanup has not completed/);
  assert.equal(f.ctx.agents.get(child.id), child, 'failed capability cleanup must not dispose the actual job owner');
  assert.ok(f.ctx.jobs.list(child.id).some(job => job.id === jobId && ['running', 'stopping'].includes(job.status)));
  await assert.rejects(f.host.dispatch('stopBackground', { sessionId: parent.id, reason: 'Exact delegation cleanup', keepInbox: true }), /cleanup has not completed/);
  await assert.rejects(f.host.dispatch('stopBackground', { sessionId: parent.id, reason: 'Exact delegation cleanup retry', keepInbox: true }), /cleanup has not completed/);
  assert.equal(f.host.closed, false); assert.equal(f.ctx.agents.get(child.id), child);
  assert.ok(f.ctx.jobs.list(child.id).some(job => job.id === jobId)); assert.ok(cancellations > 0);
  done.resolve({ status: 'killed' });
  await f.ctx.jobs.wait(jobId, 1000, child.id);
  await f.host.close(); assert.equal(f.host.closed, true);
  assert.equal(f.ctx.agents.get(child.id), undefined, 'normal original subagent disposal completes after the producer actually ends');
});

test('native provider teardown without a producer receipt remains uncertain across cleanup retries and journal reopening', { skip: !available, timeout: 18000 }, async t => {
  const f = await nativeFixture(t, { realCapabilities: true, inherited: [], local: [], allowedTools: ['subagent'] }); await f.ensure();
  const parent = f.ctx.agents.get(f.policy().sessionId);
  const spawned = await f.execute('subagent', { description: 'Naturally completing child with uncertain job', prompt: 'Return fixture reply' }, parent);
  assert.equal(spawned.isError, false, JSON.stringify(spawned));
  const child = f.ctx.agents.get(spawned.value.subagentId); await child.whenIdle();
  const done = Promise.withResolvers();
  const jobId = f.ctx.jobs.start({ owner: child.id, kind: 'unconfirmed-native-producer', label: 'Original uncertain native job', run: () => ({ done: done.promise,
    cancel() { throw new Error('Controlled cancellation failure during native natural disposal'); } }) });
  f.beforeClose(() => done.resolve({ status: 'killed' })); f.expectCloseFailure(/cleanup has not completed/);
  await assert.rejects(f.host.close(), /cleanup has not completed/);
  assert.ok(child.session.snapshotEvents().some(event => event.type === 'job/settled' && event.data.jobId === jobId && event.data.producerReported === false));
  assert.equal(f.ctx.jobs.list(child.id).some(job => job.id === jobId), false, 'the actual native provider discarded its registration');
  await assert.rejects(f.host.close(), /cleanup has not completed/); assert.equal(f.host.closed, false);
  assert.ok((await f.host.capabilityActivity()).work.some(work => work.jobId === jobId && work.status === 'unknown'));
  // Native first-wins teardown publishes no later producer receipt. Even the
  // controlled producer's completion cannot justify silently clearing unknown.
  done.resolve({ status: 'killed' }); await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.host.close(), /cleanup has not completed/);
  await f.ctx.subagents.waitForChildren(parent);
  const reopened = new f.host.constructor(f.ctx, f.config, { handlers: {} }, { managementOnly: true });
  try { assert.ok((await reopened.capabilityActivity()).work.some(work => work.jobId === jobId && work.status === 'unknown')); }
  finally { await reopened.close(); }
});

test('exact Worker background stop verifies disposed descendant jobs and leaves unrelated work alone', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t); await f.ensure();
  const sessionId = f.policy().sessionId, childId = 'disposed-owned-child', { Service } = await f.load('@deepseek-ai/cordis');
  f.host.journal.bind({ id: childId, parent: sessionId, role: 'worker', cwd: f.config.workspace, assignmentId: 'assignment-one' });
  let live = true, allowKill = false; const killed = [];
  class Jobs extends Service {
    constructor() { super(f.ctx, 'jobs'); }
    list() { return [...(live ? [{ id: 'owned-job', owner: childId, status: 'running' }] : []), { id: 'unrelated-job', owner: 'different-worker', status: 'running' }]; }
    async wait() { return { status: allowKill ? 'completed' : 'running' }; }
    kill(id) { killed.push(id); if (allowKill) live = false; }
  }
  new Jobs(); f.beforeClose(() => { live = false; });
  const activity = await f.host.capabilityActivity();
  assert.ok(activity.work.some(work => work.kind === 'job' && work.sessionId === childId && work.jobId === 'owned-job'));
  assert.equal(activity.work.some(work => work.jobId === 'unrelated-job'), false);
  await assert.rejects(f.host.dispatch('stopBackground', { sessionId, reason: 'parent delegation stop', keepInbox: false }), /cleanup has not completed/);
  assert.equal(f.host.closed, false); assert.equal(live, true);
  f.host.setCapabilityHold({ operationId: 'owned-background-cleanup', frozen: true });
  await assert.rejects(f.host.cancelCapabilityWork('owned-background-cleanup', activity), /cleanup has not completed/);
  assert.equal(live, true);
  allowKill = true; assert.equal((await f.host.cancelCapabilityWork('owned-background-cleanup', activity)).busy, false);
  await f.host.dispatch('stopBackground', { sessionId, reason: 'retry exact stop', keepInbox: false });
  assert.equal(live, false); assert.ok(killed.length > 0); assert.ok(killed.every(id => id === 'owned-job'));
  assert.ok(f.ctx.get('jobs').list().some(job => job.id === 'unrelated-job' && job.status === 'running'));
});

test('a stopped persisted Worker reopened by the native UI remains fenced until its organization resumes', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { allowedTools: ['read'], inherited: ['read'], local: [] }); await f.ensure();
  const id = f.policy().sessionId; writeFileSync(join(f.config.workspace, 'probe.txt'), 'existing history remains readable');
  await f.host.close(); await f.closeControllerSession(id);
  const reopened = await f.ctx.sessionController.resolveAgent(id); assert.ok(reopened.agent);
  assert.ok(Array.isArray((await f.ctx.sessionController.inspect(id)).events));
  assert.equal((await f.execute('read', { file_path: 'probe.txt' }, reopened.agent)).isError, true);
  const delivery = new f.coreModule.AgentDelivery(f.ctx);
  await delivery.send(reopened.agent, 'stopped-reopened-worker', 'Native UI must not bypass the instance lifecycle', 'queue', new AbortController().signal);
  await reopened.agent.whenIdle();
  assert.equal(f.modelCalls.length, 0); assert.equal(f.toolCalls.length, 0);
  await f.restartNative(); await f.ensure();
  assert.equal((await f.execute('read', { file_path: 'probe.txt' })).isError, false);
});

test('real DSH local capabilities survive inherited-only restriction and unknown local tools remain denied', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t); await f.ensure();
  const agent = f.ctx.agents.get(f.policy().sessionId), parent = f.scopeModule.scopeParentOf(agent);
  assert.equal(agent.ctx.tools.get('subagent', parent), undefined, 'fixture places actual local tool outside the inherited view');
  assert.ok(agent.ctx.tools.get('subagent', agent));
  const assembly = await f.assemble(agent, new AbortController().signal);
  for (const name of f.policy().allowedTools) assert.ok(assembly.tools.some(tool => tool.name === name), `authorized tool survives: ${name}`);
  assert.equal((await f.execute('subagent')).isError, false);
  const unknown = agent.ctx.tools.register(f.tool('unknown-local'));
  try {
    assert.equal((await f.assemble()).tools.some(tool => tool.name === 'unknown-local'), false);
    assert.equal((await f.execute('unknown-local')).isError, true);
  } finally { unknown(); }
  assert.equal((await f.execute('write')).isError, true);
  assert.equal(f.toolCalls.some(call => call.name === 'write' || call.name === 'unknown-local'), false);
});

test('real original AgentDelivery waits for owner acceptance before model admission and commits native event cursor', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  let accepted = false;
  f.setResponder(async function* () {
    assert.equal(accepted, true, 'model cannot run before actual owner accepted its delivery');
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'Actual native response' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Actual native response' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  });
  const input = { sessionId: f.policy().sessionId, requestId: 'actual-one', text: 'Actual input', mode: 'queue' };
  await f.transport.sessions.deliver(input, { accepted: () => { accepted = true; f.store.set('domain-accepted', input.requestId); } });
  await f.ctx.agents.get(input.sessionId).whenIdle(); await f.host.pump();
  assert.equal(f.modelCalls.length, 1); assert.equal(f.errors.length, 0);
  assert.equal(f.store.get('domain-accepted'), input.requestId);
  assert.ok(f.store.get(f.transport.cursorKey) > 0);
  assert.ok(f.observed.some(event => event.kind === 'event' && event.event.type === 'user/message'));
  await f.transport.sessions.deliver(input);
  assert.equal(f.modelCalls.length, 1, 'retry of acknowledged delivery does not duplicate native input');
});

test('the real followup running event carries the exact delivery identity before owner acceptance', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'continuation-one', text: 'Continue unfinished work', mode: 'queue' };
  const running = Promise.withResolvers(), order = [];
  f.transport.executor.listen(event => {
    if (event.kind === 'status' && event.status === 'running') {
      order.push('running'); running.resolve(event.deliveryMessageId);
    }
  });
  // Hold the native staging reply until the real event crossed the wire first.
  const stage = f.host.stageDelivery.bind(f.host);
  f.host.stageDelivery = async value => {
    const row = await stage(value);
    assert.equal(row.state, 'awaiting-owner');
    assert.equal(await running.promise, f.coreModule.messageId(input.requestId));
    return row;
  };
  await f.transport.sessions.deliver(input, { accepted: () => order.push('accepted') });
  await f.ctx.agents.get(input.sessionId).whenIdle();
  assert.deepEqual(order, ['running', 'accepted']);
  assert.equal(f.modelCalls.length, 1);
  assert.equal(f.host.journal.deliveries(input.sessionId)[0].state, 'acknowledged');
});

for (const restart of [false, true]) test(`a failed commitDelivery resumes the accepted Worker input once without restaging (restart=${restart})`, { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'probe-one', text: 'Report current status', mode: 'steer' };
  const commit = f.host.commitDelivery.bind(f.host);
  let receipts = 0;
  f.host.commitDelivery = async () => { throw new Error('commitDelivery interrupted'); };
  await assert.rejects(f.transport.sessions.deliver(input, { accepted: () => { receipts++; } }), { name: 'NativeCommitPending' });
  const [staged] = f.host.journal.deliveries(input.sessionId);
  assert.equal(staged.state, 'awaiting-owner');
  assert.equal(f.host.gated(input.sessionId), true);
  assert.equal(f.modelCalls.length, 0);
  f.host.commitDelivery = commit;
  if (restart) { await f.restartNative(); await f.ensure(); }
  else assert.equal(await f.transport.executor.reconcileDeliveries(input.sessionId), true);
  await f.ctx.agents.get(input.sessionId).whenIdle();
  assert.equal(f.host.journal.delivery(staged.id).state, 'acknowledged');
  assert.equal(f.host.gated(input.sessionId), false);
  assert.equal(await f.transport.executor.reconcileDeliveries(input.sessionId), true);
  assert.equal(receipts, 1);
  assert.equal(f.modelCalls.length, 1);
  assert.equal(f.ctx.agents.get(input.sessionId).session.snapshotEvents().filter(event =>
    event.type === 'user/message' && event.data.id === f.coreModule.messageId(input.requestId)).length, 1);
});

test('cold reconciliation revokes a user-cancelled continuation accepted before commitDelivery failed', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const sessionId = f.policy().sessionId;
  const input = { sessionId, requestId: 'cancelled-continuation', text: 'Continue unfinished work', mode: 'queue' };
  f.host.commitDelivery = async () => { throw new Error('commitDelivery interrupted'); };
  await assert.rejects(f.transport.sessions.deliver(input), { name: 'NativeCommitPending' });
  const [staged] = f.host.journal.deliveries(sessionId);
  const receipt = () => f.store.get(`native-transport:delivery:${staged.id}`);
  assert.equal(staged.state, 'awaiting-owner');
  assert.equal(receipt().state, 'accepted');
  await f.transport.executor.cancel(sessionId, false);
  await f.ctx.agents.get(sessionId).whenIdle();
  f.setPolicy({ userCancelled: true });
  await f.restartNative(); await f.ensure();
  await f.ctx.agents.get(sessionId).whenIdle();
  assert.equal(f.host.journal.delivery(staged.id).state, 'revoked');
  assert.equal(receipt().state, 'revoked');
  assert.equal(receipt().accepted, true);
  assert.equal(f.host.gated(sessionId), false);
  assert.equal(await f.transport.executor.reconcileDeliveries(sessionId), true);
  assert.equal(await f.transport.sessions.holds(sessionId, input.requestId), false);
  assert.equal(f.modelCalls.length, 0);
});

for (const change of ['ineligible before restart', 'cancel during holds', 'cancel during holds with input present']) {
  test(`cold continuation rechecks execution eligibility (${change})`, { skip: !available, timeout: 12000 }, async t => {
    const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
    const sessionId = f.policy().sessionId;
    f.setPolicy({ mayResumeWorker: true, assignmentRequestId: 'launch' });
    const input = { sessionId, requestId: 'pending-continuation', text: 'Continue unfinished work', mode: 'queue' };
    f.host.commitDelivery = async () => { throw new Error('commitDelivery interrupted'); };
    await assert.rejects(f.transport.sessions.deliver(input), { name: 'NativeCommitPending' });
    const [row] = f.host.journal.deliveries(sessionId);
    const receipt = () => f.store.get(`native-transport:delivery:${row.id}`);
    assert.equal(receipt().state, 'accepted');
    assert.equal(row.state, 'awaiting-owner');
    await f.restartNative();
    const delivery = f.host.delivery;
    const send = t.mock.method(delivery, 'send');
    if (change === 'ineligible before restart') f.setPolicy({ mayResumeWorker: false });
    else {
      t.mock.method(delivery, 'holds', async () => {
        await Promise.resolve();
        f.setPolicy({ userCancelled: true, mayResumeWorker: false });
        return change === 'cancel during holds with input present';
      });
    }
    await f.ensure();
    await f.ctx.agents.get(sessionId).whenIdle();
    assert.equal(f.host.journal.delivery(row.id).state, 'revoked');
    assert.equal(receipt().state, 'revoked');
    assert.equal(send.mock.callCount(), 0);
    assert.equal(f.host.gated(sessionId), false);
    assert.equal(f.modelCalls.length, 0);
  });
}

for (const change of ['eligible', 'revoked or blocked', 'revoked during holds']) {
  test(`cold reconciliation checks the exact recovery launch (${change})`, { skip: !available, timeout: 12000 }, async t => {
    const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
    const sessionId = f.policy().sessionId;
    const input = { sessionId, requestId: 'recovery-launch', text: 'Resume original assignment', mode: 'queue' };
    f.setPolicy({ assignmentRequestId: input.requestId, mayResumeWorker: true });
    f.host.commitDelivery = async () => { throw new Error('commitDelivery interrupted'); };
    await assert.rejects(f.transport.sessions.deliver(input), { name: 'NativeCommitPending' });
    const [row] = f.host.journal.deliveries(sessionId);
    const receipt = () => f.store.get(`native-transport:delivery:${row.id}`);
    assert.equal(row.state, 'awaiting-owner');
    assert.equal(receipt().state, 'accepted');
    await f.restartNative();
    const policy = t.mock.method(f.transport.callbacks, 'policy');
    const delivery = f.host.delivery, send = t.mock.method(delivery, 'send');
    if (change === 'revoked or blocked') f.setPolicy({ mayResumeWorker: false });
    if (change === 'revoked during holds') {
      t.mock.method(delivery, 'holds', async () => {
        await Promise.resolve();
        f.setPolicy({ mayResumeWorker: false });
        return false;
      });
    }
    await f.ensure();
    await f.ctx.agents.get(sessionId).whenIdle();
    const eligible = change === 'eligible';
    assert.ok(policy.mock.calls.filter(call => call.arguments[2] === input.requestId).length >= 2);
    assert.equal(f.host.journal.delivery(row.id).state, eligible ? 'acknowledged' : 'revoked');
    assert.equal(receipt().state, eligible ? 'accepted' : 'revoked');
    if (!eligible) assert.equal(send.mock.callCount(), 0);
    assert.equal(f.host.gated(sessionId), false);
    assert.equal(f.modelCalls.length, eligible ? 1 : 0);
  });
}

test('owner acceptance failure rolls back actual Core state and revokes the exact staged native input', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'reject-one', text: 'Must never reach a model', mode: 'queue' };
  await assert.rejects(f.transport.sessions.deliver(input, { accepted: () => { f.store.set('must-rollback', true); throw new Error('Owner transaction rejected'); } }), /Owner transaction rejected/);
  await f.ctx.agents.get(input.sessionId).whenIdle(); await f.host.pump();
  assert.equal(f.store.get('must-rollback'), undefined);
  assert.equal(f.host.journal.deliveries(input.sessionId)[0].state, 'revoked');
  assert.equal(f.host.gated(input.sessionId), false);
  assert.equal(f.modelCalls.length, 0);
  assert.equal(f.ctx.agents.get(input.sessionId).session.snapshotEvents().some(event => event.type === 'user/message'), false);
  await f.transport.sessions.deliver({ ...input, requestId: 'valid-next', text: 'Actual accepted next input' });
  await f.ctx.agents.get(input.sessionId).whenIdle();
  assert.equal(f.modelCalls.length, 1, 'a rejected admission cannot deadlock later authorized input');
});

test('assignment changes, ended tickets and obsolete organization generations deny actual tool bodies', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t); await f.ensure(); await f.assemble(undefined, new AbortController().signal);
  assert.equal((await f.execute('subagent')).isError, false);
  const before = f.toolCalls.length;
  f.setPolicy({ assignmentId: 'assignment-two' });
  assert.equal((await f.execute('subagent')).isError, true);
  f.setPolicy({ assignmentId: 'assignment-one' }); f.end();
  assert.equal((await f.execute('todo_write')).isError, true);
  f.obsolete(); assert.equal((await f.execute('subagent')).isError, true);
  assert.equal(f.toolCalls.length, before);
});

test('complete master composition and inherited Worker composition preserve their original distinct semantics', { skip: !available, timeout: 12000 }, async t => {
  const worker = await nativeFixture(t); await worker.ensure();
  const workerText = worker.promptModule.renderPrompt(await worker.assemble());
  assert.match(workerText, /Original full fixture policy/); assert.match(workerText, /Original inherited tool guidance/);
  const master = await nativeFixture(t, { role: 'orchestrator', inherited: [], local: [], allowedTools: [] }); await master.ensure();
  const masterText = master.promptModule.renderPrompt(await master.assemble());
  assert.match(masterText, /Original full fixture policy/); assert.doesNotMatch(masterText, /Original inherited tool guidance/);
  assert.equal(master.store.get('prompt-bound'), undefined, 'preview does not bind a runtime prompt revision');
  master.setPolicy({ promptRevision: 2, prompt: 'Changed complete original policy', tools: [{ name: 'new_original_tool', description: 'Current owner definition', parameters: {} }] });
  const current = await master.assemble(undefined, new AbortController().signal);
  assert.equal(current.sections.length, 1, 'complete master semantics apply to the asynchronously read current policy');
  assert.match(master.promptModule.renderPrompt(current), /Changed complete original policy/);
  assert.doesNotMatch(master.promptModule.renderPrompt(current), /Original full fixture policy/);
  assert.ok(current.tools.some(tool => tool.name === 'new_original_tool'), 'the same request receives fresh DSH tool schemas');
  assert.equal(master.store.get('prompt-bound'), 1);
  master.setPolicy({ promptRevision: 3, prompt: 'Preview only policy change' });
  assert.match(master.promptModule.renderPrompt(await master.assemble()), /Preview only policy change/);
  assert.equal(master.host.bindings.get(master.policy().sessionId).policy.promptRevision, 2, 'preview does not replace the active request snapshot');
  assert.equal(master.store.get('prompt-bound'), 1);
});

test('real DSH child Sessions inherit the exact Worker capability ceiling and persist organization ownership', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: ['todo_write', 'write'], local: ['subagent'], allowedTools: ['todo_write', 'subagent'] });
  await f.ensure(); const parent = f.ctx.agents.get(f.policy().sessionId);
  const handle = await f.ctx.agents.create({ sessionId: 'fixture-child', parentAgent: parent,
    meta: { parentSession: parent.id, origin: 'subagent', cwd: f.config.workspace },
    agentOptions: f.config.model, setup: scope => f.ctx.agentPresets.mount(scope, 'standard') });
  t.after(() => handle.dispose());
  const child = handle.agent, row = f.host.journal.session(child.id);
  assert.equal(row.parent, parent.id); assert.equal(row.role, 'worker');
  assert.equal((await f.execute('todo_write', {}, child)).isError, false);
  assert.equal((await f.execute('write', {}, child)).isError, true);
  f.setPolicy({ assignmentId: 'assignment-two' });
  assert.equal((await f.execute('todo_write', {}, child)).isError, true);
});

test('child event cursor and original Core side effects commit together, retry once and survive Store reopen', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] });
  let fail = true;
  f.transport.executor.listen(() => { f.store.set('domain-count', (f.store.get('domain-count') ?? 0) + 1); if (fail) throw new Error('Domain effect failed'); });
  const event = { kind: 'status', sessionId: 'synthetic-worker', status: 'idle', cancelled: false };
  assert.throws(() => f.transport.consume({ seq: 1, event }), /Domain effect failed/);
  assert.equal(f.store.get('domain-count'), undefined); assert.equal(f.store.get(f.transport.cursorKey), undefined);
  fail = false; f.transport.consume({ seq: 1, event }); f.transport.consume({ seq: 1, event });
  assert.equal(f.store.get('domain-count'), 1); assert.equal(f.store.get(f.transport.cursorKey), 1);
  assert.throws(() => f.transport.consume({ seq: 3, event }), /sequence has a gap/);
  // A separate real SQLite connection observes only committed domain/cursor state.
  const reopened = new f.coreModule.Store(f.store.db.location());
  try { assert.equal(reopened.get(f.transport.cursorKey), 1); assert.equal(reopened.get('domain-count'), 1); } finally { reopened.close(); }
});

test('management-only native host provides observations but cannot create a Session or invoke an executor', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { managementOnly: true });
  assert.equal((await f.transport.deployment.modelCatalog()).default.provider, 'fixture');
  await assert.rejects(f.transport.wire.call('ensure', { sessionId: 'illegal' }), /Management-only/);
  await assert.rejects(f.transport.executor.runPrepare('fixture', f.config.workspace, {}, new AbortController().signal), /Management-only/);
  await assert.rejects(f.transport.sessions.inspect('foreign-worker'), /does not belong/);
  assert.equal(f.ctx.agents.list().length, 0); assert.equal(f.modelCalls.length, 0); assert.equal(f.toolCalls.length, 0);
});

test('native capability maintenance reports an actual active turn and freezes admission without changing its policy snapshot', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const entered = Promise.withResolvers();
  f.setResponder(async function* (request) {
    entered.resolve();
    if (!request.signal.aborted) await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
    yield { type: 'finish', reason: { kind: 'aborted' } };
  });
  await f.transport.sessions.deliver({ sessionId: f.policy().sessionId, requestId: 'running-before-save', text: 'An existing authorized task', mode: 'queue' });
  await entered.promise;
  f.host.setCapabilityHold({ operationId: 'apply-native', frozen: false });
  const activity = await f.host.capabilityActivity();
  assert.equal(activity.busy, true); assert.ok(activity.work.some(item => item.sessionId === f.policy().sessionId && item.kind === 'native-session'));
  assert.equal(f.ctx.agents.get(f.policy().sessionId).status, 'running');
  f.host.setCapabilityHold({ operationId: 'apply-native', frozen: true });
  await assert.rejects(f.transport.sessions.deliver({ sessionId: f.policy().sessionId, requestId: 'blocked-new-input', text: 'Must remain unadmitted', mode: 'queue' }), /frozen/);
  await f.host.cancelCapabilityWork('apply-native', activity);
  assert.equal(f.ctx.agents.get(f.policy().sessionId).status, 'idle');
  assert.equal((await f.host.capabilityActivity()).busy, false);
  assert.equal(f.modelCalls.length, 1);
});

test('an acknowledged original injected notice remains durable idle context across native host restart', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const id = f.policy().sessionId, input = { sessionId: id, requestId: 'notice:prompts:1', text: '{"prompt_config_saved":1,"effect":"next-request"}', mode: { inject: 'Prompt configuration saved (revision 1)' } };
  await f.transport.sessions.deliver(input);
  const before = f.ctx.agents.get(id).inbox.nextStep;
  assert.equal(before.length, 1); assert.equal(before[0].id, f.coreModule.messageId(input.requestId));
  assert.equal(f.host.journal.deliveries(id).find(row => row.input.requestId === input.requestId).state, 'acknowledged');
  assert.equal((await f.host.capabilityActivity()).busy, false); assert.equal(f.modelCalls.length, 0);
  await f.restartNative(); await f.ensure();
  assert.equal(f.observed.findLast(event => event.kind === 'restored' && event.sessionId === id).passiveReviewInbox, undefined, 'a Worker is not the Router');
  assert.equal(f.observed.findLast(event => event.kind === 'restored' && event.sessionId === id).inboxClaimsEmpty, undefined);
  assert.deepEqual(f.ctx.agents.get(id).inbox.nextStep, before, 'organization reload keeps the original controller-owned inbox');
  assert.deepEqual((await persistedInbox(f, id))['next-step'], before, 'the complete notice remains pending in real JSONL persistence');
  assert.equal((await f.host.capabilityActivity()).busy, false); assert.equal(f.modelCalls.length, 0);
});

test('only acknowledged next-step context permits an idle Router review retry without consuming the notice', { skip: !available, timeout: 20000 }, async t => {
  const f = await nativeFixture(t, { role: 'orchestrator', inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const id = f.policy().sessionId, input = { sessionId: id, requestId: 'notice:config:9', text: 'Exact notice', mode: { inject: 'Configuration change' } };
  await f.transport.sessions.deliver(input);
  const restart = async expected => {
    const cursor = f.observed.length;
    await f.restartNative(); await f.ensure();
    const restored = f.observed.slice(cursor).findLast(event => event.kind === 'restored' && event.sessionId === id);
    assert.equal(restored.inboxEmpty, false);
    assert.equal(restored.inboxClaimsEmpty, true, 'only queued messages, including when next-turn work is waiting');
    assert.equal(restored.passiveReviewInbox, expected);
    assert.equal(f.modelCalls.length, 0);
    return f.ctx.agents.get(id);
  };
  const agent = await restart(true), notice = agent.inbox.nextStep[0];
  assert.deepEqual((await persistedInbox(f, id))['next-step'], [notice]);
  const { freezeMessage } = await f.load('@deepseek-ai/dsh-llm');
  agent.inbox.replace(notice.id, freezeMessage({ ...notice, content: [{ type: 'text', text: 'Changed' }] }));
  await restart(undefined);
  agent.inbox.remove(notice.id); agent.inbox.append('next-turn', notice);
  await restart(undefined);
  agent.inbox.remove(notice.id); agent.inbox.append('next-step', notice);
  const extra = freezeMessage({ ...notice, id: f.coreModule.messageId('notice:unacknowledged') });
  agent.inbox.append('next-step', extra);
  await restart(undefined);
  assert.deepEqual(agent.inbox.nextStep, [notice, extra]);
});

test('notice attribution alone never hides executable, modified or unacknowledged native inputs', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const { freezeMessage } = await f.load('@deepseek-ai/dsh-llm'), agent = f.ctx.agents.get(f.policy().sessionId);
  const input = { sessionId: agent.id, requestId: 'verified-context', text: 'Original exact context', mode: { inject: 'Context notice' } };
  await f.transport.sessions.deliver(input); const notice = agent.inbox.nextStep[0];
  agent.inbox.remove(notice.id); agent.inbox.append('next-turn', notice);
  let activity = await f.host.capabilityActivity();
  assert.ok(activity.work.some(item => item.kind === 'native-input' && item.messageId === notice.id), 'a queued turn remains executable even with an acknowledged notice marker');
  agent.inbox.remove(notice.id); agent.inbox.append('next-step', freezeMessage({ ...notice, content: [{ type: 'text', text: 'Unconfirmed replacement content' }] }));
  activity = await f.host.capabilityActivity();
  assert.ok(activity.work.some(item => item.messageId === notice.id), 'changed content cannot borrow an old acknowledgement');
  agent.inbox.remove(notice.id); agent.inbox.append('next-step', notice);
  const unacknowledged = { ...input, requestId: 'unacknowledged-context', text: 'Not yet acknowledged' };
  await f.transport.wire.call('deliver', { id: 'unacknowledged-context', input: unacknowledged });
  activity = await f.host.capabilityActivity();
  assert.ok(activity.work.some(item => item.messageId === f.coreModule.messageId(unacknowledged.requestId)));
  assert.ok(activity.work.some(item => item.kind === 'native-admission' && item.id === 'native-delivery:unacknowledged-context'));
  assert.equal(f.modelCalls.length, 0);
});

test('adopted original notices stay passive and intact without a native receipt, while newer inbox inputs still block', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { role: 'orchestrator', inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const id = f.policy().sessionId, agent = f.ctx.agents.get(id), delivery = new f.coreModule.AgentDelivery(f.ctx);
  await delivery.send(agent, 'notice:historical-ticket:ended', '{"ticket_ended":"old-task"}', { inject: 'Ticket old-task ended (stopped)' }, new AbortController().signal);
  const before = structuredClone(agent.inbox.nextStep), inserted = agent.session.snapshotEvents().findLast(event => event.type === 'agent/inbox/spliced');
  const adoption = { completedAt: new Date(inserted.time + 1).toISOString(), sessions: [{ sessionId: id, role: 'orchestrator', cwd: f.config.workspace }] };
  assert.equal(f.host.journal.deliveries(id).length, 0);
  assert.equal((await f.host.capabilityActivity()).busy, true, 'unadopted attribution alone is not trusted');
  await f.restartNative(adoption); await f.ensure();
  assert.equal((await f.host.capabilityActivity()).busy, false);
  assert.deepEqual((await persistedInbox(f, id))['next-step'], before, 'legacy notice remains intact in persistence');
  assert.equal(f.modelCalls.length, 0);
  await f.restartNative(adoption); await f.ensure();
  assert.equal((await f.host.capabilityActivity()).busy, false, 'the same historical proof survives another restart');
  await new Promise(resolve => setTimeout(resolve, 5));
  agent.inbox.remove(before[0].id); agent.inbox.append('next-turn', before[0]);
  assert.ok((await f.host.capabilityActivity()).work.some(item => item.messageId === before[0].id), 'queued turns remain executable');
  agent.inbox.remove(before[0].id); agent.inbox.append('next-step', before[0]);
  assert.ok((await f.host.capabilityActivity()).work.some(item => item.messageId === before[0].id), 'a later identical insertion cannot borrow old evidence');
  const { freezeMessage } = await f.load('@deepseek-ai/dsh-llm');
  agent.inbox.remove(before[0].id); agent.inbox.append('next-step', freezeMessage({ ...before[0], content: [{ type: 'text', text: 'Changed input' }] }));
  assert.ok((await f.host.capabilityActivity()).work.some(item => item.messageId === before[0].id), 'changed input remains blocked');
});

test('adopted notice evidence never bypasses a native admission awaiting acknowledgement', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { role: 'orchestrator', inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const id = f.policy().sessionId, input = { sessionId: id, requestId: 'notice:pending-admission', text: 'Unacknowledged context', mode: { inject: 'Pending' } };
  await f.transport.wire.call('deliver', { id: 'pending-before-adoption', input });
  const event = f.ctx.agents.get(id).session.snapshotEvents().findLast(event => event.type === 'agent/inbox/spliced');
  const adoption = { completedAt: new Date(event.time + 1).toISOString(), sessions: [{ sessionId: id, role: 'orchestrator', cwd: f.config.workspace }] };
  await f.restartNative(adoption); await f.ensure();
  assert.ok((await f.host.capabilityActivity()).work.some(item => item.messageId === f.coreModule.messageId(input.requestId)));
  assert.equal(f.modelCalls.length, 0);
});

test('native force stops only exact confirmed executable inbox messages and preserves passive context and new input', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const { freezeMessage } = await f.load('@deepseek-ai/dsh-llm'), agent = f.ctx.agents.get(f.policy().sessionId);
  await f.transport.sessions.deliver({ sessionId: agent.id, requestId: 'retained-notice', text: 'Read this configuration context on a later request', mode: { inject: 'Saved configuration' } });
  const notice = agent.inbox.nextStep[0], message = freezeMessage({ id: 'confirmed-work', role: 'user', content: [{ type: 'text', text: 'Pending user work' }], source: { kind: 'user' } });
  agent.inbox.append('next-turn', message);
  f.host.setCapabilityHold({ operationId: 'exact-input-stop', frozen: true });
  const confirmed = await f.host.capabilityActivity();
  assert.equal(confirmed.work.filter(item => item.kind === 'native-input').length, 1);
  const late = freezeMessage({ ...message, id: 'unconfirmed-late-input' });
  const runningJobs = f.host.executor.runningJobs;
  let inserted = false;
  f.host.executor.runningJobs = async (...args) => { if (!inserted) { inserted = true; agent.inbox.append('next-turn', late); } return runningJobs(...args); };
  await assert.rejects(f.host.cancelCapabilityWork('exact-input-stop', confirmed), error => error.status === 409);
  f.host.executor.runningJobs = runningJobs;
  assert.deepEqual(agent.inbox.nextTurn.map(item => item.id), [message.id, late.id], 'new input arriving during activity observation is never removed');
  agent.inbox.remove(late.id);
  agent.inbox.replace(message.id, freezeMessage({ ...message, content: [{ type: 'text', text: 'Different work under the same message ID' }] }));
  await assert.rejects(f.host.cancelCapabilityWork('exact-input-stop', confirmed), error => error.status === 409);
  assert.equal(agent.inbox.nextTurn.length, 1); agent.inbox.replace(message.id, message);
  assert.equal((await f.host.cancelCapabilityWork('exact-input-stop', confirmed)).busy, false);
  assert.deepEqual(agent.inbox.nextTurn, []); assert.deepEqual(agent.inbox.nextStep, [notice]);
  assert.equal(f.modelCalls.length, 0);
  f.host.setCapabilityHold(undefined); await f.restartNative(); await f.ensure();
  const restored = f.ctx.agents.get(agent.id);
  assert.equal(f.observed.findLast(event => event.kind === 'restored' && event.sessionId === agent.id).inboxEmpty, false);
  assert.deepEqual(restored.inbox.nextTurn, []); assert.deepEqual(restored.inbox.nextStep, [notice], 'organization reload preserves the controller-owned passive context');
  const durable = await persistedInbox(f, agent.id);
  assert.deepEqual(durable['next-turn'], []); assert.deepEqual(durable['next-step'], [notice], 'real JSONL persistence records the exact cancellation and retains the untouched notice');
  assert.equal(f.modelCalls.length, 0);
});

test('force settles accepted and unaccepted native admission receipts through the exact frozen owner', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const checksum = value => createHash('sha256').update(JSON.stringify(value)).digest('hex'), rows = [];
  for (const accepted of [false, true]) {
    const input = { sessionId: f.policy().sessionId, requestId: `receipt-window-${accepted}`, text: `Pending original input ${accepted}`, mode: { inject: 'Pending notice' } };
    const id = checksum([input.sessionId, input.requestId]), row = await f.transport.wire.call('deliver', { id, input });
    if (accepted) f.store.atomic(() => f.store.set(`native-transport:delivery:${id}`, { id, hash: row.hash, state: 'accepted' }));
    rows.push({ id, input, accepted, hash: row.hash });
  }
  f.host.setCapabilityHold({ operationId: 'receipt-stop', frozen: true });
  await assert.rejects(f.host.owner('stopDelivery', { operationId: 'different-owner', id: rows[0].id, hash: rows[0].hash }), /frozen maintenance owner/);
  await assert.rejects(f.host.owner('stopDelivery', { operationId: 'receipt-stop', id: rows[1].id, hash: 'different-checksum' }), /receipt conflict/);
  const confirmed = await f.host.capabilityActivity();
  assert.equal(confirmed.work.filter(item => item.kind === 'native-admission').length, 2);
  assert.equal((await f.host.cancelCapabilityWork('receipt-stop', confirmed)).busy, false);
  for (const row of rows) {
    const receipt = f.store.get(`native-transport:delivery:${row.id}`);
    assert.equal(receipt.state, 'cancelled'); assert.equal(receipt.accepted, row.accepted); assert.equal(receipt.operationId, 'receipt-stop');
    assert.equal(f.host.journal.delivery(row.id).state, 'revoked'); assert.deepEqual(f.host.journal.delivery(row.id).capabilityStop, receipt);
    assert.deepEqual(await f.transport.wire.call('commitDelivery', { id: row.id, hash: row.hash }), { accepted: true, cancelled: true });
    await f.transport.sessions.deliver(row.input, { authorize: () => { throw new Error('A cancelled input cannot be authorized again'); }, accepted: () => { throw new Error('A cancelled input cannot be accepted again'); } });
  }
  assert.deepEqual(f.ctx.agents.get(f.policy().sessionId).inbox.nextStep, []); assert.equal(f.modelCalls.length, 0);
  await f.restartNative(); await f.ensure();
  for (const row of rows) await f.transport.sessions.deliver(row.input);
  assert.equal((await f.host.capabilityActivity()).busy, false); assert.equal(f.modelCalls.length, 0);
});

test('force settles an accepted commit paused at inbox observation without restoring its cancelled input', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'commit-observation-race', text: 'Accepted before force', mode: { inject: 'Notice' } };
  const id = createHash('sha256').update(JSON.stringify([input.sessionId, input.requestId])).digest('hex');
  const row = await f.transport.wire.call('deliver', { id, input });
  f.store.atomic(() => f.store.set(`native-transport:delivery:${id}`, { id, hash: row.hash, state: 'accepted' }));
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), original = f.host.delivery.holds;
  f.host.delivery.holds = async () => { entered.resolve(); await release.promise; return false; };
  t.after(() => { release.resolve(); f.host.delivery.holds = original; });
  const committing = f.transport.wire.call('commitDelivery', { id, hash: row.hash }); await entered.promise;
  f.host.setCapabilityHold({ operationId: 'commit-observation-stop', frozen: true });
  const confirmed = await f.host.capabilityActivity();
  assert.equal((await f.host.cancelCapabilityWork('commit-observation-stop', confirmed)).busy, false);
  release.resolve(); assert.deepEqual(await committing, { accepted: true, cancelled: true });
  assert.equal(f.host.journal.delivery(id).state, 'revoked'); assert.deepEqual(f.ctx.agents.get(input.sessionId).inbox.nextStep, []); assert.equal(f.modelCalls.length, 0);
});

test('native stage rechecks freeze after its asynchronous policy lookup before creating an admission', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), original = f.host.policy;
  let first = true;
  f.host.policy = async function (...args) { const value = await original.apply(this, args); if (first) { first = false; entered.resolve(); await release.promise; } return value; };
  t.after(() => { release.resolve(); f.host.policy = original; });
  const input = { sessionId: f.policy().sessionId, requestId: 'stage-policy-race', text: 'Must not enter after freeze', mode: { inject: 'Notice' } };
  const delivering = f.transport.sessions.deliver(input); const rejected = assert.rejects(delivering, /frozen/); await entered.promise;
  f.host.setCapabilityHold({ operationId: 'stage-policy-stop', frozen: true }); release.resolve(); await rejected;
  assert.equal(f.host.journal.deliveries(input.sessionId).length, 0); assert.deepEqual(f.ctx.agents.get(input.sessionId).inbox.nextStep, []); assert.equal(f.modelCalls.length, 0);
});

test('native stage paused at durable history cannot enqueue after its confirmed admission is cancelled', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), original = f.host.delivery.history;
  f.host.delivery.history = async function (...args) { const value = await original.apply(this, args); entered.resolve(); await release.promise; return value; };
  t.after(() => { release.resolve(); f.host.delivery.history = original; });
  const input = { sessionId: f.policy().sessionId, requestId: 'stage-history-race', text: 'Must not enqueue after stop', mode: { inject: 'Notice' } };
  let accepted = 0;
  const delivering = f.transport.sessions.deliver(input, { accepted: () => { accepted++; } }); await entered.promise;
  f.host.setCapabilityHold({ operationId: 'stage-history-stop', frozen: true });
  const confirmed = await f.host.capabilityActivity(); assert.ok(confirmed.work.some(item => item.kind === 'native-admission'));
  assert.equal((await f.host.cancelCapabilityWork('stage-history-stop', confirmed)).busy, false);
  release.resolve(); await delivering;
  assert.equal(accepted, 0); assert.equal(f.host.journal.deliveries(input.sessionId)[0].state, 'revoked');
  assert.deepEqual(f.ctx.agents.get(input.sessionId).inbox.nextStep, []); assert.equal(f.modelCalls.length, 0);
});

test('a late native stage response cannot overwrite cancellation or accept a producer after the receipt tombstone', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), original = f.host.delivery.send;
  f.host.delivery.send = async function (...args) { await original.apply(this, args); entered.resolve(); await release.promise; };
  t.after(() => { release.resolve(); f.host.delivery.send = original; });
  const input = { sessionId: f.policy().sessionId, requestId: 'late-stage-response', text: 'Enqueued before force; receipt not yet accepted', mode: { inject: 'Notice' } };
  let accepted = 0;
  const delivering = f.transport.sessions.deliver(input, { accepted: () => { accepted++; } }); await entered.promise;
  assert.equal(f.ctx.agents.get(input.sessionId).inbox.nextStep.length, 1);
  f.host.setCapabilityHold({ operationId: 'late-stage-stop', frozen: true }); const confirmed = await f.host.capabilityActivity();
  assert.equal((await f.host.cancelCapabilityWork('late-stage-stop', confirmed)).busy, false);
  release.resolve(); await delivering;
  const row = f.host.journal.deliveries(input.sessionId)[0], receipt = f.store.get(`native-transport:delivery:${row.id}`);
  assert.equal(row.state, 'revoked'); assert.equal(receipt.state, 'cancelled'); assert.equal(receipt.accepted, false); assert.equal(accepted, 0);
  assert.deepEqual(f.ctx.agents.get(input.sessionId).inbox.nextStep, []); assert.equal(f.modelCalls.length, 0);
});

test('recovery paused inside original AgentDelivery cannot re-enqueue an input cancelled during its history await', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'recovery-history-race', text: 'Accepted recovery input', mode: { inject: 'Notice' } };
  const id = createHash('sha256').update(JSON.stringify([input.sessionId, input.requestId])).digest('hex'), row = await f.transport.wire.call('deliver', { id, input });
  f.store.atomic(() => f.store.set(`native-transport:delivery:${id}`, { id, hash: row.hash, state: 'accepted' }));
  f.ctx.agents.get(input.sessionId).inbox.remove(f.coreModule.messageId(input.requestId));
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), originalHistory = f.host.delivery.history, originalHolds = f.host.delivery.holds;
  f.host.delivery.holds = async () => false;
  f.host.delivery.history = async function (...args) { const value = await originalHistory.apply(this, args); value.ids.delete(f.coreModule.messageId(input.requestId)); entered.resolve(); await release.promise; return value; };
  t.after(() => { release.resolve(); f.host.delivery.history = originalHistory; f.host.delivery.holds = originalHolds; });
  const committing = f.transport.wire.call('commitDelivery', { id, hash: row.hash }), rejected = assert.rejects(committing, /frozen|revoked/); await entered.promise;
  f.host.setCapabilityHold({ operationId: 'recovery-history-stop', frozen: true }); const confirmed = await f.host.capabilityActivity();
  assert.equal((await f.host.cancelCapabilityWork('recovery-history-stop', confirmed)).busy, false);
  release.resolve(); await rejected; await f.transport.sessions.deliver(input);
  assert.equal(f.host.journal.delivery(id).state, 'revoked'); assert.deepEqual(f.ctx.agents.get(input.sessionId).inbox.nextStep, []); assert.equal(f.modelCalls.length, 0);
});

test('native stop authorization rejects asynchronous hooks before writing any receipt', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'async-stop-hook', text: 'Unaccepted input', mode: { inject: 'Notice' } };
  const id = createHash('sha256').update(JSON.stringify([input.sessionId, input.requestId])).digest('hex'), row = await f.transport.wire.call('deliver', { id, input });
  f.host.setCapabilityHold({ operationId: 'async-hook-stop', frozen: true });
  const authorize = f.transport.callbacks.authorizeCapabilityStop;
  try {
    for (const hook of [async () => {}, async () => { throw new Error('Asynchronous denial'); }]) {
      f.transport.callbacks.authorizeCapabilityStop = hook;
      await assert.rejects(f.host.owner('stopDelivery', { operationId: 'async-hook-stop', id, hash: row.hash }), /must be synchronous/);
      assert.equal(f.store.get(`native-transport:delivery:${id}`), undefined);
      assert.equal(f.host.journal.delivery(id).state, 'awaiting-owner'); assert.equal(f.ctx.agents.get(input.sessionId).inbox.nextStep.length, 1);
    }
  } finally { f.transport.callbacks.authorizeCapabilityStop = authorize; }
  assert.equal(f.modelCalls.length, 0);
});

test('ordinary revocation atomically prevents a real pending producer from accepting during its flush', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'revoke-wins-acceptance-race', text: 'Original pending producer', mode: { inject: 'Notice' } };
  const id = createHash('sha256').update(JSON.stringify([input.sessionId, input.requestId])).digest('hex');
  const stageEntered = Promise.withResolvers(), stageRelease = Promise.withResolvers(), flushEntered = Promise.withResolvers(), flushRelease = Promise.withResolvers();
  const send = f.host.delivery.send, flush = f.ctx.sessionPersistence.flush; let blockFlush = false, accepted = 0;
  f.host.delivery.send = async function (...args) { await send.apply(this, args); stageEntered.resolve(); await stageRelease.promise; };
  f.ctx.sessionPersistence.flush = async function (...args) { const value = await flush.apply(this, args); if (blockFlush) { blockFlush = false; flushEntered.resolve(); await flushRelease.promise; } return value; };
  try {
    const producing = f.transport.sessions.deliver(input, { accepted: () => { accepted++; } }), rejected = assert.rejects(producing, /acceptance conflict|revoked/);
    await stageEntered.promise; const row = f.host.journal.delivery(id); blockFlush = true;
    const revoking = f.host.revokeDelivery({ id, hash: row.hash }); await flushEntered.promise;
    assert.equal(f.store.get(`native-transport:delivery:${id}`).state, 'revoked');
    stageRelease.resolve(); await rejected; flushRelease.resolve(); assert.deepEqual(await revoking, { revoked: true });
    assert.equal(accepted, 0); assert.equal(f.host.journal.delivery(id).state, 'revoked');
    assert.equal(f.store.get(`native-transport:delivery:${id}`).state, 'revoked'); assert.deepEqual(f.ctx.agents.get(input.sessionId).inbox.nextStep, []);
    assert.equal(f.modelCalls.length, 0);
  } finally { stageRelease.resolve(); flushRelease.resolve(); f.host.delivery.send = send; f.ctx.sessionPersistence.flush = flush; }
});

test('a real producer accepted before the revocation transaction keeps its receipt and original input', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'acceptance-wins-revoke-race', text: 'Accepted original input', mode: { inject: 'Notice' } };
  const id = createHash('sha256').update(JSON.stringify([input.sessionId, input.requestId])).digest('hex');
  const stageEntered = Promise.withResolvers(), stageRelease = Promise.withResolvers(), policyEntered = Promise.withResolvers(), policyRelease = Promise.withResolvers();
  const send = f.host.delivery.send, policy = f.transport.callbacks.policy; let blockPolicy = false, accepted = 0;
  f.host.delivery.send = async function (...args) { await send.apply(this, args); stageEntered.resolve(); await stageRelease.promise; };
  f.transport.callbacks.policy = async function (...args) { const value = await policy.apply(this, args); if (blockPolicy) { blockPolicy = false; policyEntered.resolve(); await policyRelease.promise; } return value; };
  try {
    const producing = f.transport.sessions.deliver(input, { accepted: () => { accepted++; } }); await stageEntered.promise;
    const row = f.host.journal.delivery(id); blockPolicy = true;
    const revoked = assert.rejects(f.host.revokeDelivery({ id, hash: row.hash }), /already has an owner receipt/); await policyEntered.promise;
    stageRelease.resolve(); await producing; policyRelease.resolve(); await revoked;
    assert.equal(accepted, 1); assert.equal(f.store.get(`native-transport:delivery:${id}`).state, 'accepted'); assert.equal(f.host.journal.delivery(id).state, 'acknowledged');
    assert.equal(f.ctx.agents.get(input.sessionId).inbox.nextStep[0].id, f.coreModule.messageId(input.requestId)); assert.equal(f.modelCalls.length, 0);
  } finally { stageRelease.resolve(); policyRelease.resolve(); f.host.delivery.send = send; f.transport.callbacks.policy = policy; }
});

test('force settles only the originally confirmed admission after ordinary revocation and preserves unrelated history', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const stage = async name => {
    const input = { sessionId: f.policy().sessionId, requestId: name, text: `Original ${name}`, mode: { inject: 'Notice' } };
    const id = createHash('sha256').update(JSON.stringify([input.sessionId, input.requestId])).digest('hex');
    return { input, ...(await f.transport.wire.call('deliver', { id, input })) };
  };
  const history = await stage('unconfirmed-revoked-history'); await f.host.revokeDelivery({ id: history.id, hash: history.hash });
  const row = await stage('confirmed-before-ordinary-revoke'), confirmed = await f.host.capabilityActivity();
  await f.host.revokeDelivery({ id: row.id, hash: row.hash }); assert.equal((await f.host.capabilityActivity()).busy, false);
  f.host.setCapabilityHold({ operationId: 'confirmed-revoke-stop', frozen: true });
  assert.equal((await f.host.cancelCapabilityWork('confirmed-revoke-stop', confirmed)).busy, false);
  const receipt = f.store.get(`native-transport:delivery:${row.id}`);
  assert.equal(receipt.state, 'cancelled'); assert.equal(receipt.operationId, 'confirmed-revoke-stop'); assert.equal(receipt.accepted, false);
  await f.transport.sessions.deliver(row.input, { accepted: () => { throw new Error('A cancelled original producer cannot be accepted'); } });
  assert.equal(f.store.get(`native-transport:delivery:${history.id}`).state, 'revoked'); assert.equal(f.host.journal.delivery(history.id).capabilityStop, undefined);
  assert.deepEqual(f.ctx.agents.get(row.input.sessionId).inbox.nextStep, []); assert.equal(f.modelCalls.length, 0);
});

test('a stage interrupted by freeze stays recoverable and the original producer succeeds after thaw', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'freeze-thaw-original-stage', text: 'The original durable input must remain recoverable', mode: { inject: 'Notice' } };
  const id = createHash('sha256').update(JSON.stringify([input.sessionId, input.requestId])).digest('hex');
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), history = f.host.delivery.history; let accepted = 0;
  f.host.delivery.history = async function (...args) { const value = await history.apply(this, args); entered.resolve(); await release.promise; return value; };
  try {
    const producing = f.transport.sessions.deliver(input, { accepted: () => { accepted++; } }), rejected = assert.rejects(producing, /frozen/); await entered.promise;
    f.host.setCapabilityHold({ operationId: 'stale-confirmation-thaw', frozen: true }); release.resolve(); await rejected;
    assert.equal(f.store.get(`native-transport:delivery:${id}`), undefined); assert.equal(f.host.journal.delivery(id).state, 'staged'); assert.equal(accepted, 0);
    assert.equal((await f.host.capabilityActivity()).busy, true, 'the original unaccepted admission is retained rather than hidden');
    f.host.delivery.history = history; f.host.setCapabilityHold({ operationId: 'stale-confirmation-thaw', frozen: false });
    await f.transport.sessions.deliver(input, { accepted: () => { accepted++; } });
    assert.equal(accepted, 1); assert.equal(f.store.get(`native-transport:delivery:${id}`).state, 'accepted'); assert.equal(f.host.journal.delivery(id).state, 'acknowledged');
    assert.equal(f.ctx.agents.get(input.sessionId).inbox.nextStep[0].content[0].text, input.text); assert.equal((await f.host.capabilityActivity()).busy, false); assert.equal(f.modelCalls.length, 0);
  } finally { release.resolve(); f.host.delivery.history = history; }
});

test('revocation crossing freeze in its owner policy await preserves the original admission for thaw', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'owner-revoke-freeze-race', text: 'Retain the original owner input', mode: { inject: 'Notice' } };
  const id = createHash('sha256').update(JSON.stringify([input.sessionId, input.requestId])).digest('hex'), row = await f.transport.wire.call('deliver', { id, input });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), policy = f.transport.callbacks.policy; let first = true;
  f.transport.callbacks.policy = async function (...args) { const value = await policy.apply(this, args); if (first) { first = false; entered.resolve(); await release.promise; } return value; };
  try {
    const revoked = assert.rejects(f.host.revokeDelivery({ id, hash: row.hash }), /frozen/); await entered.promise;
    f.host.setCapabilityHold({ operationId: 'owner-policy-thaw', frozen: true }); release.resolve(); await revoked;
    assert.equal(f.store.get(`native-transport:delivery:${id}`), undefined); assert.equal(f.host.journal.delivery(id).state, 'awaiting-owner'); assert.equal(f.ctx.agents.get(input.sessionId).inbox.nextStep.length, 1);
    f.host.setCapabilityHold({ operationId: 'owner-policy-thaw', frozen: false }); let accepted = 0;
    await f.transport.sessions.deliver(input, { accepted: () => { accepted++; } });
    assert.equal(accepted, 1); assert.equal(f.store.get(`native-transport:delivery:${id}`).state, 'accepted'); assert.equal(f.host.journal.delivery(id).state, 'acknowledged');
    assert.equal(f.ctx.agents.get(input.sessionId).inbox.nextStep[0].id, f.coreModule.messageId(input.requestId)); assert.equal(f.modelCalls.length, 0);
  } finally { release.resolve(); f.transport.callbacks.policy = policy; }
});

test('accepted delivery crossing a native host restart recovers the exact input once from durable owner and Session evidence', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'restart-one', text: 'Exact accepted input\r\n', mode: 'queue' };
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex'), id = hash([input.sessionId, input.requestId]);
  const row = await f.transport.wire.call('deliver', { id, input });
  f.store.atomic(() => {
    f.store.set('accepted-before-restart', true);
    f.store.set(`native-transport:delivery:${id}`, { id, hash: row.hash, state: 'accepted' });
  });
  assert.equal(f.modelCalls.length, 0);
  await f.restartNative(); await f.ensure();
  await f.transport.sessions.deliver(input);
  await f.ctx.agents.get(input.sessionId).whenIdle(); await f.host.pump();
  assert.equal(f.modelCalls.length, 1); assert.equal(f.store.get('accepted-before-restart'), true);
  assert.equal(f.host.journal.delivery(id).state, 'acknowledged');
  assert.equal(f.ctx.agents.get(input.sessionId).session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.id === f.coreModule.messageId(input.requestId)).length, 1);
  await f.transport.sessions.deliver(input); assert.equal(f.modelCalls.length, 1);
});

test('a retried assignment revokes an older staged input before it can hold the new assignment request', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  const input = { sessionId: f.policy().sessionId, requestId: 'old-assignment', text: 'Obsolete input', mode: 'queue' };
  const id = 'old-admission', row = await f.transport.wire.call('deliver', { id, input });
  await f.restartNative(); f.setPolicy({ assignmentId: 'assignment-two' }); await f.ensure();
  assert.equal(f.host.journal.delivery(id).state, 'revoked');
  await f.transport.sessions.deliver({ ...input, requestId: 'new-assignment', text: 'New exact input' });
  await f.ctx.agents.get(input.sessionId).whenIdle();
  assert.equal(f.modelCalls.length, 1); assert.equal(row.authority.assignmentId, 'assignment-one');
  assert.equal(f.ctx.agents.get(input.sessionId).session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === f.coreModule.messageId(input.requestId)), false);
});

test('a verified child opened before its Worker after host restart is guarded without assuming Agent list order', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: ['todo_write', 'write'], local: [], allowedTools: ['todo_write'] }); await f.ensure();
  const parent = f.ctx.agents.get(f.policy().sessionId);
  const child = await f.ctx.agents.create({ sessionId: 'persistent-child-first', parentAgent: parent,
    meta: { parentSession: parent.id, origin: 'subagent', cwd: f.config.workspace }, agentOptions: f.config.model,
    setup: scope => f.ctx.agentPresets.mount(scope, 'standard') });
  f.beforeClose(() => child.dispose());
  await f.restartNative();
  // The ordinary Session controller owns its handle, independently of the
  // stopped organization. Close just the parent to reproduce child-first UI.
  await f.closeControllerSession(parent.id);
  assert.equal(f.ctx.agents.get(parent.id), undefined, 'actual parent has not been reopened');
  await f.transport.attached();
  assert.equal(f.host.bindings.has(child.agent.id), true);
  assert.equal((await f.execute('todo_write', {}, child.agent)).isError, false);
  assert.equal((await f.execute('write', {}, child.agent)).isError, true);
  f.setPolicy({ assignmentId: 'assignment-two' });
  assert.equal((await f.execute('todo_write', {}, child.agent)).isError, true);
});

test('new native Sessions use the original controller and workspace account without changing their identity or cwd', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] });
  const originalId = f.policy().sessionId, originalCwd = f.policy().cwd;
  await f.ensure();
  const workspace = f.workspaceAccounts.get(originalCwd), agent = f.ctx.agents.get(originalId);
  assert.ok(workspace.sessionIds.includes(originalId));
  assert.equal(agent.id, originalId); assert.equal(agent.session.header.cwd, originalCwd);
  assert.ok(f.observed.some(event => event.kind === 'restored' && event.sessionId === originalId));
  assert.equal(f.observed.findLast(event => event.kind === 'restored' && event.sessionId === originalId).inboxEmpty, true);
  assert.ok(f.store.get(f.transport.cursorKey) >= f.host.bindings.get(originalId).restoredSeq, 'ensure returns only after the actual owner acknowledged restoration');
  assert.deepEqual(f.controllerCalls.find(call => call.type === 'create'), { type: 'create', sessionId: originalId,
    workspaceId: workspace.id, agentPreset: WORKER_PRESET });
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'model/selection').length, 1);
});

test('a verified already-live blank Session is initialized and attached while later manual model choices are preserved', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] });
  const { sessionId, role, cwd } = f.policy();
  f.host.journal.bind({ id: sessionId, role, cwd: realpathSync.native(cwd) });
  const handle = await f.ctx.agents.create({ sessionId, meta: { cwd, agentPreset: WORKER_PRESET },
    agentOptions: f.config.model, setup: scope => f.ctx.agentPresets.mount(scope, WORKER_PRESET) });
  f.beforeClose(() => handle.dispose());
  assert.equal(handle.agent.session.snapshotEvents().some(event => event.type === 'model/selection'), false);
  await f.ensure();
  assert.ok(f.workspaceAccounts.get(cwd).sessionIds.includes(sessionId));
  assert.equal(handle.agent.session.snapshotEvents().filter(event => event.type === 'model/selection').length, 1);
  handle.agent.session.append('model/selection', { provider: 'fixture', model: 'manual-model' });
  const before = handle.agent.session.snapshotEvents().filter(event => event.type === 'model/selection');
  await f.ensure(); await f.restartNative(); await f.ensure();
  assert.deepEqual(handle.agent.session.snapshotEvents().filter(event => event.type === 'model/selection'), before);
  assert.equal(f.ctx.agents.get(sessionId), handle.agent); assert.equal(handle.agent.session.header.cwd, cwd);
  assert.equal(f.controllerCalls.some(call => call.type === 'create'), false);
  assert.equal(f.controllerCalls.filter(call => call.type === 'rename').length, 3, 'ensure finalization also runs for existing bindings');
});

test('an existing request header prevents role defaults from replacing the durable Session model', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }); await f.ensure();
  await f.transport.sessions.deliver({ sessionId: f.policy().sessionId, requestId: 'model-header', text: 'Persist the actual request model', mode: 'queue' });
  const agent = f.ctx.agents.get(f.policy().sessionId); await agent.whenIdle();
  const header = agent.session.requestHeader(); assert.ok(header);
  const selections = agent.session.snapshotEvents().filter(event => event.type === 'model/selection');
  await f.transport.sessions.ensure({ sessionId: agent.id, cwd: f.policy().cwd, role: 'worker', title: 'Same Session', model: { provider: 'fixture', model: 'new-role-default' } });
  assert.deepEqual(agent.session.requestHeader(), header);
  assert.deepEqual(agent.session.snapshotEvents().filter(event => event.type === 'model/selection'), selections);
});

test('orchestrator Sessions sync their model when ensure provides an updated eval.model over stale request history', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { role: 'orchestrator', inherited: [], local: [], allowedTools: [] });
  await f.ensure();
  await f.transport.sessions.deliver({ sessionId: f.policy().sessionId, requestId: 'seed-initial-header', text: 'Persist initial orchestrator header', mode: 'queue' });
  const agent = f.ctx.agents.get(f.policy().sessionId);
  await agent.whenIdle();
  assert.equal(f.modelCalls.at(-1).model, 'fixture');
  const beforeCount = agent.session.snapshotEvents().filter(event => event.type === 'model/selection').length;
  await f.transport.sessions.ensure({ sessionId: agent.id, cwd: f.policy().cwd, role: 'orchestrator', title: 'Same Orchestrator', model: { provider: 'fixture', model: 'updated-eval' } });
  const selections = agent.session.snapshotEvents().filter(event => event.type === 'model/selection');
  assert.equal(selections.length, beforeCount + 1);
  assert.deepEqual(selections.at(-1).data, { provider: 'fixture', model: 'updated-eval' });

  // Repeated ensure with the same updated model is idempotent.
  await f.transport.sessions.ensure({ sessionId: agent.id, cwd: f.policy().cwd, role: 'orchestrator', title: 'Same Orchestrator', model: { provider: 'fixture', model: 'updated-eval' } });
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'model/selection').length, beforeCount + 1);

  await f.transport.sessions.deliver({ sessionId: agent.id, requestId: 'synced-eval-turn', text: 'Route with synced model', mode: 'queue' });
  await agent.whenIdle();
  assert.equal(f.modelCalls.at(-1).provider, 'fixture');
  assert.equal(f.modelCalls.at(-1).model, 'updated-eval');
});

test('closing and reopening the same owned Session releases its exact old binding and installs new guards', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t); await f.ensure();
  const id = f.policy().sessionId, old = f.ctx.agents.get(id);
  await f.closeControllerSession(id);
  assert.equal(f.host.bindings.has(id), false);
  await f.ensure(); const reopened = f.ctx.agents.get(id);
  assert.notEqual(reopened, old); assert.equal(f.host.bindings.get(id).agent, reopened);
  assert.equal((await f.execute('write')).isError, true);
  assert.equal((await f.execute('todo_write')).isError, false);
  assert.ok(f.workspaceAccounts.get(f.policy().cwd).sessionIds.includes(id));
});

test('the original role preset is restored before first use and unknown presets keep conservative no-wait guards', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { role: 'orchestrator', inherited: ['pwsh'], local: [], allowedTools: ['pwsh'] }); await f.ensure();
  const agent = f.ctx.agents.get(f.policy().sessionId);
  await f.ctx.agentPresets.select(agent, 'standard');
  assert.equal(f.ctx.agentPresets.presetForSession(agent.session), ROUTER_PRESET);
  assert.equal((await f.execute('pwsh', { command: 'Write-Output 1' })).isError, false);
  const originalPreset = f.ctx.agentPresets.presetForSession;
  f.ctx.agentPresets.presetForSession = () => { throw new Error('Preset projection unavailable'); };
  try { assert.equal((await f.execute('pwsh', { command: 'Write-Output 1' })).isError, true); }
  finally { f.ctx.agentPresets.presetForSession = originalPreset; }
});

test('native steps reuse only immutable presentation and resample skills, tools and permissions', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: ['todo_write'], local: [], allowedTools: ['todo_write'] });
  const bodies = new Map([['zeta', 'Last skill'], ['alpha', 'First skill']]);
  f.beforeClose(f.ctx.skills.registerProvider(() => ({ name: 'step-skills',
    list: async () => [...bodies.keys()].map(name => ({ name, description: name, source: 'project-dsh', provider: 'step-skills',
      invocation: { modelInvocable: true, userInvocable: true }, rank: 1, locator: name })),
    get: async candidate => ({ ...candidate, content: bodies.get(candidate.name) }),
  })));
  const tools = ['z_tool', 'a_tool'].map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }));
  f.setPolicy({ tools, selectedSkills: ['zeta', 'alpha'] });
  await f.ensure();
  const binding = f.host.bindings.get(f.policy().sessionId);
  const step = async () => {
    const assembly = await f.assemble(undefined, new AbortController().signal);
    const names = assembly.tools.map(tool => tool.name);
    assert.deepEqual(names, [...names].sort());
    return JSON.stringify([f.promptModule.renderPrompt(assembly), assembly.tools]);
  };
  const first = await step(), cached = binding.surface;
  assert.ok(first.indexOf('First skill') >= 0 && first.indexOf('First skill') < first.indexOf('Last skill'));
  assert.ok(Object.isFrozen(cached.tools[0].parameters.properties));
  assert.equal(cached.tools[0].execute, undefined);
  f.setPolicy({ tools: [...tools].reverse(), selectedSkills: ['alpha', 'zeta'] });
  assert.equal(await step(), first);
  assert.equal(binding.surface, cached);
  assert.equal((await f.execute('a_tool')).isError, false);
  assert.equal((await f.execute('todo_write')).isError, false);
  bodies.set('alpha', 'Revised text');
  assert.match(await step(), /Revised text/);
  assert.notEqual(binding.surface, cached);
  const changed = binding.surface;
  f.setPolicy({ promptRevision: 2, prompt: 'New policy' });
  assert.match(await step(), /New policy/);
  assert.notEqual(binding.surface, changed);
  f.setPolicy({ allowedTools: [], tools: tools.slice(0, 1), selectedSkills: ['zeta'] });
  assert.doesNotMatch(await step(), /a_tool|todo_write|Revised text/);
  assert.equal((await f.execute('a_tool')).isError, true);
  assert.equal((await f.execute('todo_write')).isError, true);
  assert.equal((await f.execute('z_tool')).isError, false);
  f.end();
  assert.equal((await f.execute('z_tool')).isError, true);
});

test('recreating the actual skills service rebinds the same complete prompt-version skills without a revision change', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] });
  f.setPolicy({ skills: [{ name: 'original-role-skill', description: 'Original complete runtime skill', content: 'Complete original skill body without edits' }] });
  await f.ensure();
  const skill = () => {
    const scope = f.host.bindings.get(f.policy().sessionId).skillScope;
    return scope.skills.get('original-role-skill', { cwd: f.policy().cwd, scope: f.scopeModule.scopeOf(scope) });
  };
  assert.equal((await skill()).content, 'Complete original skill body without edits');
  await f.restartSkills(); await f.assemble();
  assert.equal(f.host.bindings.get(f.policy().sessionId).policy.promptRevision, 1);
  assert.equal((await skill()).content, 'Complete original skill body without edits');
  f.setPolicy({ skills: [{ ...f.policy().skills[0], content: 'Revised at the same revision' }] });
  await f.assemble(undefined, new AbortController().signal);
  assert.equal((await skill()).content, 'Revised at the same revision');
});

test('selected skills use the original current discovery root and preserve full text after that root changes', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] }), changed = join(f.directory, 'changed-original-root'); mkdirSync(changed);
  const texts = new Map([[f.config.workspace, 'Original project skill body'], [changed, '完整原技能原文'.repeat(30000)]]), calls = [];
  const release = f.ctx.skills.registerProvider(() => ({ name: 'native-root-fixture',
    list: async ({ cwd }) => [{ name: 'root-skill', description: 'Actual root-dependent provider', source: 'project-dsh', provider: 'native-root-fixture',
      invocation: { modelInvocable: true, userInvocable: true }, rank: 1, locator: cwd }],
    get: async (candidate, { cwd }) => { calls.push(cwd); return { ...candidate, content: texts.get(cwd), resourceBase: { kind: 'directory', path: cwd } }; },
  }));
  f.beforeClose(release); f.setPolicy({ selectedSkills: ['root-skill'] }); await f.ensure();
  assert.match(f.promptModule.renderPrompt(await f.assemble()), /Original project skill body/);
  f.setPolicy({ skillDirectory: changed });
  const assembly = await f.assemble(undefined, new AbortController().signal), text = f.promptModule.renderPrompt(assembly);
  assert.ok(text.includes(texts.get(changed)), 'full skill text is retained without the former 120k legacy limit');
  assert.doesNotMatch(text, /Original project skill body/); assert.equal(calls.at(-1), changed);
});

test('native transport revives serialized agent/error payloads into Error instances with code and status', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t); await f.ensure();
  const sessionId = f.policy().sessionId, agent = f.ctx.agents.get(sessionId);
  let received;
  const unlisten = f.transport.executor.listen(event => {
    if (event.kind === 'error' && event.sessionId === sessionId) received = event;
  });
  t.after(unlisten);
  f.ctx.emit('agent/error', {
    agent,
    turn: 1,
    step: 1,
    error: Object.assign(new Error('Our servers are currently overloaded. Please try again later.'), {
      name: 'LlmError',
      code: 'PI_AI_ERROR',
      status: 503,
    }),
  });
  await f.host.pump();
  assert.ok(received);
  assert.equal(received.error instanceof Error, true);
  assert.equal(received.error.name, 'LlmError');
  assert.equal(received.error.message, 'Our servers are currently overloaded. Please try again later.');
  assert.equal(received.error.code, 'PI_AI_ERROR');
  assert.equal(received.error.status, 503);
  assert.equal(String(received.error), 'LlmError: Our servers are currently overloaded. Please try again later.');
});

test('an old Router inbox cannot reintroduce project instructions into the next native step', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { role: 'orchestrator', inherited: [], local: [], allowedTools: [] });
  await f.ensure();
  const { freezeMessage } = await f.load('@deepseek-ai/dsh-llm');
  const agent = f.ctx.agents.get(f.policy().sessionId);
  agent.inbox.append('next-step', freezeMessage({ id: 'stale-project', role: 'user',
    content: [{ type: 'text', text: 'OUTER_HOST_UPDATE' }], source: { kind: 'agent-instructions', form: 'instructions', changes: [] } }));
  await f.transport.sessions.deliver({ sessionId: agent.id, requestId: 'resume-router', text: 'ORIGINAL_CANDIDATE', mode: 'queue' });
  await agent.whenIdle();
  assert.equal(f.modelCalls.length, 1);
  const messages = JSON.stringify(f.modelCalls[0].messages);
  assert.match(messages, /ORIGINAL_CANDIDATE/);
  assert.doesNotMatch(messages, /OUTER_HOST_UPDATE/);
});

test('a resumed Worker keeps the current instruction but drops stale updates even when the old filename still exists', { skip: !available, timeout: 12000 }, async t => {
  const f = await nativeFixture(t, { inherited: [], local: [], allowedTools: [] });
  await f.ensure();
  const { freezeMessage } = await f.load('@deepseek-ai/dsh-llm');
  const agent = f.ctx.agents.get(f.policy().sessionId);
  writeFileSync(join(f.config.workspace, 'AGENTS.md'), 'CURRENT_BUSINESS_RULES');
  for (const [path, text] of [['AGENTS.md', 'OLD_HOST_RULES'], ['CLAUDE.md', 'MISSING_HOST_FILE'], ['AGENTS.md', 'CURRENT_BUSINESS_RULES']]) {
    const change = { action: 'replace', scope: '.\0' + path, path, digest: createHash('sha1').update(text).digest('hex') };
    agent.inbox.append('next-step', freezeMessage({ id: text, role: 'user', content: [{ type: 'text', text }],
      source: { kind: 'agent-instructions', form: 'instructions', changes: [change] } }));
  }
  await f.transport.sessions.deliver({ sessionId: agent.id, requestId: 'resume-worker', text: 'ORIGINAL_TASK', mode: 'queue' });
  await agent.whenIdle();
  assert.equal(f.modelCalls.length, 1);
  const messages = JSON.stringify(f.modelCalls[0].messages);
  assert.match(messages, /ORIGINAL_TASK/);
  assert.match(messages, /CURRENT_BUSINESS_RULES/);
  assert.doesNotMatch(messages, /OLD_HOST_RULES|MISSING_HOST_FILE/);
});

const reviewIds = { ticket_id: 'ticket', assignment_id: 'assignment', review_id: 'review' };
const reviewReceipt = { reply_channel: true, ticket: { ticket_id: 'ticket', reply_channel: true } };
const acceptReview = ['orchestrator_result_review', { ...reviewIds, decision: { kind: 'accept', summary: '已核对' } }, reviewReceipt];
const resultReply = ['orchestrator_reply', { ticket_id: 'ticket', purpose: 'result', text: '已完成' }, { status: 'sent' }];
const help = ['orchestrator_resolve_help', { request_id: 'help', action: 'unavailable', summary: '缺少资料' },
  { request_id: 'help', action: 'unavailable', failure: '缺少资料' }];
const ignore = { trigger_id: 'trigger', kind: 'ignore', reason: '重复消息' };
const route = ['orchestrator_route', { decisions: [ignore] }, { results: [{ ...ignore, decision: 'ignore' }] }];

// Drive the installed DSH loop, including the native delivery and tool IPC.
// The owner permits reads after a decision, but rejects a new prompt binding.
async function routerTurns(t, sessionId = 'router/native-fixture/work/e1') {
  let sequence = 0, committed, expired, responses, commitCall, slowCall, release, replaceRequest;
  const f = await nativeFixture(t, { role: 'orchestrator', local: [], inherited: [], allowedTools: [],
    businessTool: async (id, name, args, _signal, assignment) => {
      const call = slowCall ? responses.splice(responses.findIndex(item => item[0] === name), 1)[0] : responses.shift();
      assert.equal(id, sessionId);
      assert.equal(name, call[0]);
      assert.deepEqual(args, call[1]);
      if (sessionId.startsWith('router/')) assert.equal(assignment, 'router-request:' + sequence);
      if (name === slowCall) await release.promise;
      if (call[2] instanceof Error) throw call[2];
      if (replaceRequest) Object.assign(f.host.binding(id).policy, replaceRequest);
      if (call === commitCall) committed = true;
      return call[2];
    } });
  const policy = f.transport.callbacks.policy;
  f.transport.callbacks.policy = (id, bind, ...rest) => {
    if (bind && committed) {
      expired++;
      throw new Error('这次请求已失效。');
    }
    return policy(id, bind, ...rest);
  };
  return async (steps, terminal, { blockResult, commit, slow, replace } = {}) => {
    const requestId = 'native-' + ++sequence;
    const calls = steps.flat(), label = calls.map(([name]) => name).join(' → ');
    responses = [...calls];
    replaceRequest = replace;
    commitCall = terminal ? commit ?? calls.at(-1) : undefined;
    committed = false;
    expired = 0;
    const tools = [...new Set(calls.map(([name]) => name))].map(name => ({
      name, description: name, parameters: { type: 'object', additionalProperties: true },
    }));
    f.setPolicy({ sessionId, tools, ...(sessionId.startsWith('router/') && {
      routerRequestSeq: sequence, routerRequestId: 'request-' + sequence, routerNativeRequestId: requestId,
    }) });
    if (sequence === 1) await f.ensure();
    const agent = f.ctx.agents.get(sessionId);
    const before = f.modelCalls.length, start = agent.session.snapshotEvents().length;
    f.setResponder(async function* () {
      const batch = steps[f.modelCalls.length - before - 1];
      if (!batch) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'Done' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      for (const [index, [name, args]] of batch.entries()) {
        const id = crypto.randomUUID(), raw = JSON.stringify(args);
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index, id, name, argumentsDelta: raw };
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: raw } };
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    });
    // A native post-execution check can still refuse a successful owner result.
    const unblock = blockResult && agent.ctx.on('tools/post-execute', async (execution, _result, next) =>
      execution.name === blockResult ? { kind: 'block', feedback: [{ type: 'text', text: '拒绝返回结果' }] } : next());
    // Business tools normally run exclusively. Exercise the real parallel pool
    // too, with one owner call held until the other tool body has finished.
    slowCall = slow;
    let mode, observe;
    if (slow) {
      release = Promise.withResolvers();
      mode = t.mock.method(f.toolsModule.ToolRuntime.prototype, 'executionMode', () => ({ kind: 'parallel' }));
      observe = agent.ctx.on('tools/execute', async (execution, next) => {
        const result = await next();
        if (execution.name !== slow) release.resolve();
        return result;
      });
    }
    try {
      await f.transport.sessions.deliver({ sessionId, requestId, text: label, mode: 'steer' });
      await agent.whenIdle();
    } finally { unblock?.(); observe?.(); mode?.mock.restore(); }
    const events = agent.session.snapshotEvents().slice(start);
    assert.equal(expired, 0, label + ' attempted a post-commit prompt');
    assert.deepEqual(f.errors, [], label);
    assert.deepEqual(responses, [], label);
    assert.deepEqual(events.filter(e => e.type === 'tool/result').map(e => e.data.message.isError),
      calls.map(call => blockResult === call[0] || call[2] instanceof Error), label);
    assert.ok(events.findLastIndex(e => e.type === 'tool/result') < events.findLastIndex(e => e.type === 'turn/end'), label);
    assert.equal(events.findLast(e => e.type === 'turn/end')?.data.reason.kind, 'completed', label);
    assert.equal(f.modelCalls.length - before, steps.length + (terminal ? 0 : 1), label);
  };
}

test('native router ends committed decisions without another preStep or expired request', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  const wait = { id: 'wait', ticketId: 'ticket', assignmentId: 'assignment', reviewId: 'review' };
  for (const call of [help, route,
    ['orchestrator_resolve_help', { request_id: 'help', action: 'delegate', target_instance_id: 'dev', summary: '补充资料' },
      { request_id: 'help', action: 'source', command_id: 'material-policy' }],
    ['orchestrator_route', { decisions: [{ trigger_id: 'trigger', kind: 'attach', ticket_id: 'ticket' }] },
      { results: [{ trigger_id: 'trigger', kind: 'attach', reason: 'Attached', ticket: { ticket_id: 'ticket' } }] }],
    ['orchestrator_eval_decide', { trigger_id: 'trigger' }, { decision: 'ignore', reason: 'Observe mode' }],
    ['orchestrator_department_wait', reviewIds, wait],
    ['orchestrator_department_defer', { ...reviewIds, ready_attempt_id: 'attempt' }, wait],
    ['orchestrator_department_resume', { ...reviewIds, target_instance_id: 'dev' }, { id: 'ticket' }],
    ['orchestrator_result_review', { ...reviewIds, decision: { kind: 'continue', instructions: '请补测' } }, reviewReceipt],
  ]) await run([[call]], true);
});

test('native router drains both orders of help and read before ending the turn', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  const read = ['orchestrator_read', {}, {}];
  for (const calls of [[help, read], [read, help]]) {
    await run([calls], true, { commit: help });
    for (const slow of [help[0], read[0]]) await run([calls], true, { commit: help, slow });
    await run([calls], false, { blockResult: help[0] });
  }
  await run([[help, [read[0], {}, new Error('expired read')]]], true, { commit: help });
  await run([[read]], false);
});

test('native router ends an internal acceptance without a reply channel', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  const [name, args] = acceptReview;
  const ticket = { ticket_id: args.ticket_id, state: 'completed' };
  await run([[[name, args, { ticket, reply_channel: false }]]], true);
  await run([[[name, args, { ticket }]]], true);
  await run([[[name, args, { ticket: { ...ticket, ticket_id: 'other' } }]]], false);
});

test('a late router receipt cannot conclude a replacement request in the same session', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  for (const replace of [{ routerRequestSeq: 100 }, { routerRequestId: 'replacement' }, { routerNativeRequestId: 'later' }])
    await run([[help]], false, { replace });
  await run([[help]], true);
});

test('native router follows the committed rework decision but keeps an uncommitted confirmation open', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  const [name, args] = acceptReview;
  const ticket = { ticket_id: args.ticket_id, state: 'working' };
  const rework = { ticket, reason: '需要补测', dynamicReviewRequest: { dynamicCases: ['case'] } };
  await run([[[name, args, rework]]], true);
  await run([[[name, args, { ...rework, reply_channel: true }]]], true);
  await run([[[name, args, { ...rework, isError: true }]]], false);
  await run([[[name, args, { ticket_id: args.ticket_id, status: 'verified_waiting_user_confirm', reason: '等待确认' }]]], false);
});

test('native router ends a partially committed route and retries only an undecided batch', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  const second = { ...ignore, trigger_id: 'second' };
  const batch = results => [route[0], { decisions: [ignore, second] }, { results }];
  const refused = { ...second, refused: 'Decided in this call with trigger, whose Decision took its batch' };
  const first = route[2].results[0];
  await run([[batch([first, refused])]], true);
  await run([[batch([{ ...ignore, refused: 'retry' }, { ...second, decision: 'ignore' }])]], true);
  await run([[batch([{ ...ignore, refused: 'retry' }, { ...second, refused: 'retry' }])], [route]], true);
  await run([[batch([{ ...first, trigger_id: 'other' }, refused])]], false);
  await run([[batch([{ ...first, isError: true }, refused])]], false);
});

test('native router preserves review acceptance until its result reply succeeds', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  await run([[acceptReview]], false);
  await run([[acceptReview, resultReply]], true);
  // A subsequent step also works if the owner authorizes a new prompt.
  await run([[acceptReview], [resultReply]], true);
  await run([[acceptReview, [resultReply[0], resultReply[1], { status: 'dropped' }]]], false);
  await run([[acceptReview, [resultReply[0], { ...resultReply[1], ticket_id: 'other' }, resultReply[2]]]], false);
  await run([[acceptReview, [resultReply[0], resultReply[1], new Error('not ready')]]], false);
  await run([[resultReply]], false);
  await run([[['orchestrator_reply', { purpose: 'attention', ticket_id: 'ticket' }, { status: 'sent' }]]], false);
});

test('native router ends on a pending result reply only after accepting the same ticket this turn', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  const [name, args] = resultReply;
  const pending = [name, args, { status: 'pending' }];
  await run([[acceptReview, pending]], true);
  await run([[acceptReview], [pending]], true);
  await run([[pending]], false);
  await run([[acceptReview, [name, { ...args, ticket_id: 'other' }, pending[2]]]], false);
});

test('native router keeps failed or errored result replies open after acceptance', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  const [name, args] = resultReply;
  await run([[acceptReview, [name, args, { status: 'failed' }]]], false);
  await run([[acceptReview], [[name, args, { status: 'pending', isError: true }]]], false);
});

test('native router keeps failed, refused, mismatched and nonterminal calls open for correction', { skip: !available, timeout: 20000 }, async t => {
  const run = await routerTurns(t);
  for (const receipt of [new Error('not ready'), { ...help[2], isError: true }, { ...help[2], request_id: 'old' },
    { ...help[2], action: 'unknown' }, {}])
    await run([[[help[0], help[1], receipt]]], false);
  await run([[help]], false, { blockResult: help[0] });
  const refused = [route[0], route[1], { results: [{ ...ignore, refused: 'retry' }] }];
  await run([[refused], [route]], true);
  await run([[[route[0], route[1], { results: [] }]]], false);
  await run([[['orchestrator_eval', { trigger_id: 'trigger' }, { decision: 'ignore' }]]], false);
  const master = await routerTurns(t, 'main');
  await master([[route]], false);
});

test('only a verified terminal report concludes the native Worker turn', { skip: !available, timeout: 20000 }, async t => {
  let scenario, reports = 0;
  const reasons = { review: 'review_required', thread: 'non_terminal', waiting: 'non_terminal', failed: 'non_terminal',
    cancelled: 'cancelled', 'other ticket': 'assignment_mismatch', obsolete: 'assignment_mismatch', job: 'active_background_job',
    'disposed child job': 'active_background_job', 'pending input': 'pending_messages', 'later call': 'pending_same_batch',
    attention: 'attention_required', department: 'department_wait', 'reported error': 'not_reported' };
  const f = await nativeFixture(t, { local: [], inherited: [], allowedTools: [], businessTool: async (_id, name) => {
    if (name !== 'orchestrator_report') return {};
    reports++;
    const { ticketId, assignmentId } = f.policy();
    const terminal = { ticket_id: ticketId, assignment_id: assignmentId, outcome: 'completed' };
    if (scenario === 'other ticket') terminal.ticket_id = 'other';
    if (scenario === 'obsolete') terminal.assignment_id = 'previous';
    if (scenario === 'cancelled') terminal.outcome = 'stopped';
    if (scenario === 'pending input') f.host.bindings.get(f.policy().sessionId).inFlightInputs.add('uncommitted');
    if (scenario === 'review') return { reported: true, notification: 'orchestrator', concludeSkippedReason: 'review_required' };
    if (scenario === 'attention') return { reported: true, attention: {} };
    if (scenario === 'department') return { reported: true, department_wait: {} };
    if (scenario === 'reported error') return { reported: true, terminal_completion: terminal, isError: true };
    if (['thread', 'waiting', 'failed'].includes(scenario)) return { reported: true, notification: 'orchestrator' };
    return { reported: true, terminal_completion: terminal };
  } });
  f.setPolicy({ tools: ['orchestrator_report', 'inspect'].map(name => ({ name, description: name,
    parameters: { type: 'object', additionalProperties: true } })) });
  await f.ensure();
  const { sessionId } = f.policy(), agent = f.ctx.agents.get(sessionId);
  const jobs = f.host.backgroundServices.get('jobs');
  const childId = 'disposed-report-child';
  f.host.journal.bind({ id: childId, parent: sessionId, role: 'worker', cwd: f.config.workspace, assignmentId: f.policy().assignmentId });
  assert.equal(f.host.bindings.has(childId), false);
  const registry = { list: owner => scenario === 'job' || (scenario === 'disposed child job' && owner === childId)
    ? [{ owner, id: 'active', status: 'running' }] : [] };
  jobs.add(registry);
  f.beforeClose(() => jobs.delete(registry));
  for (scenario of ['clean', ...Object.keys(reasons), 'last call']) {
    const before = f.modelCalls.length, prior = reports;
    let reportId;
    f.setResponder(async function* () {
      if (f.modelCalls.length > before + 1) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'Done' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      const names = ['orchestrator_report'];
      if (scenario === 'later call') names.push('inspect');
      if (scenario === 'last call') names.unshift('inspect');
      for (const [index, name] of names.entries()) {
        const id = crypto.randomUUID();
        if (name === 'orchestrator_report') reportId = id;
        const raw = JSON.stringify({ state: scenario === 'failed' ? 'failed' : scenario === 'waiting' ? 'blocked' : 'ready' });
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index, id, name, argumentsDelta: raw };
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: raw } };
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
    });
    await f.transport.sessions.deliver({ sessionId, requestId: 'report-' + before, text: scenario, mode: 'queue' });
    await agent.whenIdle();
    f.host.bindings.get(sessionId).inFlightInputs.delete('uncommitted');
    assert.deepEqual(f.errors, []);
    assert.equal(reports, prior + 1, scenario);
    const message = agent.session.snapshotEvents().find(event => event.type === 'tool/result' && event.data.message.toolCallId === reportId).data.message;
    assert.equal(JSON.parse(message.content[0].text).concludeSkippedReason, reasons[scenario], scenario);
    assert.equal(f.modelCalls.length - before, ['clean', 'last call'].includes(scenario) ? 1 : 2, scenario);
  }
});

test('Router job output inspection advertises bounded waits and refuses a long wait', { skip: !available }, async t => {
  const f = await nativeFixture(t, { role: 'orchestrator', local: [], allowedTools: ['job_output'], inherited: ['job_output'] });
  await f.ensure();
  const { tools } = await f.assemble(undefined, new AbortController().signal);
  assert.match(tools.find(tool => tool.name === 'job_output').description, /wait: false.*5000.*automatically/);
  assert.equal((await f.execute('job_output', { wait: true, timeout_ms: 5001 })).isError, true);
  assert.equal((await f.execute('job_output', { wait: false })).isError, false);
});

test('staticReviewShellGuard blocks builds, test runners, clones and browsers for quality reviewers', { skip: !available }, async t => {
  const { staticReviewShellGuard } = await import('./native-host.mjs');
  for (const allowed of [
    'git diff --name-status HEAD~1 HEAD',
    'git -C repo show 96eeb1b:jarvis/public/chat.js',
    'git -C repo show HEAD:src/chrome/helper.ts',
    'git log -n 5 --oneline',
    'git rev-parse HEAD && ls -la evidence',
    'cat verification/development.json | jq .binding',
    'cat pnpm-lock.yaml',
    'git diff -- vitest.config.ts',
    'grep -rn "playwright" tests/',
  ]) {
    assert.equal(staticReviewShellGuard(allowed), undefined, allowed);
  }
  for (const blocked of [
    'pnpm build',
    'pnpm test',
    'env pnpm test',
    'npm ci',
    'pnpm exec vitest run tests/stage.spec.ts',
    'node --test jarvis/plain-language-copy.test.mjs',
    'node --no-warnings --test tests/',
    '/usr/local/bin/node -e "import(\'node:test\')"',
    'node candidate-run/probe.mjs',
    'Start-Process -FilePath node -ArgumentList "--test"',
    'git clone repo isolated',
    'git clone https://example.com/repo.git',
    'git -C repo clone https://example.com/repo.git',
    'git \\\n clone repo',
    'git -C repo archive --format=tar HEAD | tar -x -C copy',
    'git archive HEAD',
    'npx playwright test',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless',
  ]) {
    assert.match(staticReviewShellGuard(blocked) ?? '', /仅执行只读静态差异审查/, blocked);
  }

  const f = await nativeFixture(t, {
    role: 'worker',
    local: [],
    allowedTools: ['bash'],
    inherited: ['bash'],
  });
  f.setPolicy({ skillContext: { roleSkill: 'sj-quality-reviewer', repoRole: 'read-verify' } });
  await f.ensure();
  assert.equal((await f.execute('bash', { command: 'pnpm build' })).isError, true);
  assert.equal((await f.execute('bash', { command: 'git diff --stat' })).isError, false);
});
