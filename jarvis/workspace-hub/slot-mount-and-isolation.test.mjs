import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { duplexPair } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { normalizeDefaultBranch, normalizeProjectAssets } from '../projects-matters.mjs';
import { migrateCordisPatch } from '../dsh/setup-local.mjs';
import { controlledNativeFactory } from '../process-runtime/controlled-native-fixture.mjs';
import { ProcessManager } from '../process-runtime/manager.mjs';
import { HealthInspector } from '../process-runtime/health-inspector.mjs';
import { LaunchLock } from '../process-runtime/operation-changes.mjs';
import { organizationSkillConfig, organizationSkillProvider, workspaceGitEnvironment } from '../process-runtime/native-host.mjs';
import { HostRepoBroker } from '../process-runtime/host-repo-broker.mjs';
import { WorkspaceAllocator, dispatchRepositories, mergeGitSources, resolveTicketWorkspace, synchronize } from '../process-runtime/slot-workspace-mount.mjs';
import { executeWorkerTool, leaseFile, workerShellAccess } from '../process-runtime/worker-execution.mjs';
import { ensureWorkspaceBoundary } from '../process-runtime/workspace-boundary.mjs';
import { SharedTaskStore, WarmSlotPool, ensureBareHub, gitRun, inspectGitWorktreeState, syncLocalRepo } from './index.mjs';

const git = async (cwd, ...args) => (await gitRun(cwd, args)).trim();
const text = path => readFileSync(path, 'utf8');
const put = (path, data) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); };
const manifest = dir => JSON.parse(text(join(dir, leaseFile)));
const roles = { instanceId: 'unit-x', repoAccessRole: 'branch-write' };
function temporary(t) {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), 'sj-lease-')));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 4 }));
  return path;
}

