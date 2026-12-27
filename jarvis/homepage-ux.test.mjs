import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const read = name => readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');
const html = read('index.html'), css = read('ui.css'), chat = read('chat.js');
const reply = (id, assistant) => ({ id, user: '问题', assistant, status: 'complete' });

async function page(t, turns, { observeResize = false } = {}) {
  const { window: w } = new JSDOM(html, {
    url: 'https://example.invalid/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const d = w.document, find = selector => d.querySelector(selector);
  const thread = find('#thread'), jump = find('#jump-to-latest'), input = find('#input');
  const errors = [], frames = new Map(), writes = [];
  w.addEventListener('error', event => errors.push(event.message));
  t.after(() => { w.close(); assert.deepEqual(errors, []); });
  const style = d.createElement('style');
  style.textContent = css; d.head.append(style);
  let nextFrameId = 0;
  w.requestAnimationFrame = callback => {
    const id = nextFrameId++;
    frames.set(id, callback);
    return id;
  };
  w.cancelAnimationFrame = id => frames.delete(id);
  const frame = () => {
    for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(0);
  };
  // JSDOM has no layout. Use the live article order and variable heights for
  // geometry, including after the application replaces the entire thread.
  let position = 0, resize;
  if (observeResize) {
    w.ResizeObserver = class {
      constructor(callback) { this.callback = callback; }
      observe(target) {
        if (target === thread) resize = () => this.callback([{ target, contentRect: { height: target.clientHeight } }]);
      }
      disconnect() {}
    };
  }
  const heights = new Map();
  const height = article => heights.get(article.dataset.chatKey) ?? (article.matches('.user') ? 80 : 420);
  Object.defineProperties(thread, {
    clientWidth: { value: 480 },
    clientHeight: { value: 240, writable: true },
    scrollHeight: { get: () => thread.clientHeight ? Array.from(thread.children).reduce((total, item) => total + height(item), 0) : 0 },
    scrollTop: { get: () => position, set: value => {
      position = Math.max(0, Math.min(value, thread.scrollHeight - thread.clientHeight));
      writes.push(value);
    } },
  });
  thread.getBoundingClientRect = () => ({ top: 50, bottom: 50 + thread.clientHeight, left: 40, right: 530 });
  const replaceChildren = thread.replaceChildren;
  thread.replaceChildren = function (...nodes) {
    replaceChildren.apply(this, nodes);
    if (!this.children.length) position = 0;
  };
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
  const delayedScroll = async value => { await delay(0); scroll(value); };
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
  const refreshBeforeFrame = async () => {
    d.dispatchEvent(new w.Event('jarvis:instance-updated'));
    await delay(0);
  };
  const refresh = async () => { await refreshBeforeFrame(); frame(); };
  return { w, d, find, thread, jump, input, heights, scroll, delayedScroll, state, refresh, refreshBeforeFrame, resize, frame, frames, writes };
}

test('one long turn stays paused even a few pixels above the bottom; only new content changes the pill', async t => {
  const { w, jump, thread, state, scroll, refresh, frame, frames } = await page(t, [reply('one', '原文')]);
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
  w.dispatchEvent(new w.Event('resize'));
  assert.equal(frames.size, 1);
  jump.click();
  assert.equal(frames.size, 0);
  frame();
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

test('a delayed scroll at zero after a full render cannot pause following before the next frame', async t => {
  const { thread, jump, state, refreshBeforeFrame, delayedScroll, frame } = await page(t, [reply('a', '原文'), reply('b', '下文')]);
  state.turns.push(reply('c', '新回复'));
  await refreshBeforeFrame();
  const restored = thread.scrollTop;
  await delayedScroll(0);
  assert.ok(jump.hidden, 'the queued scroll must not show the jump button');
  assert.equal(restored, 1260, 'render restores the bottom synchronously');
  frame();
  assert.equal(thread.scrollTop, thread.scrollHeight - thread.clientHeight);
  assert.ok(jump.hidden);
});

test('a delayed scroll after replacement cannot move a paused reader to the first turn', async t => {
  const { thread, jump, state, heights, scroll, refreshBeforeFrame, delayedScroll, frame } = await page(t, [
    reply('a', '上文'), reply('b', '阅读这里'), reply('c', '下文'),
  ]);
  scroll(617);
  heights.set('assistant:a', 495);
  state.turns[0].status = 'streaming';
  await refreshBeforeFrame();
  assert.equal(thread.scrollTop, 692, 'render restores the offset synchronously');
  await delayedScroll(0);
  frame();
  assert.equal(thread.scrollTop, 692);
  assert.equal(jump.hidden, false);
  assert.equal(jump.textContent.trim(), '回到最新');
});

test('a late zero after the restore frame preserves following and the paused article, then protection expires', async t => {
  const { w, thread, jump, state, heights, scroll, delayedScroll, refresh, frame, resize } = await page(t, [
    reply('a', '上文'), reply('b', '阅读这里'),
  ], { observeResize: true });
  let now = 1000;
  w.performance.now = () => now;
  state.turns.push(reply('c', '新回复'));
  await refresh();
  assert.equal(thread.scrollTop, 1260);
  now += 16;
  await delayedScroll(0);
  assert.ok(jump.hidden);
  frame();
  assert.equal(thread.scrollTop, 1260);

  scroll(617);
  heights.set('assistant:a', 495);
  state.turns[0].status = 'streaming';
  await refresh();
  assert.equal(thread.scrollTop, 692);
  resize();
  frame();
  now += 16;
  await delayedScroll(0);
  frame();
  assert.equal(thread.scrollTop, 692);
  assert.equal(jump.hidden, false);
  assert.equal(jump.textContent.trim(), '回到最新');

  now += 500;
  scroll(0);
  resize();
  frame();
  assert.equal(thread.scrollTop, 0, 'a later direct scroll can reach the first turn');
});

test('a real scroll gesture during the grace period can still reach the first turn', async t => {
  const { w, find, thread, jump, scroll, frame, resize } = await page(t, [
    reply('a', '上文'), reply('b', '下文'),
  ], { observeResize: true });
  for (const event of [new w.KeyboardEvent('keydown', { key: 'Home' }),
    new w.WheelEvent('wheel', { deltaY: -300 }), new w.Event('touchmove', { bubbles: true })]) {
    w.dispatchEvent(new w.HashChangeEvent('hashchange'));
    frame();
    const target = event.type === 'touchmove' ? find('.copy-reply svg') : thread;
    target.dispatchEvent(event);
    scroll(0);
    resize();
    frame();
    assert.equal(thread.scrollTop, 0, event.type);
    assert.equal(jump.hidden, false, event.type);
    jump.click();
  }
});

for (const source of ['hashchange', 'ResizeObserver']) {
  test(`${source} restores the bottom or the paused article when the conversation becomes visible`, async t => {
    const { w, find, thread, jump, resize, scroll, delayedScroll, frame, heights } = await page(t, [
      reply('a', '上文'), reply('b', '阅读这里'), reply('c', '下文'),
    ], { observeResize: source === 'ResizeObserver' });
    const show = height => {
      find('#conversation-page').hidden = !height;
      thread.clientHeight = height;
      if (resize) resize();
      else {
        w.history.replaceState(null, '', height ? '#' : '#logs');
        w.dispatchEvent(new w.HashChangeEvent('hashchange'));
      }
    };
    show(0);
    frame();
    show(500);
    await delayedScroll(0);
    assert.ok(jump.hidden);
    frame();
    assert.equal(thread.scrollTop, 1000);
    assert.ok(jump.hidden);

    scroll(617);
    show(0);
    await delayedScroll(0);
    frame();
    heights.set('assistant:a', 495);
    show(500);
    await delayedScroll(0);
    frame();
    assert.equal(thread.scrollTop, 692);
    assert.equal(jump.hidden, false);
    assert.equal(jump.textContent.trim(), '回到最新');
  });
}

test('visibility changes protect both following and the paused article before any resize notification', async t => {
  const { w, d, thread, jump, heights, scroll, delayedScroll, frame, resize } = await page(t, [
    reply('a', '上文'), reply('b', '阅读这里'), reply('c', '下文'),
  ], { observeResize: true });
  const visibility = value => {
    Object.defineProperty(d, 'visibilityState', { configurable: true, value });
    d.dispatchEvent(new w.Event('visibilitychange'));
  };
  // Background tabs can keep their layout and receive a final frame.
  resize();
  visibility('hidden');
  frame();
  await delayedScroll(0);
  assert.ok(jump.hidden);
  visibility('visible');
  await delayedScroll(0);
  assert.ok(jump.hidden);
  frame();
  assert.equal(thread.scrollTop, 1260);

  scroll(617);
  visibility('hidden');
  heights.set('assistant:a', 495);
  resize();
  frame();
  await delayedScroll(0);
  visibility('visible');
  await delayedScroll(0);
  frame();
  assert.equal(thread.scrollTop, 692);
  assert.equal(jump.hidden, false);
  assert.equal(jump.textContent.trim(), '回到最新');

  // A visible notification alone must arm protection and schedule a restore.
  visibility('visible');
  await delayedScroll(0);
  frame();
  assert.equal(thread.scrollTop, 692);
});

function threadControls(d, find) {
  const bubble = find('.jarvis .bubble');
  const controls = [find('.copy-reply svg')];
  for (const tag of ['a', 'summary', 'input', 'textarea', 'span']) {
    const el = d.createElement(tag);
    if (tag === 'span') el.setAttribute('role', 'button');
    bubble.append(el);
    controls.push(el);
  }
  return controls;
}

test('clicks inside the thread and non-scroll keys leave the pending restore intact', async t => {
  const { w, d, find, thread, jump, frames, delayedScroll, frame } = await page(t, [
    reply('a', '回答\n```jarvis-actions\n{"actions":[{"kind":"prompt","label":"追问","text":"继续"}]}\n```'),
  ]);
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  const targets = [find('.chat-action-chip'), ...threadControls(d, find), find('.jarvis .bubble'), thread];
  for (const target of targets) {
    target.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 80 }));
    if (target.matches('button, summary, [role="button"]')) {
      target.dispatchEvent(new w.KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    }
    if (target.matches('input, textarea')) {
      target.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    }
    assert.equal(frames.size, 1);
  }
  for (const key of ['Tab', 'Enter', 'a']) thread.dispatchEvent(new w.KeyboardEvent('keydown', { key }));
  await delayedScroll(0);
  assert.ok(jump.hidden);
  frame();
  assert.equal(thread.scrollTop, 260);
});

test('horizontal wheel motion and touches on controls leave the pending restore intact', async t => {
  const { w, d, thread, find, jump, frames, delayedScroll, frame } = await page(t, [reply('a', '回答')]);
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaX: -120, deltaY: 0 }));
  assert.equal(frames.size, 1);
  for (const control of threadControls(d, find)) {
    control.dispatchEvent(new w.Event('touchstart', { bubbles: true }));
    assert.equal(frames.size, 1, control.tagName);
  }
  await delayedScroll(0);
  assert.ok(jump.hidden);
  frame();
  assert.equal(thread.scrollTop, 260);
});

