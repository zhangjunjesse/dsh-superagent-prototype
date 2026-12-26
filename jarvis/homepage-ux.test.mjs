import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const read = name => readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');
const html = read('index.html'), css = read('ui.css'), chat = read('chat.js');
const reply = (id, assistant) => ({ id, user: '问题', assistant, status: 'complete' });

async function page(t, turns) {
  const { window: w } = new JSDOM(html, {
    url: 'https://example.invalid/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const d = w.document, find = selector => d.querySelector(selector);
  const thread = find('#thread'), jump = find('#jump-to-latest'), input = find('#input');
  const errors = [], frames = [], writes = [];
  w.addEventListener('error', event => errors.push(event.message));
  t.after(() => { w.close(); assert.deepEqual(errors, []); });
  const style = d.createElement('style');
  style.textContent = css; d.head.append(style);
  w.requestAnimationFrame = callback => frames.push(callback);
  const frame = () => frames.splice(0).forEach(callback => callback(0));
  // JSDOM has no layout. Use the live article order and variable heights for
  // geometry, including after the application replaces the entire thread.
  let position = 0;
  const heights = new Map();
  const height = article => heights.get(article.dataset.chatKey) ?? (article.matches('.user') ? 80 : 420);
  Object.defineProperties(thread, {
    clientHeight: { value: 240 },
    scrollHeight: { get: () => Array.from(thread.children).reduce((total, item) => total + height(item), 0) },
    scrollTop: { get: () => position, set: value => { position = value; writes.push(value); } },
  });
  thread.getBoundingClientRect = () => ({ top: 50, bottom: 290 });
  const measure = w.HTMLElement.prototype.getBoundingClientRect;
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.parentNode !== thread) return measure.call(this);
    let top = 50 - position;
    for (const sibling of thread.children) {
      if (sibling === this) break;
      top += height(sibling);
    }
    return { top, bottom: top + height(this) };
  };
  const scroll = value => { position = value; thread.dispatchEvent(new w.Event('scroll')); };
  const state = { csrf: 'test', model: { value: { endpoint: 'configured' } }, turns,
    instance: { phase: 'running', canChat: true }, active: null };
  w.TextDecoder = TextDecoder;
  w.assistantIdentity = { name: '助手' };
  w.jarvis = {
    ready: Promise.resolve(), state: structuredClone(state), url: path => path,
    async api(path) { assert.equal(path, '/api/state'); return structuredClone(state); },
  };
  await w.eval(chat);
  frame();
  const refresh = async () => {
    d.dispatchEvent(new w.Event('jarvis:instance-updated'));
    await delay(0);
    frame();
  };
  return { w, d, find, thread, jump, input, heights, scroll, state, refresh, frame, frames, writes };
}

test('one long turn stays paused even a few pixels above the bottom; only new content changes the pill', async t => {
  const { jump, thread, state, scroll, refresh, frame } = await page(t, [reply('one', '原文')]);
  assert.ok(jump.closest('.conversation'));
  assert.equal(jump.closest('.conversation').querySelector('#thread + .chat-jump-slot button'), jump);
  assert.equal(jump.hidden, true);
  assert.equal(thread.scrollTop, 260);
  scroll(254);
  assert.equal(jump.hidden, false);
  assert.equal(jump.textContent.trim(), '回到最新');
  state.turns[0].status = 'streaming';
  await refresh();
  assert.equal(thread.scrollTop, 254);
  assert.equal(jump.textContent.trim(), '回到最新');
  state.turns[0].assistant += '新增内容';
  await refresh();
  assert.equal(thread.scrollTop, 254);
  assert.equal(jump.textContent.trim(), '有新消息');
  jump.click(); frame();
  assert.equal(thread.scrollTop, 260);
  assert.equal(jump.hidden, true);
  scroll(180);
  state.turns.push(reply('two', '第二条回复'));
  await refresh();
  assert.equal(thread.scrollTop, 180);
  assert.equal(jump.textContent.trim(), '有新消息');
  scroll(760);
  assert.ok(jump.hidden);
  state.turns.push(reply('three', '继续'));
  await refresh();
  assert.equal(thread.scrollTop, 1260);
});

