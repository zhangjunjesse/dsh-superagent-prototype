import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindDailyGlob, brainDirectToolNames, isBrainDirectTool, readCapabilityDefinitions, executeReadCapability } from './read-capabilities.mjs';
import { JarvisRuntime } from './runtime.mjs';

const host = process.env.JARVIS_DSH_PACKAGE ?? join(homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh');
test('daily glob prunes before native caps, honors explicit targets and retains workspace, cancellation and timeout checks',
  { skip: !existsSync(join(host, 'package.json')) }, async t => {
    const load = createRequire(join(host, 'package.json'));
    const { Context, Service } = load('@deepseek-ai/cordis'), { createScope } = load('@deepseek-ai/dsh-scope');
    const { ToolRuntime } = load('@deepseek-ai/dsh-tools'), { SystemPrompt } = load('@deepseek-ai/dsh-system-prompt');
    const { LocalSubprocessRuntime } = load('@deepseek-ai/dsh-subprocess-local');
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'daily-search-'))), workspace = join(dir, 'workspace');
    const root = new Context();
    t.after(async () => { await root.fiber.dispose(); rmSync(dir, { recursive: true, force: true }); });
    new SystemPrompt(root, {});
    new ToolRuntime(root, { mode: 'native' });
    new LocalSubprocessRuntime(root);
    let hold = false;
    class Directory extends Service {
      constructor() { super(root, 'workingDirectory'); }
      async ensure(_agent, signal) {
        if (hold) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        return workspace;
      }
    }
    new Directory();
    const spills = [];
    class Spills extends Service {
      constructor() { super(root, 'spillStore'); }
      async saveText(request) { spills.push(request); return { locator: 'saved-list', retrievalHint: 'Read the list.' }; }
    }
    new Spills();
    await root.plugin(load('@deepseek-ai/dsh-tool-fs-search'), { globMaxResults: 1,
      rawOutputMaxBytes: 1024, sampleOverCapGlobResults: false, timeoutMs: 500 });
    await root.plugin(load('@deepseek-ai/dsh-tool-call-timeout-policy'));
    const agent = { id: 'daily', session: { header: { id: 'daily', cwd: workspace } } }, scope = createScope(root, agent);
    agent.ctx = scope.ctx;
    const lease = { generation: 1, runtimeId: 'fixture', isCurrent: () => true, controller: new AbortController() };
    const runtime = Object.assign(Object.create(JarvisRuntime.prototype), {
      lifecycleManaged: true, bindings: [], lease, active: { lease }, nativeSequence: 0,
      nativeTurns: new WeakMap(), nativeUnknownJobs: new Map(), nativeWork: new Map(),
      lifecycle: { runtimeId: lease.runtimeId, state: () => ({ phase: 'running', generation: lease.generation }) },
    });
    runtime.bindExecutionLifecycle(agent);
    const release = bindDailyGlob(agent, workspace);
    let id = 0;
    const run = (pattern, path, signal = new AbortController().signal) => root.tools.execute({
      agent, callId: 'search-' + ++id, name: 'glob', arguments: { pattern, ...(path !== undefined && { path }) }, signal });
    const search = async (...args) => {
      const result = await run(...args);
      assert.equal(result.isError, false, result.error?.message);
      return result;
    };
    for (const folder of ['src', 'other', 'node_modules', 'build', '.artifacts', '.git', '.next', 'dist', '.pnpm-store',
      'coverage', 'nested/node_modules', 'node_modules/dist', 'dist-test']) {
      mkdirSync(join(workspace, folder), { recursive: true });
      writeFileSync(join(workspace, folder, 'file.ts'), '');
    }
    for (let i = 0; i < 80; i++) writeFileSync(join(workspace, 'build', 'generated-' + i + '.ts'), '');
    const broad = await search('**/*.ts');
    assert.deepEqual([...broad.value.paths].sort(), ['dist-test/file.ts', 'other/file.ts', 'src/file.ts']);
    assert.match(broad.content[0].text, /搜索目录.*已排除.*\.git.*node_modules.*\.artifacts/);
    assert.equal(broad.meta.truncated, true);
    assert.equal(spills.length, 1);
    assert.equal(spills[0].content, broad.value.paths.join('\n'));
    assert.match(broad.content[1].text, /Showing 1 of 3 paths.*saved-list/);
    assert.deepEqual((await search('src/**/*.ts')).value.paths, ['src/file.ts']);
    assert.deepEqual((await search('*.ts', 'src')).value.paths, ['src/file.ts']);
    assert.deepEqual((await search('**/node_modules/*.ts')).value.paths.slice().sort(), ['nested/node_modules/file.ts', 'node_modules/file.ts']);
    assert.deepEqual((await search('**/{dist,.artifacts}/*.ts')).value.paths.slice().sort(), ['.artifacts/file.ts', 'dist/file.ts']);
    mkdirSync(join(workspace, 'node_modules', '@example', 'package'), { recursive: true });
    writeFileSync(join(workspace, 'node_modules', '@example', 'package', 'package.json'), '{}');
    const targeted = await search('**/{node_modules/@example,src}/**/package.json');
    assert.deepEqual(targeted.value.paths, ['node_modules/@example/package/package.json']);
    assert.doesNotMatch(targeted.content[0].text, /node_modules/);
    assert.match(targeted.content[0].text, /\.artifacts/);
    assert.deepEqual((await search('**/package.json')).value.paths, []);
    const artifacts = await search('*.ts', '.artifacts');
    assert.deepEqual(artifacts.value.paths, ['.artifacts/file.ts']);
    assert.doesNotMatch(artifacts.content[0].text.split('已排除')[1], /\.artifacts/);
    assert.deepEqual((await search('**/*.ts', 'node_modules')).value.paths, ['node_modules/file.ts']);
    assert.deepEqual((await search('**/.git/**')).value.paths, []);
    assert.equal((await run('*.ts', 'build')).isError, true);
    const directoryFailure = async (path, message) => {
      const count = spills.length;
      const result = await run('*.ts', path);
      assert.equal(result.isError, true);
      assert.equal(result.error.message, message);
      assert.equal(result.content[0].text, message);
      assert.equal(result.value, undefined);
      assert.equal(JSON.stringify(result).includes(JSON.stringify(dir).slice(1, -1)), false);
      assert.equal(spills.length, count);
    };
    await directoryFailure('missing', '搜索目录不存在。');
    await directoryFailure('src/file.ts', '指定路径不是目录。');
    await directoryFailure('src/file.ts/child', '指定路径不是目录。');
    symlinkSync(dir, join(workspace, 'outside'), 'junction');
    for (const path of ['..', dir, 'outside', '.git']) assert.equal((await run('*', path)).isError, true, path);
    symlinkSync(join(workspace, 'src'), join(workspace, 'alias'), 'junction');
    assert.deepEqual((await search('*.ts', 'alias')).value.paths, ['src/file.ts']);
    // Replace the directory with a different inode at the same canonical
    // path after the native search collected its list, before it returns.
    writeFileSync(join(workspace, 'other', 'second.ts'), '');
    const spawn = LocalSubprocessRuntime.prototype.spawn;
    const replaceOnExit = t.mock.method(LocalSubprocessRuntime.prototype, 'spawn', function (...args) {
      const handle = spawn.apply(this, args);
      return { collected: handle.collected, done: handle.done.then(outcome => {
        renameSync(join(workspace, 'other'), join(workspace, 'previous'));
        mkdirSync(join(workspace, 'other'));
        return outcome;
      }) };
    }, { times: 1 });
    await directoryFailure('other', '搜索目录已变化，请重新查找。');
    assert.equal(replaceOnExit.mock.callCount(), 1);
    replaceOnExit.mock.restore();
    // Swap the canonical directory after scope validation, during native tool setup.
    const originalOrder = SystemPrompt.prototype.getSectionOrder;
    const swap = t.mock.method(SystemPrompt.prototype, 'getSectionOrder', function (...args) {
      renameSync(join(workspace, 'src'), join(workspace, 'moved'));
      symlinkSync(dir, join(workspace, 'src'), 'junction');
      return originalOrder.apply(this, args);
    }, { times: 1 });
    await directoryFailure('alias', '搜索目录已变化，请重新查找。');
    assert.equal(swap.mock.callCount() > 0, true);
    swap.mock.restore();
    assert.equal((await run('*', '.', AbortSignal.abort())).isError, true);
    assert.equal((await run('*', null)).isError, true);
    hold = true;
    const cancel = new AbortController(), pending = run('*', '.', cancel.signal);
    setTimeout(() => cancel.abort(), 10);
    const aborted = await pending;
    assert.equal(aborted.error?.info?.code, 'ABORTED');
    assert.equal(aborted.error.message, '文件搜索已取消。');
    assert.equal(aborted.content[0].text, aborted.error.message);
    assert.equal(runtime.nativeWork.size, 0);
    const timeout = await run('*');
    assert.equal(timeout.error?.info?.code, 'TOOL_TIMEOUT', timeout.error?.message);
    hold = false;
    for (const dispose of runtime.bindings) dispose();
    for (const dispose of release) dispose();
    assert.equal((await run('**/*.ts')).isError, true, 'unscoped native search exceeds the raw byte cap');
    await scope.dispose();
  });

