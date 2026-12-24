import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { available, nativeFixture } from './native-host-fixture.mjs';
import { scopedSubprocessEnvironment } from './native-environment.mjs';
import { bridgeShellJournal, shellRecovery } from './shell-recovery.mjs';

test('a linked plugin uses the installed DSH profile provider even outside the CLI dependency tree', { skip: !available }, t => {
  const host = process.env.JARVIS_DSH_PACKAGE ?? join(homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh');
  const home = mkdtempSync(join(tmpdir(), 'permit-profile-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const profile = join(home, 'profiles', 'provider-check'), plugin = join(home, 'linked-plugin');
  mkdirSync(join(profile, 'node_modules'), { recursive: true });
  mkdirSync(plugin);
  symlinkSync(join(host, 'node_modules'), join(home, 'profiles', 'node_modules'), 'junction');
  symlinkSync(plugin, join(profile, 'node_modules', 'dispatch-probe'), 'junction');
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ name: 'dispatch-probe', type: 'module', main: 'probe.mjs', version: '1.0.0' }));
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'provider-check', private: true,
    dependencies: { 'dispatch-probe': 'link:' + plugin }, dsh: { profile: { bundles: [] } } }));
  writeFileSync(join(profile, 'cordis.yml'), '[]\n');
  writeFileSync(join(profile, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'subprocess-local', name: '@deepseek-ai/dsh-subprocess-local' }, { id: 'dispatch', name: 'dispatch-probe' },
  ] }]));
  writeFileSync(join(plugin, 'probe.mjs'), `
    import { scopedSubprocessEnvironment } from ${JSON.stringify(new URL('./native-environment.mjs', import.meta.url).href)};
    export const inject = ['subprocess'];
    export async function apply(ctx) {
      const scope = scopedSubprocessEnvironment(ctx.subprocess);
      if (!scope.synchronousSpawn) throw new Error('Local provider not recognized');
      let launches = 0;
      const job = scope.run({ PROBE: 'linked' }, () => ctx.subprocess.spawn({
        argv: [process.execPath, '-e', 'process.stdout.write(process.env.PROBE)'], cwd: process.cwd(),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: 'inherit' }, graceMs: 1000,
      }), (start, method) => { if (method === 'spawn') launches++; return start(); });
      const { exitCode } = await job.done;
      console.log('profile-proof', launches, exitCode, job.collected.stdout.readFrom(0).text);
    }
  `);
  const env = { HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' };
  for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR']) if (process.env[key]) env[key] = process.env[key];
  const result = spawnSync(process.execPath, [join(host, 'lib/bin.js'), '--profile', 'provider-check'],
    { cwd: home, env, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /profile-proof 1 0 linked/);
});

test('a pre-spawn denial does not clear an unconfirmed or contradictory job receipt', () => {
  for (const [settlement, confirmed] of [
    [{ status: 'killed' }, true],
    [{ status: 'failed' }, true],
    [{ status: 'killed', producerReported: false }, false],
    [{ status: 'killed', cause: 'teardown' }, false],
    [{ status: 'completed', detail: 'exit code: 0' }, false],
    [{ status: 'failed', detail: 'exit code: 1' }, false],
  ]) {
    const owner = 'worker', toolCall = { callId: 'one', rootCallId: 'one' };
    const state = { sessions: { worker: { role: 'worker', sessionId: owner } } };
    const restore = () => shellRecovery(bridgeShellJournal(state, () => {}), () => []);
    const input = { sessionId: owner, cwd: process.cwd(), execution: toolCall, name: 'bash', args: { command: 'true' } };
    const attempt = restore().start(input);
    attempt.result({ kind: 'background', jobId: 'job' });
    attempt.deniedBeforeSpawn();
    assert.throws(() => restore().start(input), /Shell 证据/);
    const startedAt = Date.now();
    restore().observe(owner, [{ type: 'job/settled', seq: 1, data: {
      jobId: 'job', owner, toolCall, kind: 'bash', startedAt, finishedAt: startedAt,
      producerReported: true, cause: 'producer', ...settlement,
    } }]);
    if (confirmed) assert.doesNotThrow(() => restore().start(input));
    else assert.throws(() => restore().start(input), /Shell 证据/);
  }
});

