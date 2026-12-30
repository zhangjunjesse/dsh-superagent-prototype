import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  classifyPluginLogLevel, installRedactingLogFilter, isModelListSuccess, redactServerLog, sanitizeExistingServerLog,
} from './dsh/server-log-filter.mjs';
import { LAUNCH_LOCAL, latestLaunchUrl, readRedactedLogs, renderLaunchAgentPlist, startService } from './dsh/macos-control.mjs';

function profile(t) {
  const home = mkdtempSync(join(tmpdir(), 'sj-log-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const dshPackage = join(home, 'dsh');
  mkdirSync(join(dshPackage, 'lib'), { recursive: true });
  writeFileSync(join(home, 'launch.json'), JSON.stringify({ profile: 'test', port: 4318, dshPackage, nodePath: process.execPath }));
  writeFileSync(join(dshPackage, 'package.json'), JSON.stringify({ type: 'module' }));
  const server = join(home, 'server.log'), errors = join(home, 'server.err.log');
  return { home, server, errors, entry: join(dshPackage, 'lib/bin.js') };
}

const sample = '[dsh-llm-deepseek-account] Loaded 3 models';
const installed = '[llm-deepseek-account] model listing from https://example.test/v1/models loaded 2 model(s), skipped 0 row(s)';
const failed = '[llm-deepseek-account] model listing from https://example.test/v1/models failed (timeout); keeping the previous catalog';
const token = 'T'.repeat(43);
const url = 'http://127.0.0.1:4318/?token=' + token;
const forbidden = /neverShow|gh[pousr]_|github_pat_|T{43}/i;

test('successes from the account and API key plugins use stdout, without downranking failures', () => {
  for (const line of [sample, installed, installed.replace('account', 'api-key'), '\x1b[35m' + sample + '\x1b[0m\n']) {
    assert.ok(isModelListSuccess(line));
    assert.equal(classifyPluginLogLevel(line), 'info');
  }
  for (const line of [failed, sample + ' failed', 'warning ' + installed, 'Loaded 2 models', sample + '\nerror']) {
    assert.equal(isModelListSuccess(line), false);
    assert.equal(classifyPluginLogLevel(line), 'error');
    assert.equal(classifyPluginLogLevel(line, 'warn'), 'warn');
  }
});

test('server output removes OAuth, GitHub, Feishu, local login, key, header and URL credentials before persistence', () => {
  const cases = [
    ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'].map(prefix => 'failed: ' + prefix + 'neverShow'),
    'Authorization: Bearer neverShow', 'Proxy-Authorization: bAsIc neverShow==', 'warn: Bearer neverShow',
    'error: https://u:neverShow@github.com/g/r?token=neverShow&ok=1',
    'npm+ssh://neverShow@host/repo', 'https://example.test/?access%5Ftoken=neverShow',
    'https://example.test/api?sig=neverShow&key=neverShow#auth=neverShow',
    'https://open.feishu.cn/open-apis/bot/v2/hook/neverShow',
    'feishu.appSecret=neverShow FEISHU_APP_SECRET="neverShow" FEISHU_VERIFICATION_TOKEN=neverShow',
    'FEISHU_ENCRYPT_KEY=neverShow tenantAccessToken=neverShow APP_TICKET=neverShow',
    '{"verificationToken":"neverShow","encryptKey":"neverShow","app_secret":"neverShow"}',
    'prefix {"authorization":"Bearer neverShow","app_secret":"neverShow with spaces"}',
    'foo {\\"app_secret\\":\\"neverShow\\"}',
    JSON.stringify({ nested: JSON.stringify({ app_secret: 'neverShow' }), account: 'visible' }),
    'dsh-auth-local=neverShow; HttpOnly', 'dsh web: ' + url,
    'ghp_\x1b[32mneverShow\x1b[0m', 'curl --token neverShow',
  ];
  for (const value of cases) {
    const safe = redactServerLog(value);
    assert.doesNotMatch(safe, forbidden);
    assert.match(safe, /REDACTED|127\.0\.0\.1:4318\/$/);
    assert.equal(redactServerLog(safe), safe, 'filters are safe to compose');
  }
  assert.equal(JSON.parse(redactServerLog(JSON.stringify({ reason: 'preserve "quotes"', token: 'neverShow' }))).reason,
    'preserve "quotes"');
  assert.equal(redactServerLog(failed), failed);
});

test('split writes and UTF-8 boundaries cannot leak prefixes through stdout, stderr or callbacks', async () => {
  const output = [], errors = [];
  const stdout = { write: value => { output.push(value); return true; } };
  const stderr = { write: value => { errors.push(value); return true; } };
  const before = [stdout.write, stderr.write];
  const filter = installRedactingLogFilter({ stdout, stderr });
  try {
    for (const byte of Buffer.from('中文消息 github_pat_neverShow')) stdout.write(Buffer.from([byte]));
    assert.equal(output.length, 0);
    stderr.write(sample.slice(0, 8));
    await new Promise(resolve => stderr.write(sample.slice(8) + '\n' + failed + '\nAuthorization: Bear', resolve));
    assert.deepEqual(output, [sample + '\n']);
    assert.deepEqual(errors, [failed + '\n']);
    stdout.write('\r\nline 2\n', 'utf8');
    stderr.write('er neverShow\nAuthorization: Basic\r\n neverShow\nterminal: gho_neverShow');
  } finally { filter.restore(); }
  assert.deepEqual([stdout.write, stderr.write], before);
  assert.match(output.join(''), /中文消息 .*\r\nline 2/);
  assert.match(errors.join(''), /terminal: <REDACTED>$/);
  assert.doesNotMatch(output.join('') + errors.join(''), forbidden);
});

test('quoted multiline secrets, shell continuations and oversized fragments fail closed, then resume', () => {
  const lines = [];
  const stream = { write: line => { lines.push(line); return true; } };
  const filter = installRedactingLogFilter({ stdout: stream, stderr: { ...stream } });
  try {
    stream.write('FEISHU_APP_SECRET="neverShow protected\nneverShow\nneverShow"\nvisible A\n');
    stream.write('app_secret=neverShow\\\nneverShow\nvisible B\n');
    stream.write('Bearer neverShow');
    for (let i = 0; i < 9; i++) stream.write('a'.repeat(1024 * 1024));
    stream.write('neverShow\nvisible C\n');
  } finally { filter.restore(); }
  const result = lines.join('');
  assert.doesNotMatch(result, forbidden);
  assert.match(result, /visible A[\s\S]*visible B[\s\S]*日志行过长[\s\S]*visible C/);
});

test('the current log and text rotations are sanitized in place, with only clean data archived', async t => {
  const { home, server, errors } = profile(t);
  const old = server + '.1';
  writeFileSync(server, 'x'.repeat(65534) + 'ghp_neverShow\r\nkept\nBearer neverShow');
  writeFileSync(old, 'previous\n' + url);
  writeFileSync(errors, 'Basic neverShow\n' + failed);
  const result = sanitizeExistingServerLog(server);
  assert.equal(result.changed, true);
  assert.equal(result.history[0].changed, true);
  assert.match(readFileSync(server, 'utf8'), /\r\nkept\n/);
  assert.equal(sanitizeExistingServerLog(server).changed, false);
  const { archive } = sanitizeExistingServerLog(errors, { rotate: true });
  assert.ok(existsSync(archive));
  assert.match(readFileSync(archive, 'utf8'), /failed \(timeout\)/);
  assert.equal(readFileSync(errors, 'utf8'), '');
  for (const path of [server, errors, old, archive]) {
    assert.doesNotMatch(readFileSync(path, 'utf8'), forbidden);
    if (process.platform !== 'win32') assert.equal(lstatSync(path).mode & 0o077, 0);
  }
  assert.ok(!readdirSync(home).some(name => name.endsWith('.tmp')));
  writeFileSync(errors, 'report error github_pat_neverShow\n' + failed);
  const report = await readRedactedLogs(home);
  assert.doesNotMatch(report.serverLog + report.serverErrLog, forbidden);
  assert.match(report.serverErrLog, /timeout/);
  writeFileSync(errors, 'FEISHU_APP_SECRET="neverShow\nneverShow"\nshow this');
  assert.equal((await readRedactedLogs(home, 2)).serverErrLog, '<REDACTED>\nshow this');
});

test('a filesystem link cannot redirect historical cleaning outside the profile', t => {
  const { home, server } = profile(t);
  const external = join(home, 'unrelated');
  writeFileSync(external, 'unchanged');
  if (process.platform === 'win32') linkSync(external, server);
  else symlinkSync(external, server);
  assert.throws(() => sanitizeExistingServerLog(server), /日志/);
  assert.equal(readFileSync(external, 'utf8'), 'unchanged');
});

test('a direct launch masks early failures and plugin errors while keeping startup diagnostics', t => {
  const { home, server, entry } = profile(t);
  writeFileSync(server, 'preexisting ghs_neverShow');
  writeFileSync(entry, [
    'export function runCli() {',
    '  console.log("start ghu_neverShow");',
    '  console.error(' + JSON.stringify(installed) + ');',
    '  console.error(' + JSON.stringify(failed) + ');',
    '  throw new Error("boot failed Authorization: Basic neverShow");',
    '}',
  ].join('\n'));
  const result = spawnSync(process.execPath, [LAUNCH_LOCAL, home], { encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr + readFileSync(server, 'utf8'), forbidden);
  assert.match(result.stdout, /model listing.*loaded/);
  assert.doesNotMatch(result.stderr, /model listing.*loaded/);
  assert.match(result.stderr, /failed \(timeout\)/);
  assert.match(result.stderr, /boot failed/);
});

test('existing append descriptors stay usable through cleaning, and fresh autostart has no direct log files', t => {
    const { home, entry, server, errors } = profile(t);
    const plist = renderLaunchAgentPlist(home);
    assert.match(plist, /--launch-agent/);
    assert.doesNotMatch(plist, /Standard(?:Out|Error)Path/);
    writeFileSync(entry, [
      'export function runCli() {',
      '  console.log("first message: ghs_neverShow");',
      '  console.warn("important warning: Bearer neverShow");',
      '}',
    ].join('\n'));
    const files = [server, errors];
    const fds = files.map(path => {
      writeFileSync(path, 'old message: gho_neverShow\n');
      return openSync(path, 'a');
    });
    try {
      const result = spawnSync(process.execPath, [LAUNCH_LOCAL, home], { stdio: ['ignore', ...fds], timeout: 15000 });
      assert.ifError(result.error);
      assert.equal(result.status, 0);
    } finally { fds.forEach(fd => closeSync(fd)); }
    assert.match(readFileSync(server, 'utf8'), /first message: <REDACTED>/);
    assert.match(readFileSync(errors, 'utf8'), /important warning: <REDACTED>/);
    const archives = readdirSync(home).filter(name => /^server(?:\.err)?\.log\./.test(name));
    assert.equal(archives.length, 2);
    for (const name of archives) {
      const old = readFileSync(join(home, name), 'utf8');
      assert.match(old, /old message/);
      assert.doesNotMatch(old, forbidden);
    }
  });

test('service startup filters output, retains private login access, and never writes the token to disk',
  { timeout: 30000 }, async t => {
    const { home, entry, server, errors } = profile(t);
    const windows = process.platform === 'win32';
    writeFileSync(server, 'old data ghp_neverShow');
    writeFileSync(errors, 'prior failure FEISHU_APP_SECRET=neverShow');
    writeFileSync(entry, [
      "import { writeFileSync, writeSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'export function runCli() {',
      '  console.log("dsh web: http://127.0.0.1:4318/?token=" + "T".repeat(43));',
      windows ? '  process.stdout.write("native gho_"); process.stdout.write("neverShow\\n");' :
        '  writeSync(1, "native gho_"); writeSync(1, "neverShow\\n");',
      windows ? '  process.stderr.write("native error: Basic neverShow\\n");' :
        '  writeSync(2, "native error: Basic neverShow\\n");',
      '  console.warn(' + JSON.stringify(failed) + ');',
      '  console.error(' + JSON.stringify(sample) + ');',
      (windows ? '  process.stderr.write(' : '  writeSync(2, ') + JSON.stringify(installed + '\n') + ');',
      '  writeFileSync(join(process.env.DSH_HOME, "runtime.json"), JSON.stringify({pid:process.pid, startedAt:new Date().toISOString()}));',
      '  setInterval(() => {}, 1000);',
      '}',
    ].join('\n'));
    let child;
    try {
      if (windows) {
        const fds = [server, errors].map(path => openSync(path, 'a'));
        try {
          child = spawn(process.execPath, [LAUNCH_LOCAL, home], { stdio: ['ignore', ...fds], windowsHide: true });
        } finally { fds.forEach(fd => closeSync(fd)); }
        for (let i = 0; i < 150 && !existsSync(join(home, 'runtime.json')); i++) await delay(100);
        const sealed = readFileSync(join(home, '.launcher-login-' + child.pid), 'utf8');
        assert.doesNotMatch(sealed, forbidden);
      } else {
        const started = await startService(home, {
          timeoutMs: 15000, probePort: async () => false,
          spawnImpl(bin, args, options) { child = spawn(bin, args, options); return child; },
          fetchImpl: async address => {
            if (address.endsWith('/api/health')) return Response.json({ ready: true, app: 'jarvis', runtime: 'dsh', pid: child.pid });
            assert.equal(address, url);
            return new Response(null, { status: 303, headers: { 'Set-Cookie': 'dsh-auth-fixture=ok' } });
          },
        });
        assert.equal(started.loginUrl, url);
        const login = join(home, '.launcher-login-' + child.pid);
        assert.ok(lstatSync(join(login, 'reply')).isFIFO());
        assert.equal(lstatSync(login).mode & 0o077, 0);
      }
      assert.deepEqual(await Promise.all([latestLaunchUrl(home), latestLaunchUrl(home)]), [url, url]);
      assert.equal(await latestLaunchUrl(home, 4319), undefined);
      for (let i = 0; i < 100 && !readFileSync(server, 'utf8').includes(installed); i++) await delay(20);
      const output = readFileSync(server, 'utf8'), problems = readFileSync(errors, 'utf8');
      assert.ok(output.includes(sample) && output.includes(installed), output);
      assert.ok(problems.includes(failed), problems);
      assert.match(problems, /native error:/);
      assert.doesNotMatch(problems, /loaded/i);
      assert.match(output, /native <REDACTED>/);
      const files = readdirSync(home).filter(name => name.startsWith('server.'));
      assert.equal(files.length, 4);
      for (const file of files) assert.doesNotMatch(readFileSync(join(home, file), 'utf8'), forbidden);
    } finally {
      if (child && child.exitCode === null && !child.signalCode) {
        child.ref();
        await new Promise(resolve => { child.once('exit', resolve); child.kill(); });
      }
    }
  });