async function repository(store, projectKey, files = {}) {
  const local = join(dirname(store.dataRoot), projectKey);
  mkdirSync(local);
  await git(local, 'init', '--quiet', '-b', 'main');
  put(join(local, '.gitignore'), 'dist/\ncoverage/\n.eslintcache\n');
  put(join(local, 'tracked.txt'), projectKey);
  put(join(local, 'AGENTS.md'), 'Only ' + projectKey);
  for (const [name, content] of Object.entries(files)) put(join(local, name), content);
  await git(local, 'add', '.');
  await git(local, '-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '-qm', 'Initial');
  const hubDir = await ensureBareHub(store.dataRoot, projectKey);
  const { headSha: commitSha } = await syncLocalRepo(hubDir, local);
  return { projectKey, hubDir, commitSha, userLocalPath: local };
}

function fixture(t, maxSlots = 2) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sj-slots-')));
  const store = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false });
  const pool = new WarmSlotPool({ store, maxSlots });
  const mounts = new WorkspaceAllocator({ pool });
  t.after(async () => {
    try {
      await mounts.releaseInstance(roles.instanceId);
      for (const { leaseId } of store.db.prepare('SELECT leaseId FROM slot_leases WHERE leaseId IS NOT NULL').all())
        await pool.releaseSlot(leaseId);
      pool.close();
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  return { root, store, pool, mounts };
}

test('Git, the installed skill provider and instructions stop at the organization while repo instructions remain visible', async t => {
  const host = temporary(t), dataRoot = join(host, '.artifacts', 'hub'), stateDir = join(host, '.artifacts', 'state');
  const workspacesRoot = join(host, '.artifacts', 'workspaces'), workspace = join(workspacesRoot, 'unit-x');
  const ticketDir = join(workspace, 'ticket-1');
  for (const dir of [ticketDir, stateDir, dataRoot]) mkdirSync(dir, { recursive: true });
  await git(host, 'init', '--quiet');
  put(join(host, 'AGENTS.md'), 'HOST MUST NEVER APPEAR');
  put(join(workspace, 'AGENTS.md'), 'Only this department');
  ensureWorkspaceBoundary(workspace);
  assert.equal(existsSync(join(workspace, '.git')), false);
  const env = workspaceGitEnvironment({ stateDir, workspace, workspacesRoot, dataRoot });
  for (const path of [stateDir, workspacesRoot, dataRoot]) assert.ok(env.GIT_CEILING_DIRECTORIES.split(delimiter).includes(path));
  assert.equal(await git(ticketDir, 'rev-parse', '--show-toplevel'), host);
  for (const cwd of [ticketDir, stateDir, workspace, dataRoot])
    await assert.rejects(gitRun(cwd, ['rev-parse', '--show-toplevel'], { env }), /not a git repository/);

  const dshPkg = process.env.JARVIS_DSH_PACKAGE ||=
    [join(import.meta.dirname, '..', '..', '.artifacts', 'dsh-runtime', 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
      join(import.meta.dirname, '..', '..', '..', '..', '.artifacts', 'dsh-runtime', 'lib', 'node_modules', '@deepseek-ai', 'dsh')]
      .find(candidate => existsSync(candidate)) || '';
  const load = name => import(pathToFileURL(join(dshPkg, 'node_modules/@deepseek-ai', name, 'lib/index.js')));
  const skills = await load('dsh-skill-filesystem'), instructions = await load('dsh-agent-instructions');
  const custom = join(host, 'configured');
  const skill = (dir, name) => put(join(dir, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Test skill\n---\n' + name);
  skill(join(host, '.agents/skills'), 'host-agents');
  skill(join(host, '.dsh/skills'), 'host-dsh');
  skill(join(workspace, '.dsh/skills'), 'unit-skill');
  skill(custom, 'configured');
  const plugins = [{ id: 'skill-filesystem', config: { customSkillDirs: [custom] } }, { id: 'agent-instructions', config: { maxBytes: 65536 } }];
  const migrated = migrateCordisPatch(['worker', 'router'].map(role => ({ config: { id: 'dsh-superagent-' + role, plugins } })));
  assert.deepEqual(migrateCordisPatch(migrated), migrated);
  for (const preset of migrated) {
    const [provider, discovery] = preset.config.plugins;
    assert.equal(provider.config.includeDefaultRoots, false);
    assert.ok(provider.config.customSkillDirs.includes(custom));
    assert.deepEqual(discovery.config.projectRootMarkers, ['.jarvis-workspace-root', '.git']);
  }
  const config = organizationSkillConfig({ workspace, customSkillDirs: [custom] });
  assert.equal(config.includeDefaultRoots, false);
  const provider = new skills.FileSystemSkillProvider({ get() {} }, { signal: new AbortController().signal, invalidate() {} },
    { ...config, watch: false });
  try {
    const list = await provider.list({ cwd: ticketDir });
    assert.ok(list.some(s => s.name === 'unit-skill'));
    assert.ok(list.some(s => s.name === 'configured'));
    assert.ok(!list.some(s => s.name.startsWith('host-')));
    assert.ok(list.every(s => config.customSkillDirs.some(dir => dirname(s.locator.directory) === dir)));
  } finally { await provider.dispose(); }
  const outside = join(host, '.dsh/skills/host-dsh'), own = join(workspace, '.dsh/skills/unit-skill');
  symlinkSync(outside, join(workspace, '.dsh/skills/linked'), 'junction');
  const sealed = organizationSkillProvider({ get() {}, logger: { warn() {} } },
    { signal: new AbortController().signal, invalidate() {} }, { workspace, customSkillDirs: [custom] }, false);
  try {
    const list = await sealed.list({ cwd: ticketDir });
    const candidate = list.find(item => item.name === 'unit-skill');
    assert.ok(candidate);
    assert.ok(!list.some(s => s.name.startsWith('host-')));
    assert.ok(await sealed.get(candidate, { cwd: ticketDir }));
    renameSync(own, join(host, 'prior'));
    symlinkSync(outside, own, 'junction');
    assert.equal(await sealed.get(candidate, { cwd: ticketDir }), undefined);
  } finally { await sealed.dispose(); }
  const baseline = cwd => instructions.loadBaselineInstructions({ ...migrated[0].config.plugins[1].config,
    dshHome: join(host, 'empty-home'), agentsHome: join(host, 'empty-agents'), cwd });
  const fromTicket = JSON.stringify(await baseline(ticketDir));
  assert.match(fromTicket, /Only this department/);
  assert.doesNotMatch(fromTicket, /HOST MUST/);
  const repo = join(ticketDir, 'repo');
  mkdirSync(repo);
  await git(repo, 'init', '--quiet');
  put(join(repo, 'AGENTS.md'), 'Repository rules');
  assert.equal((await gitRun(repo, ['rev-parse', '--show-toplevel'], { env })).trim(), repo);
  const fromRepo = JSON.stringify(await baseline(repo));
  assert.match(fromRepo, /Repository rules/);
  assert.doesNotMatch(fromRepo, /HOST MUST|Only this department/);
});

test('bare hub Git children see system settings and per-command values but no ambient secrets', async t => {
  const root = temporary(t);
  const probe = `const env = process.env
    console.log(JSON.stringify({
      gh: Object.hasOwn(env, 'GH_TOKEN'), github: Object.hasOwn(env, 'GITHUB_TOKEN'),
      custom: Object.hasOwn(env, 'SJ_TEST_HOST_SECRET'), explicit: env.SJ_TEST_COMMAND_VALUE,
      system: env.SSL_CERT_DIR === 'test-ca-directory', prompt: env.GIT_TERMINAL_PROMPT
    }))`;
  put(join(root, 'inspect-env.cjs'), probe);
  const host = process.env;
  const values = { GH_TOKEN: 'synthetic-gh', GITHUB_TOKEN: 'synthetic-github',
    SJ_TEST_HOST_SECRET: 'synthetic-host', SSL_CERT_DIR: 'test-ca-directory' };
  const original = Object.fromEntries(Object.keys(values).map(key => [key, host[key]]));
  const args = ['-c', 'alias.sj-probe=!node inspect-env.cjs', 'sj-probe'];
  await git(root, 'init', '--quiet');
  try {
    Object.assign(process.env, values);
    const expected = { gh: false, github: false, custom: false, system: true, prompt: '0' };
    assert.deepEqual(JSON.parse(await gitRun(root, args, { env: { SJ_TEST_COMMAND_VALUE: 'only-this-command' } })),
      { ...expected, explicit: 'only-this-command' });
    assert.deepEqual(JSON.parse(await gitRun(root, args)), expected);
    // The Git race fixtures install an isolated environment for their hooks.
    // Neither inherited nor newly added credentials may reach those hooks.
    process.env = { ...host, GIT_CONFIG_NOSYSTEM: '1', GH_TOKEN: 'fixture-gh', SJ_TEST_HOST_SECRET: 'fixture-only' };
    assert.deepEqual(JSON.parse(await gitRun(root, args)), expected);
  } finally {
    process.env = host;
    for (const key of Object.keys(values)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
});

test('an uncaptured .turbo draft quarantines the whole slot without discarding unsaved source or the index', async t => {
  const { pool, store } = fixture(t, 1);
  const request = { ...await repository(store, 'drafts', {
    '.gitignore': '.turbo/\ndist/\n', 'app/tmp/helper.ts': 'baseline',
  }), workRef: 'drafts', prepareCommand: 'node -e "const fs=require(\'node:fs\');fs.mkdirSync(\'.turbo\');fs.writeFileSync(\'.turbo/cache\',\'baseline\')"' };
  const { leaseId, slotId, slotPath } = await pool.acquireSlot(request);
  put(join(slotPath, 'app/tmp/helper.ts'), 'staged helper');
  await git(slotPath, 'add', 'app/tmp/helper.ts');
  put(join(slotPath, 'app/tmp/helper.ts'), 'working helper');
  put(join(slotPath, 'src/build/compiler.ts'), 'unsaved compiler');
  put(join(slotPath, 'dist/output'), 'generated');
  put(join(slotPath, '.turbo/notes.private-draft'), 'ignored notes');
  await git(slotPath, 'check-ignore', '.turbo/notes.private-draft');
  const files = ['.turbo/notes.private-draft', '.turbo/cache', 'dist/output', 'src/build/compiler.ts', 'app/tmp/helper.ts'];
  const stamps = () => files.map(name => {
    const stat = lstatSync(join(slotPath, name), { bigint: true });
    return [stat.ino, stat.ctimeNs];
  });
  const before = stamps();
  await pool.releaseSlot(leaseId, { scrub: true });
  assert.deepEqual(stamps(), before);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM slot_checkpoints').get().n, 0);
  const [recovery] = store.listRecoverySlots();
  assert.equal(recovery.slotId, slotId);
  assert.equal(recovery.status, 'recovery-required');
  assert.equal(await git(slotPath, 'show', ':app/tmp/helper.ts'), 'staged helper');
  assert.equal(text(join(slotPath, 'app/tmp/helper.ts')), 'working helper');
  assert.equal(text(join(slotPath, 'src/build/compiler.ts')), 'unsaved compiler');
  assert.equal(text(join(slotPath, '.turbo/notes.private-draft')), 'ignored notes');
  const next = await pool.acquireSlot({ ...request, workRef: 'other' });
  assert.notEqual(next.slotPath, slotPath);
  assert.equal(existsSync(join(next.slotPath, '.turbo/notes.private-draft')), false);
  await pool.releaseSlot(next.leaseId);
  pool.close(); // No heartbeat may survive quarantine.
});

test('ignored .turbo drafts written beside prepared outputs are private to the checkpoint and survive slot reuse', async t => {
  const { pool, store } = fixture(t, 1);
  const request = { ...await repository(store, 'ignored-build', { '.gitignore': 'build/\n' }), workRef: 'manual' };
  const prepareCommand = 'node -e "const fs=require(\'node:fs\');fs.mkdirSync(\'build/.turbo\',{recursive:true});for(const name of [\'cache\',\'output\'])fs.writeFileSync(\'build/.turbo/\'+name,\'prepare\')"';
  const lease = await pool.acquireSlot({ ...request, prepareCommand });
  const draft = 'build/.turbo/manual-draft.ts';
  put(join(lease.slotPath, draft), 'private work');
  put(join(lease.slotPath, 'build/.turbo/cache'), 'changed');
  put(join(lease.slotPath, 'node_modules/test/index.js'), 'dependency');
  await pool.releaseSlot(lease.leaseId, { scrub: true });
  const ref = 'refs/sj/wip-recovery/' + lease.leaseId;
  const { ignoredTree } = store.db.prepare('SELECT ignoredTree FROM slot_checkpoints WHERE wipRef=?').get(ref);
  assert.equal(await git(request.hubDir, 'show', ignoredTree + ':' + draft), 'private work');
  assert.equal(await git(request.hubDir, 'ls-tree', '-r', '--name-only', ignoredTree, 'build/.turbo'),
    'build/.turbo/cache\n' + draft);
  assert.equal(await git(request.hubDir, 'ls-tree', '-r', '--name-only', ignoredTree, 'node_modules'), '');
  assert.equal(await git(request.hubDir, 'ls-tree', '-r', '--name-only', ref, 'build'), '');
  assert.equal(existsSync(join(lease.slotPath, draft)), false);
  const restored = await pool.acquireSlot({ ...request, restoreWipRef: ref });
  assert.equal(restored.slotId, lease.slotId);
  assert.equal(text(join(restored.slotPath, draft)), 'private work');
  assert.equal(text(join(restored.slotPath, 'build/.turbo/cache')), 'changed');
  assert.equal(existsSync(join(restored.slotPath, 'build/.turbo/output')), false);
  assert.equal(await git(restored.slotPath, 'status', '--porcelain'), '');
  await pool.releaseSlot(restored.leaseId, { scrub: true });
  assert.deepEqual(store.listRecoverySlots(), []);
});

test('a crash after update-ref reuses the exact Git checkpoint and completes SQLite registration once', async t => {
  const { pool, store } = fixture(t, 1);
  const workRef = 'interrupted', wipRef = 'refs/sj/wip/interrupted/attempt-one';
  const request = { ...await repository(store, 'checkpoint-retry', { '.gitignore': '.turbo/\n' }), workRef };
  const { leaseId, slotPath } = await pool.acquireSlot(request);
  put(join(slotPath, 'tracked.txt'), 'staged');
  await git(slotPath, 'add', 'tracked.txt');
  put(join(slotPath, 'tracked.txt'), 'working');
  put(join(slotPath, '.turbo/draft.ts'), 'private');
  store.db.exec(`CREATE TEMP TRIGGER interrupt_checkpoint BEFORE INSERT ON slot_checkpoints
    BEGIN SELECT RAISE(ABORT, 'interrupted checkpoint registration'); END`);
  await assert.rejects(pool.saveSlotWip(leaseId, wipRef), /interrupted checkpoint registration/);
  store.db.exec('DROP TRIGGER interrupt_checkpoint');
  const { intent } = store.db.prepare('SELECT intent FROM slot_checkpoint_intents WHERE leaseId=? AND wipRef=?').get(leaseId, wipRef);
  const pending = JSON.parse(intent);
  const originalSha = await git(request.hubDir, 'rev-parse', wipRef);
  assert.equal(pending.wipCommitSha, originalSha);
  assert.equal(pending.headSha, request.commitSha);
  assert.equal(pending.indexTree, await git(request.hubDir, 'rev-parse', wipRef + '^2^{tree}'));
  assert.equal(pending.workTree, await git(request.hubDir, 'rev-parse', wipRef + '^{tree}'));
  assert.equal(await git(request.hubDir, 'show', pending.ignoredTree + ':.turbo/draft.ts'), 'private');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM slot_checkpoints').get().n, 0);
  assert.equal(store.listRecoverySlots().length, 1);
  const saved = await pool.saveSlotWip(leaseId, wipRef);
  assert.deepEqual(saved, { wipRef, wipCommitSha: originalSha });
  assert.equal(await git(request.hubDir, 'rev-parse', wipRef), originalSha);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM slot_checkpoint_intents').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM slot_checkpoints WHERE wipRef=?').get(wipRef).n, 1);
  await pool.releaseSlot(leaseId, { saved, scrub: true });
  const resumed = await pool.acquireSlot({ ...request, restoreWipRef: wipRef });
  assert.equal(await git(resumed.slotPath, 'show', ':tracked.txt'), 'staged');
  assert.equal(text(join(resumed.slotPath, 'tracked.txt')), 'working');
  assert.equal(text(join(resumed.slotPath, '.turbo/draft.ts')), 'private');
  await pool.releaseSlot(resumed.leaseId, { saveWipToRef: 'refs/sj/wip/interrupted/attempt-two', scrub: true });
  assert.deepEqual(store.listRecoverySlots(), []);
});

test('a concurrent lease cannot remove a sibling branch with the same work reference', async t => {
  const { pool, store } = fixture(t);
  const request = { ...await repository(store, 'shared-branches'), workRef: 'same' };
  const a = await pool.acquireSlot(request), b = await pool.acquireSlot(request);
  await git(a.slotPath, 'switch', '-c', 'sj/same/a');
  await git(b.slotPath, 'switch', '-c', 'sj/same/b');
  await git(b.slotPath, '-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'B');
  const branch = await git(b.slotPath, 'rev-parse', 'HEAD');
  // Leave B's ref detached so a worktree-path check alone cannot protect it.
  await git(b.slotPath, 'switch', '--detach', request.commitSha);
  await pool.releaseSlot(a.leaseId, { scrub: true });
  assert.equal(await git(request.hubDir, 'rev-parse', 'refs/heads/sj/same/b'), branch);
  await pool.releaseSlot(b.leaseId, { scrub: true });
  assert.equal(await git(request.hubDir, 'rev-parse', 'refs/heads/sj/same/b'), branch);
});

test('restoring a staged submodule checks out its gitlink before preparation and scrub resets both slots', async t => {
  const { pool, store } = fixture(t);
  const child = await repository(store, 'library');
  const parent = await repository(store, 'consumer');
  const env = process.env;
  process.env = { ...env, GIT_ALLOW_PROTOCOL: 'file' };
  try {
    const commit = (cwd, message) => git(cwd, '-c', 'user.name=Tester', '-c', 'user.email=test@example.org',
      'commit', '-qam', message);
    await git(parent.userLocalPath, 'submodule', 'add', child.userLocalPath, 'sdk');
    await commit(parent.userLocalPath, 'pin initial library');
    const { headSha: commitSha } = await syncLocalRepo(parent.hubDir, parent.userLocalPath);
    const request = { ...parent, commitSha, workRef: 'modules', skipInstall: true };
    const first = await pool.acquireSlot(request);
    put(join(child.userLocalPath, 'tracked.txt'), 'updated library');
    await commit(child.userLocalPath, 'advance library');
    const tip = await git(child.userLocalPath, 'rev-parse', 'HEAD');
    const sdk = join(first.slotPath, 'sdk');
    await git(sdk, 'fetch', 'origin');
    await git(sdk, 'switch', '--detach', tip);
    await git(first.slotPath, 'add', 'sdk');
    const saved = await pool.saveSlotWip(first.leaseId, 'refs/sj/wip/modules/one');
    const resumed = await pool.acquireSlot({ ...request, restoreWipRef: saved.wipRef,
      prepareCommand: 'node -e "if(require(\'node:fs\').readFileSync(\'sdk/tracked.txt\',\'utf8\')!==\'updated library\')process.exit(2)"' });
    assert.notEqual(first.slotId, resumed.slotId);
    assert.equal(await git(join(resumed.slotPath, 'sdk'), 'rev-parse', 'HEAD'), tip);
    assert.equal(await git(resumed.slotPath, 'rev-parse', ':sdk'), tip);
    for (const lease of [first, resumed]) {
      await pool.releaseSlot(lease.leaseId, { scrub: true, ...(lease === first && { saved }) });
      assert.equal(await git(lease.slotPath, 'rev-parse', ':sdk'), child.commitSha);
      assert.equal(await git(join(lease.slotPath, 'sdk'), 'rev-parse', 'HEAD'), child.commitSha);
      assert.equal(await git(lease.slotPath, 'status', '--porcelain', '--ignore-submodules=none'), '');
      assert.equal(await git(join(lease.slotPath, 'sdk'), 'status', '--porcelain', '--ignored'), '');
    }
    assert.deepEqual(store.listRecoverySlots(), []);
  } finally { process.env = env; }
});

test('an unpushed sdk commit and its dirty index, files and ignored drafts survive scrub and resume in another slot', async t => {
  const { pool, store } = fixture(t);
  const child = await repository(store, 'local-sdk'), parent = await repository(store, 'app');
  const env = process.env;
  process.env = { ...env, GIT_ALLOW_PROTOCOL: 'file' };
  try {
    const commit = (cwd, message) => git(cwd, '-c', 'user.name=Tester', '-c', 'user.email=test@example.org',
      'commit', '-qam', message);
    await git(parent.userLocalPath, 'submodule', 'add', child.userLocalPath, 'sdk');
    await commit(parent.userLocalPath, 'pin A');
    const { headSha: commitSha } = await syncLocalRepo(parent.hubDir, parent.userLocalPath);
    const request = { ...parent, commitSha, workRef: 'local', skipInstall: true };
    const first = await pool.acquireSlot(request);
    const sdk = join(first.slotPath, 'sdk');
    put(join(sdk, 'tracked.txt'), 'only in B');
    await commit(sdk, 'B');
    const tip = await git(sdk, 'rev-parse', 'HEAD');
    assert.notEqual(tip, child.commitSha);
    await git(first.slotPath, 'add', 'sdk');
    put(join(sdk, 'tracked.txt'), 'staged after B');
    await git(sdk, 'add', 'tracked.txt');
    put(join(sdk, 'tracked.txt'), 'unstaged after B');
    put(join(sdk, 'notes.txt'), 'untracked');
    put(join(sdk, 'dist/draft.ts'), 'ignored');
    // A failed archive must leave the only copy of B and the dirty worktree intact.
    const blocked = join(store.dataRoot, 'submodules', parent.projectKey);
    put(blocked, 'archive directory unavailable');
    const suspend = () => pool.releaseSlot(first.leaseId, { saveWipToRef: 'refs/sj/wip/local/one', scrub: true });
    await assert.rejects(suspend(), /子模块/);
    assert.equal(store.listRecoverySlots()[0].status, 'recovery-required');
    assert.equal(await git(sdk, 'rev-parse', 'HEAD'), tip);
    assert.equal(text(join(sdk, 'tracked.txt')), 'unstaged after B');
    assert.equal(text(join(sdk, 'dist/draft.ts')), 'ignored');
    rmSync(blocked);
    const saved = await suspend();
    assert.equal(await git(sdk, 'rev-parse', 'HEAD'), child.commitSha);
    assert.equal(await git(sdk, 'status', '--porcelain', '--ignored'), '');
    await assert.rejects(git(child.userLocalPath, 'cat-file', '-e', tip + '^{commit}'));
    const row = store.db.prepare('SELECT submodulesJson FROM slot_checkpoints WHERE wipRef=?').get(saved.wipRef);
    const [archived] = JSON.parse(row.submodulesJson);
    assert.equal(archived.path, 'sdk');
    assert.equal(archived.headSha, tip);
    assert.equal(archived.ref, 'refs/sj/wip-submodules/local/' + first.leaseId);
    const other = await pool.acquireSlot({ ...request, workRef: 'other' });
    assert.equal(other.slotId, first.slotId);
    const resumed = await pool.acquireSlot({ ...request, restoreWipRef: saved.wipRef });
    assert.notEqual(resumed.slotId, first.slotId);
    const restored = join(resumed.slotPath, 'sdk');
    assert.equal(await git(resumed.slotPath, 'rev-parse', ':sdk'), tip);
    assert.equal(await git(restored, 'rev-parse', 'HEAD'), tip);
    assert.equal(await git(restored, 'show', 'HEAD:tracked.txt'), 'only in B');
    assert.equal(await git(restored, 'show', ':tracked.txt'), 'staged after B');
    assert.equal(text(join(restored, 'tracked.txt')), 'unstaged after B');
    assert.equal(text(join(restored, 'notes.txt')), 'untracked');
    assert.equal(text(join(restored, 'dist/draft.ts')), 'ignored');
    await pool.releaseSlot(resumed.leaseId, { saveWipToRef: 'refs/sj/wip/local/two', scrub: true });
    await pool.releaseSlot(other.leaseId);
    assert.deepEqual(store.listRecoverySlots(), []);
  } finally { process.env = env; }
});

test('R5-P1-01 another ticket can check out a published slot-local sdk commit, but cannot receive dirty submodule files', async t => {
  const { root, pool, store, mounts } = fixture(t);
  const sdk = await repository(store, 'sdk-source'), app = await repository(store, 'sdk-app');
  const previous = process.env;
  process.env = { ...previous, GIT_ALLOW_PROTOCOL: 'file' };
  try {
    const commit = (cwd, message) => git(cwd, '-c', 'user.name=Tester', '-c', 'user.email=test@example.org',
      'commit', '-qam', message);
    await git(app.userLocalPath, 'submodule', 'add', sdk.userLocalPath, 'sdk');
    await commit(app.userLocalPath, 'pin A');
    const { headSha: commitSha } = await syncLocalRepo(app.hubDir, app.userLocalPath);
    const request = ticketId => ({ ...roles, workRef: 'handoff', ticketId, assignmentId: ticketId + '-run',
      ticketDir: join(root, ticketId), ...app, commitSha, skipInstall: true });
    const producer = request('producer');
    const first = await mounts.mountTicketSlots(producer);
    const module = join(first.repo, 'sdk'), file = join(module, 'tracked.txt');
    put(file, 'unpushed B');
    await commit(module, 'B');
    const tip = await git(module, 'rev-parse', 'HEAD');
    await assert.rejects(git(sdk.userLocalPath, 'cat-file', '-e', tip + '^{commit}'));
    await git(first.repo, 'add', 'sdk');
    await commit(first.repo, 'pin B');
    const parent = await git(first.repo, 'rev-parse', 'HEAD');
    put(file, 'uncommitted draft');
    await assert.rejects(mounts.stageTicketWorkspacePublication(producer), /子模块/);
    assert.equal(text(file), 'uncommitted draft');
    assert.equal(await git(module, 'rev-parse', 'HEAD'), tip);
    assert.equal(store.listRevisions(producer.workRef).length, 0);
    assert.equal(store.db.prepare('SELECT 1 FROM candidate_publication').get(), undefined);
    put(file, 'unpushed B');
    const candidate = await mounts.stageTicketWorkspacePublication(producer);
    const { codeCoordinates } = await mounts.commitTicketWorkspacePublication(candidate);
    assert.equal(codeCoordinates[0].headSha, parent);
    assert.equal(await git(app.hubDir, 'rev-parse', parent + ':sdk'), tip);
    const occupied = await pool.acquireSlot({ ...app, commitSha, workRef: 'another', skipInstall: true });
    assert.equal(occupied.slotPath, first.leases[0].slotPath);
    const consumer = { ...request('consumer'), codeCoordinates, repoAccessRole: 'read-verify' };
    const second = await mounts.mountTicketSlots(consumer);
    assert.notEqual(second.leases[0].slotPath, occupied.slotPath);
    assert.equal(await git(second.repo, 'rev-parse', 'HEAD'), parent);
    assert.equal(await git(join(second.repo, 'sdk'), 'rev-parse', 'HEAD'), tip);
    assert.equal(text(join(second.repo, 'sdk', 'tracked.txt')), 'unpushed B');
    await mounts.releaseTicketWorkspace(consumer);
    await pool.releaseSlot(occupied.leaseId);
    assert.deepEqual(store.listRecoverySlots(), []);
  } finally { process.env = previous; }
});

async function withSdk(t, run) {
  const context = fixture(t);
  const { store } = context;
  const sdk = await repository(store, 'source-sdk', { x: 'A' });
  const app = await repository(store, 'source-app');
  const previous = process.env;
  process.env = { ...previous, GIT_ALLOW_PROTOCOL: 'file' };
  try {
    const commit = (cwd, message) => git(cwd, '-c', 'user.name=Tester', '-c', 'user.email=test@example.org',
      'commit', '-qam', message);
    await git(app.userLocalPath, 'submodule', 'add', sdk.userLocalPath, 'sdk');
    await commit(app.userLocalPath, 'pin A');
    app.commitSha = (await syncLocalRepo(app.hubDir, app.userLocalPath)).headSha;
    await run({ ...context, sdk, app, commit });
  } finally { process.env = previous; }
}

test('R6-P1-01 a deinitialized sdk must supply the unpushed gitlink before publication', async t => {
  await withSdk(t, async ({ root, mounts, store, app, sdk, commit }) => {
    const input = { ...roles, ...app, skipInstall: true, ticketId: 'dev', assignmentId: 'run',
      workRef: 'deinit', ticketDir: join(root, 'dev') };
    const { repo } = await mounts.mountTicketSlots(input);
    const dir = join(repo, 'sdk');
    put(join(dir, 'x'), 'B');
    await commit(dir, 'unpublished B');
    const tip = await git(dir, 'rev-parse', 'HEAD');
    const admin = await git(dir, 'rev-parse', '--absolute-git-dir');
    await git(repo, 'add', 'sdk');
    await commit(repo, 'pin B');
    await git(repo, 'submodule', 'deinit', '--', 'sdk');
    assert.equal(existsSync(join(dir, 'x')), false);
    assert.equal(await git(repo, 'rev-parse', 'HEAD:sdk'), tip);
    await assert.rejects(git(sdk.userLocalPath, 'cat-file', '-e', tip));
    // Hide the only object store containing B. A failed attempt must leave the ticket usable.
    const aside = join(root, 'unavailable.git');
    renameSync(admin, aside);
    try {
      await assert.rejects(mounts.stageTicketWorkspacePublication(input), /找不到子模块 sdk 的提交/);
      assert.equal(store.db.prepare('SELECT 1 FROM candidate_publication').get(), undefined);
      assert.equal(store.listRevisions(input.workRef).length, 0);
      assert.equal(await git(repo, 'rev-parse', ':sdk'), tip);
    } finally { renameSync(aside, admin); }
    const staged = await mounts.stageTicketWorkspacePublication(input);
    const { codeCoordinates: [published] } = await mounts.commitTicketWorkspacePublication(staged);
    const hash = createHash('sha256').update('sdk').digest('hex');
    const archive = join(store.dataRoot, 'submodules', app.projectKey, hash + '.git');
    const ref = 'refs/sj/published-submodules/' + app.projectKey + '/' + published.headSha + '/' + hash;
    assert.equal(await git(archive, 'rev-parse', ref), tip);
    assert.equal(await git(archive, 'show', ref + ':x'), 'B');
    assert.deepEqual(store.listRecoverySlots(), []);
  });
});

async function withDeinitializedSdk(t, run) {
  await withSdk(t, async context => {
    const { root, store, mounts, app, sdk, commit } = context;
    const tools = await repository(store, 'source-tools');
    await git(app.userLocalPath, 'submodule', 'add', tools.userLocalPath, 'tools');
    await commit(app.userLocalPath, 'pin tools alongside sdk');
    app.commitSha = (await syncLocalRepo(app.hubDir, app.userLocalPath)).headSha;
    const input = { ...roles, ...app, skipInstall: true, ticketDir: join(root, 'ticket'),
      workRef: 'pause-sdk', ticketId: 'dev', assignmentId: 'run' };
    const { repo, leases: [lease] } = await mounts.mountTicketSlots(input);
    const dir = join(repo, 'sdk');
    put(join(dir, 'x'), 'local B');
    await commit(dir, 'local B');
    const tip = await git(dir, 'rev-parse', 'HEAD');
    const admin = await git(dir, 'rev-parse', '--absolute-git-dir');
    await git(repo, 'add', 'sdk');
    await commit(repo, 'pin local B');
    await git(repo, 'submodule', 'deinit', '--', 'sdk');
    assert.equal(existsSync(join(dir, 'x')), false);
    assert.equal(await git(repo, 'rev-parse', ':sdk'), tip);
    assert.equal(await git(join(repo, 'tools'), 'rev-parse', 'HEAD'), tools.commitSha);
    await assert.rejects(git(sdk.userLocalPath, 'cat-file', '-e', tip + '^{commit}'));
    await run({ ...context, tools, input, lease, tip, admin });
  });
}

test('R7-P1-01 plain suspension archives a deinitialized sdk beside active tools and restores both on another slot', async t => {
  await withDeinitializedSdk(t, async ({ mounts, store, pool, app, sdk, tools, input, lease, tip }) => {
    const saved = await mounts.unmountTicketSlots(input.ticketDir, { saveWipEpoch: 'first' });
    assert.deepEqual(saved.codeCoordinates, []);
    assert.equal(store.db.prepare('SELECT 1 FROM candidate_publication').get(), undefined);
    const row = store.db.prepare('SELECT submodulesJson FROM slot_checkpoints WHERE wipRef=?').get(saved.checkpoints[0].wipRef);
    const archived = JSON.parse(row.submodulesJson);
    assert.deepEqual(archived.map(item => item.path).sort(), ['sdk', 'tools']);
    const module = archived.find(item => item.path === 'sdk');
    const archive = join(store.dataRoot, 'submodules', app.projectKey, createHash('sha256').update('sdk').digest('hex') + '.git');
    assert.equal(await git(archive, 'rev-parse', module.ref + '^1'), tip);
    assert.equal(await git(join(lease.slotPath, 'sdk'), 'rev-parse', 'HEAD'), sdk.commitSha);
    const occupied = await pool.acquireSlot({ ...app, workRef: 'other', skipInstall: true });
    assert.equal(occupied.slotPath, lease.slotPath);
    const resumed = await mounts.remountTicketSlots(input);
    assert.notEqual(resumed.leases[0].slotPath, occupied.slotPath);
    assert.equal(await git(resumed.repo, 'rev-parse', ':sdk'), tip);
    assert.equal(await git(join(resumed.repo, 'sdk'), 'rev-parse', 'HEAD'), tip);
    assert.equal(text(join(resumed.repo, 'sdk', 'x')), 'local B');
    assert.equal(await git(join(resumed.repo, 'tools'), 'rev-parse', 'HEAD'), tools.commitSha);
    await mounts.unmountTicketSlots(input.ticketDir, { saveWipEpoch: 'second' });
    await pool.releaseSlot(occupied.leaseId);
    assert.deepEqual(store.listRecoverySlots(), []);
  });
});

test('R7-P1-01 a missing deinitialized gitlink quarantines the slot before scrubbing its active sibling', async t => {
  await withDeinitializedSdk(t, async ({ root, mounts, store, input, admin, lease, tip }) => {
    const draft = join(lease.slotPath, 'tools', 'notes.txt');
    put(draft, 'unsaved tools draft');
    const aside = join(root, 'unavailable.git');
    renameSync(admin, aside);
    try {
      await assert.rejects(mounts.unmountTicketSlots(input.ticketDir, { saveWipEpoch: 'blocked' }), /找不到子模块 sdk 的提交/);
      assert.equal(store.listRecoverySlots()[0].status, 'recovery-required');
      assert.equal(store.db.prepare('SELECT 1 FROM slot_checkpoints').get(), undefined);
      assert.equal(await git(lease.slotPath, 'rev-parse', 'HEAD:sdk'), tip);
      assert.equal(text(draft), 'unsaved tools draft');
    } finally { renameSync(aside, admin); }
    const resumed = await mounts.remountTicketSlots(input);
    assert.equal(await git(join(resumed.repo, 'sdk'), 'rev-parse', 'HEAD'), tip);
    assert.equal(text(join(resumed.repo, 'tools', 'notes.txt')), 'unsaved tools draft');
    await mounts.unmountTicketSlots(input.ticketDir, { saveWipEpoch: 'retry' });
    assert.deepEqual(store.listRecoverySlots(), []);
  });
});

test('R7-P1-02 legacy sdk snapshots derive their base from the original parent gitlink before preparation', async t => {
  await withSdk(t, async ({ store, pool, app, sdk, commit }) => {
    const input = { ...app, workRef: 'legacy-sdk', skipInstall: true };
    const first = await pool.acquireSlot(input);
    const dir = join(first.slotPath, 'sdk');
    put(join(dir, 'x'), 'B');
    await commit(dir, 'clean B');
    const tip = await git(dir, 'rev-parse', 'HEAD');
    await git(first.slotPath, 'add', 'sdk');
    await commit(first.slotPath, 'pin B in both HEAD and index');
    const saved = await pool.releaseSlot(first.leaseId, { saveWipToRef: 'refs/sj/wip/legacy-sdk/one' });
    assert.equal(await git(app.hubDir, 'rev-parse', app.commitSha + ':sdk'), sdk.commitSha);
    assert.equal(await git(app.hubDir, 'rev-parse', saved.wipRef + '^1:sdk'), tip);
    // Reproduce the old row format while retaining the real archive and all Git objects.
    const update = store.db.prepare(`UPDATE slot_checkpoints SET submodulesJson=json_remove(submodulesJson,'$[0].baseCommitSha')
      WHERE wipRef=? AND json_extract(submodulesJson,'$[0].path')='sdk'`).run(saved.wipRef);
    assert.equal(update.changes, 1);
    const prepareCommand = "node -e \"const fs=require('node:fs');fs.writeFileSync('sdk/x','prepared');" +
      "fs.writeFileSync('proof',fs.readFileSync('sdk/x'))\"";
    const resumed = await pool.acquireSlot({ ...input, restoreWipRef: saved.wipRef, prepareCommand });
    assert.equal(text(join(resumed.slotPath, 'proof')), 'prepared');
    assert.equal(await git(join(resumed.slotPath, 'sdk'), 'rev-parse', 'HEAD'), tip);
    assert.equal(text(join(resumed.slotPath, 'sdk', 'x')), 'B');
    await pool.releaseSlot(resumed.leaseId, { saveWipToRef: 'refs/sj/wip/legacy-sdk/two' });
    assert.deepEqual(store.listRecoverySlots(), []);
  });
});

test('R6-P1-02 a saved file replacing a directory already removes its former children on resume', async t => {
  const { store, pool } = fixture(t);
  const input = { ...await repository(store, 'replace', { 'docs/readme': 'old' }), workRef: 'replace', skipInstall: true };
  const first = await pool.acquireSlot(input);
  const docs = join(first.slotPath, 'docs');
  rmSync(docs, { recursive: true });
  put(docs, 'replacement');
  const saved = await pool.releaseSlot(first.leaseId, { saveWipToRef: 'refs/sj/wip/replace/first' });
  assert.equal(text(join(docs, 'readme')), 'old');
  const resumed = await pool.acquireSlot({ ...input, restoreWipRef: saved.wipRef });
  assert.equal(text(join(resumed.slotPath, 'docs')), 'replacement');
  assert.equal(await git(resumed.slotPath, 'show', ':docs/readme'), 'old');
  await pool.releaseSlot(resumed.leaseId, { saveWipToRef: 'refs/sj/wip/replace/second' });
  assert.deepEqual(store.listRecoverySlots(), []);
});

test('R6-P1-03 the original sdk gitlink protects committed B from preparation on resume', async t => {
  await withSdk(t, async ({ store, pool, app, sdk, commit }) => {
    const input = { ...app, workRef: 'overlay-sdk', skipInstall: true };
    const first = await pool.acquireSlot(input);
    const dir = join(first.slotPath, 'sdk');
    put(join(dir, 'x'), 'B');
    await commit(dir, 'clean B');
    const tip = await git(dir, 'rev-parse', 'HEAD');
    await git(first.slotPath, 'add', 'sdk');
    assert.equal(await git(dir, 'status', '--porcelain'), '');
    const saved = await pool.releaseSlot(first.leaseId, { saveWipToRef: 'refs/sj/wip/overlay-sdk/one' });
    const row = store.db.prepare('SELECT submodulesJson FROM slot_checkpoints WHERE wipRef=?').get(saved.wipRef);
    assert.equal(JSON.parse(row.submodulesJson)[0].baseCommitSha, sdk.commitSha);
    const prepareCommand = "node -e \"const fs=require('node:fs');fs.writeFileSync('sdk/x','prepared');" +
      "fs.writeFileSync('proof',fs.readFileSync('sdk/x'))\"";
    const resumed = await pool.acquireSlot({ ...input, restoreWipRef: saved.wipRef, prepareCommand });
    assert.equal(text(join(resumed.slotPath, 'proof')), 'prepared');
    const restored = join(resumed.slotPath, 'sdk');
    assert.equal(await git(restored, 'rev-parse', 'HEAD'), tip);
    assert.equal(text(join(restored, 'x')), 'B');
    assert.equal(await git(restored, 'status', '--porcelain'), '');
    await pool.releaseSlot(resumed.leaseId, { scrub: true });
    assert.deepEqual(store.listRecoverySlots(), []);
  });
});

test('R5-P1-03/04 preparation sees saved .env and restores ignored, untracked, staged and unstaged bytes across repeated saves', async t => {
  const { pool, store } = fixture(t, 1);
  const repo = await repository(store, 'overlay', { '.gitignore': 'build/.turbo/\nbuild/output\n.env\n.env.local\n' });
  const request = { ...repo, workRef: 'overlay', skipInstall: true, copyEnvFiles: true };
  put(join(repo.userLocalPath, '.env'), 'original');
  const first = await pool.acquireSlot(request);
  assert.equal(text(join(first.slotPath, '.env')), 'original');
  put(join(first.slotPath, '.env'), 'worker edit');
  put(join(first.slotPath, 'build/manual.ts'), 'worker draft');
  put(join(first.slotPath, 'build/.turbo/ignored.ts'), 'ignored draft');
  put(join(first.slotPath, 'tracked.txt'), 'staged source');
  await git(first.slotPath, 'add', 'tracked.txt');
  const index = await git(first.slotPath, 'write-tree');
  put(join(first.slotPath, 'tracked.txt'), 'worker source');
  const saved = await pool.releaseSlot(first.leaseId, { saveWipToRef: 'refs/sj/wip/overlay/one' });
  assert.equal(await git(repo.hubDir, 'show', saved.wipRef + ':build/manual.ts'), 'worker draft');
  const ignored = store.db.prepare('SELECT ignoredTree FROM slot_checkpoints WHERE wipRef=?').get(saved.wipRef);
  assert.equal(await git(repo.hubDir, 'show', ignored.ignoredTree + ':build/.turbo/ignored.ts'), 'ignored draft');
  put(join(repo.userLocalPath, '.env'), 'new host value');
  put(join(repo.userLocalPath, '.env.local'), 'new host file');
  const prepareCommand = 'node -e "const fs=require(\'node:fs\');' +
    'if(fs.readFileSync(\'tracked.txt\',\'utf8\')!==\'worker source\')process.exit(2);' +
    'if(fs.readFileSync(\'.env\',\'utf8\')!==\'worker edit\')process.exit(3);' +
    'fs.mkdirSync(\'build/.turbo\',{recursive:true});' +
    'for(const name of [\'build/manual.ts\',\'build/.turbo/ignored.ts\',\'.env\',\'tracked.txt\'])fs.writeFileSync(name,\'generated\');' +
    'require(\'node:child_process\').execFileSync(\'git\',[\'add\',\'tracked.txt\']);' +
    'fs.writeFileSync(\'build/output\',\'prepared\')"';
  const resumed = await pool.acquireSlot({ ...request, restoreWipRef: saved.wipRef, prepareCommand });
  assert.equal(text(join(resumed.slotPath, 'build/output')), 'prepared');
  assert.equal(text(join(resumed.slotPath, 'build/manual.ts')), 'worker draft');
  assert.equal(text(join(resumed.slotPath, 'build/.turbo/ignored.ts')), 'ignored draft');
  assert.equal(text(join(resumed.slotPath, 'tracked.txt')), 'worker source');
  assert.equal(await git(resumed.slotPath, 'write-tree'), index);
  assert.equal(await git(resumed.slotPath, 'show', ':tracked.txt'), 'staged source');
  assert.equal(text(join(resumed.slotPath, '.env')), 'worker edit');
  assert.equal(text(join(resumed.slotPath, '.env.local')), 'new host file');
  const row = store.db.prepare('SELECT manifest FROM slot_file_baselines WHERE leaseId=?').get(resumed.leaseId);
  const baseline = new Map(JSON.parse(row.manifest));
  assert.ok(baseline.has('build/output'));
  assert.ok(!baseline.has('build/manual.ts'));
  assert.ok(!baseline.has('build/.turbo/ignored.ts'));
  assert.ok(!baseline.has('.env'));
  const again = await pool.releaseSlot(resumed.leaseId, { saveWipToRef: 'refs/sj/wip/overlay/two' });
  const last = await pool.acquireSlot({ ...request, restoreWipRef: again.wipRef });
  assert.equal(text(join(last.slotPath, '.env')), 'worker edit');
  assert.equal(text(join(last.slotPath, 'build/manual.ts')), 'worker draft');
  assert.equal(text(join(last.slotPath, 'build/.turbo/ignored.ts')), 'ignored draft');
  assert.equal(text(join(last.slotPath, 'tracked.txt')), 'worker source');
  assert.equal(await git(last.slotPath, 'write-tree'), index);
  assert.equal(existsSync(join(last.slotPath, 'build/output')), false);
  await pool.releaseSlot(last.leaseId, { saveWipToRef: 'refs/sj/wip/overlay/three' });
  assert.deepEqual(store.listRecoverySlots(), []);
});

test('safety WIP restores source under build and tmp and retires only new task branches after a commit', async t => {
  const { pool, store } = fixture(t, 1);
  const request = { ...await repository(store, 'recover'), workRef: 'task' };
  const { hubDir, commitSha } = request;
  await git(hubDir, 'branch', 'sj/task/pre-existing', commitSha);
  const { leaseId, slotPath } = await pool.acquireSlot(request);
  await git(slotPath, 'switch', '-c', 'sj/task/feat');
  put(join(slotPath, 'tracked.txt'), 'committed change');
  await git(slotPath, '-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '-qam', 'work');
  const tip = await git(slotPath, 'rev-parse', 'HEAD');
  assert.notEqual(tip, commitSha);
  put(join(slotPath, 'src/build/compiler.ts'), 'working compiler');
  put(join(slotPath, 'app/tmp/helper.ts'), 'working helper');
  await pool.releaseSlot(leaseId, { scrub: true });
  const ref = 'refs/sj/wip-recovery/' + leaseId;
  assert.equal(await git(hubDir, 'rev-parse', ref + '^1'), tip);
  assert.equal(await git(hubDir, 'show', ref + ':src/build/compiler.ts'), 'working compiler');
  assert.equal(await git(hubDir, 'show', ref + ':app/tmp/helper.ts'), 'working helper');
  assert.equal(await git(hubDir, 'for-each-ref', '--format=%(refname)', 'refs/heads/sj/task/'), 'refs/heads/sj/task/pre-existing');
  assert.equal(await git(slotPath, 'rev-parse', 'HEAD'), commitSha);
  const restored = await pool.acquireSlot({ ...request, restoreWipRef: ref });
  assert.equal(await git(restored.slotPath, 'rev-parse', 'HEAD'), tip);
  assert.equal(text(join(restored.slotPath, 'src/build/compiler.ts')), 'working compiler');
  assert.equal(text(join(restored.slotPath, 'app/tmp/helper.ts')), 'working helper');
  await git(restored.slotPath, 'switch', '-c', 'sj/task/feat');
  await pool.releaseSlot(restored.leaseId, { saveWipToRef: 'refs/sj/wip/task/rework', scrub: true });
  assert.equal(await git(hubDir, 'for-each-ref', '--format=%(refname)', 'refs/heads/sj/task/'), 'refs/heads/sj/task/pre-existing');
  assert.deepEqual(store.listRecoverySlots(), []);
});

test('a failed release stops the heartbeat and refuses to scrub changes newer than the saved checkpoint', async t => {
  const { store, pool } = fixture(t, 1);
  const request = { ...await repository(store, 'late-edit'), workRef: 'late' };
  const start = t.mock.method(globalThis, 'setInterval');
  const stop = t.mock.method(globalThis, 'clearInterval');
  const { leaseId, slotPath } = await pool.acquireSlot(request);
  const timer = start.mock.calls.find(call => call.arguments[1] === Math.floor(pool.leaseMs / 3))?.result;
  assert.ok(timer);
  const file = join(slotPath, 'tracked.txt');
  put(file, 'checkpoint');
  const saved = await pool.saveSlotWip(leaseId, 'refs/sj/wip/late/first');
  put(file, 'newer edit');
  await assert.rejects(pool.releaseSlot(leaseId, { saved, scrub: true }), /又有改动/);
  assert.equal(store.listRecoverySlots()[0].status, 'recovery-required');
  assert.ok(stop.mock.calls.some(call => call.arguments[0] === timer));
  assert.equal(text(file), 'newer edit');
  assert.equal(await git(request.hubDir, 'show', saved.wipRef + ':tracked.txt'), 'checkpoint');
  const retry = await pool.releaseSlot(leaseId, { saveWipToRef: 'refs/sj/wip/late/second', scrub: true });
  assert.equal(await git(request.hubDir, 'show', retry.wipRef + ':tracked.txt'), 'newer edit');
  assert.deepEqual(store.listRecoverySlots(), []);
});

test('ten branch/build/release cycles preserve dependencies and clear outputs, locks and a tagged subprocess', async t => {
  const { pool, store } = fixture(t, 1);
  const request = { ...await repository(store, 'ten'), workRef: 'work-1' };
  let original;
  for (let round = 0; round < 10; ++round) {
    const lease = await pool.acquireSlot(request), dir = lease.slotPath;
    assert.equal(lease.slotIndex, 0);
    assert.equal(lease.fence, round + 1);
    if (!round) {
      for (const folder of ['node_modules', '.venv', 'venv']) put(join(dir, folder, 'keep'), 'cached');
      original = lstatSync(join(dir, 'node_modules')).ino;
    }
    assert.equal(lstatSync(join(dir, 'node_modules')).ino, original);
    await git(dir, 'switch', '-c', 'sj/work-1/feat');
    for (const output of ['dist/bundle.js', 'coverage/index.html', '.eslintcache', 'test-temp/a.tmp']) put(join(dir, output), 'generated');
    let child, exit;
    if (!round) {
      put(join(await git(dir, 'rev-parse', '--absolute-git-dir'), 'index.lock'), '');
      child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: dir, env: lease.env, stdio: 'ignore' });
      exit = once(child, 'exit');
      await once(child, 'spawn');
    }
    try {
      assert.equal(await pool.releaseSlot(lease.leaseId, { scrub: true }), true);
      if (child) {
        await Promise.race([exit, delay(1000, undefined, { ref: false })]);
        assert.ok(child.signalCode !== null || child.exitCode !== null, 'release must stop the tagged process');
      }
    } finally { if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
    if (child) await exit;
    const state = inspectGitWorktreeState(dir);
    assert.equal(state.branch, null);
    assert.equal(state.head, request.commitSha);
    assert.ok(!state.dirty && !state.hasIndexLock);
    for (const name of ['dist', 'coverage', '.eslintcache', 'test-temp']) assert.equal(existsSync(join(dir, name)), false);
    for (const folder of ['node_modules', '.venv', 'venv']) assert.equal(text(join(dir, folder, 'keep')), 'cached');
    assert.equal(text(join(dir, '.sj-env-key')), lease.envKey);
    assert.deepEqual(store.listRecoverySlots(), []);
  }
});

test('expired, dead and reused process waiters behind a live head no longer take queue capacity', t => {
  const { store } = fixture(t);
  const expires = Date.now() + 60_000;
  const first = store.queueSlot('queue', expires, 2);
  const stale = store.queueSlot('queue', expires, 2);
  assert.throws(() => store.queueSlot('queue', expires, 2), { code: 'SLOT_QUEUE_FULL' });
  store.db.prepare('UPDATE slot_waiters SET expiresAt=? WHERE id=?').run(Date.now() - 1, stale.id);
  const dead = 2_147_483_646;
  store.db.prepare('INSERT INTO process_owners(pid,ownerStartedAt) VALUES (?,?)').run(dead, 123);
  const insert = store.db.prepare('INSERT INTO slot_waiters(projectKey,pid,ownerStartedAt,expiresAt) VALUES (?,?,?,?)');
  insert.run('queue', dead, 123, expires);
  insert.run('queue', process.pid, 1, expires);
  const next = store.queueSlot('queue', expires, 2);
  assert.equal(next.position, 2);
  assert.equal(store.slotWaitPosition('queue', next.id), 2);
  assert.deepEqual(store.db.prepare('SELECT id FROM slot_waiters ORDER BY id').all().map(row => row.id), [first.id, next.id]);
  for (const { id } of [first, next]) store.cancelSlotWait(id);
});

test('a two-slot queue issues six leases FIFO, handles timeout and removes cancelled waiters', async t => {
  const { pool, store } = fixture(t);
  const repo = await repository(store, 'queue');
  const positions = [], issued = [];
  const request = index => ({ ...repo, workRef: 'w-' + index, waitForSlot: true, queueTimeoutMs: 15000,
    onQueueWait: event => positions.push([index, event.position, event.waitedMs]) });
  const first = await Promise.all([0, 1].map(index => pool.acquireSlot(request(index))));
  const queue = [2, 3, 4, 5].map(i => pool.acquireSlot(request(i)).then(lease => { issued.push(i); return lease; }));
  const abort = new AbortController();
  const cancelled = pool.acquireSlot({ ...request(6), signal: abort.signal });
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(pool.acquireSlot({ ...request(7), queueTimeoutMs: 30 }), { code: 'SLOT_QUEUE_TIMEOUT' });
  await assert.rejects(pool.acquireSlot({ ...request(8), queueTimeoutMs: 0 }), { code: 'SLOT_POOL_BUSY' });
  assert.deepEqual(positions.slice(0, 4).map(([i, p]) => [i, p]), [[2, 1], [3, 2], [4, 3], [5, 4]]);
  let current = first[0];
  for (const next of queue) {
    await pool.releaseSlot(current.leaseId);
    current = await next;
  }
  assert.deepEqual(issued, [2, 3, 4, 5]);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM slot_waiters').get().n, 0);
  await Promise.all([current, first[1]].map(item => pool.releaseSlot(item.leaseId)));
});

function worker(options, name, file, execute = async args => args.file_path) {
  return executeWorkerTool({ workspace: options.ticketDir, instanceId: options.instanceId, ticketId: options.ticketId,
    assignmentId: options.assignmentId, name, args: { file_path: file }, check() {}, skills: [], definition: { execute }, execution: {} });
}

test('R07 detaches before release, denies the old worker, and restores staged, unstaged and untracked bytes onto slot 1', async t => {
  const { mounts, root, store, pool } = fixture(t);
  const repo = await repository(store, 'pause', { 'deleted.txt': 'keep until staged deletion' });
  const request = id => ({ ...roles, ...repo, workRef: 'work-' + id, ticketId: id, assignmentId: 'job-' + id, ticketDir: join(root, id) });
  const a = request('A'), b = request('B');
  const first = await mounts.mountTicketSlots(a);
  const slot0 = first.leases[0].slotPath;
  assert.equal(realpathSync(first.repo), slot0);
  if (process.platform !== 'win32') assert.equal(lstatSync(join(a.ticketDir, leaseFile)).mode & 0o777, 0o600);
  assert.deepEqual(manifest(a.ticketDir).leases, first.leases);
  await assert.rejects(pool.releaseSlot(first.leases[0].leaseId), /还在运行/);
  const proof = { ...first.leases[0], workRef: a.workRef, projectKey: a.projectKey };
  assert.equal(store.isSlotActive(proof), true);
  assert.equal(store.isSlotActive({ ...proof, fence: proof.fence + 1 }), false);
  put(join(a.ticketDir, 'report.md'), 'permanent');
  put(join(first.repo, 'tracked.txt'), 'index');
  await git(first.repo, 'add', 'tracked.txt');
  await git(first.repo, 'rm', 'deleted.txt');
  put(join(first.repo, 'tracked.txt'), 'working');
  put(join(first.repo, 'draft', 'untracked name.txt'), Buffer.from([0, 1, 2, 255]));
  const changes = await git(first.repo, 'status', '--porcelain=v1', '-zuall');
  assert.equal(await worker(a, 'write', 'repo/new'), join(slot0, 'new'));
  await assert.rejects(worker({ ...a, ticketId: 'B' }, 'read', 'repo/tracked.txt'));
  await assert.rejects(worker(a, 'write', leaseFile));
  const launch = workerShellAccess({ ...a, workspace: a.ticketDir, args: { workdir: 'repo' } });
  assert.equal(launch.env.SUPERJARVIS_SLOT_LEASE_ID, first.leases[0].leaseId);
  const original = pool.releaseSlot.bind(pool);
  pool.releaseSlot = (id, opts) => {
    assert.equal(existsSync(first.repo), false);
    return original(id, opts);
  };
  const saving = mounts.unmountTicketSlots(a.ticketDir, { saveWipEpoch: 1 });
  assert.throws(launch.check);
  launch.finish();
  const paused = await saving;
  pool.releaseSlot = original;
  assert.equal(paused.checkpoints[0].wipRef, 'refs/sj/wip/work-A/1');
  assert.equal(await git(repo.hubDir, 'rev-parse', paused.checkpoints[0].wipRef), paused.checkpoints[0].wipCommitSha);
  assert.equal(await git(repo.userLocalPath, 'rev-parse', 'HEAD'), repo.commitSha);
  const second = await mounts.mountTicketSlots(b);
  assert.equal(second.leases[0].slotPath, slot0);
  assert.ok(second.leases[0].fence > first.leases[0].fence);
  assert.equal(text(join(second.repo, 'tracked.txt')), 'pause');
  assert.equal(existsSync(join(second.repo, 'draft')), false);
  put(join(second.repo, 'tracked.txt'), 'B only');
  put(join(second.repo, 'private.txt'), 'B secret');
  await assert.rejects(worker(a, 'read', join(slot0, 'tracked.txt')));
  await assert.rejects(worker(a, 'write', 'repo/tracked.txt'));
  assert.throws(() => workerShellAccess({ ...a, workspace: a.ticketDir, args: { workdir: slot0 } }));
  const resumed = await mounts.remountTicketSlots(a);
  assert.equal(resumed.ticketDir, first.ticketDir);
  assert.equal(resumed.repo, first.repo);
  assert.match(realpathSync(first.repo), /slot-1$/);
  assert.equal(await git(resumed.repo, 'status', '--porcelain=v1', '-zuall'), changes);
  assert.equal(await git(resumed.repo, 'show', ':tracked.txt'), 'index');
  assert.equal(text(join(first.repo, 'tracked.txt')), 'working');
  assert.deepEqual(readFileSync(join(first.repo, 'draft/untracked name.txt')), Buffer.from([0, 1, 2, 255]));
  assert.equal(existsSync(join(first.repo, 'private.txt')), false);
  assert.equal(text(join(a.ticketDir, 'report.md')), 'permanent');
  await assert.rejects(worker(a, 'read', join(slot0, 'private.txt')));
  assert.equal(text(join(second.repo, 'tracked.txt')), 'B only');
  await Promise.all([a, b].map(item => mounts.unmountTicketSlots(item.ticketDir, { saveWipEpoch: 2 })));
  assert.deepEqual(store.listRecoverySlots(), []);
});

test('multi-repo mounts preserve the default alias, enforce read-only files and prepare every warm lease exactly once', async t => {
  const { mounts, store, root, pool } = fixture(t);
  const skills = await repository(store, 'skills', { 'package.json': '{"dependencies":{"never-install":"*"}}' });
  const system = await repository(store, 'system');
  const ticketDir = join(root, 'ticket'), source = { ticketDir, ...roles, workRef: 'work', ticketId: 'test',
    repositories: [{ ...skills, alias: 'skills', lightweightReadOnly: true, repoAccessRole: 'read-verify' },
      { ...system, alias: 'system', isDefault: true, repoAccessRole: 'branch-write' }],
    prepareCommand: 'node -e "require(\'node:fs\').writeFileSync(\'.eslintcache\', process.env.SUPERJARVIS_SLOT_LEASE_ID)"' };
  let paths;
  for (let round = 0; round < 2; round++) {
    const mounted = await mounts.mountTicketSlots(source);
    const current = mounted.leases.map(l => l.slotPath);
    if (paths) assert.deepEqual(current, paths);
    paths = current;
    assert.equal(realpathSync(mounted.repo), realpathSync(join(ticketDir, 'repos/system')));
    assert.equal(text(join(mounted.repo, 'tracked.txt')), 'system');
    for (const lease of mounted.leases) {
      const path = join(ticketDir, 'repos', lease.alias);
      assert.equal(text(join(path, 'tracked.txt')), lease.alias);
      assert.equal(text(join(path, '.eslintcache')), lease.leaseId);
      const rows = store.db.prepare('SELECT * FROM slot_preparations WHERE leaseId=?').all(lease.leaseId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status, 'completed');
      assert.equal(rows[0].commitSha, lease.commitSha);
    }
    assert.equal(existsSync(join(ticketDir, 'repos/skills/node_modules')), false);
    const expected = join(realpathSync(join(ticketDir, 'repos/skills')), 'tracked.txt');
    assert.equal(await worker(source, 'read', 'repos/skills/tracked.txt'), expected);
    await assert.rejects(worker(source, 'edit', 'repos/skills/tracked.txt'), /只能读取/);
    assert.equal(await worker(source, 'write', 'repo/build.txt'), join(realpathSync(mounted.repo), 'build.txt'));
    if (round) {
      const release = pool.releaseSlot.bind(pool);
      pool.releaseSlot = (id, options) => {
        if (id === mounted.leases[0].leaseId) throw new Error('Interrupted release');
        return release(id, options);
      };
      try { await assert.rejects(mounts.unmountTicketSlots(ticketDir), AggregateError); }
      finally { pool.releaseSlot = release; }
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM slot_leases WHERE leaseId IS NOT NULL').get().n, 1);
    }
    await mounts.unmountTicketSlots(ticketDir);
    assert.ok(!existsSync(mounted.repo) && !existsSync(join(ticketDir, 'repos/system')) && !existsSync(join(ticketDir, 'repos/skills')));
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM slot_preparations').get().n, 4);
  assert.deepEqual(store.listRecoverySlots(), []);
});

test('a partial mount survives a failed cleanup and releases its only remaining lease on the next organization stop', async t => {
  const { pool, mounts, root, store } = fixture(t, 1);
  const repositories = await Promise.all(['first', 'second'].map(async alias => ({ ...await repository(store, alias), alias })));
  const request = { ...roles, repositories, ticketDir: join(root, 'ticket'), ticketId: 'T', assignmentId: 'A', workRef: 'partial' };
  const acquire = pool.acquireSlot.bind(pool);
  const acquisitions = t.mock.method(pool, 'acquireSlot', async options => {
    if (options.projectKey === 'second') throw new Error('second checkout failed');
    return acquire(options);
  });
  const release = t.mock.method(pool, 'releaseSlot', async () => { throw new Error('temporary release failure'); });
  const active = () => store.db.prepare('SELECT leaseId FROM slot_leases WHERE leaseId IS NOT NULL').all();
  try {
    await assert.rejects(mounts.mountTicketSlots(request), error => error instanceof AggregateError
      && error.errors[0].message === 'second checkout failed' && error.errors[1].errors[0].message === 'temporary release failure');
    assert.equal(active().length, 1);
    assert.equal(release.mock.calls[0].arguments[0], active()[0].leaseId);
    assert.equal(existsSync(join(request.ticketDir, 'repo')), false);
    await assert.rejects(mounts.releaseInstance(request.instanceId), AggregateError);
  } finally { acquisitions.mock.restore(); release.mock.restore(); }
  await mounts.releaseInstance(request.instanceId);
  assert.deepEqual(active(), []);
  assert.equal(store.db.prepare('SELECT mountId FROM ticket_workspaces WHERE ticketDir=?').get(request.ticketDir).mountId, null);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM ticket_slot_links').get().n, 0);
  const mounted = await mounts.mountTicketSlots(request);
  assert.equal(mounted.leases.length, 2);
  await mounts.close();
  assert.deepEqual(active(), []);
  assert.equal(existsSync(mounted.repo), false);
  assert.deepEqual(store.listRecoverySlots(), []);
});

test('a blocked second repository leaves a resumable journal, all link pins and no live leases', async t => {
  const { mounts, pool, root, store } = fixture(t, 1);
  const repositories = await Promise.all(['one', 'two'].map(async alias =>
    ({ ...await repository(store, alias, { '.gitignore': 'build/\n' }), alias, repoAccessRole: 'branch-write' })));
  const input = { ...roles, repositories, ticketDir: join(root, 'ticket'), ticketId: 'T', assignmentId: 'A', workRef: 'suspend' };
  const first = await mounts.mountTicketSlots(input);
  for (const lease of first.leases) put(join(lease.slotPath, 'build/manual-draft.ts'), 'draft-' + lease.alias);
  const lock = join(await git(first.leases[1].slotPath, 'rev-parse', '--absolute-git-dir'), 'index.lock');
  mkdirSync(lock); // Unknown lock type. Neither clear it nor overwrite the index.
  await assert.rejects(mounts.unmountTicketSlots(input.ticketDir, { saveWipEpoch: 1 }));
  assert.equal(existsSync(first.repo), false);
  const count = table => store.db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  assert.equal(count('ticket_slot_links'), 3);
  assert.equal(store.db.prepare('SELECT 1 FROM slot_leases WHERE leaseId IS NOT NULL').get(), undefined);
  assert.equal(store.listRecoverySlots().length, 2);
  const journal = store.db.prepare('SELECT checkpoints FROM ticket_suspend_journal WHERE ticketDir=?').get(input.ticketDir);
  assert.deepEqual(JSON.parse(journal.checkpoints).map(item => item.leaseId), [first.leases[0].leaseId]);
  pool.close(); // Recovery must not need the original heartbeat timers or mount maps.
  rmSync(lock, { recursive: true });
  const restarted = new WorkspaceAllocator({ dataRoot: store.dataRoot, tmutil: false, maxSlots: 1 });
  try {
    const resumed = await restarted.remountTicketSlots(input);
    assert.equal(count('ticket_suspend_journal'), 0);
    assert.equal(count('slot_checkpoints'), 2);
    assert.equal(count('ticket_slot_links'), 3);
    for (const lease of resumed.leases) {
      assert.equal(text(join(lease.slotPath, 'build/manual-draft.ts')), 'draft-' + lease.alias);
      assert.ok(!first.leases.some(item => item.leaseId === lease.leaseId));
    }
  } finally { await restarted.close(); }
  assert.equal(count('ticket_slot_links'), 0);
});

test('multi-repo publication exposes no partial handoff and retries the saved trees after a failed second revision', async t => {
  const { mounts, pool, root, store } = fixture(t, 1);
  const repositories = await Promise.all(['one', 'two'].map(async alias =>
    ({ ...await repository(store, alias), alias, repoAccessRole: 'branch-write' })));
  const request = { ...roles, repositories, ticketDir: join(root, 'ticket'), ticketId: 'T', assignmentId: 'A', workRef: 'publish' };
  const mounted = await mounts.mountTicketSlots(request);
  for (const { alias } of repositories) put(join(request.ticketDir, 'repos', alias, 'tracked.txt'), 'draft-' + alias);
  const finalize = () => mounts.releaseTicketWorkspace({ ...request, outcome: 'completed', finalize: true });
  const row = () => store.db.prepare('SELECT checkpoint,mountId FROM ticket_workspaces WHERE ticketDir=?').get(request.ticketDir);
  const handoffs = () => store.db.prepare('SELECT coordinates FROM workspace_code_handoffs WHERE workRef=?').all(request.workRef);
  const before = row();
  const save = pool.saveSlotWip.bind(pool);
  const interrupted = t.mock.method(pool, 'saveSlotWip', async (leaseId, ref) => {
    if (leaseId === mounted.leases[1].leaseId) throw new Error('second checkpoint interrupted');
    return save(leaseId, ref);
  });
  try { await assert.rejects(finalize(), /second checkpoint interrupted/); }
  finally { interrupted.mock.restore(); }
  assert.deepEqual(row(), before);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM slot_checkpoints').get().n, 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM slot_leases WHERE leaseId IS NOT NULL').get().n, 2);
  assert.deepEqual(handoffs(), []);
  const publish = store.publishRevision.bind(store);
  const fault = t.mock.method(store, 'publishRevision', async input => {
    if (input.repoKey === 'two') throw new Error('failed to publish second revision');
    return publish(input);
  });
  try { await assert.rejects(finalize(), /failed to publish second revision/); }
  finally { fault.mock.restore(); }
  assert.ok(row().mountId);
  const saved = JSON.parse(row().checkpoint);
  assert.equal(saved.length, 2);
  assert.deepEqual(handoffs(), []);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM workspace_finalizations').get().n, 0);
  assert.equal(store.listRevisions(request.workRef).length, 1);
  const result = await finalize();
  assert.equal(result.managed, true);
  assert.equal(row().mountId, null);
  assert.equal(handoffs().length, 1);
  assert.deepEqual(JSON.parse(handoffs()[0].coordinates).codeCoordinates, result.codeCoordinates);
  for (const { alias, hubDir } of repositories) {
    const item = result.codeCoordinates.find(value => value.alias === alias);
    assert.equal(item.headSha, saved.find(entry => entry.alias === alias).wipCommitSha);
    assert.equal(await git(hubDir, 'show', item.headSha + ':tracked.txt'), 'draft-' + alias);
  }
  assert.equal((await finalize()).managed, true, 'retry after lost confirmation');
  assert.equal((await mounts.releaseTicketWorkspace({ ...request, assignmentId: 'another', finalize: true })).managed, false);
  assert.equal(store.listRevisions(request.workRef).length, 2);
  assert.equal(handoffs().length, 1);
});

test('registered GitHub sources coexist with required local repositories without bypassing a denied registration', () => {
  const local = { alias: 'system', kind: 'git', localPath: '/projects/system', required: true };
  const linked = { alias: 'old-skills', kind: 'git', remoteUrl: 'git@github.com:acme/skills.git', required: true };
  const registered = { alias: 'skills', repoId: 'r1', remoteUrl: 'https://github.com/acme/skills.git', slug: 'acme/skills' };
  const merge = (sources, permitted = [registered]) => mergeGitSources(sources, [registered], permitted, { sources });
  const { sources, multi } = merge([local, linked]);
  assert.equal(multi, true);
  assert.equal(sources.length, 2);
  assert.deepEqual(sources.find(item => item.alias === 'system'), local);
  assert.equal(sources.find(item => item.repoId === 'r1').registered, true);
  assert.throws(() => merge([local, linked], []), /权限/);
  assert.throws(() => merge([{ ...local, localPath: undefined }, linked]), /仓库/);
});

test('remote synchronization wins over a stale checkout and offline fallback still checks the pinned SHA', async t => {
  const { root, store } = fixture(t);
  const local = await repository(store, 'stale');
  const remoteUrl = join(root, 'upstream');
  await git(root, 'clone', '--quiet', local.userLocalPath, remoteUrl);
  put(join(remoteUrl, 'tracked.txt'), 'remote');
  await git(remoteUrl, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qam', 'remote update');
  const remote = await git(remoteUrl, 'rev-parse', 'HEAD');
  const context = { signal: new AbortController().signal };
  const sync = (hub, pinned) => synchronize(hub, { ...local, remoteUrl }, undefined, context, pinned);
  assert.equal((await sync(local.hubDir)).headSha, remote);
  renameSync(remoteUrl, remoteUrl + '-offline');
  const cached = await sync(local.hubDir);
  assert.equal(cached.headSha, remote);
  assert.equal(cached.offlineFallback, true);
  assert.ok(cached.warning);
  const fresh = await ensureBareHub(store.dataRoot, 'fresh');
  const fallback = await sync(fresh, { baseSha: local.commitSha, headSha: local.commitSha });
  assert.equal(fallback.headSha, local.commitSha);
  assert.equal(fallback.offlineFallback, true);
  assert.ok(fallback.warning);
  await assert.rejects(sync(fresh, { baseSha: local.commitSha, headSha: remote }));
});

test('registered fetch prunes a deleted remote branch without using a stale pin or removing other repositories’ refs', async t => {
  const { store } = fixture(t);
  const { userLocalPath, hubDir, commitSha } = await repository(store, 'registered-fetch');
  const remoteUrl = pathToFileURL(userLocalPath).href;
  await git(userLocalPath, 'branch', 'release', 'main');
  const active = new Set();
  const broker = {
    url: remoteUrl, gitUrl: () => remoteUrl,
    issueLease(grant) {
      assert.equal(grant.repoAccessRole, 'read-verify');
      active.add(grant.runId);
      return grant.runId;
    },
    revokeLease(token) { assert.ok(active.delete(token)); },
  };
  const context = { instanceId: 'reader', workRef: 'fetch', signal: new AbortController().signal };
  const repo = { repoId: 'first', registered: true, alias: 'app', remoteUrl, defaultBranch: 'release',
    defaultBranchSource: 'explicit', userOriginGrant: 'read-verify', birthRepoGrant: 'read-verify' };
  const pin = { headSha: commitSha, baseSha: commitSha, branch: 'release' };
  const sync = (source, pinned) => synchronize(hubDir, source, broker, context, pinned);
  const refs = async () => (await git(hubDir, 'for-each-ref', '--format=%(refname)', 'refs/sj-upstream'))
    .split('\n').filter(ref => ref.endsWith('/release'));
  assert.equal((await sync(repo, pin)).headSha, commitSha);
  const [first] = await refs();
  assert.ok(first);
  const other = { ...repo, repoId: 'second', defaultBranch: 'feature', defaultBranchSource: 'guessed' };
  assert.equal((await sync(other)).headSha, commitSha);
  assert.equal(other.defaultBranch, 'main');
  assert.equal(other.defaultBranchSource, 'remote');
  const remaining = (await refs()).filter(ref => ref !== first);
  assert.equal(remaining.length, 1);
  await git(userLocalPath, 'branch', '-d', 'release');
  await assert.rejects(sync(repo), /远程仓库没有指定的分支/);
  await assert.rejects(sync({ ...repo, defaultBranch: 'main' }, pin), /远程仓库没有指定的分支/);
  assert.deepEqual(await refs(), remaining);
  assert.equal(active.size, 0);
});

async function authenticatedRegistry(t) {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sj-registry-')));
  const peer = { principal: { kind: 'owner', id: 'workspace-owner' } };
  const routes = new Map();
  const runtime = new JarvisRuntime({
    on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} },
    connection: { requestRejection: req => req.rejection, browserPeer: peer, admit: () => ({ peer }) },
    webServer: { port: 43080, register(route) { routes.set(route.path, route.handler); } },
  }, { workspace: root, dataFile: join(root, 'host.sqlite'), workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false } });
  t.after(async () => {
    try { await runtime.close(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
  });
  const request = async (method, input, { url = '/jarvis/api/repo-registry', csrf, rejection, origin = 'http://localhost:43080' } = {}) => {
    const result = {};
    await routes.get(url)({
      method, url, rejection, headers: { host: 'localhost:43080', origin,
        'content-type': 'application/json', 'x-jarvis-csrf': csrf },
      async *[Symbol.asyncIterator]() { yield JSON.stringify(input); },
    }, { writeHead(status) { result.status = status; }, end(body) { result.body = JSON.parse(body); } });
    return result;
  };
  const { body: { csrf } } = await request('GET');
  assert.ok(csrf);
  const save = projectRepository => request('POST', { projectRepository }, { csrf });
  return { runtime, root, request, csrf, save };
}

test('an authenticated owner can resolve a remote operation conflict with the original observation preserved', async t => {
  const { runtime, request, csrf } = await authenticatedRegistry(t);
  const ledger = runtime.externalOperationLedger;
  const resolve = t.mock.method(ledger, 'resolveConflict');
  const { operationId } = ledger.prepareOperation({ idempotencyKey: 'push-ticket', kind: 'git_push',
    orgId: 'writer', workRef: 'work', runId: 'run', assignmentId: 'assignment', repoId: 'repo',
    targetRef: 'refs/heads/sj/work/main', authorityRevision: 1, executionEpoch: 1,
    expectedBefore: { headSha: 'old', baseSha: 'main' }, expectedAfter: { headSha: 'new', baseSha: 'main' } });
  ledger.markSubmitted(operationId);
  ledger.clearSending(operationId);
  const conflict = await ledger.reconcileOperation(operationId, () => ({ headSha: 'new', baseSha: 'moved' }));
  assert.equal(conflict.state, 'conflict');
  const url = '/jarvis/api/repo-registry/operations/resolve';
  const input = { operationId, status: 'applied', note: 'Confirmed the new commit', resolvedBy: 'forged', evidence: { headSha: 'new' } };
  const post = options => request('POST', input, { url, csrf, ...options });
  assert.equal((await post({ rejection: 401 })).status, 401);
  assert.equal((await post({ origin: 'https://unrelated.example' })).status, 403);
  assert.equal((await post({ csrf: 'bad' })).status, 403);
  runtime.inFlightOperations.add(operationId);
  assert.equal((await post()).status, 409);
  runtime.inFlightOperations.delete(operationId);
  assert.equal(resolve.mock.callCount(), 0);
  assert.deepEqual(ledger.getOperation(operationId), conflict);
  assert.deepEqual(await post(), { status: 200, body: { ok: true, operationId, state: 'observed' } });
  assert.equal(resolve.mock.callCount(), 1);
  assert.deepEqual(resolve.mock.calls[0].arguments, [operationId, {
    status: input.status, note: input.note, evidence: input.evidence, resolvedBy: 'workspace-owner',
  }]);
  const settled = ledger.getOperation(operationId);
  assert.equal(settled.resolution.resolvedBy, 'workspace-owner');
  assert.deepEqual(settled.result, conflict.result);
});

test('project settings, the authenticated repository route and the allocator reject a ninth repository', async t => {
  const { runtime, root, save } = await authenticatedRegistry(t);
  const repositories = Array.from({ length: 9 }, (_, index) => ({ alias: 'app-' + index, slug: 'test/app-' + index }));
  assert.equal(normalizeProjectAssets({ repositories: repositories.slice(0, 8) }).repositories.length, 8);
  assert.throws(() => normalizeProjectAssets({ repositories }), /8/);
  assert.throws(() => normalizeProjectAssets({ repositories: repositories.slice(0, 8),
    sources: [{ alias: 'extra', kind: 'git', localPath: root }] }), /8/);
  for (const [index, repo] of repositories.entries()) {
    const response = await save({ ...repo, projectId: 'max', repoId: repo.alias });
    if (index < 8) assert.equal(response.status, 200, JSON.stringify(response.body));
    else {
      assert.equal(response.status, 400);
      assert.match(response.body.error, /8/);
    }
  }
  assert.equal(runtime.repoRegistry.listProjectRepositories('max').length, 8);
  const allocator = new WorkspaceAllocator({ pool: runtime.warmSlotPool });
  await assert.rejects(allocator.mountTicketSlots({ ...roles, ticketDir: join(root, 'ticket'), ticketId: 'T',
    workRef: 'max', repositories: repositories.map(repo => ({ ...repo, repoId: repo.alias })) }), /8/);
  assert.equal(runtime.workspaceHub.db.prepare('SELECT 1 FROM slot_leases').get(), undefined);
});

test('repository coordinate fields reject malformed and oversized values before saving or leasing', async t => {
  const { root, mounts, pool } = fixture(t);
  const acquire = t.mock.method(pool, 'acquireSlot');
  const valid = { alias: 'a'.repeat(200), slug: 'org/' + 'r'.repeat(296), defaultBranch: 'b'.repeat(255) };
  assert.doesNotThrow(() => normalizeProjectAssets({ repositories: [valid] }));
  const badAliases = ['', valid.alias + 'x', ' leading', 'trailing ', 'trailing.', 'bad\u0001alias', 'bad\ud800',
    ...[...'/\\:*?"<>|'].map(char => 'a' + char + 'b')];
  for (const invalid of [...badAliases.map(alias => ({ alias })), { slug: valid.slug + 'x' }, { defaultBranch: valid.defaultBranch + 'x' }]) {
    const repo = { alias: 'main', slug: 'org/app', ...invalid };
    const message = /别名|仓库地址|分支/;
    assert.throws(() => normalizeProjectAssets({ repositories: [repo] }), message);
    if (!invalid.slug) assert.throws(() => normalizeProjectAssets({
      sources: [{ kind: 'git', alias: 'main', localPath: root, ...invalid }],
    }), message);
    await assert.rejects(mounts.mountTicketSlots({ ...roles, ticketDir: join(root, 'bad'), ticketId: 'bad',
      workRef: 'bad', repositories: [{ repoId: 'app', ...repo }] }), message);
  }
  assert.equal(acquire.mock.callCount(), 0);
});

test('R6-P1-05 local fetch prunes vanished branches, isolates HEAD and rejects invalid explicit branch names', async t => {
  const { root, store, mounts, pool } = fixture(t);
  const repo = await repository(store, 'prune');
  const { hubDir, userLocalPath, commitSha } = repo;
  const ref = name => git(hubDir, 'show-ref', '--verify', '--hash', name);
  assert.equal(await ref('refs/sj-local-meta/HEAD'), commitSha);
  await assert.rejects(ref('refs/sj-local/HEAD'));
  await git(userLocalPath, 'branch', 'obsolete');
  await syncLocalRepo(hubDir, userLocalPath);
  assert.equal(await ref('refs/sj-local/obsolete'), commitSha);
  await git(userLocalPath, 'branch', '-d', 'obsolete');
  await assert.rejects(synchronize(hubDir, { userLocalPath, defaultBranch: 'refs/heads/obsolete' },
    undefined, { signal: new AbortController().signal }), /分支/);
  await assert.rejects(ref('refs/sj-local/obsolete'));
  assert.equal(await ref('refs/sj-local-meta/HEAD'), commitSha);
  assert.equal(await ref('refs/sj-local/main'), commitSha);
  const acquire = t.mock.method(pool, 'acquireSlot');
  for (const defaultBranch of ['HEAD', 'refs/heads/HEAD', '', 'a..b', 'a~', 'x^2', 'x:y', 'a?', 'a*', 'a[',
    'a\\b', '@{1}', '/main', 'main/', 'x.lock', 'x.lock/y', 'a//b', 'a/.b', '-x', 'a\nb', 'a b', 'x.']) {
    assert.throws(() => normalizeDefaultBranch(defaultBranch), /分支/);
    await assert.rejects(mounts.mountTicketSlots({ ...roles, ...repo, defaultBranch, ticketId: 'invalid',
      ticketDir: join(root, 'invalid'), workRef: 'invalid' }), /分支/);
  }
  assert.equal(acquire.mock.callCount(), 0);
});

test('R5-P1-08/09 legacy full refs select main even on another checkout and never rewrite unchanged registry records', async t => {
  const { store } = fixture(t);
  const { userLocalPath, hubDir, commitSha } = await repository(store, 'branch-normalization');
  await git(userLocalPath, 'switch', '-c', 'local-only');
  put(join(userLocalPath, 'tracked.txt'), 'not main');
  await git(userLocalPath, '-c', 'user.name=Tester', '-c', 'user.email=test@example.org', 'commit', '-qam', 'local change');
  const defaultBranch = 'refs/heads/main';
  const local = await synchronize(hubDir, { userLocalPath, defaultBranch }, undefined, { signal: new AbortController().signal });
  assert.equal(local.headSha, commitSha);
  assert.equal(await git(hubDir, 'rev-parse', 'refs/sj-local/main'), commitSha);
  const legacy = { sources: [{ alias: 'sdk', kind: 'git', localPath: userLocalPath, defaultBranch }],
    repositories: [{ alias: 'app', slug: 'org/app', defaultBranch }, { alias: 'sdk', slug: 'org/sdk' }] };
  const normalized = normalizeProjectAssets(legacy);
  assert.equal(normalized.sources[0].defaultBranch, 'main');
  assert.equal(normalized.repositories[0].defaultBranch, 'main');
  const { runtime } = await authenticatedRegistry(t);
  const hub = runtime.workspaceHub, projectKey = 'legacy-branches';
  hub.saveProjectAssets({ projectKey, ...legacy });
  const rows = () => runtime.repoRegistry.listProjectRepositories(projectKey).map(
    ({ alias, defaultBranch, defaultBranchSource, updatedAt }) => ({ alias, defaultBranch, defaultBranchSource, updatedAt }));
  const before = rows();
  assert.equal(before.length, 2);
  assert.ok(before.every(row => row.defaultBranch === 'main' && row.defaultBranchSource === 'explicit'));
  const writes = t.mock.method(runtime.repoRegistry, 'upsertProjectRepository');
  await delay(5);
  hub.repositories.syncProject(projectKey, legacy);
  hub.repositories.refreshProjects();
  assert.equal(writes.mock.callCount(), 0);
  assert.deepEqual(rows(), before);
});

test('explicit project branches survive remote discovery while omitted branches follow the remote', async t => {
  const { runtime, root } = await authenticatedRegistry(t);
  const hub = runtime.workspaceHub;
  const assets = { projectKey: 'branches',
    sources: [{ alias: 'sdk', kind: 'git', localPath: root, defaultBranch: 'stable' }],
    repositories: [{ alias: 'app', slug: 'org/app', defaultBranch: 'main' },
      { alias: 'sdk', slug: 'org/sdk' }, { alias: 'docs', slug: 'org/docs' }] };
  const branches = () => Object.fromEntries(runtime.repoRegistry.listProjectRepositories('branches')
    .map(repo => [repo.alias, [repo.defaultBranch, repo.defaultBranchSource]]));
  hub.saveProjectAssets(assets);
  // The registry normalizes the discovery placeholder to a usable branch,
  // while retaining the distinction between a guess and an explicit choice.
  assert.deepEqual(branches(), { app: ['main', 'explicit'], sdk: ['stable', 'explicit'], docs: ['main', 'guessed'] });
  for (const repo of assets.repositories) hub.repositories.recordDefaultBranch(repo.slug, 'develop');
  hub.saveProjectAssets(assets);
  assert.deepEqual(branches(), { app: ['main', 'explicit'], sdk: ['stable', 'explicit'], docs: ['develop', 'remote'] });
});

test('worst-case UTF-8 coordinate bytes are checked at project save, registry save and before leasing', async t => {
  const { runtime, root, save } = await authenticatedRegistry(t);
  const repositories = Array.from({ length: 8 }, (_, i) => ({ alias: '数'.repeat(78) + i, slug: 'demo/' + i + '-app' }));
  assert.throws(() => normalizeProjectAssets({ repositories }), /仓库版本信息过长/);
  const mounted = repositories.map((repo, i) => ({ ...repo, repoId: 'repo-' + i }));
  const sha = '0'.repeat(64);
  const encoded = JSON.stringify({ codeCoordinates: mounted.map(repo => ({ ...repo, baseSha: sha, headSha: sha, treeSha: sha })) });
  assert.ok(encoded.length < 4096 && Buffer.byteLength(encoded) > 4096);
  for (const repo of mounted.slice(0, -1)) {
    const response = await save({ ...repo, projectId: 'wide' });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  }
  const last = await save({ ...mounted.at(-1), projectId: 'wide' });
  assert.equal(last.status, 400);
  assert.match(last.body.error, /仓库版本信息过长/);
  assert.equal(runtime.repoRegistry.listProjectRepositories('wide').length, 7);
  const allocator = new WorkspaceAllocator({ pool: runtime.warmSlotPool });
  const acquire = t.mock.method(runtime.warmSlotPool, 'acquireSlot');
  await assert.rejects(allocator.mountTicketSlots({ ...roles, ticketDir: join(root, 'ticket'), ticketId: 'wide',
    workRef: 'wide', repositories: mounted }), /仓库版本信息过长/);
  assert.equal(acquire.mock.callCount(), 0);
});

test('a real business process counts queue waits as work, then starts the Worker in its permanent ticket directory', async t => {
  const { root, store, mounts, pool } = fixture(t, 1);
  const repo = await repository(store, 'live');
  const assets = { sources: [{ alias: 'main', kind: 'git', localPath: repo.userLocalPath,
    defaultBranch: 'main', writePolicy: 'worktree' }] };
  store.saveProjectAssets({ projectKey: 'live', ...assets });
  const occupied = await pool.acquireSlot({ ...repo, workRef: 'other' });
  const config = { instanceId: roles.instanceId, stateDir: join(root, 'state'), workspace: join(root, 'unit'),
    model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read', 'write'], maxWorkers: 2 };
  const runtime = { workspaceHub: store, bindLifecycle() {}, suspendInstance() {}, resumeInstance() {},
    store: { setting: () => ({ value: { projects: [{ id: 'live', assets }], matters: [] } }) } };
  const observed = [];
  let reported = false;
  const capabilityActivity = async () => ({ work: [], fingerprint: 'idle' });
  const controlled = controlledNativeFactory(async ({ policy, text: raw, tool }) => {
    if (!raw.startsWith('{')) return;
    const card = JSON.parse(raw);
    if (policy.role === 'orchestrator') {
      if (card.kind === 'candidate') {
        const response = await tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id,
          title: 'Read the source', worktree_name: 'read-project', acknowledgement: 'Reading the source.' }] });
        assert.equal(response.results[0].decision, 'accept', JSON.stringify(response));
      }
      return;
    }
    if (!card.ticket_id) return;
    assert.equal(card.execution.repo, 'repo');
    assert.equal(text(join(policy.cwd, 'repo/tracked.txt')), 'live');
    assert.equal(text(join(policy.cwd, 'repo/.eslintcache')), 'prepared');
    assert.equal(manifest(policy.cwd).leases[0].repoAccessRole, 'branch-write');
    observed.push(policy.cwd);
    await tool('orchestrator_report', { state: 'ready', summary: 'Read the source.' });
    reported = true;
  });
  const manager = new ProcessManager({}, { rootDir: root, instances: [config] }, {
    workspaceAllocator: mounts, lifecycleParticipants: { root: runtime },
    nativeFactory(config, peer, options) {
      const adapter = controlled.factory(config, peer, options), original = adapter.wire.handler;
      adapter.wire.handler = async (method, input, signal) => {
        if (!['prepareTicketWorkspace', 'releaseTicketWorkspace'].includes(method)) return original(method, input, signal);
        try { return await options.workspaceAllocator[method](input, signal); }
        catch (error) { controlled.errors.push(error); throw error; }
      };
      return { ...adapter, capabilityActivity };
    },
    bridgeFactory: () => ({ run: async () => ({ text: 'OK', status: 'complete' }), cancel() {}, close() {}, capabilityActivity }),
  });
  const until = async done => {
    for (let i = 0; i < 500; ++i) {
      if (controlled.errors.length) throw controlled.errors[0];
      if (done()) return;
      await delay(40);
    }
    assert.fail(JSON.stringify((await manager.state(config.instanceId)).tickets));
  };
  try {
    await manager.start(config.instanceId);
    const saved = await manager.management(config.instanceId, { method: 'PUT', path: 'settings/executor',
      body: { revision: 0, value: { model: config.model, maxWorkers: 2, directory: config.workspace, blockedCommands: [],
        prepare: 'node -e "require(\'node:fs\').writeFileSync(\'.eslintcache\', \'prepared\')"' } } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const message = 'Read tracked.txt';
    const receipt = await manager.gateway(config.instanceId, { operation: 'submit',
      input: { operation: 'new', request: { quote: message, summary: message } },
      origin: { conversationId: 'process:root', userMessageId: 'test', text: message, source: 'user', at: new Date().toISOString(),
        userContext: { tags: [{ kind: 'project', id: 'proj:live', name: 'Live', contextText: 'Project files' }] } } });
    assert.equal(receipt.status, 'queued');
    await until(() => store.db.prepare('SELECT 1 FROM slot_waiters').get());
    assert.equal(observed.length, 0);
    const activity = await manager.capabilityActivity([config.instanceId]);
    assert.equal(activity.instances[0].error, undefined);
    assert.equal(activity.busy, true);
    assert.ok(activity.instances[0].runtime.tasks.some(task => task.reasons.includes('workspace_preparing')));
    const move = await manager.instance(config.instanceId).peer.call('topology.prepare', { operationId: 'moving-during-preparation' });
    assert.equal(move.prepared, false);
    assert.ok(move.tasks.some(task => task.reasons.includes('workspace_preparing')));
    await pool.releaseSlot(occupied.leaseId);
    await until(() => reported && manifest(observed[0]).leases.length === 0);
    assert.equal(observed.length, 1);
    assert.equal(existsSync(join(observed[0], 'repo')), false);
    assert.equal(store.getWorkAssets(receipt.workRef).scopes[0].projectKey, 'live');
    assert.equal(store.db.prepare('SELECT userOriginGrant FROM work_repo_grants WHERE workRef=?').get(receipt.workRef).userOriginGrant,
      'read-verify', 'the original read request limits an organization that can also write');
    assert.deepEqual(controlled.errors, []);
  } finally { await manager.close(); }
});

async function linkedWorkspace(t, userContext = null) {
  const { GatewayLedger } = await import('../../lib/jarvis-gateway.js');
  const { Store } = await import('../../lib/process-runtime.js');
  const { runtime, root } = await authenticatedRegistry(t);
  const slug = 'zhangjunjesse/dsh-superagent-prototype', projectId = 'superjarvis';
  const owner = (instanceId, parent) => ({ instanceId, parent, allowedParents: parent ? [parent] : [],
    stateDir: join(root, instanceId), workerTools: ['read', 'write'] });
  const main = owner('root'), management = owner('unit-mwr8iikx-ckz0f', main.instanceId);
  const config = owner('unit-sj-development-20261127', management.instanceId);
  const sibling = owner('sibling', management.instanceId);
  const owners = [main, management, config, sibling];
  const instances = new Map(owners.map(config => [config.instanceId, { config }]));
  const nodes = owners.map(({ instanceId: id, parent }) => ({ id, parent }));
  // A second login means the shared repository row cannot name a single account.
  for (const { stateDir, instanceId } of [management, sibling]) {
    const store = new Store(join(stateDir, 'orchestrator.sqlite'));
    try {
      const current = store.settings();
      store.saveSettings({ ...current, sources: { ...current.sources,
        github: { enabled: true, config: { repository: slug, cli: 'gh' } } } });
    } finally { store.close(); }
    put(join(stateDir, 'process-instance.json'), JSON.stringify({ instanceId }));
    put(join(stateDir, 'github-connection.json'), JSON.stringify({
      status: 'connected', repository: slug, login: instanceId, cli: 'gh' }));
  }
  const workRef = 'JW-linked', conversationId = 'conversation';
  const matter = { id: 'development', projectId, conversationId, workRefs: [workRef], createdAt: '2026-12-01T00:00:00Z' };
  const save = matters => {
    const { revision, value } = runtime.store.setting('projects-matters');
    runtime.store.save('projects-matters', revision, { ...value, matters, projects: [
      { id: projectId, name: 'SuperJarvis', defaultOrgId: management.instanceId }, { id: 'other', name: 'Other' }] });
  };
  save([matter]);
  await runtime.syncRepoRegistry(owners);
  const hub = runtime.workspaceHub, [repo] = runtime.repoRegistry.listProjectRepositories(projectId);
  const registry = hub.repositories.registryFor(config.instanceId);
  const identity = { deploymentId: main.instanceId, principalId: 'local-user' };
  const triggerId = 'jarvis:linked', at = new Date().toISOString(), ticketDir = join(root, 'ticket');
  mkdirSync(ticketDir);
  const gateway = new GatewayLedger(join(main.stateDir, 'jarvis-gateway.sqlite'), identity);
  try {
    gateway.enqueue({ id: 'linked', hash: 'hash', operation: 'new', workRef, triggerId, threadId: 'thread',
      identity, receivedAt: at, summary: '修改代码', quote: '修改代码', references: [],
      origin: { conversationId, userMessageId: 'message', source: 'user', text: '修改代码', userContext, at } });
  } finally { gateway.close(); }
  const input = { originInstanceId: main.instanceId, originTriggerId: triggerId, triggerId, workRef,
    ticketId: 'ticket', decisionId: 'decision', assignmentId: 'assignment', ticketDir, tools: config.workerTools };
  const tickets = new Store(join(config.stateDir, 'orchestrator.sqlite'));
  try {
    tickets.tickets.save({ id: input.ticketId, decisionId: input.decisionId, title: '修改代码', createdAt: at, updatedAt: at,
      origin: { triggerId, triggerIds: [triggerId] }, channels: [], inputs: [], undelivered: [],
      execution: { directory: ticketDir }, assignments: [{ id: input.assignmentId, state: 'running', createdAt: at }] });
  } finally { tickets.close(); }
  const resolve = (getBroker = () => assert.fail('unexpected repository access')) =>
    resolveTicketWorkspace({ runtime, instances, config, input, signal: AbortSignal.timeout(30_000), getBroker });
  return { runtime, hub, config, management, registry, nodes, repo, input, matter, save, resolve };
}

test('linked workspace mounts a writable repo for an untagged order through the parent’s read-only Git connection', async t => {
  const { runtime, hub, config, management, registry, nodes, repo, input, resolve } = await linkedWorkspace(t);
  assert.equal(repo.credentialId, null);
  assert.ok(!hub.getProjectAssets(repo.projectId));
  const parent = hub.repositories.accountFor(management.instanceId, repo.slug, repo.repoId);
  assert.equal(runtime.repoRegistry.getCredentialProfile(parent).verifiedPush, true);
  const { userLocalPath, commitSha } = await repository(hub, 'upstream');
  const broker = new HostRepoBroker({ registry, orgId: config.instanceId, orgTreeNodes: nodes });
  // Git fetches from a real local upstream. Exercise the HTTP permission
  // checks separately below so these tests never need a listening TCP port.
  broker.url = 'http://127.0.0.1:43210';
  broker.gitUrl = id => {
    assert.equal(id, repo.repoId);
    return pathToFileURL(userLocalPath).href;
  };
  const allocator = new WorkspaceAllocator({ store: hub });
  try {
    const binding = await resolve(() => broker);
    assert.deepEqual(binding.allowedProjectIds, ['superjarvis']);
    assert.equal(binding.managed, true);
    assert.equal(binding.repositories[0].commitSha, commitSha);
    assert.equal(binding.repositories[0].credentialId, parent);
    assert.equal(binding.repositories[0].remoteRole, 'read-verify');
    assert.equal(binding.repositories[0].writable, true);
    assert.equal(runtime.repoRegistry.getProjectRepository(repo.repoId).credentialId, null);
    assert.deepEqual(hub.getWorkAssets(input.workRef).scopes.map(scope => scope.projectKey), ['superjarvis']);
    const mounted = await allocator.prepareTicketWorkspace({ ...input, ...binding }, binding.signal);
    assert.deepEqual(mounted.repositories, ['repo']);
    const checkout = join(input.ticketDir, 'repo');
    assert.equal(await git(checkout, 'rev-parse', 'HEAD'), commitSha);
    writeFileSync(join(checkout, 'tracked.txt'), 'local change');
    assert.equal(await git(checkout, 'diff', '--name-only'), 'tracked.txt');
    assert.equal(text(join(userLocalPath, 'tracked.txt')), 'upstream');
  } finally {
    try { await allocator.close(); } finally { await broker.close(); }
  }
});

async function advertise(broker, token, repoId, service) {
  const [client, socket] = duplexPair(), port = 43210;
  Object.assign(socket, { localAddress: '127.0.0.1', localPort: port });
  broker.createHttpServer().emit('connection', socket);
  try {
    const req = request({ hostname: '127.0.0.1', port, path: '/git/' + repoId + '.git/info/refs?service=' + service,
      createConnection: () => client, headers: { Authorization: 'Bearer ' + token, Connection: 'close' } });
    const response = once(req, 'response');
    req.end();
    const [res] = await response;
    return { status: res.statusCode, body: (await buffer(res)).toString() };
  } finally { client.destroy(); socket.destroy(); }
}

test('two-hop dispatch and checkout keep the original read-verify grant without a repository account', async t => {
  const { GatewayLedger, GatewayService } = await import('../../lib/jarvis-gateway.js');
  const { Store } = await import('../../lib/process-runtime.js');
  const { runtime, root } = await authenticatedRegistry(t);
  const hub = runtime.workspaceHub, projectId = 'superjarvis', repoId = 'sj-code';
  const { userLocalPath, commitSha } = await repository(hub, 'upstream');
  const nodes = [{ id: 'root' }, { id: 'parent', parent: 'root' }, { id: 'child', parent: 'parent' }];
  const tools = ['read'];
  const instances = new Map(nodes.map(({ id, parent }) => [id, { phase: 'running', peer: { closed: false },
    config: { instanceId: id, stateDir: join(root, id), allowedParents: parent ? [parent] : [], workerTools: tools,
      delegationTargets: nodes.filter(n => n.parent === id).map(n => ({ instanceId: n.id, tools })) } }]));
  const origin = instances.get('root').config;
  const settings = runtime.store.setting('projects-matters');
  runtime.store.save('projects-matters', settings.revision, { ...settings.value,
    projects: [{ id: projectId, name: 'SuperJarvis', defaultOrgId: 'parent' }] });
  runtime.repoRegistry.upsertProjectRepository({ projectId, repoId, alias: 'main', slug: 'example/superjarvis',
    localCheckoutPath: userLocalPath, credentialId: null });
  for (const { id: orgId } of nodes)
    runtime.repoRegistry.setOrgRepoPolicy({ orgId, projectId, repoAccessRole: 'read-verify', boundRepoIds: [repoId] });

  const identity = { deploymentId: 'root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(origin.stateDir, 'jarvis-gateway.sqlite'), identity);
  const gateway = new GatewayService(ledger, { available: () => true, related: () => [] }, identity);
  const quote = 'Read the tracked file', at = new Date().toISOString();
  const input = { operation: 'new', request: { quote, summary: quote } };
  const trusted = runtime.captureWorkspaceOrder(origin, { operation: 'submit', input, origin: {
    source: 'user', userMessageId: 'message', conversationId: 'conversation', text: quote, at,
    userContext: { tags: [{ kind: 'org', id: 'org:parent', name: 'Management', contextText: 'Management' }] },
  } });
  let order;
  try { order = gateway.submit(input, trusted.origin); } finally { ledger.close(); }
  assert.equal(order.status, 'queued');
  const { workRef, commandId } = order, triggerId = 'jarvis:' + commandId;
  await runtime.recordWorkspaceOrigin(origin, triggerId, undefined, nodes);
  assert.equal(hub.workRepoGrant(workRef, repoId, commandId).role, 'read-verify');

  const lock = new LaunchLock(root), inspector = new HealthInspector();
  const allocator = new WorkspaceAllocator({ store: hub });
  try {
    for (const [index, { id: orgId, parent }] of nodes.entries()) {
      if (!parent) continue;
      const source = instances.get(parent), target = instances.get(orgId), { config } = target;
      const repoRegistry = hub.repositories.registryFor(orgId);
      const request = { operation: 'submit', targetInstanceId: orgId, parentTicketId: 'ticket-' + parent, tools,
        path: nodes.slice(0, index).map(n => n.id), taskContext: { source: { triggerId } } };
      const scope = dispatchRepositories(runtime, origin, triggerId, orgId, nodes, repoRegistry);
      assert.equal(scope.requiresRepository, true);
      assert.deepEqual(scope.repoRequests.map(r => [r.repoId, r.orgRepoPolicy.credentialId]), [[repoId, null]]);
      const binding = { instanceId: parent, ticketId: request.parentTicketId };
      const check = () => inspector.checkDispatch({ source, target, request, nodes, repoRegistry, ...scope,
        revisions: lock.revisions(binding) });
      lock.pause(binding);
      assert.deepEqual((await check()).issues.map(issue => issue.code), ['repo-grant']);
      lock.resume(binding);
      assert.deepEqual((await check()).issues, [], orgId);

      const ticketDir = join(root, 'checkout-' + orgId), ticketId = 'ticket-' + orgId, assignmentId = 'assignment-' + orgId;
      const ticket = { originInstanceId: origin.instanceId, originTriggerId: triggerId, triggerId: 'delegation-' + orgId,
        workRef, ticketDir, ticketId, assignmentId, decisionId: 'decision-' + orgId, tools };
      mkdirSync(ticketDir);
      const store = new Store(join(config.stateDir, 'orchestrator.sqlite'));
      try {
        store.tickets.save({ id: ticketId, decisionId: ticket.decisionId, title: quote, createdAt: at, updatedAt: at,
          origin: { triggerId: ticket.triggerId, triggerIds: [ticket.triggerId] }, channels: [], inputs: [], undelivered: [],
          execution: { directory: ticketDir }, assignments: [{ id: assignmentId, state: 'running', createdAt: at }] });
      } finally { store.close(); }
      const broker = new HostRepoBroker({ registry: repoRegistry, orgId, orgTreeNodes: nodes, localUpstream: userLocalPath });
      // Fetch from a real local repository and exercise broker HTTP separately with the mounted lease.
      broker.url = 'http://127.0.0.1:43210';
      broker.gitUrl = () => pathToFileURL(userLocalPath).href;
      try {
        const signal = AbortSignal.timeout(30_000);
        const resolved = await resolveTicketWorkspace({ runtime, instances, config, input: ticket, signal,
          authority: lock.revisions({ instanceId: orgId, ticketId }), getBroker: () => broker });
        assert.deepEqual(resolved.repositories.map(r => [r.repoId, r.credentialId, r.remoteRole, r.birthRepoGrant]),
          [[repoId, null, 'read-verify', 'read-verify']]);
        await allocator.prepareTicketWorkspace({ ...ticket, ...resolved }, signal);
        assert.equal(await git(join(ticketDir, 'repo'), 'rev-parse', 'HEAD'), commitSha);
        assert.equal(text(join(ticketDir, 'repo', 'tracked.txt')), 'upstream');
        const access = workerShellAccess({ instanceId: orgId, ticketId, assignmentId, workspace: ticketDir, args: {} });
        try {
          const token = access.env.SJ_REPO_LEASE;
          const read = await advertise(broker, token, repoId, 'git-upload-pack');
          assert.equal(read.status, 200, read.body);
          assert.ok(read.body.includes(commitSha));
          assert.equal((await advertise(broker, token, repoId, 'git-receive-pack')).status, 403);
        } finally { access.finish(); }
      } finally {
        try { await allocator.releaseInstance(orgId); } finally { await broker.close(); }
      }
    }
  } finally { lock.close(); await allocator.close(); }
});

test('linked workspace caps inherited credentials even for a write-capable child and rechecks the parent policy', async t => {
  const { runtime, hub, config, management, registry, nodes, repo } = await linkedWorkspace(t);
  const parent = hub.repositories.accountFor(management.instanceId, repo.slug, repo.repoId);
  const effective = () => registry.resolveEffectiveOrgRepos(config.instanceId, nodes).find(row => row.repoId === repo.repoId);
  assert.equal(registry.getOrgRepoPolicy(config.instanceId, repo.projectId).repoAccessRole, 'branch-write');
  assert.equal(registry.getProjectRepository(repo.repoId).credentialId, parent);
  assert.equal(effective().credentialId, parent);
  assert.equal(effective().repoAccessRole, 'read-verify');
  const { userLocalPath, commitSha } = await repository(hub, 'upstream');
  const seen = [];
  let tree = nodes;
  const broker = new HostRepoBroker({ registry, orgId: config.instanceId, orgTreeNodes: () => tree,
    localUpstream(source) { seen.push(source.credentialId); return userLocalPath; } });
  t.after(() => broker.close());
  // Even a previously issued write lease must obey the current account ceiling.
  const token = broker.issueLease({ orgId: config.instanceId, workRef: 'JW-linked', runId: 'run', assignmentId: 'assignment',
    fence: 1, executionEpoch: 1, topologyRevision: 1, capabilityRevision: 1, repoGrantRevision: repo.updatedAt,
    allowedRepoIds: [repo.repoId], taskBranch: 'sj/JW-linked/main',
    userOriginGrant: 'branch-write', birthRepoGrant: 'branch-write', parentChainGrant: 'branch-write',
    expiresAt: Date.now() + 60_000, checkPermit: () => true });
  const read = await advertise(broker, token, repo.repoId, 'git-upload-pack');
  assert.equal(read.status, 200, read.body);
  assert.ok(read.body.includes(commitSha));
  assert.equal((await advertise(broker, token, repo.repoId, 'git-receive-pack')).status, 403);
  tree = undefined;
  assert.equal((await advertise(broker, token, repo.repoId, 'git-upload-pack')).status, 200);
  assert.equal((await advertise(broker, token, repo.repoId, 'git-receive-pack')).status, 403);
  assert.deepEqual(seen, [parent, parent]);
  tree = nodes;
  const policy = registry.getOrgRepoPolicy(management.instanceId, repo.projectId);
  runtime.repoRegistry.setOrgRepoPolicy({ ...policy, repoAccessRole: 'none' });
  assert.equal(registry.getProjectRepository(repo.repoId).credentialId, null);
  assert.equal(effective(), undefined);
  assert.equal((await advertise(broker, token, repo.repoId, 'git-upload-pack')).status, 403);
  assert.deepEqual(seen, [parent, parent]);
  runtime.repoRegistry.setOrgRepoPolicy(policy);
  assert.equal(effective().credentialId, parent);
  // A direct login takes precedence without changing the shared repository.
  hub.repositories.saveAccount(config.instanceId, repo.slug, { kind: 'gh-cli', cliPath: 'gh',
    accountLogin: 'development', verifiedPull: true, verifiedPush: true });
  const own = registry.getProjectRepository(repo.repoId).credentialId;
  assert.equal(registry.getCredentialProfile(own).accountLogin, 'development');
  assert.equal(effective().credentialId, own);
  assert.equal(effective().repoAccessRole, 'branch-write');
  assert.equal(runtime.repoRegistry.getProjectRepository(repo.repoId).credentialId, null);
});

test('linked workspace rejects old links, other conversations and conflicting saved scopes before contacting Git', async t => {
  const { runtime, hub, matter, save, input, resolve } = await linkedWorkspace(t);
  save([{ ...matter, workRefs: [] }]);
  assert.deepEqual(runtime.store.mattersForWork(input.workRef, matter.conversationId), [matter.id]);
  assert.deepEqual(await resolve(), { managed: false });
  save([{ ...matter, conversationId: 'different' }]);
  assert.deepEqual(await resolve(), { managed: false });
  assert.deepEqual(hub.getWorkAssets(input.workRef).scopes, []);
  save([matter]);
  const prior = hub.setWorkScopes(input.workRef, [{ projectKey: 'other', sources: [] }]);
  await assert.rejects(resolve(), /工单的项目来源已改变/);
  assert.deepEqual(hub.getWorkAssets(input.workRef), prior);
});

test('linked workspace never supplements an explicit project selection with a linked matter', async t => {
  const { hub, input, resolve } = await linkedWorkspace(t, { tags: [{ kind: 'project', id: 'proj:other' }] });
  assert.deepEqual(await resolve(), { managed: false, project: true });
  assert.deepEqual(hub.getWorkAssets(input.workRef).scopes.map(scope => scope.projectKey), ['other']);
});

test('a reader inherits a shared account through authorized parents for checkout but never inherits notifications', async t => {
  const { Store } = await import('../../lib/process-runtime.js');
  const { runtime, root } = await authenticatedRegistry(t);
  const org = (instanceId, parent) => ({ instanceId, parent, stateDir: join(root, instanceId), workerTools: ['read'] });
  const main = org('main'), middle = org('middle', 'main'), child = org('child', 'middle');
  const slug = 'example/shared', cli = join(main.stateDir, 'gh');
  const owner = new Store(join(main.stateDir, 'orchestrator.sqlite'));
  try {
    const current = owner.settings();
    owner.saveSettings({ ...current, sources: { ...current.sources, github: { enabled: true, config: { repository: slug, cli } } } });
  } finally { owner.close(); }
  put(join(main.stateDir, 'process-instance.json'), JSON.stringify({ instanceId: main.instanceId }));
  put(join(main.stateDir, 'github-connection.json'), JSON.stringify({ status: 'connected', repository: slug, login: 'shared', cli }));
  await runtime.syncRepoRegistry([main, middle, child, org('unrelated')]);
  const hub = runtime.workspaceHub;
  hub.saveProjectAssets({ projectKey: 'shared', sources: [], repositories: [{ alias: 'app', slug }] });
  const [repo] = runtime.repoRegistry.listProjectRepositories('shared');
  const inherited = () => hub.repositories.registryFor(child.instanceId).getProjectRepository(repo.repoId).credentialId;
  const shared = hub.repositories.accountFor(main.instanceId, slug, repo.repoId);
  assert.equal(runtime.repoRegistry.getCredentialProfile(shared).accountLogin, 'shared');
  assert.equal(inherited(), shared);
  const stop = runtime.subscribeGithubRepositories({ ...child, isCurrent: () => true,
    orgTree: [main, middle, child].map(({ instanceId: id, parent }) => ({ id, parent })),
    notificationIdentity: () => ({ accountLogin: 'shared', repoSlug: slug }),
    deliverGithubNotification: () => assert.fail('The child has no GitHub connection') });
  try {
    assert.equal(stop.isManaged(), false);
  } finally { await stop(); }
  assert.equal(hub.repositories.accountFor('unrelated', slug, repo.repoId), undefined);
  const middlePolicy = runtime.repoRegistry.getOrgRepoPolicy(middle.instanceId, 'shared');
  runtime.repoRegistry.setOrgRepoPolicy({ ...middlePolicy, repoAccessRole: 'none' });
  assert.equal(inherited(), null);
  runtime.repoRegistry.setOrgRepoPolicy(middlePolicy);
  assert.equal(inherited(), shared);
});

test('two organizations on one repository keep distinct GitHub accounts, branch discovery and notification delivery', async t => {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const { Store } = await import('../../lib/process-runtime.js');
  const root = temporary(t), repoSlug = 'example/dual', calls = [], delivered = [];
  const owners = ['alpha', 'bravo'].map(instanceId => ({ instanceId, stateDir: join(root, instanceId), workerTools: ['read'] }));
  for (const { instanceId, stateDir } of owners) {
    const store = new Store(join(stateDir, 'orchestrator.sqlite'));
    const cli = join(stateDir, 'gh');
    try {
      const initial = store.settings();
      store.saveSettings({ ...initial, sources: { ...initial.sources, github: { enabled: true, config: { repository: repoSlug, cli } } } });
    } finally { store.close(); }
    put(join(stateDir, 'process-instance.json'), JSON.stringify({ instanceId }));
    put(join(stateDir, 'github-connection.json'), JSON.stringify({ status: 'connected', repository: repoSlug, login: 'user-' + instanceId, cli }));
  }
  const runtime = new JarvisRuntime({ on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} } },
    { workspace: root, dataFile: join(root, 'host.sqlite'), workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false,
      async pollGithubNotifications({ accountLogin, profile }) {
        calls.push([accountLogin, profile.accountLogin]);
        return ['12', '11'].map(id => ({ id, updated_at: new Date().toISOString(), repository: { full_name: repoSlug },
          subject: { type: 'Issue', url: 'https://api.github.com/repos/' + repoSlug + '/issues/' + id } }));
      } } });
  const hub = runtime.workspaceHub, stops = [];
  try {
    const checkout = join(root, 'checkout'), remoteUrl = 'https://github.com/' + repoSlug + '.git';
    mkdirSync(checkout);
    await git(checkout, 'init', '-q', '-b', 'feature');
    await git(checkout, 'remote', 'add', 'origin', remoteUrl);
    await git(checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'init', '--allow-empty');
    await git(checkout, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
    await git(checkout, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
    hub.saveProjectAssets({ projectKey: 'dual', sources: [{ kind: 'git', alias: 'repo', localPath: checkout, remoteUrl }],
      repositories: [{ alias: 'repo', slug: repoSlug }] });
    const [repo] = runtime.repoRegistry.listProjectRepositories('dual');
    assert.equal(repo.defaultBranch, 'develop');
    const orgTree = owners.map(({ instanceId: id }) => ({ id }));
    for (const order of [owners, owners.toReversed()]) {
      await runtime.syncRepoRegistry(order);
      for (const { instanceId } of owners) {
        const id = hub.repositories.accountFor(instanceId, repoSlug);
        assert.equal(runtime.repoRegistry.getCredentialProfile(id).accountLogin, 'user-' + instanceId);
        assert.equal(hub.repositories.registryFor(instanceId).getProjectRepository(repo.repoId).credentialId, id);
      }
    }
    const identities = new Map();
    for (const owner of owners) {
      const identity = { accountLogin: 'unrelated', repoSlug };
      identities.set(owner.instanceId, identity);
      const stop = runtime.subscribeGithubRepositories({ ...owner, orgTree, isCurrent: () => true,
        notificationIdentity: () => identity,
        async deliverGithubNotification({ accountLogin, notificationId }) {
          delivered.push([owner.instanceId, accountLogin, notificationId]);
          return notificationId === '11' ? { ok: false, error: 'temporary error' } : { ok: true };
        } });
      stops.push(stop);
      assert.equal(stop.isManaged(), false);
      identity.accountLogin = 'user-' + owner.instanceId;
      identity.repoSlug = 'example/other';
      assert.equal(stop.isManaged(), false);
      identity.repoSlug = repoSlug;
      assert.equal(stop.isManaged(), true);
    }
    for (let n = 0; n < 200 && delivered.length < 4; n++) await delay(15);
    assert.deepEqual(calls.sort(), [['user-alpha', 'user-alpha'], ['user-bravo', 'user-bravo']]);
    for (const { instanceId } of owners) {
      assert.deepEqual(delivered.filter(([id]) => id === instanceId),
        ['11', '12'].map(id => [instanceId, 'user-' + instanceId, id]));
      const rows = hub.db.prepare(`SELECT e.notificationId,n.deliveredAt FROM github_org_notifications n
        JOIN github_notification_events e USING(seq) WHERE subscriberOrgId=? ORDER BY e.notificationId`).all(hub.projectKey(instanceId));
      assert.deepEqual(rows.map(row => [row.notificationId, row.deliveredAt != null]), [['11', false], ['12', true]]);
    }
    identities.get('alpha').accountLogin = 'user-bravo';
    assert.equal(stops[0].isManaged(), false);
    assert.equal(stops[1].isManaged(), true);
    const owner = new Store(join(owners[1].stateDir, 'orchestrator.sqlite'));
    try {
      const current = owner.settings();
      owner.saveSettings({ ...current, sources: { ...current.sources, github: { ...current.sources.github, enabled: false } } });
      assert.equal(stops[1].isManaged(), false);
    } finally { owner.close(); }
  } finally {
    await Promise.all(stops.map(stop => stop()));
    await runtime.close();
  }
});

test('GitHub collector shares one notifications read across three business processes and replays to a stopped owner', { timeout: 60_000 }, async t => {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const { Store } = await import('../../lib/process-runtime.js');
  const { DatabaseSync } = await import('node:sqlite');
  const { execFileSync } = await import('node:child_process');
  const { commandLine } = await import('../../src/infra/command-line.ts');
  const { nodeCli } = await import('../../tests/fixtures/node-cli.ts');
  const { decodeEnvironment } = await import('../process-runtime/native-environment.mjs');
  const root = temporary(t), repoSlug = 'test/example', accountLogin = 'sj-collector';
  const scope = { repoSlug, accountLogin }, trace = join(root, 'calls.jsonl');
  const instances = ['dev', 'qa', 'review'].map(instanceId => ({ instanceId,
    stateDir: join(root, instanceId, 'state'), workspace: join(root, instanceId, 'work'),
    workerTools: ['read'], model: { provider: 'controlled', model: 'fixture' } }));
  // The account and REST responses are local. Child setup, the private process
  // channel, GitHub Source, Engine.receive and each owner database are real.
  const cli = nodeCli(join(root, 'gh-fixture'), `
    const path = process.argv[3];
    require('node:fs').appendFileSync(${JSON.stringify(trace)}, JSON.stringify(path) + '\\n');
    const repo = ${JSON.stringify(repoSlug)};
    if (path === 'user') console.log(JSON.stringify({ login: ${JSON.stringify(accountLogin)}, id: 321 }));
    else if (path === 'repos/' + repo) console.log(JSON.stringify({ name: repo, push: true }));
    else if (path === 'repos/' + repo + '/issues/56') console.log(JSON.stringify({
      id: 10056, number: 56, title: 'Review', body: '@sj-collector check 56', state: 'open',
      user: { login: 'alice' }, created_at: new Date().toISOString(), html_url: 'https://github.com/' + repo + '/issues/56' }));
    else if (path.startsWith('repos/' + repo + '/issues/56/comments?')) console.log('[[]]');
    else process.exitCode = 1;
  `);
  const respond = Promise.withResolvers(), acknowledge = Promise.withResolvers(), polls = [];
  const runtime = new JarvisRuntime({ on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} } },
    { workspace: root, dataFile: join(root, 'host.sqlite'), workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false,
      async pollGithubNotifications({ accountLogin, repoSlug }) {
        polls.push({ accountLogin, repoSlug });
        await respond.promise;
        return [{ id: '888', updated_at: new Date().toISOString(), repository: { full_name: repoSlug },
          subject: { type: 'Issue', url: 'https://api.github.com/repos/' + repoSlug + '/issues/56' } }];
      } } });
  const native = controlledNativeFactory(async () => {});
  const manager = new ProcessManager({}, { rootDir: root, instances }, {
    lifecycleParticipants: { root: runtime },
    bridgeFactory: () => ({ close() {}, cancel() {}, run: async () => ({ text: 'OK', status: 'complete' }) }),
    nativeFactory(config, peer, options) {
      const adapter = native.factory(config, peer, options), dispatch = adapter.wire.handler;
      adapter.wire.handler = (method, input, signal) => {
        if (method !== 'probe') return dispatch(method, input, signal);
        const { SystemRoot, WINDIR, TEMP, TMP, TMPDIR } = process.env;
        const env = { SystemRoot, WINDIR, TEMP, TMP, TMPDIR, ...decodeEnvironment(input.environment) };
        const [command, ...args] = commandLine(input.argv, input.cwd, env);
        return execFileSync(command, args, { cwd: input.cwd, env, encoding: 'utf8', windowsHide: true });
      };
      return adapter;
    },
  });
  const hub = runtime.workspaceHub, db = hub.db;
  const cursors = () => runtime.githubCollector.store.listCursors(scope);
  const pending = () => db.prepare('SELECT subscriberOrgId FROM github_org_notifications WHERE deliveredAt IS NULL')
    .all().map(item => item.subscriberOrgId);
  const triggers = ({ stateDir }) => {
    const child = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'), { readOnly: true });
    try {
      return child.prepare(`SELECT t.value FROM trigger t JOIN disposition d USING(id)
        WHERE t.value ->> '$.source'='github' AND d.value -> '$.filtered' IS NULL`).all().map(row => JSON.parse(row.value));
    }
    finally { child.close(); }
  };
  const until = async predicate => {
    for (let i = 0; i < 300; ++i) {
      if (predicate()) return;
      await delay(30);
    }
    assert.fail(JSON.stringify({ polls, cursors: cursors(), pending: pending(), trace: existsSync(trace) && text(trace) }));
  };
  try {
    await Promise.all(instances.map(async ({ instanceId, stateDir }) => {
      await manager.management(instanceId, { method: 'GET', path: 'settings' });
      await manager.closeManagement(manager.instance(instanceId));
      const store = new Store(join(stateDir, 'orchestrator.sqlite'));
      try {
        const original = store.settings();
        store.saveSettings({ ...original, eval: { ...original.eval, mode: 'off' },
          sources: { ...original.sources, github: { enabled: true, config: { repository: repoSlug, cli } } } });
      } finally { store.close(); }
      put(join(stateDir, 'github-connection.json'), JSON.stringify({ status: 'connected', repository: repoSlug, login: accountLogin, cli }));
    }));
    await manager.syncRepoRegistry();
    hub.saveProjectAssets({ projectKey: 'sample', repositoryUrl: 'https://github.com/' + repoSlug + '.git' });
    await manager.start('dev');
    await until(() => polls.length === 1);
    const repository = () => runtime.repoRegistry.listProjectRepositories('sample')[0];
    const subscribed = repository();
    assert.equal(subscribed.defaultBranchSource, 'guessed');
    await Promise.all([manager.start('qa'), manager.start('review')]);
    assert.equal(repository().updatedAt, subscribed.updatedAt, 'starting another subscriber must not invalidate the active read');
    for (const { instanceId } of instances) {
      assert.deepEqual(manager.instance(instanceId).githubNotificationIdentity, { accountLogin, repoSlug });
      assert.equal(manager.instance(instanceId).unsubscribeGithub.isManaged(), true);
    }
    // Keep the only upstream request open until all three have subscribed and
    // the last process has actually stopped. Its cursor cannot advance yet.
    await manager.stop('review');
    // Hold the real child's confirmation in transit. The host must not
    // record success just because the event is already in its local inbox.
    const peer = manager.instance('dev').peer, call = peer.call.bind(peer);
    let persisted = false;
    t.mock.method(peer, 'call', async (method, ...args) => {
      const result = await call(method, ...args);
      if (method === 'deliverGithubNotification' && result?.ok === true) {
        persisted = true;
        await acknowledge.promise;
      }
      return result;
    });
    respond.resolve();
    await until(() => persisted);
    assert.equal(triggers(instances[0]).length, 1);
    assert.ok(pending().includes(hub.projectKey('dev')));
    assert.equal(cursors().some(row => row.subscriberOrgId === hub.projectKey('dev')), false);
    acknowledge.resolve();
    await until(() => cursors().length === 2);
    assert.deepEqual(pending(), [hub.projectKey('review')]);
    assert.deepEqual(triggers(instances[2]), []);
    assert.deepEqual(polls, [scope]);
    await manager.start('review');
    await until(() => cursors().length === 3);
    assert.deepEqual(pending(), []);
    assert.deepEqual(polls, [scope]);
    assert.deepEqual(cursors().map(row => row.cursor), [1, 1, 1]);
    for (const instance of instances) {
      const events = triggers(instance);
      assert.equal(events.length, 1, instance.instanceId);
      assert.deepEqual(events[0].threads, [{ source: 'github', id: '56' }]);
      assert.equal(events[0].actor.id, 'alice');
      assert.equal(events[0].text, 'Review\n\n@sj-collector check 56');
    }
    assert.doesNotMatch(text(trace), /notifications/);
    assert.deepEqual(native.errors, []);
  } finally {
    respond.resolve();
    acknowledge.resolve();
    try { await manager.close(); } finally { await runtime.close(); }
  }
});

test('ProjectRepositories auto-derives from defaultOrgId or unanimous children, preserves manual state, and guards startup sync', async t => {
  const { PROJECTS_MATTERS_SETTING_ID } = await import('../projects-matters.mjs');
  const { Store } = await import('../../lib/process-runtime.js');
  const { runtime, root, request, csrf, save } = await authenticatedRegistry(t);
  const setupOrg = (instanceId, parent, { slug, enabled = true, workerTools = ['read'] } = {}) => {
    const stateDir = join(root, 'orgs', instanceId);
    if (slug !== undefined) {
      const store = new Store(join(stateDir, 'orchestrator.sqlite'));
      const cli = join(stateDir, 'gh');
      try {
        const current = store.settings();
        store.saveSettings({ ...current, sources: { ...current.sources, github: { enabled, config: { repository: slug, cli } } } });
      } finally { store.close(); }
      put(join(stateDir, 'process-instance.json'), JSON.stringify({ instanceId }));
      if (enabled) put(join(stateDir, 'github-connection.json'), JSON.stringify({ status: 'connected', repository: slug, login: instanceId, cli }));
    }
    return { instanceId, parent, stateDir, workerTools };
  };
  const owners = [
    setupOrg('root', null, { slug: 'example/root-repo', enabled: true, workerTools: ['read'] }),
    setupOrg('lead', 'root', { slug: 'example/lead-repo', enabled: true, workerTools: ['read', 'write'] }),
    setupOrg('reader', 'lead', { workerTools: ['read'] }),
    setupOrg('locked', 'root', { workerTools: [] }),
    setupOrg('parent-only', 'root', { slug: 'example/disabled-parent', enabled: false, workerTools: ['read'] }),
    setupOrg('child-a', 'parent-only', { slug: 'example/unanimous-repo', enabled: true, workerTools: ['read'] }),
    setupOrg('child-b', 'parent-only', { slug: 'example/unanimous-repo', enabled: true, workerTools: ['read', 'edit'] }),
    setupOrg('child-off', 'parent-only', { slug: 'example/disabled-child', enabled: false, workerTools: ['read'] }),
    setupOrg('grandchild', 'child-a', { slug: 'example/grandchild-ignored', enabled: true, workerTools: ['read'] }),
    setupOrg('split-parent', 'root', { workerTools: ['read'] }),
    setupOrg('split-a', 'split-parent', { slug: 'example/split-a', enabled: true }),
    setupOrg('split-b', 'split-parent', { slug: 'example/split-b', enabled: true }),
    setupOrg('cap-lead', 'root', { slug: 'example/cap-extra', enabled: true }),
  ];
  const projects = [
    // Keep maxed/overflowing projects first to confirm validation failure never aborts later projects.
    { id: 'p-manual-max', name: 'Max Manual', defaultOrgId: 'lead' },
    { id: 'p-cap-overflow', name: 'Cap Overflow', defaultOrgId: 'cap-lead' },
    { id: 'p-manual-one', name: 'One Manual', defaultOrgId: 'lead' },
    { id: 'p-manual-default', name: 'Manual Default', defaultOrgId: 'lead' },
    { id: 'p-ext', name: 'External', mode: 'external', defaultOrgId: 'lead' },
    { id: 'p-direct', name: 'Direct Lead', defaultOrgId: 'lead' },
    { id: 'p-child', name: 'Unanimous Child', defaultOrgId: 'parent-only' },
    { id: 'p-split', name: 'Split Children', defaultOrgId: 'split-parent' },
    { id: 'p-root', name: 'Root Default', defaultOrgId: 'root' },
    { id: 'p-null', name: 'Null Default', defaultOrgId: null },
  ];
  const current = runtime.store.setting(PROJECTS_MATTERS_SETTING_ID);
  runtime.store.save(PROJECTS_MATTERS_SETTING_ID, current.revision, { ...current.value, projects });
  for (let i = 0; i < 8; ++i) {
    runtime.repoRegistry.upsertProjectRepository({ repoId: 'manual-max-' + i, projectId: 'p-manual-max',
      alias: 'manual-' + i, slug: 'example/manual-' + i });
  }
  runtime.repoRegistry.upsertProjectRepository({ repoId: 'manual-one', projectId: 'p-manual-one',
    alias: 'custom', slug: 'example/manual-only' });
  // Pre-seed 8 manual repos + 1 stamped valid repo so desired overflows 8-repo cap and validateSelection preserves existing rows.
  for (let i = 0; i < 8; ++i) {
    runtime.repoRegistry.upsertProjectRepository({ repoId: 'manual-cap-' + i, projectId: 'p-cap-overflow',
      alias: 'mcap-' + i, slug: 'example/mcap-' + i });
  }
  const overflowKey = runtime.workspaceHub.repositories.key('repository', 'overflow-stamped');
  const overflowRepo = runtime.repoRegistry.upsertProjectRepository({ repoId: 'overflow-stamped', projectId: 'p-cap-overflow',
    alias: 'existing', slug: 'example/ok', defaultBranch: 'main' });
  runtime.workspaceHub.repositories.remember(overflowKey, overflowRepo.updatedAt);

  await runtime.syncRepoRegistry(owners);

  assert.equal(runtime.repoRegistry.listProjectRepositories('p-cap-overflow').length, 9);
  assert.ok(runtime.repoRegistry.listProjectRepositories('p-cap-overflow').some(r => r.repoId === 'overflow-stamped'));

  const directRepos = runtime.repoRegistry.listProjectRepositories('p-direct');
  assert.equal(directRepos.length, 1);
  const [directRepo] = directRepos;
  assert.equal(directRepo.alias, 'main');
  assert.equal(directRepo.slug, 'example/lead-repo');
  assert.equal(directRepo.remoteUrl, 'https://github.com/example/lead-repo.git');
  assert.equal(directRepo.localCheckoutPath, null);
  assert.equal(directRepo.isDefault, true);
  assert.equal(directRepo.defaultBranch, 'main');
  assert.equal(directRepo.defaultBranchSource, 'guessed');
  assert.equal(runtime.repoRegistry.getOrgRepoPolicy('lead', 'p-direct')?.repoAccessRole, 'branch-write');
  assert.equal(runtime.repoRegistry.getOrgRepoPolicy('reader', 'p-direct')?.repoAccessRole, 'read-verify');
  assert.equal(runtime.repoRegistry.getOrgRepoPolicy('locked', 'p-direct')?.repoAccessRole, 'none');

  const childRepos = runtime.repoRegistry.listProjectRepositories('p-child');
  assert.equal(childRepos.length, 1);
  const [childRepo] = childRepos;
  assert.equal(childRepo.slug, 'example/unanimous-repo');
  assert.equal(childRepo.alias, 'main');
  assert.equal(childRepo.isDefault, true);

  for (const emptyId of ['p-split', 'p-root', 'p-null', 'p-ext']) {
    assert.deepEqual(runtime.repoRegistry.listProjectRepositories(emptyId), [], emptyId);
  }
  assert.deepEqual(runtime.repoRegistry.listProjectRepositories('p-manual-one').map(r => r.slug), ['example/manual-only']);
  assert.equal(runtime.repoRegistry.listProjectRepositories('p-manual-max').length, 8);

  // Manual default on a project with a stamped auto-derived repo stays default across syncOwners() without updatedAt churn.
  const [autoForManualDefault] = runtime.repoRegistry.listProjectRepositories('p-manual-default');
  assert.equal(autoForManualDefault.isDefault, true);
  const customDefaultRes = await save({ repoId: 'custom-default', projectId: 'p-manual-default', alias: 'custom',
    slug: 'example/custom-default', isDefault: true });
  assert.equal(customDefaultRes.status, 200, JSON.stringify(customDefaultRes.body));
  const customDefaultBefore = runtime.repoRegistry.getProjectRepository('custom-default');
  assert.equal(customDefaultBefore.isDefault, true);
  const stampedNonDefaultBefore = runtime.repoRegistry.getProjectRepository(autoForManualDefault.repoId);
  assert.equal(stampedNonDefaultBefore.isDefault, false);

  const initialUpdated = directRepo.updatedAt;
  await delay(5);
  await runtime.syncRepoRegistry(owners);
  assert.equal(runtime.repoRegistry.listProjectRepositories('p-direct')[0].updatedAt, initialUpdated);
  assert.equal(runtime.repoRegistry.getProjectRepository('custom-default').isDefault, true);
  assert.equal(runtime.repoRegistry.getProjectRepository('custom-default').updatedAt, customDefaultBefore.updatedAt);
  assert.equal(runtime.repoRegistry.getProjectRepository(autoForManualDefault.repoId).isDefault, false);
  assert.equal(runtime.repoRegistry.getProjectRepository(autoForManualDefault.repoId).updatedAt, stampedNonDefaultBefore.updatedAt);

  const hub = runtime.workspaceHub;
  hub.repositories.ownersSynced = false;
  await delay(5);
  hub.repositories.syncProject('p-direct', null, projects.find(p => p.id === 'p-direct'));
  const afterPreSync = runtime.repoRegistry.listProjectRepositories('p-direct');
  assert.equal(afterPreSync.length, 1);
  assert.equal(afterPreSync[0].updatedAt, initialUpdated);
  await runtime.syncRepoRegistry(owners);

  // Manual DELETE (stamp === 0) suppresses re-creation AND skips outbound discover().
  const discoverSpy = t.mock.method(hub.repositories, 'discover');
  const deletedChild = await request('DELETE', { projectRepository: { repoId: childRepo.repoId } }, { csrf });
  assert.equal(deletedChild.status, 200, JSON.stringify(deletedChild.body));
  assert.equal(hub.repositories.stamp(hub.repositories.key('repository', childRepo.repoId)), 0);
  discoverSpy.mock.resetCalls();
  await runtime.syncRepoRegistry(owners);
  assert.deepEqual(runtime.repoRegistry.listProjectRepositories('p-child'), []);
  assert.equal(discoverSpy.mock.calls.some(call => call.arguments[1] === childRepo.slug), false);
  discoverSpy.mock.restore();

  // Replacing an auto-derived repo via DELETE + POST new repoId keeps manual override across syncOwners().
  assert.equal((await request('DELETE', { projectRepository: { repoId: directRepo.repoId } }, { csrf })).status, 200);
  const replaced = await save({ repoId: 'direct-override', projectId: 'p-direct', alias: 'main', slug: 'example/manual-override' });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  const branchUpdated = await save({ repoId: 'direct-override', projectId: 'p-direct', alias: 'main',
    slug: 'example/manual-override', defaultBranch: 'develop' });
  assert.equal(branchUpdated.status, 200, JSON.stringify(branchUpdated.body));
  await runtime.syncRepoRegistry(owners);
  const finalDirect = runtime.repoRegistry.listProjectRepositories('p-direct');
  assert.equal(finalDirect.length, 1);
  assert.equal(finalDirect[0].slug, 'example/manual-override');
  assert.equal(finalDirect[0].defaultBranch, 'develop');
});

test('migrateCordisPatch strips shipped, symlinked, normalized and release-snapshotted sj-roles while preserving user skill dirs, and organizationSkillConfig gates role skills', async t => {
  const { resolve } = await import('node:path');
  const root = temporary(t);
  const workspace = join(root, 'org-workspace'), skillDirectory = join(root, 'org-skills');
  const userCustom = join(root, 'user-custom-skills');
  const unrelatedReleases = '/tmp/self-update/releases/custom/skills/sj-roles';
  mkdirSync(workspace, { recursive: true });
  mkdirSync(skillDirectory, { recursive: true });
  mkdirSync(userCustom, { recursive: true });

  const shippedRoles = resolve('skills/sj-roles');
  assert.equal(existsSync(shippedRoles), true);
  const dotSegmentRoles = shippedRoles.replace('/skills/sj-roles', '/jarvis/../skills/sj-roles');
  const symlinkedRoles = join(root, 'linked-sj-roles');
  symlinkSync(shippedRoles, symlinkedRoles, 'dir');
  // Symlink named .../skills/sj-roles pointing to an unrelated package subdir (not ending in /skills/sj-roles) must NOT be stripped.
  const userPkgSubdirSymlink = join(root, 'custom/skills/sj-roles');
  mkdirSync(join(root, 'custom/skills'), { recursive: true });
  symlinkSync(resolve('docs'), userPkgSubdirSymlink, 'dir');
  const snapshottedRoles = '/tmp/jarvis/self-update/releases/rel-1798656291246-a042bc2e9abd-3ae70ca0/snapshot/skills/sj-roles';
  const legacyRolesWin = 'C:\\jarvis\\self-update\\releases\\rel-1\\snapshot\\skills\\sj-roles\\';
  const rawPatch = [{
    config: {
      id: 'dsh-superagent-worker',
      plugins: [
        { id: 'skill-filesystem', config: { customSkillDirs: [
          shippedRoles, dotSegmentRoles, symlinkedRoles, snapshottedRoles, legacyRolesWin, userCustom, unrelatedReleases, userPkgSubdirSymlink,
        ] } },
        { id: 'agent-instructions', config: { maxBytes: 65536 } },
      ],
    },
  }];
  const migrated = migrateCordisPatch(rawPatch);
  const dirs = migrated[0].config.plugins[0].config.customSkillDirs;
  for (const removed of [shippedRoles, dotSegmentRoles, symlinkedRoles, snapshottedRoles, legacyRolesWin]) {
    assert.equal(dirs.includes(removed), false, removed);
  }
  assert.equal(dirs.includes(userCustom), true);
  assert.equal(dirs.includes(unrelatedReleases), true);
  assert.equal(dirs.includes(userPkgSubdirSymlink), true);
  assert.deepEqual(migrateCordisPatch(migrated), migrated);

  const defaultConfig = organizationSkillConfig({ workspace, skillDirectory, customSkillDirs: [userCustom] });
  assert.equal(defaultConfig.customSkillDirs.includes(shippedRoles), false);
  assert.equal(defaultConfig.customSkillDirs.includes(userCustom), true);

  const catalogConfig = organizationSkillConfig({ workspace, skillDirectory, customSkillDirs: [userCustom], includeRoleSkills: true });
  assert.equal(catalogConfig.customSkillDirs.includes(shippedRoles), true);
  assert.equal(catalogConfig.customSkillDirs.includes(userCustom), true);
});
