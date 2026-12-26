import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { LIMITS, mutateMatter } from './projects-matters.mjs';

const read = file => readFileSync(new URL('./public/' + file, import.meta.url), 'utf8');
const html = read('index.html'), source = read('chat.js');
const context = { instanceId: 'root', ticketId: 'tk1', workerId: 'worker-tk1' };
const url = '/jarvis/api/system/root/artifacts/tk1/secret.md';
const artifact = `- SENTINEL：[打开](${url}) · [下载](${url}?download=1)`;
const prompt = { kind: 'prompt', label: '查看进展', text: '请汇报今天的进展' };
const sync = (...updates) => ({ kind: 'ledger_sync', label: '同步到项目管理', updates });
const fence = (...actions) => ['```jarvis-actions', JSON.stringify({ actions }), '```'].join('\n');
const plain = value => JSON.parse(JSON.stringify(value));

async function until(condition) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() >= deadline) assert.fail('Timed out waiting for ' + condition);
    await delay(5);
  }
}

async function open(t, assistant = '', props = {}) {
  const dom = new JSDOM(html, { url: 'https://jarvis.invalid/jarvis/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, d = w.document, errors = [], copies = [];
  const find = selector => d.querySelector(selector);
  const all = selector => [...d.querySelectorAll(selector)];
  w.addEventListener('error', event => errors.push(event.message));
  t.after(() => { w.close(); assert.deepEqual(errors, []); });
  w.TextDecoder = TextDecoder;
  w.assistantIdentity = { name: '贾维斯' };
  w.navigator.clipboard = { writeText: async text => copies.push(text) };
  const binding = { conversationId: 'daily', generation: 0, dshSessionId: 'session', status: 'ready' };
  const turns = assistant ? [{ id: 'reply', user: '查看进展', assistant, status: 'complete', ...props }] : [];
  w.jarvis = {
    ready: Promise.resolve(), url: path => '/jarvis' + path,
    state: { binding, turns, active: null, csrf: 'fixture', model: { value: { endpoint: 'configured' } } },
    api: async path => {
      if (path === '/api/rsi/suggestions') return { suggestions: [] };
      throw new Error('Unexpected request ' + path);
    },
  };
  const css = d.createElement('style');
  css.textContent = read('ui.css');
  d.head.append(css);
  await w.eval(source);
  return { w, d, find, all, copies, bubble: () => find('.jarvis .bubble') };
}

function assertPrivate(ui, raw) {
  const view = ui.w.jarvis.taskReportView(raw, context);
  assert.equal(view.files, null);
  for (const text of [ui.bubble().textContent, view.preview, view.body.textContent, ...ui.copies]) {
    assert.doesNotMatch(text, /jarvis-|SENTINEL|secret\.md/i);
  }
}

async function streamChat(t) {
  const ui = await open(t);
  const { w, find, bubble, copies } = ui;
  assert.ok(w.jarvis.taskReportView(artifact, context).files, 'the unfiltered row is a valid file');
  let writer, turn;
  const emit = event => writer.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
  w.fetch = async (_, options) => {
    const { id, text, binding, submissionId } = JSON.parse(options.body);
    turn = { id, user: text, assistant: '', status: 'streaming', submissionId, submissionIds: [submissionId],
      conversationId: binding.conversationId, generation: binding.generation };
    return new Response(new ReadableStream({ start(controller) { writer = controller; } }));
  };
  find('#input').value = '汇报';
  find('#input').dispatchEvent(new w.Event('input'));
  find('#composer').requestSubmit();
  emit({ type: 'start', turn });
  return Object.assign(ui, {
    async replace(text, marker) {
      turn.assistant = text;
      emit({ type: 'replace', text });
      await until(() => bubble()?.textContent.includes(marker));
    },
    async finish() {
      emit({ type: 'done', turn: { ...turn, status: 'complete' } });
      writer.close();
      await until(() => find('.copy-reply'));
      find('.copy-reply').click();
    },
  });
}

test('streaming replacements and completed replies hide private actions on all five surfaces', async t => {
  const ui = await streamChat(t);
  const { find, copies } = ui;
  const cases = [
    '> \u00a0``` jarvis-ac', '<details>内容</details>~~~\tjarvis-actio',
    '> <details><summary>标题</summary>~~~ jarvis-actions\n> SENTINEL\n' + artifact,
    '<details>可见</details>\u00a0```JARVIS-ACTIONS\n' + artifact + '\n```',
    '  ~~~ jarvis-actions  \n' + artifact + '\n~~~\n```jarvis-matter\nSENTINEL\n```\n' + fence(prompt),
  ];
  for (const [i, example] of cases.entries()) {
    const raw = '可见' + i + '\r\n' + example;
    await ui.replace(raw, '可见' + i);
    assertPrivate(ui, raw);
    assert.equal(find('.chat-action-chips'), null);
  }
  await ui.finish();
  assert.deepEqual(copies, ['可见4']);
  assertPrivate(ui, '可见4\r\n' + cases.at(-1));
  assert.equal(find('.chat-action-chips').textContent, prompt.label);
});

for (const [name, prefix, suffix] of [
  ['quoted details', '> <details open><summary>引用</summary>~~~\u00a0jarvis-actions\n> ', '\n> ~~~\n> </details>'],
  ['unmatched inline close', '可见</details>\t``` jarvis-actions\n', '\n```'],
  ['unfinished record', '  ```jarvis-actions\n', ''],
  ['partial marker', '> ~~~jarvis-act', ''],
]) {
  test(name + ' stays private in completed DOM, copy and reports', async t => {
    const raw = '开头\n' + prefix + (name === 'partial marker' ? '' : 'SENTINEL\n' + artifact) + suffix;
    const ui = await open(t, raw);
    ui.find('.copy-reply').click();
    assertPrivate(ui, raw);
    assert.match(ui.copies[0], /开头/);
    assert.equal(ui.find('.chat-action-chips'), null);
  });
}

test('outer long fences and inline examples remain literal and cannot supply actions', async t => {
  const example = fence(prompt);
  const raw = ['````md', example, '````', '~~~~md', example.replaceAll('```', '~~~'), '~~~~',
    '示例 `</details>```jarvis-actions` 与 `~~~jarvis-actions`', '', '`sample', '</details>```jarvis-actions', 'end`'].join('\n');
  const { w, bubble, find, copies } = await open(t, raw);
  for (const root of [bubble(), w.jarvis.taskReportView(raw, context).body]) {
    assert.equal(root.querySelectorAll('pre code').length, 2);
    assert.equal(root.querySelector('pre code').textContent, example);
    assert.equal(root.textContent.match(/jarvis-actions/g).length, 5);
  }
  find('.copy-reply').click();
  assert.deepEqual(copies, [raw]);
  assert.equal(find('.chat-action-chips'), null);
});

test('only the last valid closed fence in a completed assistant reply supplies chips', async t => {
  const raw = [fence({ ...prompt, label: '旧按钮' }), '> <details><summary>标题</summary>~~~ jarvis-actions ',
    '> ' + JSON.stringify([prompt]), '> ~~~', '> </details>', '```jarvis-actions', '{', '```',
    '```jarvis-actions', JSON.stringify([{ ...prompt, label: '未闭合' }])].join('\r\n');
  const { all, find } = await open(t, raw);
  assert.deepEqual(all('.message-tools + .chat-action-chips button').map(button => button.textContent), [prompt.label]);
  assert.doesNotMatch(find('.bubble').textContent, /jarvis-actions|未闭合|旧按钮/);
  for (const [body, status] of [[fence(prompt), 'failed'], [JSON.stringify([prompt]), 'complete'],
    [fence(prompt).slice(0, -3), 'complete'], [fence(prompt) + '\n' + fence(), 'complete']]) {
    const ui = await open(t, body, { status, user: fence(prompt) });
    assert.equal(ui.find('.chat-action-chips'), null);
  }
});

test('schema fails closed, trims prompts and enforces action, update and field limits', async t => {
  const { w } = await open(t);
  const parse = data => plain(w.jarvis.parseChatActions(JSON.stringify(data)));
  for (const raw of [undefined, null, {}, 'not JSON', '{"actions":[', 'null', '1', '[]', '{}', '{"actions":{}}']) {
    assert.deepEqual(plain(w.jarvis.parseChatActions(raw)), []);
  }
  assert.deepEqual(parse({ actions: [{ ...prompt, label: ' 查看进展 ', text: ' 请汇报今天的进展 ', extra: true }] }), [prompt]);
  assert.deepEqual(parse([prompt, prompt, prompt, { ...prompt, label: '第四个' }]), [prompt, prompt, prompt]);
  const update = { matterId: 'm'.repeat(80), status: 'done', note: '文'.repeat(300), nextAction: '事'.repeat(200) };
  const max = sync(...Array.from({ length: 10 }, (_, i) => ({ ...update, matterId: String(i) })));
  assert.deepEqual(parse([sync(update), max]), [sync(update), max]);
  const long = { ...prompt, label: '字'.repeat(32), text: '字'.repeat(500) };
  assert.deepEqual(parse([long]), [long]);
  for (const action of [null, {}, { ...prompt, kind: 'delete' }, { ...prompt, label: ' ' }, { ...prompt, label: 1 },
    { ...long, label: long.label + 'x' }, { ...long, text: long.text + 'x' }, { ...prompt, text: ' ' }, { ...prompt, text: [] },
    sync(), sync(...max.updates, update), sync(null), { ...sync(update), label: '' }, { ...sync(update), updates: {} }]) {
    assert.deepEqual(parse([action]), []);
  }
  for (const fields of [{ matterId: ' ' }, { matterId: 42 }, { matterId: update.matterId + 'x' }, { note: {} }, { nextAction: false },
    { note: update.note + 'x' }, { nextAction: update.nextAction + 'x' }, ...['cancelled', 'approval', 'active ', null, ['done'], '__proto__'].map(status => ({ status }))]) {
    assert.deepEqual(parse([sync(update, { ...update, ...fields })]), []);
  }
  for (const status of ['plan', 'active', 'blocked', 'paused', 'done']) {
    assert.deepEqual(parse([sync({ matterId: 'm', status })]), [sync({ matterId: 'm', status })]);
  }
  const forbidden = { matterId: 'm', action: 'delete', id: 'other', involvement: 'auto', autonomyGranted: true, projectId: 'p',
    workRefs: ['secret'], revision: 999, shortSub: 'extra' };
  assert.deepEqual(parse([sync(forbidden)]), []);
  assert.deepEqual(parse([sync({ ...forbidden, note: '', nextAction: '' })]), [sync({ matterId: 'm', note: '', nextAction: '' })]);
});

test('prompt is visible outside hover tools, updates and focuses the composer without sending', async t => {
  const { w, d, find } = await open(t, fence(prompt));
  let submitted = 0, inputEvents = 0;
  const input = find('#input'), send = find('#send-message');
  w.fetch = () => { submitted++; };
  find('#composer').addEventListener('submit', () => { submitted++; });
  input.addEventListener('input', () => { inputEvents++; });
  Object.defineProperty(input, 'scrollHeight', { value: 90 });
  assert.equal(send.disabled, true);
  const bar = find('.message-tools + .chat-action-chips');
  assert.equal(w.getComputedStyle(bar).display, 'flex');
  assert.notEqual(w.getComputedStyle(bar).opacity, '0');
  let clearHint;
  const timeout = w.setTimeout;
  w.setTimeout = (fn, ms) => { clearHint = fn; return timeout(fn, ms); };
  bar.querySelector('button').click();
  assert.equal(input.value, prompt.text);
  assert.equal(send.disabled, false);
  assert.equal(input.style.height, '90px');
  assert.equal(d.activeElement, input);
  assert.equal(inputEvents, 1);
  assert.equal(submitted, 0);
  assert.equal(find('#chat-feedback').textContent, '已填入输入框，核对后按回车发送');
  clearHint();
  assert.equal(find('#chat-feedback').textContent, '');
});

test('hostile labels, text, ids, matter names and diffs stay inert', async t => {
  const img = '<img src=x onerror=evil()>', script = '<script>evil()</script>';
  const { w, find, all } = await open(t, fence({ ...prompt, label: img, text: script },
    sync({ matterId: img, note: script, nextAction: img })));
  const ids = [];
  w.jarvisProjectsMatters = {
    refresh: async () => ({ ok: true }),
    getState: () => ({ loaded: true }), getProject: () => ({ name: img }),
    getMatter: id => { ids.push(id); return { id, projectId: 'p', title: script }; },
    sendMutation: () => { throw new Error('unexpected write'); },
  };
  const [fill, preview] = all('.chat-action-chip');
  assert.equal(fill.textContent, img);
  fill.click();
  assert.equal(find('#input').value, script);
  preview.click();
  await until(() => find('.chat-sync-row'));
  assert.deepEqual(ids, [img]);
  assert.deepEqual(all('.chat-sync-diff bdi:last-child').map(el => el.textContent), [script, img]);
  assert.equal(find('#thread :is(script, img, [onerror], [onclick], [onload])'), null);
  assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/i);
});

// Load the production project client. Only the HTTP boundary is simulated,
// so revision handling, whole-record checks and update events run as shipped.
async function ledger(t, updates, turn = { matterId: 'a' }) {
  const ui = await open(t, updates.length ? fence(sync(...updates)) : '请核对结果。', turn);
  const { w, find } = ui;
  const store = {
    revision: 10, projects: [{ id: 'p', name: '春季发布', groups: [] }],
    matters: ['a', 'b', 'c', 'd'].map(id => ({
      id, projectId: 'p', title: '事项' + id, status: 'blocked', note: '旧备注', nextAction: '待复核', workRefs: [],
    })),
  };
  const reads = [], writes = [], calls = [], refreshes = [];
  w.jarvis.state.projectsMatters = true;
  w.jarvis.api = async (path, method, payload) => {
    if (method === 'GET' && path === '/api/projects-matters') {
      reads.push(store.revision);
      if (ui.readError) throw new Error('读取失败');
      return structuredClone(store);
    }
    if (method !== 'PUT' || path !== '/api/projects-matters/matters') throw new Error('Unexpected request ' + path);
    writes.push(plain(payload));
    await ui.beforeWrite?.(payload);
    const { revision, id, action, ...changes } = payload;
    if (revision !== store.revision) throw Object.assign(new Error('conflict'), { status: 409, code: 'CAS_CONFLICT' });
    Object.assign(store.matters.find(item => item.id === id), action === 'accept_done' ? { status: 'done' } : changes);
    store.revision++;
    return structuredClone(store);
  };
  w.eval(read('projects-matters.js'));
  const pm = w.jarvisProjectsMatters;
  await until(() => pm.getState().loaded || pm.getState().error);
  assert.equal(pm.getState().error, '');
  const { sendMutation, refresh } = pm;
  pm.sendMutation = (path, payload, original) => {
    calls.push({ path, payload: plain(payload), original });
    return sendMutation(path, payload, original);
  };
  pm.refresh = options => { refreshes.push(plain(options)); return refresh(options); };
  const preview = async () => {
    find('.chat-action-chip').click();
    await until(() => find('.chat-sync-row'));
    return find('.chat-sync-preview');
  };
  return Object.assign(ui, { store, pm, reads, writes, calls, refreshes, preview });
}

test('chat acceptance asks for a personal check when the system has no automatic test record', async t => {
  const { d, find, store, pm, writes } = await ledger(t, []);
  const matter = store.matters[0];
  Object.assign(matter, { status: 'attention', actionType: 'accept', workRefs: ['JW-review'], activeWorkRef: 'JW-review' });
  await pm.refresh({ force: true });
  const bar = find('#thread .matter-anchor-bar'), button = bar.querySelector('.anchor-accept');
  const checkNotice = () => {
    assert.equal(button.textContent, '验收通过');
    assert.match(bar.textContent, /待亲自核对/);
    assert.match(button.title, /未生成自动实测记录.*亲自核对/);
    assert.match(button.getAttribute('aria-label'), /亲自核对/);
    assert.ok(button.getAttribute('aria-label').includes(matter.title));
  };
  checkNotice();
  button.focus();
  matter.verification = { matterId: matter.id, outcome: 'passed' };
  await pm.refresh({ force: true });
  assert.equal(d.activeElement, button);
  assert.doesNotMatch(bar.textContent + button.title + button.getAttribute('aria-label'), /亲自核对|未生成自动实测记录/);

  matter.actionType = null;
  matter.verification = null;
  matter.manualAcceptanceWorkRef = 'JW-review';
  matter.shortSub = '已交付，待你验收';
  await pm.refresh({ force: true });
  assert.equal(pm.attentionKind(pm.getMatter('a')), 'manual_accept');
  checkNotice();
  matter.status = 'done';
  await pm.refresh({ force: true });
  assert.equal(bar.querySelector('.anchor-accept'), null);
  assert.doesNotMatch(bar.textContent, /待亲自核对/);
  assert.deepEqual(writes, []);
});

test('a shared work reference opens details without offering to accept the first matching matter', async t => {
  const ref = 'JW-shared';
  const { d, find, store, pm, writes } = await ledger(t, [], { workRefs: [{ workRef: ref }] });
  const [a, b, c] = store.matters;
  // Older clients return the first match even when several matters share a task.
  pm.findMatterForTurn = () => pm.getMatter('a');
  Object.assign(a, { status: 'attention', actionType: 'accept', workRefs: [ref] });
  Object.assign(b, { status: 'paused', activeWorkRef: ref });
  Object.assign(c, { status: 'cancelled', workRefs: [ref] });
  await pm.refresh({ force: true });
  const bar = find('#thread .matter-anchor-bar'), cta = bar.querySelector('.anchor-cta');
  assert.equal(bar.querySelector('.anchor-accept'), null);
  cta.click();
  assert.ok(pm.isSheetOpen());
  pm.closeSheet();

  b.status = 'done';
  await pm.refresh({ force: true });
  const button = bar.querySelector('.anchor-accept');
  assert.ok(button && !button.disabled);
  button.focus();
  Object.assign(b, { status: 'active', activeWorkRef: null, workRefs: [ref] });
  await pm.refresh({ force: true });
  assert.equal(bar.querySelector('.anchor-accept'), null);
  assert.equal(d.activeElement, cta);
  button.click();
  assert.deepEqual(writes, []);

  // A newer snapshot can arrive before the update event reaches chat.
  b.workRefs = [];
  await pm.refresh({ force: true });
  const visible = bar.querySelector('.anchor-accept');
  pm.getMatter('b').workRefs.push(ref);
  visible.click();
  assert.equal(bar.querySelector('.anchor-accept'), null);
  assert.deepEqual(writes, []);
});

test('multiple requirement scopes prevent accepting a legacy batch through its inherited matter id', async t => {
  const workRef = 'JW-batch';
  const entry = { workRef, operation: 'new', requirementScopes: [{ matterId: 'a' }, { matterId: 'b' }] };
  for (const source of [{ work: entry }, { work: [entry] }, { workRefs: [entry] },
    { gatewayReceipts: [entry], workRefs: [{ workRef, requirementScopes: [] }] }]) {
    const { find, store, pm, writes } = await ledger(t, [], { matterId: 'a', ...source });
    Object.assign(store.matters[0], { status: 'attention', actionType: 'accept', workRefs: [workRef] });
    await pm.refresh({ force: true });
    assert.equal(find('#thread .anchor-accept'), null);
    find('#thread .anchor-cta').click();
    assert.ok(pm.isSheetOpen());
    assert.deepEqual(writes, []);
  }
});

test('only a matching explicit matter id disambiguates shared work in a chat reply', async t => {
  const ref = 'JW-shared';
  for (const turn of [
    { workRef: ref },
    { gatewayReceipts: [{ workRef: ref }] },
    { workRefs: [ref], matterSummary: { id: 'a' } },
    { workRefs: [ref], matterId: 'missing' },
    { workRefs: [ref], matterId: 'b' },
  ]) {
    const { w, find, store, pm, writes } = await ledger(t, [], turn);
    w.eval(read('layout.js'));
    for (const m of store.matters.slice(0, 2)) Object.assign(m, {
      status: 'attention', actionType: 'accept', workRefs: [ref], verification: { matterId: m.id, outcome: 'passed' },
    });
    await pm.refresh({ force: true });
    const button = find('#thread .anchor-accept');
    if (turn.matterId === 'b') {
      assert.equal(button.closest('.matter-anchor-bar').dataset.openMatterId, 'b');
      button.click();
      await until(() => !pm.isSaving());
      assert.deepEqual(writes.map(({ id, action }) => [id, action]), [['b', 'accept_done']]);
      assert.equal(pm.getMatter('a').status, 'attention');
      assert.equal(pm.getMatter('b').status, 'done');
    } else {
      assert.equal(button, null);
      find('#thread .anchor-cta').click();
      assert.ok(pm.isSheetOpen() || w.jarvisLayout.isOpen());
      assert.deepEqual(writes, []);
    }
  }
});

test('fresh preview shows only changed fields, counts selected rows, skips missing and unchanged items, and cancels', async t => {
  const ui = await ledger(t, [
    { matterId: 'a', status: 'done', note: '新备注', nextAction: '待复核' },
    { matterId: 'b', status: 'blocked' }, { matterId: 'missing', note: '忽略' },
    { matterId: 'c', nextAction: '交付' },
  ]);
  const { store, find, all, preview, refreshes, writes } = ui;
  store.matters[0].note = '最新备注';
  store.revision++;
  const panel = await preview();
  assert.deepEqual(refreshes, [{ force: true }]);
  assert.equal(panel.previousElementSibling, find('.chat-action-chips'));
  assert.equal(panel.getAttribute('role'), 'region');
  assert.equal(panel.getAttribute('aria-label'), '核对要同步到项目管理的内容');
  assert.equal(find('.chat-sync-preview header strong').textContent, '核对同步内容（确认后才会修改项目管理）');
  assert.match(panel.textContent, /事项a · 春季发布/);
  assert.match(panel.textContent, /已是最新，无需更新/);
  assert.match(panel.textContent, /未找到对应事项（已跳过）/);
  assert.deepEqual(all('.chat-sync-diff').map(diff => diff.textContent), ['状态：受阻 → 已完成', '备注：最新备注 → 新备注', '下一步：待复核 → 交付']);
  const checks = all('.chat-sync-preview input[type=checkbox]');
  assert.deepEqual(checks.map(item => [item.checked, item.disabled]), [[true, false], [false, true], [false, true], [true, false]]);
  const confirm = find('.chat-sync-confirm');
  assert.equal(confirm.textContent, '确认同步 (2 项)');
  checks[0].click();
  assert.equal(confirm.textContent, '确认同步 (1 项)');
  checks[3].click();
  assert.equal(confirm.textContent, '确认同步 (0 项)');
  assert.ok(confirm.disabled);
  confirm.click();
  find('.chat-sync-preview header button').click();
  assert.equal(find('.chat-sync-preview'), null);
  await preview();
  find('.chat-sync-preview footer .chat-sync-cancel').click();
  assert.equal(find('.chat-sync-preview'), null);
  assert.deepEqual(writes, []);
});

test('confirm serializes checked changes, protects against repeated clicks and retains synced state through a full render', async t => {
  const ui = await ledger(t, [
    { matterId: 'a', status: 'done', note: '新备注', nextAction: '待复核', action: 'delete', id: 'b', involvement: 'auto',
      autonomyGranted: true, workRefs: [], projectId: 'other', shortSub: 'x', revision: 999 },
    { matterId: 'b', status: 'active' }, { matterId: 'c', nextAction: '交付' }, { matterId: 'd', note: '旧备注' },
  ]);
  const { find, all, preview, pm, calls, writes, store } = ui;
  const first = Promise.withResolvers();
  ui.beforeWrite = ({ id }) => id === 'a' ? first.promise : undefined;
  await preview();
  const reviewed = pm.getMatter('a');
  all('.chat-sync-row input')[1].click();
  const confirm = find('.chat-sync-confirm');
  confirm.click();
  confirm.click();
  find('.chat-action-chip').click();
  assert.ok(confirm.disabled);
  assert.ok(all('.chat-sync-preview input, .chat-sync-preview button').every(el => el.disabled));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].original, reviewed);
  first.resolve();
  await until(() => !find('.chat-sync-preview'));
  assert.deepEqual(calls.map(call => call.path), Array(2).fill('/api/projects-matters/matters'));
  const payloads = [{ action: 'update', id: 'a', status: 'done', note: '新备注' }, { action: 'update', id: 'c', nextAction: '交付' }];
  assert.deepEqual(calls.map(call => call.payload), payloads);
  assert.deepEqual(writes, payloads.map((payload, i) => ({ revision: 10 + i, ...payload })));
  assert.equal(find('#pm-toast').textContent, '已同步 2 项到项目管理');
  const oldBubble = ui.bubble();
  store.matters.shift();
  store.revision++;
  await pm.refresh({ force: true });
  assert.notEqual(ui.bubble(), oldBubble);
  assert.equal(find('.chat-action-chip').textContent, '已同步到项目管理 ✓');
  assert.ok(find('.chat-action-chip').disabled);
});

