import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

test('an open chat handoff follows admission changes even when the parent ticket timestamp stays fixed', async t => {
  const read = name => readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');
  const { window } = new JSDOM(read('index.html'), { url: 'http://localhost/jarvis/', runScripts: 'dangerously', pretendToBeVisual: true });
  t.after(() => window.close());
  const workRef = 'JW-admission', binding = { conversationId: 'chat', generation: 1, dshSessionId: 'daily', status: 'ready' };
  const from = { instanceId: 'root', name: '集团' }, to = { instanceId: 'studio', name: '研发部' };
  let phase = '等待唤醒', poll, details = 0;
  const timer = window.setTimeout.bind(window);
  window.setTimeout = (fn, ms, ...args) => {
    if (ms === 5000 && fn.name === 'refreshTasks') { poll = fn; return 1; }
    return timer(fn, ms, ...args);
  };
  window.assistantIdentity = { name: '贾维斯' };
  window.jarvis = { ready: Promise.resolve(), url: path => path, state: { binding, runtime: 'dsh', tasksAvailable: true,
    model: { value: { endpoint: 'test' } }, active: null, turns: [{ id: 'turn', user: '交办', assistant: '已交办', status: 'complete',
      gatewayReceipts: [{ workRef, commandId: 'cmd', status: 'queued', receivedAt: '2026-12-18T10:00:00Z' }] }] },
  api: async path => {
    const item = { workRef, conversationId: 'chat', status: 'routing', statusLabel: phase, availability: 'live',
      updatedAt: '2026-12-18T10:01:00Z', owner: from, execution: { kind: 'delegated', ...to, ticketId: null, workerId: null },
      admissions: [{ ...to, status: 'routing', statusLabel: phase }] };
    const page = { binding, conversationId: 'chat', observedAt: new Date().toISOString() };
    if (!path.startsWith('/api/tasks/')) return { ...page, items: [item] };
    details++;
    return { ...page, item: { ...item, delegations: [{ from, to, statusLabel: phase, childTicketId: null }] } };
  } };
  const script = window.document.createElement('script');
  script.textContent = read('chat.js');
  window.document.body.append(script);
  const wait = async check => {
    for (let i = 0; i < 100 && !check(); i++) await delay(10);
    assert.ok(check());
  };
  await wait(() => poll);
  const card = window.document.querySelector('.chat-task-card');
  card.querySelector('details').open = true;
  const trace = () => card.querySelector('.chat-task-route')?.textContent;
  await wait(() => trace()?.includes('等待唤醒'));
  await poll();
  assert.equal(details, 1);
  phase = '正在准备接单';
  await poll();
  await wait(() => trace()?.includes(phase));
  assert.equal(details, 2);
  assert.match(card.querySelector('summary').textContent, /研发部/);
  assert.doesNotMatch(trace(), /等待唤醒/);
});
