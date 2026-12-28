import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseProfilePatch, standardWorkspacePatch } from './profile.mjs';
import { ensureWorkspaceBoundary, WORKSPACE_MARKER } from '../process-runtime/workspace-boundary.mjs';

// Creates a separate local DSH profile; never replaces an existing profile or copies credentials.
const [homeArg, dshPackageArg] = process.argv.slice(2);
if (!homeArg || !dshPackageArg) throw new Error('Usage: setup-local.mjs <new DSH_HOME> <installed dsh package directory>');
const home = resolve(homeArg), dshPackage = resolve(dshPackageArg);
if (!existsSync(join(dshPackage, 'lib/bin.js')) || !existsSync(join(dshPackage, 'node_modules'))) {
  throw new Error(`Invalid installed DSH package directory: ${dshPackage} (expected lib/bin.js and node_modules)`);
}
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const profile = join(home, 'profiles/jarvis');
if (existsSync(join(profile, 'cordis.patch.yml'))) throw new Error('Profile exists; refusing to replace it');
// Use the shipped preset rows verbatim, including policy overrides and isolated pruners.
const bundle = await parseProfilePatch(readFileSync(join(repo, 'cordis.patch.yml'), 'utf8'), dshPackage);
function presetPlugin(preset, id) {
  const entry = bundle.flatMap(patch => patch.insert ?? []).find(row => row.config?.id === preset);
  const plugin = entry?.config.plugins.find(row => row.id === id);
  if (!plugin) throw new Error(`Missing bundled plugin ${preset}/${id}`);
  return plugin;
}
mkdirSync(profile, { recursive: true });
mkdirSync(join(home, 'workspace'), { recursive: true });
ensureWorkspaceBoundary(join(home, 'workspace'));
const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
if (!existsSync(join(home, 'profiles/node_modules'))) symlinkSync(join(dshPackage, 'node_modules'), join(home, 'profiles/node_modules'), dirLinkType);
mkdirSync(join(profile, 'node_modules'), { recursive: true });
symlinkSync(repo, join(profile, 'node_modules/dsh-superagent'), dirLinkType);
writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-jarvis', private: true,
  dependencies: { 'dsh-superagent': 'link:' + repo.replaceAll('\\', '/') },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }, null, 2));
