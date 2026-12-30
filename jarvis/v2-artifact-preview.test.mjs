import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { duplexPair } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { GatewayLedger } from '../lib/jarvis-gateway.js';
import { Store as CoreStore } from '../lib/process-runtime.js';
import { Store } from './store.mjs';
import { MaterialGrantStore } from './workspace-hub/material-grant-store.mjs';
import { TaskVisibility } from './dsh/task-visibility.mjs';
import { createJarvisDshService, createJarvisHandler } from './dsh/index.mjs';
import { JarvisRuntime } from './dsh/runtime.mjs';
import { SystemControl } from './process-runtime/control.mjs';
import { previewArtifactVersion, recentReportsReadName, executeReadCapability } from './dsh/read-capabilities.mjs';
import {
  bindMatterRuntime, createOrgManagementExecutor, orgInspectToolName, orgControlToolName, projectMatterControl,
} from './dsh/org-management-tools.mjs';
import { mutateMatter, mutateProject } from './projects-matters.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const yesterday = '2026-03-08T07:45:00.000Z', today = '2026-03-09T06:45:00.000Z';
const now = Date.parse('2026-03-09T07:30:00.000Z');
const identity = { deploymentId: 'preview', principalId: 'user' };

function publishVersions({ stateDir, workspace, ledger, core, index, saveIndex, conversationId, title = '制作页面' }, id, dates, publish) {
  const workRef = 'JW-' + id, triggerId = 'trigger-' + id, commandId = 'command-' + id;
  ledger.enqueue({ id: commandId, workRef, triggerId, threadId: id, identity, hash: id, operation: 'new',
    receivedAt: yesterday, summary: title, quote: title, references: [],
    origin: { conversationId, source: 'user', userMessageId: 'request-' + id, text: title, at: yesterday } });
  ledger.settle(commandId, { commandId, payloadHash: id, triggerId, outcome: 'applied', ticketId: id, at: yesterday });
  const assignments = [], versions = [];
  for (const [i, at] of dates.entries()) {
    const assignmentId = 'round-' + i;
    assignments.push({ id: assignmentId, state: 'ended', startedAt: at, endedAt: at, report: { at, state: 'ready' } });
    const path = '交付/index.html', bytes = '<main>' + id + i + '</main>';
    const version = { path, sha256: digest(bytes), size: Buffer.byteLength(bytes) };
    version.bundle = digest(JSON.stringify([{ path, sha256: version.sha256, size: version.size }]));
    versions.push({ assignmentId, path, version, title: '交互 Demo' });
    const target = join(stateDir, 'task-artifact-versions', digest(id), digest(assignmentId), version.sha256, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { mode: 0o400 });
  }
  core.tickets.save({ id, title, decisionId: 'decision-' + id, inputs: [], undelivered: [],
    origin: { triggerId }, execution: { directory: workspace }, assignments, updatedAt: dates.at(-1),
    ended: { at: dates.at(-1), outcome: 'completed' } });
  for (const [i, latest] of versions.entries()) {
    index.tasks[id] = { workspace, versions: versions.slice(0, i + 1),
      currentBundle: { assignmentId: latest.assignmentId, bundle: latest.version.bundle }, artifacts: [{ path: latest.path }] };
    saveIndex();
    publish(i, latest);
  }
  return versions;
}

