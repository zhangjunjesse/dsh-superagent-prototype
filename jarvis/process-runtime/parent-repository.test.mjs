import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SystemControl } from './control.mjs';
import { fetchGithubSnapshot, parentRepositoryCachePresent, readParentRepository } from './parent-repository.mjs';

const exec = promisify(execFile);
const artifacts = resolve('.artifacts/parent-repository/unit');
mkdirSync(artifacts, { recursive: true });
const model = { provider: 'controlled', model: 'model-a', reasoningEffort: 'high' };
const entry = fileURLToPath(new URL('./manager-fixture-child.mjs', import.meta.url));
const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
const repository = 'example/department';
const fixtureEnv = () => ({ ...process.env, GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: undefined,
  GIT_CONFIG_PARAMETERS: undefined, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined });
async function git(args, cwd) {
  if (args[0] === '--git-dir') args = ['--git-dir', relative(cwd, args[1]), ...args.slice(2)];
  return (await exec('git', ['-c', 'core.longpaths=true', ...args], { cwd, env: fixtureEnv(), windowsHide: true, timeout: 15000 })).stdout.trim();
}
async function setup(t, overrides = {}, longPath = false) {
  const base = mkdtempSync(join(artifacts, 'control-'));
  // Windows can spawn from this real state directory; its commit/pack paths still exceed MAX_PATH.
  const rootDir = longPath ? join(base, 'd'.repeat(Math.max(1, 159 - base.length - 1))) : base;
  mkdirSync(rootDir, { recursive: true });
  const local = join(rootDir, 'fixture-source');
  await git(['init', '--template=', local], rootDir);
  writeFileSync(join(local, 'source.txt'), 'fixed source\n');
  if (longPath) for (let index = 0; index < 130; index++) writeFileSync(join(local, `file-${index}.txt`), `object ${index}\n`);
  await git(['add', '.'], local);
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixed fixture'], local);
  const commit = await git(['rev-parse', 'HEAD'], local), transfers = [], queries = [], proxyQueries = [];
  const userGitConfig = join(rootDir, 'user-gitconfig');
  writeFileSync(userGitConfig, '');
  const run = async ({ argv, cwd, env, signal }) => {
    let args = argv.slice(1);
    const url = `https://github.com/${repository}.git`;
    const proxyQuery = args.includes('--get-urlmatch');
    if (proxyQuery) proxyQueries.push({ argv, cwd, env });
    if (args.includes('fetch')) {
      transfers.push({ argv, cwd, env });
      assert.ok(args.includes(url), 'production transport must construct the fixed GitHub URL');
      args = ['-c', 'protocol.file.allow=always', ...args.map(value => value === url ? local : value)];
    }
    try { return (await exec(argv[0], args, { cwd, env: { ...process.env, ...env, ...proxyQuery ? { GIT_CONFIG_GLOBAL: userGitConfig } : {} },
      signal, windowsHide: true, timeout: 15000 })).stdout; }
    catch (error) {
      writeFileSync(join(base, 'transport-error.json'), JSON.stringify({ argv: args, cwd, code: error.code, stderr: error.stderr, stdout: error.stdout }, null, 2));
      throw error;
    }
  };
  const options = { rootDir, defaultModel: model, validateModel: async () => true,
    managerOptions: { entry, nativeFactory: () => null, bridgeFactory: () => ({ close: async () => {} }) },
    parentRepositoryOptions: { run, ...overrides } };
  let control = new SystemControl({}, options);
  t.after(() => control.close());
  const initial = await control.get({ view: 'topology' });
  await control.save({ revision: initial.revision, nodes: [...initial.nodes,
    { id: 'department', parent: 'root', kind: 'instance', name: '研发管理部', model },
    { id: 'testing', parent: 'department', kind: 'instance', name: '测试部门', model },
    { id: 'other', parent: 'root', kind: 'instance', name: '其他部门', model }] });
  const source = { id: 'github', kind: 'github', revision: 7, value: { enabled: true, config: { repository, cli: join(rootDir, 'parent-only-gh.ps1') } } };
  writeFileSync(source.value.config.cli, '# controlled helper: local fixture does not request credentials\n', { mode: 0o700 });
  const bind = () => {
    const original = control.manager.management.bind(control.manager);
    control.manager.management = async (id, request) => {
      if (request.path !== 'settings') return original(id, request);
      queries.push({ id, request: structuredClone(request) });
      assert.equal(request.method, 'GET', 'sharing must not edit any original Settings');
      return { status: 200, body: { sources: [structuredClone(source)] } };
    };
  };
  bind();
  return { get control() { return control; }, source, options, local, commit, transfers, queries, proxyQueries, userGitConfig,
    async reopen(extra = {}) { await control.close(); control = new SystemControl({}, { ...options, ...extra }); bind(); },
    get stateDir() { return control.stateDirectory('testing'); } };
}
const read = fixture => fixture.control.management('testing', { method: 'GET', path: 'parent-repository' }).then(result => result.body);
const save = (fixture, revision, parentId = 'department', repo = repository) =>
  fixture.control.management('testing', { method: 'PUT', path: 'parent-repository', body: { revision, parentId, repository: repo } }).then(result => result.body);

function missingSelection(fixture, id = 'testing', commit = '9'.repeat(40)) {
  const record = { revision: 7, selected: { parentId: 'department', repository, commit } };
  writeFileSync(join(fixture.control.stateDirectory(id), 'parent-repository.json'), JSON.stringify(record));
  return record;
}

test('a missing parent snapshot is visible, repaired at the verified HEAD, and never refreshed while present', async t => {
  const fixture = await setup(t), repos = fixture.control.parentRepositories;
  const before = missingSelection(fixture);
  const missing = await read(fixture);
  assert.equal(missing.cacheMissing, true);
  assert.deepEqual(await repos.ensureCache('other'), { repaired: false, reason: 'unselected' });
  assert.deepEqual(missing.selected, before.selected);
  assert.equal(fixture.transfers.length, 0, 'reading a selection never fetches');
  assert.equal((await repos.ensureCache('testing')).repaired, true);
  const result = await read(fixture);
  assert.deepEqual(result, { revision: 8, selected: { ...before.selected, commit: fixture.commit }, parent: missing.parent });
  const cache = join(fixture.stateDir, 'parent-repositories', fixture.commit);
  assert.equal(await git(['--git-dir', cache, 'show', 'HEAD:source.txt'], fixture.stateDir), 'fixed source');
  assert.equal(await git(['--git-dir', cache, 'rev-parse', '--is-bare-repository'], fixture.stateDir), 'true');
  assert.deepEqual(readdirSync(join(fixture.stateDir, 'parent-repositories')), [fixture.commit]);
  const queries = fixture.queries.length;
  assert.deepEqual(await repos.ensureCache('testing'), { repaired: false, reason: 'present' });
  assert.equal(fixture.queries.length, queries);
  assert.equal(fixture.transfers.length, 1);
  assert.deepEqual(await read(fixture), result);
});

