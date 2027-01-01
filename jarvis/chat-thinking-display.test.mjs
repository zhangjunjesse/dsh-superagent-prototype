import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { createApp } from './server.mjs';
import { defaultModel } from './config.mjs';
import { JarvisRuntime } from './dsh/runtime.mjs';

const publicRoot = new URL('./public/', import.meta.url);
const indexHtml = readFileSync(new URL('index.html', publicRoot), 'utf8');
const chatJs = readFileSync(new URL('chat.js', publicRoot), 'utf8');
const uiCss = readFileSync(new URL('ui.css', publicRoot), 'utf8');
const fakeVault = {
  seal: key => Buffer.from(key).toString('base64'),
  open: key => Buffer.from(key, 'base64').toString(),
};

async function until(check, label, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out: ' + label);
    await delay(10);
  }
}

function createDshHarness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-thinking-dsh-'));
  const listeners = new Map(), agents = new Map();
  const emit = (name, ...args) => {
    for (const fn of [...(listeners.get(name) || [])]) fn(...args);
  };
  const on = (name, fn) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(fn);
    return () => listeners.get(name)?.delete(fn);
  };
  const ctx = {
    on,
    tools: { get: () => undefined },
    llm: { resolveCallConfig: async config => config },
    sessionPersistence: { flush: async () => {} },
    sessionController: {
      modelCatalog: async () => ({
        groups: [{ id: 'fixture', name: 'Fixture', models: [{ id: 'reasoner', name: 'Reasoner' }] }],
        default: { provider: 'fixture', model: 'reasoner' },
      }),
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => {
        const events = [];
        const agent = {
          id: sessionId,
          status: 'idle',
          inbox: { nextTurn: [], nextStep: [] },
          session: { id: sessionId, header: {}, snapshotEvents: () => events },
          whenIdle: async () => {},
          cancel: () => {},
          ctx: {
            on,
            tools: { schemas: () => [], guard: () => () => {} },
            systemPrompt: { section: () => () => {} },
          },
        };
        agents.set(sessionId, agent);
      },
      prompt: async () => { throw new Error('unexpected model request'); },
    },
  };
  const runtime = new JarvisRuntime(ctx, {
    dataFile: join(dir, 'jarvis-dsh.sqlite'),
    workspace: dir,
    systemManagement: false,
  });
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    runtime,
    ctx,
    get agent() { return runtime.agent; },
    get events() { return runtime.agent.session.snapshotEvents(); },
    emit,
    dir,
  };
}