const calculate = args => executeReadCapability('calculate', args);
const arithmetic = expression => calculate({ operation: 'arithmetic', expression }).result;

test('brain direct allowlist excludes every execution/mutation tool and unknown name', () => {
  assert.deepEqual(brainDirectToolNames, ['read', 'read_image', 'glob', 'grep', 'current_time', 'calculate', 'web_search', 'web_fetch', 'jarvis_organization_directory', 'jarvis_recent_reports_read']);
  for (const name of ['write', 'edit', 'bash', 'pwsh', 'working_directory', 'job_kill', 'skill', 'subagent', 'run_code', 'jarvis_work_submit', 'unknown']) assert.equal(isBrainDirectTool(name), false);
  assert.deepEqual(readCapabilityDefinitions.map(tool => tool.name), ['jarvis_organization_directory', 'jarvis_recent_reports_read', 'current_time', 'calculate']);
  assert.throws(() => executeReadCapability('unknown', {}), /未知/);
});

test('arithmetic evaluates precedence, brackets, decimals, signed powers and remainders deterministically', () => {
  for (const [expression, expected] of [['(2 + 3) * 4 - 6 / 2', 17], ['1.25e2 + .5', 125.5],
    ['-2^2', -4], ['(-2)^2', 4], ['2^3^2', 512], ['2^-2', .25], ['17 % 5', 2], ['-0', 0]]) assert.equal(arithmetic(expression), expected, expression);
});