test('startup restores a missing snapshot only after the upgrade checks release execution', async t => {
  const fixture = await setup(t);
  const before = missingSelection(fixture);
  await fixture.reopen({ executionHeld: true });
  await fixture.control.initialization;
  assert.equal(fixture.queries.length, 0);
  assert.equal(existsSync(join(fixture.stateDir, 'parent-repositories')), false);
  await fixture.control.releaseExecutionHold();
  await fixture.control.parentRepositoryRecovery;
  assert.equal((await read(fixture)).revision, before.revision + 1);
  assert.equal(fixture.transfers.length, 1);
  await fixture.reopen();
  await fixture.control.initialization;
  assert.equal((await read(fixture)).selected.commit, fixture.commit);
  assert.equal(fixture.transfers.length, 1);
});

for (const action of ['autoWakeInstance', 'start', 'restart']) {
  test(`${action} retries an offline startup repair without waiting for the download`, { timeout: 15000 }, async t => {
    let attempts = 0;
    const release = Promise.withResolvers();
    const fixture = await setup(t, { fetch: async options => {
      if (++attempts === 1) throw new Error('offline');
      await release.promise;
      return fetchGithubSnapshot(options);
    } });
    const before = missingSelection(fixture);
    await fixture.reopen();
    const { control, stateDir } = fixture;
    await control.initialization;
    assert.deepEqual((await control.parentRepositoryRecovery).failed.map(row => row.id), ['testing']);
    assert.equal(attempts, 1);
    try {
      if (action === 'autoWakeInstance') await control.autoWakeInstance('testing');
      else await control.action('testing', action, control.revision, { view: 'topology' });
      assert.equal(control.manager.instance('testing').phase, 'running');
      assert.deepEqual(readParentRepository(stateDir), before);
      assert.equal(attempts, 2);
    } finally { release.resolve(); }
    const deadline = Date.now() + 8000;
    while (readParentRepository(stateDir).revision === before.revision && Date.now() < deadline) await delay(25);
    assert.deepEqual(readParentRepository(stateDir), { revision: before.revision + 1, selected: { ...before.selected, commit: fixture.commit } });
    assert.equal(await git(['--git-dir', join(stateDir, 'parent-repositories', fixture.commit), 'show', 'HEAD:source.txt'], stateDir), 'fixed source');
    await control.autoWakeInstance('testing');
    assert.equal(attempts, 2, 'an intact cache never triggers another fetch');
  });
}

test('corrupt HEAD, a wrong snapshot ref and empty objects are detected and replaced with verified data', async t => {
  const fixture = await setup(t), { stateDir, commit, control } = fixture;
  const { selected } = await save(fixture, 0);
  const cache = join(stateDir, 'parent-repositories', commit), head = join(cache, 'HEAD'), objects = join(cache, 'objects');
  for (const damage of [
    () => writeFileSync(head, ''),
    () => writeFileSync(head, '1'.repeat(40) + '\n'),
    () => writeFileSync(head, 'ref: refs/heads/main\n'),
    () => writeFileSync(join(cache, 'refs', 'parent-repository', 'snapshot'), '2'.repeat(40) + '\n'),
    () => { rmSync(objects, { recursive: true }); mkdirSync(objects); },
  ]) {
    const before = await read(fixture);
    damage();
    assert.equal(parentRepositoryCachePresent(stateDir, selected), false);
    assert.equal((await read(fixture)).cacheMissing, true);
    const summary = await control.parentRepositories.repairMissingCaches();
    assert.deepEqual(summary.failed, []);
    assert.deepEqual(summary.repaired, [{ id: 'testing', commit }]);
    assert.deepEqual(await read(fixture), { ...before, revision: before.revision + 1 });
    assert.equal(await git(['--git-dir', cache, 'show', 'HEAD:source.txt'], stateDir), 'fixed source');
    assert.deepEqual(await control.parentRepositories.ensureCache('testing'), { repaired: false, reason: 'present' });
  }
});

test('manual save repairs a corrupt cache for the same commit without accepting unsafe files', async t => {
  const fixture = await setup(t), { stateDir, commit } = fixture;
  const before = await save(fixture, 0), cache = join(stateDir, 'parent-repositories', commit);
  writeFileSync(join(cache, 'HEAD'), '');
  const alternates = join(cache, 'objects', 'info', 'alternates');
  mkdirSync(join(cache, 'objects', 'info'), { recursive: true });
  writeFileSync(alternates, join(fixture.local, '.git', 'objects'));
  await assert.rejects(save(fixture, before.revision), { status: 409 });
  assert.equal(readParentRepository(stateDir).revision, before.revision);
  rmSync(alternates);
  const result = await save(fixture, before.revision);
  assert.deepEqual(result, { ...before, revision: before.revision + 1 });
  assert.equal(parentRepositoryCachePresent(stateDir, result.selected), true);
  assert.equal(await git(['--git-dir', cache, 'show', 'HEAD:source.txt'], stateDir), 'fixed source');
});

test('in-place HEAD damage during final validation keeps the verified download available for recovery', async t => {
  const fixture = await setup(t), { control, stateDir, commit } = fixture;
  const { selected } = await save(fixture, 0);
  const cache = join(stateDir, 'parent-repositories', commit);
  const before = missingSelection(fixture);
  const management = control.manager.management;
  let reads = 0;
  control.manager.management = async (...args) => {
    const response = await management(...args);
    if (++reads === 2) writeFileSync(join(cache, 'HEAD'), '');
    return response;
  };
  const result = await control.parentRepositories.ensureCache('testing');
  assert.deepEqual(result, { repaired: true, commit });
  assert.equal(parentRepositoryCachePresent(stateDir, selected), true);
  assert.deepEqual(readParentRepository(stateDir), { revision: before.revision + 1, selected });
  assert.equal(fixture.transfers.length, 2, 'one initial save and one recovery download');
  assert.equal(await git(['--git-dir', cache, 'show', 'HEAD:source.txt'], stateDir), 'fixed source');
  assert.ok(!readdirSync(join(stateDir, 'parent-repositories')).some(name => name.startsWith('.fetch-')));
});