test('interleaved ledger updates share one review, original and PUT per matter', async t => {
  const updates = [
    { matterId: ' a ', status: 'done' }, { matterId: 'b', note: '' },
    { matterId: 'a', note: ' 已  核对 ', revision: 0, action: 'delete' },
    { matterId: 'a', nextAction: '提交', note: '已 核对' }, { matterId: 'b', status: 'active' },
  ];
  const { w, pm, preview, all, find, calls, writes } = await ledger(t, updates);
  assert.deepEqual(plain(w.jarvis.parseChatActions(JSON.stringify([sync(...updates)]))), [sync(
    { matterId: 'a', status: 'done', note: ' 已  核对 ', nextAction: '提交' },
    { matterId: 'b', note: '', status: 'active' },
  )]);
  await preview();
  const original = pm.getMatter('a');
  assert.deepEqual(all('.chat-sync-row').map(row => row.querySelectorAll('.chat-sync-diff').length), [3, 2]);
  assert.equal(find('.chat-sync-confirm').textContent, '确认同步 (2 项)');
  find('.chat-sync-confirm').click();
  await until(() => !find('.chat-sync-preview'));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].original, original);
  assert.deepEqual(writes, [
    { revision: 10, action: 'update', id: 'a', status: 'done', note: '已 核对', nextAction: '提交' },
    { revision: 11, action: 'update', id: 'b', status: 'active', note: '' },
  ]);
});