function fixture(t) {
  const rootDir = mkdtempSync(join(realpathSync(tmpdir()), 'v2-preview-'));
  const stateDir = join(rootDir, 'instances', 'root', 'state'), workspace = join(rootDir, 'workspace');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(workspace);
  const store = new Store(':memory:'), binding = store.initializeSessionBinding();
  const core = new CoreStore(join(stateDir, 'orchestrator.sqlite'));
  const ledger = new GatewayLedger(join(stateDir, 'jarvis-gateway.sqlite'), identity);
  const scope = id => ({ projectKey: 'p', matterId: 'm', workRef: 'JW-' + id });
  const access = { canRead: true, authorityRevision: 1 };
  const grants = new MaterialGrantStore({ dataRoot: rootDir,
    resolveConstraints: ({ stage }) => { assert.equal(stage, 'registration'); return null; },
    resolveProducer: ({ ticketId }) => ({ ...scope(ticketId), visibility: 'matter_lineage', stateDir }),
    resolveConsumer: ({ ticketId }) => ({ ...scope(ticketId), ...access }) });
  const consumer = artifact => ({ receiver: 'root', ticketId: artifact.ticketId, assignmentId: 'viewer' });
  const issued = [];
  t.after(() => { grants.close(); ledger.close(); core.close(); store.close(); rmSync(rootDir, { force: true, recursive: true }); });
  const forbidden = () => assert.fail('a preview must not schedule or wake any worker');
  const system = { rootDir, nodes: [{ id: 'root', name: '集团' }],
    manager: { status: () => ({ instances: [{ instanceId: 'root', phase: 'stopped' }] }),
      instance: id => { assert.equal(id, 'root'); return { config: { stateDir, workspace } }; },
      start: forbidden, managementOwner: forbidden, wakeTarget: forbidden },
    management: forbidden };
  const runtime = { store, config: { timeZone: 'America/Los_Angeles', systemManagement: {
    materialGrants: grants, materialConsumer: (req, artifact) => consumer(artifact),
  } },
    allowed: () => true, gateway: { submit: forbidden, wake: forbidden }, credentials: { includesSecret: async () => false } };
  const tasks = new TaskVisibility({ runtime, system });
  bindMatterRuntime(system, runtime, tasks);
  assert.equal(system.materialGrants, grants);
  assert.equal(system.materialConsumer, runtime.config.systemManagement.materialConsumer);
  const index = { version: 1, tasks: {} };
  const saveIndex = () => writeFileSync(join(stateDir, 'task-files.json'), JSON.stringify(index));
  function publish(id, dates, conversationId = binding.conversationId) {
    return publishVersions({ stateDir, workspace, ledger, core, index, saveIndex, conversationId }, id, dates, (i, latest) => {
      const clock = t.mock.method(Date, 'now', () => Date.parse(dates[i]));
      let artifact;
      try {
        [artifact] = grants.finalizeArtifacts({ instanceId: 'root', ticketId: id, assignmentId: latest.assignmentId });
      } finally { clock.mock.restore(); }
      issued.push(grants.issueMaterialGrant({ ...consumer(artifact), artifact, expiresAt: Date.now() + 60000 }));
    });
  }
  const changes = () => [core, ledger, store, grants].map(s => s.db.prepare('SELECT total_changes() AS n').get().n);
  const read = args => previewArtifactVersion(runtime, args, { tasks, now });
  return { runtime, index, binding, tasks, store, system, grants, issued, access, saveIndex, publish, changes, read };
}

function httpClient(f) {
  const peer = { principal: { kind: 'owner' } };
  const ctx = { webServer: { port: 4318 }, connection: { browserPeer: peer, admit: () => ({ peer }),
    requestRejection: req => req.headers.login === 'yes' ? undefined : 401 } };
  return httpChannel(createJarvisHandler(ctx, f.runtime, { csrf: 'preview', system: f.system, tasks: f.tasks }),
    { login: 'yes', 'x-jarvis-csrf': 'preview' });
}

