// Host only. Profiles name the secret store. No token is written to argv,
// SQLite or any child environment, and subprocess failures never escape raw.
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

const hidden = '[已隐藏]';
const managedId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validLogin = /^[a-z0-9][a-z0-9-]{0,99}$/i;
const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const powershell = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

class CredentialError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function unavailable() {
  return new CredentialError('CREDENTIAL_UNAVAILABLE', '无法读取 GitHub 登录信息，请检查账号和登录方式后重试。');
}

function mismatch() {
  return new CredentialError('ACCOUNT_MISMATCH', '无法确认当前登录的是指定的 GitHub 账号，操作已停止。请检查登录账号。');
}

export function redactCredentialSecrets(text, extraSecrets = []) {
  let output = String(text ?? '');
  const secrets = new Set();
  for (const value of [extraSecrets].flat()) {
    if (typeof value !== 'string' || !value) continue;
    secrets.add(value);
    secrets.add(JSON.stringify(value).slice(1, -1));
    secrets.add(encodeURIComponent(value.toWellFormed()));
    secrets.add(Buffer.from(value).toString('base64'));
    secrets.add(Buffer.from('x-access-token:' + value).toString('base64'));
  }
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) output = output.replaceAll(secret, hidden);
  return output
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1' + hidden + '@')
    .replace(/((?:authorization|proxy-authorization)["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s"',;]+/gi, '$1' + hidden)
    .replace(/([?&](?:access_token|token|client_secret)=)[^&\s"']+/gi, '$1' + hidden)
    .replace(/(\b(?:(?:gh|github)_\w*token\w*|access_token|token|client_secret)["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, '$1' + hidden)
    .replace(/(\b(?:bearer|basic)\s+)[A-Za-z0-9+/_.=-]+/gi, '$1' + hidden)
    .replace(/(?:github_pat_|gh[pousr]_)[\w-]+/gi, hidden);
}

// Only local keyring reads use a child process. In particular no GH_*TOKEN*
// or GITHUB_*TOKEN* setting (including enterprise variants) is inherited.
function hostEnv(host) {
  const env = { __proto__: null, GH_HOST: host, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GH_PAGER: '', GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'HOME', 'USERPROFILE', 'APPDATA',
    'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'TMPDIR', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function execute(program, args, env, options, { input, verbatim = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, {
      env, encoding: 'utf8', shell: false, windowsHide: true, windowsVerbatimArguments: verbatim,
      signal: options.signal, timeout: options.timeoutMs ?? 60_000, maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      // execFile's error.message includes argv and stderr. Never propagate it.
      if (error && (!Number.isInteger(error.code) || error.killed || error.signal)) return reject(unavailable());
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function managedDirectory(path) {
  return managedId.test(basename(path)) && basename(dirname(path)).toLowerCase() === 'github-connections';
}

function readCliToken(profile, host, options, user) {
  const args = ['auth', 'token', '--hostname', host];
  if (user) args.push('--user', user);
  const file = profile.cliPath || 'gh';
  const env = hostEnv(host);
  if (typeof file !== 'string' || file.includes('\0')) throw unavailable();
  if (process.platform === 'win32') {
    if (/\.ps1$/i.test(file)) {
      if (!isAbsolute(file)) throw unavailable();
      // Managed wrappers would launch another gh with a token in its
      // environment. Read their sealed credential directly instead.
      if (managedDirectory(dirname(file))) throw unavailable();
      return execute(powershell,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], env, options);
    }
    if (/\.(cmd|bat)$/i.test(file)) {
      const parts = [file, ...args];
      // cmd parses a second time, even with shell:false. Never interpolate
      // expansion characters or allow quoted arguments to break their bounds.
      if (!isAbsolute(file) || parts.some(s => /["%!\r\n\0^|<>]/.test(s))) throw unavailable();
      const line = '"' + parts.map(value => '"' + value + '"').join(' ') + '"';
      return execute(join(system32, 'cmd.exe'), ['/d', '/v:off', '/s', '/c', line], env, options, { verbatim: true });
    }
  }
  return execute(file, args, env, options);
}

function validToken(value) {
  const token = typeof value === 'string' && value.trim();
  if (!token || !/^[\x21-\x7e]{1,4096}$/.test(token)) throw unavailable();
  return token;
}

function checkedOutput(response) {
  if (response.code !== 0) throw unavailable();
  return validToken(response.stdout);
}

async function keychainToken(profile, host, options) {
  if (process.platform !== 'darwin') throw unavailable();
  let ref = profile.credentialRef;
  if (typeof ref === 'string' && ref.trim().startsWith('{')) ref = JSON.parse(ref);
  if (typeof ref === 'string' && ref.includes(':')) {
    const split = ref.indexOf(':');
    ref = { service: ref.slice(0, split), account: ref.slice(split + 1) };
  } else if (!ref || typeof ref === 'string') {
    ref = { service: 'superjarvis.github.token', account: ref || profile.accountLogin };
  }
  const { service, account } = ref;
  if ([service, account].some(value => typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value)))
    throw unavailable();
  return checkedOutput(await execute('/usr/bin/security',
    ['find-generic-password', '-s', service, '-a', account, '-w'], hostEnv(host), options));
}

// Fixed program. Both ciphertext and entropy arrive through stdin, never as
// PowerShell source. The managed v1 layout uses extra entropy, other DPAPI
// files and base64 blobs use CurrentUser with null entropy.
const unprotect = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName System.Security',
  '$clear = $null',
  'try {',
  '$data = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$sealed = [Convert]::FromBase64String($data.blob)',
  '$extra = $null',
  'if ($data.entropy) { $extra = [Text.Encoding]::UTF8.GetBytes($data.entropy) }',
  '$clear = [System.Security.Cryptography.ProtectedData]::Unprotect($sealed, $extra, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::OpenStandardOutput().Write($clear, 0, $clear.Length)',
  '} catch { exit 1 }',
  'finally { if ($null -ne $clear) { [Array]::Clear($clear, 0, $clear.Length) } }',
].join('\n');

async function dpapiToken(profile, host, options) {
  if (process.platform !== 'win32') throw unavailable();
  if (profile.credentialRef == null &&
      (!profile.cliPath || !managedDirectory(dirname(profile.cliPath)) || basename(profile.cliPath).toLowerCase() !== 'gh.ps1'))
    throw unavailable();
  const ref = profile.credentialRef ?? profile.cliPath;
  if (typeof ref !== 'string' || !ref || ref.length > 128 * 1024) throw unavailable();
  const base64 = /^[A-Za-z0-9+/]+={0,2}$/;
  let blob, entropy = null;
  if (base64.test(ref) && !isAbsolute(ref)) {
    blob = ref;
  } else {
    if (!isAbsolute(ref)) throw unavailable();
    let path = await realpath(ref);
    if (managedDirectory(path)) path = join(path, 'credential.dpapi');
    if (managedDirectory(dirname(path))) {
      const directory = dirname(path), id = basename(directory);
      if (host !== 'github.com' || !/^(?:credential\.dpapi|gh\.ps1)$/i.test(basename(path))) throw unavailable();
      const metadata = JSON.parse(await readFile(join(directory, 'connection.json'), 'utf8'));
      if (metadata.version !== 1 || metadata.id !== id) throw unavailable();
      // The v1 wrapper header identifies the product namespace used when
      // sealing the connection. Read only data, never evaluate the script.
      const wrapper = await readFile(join(directory, 'gh.ps1'), 'utf8');
      const marker = /^# ([a-z0-9-]+) immutable GitHub credential wrapper v1\r?\n/.exec(wrapper);
      if (!marker) throw unavailable();
      path = join(directory, 'credential.dpapi');
      const stateDir = await realpath(dirname(dirname(directory)));
      entropy = marker[1] + '/github/v1/' + stateDir.toLowerCase() + '/' + id;
    }
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size === 0 || stat.size > 128 * 1024) throw unavailable();
    const sealed = await readFile(path);
    const encoded = sealed.toString('utf8').trim();
    blob = !entropy && base64.test(encoded) ? encoded : sealed.toString('base64');
  }
  return checkedOutput(await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', unprotect],
    hostEnv(host), options, { input: JSON.stringify({ blob, entropy }) }));
}

async function resolve(profile, options) {
  const authKind = profile.authKind ?? profile.kind;
  const host = (profile.host ?? options.host ?? 'github.com').toLowerCase();
  if (!['gh-cli', 'keychain-token', 'dpapi-token'].includes(authKind) ||
      profile.kind != null && profile.kind !== authKind ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes('..') ||
      options.host != null && options.host.toLowerCase() !== host ||
      profile.accountLogin != null && (typeof profile.accountLogin !== 'string' || !validLogin.test(profile.accountLogin)))
    throw unavailable();
  options.signal?.throwIfAborted();
  let token, needsCheck = !!options.onVerifiedAccount || !profile.accountLogin;
  if (authKind === 'gh-cli') {
    const file = profile.cliPath;
    if (file && managedDirectory(dirname(file)) && basename(file).toLowerCase() === 'gh.ps1') {
      token = await dpapiToken({ ...profile, credentialRef: file }, host, options);
      needsCheck = true;
    } else {
      let reply = await readCliToken(profile, host, options, profile.accountLogin);
      if (reply.code && profile.accountLogin &&
          /(?:unknown|unrecognized|unsupported) (?:flag|option):?\s*['"]?--user(?:\s|['"]|$)/i.test(reply.stderr)) {
        reply = await readCliToken(profile, host, options);
        needsCheck = true;
      }
      token = checkedOutput(reply);
    }
  } else if (options.secretResolver) {
    const value = await options.secretResolver({ ...profile }, { authKind, host, signal: options.signal });
    if (value?.accountLogin != null && profile.accountLogin &&
        value.accountLogin.toLowerCase() !== profile.accountLogin.toLowerCase() ||
        value?.host != null && value.host.toLowerCase() !== host) throw mismatch();
    token = validToken(value?.token ?? value);
  } else {
    token = await (authKind === 'keychain-token' ? keychainToken : dpapiToken)(profile, host, options);
  }
  options.signal?.throwIfAborted();
  const credential = { token, accountLogin: profile.accountLogin, authKind, host };
  if (needsCheck) {
    let user;
    if (options.ghHandler) {
      const result = await invokeHandler(profile, ['api', 'user', '--hostname', host, '--method', 'GET'], credential, options);
      if (result.code) throw mismatch();
      user = result.login ? result : JSON.parse(result.stdout);
    } else {
      user = await new GithubApi(credential, options).get('user');
    }
    if (typeof user?.login !== 'string' || !validLogin.test(user.login) ||
        profile.accountLogin && user.login.toLowerCase() !== profile.accountLogin.toLowerCase()) throw mismatch();
    credential.accountLogin ??= user.login;
    options.onVerifiedAccount?.(user);
  }
  return credential;
}

/** Host transport only. Never serialize the result into a lease, event or log. */
export async function resolveCredentialToken(profile, options = {}) {
  try { return await resolve({ ...profile }, options); }
  catch (error) { throw error instanceof CredentialError ? error : unavailable(); }
}

function invalidCommand() {
  return new CredentialError('INVALID_GH_COMMAND', '请检查 GitHub 命令、仓库名称和参数。');
}

function apiError(status) {
  const message = status ? 'GitHub 请求失败（HTTP ' + status + '），请检查仓库和账号权限。'
    : '未能确认 GitHub 的响应，请先核对操作结果。';
  return Object.assign(new CredentialError('GITHUB_API_ERROR', message), { status });
}

function endpoint(baseUrl) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw unavailable();
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base;
}

const jsonType = 'application/vnd.github+json';
const encode = encodeURIComponent;

// One command, one fixed origin and token. Link headers and redirects must
// never carry Authorization to another origin or outside the GHES API.
class GithubApi {
  constructor({ host, token }, options) {
    this.host = host;
    this.base = endpoint(options.apiBaseUrl ?? (host === 'github.com'
      ? 'https://api.github.com' : 'https://' + host + '/api/v3'));
    this.graphql = new URL(this.base.href.replace(/\/api\/v3\/$/, '/api/') + 'graphql');
    this.token = token;
    this.options = options;
    this.remaining = options.maxBuffer ?? 16 * 1024 * 1024;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
    this.signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  }

  url(path) {
    if (path === 'graphql' || path === '/graphql') return this.graphql;
    if (typeof path !== 'string' || !path || /^(?:[a-z][\w+.-]*:|\/\/)|[\\#\x00-\x1f]/i.test(path) ||
        /(?:^|\/)\.{1,2}(?:\/|$)/.test(path.split('?')[0])) throw invalidCommand();
    const url = new URL(path.replace(/^\//, ''), this.base);
    if (url.origin !== this.base.origin || !url.pathname.startsWith(this.base.pathname)) throw invalidCommand();
    return url;
  }

  async request(path, { method = 'GET', body, accept = jsonType, raw = false, manual = false } = {}) {
    const url = this.url(path);
    const headers = { Authorization: 'Bearer ' + this.token, Accept: accept, 'User-Agent': 'SuperJarvis' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    this.signal.throwIfAborted();
    this.beforeExecute?.();
    const response = await (this.options.fetch ?? globalThis.fetch)(url.href, {
      method, headers, body: JSON.stringify(body), signal: this.signal, redirect: manual ? 'manual' : 'error',
    });
    if (manual && response.status === 302) return { headers: response.headers, status: response.status };
    if (!response.ok) {
      await response.body?.cancel?.();
      throw apiError(response.status);
    }
    const text = await this.read(response);
    const data = raw ? text : text ? JSON.parse(text) : null;
    return { data, headers: response.headers, status: response.status };
  }

  async read(response) {
    const chunks = [];
    if (response.body?.[Symbol.asyncIterator]) {
      for await (const chunk of response.body) {
        if ((this.remaining -= chunk.byteLength) < 0) throw apiError();
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    const text = response.text ? await response.text() : JSON.stringify(await response.json());
    if ((this.remaining -= Buffer.byteLength(text)) < 0) throw apiError();
    return text;
  }

  async get(path) { return (await this.request(path)).data; }
  async write(method, path, body) { return (await this.request(path, { method, body })).data; }
  async query(query, variables) {
    const result = await this.write('POST', 'graphql', { query, variables });
    if (result?.errors?.length || !result?.data) throw apiError();
    return result.data;
  }

  async *pages(path, options, paginate = true) {
    const first = this.url(path), seen = new Set();
    while (true) {
      if (seen.has(path)) throw apiError();
      seen.add(path);
      const page = await this.request(path, options);
      yield page;
      const link = paginate && page.headers?.get('link')?.match(/<([^>]+)>\s*;\s*rel="?next"?/i)?.[1];
      if (!link) return;
      const next = new URL(link, first);
      if (next.origin !== first.origin || next.pathname !== first.pathname || next.username || next.password || next.hash)
        throw apiError();
      path = first.pathname.slice(this.base.pathname.length) + next.search;
    }
  }

  async list(path, field, limit = Infinity) {
    const rows = [];
    for await (const { data } of this.pages(path)) {
      const page = field ? data?.[field] : data;
      if (!Array.isArray(page)) throw apiError();
      rows.push(...page);
      if (rows.length >= limit) break;
    }
    return rows.slice(0, limit);
  }
}

const aliases = {
  R: 'repo', q: 'jq', X: 'method', f: 'raw-field', F: 'field', L: 'limit', H: 'head', B: 'base', b: 'body',
  t: 'title', l: 'label', a: 'assignee', r: 'reviewer', d: 'draft', m: 'milestone', s: 'state',
  A: 'author', S: 'search', c: 'comments', i: 'include', n: 'notes', p: 'prerelease', v: 'verbose',
};
const commandAliases = {
  'pr checks': { i: 'interval' }, 'pr merge': { m: 'merge', r: 'rebase', s: 'squash', t: 'subject' },
  'run view': { a: 'attempt', j: 'job' }, 'run list': { a: 'all', b: 'branch', c: 'commit', e: 'event',
    s: 'status', u: 'user', w: 'workflow' },
};
const switches = new Set(('paginate slurp include silent draft comments name-only patch required watch fail-fast ' +
  'squash merge rebase undo prerelease generate-notes verify-tag exclude-drafts exclude-pre-releases ' +
  'all log log-failed exit-status verbose').split(' '));

function parseCommand(args, profile, options, host) {
  const words = [], flags = new Map();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) { words.push(arg); continue; }
    const match = /^--?([\w-]+)(?:=([\s\S]*))?$/.exec(arg);
    if (!match) throw invalidCommand();
    const name = match[1], cmd = words.slice(0, 2).join(' ');
    const flag = name.length > 1 ? name : commandAliases[cmd]?.[name] ?? aliases[name];
    if (!flag) throw invalidCommand();
    const value = match[2] ?? (switches.has(flag) ? true : args[++i]);
    if (value === undefined) throw invalidCommand();
    if (!flags.has(flag)) flags.set(flag, []);
    flags.get(flag).push(value);
  }
  const cmd = words.splice(0, words[0] === 'api' ? 1 : 2).join(' ');
  const all = name => flags.get(name) ?? [];
  const flag = name => all(name).at(-1);
  if (words.length > 1 || all('hostname').some(value => value.toLowerCase() !== host)) throw invalidCommand();
  const repo = flag('repo') ?? (cmd === 'repo view' ? words[0] : undefined) ??
    options.repoSlug ?? options.repo?.slug ?? options.repo ?? profile.repoSlug ?? profile.slug;
  const limit = Number(flag('limit') ?? 30);
  if (!Number.isSafeInteger(limit) || limit < 1) throw invalidCommand();
  if (cmd !== 'api' && cmd !== 'auth status' &&
      (typeof repo !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo))) throw invalidCommand();
  return { cmd, repo, root: 'repos/' + repo, target: words[0], flag, all, limit };
}

function output(value, code = 0) {
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  return { code, stdout: str && !str.endsWith('\n') ? str + '\n' : str ?? '', stderr: '' };
}

// Only the broker's simple JSON field/index selectors are accepted. Never
// execute an expression, shell command or external formatter with host data.
function select(value, expression) {
  if (!expression || expression === '.') return [value];
  if (!/^\.(?:[\w]+|\[\d*\])(?:\.\w+|\[\d*\])*$/.test(expression)) throw invalidCommand();
  let values = [value];
  for (const match of expression.matchAll(/(\w+)|\[(\d*)\]/g)) {
    const key = match[1] ?? match[2];
    values = values.flatMap(item => key === '' ? Array.isArray(item) ? item : [] :
      [item != null && Object.hasOwn(item, key) ? item[key] : null]);
  }
  return values;
}

function formatted(value, { flag }, render, code = 0) {
  if (!flag('json') && !flag('jq')) return output(render(value), code);
  if (flag('json')) {
    const project = row => Object.fromEntries(flag('json').split(',').map(field => {
      if (!Object.hasOwn(row, field)) throw invalidCommand();
      return [field, row[field]];
    }));
    value = Array.isArray(value) ? value.map(project) : project(value);
  }
  return output(select(value, flag('jq')).map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('\n'), code);
}

function withQuery(path, params) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value != null) query.set(key, String(value));
  }
  return path + (path.includes('?') ? '&' : '?') + query;
}

async function rawApi(api, { target, flag, all }, user) {
  if (!target) throw invalidCommand();
  const fields = Object.create(null);
  for (const name of ['raw-field', 'field']) {
    for (const item of all(name)) {
      const i = item.indexOf('=');
      if (i <= 0) throw invalidCommand();
      const value = item.slice(i + 1);
      fields[item.slice(0, i)] = name === 'field' && /^(?:true|false|null|-?\d+)$/.test(value) ? JSON.parse(value) : value;
    }
  }
  const hasFields = !!Object.keys(fields).length;
  const method = (flag('method') ?? (hasFields ? 'POST' : 'GET')).toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || flag('paginate') && method !== 'GET')
    throw invalidCommand();
  const path = method === 'GET' && hasFields ? withQuery(target, fields) : target;
  const body = method === 'GET' || !hasFields ? undefined : fields;
  const cached = method === 'GET' && /^\/?user$/.test(path) && !flag('include') && user;
  const pages = cached ? [{ data: user }] : api.pages(path, { method, body }, flag('paginate') === true);
  const results = [], headers = [];
  for await (const { data, headers: h, status } of pages) {
    if (flag('include')) headers.push('HTTP ' + status + '\n' + [...h].map(([k, v]) => k + ': ' + v).join('\n') + '\n');
    results.push(...select(data, flag('jq')));
  }
  if (flag('silent')) return output(headers.join('\n'));
  const text = flag('slurp') ? JSON.stringify(results) : results.map(item =>
    flag('jq') && typeof item === 'string' ? item : JSON.stringify(item)).join('\n');
  return output([...headers, text].join('\n'));
}

function pullFields(row) {
  return { ...row, id: row.node_id, url: row.html_url, author: row.user, createdAt: row.created_at,
    updatedAt: row.updated_at, closedAt: row.closed_at, mergedAt: row.merged_at, isDraft: !!row.draft,
    state: row.merged_at ? 'MERGED' : row.state?.toUpperCase(), isCrossRepository: row.head?.repo?.id !== row.base?.repo?.id,
    headRefName: row.head?.ref, headRefOid: row.head?.sha, baseRefName: row.base?.ref, baseRefOid: row.base?.sha,
    headRepository: row.head?.repo, headRepositoryOwner: row.head?.repo?.owner, mergedBy: row.merged_by,
    mergeCommit: row.merged_at ? { oid: row.merge_commit_sha } : null,
    mergeable: row.mergeable == null ? 'UNKNOWN' : row.mergeable ? 'MERGEABLE' : 'CONFLICTING',
    mergeStateStatus: row.mergeable_state?.toUpperCase(), reviewRequests: [...row.requested_reviewers ?? [], ...row.requested_teams ?? []],
  };
}

async function pullNumber(api, { target, root, repo }) {
  if (/^[1-9]\d*$/.test(target)) return target;
  if (!target) throw invalidCommand();
  const head = target.includes(':') ? target : repo.split('/')[0] + ':' + target;
  const rows = await api.get(withQuery(root + '/pulls', { state: 'open', head }));
  if (rows.length !== 1 || !Number.isSafeInteger(rows[0].number)) throw invalidCommand();
  return String(rows[0].number);
}

const pullLine = row => '#' + row.number + '\t' + row.title + '\t' + row.headRefName + '\t' + row.state;
const lines = render => rows => rows.map(render).join('\n');

async function pullList(api, command, user) {
  const { cmd, repo, root, flag, all, limit } = command;
  const state = flag('state') ?? 'open';
  const head = flag('head'), base = flag('base');
  const selectors = ['author', 'assignee', 'label', 'app'].flatMap(key =>
    all(key).map(value => key + ':"' + value.replaceAll('"', '\\"') + '"'));
  const status = cmd === 'pr status';
  if (status) selectors.push('involves:' + user.login);
  let rows;
  if (selectors.length || flag('search') || flag('draft') || state === 'merged') {
    const q = ['repo:' + repo, 'is:pr', state !== 'all' && 'is:' + state, head && 'head:' + head,
      base && 'base:' + base, flag('draft') && 'draft:true', ...selectors, flag('search')].filter(Boolean).join(' ');
    const found = await api.list(withQuery('search/issues', { q, per_page: Math.min(100, limit) }), 'items', limit);
    rows = [];
    for (const issue of found) {
      if (!issue.pull_request || !Number.isSafeInteger(issue.number) ||
          issue.repository_url?.toLowerCase() !== api.url(root).href.toLowerCase()) throw apiError();
      rows.push(await api.get(root + '/pulls/' + issue.number));
    }
  } else {
    rows = await api.list(withQuery(root + '/pulls', { state, base, per_page: Math.min(100, limit),
      head: head && !head.includes(':') ? repo.split('/')[0] + ':' + head : head }), null, limit);
  }
  const pulls = rows.map(pullFields);
  if (!status) return formatted(pulls, command, lines(pullLine));
  const me = value => value?.login?.toLowerCase() === user.login.toLowerCase();
  return formatted({ createdBy: pulls.filter(row => me(row.author)),
    needsReview: pulls.filter(row => row.reviewRequests.some(me)),
    currentBranch: pulls.find(row => row.headRefName === command.target) ?? null }, command, () => lines(pullLine)(pulls));
}

const checksQuery = [
  'query($owner:String!, $name:String!, $number:Int!, $after:String) {',
  'repository(owner:$owner,name:$name) { pullRequest(number:$number) { commits(last:1) { nodes {',
  'commit { oid statusCheckRollup { contexts(first:100,after:$after) { pageInfo { hasNextPage endCursor } nodes {',
  '__typename ... on RequirableByPullRequest { isRequired(pullRequestNumber:$number) }',
  '... on CheckRun { name status conclusion detailsUrl startedAt completedAt checkSuite { workflowRun { workflow { name } } } }',
  '... on StatusContext { context state targetUrl description createdAt }',
  '} } } } } } } } }',
].join('\n');

async function checks(api, command, number) {
  const [owner, name] = command.repo.split('/');
  const nodes = [], cursors = new Set();
  let after = null, oid;
  do {
    const data = await api.query(checksQuery, { owner, name, number: Number(number), after });
    const commit = data.repository?.pullRequest?.commits.nodes[0]?.commit;
    if (!commit?.oid || oid && oid !== commit.oid) throw apiError();
    oid = commit.oid;
    if (!commit.statusCheckRollup) break;
    const { nodes: page, pageInfo } = commit.statusCheckRollup.contexts;
    nodes.push(...page);
    if (!pageInfo.hasNextPage) break;
    after = pageInfo.endCursor;
    if (!after || cursors.has(after)) throw apiError();
    cursors.add(after);
  } while (after);
  return nodes;
}

async function pullChecks(api, command, number) {
  const { flag } = command;
  const interval = Number(flag('interval') ?? 10);
  if (!Number.isFinite(interval) || interval <= 0) throw invalidCommand();
  while (true) {
    const context = await checks(api, command, number);
    const rows = context.filter(item => !flag('required') || item.isRequired).map(item => {
      const state = item.conclusion ?? item.state ?? item.status;
      const bucket = state === 'SUCCESS' ? 'pass' : ['NEUTRAL', 'SKIPPED'].includes(state) ? 'skipping' :
        ['QUEUED', 'PENDING', 'EXPECTED', 'REQUESTED', 'WAITING', 'IN_PROGRESS'].includes(state) ? 'pending' :
        state === 'CANCELLED' ? 'cancel' : 'fail';
      return { name: item.name ?? item.context, state, bucket, link: item.detailsUrl ?? item.targetUrl,
        description: item.description ?? '', startedAt: item.startedAt ?? item.createdAt,
        completedAt: item.completedAt ?? null, workflow: item.checkSuite?.workflowRun?.workflow?.name ?? '' };
    });
    const pending = rows.some(row => row.bucket === 'pending');
    const failed = rows.some(row => ['fail', 'cancel'].includes(row.bucket));
    if (!flag('watch') || !pending || failed && flag('fail-fast'))
      return formatted(rows, command, lines(row => [row.name, row.bucket, row.link].join('\t')),
        failed || !rows.length ? 1 : pending ? 8 : 0);
    await delay(interval * 1000, undefined, { signal: api.signal });
  }
}

function names(command, key) {
  return command.all(key).flatMap(value => value.split(',')).map(s => s.trim()).filter(Boolean);
}

function missingNames(wanted, present) {
  const seen = new Set(present?.map(value => value.toLowerCase()));
  return wanted.filter(value => {
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Both the read-only observer and the sender use the same membership rules.
// In particular @me and org/team have different representations on a PR.
export function missingPullExtras({ labels = [], assignees = [], reviewers = [], milestone } = {}, current, login) {
  const missing = {};
  if (milestone !== undefined && milestone !== (current?.milestone?.title ?? '')) missing.milestone = milestone;
  const requested = {
    labels: missingNames(labels, current?.labels?.map(item => item.name ?? item)),
    assignees: missingNames(assignees.map(name => name === '@me' ? login ?? name : name),
      current?.assignees?.map(item => item.login)),
    reviewers: missingNames(reviewers.filter(s => !s.includes('/')), current?.requested_reviewers?.map(item => item.login)),
    team_reviewers: missingNames(reviewers.filter(s => s.includes('/')).map(s => s.split('/')[1]),
      current?.requested_teams?.map(item => item.slug)),
  };
  for (const [key, list] of Object.entries(requested)) if (list.length) missing[key] = list;
  return missing;
}

async function updateExtras(api, command, number, { current, user, onStep } = {}) {
  const { root, flag } = command;
  const issue = root + '/issues/' + number;
  const list = key => [...names(command, key), ...names(command, 'add-' + key)];
  const missing = missingPullExtras({ labels: list('label'), assignees: list('assignee'),
    reviewers: list('reviewer'), milestone: flag('milestone') }, current, user?.login);
  if (missing.milestone !== undefined || !current && flag('milestone') === '') {
    onStep?.('milestone');
    const title = flag('milestone');
    const milestone = title && (await api.list(root + '/milestones?state=all')).find(item => item.title === title);
    if (title && !milestone) throw invalidCommand();
    await api.write('PATCH', issue, { milestone: milestone?.number ?? null });
  }
  if (missing.labels) {
    onStep?.('labels');
    await api.write('POST', issue + '/labels', { labels: missing.labels });
  }
  for (const label of names(command, 'remove-label')) await api.write('DELETE', issue + '/labels/' + encode(label));
  for (const method of ['POST', 'DELETE']) {
    const { assignees, reviewers = [], team_reviewers: teams = [] } = method === 'POST' ? missing :
      missingPullExtras({ assignees: names(command, 'remove-assignee'), reviewers: names(command, 'remove-reviewer') },
        undefined, user?.login);
    if (assignees) {
      onStep?.('assignees');
      await api.write(method, issue + '/assignees', { assignees });
    }
    if (reviewers.length || teams.length) {
      onStep?.('reviewers');
      await api.write(method, root + '/pulls/' + number + '/requested_reviewers', { reviewers, team_reviewers: teams });
    }
  }
}

// The broker appends its own marker. Standalone host calls with extras also
// need a stable identity after a restart. Keep it independent of the extras
// so a corrected label can be applied to the original pull.
function creationMarker(api, command, user, fields) {
  const marker = fields.body?.trimEnd().split(/\r?\n/).at(-1);
  if (/^<!-- superjarvis:[a-f0-9]{64} -->$/.test(marker)) return marker;
  const digest = createHash('sha256').update(JSON.stringify([
    api.base.href, command.repo.toLowerCase(), user.id ?? user.login.toLowerCase(), fields,
  ])).digest('hex');
  const generated = '<!-- superjarvis:' + digest + ' -->';
  fields.body = fields.body ? fields.body + '\n\n' + generated : generated;
  return generated;
}

function pullMismatch() {
  return new CredentialError('PULL_MISMATCH', '无法确认这是上次创建的合并请求，请核对账号、仓库和分支。');
}

async function findCreatedPull(api, command, user, fields, marker) {
  const { repo, root } = command;
  const qualified = fields.head.includes(':') ? fields.head : repo.split('/')[0] + ':' + fields.head;
  const marked = pull => pull.body?.split(/\r?\n/).includes(marker);
  let number = api.options.resumePrNumber;
  if (number === undefined) {
    const rows = await api.list(withQuery(root + '/pulls', { state: 'all', head: qualified, base: fields.base }));
    const found = rows.filter(marked);
    if (found.length > 1 || rows.some(row => row.state === 'open' && !marked(row))) throw pullMismatch();
    if (!found.length) return;
    number = found[0].number;
  }
  // A known number is an extras-only continuation. Even an inaccessible
  // or closed PR must never cause another POST /pulls.
  if (!Number.isSafeInteger(number) || number <= 0) throw pullMismatch();
  const pull = await api.get(root + '/pulls/' + number);
  verifyCreatedPull(api, command, user, fields, marker, pull, number);
  return pull;
}

function verifyCreatedPull(api, { repo }, user, fields, marker, pull, number) {
  const expected = api.options.expectedPull;
  // Only an explicit continuation on this exact PR can tolerate new commits
  // on the base branch. Its destination, source and author stay pinned.
  const resuming = api.options.resumePrNumber === number;
  const [owner, branch] = fields.head.includes(':') ? fields.head.split(':') : [null, fields.head];
  const sameAuthor = user.id != null ? pull.user?.id === user.id :
    pull.user?.login?.toLowerCase() === user.login.toLowerCase();
  const sameHeadRepo = owner
    ? pull.head?.repo?.owner?.login?.toLowerCase() === owner.toLowerCase()
    : pull.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
  if (pull.number !== number || pull.state !== 'open' || !sameAuthor || !pull.body?.split(/\r?\n/).includes(marker) ||
      pull.draft !== fields.draft || !sameHeadRepo || pull.head?.ref !== branch ||
      pull.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() || pull.base?.ref !== fields.base ||
      expected?.repositoryId != null && (pull.base.repo.id !== expected.repositoryId || !owner && pull.head.repo.id !== expected.repositoryId) ||
      expected?.headSha != null && pull.head.sha !== expected.headSha ||
      !resuming && expected?.baseSha != null && pull.base.sha !== expected.baseSha)
    throw pullMismatch();
}

const extraSteps = {
  record: '保存合并请求编号', verify: '核对分支和版本', milestone: '设置里程碑', labels: '添加标签',
  assignees: '指派人员', reviewers: '邀请审核人员',
};

// Direct callers can overlap within one host. The broker's operation ledger
// handles cross-process sends, and the remote marker survives both.
const creatingPulls = new Set();

async function createPull(api, command, user, fields) {
  const { flag, repo } = command;
  if (!fields.title || !flag('head')) throw invalidCommand();
  const key = JSON.stringify([api.base.href, repo.toLowerCase(), flag('head')]);
  if (creatingPulls.has(key)) throw new CredentialError('PULL_IN_FLIGHT', '这个分支正在创建合并请求，请稍后重试。');
  creatingPulls.add(key);
  try { return await createOrResumePull(api, command, user, fields); }
  finally { creatingPulls.delete(key); }
}

async function createOrResumePull(api, command, user, fields) {
  const { root, flag, repo } = command;
  fields.base ??= (await api.get(root)).default_branch;
  fields.head = flag('head');
  fields.draft = !!flag('draft');
  const expected = api.options.expectedPull;
  if (expected?.accountId != null && user.id !== expected.accountId) throw mismatch();
  if (expected?.head != null && fields.head !== expected.head || expected?.base != null && fields.base !== expected.base ||
      expected?.draft != null && fields.draft !== expected.draft) throw pullMismatch();
  const extras = ['milestone', 'label', 'assignee', 'reviewer'].some(name => flag(name) !== undefined);
  const marker = extras || api.options.resumePrNumber !== undefined ? creationMarker(api, command, user, fields) : undefined;
  if (marker && expected?.marker && marker !== expected.marker) throw pullMismatch();
  const previous = marker && await findCreatedPull(api, command, user, fields, marker);
  const pull = previous ?? await api.write('POST', root + '/pulls', fields);
  const prNumber = pull?.number;
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw apiError();
  const htmlUrl = 'https://' + api.host + '/' + repo + '/pull/' + prNumber;
  const evidence = { prNumber, htmlUrl, resumed: !!previous };
  let step = 'record';
  try {
    // Persist the number before an independent labels/assignees/reviewers
    // request can fail. The marker covers a crash before this callback.
    await api.options.onPullCreated?.({ ...evidence });
    if (marker && expected && !previous) {
      step = 'verify';
      verifyCreatedPull(api, command, user, fields, marker, pull, prNumber);
    }
    await updateExtras(api, command, prNumber, { current: pull, user, onStep: name => { step = name; } });
    return { ...output(htmlUrl), ...evidence };
  } catch (error) {
    const status = error instanceof CredentialError ? error.status : undefined;
    const detail = status ? '（HTTP ' + status + '）' : '';
    const hint = status === 422 ? '请检查填写的内容后重试。' : '请核对合并请求后重试。';
    const stderr = '合并请求 #' + prNumber + ' 已创建，但' + extraSteps[step] + '失败' + detail + '。' + hint + '\n';
    return { ...output(htmlUrl, 1), ...evidence, stderr, status, failedStep: step,
      errorCode: step === 'record' ? 'PR_RECORD_FAILED' : step === 'verify' ? 'PULL_MISMATCH' : 'PR_EXTRAS_FAILED' };
  }
}

async function pullCommand(api, command, user) {
  const { cmd, root, flag } = command;
  if (cmd === 'pr list' || cmd === 'pr status') return pullList(api, command, user);
  const fields = { title: flag('title'), body: flag('body'), base: flag('base') };
  if (cmd === 'pr create') return createPull(api, command, user, fields);
  const number = await pullNumber(api, command);
  const path = root + '/pulls/' + number;
  switch (cmd) {
    case 'pr view': {
      const row = pullFields(await api.get(path));
      const want = field => flag('json')?.split(',').includes(field);
      if (flag('comments') || want('comments')) {
        row.comments = (await api.list(root + '/issues/' + number + '/comments')).map(comment =>
          ({ ...comment, author: comment.user, createdAt: comment.created_at, url: comment.html_url }));
      }
      if (want('reviews')) row.reviews = (await api.list(path + '/reviews')).map(review =>
        ({ ...review, author: review.user, submittedAt: review.submitted_at, url: review.html_url }));
      if (want('files')) row.files = (await api.list(path + '/files')).map(file => ({ ...file, path: file.filename }));
      if (want('statusCheckRollup')) row.statusCheckRollup = await checks(api, command, number);
      return formatted(row, command, pull => [pullLine(pull), pull.body, pull.url,
        ...(flag('comments') ? pull.comments.map(c => c.author.login + '\n' + c.body) : [])].join('\n'));
    }
    case 'pr diff': {
      if (flag('name-only')) return output((await api.list(path + '/files')).map(file => file.filename).join('\n'));
      const accept = flag('patch') ? 'application/vnd.github.patch' : 'application/vnd.github.diff';
      return output((await api.request(path, { accept, raw: true })).data);
    }
    case 'pr checks': return pullChecks(api, command, number);
    case 'pr edit': {
      const pull = Object.values(fields).some(v => v !== undefined)
        ? await api.write('PATCH', path, fields) : await api.get(path);
      await updateExtras(api, command, number, { user });
      return output(pull.html_url);
    }
    case 'pr close': {
      const pull = await api.write('PATCH', path, { state: 'closed' });
      if (pull.state !== 'closed' || pull.merged === true) throw apiError();
      return output(pull.html_url);
    }
    case 'pr comment': {
      if (!flag('body')) throw invalidCommand();
      return output((await api.write('POST', root + '/issues/' + number + '/comments', { body: flag('body') })).html_url);
    }
    case 'pr ready': {
      const pull = await api.get(path);
      if (!pull.node_id) throw apiError();
      const operation = flag('undo') ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
      const data = await api.query('mutation($id:ID!){' + operation +
        '(input:{pullRequestId:$id}){pullRequest{url isDraft}}}', { id: pull.node_id });
      if (data[operation]?.pullRequest?.isDraft !== !!flag('undo')) throw apiError();
      return output(data[operation].pullRequest.url);
    }
    case 'pr merge': {
      const modes = ['merge', 'rebase', 'squash'].filter(flag);
      if (modes.length > 1) throw invalidCommand();
      const result = await api.write('PUT', path + '/merge', { merge_method: modes[0] ?? 'merge',
        sha: flag('match-head-commit'), commit_title: flag('subject'), commit_message: flag('body') });
      if (result.merged !== true) throw apiError();
      return output(result.sha);
    }
    default: throw invalidCommand();
  }
}

async function releaseCommand(api, command) {
  const { cmd, root, target, flag, limit } = command;
  const path = root + '/releases';
  const fields = row => ({ ...row, tagName: row.tag_name, isDraft: row.draft, isPrerelease: row.prerelease,
    publishedAt: row.published_at, createdAt: row.created_at, url: row.html_url, targetCommitish: row.target_commitish });
  if (cmd === 'release list') {
    const rows = [];
    for await (const { data } of api.pages(path + '?per_page=100')) {
      for (const item of data) {
        if (flag('exclude-drafts') && item.draft || flag('exclude-pre-releases') && item.prerelease) continue;
        rows.push(fields(item));
      }
      if (rows.length >= limit) break;
    }
    return formatted(rows.slice(0, limit), command, lines(row => [row.name, row.tagName, row.publishedAt].join('\t')));
  }
  if (cmd === 'release view') {
    const row = await api.get(path + (target ? '/tags/' + encode(target) : '/latest'));
    return formatted(fields(row), command, item => [item.name, item.body, item.url].join('\n'));
  }
  if (cmd !== 'release create' || !target) throw invalidCommand();
  if (flag('verify-tag')) await api.get(root + '/git/ref/tags/' + encode(target));
  const release = await api.write('POST', path, { tag_name: target, name: flag('title'), body: flag('notes'),
    target_commitish: flag('target'), draft: !!flag('draft'), prerelease: !!flag('prerelease'),
    generate_release_notes: !!flag('generate-notes'), make_latest: flag('latest') });
  return output(release.html_url);
}

// GitHub returns a time-limited download URL for each job. Never send a
// bearer token to a storage server, or return the download URL to a worker.
async function jobLog(api, root, id) {
  if (!/^\d+$/.test(id)) throw invalidCommand();
  const reply = await api.request(root + '/actions/jobs/' + id + '/logs', { raw: true, manual: true });
  if (reply.status !== 302) return reply.data;
  const url = new URL(reply.headers.get('location'));
  if (url.protocol !== 'https:' || url.username || url.password) throw apiError();
  api.beforeExecute?.();
  const response = await (api.options.fetch ?? globalThis.fetch)(url.href, { signal: api.signal, redirect: 'error' });
  if (!response.ok) throw apiError(response.status);
  return api.read(response);
}

async function runCommand(api, command) {
  const { cmd, root, flag, target, limit } = command;
  const path = root + '/actions';
  const fields = row => ({ ...row, databaseId: row.id, url: row.html_url, workflowName: row.name,
    displayTitle: row.display_title, headBranch: row.head_branch, headSha: row.head_sha,
    createdAt: row.created_at, updatedAt: row.updated_at, startedAt: row.run_started_at,
    number: row.run_number, attempt: row.run_attempt, workflowDatabaseId: row.workflow_id });
  const render = row => [row.conclusion ?? row.status, row.displayTitle ?? row.name, row.id].join('\t');
  if (cmd === 'run list') {
    const workflow = flag('workflow'), prefix = workflow ? '/workflows/' + encode(workflow) : '';
    const runs = await api.list(withQuery(path + prefix + '/runs', { branch: flag('branch'), head_sha: flag('commit'),
      event: flag('event'), status: flag('status'), actor: flag('user'), created: flag('created'), per_page: Math.min(100, limit) }),
    'workflow_runs', limit);
    return formatted(runs.map(fields), command, lines(render));
  }
  const job = flag('job'), attempt = flag('attempt');
  if (cmd !== 'run view' || !/^\d+$/.test(job ?? target) || attempt && !/^\d+$/.test(attempt)) throw invalidCommand();
  const resource = job ? path + '/jobs/' + job : path + '/runs/' + target + (attempt ? '/attempts/' + attempt : '');
  const run = await api.get(resource);
  const failure = row => row.conclusion && !['success', 'neutral', 'skipped'].includes(row.conclusion);
  const code = flag('exit-status') && failure(run) ? 1 : 0;
  const logs = flag('log') || flag('log-failed');
  const jobs = job ? [run] : logs || flag('verbose') || flag('json')?.split(',').includes('jobs')
    ? await api.list(resource + '/jobs', 'jobs') : [];
  if (logs) {
    const text = [];
    for (const item of jobs) if (!flag('log-failed') || failure(item)) text.push(await jobLog(api, root, item.id));
    return output(text.join('\n'), code);
  }
  return formatted({ ...fields(run), jobs: jobs.map(fields) }, command,
    row => [render(row), ...(!job ? jobs.map(render) : [])].join('\n'), code);
}

async function executeCommand(api, command, user, host) {
  const { cmd, root } = command;
  if (cmd === 'api') return rawApi(api, command, user);
  if (cmd === 'auth status') return output(host + ' 已登录，账号为 ' + user.login + '。');
  if (cmd === 'repo view') {
    const repo = await api.get(root);
    return formatted({ ...repo, nameWithOwner: repo.full_name, url: repo.html_url, isPrivate: repo.private,
      isArchived: repo.archived, isFork: repo.fork, defaultBranchRef: { name: repo.default_branch },
      viewerPermission: ['admin', 'maintain', 'push', 'triage', 'pull'].find(k => repo.permissions?.[k])?.toUpperCase()
        ?.replace('PUSH', 'WRITE').replace('PULL', 'READ') }, command,
    row => [row.nameWithOwner, row.description, row.url].join('\n'));
  }
  if (cmd.startsWith('pr ')) return pullCommand(api, command, user);
  if (cmd.startsWith('release ')) return releaseCommand(api, command);
  if (cmd.startsWith('run ')) return runCommand(api, command);
  throw invalidCommand();
}

// A trusted, in-process test transport. It receives credentials separately
// from the command, never in argv or the environment.
function invokeHandler(profile, args, credential, options) {
  return options.ghHandler({ profile: { ...profile }, args: [...args], ...credential, signal: options.signal });
}

/** The broker authorizes worker commands. Only local credential lookup uses
 * a subprocess. Every authenticated request below runs inside this process. */
export async function runHostGhCommand(profile, args, options = {}) {
  const selected = { ...profile };
  let argv, credential, user, api;
  try {
    if (!Array.isArray(args) || !args.length || args.some(arg => typeof arg !== 'string' || arg.includes('\0')))
      throw invalidCommand();
    argv = [...args];
    if (argv[0] === 'auth' && argv[1] !== 'status') throw invalidCommand();
    // Reuse the verified /user response even on older gh versions. Keep the
    // timeout shared by the keyring read, account check and command requests.
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
    options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      onVerifiedAccount: account => { user = account; } };
    credential = await resolveCredentialToken(selected, options);
    api = new GithubApi(credential, options);
  } catch (error) { throw error instanceof CredentialError ? error : unavailable(); }
  let permissionError;
  // A live permit may change during identity verification, pagination or a
  // multi-request edit. Consult the broker immediately before each request.
  api.beforeExecute = () => {
    api.signal.throwIfAborted();
    try { options.beforeExecute?.(); }
    catch (error) { permissionError = error; throw error; }
  };
  try {
    let result;
    if (options.ghHandler) {
      api.beforeExecute();
      result = await invokeHandler(selected, argv, credential, options);
    } else {
      const command = parseCommand(argv, selected, options, credential.host);
      if (command.cmd === 'api' && /^\/?user$/.test(command.target) || command.cmd === 'auth status') api.beforeExecute();
      result = await executeCommand(api, command, user, credential.host);
    }
    if (permissionError) throw permissionError;
    const redact = text => redactCredentialSecrets(text, [credential.token, ...(options.extraSecrets ?? [])]);
    if (!Number.isInteger(result?.code)) throw apiError();
    const reply = { code: result.code, stdout: redact(result.stdout), stderr: redact(result.stderr) };
    if (!options.ghHandler && result.prNumber != null) {
      Object.assign(reply, { prNumber: result.prNumber, htmlUrl: redact(result.htmlUrl), resumed: result.resumed });
      if (result.errorCode) Object.assign(reply, { errorCode: result.errorCode,
        failedStep: result.failedStep, status: result.status });
    }
    return reply;
  } catch (error) {
    if (permissionError) throw permissionError;
    const safe = error instanceof CredentialError ? error : apiError();
    return { code: 1, stdout: '', stderr: safe.message + '\n' };
  }
}