test('only visible reply changes announce a new message while reading history', async t => {
  const { jump, state, scroll, refresh } = await page(t, [reply('one', '原文')]);
  scroll(100);
  const turn = { ...reply('two', ''), status: 'streaming' };
  state.turns.push(turn);
  for (const text of ['', '~~~jarvis-actions\n{"actions":[]}\n~~~', '~~~jarvis-matter\n{}\n~~~']) {
    turn.assistant = text;
    await refresh();
    assert.equal(jump.textContent.trim(), '回到最新');
  }
  turn.assistant += '\n可见的回复';
  await refresh();
  assert.equal(jump.textContent.trim(), '有新消息');
});

test('scroll clamping during article insertion cannot pause following or mask later user scrolling', async t => {
  const { thread, jump, state, scroll, refresh } = await page(t, [reply('one', '原文')]);
  const append = thread.append;
  thread.append = function (...nodes) {
    append.apply(this, nodes);
    if (this.children.length === 2) scroll(0);
  };
  state.turns.push(reply('two', '新回复'));
  await refresh();
  assert.ok(jump.hidden);
  assert.equal(thread.scrollTop, thread.scrollHeight - thread.clientHeight);
  scroll(100);
  assert.equal(jump.hidden, false);
});

test('the visible assistant message keeps its offset through replacement, details and sidebar reflow', async t => {
  const { w, d, find, thread, heights, state, scroll, refresh, frame, jump } = await page(t, [
    reply('a', '<details><summary>展开</summary>说明</details>'), reply('b', '阅读这里'), reply('c', '下文'),
  ]);
  const article = () => thread.querySelectorAll('.message.jarvis')[1];
  scroll(617);
  const before = article(), top = before.getBoundingClientRect().top;
  assert.equal(top, 13);
  heights.set('assistant:a', 495);
  state.turns[0].status = 'streaming';
  await refresh();
  assert.notEqual(article(), before);
  assert.equal(article().getBoundingClientRect().top, top);
  assert.equal(thread.scrollTop, 692);
  heights.set('assistant:a', 630);
  find('.chat-details-summary').click();
  find('.chat-details').dispatchEvent(new w.Event('toggle'));
  frame();
  assert.equal(article().getBoundingClientRect().top, top);
  heights.set('assistant:a', 380);
  heights.set('user:b', 130);
  d.dispatchEvent(new w.Event('jarvis:sidebar-toggled'));
  frame();
  assert.equal(article().getBoundingClientRect().top, top);
  assert.equal(jump.textContent.trim(), '回到最新');
});

test('sending resumes following, multiple stream deltas coalesce, and scrolling up wins over a queued frame', async t => {
  const { w, find, thread, jump, input, scroll, heights, frames, frame, writes, state } = await page(t, [reply('old', '历史')]);
  let writer, turn;
  w.fetch = async (_, options) => {
    const { id, text, submissionId } = JSON.parse(options.body);
    turn = { id, user: text, assistant: '', status: 'streaming', submissionId };
    return new Response(new ReadableStream({ start(controller) { writer = controller; } }));
  };
  const emit = event => writer.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
  scroll(100);
  input.value = '新问题';
  input.dispatchEvent(new w.Event('input'));
  find('#composer').requestSubmit();
  assert.ok(jump.hidden);
  emit({ type: 'start', turn });
  for (const text of ['甲', '乙', '丙']) emit({ type: 'delta', text });
  await delay(0);
  assert.match(thread.textContent, /甲乙丙/);
  assert.equal(frames.length, 1);
  writes.length = 0;
  frame();
  assert.deepEqual(writes, [760]);
  heights.set('assistant:' + turn.id, 460);
  emit({ type: 'delta', text: '更多' });
  await delay(0);
  thread.dispatchEvent(new w.Event('scroll'));
  frame();
  assert.equal(thread.scrollTop, 800, 'a delayed programmatic scroll event cannot pause the stream');
  assert.ok(jump.hidden);
  heights.set('assistant:' + turn.id, 500);
  emit({ type: 'delta', text: '丁' });
  await delay(0);
  scroll(735);
  frame();
  assert.equal(thread.scrollTop, 735);
  assert.equal(jump.textContent.trim(), '回到最新');
  emit({ type: 'delta', text: '\n~~~jarvis-actions\n{"actions":[]}\n~~~' });
  await delay(0);
  frame();
  assert.equal(jump.textContent.trim(), '回到最新');
  emit({ type: 'replace', text: '更新' });
  await delay(0);
  frame();
  assert.equal(jump.textContent.trim(), '有新消息');
  assert.equal(thread.scrollTop, 735);
  const final = { ...turn, status: 'complete', assistant: '更新' };
  state.turns.push(final);
  emit({ type: 'done', turn: final }); writer.close();
  await delay(0);
  frame();
  assert.equal(thread.scrollTop, 735);
});

