import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { evaluateRepoPermission, ExternalOperationLedger, RepoRegistry } from '../workspace-hub/repo-registry.mjs';
import { missingPullExtras, redactCredentialSecrets, resolveCredentialToken, runHostGhCommand } from '../workspace-hub/credential-resolver.mjs';
import { deploymentIdsAgree, productionRevisionOf, productionStatusMatches, readProductionDeployment,
  verifyLiveProductionObservation } from '../workspace-hub/host-repo-broker.mjs';

export { readProductionDeployment };

const unpack = promisify(gunzip);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const denied = () => new BrokerError(403, '这项任务没有权限执行这个仓库操作。');
const invalid = () => new BrokerError(400, '无法识别这次仓库请求，请检查命令。');
const unresolved = () => new BrokerError(409, '上次操作的结果还需要核实，请不要重复提交。');
const zero = /^0+$/;
const packet = text => Buffer.from((4 + Buffer.byteLength(text)).toString(16).padStart(4, '0') + text);
const maxBody = 512 * 1024 * 1024;
const maxPacket = 65520;

class BrokerError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

async function readBody(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new BrokerError(413, '这次提交的内容太大。');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const encoding = request.headers['content-encoding']?.trim().toLowerCase();
  if (encoding === 'gzip') {
    try { return await unpack(bytes, { maxOutputLength: limit }); }
    catch { throw invalid(); }
  }
  if (encoding && encoding !== 'identity') throw invalid();
  return bytes;
}

function tokenFrom(header = '') {
  const [scheme, value] = header.split(' ');
  if (!value) return;
  if (/^bearer$/i.test(scheme)) return value;
  if (/^basic$/i.test(scheme)) {
    const pair = Buffer.from(value, 'base64').toString();
    const colon = pair.indexOf(':');
    if (colon >= 0) return pair.slice(colon + 1) || pair.slice(0, colon);
  }
}

// Stop at the first flush, leaving pack bytes untouched. Reject unrecognized
// command encodings rather than letting receive-pack interpret unchecked refs.
function packets(body) {
  let offset = 0;
  const lines = [];
  while (offset + 4 <= body.length) {
    const header = body.toString('latin1', offset, offset + 4);
    if (!/^[\da-f]{4}$/i.test(header)) throw invalid();
    const size = parseInt(header, 16);
    if (!size) return { lines, rest: body.subarray(offset + 4) };
    if (size < 4 || size > maxPacket || offset + size > body.length) throw invalid();
    lines.push(body.subarray(offset + 4, offset + size));
    offset += size;
  }
  throw invalid();
}

