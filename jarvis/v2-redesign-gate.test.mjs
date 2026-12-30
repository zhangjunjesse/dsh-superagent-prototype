import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { countTests, verifyV2RedesignGate } from '../scripts/verify-v2-redesign-gate.mjs';

const repo = resolve(import.meta.dirname, '..');
const script = join(repo, 'scripts/verify-v2-redesign-gate.mjs');
const ledgerFile = 'docs/governance/v2-redesign-ledger.json';
const baselineFile = 'docs/governance/v2-test-baseline.json';
const limitationsFile = 'docs/governance/known-limitations.md';
const spec = 'tests/queue.spec.ts';
const otherSpec = 'tests/outbox.spec.ts';
const coverage = 'jarvis/runtime/routing.test.mjs';
const caller = 'src/caller.ts';
const oneCase = "test('routing', () => assert.equal(route(1), 1));\n";
const twoCases = "it('first', () => expect(route(1)).toBe(1));\nit('second', () => expect(route(2)).toBe(2));\n";

function cli(root, batch, expectedStatus) {
  const child = spawnSync(process.execPath, [script, '--root', root, '--batch', String(batch), '--json'],
    { cwd: root, encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.status, expectedStatus, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}

// Preserve all mandatory IDs and batches. Small, independent callers let every test
// start from a passing gate, then break one condition without changing the checkout.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sj-v2-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, data) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof data === 'string' ? data : JSON.stringify(data));
  };
  const remove = path => rmSync(join(root, path));
  const ledger = JSON.parse(readFileSync(join(repo, ledgerFile), 'utf8'));
  const calls = [];
  for (const [index, item] of ledger.items.entries()) {
    calls.push('await runtime.route' + index + '();');
    item.productionChecks = [{
      description: '实际调用工作流程', anyOfFiles: [caller],
      pattern: 'runtime\\.route' + index + '\\s*\\(', minMatches: 1,
    }];
    item.antiPatternChecks = [{ file: caller, forbiddenPattern: 'legacyRoute\\(', description: '禁止旧调用' }];
    item.requiredTests = [{ filePattern: '^jarvis/runtime/routing\\.test\\.mjs$' }];
  }
  // The gate must apply the real immutable digest in temporary directories too.
  // Only the workspace contents are synthetic, with the full number of sites.
  const baseline = JSON.parse(readFileSync(join(repo, baselineFile), 'utf8'));
  for (const { path, caseCount } of baseline.files) {
    write(path, Array.from({ length: caseCount }, (_, i) => "test('" + i + "', () => assert.ok(true));\n").join(''));
  }
  write(ledgerFile, ledger);
  write(baselineFile, baseline);
  write(limitationsFile, '# 已知限制\n');
  write(caller, calls.join('\n'));
  write(spec, twoCases);
  write(coverage, oneCase);
  const verify = (batch = 0) => verifyV2RedesignGate({ root, batch });
  const pass = verify('all');
  assert.equal(pass.ok, true, JSON.stringify(pass.errors));
  assert.equal(pass.checkedItems, 73);
  return { root, write, remove, verify, calls, ledger, baseline };
}

function fails(result, code) {
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === code), JSON.stringify(result.errors));
}

test('锁定核对过的原始提交与每项生产检查，替代关系可以单独补充', () => {
  const { headCommit, files } = JSON.parse(readFileSync(join(repo, baselineFile), 'utf8'));
  const { items } = JSON.parse(readFileSync(join(repo, ledgerFile), 'utf8'));
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  assert.equal(headCommit, '1654cd178718ec7b89e6989836d55dbfd50c9f8c');
  assert.equal(digest({ headCommit, files }), '6287dcc46c3dba68e0de4f64856eea27313a48046c08886eb4a1d6fb41d36ca5');
  assert.equal(digest(items), '3454ce069e2755be8272479a20156a1b26e33158ef0665a21d2756f78083f766');
});

test('第 0 批通过当前工作区的接口和命令行检查', () => {
  for (const report of [verifyV2RedesignGate({ root: repo, batch: 0 }), cli(repo, 0, 0)]) {
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.deepEqual(report.errors, []);
    assert.equal(report.ledger.totalItems, 73);
    assert.equal(report.checkedItems, 0);
    assert.equal(report.baseline.totalFiles, 322);
    assert.equal(report.baseline.totalCases, 4926);
    assert.equal(report.baseline.totalSkips, 249);
    assert.ok(report.workspace.totalSkips <= report.baseline.totalSkips);
  }
});