function responseStream() {
  let writer;
  const response = new Response(new ReadableStream({ start(controller) { writer = controller; } }));
  return {
    response,
    emit(event) { writer.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n')); },
    end() { writer.close(); },
    error(err) { writer.error(err); },
  };
}

async function openMockChatUi(t, { turns = [], binding = { conversationId: 'conv-1', generation: 0, dshSessionId: 'sess-1', status: 'ready' }, respond } = {}) {
  const backend = {
    state: {
      runtime: 'dsh',
      csrf: 'test-csrf',
      basic: { revision: 1, value: { assistantName: '贾维斯' } },
      model: { revision: 1, value: { endpoint: 'fixture', model: 'reasoner', stream: true } },
      turns: structuredClone(turns),
      active: null,
      binding: structuredClone(binding),
      instance: { instanceId: 'root', phase: 'running', generation: 1, runtimeId: 'rt-1', canChat: true },
    },
    respond,
  };
  const dom = new JSDOM(indexHtml, { url: 'http://127.0.0.1:4318/jarvis/', runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window, d = w.document, errors = [], copies = [], polls = new Map();
  let timerId = -1;
  const realTimeout = w.setTimeout.bind(w), realClear = w.clearTimeout.bind(w);
  w.setTimeout = (fn, ms, ...args) => {
    if (ms >= 1000) { const id = timerId--; polls.set(id, () => fn(...args)); return id; }
    return realTimeout(fn, ms, ...args);
  };
  w.clearTimeout = id => { polls.delete(id); realClear(id); };
  w.TextDecoder = TextDecoder;
  w.assistantIdentity = { name: '贾维斯' };
  Object.defineProperty(w.navigator, 'clipboard', {
    value: { writeText: async text => { copies.push(text); } },
    configurable: true,
  });
  w.jarvis = {
    ready: Promise.resolve(),
    state: structuredClone(backend.state),
    url: path => '/jarvis' + path,
    async api(path, method = 'GET', body) {
      if (path === '/api/state') return structuredClone(backend.state);
      if (path === '/api/rsi/suggestions') return { suggestions: [] };
      if (path === '/api/stop') {
        backend.stopped = body.id;
        const turn = backend.state.turns.find(item => item.id === body.id);
        if (turn) Object.assign(turn, { status: 'stopped', error: '已停止生成' });
        backend.state.active = null;
        return { stopped: true };
      }
      if (path === '/api/conversation' && method === 'DELETE') {
        backend.state.turns = [];
        backend.state.binding.generation++;
        return { cleared: true };
      }
      throw new Error('Unexpected API call: ' + method + ' ' + path);
    },
  };
  w.fetch = async (url, options) => {
    assert.equal(url, '/jarvis/api/chat');
    const payload = JSON.parse(options.body);
    return backend.respond(payload, options);
  };
  w.addEventListener('error', event => { errors.push(String(event.error || event.message)); event.preventDefault(); });
  const style = d.createElement('style'); style.textContent = uiCss; d.head.append(style);
  const script = d.createElement('script'); script.textContent = chatJs; d.body.append(script);
  await until(() => d.getElementById('thread').children.length > 0, 'chat mounted');
  t.after(() => { w.close(); assert.deepEqual(errors, []); });
  const submit = text => {
    const input = d.getElementById('input');
    input.value = text;
    input.dispatchEvent(new w.Event('input'));
    d.getElementById('composer').requestSubmit();
  };
  const poll = async () => {
    const entry = polls.entries().next().value;
    assert.ok(entry, 'expected scheduled poll');
    polls.delete(entry[0]);
    await entry[1]();
    await delay(10);
  };
  return { w, d, backend, copies, submit, poll };
}

test('DSH runtime streams reasoning-delta separately, persists reasoning, clears failed attempts, and filters foreign/empty reasoning', async t => {
  const h = createDshHarness(t);
  const { runtime, ctx, emit } = h;
  await runtime.ready();
  const { agent, events } = h;
  const output = [];
  let turnNum = 0;

  // 1. Streaming multi-step reasoning + failed attempt replacement + security filtering
  const idle1 = Promise.withResolvers();
  const entered1 = Promise.withResolvers();
  ctx.sessionController.prompt = async ({ requestId }) => {
    turnNum++;
    events.push(
      { seq: events.length, type: 'turn/start', data: { turn: turnNum } },
      { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { turn: turnNum, source: { kind: 'user', rpcId: requestId } } },
    );
  };
  agent.whenIdle = () => { entered1.resolve(); return idle1.promise; };
  const chat1 = runtime.chat({ id: 'think-turn-0001', text: '比较两种架构方案' }, ev => output.push(structuredClone(ev)), new AbortController().signal);
  await entered1.promise;

  // Foreign agent & leading whitespace-only reasoning must not emit reasoning-delta (EXT-AC-5, EXT-AC-8)
  emit('agent/assistant-stream', { agent: {}, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'FOREIGN_SECRET' } } });
  emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '   \n\t  ' } } });
  assert.deepEqual(output.map(ev => ev.type), ['start']);

  // Failed attempt reasoning streams, then frame.type === 'end' without committed assistant/message clears it
  emit('agent/assistant-stream', { agent, frame: { type: 'start' } });
  emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '失败尝试的思考' } } });
  emit('agent/assistant-stream', { agent, frame: { type: 'end' } });
  // Accepted attempt: step 1 reasoning -> committed -> step 2 reasoning + answer
  emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'reasoning' } } });
  emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '第一步：分析吞吐量' } } });
  events.push({
    seq: events.length,
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { turn: 1, message: { content: [{ type: 'reasoning', text: '第一步：分析吞吐量', signature: 'internal-sig-never-expose' }] } },
  });
  emit('agent/assistant-stream', { agent, frame: { type: 'end' } });
  emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'reasoning' } } });
  emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '第二步：权衡可维护性' } } });
  emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: '推荐采用分离字段方案。' } } });
  events.push(
    {
      seq: events.length,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: { turn: 1, message: { content: [{ type: 'reasoning', text: '第二步：权衡可维护性' }, { type: 'text', text: '推荐采用分离字段方案。' }] } },
    },
    { seq: events.length + 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  );
  idle1.resolve();
  await chat1;

  assert.ok(output.some(ev => ev.type === 'reasoning-delta' && ev.text === '第一步：分析吞吐量'));
  assert.ok(output.some(ev => ev.type === 'replace' && ev.reasoning === ''));
  assert.ok(output.some(ev => ev.type === 'reasoning-delta' && ev.text === '\n\n第二步：权衡可维护性'));
  assert.ok(!JSON.stringify(output).includes('FOREIGN_SECRET'));
  assert.ok(!JSON.stringify(output).includes('internal-sig-never-expose'));

  const saved1 = runtime.store.turn('think-turn-0001');
  assert.equal(saved1.status, 'complete');
  assert.equal(saved1.assistant, '推荐采用分离字段方案。');
  assert.equal(saved1.reasoning, '第一步：分析吞吐量\n\n第二步：权衡可维护性');

  // 2. Whitespace-only reasoning is omitted (EXT-AC-5)
  const output2 = [];
  agent.whenIdle = async () => {};
  ctx.sessionController.prompt = async ({ requestId }) => {
    turnNum++;
    events.push(
      { seq: events.length, type: 'turn/start', data: { turn: turnNum } },
      { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { turn: turnNum, source: { kind: 'user', rpcId: requestId } } },
      { seq: events.length + 2, type: 'assistant/message', surfaceOp: 'append', data: { turn: turnNum, message: { content: [{ type: 'reasoning', text: '   \n\t  ' }, { type: 'text', text: '你好！' }] } } },
      { seq: events.length + 3, type: 'turn/end', data: { turn: turnNum, reason: { kind: 'completed' } } },
    );
  };
  await runtime.chat({ id: 'plain-turn-0002', text: '你好' }, ev => output2.push(structuredClone(ev)), new AbortController().signal);
  const saved2 = runtime.store.turn('plain-turn-0002');
  assert.equal(saved2.assistant, '你好！');
  assert.equal(Object.hasOwn(saved2, 'reasoning'), false);

  // 3. Reconcile recovers reasoning from DSH events for interrupted turn (ORIG-AC-3 / EXT-AC-6)
  runtime.store.addTurn({
    id: 'legacy-recover-0003',
    user: '恢复思考',
    assistant: '',
    status: 'interrupted',
    error: '服务已重启，此次回复未完成',
    dshSessionId: agent.id,
    dshStartSeq: events.length,
    requestId: 'legacy-recover-0003-1',
  });
  events.push(
    { seq: events.length, type: 'turn/start', data: { turn: 99 } },
    { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { turn: 99, source: { kind: 'user', rpcId: 'legacy-recover-0003-1' } } },
    { seq: events.length + 2, type: 'assistant/message', surfaceOp: 'append', data: { turn: 99, message: { content: [{ type: 'reasoning', text: '重启后恢复的思考' }, { type: 'text', text: '重启后恢复的正文' }] } } },
    { seq: events.length + 3, type: 'turn/end', data: { turn: 99, reason: { kind: 'completed' } } },
  );
  runtime.reconcile();
  const recovered = runtime.store.turn('legacy-recover-0003');
  assert.equal(recovered.status, 'complete');
  assert.equal(recovered.assistant, '重启后恢复的正文');
  assert.equal(recovered.reasoning, '重启后恢复的思考');
});

