import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { JarvisRuntime } from './dsh/runtime.mjs';
import { createJarvisHandler } from './dsh/index.mjs';
import { createApp } from './server.mjs';
import { defaultModel } from './config.mjs';

const publicRoot = new URL('./public/', import.meta.url);
const readPublic = name => readFileSync(new URL(name, publicRoot), 'utf8');

async function until(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + label);
    await delay(15);
  }
}

function dshHarness(t) {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-thinking-dsh-'));
  const events = [];
  const listeners = new Map();
  const agents = new Map();
  const on = (name, fn) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(fn);
    return () => listeners.get(name)?.delete(fn);
  };
  const emit = (name, ...args) => {
    for (const fn of [...(listeners.get(name) ?? [])]) fn(...args);
  };
  const ctx = {
    on,
    get: () => undefined,
    tools: { get: () => undefined },
    llm: {
      resolveCallConfig: async value => value,
    },
    sessionPersistence: {
      stat: async () => null,
      flush: async () => {},
    },
    sessionController: {
      modelCatalog: async () => ({
        groups: [{
          id: 'fixture',
          name: 'Fixture',
          models: [{
            id: 'reasoner',
            name: 'Reasoner',
            reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
          }],
        }],
      }),
      resolveAgent: async id => (agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
      create: async ({ sessionId }) => {
        const agent = {
          id: sessionId,
          status: 'idle',
          inbox: { nextTurn: [], nextStep: [] },
          session: { header: {}, snapshotEvents: () => events },
          ctx: { on, tools: { schemas: () => [], guard: () => () => {} }, systemPrompt: { section: () => () => {} } },
          cancel: () => {},
          whenIdle: async () => {},
        };
        agents.set(sessionId, agent);
      },
      prompt: async () => {},
    },
  };
  const dataFile = join(directory, 'state.sqlite');
  const runtime = new JarvisRuntime(ctx, { dataFile, stateDir: directory, workspace: directory });
  t.after(async () => {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { runtime, ctx, getAgent: () => runtime.agent, events, emit, dataFile, directory };
}

test('DSH runtime streams reasoning-delta in real time, separates multi-step reasoning, resets failed attempts, and persists across restart', async t => {
  const { runtime, ctx, getAgent, events, emit, dataFile, directory } = dshHarness(t);
  await runtime.ready();
  const agent = getAgent();
  const model = runtime.model();
  await runtime.saveModel({
    revision: model.revision,
    value: { ...model.value, endpoint: 'fixture', model: 'reasoner', reasoning: 'high', stream: true },
  });

  const frames = [];
  const emitFrame = frame => emit('agent/assistant-stream', { agent, frame });
  const pushEvent = (type, data) => {
    const event = { seq: events.length, type, data };
    if (['user/message', 'assistant/message'].includes(type)) event.surfaceOp = 'append';
    events.push(event);
    emit('session/event', agent.session, event);
  };

  let persistedDuringThinking = null;
  ctx.sessionController.prompt = async ({ requestId }) => {
    pushEvent('turn/start', { turn: 1 });
    pushEvent('user/message', { turn: 1, source: { kind: 'user', rpcId: requestId } });

    // Failed provider attempt leaks partial reasoning, then resets on frame end.
    emitFrame({ type: 'start' });
    emitFrame({ type: 'chunk', chunk: { type: 'reasoning-delta', text: '失败尝试的思考' } });
    emitFrame({ type: 'end' });

    // Retry step 1: real reasoning + tool call.
    emitFrame({ type: 'start' });
    emitFrame({ type: 'chunk', chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } });
    emitFrame({ type: 'chunk', chunk: { type: 'reasoning-delta', text: '先核对需求边界。' } });
    await delay(260);
    emitFrame({ type: 'chunk', chunk: { type: 'reasoning-delta', text: '再检查现有状态。' } });
    persistedDuringThinking = runtime.store.turn('dsh-thinking-1')?.thinking;
    pushEvent('assistant/message', {
      turn: 1,
      message: { content: [{ type: 'reasoning', text: '先核对需求边界。再检查现有状态。' }] },
    });
    emitFrame({ type: 'end' });

    // Step 2: second reasoning block + final visible answer.
    emitFrame({ type: 'start' });
    emitFrame({ type: 'chunk', chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } });
    emitFrame({ type: 'chunk', chunk: { type: 'reasoning-delta', text: '整理清晰结论。' } });
    emitFrame({ type: 'chunk', chunk: { type: 'text-delta', text: '这是最终正文结论。' } });
    pushEvent('assistant/message', {
      turn: 1,
      message: {
        content: [
          { type: 'reasoning', text: '整理清晰结论。' },
          { type: 'text', text: '这是最终正文结论。' },
        ],
      },
    });
    emitFrame({ type: 'end' });
    pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
  };

  await runtime.chat({ id: 'dsh-thinking-1', text: '分析并给出方案' }, event => frames.push(structuredClone(event)), new AbortController().signal);

  assert.equal(persistedDuringThinking, '先核对需求边界。再检查现有状态。', 'thinking persists periodically during streaming');
  assert.deepEqual(
    frames.filter(frame => frame.type === 'thinking-delta').map(frame => frame.text),
    ['失败尝试的思考', '先核对需求边界。', '再检查现有状态。', '\n\n整理清晰结论。'],
  );
  const resetReplace = frames.find(frame => frame.type === 'replace' && frame.thinking === '');
  assert.ok(resetReplace, 'failed attempt reset clears streamed thinking via replace event');

  const done = frames.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.turn.status, 'complete');
  assert.equal(done.turn.assistant, '这是最终正文结论。');
  assert.equal(done.turn.thinking, '先核对需求边界。再检查现有状态。\n\n整理清晰结论。');

  // Verify SQLite readback on fresh runtime instance (simulating server restart).
  const stateBeforeClose = await runtime.state();
  assert.equal(stateBeforeClose.turns[0].thinking, '先核对需求边界。再检查现有状态。\n\n整理清晰结论。');
  await runtime.close();

  const reopened = new JarvisRuntime(ctx, { dataFile, stateDir: directory, workspace: directory });
  t.after(() => reopened.close());
  await reopened.ready();
  const stateAfterRestart = await reopened.state();
  assert.equal(stateAfterRestart.turns[0].assistant, '这是最终正文结论。');
  assert.equal(stateAfterRestart.turns[0].thinking, '先核对需求边界。再检查现有状态。\n\n整理清晰结论。');
});

