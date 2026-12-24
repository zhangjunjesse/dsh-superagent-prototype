import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseProfilePatch } from './profile.mjs';

const launch = new URL('../../.artifacts/jarvis-dsh/home/launch.json', import.meta.url);
const dshPackage = process.env.JARVIS_DSH_PACKAGE || (existsSync(launch) ? JSON.parse(readFileSync(launch)).dshPackage : '');
const options = { skip: !dshPackage && 'Set JARVIS_DSH_PACKAGE to the installed DSH package' };
test('local launcher accepts JSON and DSH YAML after host saves, without evaluating expressions', options, async () => {
  const expected = [{ id: 'llm-pi-ai', config: { providers: { 'jarvis-provider': { baseURL: 'http://localhost/v1' } } } }];
  assert.deepEqual(await parseProfilePatch(JSON.stringify(expected), dshPackage), expected);
  assert.deepEqual(await parseProfilePatch('- id: llm-pi-ai\n  config:\n    providers:\n      jarvis-provider:\n        baseURL: http://localhost/v1\n', dshPackage), expected);
  const [row] = await parseProfilePatch('- id: optional\n  disabled: !!js process.platform === "win32"\n', dshPackage);
  assert.equal(row.disabled.__jsExpr, 'process.platform === "win32"');
});
test('local launcher rejects broken profile structure', options, async () => {
  for (const text of ['null', '[null]', '{}']) await assert.rejects(parseProfilePatch(text, dshPackage), /list of entry patches/);
});