test('horizontal touch swipes on the thread and copy button preserve the pending restore', async t => {
  const { w, thread, find, jump, frames, frame, delayedScroll } = await page(t, [reply('a', '回答')]);
  const touch = (target, type, x, y) => {
    const event = new w.Event(type, { bubbles: true });
    const points = x === undefined ? [] : [{ clientX: x, clientY: y }];
    target.dispatchEvent(Object.assign(event, type === 'touchstart' ? { touches: points } : { changedTouches: points }));
  };
  for (const target of [thread, find('.copy-reply svg')]) {
    w.dispatchEvent(new w.HashChangeEvent('hashchange'));
    touch(target, 'touchstart', 100, 80);
    touch(target, 'touchmove', 140, 80);
    touch(target, 'touchmove', 140, 120);
    touch(target, target === thread ? 'touchend' : 'touchcancel');
    assert.equal(frames.size, 1);
    await delayedScroll(0);
    assert.ok(jump.hidden);
    frame();
    assert.equal(thread.scrollTop, 260);
  }
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  touch(thread, 'touchstart', 100, 80);
  touch(thread, 'touchmove', 100, 120);
  assert.equal(frames.size, 0, 'vertical movement still takes over');
});

test('downward scrolling survives resize, navigation and redraw before scroll and resumes following at the bottom', async t => {
  const { w, thread, jump, state, scroll, resize, frame, refresh } = await page(t, [
    reply('a', '上文'), reply('b', '中间'), reply('c', '下文'),
  ], { observeResize: true });
  for (const event of [new w.WheelEvent('wheel', { deltaY: 400 }),
    ...['ArrowDown', 'PageDown', 'End'].map(key => new w.KeyboardEvent('keydown', { key }))]) {
    scroll(700);
    thread.dispatchEvent(event);
    const end = event.key === 'End';
    const top = end ? thread.scrollHeight - thread.clientHeight : 1100;
    thread.scrollTop = top;
    resize();
    frame();
    w.dispatchEvent(new w.HashChangeEvent('hashchange'));
    assert.equal(thread.scrollTop, top);
    state.turns.push(reply(event.key || event.type, '新回复'));
    await refresh();
    thread.dispatchEvent(new w.Event('scroll'));
    assert.equal(thread.scrollTop, end ? thread.scrollHeight - thread.clientHeight : 1100);
    assert.equal(jump.hidden, end);
  }
});