test('arithmetic rejects code, non-finite results, invalid syntax and oversized work without executing input', () => {
  const cases = ['globalThis.__readCapabilityInjected = true', 'process.exit()', '1; 2', 'Math.sqrt(4)', '2 ** 4', '2(3)', '1 +',
    '()', '(1 + 2', '1 2', '1/0', '1%0', '1e101', '10^1000', '2^1001', '(-1)^.5', '1+'.repeat(128) + '1',
    '('.repeat(33) + '1' + ')'.repeat(33), '1'.repeat(513)];
  for (const expression of cases) assert.throws(() => arithmetic(expression), undefined, expression);
  assert.equal(globalThis.__readCapabilityInjected, undefined);
});

test('unit conversion handles distance, mass, duration, volume and affine temperature conversion', () => {
  for (const [value, from, to, expected] of [[1, 'mi', 'm', 1609.344], [1, 'lb', 'kg', .45359237],
    [2, 'h', 'min', 120], [500, 'ml', 'l', .5], [32, 'fahrenheit', 'celsius', 0], [100, 'celsius', 'fahrenheit', 212]]) {
    const actual = calculate({ operation: 'convert', value, from, to });
    assert.ok(Math.abs(actual.result - expected) < 1e-9, JSON.stringify(actual));
    assert.equal(actual.to, to);
  }
  for (const args of [{ value: 1, from: 'm', to: 'kg' }, { value: '1', from: 'm', to: 'km' },
    { value: Infinity, from: 'm', to: 'km' }, { value: 1, from: 'custom', to: 'm' }]) assert.throws(() => calculate({ operation: 'convert', ...args }));
});