test('更换基线提交或改写文件摘要都无法通过，命令行与接口同样拒绝', t => {
  const { root, write, verify, baseline } = fixture(t);
  write(baselineFile, { ...baseline, headCommit: 'a'.repeat(40) });
  fails(verify(), 'BASELINE');
  fails(cli(root, 0, 1), 'BASELINE');
  baseline.files[0].sha256 = '0'.repeat(64);
  write(baselineFile, baseline);
  fails(verify('all'), 'BASELINE');
  // Even internally consistent totals must not permit dropping an entry.
  const removed = baseline.files.shift();
  baseline.totalFiles--;
  baseline.totalCases -= removed.caseCount;
  baseline.totalSkips -= removed.skipCount;
  write(baselineFile, baseline);
  fails(verify(), 'BASELINE');
});

test('界面、端到端和原生测试也不能从基线删除', t => {
  const { baseline, remove, verify } = fixture(t);
  const extra = baseline.files.filter(f => /(?:\.spec\.tsx|\.(?:native|e2e)\.mjs)$/.test(f.path));
  assert.equal(extra.filter(f => f.path.endsWith('.spec.tsx')).length, 16);
  assert.equal(extra.filter(f => f.path.endsWith('.e2e.mjs')).length, 2);
  assert.equal(extra.filter(f => f.path.endsWith('.native.mjs')).length, 2);
  for (const { path } of extra) remove(path);
  const result = verify();
  fails(result, 'DELETED');
  assert.deepEqual(result.errors.map(error => error.path), extra.map(f => f.path));
});

test('新测试和已改动的原测试都必须有实际执行的内容', t => {
  const { verify, write } = fixture(t);
  const cases = [
    [spec, "it('x', () => {});\nit('y', async () => { /* empty */ });"],
    ['tests/nested/empty.spec.tsx', "it.each([1])('case', (n: number): void => { /* no checks */ });"],
    ['scripts/nested/empty.e2e.mjs', "test('e2e', function () { /* empty */ });"],
    ['jarvis/empty.native.mjs', "test('native', {timeout: 5}, async function empty() { ; });"],
    ['jarvis/nested/empty.test.mjs', "test('new', async t => { // empty\n });"],
  ];
  for (const [path, body] of cases) write(path, body);
  const result = verify();
  fails(result, 'EMPTY_TEST_BODY');
  assert.deepEqual(result.errors.map(error => error.path).sort(), cases.map(([path]) => path).sort());
  for (const [path] of cases) write(path, twoCases);
  write(coverage, "test('mock', () => { const fn = () => {}; assert.equal(fn(), undefined); });");
  assert.equal(verify().ok, true);
});

test('按声明位置统计测试，忽略正则、注释、字符串及测试体里的普通数据', () => {
  const source = [
    '// test.skip("example")', '/* it("removed", () => {}) */',
    'const input = "test.todo(123)";', 'const sample = /foo/.test(input);',
    "test('first', () => { const payload = { skip: true, todo: 2 } });",
    "t.test('nested', { skip: false }, () => {});",
    "it.each([1, 2])('row %d', () => {});",
    "test.skip('blocked', () => {}); test.fixme('later', () => {});",
    "it.skip('ignored', () => {}); test.todo('future');",
    "const settings = { skip: !available }; test('shared', settings, () => {});",
    "test('spread', { ...settings, timeout: 200 }, () => {});",
    "it('conditional', { todo: 'pending' }, () => {});",
    "test('runtime', t => { if (unsupported) t.skip('unsupported'); });",
  ].join('\n');
  assert.deepEqual(countTests(source), { caseCount: 11, skipCount: 8 });
});

test('第 1 批拒绝缺少调用方或只有注释的代码，第 0 批不提前验收', t => {
  const { calls, ledger, remove, verify, write } = fixture(t);
  const index = ledger.items.findIndex(item => item.batch === 1);
  calls[index] = '// ' + calls[index];
  write(caller, calls.join('\n'));
  assert.equal(verify().ok, true);
  fails(verify(1), 'PRODUCTION');
  remove(caller);
  fails(verify(1), 'PRODUCTION');
});

test('第 1 批发现仍在使用的旧调用，命令行也以失败退出', t => {
  const { calls, root, verify, write } = fixture(t);
  write(caller, calls.join('\n') + '\nlegacyRoute();');
  fails(verify(1), 'ANTI_PATTERN');
  fails(cli(root, 1, 1), 'ANTI_PATTERN');
});

