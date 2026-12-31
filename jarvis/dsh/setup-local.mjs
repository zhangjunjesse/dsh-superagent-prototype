import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join, dirname, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { parseProfilePatch, standardWorkspacePatch } from './profile.mjs';
import { ensureWorkspaceBoundary, WORKSPACE_MARKER } from '../process-runtime/workspace-boundary.mjs';

const workerPreset = 'dsh-superagent-worker';
const routerPreset = 'dsh-superagent-router';
const childPreset = 'dsh-superagent-worker-child';
const foregroundMs = 60000, maxForegroundMs = 600000;

// A preset is shared by every organization. Only common, explicitly configured
// roots belong here. NativeHost registers the organization roots on each Agent.
export function migrateCordisPatch(entries, installedStandard) {
  const normalizeSkillDir = dir => {
    if (typeof dir !== 'string' || !dir) return '';
    const slashed = dir.replaceAll('\\', '/').replace(/^[A-Za-z]:\//, match => match.toLowerCase());
    return posix.normalize(slashed).replace(/\/+$/, '');
  };
  const realNorm = path => {
    const norm = normalizeSkillDir(path);
    if (!norm) return '';
    try { return normalizeSkillDir(realpathSync.native(path)); } catch { return norm; }
  };
  const packageRoot = normalizeSkillDir(resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
  const packageRootReal = realNorm(resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
  const roles = fileURLToPath(new URL('../../skills/sj-roles', import.meta.url));
  const rolesNorm = normalizeSkillDir(roles);
  const rolesReal = realNorm(roles);
  const common = [process.env.DSH_BUNDLED_SKILL_DIR].filter(Boolean);
  const isShippedRoleDir = dir => {
    const norm = normalizeSkillDir(dir);
    if (!norm) return false;
    const resolved = realNorm(dir);
    if (norm === rolesNorm || resolved === rolesReal) return true;
    const underPkg = path => path.startsWith(packageRoot + '/') || path.startsWith(packageRootReal + '/');
    const releaseSnap = path => /\/self-update\/releases\/rel-[A-Za-z0-9._-]+\/snapshot\/skills\/sj-roles$/i.test(path);
    const matches = path => path.endsWith('/skills/sj-roles') && (underPkg(path) || releaseSnap(path));
    return matches(norm) || matches(resolved);
  };
  const presets = entries.flatMap(row => row.insert ?? [row]);
  const standard = presets.find(row => row.id === 'preset-standard' && row.config?.id === 'standard') ?? installedStandard;
  let addChild = false;
  function plugins(rows, preset) {
    return rows.map(row => {
      const name = row.name ?? '@deepseek-ai/dsh-' + row.id;
      if (Array.isArray(row.config) && (row.group || name === 'cordis:group'))
        return { ...row, config: plugins(row.config, preset) };
      if (name === '@deepseek-ai/dsh-skill-filesystem') {
        const customSkillDirs = [...new Set([...(row.config?.customSkillDirs ?? []).filter(dir => !isShippedRoleDir(dir)), ...common])];
        return { ...row, config: { ...row.config, includeDefaultRoots: false, customSkillDirs } };
      }
      if (name === '@deepseek-ai/dsh-agent-instructions') {
        const markers = row.config?.projectRootMarkers ?? [];
        // DSH checks every marker in the current directory before moving up.
        if (markers.includes(WORKSPACE_MARKER) && markers.includes('.git')) return row;
        const projectRootMarkers = [...new Set([WORKSPACE_MARKER, '.git', ...markers])];
        return { ...row, config: { ...row.config, projectRootMarkers } };
      }
      if ([workerPreset, childPreset].includes(preset) && name === '@deepseek-ai/dsh-tool-subagent' &&
          row.config?.provider === 'spawn' && [undefined, 'standard', childPreset].includes(row.config.agentPreset)) {
        addChild = true;
        return { ...row, config: { ...row.config, agentPreset: childPreset } };
      }
      return row;
    });
  }
  function migrate(row) {
    if (Array.isArray(row.insert)) return { ...row, insert: row.insert.map(migrate) };
    if (!Array.isArray(row.config?.plugins) || row.name && row.name !== '@deepseek-ai/dsh-agent-preset') return row;
    const id = row.config.id ?? row.id?.replace(/-preset$/, '');
    if (![workerPreset, routerPreset, childPreset].includes(id)) return row;
    return { ...row, config: { ...row.config, plugins: plugins(row.config.plugins, id) } };
  }
  const result = entries.map(migrate);
  if (addChild && standard && !presets.some(row => row.config?.id === childPreset)) {
    // Keep the user's independent standard preset intact. The Worker may
    // spawn its complete composition, with the same discovery limits.
    const child = migrate({ ...standard, id: childPreset + '-preset', config: { ...standard.config, id: childPreset } });
    result.push({ insert: [child] });
  }
  return result;
}

// Scope the migration to plugin rows. Arbitrary settings and other presets (including
// the installed standard preset) may also contain a five-second timeout.
function upgradeTimeouts(entries, changes) {
  function visit(rows, preset) {
    if (!Array.isArray(rows)) return rows;
    return rows.map(row => {
      if (Array.isArray(row?.insert)) return { ...row, insert: visit(row.insert, preset) };
      const config = row?.config;
      if (!config || typeof config !== 'object') return row;
      if (Array.isArray(config.plugins)) {
        if (row.name !== undefined && row.name !== '@deepseek-ai/dsh-agent-preset') return row;
        // An existing preset patch can identify its target by row ID alone.
        // A custom preset that reused the row ID still owns its own settings.
        const id = config.id === undefined && row.id === 'dsh-superagent-worker-preset' ? workerPreset : config.id;
        if (id !== workerPreset) return row;
        return { ...row, config: { ...config, plugins: visit(config.plugins, id) } };
      }
      if (preset !== workerPreset) return row;
      if (Array.isArray(config)) {
        const group = row.name === 'cordis:group' || row.group === true || (row.name === undefined && row.id === 'shell');
        return group ? { ...row, config: visit(config, preset) } : row;
      }
      const name = row.name ?? '@deepseek-ai/dsh-' + row.id;
      const jobs = name === '@deepseek-ai/dsh-tool-jobs';
      if (!jobs && !['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox'].includes(name)) return row;
      const timeout = jobs ? 'waitTimeoutMs' : 'timeoutMs', cap = jobs ? 'maxWaitTimeoutMs' : 'maxTimeoutMs';
      if (config[timeout] !== 5000 && config[cap] !== 5000) return row;
      // Clone instead of mutating YAML aliases shared with an unrelated plugin.
      const next = { ...config };
      if (next[cap] === 5000) next[cap] = maxForegroundMs;
      if (next[timeout] === 5000) {
        // tool-jobs rejects a default above the user's custom cap at startup.
        if (!jobs || next[cap] === undefined) next[timeout] = foregroundMs;
        else if (typeof next[cap] === 'number') next[timeout] = Math.min(foregroundMs, next[cap]);
      }
      for (const key of [timeout, cap]) {
        if (config[key] !== next[key]) changes.push({ config, key, value: next[key] });
      }
      return { ...row, config: next };
    });
  }
  return visit(entries);
}

// Keep the user's comments, formatting and unevaluated !!js expressions. Cordis's
// parser reports scalar end offsets and the containing mapping on close. Verify
// all edits against the expected tree since aliases can share a scalar or mapping.
async function yamlProfile(text, dshPackage) {
  const host = createRequire(join(dshPackage, 'package.json'));
  const include = host.resolve('@deepseek-ai/cordis-plugin-include');
  const { load, dump } = createRequire(include)('js-yaml');
  const { entryListSchema: schema } = await import(pathToFileURL(include));
  const offsets = new WeakMap(), stack = [];
  const parse = source => load(source, { schema });
  const patch = load(text, { schema, listener(event, { kind, result, position, input }) {
    if (event === 'open') return stack.push({ fields: new Map() });
    const { fields } = stack.pop();
    if (kind === 'mapping' && fields.size) offsets.set(result, fields);
    const parent = stack.at(-1);
    if (!parent || kind !== 'scalar') return;
    if (result === 5000 && parent.key) {
      const end = input.slice(0, position).trimEnd().length;
      if (input.slice(end - 4, end) === '5000') parent.fields.set(parent.key, end - 4);
    }
    parent.key = typeof result === 'string' ? result : undefined;
  } });
  function encode(updated, changes) {
    const edits = changes.map(({ config, key, value }) => ({ at: offsets.get(config)?.get(key), value }));
    if (edits.every(edit => edit.at !== undefined) && new Set(edits.map(edit => edit.at)).size === edits.length) {
      let output = text;
      const bom = Number(text.startsWith('\uFEFF'));
      for (const { at, value } of edits.sort((a, b) => b.at - a.at)) {
        output = output.slice(0, at + bom) + value + output.slice(at + bom + 4);
      }
      if (isDeepStrictEqual(parse(output), updated)) return output;
    }
    // A shared alias may need two distinct values after migration.
    return dump(updated, { schema });
  }
  return { patch, encode, parse };
}

export async function migrateLocalTimeouts(home, dshPackage) {
  // The launcher also uses this path on subsequent starts. Only traverse
  // real directories belonging to the profile, never a linked checkout.
  const workspace = join(home, 'workspace');
  if (lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory()) ensureWorkspaceBoundary(workspace);
  const roots = join(home, 'jarvis-state', 'superjarvis', 'workspaces');
  if (lstatSync(roots, { throwIfNoEntry: false })?.isDirectory()) {
    for (const dir of readdirSync(roots, { withFileTypes: true })) {
      if (dir.isDirectory()) ensureWorkspaceBoundary(join(roots, dir.name));
    }
  }
  const path = join(home, 'profiles/jarvis/cordis.patch.yml');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isFile()) throw new Error('本地配置文件路径异常，请检查 cordis.patch.yml。');
  const text = readFileSync(path, 'utf8');
  let profile;
  try { profile = { patch: JSON.parse(text), encode: data => JSON.stringify(data, null, 2), parse: JSON.parse }; }
  catch { profile = await yamlProfile(text, dshPackage); }
  if (!Array.isArray(profile.patch) || profile.patch.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('配置文件格式有误，请检查 cordis.patch.yml。');
  }
  const changes = [];
  const rows = upgradeTimeouts(profile.patch, changes);
  const presets = rows.flatMap(row => row.insert ?? [row]);
  const needsChild = plugins => Array.isArray(plugins) && plugins.some(row =>
    ((row.name === '@deepseek-ai/dsh-tool-subagent' || row.id === 'tool-subagent') && row.config?.provider === 'spawn')
    || needsChild(row.config));
  const installed = dshPackage && !presets.some(row => [childPreset, 'standard'].includes(row.config?.id))
    && presets.some(row => (row.config?.id === workerPreset || row.id === workerPreset + '-preset') && needsChild(row.config?.plugins))
    ? await standardWorkspacePatch(dshPackage, WORKSPACE_MARKER) : undefined;
  const updated = migrateCordisPatch(rows, installed);
  if (isDeepStrictEqual(profile.patch, updated)) return false;
  const output = profile.encode(updated, changes);
  if (!isDeepStrictEqual(profile.parse(output), updated)) throw new Error('无法保留原有配置，已取消更新。');
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, output, { flag: 'wx', mode: info.mode & 0o777, flush: true });
    if (readFileSync(path, 'utf8') !== text) throw new Error('本地配置已更改，请重试。');
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
  return true;
}

// Create a separate profile or migrate managed presets. Never recreate an existing home.
async function setupLocal(homeArg, dshPackageArg) {
  if (!homeArg || !dshPackageArg) throw new Error('Usage: setup-local.mjs <DSH_HOME> <installed dsh package directory>');
  const home = resolve(homeArg), dshPackage = resolve(dshPackageArg);
  if (!existsSync(join(dshPackage, 'lib/bin.js')) || !existsSync(join(dshPackage, 'node_modules'))) {
    throw new Error(`Invalid installed DSH package directory: ${dshPackage} (expected lib/bin.js and node_modules)`);
  }
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const profile = join(home, 'profiles/jarvis');
  if (existsSync(join(profile, 'cordis.patch.yml'))) {
    const updated = await migrateLocalTimeouts(home, dshPackage);
    console.log(JSON.stringify({ profile, updated }));
    return;
  }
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
  const sandbox = windows ? 'pwsh-sandbox' : 'bash-sandbox';
  const shellGroup = preset => ({
    id: 'shell',
    name: 'cordis:group',
    group: true,
    isolate: { shell: true },
    config: [
      { id: sandbox, name: '@deepseek-ai/dsh-' + sandbox, config: presetPlugin(preset, 'shell').config.find(row => row.id === sandbox).config },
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
        description: '系统自动选用，用于执行任务。命令默认在前台等待 60 秒，超时后转到后台继续运行。',
        order: 90,
        plugins: [
          { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a coding agent powered by the {{model}} model.' } },
          presetPlugin('dsh-superagent-worker', 'agent-instructions'),
          { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
          shellGroup(workerPreset),
          { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
          { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
          presetPlugin('dsh-superagent-worker', 'tool-jobs'),
          presetPlugin(workerPreset, 'skill-filesystem'),
          { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
          presetPlugin('dsh-superagent-worker', 'compaction'),
          {
            id: 'delegation',
            name: 'cordis:group',
            group: true,
            isolate: { workflowEngine: true },
            config: [
              { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' },
              { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true, agentPreset: childPreset } },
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
        description: '系统自动选用，用于分派任务。命令在前台最多等待 5 秒，超时后转到后台继续运行。',
        order: 91,
        plugins: [
          { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
          shellGroup('dsh-superagent-router'),
          { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { write: false, edit: false } },
          presetPlugin('dsh-superagent-router', 'tool-jobs'),
          presetPlugin(routerPreset, 'skill-filesystem'),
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
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify(migrateCordisPatch(patch), null, 2), { flag: 'wx' });
  const launch = { home, dshPackage, profile: 'jarvis', port: 4318 };
  if (Number(process.versions.node.split('.')[0]) >= 24) launch.nodePath = process.execPath;
  writeFileSync(join(home, 'launch.json'), JSON.stringify(launch, null, 2));
  console.log(JSON.stringify({ profile, port: 4318, workspace: join(home, 'workspace') }));
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  await setupLocal(...process.argv.slice(2));
}