test('date differences use explicit instants and leap days, including changing DST offsets', () => {
  assert.equal(calculate({ operation: 'date_difference', start: '2024-02-28', end: '2024-03-01', unit: 'day' }).result, 2);
  assert.equal(calculate({ operation: 'date_difference', start: '2026-03-08T01:30:00-05:00', end: '2026-03-08T03:30:00-04:00', unit: 'h' }).result, 1);
  assert.equal(calculate({ operation: 'date_difference', start: '2026-11-16T08:00:00+08:00', end: '2026-11-16T00:00:00Z', unit: 's' }).result, 0);
});

test('date addition uses bounded fixed elapsed durations and returns UTC', () => {
  assert.equal(calculate({ operation: 'date_add', date: '2024-02-28', amount: 1, unit: 'day' }).result, '2024-02-29T00:00:00.000Z');
  assert.equal(calculate({ operation: 'date_add', date: '2026-11-16T08:00:00+08:00', amount: -1.5, unit: 'h' }).result, '2026-11-15T22:30:00.000Z');
  assert.throws(() => calculate({ operation: 'date_add', date: '9999-12-31', amount: 1, unit: 'day' }), /0001–9999/);
  assert.throws(() => calculate({ operation: 'date_add', date: '2026-11-16', amount: 1e100, unit: 'week' }));
});

test('date operations reject rollover dates, local-zone ambiguity, unsupported units and missing fields', () => {
  for (const date of ['2026-02-29', '2024-02-30', '2026-00-10', '0000-01-01', '2026-11-16T12:00:00', '2026-11-16T24:00:00Z', '2026-11-16T00:00:00+24:00', 'next Monday']) {
    assert.throws(() => calculate({ operation: 'date_add', date, amount: 1, unit: 'day' }), undefined, date);
  }
  assert.throws(() => calculate({ operation: 'date_add', date: '2026-11-16', amount: 1, unit: 'month' }));
  assert.throws(() => calculate({ operation: 'date_difference', start: '2026-11-16', unit: 'day' }));
});

test('current_time reports one real injected instant in the requested IANA timezone', () => {
  const now = () => new Date('2026-11-16T00:02:03.123Z');
  assert.deepEqual(executeReadCapability('current_time', {}, { now }), {
    utc: '2026-11-16T00:02:03.123Z', unixMilliseconds: 1794787323123, timeZone: 'Asia/Shanghai', local: '2026-11-16T08:02:03.123+08:00',
  });
  assert.equal(executeReadCapability('current_time', { timeZone: 'America/New_York' }, { now }).local, '2026-11-15T19:02:03.123-05:00');
  assert.equal(executeReadCapability('current_time', {}, { now, timeZone: 'UTC' }).local, '2026-11-16T00:02:03.123+00:00');
});

test('production current_time reads the clock and rejects invalid timezone/input independently of schema', () => {
  const before = Date.now(), value = executeReadCapability('current_time', { timeZone: 'UTC' }), after = Date.now();
  assert.ok(value.unixMilliseconds >= before && value.unixMilliseconds <= after);
  for (const args of [{ timeZone: 'no-such/Timezone' }, { timeZone: '+08:00' }, { timeZone: null }, { timeZone: 'a'.repeat(101) }, { timezone: 'UTC' }, []]) assert.throws(() => executeReadCapability('current_time', args));
});

test('all calculations enforce argument types, required fields and per-operation keys without schema dispatch', () => {
  for (const args of [null, [], {}, { operation: 'arithmetic' }, { operation: 'arithmetic', expression: '1+1', script: 'evil' },
    { operation: 'arithmetic', expression: '1+1', amount: 2 }, { operation: 'convert', value: 1, from: 'm' },
    { operation: 'date_add', date: '2026-11-16', amount: '1', unit: 'day' }, { operation: 'shell', expression: '1+1' },
    Object.create({ operation: 'arithmetic', expression: '1+1' })]) assert.throws(() => calculate(args));
});