function httpChannel(handler, defaults) {
  const server = createServer(handler);
  return (path, payload, headers = {}) => new Promise((resolve, reject) => {
    const req = request('http://127.0.0.1:4318' + path, {
      method: payload ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...defaults, ...headers },
      createConnection() { const [client, socket] = duplexPair(); server.emit('connection', socket); return client; },
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(payload ? JSON.stringify(payload) : undefined);
  });
}

test('yesterday follows the organization calendar across DST and reads the original immutable version in under two seconds', async t => {
  const f = fixture(t);
  const [first] = f.publish('page', [yesterday, today]);
  f.publish('foreign', [today], 'different');
  f.store.save('projects-matters', 0, { projects: [{ id: 'p' }], matters: [{ id: 'm', title: '每日积分Demo',
    conversationId: f.binding.conversationId, projectId: 'p', workRefs: ['JW-page'] }] });
  const before = f.changes(), start = performance.now();
  const result = await f.read({ query: '把昨天的 Demo 发我看看' });
  const elapsed = performance.now() - start;
  t.diagnostic('preview ms ' + elapsed.toFixed(2));
  assert.ok(elapsed < 2000);
  assert.equal(result.status, 'ready');
  const [file] = result.artifacts;
  assert.equal(file.workRef, 'JW-page');
  assert.equal(file.assignmentId, 'round-1');
  assert.equal(file.matterId, 'm');
  assert.equal(file.downloadUrl, file.url + '?download=1');
  assert.equal((await f.read({ query: 'Demo', version: first.version.bundle, projectId: 'p', matterId: 'm' })).artifacts[0].at, yesterday);
  assert.equal((await f.read({ query: 'Demo', limit: 1 })).status, 'choose');
  assert.equal((await f.read({ query: '看一下昨天的 Demo' })).artifacts[0].assignmentId, 'round-1');
  assert.equal((await f.read({ query: 'Demo' })).artifacts.length, 2);
  assert.equal((await f.read({ query: '把昨天的每日积分 Demo 发我看看' })).artifacts[0].assignmentId, 'round-1');
  assert.equal((await f.read({ query: '把昨天的每日任务 Demo 发我看看' })).status, 'empty');
  for (const query of [{ workRef: 'JW-foreign' }, { projectId: 'other' }, { organizationId: 'other' }, { date: '2025-02-28' }])
    assert.deepEqual((await f.read(query)).artifacts, []);
  assert.deepEqual(f.changes(), before);
});

test('default DSH browser sessions preview a linked version over HTTP and cannot renew a revoked read grant', async t => {
  const dsh = createRequire(process.env.JARVIS_DSH_PACKAGE ? join(process.env.JARVIS_DSH_PACKAGE, 'package.json') : import.meta.url);
  const { Context } = dsh('@deepseek-ai/cordis');
  const { LocalCredentialProvider } = dsh('@deepseek-ai/dsh-credentials-local');
  const { WebServer } = dsh('@deepseek-ai/dsh-host-webserver');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'v2-dsh-preview-'));
  const ctx = new Context(), rootDir = join(root, 'system'), workspace = join(rootDir, 'workspace');
  const stateDir = join(rootDir, 'instances', 'root', 'state'), daily = join(root, 'daily');
  let runtime, system, ledger, core;
  t.after(async () => {
    try {
      ledger?.close(); core?.close();
      await system?.close();
      await runtime?.close();
      await ctx.fiber.dispose();
    } finally { rmSync(root, { force: true, recursive: true }); }
  });
  for (const directory of [workspace, stateDir, daily]) mkdirSync(directory, { recursive: true });
  new LocalCredentialProvider(ctx, { path: join(root, 'credentials.yaml'), watch: false });
  const web = new WebServer(ctx, { host: '127.0.0.1', port: 4318 });
  // HTTP is carried by duplexPair, so the test needs no TCP listener.
  web.listenedPort = web.config.port;
  await dsh('@deepseek-ai/dsh-client-connection').apply(ctx, {});
  await dsh('@deepseek-ai/dsh-session-persistence-jsonl').apply(ctx, { root: join(root, 'sessions') });
  runtime = new JarvisRuntime(ctx, { stateDir: daily, dataFile: join(daily, 'jarvis-dsh.sqlite'), workspace,
    workspaceHub: { dataRoot: join(root, 'hub'), tmutil: false } }, { getSystem: () => system });
  writeFileSync(join(rootDir, 'system-config.json'), JSON.stringify({ version: 1, revision: 1, identities: { root: workspace },
    nodes: [{ id: 'root', kind: 'root', parent: null, name: '集团', workspace, model: { provider: 'deepseek', model: 'deepseek-chat' } }] }));
  system = new SystemControl(ctx, { rootDir, managerOptions: { lifecycleParticipants: { root: runtime } } });
  await system.initialization;
  assert.ifError(system.initializationError);
  const { handler, csrf } = createJarvisDshService(ctx, runtime, { system });
  const call = httpChannel((req, res) => req.url.startsWith('/?')
    ? ctx.connection.authorizeIndex(req, res) : handler(req, res), { 'x-jarvis-csrf': csrf });
  const launch = new URL(ctx.connection.authenticatedUrl('http://127.0.0.1:4318/'));
  const login = await call(launch.pathname + launch.search);
  assert.equal(login.status, 303);
  const session = { cookie: login.headers['set-cookie'][0].split(';')[0] };
  const hub = runtime.openWorkspaceHub(), { materialGrants } = hub;
  assert.equal(system.materialGrants, materialGrants);
  const { conversationId } = runtime.store.sessionBinding(), index = { version: 1, tasks: {} };
  ledger = new GatewayLedger(join(stateDir, 'jarvis-gateway.sqlite'), identity);
  core = new CoreStore(join(stateDir, 'orchestrator.sqlite'));
  const ticketId = 'summary', workRef = 'JW-' + ticketId;
  hub.setWorkScopes(workRef, [{ projectKey: 'p', matterId: 'm' }]);
  const saveIndex = () => writeFileSync(join(stateDir, 'task-files.json'), JSON.stringify(index));
  publishVersions({ stateDir, workspace, ledger, core, index, saveIndex, conversationId, title: '首页报表' },
    ticketId, [new Date().toISOString()], (i, { assignmentId }) => {
      const assignment = { instanceId: 'root', ticketId, workRef, assignmentId };
      hub.bindMaterialWork(assignment);
      assert.equal(hub.finalizeReportedArtifacts({ ...assignment, stateDir }).length, 1);
    });
  const grants = () => materialGrants.db.prepare('SELECT * FROM material_grants').all();
  const path = '/jarvis/api/artifacts/preview', body = { query: '打开刚才的首页报表' };
  assert.equal((await call(path, body)).status, 403);
  const unlinked = await call(path, body, session);
  assert.equal(unlinked.status, 200, unlinked.text);
  assert.equal(JSON.parse(unlinked.text).status, 'empty');
  assert.equal(grants().length, 0);
  const state = { projects: [{ id: 'p' }], matters: [{ id: 'm', conversationId, projectId: 'p',
    createdAt: new Date().toISOString(), title: '每日积分', workRefs: [workRef] }] };
  runtime.store.save('projects-matters', 0, state);
  state.matters[0].workRefs = [];
  runtime.store.save('projects-matters', 1, state);
  const workCounts = () => [core.db.prepare('SELECT count(*) AS n FROM ticket').get().n,
    ledger.db.prepare('SELECT count(*) AS n FROM commands').get().n,
    runtime.store.db.prepare('SELECT count(*) AS n FROM work_control_outbox').get().n];
  const before = workCounts();
  const start = performance.now();
  const reply = await call(path, { ...body, projectId: 'p', matterId: 'm' }, session);
  assert.equal(reply.status, 200, reply.text);
  assert.ok(performance.now() - start < 2000);
  const result = JSON.parse(reply.text);
  assert.equal(result.status, 'ready');
  const [file] = result.artifacts;
  assert.equal(file.workRef, workRef);
  assert.match(file.url, /\/@version\//);
  assert.equal(grants().length, 1);
  const [{ grantId, consumer, writable }] = grants();
  assert.equal(JSON.parse(consumer).receiver, '@conversation');
  assert.equal(writable, 0);
  assert.equal((await call(file.url)).status, 403);
  for (const url of [file.url, file.downloadUrl]) {
    const response = await call(url, undefined, session);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.text, '<main>summary0</main>');
  }
  state.matters[0].projectId = 'another';
  runtime.store.save('projects-matters', 2, state);
  assert.equal((await call(file.downloadUrl, undefined, session)).status, 403);
  state.matters[0].projectId = 'p';
  runtime.store.save('projects-matters', 3, state);
  assert.equal((await call(file.downloadUrl, undefined, session)).status, 200);
  assert.equal(materialGrants.revokeMaterialGrant(grantId), true);
  assert.equal((await call(file.url, undefined, session)).status, 403);
  assert.equal(JSON.parse((await call(path, body, session)).text).status, 'empty');
  assert.equal(grants().length, 1);
  runtime.store.beginSessionSwitch();
  assert.equal((await call(path, body, session)).status, 403);
  assert.deepEqual(workCounts(), before);
  assert.equal(system.manager.instance('root').phase, 'stopped');
});