test('DSH runtime reconcile recovers durable reasoning blocks and omits thinking when absent or whitespace-only', async t => {
  const { runtime, ctx, getAgent, events } = dshHarness(t);
  await runtime.ready();
  const agent = getAgent();
  const model = runtime.model();
  await runtime.saveModel({
    revision: model.revision,
    value: { ...model.value, endpoint: 'fixture', model: 'reasoner', reasoning: 'high', stream: false },
  });

  // Crash recovery via reconcile() recovers both reasoning and text.
  runtime.store.addTurn({
    id: 'recover-thinking',
    user: '恢复测试',
    assistant: '',
    status: 'interrupted',
    error: '服务已重启，此次回复未完成',
    dshSessionId: agent.id,
    dshStartSeq: 0,
    requestId: 'recover-req-1',
  });
  events.push(
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { turn: 1, source: { rpcId: 'recover-req-1' } } },
    {
      seq: 2,
      type: 'assistant/message',
      data: {
        turn: 1,
        message: { content: [{ type: 'reasoning', text: '崩溃前已提交的思考' }, { type: 'text', text: '崩溃前已提交的回答' }] },
      },
    },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  );
  runtime.reconcile();
  const recovered = runtime.store.turn('recover-thinking');
  assert.equal(recovered.status, 'complete');
  assert.equal(recovered.assistant, '崩溃前已提交的回答');
  assert.equal(recovered.thinking, '崩溃前已提交的思考');

  // Non-streaming turn with whitespace-only reasoning omits thinking completely.
  const frames = [];
  ctx.sessionController.prompt = async ({ requestId }) => {
    const base = events.length;
    events.push(
      { seq: base, type: 'turn/start', data: { turn: 2 } },
      { seq: base + 1, type: 'user/message', surfaceOp: 'append', data: { turn: 2, source: { kind: 'user', rpcId: requestId } } },
      { seq: base + 2, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'reasoning', text: '   \n  ' }, { type: 'text', text: '普通回答' }] } } },
      { seq: base + 3, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    );
  };
  await runtime.chat({ id: 'no-thinking-turn', text: '简单问题' }, event => frames.push(structuredClone(event)), new AbortController().signal);
  assert.deepEqual(frames.map(frame => frame.type), ['start', 'done']);
  assert.equal(Object.hasOwn(frames.at(-1).turn, 'thinking'), false);
  assert.equal(frames.at(-1).turn.assistant, '普通回答');
});