test('DSH runtime preserves partial reasoning on manual stop and recovers on the next turn (EXT-AC-7)', async t => {
  const h = createDshHarness(t);
  const { runtime, ctx, emit } = h;
  await runtime.ready();
  const { agent, events } = h;
  const entered = Promise.withResolvers(), idle = Promise.withResolvers();
  ctx.sessionController.prompt = async ({ requestId }) => {
    events.push(
      { seq: events.length, type: 'turn/start', data: { turn: 1 } },
      { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { turn: 1, source: { kind: 'user', rpcId: requestId } } },
    );
  };
  agent.whenIdle = () => { entered.resolve(); return idle.promise; };
  agent.cancel = () => {
    events.push({ seq: events.length, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
    idle.resolve();
  };
  const pending = runtime.chat({ id: 'stop-think-0001', text: '深度推理并中途停止' }, () => {}, new AbortController().signal);
  await entered.promise;
  emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '已收到的前半段思考' } } });
  assert.equal(runtime.stop('stop-think-0001'), true);
  await pending;

  const stopped = runtime.store.turn('stop-think-0001');
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.reasoning, '已收到的前半段思考');
  assert.equal(stopped.assistant, '');

  // Next turn succeeds normally
  agent.whenIdle = async () => {};
  agent.cancel = () => {};
  ctx.sessionController.prompt = async ({ requestId }) => {
    events.push(
      { seq: events.length, type: 'turn/start', data: { turn: 2 } },
      { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { turn: 2, source: { kind: 'user', rpcId: requestId } } },
      { seq: events.length + 2, type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, message: { content: [{ type: 'reasoning', text: '新一轮思考' }, { type: 'text', text: '新一轮正常回复' }] } } },
      { seq: events.length + 3, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    );
  };
  await runtime.chat({ id: 'after-stop-0002', text: '继续新问题' }, () => {}, new AbortController().signal);
  const next = runtime.store.turn('after-stop-0002');
  assert.equal(next.status, 'complete');
  assert.equal(next.reasoning, '新一轮思考');
  assert.equal(next.assistant, '新一轮正常回复');
});