test('spawn and spawnTerminal check the original invocation even when two preparations cross', async () => {
  const calls = [], provider = {
    spawn(spec) { calls.push(spec); return spec; },
    async spawnTerminal(spec) { calls.push(spec); return spec; },
  };
  const context = scopedSubprocessEnvironment(provider);
  assert.equal(context.synchronousSpawn, false, 'unrecognized providers retain per-invocation authorization');
  for (const name of ['spawn', 'spawnTerminal']) {
    const ready = Promise.withResolvers();
    let revoked = false;
    const first = context.run({ ORG: 'old' }, async () => {
      await ready.promise;
      return provider[name]({ argv: ['first'] });
    }, launch => {
      if (revoked) throw new Error('withdrawn before spawn');
      return launch();
    });
    const other = await context.run({ ORG: 'new' }, async () => {
      revoked = true;
      ready.resolve();
      return provider[name]({ argv: ['other'] });
    }, launch => launch());
    await assert.rejects(first, /withdrawn before spawn/);
    assert.deepEqual(other, { argv: ['other'], env: { ORG: 'new' } });
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(provider.spawn({ argv: ['unowned'] }), { argv: ['unowned'] });
  const replacement = { spawn: () => assert.fail('changed provider must not be called') };
  scopedSubprocessEnvironment(replacement);
  assert.throws(() => context.run({}, () => replacement.spawn({}), launch => launch()), /provider changed/);
});

const installedBash = { skip: !available || process.platform === 'win32', timeout: 18000 };
test('DSH PowerShell refuses withdrawn permission at the provider before resolving the executable', { skip: !available }, async t => {
  const f = await nativeFixture(t, { realCapabilities: true, inherited: [], local: [], allowedTools: ['pwsh'] });
  await f.ensure();
  f.transport.callbacks.operationPolicy = f.policy;
  let checks = 0, releases = 0;
  f.host.operationGate = {
    open({ tool }) {
      assert.equal(tool, 'pwsh');
      return { id: 'pwsh-operation', check() { if (++checks === 2) throw new Error('withdrawn before pwsh spawn'); },
        finish() { releases++; } };
    },
  };
  const result = await f.execute('pwsh', { command: "Set-Content -Path 'pwsh-marker' -Value 'unexpected'",
    description: 'Reject PowerShell before spawn' });
  assert.equal(result.isError, true);
  assert.equal(checks, 2);
  assert.equal(releases, 1);
  assert.equal(existsSync(join(f.config.workspace, 'pwsh-marker')), false);
  const row = JSON.parse(f.host.journal.db.prepare('SELECT value FROM shell_attempts_v1').get().value);
  assert.equal(row.deniedBeforeSpawn, true);
  assert.equal(row.outcome, 'not-started');
});

async function shellFixture(t) {
  const f = await nativeFixture(t, { realCapabilities: true, bashCapabilities: true,
    inherited: [], local: [], allowedTools: ['bash', 'job_output', 'job_list', 'job_kill'] });
  await f.ensure();
  f.transport.callbacks.operationPolicy = f.policy;
  const permits = [], authorizations = [];
  f.host.operationGate = {
    open(input) {
      const item = { input, id: 'operation-' + permits.length, checks: 0, releases: 0, revoked: false };
      permits.push(item);
      return { id: item.id,
        check(starting) {
          assert.equal(starting, item.checks === 1);
          item.checks++;
          if (item.revoked) throw new Error('revoked before actual spawn');
        },
        finish() { item.releases++; },
      };
    },
  };
  const owner = f.host.owner.bind(f.host);
  f.host.owner = (method, input, signal) => {
    if (method === 'authorize' && input.operation === 'tool') authorizations.push(input);
    return owner(method, input, signal);
  };
  return { f, permits, authorizations };
}

test('v2 re-reads live native authority without composing prompts or accepting stale, foreign or full policies', installedBash, async t => {
  const { f, permits, authorizations } = await shellFixture(t);
  const callbacks = f.transport.callbacks, fullPolicy = callbacks.policy;
  let full = 0;
  callbacks.policy = (...args) => { full++; return fullPolicy(...args); };
  const owner = f.host.owner.bind(f.host), snapshots = [];
  f.host.owner = async (method, input, signal) => {
    const result = await owner(method, input, signal);
    if (method === 'policy' && input.operationId) snapshots.push(result);
    return result;
  };
  const execute = n => f.execute('bash', { command: 'echo ok > compact-' + n, description: 'Validate worker policy ' + n });
  assert.equal((await execute(0)).isError, false);
  const { sessionId, role, ticketId, assignmentId, allowedTools } = f.policy();
  assert.deepEqual(snapshots, [{ operationId: permits[0].id, sessionId, role, ticketId, assignmentId, allowedTools }]);
  for (const changes of [{ assignmentId: 'replacement' }, { ticketId: 'other' }, { sessionId: 'foreign' },
    { role: 'orchestrator' }, { allowedTools: ['read'] }]) {
    callbacks.operationPolicy = () => ({ ...f.policy(), ...changes });
    const n = permits.length;
    assert.equal((await execute(n)).isError, true);
    assert.equal(permits[n].releases, 1);
    assert.equal(existsSync(join(f.config.workspace, 'compact-' + n)), false);
  }
  assert.equal(full, 0);
  callbacks.operationPolicy = f.policy;
  for (const reply of [f.policy(), { ...snapshots[0], operationId: 'stale' }]) {
    f.host.owner = (method, input, signal) => method === 'policy' ? reply : owner(method, input, signal);
    assert.equal((await execute(permits.length)).isError, true);
  }
  assert.equal(authorizations.length, 1);
  f.host.owner = owner;
  f.host.operationGate = undefined;
  assert.equal((await execute('legacy')).isError, false);
  assert.equal(full, 1);
});

test('a native shell cannot transfer its admitted startup to a delayed terminal provider', installedBash, async t => {
  const { f, permits } = await shellFixture(t);
  let refusal;
  f.ctx.shell.execute = async () => {
    try { await f.ctx.subprocess.spawnTerminal({ argv: [] }); }
    catch (error) { refusal = error.message; throw error; }
  };
  const response = await f.execute('bash', { command: 'echo never', description: 'Attempt a changed terminal route' });
  assert.equal(response.isError, true);
  assert.match(refusal, /cannot switch to an asynchronous terminal/);
  assert.equal(permits[0].checks, 1);
  assert.equal(permits[0].releases, 1);
  const row = JSON.parse(f.host.journal.db.prepare('SELECT value FROM shell_attempts_v1').get().value);
  assert.equal(row.outcome, 'not-started');
});

test('a returned background id remains bound through delayed launch, or releases on preparation failure', installedBash, async t => {
  const { f, permits } = await shellFixture(t);
  const shell = f.ctx.shell, execute = shell.execute.bind(shell);
  for (const failed of [true, false]) {
    const release = Promise.withResolvers();
    shell.execute = async spec => {
      await release.promise;
      if (failed) throw new Error('job preparation stopped');
      return execute(spec);
    };
    f.beforeClose(() => release.resolve());
    const response = await f.execute('bash', { command: 'printf ran > job-' + failed,
      description: 'Test isolated delayed background job', run_in_background: true });
    assert.equal(response.value.kind, 'background');
    const permit = permits.at(-1);
    assert.equal(permit.releases, 0);
    release.resolve();
    const job = await f.ctx.jobs.wait(response.value.jobId, 5000, f.policy().sessionId);
    assert.equal(job.status, failed ? 'failed' : 'completed');
    assert.equal(permit.checks, failed ? 1 : 2);
    assert.equal(permit.releases, 1);
    assert.equal(f.host.pendingShellLaunches.size, 0);
    assert.equal(existsSync(join(f.config.workspace, 'job-' + failed)), !failed);
  }
});

test('original DSH shell authorization uses the exact operation, releases it on refusal and leaves job controls independent', installedBash, async t => {
  const { f, permits, authorizations } = await shellFixture(t);
  const result = await f.execute('bash', { command: 'printf ran > allowed', description: 'Create one test marker' });
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.equal(readFileSync(join(f.config.workspace, 'allowed'), 'utf8'), 'ran');
  const { sessionId, ticketId, assignmentId } = f.policy();
  const { signal, ...binding } = permits[0].input;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(binding, { sessionId, ticketId, assignmentId, tool: 'bash' });
  assert.deepEqual(authorizations[0], { sessionId, invocationAssignment: assignmentId,
    toolName: 'bash', operation: 'tool', operationId: permits[0].id });
  assert.equal(permits[0].checks, 2);
  assert.equal(permits[0].releases, 1);
  assert.equal((await f.execute('job_list')).isError, false);
  assert.equal(permits.length, 1);
  f.end();
  assert.equal((await f.execute('bash', { command: 'touch denied', description: 'Must never touch denied' })).isError, true);
  assert.equal(permits[1].checks, 0);
  assert.equal(permits[1].releases, 1);
  assert.equal(existsSync(join(f.config.workspace, 'denied')), false);
});

for (const background of [false, true]) test('withdrawal during real DSH shell preparation prevents ' +
  (background ? 'delayed background startup' : 'foreground startup'), installedBash, async t => {
  const { f, permits } = await shellFixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const shell = f.ctx.shell, execute = shell.execute.bind(shell);
  shell.execute = async spec => {
    entered.resolve();
    await release.promise;
    return execute(spec);
  };
  f.beforeClose(() => release.resolve());
  const result = f.execute('bash', { command: 'printf ran > revoked', description: 'Must not start after withdrawal',
    run_in_background: background });
  await entered.promise;
  if (background) assert.equal((await result).value.kind, 'background');
  assert.equal(permits[0].checks, 1);
  assert.equal(permits[0].releases, 0);
  permits[0].revoked = true;
  release.resolve();
  const observed = await result;
  if (background) {
    const job = await f.ctx.jobs.wait(observed.value.jobId, 5000, f.policy().sessionId);
    assert.equal(job.status, 'killed');
    assert.equal(job.detail, 'killed before exit');
  } else assert.equal(observed.isError, true);
  assert.equal(permits[0].checks, 2);
  assert.equal(permits[0].releases, 1);
  assert.equal(f.host.pendingShellLaunches.size, 0);
  assert.equal(existsSync(join(f.config.workspace, 'revoked')), false);
  const attempt = JSON.parse(f.host.journal.db.prepare('SELECT value FROM shell_attempts_v1').get().value);
  assert.equal(attempt.outcome, 'not-started');
  if (background) assert.equal(attempt.job.settled.producerReported, true);
  const retry = await f.execute('bash', { command: 'printf ran > revoked', description: 'Run under new authorization' });
  assert.equal(retry.isError, false, JSON.stringify(retry));
  assert.equal(readFileSync(join(f.config.workspace, 'revoked'), 'utf8'), 'ran');
  assert.equal(permits[1].releases, 1);
});