test('conflicting, invalid and oversized fragments disable only their own matter', async t => {
  const { preview, all, find, writes } = await ledger(t, [
    { matterId: 'a', status: 'done' }, { matterId: 'a', status: 'paused' }, { matterId: 'a', note: '不能单独写入' },
    { matterId: 'b', note: '相同' }, { matterId: 'b', note: '相同\t', status: 'active' },
    { matterId: 'c', nextAction: '长'.repeat(201) }, { matterId: 'c', status: 'done' },
    { matterId: 'd', status: 'paused' },
  ]);
  await preview();
  const rows = all('.chat-sync-row');
  assert.deepEqual(rows.map(row => row.querySelector('input').disabled), [true, true, true, false]);
  assert.match(rows[0].textContent, /状态有不同说法/);
  assert.match(rows[1].textContent, /备注含换行/);
  assert.match(rows[2].textContent, /下一步超过 200 字/);
  find('.chat-sync-confirm').click();
  await until(() => !find('.chat-sync-preview'));
  assert.deepEqual(writes, [{ revision: 10, action: 'update', id: 'd', status: 'paused' }]);
});

test('syncing a cancelled matter to done requires a separate reopen', async t => {
  const { store, preview, find, calls } = await ledger(t, [
    { matterId: 'a', note: '已核对' }, { matterId: 'a', status: 'done' },
  ]);
  store.matters[0].status = 'cancelled';
  await preview();
  assert.match(find('.chat-sync-warning').textContent, /已取消.*先重新打开/);
  assert.ok(find('.chat-sync-row input').disabled);
  assert.ok(find('.chat-sync-confirm').disabled);
  find('.chat-sync-confirm').click();
  assert.deepEqual(calls, []);
});