test('各批次累计检查已有要求，最后一批和 all 均不能遗漏较早批次', t => {
  const { calls, ledger, verify, write } = fixture(t);
  const index = ledger.items.findIndex(item => item.batch === 2);
  calls[index] = '';
  write(caller, calls.join('\n'));
  const first = verify(1);
  assert.equal(first.ok, true);
  assert.equal(first.checkedItems, ledger.items.filter(item => item.batch === 1).length);
  for (const batch of [2, 3, 4, 'all']) fails(verify(batch), 'PRODUCTION');
});

test('缺少专项测试时生产代码齐全也不能通过', t => {
  const { remove, verify } = fixture(t);
  remove(coverage);
  assert.equal(verify().ok, true);
  fails(verify(1), 'REQUIRED_TEST');
});

test('其他文件新增用例不能抵消原测试文件的用例减少', t => {
  const { write, verify } = fixture(t);
  write(spec, oneCase);
  write(coverage, twoCases);
  fails(verify(), 'CASE_COUNT');
});

test('原文件和新增测试文件都不允许增加跳过或待办标记', t => {
  const { write, verify } = fixture(t);
  write(spec, twoCases.replace('it(', 'it.skip('));
  fails(verify(), 'SKIP_COUNT');
  write(spec, twoCases);
  for (const text of ["test.todo('later')", "test('new', { skip: true }, () => assert.ok(true))"]) {
    write('scripts/nested/new.test.mjs', text);
    fails(verify(), 'SKIP_COUNT');
  }
});

test('删除基线测试前必须登记替代关系', t => {
  const { remove, verify } = fixture(t);
  remove(spec);
  fails(verify(), 'DELETED');
});

test('替代测试必须全部存在，且只能从登记的批次起计入新增用例', t => {
  const { baseline, remove, verify, write } = fixture(t);
  const replacement = 'scripts/next.test.mjs';
  remove(spec);
  baseline.retiredTestMappings.push({
    retiredPath: spec, retiredInBatch: 1, replacementPaths: [coverage, replacement],
    minReplacementCases: 2, reason: '拆分路由和恢复测试',
  });
  write(baselineFile, baseline);
  fails(verify(1), 'RETIREMENT');
  write(replacement, oneCase);
  fails(verify(), 'RETIREMENT');
  assert.equal(verify(1).ok, true);
  baseline.retiredTestMappings[0].minReplacementCases = 3;
  write(baselineFile, baseline);
  fails(verify(1), 'RETIREMENT');
});

test('无效批次或提前登记不能生效，最后一批和 all 核实相同替代记录', t => {
  const { baseline, remove, verify, write } = fixture(t);
  remove(spec);
  write(coverage, twoCases);
  const mapping = { retiredPath: spec, replacementPaths: [coverage], minReplacementCases: 2, reason: '变更测试入口' };
  for (const retiredInBatch of [0, 1.5, 5, '2']) {
    write(baselineFile, { ...baseline, retiredTestMappings: [{ ...mapping, retiredInBatch }] });
    fails(verify('all'), 'RETIREMENT');
  }
  write(baselineFile, { ...baseline, retiredTestMappings: [{ ...mapping, retiredInBatch: 4 }] });
  fails(verify(3), 'RETIREMENT');
  assert.equal(verify(4).ok, true);
  assert.equal(verify('all').ok, true);
});

test('原有测试不能冒充新增覆盖，新文件也不能用一个用例替代两个', t => {
  const { baseline, remove, verify, write } = fixture(t);
  remove(spec);
  const mapping = { retiredPath: spec, retiredInBatch: 1, minReplacementCases: 1, reason: '替代队列用例' };
  for (const replacementPaths of [[otherSpec], [coverage], [otherSpec, coverage]]) {
    write(baselineFile, { ...baseline, retiredTestMappings: [{ ...mapping, replacementPaths }] });
    fails(verify(1), 'RETIREMENT');
  }
  write(otherSpec, twoCases + oneCase);
  assert.equal(verify(1).ok, true);
  write(coverage, oneCase.replace('test(', 'test.skip('));
  const skipped = verify(1);
  fails(skipped, 'RETIREMENT');
  fails(skipped, 'SKIP_COUNT');
  write(coverage, oneCase);
  write(baselineFile, { ...baseline, retiredTestMappings: [{ ...mapping, replacementPaths: [otherSpec] }] });
  fails(verify(1), 'RETIREMENT');
  write(otherSpec, twoCases + twoCases);
  assert.equal(verify(1).ok, true);
});