test('reaching the streaming reply during a redraw beats the old history position and subsequent growth', async t => {
  const turn = { ...reply('active', ''), status: 'streaming' };
  const { w, thread, jump, state, heights, scroll, refreshBeforeFrame, resize, frame } = await page(t, [
    reply('a', '上文'), turn,
  ], { observeResize: true });
  scroll(620);
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: 140 }));
  thread.scrollTop = 760; // The compositor moved before scroll was delivered.
  state.active = turn.id;
  await refreshBeforeFrame();
  thread.dispatchEvent(new w.Event('scroll'));
  assert.ok(jump.hidden);
  assert.equal(thread.scrollTop, 760);
  frame();

  // Momentum can also reach the bottom between a full redraw and its restore frame.
  scroll(620);
  turn.contextTags = [];
  await refreshBeforeFrame();
  scroll(760);
  heights.set('assistant:active', 560);
  resize();
  frame();
  assert.equal(thread.scrollTop, 900);
  assert.ok(jump.hidden);

  // The composer can grow after the movement but before either scroll or the poll.
  scroll(760);
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: 140 }));
  thread.scrollTop = 900;
  thread.clientHeight -= 80;
  resize();
  turn.assistant = '新回复';
  await refreshBeforeFrame();
  thread.dispatchEvent(new w.Event('scroll'));
  frame();
  assert.equal(thread.scrollTop, 980);
  assert.ok(jump.hidden);
});