test('409 after a successful write refreshes the diff and retries only failed checked items', async t => {
  const ui = await ledger(t, [
    { matterId: 'a', status: 'paused' }, { matterId: 'b', status: 'done' }, { matterId: 'c', status: 'plan' },
    { matterId: 'b', note: '已核对' },
  ]);
  const { find, all, preview, store, writes, reads } = ui;
  ui.beforeWrite = ({ id }) => {
    if (id !== 'b') return;
    store.matters[1].status = 'active';
    store.revision++;
    ui.beforeWrite = null;
  };
  await preview();
  all('.chat-sync-row input')[2].click();
  find('.chat-sync-confirm').click();
  await until(() => find('.chat-sync-preview [role=alert]'));
  assert.equal(find('.chat-sync-warning').textContent, '部分项同步失败（可能已在别处修改），已刷新最新状态，请核对后重试');
  assert.match(find('.chat-sync-preview').textContent, /本次已同步 1 项，1 项未确认/);
  assert.equal(all('.chat-sync-row').length, 1);
  assert.equal(find('.chat-sync-diff').textContent, '状态：进行中 → 已完成');
  assert.equal(all('.chat-sync-diff')[1].textContent, '备注：旧备注 → 已核对');
  assert.equal(find('.chat-sync-confirm').textContent, '确认同步 (1 项)');
  assert.ok(find('.chat-sync-row input').checked);
  assert.equal(find('.chat-action-chip').disabled, false);
  assert.equal(reads.at(-1), 12);
  assert.deepEqual(writes.map(row => row.id), ['a', 'b']);
  find('.chat-sync-confirm').click();
  await until(() => !find('.chat-sync-preview'));
  assert.deepEqual(writes.map(({ id, revision }) => [id, revision]), [['a', 10], ['b', 11], ['b', 12]]);
  assert.equal(writes[2].note, '已核对');
  assert.equal(find('#pm-toast').textContent, '已同步 1 项到项目管理');
});