test('snapshot presence resolves detached and packed refs, honors loose overrides and never follows linked refs or packs', async t => {
  const fixture = await setup(t, {}, true), { stateDir, commit } = fixture;
  const { selected } = await save(fixture, 0);
  const cache = join(stateDir, 'parent-repositories', commit), head = join(cache, 'HEAD');
  const present = () => parentRepositoryCachePresent(stateDir, selected);
  const ref = 'refs/parent-repository/snapshot', packed = join(cache, 'packed-refs');
  await git(['--git-dir', cache, 'pack-refs', '--all'], stateDir);
  assert.ok(!existsSync(join(cache, ref)));
  assert.equal(present(), true);
  mkdirSync(join(cache, 'refs', 'parent-repository'), { recursive: true });
  writeFileSync(join(cache, ref), '3'.repeat(40) + '\n');
  assert.equal(present(), false, 'a stale loose ref shadows the packed value');
  rmSync(join(cache, ref));
  const packDir = join(cache, 'objects', 'pack');
  const idx = join(packDir, readdirSync(packDir).find(name => name.endsWith('.idx')));
  for (const path of [packed, join(cache, 'refs', 'parent-repository'), idx, packDir]) {
    const backup = path + '.saved';
    renameSync(path, backup);
    const file = path === packed || path === idx;
    if (path !== join(cache, 'refs', 'parent-repository')) assert.equal(present(), false);
    if (!file || process.platform !== 'win32') {
      symlinkSync(backup, path, process.platform === 'win32' ? 'junction' : undefined);
      assert.equal(present(), false);
      await assert.rejects(fixture.control.parentRepositories.ensureCache('testing'), { status: 409 });
      rmSync(path, { recursive: true });
    }
    renameSync(backup, path);
    assert.equal(present(), true);
  }
  writeFileSync(packed, '4'.repeat(40) + ' ' + ref + '\n');
  assert.equal(present(), false);
  writeFileSync(head, commit + '\n');
  assert.equal(present(), true);
  writeFileSync(head, commit + ' '.repeat(1024));
  assert.equal(present(), false);
  writeFileSync(head, commit + '\n');
  rmSync(join(cache, 'objects'), { recursive: true });
  cpSync(join(fixture.local, '.git', 'objects'), join(cache, 'objects'), { recursive: true });
  assert.equal(present(), true, 'loose objects do not need a pack');
  const bucket = join(cache, 'objects', commit.slice(0, 2)), object = join(bucket, commit.slice(2));
  for (const path of process.platform === 'win32' ? [bucket] : [bucket, object]) {
    const backup = path + '.saved';
    renameSync(path, backup);
    symlinkSync(backup, path, process.platform === 'win32' ? 'junction' : undefined);
    assert.equal(present(), false, 'the selected loose object must not be read through a link');
    rmSync(path, { recursive: true });
    renameSync(backup, path);
  }
});

test('a detached HEAD still requires a physical refs directory and recovery never follows a linked one', async t => {
  const fixture = await setup(t), { stateDir, commit, control } = fixture;
  const before = await save(fixture, 0), cache = join(stateDir, 'parent-repositories', commit);
  const refs = join(cache, 'refs'), outside = join(stateDir, 'saved-refs');
  const present = () => parentRepositoryCachePresent(stateDir, before.selected);
  writeFileSync(join(cache, 'HEAD'), commit + '\n');
  const detached = present();
  renameSync(refs, outside);
  const missing = present();
  symlinkSync(outside, refs, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual([detached, missing, present()], [true, false, false]);
  assert.equal((await read(fixture)).cacheMissing, true);
  await assert.rejects(control.parentRepositories.ensureCache('testing'), { status: 409 });
  assert.equal(readParentRepository(stateDir).revision, before.revision);
  assert.equal(readFileSync(join(outside, 'parent-repository', 'snapshot'), 'utf8').trim(), commit);
  rmSync(refs, { recursive: true });
  assert.deepEqual(await control.parentRepositories.ensureCache('testing'), { repaired: true, commit });
  assert.deepEqual(await read(fixture), { ...before, revision: before.revision + 1 });
});

test('unrelated loose objects cannot hide a lost selected commit or prevent its recovery', async t => {
  const fixture = await setup(t), { stateDir, commit, control, local } = fixture;
  const before = await save(fixture, 0), cache = join(stateDir, 'parent-repositories', commit);
  const objects = join(cache, 'objects'), bucket = join(objects, commit.slice(0, 2));
  const selected = join(bucket, commit.slice(2)), present = () => parentRepositoryCachePresent(stateDir, before.selected);
  rmSync(objects, { recursive: true });
  cpSync(join(local, '.git', 'objects'), objects, { recursive: true });
  assert.deepEqual(readdirSync(join(objects, 'pack')), []);
  assert.equal(present(), true);
  rmSync(selected);
  const blob = await git(['rev-parse', 'HEAD:source.txt'], local);
  assert.equal(await git(['--git-dir', cache, 'cat-file', '-t', blob], stateDir), 'blob');
  assert.equal(present(), false);
  assert.equal((await read(fixture)).cacheMissing, true);
  assert.deepEqual(await control.parentRepositories.ensureCache('testing'), { repaired: true, commit });
  assert.deepEqual(await read(fixture), { ...before, revision: before.revision + 1 });
  assert.equal(await git(['--git-dir', cache, 'show', 'HEAD:source.txt'], stateDir), 'fixed source');
  assert.deepEqual(await control.parentRepositories.ensureCache('testing'), { repaired: false, reason: 'present' });
});

test('a fresh snapshot whose HEAD differs from the selected commit cannot be published', async t => {
  const fixture = await setup(t, { fetch: async options => {
    const commit = await fetchGithubSnapshot(options);
    writeFileSync(join(options.target, 'HEAD'), 'ref: refs/heads/main\n');
    return commit;
  } });
  const before = missingSelection(fixture);
  await assert.rejects(fixture.control.parentRepositories.ensureCache('testing'), { status: 409 });
  assert.deepEqual(readParentRepository(fixture.stateDir), before);
  assert.deepEqual(readdirSync(join(fixture.stateDir, 'parent-repositories')), []);
});

test('presence requires the physical private directory, HEAD file and objects directory without links', async t => {
  const fixture = await setup(t), { stateDir } = fixture;
  const { selected } = await save(fixture, 0);
  const root = join(stateDir, 'parent-repositories'), cache = join(root, selected.commit);
  const present = () => parentRepositoryCachePresent(stateDir, selected);
  assert.ok(present());
  assert.equal(parentRepositoryCachePresent(stateDir, null), false);
  assert.equal(parentRepositoryCachePresent(stateDir, { commit: '../' + selected.commit }), false);
  for (const path of [join(cache, 'HEAD'), join(cache, 'objects'), cache, root]) {
    const backup = path + '.saved';
    renameSync(path, backup);
    assert.equal(present(), false);
    if (process.platform !== 'win32' || path !== join(cache, 'HEAD')) {
      symlinkSync(backup, path, process.platform === 'win32' ? 'junction' : undefined);
      assert.equal(present(), false);
      assert.equal((await read(fixture)).cacheMissing, true);
      rmSync(path, { recursive: true });
    }
    renameSync(backup, path);
    assert.ok(present());
  }
});

test('one sweep isolates invalid and offline departments and shares a single verified new HEAD across stale siblings', async t => {
  const fixture = await setup(t), { control } = fixture;
  const siblings = ['broken', 'offline', 'testing2'];
  await control.save({ revision: control.revision, nodes: [...control.nodes,
    ...siblings.map(id => ({ id, name: id, parent: 'department', kind: 'instance', model }))] });
  const broken = join(control.stateDirectory('broken'), 'parent-repository.json');
  writeFileSync(broken, 'invalid');
  for (const id of ['offline', 'testing', 'testing2']) missingSelection(fixture, id);
  const run = control.parentRepositories.run;
  control.parentRepositories.run = input => input.argv.includes('fetch') &&
    input.argv.some(arg => arg.includes('offline')) ? Promise.reject(new Error('private-sentinel')) : run(input);
  const summary = await control.parentRepositories.repairMissingCaches();
  assert.deepEqual(summary.failed.map(item => item.id), ['broken', 'offline']);
  assert.doesNotMatch(JSON.stringify(summary), /sentinel|parent-only-gh/);
  assert.deepEqual(summary.skipped.map(item => item.id), ['department', 'other']);
  assert.deepEqual(summary.repaired, ['testing', 'testing2'].map(id => ({ id, commit: fixture.commit })));
  assert.equal(fixture.transfers.length, 1);
  assert.equal(readFileSync(broken, 'utf8'), 'invalid');
  for (const id of ['testing', 'testing2']) {
    const dir = control.stateDirectory(id);
    assert.equal(readParentRepository(dir).revision, 8);
    assert.equal(await git(['--git-dir', join(dir, 'parent-repositories', fixture.commit), 'show', 'HEAD:source.txt'], dir), 'fixed source');
  }
  assert.deepEqual(readdirSync(join(control.stateDirectory('offline'), 'parent-repositories')), []);
  control.parentRepositories.run = run;
  const retry = await control.parentRepositories.repairMissingCaches();
  assert.deepEqual(retry.repaired, [{ id: 'offline', commit: fixture.commit }]);
  assert.equal(readParentRepository(fixture.stateDir).revision, 8);
});

test('a pinned sibling wins over a newer HEAD, but tampered sibling objects cannot enter the cache', async t => {
  const fixture = await setup(t), { control } = fixture;
  await control.save({ revision: control.revision, nodes: [...control.nodes,
    { id: 'second', name: '二部', parent: 'department', kind: 'instance', model }] });
  await save(fixture, 0);
  writeFileSync(join(fixture.local, 'source.txt'), 'new HEAD');
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'advance'], fixture.local);
  const head = await git(['rev-parse', 'HEAD'], fixture.local);
  const second = control.stateDirectory('second'), before = missingSelection(fixture, 'second', fixture.commit);
  const repos = control.parentRepositories;
  assert.equal((await repos.ensureCache('second')).commit, fixture.commit);
  assert.equal(fixture.proxyQueries.length, 1, 'no remote lookup for the exact pin');
  assert.deepEqual(readParentRepository(second), { ...before, revision: 8 });
  const cache = join(second, 'parent-repositories');
  rmSync(cache, { recursive: true });
  const config = join(fixture.stateDir, 'parent-repositories', fixture.commit, 'config');
  writeFileSync(config, readFileSync(config, 'utf8') + '\n[credential]\n\thelper = !injected\n');
  await assert.rejects(repos.ensureCache('second', { refreshToHead: false }), { status: 409 });
  assert.deepEqual(readParentRepository(second), { ...before, revision: 8 });
  assert.deepEqual(readdirSync(cache), []);
  assert.equal((await repos.ensureCache('second')).commit, head);
  assert.deepEqual(readdirSync(cache), [head]);
  assert.equal(await git(['--git-dir', join(cache, head), 'show', 'HEAD:source.txt'], second), 'new HEAD');
});