test('standalone server streams reasoning_content/reasoning, persists thinking, and excludes thinking from follow-up model context', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-thinking-server-'));
  const requests = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    requests.push(body);
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { reasoning_content: '非流式推理过程', content: '非流式正文' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '第一步推理，' }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning: '第二步推理。' }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '最终正文回答。' }, finish_reason: null }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const app = createApp({ dataFile: join(directory, 'state.sqlite'), vault: { seal: v => v, open: v => v } });
  const origin = await app.listen();
  t.after(async () => {
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });

  const initial = await (await fetch(origin + '/api/state')).json();
  const headers = { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': initial.csrf };
  await fetch(origin + '/api/model', {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      revision: initial.model.revision,
      value: { ...defaultModel, endpoint: `http://127.0.0.1:${upstream.address().port}`, model: 'r1', retries: '0', stream: true },
    }),
  });

  const res1 = await fetch(origin + '/api/chat', {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'stream-thinking-1', text: '请推理一下' }),
  });
  const lines1 = (await res1.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines1.filter(e => e.type === 'thinking-delta').map(e => e.text), ['第一步推理，', '第二步推理。']);
  assert.equal(lines1.at(-1).turn.thinking, '第一步推理，第二步推理。');
  assert.equal(lines1.at(-1).turn.assistant, '最终正文回答。');

  // Switch to non-streaming and verify follow-up prompt omits previous thinking while persisting new non-streaming thinking.
  const state2 = await (await fetch(origin + '/api/state')).json();
  await fetch(origin + '/api/model', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ revision: state2.model.revision, value: { ...state2.model.value, stream: false } }),
  });
  const res2 = await fetch(origin + '/api/chat', {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'nonstream-thinking-2', text: '继续' }),
  });
  const lines2 = (await res2.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines2.some(e => e.type === 'thinking-delta'), false, 'non-streaming mode suppresses thinking-delta');
  assert.equal(lines2.at(-1).turn.thinking, '非流式推理过程');
  assert.equal(lines2.at(-1).turn.assistant, '非流式正文');
  assert.deepEqual(requests[1].messages.slice(1).map(m => m.content), ['请推理一下', '最终正文回答。', '继续']);
});