test('a changed record between preview and confirm must be reviewed again before writing', async t => {
  const { store, pm, find, preview, writes } = await ledger(t, [{ matterId: 'a', note: '新备注' }]);
  await preview();
  store.matters[0].note = '另一个窗口的修改';
  store.revision++;
  await pm.refresh({ force: true });
  find('.chat-sync-confirm').click();
  await until(() => find('.chat-sync-preview [role=alert]'));
  assert.deepEqual(writes, []);
  assert.equal(find('.chat-sync-diff').textContent, '备注：另一个窗口的修改 → 新备注');
});

test('failed reads never offer stale writes, failed saves retain the preview without claiming a successful refresh', async t => {
  const ui = await ledger(t, [{ matterId: 'a', note: '修改备注' }]);
  const { find, pm, writes } = ui;
  ui.readError = true;
  find('.chat-action-chip').click();
  await until(() => find('.chat-sync-content button'));
  assert.equal(find('.chat-sync-warning').textContent, '未能刷新最新状态，请先刷新页面后再同步');
  assert.ok(find('.chat-sync-confirm').disabled);
  assert.equal(find('.chat-sync-row'), null);
  ui.readError = false;
  find('.chat-sync-content button').click();
  await until(() => find('.chat-sync-row'));
  assert.equal(find('.chat-sync-confirm').disabled, false);
  ui.readError = true;
  pm.sendMutation = async () => null;
  find('.chat-sync-confirm').click();
  await until(() => find('.chat-sync-content button'));
  assert.ok(find('.chat-sync-confirm').disabled);
  assert.doesNotMatch(find('.chat-sync-content').textContent, /已刷新/);
  assert.deepEqual(writes, []);
});

test('an open preview keeps the selection and keyboard focus when the thread is rebuilt', async t => {
  const { store, pm, find, all, preview, d, bubble } = await ledger(t, [
    { matterId: 'b', status: 'plan' }, { matterId: 'c', status: 'paused' },
  ]);
  await preview();
  const oldBubble = bubble();
  const check = all('.chat-sync-row input')[0];
  check.click();
  check.focus();
  store.matters.shift();
  store.revision++;
  await pm.refresh({ force: true });
  assert.notEqual(bubble(), oldBubble);
  assert.equal(d.activeElement, check);
  assert.equal(check.checked, false);
  assert.equal(find('.chat-sync-confirm').textContent, '确认同步 (1 项)');
});