test('UI streaming thinking: real-time open display, auto-collapse on completion, manual toggles, user collapse honored, and copy excludes thinking (ORIG-AC-1, ORIG-AC-2, EXT-AC-9)', async t => {
  let stream, payload;
  const ui = await openMockChatUi(t, {
    respond(req) {
      payload = req;
      stream = responseStream();
      return stream.response;
    },
  });
  ui.submit('为什么需要分离思考字段？');
  await until(() => Boolean(stream), 'stream opened');
  const turn = {
    id: payload.id,
    user: payload.text,
    assistant: '',
    status: 'streaming',
    conversationId: payload.binding.conversationId,
    generation: payload.binding.generation,
    submissionId: payload.submissionId,
    submissionIds: [payload.submissionId],
  };
  ui.backend.state.turns = [turn];
  ui.backend.state.active = turn.id;
  stream.emit({ type: 'start', turn });
  await until(() => ui.d.querySelector('.message.jarvis'), 'assistant message created');
  assert.equal(ui.d.querySelector('.chat-thinking'), null, 'no empty thinking box before reasoning arrives');

  // First reasoning delta -> expanded with streaming indicator; send-status hides
  stream.emit({ type: 'reasoning-delta', text: '先检查正文契约，' });
  await until(() => ui.d.querySelector('.chat-thinking'), 'thinking box rendered');
  const thinking = () => ui.d.querySelector('.chat-thinking');
  const bubble = () => ui.d.querySelector('.message.jarvis .bubble');
  assert.equal(thinking().open, true, 'thinking box defaults to open during streaming');
  assert.equal(thinking().dataset.thinkingState, 'streaming');
  assert.equal(thinking().querySelector('.chat-thinking-label').textContent, '思考中…');
  assert.equal(thinking().querySelector('.chat-thinking-hint').textContent, '收起');
  assert.equal(thinking().querySelector('.chat-thinking-body').textContent, '先检查正文契约，');
  assert.equal(ui.d.querySelector('.send-status').hidden, true, 'waiting label hides once thinking streams');

  // Second reasoning delta appends incrementally
  stream.emit({ type: 'reasoning-delta', text: '再确认历史兼容。' });
  await until(() => thinking().querySelector('.chat-thinking-body').textContent.includes('再确认历史兼容。'), 'reasoning incremented');
  assert.equal(bubble().textContent, '', 'formal answer stays empty while only reasoning streams');

  // Formal answer delta streams strictly inside .bubble, separated from .chat-thinking
  stream.emit({ type: 'delta', text: '结论：**保持字段独立**。\n\n- 不污染正文\n- 便于历史回看' });
  await until(() => bubble().textContent.includes('保持字段独立'), 'answer streamed');
  assert.equal(thinking().open, true, 'remains open until completion');
  assert.equal(thinking().dataset.thinkingState, 'streaming-done');
  assert.equal(bubble().querySelector('strong').textContent, '保持字段独立');
  assert.ok(!bubble().textContent.includes('先检查正文契约'), 'answer bubble never mixes thinking text');

  // Completion auto-collapses thinking block
  const finalTurn = {
    ...turn,
    status: 'complete',
    reasoning: '先检查正文契约，再确认历史兼容。',
    assistant: '结论：**保持字段独立**。\n\n- 不污染正文\n- 便于历史回看',
  };
  ui.backend.state.turns = [finalTurn];
  ui.backend.state.active = null;
  stream.emit({ type: 'done', turn: finalTurn });
  stream.end();
  await until(() => thinking().dataset.thinkingState === 'complete', 'completed state applied');
  assert.equal(thinking().open, false, 'auto-collapses upon completion');
  assert.equal(thinking().querySelector('.chat-thinking-label').textContent, '已思考');
  assert.equal(thinking().querySelector('.chat-thinking-hint').textContent, '展开');
  assert.equal(bubble().querySelector('strong').textContent, '保持字段独立', 'formal answer unobstructed');

  // Copy button copies ONLY formal answer
  ui.d.querySelector('.copy-reply').click();
  await until(() => ui.copies.length === 1, 'copied reply');
  assert.equal(ui.copies[0], finalTurn.assistant);
  assert.ok(!ui.copies[0].includes('先检查正文契约'));

  // Manual toggle 3 times stably, and unrelated state poll preserves manual open state
  const summary = () => thinking().querySelector('.chat-thinking-summary');
  for (let round = 0; round < 3; round++) {
    summary().click();
    await delay(10);
    assert.equal(thinking().open, true, `expand round ${round + 1}`);
    assert.equal(thinking().querySelector('.chat-thinking-hint').textContent, '收起');
    summary().click();
    await delay(10);
    assert.equal(thinking().open, false, `collapse round ${round + 1}`);
    assert.equal(thinking().querySelector('.chat-thinking-hint').textContent, '展开');
  }

  // Expand manually, trigger unrelated state poll (e.g. new turn) -> stays open!
  summary().click();
  await delay(10);
  assert.equal(thinking().open, true);
  ui.backend.state.turns = [...ui.backend.state.turns, { id: 'other-turn-2', user: '另一轮', assistant: '无思考回复', status: 'complete' }];
  await ui.poll();
  assert.equal(ui.d.querySelectorAll('.chat-thinking').length, 1, 'non-reasoning second turn renders no empty thinking box');
  assert.equal(ui.d.querySelector(`.chat-thinking[data-turn-id="${finalTurn.id}"]`).open, true, 'unrelated render preserves user-expanded thinking block');
});