test('repair checks the current parent, active connection, repository and CLI before using a missing selection', async t => {
  const fixture = await setup(t), { control, source } = fixture;
  const before = missingSelection(fixture), original = structuredClone(source.value);
  for (const value of [{ ...original, enabled: false }, { enabled: true, config: { ...original.config, repository: 'other/repo' } },
    { enabled: true, config: { repository, cli: ' ' } }]) {
    source.value = value;
    await assert.rejects(control.parentRepositories.ensureCache('testing'), { status: 409 });
    assert.deepEqual(readParentRepository(fixture.stateDir), before);
  }
  source.value = original;
  await control.save({ revision: control.revision, update: { id: 'testing', changes: { parent: 'other' } } });
  const queries = fixture.queries.length;
  await assert.rejects(control.parentRepositories.ensureCache('testing'), { status: 409 });
  assert.equal(fixture.queries.length, queries);
  assert.equal(fixture.transfers.length, 0);
  assert.deepEqual(readParentRepository(fixture.stateDir), before);
});

test('repair excludes competing saves but local revocation wins before publication', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const fixture = await setup(t, { fetch: async options => {
    const commit = await fetchGithubSnapshot(options);
    entered.resolve();
    await release.promise;
    return commit;
  } });
  const before = missingSelection(fixture), repos = fixture.control.parentRepositories;
  const repair = repos.ensureCache('testing');
  await entered.promise;
  try {
    await assert.rejects(save(fixture, before.revision), { status: 409 });
    await assert.rejects(repos.ensureCache('testing'), { status: 409 });
    assert.equal((await save(fixture, before.revision, null, null)).selected, null);
  } finally { release.resolve(); }
  await assert.rejects(repair, { status: 409 });
  assert.deepEqual(readParentRepository(fixture.stateDir), { revision: 8, selected: null });
  assert.deepEqual(readdirSync(join(fixture.stateDir, 'parent-repositories')), []);
  assert.equal(fixture.transfers.length, 1);
  assert.deepEqual(await repos.ensureCache('testing'), { repaired: false, reason: 'unselected' });
});

test('revocation while waiting for the parent prevents starting a repair download', async t => {
  const fixture = await setup(t), { manager, parentRepositories } = fixture.control;
  const before = missingSelection(fixture);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), management = manager.management;
  manager.management = async (...args) => {
    entered.resolve();
    await release.promise;
    return management(...args);
  };
  const pending = parentRepositories.ensureCache('testing');
  await entered.promise;
  try { await save(fixture, before.revision, null, null); }
  finally { release.resolve(); }
  await assert.rejects(pending, { status: 409 });
  assert.equal(fixture.transfers.length, 0);
  assert.deepEqual(readParentRepository(fixture.stateDir), { revision: 8, selected: null });
});

