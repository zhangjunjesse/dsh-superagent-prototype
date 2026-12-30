import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { createJarvisHandler } from './dsh/index.mjs';
import { JarvisRuntime } from './dsh/runtime.mjs';
import { listen } from './http.test-helpers.mjs';
import { SystemControl } from './process-runtime/control.mjs';
import { provisionOrganizationCopy, readTeamProvisions } from './process-runtime/organization-copy.mjs';
import { TeamProvisioner } from './process-runtime/team-provisioner.mjs';

function temp(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'team-provision-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

async function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'provision-control-')));
  const model = { provider: 'controlled', model: 'model' };
  const options = { rootDir: join(root, 'system'), defaultModel: model, validateModel: async () => true,
    managerOptions: { nativeFactory: () => null } };
  let control = new SystemControl({}, options);
  const runtime = new JarvisRuntime({ get: () => undefined, on: () => () => {}, sessionPersistence: { flush: async () => {} } },
    { dataFile: join(root, 'daily.sqlite'), workspace: join(root, 'chat'),
      workspaceHub: { dataRoot: join(root, 'workspace-hub'), tmutil: false } });
  t.after(async () => {
    try { await control.close(); await runtime.close(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const initial = await control.get({ view: 'topology' });
  const sources = Array.from({ length: 6 }, (_, index) => ({
    id: 'source-' + index, parent: index ? 'source-0' : 'root', kind: 'instance', name: '原部门' + index, model,
  }));
  const { revision } = await control.save({ revision: initial.revision, nodes: [...initial.nodes, ...sources] });
  const copy = { requestId: 'create-6', source: 'source-0', parent: 'root',
    names: Object.fromEntries(sources.map((node, i) => [node.id, '新部门' + i])) };
  const plan = await control.copyPlan(copy);
  const state = () => runtime.store.setting('projects-matters');
  const input = { revision, copy: { ...copy, planDigest: plan.digest }, teamProject: { id: 'new-team',
    action: 'create', name: '新项目', goal: '发版前核对', mode: 'sj', revision: state().revision } };
  const run = (options = {}, request = input) =>
    provisionOrganizationCopy(control, request, { runtime, requireOwner: () => true, awaitWarmup: true, ...options });
  return { root, control, runtime, state, input, run,
    async reopen() { await control.close(); control = new SystemControl({}, options); await control.initialization; return control; } };
}

async function pollProvision(get, provisionId, status) {
  const deadline = Date.now() + 10_000;
  let row;
  do {
    row = (await get()).teamProvisions.find(p => p.provisionId === provisionId);
    if (row?.status === status) return row;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail('Expected ' + status + ', got ' + JSON.stringify(row));
}

test('authenticated PUT acknowledges durable warmup before preflight returns, GET polls the same provision across retries and restart',
  { timeout: 20_000 }, async t => {
    const { control, runtime, input, reopen, state } = await setup(t);
    control.manager.workspaceRuntime = runtime;
    const browserPeer = { principal: { kind: 'owner' } };
    const ctx = { webServer: {}, connection: { browserPeer, requestRejection: () => undefined,
      admit: req => ({ peer: req.headers['x-test-owner'] === 'yes' ? browserPeer : {} }) } };
    const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'test', system: control }));
    const { port, fetch } = await listen(t, server);
    ctx.webServer.port = port;
    t.after(() => { server.closeAllConnections(); server.close(); });
    const request = async (body, expected = 200, owner = true) => {
      const url = 'http://127.0.0.1:' + port + '/jarvis/api/system' + (body ? '' : '?view=topology');
      const res = await fetch(url, { method: body ? 'PUT' : 'GET', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', 'x-jarvis-csrf': 'test', 'x-test-owner': owner ? 'yes' : 'no' } });
      const data = await res.json();
      assert.equal(res.status, expected, JSON.stringify(data));
      return data;
    };
    await request(input, 403, false);
    assert.deepEqual((await request()).teamProvisions, []);
    const release = Promise.withResolvers(), entered = Promise.withResolvers();
    const check = runtime.workspaceHub.preflight.bind(runtime.workspaceHub);
    const preflight = t.mock.method(runtime.workspaceHub, 'preflight', async (...args) => {
      entered.resolve();
      await release.promise;
      return check(...args);
    });
    const id = input.copy.requestId;
    try {
      const accepted = await request(input);
      await entered.promise;
      assert.equal(accepted.status, 'warming_up');
      assert.equal(accepted.provisionId, id);
      assert.equal(accepted.saved.teamProvision.stage, 'warmup');
      assert.equal(accepted.saved.units, undefined);
      const recorded = readTeamProvisions(control.rootDir);
      assert.deepEqual(recorded, [accepted.saved.teamProvision]);
      assert.deepEqual((await request()).teamProvisions, recorded);
      assert.deepEqual(await request(input), accepted);
      await request({ ...input, teamProject: { ...input.teamProject, name: '换了项目' } }, 409);
      assert.equal(preflight.mock.callCount(), 1);
      assert.equal(control.revision, input.revision);
      assert.equal(state().value.projects.length, 0);
    } finally { release.resolve(); }
    const complete = await pollProvision(request, id, 'ready');
    assert.equal(complete.state, 'complete');
    const replay = await request(input);
    assert.equal(replay.status, 'ready');
    assert.deepEqual(replay.saved.teamProvision, complete);
    assert.equal(replay.saved.units.length, 6);
    assert.equal(preflight.mock.callCount(), 1);
    assert.equal(state().value.projects[0].defaultOrgId, replay.saved.units[0].newId);
    const fresh = await reopen();
    fresh.manager.workspaceRuntime = runtime;
    assert.deepEqual((await fresh.get({ view: 'topology' })).teamProvisions, [complete]);
    const recovered = await fresh.save(input, { requireOwner: async () => true });
    assert.deepEqual(recovered.saved.units, replay.saved.units);
    assert.equal(preflight.mock.callCount(), 1);
    assert.equal(fresh.revision, input.revision + 1);
  });

test('background preflight failure is durable, polls are read-only and loss of owner authority prevents publication', async t => {
  const { control, runtime, root, input, state, reopen } = await setup(t);
  control.manager.workspaceRuntime = runtime;
  const get = () => control.get({ view: 'topology' });
  const missing = join(root, 'does-not-exist');
  const failed = await control.save({ ...input, teamProject: { ...input.teamProject,
    assets: { sources: [{ kind: 'git', alias: 'main', localPath: missing }] } } }, { requireOwner: async () => true });
  assert.equal(failed.status, 'warming_up');
  const first = await pollProvision(get, failed.provisionId, 'failed');
  assert.equal(first.state, 'rolled-back');
  assert.ok(!JSON.stringify(first).includes(missing));
  assert.deepEqual((await get()).teamProvisions, [first]);

  let authorized = true;
  const preflight = runtime.workspaceHub.preflight.bind(runtime.workspaceHub);
  t.mock.method(runtime.workspaceHub, 'preflight', async (...args) => {
    const result = await preflight(...args);
    authorized = false;
    return result;
  });
  const changed = await control.save({ ...input, copy: { ...input.copy, requestId: 'owner-left' } },
    { requireOwner: async () => authorized });
  assert.equal(changed.status, 'warming_up');
  const second = await pollProvision(get, changed.provisionId, 'failed');
  assert.equal(second.state, 'rolled-back');
  assert.equal(authorized, false);
  assert.equal(state().value.projects.length, 0);
  const fresh = await reopen();
  assert.equal(fresh.revision, input.revision);
  assert.deepEqual((await fresh.get({ view: 'topology' })).teamProvisions, [second, first]);
});

test('real copy and project saves share the reviewed tree, Git cache, durable progress and rollback', async t => {
  const { control, runtime, root, input, run, state } = await setup(t);
  const repo = join(root, 'code');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'project');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base');
  const secret = 'never-persist-this-in-the-journal';
  input.teamProject.assets = { sources: [{ alias: 'main', kind: 'git', remoteUrl: pathToFileURL(repo).href, defaultBranch: 'main' }],
    env: { extra: { TEST_VALUE: secret } } };
  const observed = [];
  const res = await run({ onProgress: p => observed.push(p) });
  assert.equal(res.saved.units.length, 6);
  assert.equal(res.saved.warmup.sources, 1);
  assert.equal(res.saved.teamProvision.state, 'complete');
  assert.equal(state().value.projects[0].defaultOrgId, res.saved.units[0].newId);
  assert.equal(runtime.workspaceHub.getProjectAssets('new-team').sources[0].remoteUrl, pathToFileURL(repo).href);
  const bare = join(runtime.workspaceHub.dataRoot, 'repos', runtime.workspaceHub.projectKey('new-team') + '.git');
  assert.equal(execFileSync('git', ['-C', bare, 'cat-file', '-t', git('rev-parse', 'HEAD')], { encoding: 'utf8' }).trim(), 'commit');
  assert.deepEqual([...new Set(observed.map(p => p.stage).filter(Boolean))], ['plan', 'warmup', 'team', 'project', 'verify']);
  const db = new DatabaseSync(join(control.rootDir, 'team-provision', 'steps.sqlite'), { readOnly: true });
  try {
    const job = db.prepare('SELECT * FROM team_provisions').get();
    assert.ok(!JSON.stringify(job).includes(secret));
    assert.deepEqual(readTeamProvisions(control.rootDir), [res.saved.teamProvision]);
  } finally { db.close(); }
  assert.deepEqual((await run()).saved.units, res.saved.units);
  assert.equal(control.revision, input.revision + 1);
  await assert.rejects(run({}, { rollbackTeam: input.copy.requestId }), /已经创建完成/);
  assert.equal((await run({ action: 'rollback' })).state, 'rolled-back');
  assert.equal((await run({ action: 'rollback' })).state, 'rolled-back');
  assert.equal(state().value.projects.length, 0);
  assert.equal(state().value.trash[0].project.id, 'new-team');
  assert.equal(control.nodes.length, 7);
  assert.ok(existsSync(bare), 'undo never removes a shared bare repository');
});

test('the fourth staged department fails without publishing any new identity or workspace', async t => {
  const { control, run, state } = await setup(t);
  const contents = () => ['instances', 'workspaces'].map(dir => readdirSync(join(control.rootDir, dir)).sort());
  const before = contents();
  const validate = control.checkExecution.bind(control);
  let checked = 0;
  t.mock.method(control, 'checkExecution', async (...args) => {
    if (++checked === 4) throw Object.assign(new Error('第四个部门未通过检查'), { status: 409 });
    return validate(...args);
  });
  await assert.rejects(run(), /第四个部门/);
  assert.equal(checked, 4);
  assert.equal(control.nodes.length, 7);
  assert.deepEqual(contents(), before);
  assert.equal(state().value.projects.length, 0);
  assert.equal(readTeamProvisions(control.rootDir)[0].state, 'rolled-back');
});

test('a missing repository, a stale plan and absent browser-owner authority fail before publication', async t => {
  const { control, run, input, state, root } = await setup(t);
  await assert.rejects(run({ requireOwner: undefined }), { status: 403 });
  await assert.rejects(run({}, { ...input, copy: { ...input.copy, requestId: 'stale', planDigest: 'a'.repeat(64) } }), /重新预览/);
  input.teamProject.assets = { sources: [{ kind: 'git', alias: 'main', localPath: join(root, 'missing') }] };
  await assert.rejects(run(), /目录或仓库/);
  assert.equal(control.revision, input.revision);
  assert.equal(state().value.projects.length, 0);
  assert.equal(readTeamProvisions(control.rootDir).length, 2);
});

test('a lost response after tree commit resumes at the project after restart without allocating another tree', async t => {
  const { control, run, input, reopen, state } = await setup(t);
  const save = control.saveCopy.bind(control);
  t.mock.method(control, 'saveCopy', async (...args) => { await save(...args); throw new Error('lost response'); });
  await assert.rejects(run({ rollbackOnFailure: false }), /lost response/);
  const savedIds = new Map(control.nodes.filter(n => n.origin).map(n => [n.origin.sourceId, n.id]));
  assert.equal(savedIds.size, 6);
  assert.equal(state().value.projects.length, 0);
  assert.equal(readTeamProvisions(control.rootDir)[0].stage, 'team');
  const fresh = await reopen();
  const duplicate = t.mock.method(fresh, 'saveCopy');
  await assert.rejects(run({ action: 'resume' }, { ...input, teamProject: { ...input.teamProject, name: '其他项目' } }), /内容已变化/);
  const result = await run({ action: 'resume' });
  assert.deepEqual(new Map(result.saved.units.map(u => [u.sourceId, u.newId])), savedIds);
  assert.equal(duplicate.mock.callCount(), 0);
  assert.equal(state().value.projects[0].defaultOrgId, savedIds.get('source-0'));
});

test('project save failure compensates an already published tree and respects concurrent project edits', async t => {
  const { control, runtime, run, state, input } = await setup(t);
  const failure = t.mock.method(runtime, 'saveProject', async () => { throw new Error('disk full'); });
  await assert.rejects(run(), /disk full/);
  assert.equal(control.nodes.length, 7);
  assert.equal(state().value.projects.length, 0);
  failure.mock.restore();
  input.revision = control.revision;
  input.copy.requestId = 'retry-copy';
  const res = await run();
  await runtime.saveProject({ revision: state().revision, action: 'update', id: res.saved.projectId, name: '其他窗口的项目' });
  await assert.rejects(run({ action: 'rollback' }), /项目已被修改/);
  assert.equal(state().value.projects[0].name, '其他窗口的项目');
  assert.equal(control.nodes.length, 13);
  assert.equal(readTeamProvisions(control.rootDir).find(p => p.requestId === 'retry-copy').state, 'rollback-failed');
});

test('browser owner can undo an interrupted project by request ID alone after reload, without retaining project inputs', async t => {
  const { runtime, run, state, input, reopen } = await setup(t);
  const original = runtime.saveProject.bind(runtime);
  const lost = t.mock.method(runtime, 'saveProject', async request => {
    await original(request);
    throw new Error('response lost');
  });
  await assert.rejects(run({ rollbackOnFailure: false }), /response lost/);
  lost.mock.restore();
  const recovered = await reopen();
  const undo = { rollbackTeam: input.copy.requestId };
  await assert.rejects(run({ requireOwner: () => false }, undo), { status: 403 });
  assert.equal(state().value.projects.length, 1);
  assert.equal(recovered.nodes.length, 13);
  assert.equal((await run({}, undo)).state, 'rolled-back');
  assert.equal(state().value.projects.length, 0);
  assert.equal(recovered.nodes.length, 7);
});

test('a real process exit between writing a resource and saving its result is recovered, concurrent calls cannot double-create', async t => {
  const rootDir = temp(t);
  const intent = { rootDir, requestId: 'interrupted', fingerprint: 'b'.repeat(64) };
  const marker = join(rootDir, 'resource');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { TeamProvisioner } from '${new URL('./process-runtime/team-provisioner.mjs', import.meta.url).href}';
    import { writeFileSync } from 'node:fs';
    await new TeamProvisioner({ ...JSON.parse(process.argv[1]), steps: [{ key: 'create', label: '创建',
      run() { writeFileSync(process.argv[2], 'created', { flag: 'wx' }); process.exit(73); },
      recover() { return null; }, compensate() { throw new Error('unexpected compensation'); }
    }] }).provisionTeam();
  `, JSON.stringify(intent), marker], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(child.status, 73, child.stderr);
  assert.equal(readTeamProvisions(rootDir)[0].state, 'interrupted');
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const steps = [{ key: 'create', label: '创建', run() { assert.fail('must reconcile before retrying'); },
    async recover() { entered.resolve(); await resume.promise; return readFileSync(marker, 'utf8'); },
    compensate() { rmSync(marker, { force: true }); } }];
  const task = new TeamProvisioner({ ...intent, steps });
  const pending = task.resume();
  await entered.promise;
  await assert.rejects(task.resume(), { status: 409 });
  resume.resolve();
  assert.equal((await pending).results.create, 'created');
  await task.compensate();
  assert.equal(existsSync(marker), false);
});

test('compensation runs in reverse and can restart after an undo failure without repeating completed undo', async t => {
  const rootDir = temp(t), order = [], created = new Set();
  let fail = true;
  const steps = Array.from({ length: 6 }, (_, i) => ({
    key: 'unit' + i, label: '正在创建第 ' + (i + 1) + ' 个部门',
    run() { if (i === 3) throw new Error('fourth failed'); created.add(i); return i; },
    recover: () => created.has(i) ? i : null,
    compensate(index) {
      if (index === 1 && fail) throw new Error('busy');
      order.push(index);
      created.delete(index);
    },
  }));
  const config = { rootDir, requestId: 'six-steps', fingerprint: '0'.repeat(64), steps };
  await assert.rejects(new TeamProvisioner(config).provisionTeam(), /部分更改还未撤回/);
  assert.deepEqual(order, [2]);
  fail = false;
  assert.equal((await new TeamProvisioner(config).rollback()).state, 'rolled-back');
  assert.deepEqual(order, [2, 1, 0]);
  assert.equal(created.size, 0);
});

test('project form reuses the complete copy preview and shows actual warmup progress before shared save', async t => {
  const { control, run, runtime, state } = await setup(t);
  const dom = new JSDOM('<section id="projects-page"><main id="ph-root"></main></section><section id="composition-page" hidden></section>', {
    runScripts: 'outside-only', url: 'http://localhost/jarvis/#projects',
  });
  const w = dom.window, d = w.document;
  const browserErrors = [];
  w.addEventListener('error', event => browserErrors.push(event.message));
  t.after(() => dom.window.close());
  const snapshot = () => ({ revision: control.revision, nodes: control.nodes, teamProvisions: readTeamProvisions(control.rootDir) });
  const page = d.getElementById('composition-page');
  const warm = runtime.workspaceHub.preflight.bind(runtime.workspaceHub);
  const wait = Promise.withResolvers();
  t.mock.method(runtime.workspaceHub, 'preflight', async (...args) => { await wait.promise; return warm(...args); });
  const api = async (path, method, body) => {
    if (path === '/api/system/source-0/copy-context?includeDescendants=true') return control.copyContext('source-0');
    if (path === '/api/system/copy-plan') return control.copyPlan(body);
    if (path === '/api/system?view=topology') return snapshot();
    assert.equal(path, '/api/system');
    assert.equal(method, 'PUT');
    return run({ awaitWarmup: false }, JSON.parse(JSON.stringify(body)));
  };
  w.jarvis = { api };
  w.jarvisProjectsMatters = {
    getState: () => ({ ...state().value, revision: state().revision, loaded: true, organizations: control.nodes }),
    refresh: async () => ({ ok: true }),
    getWorkspace: () => ({ projectEditor: () => null, delivery() {} }),
  };
  w.jarvisCompositionHelpers = {
    page, organizationBase: '#settings/organization', getNodes: () => control.nodes, getSnapshot: snapshot,
    connected: () => true, isBusy: () => false, settingsPending: () => false, isEditorDirty: () => false,
    node: id => control.nodes.find(n => n.id === id), rootId: () => 'root', apiClient: () => w.jarvis,
    normalizeOrgName: name => name.trim().toLowerCase(), escape: s => String(s ?? ''), renderOrgTreeSelector: () => '',
    acquireServiceBusy: () => () => {}, installSnapshot() {}, refreshService() {}, announce() {},
  };
  const originalClient = w.jarvisCompositionHelpers.apiClient;
  for (const name of ['organization-copy', 'project-hub']) w.eval(readFileSync(new URL('./public/' + name + '.js', import.meta.url), 'utf8'));
  w.addEventListener('hashchange', () => {
    page.hidden = w.location.hash !== '#settings/organization';
    if (page.hidden) w.projectHubUI.enter(w.location.hash);
    else w.projectHubUI.leave();
  });
  w.projectHubUI.enter('#projects');
  const until = async fn => {
    const deadline = Date.now() + 10_000;
    while (!fn() && Date.now() < deadline) await delay(20);
    assert.ok(fn(), d.body.textContent);
  };
  const click = selector => d.querySelector(selector).click();
  click('#ph-new-project-btn');
  for (const [name, value, event] of [['name', '应用', 'input'], ['org', 'copy:source-0', 'change']]) {
    const field = d.getElementById('ph-pm-' + name);
    field.value = value;
    field.dispatchEvent(new w.Event(event));
  }
  click('#ph-pm-save');
  await until(() => d.querySelector('[data-action="copy-to-preview"]'));
  click('[data-action="copy-dialog-close"]');
  await until(() => d.getElementById('ph-pm-name'));
  assert.equal(w.jarvisCompositionHelpers.apiClient, originalClient);
  assert.equal(d.getElementById('ph-pm-name').value, '应用');
  assert.equal(d.getElementById('ph-pm-org').value, 'copy:source-0');
  click('#ph-pm-save');
  await until(() => d.querySelector('[data-action="copy-to-preview"]'));
  click('[data-action="copy-to-preview"]');
  await until(() => d.querySelector('[data-action="copy-commit"]'));
  assert.match(d.querySelector('#org-copy-modal').textContent, /将新建项目「应用」/);
  const seen = [];
  d.addEventListener('jarvis:team-progress', event => seen.push(event.detail));
  click('[data-action="copy-commit"]');
  await until(() => seen.some(p => p.stage === 'warmup'));
  assert.equal(seen.at(-1).status, 'warming_up');
  assert.match(d.querySelector('[data-team-provision]').textContent, /正在准备仓库/);
  assert.equal(state().value.projects.length, 0);
  wait.resolve();
  await until(() => d.querySelectorAll('.org-copy-created-item').length === 6);
  assert.equal(state().value.projects[0].name, '应用');
  click('[data-action="copy-dialog-close"]');
  await until(() => d.querySelector('#ph-root').textContent.includes('项目和团队已保存'));
  assert.equal(w.jarvisCompositionHelpers.apiClient, originalClient);
  assert.equal(seen.at(-1).status, 'ready');
  assert.match(w.location.hash, /^#projects\/p\/proj-/);
  assert.deepEqual(browserErrors, []);
});

test('the single prototype keeps preview read-only and requires evidence before resuming an interrupted external step', t => {
  const source = readFileSync(new URL('../docs/demo/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /MatterTrack|轨道/);
  const dom = new JSDOM(source, { runScripts: 'dangerously', url: 'http://localhost/' });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const click = (action, id) => {
    const target = doc.querySelector('[data-action="' + action + '"]' + (id ? '[data-item-id="' + id + '"]' : ''));
    assert.ok(target, action);
    target.click();
  };
  const count = () => doc.querySelectorAll('.pm-matter-row').length;
  const sheet = () => doc.getElementById('chat-sheet-overlay').textContent;
  const type = (key, value) => { doc.getElementById(key).value = value; };
  const original = count();
  assert.ok(!doc.getElementById('matter-notice').hidden);
  const start = performance.now();
  type('composer-input', '直接看 Demo');
  doc.getElementById('btn-send-chat').click();
  assert.ok(doc.querySelector('[data-preview] input'));
  assert.ok(performance.now() - start < 2000);
  assert.equal(count(), original);
  click('open-chat-sheet', 'sj-p0-active');
  click('safe-stop');
  assert.match(sheet(), /等当前这步完成/);
  click('ask-stop');
  assert.match(sheet(), /确定要强行中断/);
  click('force-stop');
  assert.match(sheet(), /已请求暂停 · 外部结果待核实/);
  click('verified-done');
  assert.equal(doc.querySelector('[data-action="resume-matter"]'), null);
  type('outside-proof', '已核对线上版本记录');
  click('verified-done');
  click('resume-matter');
  click('split-matter');
  type('peer-goal', '独立检查按钮');
  type('peer-accept', '不同内容下位置保持不变');
  click('create-peer');
  assert.equal(count(), original + 1);
  click('pause-local');
  assert.match(sheet(), /已暂停/);
  click('resume-matter');
  click('ask-merge');
  type('release-version', 'PR 42');
  type('release-target', 'app/main');
  click('review-release');
  assert.match(sheet(), /合并后仍需单独确认发布/);
  click('decline-release');
  click('ask-release');
  type('release-version', 'r4');
  type('release-target', '生产');
  click('review-release');
  click('approve-release');
  assert.match(sheet(), /r4/);
  assert.ok(doc.querySelector('[data-action="safe-stop"]'));
});