for (const [name, prefix, newline, closer, keep] of [
  ['full-width indentation', '\u3000```', '\n', '\u3000```', ''],
  ['line separator', '```', '\u2028', '```', ''],
  ['paragraph separator', '~~~', '\u2029', '~~~', ''],
  ['list prefix', '- ```', '\n', '  ```', ''],
  ['numbered list', '1. ~~~', '\r\n', '   ~~~', ''],
  ['summary tail', '<details><summary>标题</summary>```', '\n', '```', '<details><summary>标题</summary>'],
  ['summary after prose', '说明<details><summary>标题</summary>~~~', '\n', '~~~', '说明<details><summary>标题</summary>'],
]) {
  test(name + ' filters both private fence types from streaming, completed chat, copy and report body/files', async t => {
    const ui = await streamChat(t);
    const join = (...lines) => lines.join(newline);
    for (const type of ['jarvis-actions', 'jarvis-matter']) {
      const marker = type === 'jarvis-actions' ? '开头一' : '开头二';
      const partial = join(marker, prefix + type, 'SENTINEL', artifact);
      await ui.replace(partial, marker);
      assertPrivate(ui, partial);
    }
    const raw = join('开头', prefix + 'jarvis-actions', 'SENTINEL', artifact, closer,
      prefix + 'jarvis-matter', 'SENTINEL', artifact, closer,
      prefix + 'jarvis-actions', JSON.stringify([prompt]), closer, '结尾');
    await ui.replace(raw, '结尾');
    assertPrivate(ui, raw);
    assert.equal(ui.find('.chat-action-chip'), null);
    await ui.finish();
    assertPrivate(ui, raw);
    assert.deepEqual(ui.copies, [join('开头', ...Array(3).fill(keep).filter(Boolean), '结尾')]);
    assert.deepEqual(ui.all('.chat-action-chip').map(node => node.textContent), [prompt.label]);
  });
}

for (const [name, opener, closer, inner] of [
  ['list with backticks', '- ````md', '  ````', '```'],
  ['list with tildes', '- ~~~~md', '  ~~~~', '~~~'],
  ['multiline inline span', '说明 `示例', '结束`', '```'],
  ['list with multiline inline span', '- 说明 `示例', '结束`', '```'],
  ['multiline double backtick span', '说明 ``示例', '结束``', '~~~'],
]) {
  test(name + ' preserves literal action examples on all five surfaces', async t => {
    const ui = await streamChat(t);
    const example = fence(prompt).replaceAll('```', inner);
    const raw = ['开头', opener, example, inner + 'jarvis-actions', artifact, inner, closer, '结尾'].join('\n');
    await ui.replace(raw, '结尾');
    const check = () => {
      const view = ui.w.jarvis.taskReportView(raw, context);
      assert.equal(view.files, null);
      for (const root of [ui.bubble(), view.body]) {
        const code = root.querySelector('code');
        assert.ok(code?.textContent.includes(JSON.stringify({ actions: [prompt] })), root.textContent);
        assert.equal(code.textContent.match(/jarvis-actions/g)?.length, 2);
        assert.match(code.textContent, /secret\.md/);
        assert.equal(root.querySelector('a'), null);
      }
      assert.equal(ui.find('.chat-action-chip'), null);
    };
    check();
    await ui.finish();
    check();
    assert.deepEqual(ui.copies, [raw]);
  });
}

test('nested lists, quotes, Unicode spaces and BOM hide records but preserve outer fences', async t => {
  const example = fence({ ...prompt, label: '示例' });
  const literal = ['- - ````md', example, '    ````', '- > ~~~~md', ...example.split('\n').map(line => '  > ' + line), '  > ~~~~'].join('\n');
  const raw = ['开头', '- - ```jarvis-actions', artifact, '```', '\u2003\uFEFF~~~jarvis-matter', 'SENTINEL', '\uFEFF~~~',
    '1.\u2003* \uFEFF' + example, '- > ```jarvis-actions', '  > ' + JSON.stringify([prompt]), '  > ```', literal, '结尾'].join('\n');
  const ui = await open(t, raw);
  ui.find('.copy-reply').click();
  assert.deepEqual(ui.copies, ['开头\n' + literal + '\n结尾']);
  assert.deepEqual(ui.all('.chat-action-chip').map(el => el.textContent), [prompt.label]);
  const view = ui.w.jarvis.taskReportView(raw, context);
  assert.equal(view.files, null);
  for (const root of [ui.bubble(), view.body]) {
    assert.doesNotMatch(root.textContent, /SENTINEL|secret\.md/);
    assert.deepEqual([...root.querySelectorAll('pre code')].map(el => el.textContent), [example, example]);
  }
});

test('a private fence glued to the opening summary tag is never consumed as a title', async t => {
  const ui = await streamChat(t);
  const start = '<details><summary>';
  const partial = '开头\n' + start + '```jarvis-actions\n' + artifact;
  await ui.replace(partial, '开头');
  assertPrivate(ui, partial);
  const raw = start + fence(prompt) + '\n标题</summary>内容</details>';
  await ui.replace(raw, '内容');
  await ui.finish();
  assertPrivate(ui, raw);
  assert.deepEqual(ui.copies, [start + '\n标题</summary>内容</details>']);
  assert.equal(ui.bubble().querySelector('summary').textContent, '标题');
  assert.equal(ui.find('.chat-action-chip').textContent, prompt.label);
});

test('both chip kinds reject synced labels disguised with format and variation characters', async t => {
  const ledger = sync({ matterId: 'a', status: 'active' });
  for (const label of ['已\uFE0F同\u200D步', '已\u2060同\uFE0E步', '保存 ✓\uFE0F']) {
    const ui = await open(t, fence({ ...ledger, label }, { ...prompt, label }));
    assert.deepEqual(ui.all('.chat-action-chip').map(el => el.textContent), ['同步到项目管理', '填入输入框']);
  }
});

test('a summary-adjacent fence inside inline code stays literal while its real sibling is actionable', async t => {
  const literal = ['示例 `代码', '<details><summary>详情</summary>' + fence(prompt), '</details>结束`'].join('\n');
  const raw = literal + '\n' + fence({ ...prompt, label: '实际操作' });
  const ui = await open(t, raw);
  ui.find('.copy-reply').click();
  assert.deepEqual(ui.copies, [literal]);
  assert.deepEqual(ui.all('.chat-action-chip').map(el => el.textContent), ['实际操作']);
  for (const body of [ui.bubble(), ui.w.jarvis.taskReportView(raw, context).body]) {
    assert.match(body.querySelector('code').textContent, /jarvis-actions/);
    assert.equal(body.querySelector('details'), null);
  }
});

test('unrelated backticks in prose and private JSON cannot expose the payload', async t => {
  const raw = ['前文 `', '```jarvis-actions', '{"text":"`SENTINEL`"}', artifact, '```', '后文 `'].join('\n');
  const ui = await open(t, raw);
  ui.find('.copy-reply').click();
  assertPrivate(ui, raw);
  assert.deepEqual(ui.copies, ['前文 `\n后文 `']);
});