test('installed DSH uses the shipped budgets and the nearest repository inside each managed workspace', options, async t => {
  const root = mkdtempSync(join(tmpdir(), 'jarvis-preset-'));
  let manager;
  t.after(async () => { await manager?.close(); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, 'AGENTS.md'), 'OUTER_HOST');
  writeFileSync(join(root, 'CLAUDE.md'), 'OUTER_CLAUDE');
  const home = join(root, 'outer', 'home');
  execFileSync(process.execPath, [fileURLToPath(new URL('./setup-local.mjs', import.meta.url)), home, dshPackage],
    { env: { ...process.env, LOCALAPPDATA: '' } });
  const [setup, standard] = await parseProfilePatch(readFileSync(join(home, 'profiles/jarvis/cordis.patch.yml'), 'utf8'), dshPackage);
  const [bundle] = await parseProfilePatch(readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8'), dshPackage);
  const load = name => import(pathToFileURL(createRequire(join(dshPackage, 'package.json')).resolve('@deepseek-ai/' + name)));
  const { loadBaselineInstructions } = await load('dsh-agent-instructions');
  const standardFile = createRequire(join(dshPackage, 'package.json')).resolve('@deepseek-ai/dsh-web-app/presets/standard.patch.yml');
  const [installed] = await parseProfilePatch(readFileSync(standardFile, 'utf8'), dshPackage);
  const expected = installed.insert.find(row => row.id === 'preset-standard');
  expected.config.plugins.find(row => row.id === 'agent-instructions').config.projectRootMarkers = ['.git', '.jarvis-workspace-root'];
  assert.deepEqual(standard, expected);
  const childConfig = standard.config.plugins.find(row => row.id === 'agent-instructions').config;
  const { Context } = await load('cordis');
  const { BasicCompactionEngine } = await load('dsh-compaction-basic');
  const { ToolResultPruner } = await load('dsh-compaction-tool-result-pruner');
  const plugins = (patch, id) => patch.insert.find(row => row.config?.id === id).config.plugins;
  for (const id of ['jarvis', 'dsh-superagent-router', 'dsh-superagent-worker']) {
    const group = patch => plugins(patch, id).find(row => row.id === 'compaction');
    assert.deepEqual(group(setup), group(bundle));
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    const config = key => group(setup).config.find(row => row.id === key).config;
    const engine = new BasicCompactionEngine(ctx, config('compaction-basic'));
    assert.equal(engine.config.auto, true);
    assert.equal(engine.config.thresholdRatio, 0.6);
    for (const policy of engine.config.modelPolicies || []) {
      assert.equal(policy.thresholdRatio, 0.6);
      assert.ok(policy.retainTokens > 0);
    }
    const pruner = new ToolResultPruner(ctx, config('tool-result-pruner'));
    if (id === 'jarvis') {
      const text = JSON.stringify({ resource: 'delegation:test:assignment', offset: 0, next_offset: 32000, text: '\u0001'.repeat(32000) });
      assert.equal(pruner.pruneContent([{ type: 'text', text }]), null);
    }
    assert.ok(pruner.pruneContent([{ type: 'text', text: 'x'.repeat(pruner.config.thresholdChars + 1) }]));
    const instructions = plugins(setup, id).filter(row => row.name === '@deepseek-ai/dsh-agent-instructions');
    assert.deepEqual(instructions, plugins(bundle, id).filter(row => row.name === '@deepseek-ai/dsh-agent-instructions'));
    assert.equal(instructions.length, id === 'dsh-superagent-worker' ? 1 : 0);
  }
  const { ProcessManager } = await import('../process-runtime/manager.mjs');
  const rootDir = join(home, 'jarvis-state', 'superjarvis');
  const instances = ['alpha', 'beta'].map(instanceId => ({ instanceId, model: { provider: 'test', model: 'test' },
    workspace: join(rootDir, 'workspaces', instanceId), stateDir: join(rootDir, 'instances', instanceId, 'state') }));
  manager = new ProcessManager({}, { rootDir, instances: instances.slice(0, 1) });
  manager.reconfigure(instances);
  const config = plugins(setup, 'dsh-superagent-worker').find(row => row.id === 'agent-instructions').config;
  const baseline = (cwd, settings = config) => loadBaselineInstructions({ cwd, dshHome: home, agentsHome: join(home, 'agents'), ...settings });
  for (const workspace of [join(home, 'workspace'), ...instances.map(row => row.workspace)]) {
    const nested = join(workspace, 'task', 'repo', 'src');
    mkdirSync(nested, { recursive: true });
    assert.match((await baseline(nested, { maxBytes: 65536 })).text, /OUTER_HOST/);
    assert.equal(await baseline(nested), undefined);
    assert.equal(await baseline(nested, childConfig), undefined);
    writeFileSync(join(workspace, 'AGENTS.md'), 'LOCAL_WORKSPACE');
    assert.match((await baseline(nested)).text, /LOCAL_WORKSPACE/);
    mkdirSync(join(workspace, 'task/repo/.git'));
    writeFileSync(join(workspace, 'task/repo/AGENTS.md'), 'BUSINESS_REPO');
    writeFileSync(join(workspace, 'task/repo/src/CLAUDE.md'), 'BUSINESS_NESTED');
    const result = await baseline(nested);
    assert.deepEqual(await baseline(nested, childConfig), result);
    assert.match(result.text, /BUSINESS_REPO/);
    assert.match(result.text, /BUSINESS_NESTED/);
    assert.doesNotMatch(result.text, /OUTER_|LOCAL_WORKSPACE/);
  }
  const marker = join(instances[0].workspace, '.jarvis-workspace-root');
  rmSync(marker);
  symlinkSync(root, marker, 'junction');
  assert.throws(() => manager.reconfigure(instances), /Invalid workspace boundary/);
});

test('a separate assigned ticket root is bounded without modifying the shared parent, including instruction links', options, async t => {
  const { workerBoundary, checkInstructionPaths } = await import('../process-runtime/workspace-boundary.mjs');
  const { loadBaselineInstructions } = await import(pathToFileURL(createRequire(join(dshPackage, 'package.json')).resolve('@deepseek-ai/dsh-agent-instructions')));
  const root = mkdtempSync(join(tmpdir(), 'jarvis-execution-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'custom', 'task');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, 'AGENTS.md'), 'FOREIGN');
  const workspace = join(root, 'managed');
  assert.equal(workerBoundary(workspace, cwd), cwd);
  assert.equal(existsSync(join(root, 'custom/.jarvis-workspace-root')), false);
  const options = { cwd, dshHome: root + '/dsh', agentsHome: root + '/agents', maxBytes: 65536,
    projectRootMarkers: ['.git', '.jarvis-workspace-root'] };
  assert.equal(await loadBaselineInstructions(options), undefined);
  const file = join(cwd, 'AGENTS.md');
  writeFileSync(file, 'task');
  const changes = [{ action: 'set', path: 'AGENTS.md', scope: '.\0AGENTS.md' }];
  assert.equal(await checkInstructionPaths(cwd, cwd, { changes }), true);
  rmSync(file);
  const link = join(cwd, 'outside');
  symlinkSync(root, link, 'junction');
  assert.equal(await checkInstructionPaths(cwd, cwd, { changes: [{ ...changes[0], path: 'outside/AGENTS.md' }] }), false);
});