test('UI honors user manual collapse during streaming (including before async toggle fires) and handles XSS safely (ORIG-AC-2, EXT-AC-8)', async t => {
  let stream, payload;
  const ui = await openMockChatUi(t, {
    respond(req) {
      payload = req;
      stream = responseStream();
      return stream.response;
    },
  });
  ui.submit('测试安全与手动折叠');
  await until(() => Boolean(stream), 'stream opened');
  const turn = {
    id: payload.id,
    user: payload.text,
    assistant: '',
    status: 'streaming',
    conversationId: payload.binding.conversationId,
    generation: payload.binding.generation,
    submissionId: payload.submissionId,
    submissionIds: [payload.submissionId],
  };
  ui.backend.state.turns = [turn];
  ui.backend.state.active = turn.id;
  stream.emit({ type: 'start', turn });
  const xssText = '<script>window.__xss=1</script><img src=x onerror="window.__xss=2">';
  stream.emit({ type: 'reasoning-delta', text: xssText });
  await until(() => ui.d.querySelector('.chat-thinking'), 'thinking rendered');
  const details = ui.d.querySelector('.chat-thinking');
  assert.equal(details.open, true);
  assert.equal(details.querySelector('script'), null, 'script tag is never parsed as HTML');
  assert.equal(details.querySelector('img'), null, 'img tag is never parsed as HTML');
  assert.equal(ui.w.__xss, undefined);
  assert.equal(details.querySelector('.chat-thinking-body').textContent, xssText);

  // User manually collapses mid-stream AND a reasoning-delta arrives immediately before async toggle finishes
  details.querySelector('.chat-thinking-summary').click();
  stream.emit({ type: 'reasoning-delta', text: '\n后续思考' });
  await until(() => details.querySelector('.chat-thinking-body').textContent.includes('后续思考'), 'more reasoning arrived');
  assert.equal(details.open, false, 'subsequent deltas never undo a user manual collapse');
  assert.equal(details.querySelector('.chat-thinking-hint').textContent, '展开');

  // Stop mid-stream -> exits streaming state cleanly, retains partial reasoning
  const stoppedTurn = { ...turn, status: 'stopped', error: '已停止生成', reasoning: xssText + '\n后续思考', assistant: '' };
  ui.backend.state.turns = [stoppedTurn];
  ui.backend.state.active = null;
  stream.emit({ type: 'done', turn: stoppedTurn });
  stream.end();
  await until(() => ui.d.querySelector('.chat-thinking').dataset.thinkingState === 'stopped', 'stopped state applied');
  assert.equal(ui.d.querySelector('.chat-thinking .chat-thinking-label').textContent, '思考过程 · 已停止');
  assert.equal(ui.d.querySelector('.chat-thinking').open, false);
});