function parseUpdates(body) {
  const { lines, rest: pack } = packets(body);
  if (!lines.length || pack.length && pack.toString('latin1', 0, 4) !== 'PACK') throw invalid();
  const refs = new Set(), features = new Set();
  const updates = lines.map((line, index) => {
    const text = line.toString();
    if (!Buffer.from(text).equals(line)) throw invalid();
    const [command, capabilities, extra] = text.replace(/\n$/, '').split('\0');
    if (extra !== undefined || capabilities !== undefined &&
        (index !== 0 || /[\r\n]|push-options|push-cert|proc-receive/.test(capabilities))) throw invalid();
    if (capabilities) for (const name of capabilities.trim().split(/ +/)) features.add(name);
    const parts = /^([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) (refs\/(?:heads|tags)\/[^\s\x00-\x1f\x7f]+)$/.exec(command);
    if (!parts) throw denied();
    const [, oldOid, newOid, ref] = parts;
    if (oldOid.length !== newOid.length || oldOid === newOid || zero.test(newOid) || refs.has(ref) ||
        /[~^:?*\\[]|\.\.|@\{|\/\/|\/\.|\.lock(?:\/|$)|[./]$/.test(ref)) throw denied();
    refs.add(ref);
    return { oldOid, newOid, ref };
  });
  return { updates, pack, atomic: features.has('atomic'),
    reportStatus: features.has('report-status') || features.has('report-status-v2'),
    sideband: features.has('side-band-64k') };
}

function advertisedRefs(body) {
  const header = packets(body);
  const listing = header.lines[0]?.toString().startsWith('# service=') ? packets(header.rest) : header;
  const refs = new Map();
  for (const line of listing.lines) {
    if (line.toString('latin1', 0, 4) === 'ERR ') throw gitFailure();
    const entry = /^([a-f0-9]{40}|[a-f0-9]{64}) (refs\/[^\s\0]+)/.exec(line.toString());
    if (entry) refs.set(entry[2], entry[1]);
  }
  return refs;
}

function pushReport(body) {
  if (!body.length) return new Map();
  const outer = packets(body).lines;
  const inner = outer.filter(line => line[0] === 1).map(line => line.subarray(1));
  const lines = inner.length ? packets(Buffer.concat(inner)).lines : outer;
  const status = new Map();
  if (!lines.length) return status;
  const unpackStatus = lines[0].toString().trim();
  if (!/^unpack .+$/.test(unpackStatus)) throw gitFailure();
  for (const line of lines.slice(1)) {
    const match = /^(ok|ng) (refs\/\S+)(?: (.*))?$/.exec(line.toString().trimEnd());
    if (!match) {
      if (line.toString().startsWith('option ')) continue; // report-status-v2
      throw gitFailure();
    }
    if (status.has(match[2])) throw gitFailure();
    status.set(match[2], { status: match[1], reason: match[3] ? redactCredentialSecrets(match[3]) : null });
  }
  // An unpack error can still carry a definitive rejection of every ref.
  // The caller checks the full ref set before accepting any report.
  if (unpackStatus !== 'unpack ok' && (!status.size || [...status.values()].some(item => item.status !== 'ng')))
    throw gitFailure();
  return status;
}

let hooksDirectory;
function emptyHooksDirectory() {
  if (hooksDirectory) return hooksDirectory;
  const path = mkdtempSync(join(tmpdir(), 'superjarvis-empty-git-hooks-'));
  chmodSync(path, 0o700);
  process.once('exit', () => { try { rmdirSync(path); } catch { /* Only remove an empty directory. */ } });
  hooksDirectory = path;
  return path;
}

function gitBytes(args, cwd, input, extra = {}) {
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', ...extra };
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'TMPDIR', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((done, reject) => {
    const proc = spawn('git', ['-c', 'core.hooksPath=' + emptyHooksDirectory(), '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0',
      '-c', 'maintenance.auto=false', '-c', 'uploadpack.allowFilter=false', ...args], {
      cwd, env, windowsHide: true, timeout: 180000, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    proc.stdout.on('data', chunk => chunks.push(chunk));
    proc.stdin.on('error', () => {}); // Exit code determines result.
    proc.once('error', () => reject(gitFailure()));
    proc.once('close', code => code === 0 ? done(Buffer.concat(chunks)) : reject(Object.assign(gitFailure(), { exitCode: code })));
    proc.stdin.end(input);
  });
}

const gitFailure = () => new Error('无法核实仓库或提交记录，操作已停止。');

async function localGit({ path, service, advertise, body, protocol }) {
  if (!isAbsolute(path) || !['git-upload-pack', 'git-receive-pack'].includes(service)) throw gitFailure();
  const extra = ['version=1', 'version=2'].includes(protocol) ? { GIT_PROTOCOL: protocol } : {};
  const bytes = await gitBytes([service.slice(4), '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), '.'], path, body, extra);
  if (!advertise || bytes.subarray(0, 14).toString() === '000eversion 2\n') return bytes;
  return Buffer.concat([packet('# service=' + service + '\n'), Buffer.from('0000'), bytes]);
}

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
async function hasCommit(path, oid, extra) {
  if (!objectId.test(oid)) return false;
  const type = await gitBytes(['cat-file', '--batch-check=%(objecttype)'], path, oid + '\n', extra);
  return type.toString().trim() === 'commit';
}

async function isAncestor(path, ancestor, descendant, extra) {
  try {
    await gitBytes(['merge-base', '--is-ancestor', ancestor, descendant], path, undefined, extra);
    return true;
  } catch (error) {
    if (error.exitCode === 1) return false;
    throw error;
  }
}

// Request an advertised tip over the same authenticated, read-only transport
// as fetch. No remote URL, helper or secret enters the local Git invocation.
async function loadTip(path, oid, upstream, check) {
  if (await hasCommit(path, oid)) return;
  if (!objectId.test(oid)) throw gitFailure();
  check();
  const body = Buffer.concat([packet('want ' + oid + '\n'), Buffer.from('0000'), packet('done\n')]);
  const response = await upstream.send({ service: 'git-upload-pack', advertise: false, body });
  if (response.toString('latin1', 0, 12) !== '0008NAK\nPACK') throw gitFailure();
  await gitBytes(['index-pack', '--stdin', '--fix-thin'], path, response.subarray(8));
  if (!await hasCommit(path, oid)) throw gitFailure();
}

async function withObjectStore(path, oid, run) {
  if (!objectId.test(oid) || path && !isAbsolute(path)) throw gitFailure();
  const dir = await mkdtemp(join(tmpdir(), 'sj-ff-'));
  try {
    const init = ['init', '--bare', '--template=', '--object-format=' + (oid.length === 64 ? 'sha256' : 'sha1'), '.'];
    await gitBytes(init, dir);
    if (path) {
      const created = await mkdir(path, { recursive: true, mode: 0o700 });
      if (created || !(await readdir(path)).length) await gitBytes(init, path);
      const bare = await gitBytes(['--git-dir=.', 'rev-parse', '--is-bare-repository'], path);
      if (bare.toString().trim() !== 'true') throw gitFailure();
    }
    const env = path ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(path, 'objects')) } : {};
    return await run(path ?? dir, dir, env);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function fastForward(path, pack, updates, upstream, refs, check, protectedRefs) {
  if (!updates.length) return;
  try {
    await withObjectStore(path, updates[0].oldOid, async (hub, quarantine, env) => {
      for (const oid of new Set(updates.map(u => u.oldOid))) await loadTip(hub, oid, upstream, check);
      // Only authenticated upstream objects enter the hub. All incoming
      // objects, including deltas resolved through alternates, stay temporary.
      if (pack.length) await gitBytes(['index-pack', '--stdin', '--fix-thin'], quarantine, pack, env);
      for (const { ref, oldOid, newOid } of updates) {
        if (!await hasCommit(quarantine, newOid, env)) {
          if (![...refs.values()].includes(newOid)) throw denied();
          await loadTip(hub, newOid, upstream, check);
        }
        if (!await isAncestor(quarantine, oldOid, newOid, env)) throw denied();
        if (protectedRefs?.has(ref)) {
          const tree = await gitBytes(['rev-parse', '--verify', newOid + '^{tree}'], quarantine, undefined, env);
          protectedRefs.set(ref, tree.toString().trim());
        }
      }
    });
  } catch { throw new BrokerError(403, '无法确认新提交包含原分支的历史，请先同步分支。'); }
}

const ghFlags = {
  'pr view': ['--comments -c', ''], 'pr diff': ['--name-only --patch', '--color'],
  'pr checks': ['--required --watch --fail-fast', '--interval -i'],
  'pr list': ['--draft -d', '--state -s --limit -L --author -A --assignee -a --label -l --search -S --base -B --head -H --app'],
  'run list': ['--all -a', '--limit -L --branch -b --commit -c --event -e --status -s --user -u --workflow -w --created'],
  'run view': ['--log --log-failed --exit-status --verbose -v', '--attempt -a --job -j'],
  'pr create': ['--draft -d', '--head -H --base -B --title -t --body -b --label -l --assignee -a --reviewer -r --milestone -m'],
  'pr edit': ['', '--title -t --body -b --base -B --add-label --remove-label --add-assignee --remove-assignee --add-reviewer --remove-reviewer --milestone -m'],
  'pr comment': ['', '--body -b'],
  'pr ready': ['', ''], 'pr close': ['', ''],
  'pr merge': ['--squash -s --rebase -r --merge -m', '--match-head-commit --subject -t --body -b'],
  api: ['--paginate --slurp --silent --include -i', '--method -X --jq -q --raw-field -f'],
};
const ghWrites = { 'pr create': 'gh_pr_create', 'pr edit': 'gh_pr_edit', 'pr comment': 'gh_pr_edit',
  'pr ready': 'gh_pr_edit', 'pr close': 'gh_pr_edit', 'pr merge': 'gh_pr_merge' };
const repoFlag = value => /^(?:-R|--repo)(?:=|$)/.test(value);
const shortBranch = value => value?.replace(/^refs\/heads\//, '');
const pullUrl = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?(?:[?#][^\s]*)?$/i;
const extraFlag = /^--(?:label|assignee|reviewer|milestone)=/;

function pullExtras(args) {
  const extras = {};
  for (const arg of args.filter(arg => extraFlag.test(arg))) {
    const split = arg.indexOf('='), key = arg.slice(2, split), value = arg.slice(split + 1);
    if (key === 'milestone') {
      if (extras.milestone !== undefined) throw invalid();
      extras.milestone = value;
    } else {
      const items = value.split(',').map(item => item.trim());
      if (items.some(item => !item)) throw invalid();
      (extras[key + 's'] ??= []).push(...items);
    }
  }
  return extras;
}

function repoTaskBranch(lease, repoId) {
  const role = lease.repoRoles?.[repoId];
  return role?.boundPrBranch ?? role?.taskBranch ?? lease.boundPrBranch ?? lease.taskBranch;
}

function repoBoundBranch(lease, repoId) {
  return lease.repoRoles?.[repoId]?.boundPrBranch ?? lease.boundPrBranch;
}

function pullSelector(selector, repo) {
  const url = pullUrl.exec(selector);
  if (url && url[1].toLowerCase() !== repo.slug.toLowerCase()) throw denied();
  const digits = url?.[2] ?? /^#?(\d+)$/.exec(selector)?.[1];
  if (digits === undefined) return selector;
  const number = Number(digits);
  if (!Number.isSafeInteger(number) || number < 1) throw denied();
  return String(number);
}

function parseGh(args, repo, lease, constraints = {}) {
  if (!Array.isArray(args) || !args.length || args.some(s => typeof s !== 'string' || s.includes('\0'))) throw denied();
  const argv = [...args], same = s => s?.toLowerCase() === repo.slug.toLowerCase();
  function scope(flag) {
    const slug = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : argv.shift();
    if (!same(slug)) throw denied();
  }
  while (repoFlag(argv[0])) scope(argv.shift());
  const cmd = argv[0] === 'api' ? argv.shift() : argv.splice(0, 2).join(' ');
  if (!Object.hasOwn(ghFlags, cmd)) throw denied();
  const kind = ghWrites[cmd] ?? 'gh_read';
  // Short aliases follow their canonical long names in ghFlags. Normalize
  // once, before checking duplicates, computing a marker or sending to gh.
  const [booleans, values] = ghFlags[cmd].map(spec => {
    let name;
    const aliases = new Map();
    for (const option of spec.split(' ').filter(Boolean)) {
      if (option.startsWith('--')) name = option;
      aliases.set(option, name);
    }
    return aliases;
  });
  if (kind === 'gh_read' && cmd !== 'api') values.set('--json', '--json').set('--jq', '--jq').set('-q', '--jq');
  const flags = [], positional = [];
  let head, explicitGet = false;
  while (argv.length) {
    const arg = argv.shift();
    if (repoFlag(arg)) { scope(arg); continue; }
    if (!arg.startsWith('-')) { positional.push(arg); continue; }
    if (booleans.has(arg)) { flags.push(booleans.get(arg)); continue; }
    const key = arg.split('=', 1)[0], flag = values.get(key);
    if (!flag) throw denied();
    const value = arg.includes('=') ? arg.slice(key.length + 1) : argv.shift();
    if (value === undefined || value === '-') throw denied();
    if (flag === '--jq' && !/^\.[A-Za-z0-9_.\[\]]*$/.test(value)) throw denied();
    if (cmd === 'api' && flag === '--method') {
      if (value !== 'GET') throw denied();
      explicitGet = true;
    } else if (cmd === 'pr create' && flag === '--head') {
      if (head !== undefined) throw denied();
      head = value;
    } else flags.push(flag + '=' + value);
  }
  if (positional.length > 1) throw denied();
  if (cmd === 'pr edit' && !flags.length) throw invalid();
  const [selector] = positional;
  if (cmd === 'api') {
    if (!explicitGet && flags.some(f => f.startsWith('--raw-field='))) throw denied();
    const match = /^\/?repos\/([\w.-]+\/[\w.-]+)((?:\/[\w.~-]+)*)(\?[^\s#\\]*)?$/i.exec(selector);
    if (!match || !same(match[1]) || match[2].split('/').some(s => s === '.' || s === '..')) throw denied();
    return { kind, targetRef: null, args: ['api', 'repos/' + repo.slug + match[2] + (match[3] ?? ''), '--method', 'GET', ...flags] };
  }
  if (cmd === 'pr create' || cmd === 'pr edit') {
    const bases = flags.filter(flag => flag.startsWith('--base='));
    if (bases.length > 1 || bases.length && !bases[0].slice(7)) throw denied();
    if (constraints.baseBranch) {
      if (bases.length && bases[0].slice(7) !== constraints.baseBranch) throw denied();
      if (!bases.length && cmd === 'pr create') flags.push('--base=' + constraints.baseBranch);
    }
    if (cmd === 'pr create' && constraints.draftOnly && !flags.includes('--draft')) flags.push('--draft');
  }
  if (kind !== 'gh_read') flags.sort((a, b) => a.split('=', 1)[0].localeCompare(b.split('=', 1)[0], 'en'));
  const branch = constraints.headBranch ?? shortBranch(repoTaskBranch(lease, repo.repoId));
  const valid = s => typeof s === 'string' && !!s && !/^-|[\s:\\@?*\[\x00-\x1f\x7f]|\.\.|\/\//.test(s);
  let targetRef = null;
  if (cmd === 'pr create') {
    targetRef = shortBranch(head ?? branch);
    if (positional.length || !valid(targetRef) || branch && targetRef !== branch) throw denied();
    flags.push('--head', targetRef);
  } else if (cmd.endsWith(' list')) {
    if (positional.length) throw denied();
  } else if (cmd === 'run view') {
    if (selector !== undefined && !/^\d+$/.test(selector)) throw denied();
  } else {
    if (!positional.length && branch) positional.push(branch);
    positional[0] = pullSelector(positional[0], repo);
    if (!valid(positional[0])) throw denied();
    if (kind !== 'gh_read') targetRef = positional[0];
  }
  return { kind, targetRef, args: [...cmd.split(' '), ...positional, ...flags, '-R', repo.slug] };
}

// No credential is written into the scripts. Only the short-lived local lease
// travels in the environment returned to the worker.
async function workerClient() {
  const [mode, ...args] = process.argv.slice(2);
  const url = new URL(process.env.SJ_REPO_BROKER);
  const token = process.env.SJ_REPO_LEASE;
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !/^[a-f0-9]{64}$/.test(token)) throw Error();
  if (mode === 'credential') {
    if (args[0] !== 'get') return;
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const fields = Object.fromEntries(input.trim().split(/\r?\n/).map(line => line.split('=')));
    if (fields.protocol === 'http' && fields.host === url.host && /^git\/[^/]+\.git(?:\/|$)/.test(fields.path))
      process.stdout.write('username=worker\npassword=' + token + '\n\n');
    return;
  }
  const deploy = mode === 'jarvis_prod_deploy';
  const response = await fetch(url.origin + (deploy ? '/rpc/prod-deploy' : '/rpc/gh'), { method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(deploy ? { args, deployPermit: process.env.SJ_PROD_PERMIT } : { args, repoId: process.env.SJ_REPO_ID }) });
  const data = await response.json();
  if (data.stdout) process.stdout.write(data.stdout);
  if (data.stderr) process.stderr.write(data.stderr);
  process.exitCode = response.ok ? data.code : 1;
}

const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// git/git@3242311742, curl/curl#13229. Old Apple Git reuses the 4-byte
// probe's POSTFIELDSIZE. With system libcurl 8.7.x only the first four
// bytes of the following chunked upload reach the server.
let bufferAppleGit;
function needsBufferedPost() {
  if (process.platform !== 'darwin') return false;
  if (bufferAppleGit !== undefined) return bufferAppleGit;
  const version = (bin, args) => spawnSync(bin, args, {
    cwd: '/', encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).stdout ?? '';
  const git = /^git version 2\.(\d+)\.\d+ \(Apple Git-/.exec(version('git', ['--version']));
  bufferAppleGit = !!git && Number(git[1]) < 45 &&
    /\blibcurl\/8\.7\.[01]\b/.test(version('/usr/bin/curl', ['-q', '--version']));
  return bufferAppleGit;
}

/** Prepend env.PATH for this worker only. Set SJ_REPO_ID for multi-repo jobs,
 * or select a repository explicitly with -R. */
export function createWorkerRepoShims(dir, brokerUrl, leaseToken) {
  const url = new URL(brokerUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || !/^[a-f0-9]{64}$/.test(leaseToken))
    throw invalid();
  dir = resolve(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const client = join(dir, 'repo-client.cjs'), gh = join(dir, 'gh'), cmd = join(dir, 'gh.cmd');
  const write = (file, body) => writeFileSync(file, body, { flag: 'wx', mode: 0o700 });
  write(client, '(' + workerClient.toString() + ')().catch(() => { console.error("无法连接本机仓库服务，请重新启动任务。"); process.exitCode = 1; });\n');
  const command = shellQuote(process.execPath.replaceAll('\\', '/')) + ' ' + shellQuote(client.replaceAll('\\', '/'));
  write(gh, '#!/bin/sh\nexec ' + command + ' gh "$@"\n');
  chmodSync(gh, 0o700);
  write(cmd, '@echo off\r\n"' + process.execPath.replaceAll('%', '%%') + '" "%~dp0repo-client.cjs" gh %*\r\n');
  const deploy = join(dir, 'jarvis_prod_deploy');
  write(deploy, '#!/bin/sh\nexec ' + command + ' jarvis_prod_deploy "$@"\n');
  chmodSync(deploy, 0o700);
  write(deploy + '.cmd', '@echo off\r\n"' + process.execPath.replaceAll('%', '%%') +
    '" "%~dp0repo-client.cjs" jarvis_prod_deploy %*\r\n');
  const env = {
    PATH: dir + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH ?? ''),
    SJ_REPO_BROKER: url.origin, SJ_REPO_LEASE: leaseToken,
    // Node omits undefined entries when spawning with { ...parentEnv, ...env }.
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_ENTERPRISE_TOKEN: undefined, GITHUB_ENTERPRISE_TOKEN: undefined,
    GH_CONFIG_DIR: dir, GIT_CONFIG_PARAMETERS: undefined, SSH_ASKPASS: undefined,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_CONFIG_COUNT: '5',
    GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.' + url.origin + '.helper', GIT_CONFIG_VALUE_1: '!' + command + ' credential',
    GIT_CONFIG_KEY_2: 'credential.useHttpPath', GIT_CONFIG_VALUE_2: 'true',
    GIT_CONFIG_KEY_3: 'http.followRedirects', GIT_CONFIG_VALUE_3: 'false',
    GIT_CONFIG_KEY_4: 'http.' + url.origin + '.proxy', GIT_CONFIG_VALUE_4: '',
  };
  // Also clear nonstandard and mixed-case names if callers overlay the
  // shims on the parent environment, including on case-insensitive Windows.
  for (const key of Object.keys(process.env)) if (/^(?:GH|GITHUB)_.*TOKEN/i.test(key)) env[key] = undefined;
  if (needsBufferedPost()) {
    // Only this loopback origin. Leave room for remote-curl to read the
    // final flush even when the request reaches the broker's size limit.
    env.GIT_CONFIG_COUNT = '6';
    env.GIT_CONFIG_KEY_5 = 'http.' + url.origin + '/.postBuffer';
    env.GIT_CONFIG_VALUE_5 = String(maxBody + maxPacket);
  }
  return { dir, ghPath: process.platform === 'win32' ? cmd : gh, client, env };
}

function identifier(value) {
  return typeof value === 'string' && value.trim() && !/[\0\r\n]/.test(value);
}

const validOid = value => typeof value === 'string' && objectId.test(value) && !zero.test(value);
const candidateFields = ['baseRef', 'baseSha', 'headSha', 'candidateTreeSha', 'acceptanceSpecDigest'];
const releaseDenied = () => new BrokerError(403, '合并或发布前，需要先核实这个版本的验证结果和你的授权。');

// Both records come from the host. Neither a CLI argument nor an unverified
// request body can supply missing fields or select a different approval.
function releaseGrant(lease, repo, kind, targetRef, oid, base, revision) {
  const { verifiedGateReceipt: gate, humanReleaseGrant: human } = lease;
  const deploy = kind === 'prod_deploy', action = deploy ? 'deploy' : 'merge';
  const matches = grant => grant && grant.repoId === repo.repoId && String(grant.targetRef) === targetRef &&
    grant.workRef === lease.workRef && (grant.kind === undefined || grant.kind === kind) &&
    (grant.repository === undefined || grant.repository === repo.slug) &&
    (grant.expiresAt === undefined || Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now()) &&
    ['orgId', 'ticketId', 'assignmentId', 'runId', 'executionEpoch', 'fence', 'authorityRevision'].every(key =>
      grant[key] === undefined || grant[key] === lease[key]);
  // Tag creation has its own narrow, explicit permission. It cannot be
  // repurposed for a PR merge or a deployment.
  if (kind === 'git_tag') {
    if (!matches(human) || human.authorized !== true || !validOid(oid) || human.headSha !== oid) throw releaseDenied();
    return human;
  }
  if (!matches(gate) || !matches(human) || gate === human || gate.verified !== true || human.authorized !== true ||
      human.manual === false || human.human === false ||
      kind === 'git_push' && (gate.prNumber !== human.prNumber ||
        gate.prNumber !== undefined && (!Number.isSafeInteger(gate.prNumber) || gate.prNumber < 1)) ||
      !identifier(gate.baseRef) || ![gate.headSha, gate.baseSha, gate.candidateTreeSha].every(validOid) ||
      gate.headSha === gate.baseSha || gate.headSha.length !== gate.baseSha.length ||
      gate.headSha.length !== gate.candidateTreeSha.length || typeof gate.acceptanceSpecDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(gate.acceptanceSpecDigest) || candidateFields.some(key => human[key] !== gate[key]) ||
      oid !== undefined && oid !== gate.headSha || base && (base.sha !== gate.baseSha ||
        !identifier(base.ref) || shortBranch(base.ref) !== shortBranch(gate.baseRef)) ||
      [gate, human].some(grant => grant.action !== undefined && grant.action !== action ||
        (kind === 'gh_pr_merge' || deploy) && grant.prNumber !== undefined && grant.prNumber !== Number(targetRef) ||
        deploy && (grant.action !== action || grant.revision !== revision || !validOid(revision)))) throw releaseDenied();
  return gate;
}

// A workspace lease permits repository operations. Only the native host can
// also bind the exact, outstanding foreground invocation to a one-use launch.
const deploymentPermits = new Map();
export function registerDeploymentPermit({ instanceId, ticketId, assignmentId, leaseToken, repoId, prNumber,
  revision, signal, launch }) {
  if (![instanceId, ticketId, assignmentId, repoId].every(identifier) || !Number.isSafeInteger(prNumber) || prNumber < 1 ||
      !validOid(revision) || !/^[a-f0-9]{64}$/.test(leaseToken) || typeof launch !== 'function' || signal?.aborted)
    throw denied();
  const id = randomBytes(32).toString('hex'), owner = new AbortController();
  const finish = () => {
    deploymentPermits.delete(id);
    signal?.removeEventListener('abort', finish);
    owner.abort();
  };
  deploymentPermits.set(id, { instanceId, ticketId, assignmentId, leaseToken, repoId, prNumber, revision, launch,
    signal: owner.signal });
  signal?.addEventListener('abort', finish, { once: true });
  return { id, finish };
}

function productionRevision(read, query, before) {
  const snapshot = read?.snapshot ?? read;
  if (!deploymentIdsAgree(read?.deploymentId, snapshot?.deploymentId, query.deploymentId)) return;
  const revision = productionRevisionOf(snapshot);
  if (!revision) return;
  if (query.operationId !== undefined && revision === query.revision) {
    try { verifyLiveProductionObservation(read, query); }
    catch { return; }
    return revision;
  }
  const rows = [read, snapshot];
  if (rows.some(row => row.inFlight || row.unavailable || row.stable === false ||
      ['observedRevision', 'revision', 'version', 'sha', 'commitSha'].some(key =>
        row[key] !== undefined && row[key] !== revision) ||
      [row.repository, row.slug].some(value => value !== undefined && value !== query.repository)) ||
      (snapshot.repository ?? snapshot.slug ?? read.repository ?? read.slug) !== query.repository ||
      ['environment', 'repoId', 'accountId', 'repositoryId', 'credentialId'].some(key =>
        query[key] != null && ((snapshot[key] ?? read[key]) !== query[key] ||
          rows.some(row => row[key] !== undefined && row[key] !== query[key])))) return;
  if (!before) return productionStatusMatches(read, true) ? revision : undefined;
  if (revision !== before) {
    if (rows.every(row => [row.state, row.status].every(value =>
      [undefined, 'deployed', 'observed', 'success', 'conflict'].includes(value)))) return revision;
    return;
  }
  // Seeing the previous version alone does not establish that the provider
  // rejected this attempt. Require an explicit, unambiguous negative answer.
  if (productionStatusMatches(read, false) &&
      (read.operationId ?? snapshot.operationId) === query.operationId &&
      rows.every(row => row.operationId === undefined || row.operationId === query.operationId) &&
      (query.deploymentId == null || (read.deploymentId ?? snapshot.deploymentId) === query.deploymentId))
    return revision;
}

const positive = value => Number.isSafeInteger(value) && value > 0;
const productionTarget = deployment => positive(deployment?.id) && validOid(deployment.sha) &&
  deployment.environment === 'production' && deployment.production_environment === true &&
  deployment.transient_environment !== true;

// Keep a custom provider and its inspector together. A missing half must not
// cause an operation to be sent to, or verified against, another provider.
export function productionDeploymentOptions(management) {
  if (management?.deployProduction === undefined && management?.inspectDeployedRelease === undefined)
    return { prepareProduction: prepareGithubProduction };
  return { deployProduction: management.deployProduction?.bind(management),
    inspectDeployedRelease: management.inspectDeployedRelease?.bind(management) };
}

// Resolve credentials and prove the original account and repository *before*
// taking LaunchLock. Only the foreground permit can call the POST below. The
// repository's production deployment consumer performs the actual rollout.
async function prepareGithubProduction({ repo, profile, orgId, signal, resolveToken, credentials, check, readOnly = false }) {
  if (repo.provider !== 'github' || !profile?.verifiedPull || !readOnly && !profile.verifiedPush ||
      profile.id !== repo.credentialId || profile.host && profile.host !== 'github.com' ||
      !/^[\w.-]+\/[\w.-]+$/.test(repo.slug) || repo.slug.split('/').some(part => /^\.{1,2}$/.test(part))) throw denied();
  const credential = resolveToken ? await resolveToken(repo, profile, { orgId, signal })
    : await resolveCredentialToken(profile, { ...credentials, signal });
  const token = typeof credential === 'string' ? credential : credential?.token;
  if (!identifier(token) || credential?.host && credential.host !== 'github.com') throw denied();
  const request = async (path, body) => {
    if (readOnly && body) throw denied();
    check();
    signal.throwIfAborted();
    const response = await (credentials.fetch ?? globalThis.fetch)('https://api.github.com/' + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'User-Agent': 'SuperJarvis', ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body), redirect: 'error', cache: 'no-store',
    });
    if (response.status !== (body ? 201 : 200) || response.redirected || !response.body) {
      await response.body?.cancel?.();
      throw unresolved();
    }
    const chunks = [];
    let remaining = 4 * 1024 * 1024;
    for await (const chunk of response.body) {
      if ((remaining -= chunk.byteLength) < 0) throw unresolved();
      chunks.push(chunk);
    }
    check();
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  const root = 'repos/' + repo.slug;
  const read = suffix => request(root + suffix);
  const [user, origin] = await Promise.all([request('user'), read('')]);
  if (!positive(user?.id) || !positive(origin?.id) || user.login?.toLowerCase() !== profile.accountLogin.toLowerCase() ||
      origin.full_name?.toLowerCase() !== repo.slug.toLowerCase() || !readOnly && origin.permissions?.push !== true) throw denied();
  const identity = { accountId: user.id, repositoryId: origin.id };
  if (readOnly) return { identity, read };
  const source = { ...identity, repoId: repo.repoId, repository: repo.slug, credentialId: repo.credentialId };
  const inspect = ({ operationId, revision, deploymentId, submittedAt } = {}) => readProductionDeployment(read, {
    ...source, ...(operationId !== undefined && { operationId, revision, deploymentId, submittedAt }),
  });
  let submittedId;
  return {
    identity,
    async inspectDeployedRelease(query) {
      if (submittedId && !identifier(query?.operationId) || !deploymentIdsAgree(submittedId, query?.deploymentId))
        throw unresolved();
      return inspect({ ...query, deploymentId: submittedId ?? query?.deploymentId });
    },
    async verifyCandidate({ prNumber, revision }, binding, previous) {
      const pull = await read('/pulls/' + prNumber);
      const commit = await read('/git/commits/' + revision);
      if (pull.number !== prNumber || pull.base?.repo?.id !== origin.id || pull.merged !== true ||
          pull.state !== 'closed' || pull.merge_commit_sha !== revision || pull.base.ref !== shortBranch(binding.baseRef) ||
          pull.head?.sha !== binding.headSha || commit.sha !== revision || commit.tree?.sha !== binding.candidateTreeSha)
        throw releaseDenied();
      if (!isDeepStrictEqual(await inspect(), previous)) throw unresolved();
    },
    async deployProduction({ revision, operationId, prNumber, expectedBefore, candidateTreeSha, acceptanceSpecDigest },
      { recordDeploymentId }) {
      // No await before sending. Keep the repository's required status checks
      // and prevent the provider from merging a different commit on our behalf.
      const deployment = await request(root + '/deployments', {
        ref: revision, environment: 'production', production_environment: true, transient_environment: false,
        auto_merge: false, payload: { operationId, prNumber, previousRevision: expectedBefore.revision,
          candidateTreeSha, acceptanceSpecDigest },
      });
      if (!productionTarget(deployment) || deployment.sha !== revision ||
          deployment.payload?.operationId !== operationId) throw unresolved();
      submittedId = deployment.id;
      recordDeploymentId(submittedId);
      // An accepted request can remain queued. Only a successful independent
      // status check settles it. Interrupted or slow rollouts stay unknown.
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
      while (!deadline.aborted) {
        const statuses = await read('/deployments/' + submittedId + '/statuses?per_page=1');
        if (!Array.isArray(statuses) || statuses.length > 1) throw unresolved();
        if (statuses[0]?.state === 'success') return;
        if (statuses.length && !['pending', 'queued', 'in_progress', 'waiting'].includes(statuses[0]?.state))
          throw unresolved();
        await delay(1000, undefined, { signal: deadline });
      }
      throw unresolved();
    },
  };
}

/** Shared by the immediate post-send check and read-only recovery after a pause or restart. */
export function productionDeploymentObserver(inspectDeployedRelease) {
  if (typeof inspectDeployedRelease !== 'function') throw denied();
  return async (op, { signal }) => {
    const { orgId, workRef, assignmentId, repoId, operationId, environment, expectedBefore, expectedAfter } = op;
    const { ticketId, prNumber, slug, accountId, credentialId, repositoryId, headSha } = expectedAfter;
    if (!deploymentIdsAgree(op.deploymentId, expectedAfter.deploymentId)) return;
    const deploymentId = op.deploymentId ?? expectedAfter.deploymentId;
    const revision = productionRevisionOf(expectedAfter), before = productionRevisionOf(expectedBefore);
    if (op.kind !== 'prod_deploy' || !identifier(operationId) || environment !== 'production' || expectedAfter.environment !== environment ||
        expectedBefore.environment !== environment || !identifier(slug) ||
        !revision || !before || revision === before) return;
    const query = { orgId, workRef, assignmentId, repoId, operationId, submittedAt: op.submittedAt, environment,
      ticketId, prNumber, repository: slug, revision, headSha, credentialId, accountId, repositoryId, deploymentId };
    const live = await inspectDeployedRelease({ ...query, signal });
    const current = productionRevision(live, query, before);
    if (!current) return;
    if (current !== revision && current !== before) return { ...live, status: 'conflict', snapshot: live.snapshot ?? live };
    // Only project provider metadata after checking both layers. In
    // particular the frozen snapshot may predate the actual deployment ID.
    return { operationId: live.operationId ?? live.snapshot?.operationId,
      deploymentId: live.deploymentId ?? live.snapshot?.deploymentId,
      status: live.status ?? live.snapshot?.status ?? (current === revision ? 'observed' : 'not_applied'),
      state: live.state ?? live.snapshot?.state,
      snapshot: current === revision ? expectedAfter : expectedBefore };
  };
}

function sendError(res, error, rpc) {
  const inFlight = error.code === 'OPERATION_IN_FLIGHT';
  if (inFlight) error = new BrokerError(409, '另一个部门正在向同一分支提交操作，请稍后重试。');
  const status = error instanceof BrokerError ? error.status : 502;
  const message = error instanceof BrokerError ? error.message : '无法确认仓库操作的结果，请先核对远端状态。';
  if (res.headersSent || res.destroyed) return res.destroy();
  if (inFlight) res.setHeader('X-SuperJarvis-Error-Code', 'OPERATION_IN_FLIGHT');
  if (status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="SuperJarvis"');
  if (rpc) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: inFlight ? 'OPERATION_IN_FLIGHT' : 1, stderr: message + '\n' }));
  } else {
    res.writeHead(status, { 'Content-Type': 'application/x-git-receive-pack-result' });
    res.end(Buffer.concat([packet('\x03' + message + '\n'), Buffer.from('0000')]));
  }
}

/**
 * Host callbacks are trusted dependencies. checkPermit is synchronous and must
 * check the live assignment/fence. Return true after checking all revisions or
 * return the current revision snapshot. No request body can provide a grant.
 */
export class HostRepoBroker {
  #server;
  #leases = new Map();
  #options;

  constructor(options) {
    this.#options = options;
    this.registry = options.registry ?? new RepoRegistry(options);
    this.ledger = options.ledger ?? new ExternalOperationLedger(this.registry.db);
  }

  createHttpServer() {
    return createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      this.#serve(req, res).catch(error => sendError(res, error, req.url === '/rpc/gh' || req.url === '/rpc/prod-deploy'));
    });
  }

  async start() {
    if (this.#server) throw new Error('仓库服务已经启动。');
    const server = this.#server = this.createHttpServer();
    try {
      await new Promise((done, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', done);
      });
      this.url = 'http://127.0.0.1:' + server.address().port;
      return this.url;
    } catch (error) { this.#server = undefined; throw error; }
  }

  gitUrl(repoId) { return this.url + '/git/' + encodeURIComponent(repoId) + '.git'; }

  async close() {
    this.#leases.clear();
    const server = this.#server;
    if (!server) return;
    await new Promise(done => server.close(done));
    this.#server = undefined;
    this.url = undefined;
  }

  issueLease(input) {
    const { checkPermit, ...data } = input;
    const lease = structuredClone(data);
    if (lease.repoRoles !== undefined) {
      const map = lease.repoRoles;
      if (!map || typeof map !== 'object' || Array.isArray(map)) throw denied();
      for (const [id, scope] of Object.entries(map)) {
        const role = typeof scope === 'string' ? scope : scope?.repoAccessRole ?? scope?.role;
        if (!identifier(id) || !['none', 'read-verify', 'branch-write', 'release-merge'].includes(role)) throw denied();
        for (const ref of [scope?.taskBranch, scope?.boundPrBranch]) if (ref != null && !identifier(ref)) throw denied();
      }
      if (lease.allowedRepoIds === undefined) lease.allowedRepoIds = Object.keys(map);
      else if (Array.isArray(lease.allowedRepoIds)) lease.allowedRepoIds = lease.allowedRepoIds.filter(id => Object.hasOwn(map, id));
    }
    lease.leaseId ??= lease.runId;
    if (![lease.orgId, lease.workRef, lease.runId, lease.assignmentId].every(identifier) ||
        !Number.isSafeInteger(lease.fence) || lease.fence < 0 ||
        !Number.isSafeInteger(lease.executionEpoch) || lease.executionEpoch < 0 ||
        !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt <= Date.now() || typeof checkPermit !== 'function' ||
        !identifier(lease.leaseId) || !Array.isArray(lease.allowedRepoIds) || !lease.allowedRepoIds.length ||
        !lease.allowedRepoIds.every(identifier)) throw denied();
    lease.allowedRepoIds = [...new Set(lease.allowedRepoIds)];
    for (const [key, value] of this.#leases) if (value.expiresAt <= Date.now()) this.#leases.delete(key);
    const token = randomBytes(32).toString('hex');
    this.#leases.set(token, { ...lease, checkPermit });
    return token;
  }

  revokeLease(token) { return this.#leases.delete(token); }

  #authorize(ctx, kind, targetRef, oid, base, details = {}, checkRelease = true) {
    const { token, lease, repo } = ctx;
    const { repoId, projectId } = repo;
    if (this.#leases.get(token) !== lease || lease.expiresAt <= Date.now() || !lease.allowedRepoIds.includes(repoId)) throw denied();
    const { orgId, workRef, runId, assignmentId, fence, executionEpoch } = lease;
    const binding = { orgId, workRef, runId, assignmentId, fence, executionEpoch, repoId, projectId };
    let live;
    try { live = lease.checkPermit({ ...binding, kind, targetRef, ...details }); }
    catch { throw denied(); }
    if (live?.then) { Promise.resolve(live).catch(() => {}); throw denied(); }
    if (live !== true && live?.notPausedOrStopped !== true) throw denied();
    if (live?.allowed === false || Object.keys(binding).some(key => live[key] !== undefined && live[key] !== binding[key])) throw denied();
    const currentRepo = this.registry.getProjectRepository(repoId);
    if (!currentRepo || currentRepo.updatedAt !== repo.updatedAt || currentRepo.credentialId !== repo.credentialId) throw denied();
    if (repo.credentialId) {
      const profile = this.registry.getCredentialProfile(repo.credentialId);
      if (!profile || ctx.accountRevision !== undefined && ctx.accountRevision !== profile.updatedAt) throw denied();
      ctx.accountRevision = profile.updatedAt;
    }
    const tree = this.#options.orgTreeNodes;
    const nodes = typeof tree === 'function' ? tree() : tree;
    const policy = nodes ? this.registry.resolveEffectiveOrgRepos(orgId, nodes).find(item => item.repoId === repoId)
      : this.registry.getOrgRepoPolicy(orgId, projectId) ?? lease.orgRepoPolicy;
    if (!policy) throw denied();
    const chain = [policy.parentChainGrant].filter(role => role != null);
    // An inherited login is read-only even with a prior write lease and a
    // registry using the project policy fallback without a live org tree.
    if (currentRepo.repoAccessRole != null) chain.push(currentRepo.repoAccessRole);
    if (lease.parentChainGrant != null) chain.push(...[lease.parentChainGrant].flat());
    if (policy.parentChainGrant == null && lease.parentChainGrant == null) throw denied();
    if (lease.orgRepoPolicy) chain.push(lease.orgRepoPolicy);
    const scope = lease.repoRoles?.[repoId];
    const grants = scope && typeof scope === 'object' ? scope : lease;
    if (grants === lease) {
      // A legacy top-level taskBranch is a CLI default. An explicit head
      // grant or per-repository taskBranch is a binding on every write.
      const { allowPush, allowedActions, draftOnly, baseBranch, headBranch, boundPrBranch } = lease;
      chain.push({ role: lease.repoAccessRole ?? policy.repoAccessRole,
        allowPush, allowedActions, draftOnly, baseBranch, headBranch, boundPrBranch });
    }
    const permit = lease.activeOperationPermit ?? { executionEpoch, topologyRevision: lease.topologyRevision,
      capabilityRevision: lease.capabilityRevision, repoGrantRevision: lease.repoGrantRevision, notPausedOrStopped: true };
    const request = { ...binding, kind, targetRef, ...details, userOriginGrant: grants.userOriginGrant,
      repoRoles: lease.repoRoles, repoGrant: lease.repoGrant,
      workBirthGrant: grants.workBirthGrant, birthRepoGrant: grants.birthRepoGrant,
      topologyRevision: lease.topologyRevision, capabilityRevision: lease.capabilityRevision, repoGrantRevision: lease.repoGrantRevision,
      parentChainGrant: chain, orgRepoPolicy: policy,
      protectedBranches: lease.protectedBranches, activeOperationPermit: permit, current: live === true ? permit : live };
    const decision = evaluateRepoPermission(request);
    if (!decision.allowed) {
      try {
        const result = this.#options.onDenied?.({ orgId, workRef, repoId, kind, targetRef,
          code: decision.code, effectiveRole: decision.effectiveRole });
        result?.catch?.(() => {});
      } catch {}
      throw new BrokerError(403, decision.reason, decision.code);
    }
    if (kind === 'prod_deploy' && decision.constraints?.draftOnly) throw denied();
    const release = kind === 'git_tag' || kind === 'gh_pr_merge' || kind === 'prod_deploy' || kind === 'git_push' &&
      evaluateRepoPermission({ ...request, parentChainGrant: [...chain, 'branch-write'] }).code === 'PROTECTED_BRANCH';
    const proofs = ctx.releases?.get(targetRef) ?? grants;
    const gate = release && checkRelease ? releaseGrant({ ...lease, verifiedGateReceipt: proofs.verifiedGateReceipt,
      humanReleaseGrant: proofs.humanReleaseGrant }, repo, kind, targetRef, oid, base, details.revision) : undefined;
    return { release, gate, approved: gate?.headSha, constraints: decision.constraints ?? {} };
  }

  async #beforeRelease(ctx, kind, targetRef, headSha, base, details = {}) {
    const { lease, repo } = ctx;
    const { release } = this.#authorize(ctx, kind, targetRef, headSha, base, details, false);
    if (!release || kind === 'git_tag') return;
    const { beforeRelease } = this.#options;
    const scope = lease.repoRoles?.[repo.repoId];
    const grants = scope && typeof scope === 'object' ? scope : lease;
    const receipt = grants.verifiedGateReceipt;
    if (receipt?.baseRef !== undefined && !identifier(receipt.baseRef)) throw releaseDenied();
    const { orgId, workRef, ticketId, assignmentId } = lease;
    const query = { orgId, ticketId, assignmentId, workRef, repoId: repo.repoId, repository: repo.slug,
      action: kind === 'prod_deploy' ? 'deploy' : 'merge', targetRef,
      prNumber: kind === 'git_push' ? receipt?.prNumber : Number(targetRef),
      baseRef: shortBranch(base?.ref ?? receipt?.baseRef), baseSha: base?.sha ?? receipt?.baseSha,
      headSha: headSha ?? receipt?.headSha, revision: details.revision,
      candidateTreeSha: details.candidateTreeSha ?? receipt?.candidateTreeSha, acceptanceSpecDigest: receipt?.acceptanceSpecDigest };
    let proofs = grants;
    if (beforeRelease !== undefined) {
      let result;
      try { result = await beforeRelease({ ...query }); }
      catch { throw releaseDenied(); }
      if (result !== true && result?.allowed !== true) throw releaseDenied();
      if (result.verifiedGateReceipt !== undefined || result.humanReleaseGrant !== undefined)
        proofs = { verifiedGateReceipt: result.verifiedGateReceipt, humanReleaseGrant: result.humanReleaseGrant };
    }
    (ctx.releases ??= new Map()).set(targetRef, structuredClone({
      verifiedGateReceipt: proofs.verifiedGateReceipt, humanReleaseGrant: proofs.humanReleaseGrant,
    }));
    const { gate } = this.#authorize(ctx, kind, targetRef, headSha, base, details);
    if (candidateFields.some(key => query[key] !== undefined && (key === 'baseRef'
      ? shortBranch(query[key]) !== shortBranch(gate[key]) : query[key] !== gate[key]))) throw releaseDenied();
    return Object.fromEntries(candidateFields.map(key => [key, gate[key]]));
  }

  async #deploy({ token, lease }, input, disconnected) {
    const { args, deployPermit } = input ?? {};
    const permit = deploymentPermits.get(deployPermit);
    if (!permit || permit.leaseToken !== token || permit.instanceId !== lease.orgId ||
        permit.ticketId !== lease.ticketId || permit.assignmentId !== lease.assignmentId ||
        !Array.isArray(args) || args.length !== 6 || args[0] !== '--repo-id' || args[1] !== permit.repoId ||
        args[2] !== '--pr' || args[3] !== String(permit.prNumber) ||
        args[4] !== '--revision' || args[5] !== permit.revision) throw denied();
    // Claim before awaiting inspection, so a replay cannot race the original.
    deploymentPermits.delete(deployPermit);
    const { repoId, prNumber, revision } = permit;
    const signal = AbortSignal.any([permit.signal, disconnected]);
    const { orgId, workRef, ticketId, assignmentId } = lease;
    const repo = this.registry.getProjectRepository(repoId);
    if (!repo) throw denied();
    const ctx = { token, lease, repo }, kind = 'prod_deploy', environment = 'production';
    const details = { revision }, targetRef = String(prNumber);
    const query = { orgId, workRef, ticketId, assignmentId, repoId, repository: repo.slug, prNumber, revision, environment,
      credentialId: repo.credentialId };
    const checkScope = () => this.#authorize(ctx, kind, targetRef, undefined, undefined, details, false);
    checkScope();
    const idempotencyKey = hash([kind, repoId, environment, workRef, revision]);
    this.ledger.assertNoInFlight({ kind, repoId, targetRef: environment, slug: repo.slug });
    signal.throwIfAborted();
    const prepareProduction = this.#options.prepareProduction ?? productionDeploymentOptions(this.#options).prepareProduction;
    const runner = prepareProduction ? await prepareProduction({ repo, orgId, signal, check: checkScope,
      profile: repo.credentialId && this.registry.getCredentialProfile(repo.credentialId), resolveToken: this.#options.resolveToken,
      credentials: this.#credentialOptions() }) : this.#options;
    const { deployProduction, inspectDeployedRelease } = runner;
    if (typeof deployProduction !== 'function' || typeof inspectDeployedRelease !== 'function') throw denied();
    const initial = await inspectDeployedRelease({ ...query, signal });
    const previous = productionRevision(initial, query);
    signal.throwIfAborted();
    if (!validOid(previous) || previous === revision) throw unresolved();
    const binding = await this.#beforeRelease(ctx, kind, targetRef, undefined, undefined, details);
    if (prepareProduction) await runner.verifyCandidate(query, binding, initial);
    const facts = { ...binding, repoId, slug: repo.slug, credentialId: repo.credentialId, environment, ticketId, prNumber,
      ...(positive(initial.accountId) && { accountId: initial.accountId }),
      ...(positive(initial.repositoryId) && { repositoryId: initial.repositoryId }),
      ...(prepareProduction && runner.identity) };
    const check = () => {
      signal.throwIfAborted();
      this.#authorize(ctx, kind, targetRef, binding.headSha, { ref: binding.baseRef, sha: binding.baseSha }, details);
      return true;
    };
    let submitted, send;
    const interrupted = () => {
      if (submitted && ['submitted', 'unknown'].includes(this.ledger.getOperation(submitted.operationId)?.state))
        this.ledger.markUnknown(submitted.operationId, { requireRemoteInspection: true });
    };
    signal.addEventListener('abort', interrupted, { once: true });
    try {
      try {
        // The native one-shot permit runs this callback synchronously under
        // LaunchLock. The durable submitted claim precedes the actual send.
        permit.launch(() => {
          const lock = this.#options.launchLock;
          if (lock && !lock.db?.isTransaction) throw denied();
          check();
          const op = this.#prepare(ctx, kind, environment, { ...facts, revision: previous },
            { ...facts, revision }, idempotencyKey, environment);
          submitted = this.ledger.markSubmitted(op.operationId, check);
          send = deployProduction({ ...query, ...binding, operationId: submitted.operationId,
            expectedBefore: structuredClone(submitted.expectedBefore), expectedAfter: structuredClone(submitted.expectedAfter), signal },
          { recordDeploymentId: id => this.ledger.recordDeploymentId(submitted.operationId, id) });
        });
        if (!submitted) throw denied();
        const receipt = await send;
        const deploymentId = receipt?.deploymentId ?? (productionTarget(receipt) ? receipt.id : undefined);
        if (deploymentId != null) {
          if ([receipt.operationId, receipt.payload?.operationId].some(id => id != null && id !== submitted.operationId) ||
              receipt.environment != null && receipt.environment !== environment ||
              receipt.sha != null && receipt.sha !== revision) throw unresolved();
          this.ledger.recordDeploymentId(submitted.operationId, deploymentId);
        }
        check();
      } finally {
        if (submitted) this.ledger.clearSending(submitted.operationId);
      }
      const settled = await this.ledger.reconcileDeployOperation(submitted.operationId, {
        observers: { inspectProductionDeployment: productionDeploymentObserver(inspectDeployedRelease) },
      });
      if (settled.state !== 'observed') throw unresolved();
      return { code: 0, stdout: JSON.stringify({ operationId: settled.operationId, revision }) + '\n' };
    } catch (error) {
      interrupted();
      throw error;
    } finally { signal.removeEventListener('abort', interrupted); }
  }

  #deploymentObservers() {
    if (!this.#options.inspectDeployedRelease) return;
    return { inspectProductionDeployment: productionDeploymentObserver(this.#options.inspectDeployedRelease) };
  }

  async #openDeploymentReader(op, { signal }) {
    const { orgId, expectedAfter: after } = op;
    const resolveRegistry = this.#options.resolveRegistry ?? this.#options.registryFor;
    const registry = resolveRegistry ? await resolveRegistry(orgId) : this.registry;
    const repo = registry?.getProjectRepository(op.repoId);
    if (!identifier(op.operationId) || !repo?.credentialId || repo.repoId !== op.repoId ||
        repo.slug !== after.slug || repo.credentialId !== after.credentialId ||
        op.environment !== 'production' || after.environment !== op.environment ||
        !resolveRegistry && this.#options.orgId && this.#options.orgId !== orgId) return;
    const profile = registry.getCredentialProfile(repo.credentialId);
    const check = () => {
      if (!isDeepStrictEqual(repo, registry.getProjectRepository(op.repoId)) ||
          !isDeepStrictEqual(profile, registry.getCredentialProfile(repo.credentialId))) throw denied();
    };
    const client = await prepareGithubProduction({ repo, profile, orgId, signal, check, readOnly: true,
      resolveToken: this.#options.resolveToken, credentials: this.#credentialOptions() });
    if (client.identity.accountId !== after.accountId || client.identity.repositoryId !== after.repositoryId) return;
    // Use the same stable read and operation comparison as cold-start recovery.
    return client.read;
  }

  async #serve(req, res) {
    if (req.socket.localAddress !== '127.0.0.1' ||
        req.headers.host !== '127.0.0.1:' + req.socket.localPort || req.headers.origin) throw denied();
    const token = tokenFrom(req.headers.authorization), lease = this.#leases.get(token);
    if (!lease || lease.expiresAt <= Date.now()) throw new BrokerError(401, '任务的仓库访问许可无效或已过期。');
    if (req.url === '/rpc/prod-deploy' && req.method === 'POST') {
      let input;
      try { input = JSON.parse(await readBody(req, 4096)); }
      catch { throw invalid(); }
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      const result = await this.#deploy({ token, lease }, input, disconnected.signal);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.url === '/rpc/gh' && req.method === 'POST') {
      let input;
      try { input = JSON.parse(await readBody(req, 256 * 1024)); }
      catch { throw invalid(); }
      if (!Array.isArray(input?.args) || input.args.some(arg => typeof arg !== 'string')) throw invalid();
      const args = input.args;
      const index = args.findIndex(repoFlag);
      const selector = index < 0
        ? !input.repoId && args[0] === 'pr' && pullUrl.exec(args[2])?.[1]
        : args[index].split('=')[1] ?? args[index + 1];
      const repos = lease.allowedRepoIds.map(id => this.registry.getProjectRepository(id)).filter(Boolean);
      const candidates = repos.filter(r => selector ? r.slug.toLowerCase() === selector.toLowerCase()
        : !input.repoId || r.repoId === input.repoId);
      if (selector && candidates.length !== 1) throw denied();
      const repo = candidates.length === 1 ? candidates[0] : candidates.find(r => r.isDefault);
      if (!repo || candidates.length > 1 && candidates.filter(r => r.isDefault).length !== 1) throw denied();
      const ctx = { token, lease, repo };
      const { constraints } = this.#authorize(ctx, 'gh_read');
      const result = await this.#gh(ctx, parseGh(args, repo, lease, constraints), constraints);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    const match = /^\/git\/([^/?#]+)\.git\/(?:info\/refs\?service=(git-upload-pack|git-receive-pack)|(git-upload-pack|git-receive-pack))$/.exec(req.url);
    if (!match) throw invalid();
    const advertise = !!match[2], service = match[2] ?? match[3], repoId = decodeURIComponent(match[1]);
    if (req.method !== (advertise ? 'GET' : 'POST') || !lease.allowedRepoIds.includes(repoId)) throw denied();
    const repo = this.registry.getProjectRepository(repoId);
    if (!repo) throw denied();
    const ctx = { token, lease, repo };
    const receive = service === 'git-receive-pack';
    const check = () => this.#authorize(ctx, receive ? 'git-receive-advertise' : 'git-upload-pack');
    check();
    if (!advertise && req.headers['content-type']?.split(';')[0].trim() !== 'application/x-' + service + '-request')
      throw invalid();
    const body = advertise ? undefined : await readBody(req, maxBody);
    // Git remote-curl probes auth with a single flush before chunked RPCs.
    // A leading flush with trailing data is never a probe.
    if (body?.length === 4 && body.equals(Buffer.from('0000'))) {
      check();
      res.writeHead(200, { 'Content-Type': 'application/x-' + service + '-result' });
      res.end();
      return;
    }
    const protocol = ['version=1', 'version=2'].includes(req.headers['git-protocol']) ? req.headers['git-protocol'] : undefined;
    const request = { service, advertise, body, protocol };
    const parsed = receive && !advertise ? parseUpdates(body) : null;
    if (parsed) for (const update of parsed.updates) this.#verifyRef(ctx, update, !this.#options.beforeRelease);
    let response;
    if (parsed) response = await this.#push(ctx, request, parsed);
    else {
      const upstream = await this.#connect(repo, this.registry, lease.orgId);
      check();
      response = await upstream.send(request);
    }
    res.writeHead(200, { 'Content-Type': 'application/x-' + service + (advertise ? '-advertisement' : '-result') });
    res.end(response);
  }

  // Local paths, credentials and custom transports come only from the host.
  // Never forward incoming auth, cookies, query strings, or redirect responses.
  #credentialOptions() {
    const { secretResolver, fetch, apiBaseUrl, ghHandler, credentialOptions } = this.#options;
    return { secretResolver, fetch, apiBaseUrl, ghHandler, ...credentialOptions, host: 'github.com' };
  }

  async #connect(repo, registry, orgId) {
    const { localUpstream, upstream, resolveToken } = this.#options;
    const local = typeof localUpstream === 'function' ? await localUpstream(repo) : localUpstream;
    if (local) {
      const path = local instanceof URL || String(local).startsWith('file:') ? fileURLToPath(local) : local;
      if (!isAbsolute(path)) throw denied();
      return { path, send: request => localGit({ ...request, path }) };
    }
    if (upstream) return { send: async request => {
      const result = await upstream({ ...request, repo, orgId });
      if (result?.status != null && result.status !== 200) throw gitFailure();
      return Buffer.from(result?.body ?? result);
    } };
    const profile = repo.credentialId ? registry.getCredentialProfile(repo.credentialId) : null;
    if (repo.credentialId && !profile) throw denied();
    const credential = resolveToken ? await resolveToken(repo, profile, { orgId })
      : profile ? await resolveCredentialToken(profile, this.#credentialOptions()) : null;
    const secret = typeof credential === 'string' ? credential : credential?.token;
    if (profile && !identifier(secret) || credential?.host && credential.host !== 'github.com' ||
        profile && credential?.accountLogin && credential.accountLogin.toLowerCase() !== profile.accountLogin.toLowerCase())
      throw denied();
    const auth = secret ? 'Basic ' + Buffer.from('x-access-token:' + secret).toString('base64') : null;
    return { send: async ({ advertise, service, body, protocol }) => {
      const headers = { Accept: 'application/x-' + service + (advertise ? '-advertisement' : '-result') };
      if (auth) headers.Authorization = auth;
      if (protocol) headers['Git-Protocol'] = protocol;
      if (!advertise) headers['Content-Type'] = 'application/x-' + service + '-request';
      const url = 'https://github.com/' + repo.slug + '.git/' + (advertise ? 'info/refs?service=' + service : service);
      const response = await (this.#credentialOptions().fetch ?? globalThis.fetch)(url, { method: advertise ? 'GET' : 'POST', headers, body,
        redirect: 'error', signal: AbortSignal.timeout(180000) });
      if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== headers.Accept) {
        await response.body?.cancel();
        throw gitFailure();
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (auth && (bytes.includes(auth.slice(6)) || bytes.includes(secret))) throw gitFailure();
      return bytes;
    } };
  }

  #verifyRef(ctx, { ref, oldOid, newOid }, checkRelease = true) {
    const tag = ref.startsWith('refs/tags/');
    if (tag && !zero.test(oldOid)) throw denied();
    const scope = ctx.lease.repoRoles?.[ctx.repo.repoId];
    if (ref.startsWith('refs/heads/sj/') && (scope?.taskBranch || scope?.boundPrBranch) &&
        shortBranch(ref) !== shortBranch(repoTaskBranch(ctx.lease, ctx.repo.repoId))) throw denied();
    const { release } = this.#authorize(ctx, tag ? 'git_tag' : 'git_push', ref, newOid,
      { ref, sha: oldOid }, {}, checkRelease);
    if (!tag && release) {
      if (zero.test(oldOid)) throw releaseDenied();
      ctx.protectedRefs ??= new Map();
      if (!ctx.protectedRefs.has(ref)) ctx.protectedRefs.set(ref, undefined);
    }
    return true;
  }

  // Resolve any stale claim before reading the new preconditions. This also
  // settles a previous create/merge whose success changed those conditions.
  // The synchronous prepare/submit pair below still fences racing senders.
  async #recoverRetry({ lease, repo }, kind, targetRef, key, previousDigests = [], expectedAfter = {}) {
    const operationKey = digest => hash([lease.orgId, lease.workRef, repo.repoId, kind, targetRef, digest]);
    const idempotencyKey = operationKey(key);
    const previousKeys = previousDigests.map(operationKey).filter(previous => previous !== idempotencyKey);
    const retry = { idempotencyKey, previousKeys, leaseId: lease.leaseId };
    const conflicts = this.ledger.getConflictingUnresolvedOperations({ ...retry, repoId: repo.repoId, slug: repo.slug,
      kind, targetRef, expectedAfter, orgId: lease.orgId, workRef: lease.workRef });
    // Only our own matching, unsent intent can be retired. Submitted writes
    // are shared across aliases and must each be read with their own account.
    await this.ledger.reconcilePendingOperations({ activeLeaseIds: this.#activeLeaseIds(), orgId: lease.orgId, retry });
    const recovered = [];
    for (const row of conflicts) {
      recovered.push(await this.ledger.reconcileOperation(row.operationId, op => this.#probeOperation(op)));
    }
    if (previousKeys.some(previous => this.ledger.getOperationByKey(previous))) throw unresolved();
    if (recovered.some(op => ['unknown', 'submitted', 'conflict'].includes(op.state) ||
        op.idempotencyKey === idempotencyKey && op.state === 'observed')) throw unresolved();
    return idempotencyKey;
  }

  #prepare({ lease, repo }, kind, targetRef, before, after, idempotencyKey, environment) {
    const { orgId, workRef, runId, assignmentId, executionEpoch } = lease;
    const authorityRevision = lease.authorityRevision ?? lease.repoGrantRevision ?? lease.capabilityRevision ??
      lease.activeOperationPermit?.capabilityRevision;
    try {
      const op = this.ledger.prepareOperation({ orgId, workRef, runId, assignmentId, executionEpoch, authorityRevision,
        leaseId: lease.leaseId, environment,
        repoId: repo.repoId, kind, targetRef, expectedBefore: before, expectedAfter: after, idempotencyKey });
      if (op.state !== 'prepared') throw unresolved();
      return op;
    } catch (error) {
      if (error.code === 'OPERATION_IN_FLIGHT') throw error;
      if (error.code === 'CANDIDATE_CLAIMED') throw denied();
      if (error.code === 'RECONCILE_REQUIRED') throw unresolved();
      throw new BrokerError(409, '这次操作与已有记录重复或冲突，请先核对原任务。');
    }
  }

  #uncertain(ops) {
    for (const { operationId } of ops) {
      if (this.ledger.getOperation(operationId)?.state === 'submitted') this.ledger.markUnknown(operationId);
    }
  }

  async #hub(repo, upstream) {
    return await this.#options.resolveBareHubPath?.({ ...repo }) ?? repo.bareHubPath ?? upstream.path;
  }

  async #push(ctx, request, { updates, pack, reportStatus, atomic, sideband }) {
    const { repo, lease } = ctx;
    const needsProof = updates.filter(({ ref, oldOid }) => ctx.protectedRefs?.has(ref) ||
      !zero.test(oldOid) && !ref.startsWith('refs/heads/sj/') &&
      shortBranch(ref) !== shortBranch(repoBoundBranch(lease, repo.repoId)));
    const check = () => this.#authorize(ctx, 'git-upload-pack');
    const keys = new Map();
    for (const { ref, oldOid, newOid } of updates) {
      keys.set(ref, await this.#recoverRetry(ctx, 'git_push', ref, [oldOid, newOid]));
    }
    const upstream = await this.#connect(repo, this.registry, lease.orgId);
    const list = async () => advertisedRefs(await upstream.send({ service: 'git-upload-pack', advertise: true }));
    check();
    const before = await list();
    for (const { ref, oldOid } of updates) {
      if ((before.get(ref) ?? null) !== (zero.test(oldOid) ? null : oldOid))
        throw new BrokerError(409, '远端分支已经变化，请先同步再提交。');
    }
    if (needsProof.length) await fastForward(await this.#hub(repo, upstream), pack, needsProof, upstream, before, check,
      ctx.protectedRefs);
    const base = 'refs/heads/' + shortBranch(repo.defaultBranch);
    const expectedBase = updates.find(u => u.ref === base)?.newOid ?? before.get(base) ?? null;
    const facts = (ref, oid, baseSha) => ({ slug: repo.slug, credentialId: repo.credentialId,
      ref, headSha: oid, base, baseSha });
    for (const { ref, oldOid, newOid } of updates) {
      if (!ctx.protectedRefs?.has(ref)) continue;
      const candidateTreeSha = ctx.protectedRefs.get(ref);
      if (!validOid(candidateTreeSha)) throw releaseDenied();
      await this.#beforeRelease(ctx, 'git_push', ref, newOid, { ref, sha: oldOid }, { candidateTreeSha });
    }
    const prepared = updates.map(update => {
      const { ref, newOid } = update;
      this.#verifyRef(ctx, update);
      return this.#prepare(ctx, 'git_push', ref, facts(ref, before.get(ref) ?? null, before.get(base) ?? null),
        facts(ref, newOid, expectedBase), keys.get(ref));
    });
    const submitted = this.ledger.markSubmittedBatch(prepared.map(op => op.operationId),
      op => this.#verifyRef(ctx, updates.find(update => update.ref === op.targetRef)));
    try {
      let bytes, report;
      try {
        bytes = await upstream.send(request);
        report = reportStatus ? pushReport(bytes) : new Map();
        if (report.size && (report.size !== submitted.length || submitted.some(op => !report.has(op.targetRef))))
          throw gitFailure();
        if (report.size) this.ledger.recordRefOutcomes(submitted.map(({ operationId, targetRef }) => {
          const details = report.get(targetRef);
          return { operationId, targetRef, outcome: details.status === 'ok' ? 'succeeded' : 'failed',
            details: { ...details, atomic } };
        }));
      } finally {
        this.ledger.clearSending(submitted.map(op => op.operationId));
      }
      const rejected = [...report.values()].filter(item => item.status === 'ng').length;
      const mixed = rejected > 0 && rejected < submitted.length;
      if (rejected === submitted.length) return bytes;
      let actual;
      try { actual = await list(); }
      catch (error) {
        this.#uncertain(submitted);
        if (mixed && !atomic) return bytes;
        throw error;
      }
      const accepted = [];
      for (const op of submitted) {
        const ref = op.targetRef;
        if (report.get(ref)?.status === 'ng') continue;
        const state = facts(ref, actual.get(ref) ?? null, actual.get(base) ?? null);
        const settled = await this.ledger.reconcileOperation(op.operationId, () => state);
        if (settled.state === 'observed') accepted.push(ref);
      }
      // The client's original per-ref report is authoritative about ng. Never
      // replace a non-atomic partial success with a generic transport error.
      if (mixed && !atomic) return bytes;
      if (accepted.length !== submitted.length) throw unresolved();
      if (reportStatus && !report.size) {
        const status = Buffer.concat([packet('unpack ok\n'), ...accepted.map(ref => packet('ok ' + ref + '\n')), Buffer.from('0000')]);
        if (!sideband) return status;
        const frames = [];
        for (let i = 0; i < status.length; i += maxPacket - 5) {
          const chunk = status.subarray(i, i + maxPacket - 5);
          frames.push(Buffer.from((chunk.length + 5).toString(16).padStart(4, '0') + '\x01'), chunk);
        }
        return Buffer.concat([...frames, Buffer.from('0000')]);
      }
      return bytes;
    } catch (error) { this.#uncertain(submitted); throw error; }
  }

  #activeLeaseIds() {
    return new Set([...this.#leases.values()]
      .filter(lease => lease.expiresAt > Date.now()).map(lease => lease.leaseId));
  }

  // Startup and per-request recovery use the same read-only observer.
  async reconcilePendingOperations(options = {}) {
    const resolveRegistry = this.#options.resolveRegistry ?? this.#options.registryFor;
    const results = await this.ledger.reconcilePendingOperations({
      activeLeaseIds: options.activeLeaseIds ?? this.#activeLeaseIds(),
      orgId: options.orgId ?? (resolveRegistry ? undefined : options.retry?.orgId ?? this.#options.orgId),
      workRef: options.workRef, retry: options.retry,
      probeOperation: op => op.kind === 'prod_deploy' ? undefined : this.#probeOperation(op, options.probeOperation),
      ...(this.#options.inspectDeployedRelease && { observers: this.#deploymentObservers(), broker: this,
        secretResolver: this.#options.secretResolver }),
    });
    // A generic Git/PR probe cannot settle an interrupted deployment. Reuse
    // the ledger's deployment-specific compare-and-set without changing how
    // concurrently submitted GitHub writes are reconciled.
    if (!this.#options.inspectDeployedRelease && !this.#options.deployProduction) {
      for (const [i, row] of results.entries()) {
        if (row.kind !== 'prod_deploy' || !['submitted', 'unknown'].includes(row.state)) continue;
        results[i] = await this.ledger.reconcileDeployOperation(row.operationId, {
          openDeploymentReader: this.#openDeploymentReader.bind(this),
        });
      }
    }
    return results;
  }

  async #probeOperation(op, probe = this.#options.probeOperation) {
    // An organization-specific registry may select a different account
    // for the same repoId. Missing access is not remote divergence.
    const unavailable = { unavailable: true };
    const { resolveRegistry = this.#options.registryFor, orgId } = this.#options;
    const registry = resolveRegistry ? await resolveRegistry(op.orgId) : this.registry;
    const repo = registry?.getProjectRepository(op.repoId);
    if (!repo) return unavailable;
    for (const facts of [op.expectedBefore, op.expectedAfter]) {
      if (facts.slug && facts.slug.toLowerCase() !== repo.slug.toLowerCase() ||
          Object.hasOwn(facts, 'credentialId') && facts.credentialId !== repo.credentialId)
        return unavailable;
    }
    const profile = repo.credentialId && registry.getCredentialProfile(repo.credentialId);
    if (repo.credentialId && !profile) return unavailable;
    if (!resolveRegistry && orgId && orgId !== op.orgId) {
      // A department's own connection can only stand in for the original
      // one when it is explicitly the same account and has repository access.
      if (!profile || ![op.expectedBefore, op.expectedAfter].some(facts => facts.credentialId === profile.id))
        return unavailable;
      const tree = this.#options.orgTreeNodes;
      const nodes = typeof tree === 'function' ? tree() : tree;
      const policy = nodes ? registry.resolveEffectiveOrgRepos(orgId, nodes).find(item => item.repoId === op.repoId)
        : registry.getOrgRepoPolicy(orgId, repo.projectId);
      if (!policy || policy.repoAccessRole === 'none' ||
          policy.boundRepoIds && !policy.boundRepoIds.includes(op.repoId)) return unavailable;
    }
    const result = probe ? await probe(op) : op.kind === 'git_push' ? await this.#probeGit(op, repo, registry)
      : op.kind.startsWith('gh_') ? await this.#probeGh(op, repo, profile) : undefined;
    // Never settle a write from reads spanning a change of repository or login.
    const current = registry.getProjectRepository(repo.repoId);
    if (current?.updatedAt !== repo.updatedAt || current.credentialId !== repo.credentialId ||
        profile && registry.getCredentialProfile(profile.id)?.updatedAt !== profile.updatedAt) return unavailable;
    return result;
  }

  async #probeGit(op, repo, registry) {
    const { targetRef: ref, expectedBefore: before, expectedAfter: after } = op;
    const oid = (facts, key) => typeof facts === 'string' ? facts :
      Object.hasOwn(facts, 'headSha') ? facts.headSha : facts[key] ?? facts.sha ?? facts.candidateSha;
    const old = oid(before, 'beforeSha'), candidate = oid(after, 'afterSha');
    if (!objectId.test(candidate) || after.ref && after.ref !== ref || before.ref && before.ref !== ref) return;
    const upstream = await this.#connect(repo, registry, op.orgId);
    const refs = advertisedRefs(await upstream.send({ service: 'git-upload-pack', advertise: true }));
    const tip = refs.get(ref) ?? null;
    const base = after.base ?? before.base ?? 'refs/heads/' + shortBranch(repo.defaultBranch);
    const baseSha = refs.get(base.startsWith('refs/') ? base : 'refs/heads/' + base) ?? null;
    let applied = tip === candidate;
    if (!applied && tip && tip !== old && ref.startsWith('refs/heads/')) {
      applied = await withObjectStore(await this.#hub(repo, upstream), tip, async hub => {
        await loadTip(hub, tip, upstream, () => {});
        return await hasCommit(hub, candidate) && await isAncestor(hub, candidate, tip);
      });
    }
    if (applied && (ref === base || after.baseSha === undefined || after.baseSha === baseSha))
      return { status: 'reconciled_applied', ref, headSha: tip, baseSha };
    if (!applied && (tip === old || tip === null && typeof old === 'string' && zero.test(old)) &&
        (before.baseSha === undefined || before.baseSha === baseSha))
      return { status: 'reconciled_not_applied', ref, headSha: tip, baseSha };
    return { status: 'conflict', ref, headSha: tip, baseSha };
  }

  async #readGh(repo, profile, path, ctx, orgId = ctx?.lease.orgId) {
    const beforeExecute = ctx ? () => this.#authorize(ctx, 'gh_read') : undefined;
    beforeExecute?.();
    const args = ['api', path, '--method', 'GET'];
    const raw = this.#options.ghExecutor
      ? await this.#options.ghExecutor({ kind: 'gh_read', repo: { ...repo }, args, orgId })
      : await runHostGhCommand(profile, args, { ...this.#credentialOptions(), beforeExecute });
    const result = publicResult(raw);
    if (result.code) throw gitFailure();
    return JSON.parse(result.stdout);
  }

  async #probeGh(op, repo, profile) {
    const facts = op.expectedAfter, root = 'repos/' + repo.slug;
    const read = path => this.#readGh(repo, profile, path, undefined, op.orgId);
    const [user, origin] = await Promise.all([read('user'), read(root)]);
    if (!Number.isSafeInteger(user.id) || !Number.isSafeInteger(origin.id) ||
        origin.full_name?.toLowerCase() !== repo.slug.toLowerCase() ||
        profile && user.login?.toLowerCase() !== profile.accountLogin.toLowerCase() ||
        facts.accountId != null && facts.accountId !== user.id ||
        facts.repositoryId != null && facts.repositoryId !== origin.id) return;
    const head = facts.headRef ?? facts.head, sha = facts.headSha ?? facts.afterSha ?? facts.candidateSha;
    const hasMarker = row => identifier(facts.marker) && row.body?.split(/\r?\n/).includes(facts.marker);
    const conflict = { status: 'conflict' };
    // Consume complete pages before concluding absence. A failed or truncated
    // read never authorizes replay of a non-idempotent action.
    async function matches(path, predicate) {
      const found = [];
      for (let page = 1; page <= 100; page++) {
        const rows = await read(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
        if (!Array.isArray(rows) || rows.length > 100) throw gitFailure();
        found.push(...rows.filter(predicate));
        if (rows.length < 100) return found;
      }
      throw gitFailure();
    }
    const settled = (applied, evidence) => ({
      status: applied ? 'reconciled_applied' : 'reconciled_not_applied', evidence,
    });
    const branchesUnchanged = async (pinBase = true) => {
      if (!head || !sha || !facts.base || !facts.baseSha) return false;
      const pins = [[head, sha]];
      if (pinBase) pins.push([facts.base, facts.baseSha]);
      for (const [name, expected] of pins) {
        const live = await read(root + '/branches/' + encodeURIComponent(name));
        if (live.name !== name || live.commit?.sha !== expected) return false;
      }
      return true;
    };
    if (op.kind === 'gh_release') {
      const tag = (facts.tag ?? op.targetRef).replace(/^refs\/tags\//, '');
      const releases = await matches(root + '/releases', row => row.tag_name === tag);
      if (releases.length > 1) return conflict;
      const [release] = releases;
      if (!release) return op.expectedBefore.exists === false && origin.permissions?.push === true
        ? settled(false, { tag }) : undefined;
      if (release.author?.id !== user.id || facts.marker && !hasMarker(release)) return conflict;
      if (!sha && !facts.marker) return;
      if (sha && release.target_commitish !== sha &&
          (await read(root + '/commits/' + encodeURIComponent(tag))).sha !== sha) return conflict;
      return settled(true, { tag });
    }
    const created = op.kind === 'gh_pr_create';
    const comment = facts.action === 'comment' || op.kind === 'gh_pr_comment';
    let number = op.result?.number ?? facts.number ?? (!created && /^\d+$/.test(op.targetRef) ? Number(op.targetRef) : null);
    if (created && !number) {
      if (!facts.marker || !head) return;
      const found = await matches(root + '/pulls?state=all&head=' + encodeURIComponent(repo.slug.split('/')[0] + ':' + head), hasMarker);
      if (found.length > 1) return conflict;
      // A missing PR in a list does not prove the POST never reached GitHub.
      // Require an independent commit lookup and the original live branches.
      if (!found.length && objectId.test(sha) && op.expectedBefore.applied === false &&
          facts.accountId === user.id && facts.repositoryId === origin.id && await branchesUnchanged()) {
        const linked = await matches(root + '/commits/' + sha + '/pulls', row =>
          hasMarker(row) || row.head?.ref === head && row.head?.repo?.id === origin.id);
        if (!linked.length) return settled(false, { headSha: sha, baseSha: facts.baseSha });
        return;
      }
      number = found[0]?.number;
    }
    if (!Number.isSafeInteger(number) || number <= 0) return;
    const pull = await read(root + '/pulls/' + number);
    if (pull.number !== number || pull.base?.repo?.id !== origin.id || !pull.head?.sha) return;
    if (sha && sha !== pull.head.sha || head && head !== pull.head.ref ||
        op.kind !== 'gh_pr_merge' && pull.head.repo?.id !== origin.id) return conflict;
    if (op.kind === 'gh_pr_merge') {
      if (!sha || facts.base && facts.base !== pull.base.ref) return;
      if (pull.merged === true && pull.merge_commit_sha) return settled(true, { number, mergeSha: pull.merge_commit_sha });
      if (pull.state === 'open' && pull.merged === false && facts.baseSha && facts.baseSha === pull.base.sha)
        return settled(false, { number });
      return conflict;
    }
    if (created) {
      // A continuation records the existing number before submission.
      // Its extras do not depend on the destination branch's current tip.
      const continuation = facts.number === number;
      if (!hasMarker(pull) || pull.user?.id !== user.id || pull.state !== 'open' ||
          facts.draft !== undefined && facts.draft !== pull.draft || facts.base !== pull.base.ref ||
          !continuation && facts.baseSha !== pull.base.sha || !sha || !head) return conflict;
      if (!await branchesUnchanged(!continuation)) return conflict;
      if (Object.keys(missingPullExtras(op.requestPayload, pull, user.login)).length)
        return { status: 'pr_extras_missing', evidence: { number } };
      return settled(true, { number });
    }
    if (comment) {
      if (!facts.marker) return;
      const found = await matches(root + '/issues/' + number + '/comments', hasMarker);
      if (!found.length) {
        const prior = op.expectedBefore;
        if (prior.applied === false && Number.isSafeInteger(prior.comments) && pull.comments === prior.comments &&
            prior.updatedAt && pull.updated_at === prior.updatedAt && pull.state === 'open' &&
            sha === pull.head.sha && prior.baseSha === pull.base.sha) return settled(false, { number });
        return;
      }
      const [entry] = found;
      if (found.length !== 1 || entry.user?.id !== user.id || !entry.issue_url?.endsWith('/issues/' + number)) return conflict;
      return settled(true, { number });
    }
    if (['edit', 'ready', 'close'].includes(facts.action) && facts.changes?.length && sha) {
      if (facts.action === 'close' && pull.merged !== false) return pull.merged ? conflict : undefined;
      const values = facts.changes.map(change => editValue(pull, change));
      if (values.every((value, i) => value === facts.changes[i].after)) return settled(true, { number });
      if (pull.state === 'open' && values.every((value, i) => value === facts.changes[i].before))
        return settled(false, { number });
      return conflict;
    }
  }

  async #gh(ctx, command, constraints) {
    const { repo, lease } = ctx;
    const { kind, args } = command;
    if (kind !== 'gh_read') {
      const earlyAction = args[1], earlyKind = 'gh_pr_' + earlyAction;
      if (constraints.allowedActions && !constraints.allowedActions.includes(earlyKind) ||
          constraints.draftOnly && (earlyAction === 'ready' || earlyAction === 'merge')) {
        this.#authorize(ctx, earlyKind, command.targetRef, undefined, undefined, {}, false);
        throw denied();
      }
    }
    const root = 'repos/' + repo.slug;
    const profile = repo.credentialId && this.registry.getCredentialProfile(repo.credentialId);
    const read = path => this.#readGh(repo, profile, path, ctx);
    const task = constraints.headBranch ?? shortBranch(repoTaskBranch(lease, repo.repoId));
    const checkHead = head => {
      if (!task || typeof head !== 'string' || shortBranch(head) !== task) throw denied();
    };
    // Bind a branch selector to one pull in the selected repository before
    // deriving a key or marker. Never ask the provider to resolve it again
    // at send time, when the branch might identify a different pull.
    let targetRef = command.targetRef, selectedHead;
    if ((kind === 'gh_pr_edit' || kind === 'gh_pr_merge') && !/^\d+$/.test(targetRef)) {
      selectedHead = shortBranch(targetRef);
      if (kind === 'gh_pr_edit') checkHead(selectedHead);
      const matches = await read(root + '/pulls?state=open&head=' + encodeURIComponent(repo.slug.split('/')[0] + ':' + selectedHead));
      if (!Array.isArray(matches) || matches.length !== 1) throw denied();
      const [pull] = matches;
      if (!Number.isSafeInteger(pull?.number) || pull.number < 1 ||
          pull.state != null && pull.state !== 'open' || pull.head?.ref != null && pull.head.ref !== selectedHead ||
          pull.head?.repo?.full_name != null && pull.head.repo.full_name.toLowerCase() !== repo.slug.toLowerCase()) throw denied();
      targetRef = args[2] = String(pull.number);
    }
    const custom = this.#options.ghExecutor;
    if (kind === 'gh_read') {
      const raw = custom ? await custom({ args: [...args], kind, targetRef, repo: { ...repo } })
        : await runHostGhCommand(profile, args, { ...this.#credentialOptions(),
          beforeExecute: () => this.#authorize(ctx, kind, targetRef) });
      this.#authorize(ctx, kind, targetRef);
      return publicResult(raw, [ctx.token]);
    }
    const action = args[1], permissionKind = 'gh_pr_' + action;
    if (action !== 'create') this.ledger.assertNoInFlight({ repoId: repo.repoId, slug: repo.slug, kind, targetRef });
    const flag = name => {
      const values = args.filter(arg => arg.startsWith(name + '='));
      if (values.length > 1) throw invalid();
      return values[0]?.slice(name.length + 1);
    };
    let before, after, checkedBase, plan;
    const details = { baseRef: flag('--base') };
    if (action === 'create') {
      Object.assign(details, { headBranch: targetRef, baseBranch: details.baseRef ?? repo.defaultBranch,
        draft: args.includes('--draft') });
    } else if (constraints.headBranch || constraints.baseBranch || constraints.draftOnly) {
      // A requested --base says nothing about the PR's current destination.
      // Check both, including the live draft flag, before allowing a mutation.
      if (custom) plan = await this.#options.prepareGh?.({ repo: { ...repo }, args: [...args], kind, targetRef });
      const pull = plan?.expectedBefore ?? await read(root + '/pulls/' + targetRef);
      if (!plan?.expectedBefore && pull.number !== Number(targetRef)) throw denied();
      const head = pull.headRefName ?? pull.headRef ?? pull.head?.ref ?? pull.head;
      const base = pull.baseRefName ?? pull.baseRef ?? pull.base?.ref ?? pull.base;
      if (constraints.baseBranch && !identifier(base) || constraints.headBranch && !identifier(head)) throw denied();
      Object.assign(details, { headBranch: head, baseBranch: base, draft: pull.draft ?? pull.isDraft });
    }
    const initial = this.#authorize(ctx, permissionKind, targetRef, undefined, undefined, details,
      !this.#options.beforeRelease);
    let approved = initial.approved;
    const checkWrite = () => this.#authorize(ctx, permissionKind, targetRef, approved, checkedBase, details);
    if (kind === 'gh_pr_merge') {
      if (!approved) {
        if (custom && !plan && this.#options.prepareGh)
          plan = await this.#options.prepareGh({ repo: { ...repo }, args: [...args], kind, targetRef });
        const scope = lease.repoRoles?.[repo.repoId] ?? lease;
        const pull = custom ? plan?.expectedBefore : await read(root + '/pulls/' + targetRef);
        approved = pull?.head?.sha ?? pull?.headSha ?? scope.verifiedGateReceipt?.headSha;
        if (!validOid(approved)) throw releaseDenied();
      }
      const pins = args.filter(s => s.startsWith('--match-head-commit='));
      if (pins.length > 1 || pins.some(pin => pin !== '--match-head-commit=' + approved)) throw denied();
      if (!pins.length) {
        const flags = args.slice(3, -2).concat('--match-head-commit=' + approved);
        flags.sort((a, b) => a.split('=', 1)[0].localeCompare(b.split('=', 1)[0], 'en'));
        args.splice(3, args.length - 5, ...flags);
      }
    }
    const digest = hash(args);
    // Older versions saved the numeric target but hashed the original
    // branch argument. Honor those claims across upgrades, including a
    // comment that was sent just before the old process stopped.
    const previousDigests = kind === 'gh_pr_edit' && task
      ? [task, 'refs/heads/' + task].map(branch => hash(args.with(2, branch))) : [];
    const incomplete = () => action === 'create' && this.ledger.getIncompletePull({
      orgId: lease.orgId, workRef: lease.workRef, repoId: repo.repoId, targetRef });
    const requestMarker = '<!-- superjarvis:' + hash([lease.workRef, repo.repoId, digest]) + ' -->';
    // Resolve the actual source of a numbered PR before matching pending
    // pushes. In particular a release may target a PR on a different head
    // than the lease's default working branch.
    let subject;
    if (action === 'create') {
      subject = { head: targetRef, number: incomplete()?.result.number };
    } else {
      if (custom && !plan && this.#options.prepareGh)
        plan = await this.#options.prepareGh({ repo: { ...repo }, args: [...args], kind, targetRef, marker: requestMarker });
      const snapshot = plan?.expectedBefore ?? plan?.expectedAfter;
      let headRef = details.headBranch ?? selectedHead ?? snapshot?.headRef ?? snapshot?.head?.ref ?? snapshot?.head;
      if (!custom && !headRef) {
        const pull = await read(root + '/pulls/' + targetRef);
        if (pull.number !== Number(targetRef) || !identifier(pull.head?.ref)) throw denied();
        headRef = pull.head.ref;
      }
      subject = { number: Number(targetRef), headRef: headRef ?? (kind === 'gh_pr_edit' ? task : undefined) };
    }
    const idempotencyKey = await this.#recoverRetry(ctx, kind, targetRef, digest, previousDigests, subject);
    const partial = incomplete();
    const resumePrNumber = partial ? partial.result.number : undefined;
    const marker = partial ? partial.expectedAfter.marker : requestMarker;
    const facts = { slug: repo.slug, credentialId: repo.credentialId, action, targetRef, digest };
    if (action === 'create') {
      const payload = pullExtras(args);
      facts.creationDigest = hash(args.filter(arg => !extraFlag.test(arg)));
      if (Object.keys(payload).length) facts.requestPayload = payload;
      if (partial) {
        // A correction may change the extras, never the intended PR.
        if (!identifier(marker) || !Number.isSafeInteger(resumePrNumber) ||
            partial.expectedAfter.creationDigest !== facts.creationDigest) throw unresolved();
        facts.number = resumePrNumber;
      }
    }
    if (action !== 'create') facts.number = Number(targetRef);
    if (approved) facts.headSha = approved;
    if (action === 'create' || action === 'comment') {
      facts.marker = marker;
      const bodies = args.filter(s => /^(?:-b|--body)=/.test(s));
      if (bodies.length > 1 || action === 'comment' && !bodies.length) throw invalid();
      if (bodies.length) args[args.indexOf(bodies[0])] += '\n\n' + marker;
      else args.splice(-2, 0, '--body=' + marker);
    }
    const identity = async () => {
      const [user, origin] = await Promise.all([read('user'), read(root)]);
      if (user.login?.toLowerCase() !== profile.accountLogin.toLowerCase() ||
          origin.full_name?.toLowerCase() !== repo.slug.toLowerCase() ||
          !Number.isSafeInteger(user.id) || !Number.isSafeInteger(origin.id) || origin.permissions?.push !== true) throw denied();
      return { accountId: user.id, repositoryId: origin.id };
    };
    const branch = async name => {
      const data = await read(root + '/branches/' + encodeURIComponent(name));
      if (data.name !== name || !validOid(data.commit?.sha)) throw gitFailure();
      return data.commit.sha;
    };
    if (custom) {
      // A custom executor owns provider-specific reads. It can freeze richer
      // evidence before sending, e.g. the live base SHA and numeric account.
      if (action === 'create') {
        plan = await this.#options.prepareGh?.({ repo: { ...repo }, args: [...args], kind, targetRef, marker });
        facts.head = targetRef;
        facts.base = flag('--base') ?? repo.defaultBranch;
        facts.draft = args.includes('--draft');
      } else if (subject.headRef) facts.headRef = subject.headRef;
      if (kind === 'gh_pr_edit') {
        for (const snapshot of [plan?.expectedBefore, plan?.expectedAfter]) {
          const head = snapshot?.headRef ?? snapshot?.head?.ref ?? snapshot?.head;
          if (head != null) checkHead(head);
          if (snapshot?.number != null && String(snapshot.number) !== targetRef) throw denied();
        }
        if (task) facts.headRef = task;
      }
      if (kind === 'gh_pr_merge' && plan?.expectedBefore) {
        const snapshot = plan.expectedBefore;
        if (snapshot.number != null && String(snapshot.number) !== targetRef ||
            (snapshot.headSha ?? snapshot.head?.sha) !== approved) throw releaseDenied();
        checkedBase = { ref: snapshot.baseRef ?? snapshot.base?.ref ?? snapshot.base,
          sha: snapshot.baseSha ?? snapshot.base?.sha };
      }
      before = plan?.expectedBefore ?? { ...facts, applied: false };
      after = plan?.expectedAfter ?? { ...facts, applied: true };
    } else {
      Object.assign(facts, await identity());
      if (action === 'create') {
        facts.head = targetRef;
        const explicitBase = flag('--base');
        facts.base = explicitBase ?? repo.defaultBranch;
        // Pin the same branch we verify below, even if the provider's
        // default changes after the repository was registered.
        if (explicitBase === undefined) args.splice(-2, 0, '--base=' + facts.base);
        facts.draft = args.includes('--draft') || args.includes('-d');
        facts.headSha = await branch(facts.head);
        facts.baseSha = await branch(facts.base);
        if (partial) {
          for (const key of ['slug', 'credentialId', 'accountId', 'repositoryId', 'head', 'headSha', 'base', 'draft'])
            if (partial.expectedAfter[key] !== facts[key]) throw denied();
        } else {
          const open = await read(root + '/pulls?state=open&head=' + encodeURIComponent(repo.slug.split('/')[0] + ':' + facts.head));
          if (!Array.isArray(open) || open.length) throw unresolved();
        }
      } else {
        const number = facts.number;
        const pull = await read(root + '/pulls/' + number);
        if (pull.number !== number || pull.base?.repo?.id !== facts.repositoryId || pull.state !== 'open' ||
            pull.head?.ref !== subject.headRef ||
            selectedHead && (pull.head.ref !== selectedHead || pull.head.repo?.id !== facts.repositoryId) ||
            approved && pull.head.sha !== approved) throw denied();
        if (kind === 'gh_pr_edit') {
          if (pull.head?.repo?.id !== facts.repositoryId) throw denied();
          checkHead(pull.head.ref);
          if (action === 'edit') facts.changes = editEvidence(pull, args);
          if (action === 'ready') {
            if (pull.draft !== true) throw denied();
            facts.changes = [{ field: 'draft', before: hash(true), after: hash(false) }];
          }
          if (action === 'close') facts.changes = [{ field: 'state', before: hash('open'), after: hash('closed') }];
          if (action === 'comment' && Number.isSafeInteger(pull.comments) && pull.updated_at) {
            facts.comments = pull.comments;
            facts.updatedAt = pull.updated_at;
          }
        }
        checkedBase = pull.base;
        Object.assign(details, { headBranch: pull.head.ref, baseBranch: pull.base.ref, draft: pull.draft });
        this.#authorize(ctx, permissionKind, targetRef, approved, checkedBase, details, false);
        facts.headRef = pull.head.ref;
        facts.headSha = pull.head.sha;
        facts.base = pull.base.ref;
        facts.baseSha = pull.base.sha;
      }
      before = { ...facts, applied: false };
      after = { ...facts, applied: true };
    }
    if (kind === 'gh_pr_merge') {
      const binding = await this.#beforeRelease(ctx, kind, targetRef, approved, checkedBase, details);
      if (!custom) {
        // The host check can cross a process boundary. Re-read the candidate
        // after it returns and ensure the provider's synthetic merge still
        // joins this exact pair of commits into the approved tree.
        const pull = await read(root + '/pulls/' + targetRef);
        if (pull.number !== Number(targetRef) || pull.base?.repo?.id !== facts.repositoryId ||
            pull.state !== 'open' || pull.merged !== false || pull.draft !== false ||
            pull.head?.sha !== approved || pull.head.ref !== facts.headRef ||
            pull.base.ref !== shortBranch(binding.baseRef) || pull.base.sha !== binding.baseSha ||
            !validOid(pull.merge_commit_sha)) throw releaseDenied();
        const commit = await read(root + '/git/commits/' + pull.merge_commit_sha);
        if (commit.sha !== pull.merge_commit_sha || commit.tree?.sha !== binding.candidateTreeSha ||
            commit.parents?.length !== 2 || commit.parents[0]?.sha !== binding.baseSha ||
            commit.parents[1]?.sha !== approved || await branch(pull.base.ref) !== binding.baseSha) throw releaseDenied();
      }
      for (const snapshot of [before, after]) {
        if (candidateFields.some(key => snapshot[key] !== undefined && snapshot[key] !== binding[key])) throw releaseDenied();
      }
      before = { ...before, ...binding };
      after = { ...after, ...binding };
    }
    const op = this.#prepare(ctx, kind, targetRef, before, after, idempotencyKey);
    const submitted = this.ledger.markSubmitted(op.operationId, () => {
      checkWrite();
      return true;
    });
    try {
      let raw, result, number;
      try {
        const creation = action === 'create' ? { resumePrNumber, expectedPull: facts,
          onPullCreated: ({ prNumber }) => {
            this.ledger.recordReportedPull(op.operationId, prNumber);
            number = prNumber;
          } } : {};
        raw = custom
          ? await custom({ args: [...args], kind, targetRef, repo: { ...repo }, operation: structuredClone(submitted), ...creation })
          : await runHostGhCommand(profile, args, { ...this.#credentialOptions(), beforeExecute: checkWrite, ...creation });
        result = publicResult(raw, [ctx.token]);
        if (action === 'create') {
          const reported = raw?.prNumber ?? raw?.number ?? Number(/\/pull\/(\d+)\b/.exec(result.stdout)?.[1]);
          if (Number.isSafeInteger(reported) && reported !== number) creation.onPullCreated({ prNumber: reported });
          if (result.code && raw?.errorCode === 'PR_EXTRAS_FAILED' && number) {
            this.ledger.recordPullExtrasFailure(op.operationId, { number, status: raw.status,
              failedStep: raw.failedStep, errorText: result.stderr });
            return { ...result, errorCode: raw.errorCode, prNumber: number };
          }
        } else number = facts.number;
        if (result.code !== 0) throw unresolved();
      } finally {
        this.ledger.clearSending(op.operationId);
      }
      const settled = await this.ledger.reconcileOperation(op.operationId, async record => {
        if (this.#options.observeGh) return this.#options.observeGh(record, raw);
        if (custom) {
          // A zero exit alone is not independent confirmation of a write.
          if (raw?.observation !== undefined) return raw.observation;
          if (raw?.observed === true) return { snapshot: after, evidence: { number: number || null } };
          return;
        }
        if (!number) return;
        const current = await identity();
        if (current.accountId !== facts.accountId || current.repositoryId !== facts.repositoryId) return;
        const pull = await read(root + '/pulls/' + number);
        if (pull.number !== number || pull.base?.repo?.id !== facts.repositoryId || pull.head?.sha !== facts.headSha) return;
        if (action === 'merge') {
          if (!pull.merged || !pull.merge_commit_sha) return;
        } else if (action === 'create') {
          if (pull.user?.id !== facts.accountId || pull.head.repo?.id !== facts.repositoryId ||
              !pull.body?.split(/\r?\n/).includes(marker) || pull.state !== 'open' || pull.draft !== facts.draft ||
              pull.head.ref !== facts.head || pull.base.ref !== facts.base || await branch(facts.head) !== facts.headSha ||
              !resumePrNumber && (pull.base.sha !== facts.baseSha || await branch(facts.base) !== facts.baseSha)) return;
          if (Object.keys(missingPullExtras(record.requestPayload, pull, profile.accountLogin)).length)
            return { status: 'pr_extras_missing', evidence: { number } };
        } else if (action === 'comment') {
          const id = /#issuecomment-(\d+)/.exec(result.stdout)?.[1];
          if (!id) return;
          const comment = await read(root + '/issues/comments/' + id);
          if (comment.user?.id !== facts.accountId || !comment.body?.split(/\r?\n/).includes(marker) ||
              !comment.issue_url?.endsWith('/issues/' + number)) return;
        } else if (!editMatches(pull, facts.changes) || action === 'close' && pull.merged !== false) return;
        return { snapshot: after, evidence: { number, url: pull.html_url } };
      });
      if (settled.state !== 'observed') throw unresolved();
      return result;
    } catch (error) { this.#uncertain([submitted]); throw error; }
  }
}

// Persist only hashes and membership changes. A restart can verify an edit
// without retaining the user's text, labels or reviewer names in the ledger.
function editValue(pull, { field, member }) {
  const values = { base: pull.base?.ref, title: pull.title, body: pull.body, milestone: pull.milestone?.title ?? null,
    draft: pull.draft, state: pull.state };
  if (Object.hasOwn(values, field)) {
    if (values[field] === undefined) throw gitFailure();
    return hash(values[field]);
  }
  const lists = { label: pull.labels?.map(l => l.name), assignee: pull.assignees?.map(a => a.login),
    reviewer: pull.requested_reviewers?.map(r => r.login) };
  if (!Array.isArray(lists[field])) throw gitFailure();
  return lists[field].some(name => hash(name) === member);
}

function editEvidence(pull, args) {
  const changes = [];
  for (const arg of args) {
    if (!arg.startsWith('--') || !arg.includes('=')) continue;
    const key = arg.slice(2, arg.indexOf('=')), value = arg.slice(arg.indexOf('=') + 1);
    const match = /^(add|remove)-(label|assignee|reviewer)$/.exec(key);
    if (match) {
      for (const item of value.split(',')) changes.push({ field: match[2], member: hash(item), after: match[1] === 'add' });
    } else changes.push({ field: key, after: hash(value) });
  }
  if (!changes.length) throw invalid();
  return changes.map(change => ({ ...change, before: editValue(pull, change) }));
}

function editMatches(pull, changes) {
  return changes.every(change => editValue(pull, change) === change.after);
}

function publicResult(raw, secrets) {
  const code = raw?.code ?? raw?.exitCode ?? 0;
  const stdout = typeof raw === 'string' ? raw : raw?.stdout ?? '';
  const stderr = raw?.stderr ?? '';
  if (!Number.isSafeInteger(code) || code < 0 || code > 255 || typeof stdout !== 'string' || typeof stderr !== 'string')
    throw gitFailure();
  return { code, stdout: redactCredentialSecrets(stdout, secrets), stderr: redactCredentialSecrets(stderr, secrets) };
}