// Execute the real update rules against an isolated, in-memory settings row.
async function backendUpdate(fields, initial = {}) {
  let row = { revision: 0, value: { matters: [
    { id: 'a', title: '待修改', status: 'active', ...initial },
    { id: 'b', title: '前置任务', status: 'active' },
  ] } };
  const store = {
    setting: () => row, turns: () => [], atomic: fn => fn(),
    save: (_, revision, value) => (row = { revision: revision + 1, value }),
  };
  const view = await mutateMatter(store, { revision: 0, action: 'update', id: 'a', ...fields });
  return view.matters.find(item => item.id === 'a');
}

test('normalized note limits, invalid rows and no-op diffs match mutateMatter', async t => {
  const tooLong = '长'.repeat(LIMITS.maxMatterNoteChars + 1);
  const padded = 'a' + ' '.repeat(63) + 'b';
  assert.equal(LIMITS.maxMatterNoteChars, 64);
  for (const note of [tooLong, 'a\nb', 'a\t', '\nb']) await assert.rejects(backendUpdate({ note }), { status: 400 });
  const normalized = await backendUpdate({ note: padded });
  assert.equal(normalized.note, 'a b');
  const ui = await ledger(t, [
    { matterId: 'a', note: tooLong, status: 'done' }, { matterId: 'b', note: 'a\nb' },
    { matterId: 'c', note: 'a b' }, { matterId: 'd', note: padded },
    { matterId: 'e', note: 'a\t' }, { matterId: 'f', note: '\nb' },
    { matterId: 'c', note: ' a   b ' },
  ]);
  for (const id of ['e', 'f']) ui.store.matters.push({ ...ui.store.matters[0], id, title: '事项' + id });
  ui.store.matters[2].note = 'a  b';
  await ui.preview();
  const rows = ui.all('.chat-sync-row');
  assert.match(rows[0].textContent, /备注超过 64 字上限/);
  for (const i of [1, 4, 5]) assert.match(rows[i].textContent, /备注含换行/);
  assert.equal(rows.length, 6, 'the two equivalent proposals for c share one no-op row');
  assert.match(rows[2].textContent, /已是最新，无需更新/);
  assert.equal(rows[3].querySelector('bdi:last-child').textContent, normalized.note);
  for (const [i, item] of rows.entries()) {
    assert.equal(item.querySelector('input').disabled, i !== 3);
    assert.equal(item.querySelector('input').checked, i === 3);
  }
  ui.find('.chat-sync-confirm').click();
  await until(() => !ui.find('.chat-sync-preview'));
  assert.deepEqual(ui.writes, [{ revision: 10, action: 'update', id: 'd', note: normalized.note }]);
});

test('nextAction preserves internal whitespace and lines, rejects controls and retains the stricter protocol limit', async t => {
  const nextAction = '  a  b\n\tc   ';
  assert.equal(LIMITS.maxMatterNextActionChars, 1000);
  const expected = await backendUpdate({ nextAction });
  assert.equal(expected.nextAction, 'a  b\n\tc');
  await assert.rejects(backendUpdate({ nextAction: 'a\u0000b' }), { status: 400 });
  const ui = await ledger(t, [
    { matterId: 'a', nextAction }, { matterId: 'b', nextAction: 'a\u0000b', note: '有效' },
    { matterId: 'c', nextAction: '待复核\n' },
  ]);
  await ui.preview();
  const checks = ui.all('.chat-sync-row input');
  assert.deepEqual(checks.map(el => [el.checked, el.disabled]), [[true, false], [false, true], [false, true]]);
  assert.match(ui.find('.chat-sync-warning').textContent, /下一步含不支持/);
  ui.find('.chat-sync-confirm').click();
  await until(() => !ui.find('.chat-sync-preview'));
  assert.deepEqual(ui.writes, [{ revision: 10, action: 'update', id: 'a', nextAction: expected.nextAction }]);
  const oversized = 'x'.repeat(LIMITS.maxMatterNextActionChars + 1);
  await assert.rejects(backendUpdate({ nextAction: oversized }), { status: 400 });
  assert.equal(ui.w.jarvis.parseChatActions(JSON.stringify([sync({ matterId: 'a', nextAction: oversized })])).length, 0);
  const blocked = await ledger(t, [{ matterId: 'a', nextAction: oversized, status: 'done' }]);
  await blocked.preview();
  assert.match(blocked.find('.chat-sync-warning').textContent, /下一步超过 1000 字上限/);
  const check = blocked.find('.chat-sync-row input');
  assert.equal(check.checked, false);
  assert.equal(check.disabled, true);
  assert.equal(blocked.find('.chat-sync-confirm').disabled, true);
  blocked.find('.chat-sync-confirm').click();
  assert.deepEqual(blocked.calls, []);
});

test('preview warns about ending pending confirmations and acceptance, only on status changes', async t => {
  const ui = await ledger(t, [
    { matterId: 'a', status: 'done' }, { matterId: 'b', status: 'plan' },
    { matterId: 'c', status: 'done' }, { matterId: 'd', note: '新备注' },
  ]);
  const [a, b, c, d] = ui.store.matters;
  Object.assign(a, { status: 'attention', actionType: 'accept', acceptanceChecks: ['完成验收'], needAction: '等待确认' });
  b.status = 'attention';
  c.needAction = '等待确认';
  d.status = 'attention';
  const updated = await backendUpdate({ status: 'done' }, { ...a, projectId: null });
  assert.equal(updated.needAction, '');
  assert.deepEqual(updated.acceptanceChecks, []);
  await ui.preview();
  const rows = ui.all('.chat-sync-row');
  for (const row of rows.slice(0, 3)) assert.match(row.textContent, /同步后将结束当前的待确认或待验收提醒/);
  assert.equal(rows[3].querySelector('.chat-sync-warning'), null);
  assert.deepEqual(ui.writes, []);
});

