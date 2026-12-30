import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { redact, redactText } from '../operation-logs/redact.mjs';
import { vault } from '../vault.mjs';
import { classifyPluginLogLevel } from './model-discovery.mjs';
export { isModelListSuccess, classifyPluginLogLevel } from './model-discovery.mjs';

const mask = '[REDACTED]';
const file = fileURLToPath(import.meta.url);
const gh = /(?:gh[pousr]_|github_pat_)[\w.-]+/gi;
const urlUser = /(\b[a-z][a-z\d+.-]*:\/\/)[^\s/?#"'<>]+@/gi;
const auth = /\b(?:Basic|Bearer)[ \t]+[^\s"'<>;,}\]]+/gi;
const botHook = /(https?:\/\/(?:open\.)?(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/)[^\s?&#"']+/gi;
const urlParam = /([?&#])([^=&\s#"']+)=([^&#\s"'<>]*)/g;
const sensitiveParam = /^(?:key|api[_-]?key|signature|sig|x-amz-(?:credential|signature)|auth|password|passwd|pwd)$/i;
const privateName = /(?:(?:feishu|lark)[_.-]?)?(?:app[_.-]?(?:secret|ticket)|encrypt[_.-]?key|verification[_.-]?token|(?:tenant|app|user)[_.-]?access[_.-]?token|token|secret)|dsh-auth-[\w-]+|x-jarvis-csrf|authorization|proxy-authorization|cookie|set-cookie/;
const privateKey = new RegExp('^(?:' + privateName.source + ')$', 'i');
const fieldStart = '(\\b(?:' + privateName.source + ')["\']?\\s*[:=]\\s*)';
const field = new RegExp(fieldStart +
  /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[REDACTED\]|[^\s,;&}\]]+)/.source, 'gi');
const openValue = new RegExp(fieldStart + /("(?:[^"\\]|\\.)*|'(?:[^'\\]|\\.)*)$/.source, 'i');
const emptyValue = new RegExp(fieldStart + /(?:(?:Basic|Bearer)\s*)?$/.source, 'i');