test('authenticated preview and download preserve immutable versions after checkout changes and recheck grants on every click', async t => {
  const f = fixture(t);
  f.publish('preview', [today]);
  const call = httpClient(f), url = '/jarvis/api/artifacts/preview', body = { query: '交互 Demo' };
  const before = f.changes();
  for (const [headers, status] of [[{ login: '' }, 401], [{ origin: 'https://invalid.example' }, 403], [{ 'x-jarvis-csrf': 'wrong' }, 403]])
    assert.equal((await call(url, body, headers)).status, status);
  const reply = await call(url, body);
  assert.equal(reply.status, 200, reply.text);
  const [file] = JSON.parse(reply.text).artifacts;
  const preview = await call(file.url), download = await call(file.downloadUrl);
  assert.equal(preview.text, '<main>preview0</main>');
  assert.equal(download.text, preview.text);
  assert.match(preview.headers['content-security-policy'], /sandbox/);
  assert.match(download.headers['content-disposition'], /^attachment/);
  f.index.tasks.preview.versions = [];
  f.saveIndex();
  assert.equal((await f.read(body)).artifacts[0].url, file.url);
  assert.deepEqual(f.changes(), before);
  f.grants.revokeMaterialGrant(f.issued[0]);
  assert.deepEqual((await f.read(body)).artifacts, []);
  for (const path of [file.url, file.downloadUrl]) assert.equal((await call(path)).status, 403);
});