test('Full HTTP + SQLite persistence: refresh, session switch, legacy history compatibility, and multi-turn non-crosstalk (ORIG-AC-3, EXT-AC-5, EXT-AC-6)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-thinking-e2e-'));
  const requests = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const prompt = body.messages.at(-1).content;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = obj => res.write('data: ' + JSON.stringify(obj) + '\n\n');
    if (prompt === '问题A') {
      send({ choices: [{ delta: { reasoning_content: '思考A-1；' } }] });
      send({ choices: [{ delta: { reasoning_content: '思考A-2。' } }] });
      send({ choices: [{ delta: { content: '正文回答A' } }] });
    } else if (prompt === '问题B') {
      send({ choices: [{ delta: { reasoning: '思考B-独立内容' } }] });
      send({ choices: [{ delta: { content: '正文回答B' } }] });
    } else {
      send({ choices: [{ delta: { reasoning_content: '   ' } }] });
      send({ choices: [{ delta: { content: '快速无思考回答' } }] });
    }
    send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const dataFile = join(dir, 'state.sqlite');
  let app = createApp({ dataFile, vault: fakeVault });
  let origin = await app.listen();

  // Seed a pre-existing legacy turn WITHOUT reasoning field (EXT-AC-6)
  const binding = app.store.sessionBinding();
  app.store.addTurn({
    id: 'legacy-turn-0000',
    user: '旧历史问题',
    assistant: '旧历史正文回复',
    status: 'complete',
    createdAt: '2026-12-01T00:00:00.000Z',
    conversationId: binding.conversationId,
    generation: binding.generation,
  });

  const windows = [];
  t.after(async () => {
    for (const w of windows) w.close();
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  // Configure model
  const initialState = await (await fetch(origin + '/api/state')).json();
  const putRes = await fetch(origin + '/api/model', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': initialState.csrf },
    body: JSON.stringify({
      revision: initialState.model.revision,
      value: { ...defaultModel, endpoint: `http://127.0.0.1:${upstream.address().port}`, model: 'thinking-model', retries: '0', stream: true },
      apiKey: 'local-test-key',
    }),
  });
  assert.equal(putRes.status, 200);

  async function mountBrowserPage() {
    const html = await (await fetch(origin + '/')).text();
    const dom = new JSDOM(html, { url: origin + '/', runScripts: 'dangerously', pretendToBeVisual: true });
    const w = dom.window, d = w.document, errors = [];
    windows.push(w);
    w.fetch = (input, init) => fetch(new URL(String(input), origin), init);
    w.TextDecoder = TextDecoder;
    w.AbortController = AbortController;
    w.matchMedia = () => ({ matches: false });
    w.addEventListener('error', event => { errors.push(String(event.error || event.message)); event.preventDefault(); });
    for (const file of ['identity.js', 'chat.js']) {
      const s = d.createElement('script');
      s.textContent = await (await fetch(origin + '/' + file)).text();
      d.body.append(s);
    }
    await until(() => d.querySelectorAll('#thread .message.jarvis').length >= 1, 'browser page hydrated');
    return {
      w,
      d,
      close() { w.close(); assert.deepEqual(errors, []); },
      submit(text) {
        const input = d.getElementById('input');
        input.value = text;
        input.dispatchEvent(new w.Event('input', { bubbles: true }));
        d.getElementById('composer').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
      },
    };
  }

  // First visit: legacy turn has NO thinking box; send Turn A, Turn B, and non-reasoning Turn C
  const page1 = await mountBrowserPage();
  assert.equal(page1.d.querySelectorAll('.chat-thinking').length, 0, 'legacy turn has no empty thinking box');
  assert.ok(page1.d.querySelector('.message.jarvis .bubble').textContent.includes('旧历史正文回复'));

  page1.submit('问题A');
  await until(() => page1.d.querySelectorAll('.message.jarvis').length === 2 &&
    page1.d.querySelector('.chat-thinking')?.dataset.thinkingState === 'complete', 'Turn A completed');
  assert.equal(page1.d.querySelector('.chat-thinking').open, false, 'Turn A auto-collapsed');

  page1.submit('问题B');
  await until(() => page1.d.querySelectorAll('.message.jarvis').length === 3 &&
    page1.d.querySelectorAll('.chat-thinking')[1]?.dataset.thinkingState === 'complete', 'Turn B completed');
  assert.equal(page1.d.querySelectorAll('.chat-thinking')[1].open, false, 'Turn B auto-collapsed');

  page1.submit('简单问候');
  await until(() => page1.d.querySelectorAll('.message.jarvis').length === 4 &&
    page1.d.querySelectorAll('.message.jarvis .bubble')[3].textContent.includes('快速无思考回答'), 'Turn C completed');
  assert.equal(page1.d.querySelectorAll('.chat-thinking').length, 2, 'Turn C with whitespace reasoning renders no thinking box');

  // Verify model request history did NOT leak Turn A's reasoning into Turn B's messages
  assert.ok(!JSON.stringify(requests[1].messages).includes('思考A-1'), 'reasoning never pollutes conversation messages');
  page1.close();

  // Simulate full browser reload AND server restart -> verify SQLite persistence & default-collapsed recall (ORIG-AC-3)
  await app.close();
  app = createApp({ dataFile, vault: fakeVault });
  origin = await app.listen();

  const page2 = await mountBrowserPage();
  await until(() => page2.d.querySelectorAll('.message.jarvis').length === 4, 'all 4 turns reloaded');
  const thinkingBoxes = [...page2.d.querySelectorAll('.chat-thinking')];
  assert.equal(thinkingBoxes.length, 2, 'only turns A and B have thinking boxes after reload');
  assert.equal(thinkingBoxes[0].open, false, 'Turn A defaults collapsed after reload');
  assert.equal(thinkingBoxes[1].open, false, 'Turn B defaults collapsed after reload');

  // Expand both and verify exact content & 1-to-1 association with no crosstalk
  thinkingBoxes[0].querySelector('.chat-thinking-summary').click();
  thinkingBoxes[1].querySelector('.chat-thinking-summary').click();
  await delay(10);
  assert.equal(thinkingBoxes[0].open, true);
  assert.equal(thinkingBoxes[1].open, true);
  assert.equal(thinkingBoxes[0].querySelector('.chat-thinking-body').textContent, '思考A-1；思考A-2。');
  assert.equal(thinkingBoxes[1].querySelector('.chat-thinking-body').textContent, '思考B-独立内容');
  assert.equal(thinkingBoxes[0].nextElementSibling.textContent, '正文回答A');
  assert.equal(thinkingBoxes[1].nextElementSibling.textContent, '正文回答B');

  // Legacy turn and Turn C remain clean with no thinking box
  const jarvisArticles = [...page2.d.querySelectorAll('.message.jarvis')];
  assert.equal(jarvisArticles[0].querySelector('.chat-thinking'), null);
  assert.equal(jarvisArticles[0].querySelector('.bubble').textContent, '旧历史正文回复');
  assert.equal(jarvisArticles[3].querySelector('.chat-thinking'), null);
  assert.equal(jarvisArticles[3].querySelector('.bubble').textContent, '快速无思考回答');
  page2.close();
});