test('不同的删除记录不能共用同一个替代文件', t => {
  const { baseline, remove, verify, write } = fixture(t);
  write(coverage, twoCases + twoCases);
  for (const retiredPath of [spec, otherSpec]) {
    remove(retiredPath);
    baseline.retiredTestMappings.push({
      retiredPath, retiredInBatch: 1, replacementPaths: [coverage], minReplacementCases: 2, reason: '共用替代文件',
    });
  }
  write(baselineFile, baseline);
  fails(verify(1), 'RETIREMENT');
});

test('第 1 批起禁止把后续批次的必做项写进已知限制延后处理', t => {
  const { verify, write } = fixture(t);
  write(limitationsFile, 'R-18 延期到下一版再处理。');
  assert.equal(verify().ok, true);
  fails(verify(1), 'DEFERRAL');
  write(limitationsFile, '## v2 重构\n用户决定延后到下一版。\n');
  fails(verify(1), 'DEFERRAL');
  write(limitationsFile, '历史版本的其他问题延后处理。');
  assert.equal(verify(1).ok, true);
});

test('四份治理记录均禁止推迟必做项，也允许记录真实进展和旧版问题', t => {
  const { verify, write } = fixture(t);
  const docs = ['known-limitations', 'temporary-solutions', 'product-requirements', 'capability-matrix'];
  const paths = docs.map(name => 'docs/governance/' + name + '.md');
  const entries = ['U-05 暂缓', 'R18 deferred', 'A-01b 移至后续版本', '## D-04f\n延期处理'];
  paths.forEach((path, i) => write(path, entries[i]));
  const result = verify(1);
  fails(result, 'DEFERRAL');
  assert.deepEqual(result.errors.map(error => error.path), paths);
  for (const path of paths) write(path, '旧版 U-12 后续再处理。');
  write(paths[2], '## 延期处理\n- U-05');
  write(paths[3], '下一版再处理\nD-04f');
  assert.deepEqual(verify(1).errors.filter(e => e.code === 'DEFERRAL').map(e => e.path), paths.slice(2));
  write(paths[2], 'U-05 已完成。');
  write(paths[3], 'D-04f 已通过专项检查。');
  assert.equal(verify(1).ok, true);
});

test('第 0 批拒绝漏项、重复编号、批次越界和空检查', t => {
  const { ledger, verify, write } = fixture(t);
  const { items } = ledger;
  write(ledgerFile, { ...ledger, items: items.slice(1) });
  fails(verify(), 'LEDGER');
  for (const patch of [{ id: items[1].id }, { id: 'A-99' }, { category: 'user-decision' },
    { batch: 5 }, { batch: 2 }, { productionChecks: [] }, { requiredTests: [] },
    { requiredTests: [{ filePattern: '[' }] }, { antiPatternChecks: [{ forbiddenPattern: '[' }] }]) {
    write(ledgerFile, { ...ledger, items: [{ ...items[0], ...patch }, ...items.slice(1)] });
    fails(verify(), 'LEDGER');
  }
});

test('同一条生产检查不能靠拼接两个候选文件达标，空测试文件也不能算覆盖', t => {
  const { ledger, verify, write, calls } = fixture(t);
  const rule = ledger.items[0].productionChecks[0];
  rule.anyOfFiles.push('src/other.ts');
  rule.minMatches = 2;
  write(ledgerFile, ledger);
  write('src/other.ts', calls[0]);
  fails(verify(1), 'PRODUCTION');
  write('src/other.ts', [calls[0], calls[0]].join('\n'));
  assert.equal(verify(1).ok, true);
  write(coverage, '// ' + oneCase);
  fails(verify(1), 'REQUIRED_TEST');
});

test('基线总数必须与明细一致，同一替代文件不能重复计数', t => {
  const { baseline, write, remove, verify } = fixture(t);
  write(baselineFile, { ...baseline, totalCases: 1 });
  fails(verify(), 'BASELINE');
  remove(spec);
  baseline.retiredTestMappings.push({
    retiredPath: spec, retiredInBatch: 2, replacementPaths: [coverage, coverage],
    minReplacementCases: 2, reason: '重复记录同一文件',
  });
  write(baselineFile, baseline);
  fails(verify(2), 'RETIREMENT');
});
