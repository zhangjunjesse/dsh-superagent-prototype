import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliveryEndpoint, reconcile } from './delegation-evidence.mjs';

test('diagnostic cross-checks bind model steps, distinct receipts and context calls to their original turn', t => {
  const directory = mkdtempSync(join(tmpdir(), 'handoff-diagnosis-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const save = (name, data) => writeFileSync(join(directory, name + '.csv'), data);
  const totals = '非缓存输入,缓存读取,输出,总计';
  save('stages', `阶段,开始_北京时间,结束_北京时间,历时秒,${totals}\na,12-18 23:59:59.000,12-19 00:00:00.000,1,3,2,1,6`);
  save('sessions', `会话,${totals}\ns,3,2,1,6`);
  save('steps', `会话,轮,步,用量状态,用量事件日志,原生序号,用量所属阶段,${totals}\ns,1,1,有记录,2,1,a,3,2,1,6\ns,1,,无用量,,,a,,,,`);
  save('handoffs', '会话,首次上下文调用日志,全部页数,assignment页数,唯一正文字符,重读字符,review摘要重复字符,execution摘要重复字符\ns,3,1,1,9,2,1,3');
  save('jobs', '会话,登记日志\ns,8');
  save('tickets', '票据前缀\na');
  save('turns', '会话,原生轮次,开始日志\ns,1,1');
  const calls = '会话,轮,步,工具,调用日志,回执日志,回执报错\ns,1,1,delegation_context_read,3,4,0\ns,1,1,read_image,5,6,1';
  save('tools', calls);
  assert.deepEqual(({ ...reconcile(directory), manifest: null }), {
    manifest: null, elapsedMs: 1000, tokens: { 非缓存输入: 3, 缓存读取: 2, 输出: 1, 总计: 6 },
    modelSteps: 1, compactionStarts: 1, contextReads: 1, assignmentPages: 1, imageCalls: 1, imageErrors: 1,
    unreported: 1, anomalies: 0, assignmentChars: 11, repeatedChars: 6,
    basis: 'diagnostic CSV aggregates only', billingVerified: false, originalPayloadsReplayed: false,
  });
  for (const change of ['s,1,1,read_image,5,4,1', 's,1,2,read_image,5,6,1', 's,2,1,read_image,5,6,1', 's,1,1,delegation_context_read,5,6,0']) {
    save('tools', calls.slice(0, calls.lastIndexOf('\n') + 1) + change);
    assert.throws(() => reconcile(directory));
  }
});

test('the first acceptance hint never stops the clock before the last required delivery receipt', () => {
  const identity = { workRef: 'JW-A', version: 'head-a', revision: 4 };
  const receipt = { ...identity, confirmed: true, at: 120 };
  const facts = { approval: receipt, evidence: { ...receipt, at: 160 }, delivery: { ...receipt, at: 140 },
    conversation: { ...receipt, conversationId: 'chat' },
    acceptance: { ...receipt, matterId: 'm', status: 'attention', actionType: 'accept', defaulted: false } };
  const run = { ...identity, outcome: 'completed', startedAt: 100, matterId: 'm', conversationId: 'chat', facts };
  assert.equal(deliveryEndpoint(run), 160);
  for (const patch of [{ outcome: 'cancelled' }, { revision: 5 }, { version: 'head-b' }, { conversationId: 'other' },
    { facts: { ...facts, delivery: undefined } }, { facts: { ...facts, acceptance: { ...facts.acceptance, defaulted: true } } }]) {
    assert.equal(deliveryEndpoint({ ...run, ...patch }), null);
  }
});