test('wheeling down at the bottom keeps following through a new streaming turn and composer resize', async t => {
  const { w, thread, jump, state, refresh, resize, frame } = await page(t, [reply('a', '上文')], { observeResize: true });
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: 120 }));
  state.turns.push({ ...reply('active', ''), status: 'streaming' });
  state.active = 'active';
  await refresh();
  assert.match(thread.textContent, /正在回复/);
  assert.equal(thread.scrollTop, 760);
  assert.ok(jump.hidden);
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: 80 }));
  for (const height of [100, 240]) {
    thread.clientHeight = height;
    if (height === 240) {
      // A shorter composer clamps scrollTop before the next downward wheel.
      thread.scrollTop = thread.scrollHeight - height;
      thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: 80 }));
      assert.ok(jump.hidden);
    }
    resize();
    frame();
    assert.equal(thread.scrollTop, thread.scrollHeight - height);
    assert.ok(jump.hidden);
  }
});

test('a two-pixel bottom gap resumes following, but a small deliberate upward scroll pauses it', async t => {
  const { w, thread, jump, heights, scroll, frame, resize } = await page(t, [reply('a', '原文')], { observeResize: true });
  scroll(100);
  scroll(258);
  assert.ok(jump.hidden);
  heights.set('assistant:a', 500);
  resize();
  frame();
  assert.equal(thread.scrollTop, 340);
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -2 }));
  scroll(338);
  resize();
  frame();
  assert.equal(jump.hidden, false);
  assert.equal(thread.scrollTop, 338);
  jump.click();
  thread.scrollTop = 338;
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -2 }));
  assert.equal(jump.hidden, false);
  thread.dispatchEvent(new w.Event('scroll'));
  frame();
  assert.equal(jump.hidden, false);
  assert.equal(thread.scrollTop, 338);
});