test('UI session/binding switch away and back restores default-collapsed thinking, and mid-stream error recovers cleanly (ORIG-AC-3, EXT-AC-7)', async t => {
  const convA = { conversationId: 'conv-alpha', generation: 0, dshSessionId: 'sess-alpha', status: 'ready' };
  const convB = { conversationId: 'conv-beta', generation: 0, dshSessionId: 'sess-beta', status: 'ready' };
  const turnsA = [
    { id: 'alpha-1', user: '会话A第一问', reasoning: '会话A的思考1', assistant: '会话A回答1', status: 'complete', conversationId: convA.conversationId, generation: 0 },
    { id: 'alpha-2', user: '会话A第二问', reasoning: '会话A的思考2', assistant: '会话A回答2', status: 'complete', conversationId: convA.conversationId, generation: 0 },
  ];
  const turnsB = [
    { id: 'beta-1', user: '会话B问题', assistant: '会话B无思考回答', status: 'complete', conversationId: convB.conversationId, generation: 0 },
  ];

  let streamCount = 0;
  const ui = await openMockChatUi(t, {
    turns: turnsA,
    binding: convA,
    respond(req) {
      streamCount++;
      const s = responseStream();
      const baseTurn = {
        id: req.id,
        user: req.text,
        assistant: '',
        status: 'streaming',
        conversationId: req.binding.conversationId,
        generation: req.binding.generation,
        submissionId: req.submissionId,
        submissionIds: [req.submissionId],
      };
      if (streamCount === 1) {
        // Simulate mid-reasoning network disconnect
        ui.backend.state.turns = [...ui.backend.state.turns, { ...baseTurn, reasoning: '断网前的部分思考', status: 'interrupted', error: '连接中断，回复未完成' }];
        ui.backend.state.active = null;
        queueMicrotask(() => {
          s.emit({ type: 'start', turn: baseTurn });
          s.emit({ type: 'reasoning-delta', text: '断网前的部分思考' });
          s.end();
        });
      } else {
        // Recovery turn succeeds cleanly
        const doneTurn = { ...baseTurn, reasoning: '恢复后的正常思考', assistant: '恢复后的正常回复', status: 'complete' };
        ui.backend.state.turns = [...ui.backend.state.turns, doneTurn];
        ui.backend.state.active = null;
        queueMicrotask(() => {
          s.emit({ type: 'start', turn: baseTurn });
          s.emit({ type: 'reasoning-delta', text: '恢复后的正常思考' });
          s.emit({ type: 'delta', text: '恢复后的正常回复' });
          s.emit({ type: 'done', turn: doneTurn });
          s.end();
        });
      }
      return s.response;
    },
  });

  // Expand alpha-1 before switching away
  const firstThinking = ui.d.querySelector('.chat-thinking[data-turn-id="alpha-1"]');
  assert.equal(firstThinking.open, false);
  firstThinking.querySelector('.chat-thinking-summary').click();
  await delay(10);
  assert.equal(firstThinking.open, true);

  // Switch to conversation B
  ui.backend.state.binding = structuredClone(convB);
  ui.backend.state.turns = structuredClone(turnsB);
  await ui.poll();
  assert.equal(ui.d.querySelectorAll('.chat-thinking').length, 0, 'session B has no thinking boxes');
  assert.ok(ui.d.getElementById('thread').textContent.includes('会话B无思考回答'));

  // Switch back to conversation A -> both thinking blocks restored default collapsed with exact content
  ui.backend.state.binding = structuredClone(convA);
  ui.backend.state.turns = structuredClone(turnsA);
  await ui.poll();
  const restored = [...ui.d.querySelectorAll('.chat-thinking')];
  assert.equal(restored.length, 2);
  assert.equal(restored[0].open, false, 're-entering session resets thinking to default collapsed');
  assert.equal(restored[1].open, false);
  assert.equal(restored[0].querySelector('.chat-thinking-body').textContent, '会话A的思考1');
  assert.equal(restored[1].querySelector('.chat-thinking-body').textContent, '会话A的思考2');

  // Mid-reasoning disconnect -> exits streaming cleanly and keeps partial reasoning
  ui.submit('会断网的消息');
  await until(() => ui.d.querySelectorAll('.chat-thinking').length === 3 &&
    ui.d.querySelectorAll('.chat-thinking')[2].dataset.thinkingState === 'interrupted', 'interrupted state shown');
  assert.equal(ui.d.querySelectorAll('.chat-thinking')[2].querySelector('.chat-thinking-label').textContent, '思考过程 · 已中断');
  assert.equal(ui.d.querySelectorAll('.chat-thinking')[2].querySelector('.chat-thinking-body').textContent, '断网前的部分思考');

  // Immediately send next turn -> recovers and completes cleanly
  ui.submit('断网后的恢复提问');
  await until(() => ui.d.querySelectorAll('.chat-thinking').length === 4 &&
    ui.d.querySelectorAll('.chat-thinking')[3].dataset.thinkingState === 'complete', 'recovery turn completed');
  const recoveredThinking = ui.d.querySelectorAll('.chat-thinking')[3];
  assert.equal(recoveredThinking.open, false);
  assert.equal(recoveredThinking.querySelector('.chat-thinking-body').textContent, '恢复后的正常思考');
});