test('homepage chat UI: live thinking stream, auto-collapse on done, copy excludes thinking, refresh & route switch readback, legacy compatibility', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-thinking-ui-'));
  let holdAnswer = null;
  let releaseAnswer = null;
  let mode = 'reasoning';
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (mode === 'plain') {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '无思考的普通回复。' }, finish_reason: null }] }) + '\n\n');
      res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      return;
    }
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '第一步：拆解核心问题。\n' }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '第二步：<script>alert(1)</script> 验证安全。' }, finish_reason: null }] }) + '\n\n');
    if (holdAnswer) {
      await holdAnswer;
      holdAnswer = null;
    }
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '最终正文：方案 3 已生效。' }, finish_reason: null }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  const dataFile = join(directory, 'state.sqlite');
  const app = createApp({ dataFile, vault: { seal: v => v, open: v => v } });
  const origin = await app.listen();

  // Seed legacy history turns: one without thinking field at all, one with whitespace-only thinking.
  const binding = app.store.sessionBinding();
  app.store.addTurn({
    id: 'legacy-no-thinking',
    user: '旧历史提问',
    assistant: '旧历史回复正文',
    status: 'complete',
    createdAt: '2026-12-01T00:00:00.000Z',
    conversationId: binding.conversationId,
    generation: binding.generation,
  });
  app.store.addTurn({
    id: 'legacy-blank-thinking',
    user: '空白思考提问',
    assistant: '空白思考回复正文',
    thinking: '   \n\t  ',
    status: 'complete',
    createdAt: '2026-12-01T00:01:00.000Z',
    conversationId: binding.conversationId,
    generation: binding.generation,
  });
  const modelSetting = app.store.setting('model');
  app.store.save('model', modelSetting.revision, {
    ...defaultModel,
    endpoint: `http://127.0.0.1:${upstream.address().port}`,
    model: 'reasoner',
    retries: '0',
    stream: true,
    encryptedKey: '',
  });

  const windows = [];
  const copied = [];
  async function openPage() {
    const dom = new JSDOM(readPublic('index.html'), { url: origin, runScripts: 'dangerously', pretendToBeVisual: true });
    const w = dom.window;
    windows.push(w);
    w.fetch = (url, options) => fetch(new URL(url, origin), options);
    w.TextDecoder = TextDecoder;
    w.AbortController = AbortController;
    w.matchMedia = () => ({ matches: false });
    Object.defineProperty(w.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async value => { copied.push(value); } },
    });
    for (const name of ['identity', 'layout', 'model-catalog', 'model-picker', 'capabilities', 'settings', 'chat']) {
      const script = w.document.createElement('script');
      script.textContent = readPublic(name + '.js');
      w.document.body.append(script);
    }
    await until(() => w.document.getElementById('thread').children.length >= 4, 'legacy history loaded');
    return { w, d: w.document, byId: id => w.document.getElementById(id) };
  }

  t.after(async () => {
    releaseAnswer?.();
    for (const w of windows) w.close();
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });

  let ui = await openPage();
  // Legacy turns with no thinking or whitespace-only thinking render zero .chat-thinking boxes.
  assert.equal(ui.d.querySelectorAll('.chat-thinking').length, 0, 'legacy turns without thinking render no empty thinking box');

  // 1) Send a reasoning message and hold before main text arrives: thinking streams live and is OPEN.
  holdAnswer = new Promise(resolve => { releaseAnswer = resolve; });
  ui.byId('input').value = '请帮我推理这道题';
  ui.byId('input').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));

  await until(() => ui.d.querySelector('.chat-thinking .chat-thinking-text')?.textContent.includes('第二步'), 'live thinking streamed');
  const liveThinking = ui.d.querySelector('.chat-thinking');
  assert.equal(liveThinking.open, true, 'thinking disclosure is open during streaming');
  assert.equal(liveThinking.dataset.thinkingState, 'streaming');
  assert.equal(liveThinking.querySelector('.chat-thinking-label').textContent, '正在思考…');
  assert.equal(liveThinking.querySelector('script'), null, 'HTML inside thinking stays inert plain text');
  assert.ok(liveThinking.querySelector('.chat-thinking-text').textContent.includes('<script>alert(1)</script>'));
  // User send-status ("已发送，等待回复") hides once live thinking appears.
  const latestUserStatus = [...ui.d.querySelectorAll('.message.user .send-status')].at(-1);
  assert.equal(latestUserStatus.hidden, true, 'waiting status hides once thinking streams');

  // 2) Release main answer -> reply finishes -> thinking auto-collapses, main reply readable & copyable without thinking!
  releaseAnswer();
  await until(() => ui.byId('stop-generation').hidden && ui.d.querySelector('.chat-thinking')?.dataset.thinkingState === 'done', 'reply finished');
  const doneThinking = ui.d.querySelector('.chat-thinking');
  assert.equal(doneThinking.open, false, 'thinking disclosure auto-collapses on completion');
  assert.equal(doneThinking.querySelector('.chat-thinking-label').textContent, '思考过程');
  const assistantArticle = doneThinking.closest('.message.jarvis');
  assert.match(assistantArticle.querySelector('.bubble > div').textContent, /最终正文：方案 3 已生效。/);

  // Copy button copies ONLY main answer, never thinking.
  assistantArticle.querySelector('.copy-reply').click();
  await until(() => copied.length === 1, 'copied reply');
  assert.equal(copied[0], '最终正文：方案 3 已生效。');
  assert.equal(copied[0].includes('第一步'), false);

  // Manual expand & collapse works after completion.
  doneThinking.querySelector('summary').click();
  await until(() => doneThinking.open === true, 'manual expand');
  assert.match(doneThinking.querySelector('.chat-thinking-text').textContent, /第一步：拆解核心问题。/);

  // 3) Switching away to #settings and returning to # resets completed thinking to default collapsed, still expandable.
  ui.w.location.hash = '#settings';
  await until(() => !ui.byId('settings-page').hidden, 'navigated to settings');
  ui.w.location.hash = '';
  await until(() => ui.byId('settings-page').hidden, 'returned to conversation');
  assert.equal(doneThinking.open, false, 're-entering conversation resets completed thinking to collapsed');
  doneThinking.querySelector('summary').click();
  await until(() => doneThinking.open === true, 're-expanded after route switch');

  // 4) Non-thinking reply in the same conversation renders no empty thinking box.
  mode = 'plain';
  ui.byId('input').value = '直接说结论';
  ui.byId('input').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => ui.byId('thread').textContent.includes('无思考的普通回复。') && ui.byId('stop-generation').hidden, 'plain reply finished');
  assert.equal(ui.d.querySelectorAll('.chat-thinking').length, 1, 'only the turn with real thinking renders a thinking box');

  // 5) Full page refresh reads back persisted thinking collapsed by default, expandable to full content, legacy turns untouched.
  ui.w.close();
  ui = await openPage();
  const refreshedThinking = ui.d.querySelectorAll('.chat-thinking');
  assert.equal(refreshedThinking.length, 1, 'after refresh only the reasoning turn has a thinking box');
  assert.equal(refreshedThinking[0].open, false, 'persisted thinking is collapsed by default after page refresh');
  assert.equal(refreshedThinking[0].querySelector('.chat-thinking-label').textContent, '思考过程');
  assert.match(refreshedThinking[0].querySelector('.chat-thinking-text').textContent, /第一步：拆解核心问题。[\s\S]*第二步：<script>alert\(1\)<\/script> 验证安全。/);
  refreshedThinking[0].querySelector('summary').click();
  await until(() => refreshedThinking[0].open === true, 'expanded persisted thinking after refresh');
});