writeFileSync(join(profile, 'cordis.yml'), '[]\n');
const windows = process.platform === 'win32';
const shellGroup = () => ({
  id: 'shell',
  name: 'cordis:group',
  group: true,
  isolate: { shell: true },
  config: [
    { id: windows ? 'pwsh-sandbox' : 'bash-sandbox', name: windows ? '@deepseek-ai/dsh-pwsh-sandbox' : '@deepseek-ai/dsh-bash-sandbox', config: { timeoutMs: 5000, maxTimeoutMs: 5000 } },
    { id: windows ? 'tool-pwsh' : 'tool-bash', name: windows ? '@deepseek-ai/dsh-tool-pwsh' : '@deepseek-ai/dsh-tool-bash' },
  ],
});
const plugins = [
  ...['time-context', 'tool-fs', 'tool-fs-search', 'tool-jobs', 'skill-filesystem', 'tool-skill', process.platform === 'win32' ? 'tool-pwsh' : 'tool-bash']
    .map(id => ({ id, name: '@deepseek-ai/dsh-' + id, ...(id === 'tool-fs-search' ? { config: { sampleOverCapGlobResults: false } } : {}) })),
  presetPlugin('jarvis', 'compaction'),
];
const superagentPresets = () => [
  {
    id: 'dsh-superagent-worker-preset',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'dsh-superagent-worker',
      name: 'dsh-superagent 执行器',
      description: 'dsh-superagent 的执行器 Session 专用，不供手动选择。前台命令超 5 秒转入后台，只含执行工作所需的工具。',
      order: 90,
      plugins: [
        { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a coding agent powered by the {{model}} model.' } },
        presetPlugin('dsh-superagent-worker', 'agent-instructions'),
        { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
        shellGroup(),
        { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
        { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
        { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs', config: { waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 } },
        { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
        { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
        presetPlugin('dsh-superagent-worker', 'compaction'),
        {
          id: 'delegation',
          name: 'cordis:group',
          group: true,
          isolate: { workflowEngine: true },
          config: [
            { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' },
            { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true, agentPreset: 'standard' } },
          ],
        },
        { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
        { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: false, searchTimeoutMs: 60000 } },
      ],
    },
  },
  {
    id: 'dsh-superagent-router-preset',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'dsh-superagent-router',
      name: 'dsh-superagent 主 Session',
      description: 'dsh-superagent 的主 Session 专用，不供手动选择。前台命令和任务等待超 5 秒转入后台，只含路由所需的工具。',
      order: 91,
      plugins: [
        { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
        shellGroup(),
        { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { write: false, edit: false } },
        { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs', config: { waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 } },
        { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
        { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
        presetPlugin('dsh-superagent-router', 'compaction'),
      ],
    },
  },
];
const patch = [ { insert: [
  { id: 'preset-jarvis', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'jarvis', name: '贾维斯', plugins } },
  { id: 'jarvis', name: 'dsh-superagent/jarvis', config: { stateDir: join(home, 'jarvis-state'), workspace: join(home, 'workspace'), preset: 'jarvis' } },
  { id: 'jarvis-panel', name: './node_modules/dsh-superagent/jarvis/dsh/panel/index.mjs' },
  ...superagentPresets(),
] }, await standardWorkspacePatch(dshPackage, WORKSPACE_MARKER) ];
// Optional non-secret route from the existing local app. Its key is decrypted only in the launcher process.
const source = process.platform === 'win32' && process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, 'Jarvis-superagent/jarvis.sqlite')
  : '';
if (source && existsSync(source)) {
  const db = new DatabaseSync(source, { readOnly: true });
  const model = JSON.parse(db.prepare("SELECT value FROM settings WHERE id='model'").get().value);
  const basic = JSON.parse(db.prepare("SELECT value FROM settings WHERE id='basic'").get().value);
  db.close();
  if (model.endpoint && model.model) {
    if (model.sampling === 'topP') throw new Error('Existing Top P setting needs an explicit migration decision');
    patch.push({ id: 'llm-pi-ai', config: { providers: { 'jarvis-provider': { displayName: '自定义模型服务', api: 'openai-completions', baseURL: model.endpoint, apiKeyEnv: 'JARVIS_DSH_MODEL_KEY',
      retryPolicy: { mode: 'normal', maxRetries: Number(model.retries) },
      models: [{ id: model.model, name: model.model, ...(model.reasoning !== 'default' ? { reasoningEfforts: { [model.reasoning]: model.reasoning } } : {}) }] } } } });
    const target = patch[0].insert[1].config;
    if (new URL(model.endpoint).origin === 'https://api.deepseek.com') target.modelDiscovery = { provider: 'jarvis-provider', settingsNs: 'llm-pi-ai' };
    target.initialModel = { endpoint: 'jarvis-provider', model: model.model, temperature: model.sampling === 'temperature' ? model.temperature : '', maxTokens: model.maxTokens,
      reasoning: model.reasoning, timeout: model.timeout, stream: model.stream };
    target.initialName = basic.assistantName;
    writeFileSync(join(home, 'credential-source.json'), JSON.stringify({ dataFile: source, endpoint: model.endpoint }));
  }
}
writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(patch, null, 2));
const launch = { home, dshPackage, profile: 'jarvis', port: 4318 };
if (Number(process.versions.node.split('.')[0]) >= 24) launch.nodePath = process.execPath;
writeFileSync(join(home, 'launch.json'), JSON.stringify(launch, null, 2));
console.log(JSON.stringify({ profile, port: 4318, workspace: join(home, 'workspace') }));