test('cached state cannot authorize a preview when refresh is missing, stale or throws', async t => {
  const { find, pm, writes, calls } = await ledger(t, [{ matterId: 'a', status: 'done' }]);
  assert.ok(pm.getState().loaded);
  for (const refresh of [undefined, async () => null, async () => ({ ok: false, stale: true }), async () => { throw new Error(); }]) {
    pm.refresh = refresh;
    find('.chat-action-chip').click();
    await until(() => find('.chat-sync-warning'));
    assert.equal(find('.chat-sync-warning').textContent, '未能刷新最新状态，请先刷新页面后再同步');
    assert.ok(find('.chat-sync-confirm').disabled);
    find('.chat-sync-confirm').click();
    find('.chat-sync-cancel').click();
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(writes, []);
});

test('model-supplied checkmarks and success claims cannot impersonate a completed sync', async t => {
  const updates = sync({ matterId: 'a', status: 'active' });
  const { all } = await open(t, fence(...['已同步到项目管理', '保存 ✓', '已\u200b同 步'].map(label => ({ ...updates, label }))));
  assert.deepEqual(all('.chat-action-chip').map(chip => [chip.textContent, chip.disabled]),
    Array(3).fill(['同步到项目管理', false]));
});

for (const count of [1, 2]) {
  test('clearing the conversation during a ' + count + '-item sync suppresses stale UI and remaining writes', async t => {
    const ui = await ledger(t, [{ matterId: 'a', status: 'done' }, { matterId: 'b', note: '新备注' }].slice(0, count));
    const { w, find, pm, calls, preview } = ui;
    const gate = Promise.withResolvers(), toasts = [];
    pm.showToast = text => toasts.push(text);
    ui.beforeWrite = () => gate.promise;
    const original = w.jarvis.api;
    w.jarvis.api = async (path, ...rest) => {
      if (path === '/api/conversation') return {};
      if (path === '/api/state') return { ...w.jarvis.state, turns: [] };
      return original(path, ...rest);
    };
    await preview();
    const chip = find('.chat-action-chip');
    find('.chat-sync-confirm').click();
    assert.equal(calls.length, 1);
    find('#reset').click();
    find('#clear-confirm').click();
    await until(() => !find('.chat-action-chips'));
    gate.resolve();
    await until(() => !pm.isSaving());
    await delay(0);
    assert.equal(calls.length, 1);
    assert.deepEqual(toasts, []);
    assert.equal(chip.textContent, '同步到项目管理');
    assert.equal(find('.chat-sync-preview'), null);
  });
}

test('backend validation and dependency failures retain the exact reason without claiming a version conflict', async t => {
  const ui = await ledger(t, [{ matterId: 'a', status: 'done' }]);
  for (const [fields, initial, expected] of [
    [{ status: 'done' }, { depIds: ['b'] }, /需先完成前置「前置任务」/],
    [{ note: 'x'.repeat(65) }, {}, /事项内容不符合要求.*64/],
  ]) {
    ui.beforeWrite = () => backendUpdate(fields, initial);
    await ui.preview();
    ui.find('.chat-sync-confirm').click();
    await until(() => ui.find('.chat-sync-preview [role=alert]'));
    const message = ui.find('.chat-sync-preview [role=alert]').textContent;
    assert.match(message, expected);
    assert.doesNotMatch(message, /别处修改|其他窗口/);
    assert.ok(ui.find('.chat-sync-row input').checked);
    ui.find('.chat-sync-cancel').click();
  }
});

test('prompt confirmation protects the exact draft and selection and never submits', async t => {
  const { w, d, find, all } = await open(t, fence(prompt));
  const input = find('#input'), chip = find('.chat-action-chip');
  const draft = '  请先核对\n我的草稿  ';
  let inputs = 0, sends = 0;
  input.addEventListener('input', () => inputs++);
  find('#composer').addEventListener('submit', () => sends++);
  w.fetch = () => { sends++; };
  input.value = draft;
  input.focus();
  input.setSelectionRange(2, 5, 'backward');
  for (const exit of ['escape', 'cancel']) {
    chip.click();
    const panel = find('.chat-action-chips + .chat-prompt-confirm');
    assert.equal(panel.firstChild.textContent, '输入框里还有未发送的内容。');
    const buttons = all('.chat-prompt-confirm button');
    assert.deepEqual(buttons.map(button => button.textContent), ['追加到末尾', '替换原文', '取消']);
    assert.equal(d.activeElement, buttons[0]);
    assert.equal(input.value, draft);
    if (exit === 'escape') {
      d.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert.equal(d.activeElement, input);
    } else buttons[2].click();
    assert.equal(panel.isConnected, false);
    assert.deepEqual([input.value, input.selectionStart, input.selectionEnd, input.selectionDirection], [draft, 2, 5, 'backward']);
    assert.equal(inputs, 0);
  }
  chip.click();
  find('.chat-prompt-confirm button').click();
  assert.equal(input.value, draft + '\n' + prompt.text);
  assert.equal(d.activeElement, input);
  assert.equal(inputs, 1);
  chip.click();
  all('.chat-prompt-confirm button')[1].click();
  assert.equal(input.value, prompt.text);
  assert.equal(inputs, 2);
  assert.equal(sends, 0);
});

test('Escape respects composition and closes just the prompt before sidebar handlers', async t => {
  const { w, d, find } = await open(t, fence(prompt));
  const input = find('#input');
  input.value = '我的草稿';
  input.setSelectionRange(2, 2);
  find('.chat-action-chip').click();
  const panel = find('.chat-prompt-confirm');
  function escape(options) {
    const event = new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...options });
    d.activeElement.dispatchEvent(event);
    return event.defaultPrevented;
  }
  for (const options of [{ isComposing: true }, { keyCode: 229 }]) {
    assert.equal(escape(options), false);
    assert.ok(panel.isConnected);
  }
  const calls = [];
  w.addEventListener('keydown', () => calls.push('same target'), true);
  d.addEventListener('keydown', () => calls.push('sidebar'), true);
  assert.equal(escape(), true);
  assert.deepEqual(calls, []);
  assert.equal(panel.isConnected, false);
  assert.equal(d.activeElement, input);
  assert.deepEqual([input.value, input.selectionStart, input.selectionEnd], ['我的草稿', 2, 2]);
  assert.equal(escape(), false);
  assert.deepEqual(calls, ['same target', 'sidebar']);
});

test('a stale prompt choice cannot replace a later edit or the choice for another chip', async t => {
  const next = { ...prompt, label: '列出计划', text: '明天有什么安排？' };
  const { w, find, all } = await open(t, fence(prompt, next));
  const input = find('#input'), chips = all('.chat-action-chip');
  input.value = '  ';
  chips[0].click();
  const stale = all('.chat-prompt-confirm button')[1];
  chips[1].click();
  stale.click();
  assert.equal(input.value, '  ');
  assert.equal(all('.chat-prompt-confirm').length, 1);
  find('.chat-prompt-confirm button').click();
  assert.equal(input.value, '  \n' + next.text);
  chips[1].click();
  const replace = all('.chat-prompt-confirm button')[1];
  input.value = '后来改的内容';
  input.dispatchEvent(new w.Event('input'));
  replace.click();
  assert.equal(input.value, '后来改的内容');
  assert.equal(find('.chat-prompt-confirm'), null);
});