test('homepage chat UI: mid-stream page refresh polls live thinking and auto-collapses on completion, and manual streaming toggle is respected', async t => {
  const html = readPublic('index.html');
  const source = readPublic('chat.js');
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4318/jarvis/', runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window, d = w.document;
  t.after(() => w.close());

  const state = {
    runtime: 'dsh',
    csrf: 'test-csrf',
    basic: { revision: 1, value: { assistantName: '贾维斯' } },
    model: { revision: 1, value: { endpoint: 'p', model: 'm', reasoning: 'high', timeout: '120', stream: true } },
    models: { groups: [] },
    turns: [{
      id: 'in-flight-turn',
      user: '正在思考的问题',
      assistant: '',
      thinking: '第一段实时思考',
      status: 'streaming',
      createdAt: '2027-01-01T00:00:00.000Z',
    }],
    active: 'in-flight-turn',
    activeSource: 'user',
    binding: { conversationId: 'conv-1', generation: 0, dshSessionId: 'jarvis-1', revision: 0, status: 'ready' },
    instance: { instanceId: 'root', phase: 'running', generation: 1, runtimeId: 'rt-1', canChat: true },
  };
  let pollCount = 0;
  w.jarvis = {
    state: structuredClone(state),
    ready: Promise.resolve(),
    url: path => path,
    async api(path) {
      if (path === '/api/state') {
        pollCount++;
        return structuredClone(state);
      }
      return { items: [], nextCursor: 0 };
    },
  };
  w.assistantIdentity = { name: '贾维斯' };
  const script = d.createElement('script');
  script.textContent = source;
  d.body.append(script);

  await until(() => d.querySelector('.chat-thinking')?.open === true, 'mid-stream refresh renders thinking open');
  const thinkingEl = d.querySelector('.chat-thinking');
  assert.equal(thinkingEl.querySelector('.chat-thinking-label').textContent, '正在思考…');
  assert.equal(thinkingEl.querySelector('.chat-thinking-text').textContent, '第一段实时思考');

  // Polling updates thinking in place without replacing the <details> element.
  state.turns[0].thinking = '第一段实时思考\n第二段实时思考';
  w.dispatchEvent(new w.Event('online'));
  await until(() => thinkingEl.querySelector('.chat-thinking-text').textContent.includes('第二段实时思考'), 'polled thinking update');
  assert.equal(d.querySelector('.chat-thinking'), thinkingEl, 'thinking element is reused across streaming polls');

  // User manually collapses during streaming -> subsequent streaming poll respects collapse.
  thinkingEl.querySelector('summary').click();
  await until(() => thinkingEl.open === false, 'user collapsed during streaming');
  state.turns[0].thinking = '第一段实时思考\n第二段实时思考\n第三段实时思考';
  w.dispatchEvent(new w.Event('online'));
  await until(() => thinkingEl.querySelector('.chat-thinking-text').textContent.includes('第三段实时思考'), 'third poll arrived');
  assert.equal(thinkingEl.open, false, 'manual collapse during streaming is respected');

  // When turn finishes via poll, it stays collapsed and switches label to 思考过程.
  state.turns[0].status = 'complete';
  state.turns[0].assistant = '最终结论';
  state.active = null;
  w.dispatchEvent(new w.Event('online'));
  await until(() => thinkingEl.dataset.thinkingState === 'done', 'turn finished via poll');
  assert.equal(thinkingEl.open, false);
  assert.equal(thinkingEl.querySelector('.chat-thinking-label').textContent, '思考过程');
  assert.ok(pollCount >= 3);
});