test('continuous small upward drags stay paused across the entire bottom tolerance', async t => {
  const { w, thread, jump, scroll, resize, frame } = await page(t, [
    reply('a', '上文'), reply('b', '下文'),
  ], { observeResize: true });
  for (const pointer of [true, false]) {
    assert.equal(thread.scrollTop, 760);
    if (pointer) thread.dispatchEvent(new w.MouseEvent('pointerdown', { clientX: 525, button: 0 }));
    for (const top of [758, 756]) {
      scroll(top);
      assert.equal(jump.hidden, false, 'scrolling up to ' + top);
      resize();
      frame();
      assert.equal(thread.scrollTop, top);
    }
    scroll(758);
    assert.ok(jump.hidden, 'reversing toward the bottom resumes following');
    frame();
  }
  scroll(758);
  resize();
  thread.scrollTop = 756; // The next movement precedes its scroll event.
  frame();
  assert.equal(thread.scrollTop, 756);
  thread.dispatchEvent(new w.Event('scroll'));
  assert.equal(jump.hidden, false);
});

test('scrolling up during a streaming poll preserves history and text-only polls keep the articles', async t => {
  const turn = { ...reply('active', ''), status: 'streaming' };
  const { w, thread, jump, heights, scroll, refresh, resize, frame } = await page(t, [
    reply('a', '上文'), reply('b', '正在读这条'), turn,
  ], { observeResize: true });
  const articles = [...thread.children];
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -500 }));
  thread.scrollTop = 617;
  turn.assistant = '第一段';
  await refresh();
  scroll(617);
  heights.set('assistant:a', 495);
  heights.set('assistant:active', 620);
  turn.assistant += '第二段';
  await refresh();
  resize();
  frame();
  assert.equal(thread.scrollTop, 692);
  assert.equal(jump.hidden, false);
  assert.equal(jump.textContent.trim(), '有新消息');
  assert.match(thread.textContent, /第一段第二段/);
  assert.ok(thread.querySelectorAll('.send-status')[2].hidden);
  for (const [i, article] of articles.entries()) assert.equal(thread.children[i], article);
});

test('a scrollbar drag with no gutter takes over before the restore frame', async t => {
  const { w, thread, jump, scroll, frame } = await page(t, [reply('a', '上文')]);
  thread.getBoundingClientRect = () => ({ top: 50, left: 40, right: 520, width: 480 });
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  thread.dispatchEvent(new w.MouseEvent('pointerdown', { clientX: 516, button: 0 }));
  scroll(0);
  frame();
  assert.equal(thread.scrollTop, 0);
  assert.equal(jump.hidden, false);
  scroll(260);
  assert.ok(jump.hidden);
});

test('polling and editing a tall draft never temporarily enlarge the thread and clamp its scroll position', async t => {
  const { w, thread, jump, input, state, refresh, resize, frame } = await page(t, [
    reply('a', '上文'), { ...reply('active', ''), status: 'streaming' },
  ], { observeResize: true });
  state.active = 'active';
  await refresh();
  let measurements = 0, draftHeight = 180;
  // Measure the textarea inside the composer, including space for its warning.
  // A forced layout clamps scrollTop even if the composer immediately grows back.
  const box = input.parentElement;
  const boxHeight = () => Math.max(parseFloat(box.style.minHeight) || 0, 108 + (parseFloat(input.style.height) || 36));
  box.getBoundingClientRect = () => ({ height: boxHeight() });
  Object.defineProperty(input, 'scrollHeight', { get() {
    measurements++;
    thread.clientHeight = 384 - boxHeight();
    thread.scrollTop = thread.scrollTop;
    return draftHeight;
  } });
  input.value = '草稿\n'.repeat(6);
  input.dispatchEvent(new w.Event('input'));
  thread.clientHeight = 96;
  resize();
  frame();
  assert.equal(input.style.height, '180px');
  assert.equal(measurements, 1);
  await refresh();
  assert.equal(measurements, 1);
  assert.equal(thread.scrollTop, 904);
  assert.ok(jump.hidden);
  draftHeight += 24;
  input.value += '再写一行';
  input.dispatchEvent(new w.Event('input'));
  thread.clientHeight = 384 - boxHeight();
  thread.dispatchEvent(new w.Event('scroll'));
  resize();
  frame();
  assert.equal(thread.scrollTop, 928);
  assert.ok(jump.hidden);
});

