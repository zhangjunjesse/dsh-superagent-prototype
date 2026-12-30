#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { globSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const repo = resolve(import.meta.dirname, '..');
const ledgerPath = 'docs/governance/v2-redesign-ledger.json';
const baselinePath = 'docs/governance/v2-test-baseline.json';
const governancePaths = [
  'docs/governance/known-limitations.md',
  'docs/governance/temporary-solutions.md',
  'docs/governance/product-requirements.md',
  'docs/governance/capability-matrix.md',
];
const FROZEN_HEAD_COMMIT = '1654cd178718ec7b89e6989836d55dbfd50c9f8c';
const FROZEN_DIGEST = '6287dcc46c3dba68e0de4f64856eea27313a48046c08886eb4a1d6fb41d36ca5';
const testPath = /^(?:tests\/(?:[^/]+\/)*[^/]+\.spec\.tsx?|(?:jarvis|scripts)\/(?:[^/]+\/)*[^/]+\.(?:test|e2e|native)\.mjs)$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Static declaration sites, never expanded rows or executed callbacks. Keep fixture strings,
// comments, RegExp.test(), and nested template literals out of the count. The same lexer
// removes comments from production code without breaking URLs or quoted Git arguments.
function scan(source, commentsOnly = false) {
  const tokens = [], chunks = [], templates = [];
  const token = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[\w$]+|\.\.\.|=>|./gy;
  const template = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))*(?:`|\$\{)/y;
  const regex = /\/(?:\\[^\r\n]|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/y;
  let start = 0, depth = 0, match;
  while ((match = token.exec(source))) {
    let value = match[0];
    if (value.startsWith('//') || value.startsWith('/*')) {
      if (commentsOnly) {
        chunks.push(source.slice(start, match.index), ' ');
        start = token.lastIndex;
      }
      continue;
    }
    if (/^\s/.test(value)) continue;
    if (value === '/' && (!tokens.length || /^(?:[(:=,;!&|?{\[]|=>|return|throw|case)$/.test(tokens.at(-1)))) {
      regex.lastIndex = match.index;
      if (regex.test(source)) {
        token.lastIndex = regex.lastIndex;
        value = '/regexp/';
      }
    }
    if (value === '`' || (value === '}' && templates.at(-1) === depth)) {
      if (value === '}') templates.pop();
      template.lastIndex = token.lastIndex;
      if (!template.test(source)) break;
      token.lastIndex = template.lastIndex;
      if (source[token.lastIndex - 1] === '{') templates.push(depth);
      value = '`';
    } else if (value === '{') depth++;
    else if (value === '}') depth--;
    tokens.push(value);
  }
  return commentsOnly ? chunks.join('') + source.slice(start) : tokens;
}