test('MaterialGrant is checked on every request, refuses wrong versions, revoked grants, missing grants and unavailable providers', async t => {
  const f = fixture(t);
  f.publish('demo', [today]);
  const before = f.changes();
  const initial = await f.read({});
  assert.equal(initial.status, 'ready');
  assert.doesNotMatch(JSON.stringify(initial), /grantId|immutablePath|readOnlyPath|task-artifact-versions/);
  const { materialConsumer } = f.system;
  f.system.materialConsumer = () => ({ receiver: 'root', ticketId: 'other', assignmentId: 'viewer' });
  assert.equal((await f.read({})).status, 'empty');
  f.system.materialConsumer = materialConsumer;
  f.access.authorityRevision++;
  assert.equal((await f.read({})).status, 'empty');
  f.access.authorityRevision--;
  f.access.canRead = false;
  assert.equal((await f.read({})).status, 'empty');
  f.access.canRead = true;
  f.system.materialConsumer = undefined;
  await assert.rejects(f.read({}), { status: 503 });
  f.system.materialConsumer = () => { throw new Error('private path'); };
  await assert.rejects(f.read({}), error => error.status === 503 && !error.message.includes('private'));
  f.system.materialConsumer = materialConsumer;
  f.system.materialGrants = undefined;
  await assert.rejects(f.read({}), { status: 503 });
  f.system.materialGrants = f.grants;
  assert.deepEqual(f.changes(), before);
  f.runtime.credentials.includesSecret = async () => { f.grants.revokeMaterialGrant(f.issued[0]); return false; };
  await assert.rejects(f.read({}), { status: 503 });
  assert.equal((await f.read({})).status, 'empty');
});

test('forged paths, arbitrary arguments, disabled read permission, secrets and stale sessions do not produce preview cards', async t => {
  const f = fixture(t);
  f.publish('demo', [today]);
  for (const input of [{ date: '2025-02-29' }, { query: '' }, { version: 'short' }, { url: '/file' }, { path: '../preview.html' },
    { conversationId: 'foreign' }, { grant: true }, { limit: 0 }, { preview: false }, []])
    await assert.rejects(f.read(input), { status: 400 });
  f.runtime.allowed = key => key !== 'jarvis_work_query';
  await assert.rejects(f.read({}), { status: 403 });
  f.runtime.allowed = () => true;
  f.runtime.credentials.includesSecret = async () => true;
  await assert.rejects(f.read({}), { code: 'JARVIS_CREDENTIAL_PROTECTED' });
  f.runtime.credentials.includesSecret = async () => { f.store.beginSessionSwitch(); return false; };
  await assert.rejects(f.read({}), { status: 403 });
});