test('a compositor scroll before the passive wheel listener stays paused past the 250 ms timeout', async t => {
  const { w, thread, jump, frame, state, refresh } = await page(t, [
    reply('a', '上文'), reply('b', '阅读这里'), reply('c', '下文'),
  ]);
  assert.equal(thread.scrollTop, 1260);
  thread.scrollTop = 760;
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -250 }));
  const pausedBeforeScroll = !jump.hidden;
  thread.dispatchEvent(new w.Event('scroll'));
  await delay(350);
  frame();
  assert.equal(thread.scrollTop, 760);
  assert.ok(pausedBeforeScroll, 'the wheel listener already saw the new position');
  assert.equal(jump.hidden, false);
  assert.equal(jump.textContent.trim(), '回到最新');
  state.turns.push(reply('d', '新回复'));
  await refresh();
  assert.equal(thread.scrollTop, 760);
  assert.equal(jump.textContent.trim(), '有新消息');
});

test('a scroll matching the touch position still updates the paused article and releases layout', async t => {
  const { w, thread, jump, heights, scroll, resize, frame } = await page(t, [
    reply('a', '上文'), reply('b', '阅读这里'), reply('c', '下文'),
  ], { observeResize: true });
  scroll(760);
  // The movement is too small to infer from touchmove alone.
  thread.scrollTop = 759.5;
  thread.dispatchEvent(new w.Event('touchmove'));
  thread.dispatchEvent(new w.Event('scroll'));
  heights.set('assistant:a', 500);
  resize();
  frame();
  assert.equal(thread.scrollTop, 839.5);
  assert.equal(jump.hidden, false);
  thread.scrollTop = thread.scrollHeight - thread.clientHeight;
  thread.dispatchEvent(new w.Event('touchmove'));
  assert.ok(jump.hidden, 'touchmove already reached the bottom before scroll');
});

test('upward intent survives redraw, resize and navigation before the browser delivers scroll', async t => {
  const { w, thread, jump, state, frame, resize, refreshBeforeFrame } = await page(t, [
    reply('a', '上文'), reply('b', '阅读这里'), reply('c', '下文'),
  ], { observeResize: true });
  for (const event of [new w.WheelEvent('wheel', { deltaY: -120 }),
    ...['ArrowUp', 'PageUp', 'Home'].map(key => new w.KeyboardEvent('keydown', { key }))]) {
    const label = event.key || event.type;
    const top = event.key === 'Home' ? 0 : 617;
    w.dispatchEvent(new w.HashChangeEvent('hashchange'));
    thread.dispatchEvent(event);
    thread.scrollTop = top;
    resize();
    frame();
    assert.equal(thread.scrollTop, top, label + ' before resize');
    w.dispatchEvent(new w.HashChangeEvent('hashchange'));
    assert.equal(thread.scrollTop, top, label + ' before navigation');
    state.turns.push(reply(label, '新回复'));
    await refreshBeforeFrame();
    assert.equal(thread.scrollTop, top, label + ' before redraw');
    frame();
    assert.equal(thread.scrollTop, top);
    thread.dispatchEvent(new w.Event('scroll'));
    assert.equal(jump.hidden, false);
    jump.click();
  }
});

test('upward intent also wins when the viewport moves only after a redraw', async t => {
  const { w, thread, jump, scroll, state, refreshBeforeFrame, frame, resize } = await page(t, [
    reply('a', '上文'), reply('b', '下文'),
  ], { observeResize: true });
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -120 }));
  thread.dispatchEvent(new w.Event('scroll')); // An earlier write reports the same position.
  state.turns.push(reply('c', '新回复'));
  await refreshBeforeFrame();
  assert.equal(thread.scrollTop, 760, 'the new reply must not pull the viewport down');
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  scroll(640);
  resize();
  frame();
  assert.equal(thread.scrollTop, 640);
  assert.equal(jump.hidden, false);
});