test('a verified repair can replace a leftover empty directory but never follows a linked destination', async t => {
  const fixture = await setup(t), { stateDir, commit } = fixture;
  const before = missingSelection(fixture, 'testing', commit);
  const cache = join(stateDir, 'parent-repositories', commit), outside = join(fixture.options.rootDir, 'outside');
  mkdirSync(join(stateDir, 'parent-repositories'));
  mkdirSync(outside);
  symlinkSync(outside, cache, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(fixture.control.parentRepositories.ensureCache('testing'), { status: 409 });
  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(readParentRepository(stateDir), before);
  rmSync(cache, { recursive: true });
  mkdirSync(cache);
  assert.equal((await fixture.control.parentRepositories.ensureCache('testing')).commit, commit);
  assert.equal(await git(['--git-dir', cache, 'show', 'HEAD:source.txt'], stateDir), 'fixed source');
  assert.deepEqual(readParentRepository(stateDir), { ...before, revision: 8 });
});

test('recovering missing HEAD or objects keeps the incomplete snapshot separate from the verified replacement', async t => {
  const fixture = await setup(t), { stateDir, commit } = fixture;
  await save(fixture, 0);
  const root = join(stateDir, 'parent-repositories'), cache = join(root, commit);
  for (const name of ['HEAD', 'objects']) {
    renameSync(join(cache, name), join(fixture.options.rootDir, name));
    const before = await read(fixture);
    assert.equal(before.cacheMissing, true);
    await fixture.control.parentRepositories.ensureCache('testing');
    assert.equal((await read(fixture)).revision, before.revision + 1);
    assert.equal(await git(['--git-dir', cache, 'show', 'HEAD:source.txt'], stateDir), 'fixed source');
    const backups = readdirSync(root).filter(entry => entry !== commit);
    assert.ok(backups.some(entry => !existsSync(join(root, entry, name)) && existsSync(join(root, entry, 'config'))));
    assert.ok(backups.every(entry => !entry.startsWith('.fetch-')));
  }
});

test('startup does not wait for Git and closing cancels recovery without publishing', { timeout: 10000 }, async t => {
  const entered = Promise.withResolvers();
  const fixture = await setup(t, { fetch: async ({ signal }) => {
    entered.resolve();
    await delay(60000, undefined, { signal });
  } });
  const before = missingSelection(fixture);
  await fixture.reopen();
  await Promise.all([fixture.control.initialization, entered.promise]);
  await fixture.control.close();
  assert.deepEqual(readParentRepository(fixture.stateDir), before);
  assert.deepEqual(readdirSync(join(fixture.stateDir, 'parent-repositories')), []);
});

test('scoped read offers the exact direct parent without exposing its CLI or changing source settings', async t => {
  const fixture = await setup(t);
  assert.deepEqual(await read(fixture), { revision: 0, parent: { id: 'department', name: '研发管理部', repository }, selected: null });
  assert.deepEqual(fixture.queries.map(query => query.id), ['department']);
  assert.equal(fixture.transfers.length, 0);
  assert.equal(existsSync(join(fixture.stateDir, 'parent-repository.json')), false);
  const root = await fixture.control.management('root', { method: 'GET', path: 'parent-repository' });
  assert.deepEqual(root.body, { revision: 0, parent: null, selected: null });
  const cleared = await fixture.control.management('root', { method: 'PUT', path: 'parent-repository',
    body: { revision: 0, parentId: null, repository: null } });
  assert.deepEqual(cleared.body, { revision: 1, parent: null, selected: null });
});

test('selection persists an actual fixed commit and its complete objects in the child private bare cache', async t => {
  const fixture = await setup(t), before = readFileSync(fixture.control.file, 'utf8');
  const selected = await save(fixture, 0);
  assert.deepEqual(selected, { revision: 1, parent: { id: 'department', name: '研发管理部', repository },
    selected: { parentId: 'department', repository, commit: fixture.commit } });
  const cache = join(fixture.stateDir, 'parent-repositories', fixture.commit);
  assert.equal(await git(['--git-dir', cache, 'show', `${fixture.commit}:source.txt`], fixture.stateDir), 'fixed source');
  assert.equal(await git(['--git-dir', cache, 'rev-parse', '--is-bare-repository'], fixture.stateDir), 'true');
  assert.equal(await git(['--git-dir', cache, 'remote'], fixture.stateDir), '');
  assert.doesNotMatch(readFileSync(join(cache, 'config'), 'utf8'), /credential|parent-only|github|include|extraheader/i);
  assert.deepEqual(JSON.parse(readFileSync(join(fixture.stateDir, 'parent-repository.json'), 'utf8')), { revision: 1, selected: selected.selected });
  assert.equal(readFileSync(fixture.control.file, 'utf8'), before, 'repository selection does not change tools, admission or organization settings');
  assert.ok(fixture.queries.every(query => query.id === 'department'));
  await fixture.reopen();
  assert.deepEqual(await read(fixture), selected);
  assert.deepEqual(readdirSync(join(fixture.stateDir, 'parent-repositories')), [fixture.commit]);
});

test('selection rejects forged parents, arbitrary URLs, stale revisions and unknown fields', async t => {
  const fixture = await setup(t);
  for (const body of [
    { revision: 0, parentId: 'root', repository }, { revision: 0, parentId: 'department', repository: 'other/repo' },
    { revision: 0, parentId: 'department', repository: 'https://example.invalid/repo' },
    { revision: 0, parentId: null, repository }, { revision: 0, parentId: 'department', repository: null },
    { revision: 0, parentId: 'department', repository, cli: '/injected' }, { revision: -1, parentId: null, repository: null },
  ]) await assert.rejects(fixture.control.management('testing', { method: 'PUT', path: 'parent-repository', body }), error => [400, 409].includes(error.status));
  await save(fixture, 0);
  await assert.rejects(save(fixture, 0), error => error.status === 409);
  assert.equal(fixture.transfers.length, 1);
  await assert.rejects(fixture.control.management('missing', { method: 'GET', path: 'parent-repository' }), error => error.status === 404);
});

test('cancelling the selection persists null while keeping the already acquired immutable code', async t => {
  const fixture = await setup(t);
  await save(fixture, 0);
  const cleared = await save(fixture, 1, null, null);
  assert.deepEqual(cleared.selected, null);
  assert.equal(cleared.revision, 2);
  assert.equal(fixture.transfers.length, 1);
  assert.equal(existsSync(join(fixture.stateDir, 'parent-repositories', fixture.commit, 'objects')), true);
  await fixture.reopen();
  assert.deepEqual(await read(fixture), cleared);
});

test('a failed fetch does not overwrite the original selection or expose transport output', async t => {
  let fail = false;
  const fixture = await setup(t, { fetch: async options => {
    if (fail) throw new Error('token=never-expose-this-sentinel');
    return fetchGithubSnapshot(options);
  } });
  const saved = await save(fixture, 0), bytes = readFileSync(join(fixture.stateDir, 'parent-repository.json'), 'utf8');
  fail = true;
  await assert.rejects(save(fixture, 1), error => error.status === 502 && !error.message.includes('sentinel'));
  assert.equal(readFileSync(join(fixture.stateDir, 'parent-repository.json'), 'utf8'), bytes);
  assert.deepEqual(await read(fixture), saved);
  assert.deepEqual(readdirSync(join(fixture.stateDir, 'parent-repositories')), [fixture.commit]);
});

test('unavailable parent settings leave the saved version visible and cannot prevent local cancellation', async t => {
  const fixture = await setup(t), selected = await save(fixture, 0);
  fixture.control.manager.management = async () => { throw new Error('private unavailable detail'); };
  assert.deepEqual(await read(fixture), { ...selected, parent: { ...selected.parent, unavailable: true } });
  fixture.control.manager.management = () => assert.fail('cancellation must never contact a parent or change original Settings');
  const cleared = await save(fixture, 1, null, null);
  assert.equal(cleared.revision, 2); assert.equal(cleared.selected, null);
  assert.equal(cleared.parent.unavailable, true);
  await fixture.reopen();
  assert.equal((await read(fixture)).selected, null);
});

test('a parent without a configured repository differs from unavailable parent settings', async t => {
  const fixture = await setup(t);
  fixture.source.value.config = { repository: '', cli: '' };
  assert.deepEqual(await read(fixture), { revision: 0, parent: { id: 'department', name: '研发管理部', repository: null }, selected: null });
  await assert.rejects(save(fixture, 0), error => error.status === 409);
});

test('the connection and its original block revision are rechecked after fetching a fixed version', async t => {
  const fixture = await setup(t, { fetch: async options => {
    const commit = await fetchGithubSnapshot(options);
    fixture.source.revision++;
    fixture.source.value.config.cli = join(fixture.options.rootDir, 'other-account.ps1');
    return commit;
  } });
  await assert.rejects(save(fixture, 0), error => error.status === 409);
  assert.equal(existsSync(join(fixture.stateDir, 'parent-repository.json')), false);
  assert.deepEqual(readdirSync(join(fixture.stateDir, 'parent-repositories')), []);
});

test('an organization removed during fetch cannot persist a new selection', async t => {
  const fixture = await setup(t, { fetch: async options => {
    const commit = await fetchGithubSnapshot(options);
    await fixture.control.save({ revision: fixture.control.revision, nodes: fixture.control.nodes.filter(node => node.id !== 'testing') });
    return commit;
  } });
  const stateDir = fixture.stateDir;
  await assert.rejects(save(fixture, 0), error => error.status === 404 || error.status === 409);
  assert.equal(existsSync(join(stateDir, 'parent-repository.json')), false);
});

test('moving the department during acquisition cannot bind its old parent or use the new parent account', async t => {
  const fixture = await setup(t, { fetch: async options => {
    const commit = await fetchGithubSnapshot(options);
    await fixture.control.save({ revision: fixture.control.revision, update: { id: 'testing', changes: { parent: 'other' } } });
    return commit;
  } });
  await assert.rejects(save(fixture, 0), error => error.status === 409);
  assert.equal(fixture.control.nodes.find(node => node.id === 'testing').parent, 'other');
  assert.equal(existsSync(join(fixture.stateDir, 'parent-repository.json')), false);
  assert.ok(fixture.queries.every(query => query.id === 'department'));
});

test('two simultaneous saves for one child cannot both replace the same selection revision', async t => {
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  const fixture = await setup(t, { fetch: async options => { entered(); await held; return fetchGithubSnapshot(options); } });
  const first = save(fixture, 0);
  await waiting;
  await assert.rejects(save(fixture, 0), error => error.status === 409);
  release();
  assert.equal((await first).revision, 1);
  assert.equal(fixture.transfers.length, 1);
});

test('local cancellation wins over a fetch that is still waiting and the late fetch cannot restore the selection', async t => {
  let entered, release, blocked = false;
  const waiting = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  const fixture = await setup(t, { fetch: async options => {
    if (blocked) { entered(); await held; }
    return fetchGithubSnapshot(options);
  } });
  await save(fixture, 0);
  blocked = true;
  const fetching = save(fixture, 1);
  await waiting;
  const cancelled = await save(fixture, 1, null, null);
  assert.equal(cancelled.revision, 2); assert.equal(cancelled.selected, null);
  release();
  await assert.rejects(fetching, error => error.status === 409);
  assert.equal((await read(fixture)).selected, null);
  assert.equal(JSON.parse(readFileSync(join(fixture.stateDir, 'parent-repository.json'), 'utf8')).revision, 2);
});

test('reusing an existing commit verifies its cache instead of accepting added credentials or object alternates', async t => {
  const fixture = await setup(t);
  await save(fixture, 0);
  const cache = join(fixture.stateDir, 'parent-repositories', fixture.commit), file = join(cache, 'config');
  const original = readFileSync(file, 'utf8'), record = readFileSync(join(fixture.stateDir, 'parent-repository.json'), 'utf8');
  writeFileSync(file, original + '\n[credential]\n\thelper = !injected-command\n');
  await assert.rejects(save(fixture, 1), error => error.status === 409);
  assert.equal(readFileSync(join(fixture.stateDir, 'parent-repository.json'), 'utf8'), record);
  writeFileSync(file, original);
  assert.equal((await save(fixture, 1)).revision, 2, 'an unchanged verified object snapshot can be reused');
  mkdirSync(join(cache, 'objects', 'info'), { recursive: true });
  writeFileSync(join(cache, 'objects', 'info', 'alternates'), join(fixture.local, '.git', 'objects'));
  await assert.rejects(save(fixture, 2), error => error.status === 409);
});

test('a duplicate commit appearing during final parent validation is verified before publication', async t => {
  const fixture = await setup(t);
  await save(fixture, 0);
  const cache = join(fixture.stateDir, 'parent-repositories', fixture.commit), backup = join(fixture.options.rootDir, 'saved-bare');
  await save(fixture, 1, null, null);
  renameSync(cache, backup);
  const runner = fixture.control.parentRepositories.run;
  const management = fixture.control.manager.management;
  let fetched = false, replaced = false;
  fixture.control.parentRepositories.run = async input => {
    const output = await runner(input);
    if (input.argv.includes('fsck') && input.argv.some(arg => arg.includes('.fetch-'))) fetched = true;
    return output;
  };
  fixture.control.manager.management = async (id, request) => {
    const output = await management(id, request);
    if (fetched && !replaced) {
      replaced = true;
      cpSync(backup, cache, { recursive: true });
      writeFileSync(join(cache, 'config'), readFileSync(join(cache, 'config'), 'utf8') + '\n[http]\n\textraHeader = Authorization: hidden\n');
    }
    return output;
  };
  await assert.rejects(save(fixture, 2), error => error.status === 409);
  assert.equal((await read(fixture)).selected, null);
  assert.ok(replaced);
});

test('cache and selection links are rejected without following them outside the child state', async t => {
  const fixture = await setup(t), outside = join(fixture.options.rootDir, 'foreign');
  mkdirSync(outside);
  const file = join(outside, 'selection.json');
  writeFileSync(file, '{"revision":9,"selected":null}');
  symlinkSync(outside, join(fixture.stateDir, 'parent-repository.json'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(read(fixture), error => error.status === 500);
  await assert.rejects(save(fixture, 9, null, null), error => error.status === 500);
  assert.equal(readFileSync(file, 'utf8'), '{"revision":9,"selected":null}');
  const cacheFixture = await setup(t);
  symlinkSync(outside, join(cacheFixture.stateDir, 'parent-repositories'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(save(cacheFixture, 0), error => error.status === 409);
  assert.deepEqual(readdirSync(outside), ['selection.json']);
});

test('fetch uses only the parent helper for a fixed HTTPS URL and clears hostile ambient Git settings', async t => {
  const fixture = await setup(t);
  const original = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT, GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
    GIT_TRACE_CURL: process.env.GIT_TRACE_CURL, GIT_DIR: process.env.GIT_DIR };
  t.after(() => { for (const [key, value] of Object.entries(original)) value === undefined ? delete process.env[key] : process.env[key] = value; });
  Object.assign(process.env, { GH_TOKEN: 'ambient-secret', GITHUB_TOKEN: 'ambient-other', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.https://evil.invalid/.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/', GIT_TRACE_CURL: '1', GIT_DIR: fixture.local });
  await save(fixture, 0);
  const { argv, env } = fixture.transfers[0];
  assert.equal(env.GH_TOKEN, undefined); assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.GIT_CONFIG_COUNT, undefined); assert.equal(env.GIT_CONFIG_KEY_0, undefined); assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
  assert.equal(env.GIT_TRACE_CURL, undefined); assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_CONFIG_GLOBAL, nullDevice); assert.equal(env.GIT_CONFIG_NOSYSTEM, '1'); assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1');
  assert.ok(argv.includes('http.followRedirects=false')); assert.ok(argv.includes('protocol.allow=never'));
  assert.ok(argv.includes('--recurse-submodules=no'));
  assert.equal(argv.filter(value => value.startsWith('credential.https://github.com.helper=')).length, 1);
  assert.ok(argv.find(value => value.startsWith('credential.https://github.com.helper=')).includes('parent-only-gh.ps1'));
  assert.ok(argv.includes(`https://github.com/${repository}.git`));
});

test('fetch honors only the user-level proxy matched to its fixed GitHub URL without exposing or saving it', async t => {
  const fixture = await setup(t), proxy = 'http://proxy-user:private-proxy-sentinel@127.0.0.1:7897';
  const included = join(fixture.options.rootDir, 'ignored-include');
  writeFileSync(included, '[http]\n\tproxy = http://included.invalid\n');
  writeFileSync(fixture.userGitConfig, `[http]\n\tproxy = http://fallback.invalid\n[http "https://github.com/${repository}.git"]\n\tproxy = ${proxy}\n`
    + '[url "https://rewrite.invalid/"]\n\tinsteadOf = https://github.com/\n[credential]\n\thelper = !untrusted-helper\n'
    + `[include]\n\tpath = ${included.replaceAll('\\', '/')}\n`);
  const originalProxy = process.env.SUPERJARVIS_PARENT_REPOSITORY_PROXY;
  const selected = await save(fixture, 0);
  assert.equal(fixture.proxyQueries.length, 1);
  const query = fixture.proxyQueries[0];
  assert.deepEqual(query.argv, ['git', 'config', '--global', '--no-includes', '--get-urlmatch', 'http.proxy', `https://github.com/${repository}.git`]);
  assert.equal(query.cwd, fixture.control.stateDirectory('department'));
  assert.equal(query.env.GIT_CONFIG_GLOBAL, undefined); assert.equal(query.env.GIT_CONFIG_NOSYSTEM, '1');
  const transfer = fixture.transfers[0], flag = transfer.argv.find(value => value.startsWith('--config-env=http.proxy='));
  assert.ok(flag, 'the matched user proxy must reach the real Git transport');
  assert.equal(transfer.env[flag.slice('--config-env=http.proxy='.length)], proxy);
  assert.ok(!transfer.argv.join('\0').includes(proxy), 'proxy credentials cannot enter command arguments');
  assert.equal(transfer.env.GIT_CONFIG_GLOBAL, nullDevice, 'the download still excludes all global Git configuration');
  assert.equal(process.env.SUPERJARVIS_PARENT_REPOSITORY_PROXY, originalProxy);
  const cache = join(fixture.stateDir, 'parent-repositories', selected.selected.commit);
  assert.doesNotMatch(readFileSync(join(cache, 'config'), 'utf8'), /proxy|sentinel|rewrite|untrusted|include/i);
  assert.doesNotMatch(readFileSync(join(fixture.stateDir, 'parent-repository.json'), 'utf8'), /proxy|sentinel/i);
  await save(fixture, 1, null, null);
  assert.equal(fixture.proxyQueries.length, 1, 'local cancellation never consults a parent network configuration');
});

test('a missing user proxy keeps the original transport path for both subprocess error shapes', async t => {
  for (const property of ['code', 'exitCode']) {
    const fixture = await setup(t), run = fixture.control.parentRepositories.run;
    fixture.control.parentRepositories.run = input => input.argv.includes('--get-urlmatch')
      ? Promise.reject(Object.assign(new Error('no matching proxy'), { [property]: 1 })) : run(input);
    assert.equal((await save(fixture, 0)).selected.commit, fixture.commit);
    assert.ok(!fixture.transfers[0].argv.some(value => value.startsWith('--config-env=http.proxy=')));
  }
});

test('an explicitly empty URL-matched user proxy overrides a broader proxy without being treated as absent', async t => {
  const fixture = await setup(t);
  writeFileSync(fixture.userGitConfig, `[http]\n\tproxy = http://fallback.invalid\n[http "https://github.com/${repository}.git"]\n\tproxy =\n`);
  await save(fixture, 0);
  const transfer = fixture.transfers[0], flag = transfer.argv.find(value => value.startsWith('--config-env=http.proxy='));
  assert.ok(flag); assert.equal(transfer.env[flag.slice('--config-env=http.proxy='.length)], '');
});

test('a failed user proxy lookup fails closed without exposing its output or starting a download', async t => {
  const fixture = await setup(t), run = fixture.control.parentRepositories.run;
  fixture.control.parentRepositories.run = input => input.argv.includes('--get-urlmatch')
    ? Promise.reject(Object.assign(new Error('proxy-password=private-sentinel'), { exitCode: 128 })) : run(input);
  await assert.rejects(save(fixture, 0), error => error.status === 503 && /Git.*代理/.test(error.message) && !error.message.includes('sentinel'));
  assert.equal(fixture.transfers.length, 0);
  assert.equal(existsSync(join(fixture.stateDir, 'parent-repository.json')), false);
});

test('fetch interruption during proxy discovery cannot silently fall back to an unconfigured download', async t => {
  const fixture = await setup(t);
  for (const reason of [new DOMException('timed out', 'TimeoutError'), new DOMException('cancelled', 'AbortError')]) {
    const controller = new AbortController(), calls = [];
    await assert.rejects(fetchGithubSnapshot({ repository, cli: fixture.source.value.config.cli,
      parentStateDir: fixture.control.stateDirectory('department'), target: join(fixture.options.rootDir, 'never-created.git'), signal: controller.signal,
      run: async input => { calls.push(input.argv); controller.abort(reason); throw Object.assign(new Error('private-sentinel'), { exitCode: 1 }); } }),
    error => error.status === 503 && error.message.includes(reason.name === 'TimeoutError' ? '超时' : '取消') && !error.message.includes('sentinel'));
    assert.equal(calls.length, 1); assert.ok(calls[0].includes('--get-urlmatch'));
    assert.equal(existsSync(join(fixture.options.rootDir, 'never-created.git')), false);
  }
});

test('a timed out or cancelled download returns a distinct safe Chinese message', async t => {
  const fixture = await setup(t);
  for (const reason of [new DOMException('timed out', 'TimeoutError'), new DOMException('cancelled', 'AbortError')]) {
    const controller = new AbortController();
    await assert.rejects(fetchGithubSnapshot({ repository, cli: fixture.source.value.config.cli,
      parentStateDir: fixture.control.stateDirectory('department'), target: join(fixture.options.rootDir, 'interrupted.git'), signal: controller.signal,
      run: async input => {
        if (input.argv.includes('--get-urlmatch')) throw Object.assign(new Error('no match'), { exitCode: 1 });
        if (input.argv.includes('fetch')) { controller.abort(reason); throw new Error('proxy-password=private-sentinel'); }
        return '';
      } }), error => error.status === 503 && error.message.includes(reason.name === 'TimeoutError' ? '超时' : '取消')
      && !error.message.includes('sentinel'));
  }
});

test('a network download failure returns actionable Chinese feedback and retains the original choice', async t => {
  const fixture = await setup(t), saved = await save(fixture, 0), run = fixture.control.parentRepositories.run;
  const bytes = readFileSync(join(fixture.stateDir, 'parent-repository.json'), 'utf8');
  fixture.control.parentRepositories.run = input => input.argv.includes('fetch')
    ? Promise.reject(new Error('fatal proxy-user:private-sentinel@proxy.invalid')) : run(input);
  await assert.rejects(save(fixture, 1), error => error.status === 502 && /网络/.test(error.message) && /代理/.test(error.message)
    && !error.message.includes('sentinel'));
  assert.equal(readFileSync(join(fixture.stateDir, 'parent-repository.json'), 'utf8'), bytes);
  assert.deepEqual(await read(fixture), saved);
  assert.deepEqual(readdirSync(join(fixture.stateDir, 'parent-repositories')), [fixture.commit]);
});

test('fixed objects remain fetchable and verifiable in the actual deep Windows state-directory layout', async t => {
  const fixture = await setup(t, {}, true);
  assert.ok(fixture.stateDir.length > 180);
  const saved = await save(fixture, 0);
  const cache = join(fixture.stateDir, 'parent-repositories', saved.selected.commit);
  assert.ok(cache.length > 240 && cache.length < 260);
  const pack = readdirSync(join(cache, 'objects', 'pack')).find(name => name.endsWith('.pack'));
  assert.ok(pack && join(cache, 'objects', 'pack', pack).length > 300);
  assert.equal(await git(['--git-dir', cache, 'show', `${saved.selected.commit}:source.txt`], fixture.stateDir), 'fixed source');
  assert.ok(fixture.transfers[0].argv.includes('core.longpaths=true'));
});

test('disabled parent GitHub source hides saved repository and blocks inheritance', async t => {
  const fixture = await setup(t);
  fixture.source.value.enabled = false;
  assert.deepEqual(await read(fixture), { revision: 0, parent: { id: 'department', name: '研发管理部', repository: null }, selected: null });
  await assert.rejects(save(fixture, 0), error => error.status === 409);
  assert.equal(existsSync(join(fixture.stateDir, 'parent-repository.json')), false);
});

test('sibling organizations reuse verified local snapshot on matching remote HEAD, fall back on tampered cache or new commit, and enforce configurable fetch timeout', async t => {
  const fixture = await setup(t);
  await fixture.control.save({
    revision: fixture.control.revision,
    nodes: [
      ...fixture.control.nodes,
      { id: 'testing2', parent: 'department', kind: 'instance', name: '测试部门二', model },
      { id: 'testing3', parent: 'department', kind: 'instance', name: '测试部门三', model },
      { id: 'testing4', parent: 'department', kind: 'instance', name: '测试部门四', model },
    ],
  });

  const lsRemotes = [];
  const origRun = fixture.control.parentRepositories.run;
  const repoUrl = `https://github.com/${repository}.git`;
  fixture.control.parentRepositories.run = async input => {
    if (input.argv.includes('ls-remote')) {
      lsRemotes.push({ argv: input.argv, cwd: input.cwd, env: input.env });
      const args = [input.argv[0], '-c', 'protocol.file.allow=always', ...input.argv.slice(1).map(v => v === repoUrl ? fixture.local : v)];
      return origRun({ ...input, argv: args });
    }
    return origRun(input);
  };

  // First child fetches from GitHub once (no siblings bound yet).
  const first = await save(fixture, 0);
  assert.equal(first.selected.commit, fixture.commit);
  assert.equal(fixture.transfers.length, 1);
  assert.equal(lsRemotes.length, 0);

  // Second sibling resolves remote HEAD via ls-remote and reuses first sibling's verified bare cache without a second fetch.
  const second = await fixture.control.management('testing2', {
    method: 'PUT',
    path: 'parent-repository',
    body: { revision: 0, parentId: 'department', repository },
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.selected.commit, fixture.commit);
  assert.equal(lsRemotes.length, 1);
  assert.equal(fixture.transfers.length, 1, 'second child must not trigger a redundant network fetch');
  const cache2 = join(fixture.control.stateDirectory('testing2'), 'parent-repositories', fixture.commit);
  assert.equal(await git(['--git-dir', cache2, 'show', `${fixture.commit}:source.txt`], fixture.control.stateDirectory('testing2')), 'fixed source');

  // Corrupt existing sibling caches and confirm third child fails closed on tampered copies and falls back to full fetch.
  for (const siblingId of ['testing', 'testing2']) {
    const cfg = join(fixture.control.stateDirectory(siblingId), 'parent-repositories', fixture.commit, 'config');
    writeFileSync(cfg, readFileSync(cfg, 'utf8') + '\n[credential]\n\thelper = !injected-sentinel\n');
  }
  const third = await fixture.control.management('testing3', {
    method: 'PUT',
    path: 'parent-repository',
    body: { revision: 0, parentId: 'department', repository },
  });
  assert.equal(third.status, 200);
  assert.equal(third.body.selected.commit, fixture.commit);
  assert.equal(lsRemotes.length, 2);
  assert.equal(fixture.transfers.length, 2, 'tampered sibling caches must fall back cleanly to network fetch');

  // Advance remote HEAD so ls-remote observes a newer commit and fourth child fetches it cleanly.
  writeFileSync(join(fixture.local, 'source.txt'), 'updated fixed source\n');
  await git(['add', 'source.txt'], fixture.local);
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'advance head'], fixture.local);
  const newerCommit = await git(['rev-parse', 'HEAD'], fixture.local);
  assert.notEqual(newerCommit, fixture.commit);

  const fourth = await fixture.control.management('testing4', {
    method: 'PUT',
    path: 'parent-repository',
    body: { revision: 0, parentId: 'department', repository },
  });
  assert.equal(fourth.status, 200);
  assert.equal(fourth.body.selected.commit, newerCommit);
  assert.equal(lsRemotes.length, 3);
  assert.equal(fixture.transfers.length, 3, 'newer remote commit must fetch fresh objects instead of reusing stale sibling commit');

  // Verify configurable fetchTimeoutMs aborts stalled fetch with HTTP 503 timeout error.
  const timeoutRoot = mkdtempSync(join(artifacts, 'timeout-'));
  const slowControl = new SystemControl({}, {
    rootDir: timeoutRoot,
    defaultModel: model,
    validateModel: async () => true,
    managerOptions: { entry, nativeFactory: () => null, bridgeFactory: () => ({ close: async () => {} }) },
    parentRepositoryOptions: {
      run: origRun,
      fetchTimeoutMs: 60,
      fetch: async ({ signal }) => {
        await delay(5000, undefined, { signal });
      },
    },
  });
  t.after(() => slowControl.close());
  const init = await slowControl.get({ view: 'topology' });
  await slowControl.save({
    revision: init.revision,
    nodes: [
      ...init.nodes,
      { id: 'department', parent: 'root', kind: 'instance', name: '研发管理部', model },
      { id: 'testing', parent: 'department', kind: 'instance', name: '测试部门', model },
    ],
  });
  const cliPath = join(timeoutRoot, 'gh-cli');
  writeFileSync(cliPath, '#!/bin/sh\n', { mode: 0o700 });
  slowControl.manager.management = async (id, request) => {
    if (request.path === 'settings') {
      return { status: 200, body: { sources: [{ id: 'github', kind: 'github', revision: 1, value: { enabled: true, config: { repository, cli: cliPath } } }] } };
    }
    return { status: 404, body: {} };
  };
  await assert.rejects(
    slowControl.management('testing', { method: 'PUT', path: 'parent-repository', body: { revision: 0, parentId: 'department', repository } }),
    error => error.status === 503 && error.message.includes('超时'),
  );
});