test('DSH HTTP /jarvis/api/chat + /jarvis/api/state end-to-end with real homepage chat UI (new conversation, live stream, auto-collapse, DSH panel re-entry, refresh)', async t => {
  const { runtime, ctx, getAgent, events, emit } = dshHarness(t);
  const browserPeer = { id: 'owner-peer', principal: { kind: 'owner' } };
  ctx.connection = { browserPeer, admit: () => ({ peer: browserPeer }), requestRejection: () => undefined };
  ctx.logger = { warn: () => {}, info: () => {}, error: () => {} };
  await runtime.ready();
  const agent = getAgent();
  const model = runtime.model();
  await runtime.saveModel({
    revision: model.revision,
    value: { ...model.value, endpoint: 'fixture', model: 'reasoner', reasoning: 'high', stream: true },
  });

  const handler = createJarvisHandler(ctx, runtime, { csrf: 'dsh-test-csrf' });
  const server = createServer((req, res) => {
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  ctx.webServer = { port: server.address().port };
  const origin = `http://127.0.0.1:${server.address().port}`;
  const windows = [];
  t.after(async () => {
    for (const win of windows) await win.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });

  let releaseAnswer = null;
  ctx.sessionController.prompt = async ({ requestId }) => {
    const pushEvent = (type, data) => {
      const event = { seq: events.length, type, data };
      if (['user/message', 'assistant/message'].includes(type)) event.surfaceOp = 'append';
      events.push(event);
      emit('session/event', agent.session, event);
    };
    pushEvent('turn/start', { turn: 1 });
    pushEvent('user/message', { turn: 1, source: { kind: 'user', rpcId: requestId } });
    emit('agent/assistant-stream', { agent, frame: { type: 'start' } });
    emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } } });
    emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'DSH 底座实时推理：检查上下文与方案。' } } });
    await new Promise(resolve => { releaseAnswer = resolve; });
    emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'DSH 正式回复正文。' } } });
    pushEvent('assistant/message', {
      turn: 1,
      message: {
        content: [
          { type: 'reasoning', text: 'DSH 底座实时推理：检查上下文与方案。' },
          { type: 'text', text: 'DSH 正式回复正文。' },
        ],
      },
    });
    emit('agent/assistant-stream', { agent, frame: { type: 'end' } });
    pushEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
  };

  const fakeFrame = { hidden: false };
  const observers = [];
  async function openDshHomepage() {
    const dom = new JSDOM(readPublic('index.html'), {
      url: origin + '/jarvis/',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    });
    const w = dom.window;
    const windowAbort = new AbortController();
    let closed = false;
    const closeWindow = async () => {
      if (closed) return;
      closed = true;
      Object.defineProperty(w.document, 'visibilityState', { configurable: true, value: 'hidden' });
      w.document.dispatchEvent(new w.Event('visibilitychange'));
      windowAbort.abort();
      await delay(20);
      w.close();
    };
    windows.push({ close: closeWindow });
    w.fetch = (url, options = {}) => fetch(new URL(url, origin), {
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, windowAbort.signal]) : windowAbort.signal,
    });
    w.TextDecoder = TextDecoder;
    w.AbortController = AbortController;
    w.matchMedia = () => ({ matches: false });
    Object.defineProperty(w, 'frameElement', { configurable: true, get: () => fakeFrame });
    w.ResizeObserver = class {
      constructor(cb) { this.cb = cb; this.targets = new Set(); observers.push(this); }
      observe(target) { this.targets.add(target); }
      disconnect() { this.targets.clear(); }
    };
    for (const name of ['identity', 'layout', 'model-catalog', 'model-picker', 'capabilities', 'settings', 'chat']) {
      const script = w.document.createElement('script');
      script.textContent = readPublic(name + '.js');
      w.document.body.append(script);
    }
    await until(() => w.document.getElementById('thread').children.length > 0, 'dsh homepage ready');
    assert.equal(w.document.getElementById('chat-feedback').textContent, '', 'dsh homepage loaded without error');
    return { w, d: w.document, byId: id => w.document.getElementById(id), close: closeWindow };
  }

  let ui = await openDshHomepage();
  assert.ok(ui.d.querySelector('.chat-empty'), 'starts as brand-new empty conversation');

  ui.byId('input').value = '请给出完整思考过程';
  ui.byId('input').dispatchEvent(new ui.w.Event('input', { bubbles: true }));
  ui.byId('composer').dispatchEvent(new ui.w.Event('submit', { bubbles: true, cancelable: true }));

  await until(() => ui.d.querySelector('.chat-thinking .chat-thinking-text')?.textContent.includes('DSH 底座实时推理'), 'DSH thinking streamed live');
  const thinking = ui.d.querySelector('.chat-thinking');
  assert.equal(thinking.open, true, 'open during live DSH reasoning stream');
  assert.equal(thinking.querySelector('.chat-thinking-label').textContent, '正在思考…');

  releaseAnswer();
  await until(() => ui.byId('stop-generation').hidden && thinking.dataset.thinkingState === 'done', 'DSH reply completed');
  assert.equal(thinking.open, false, 'auto-collapsed after DSH reply completes');
  assert.match(ui.d.querySelector('.message.jarvis .bubble > div').textContent, /DSH 正式回复正文。/);

  // Manually expand, then simulate switching away from the Jarvis DSH sidebar panel and back.
  thinking.querySelector('summary').click();
  await until(() => thinking.open === true, 'expanded manually');
  const triggerThreadResize = () => {
    const thread = ui.byId('thread');
    for (const obs of observers) if (obs.targets.has(thread)) obs.cb([{ target: thread, contentRect: { width: 400 } }]);
  };
  fakeFrame.hidden = true;
  triggerThreadResize();
  fakeFrame.hidden = false;
  triggerThreadResize();
  assert.equal(thinking.open, false, 're-entering Jarvis DSH panel collapses settled thinking');

  // Full page reload reads persisted thinking from DSH SQLite store, collapsed by default and expandable.
  await ui.close();
  ui = await openDshHomepage();
  const persisted = ui.d.querySelector('.chat-thinking');
  assert.ok(persisted, 'persisted thinking is rendered after reload');
  assert.equal(persisted.open, false, 'persisted thinking defaults to collapsed after reload');
  assert.equal(persisted.querySelector('.chat-thinking-text').textContent, 'DSH 底座实时推理：检查上下文与方案。');
  persisted.querySelector('summary').click();
  await until(() => persisted.open === true, 'persisted thinking expands on click after reload');
});