test('upward intent without movement releases deferred layout and following resumes', async t => {
  const { w, thread, jump, heights, state, refresh, resize, frame } = await page(t, [
    reply('a', '上文'), reply('b', '下文'),
  ], { observeResize: true });
  // A nested scroll area may consume the wheel without moving the conversation.
  thread.dispatchEvent(new w.WheelEvent('wheel', { deltaY: -120 }));
  state.turns.push(reply('c', '新回复'));
  await refresh();
  assert.equal(thread.scrollTop, 760);
  heights.set('assistant:c', 500);
  resize();
  frame();
  assert.equal(thread.scrollTop, 760);
  await delay(350);
  frame();
  assert.equal(thread.scrollTop, 1340);
  assert.ok(jump.hidden);
});

test('scroll gestures take over during restoration and direct scrolling works as soon as the frame settles', async t => {
  const { w, thread, jump, state, refreshBeforeFrame, frames, frame } = await page(t, [reply('a', '原文')]);
  for (const event of [
    new w.WheelEvent('wheel', { deltaY: -120 }), new w.Event('touchstart'),
    new w.MouseEvent('pointerdown', { clientX: 525, clientY: 80 }),
    ...['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].map(key => new w.KeyboardEvent('keydown', { key })),
  ]) {
    state.turns.push(reply(event.key || event.type, '新回复'));
    await refreshBeforeFrame();
    assert.equal(frames.size, 1);
    const pending = frames.values().next().value;
    thread.dispatchEvent(event);
    assert.equal(frames.size, 0, event.key || event.type);
    // The browser can move the viewport before delivering the scroll event.
    thread.scrollTop = 0;
    pending(0);
    assert.equal(thread.scrollTop, 0);
    thread.dispatchEvent(new w.Event('scroll'));
    assert.equal(jump.hidden, false, event.key || event.type);
    assert.equal(jump.textContent.trim(), '回到最新');
    frame();
    assert.equal(thread.scrollTop, 0);
    jump.click();
    frame();
    assert.ok(jump.hidden);
  }
  thread.scrollTop = 120;
  thread.dispatchEvent(new w.Event('scroll'));
  assert.equal(jump.hidden, false);
  assert.equal(jump.textContent.trim(), '回到最新');
});

test('jump to latest works immediately after a lost frame and ignores its late callback', async t => {
  const { thread, jump, scroll, state, refreshBeforeFrame, refresh, frames, writes } = await page(t, [reply('a', '上文')]);
  scroll(120);
  state.turns.push(reply('b', '新回复'));
  await refreshBeforeFrame();
  const pending = frames.values().next().value;
  frames.clear();
  assert.equal(jump.textContent.trim(), '有新消息');
  jump.click();
  assert.ok(jump.hidden);
  assert.equal(jump.textContent.trim(), '回到最新');
  assert.equal(thread.scrollTop, 760);
  assert.equal(frames.size, 0);
  thread.scrollTop = 120;
  writes.length = 0;
  pending(0);
  assert.deepEqual(writes, []);
  state.turns.push(reply('c', '继续'));
  await refresh();
  assert.equal(thread.scrollTop, 1260);
  scroll(100);
  assert.equal(jump.hidden, false);
});

test('a dropped layout frame recovers without a user gesture or another render', async t => {
  const { w, thread, heights, frames, frame } = await page(t, [reply('a', '上文')]);
  heights.set('assistant:a', 500);
  w.dispatchEvent(new w.Event('resize'));
  assert.equal(frames.size, 1);
  frames.clear();
  await delay(350);
  assert.equal(thread.scrollTop, 340);
  heights.set('assistant:a', 580);
  w.dispatchEvent(new w.Event('resize'));
  assert.equal(frames.size, 1);
  frame();
  assert.equal(thread.scrollTop, 420);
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
  assert.equal(frames.size, 1);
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
