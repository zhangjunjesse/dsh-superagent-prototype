import { Block } from './provider.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';

const digest = /^[a-f0-9]{64}$/;
const pinned = /^sha256:[a-f0-9]{64}$/;
const safePath = /^[A-Za-z0-9_@+-][A-Za-z0-9_@+.-]*(?:\/[A-Za-z0-9_@+-][A-Za-z0-9_@+.-]*)*$/;
const blocked = /(?:^|\/)(?:node_modules|credentials?|secrets?|private|\.git|\.env|id_rsa|id_ed25519|tokens?)(?:[./_-]|$)|\.(?:pem|key|p12|pfx|env|db|sqlite\d*|kdbx|jks)$/i;
const env = { PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin', LANG: 'C' };
const requireCheck = ok => { if (!ok) throw new Error('未能核实受信测试环境或验证结果'); };
const stamp = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function launch(file, args, signal, extraEnv = {}) {
  signal?.throwIfAborted();
  const child = spawn(file, args, { cwd: '/', env: { ...env, ...extraEnv }, signal,
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  const completed = once(child, 'close').then(([code]) => { requireCheck(code === 0); });
  completed.catch(() => {});
  return { child, completed };
}

async function capture(file, args, signal, input, maxBytes, extraEnv) {
  const { child, completed } = launch(file, args, signal, extraEnv);
  child.stdin.end(input);
  const parts = [];
  let size = 0;
  try {
    for await (const part of child.stdout) {
      size += part.length;
      requireCheck(size <= maxBytes);
      parts.push(part);
    }
    await completed;
    return Buffer.concat(parts);
  } finally { if (child.exitCode === null) child.kill(); }
}

// Use Git objects by full ID. No checkout, filters, subprocess hooks, local
// untracked files, ignored configuration, submodules or symlinks are copied.
export async function candidateFiles(repository, commit, files, signal) {
  requireCheck(typeof repository === 'string' && isAbsolute(repository) &&
    typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit));
  requireCheck(Array.isArray(files) && files.length > 0 && files.length <= 1000 && new Set(files).size === files.length &&
    files.every(path => typeof path === 'string' && path.length <= 300 && safePath.test(path) && !blocked.test(path)));
  const limit = 32 * 1024 * 1024;
  const git = (args, input, size = 1024 * 1024) => capture('git',
    ['--no-replace-objects', '--literal-pathspecs', '-C', repository, ...args], signal, input, size,
    { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' });
  requireCheck((await git(['cat-file', '-t', commit])).toString().trim() === 'commit');
  const paths = (await git(['ls-tree', '-z', '--full-tree', commit, '--', ...files])).toString().split('\0');
  requireCheck(paths.pop() === '' && paths.length === files.length);
  const objects = paths.map(row => {
    const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t(.+)$/.exec(row);
    requireCheck(match && files.includes(match[2]));
    return { name: match[2], oid: match[1] };
  });
  const bytes = await git(['cat-file', '--batch'], objects.map(item => item.oid + '\n').join(''), limit);
  let at = 0;
  const result = objects.map(({ name, oid }) => {
    const end = bytes.indexOf(10, at);
    const header = bytes.subarray(at, end).toString().split(' ');
    const length = Number(header[2]);
    requireCheck(end > at && header[0] === oid && header[1] === 'blob' && Number.isSafeInteger(length) && length >= 0);
    at = end + 1 + length;
    requireCheck(bytes[at++] === 10);
    return [name, bytes.subarray(end + 1, at - 1).toString('base64')];
  });
  requireCheck(at === bytes.length);
  return result;
}

export function verificationRuntime() {
  const socket = ['/var/run/docker.sock', join(homedir(), '.docker/run/docker.sock')].find(path => {
    try { return statSync(path).isSocket(); }
    catch { return false; }
  });
  const binary = ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/usr/bin/docker'].find(path => existsSync(path));
  if (binary && socket) return { binary, args: ['--host', 'unix://' + socket] };
}

export function containerArgs(name, image, network, module) {
  requireCheck(typeof image === 'string' && pinned.test(image) && ['app', 'observer'].includes(module));
  const program = readFileSync(new URL('./runner-' + module + '.mjs', import.meta.url), 'utf8');
  return ['run', '--rm', '--pull=never', '--name', name, '-i', '--init', '--network', network,
    '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,mode=1777,size=384m', '--user', '65534:65534',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=192', '--memory=1g', '--cpus=2',
    '--log-driver=none', '--env', 'HOME=/tmp', '--workdir', '/opt/verification',
    '--entrypoint', '/usr/bin/timeout', image, '180', '/usr/local/bin/node', '--input-type=module', '--eval', program];
}

async function* frames(stream) {
  let buffer = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    buffer += chunk;
    requireCheck(buffer.length <= 550000);
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      yield buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
    }
  }
  requireCheck(!buffer);
}

// This pipe belongs exclusively to the independently pinned browser image.
// No result, instruction or provider message from the app's stdout is accepted.
export async function observeVerification({ stream, reply, scenario, model, signal, forward, stepId }) {
  let requestRef, result, rounds = 0;
  const responses = [];
  for await (const line of frames(stream)) {
    signal.throwIfAborted();
    const frame = JSON.parse(line);
    requireCheck(!result && frame.stepId === stepId);
    if (frame.event === 'request') {
      requireCheck(!requestRef && typeof frame.requestRef === 'string' && digest.test(frame.requestRef));
      requestRef = frame.requestRef;
      reply(true);
    } else if (frame.event === 'provider') {
      requireCheck(requestRef && frame.round === rounds + 1 && frame.body?.model === model && !frame.body.stream);
      const response = await forward({ stepId, round: ++rounds, body: frame.body }, signal);
      signal.throwIfAborted();
      responses.push(stamp(response));
      reply(response);
    } else {
      requireCheck(frame.event === 'verified' && requestRef && rounds > 0 && frame.requestRef === requestRef &&
        typeof frame.responseRef === 'string' && digest.test(frame.responseRef) && frame.responseRef !== requestRef &&
        frame.observed === scenario.expected && isDeepStrictEqual(frame.consumed, responses));
      result = { verified: true, stepId, rounds, observed: frame.observed, requestRef, responseRef: frame.responseRef };
      reply(true);
    }
  }
  requireCheck(result);
  return result;
}

export async function runVerification({ repository, commit, acceptanceId, image, scenario, signal, forward, model }) {
  const stepId = randomUUID(), appName = 'sj-app-' + stepId, browserName = 'sj-browser-' + stepId;
  const timeout = AbortSignal.timeout(160000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const runtime = verificationRuntime();
  if (!runtime) throw new Error('无法连接本机隔离测试环境，未启动应用');
  const { binary, args } = runtime;
  const active = [];
  let blocked;
  const send = async (input, requestSignal) => {
    requestSignal.throwIfAborted();
    try { return await forward(input, requestSignal); }
    catch (error) { if (error instanceof Block) blocked = error; throw error; }
  };
  try {
    requireCheck(typeof image === 'string' && pinned.test(image) && typeof scenario?.applicationImage === 'string' &&
      pinned.test(scenario.applicationImage) && image !== scenario.applicationImage && scenario.id === acceptanceId &&
      scenario.channel === 'browser' && typeof model === 'string' && !!model && typeof forward === 'function');
    const step = {};
    for (const key of ['id', 'sopRevision', 'channel', 'role', 'entry', 'action', 'expected']) {
      requireCheck(typeof scenario[key] === 'string' && scenario[key].trim() && scenario[key].length <= 500);
      step[key] = scenario[key];
    }
    const files = await candidateFiles(repository, commit, scenario.files, stop);
    for (const id of [image, scenario.applicationImage]) {
      const [metadata] = JSON.parse(await capture(binary, [...args, 'image', 'inspect', id], stop, undefined, 1024 * 1024));
      requireCheck(metadata.Id === id && metadata.Os === 'linux' && !Object.keys(metadata.Config.Volumes ?? {}).length);
    }
    const start = (name, id, network, module, input) => {
      const handle = launch(binary, [...args, ...containerArgs(name, id, network, module)], stop);
      active.push({ ...handle, name });
      handle.child.stdin.write(JSON.stringify(input) + '\n');
      return handle;
    };
    const app = start(appName, scenario.applicationImage, 'none', 'app', { files, id: scenario.id, model });
    app.child.stdin.end();
    const ready = frames(app.child.stdout);
    requireCheck((await ready.next()).value === 'ready');
    app.child.stdout.resume();
    const observer = start(browserName, image, 'container:' + appName, 'observer', { stepId, step, model });
    const result = await observeVerification({
      stream: observer.child.stdout, reply: value => observer.child.stdin.write(JSON.stringify(value) + '\n'),
      scenario, model, signal: stop, forward: send, stepId,
    });
    await observer.completed;
    stop.throwIfAborted();
    requireCheck(app.child.exitCode === null && !app.child.signalCode);
    return result;
  } catch {
    if (blocked) throw blocked;
    throw new Error('隔离应用、浏览器操作或业务结果未通过核验');
  } finally {
    for (const { child, name } of active.reverse()) {
      if (child.exitCode === null || child.signalCode) {
        child.kill();
        await capture(binary, [...args, 'rm', '--force', name], AbortSignal.timeout(5000), undefined, 4096).catch(() => {});
      }
    }
  }
}
