import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { Store } from '../../lib/process-runtime.js';
import { SystemControl } from './control.mjs';
import { controlledNativeFactory, reviewDelegatedResult } from './controlled-native-fixture.mjs';

const run = promisify(execFile);
const model = { provider: 'controlled', model: 'controlled' };

for (const restore of [false, true]) test(restore
  ? 'a department Worker can read and report the recovered parent snapshot after its cache was lost'
  : 'a department Worker reads the commit selected from its direct parent and reports the file to the parent ticket', async t => {
  const base = resolve('.artifacts/parent-repository/delegation');
  mkdirSync(base, { recursive: true });
  const rootDir = mkdtempSync(join(base, 'run-'));
  const upstream = join(rootDir, 'upstream');
  mkdirSync(upstream);
  const git = (...args) => execFileSync('git', ['-C', upstream, '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const repository = 'example/development', file = 'requirements.md', expected = 'Authorized product requirements at version one.';
  git('init', '--quiet');
  writeFileSync(join(upstream, file), expected);
  git('add', file); git('commit', '--quiet', '-m', 'First requirements');
  const commit = git('rev-parse', 'HEAD');
  const quote = 'Read the project requirements at the selected revision and report the version and contents.';
  let report;
  const native = controlledNativeFactory(async ({ config, text, policy, tool }) => {
    if (!text.startsWith('{')) return;
    const card = JSON.parse(text);
    if (card.kind === 'candidate') {
      await tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id,
        title: 'Read project requirements', worktree_name: 'read-requirements', acknowledgement: 'Accepted for reading.',
        ...(config.instanceId === 'management' ? { target_instance_id: 'analysis' } : {}) }] });
    } else if (card.kind === 'result_review') {
      await reviewDelegatedResult(tool, card, ({ summary }) => { assert.equal(summary, report); });
    } else if (policy.role === 'worker' && card.ticket_id) {
      assert.equal(config.instanceId, 'analysis');
      assert.ok(policy.allowedTools.includes('read'));
      assert.ok(!policy.allowedTools.includes('write'));
      const resource = await tool('read_project_repository', { path: file });
      assert.equal(resource.repository, repository);
      assert.equal(resource.commit, commit);
      assert.equal(resource.text, expected);
      report = [resource.repository, resource.commit, resource.path, resource.text].join(' ');
      await tool('orchestrator_report', { state: 'ready', summary: report });
    }
  });
  const control = new SystemControl({}, { rootDir, defaultModel: model, validateModel: async () => true,
    capabilityCatalog: async () => ({ tools: ['read', 'glob', 'grep'].map(name => ({ name, available: true })), skills: [], complete: true }),
    parentRepositoryOptions: { run: async ({ argv, cwd, env, signal }) => {
      // Only the remote transport is replaced. Git resolves, fetches and verifies the real fixture commit.
      const remote = `https://github.com/${repository}.git`;
      const args = argv.slice(1);
      if (args.includes('fetch')) {
        assert.ok(args.includes(remote));
        args[args.indexOf(remote)] = upstream;
        args.unshift('-c', 'protocol.file.allow=always');
      }
      try { return (await run(argv[0], args, { cwd, env: { ...process.env, ...env }, signal, windowsHide: true, encoding: 'utf8' })).stdout; }
      catch (error) { t.diagnostic(error.stderr || error.message); throw error; }
    } },
    managerOptions: { nativeFactory: native.factory, bridgeFactory: (_config, tool) => ({
      run: async input => { await tool({ ...input, name: 'delegation_prepare', args: { summary: quote } }); return { status: 'complete', text: 'Prepared.' }; },
      cancel: async () => {}, close: async () => {},
    }) } });
  t.after(() => control.close());
  const topology = await control.get({ view: 'topology' });
  const department = (id, parent) => ({ id, parent, kind: 'instance', name: id, workerTools: ['read'], model });
  await control.save({ revision: topology.revision, nodes: [...topology.nodes, department('management', 'root'), department('analysis', 'management')] });
  const { manager } = control;
  const selected = (method, body) => control.management('analysis', { method, path: 'parent-repository', body });
  const stateDir = control.stateDirectory('management');
  await manager.management('management', { method: 'GET', path: 'settings' });
  await manager.closeManagement(manager.instance('management'));
  const store = new Store(join(stateDir, 'orchestrator.sqlite'));
  const original = store.settings();
  store.saveSettings({ ...original, sources: { ...original.sources, github: { enabled: true, config: { repository, cli: process.execPath } } } });
  store.close();
  const { body: option } = await selected('GET');
  assert.deepEqual(option.parent, { id: 'management', name: 'management', repository });
  const { body: selection } = await selected('PUT', { revision: option.revision, parentId: 'management', repository });
  assert.equal(selection.selected.commit, commit);
  if (restore) {
    rmSync(join(control.stateDirectory('analysis'), 'parent-repositories'), { recursive: true });
    assert.equal((await selected('GET')).body.cacheMissing, true);
    const result = await control.parentRepositories.repairMissingCaches();
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.repaired, [{ id: 'analysis', commit }]);
    assert.deepEqual((await selected('GET')).body, { ...selection, revision: selection.revision + 1 });
  }
  const settings = await manager.management('analysis', { method: 'GET', path: 'settings' });
  const github = settings.body.sources.find(source => source.id === 'github');
  assert.notEqual(github.value.config.repository, repository);
  // Removing the parent's GitHub connection after selection cannot change the previously selected snapshot.
  await manager.closeManagement(manager.instance('management'));
  const reopened = new Store(join(stateDir, 'orchestrator.sqlite'));
  reopened.saveSettings(original); reopened.close();
  writeFileSync(join(upstream, file), 'A newer upstream version.');
  git('add', file); git('commit', '--quiet', '-m', 'Newer requirements');
  for (const id of ['analysis', 'management']) await manager.start(id);
  await manager.gateway('management', { operation: 'submit', input: { operation: 'new', request: { quote, summary: quote } },
    origin: { conversationId: 'parent-project', userMessageId: 'first', text: quote, at: new Date().toISOString(), source: 'user' } });
  const deadline = Date.now() + 25_000;
  for (;;) {
    assert.deepEqual(native.errors, []);
    const ticket = (await manager.state('management')).tickets[0];
    if (ticket?.ended) { assert.equal(ticket.ended.outcome, 'completed'); break; }
    assert.ok(Date.now() < deadline, 'the original management ticket must receive the versioned result');
    await delay(100);
  }
  assert.equal(report, [repository, commit, file, expected].join(' '));
});
