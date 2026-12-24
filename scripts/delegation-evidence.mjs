/** Offline reconciliation of the retained diagnostic export. No business DB or model calls. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const metrics = ['非缓存输入', '缓存读取', '输出', '总计'];
function integer(value) {
  assert.match(value, /^\d+$/);
  assert(Number.isSafeInteger(Number(value)));
  return Number(value);
}
function sum(rows, field) { return rows.reduce((value, row) => value + integer(row[field]), 0); }
function onePer(rows, key) {
  const values = rows.map(key);
  assert(values.every(Boolean) && new Set(values).size === rows.length, 'missing or duplicate identity');
}
function table(directory, name, manifest) {
  const bytes = readFileSync(join(directory, name + '.csv'));
  // This export consists of unquoted fields only. Reject a different dialect instead of shifting columns.
  const [header, ...lines] = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trimEnd().split(/\r?\n/);
  const keys = header.split(',');
  assert(new Set(keys).size === keys.length && lines.length);
  manifest[name] = { rows: lines.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  return lines.map(line => {
    const values = line.split(',');
    assert(!line.includes('"') && keys.length === values.length, 'unsupported diagnostic export');
    return Object.fromEntries(keys.map((key, i) => [key, values[i]]));
  });
}
export function reconcile(directory) {
  const manifest = {};
  const read = name => table(directory, name, manifest);
  const stages = read('stages'), sessions = read('sessions'), steps = read('steps'), handoffs = read('handoffs');
  const measured = steps.filter(row => row.用量状态 !== '无用量');
  onePer(measured, row => row.用量事件日志);
  onePer(measured, row => row.会话 && row.原生序号 && JSON.stringify([row.会话, row.原生序号]));
  for (const row of steps) {
    assert(['有记录', '无用量', '单Token异常'].includes(row.用量状态));
    if (row.用量状态 === '无用量') {
      assert(metrics.every(field => ['', '0'].includes(row[field])));
      continue;
    }
    assert.equal(integer(row.总计), metrics.slice(0, 3).reduce((n, key) => n + integer(row[key]), 0));
  }
  for (const [groups, name, key] of [[stages, '阶段', '用量所属阶段'], [sessions, '会话', '会话']]) {
    onePer(groups, row => row[name]);
    assert(steps.every(row => groups.some(group => row[key] === group[name])));
    for (const group of groups) {
      const members = measured.filter(row => row[key] === group[name]);
      for (const field of metrics) assert.equal(integer(group[field]), sum(members, field), 'inconsistent ' + name + ' ' + field);
    }
  }
  let elapsedMs = 0;
  const instant = text => Date.parse('2026-' + text.replace(' ', 'T') + '+08:00');
  for (const [index, stage] of stages.entries()) {
    if (index) assert.equal(stage.开始_北京时间, stages[index - 1].结束_北京时间);
    const ms = instant(stage.结束_北京时间) - instant(stage.开始_北京时间);
    assert(ms > 0 && ms === Math.round(Number(stage.历时秒) * 1000));
    elapsedMs += ms;
  }
  const tables = { turns: read('turns'), jobs: read('jobs'), tickets: read('tickets'), tools: read('tools'), handoffs };
  for (const [name, rows] of Object.entries(tables)) {
    if (name !== 'tickets') assert(rows.every(row => sessions.some(s => s.会话 === row.会话)));
    onePer(rows, row => row[({ tickets: '票据前缀', turns: '开始日志', jobs: '登记日志', tools: '调用日志', handoffs: '首次上下文调用日志' })[name]]);
  }
  const { turns, tools } = tables;
  const turnKey = row => JSON.stringify([row.会话, row.原生轮次 ?? row.轮]);
  const stepKey = row => JSON.stringify([turnKey(row), row.步]);
  const modelSteps = steps.filter(row => row.步);
  const compactions = steps.filter(row => !row.步);
  onePer(turns, turnKey);
  onePer(modelSteps, stepKey);
  onePer(tools, row => row.回执日志);
  const turnIds = new Set(turns.map(turnKey)), stepIds = new Set(modelSteps.map(stepKey));
  assert(steps.every(row => turnIds.has(turnKey(row))), 'step has no turn');
  assert(tools.every(row => stepIds.has(stepKey(row)) && integer(row.回执日志) > integer(row.调用日志)), 'unpaired tool');
  const images = tools.filter(row => row.工具 === 'read_image');
  const contexts = tools.filter(row => row.工具 === 'delegation_context_read');
  for (const row of handoffs) {
    const calls = contexts.filter(call => call.会话 === row.会话);
    assert.equal(calls.length, integer(row.全部页数));
    assert.equal(Math.min(...calls.map(call => integer(call.调用日志))), integer(row.首次上下文调用日志));
  }
  assert.equal(sum(handoffs, '全部页数'), contexts.length);
  const reread = sum(handoffs, '重读字符');
  return { manifest, elapsedMs, tokens: Object.fromEntries(metrics.map(key => [key, sum(measured, key)])),
    modelSteps: modelSteps.length, compactionStarts: compactions.length, contextReads: contexts.length,
    assignmentPages: sum(handoffs, 'assignment页数'), imageCalls: images.length, imageErrors: sum(images, '回执报错'),
    unreported: steps.length - measured.length, anomalies: measured.filter(row => row.用量状态 === '单Token异常').length,
    assignmentChars: sum(handoffs, '唯一正文字符') + reread,
    repeatedChars: reread + sum(handoffs, 'review摘要重复字符') + sum(handoffs, 'execution摘要重复字符'),
    basis: 'diagnostic CSV aggregates only', billingVerified: false, originalPayloadsReplayed: false };
}

/** Compare only observations from authenticated owners, never display status or generated summaries. */
export function deliveryEndpoint(run) {
  const required = ['approval', 'evidence', 'delivery', 'conversation'];
  if (run.matterId) required.push('acceptance');
  if (run.outcome !== 'completed' || !run.workRef || !run.version || !run.conversationId ||
      !Number.isSafeInteger(run.revision) || !Number.isSafeInteger(run.startedAt)) return null;
  const times = [];
  for (const kind of required) {
    const fact = run.facts?.[kind];
    if (!fact || fact.confirmed !== true || fact.workRef !== run.workRef || fact.version !== run.version ||
        fact.revision !== run.revision || !Number.isSafeInteger(fact.at) || fact.at < run.startedAt) return null;
    if (kind === 'conversation' && fact.conversationId !== run.conversationId) return null;
    if (kind === 'acceptance' && (fact.matterId !== run.matterId || fact.status !== 'attention' || fact.actionType !== 'accept' || fact.defaulted !== false)) return null;
    times.push(fact.at);
  }
  return Math.max(...times);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Provide the isolated diagnostic CSV directory');
  console.log(JSON.stringify(reconcile(process.argv[2]), null, 2));
}
