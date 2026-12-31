/** Parent account access ends at fetch; a child retains only an immutable commit and its Git objects. */
import { randomUUID } from 'node:crypto';
import { closeSync, constants, cpSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync,
  renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { agentVariables, credentialHelper, executable, runAsWorker, withoutDirectory, workerBin } from '../../lib/process-runtime.js';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const idPattern = /^[a-z][a-z0-9-]{0,47}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const validRepository = value => typeof value === 'string' && value.length <= 300 && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)
  && value.split('/').every(part => part !== '.' && part !== '..');
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && Object.keys(value).every(key => keys.includes(key));
const samePath = (first, second) => relative(first, second) === '';
const clone = value => structuredClone(value);

export class ParentRepositoryError extends Error {
  constructor(status, message) { super(message); this.name = 'ParentRepositoryError'; this.status = status; }
}

function selection(value) {
  return value === null || exactKeys(value, ['parentId', 'repository', 'commit']) && idPattern.test(value.parentId)
    && validRepository(value.repository) && typeof value.commit === 'string' && commitPattern.test(value.commit);
}

/** Read-only, fail-closed parsing is shared with the owning runtime's snapshot reader. */
export function readParentRepository(stateDir) {
  const file = join(stateDir, 'parent-repository.json');
  try {
    if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error('Invalid file');
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (!exactKeys(value, ['revision', 'selected']) || !Number.isSafeInteger(value.revision) || value.revision < 0 || !selection(value.selected)) throw new Error('Invalid record');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return { revision: 0, selected: null };
    throw new ParentRepositoryError(500, '已保存的上级仓库选择无效，原记录已保留');
  }
}

function physicalDirectory(directory) {
  return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true && samePath(realpathSync(directory), resolve(directory));
}

const snapshotRef = 'refs/parent-repository/snapshot';

// A missing loose ref may fall back to packed-refs. A malformed or linked one must not.
function readRef(file, limit = 1024) {
  const before = lstatSync(file, { throwIfNoEntry: false });
  if (!before) return undefined;
  if (!before.isFile() || !before.size || before.size > limit) return null;
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.ino !== before.ino || current.dev !== before.dev || current.size !== before.size) return null;
    const bytes = Buffer.alloc(before.size + 1);
    return readSync(fd, bytes) === before.size ? bytes.toString('utf8', 0, before.size).trim() : null;
  } finally { closeSync(fd); }
}

function headMatches(directory, commit) {
  if (!physicalDirectory(join(directory, 'refs'))) return false;
  const head = readRef(join(directory, 'HEAD'));
  if (head === commit) return true;
  if (head !== 'ref: ' + snapshotRef) return false;
  const parent = join(directory, 'refs', 'parent-repository');
  if (lstatSync(parent, { throwIfNoEntry: false })) {
    if (!physicalDirectory(parent)) return false;
    const loose = readRef(join(directory, snapshotRef));
    if (loose !== undefined) return loose === commit;
  }
  const packed = readRef(join(directory, 'packed-refs'), 1024 * 1024);
  const matches = packed?.split(/\r?\n/).filter(line => line.endsWith(' ' + snapshotRef));
  return matches?.length === 1 && matches[0] === commit + ' ' + snapshotRef;
}

function nonemptyFile(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size > 0;
}

function hasLooseObject(objects, commit) {
  const directory = join(objects, commit.slice(0, 2));
  return physicalDirectory(directory) && nonemptyFile(join(directory, commit.slice(2)));
}

function hasObjects(objects, commit) {
  if (!physicalDirectory(objects)) return false;
  if (hasLooseObject(objects, commit)) return true;
  const pack = join(objects, 'pack');
  return physicalDirectory(pack) && readdirSync(pack).some(name => name.endsWith('.pack') && nonemptyFile(join(pack, name))
    && nonemptyFile(join(pack, name.slice(0, -5) + '.idx')));
}

function snapshotPresent(directory, commit) {
  try {
    return physicalDirectory(directory) && headMatches(directory, commit) && hasObjects(join(directory, 'objects'), commit);
  } catch { return false; }
}