export function redactServerLog(input) {
  // Remove terminal escapes before matching secrets split by color codes.
  // Process embedded stringified JSON as well as plain plugin messages.
  const plain = stripVTControlCharacters(String(input ?? ''));
  if (/^\s*[\[{]/.test(plain)) {
    try {
      const data = JSON.parse(plain);
      return JSON.stringify(redact(data), (key, value) => {
        if (privateKey.test(key)) return '<REDACTED>';
        return typeof value === 'string' ? scrub(value) : value;
      });
    } catch { /* An incomplete JSON fragment can still contain a credential. */ }
  }
  return scrub(plain);
}

function scrub(plain) {
  const text = /\\["'](?:[^"\\]{0,128})\\["']\s*:/.test(plain) ? plain.replace(/\\(["'])/g, '$1') : plain;
  const clean = text
    .replace(urlUser, '$1' + mask + '@')
    .replace(botHook, '$1' + mask)
    .replace(urlParam, (all, separator, name) => {
      let key = name;
      try { key = decodeURIComponent(name); } catch { /* Keep malformed names for the general filter. */ }
      return privateKey.test(key) || sensitiveParam.test(key) ? separator + name + '=' + mask : all;
    })
    .replace(gh, mask)
    .replace(auth, mask)
    .replace(field, (_all, prefix, value) => {
      const quote = /^["']/.test(value) ? value[0] : '';
      return prefix + quote + mask + quote;
    });
  return redactText(clean).replaceAll(mask, '<REDACTED>').replace(/(?:<REDACTED>)+/g, '<REDACTED>')
    .replace(/^(dsh web: http:\/\/127\.0\.0\.1:\d{1,5}\/)\?token=<REDACTED>$/gm, '$1');
}

// Each channel owns its own decoder and partial line. Never flush on timers:
// a secret can span writes separated by an arbitrary delay or a UTF-8 split.
function records(emit) {
  const decoder = new StringDecoder('utf8');
  // A broken writer must not grow the service heap indefinitely. A value
  // larger than this cannot safely be split into independently redacted rows.
  const limit = 8 * 1024 * 1024;
  let tail = '', oversized = false, continued = false, quote = '';
  function append(value) {
    if (oversized) return;
    if (tail.length + value.length > limit) { tail = ''; oversized = true; }
    else tail += value;
  }
  function line(value, ending) {
    if (oversized) {
      oversized = false;
      return emit('<REDACTED> 日志行过长，已隐藏内容以保护凭据。' + ending, '', true);
    }
    let clean;
    if (quote) {
      clean = '<REDACTED>';
      if (value.replace(/\\./g, '').includes(quote)) quote = '';
    } else {
      const open = openValue.exec(value);
      if (open) quote = open[2][0];
      clean = continued || open ? '<REDACTED>' : redactServerLog(value);
    }
    continued = emptyValue.test(value) || (clean.includes('REDACTED') && /[\\\x60]\s*$/.test(value));
    return emit(clean + ending, value, clean !== value);
  }
  function write(chunk, encoding) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
    const text = decoder.write(bytes);
    let start = 0, end, writable = true;
    while ((end = text.indexOf('\n', start)) !== -1) {
      append(text.slice(start, end));
      const value = tail;
      const cr = value.endsWith('\r');
      if (line(cr ? value.slice(0, -1) : value, cr ? '\r\n' : '\n') === false) writable = false;
      tail = '';
      start = end + 1;
    }
    append(text.slice(start));
    return writable;
  }
  function flush() {
    append(decoder.end());
    if (oversized || tail) line(tail, '');
    tail = '';
  }
  return { write, flush };
}

function openRegular(path, flags) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('日志路径不是独立的普通文件，已停止写入。');
  const fd = openSync(path, flags | (constants.O_NOFOLLOW ?? 0), 0o600);
  const actual = fstatSync(fd);
  if (!actual.isFile() || actual.nlink !== 1 || (info && (actual.dev !== info.dev || actual.ino !== info.ino))) {
    closeSync(fd);
    throw new Error('日志文件已改变，已停止写入。');
  }
  return fd;
}

function scanLog(fd, emit) {
  const stream = records(emit);
  const buffer = Buffer.allocUnsafe(65536);
  let count;
  while ((count = readSync(fd, buffer)) > 0) stream.write(buffer.subarray(0, count));
  stream.flush();
}

// In legacy profiles the first displayed line may itself be a continuation
// of a secret from an older record. Redact before selecting the tail.
export function readServerLogTail(path, lines) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return '';
  const fd = openRegular(path, constants.O_RDONLY);
  const tail = [];
  try {
    scanLog(fd, line => {
      if (tail.length === lines) tail.shift();
      tail.push(line);
    });
    return tail.join('').trim();
  } finally { closeSync(fd); }
}