test('a prompt choice survives an unrelated render, preserves tags, and expires on conversation change', async t => {
  const actions = [{ kind: 'prompt', label: '追问', text: '还有哪些步骤？' }];
  const source = ['回答', '```jarvis-actions', JSON.stringify({ actions }), '```'].join('\n');
  const { w, d, find, input, state, refresh } = await page(t, [reply('a', source)]);
  const tags = ['topic:one'];
  w.jarvis.contextTags = { getSelectedIds: () => tags, consumeAfterSubmit: () => tags.splice(0) };
  input.value = '未发送';
  input.setSelectionRange(1, 1);
  find('.chat-action-chip').click();
  const append = find('.chat-action-chips + .chat-prompt-confirm button');
  assert.equal(d.activeElement, append);
  state.turns.push(reply('b', '后续'));
  await refresh();
  assert.equal(d.activeElement, append);
  append.click();
  assert.equal(input.value, '未发送\n还有哪些步骤？');
  assert.deepEqual(tags, ['topic:one']);
  find('.chat-action-chip').click();
  const replace = find('.chat-prompt-confirm button:nth-of-type(2)');
  state.binding = { conversationId: 'other', generation: 1 };
  await refresh();
  assert.equal(find('.chat-prompt-confirm'), null);
  replace.click();
  assert.equal(input.value, '未发送\n还有哪些步骤？');
});

test('only overflowing tables join keyboard navigation; touch copy and block spacing remain available', async t => {
  const { w, d, find } = await page(t, [reply('one', '## 进度\n\n> 说明\n\n- 清单\n\n甲 | 乙\n--- | ---\n一 | 二')]);
  const wrap = find('.chat-table-wrap');
  let size = 300;
  Object.defineProperties(wrap, { clientWidth: { get: () => size }, scrollWidth: { value: 300 } });
  w.dispatchEvent(new w.Event('resize'));
  assert.equal(wrap.hasAttribute('tabindex'), false);
  size = 160;
  d.dispatchEvent(new w.Event('jarvis:sidebar-toggled'));
  assert.equal(wrap.getAttribute('tabindex'), '0');
  assert.equal(wrap.getAttribute('aria-label'), '左右滚动查看完整表格');
  assert.ok(wrap.matches('.can-scroll-right:not(.can-scroll-left)'));
  assert.match(css, /@media\s*\(hover:\s*none\)\s*\{\s*\.message-tools\s*\{\s*opacity:\s*1/);
  assert.match(css, /\.chat-table-wrap\[tabindex\]:focus-visible\s*\{[^}]*outline:2px solid/);
  assert.equal(w.getComputedStyle(find('.chat-quote')).marginTop, '8px');
  assert.equal(w.getComputedStyle(find('.chat-quote')).marginBottom, '0px');
  assert.equal(w.getComputedStyle(find('.bubble ul')).marginBottom, '0px');
  assert.equal(w.getComputedStyle(wrap).marginTop, '12px');
  let copied;
  w.navigator.clipboard = { writeText: async text => { copied = text; } };
  find('.copy-reply').click();
  assert.match(copied, /进度[\s\S]*一 \| 二/);
});