/** A cheap presence check only. Publication and reuse still require full Git verification. */
export function parentRepositoryCachePresent(stateDir, selected) {
  if (typeof selected?.commit !== 'string' || !commitPattern.test(selected.commit)) return false;
  try {
    const root = join(stateDir, 'parent-repositories');
    return physicalDirectory(stateDir) && physicalDirectory(root) && snapshotPresent(join(root, selected.commit), selected.commit);
  } catch { return false; }
}

function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!physicalDirectory(directory)) {
    throw new ParentRepositoryError(409, '仓库缓存目录不能通过链接指向其他位置');
  }
  return directory;
}

function atomicSelection(stateDir, value) {
  const file = join(stateDir, 'parent-repository.json'), temporary = `${file}.${randomUUID()}.tmp`;
  let descriptor;
  try {
    descriptor = openSync(temporary, 'wx', 0o600);
    writeFileSync(descriptor, JSON.stringify(value, null, 2) + '\n'); fsyncSync(descriptor);
    closeSync(descriptor); descriptor = undefined;
    renameSync(temporary, file);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function removeTemporary(stateDir, temporary) {
  const root = join(stateDir, 'parent-repositories');
  if (!samePath(dirname(temporary), root) || !/^\.fetch-[a-f0-9-]{36}$/.test(temporary.slice(root.length + 1))
    || !samePath(realpathSync(root), resolve(root))) throw new ParentRepositoryError(409, '仓库临时目录位置已改变');
  if (lstatSync(temporary).isSymbolicLink()) unlinkSync(temporary);
  else {
    if (!samePath(realpathSync(temporary), resolve(temporary))) throw new ParentRepositoryError(409, '仓库临时目录位置已改变');
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Git's global/system config, ambient credentials, tracing, repository selection and URL rewriting never enter the cache. */
export function parentRepositoryGitEnvironment(stateDir) {
  return { ...agentVariables(stateDir),
    ...Object.fromEntries(Object.keys(process.env).filter(name => /^GIT_/i.test(name)).map(name => [name, undefined])),
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_ENTERPRISE_TOKEN: undefined, GITHUB_ENTERPRISE_TOKEN: undefined, GH_DEBUG: undefined,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GCM_INTERACTIVE: 'never',
    PATH: withoutDirectory(process.env.PATH ?? '', workerBin(stateDir)) };
}

const DEFAULT_FETCH_TIMEOUT_MS = 600_000;

function hardenedNetworkFlags(helper) {
  return ['-c', 'core.longpaths=true', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
    '-c', 'http.followRedirects=false', '-c', 'http.extraHeader=', '-c', 'fetch.recurseSubmodules=false', '-c', 'submodule.recurse=false',
    '-c', 'credential.helper=', ...(helper ? ['-c', `credential.https://github.com.helper=${helper}`] : [])];
}

function withProxyConfig(argv, env, proxy) {
  if (proxy !== undefined) {
    // A proxy can contain credentials: keep its value out of argv, Git's cache config and caller-visible errors.
    argv.splice(1, 0, '--config-env=http.proxy=SUPERJARVIS_PARENT_REPOSITORY_PROXY');
    env.SUPERJARVIS_PARENT_REPOSITORY_PROXY = proxy;
  }
  return { argv, env };
}

function gitArguments(directory, command, helper, cwd) {
  const [longpathsFlag, longpathsValue, ...restFlags] = hardenedNetworkFlags(helper);
  return ['git', longpathsFlag, longpathsValue, '-c', `core.hooksPath=${join(directory, '.disabled-hooks')}`, ...restFlags,
    '--git-dir', relative(cwd, directory) || '.', ...command];
}

async function gitCommand(run, target, args, stateDir, signal, { helper, proxy } = {}) {
  const { argv, env } = withProxyConfig(gitArguments(target, args, helper, stateDir), parentRepositoryGitEnvironment(stateDir), proxy);
  return run({ argv, cwd: stateDir, env, signal });
}

function transportError(signal) {
  if (signal.aborted) return new ParentRepositoryError(503, signal.reason?.name === 'TimeoutError'
    ? '获取上级仓库超时，请检查网络或 Git 代理后重试，原选择保持不变'
    : '获取上级仓库已取消，原选择保持不变');
  return new ParentRepositoryError(502, '无法从 GitHub 获取上级仓库，请检查网络、Git 代理和上级账号权限后重试，原选择保持不变');
}

async function userGithubProxy(run, stateDir, url, signal) {
  try {
    signal.throwIfAborted();
    // Only the operator's URL-matched proxy is read. Ambient Git overrides, includes and repository config stay excluded.
    const output = await run({ argv: ['git', 'config', '--global', '--no-includes', '--get-urlmatch', 'http.proxy', url],
      cwd: stateDir, env: { ...parentRepositoryGitEnvironment(stateDir), GIT_CONFIG_GLOBAL: undefined }, signal });
    signal.throwIfAborted();
    return output.replace(/\r?\n$/, '');
  } catch (error) {
    if (signal.aborted) throw transportError(signal);
    if (error.exitCode === 1 || error.code === 1) return undefined;
    throw new ParentRepositoryError(503, '无法读取本机 Git 网络代理，请检查用户 Git 配置后重试，原选择保持不变');
  }
}

/** Resolving remote HEAD keeps proxy and CLI isolation identical to snapshot fetch. */
export async function resolveRemoteHeadCommit({ run, repository, cli, parentStateDir, signal }) {
  if (!validRepository(repository) || typeof cli !== 'string' || !cli.trim() || cli.includes('\0')) throw new ParentRepositoryError(400, '上级仓库连接不完整');
  const environment = parentRepositoryGitEnvironment(parentStateDir);
  let resolvedCli;
  try { resolvedCli = executable(cli, environment.PATH ?? '', workerBin(parentStateDir)); }
  catch { throw new ParentRepositoryError(503, '上级仓库账号暂不可用，请检查上级的 GitHub 连接'); }
  const url = `https://github.com/${repository}.git`, proxy = await userGithubProxy(run, parentStateDir, url, signal);
  let output;
  try {
    const { argv, env } = withProxyConfig(['git', ...hardenedNetworkFlags(credentialHelper(resolvedCli)), 'ls-remote', url, 'HEAD'], environment, proxy);
    output = await run({ argv, cwd: parentStateDir, env, signal });
  } catch { throw transportError(signal); }
  const commit = /^([a-f0-9]{40})\tHEAD$/m.exec(String(output ?? ''))?.[1];
  if (!commit || !commitPattern.test(commit)) throw new ParentRepositoryError(502, '仓库没有返回有效的固定版本');
  return commit;
}

/** No checkout, template, filter, submodule, remote configuration or persisted credential helper is created. */
export async function fetchGithubSnapshot({ run, repository, cli, parentStateDir, target, signal }) {
  if (!validRepository(repository) || typeof cli !== 'string' || !cli.trim() || cli.includes('\0')) throw new ParentRepositoryError(400, '上级仓库连接不完整');
  const environment = parentRepositoryGitEnvironment(parentStateDir);
  let resolvedCli;
  try { resolvedCli = executable(cli, environment.PATH ?? '', workerBin(parentStateDir)); }
  catch { throw new ParentRepositoryError(503, '上级仓库账号暂不可用，请检查上级的 GitHub 连接'); }
  const url = `https://github.com/${repository}.git`, proxy = await userGithubProxy(run, parentStateDir, url, signal);
  await run({ argv: ['git', '-c', 'core.longpaths=true', '-c', `core.hooksPath=${join(target, '.disabled-hooks')}`, 'init', '--bare', '--template=', target],
    cwd: parentStateDir, env: environment, signal });
  try {
    await gitCommand(run, target, ['fetch', '--no-tags', '--no-auto-maintenance', '--no-write-fetch-head', '--recurse-submodules=no', '--depth=1',
      url, '+HEAD:' + snapshotRef], parentStateDir, signal, { helper: credentialHelper(resolvedCli), proxy });
  } catch { throw transportError(signal); }
  await gitCommand(run, target, ['symbolic-ref', 'HEAD', snapshotRef], parentStateDir, signal);
  const commit = (await gitCommand(run, target, ['rev-parse', '--verify', snapshotRef + '^{commit}'], parentStateDir, signal)).trim();
  if (!commitPattern.test(commit)) throw new ParentRepositoryError(502, '仓库没有返回有效的固定版本');
  return commit;
}

function plainFiles(directory) {
  for (const name of readdirSync(directory)) {
    const file = join(directory, name), stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) throw new ParentRepositoryError(409, '仓库缓存包含不安全的文件链接');
    if (stat.isDirectory()) plainFiles(file);
  }
}

function assertManagedFiles(target) {
  plainFiles(target);
  for (const name of ['objects/info/alternates', 'objects/info/http-alternates', 'info/grafts', 'config.worktree', 'commondir']) {
    if (existsSync(join(target, name))) throw new ParentRepositoryError(409, '仓库缓存引用了外部配置或对象');
  }
  if (existsSync(join(target, 'hooks')) && readdirSync(join(target, 'hooks')).length
    || existsSync(join(target, '.disabled-hooks'))) throw new ParentRepositoryError(409, '仓库缓存不能包含执行钩子');
}

/** Verify reused caches as rigorously as a newly fetched snapshot, including object connectivity and credential absence. */
export async function verifyParentRepositorySnapshot({ run, target, commit, stateDir, signal }) {
  if (typeof commit !== 'string' || !commitPattern.test(commit) || !snapshotPresent(target, commit)) {
    throw new ParentRepositoryError(409, '仓库缓存不完整或与选定版本不一致');
  }
  assertManagedFiles(target);
  const config = await gitCommand(run, target, ['config', '--local', '--no-includes', '--null', '--list'], stateDir, signal);
  const allowed = { 'core.repositoryformatversion': /^[01]$/, 'core.filemode': /^(true|false)$/, 'core.bare': /^true$/,
    'core.logallrefupdates': /^false$/, 'core.symlinks': /^(true|false)$/, 'core.ignorecase': /^(true|false)$/,
    'core.precomposeunicode': /^(true|false)$/, 'extensions.objectformat': /^(sha1|sha256)$/ };
  const entries = config.split('\0').filter(Boolean).map(entry => { const index = entry.indexOf('\n'); return [entry.slice(0, index).toLowerCase(), entry.slice(index + 1)]; });
  if (!entries.some(([name, value]) => name === 'core.bare' && value === 'true')
    || entries.some(([name, value]) => !allowed[name]?.test(value))) throw new ParentRepositoryError(409, '仓库缓存包含非托管配置');
  const actual = (await gitCommand(run, target, ['rev-parse', '--verify', `${commit}^{commit}`], stateDir, signal)).trim();
  if (actual !== commit || (await gitCommand(run, target, ['rev-parse', '--is-bare-repository'], stateDir, signal)).trim() !== 'true') {
    throw new ParentRepositoryError(409, '仓库缓存与选定版本不一致');
  }
  await gitCommand(run, target, ['fsck', '--full', '--strict', '--no-reflogs', '--no-dangling', commit], stateDir, signal);
}

// Damaged snapshots can be replaced. Links and wrong file types are never repair candidates.
function incompleteSnapshot(target, commit) {
  if (!physicalDirectory(target)) throw new ParentRepositoryError(409, '仓库固定版本的缓存路径无效');
  const head = lstatSync(join(target, 'HEAD'), { throwIfNoEntry: false });
  const objects = lstatSync(join(target, 'objects'), { throwIfNoEntry: false });
  if (head && !head.isFile() || objects && !objects.isDirectory()) throw new ParentRepositoryError(409, '仓库固定版本的缓存路径无效');
  if (head && objects && snapshotPresent(target, commit)) return false;
  assertManagedFiles(target);
  return true;
}

// Keep damaged contents for inspection, never merge them into the new bare repository.
function publishSnapshot(temporary, target, incomplete) {
  let backup;
  if (incomplete) {
    if (readdirSync(target).length) {
      backup = join(dirname(target), `.incomplete-${randomUUID()}`);
      renameSync(target, backup);
    } else rmdirSync(target);
  }
  try { renameSync(temporary, target); }
  catch (error) {
    if (lstatSync(target, { throwIfNoEntry: false })) return false;
    if (backup) renameSync(backup, target);
    throw error;
  }
  return true;
}

function inputOf(input) {
  if (!exactKeys(input, ['revision', 'parentId', 'repository']) || !Number.isSafeInteger(input.revision) || input.revision < 0
    || input.revision === Number.MAX_SAFE_INTEGER || !(input.parentId === null && input.repository === null
      || typeof input.parentId === 'string' && idPattern.test(input.parentId) && validRepository(input.repository))) {
    throw new ParentRepositoryError(400, '上级仓库选择格式无效');
  }
  return input;
}

export class ParentRepositories {
  constructor(control, { subprocess, run = input => runAsWorker(subprocess, input.argv, input.cwd, input.signal, input.env),
    fetch = fetchGithubSnapshot, fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {}) {
    this.control = control; this.run = run; this.fetch = fetch; this.fetchTimeoutMs = fetchTimeoutMs;
    this.pending = new Map(); this.observed = new Map(); this.lifetime = new AbortController();
  }
  siblingSnapshotCandidates(id, parentId, repository) {
    const candidates = [];
    for (const node of this.control.nodes ?? []) {
      if (node.id === id || node.parent !== parentId || node.kind === 'worker') continue;
      try {
        const siblingStateDir = this.control.stateDirectory(node.id);
        const { selected } = readParentRepository(siblingStateDir);
        if (selected?.parentId !== parentId || selected.repository !== repository || !parentRepositoryCachePresent(siblingStateDir, selected)) continue;
        candidates.push({ commit: selected.commit, cachePath: join(siblingStateDir, 'parent-repositories', selected.commit) });
      } catch { /* Ignore unreadable or invalid sibling caches and fall back to network fetch. */ }
    }
    return candidates;
  }
  graph(id) {
    const node = this.control.nodes?.find(value => value.id === id);
    if (!node) throw new ParentRepositoryError(404, '请先保存当前组织');
    return { revision: this.control.revision, id, parent: this.control.nodes.find(value => value.id === node.parent) ?? null,
      stateDir: this.control.stateDirectory(id) };
  }
  assertGraph(graph) {
    if (this.lifetime.signal.aborted || this.control.closing) throw new ParentRepositoryError(503, '组织管理服务正在关闭');
    const current = this.graph(graph.id);
    if (this.control.saving || current.revision !== graph.revision || current.parent?.id !== graph.parent?.id) {
      throw new ParentRepositoryError(409, '组织关系已变化，请重新读取上级仓库');
    }
  }
  async source(graph) {
    if (!graph.parent) return null;
    let response;
    try { response = await this.control.manager.management(graph.parent.id, { method: 'GET', path: 'settings' }, { signal: this.lifetime.signal }); }
    catch { throw new ParentRepositoryError(503, '暂时无法读取上级的 GitHub 连接'); }
    const sources = response?.body?.sources, matches = Array.isArray(sources) ? sources.filter(source => source.id === 'github' && source.kind === 'github') : [];
    const block = matches.length === 1 ? matches[0] : undefined;
    if (response?.status !== 200 || !block || !Number.isSafeInteger(block.revision) || block.revision < 0
      || !object(block.value?.config) || typeof block.value.enabled !== 'boolean') throw new ParentRepositoryError(503, '暂时无法读取上级的 GitHub 连接');
    const { repository = '', cli = '' } = block.value.config;
    if (typeof repository !== 'string' || repository && !validRepository(repository) || typeof cli !== 'string' || cli.length > 4000 || cli.includes('\0')) {
      throw new ParentRepositoryError(503, '上级的 GitHub 连接配置无效');
    }
    const enabled = block.value.enabled === true;
    const source = { revision: block.revision, enabled, repository: enabled && repository ? repository : null, cli: enabled ? cli : '' };
    this.observed.set(graph.parent.id, { repository: source.repository, unavailable: false });
    return source;
  }
  response(graph, source, record, unavailable = false) {
    const parent = graph.parent ? { id: graph.parent.id, name: graph.parent.name, repository: source?.repository ?? null,
      ...unavailable ? { unavailable: true } : {} } : null;
    return { revision: record.revision, parent, selected: clone(record.selected) };
  }
  async get(id) {
    const graph = this.graph(id), record = readParentRepository(graph.stateDir);
    let source, unavailable = false;
    try { source = await this.source(graph); }
    catch (error) {
      if (!(error instanceof ParentRepositoryError) || error.status !== 503) throw error;
      unavailable = true;
      source = { repository: this.observed.get(graph.parent?.id)?.repository ??
        (record.selected && record.selected.parentId === graph.parent?.id ? record.selected.repository : null) };
      if (graph.parent) this.observed.set(graph.parent.id, { repository: source.repository, unavailable: true });
    }
    this.assertGraph(graph);
    const current = readParentRepository(graph.stateDir);
    const result = this.response(graph, source, current, unavailable);
    if (current.selected && !parentRepositoryCachePresent(graph.stateDir, current.selected)) result.cacheMissing = true;
    return result;
  }
  put(id, raw) {
    const input = inputOf(raw);
    // Revocation is a local CAS even while an earlier fetch is waiting for its parent.
    if (input.parentId === null) return this.save(id, input);
    return this.#exclusive(id, () => this.save(id, input));
  }
  #exclusive(id, operation) {
    if (this.pending.has(id)) throw new ParentRepositoryError(409, '当前部门正在获取上级仓库，请稍后重试');
    const pending = Promise.resolve().then(operation).finally(() => this.pending.delete(id));
    this.pending.set(id, pending);
    return pending;
  }
  async ensureCache(id, { refreshToHead = true } = {}) {
    return this.#repair(id, refreshToHead);
  }
  async #repair(id, refreshToHead, heads) {
    const graph = this.graph(id), before = readParentRepository(graph.stateDir);
    this.assertGraph(graph);
    if (!before.selected) return { repaired: false, reason: 'unselected' };
    if (parentRepositoryCachePresent(graph.stateDir, before.selected)) return { repaired: false, reason: 'present' };
    const { parentId, repository, commit } = before.selected;
    if (graph.parent?.id !== parentId) throw new ParentRepositoryError(409, '直属上级已变化，请重新选择仓库');
    const input = inputOf({ revision: before.revision, parentId, repository });
    return this.#exclusive(id, async () => {
      const result = await this.#acquire(graph, input, { pinned: commit, refreshToHead, heads });
      return { repaired: true, commit: result.selected.commit };
    });
  }
  async repairMissingCaches() {
    const summary = { repaired: [], failed: [], skipped: [] };
    // A fetched HEAD is reusable only within this pass and the same parent connection revision.
    const heads = new Map();
    for (const { id, kind } of this.control.nodes ?? []) {
      if (this.control.closing || this.lifetime.signal.aborted) break;
      if (id === 'root' || kind === 'root' || kind === 'worker') continue;
      try {
        const result = await this.#repair(id, true, heads);
        if (result.repaired) summary.repaired.push({ id, commit: result.commit });
        else summary.skipped.push({ id, reason: result.reason });
      } catch (error) {
        summary.failed.push({ id, reason: error instanceof ParentRepositoryError ? error.message : '无法恢复上级仓库，请检查连接后重试' });
      }
    }
    return summary;
  }
  async save(id, input) {
    const graph = this.graph(id), before = readParentRepository(graph.stateDir);
    this.assertGraph(graph);
    if (before.revision !== input.revision) throw new ParentRepositoryError(409, '仓库选择已变化，请重新读取');
    if (input.parentId === null) {
      const known = this.observed.get(graph.parent?.id), record = { revision: input.revision + 1, selected: null };
      atomicSelection(graph.stateDir, record);
      const repository = known?.repository ?? (before.selected && before.selected.parentId === graph.parent?.id ? before.selected.repository : null);
      return this.response(graph, { repository }, record, !known || known.unavailable);
    }
    return this.#acquire(graph, input);
  }
  async #acquire(graph, input, { pinned, refreshToHead, heads } = {}) {
    const assertCurrent = () => {
      this.assertGraph(graph);
      if (readParentRepository(graph.stateDir).revision !== input.revision) {
        throw new ParentRepositoryError(409, '仓库选择已变化，请重新读取');
      }
    };
    assertCurrent();
    const source = await this.source(graph);
    assertCurrent();
    if (graph.parent?.id !== input.parentId || !source?.enabled || source.repository !== input.repository) {
      throw new ParentRepositoryError(409, '只能选择当前直属上级已开启并配置的仓库');
    }
    if (!source.cli.trim()) throw new ParentRepositoryError(409, '上级仓库尚未连接 GitHub 账号');
    let temporary;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.fetchTimeoutMs)]);
    try {
      const root = privateDirectory(join(graph.stateDir, 'parent-repositories'));
      temporary = privateDirectory(join(root, `.fetch-${randomUUID()}`));
      const parentStateDir = this.control.stateDirectory(graph.parent.id);
      const candidates = pinned || this.fetch === fetchGithubSnapshot
        ? this.siblingSnapshotCandidates(graph.id, graph.parent.id, source.repository) : [];
      const connection = JSON.stringify([graph.parent.id, source.repository, source.revision]);
      const head = !pinned && candidates.length
        ? await resolveRemoteHeadCommit({ run: this.run, repository: source.repository, cli: source.cli, parentStateDir, signal })
        : heads?.get(connection);
      let commit;
      for (const expected of new Set([pinned, head])) {
        if (!expected || commit) continue;
        for (const candidate of candidates) {
          if (candidate.commit !== expected) continue;
          try {
            cpSync(candidate.cachePath, temporary, { recursive: true, verbatimSymlinks: true });
            await verifyParentRepositorySnapshot({ run: this.run, target: temporary, commit: expected, stateDir: graph.stateDir, signal });
            commit = expected;
            break;
          } catch {
            if (signal.aborted) throw transportError(signal);
            removeTemporary(graph.stateDir, temporary);
            temporary = privateDirectory(join(root, `.fetch-${randomUUID()}`));
          }
        }
      }
      const fetched = !commit;
      if (fetched) {
        assertCurrent();
        commit = await this.fetch({ run: this.run, repository: source.repository, cli: source.cli, parentStateDir, target: temporary, signal });
        await verifyParentRepositorySnapshot({ run: this.run, target: temporary, commit, stateDir: graph.stateDir, signal });
      }
      if (pinned && commit !== pinned && refreshToHead !== true) {
        throw new ParentRepositoryError(409, '上级仓库版本已变化，原选择保持不变');
      }
      const target = join(root, commit), selected = { parentId: graph.parent.id, repository: source.repository, commit };
      for (let attempt = 0; attempt < 3; attempt++) {
        const existing = lstatSync(target, { throwIfNoEntry: false, bigint: true });
        const incomplete = existing && incompleteSnapshot(target, commit);
        if (existing && !incomplete) await verifyParentRepositorySnapshot({ run: this.run, target, commit, stateDir: graph.stateDir, signal });
        const current = await this.source(graph);
        assertCurrent(); signal.throwIfAborted();
        if (current?.revision !== source.revision || current?.enabled !== source.enabled || current?.repository !== source.repository || current?.cli !== source.cli) {
          throw new ParentRepositoryError(409, '上级连接或仓库选择已变化，请重新读取');
        }
        // No await crosses the final graph/CAS check, cache publication and atomic choice commit.
        if (!snapshotPresent(temporary, commit)) throw new ParentRepositoryError(409, '仓库临时目录或内容已改变');
        const latest = lstatSync(target, { throwIfNoEntry: false, bigint: true });
        if (existing?.ino !== latest?.ino || existing?.dev !== latest?.dev || existing?.ctimeNs !== latest?.ctimeNs) continue;
        // Rewriting HEAD or a nested ref in place does not change the directory timestamp.
        // Keep the verified download until we know the target can still be reused or replaced.
        if (existing && incompleteSnapshot(target, commit) !== incomplete) continue;
        if (existing && !incomplete) removeTemporary(graph.stateDir, temporary);
        else if (!publishSnapshot(temporary, target, incomplete)) continue;
        temporary = undefined;
        const record = { revision: input.revision + 1, selected };
        atomicSelection(graph.stateDir, record);
        if (fetched) heads?.set(connection, commit);
        return this.response(graph, source, record);
      }
      throw new ParentRepositoryError(409, '仓库缓存正在变化，请重新读取后重试');
    } catch (error) {
      if (error instanceof ParentRepositoryError) throw error;
      if (signal.aborted) throw transportError(signal);
      throw new ParentRepositoryError(502, '仓库获取或保存未完成，原选择保持不变，请重新读取后重试');
    } finally {
      if (temporary && existsSync(temporary)) removeTemporary(graph.stateDir, temporary);
    }
  }
  async close() {
    this.lifetime.abort();
    await Promise.allSettled([...this.pending.values()]);
  }
}