const skipped = new Set(['skip', 'todo', 'fixme', 'skipIf', 'runIf']);
const modifiers = new Set([...skipped, 'each', 'for', 'only', 'concurrent', 'sequential', 'fails', 'serial', 'parallel', 'describe']);
function inspectTests(source) {
  const words = scan(source);
  const end = new Map(), stack = [], options = new Set();
  for (const [i, word] of words.entries()) {
    if (['(', '{', '['].includes(word)) stack.push(i);
    if ([')', '}', ']'].includes(word)) end.set(stack.pop(), i);
  }
  // Only inspect direct arguments / option keys, never a payload inside a test body.
  function* fields(open) {
    let first = open + 1;
    for (let i = first; i < end.get(open); i++) {
      if (words[i] === ',') { yield first; first = i + 1; }
      else if (end.has(i)) i = end.get(i);
    }
    if (first < end.get(open)) yield first;
  }
  function hasSkip(at) {
    if (words[at] !== '{') return options.has(words[at]);
    for (const i of fields(at)) {
      if (words[i] === '...' && options.has(words[i + 1])) return true;
      if (!/^(?:skip|todo|fixme)$/.test(words[i].replace(/^['"]|['"]$/g, ''))) continue;
      if (words[i + 1] !== ':' || words[i + 2] !== 'false' || ![',', '}'].includes(words[i + 3])) return true;
    }
    return false;
  }

  // Only a direct callback argument is a test body. Nested spies and teardown
  // callbacks are often intentionally empty and must not conceal or fail a test.
  function emptyCallback(start) {
    let i = start;
    if (words[i] === 'async' && words[i + 1] !== '=>') i++;
    const classic = words[i] === 'function';
    if (classic) {
      i++;
      if (words[i] === '*') i++;
      if (words[i] !== '(') i++; // optional name
    }
    if (words[i] === '(' && end.has(i)) i = end.get(i) + 1;
    else if (!classic && words[i + 1] === '=>') i++;
    else return false;
    if (words[i] === ':') {
      // Explicit TypeScript return type, e.g. Promise<void>.
      while (i < words.length && !['=>', '{', ',', ')'].includes(words[i])) i++;
    }
    if (!classic && words[i++] !== '=>') return false;
    if (words[i++] !== '{') return false;
    while (words[i] === ';') i++;
    return words[i] === '}';
  }

  let caseCount = 0, skipCount = 0, emptyCount = 0;
  for (const [i, word] of words.entries()) {
    if (word === '=' && words[i + 1] === '{' && hasSkip(i + 1)) options.add(words[i - 1]);
    if (['t', 'ctx', 'context'].includes(word) && words[i + 1] === '.' &&
        skipped.has(words[i + 2]) && words[i + 3] === '(') skipCount++;
    if (!/^(?:test|it|describe|suite|xit|xtest|xdescribe)$/.test(word)) continue;
    if (words[i - 1] === 'function' || (words[i - 1] === '.' && !['t', 'ctx', 'context'].includes(words[i - 2]))) continue;
    let j = i + 1, suite = /describe|suite/.test(word), skip = word.startsWith('x');
    while (words[j] === '.' && modifiers.has(words[j + 1])) {
      const name = words[j + 1];
      suite ||= name === 'describe';
      skip ||= skipped.has(name);
      j += 2;
      if (['each', 'for', 'skipIf', 'runIf'].includes(name)) {
        if (words[j] === '`') j++;
        else if (words[j] === '(') j = end.get(j) + 1;
      }
    }
    if (words[j] !== '(' || !end.has(j)) continue;
    const args = [...fields(j)];
    if (skip || hasSkip(args[0]) || hasSkip(args[1])) skipCount++;
    // Playwright also allows test.skip(condition, reason) inside a running test.
    const annotation = word === 'test' && skip && args.length < 3 &&
      (!args.length || (args.length === 2 && /^['"`]/.test(words[args[1]])));
    if (!suite && !annotation) {
      caseCount++;
      if (args.some(emptyCallback)) emptyCount++;
    }
  }
  return { caseCount, skipCount, emptyCount };
}

export function countTests(source) {
  const { caseCount, skipCount } = inspectTests(source);
  return { caseCount, skipCount };
}

export function testRecord(path, bytes) {
  return { path, ...countTests(bytes.toString('utf8')), sha256: sha256(bytes) };
}

// Batch membership is part of the freeze. Moving a required check to a later batch
// must not turn an incomplete earlier batch green.
const batches = [
  'A-01a A-02a A-02b A-03 A-04 A-05a A-05b R-01 R-05 R-11',
  'A-06a A-06b A-06c B-01a B-01b B-05a B-05b R-04 R-06 R-08 R-09 R-12 U-02',
  'B-02a B-02b B-02c B-02d B-03a B-03b B-04a B-04b D-01a D-01b D-03a D-03b R-02 R-03 R-07 R-10 R-13 R-16 R-17 U-01 U-03',
  'A-07 C-01a C-01b C-02 C-03a C-03b C-04 C-05a C-05b C-05c D-02 D-04a D-04b D-04c D-04d D-04e D-04f D-05 E-01 E-02a E-02b E-02c E-03a E-03b R-14 R-15 R-18 U-04 U-05',
].map(ids => new Set(ids.split(' ')));
const required = new Map();
for (const ids of batches) {
  for (const id of ids) {
    required.set(id, id.startsWith('R-') ? 'adversarial-redline' : id.startsWith('U-') ? 'user-decision' : 'audit-subdefect');
  }
}
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const validBatch = n => Number.isInteger(n) && n >= 1 && n <= 4;
const natural = n => Number.isSafeInteger(n) && n >= 0;
const list = a => Array.isArray(a) && a.length > 0;
const unique = a => list(a) && new Set(a).size === a.length;
const localPath = path => nonempty(path) && !/[\\:\0]/.test(path) &&
  path.split('/').every(part => part && part !== '.' && part !== '..');
const isTest = path => localPath(path) && testPath.test(path);
const production = path => localPath(path) && !isTest(path) && !path.startsWith('tests/') &&
  !/(?:^|[./-])(?:fixture|test|spec)(?:[./-]|$)/.test(path) && ![ledgerPath, baselinePath, ...governancePaths].includes(path);
function pattern(value) {
  if (!nonempty(value)) return false;
  try { return !new RegExp(value, 'm').test(''); }
  catch { return false; }
}

function checkLedger(items, fail) {
  if (!Array.isArray(items) || items.length !== 73) {
    fail('LEDGER', '必须保留 73 项，其中审计 50 项、故障验证 18 项、用户决定 5 项');
    return;
  }
  const seen = new Set();
  for (const item of items) {
    const { id, category, batch, title, description, productionChecks: checks,
      antiPatternChecks: anti = [], requiredTests: tests } = item ?? {};
    if (!required.has(id) || required.get(id) !== category || seen.has(id)) {
      fail('LEDGER', '编号重复、未知或分类错误', { id });
    }
    seen.add(id);
    if (!validBatch(batch) || !batches[batch - 1].has(id) || !nonempty(title) || !nonempty(description)) {
      fail('LEDGER', '批次、标题或说明无效', { id });
    }
    if (!list(checks) || !checks.every(c => nonempty(c?.description) && unique(c.anyOfFiles) &&
      c.anyOfFiles.every(production) && pattern(c.pattern) && natural(c.minMatches) && c.minMatches > 0)) {
      fail('LEDGER', '生产代码检查缺失或格式错误', { id });
    }
    if (!Array.isArray(anti) || !anti.every(c => nonempty(c?.description) && production(c.file) && pattern(c.forbiddenPattern))) {
      fail('LEDGER', '禁用行为检查格式错误', { id });
    }
    if (!list(tests) || !tests.every(t => pattern(t?.filePattern))) fail('LEDGER', '专项测试缺失或匹配规则无效', { id });
  }
}

function totals(files) {
  return {
    totalFiles: files.length,
    totalCases: files.reduce((n, file) => n + file.caseCount, 0),
    totalSkips: files.reduce((n, file) => n + file.skipCount, 0),
  };
}

function checkBaseline(baseline, target, fail) {
  const { files, headCommit, retiredTestMappings } = baseline ?? {};
  if (headCommit !== FROZEN_HEAD_COMMIT || !list(files) || !Array.isArray(retiredTestMappings) ||
      !files.every(f => isTest(f?.path) && natural(f.caseCount) && natural(f.skipCount) && /^[0-9a-f]{64}$/.test(f.sha256)) ||
      !unique(files.map(f => f.path)) || Object.entries(totals(files)).some(([key, n]) => baseline[key] !== n)) {
    fail('BASELINE', '基线文件、提交、摘要或统计总数无效');
    return;
  }
  // Totals are derived above. Only retirement mappings may evolve independently.
  const frozenBaselinePayload = JSON.stringify({ headCommit, files });
  if (sha256(frozenBaselinePayload) !== FROZEN_DIGEST) {
    fail('BASELINE', '基线与原提交不一致。请保留原文件记录，单独登记替代关系');
    return;
  }
  const frozen = new Map(files.map(f => [f.path, f]));
  const retired = new Map(), replacements = new Set();
  for (const record of retiredTestMappings) {
    const { retiredPath: path, retiredInBatch, replacementPaths: paths, minReplacementCases: min, reason } = record ?? {};
    if (!frozen.has(path) || retired.has(path) || !validBatch(retiredInBatch) || retiredInBatch > target ||
        !unique(paths) || !paths.every(p => isTest(p) && p !== path && !replacements.has(p)) ||
        !natural(min) || min === 0 || !nonempty(reason)) {
      fail('RETIREMENT', '替代关系无效，请核对原测试、替代文件、批次、最低用例数和原因', { path });
      continue;
    }
    retired.set(path, record);
    for (const replacement of paths) replacements.add(replacement);
  }
  return { frozen, retired };
}

function readTests(root, frozen, fail) {
  const live = new Map();
  function visit(dir) {
    const path = join(root, dir);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const relative = dir + '/' + entry.name;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git') visit(relative);
      } else if (isTest(relative)) {
        if (!entry.isFile()) {
          fail('BASELINE', '测试路径必须是普通文件', { path: relative });
          continue;
        }
        const bytes = readFileSync(join(root, relative)), original = frozen.get(relative);
        const record = original && original.sha256 === sha256(bytes)
          ? original : { path: relative, ...inspectTests(bytes.toString('utf8')) };
        if (record.emptyCount) {
          fail('EMPTY_TEST_BODY', '测试函数中没有执行任何操作，请补充实际检查', { path: relative, actual: record.emptyCount });
        }
        live.set(relative, record);
        if (record.skipCount > (original?.skipCount ?? 0)) {
          fail('SKIP_COUNT', '跳过或待办标记增加', { path: relative, expected: original?.skipCount ?? 0, actual: record.skipCount });
        }
        if (original && record.caseCount < original.caseCount) {
          fail('CASE_COUNT', '测试用例减少', { path: relative, expected: original.caseCount, actual: record.caseCount });
        }
      }
    }
  }
  for (const dir of ['tests', 'jarvis', 'scripts']) visit(dir);
  return live;
}

function compareTests({ frozen, retired }, live, fail) {
  for (const path of frozen.keys()) {
    const mapping = retired.get(path);
    if (!mapping) {
      if (!live.has(path)) fail('DELETED', '原测试文件已删除，未登记替代测试', { path });
      continue;
    }
    if (live.has(path)) fail('RETIREMENT', '登记为已移除的文件仍存在', { path });
    // A replacement earns credit only for newly added cases. The original
    // contract of any pre-existing file remains covered by its own baseline.
    let added = 0;
    for (const replacement of mapping.replacementPaths) {
      const file = live.get(replacement), original = frozen.get(replacement);
      if (!file?.caseCount) {
        fail('RETIREMENT', '替代文件缺失或没有测试用例', { path, replacement });
        continue;
      }
      if (file.skipCount > (original?.skipCount ?? 0)) {
        fail('RETIREMENT', '替代测试不能增加跳过或待办标记', { path, replacement });
      }
      added += file.caseCount - (original?.caseCount ?? 0);
    }
    const expected = Math.max(mapping.minReplacementCases, frozen.get(path).caseCount);
    if (added < expected) {
      fail('RETIREMENT', '替代文件实际新增的用例不足', { path, expected, actual: added });
    }
  }
}

function checkDeferrals(root, items, fail) {
  const aliases = [...required.keys(), 'A-01b', ...[...required.keys()].map(id => id.slice(0, 4))];
  const ids = new RegExp('(?<![a-z0-9])(?:' + aliases.map(id => id.replace('-', '[-‐‑–—]?')).join('|') + ')(?![a-z0-9])', 'i');
  const defer = /延期|延后|推迟|暂缓|暂不|后续再|以后再|下(?:一|个)(?:批|版|个版本)|不纳入|豁免|跳过|改期|待以后|未实现|暂时不做|移至后续|推后|待定|defer|postpon|out of scope|waiv|backlog|later (?:batch|release)|next (?:version|release)/i;
  const v2 = /\bv2\b|v2重构|零缝补|73\s*项|(?:审计|复审|验收|对抗)红线|用户决定|redlines?|HostRepoBroker|WarmSlotPool|ExternalOperationLedger|ScopedRouter|MaterialGrant|AcceptanceSpec|ProjectProfile|HealthInspector|DeterministicAdmission|LaunchLock|OperationPermits|HostAttestedConstraints|PullRegistry|DecisionLedger|CompletionPolicy/i;
  for (const path of governancePaths) {
    const file = join(root, path);
    if (!lstatSync(file, { throwIfNoEntry: false })) continue;
    const lines = readFileSync(file, 'utf8').normalize('NFKC').split(/\r?\n/);
    let heading = '', paragraph = '';
    for (const [index, line] of lines.entries()) {
      if (/^#+\s/.test(line)) heading = line;
      if (!line.trim() || /^\s*(?:[-*+|#]|\d+[.)]\s)/.test(line)) paragraph = '';
      // Keep a wrapped line of the same paragraph, but never borrow an ID from
      // another table row. Requirements and capability records can cite a
      // completed item. Listing it as a known limitation already defers it.
      const subject = [heading, paragraph, line].join(' ');
      if ((ids.test(line) && (path.endsWith('/known-limitations.md') || defer.test(heading) || defer.test(paragraph))) ||
          (defer.test(line) && (ids.test(subject) || v2.test(subject) || items.some(item => subject.includes(item.title))))) {
        fail('DEFERRAL', '不得把必做项推迟处理', { path, line: index + 1 });
      }
      paragraph = line;
    }
  }
}

// Match each production rule in a single candidate, never by joining unrelated files.
// Exclude test and fixture modules even if a production glob also selects them.
function checkBatch(root, items, live, fail) {
  const cache = new Map(), paths = new Map();
  function expand(name) {
    if (!paths.has(name)) {
      const found = name.includes('*') ? globSync(name, { cwd: root }).map(p => p.replaceAll('\\', '/')) : [name];
      paths.set(name, found.filter(p => production(p) && lstatSync(join(root, p), { throwIfNoEntry: false })?.isFile()));
    }
    return paths.get(name);
  }
  function code(file) {
    if (!cache.has(file)) {
      const data = readFileSync(join(root, file), 'utf8');
      const text = /\.[cm]?[jt]sx?$/.test(file) ? scan(data, true)
        : file.endsWith('.html') ? data.replace(/<!--[\s\S]*?-->/g, '')
        : data.replace(/^\s*#.*$/gm, '');
      cache.set(file, text);
    }
    return cache.get(file);
  }
  const covered = [...live.values()].filter(file => file.caseCount > 0).map(file => file.path);
  for (const { id, productionChecks, antiPatternChecks = [], requiredTests } of items) {
    for (const { description, anyOfFiles, pattern, minMatches } of productionChecks) {
      const re = new RegExp(pattern, 'gm');
      let best = 0;
      for (const file of new Set(anyOfFiles.flatMap(expand))) {
        let count = 0;
        for (const match of code(file).matchAll(re)) if (match[0] && ++count >= minMatches) break;
        best = Math.max(best, count);
        if (best >= minMatches) break;
      }
      if (best < minMatches) fail('PRODUCTION', description, { id, anyOfFiles, expected: minMatches, actual: best });
    }
    for (const { description, file, forbiddenPattern } of antiPatternChecks) {
      const re = new RegExp(forbiddenPattern, 'm');
      for (const path of expand(file)) {
        if (re.test(code(path))) fail('ANTI_PATTERN', description, { id, path });
      }
    }
    for (const { filePattern } of requiredTests) {
      const re = new RegExp(filePattern);
      if (!covered.some(path => re.test(path))) fail('REQUIRED_TEST', '缺少有测试用例的专项文件', { id, filePattern });
    }
  }
}

export function verifyV2RedesignGate({ root = repo, batch = 0 } = {}) {
  const errors = [];
  const fail = (code, message, details) => errors.push({ code, message, ...details });
  const report = { ok: false, batch, checkedItems: 0, errors };
  if (!['0', '1', '2', '3', '4', 'all'].includes(String(batch))) {
    fail('ARGUMENT', '批次只能为 0、1、2、3、4 或 all');
    return report;
  }
  const target = batch === 'all' ? 4 : Number(batch);
  report.batch = batch === 'all' ? batch : target;
  function read(path, code) {
    try { return JSON.parse(readFileSync(join(root, path), 'utf8')); }
    catch (error) { fail(code, error.message, { path }); }
  }
  try {
    root = resolve(root);
    const ledger = read(ledgerPath, 'LEDGER');
    const baseline = read(baselinePath, 'BASELINE');
    checkLedger(ledger?.items, fail);
    const lock = checkBaseline(baseline, target, fail);
    const valid = !errors.some(error => error.code === 'LEDGER');
    if (valid) {
      const counts = Object.groupBy(ledger.items, item => item.category);
      report.ledger = {
        totalItems: ledger.items.length,
        audit: counts['audit-subdefect'].length,
        redlines: counts['adversarial-redline'].length,
        decisions: counts['user-decision'].length,
      };
    }
    if (lock) {
      report.baseline = { headCommit: baseline.headCommit, ...totals(baseline.files), retiredFiles: lock.retired.size };
      const live = readTests(root, lock.frozen, fail);
      compareTests(lock, live, fail);
      report.workspace = totals([...live.values()]);
      if (target && valid) {
        const items = ledger.items.filter(item => item.batch <= target);
        report.checkedItems = items.length;
        checkDeferrals(root, ledger.items, fail);
        checkBatch(root, items, live, fail);
      }
    }
  } catch (error) { fail('READ_ERROR', error.message); }
  report.ok = !errors.length;
  return report;
}

function summary(result) {
  const { ledger, baseline, workspace, checkedItems, errors } = result;
  console.log(`第 ${result.batch} 批检查${result.ok ? '通过' : '未通过'}，共 ${errors.length} 个问题`);
  if (ledger) console.log(`清单 ${ledger.totalItems} 项（审计 ${ledger.audit}，红线 ${ledger.redlines}，用户决定 ${ledger.decisions}），本批累计检查 ${checkedItems} 项生产代码`);
  if (baseline && workspace) {
    console.log('范围      文件数  用例数  跳过及条件标记');
    for (const [name, row] of [['基线  ', baseline], ['工作区', workspace]]) {
      console.log(name + [row.totalFiles, row.totalCases, row.totalSkips].map(n => String(n).padStart(8)).join(''));
    }
  }
  for (const error of errors) {
    console.log([error.code, error.id, error.message, error.path, error.line, error.anyOfFiles?.join(' 或 '),
      error.filePattern, error.replacement, error.expected != null ? `预期 ${error.expected}，实际 ${error.actual}` : null].filter(Boolean).join('  '));
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { batch: { type: 'string' }, root: { type: 'string' }, json: { type: 'boolean' } } });
    const result = verifyV2RedesignGate(values);
    if (values.json) console.log(JSON.stringify(result));
    else summary(result);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    const errors = [{ code: 'ARGUMENT', message: error.message }];
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, errors }));
    else console.error(error.message);
    process.exitCode = 1;
  }
}