test('Standalone server non-streaming mode persists reasoning_content without streaming deltas and suppresses whitespace-only deltas (EXT-AC-5, ORIG-AC-3)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-thinking-nonstream-'));
  let mode = 'nonstream';
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) {}
    if (mode === 'nonstream') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        choices: [{ message: { reasoning_content: '非流式推理过程', content: '非流式正式回答' }, finish_reason: 'stop' }],
      }));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '  \n\t  ' } }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '仅正文回复' } }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const app = createApp({ dataFile: join(dir, 'state.sqlite'), vault: fakeVault });
  const origin = await app.listen();
  t.after(async () => {
    await app.close();
    await new Promise(resolve => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const state = await (await fetch(origin + '/api/state')).json();
  await fetch(origin + '/api/model', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': state.csrf },
    body: JSON.stringify({
      revision: state.model.revision,
      value: { ...defaultModel, endpoint: `http://127.0.0.1:${upstream.address().port}`, model: 'nonstream-model', retries: '0', stream: false },
      apiKey: 'local-test-key',
    }),
  });
  const res = await fetch(origin + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': state.csrf },
    body: JSON.stringify({ id: 'nonstream-0001', text: '非流式测试' }),
  });
  const events = (await res.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.some(ev => ev.type === 'reasoning-delta'), false, 'non-streaming does not emit reasoning-delta');
  assert.equal(events.at(-1).turn.reasoning, '非流式推理过程');
  assert.equal(events.at(-1).turn.assistant, '非流式正式回答');
  const reloaded = await (await fetch(origin + '/api/state')).json();
  assert.equal(reloaded.turns[0].reasoning, '非流式推理过程');

  // Switch to streaming and verify whitespace-only reasoning never emits reasoning-delta or persists
  mode = 'whitespace-stream';
  const s2 = await (await fetch(origin + '/api/state')).json();
  await fetch(origin + '/api/model', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': s2.csrf },
    body: JSON.stringify({
      revision: s2.model.revision,
      value: { ...defaultModel, endpoint: `http://127.0.0.1:${upstream.address().port}`, model: 'stream-model', retries: '0', stream: true },
      apiKey: 'local-test-key',
    }),
  });
  const res2 = await fetch(origin + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': s2.csrf },
    body: JSON.stringify({ id: 'whitespace-0002', text: '空白思考测试' }),
  });
  const events2 = (await res2.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events2.some(ev => ev.type === 'reasoning-delta'), false, 'whitespace-only reasoning does not emit reasoning-delta');
  assert.equal(Object.hasOwn(events2.at(-1).turn, 'reasoning'), false);
});