// Rewrite through owner-only, sanitized output. The original never becomes
// an unfiltered ".bak" and no other profile is reached through a symlink.
function sanitizeFile(path, rotate, redirectedFd) {
  const input = openRegular(path, constants.O_RDONLY);
  const temp = path + '.' + randomUUID() + '.tmp';
  let output, changed = false, archive;
  try {
    const original = fstatSync(input);
    if (!original.size) return { changed };
    output = openSync(temp, 'wx', 0o600);
    let pending = '';
    scanLog(input, (line, _raw, masked) => {
      changed ||= masked;
      pending += line;
      if (pending.length >= 65536) { writeFileSync(output, pending); pending = ''; }
    });
    if (pending) writeFileSync(output, pending);
    const current = lstatSync(path);
    if (original.ino !== current.ino || original.dev !== current.dev || original.size !== current.size ||
        original.mtimeMs !== current.mtimeMs) throw new Error('日志仍在写入，请等服务停止后再试。');
    if (changed) {
      fsyncSync(output);
      closeSync(output);
      output = undefined;
      const redirected = redirectedFd !== undefined && fstatSync(redirectedFd);
      if (redirected && original.ino === redirected.ino && original.dev === redirected.dev) {
        // Older LaunchAgents and shell redirects opened this inode already.
        // Save the sanitized history first. Renaming the *active* file here
        // would silently discard all subsequent writes through the original fd.
        archive = path + '.' + Date.now() + '-' + randomUUID();
        renameSync(temp, archive);
        ftruncateSync(redirectedFd, 0);
        fsyncSync(redirectedFd);
        return { changed, archive };
      }
      renameSync(temp, path);
    }
    if (rotate && changed) {
      archive = path + '.' + Date.now() + '-' + randomUUID();
      renameSync(path, archive);
      closeSync(openSync(path, 'wx', 0o600));
    }
    return { changed, archive };
  } finally {
    closeSync(input);
    if (output !== undefined) closeSync(output);
    try { unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

export function sanitizeExistingServerLog(logPath, { rotate = false, redirectedFd } = {}) {
  const name = basename(logPath);
  const history = [];
  for (const entry of readdirSync(dirname(logPath))) {
    const suffix = entry.slice(name.length);
    if (entry.startsWith(name) && /^\.(?:\d[\w.-]*|old|bak|previous)$/i.test(suffix) &&
        !/\.(?:tmp|gz|zip|xz|bz2)$/i.test(suffix)) {
      history.push(sanitizeFile(join(dirname(logPath), entry), false));
    }
  }
  if (!lstatSync(logPath, { throwIfNoEntry: false })) return { changed: false, history };
  return { ...sanitizeFile(logPath, rotate, redirectedFd), history };
}

// DSH owns the launch token. The only POSIX files are two owner-only FIFOs
// with no stored content. The request channel wakes the writer on demand.
// A reply fits within PIPE_BUF and every reader takes exactly one full reply.
const replySize = 128;
function openFifo(path, flags) {
  const fd = openSync(path, flags | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  const info = fstatSync(fd);
  if (!info.isFIFO() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    closeSync(fd);
    throw new Error('无法安全确认登录通道。');
  }
  return fd;
}

function publishLogin(home, pid, url) {
  const dir = join(home, '.launcher-login-' + pid);
  if (process.platform === 'win32') {
    const temporary = dir + '.' + randomUUID();
    writeFileSync(temporary, vault.seal(url), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, dir);
    process.once('exit', () => { try { unlinkSync(dir); } catch {} });
    return;
  }
  const request = join(dir, 'request'), reply = join(dir, 'reply');
  const old = lstatSync(dir, { throwIfNoEntry: false });
  if (old?.isDirectory() && old.uid === process.getuid() && !(old.mode & 0o077)) {
    // PID reuse after an unclean exit. Never remove unrelated data.
    for (const path of [request, reply]) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isFIFO()) unlinkSync(path);
    }
    rmdirSync(dir);
  }
  mkdirSync(dir, { mode: 0o700 });
  process.once('exit', () => {
    for (const path of [request, reply]) { try { unlinkSync(path); } catch {} }
    try { rmdirSync(dir); } catch {}
  });
  execFileSync('/usr/bin/mkfifo', ['-m', '600', request, reply], { stdio: 'ignore', timeout: 3000 });
  const reader = new Socket({ fd: openFifo(request, constants.O_RDWR), readable: true, writable: false });
  reader.on('data', bytes => {
    let fd;
    try {
      fd = openFifo(reply, constants.O_WRONLY);
      for (let i = 0; i < bytes.length; i++) writeSync(fd, url.padEnd(replySize));
    } catch (error) {
      if (!['ENOENT', 'ENXIO', 'EAGAIN', 'EPIPE'].includes(error.code)) throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  });
  reader.unref();
}

export async function readPrivateLaunchUrl(home, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const dir = join(home, '.launcher-login-' + pid);
  const record = lstatSync(dir, { throwIfNoEntry: false });
  if (!record) return undefined;
  if (process.platform === 'win32') {
    if (record.isFile() && record.size <= 8192) return vault.open(readFileSync(dir, 'utf8'));
    return undefined;
  }
  if (!record.isDirectory() || record.uid !== process.getuid() || (record.mode & 0o077)) return undefined;
  let receive, send;
  try {
    receive = openFifo(join(dir, 'reply'), constants.O_RDONLY);
    send = openFifo(join(dir, 'request'), constants.O_WRONLY);
    writeSync(send, '?');
    const buffer = Buffer.alloc(replySize);
    for (let attempt = 0; attempt < 100; attempt++) {
      await delay(10);
      try {
        if (readSync(receive, buffer) === replySize) return buffer.toString().trimEnd();
      } catch (error) { if (error.code !== 'EAGAIN') throw error; }
    }
  } catch (error) {
    if (!['ENOENT', 'ENXIO', 'EAGAIN', 'EPIPE'].includes(error.code)) throw error;
  } finally {
    if (receive !== undefined) closeSync(receive);
    if (send !== undefined) closeSync(send);
  }
}

function filteredChannels(out, err, onLaunchUrl) {
  const stdout = records((line, raw) => {
    const match = /^dsh web: (http:\/\/127\.0\.0\.1:\d{1,5}\/\?token=[\w-]{43})$/.exec(raw);
    if (match) onLaunchUrl?.(match[1]);
    return out(line);
  });
  const stderr = records((line, raw) => {
    const level = classifyPluginLogLevel(raw);
    return level === 'info' ? out(line) : err(line);
  });
  return { stdout, stderr };
}

export function installRedactingLogFilter({ stdout = process.stdout, stderr = process.stderr, homePath,
  pid = process.pid, onLaunchUrl } = {}) {
  const writeOut = stdout.write, writeErr = stderr.write;
  let published = false;
  const channels = filteredChannels(line => writeOut.call(stdout, line), line => writeErr.call(stderr, line), url => {
    if (homePath && !published) {
      publishLogin(homePath, pid, url);
      published = true;
    }
    onLaunchUrl?.(url);
  });
  function wrap(stream) {
    return (chunk, encoding, callback) => {
      if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
      const ready = stream.write(chunk, encoding);
      if (callback) queueMicrotask(callback);
      return ready;
    };
  }
  stdout.write = wrap(channels.stdout);
  stderr.write = wrap(channels.stderr);
  const flush = () => { channels.stdout.flush(); channels.stderr.flush(); };
  process.once('beforeExit', flush);
  process.once('exit', flush);
  const restore = () => {
    flush();
    stdout.write = writeOut;
    stderr.write = writeErr;
    process.off('beforeExit', flush);
    process.off('exit', flush);
  };
  return { flush, restore };
}

// A service outlives the launcher. Keep the final file descriptors in a
// dedicated reader so even native writes, inherited stdio, early errors and
// rollbacks to an older launcher must cross the same filter before disk.
export async function createSafeLogPipe(home, nodePath) {
  for (const name of ['server.log', 'server.err.log']) {
    sanitizeExistingServerLog(join(home, name), { rotate: true });
  }
  const sink = spawn(nodePath, [file, '--sink', home], {
    cwd: home, detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'ipc'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  const channels = [sink.stdin, sink.stdio[3]];
  const close = pid => {
    if (pid && sink.connected) sink.send(pid);
    if (sink.connected) sink.disconnect();
    for (const channel of channels) channel.destroy();
    sink.unref();
  };
  try {
    await new Promise((ready, reject) => {
      const failed = () => { clearTimeout(timer); reject(new Error('无法安全写入服务日志，请检查目录和文件权限。')); };
      const timer = setTimeout(failed, 10000);
      sink.once('error', failed);
      sink.once('exit', failed);
      sink.once('message', message => { clearTimeout(timer); message === 'ready' ? ready() : failed(); });
    });
    return { stdio: ['ignore', ...channels], close };
  } catch (error) { close(); throw error; }
}

function readServiceLogs(home) {
  const outputs = ['server.log', 'server.err.log'].map(name => {
    const fd = openRegular(join(home, name), constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY);
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    return fd;
  });
  let owner, login;
  const publish = () => {
    if (owner && login) {
      publishLogin(home, owner, login);
      owner = undefined;
    }
  };
  process.once('message', pid => { owner = pid; publish(); });
  const channels = filteredChannels(line => writeFileSync(outputs[0], line), line => writeFileSync(outputs[1], line),
    url => { login = url; publish(); });
  const errors = new Socket({ fd: 3, readable: true, writable: false });
  for (const [input, channel] of [[process.stdin, channels.stdout], [errors, channels.stderr]]) {
    input.on('data', data => channel.write(data));
    input.on('end', channel.flush);
  }
  process.send('ready');
}

if (process.argv[1] && resolve(process.argv[1]) === file && process.argv[2] === '--sink') {
  readServiceLogs(process.argv[3]);
}