test('daily read and organization inspect tools share the same published cards and cannot use machine origins', async t => {
  const f = fixture(t);
  f.publish('page', [today]);
  const origin = { source: 'user', userMessageId: 'turn', conversationId: f.binding.conversationId,
    generation: f.binding.generation, sessionId: f.binding.dshSessionId };
  const context = { turnId: origin.userMessageId, conversationId: origin.conversationId, checkAccess: () => origin };
  const execute = createOrgManagementExecutor({ getSystem: () => f.system });
  const before = f.changes();
  assert.deepEqual(executeReadCapability(recentReportsReadName, undefined, { readRecentReports: args => args }), {});
  assert.deepEqual(executeReadCapability(recentReportsReadName, { preview: false, query: '进展' },
    { readRecentReports: args => args }), { query: '进展' });
  const direct = await executeReadCapability(recentReportsReadName, { query: 'Demo', preview: true },
    { readRecentReports: args => previewArtifactVersion(f.runtime, args, { tasks: f.tasks, checkAccess: () => origin }) });
  const inspected = await execute(orgInspectToolName, { action: 'preview_artifact', query: 'Demo' }, context);
  assert.equal(direct.status, 'ready');
  assert.deepEqual(inspected, JSON.parse(JSON.stringify(direct)));
  origin.source = 'background';
  await assert.rejects(execute(orgInspectToolName, { action: 'preview_artifact' }, context), { status: 403 });
  assert.deepEqual(f.changes(), before);
});

test('chat control and split share durable Direct Matter commands, refuse model force or release approvals, and keep work scopes separate', async t => {
  const f = fixture(t);
  await mutateProject(f.store, { revision: 0, action: 'create', mode: 'sj', id: 'p', name: '页面' });
  await mutateMatter(f.store, { revision: 1, action: 'create', id: 'm', projectId: 'p', title: '准备预览' });
  const turn = { ...f.binding, source: 'user', id: 'turn', user: '暂停准备预览', status: 'streaming', contextTagIds: ['matter:m'] };
  f.store.addTurn(turn);
  const origin = { source: 'user', text: turn.user, sessionId: f.binding.dshSessionId, generation: f.binding.generation,
    userMessageId: turn.id, conversationId: f.binding.conversationId };
  const context = { turnId: turn.id, conversationId: origin.conversationId, checkAccess: () => origin };
  const execute = createOrgManagementExecutor({ getSystem: () => f.system });
  const act = args => execute(orgControlToolName, args, context);
  const input = { action: 'pause', matterId: 'm', revision: 2 };
  for (const extra of [{ confirmedForce: true }, { mode: 'force' }, { confirmedRelease: true }, { requestId: 'user-id' }])
    await assert.rejects(act({ ...input, ...extra }), { status: 400 });
  assert.equal((await act(input)).state, 'paused');
  assert.equal((await act(input)).state, 'paused');
  f.runtime.projectsMatters = async () => f.store.setting('projects-matters').value;
  const legacy = await projectMatterControl(f.runtime, { op: 'pause_matter', id: 'm' }, 2, context.checkAccess);
  assert.equal(legacy.receipt.control.state, 'paused');
  assert.equal(legacy.receipt.status, 'paused');
  assert.equal(f.store.setting('projects-matters').revision, 3);
  const split = { action: 'split_matter', revision: 3, projectId: 'p', matterId: 'm', milestones: [
    { title: '交互页面', targetMilestone: '交互 Demo' }, { title: '发布', targetMilestone: '更新生产' }] };
  const next = { ...turn, id: 'split-turn', user: '分成两个事项，先给交互 Demo，再更新生产' };
  f.store.addTurn(next);
  Object.assign(origin, { text: next.user, userMessageId: next.id });
  context.turnId = next.id;
  const result = await act(split);
  assert.equal(result.matterIds.length, 2);
  assert.deepEqual(await act(split), result);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM work_control_outbox').get().n, 2);
  origin.source = 'background';
  await assert.rejects(act(input), { status: 403 });
});
