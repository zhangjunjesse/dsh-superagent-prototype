import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const read = name => readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');
const source = read('chat.js');
const html = read('index.html');
const origin = 'https://jarvis.invalid';
const context = { instanceId: 'root', ticketId: 'tk1', workerId: 'worker-tk1' };
const artifact = '/jarvis/api/system/root/artifacts/tk1/report.md';
const texts = nodes => Array.from(nodes, node => node.textContent);

async function open(t, assistant) {
  const dom = new JSDOM(html, { url: origin + '/jarvis/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, d = w.document, errors = [];
  w.addEventListener('error', event => errors.push(event.message));
  t.after(() => { w.close(); assert.deepEqual(errors, []); });
  w.TextDecoder = TextDecoder;
  w.assistantIdentity = { name: '贾维斯' };
  const binding = { conversationId: 'daily', generation: 0, dshSessionId: 'session', status: 'ready' };
  const turns = assistant ? [{ id: 'reply', user: '汇报进展', assistant, status: 'complete' }] : [];
  w.jarvis = {
    ready: Promise.resolve(), url: path => '/jarvis' + path,
    state: { binding, turns, active: null, csrf: 'fixture', model: { value: { endpoint: 'configured' } } },
    api: async path => {
      if (path === '/api/rsi/suggestions') return { suggestions: [] };
      throw new Error('Unexpected request ' + path);
    },
  };
  const style = d.createElement('style'); style.textContent = read('ui.css'); d.head.append(style);
  await w.eval(source);
  const report = (text, execution = context) => w.jarvis.taskReportView(text, execution).body;
  return { w, d, report, bubble: () => d.querySelector('#thread .message.jarvis .bubble') };
}

async function until(check, label) {
  const deadline = Date.now() + 2500;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail('Timed out waiting for ' + label);
    await delay(5);
  }
}

test('chat tables align both sections, keep escaped and code pipes, and normalize ragged rows', async t => {
  const { bubble } = await open(t, [
    '项目 | **进度** | 金额',
    '| :--- | :---: | ---: |',
    '| A\\|B | `code | span` | **10** |',
    '[文档](https://example.org/doc) | jarvis_work_submit',
    '短行 | | 20 | 应丢弃',
    '| 末尾\\| | `a\\|b` | 30',
    '表格后正文',
  ].join('\r\n'));
  const table = bubble().querySelector('.chat-table-wrap > table');
  assert.deepEqual(texts(table.tHead.rows[0].cells), ['项目', '进度', '金额']);
  assert.equal(table.querySelector('th strong').textContent, '进度');
  for (const row of table.rows) {
    assert.deepEqual(Array.from(row.cells, cell => cell.style.textAlign), ['left', 'center', 'right']);
  }
  const rows = table.tBodies[0].rows;
  assert.deepEqual(Array.from(rows, row => texts(row.cells)), [
    ['A|B', 'code | span', '10'], ['文档', 'jarvis_work_submit', ''], ['短行', '', '20'], ['末尾|', 'a|b', '30'],
  ]);
  assert.equal(table.querySelector('td code').textContent, 'code | span');
  assert.equal(table.querySelector('td strong').textContent, '10');
  const link = table.querySelector('td a');
  assert.equal(link.href, 'https://example.org/doc');
  assert.equal(link.rel, 'noopener noreferrer');
  assert.equal(link.target, '_blank');
  assert.equal(bubble().querySelector('p').textContent, '表格后正文');
});

test('only structurally valid headers and immediately matching separator rows become tables', async t => {
  const { report } = await open(t);
  for (const text of ['A | B', 'A | B\n\n--- | ---', 'A | B\n--- | --- | ---', 'A | B\n--x | ---',
    'A | B\n::--- | ---', 'A | B\n--- | :', 'A\\|B\n---', '`a | b`\n---', 'A | B\n---']) {
    assert.equal(report(text).querySelector('table'), null, text);
  }
  const body = report('A\\|B | `x | y`\n--- | ---\nfoo | bar\\|\n\n|单列|\n|---:|\n|1|');
  assert.deepEqual(texts(body.querySelectorAll('th')), ['A|B', 'x | y', '单列']);
  assert.deepEqual(texts(body.querySelectorAll('td')), ['foo', 'bar|', '1']);
  assert.equal(body.querySelector('td').style.textAlign, 'left');
});

async function streamingChat(t) {
  const { w, d, bubble } = await open(t);
  let writer, turn;
  const emit = event => writer.enqueue(new TextEncoder().encode(JSON.stringify(event) + '\n'));
  w.fetch = async (url, options) => {
    assert.equal(url, '/jarvis/api/chat');
    const { id, text, binding, submissionId } = JSON.parse(options.body);
    turn = { id, user: text, assistant: '', status: 'streaming', submissionId, submissionIds: [submissionId],
      conversationId: binding.conversationId, generation: binding.generation };
    return new Response(new ReadableStream({ start(controller) { writer = controller; } }));
  };
  const input = d.getElementById('input');
  input.value = '汇报'; input.dispatchEvent(new w.Event('input'));
  input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  emit({ type: 'start', turn });
  const delta = text => { turn.assistant += text; emit({ type: 'delta', text }); };
  const finish = async () => {
    emit({ type: 'done', turn: { ...turn, status: 'complete' } }); writer.close();
    await until(() => d.querySelector('.copy-reply'), 'completed chat');
  };
  const replace = text => { turn.assistant = text; emit({ type: 'replace', text }); };
  return { delta, replace, finish, bubble, d, w, turn };
}

test('live chat deltas turn a plain header into an empty table, then fill it and stream unclosed details', async t => {
  const { delta, finish, bubble, turn } = await streamingChat(t);
  delta('项目 | 状态');
  await until(() => bubble()?.querySelector('p')?.textContent === turn.assistant, 'plain header');
  assert.equal(bubble().querySelector('table'), null);
  delta('\n--- | ---');
  await until(() => bubble()?.querySelectorAll('th').length === 2, 'header table');
  assert.equal(bubble().querySelectorAll('tbody tr').length, 0);
  delta('\nA | 已上线\n<details><summary>记录</summary>第一行');
  await until(() => bubble()?.querySelector('.chat-details-body')?.textContent === '第一行', 'streamed body');
  assert.equal(bubble().querySelector('td .tone-success').textContent, '已上线');
  delta('\n第二行</details>\n完成');
  await finish();
  assert.equal(bubble().querySelector('details p').textContent, '第一行\n第二行');
  assert.equal(bubble().querySelector('details').nextElementSibling.textContent, '完成');
});

test('only exact leading fields in data cells receive pills, with all five tone vocabularies', async t => {
  const { report } = await open(t);
  const words = {
    success: ['已上线', '已完成', '验收通过', '已通过', '通过', '正常', '已解决'],
    progress: ['推进中', '进行中', '已入队', '处理中', '执行中', '核对中'],
    warn: ['待确认', '待拍板', '待答复', '待验收', '待核对', '卡点', '阻塞', '受阻', '部分通过'],
    danger: ['失败', '未通过', '异常', '已取消', '已停止', '驳回'],
    neutral: ['待安排', '计划中', '未开始', '已搁置', '只读询问', '无变更'],
  };
  const rows = Object.values(words).flat().map(word => '|  ' + word + '  |');
  const body = report(['|失败|', '|---|', ...rows, '', '失败', '', '> 已上线', '- 验收通过'].join('\n'));
  for (const [tone, expected] of Object.entries(words)) {
    assert.deepEqual(texts(body.querySelectorAll('td > .chat-status-pill.tone-' + tone)), expected.map(word => ({
      已入队: '等待分配', 待拍板: '待你决定', 卡点: '受阻', 已搁置: '已暂停', 只读询问: '仅查询',
    })[word] ?? word));
  }
  assert.equal(body.querySelectorAll('.chat-status-pill').length, rows.length);
  assert.equal(body.querySelector('th').textContent, '失败');
  assert.equal(body.querySelector('p').textContent, '失败');
});

test('pill suffixes retain punctuation, Markdown, and spaces without matching sentences or negations', async t => {
  const { report } = await open(t);
  const matches = ['已上线（PR #50）', '卡点 · 缺配置', '失败(回滚)', '待验收：**测试**', '执行中: `job_1`',
    '已解决 [工单](https://example.org)', '未通过·复审', '正常\t运行'];
  const plain = ['失败原因', '没有通过', '尚未完成', '本次失败', '并非已上线', '正常情况下', '通过率', '验收通过了',
    '已完成。', '异常，重试', '`失败`', '**通过**', '[已上线](https://example.org)'];
  const body = report(['状态 | 备注', '--- | ---', ...[...matches, ...plain].map(text => text + ' | 正文')].join('\n'));
  const cells = body.querySelectorAll('td:first-child');
  assert.deepEqual(texts(body.querySelectorAll('.chat-status-pill')), ['已上线', '受阻', '失败', '待验收', '执行中', '已解决', '未通过', '正常']);
  assert.deepEqual(texts(cells).slice(0, matches.length), ['已上线 （PR #50）', '受阻 · 缺配置', '失败 (回滚)', '待验收 ：测试',
    '执行中 : job_1', '已解决 工单', '未通过 ·复审', '正常 运行']);
  assert.equal(cells[3].querySelector('strong').textContent, '测试');
  assert.equal(cells[4].querySelector('code').textContent, 'job_1');
  assert.equal(cells[5].querySelector('a').href, 'https://example.org/');
  for (const cell of [...cells].slice(matches.length)) assert.equal(cell.querySelector('span'), null, cell.textContent);
});

test('HTML-style details use only explicit open, handle inline closing and preserve following text', async t => {
  const { report } = await open(t);
  const body = report([
    '<details><summary>查看技术证据</summary>**内文**</details>后续',
    '<DETAILS OPEN>', '', '  <SUMMARY>**结果** `rev`</SUMMARY>同一行',
    '第二行', '  </DETAILS>',
    '<details><summary>  </summary></details>',
    '<details>没有标题</details>',
  ].join('\n'));
  const blocks = body.querySelectorAll('details.chat-details');
  assert.deepEqual(Array.from(blocks, node => node.open), [false, true, false, false]);
  assert.deepEqual(texts(body.querySelectorAll('summary.chat-details-summary')),
    ['查看技术证据', '结果 rev', '查看详细过程', '查看详细过程']);
  assert.equal(blocks[0].querySelector('.chat-details-body strong').textContent, '内文');
  assert.equal(blocks[0].nextElementSibling.textContent, '后续');
  assert.equal(blocks[1].querySelector('summary strong').textContent, '结果');
  assert.equal(blocks[1].querySelector('summary code').textContent, 'rev');
  assert.equal(blocks[1].querySelector('.chat-details-body').textContent, '同一行\n第二行');
  assert.equal(blocks[2].querySelector('.chat-details-body').textContent, '');
  assert.equal(blocks[3].querySelector('.chat-details-body').textContent, '没有标题');
  blocks[0].querySelector('summary').click();
  assert.ok(blocks[0].open);
});

test('mixed details recurse through the same tables, quotes, lists, headings, links and code fences', async t => {
  const { report } = await open(t);
  const body = report([
    ':::details **交付**', '### 检查', '> **结论**', '> [原文](https://example.org/test)',
    '- 一', '- 二', '3. `jarvis_work_submit`', '<details open><summary>明细</summary>',
    '模块 | 状态', '--- | ---:', 'A | 核对中', '```html',
    '<details><summary>literal</summary>', '</details>', ':::', '```',
    '`</details>` 仍在明细中', '</details>', '仍在交付中', ':::', '结束',
  ].join('\n'));
  const outer = body.firstElementChild, inner = outer.querySelector('details');
  assert.equal(outer.open, false);
  assert.equal(outer.querySelector('summary strong').textContent, '交付');
  assert.equal(outer.querySelector('h3').textContent, '检查');
  assert.equal(outer.querySelector('blockquote strong').textContent, '结论');
  assert.equal(outer.querySelector('blockquote a').href, 'https://example.org/test');
  assert.deepEqual(texts(outer.querySelectorAll('ul li')), ['一', '二']);
  assert.equal(outer.querySelector('ol').start, 3);
  assert.equal(outer.querySelector('ol code').textContent, 'jarvis_work_submit');
  assert.equal(inner.open, true);
  assert.equal(inner.querySelector('table .tone-progress').textContent, '核对中');
  assert.equal(inner.querySelector('pre code').textContent, '<details><summary>literal</summary>\n</details>\n:::');
  assert.equal(inner.querySelector('p').textContent, '</details> 仍在明细中');
  assert.equal(inner.nextElementSibling.textContent, '仍在交付中');
  assert.equal(outer.nextElementSibling.textContent, '结束');
});

test('unfinished evidence is visible in the DOM and fenced code remains literal at every level', async t => {
  const { report } = await open(t);
  for (const start of [':::details', '<details>', '<details><summary>标题</summary>', ':::DETAILS 标题']) {
    const body = report(start + '\n前文\n```html\n<details open>\n:::details 假标题\n:::\n</details>\n```\n尾行');
    assert.equal(body.querySelectorAll('details').length, 1);
    assert.equal(body.querySelector('summary').textContent, start.includes('标题') ? '标题' : '查看详细过程');
    assert.equal(body.querySelector('pre code').textContent, '<details open>\n:::details 假标题\n:::\n</details>');
    assert.deepEqual(texts(body.querySelectorAll('.chat-details-body p')), ['前文', '尾行']);
  }
  const code = '<details><summary>标题</summary></details>\n:::details 标题\nA | B\n--- | ---\n:::\n> 记录\n***';
  const body = report('```md\n' + code + '\n```');
  assert.equal(body.querySelector('pre code').textContent, code);
  assert.equal(body.querySelector('details, table, blockquote, hr'), null);
});

test('nested details and quotes have independent depth caps and preserve deeply nested text', async t => {
  const { report } = await open(t);
  for (const [start, end] of [['<details>', '</details>'], [':::details 测试', ':::']]) {
    const body = report((start + '\n').repeat(1000) + '>'.repeat(10000) + '深处正文\n' + (end + '\n').repeat(1000) + '外部');
    assert.equal(body.querySelectorAll('details').length, 2);
    assert.equal(body.querySelectorAll('blockquote').length, 4);
    assert.ok(body.querySelector('details details').textContent.includes('深处正文'));
    assert.equal(body.lastElementChild.textContent, '外部');
  }
});

test('quotes group consecutive lines, allow recursive blocks and distinguish rules from separators', async t => {
  const { report } = await open(t);
  const body = report([
    '> 结论', '> **正常**', '>', '> A | B', '> --- | ---', '> 1 | 2',
    '---', 'A | B', '--- | ---', '1 | 2', '  **** ', '正文', '-----', '> 另一条',
  ].join('\n'));
  assert.deepEqual(Array.from(body.children, node => node.tagName), ['BLOCKQUOTE', 'HR', 'DIV', 'HR', 'P', 'HR', 'BLOCKQUOTE']);
  assert.equal(body.querySelectorAll('hr.chat-hr').length, 3);
  assert.equal(body.querySelectorAll('blockquote.chat-quote').length, 2);
  assert.equal(body.querySelector('.chat-quote p').textContent, '结论\n正常');
  assert.equal(body.querySelector('.chat-quote strong').textContent, '正常');
  assert.equal(body.querySelectorAll('table').length, 2);
  assert.equal(body.querySelector('blockquote td').textContent, '1');
});

test('only fixed marker syntax creates elements, model HTML and dangerous Markdown URLs stay inert', async t => {
  const attack = '<details><summary><img src=x onerror=alert(1)></summary><script>alert(1)</script><a href="javascript:alert(1)">bad</a></details>';
  const text = [
    attack, '|<svg onload=alert(1)>|危险|', '|---|---|', '|<svg onload=alert(1)>|[运行](javascript:alert(1))|',
    '> <iframe srcdoc="x"></iframe>', ':::details [执行](data:text/html,bad)', '异常 [伪造](JaVaScRiPt:bad)', ':::',
    '[VB](vbscript:msgbox(1))', '<details open ontoggle="alert(1)">攻击</details>',
    '<details open onclick=alert(1)><summary>伪造</summary></details>',
    '<details><summary onmouseover=alert(1)>标题</summary>明细</details>',
  ].join('\n');
  const { bubble, report } = await open(t, text);
  for (const body of [bubble(), report(text)]) {
    assert.equal(body.querySelector('img,svg,script,iframe,a,[onclick],[onerror],[onload],[onmouseover],[ontoggle]'), null);
    assert.equal(body.querySelectorAll('details').length, 3);
    assert.equal(body.querySelector('details').open, false);
    assert.equal(body.querySelector('summary').textContent, '<img src=x onerror=alert(1)>');
    assert.equal(body.querySelector('.chat-details-body').textContent, '<script>alert(1)</script><a href="javascript:alert(1)">bad</a>');
    assert.equal(body.querySelector('td').textContent, '<svg onload=alert(1)>');
    assert.match(body.textContent, /javascript:alert\(1\)/);
    assert.match(body.textContent, /<details open onclick=/);
    assert.match(body.textContent, /vbscript:msgbox/);
    assert.match(body.textContent, /<details open ontoggle="alert\(1\)">/);
    assert.match(body.textContent, /<summary onmouseover=/);
  }
  assert.doesNotMatch(source, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\bdocument\s*\.\s*write(?:ln)?\s*\(/i);
  const renderer = source.slice(source.indexOf('  function inline('), source.indexOf('  function taskReportArtifactUrl('));
  assert.ok(renderer.includes('function renderReply('));
  assert.doesNotMatch(renderer, /\.setAttribute(?:NS)?\s*\(/i, 'no model-derived attribute names in the renderer');
  assert.doesNotMatch(source, /setAttribute(?:NS)?\s*\(\s*(?:[^,]+,\s*)?['"`]on|\.\s*on\w+\s*=(?!=)|\[\s*['"`]on\w*['"`]\s*\]\s*=/i);
});

test('report links in nested blocks, status details and headers retain exact artifact ownership checks', async t => {
  const { w, report } = await open(t);
  const fake = [
    artifact.replace('/root/', '/other/'), artifact.replace('/tk1/', '/tk2/'),
    origin + artifact.replace('/tk1/', '/wrong/'), artifact + '?download=0',
    artifact.replace('report.md', '%2e%2e/file'), artifact.replace('report.md', 'bad%2Ffile'),
    '/jarvis/api/system/root/settings',
  ];
  const bad = fake.map(url => '[拒绝](' + url + ')').join(' ');
  const text = [
    '<details><summary>[摘要](' + artifact + ') ' + bad + '</summary>',
    '> [引用](' + artifact + ') ' + bad, '文件 | ' + bad, '--- | ---',
    '已完成 · [下载](' + artifact + '?download=1) | **[打开](' + artifact + ')** ' + bad, '</details>',
  ].join('\n');
  const body = report(text);
  const links = body.querySelectorAll('a');
  assert.deepEqual(texts(links), ['摘要', '引用', '下载', '打开']);
  assert.deepEqual(Array.from(links, node => node.href), [artifact, artifact, artifact + '?download=1', artifact].map(url => origin + url));
  assert.equal(report(text, { ...context, workerId: 'worker-other' }).querySelector('a'), null);
  assert.equal(report(text, {}).querySelector('a'), null);
  const view = w.jarvis.taskReportView(text + '\n- 报告：[打开](' + artifact + ') · [下载](' + artifact + '?download=1)', context);
  assert.deepEqual(texts(view.files.querySelectorAll('a')), ['打开', '下载']);
  assert.doesNotMatch(view.body.textContent, /报告：/);
});

test('complete and streaming matter fences stay hidden in chat, copy, and report rendering', async t => {
  const text = '<details open>\n可见\n```jarvis-matter\n{"secret":"隐藏"}\n```\n</details>\n后文';
  const { w, d, bubble, report } = await open(t, text);
  const writes = [];
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async value => writes.push(value) } });
  const copy = d.querySelector('.copy-reply');
  assert.ok(copy.querySelector('svg rect'));
  copy.click();
  await until(() => copy.title === '已复制', 'clipboard update');
  assert.deepEqual(writes, ['<details open>\n可见\n</details>\n后文']);
  assert.equal(copy.querySelector('svg rect'), null);
  for (const body of [
    bubble(), report(text), report('可见\n```jarvis-ma'), report('可见\n```jarvis-matter\n{"secret":"隐藏"}'),
    report('> 可见\n> ```jarvis-matter\n> {"secret":"隐藏"}\n> ```'),
    report('<details><summary>可见</summary>```jarvis-matter\n{"secret":"隐藏"}\n```\n</details>'),
  ]) {
    assert.doesNotMatch(body.textContent, /jarvis-ma|secret|隐藏/);
    assert.match(body.textContent, /可见/);
  }
});

test('both hosts get the same static styles and table rules override existing bubble defaults', async t => {
  const { w, d, bubble } = await open(t, '项目 | 状态\n--- | ---\nA | 通过');
  const css = read('ui.css');
  for (const name of ['chat-table-wrap', 'chat-table', 'chat-status-pill', 'chat-details', 'chat-quote', 'chat-hr']) {
    assert.match(css, new RegExp('\\.' + name + '(?![\\w-])'));
  }
  assert.ok(d.querySelector('link[rel="stylesheet"][href="/ui.css"]'));
  assert.match(read('../server.mjs'), /'\/ui\.css':\s*\['ui\.css',\s*'text\/css'\]/);
  assert.match(read('../dsh/index.mjs'), /const files = new Set\(\[[^\]]*'ui\.css'/);
  assert.doesNotMatch(source, /chat-rich-styles|createElement\(\s*['"]style['"]\s*\)/i);
  assert.equal(d.querySelectorAll('style').length, 1, 'only the test harness loads ui.css');
  assert.ok(bubble().querySelector('.chat-table-wrap > table.chat-table'));
  const styles = selector => w.getComputedStyle(bubble().querySelector(selector));
  assert.equal(styles('.chat-table-wrap').overflowX, 'auto');
  assert.equal(styles('.chat-table-wrap').borderRadius, '10px');
  assert.equal(styles('table').fontSize, '13px');
  assert.equal(styles('table').marginTop, '0px');
  assert.equal(styles('.chat-status-pill').whiteSpace, 'nowrap');
});

async function copiedChat(t, source) {
  const { w, d, bubble } = await open(t, source);
  const writes = [];
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async text => writes.push(text) } });
  d.querySelector('.copy-reply').click();
  await until(() => writes.length === 1, 'copied Markdown');
  return { dom: bubble(), copy: writes[0], w };
}

test('Copy and chat remove hidden records across indentation, quotes, details and inline summaries', async t => {
  const raw = [
    '  **开头**', '```jarvis-matter', 'secret top', '```',
    '  ```jarvis-matter  ', '  secret indented', '  ```', '',
    '> 引用', '> ```jarvis-matter', '> secret quoted', '> ```', '> 完毕',
    ' > > ~~~~JARVIS-MATTER', ' > > secret nested', ' > > ~~~', ' > > ````', ' > > secret still hidden', ' > > ~~~~~',
    '<details>', '<summary>记录</summary>', '  ~~~jarvis-matter', 'secret details', '  ~~~', '正文', '</details>',
    '<details open><summary>**标题**</summary>```jarvis-matter', 'secret adjacent', '```', '正文二', '</details>',
    '> <details><summary>引用标题</summary> ```jarvis-matter', '> secret combo', '> ```', '> </details>',
    ':::details 复核', '````jarvis-matter', '```', 'secret after short closer', '````', ':::',
    '[原文](https://example.org)', '    ```jarvis-matter', 'secret unfinished',
  ];
  const { copy, dom } = await copiedChat(t, raw.join('\n'));
  assert.equal(copy, [
    '  **开头**', '', '> 引用', '> 完毕', '<details>', '<summary>记录</summary>', '正文', '</details>',
    '<details open><summary>**标题**</summary>', '正文二', '</details>',
    '> <details><summary>引用标题</summary>', '> </details>', ':::details 复核', ':::', '[原文](https://example.org)',
  ].join('\n'));
  assert.doesNotMatch(dom.textContent, /secret|jarvis-matter/i);
  assert.equal(dom.querySelector('pre'), null);
  assert.equal(dom.querySelectorAll('details').length, 4);
  assert.equal(dom.querySelector('a').textContent, '原文');
});

test('partial and unclosed quoted or summary-adjacent records never reach clipboard or DOM', async t => {
  for (const hidden of [
    '<details><summary>信息</summary>> ```jarvis-matter\n> secret',
    '> ```jarvis-ma', '> ```jarvis-matter\n> secret', '<details><summary>信息</summary>```jarvis-matter\nsecret',
    '<details>\n<summary>\n信息\n</summary>~~~jarvis-matter\nsecret',
  ]) {
    const { copy, dom } = await copiedChat(t, '可见\n' + hidden);
    for (const text of [copy, dom.textContent]) {
      assert.doesNotMatch(text, /jarvis-ma|secret/i);
      assert.match(text, /可见/);
    }
  }
});

test('outer long backticks and tilde fences keep examples, details and rules literal in chat and Copy', async t => {
  const example = [
    '<details open>', '<summary>示例</summary>', '```jarvis-matter', '{"example":true}', '```',
    '---', '***', ':::details 示例', ':::', '</details>', 'A | B', '--- | ---', '字面文本',
  ];
  const raw = ['<details><summary>代码</summary>', '````md', ...example, '~~~', '`````', '</details>',
    ':::details 第二段', '~~~html', ...example, '````', '~~~~', ':::', '结束'].join('\n');
  const { copy, dom } = await copiedChat(t, raw.replaceAll('\n', '\r\n'));
  assert.equal(copy, raw.replaceAll('\n', '\r\n'));
  assert.deepEqual(texts(dom.querySelectorAll('details pre code')), [example.join('\n') + '\n~~~', example.join('\n') + '\n````']);
  assert.equal(dom.querySelectorAll('details').length, 2);
  assert.equal(dom.querySelector('hr, table'), null);
  assert.equal(dom.querySelector('details:last-of-type').nextElementSibling.textContent, '结束');
});

test('table allocation limits count padded cells before any DOM is constructed, including nested totals', async t => {
  const { report, d } = await open(t);
  const create = d.createElement.bind(d);
  let cells = 0;
  d.createElement = (tag, ...args) => {
    if (tag === 'th' || tag === 'td') cells++;
    return create(tag, ...args);
  };
  const table = (width, rows) => [
    Array(width).fill('列').join(' | '), Array(width).fill('---').join(' | '),
    ...Array.from({ length: rows }, (_, i) => '| 行' + i + ' |'),
  ].join('\n');
  for (const raw of [table(32, 40), table(21, 0), table(20, 30), table(2, 300)]) {
    const body = report(raw);
    assert.equal(cells, 0);
    assert.equal(body.querySelector('table'), null);
    assert.equal(body.textContent, raw);
  }
  const full = table(20, 29);
  const body = report([full, '<details>', full, '</details>', full.split('\n').map(line => '> ' + line).join('\n'),
    '', ':::details 预算已用完', 'A | B', '--- | ---', '| 末尾 |', ':::'].join('\n'));
  assert.equal(cells, 1800);
  assert.equal(body.querySelectorAll('table').length, 3);
  assert.equal(body.querySelector('details:last-child .chat-details-body').textContent, 'A | B\n--- | ---\n| 末尾 |');
  assert.ok(report('A | B\n--- | ---').querySelector('table'), 'each reply has an independent budget');
});

test('every block boundary ends a table immediately even when the next line contains a pipe', async t => {
  const { report } = await open(t);
  for (const [tail, selector, expected] of [
    ['- list | item', 'ul li', 'list | item'], ['* list | item', 'ul li', 'list | item'],
    ['1. first | item', 'ol li', 'first | item'], ['# heading | text', 'h3', 'heading | text'],
    ['> quote | text', 'blockquote', 'quote | text'], ['---', 'hr', ''], ['***', 'hr', ''],
    ['```html | code\nraw\n```', 'pre', 'raw'], ['~~~html | code\nraw\n~~~', 'pre', 'raw'],
    ['<details><summary>x | y</summary>body</details>', 'summary', 'x | y'],
    [':::details x | y\nbody\n:::', 'summary', 'x | y'],
  ]) {
    const body = report('A | B\n--- | ---\n1 | 2\n' + tail);
    assert.equal(body.querySelectorAll('tbody tr').length, 1, tail);
    assert.equal(body.querySelector(selector).textContent, expected, tail);
  }
});

test('equal backtick runs shield pipes and status keywords and keep unmatched runs literal', async t => {
  const { report } = await open(t);
  const body = report([
    'A | B', '--- | ---', '``a ` | 失败 | c`` | end', '| `` x ``` | y `` | **粗体** |',
    'a `` unmatched | end', '', '这里有 `` code ` | **literal** `` 和 **``a ` b``**',
  ].join('\n'));
  assert.deepEqual(texts(body.querySelectorAll('td')), ['a ` | 失败 | c', 'end', 'x ``` | y', '粗体', 'a `` unmatched', 'end']);
  assert.deepEqual(texts(body.querySelectorAll('code')), ['a ` | 失败 | c', 'x ``` | y', 'code ` | **literal**', 'a ` b']);
  assert.equal(body.querySelector('.chat-status-pill'), null);
  assert.equal(body.querySelector('strong code').textContent, 'a ` b');
});

test('multiline summary and inline overflow nesting keep text and ownership of every closing marker', async t => {
  const { report } = await open(t);
  const body = report([
    '<details open>', '<summary>', '   **多行标题**   ', '</summary>前文',
    '<details><summary>内层</summary><details><summary>超限</summary>深处</details>内层尾</details>外层尾</details>之后',
  ].join('\n'));
  assert.equal(body.querySelectorAll('details').length, 2);
  assert.equal(body.querySelector('summary strong').textContent, '多行标题');
  assert.equal(body.querySelector('details details').textContent, '内层超限深处内层尾');
  assert.equal(body.querySelector('details').textContent, '多行标题前文内层超限深处内层尾外层尾');
  assert.equal(body.lastElementChild.textContent, '之后');
  assert.doesNotMatch(body.textContent, /<\/?(?:summary|details)>/i);
  const deep = report('<details>'.repeat(2000) + '深处' + '</details>'.repeat(2000) + '结尾');
  assert.equal(deep.querySelectorAll('details').length, 2);
  assert.equal(deep.lastElementChild.textContent, '结尾');
  assert.doesNotMatch(deep.textContent, /<\/?details>/);
});

test('streaming keeps duplicate-summary state, keyboard focus and table scroll through completion', async t => {
  const { bubble, d, delta, finish } = await streamingChat(t);
  delta('<details open><summary>证据</summary>A</details>\n<details><summary>证据</summary>\nA | B\n--- | ---\n1 | 2');
  await until(() => bubble()?.querySelector('td'), 'interactive table');
  const [first, second] = bubble().querySelectorAll('details');
  first.open = false;
  second.open = true;
  const summary = second.querySelector('summary');
  summary.focus();
  second.querySelector('.chat-table-wrap').scrollLeft = 79;
  delta('\n```jarvis-matter\n{"private":true}');
  await delay(20);
  assert.equal(bubble().querySelectorAll('summary')[1], summary, 'hidden delta preserves original nodes');
  const check = () => {
    const [a, b] = bubble().querySelectorAll('details');
    assert.equal(a.open, false);
    assert.equal(b.open, true);
    assert.equal(d.activeElement, b.querySelector('summary'));
    assert.equal(b.querySelector('.chat-table-wrap').scrollLeft, 79);
  };
  check();
  delta('\n```\n3 | 4\n</details>\n增量');
  await until(() => bubble()?.textContent.includes('增量'), 'updated reply');
  assert.equal(bubble().querySelectorAll('tbody tr').length, 2);
  check();
  await finish();
  check();
});

test('prose and inline examples cannot hide a real matter opener from chat, Copy or report filtering', async t => {
  const examples = ['Example `<details>~~~`', 'Example <details>~~~', 'Example `:::details ~~~`'];
  for (const example of examples) {
    const raw = [example, '```jarvis-matter', 'secret',
      '- 隐藏成果：[打开](' + artifact + ') · [下载](' + artifact + '?download=1)', '```', '可见'].join('\n');
    const { dom, copy, w } = await copiedChat(t, raw);
    assert.equal(copy, example + '\n可见');
    const report = w.jarvis.taskReportView(raw, context);
    assert.equal(report.files, null);
    for (const root of [dom, report.body]) {
      assert.equal(root.querySelector('details, pre, a'), null);
      assert.doesNotMatch(root.textContent, /secret|jarvis-matter|隐藏成果/);
      assert.match(root.textContent, /可见/);
    }
    if (example.includes('`')) assert.equal(dom.querySelector('code').textContent, example.split('`')[1]);
  }
});

test('NBSP quotes, indentation and inline summaries cannot promote hidden artifacts into report files', async t => {
  const hidden = '- 隐藏成果：[打开](' + artifact + ') · [下载](' + artifact + '?download=1)';
  const raw = [
    '>\u00a0可见引用', '>\u00a0```jarvis-matter', '>\u00a0secret', hidden, '>\u00a0```',
    '>\u00a0>\t~~~jarvis-matter', hidden, '>\u00a0>\t~~~',
    '  ```jarvis-matter', hidden, '  ```',
    '<details><summary>保留</summary>```jarvis-matter', hidden, '```', '正文', '</details>',
    '<details>', '<summary>', '保留二', '</summary>~~~jarvis-matter', hidden, '~~~', '</details>',
    '结尾',
  ].join('\n');
  const { dom, copy, w } = await copiedChat(t, raw);
  assert.equal(copy, [
    '>\u00a0可见引用', '<details><summary>保留</summary>', '正文', '</details>',
    '<details>', '<summary>', '保留二', '</summary>', '</details>', '结尾',
  ].join('\n'));
  const view = w.jarvis.taskReportView(raw, context);
  assert.equal(view.files, null);
  for (const root of [dom, view.body]) {
    assert.doesNotMatch(root.textContent, /secret|jarvis-matter|隐藏成果/);
    assert.equal(root.querySelector('a, pre'), null);
    assert.equal(root.querySelector('blockquote').textContent, '可见引用');
    assert.equal(root.querySelectorAll('details').length, 2);
  }
  const publicRow = hidden.replace('隐藏成果', '公开成果');
  const visible = w.jarvis.taskReportView(raw + '\n' + publicRow, context);
  assert.deepEqual(texts(visible.files.querySelectorAll('.chat-task-file-title')), ['公开成果']);
  const unfinished = w.jarvis.taskReportView('<details><summary>T</summary>```jarvis-matter\n' + hidden, context);
  assert.equal(unfinished.files, null);
});

test('backticks in fence info keep leading triple-backtick code in its table and leave later files visible', async t => {
  const raw = 'A | B\n--- | ---\n```x | y``` | end\nz | w';
  const { w, dom, copy } = await copiedChat(t, raw);
  assert.equal(copy, raw);
  const view = w.jarvis.taskReportView(raw + '\n- 报告：[打开](' + artifact + ') · [下载](' + artifact + '?download=1)', context);
  assert.equal(view.files.querySelector('.chat-task-file-title').textContent, '报告');
  for (const root of [dom, view.body]) {
    assert.deepEqual(texts(root.querySelectorAll('td')), ['x | y', 'end', 'z', 'w']);
    assert.equal(root.querySelector('td code').textContent, 'x | y');
    assert.equal(root.querySelector('pre'), null);
  }
});

test('summary and inline quoted body ignore closing tags in code and keep the real tail outside', async t => {
  const { report } = await open(t);
  const body = report('<details open><summary>keep `</summary>` literal</summary>> quote ```x``` ``a ` </details>``</details>tail');
  const details = body.querySelector('details');
  assert.equal(details.open, true);
  assert.equal(details.querySelector('summary').textContent, 'keep </summary> literal');
  assert.equal(details.querySelector('summary code').textContent, '</summary>');
  assert.equal(details.querySelector('blockquote').textContent, 'quote x a ` </details>');
  assert.equal(details.nextElementSibling.textContent, 'tail');
  const simple = report('<details open><summary>T</summary>> quote</details>tail');
  assert.equal(simple.querySelector('blockquote').textContent, 'quote');
  assert.equal(simple.lastElementChild.textContent, 'tail');
  const prose = report('<details><summary>T</summary>Example `<details>~~~`\n</details>after');
  assert.equal(prose.querySelectorAll('details').length, 1);
  assert.equal(prose.querySelector('.chat-details-body').textContent, 'Example <details>~~~');
  assert.equal(prose.lastElementChild.textContent, 'after');
  const nested = report('<details><summary>T</summary>Example <details>~~~\nsource\n~~~\n</details></details>after');
  assert.equal(nested.querySelector('details details pre code').textContent, 'source');
  assert.equal(nested.lastElementChild.textContent, 'after');
});

test('growing and shrinking streamed summaries retain the matching open state and focus through done', async t => {
  const { d, bubble, delta, replace, finish } = await streamingChat(t);
  const prefix = '<details><summary>Other</summary>正文</details>\n<details><summary>';
  delta(prefix + 'Part');
  await until(() => bubble()?.querySelectorAll('summary').length === 2, 'partial summary');
  const last = () => bubble().querySelectorAll('details')[1];
  last().open = true; last().querySelector('summary').focus();
  const check = () => {
    assert.equal(last().open, true);
    assert.equal(d.activeElement, last().querySelector('summary'));
    assert.equal(bubble().querySelector('details').open, false);
  };
  delta(' two');
  await until(() => last().querySelector('summary').textContent === 'Part two', 'growing title');
  check();
  replace(prefix + 'Part t');
  await until(() => last().querySelector('summary').textContent === 'Part t', 'shrinking title');
  check();
  delta('wo</summary>证据</details>');
  await until(() => last().querySelector('.chat-details-body').textContent === '证据', 'completed details');
  check();
  await finish();
  check();
});

test('inserting a streamed table restores scroll by normalized headers and occurrence, including duplicates', async t => {
  const { bubble, delta, replace, finish } = await streamingChat(t);
  const tables = labels => labels.map(label => label + ' | 状态\n--- | ---\n行 | 通过').join('\n\n');
  const wraps = () => [...bubble().querySelectorAll('.chat-table-wrap')];
  delta(tables(['A', 'C', 'A']));
  await until(() => bubble() && wraps().length === 3, 'initial tables');
  wraps().forEach((wrap, i) => { wrap.scrollLeft = [20, 50, 85][i]; });
  replace(tables(['NEW', '**A**', 'C', 'A']));
  await until(() => wraps().length === 4, 'inserted table');
  assert.deepEqual(wraps().map(wrap => wrap.scrollLeft), [0, 20, 50, 85]);
  await finish();
  assert.deepEqual(wraps().map(wrap => wrap.scrollLeft), [0, 20, 50, 85]);
});

test('append-only deltas keep leading nodes connected and never allocate their replacements', async t => {
  const { bubble, d, delta, finish } = await streamingChat(t);
  delta('A | B\n--- | ---\n1 | 2\n<details><summary>证据</summary>明细</details>');
  await until(() => bubble()?.querySelector('summary'), 'stable leading blocks');
  const table = bubble().querySelector('.chat-table-wrap'), details = bubble().querySelector('details');
  const summary = details.querySelector('summary');
  table.scrollLeft = 71; details.open = true; summary.focus();
  const create = d.createElement.bind(d), allocations = [];
  d.createElement = (tag, ...args) => {
    if (['table', 'td', 'th', 'details', 'summary'].includes(tag)) allocations.push(tag);
    return create(tag, ...args);
  };
  const check = () => {
    assert.equal(bubble().querySelector('.chat-table-wrap'), table);
    assert.equal(bubble().querySelector('details'), details);
    assert.equal(d.activeElement, summary);
    assert.equal(details.open, true);
    assert.equal(table.scrollLeft, 71);
    assert.deepEqual(allocations, []);
  };
  delta('\n后续');
  await until(() => bubble().textContent.endsWith('后续'), 'new paragraph');
  check();
  delta('内容');
  await until(() => bubble().textContent.endsWith('后续内容'), 'changed last paragraph');
  check();
  await finish();
  check();
});

const hiddenUrl = '/jarvis/api/system/root/artifacts/tk1/secret.md';
const privateLines = [
  '{"flag":"SENTINEL"}',
  '[leak](' + hiddenUrl + ')',
  '- SENTINEL：[打开](' + hiddenUrl + ') · [下载](' + hiddenUrl + '?download=1)',
  '- SENTINEL：[打开](' + artifact + ') · [下载](' + artifact + '?download=1)',
];
const invalidDetails = '<details open onclick="bad">text';
const pairedInvalid = invalidDetails + '</details>';
const forbidden = /SENTINEL|secret\.md|jarvis-matter|leak/;
function assertFiltered(w, dom, source) {
  const view = w.jarvis.taskReportView(source, context);
  assert.equal(view.files, null);
  assert.doesNotMatch(view.preview, forbidden);
  for (const root of [dom, view.body]) {
    assert.doesNotMatch(root.textContent, forbidden);
    assert.equal(root.querySelector('a, pre, [onclick]'), null);
    if (source.includes(invalidDetails)) {
      const literal = source.includes(pairedInvalid) ? pairedInvalid : invalidDetails;
      assert.ok(root.querySelector('.chat-details-body').textContent.includes(literal));
      assert.equal(root.querySelectorAll('details').length, source.includes('<summary>Sub</summary>') ? 2 : 1);
    }
  }
}

for (const [name, prefix, suffix, marker, fence = '```', space = ''] of [
  ['a space after backticks', 'before</details>', '', 'before', '```', ' '],
  ['a tab after backticks', 'before</details>', '', 'before', '```', '\t'],
  ['a nonbreaking space after backticks', 'before</details>', '', 'before', '```', '\u00a0'],
  ['a space after tildes', 'before</details>', '', 'before', '~~~', ' '],
  ['an unmatched table run before a paragraph', 'A|B\n---|---\nx|```word\nbefore</details>', '', 'word'],
  ['an unmatched table run before a details close', '<details>\nA|B\n---|---\nx|```word\n</details>', '', 'word'],
  ['unmatched runs in adjacent table rows', 'A|B\n---|---\nx|```word\ny|before</details>', '', 'word'],
  ['a quoted table before a paragraph', '> A|B\n> ---|---\n> x|```word\n> before</details>', '', 'word'],
  ['multiline single-backtick code', '<details>`sample\n<details onclick="x">`</details>', '', 'sample'],
  ['multiline double-backtick code inside invalid markup', '<details>' + invalidDetails + '``sample\n</details>``</details></details>', '', 'sample'],
  ['a multiline rejected opener', '<details>before<details\n onclick="x">text</details></details>', '', 'before'],
  ['an unmatched trailing close', 'before</details>', '', 'before'],
  ['an inert trailing close', '<details>before' + pairedInvalid, '\n</details>', 'before'],
  ['a paired invalid opener before the outer close', '<details>before' + pairedInvalid + '</details>', '', 'before'],
  ['a valid child after paired invalid markup', '<details>before' + pairedInvalid + '<details><summary>Sub</summary>', '\n</details></details>', 'before'],
  ['an unpaired invalid opener', '<details>before' + invalidDetails + '\n', '\n</details>', 'before'],
  ['consecutive inline details', '<details><summary>A</summary>first</details><details open><summary>B</summary>', '\n</details>', 'first'],
  ['a fence after nested inline closes', '<details>before<details>inner</details></details>', '', 'before'],
  ['a fence in a mid-line nested body', '<details><summary>Outer</summary>before<details open><summary>Inner</summary>', '\n</details></details>', 'before'],
  ['a fence after quoted nested inline closes', '> <details>before<details>inner</details></details>', '', 'before'],
  ['a fence directly after a matched close', '<details>body</details>', '', 'body'],
  ['an unmatched close before tildes', '</details>~~~\n', '', '</details>~~~'],
]) test('private records stay out of streaming, Copy and task files with ' + name, async t => {
  const unfinished = prefix + fence + space + 'jarvis-matter\n' + privateLines.join('\n');
  const visible = prefix.replace(/\n$/, '');
  const completed = unfinished + '\n' + fence + suffix + '\nafter';
  const { delta, finish, bubble, w, d } = await streamingChat(t);
  delta(unfinished);
  await until(() => bubble()?.textContent.includes(marker), 'unfinished private record');
  assertFiltered(w, bubble(), unfinished);
  const partial = await copiedChat(t, unfinished);
  assert.equal(partial.copy, visible);
  assertFiltered(partial.w, partial.dom, unfinished);
  delta(completed.slice(unfinished.length));
  await until(() => bubble()?.textContent.endsWith('after'), 'visible text following the private record');
  assertFiltered(w, bubble(), completed);
  await finish();
  assertFiltered(w, bubble(), completed);
  const writes = [];
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async value => writes.push(value) } });
  d.querySelector('.copy-reply').click();
  await until(() => writes.length, 'filtered completed clipboard');
  assert.deepEqual(writes, [visible + suffix + '\nafter']);
});

test('multiline code and rejected tags leave the outer closing tag available for the actual body', async t => {
  const { report } = await open(t);
  for (const [source, code] of [
    ['`sample\n<details onclick="x">`', 'sample <details onclick="x">'],
    [invalidDetails + '``sample\n</details>``</details>', 'sample </details>'],
    ['``sample `\n<details\n onclick="x">``', 'sample ` <details  onclick="x">'],
    ['`sample\n<details open>nested</details>`', 'sample <details open>nested</details>'],
    ['`sample\n</details>`', 'sample </details>'],
    ['before<details\n onclick="x">text</details>', null],
  ]) {
    const body = report('<details>' + source + '</details>after');
    assert.equal(body.querySelectorAll('details').length, 1, source);
    assert.equal(body.querySelector('[onclick]'), null);
    const inner = body.querySelector('.chat-details-body');
    if (code) assert.equal(inner.querySelector('code')?.textContent, code, source);
    else assert.equal(inner.textContent, source);
    assert.equal(body.querySelector('details').nextElementSibling?.textContent, 'after', source);
  }
});

test('multiline spans respect quote prefixes, exact run lengths and paragraph boundaries', async t => {
  const { report } = await open(t);
  const quoted = report('> <details>``sample\n> ` <details onclick="x">\n> </details>``</details>after');
  assert.equal(quoted.querySelector('details code').textContent, 'sample ` <details onclick="x"> </details>');
  assert.equal(quoted.querySelector('details').nextElementSibling.textContent, 'after');
  for (const boundary of ['', '---', '### Heading', '- item', '> quote', '~~~txt\ncode\n~~~']) {
    const body = report('<details>`unmatched\n' + boundary + '\n</details>after`');
    assert.equal(body.querySelector('details').nextElementSibling?.textContent, 'after`', boundary);
  }
  const title = report('<details><summary>`sample\n</details>`</summary>body</details>after');
  assert.equal(title.querySelector('summary code').textContent, 'sample </details>');
  assert.equal(title.querySelector('.chat-details-body').textContent, 'body');
});

test('trailing matter detection protects tilde and partial records and preserves inline and fenced literals', async t => {
  for (const suffix of ['~~~jarvis-matter\n' + privateLines.join('\n') + '\n~~~', '```jarvis-ma', '~~~jarvis-matt']) {
    const raw = '>\u00a0before</details>' + suffix;
    const { dom, w, copy } = await copiedChat(t, raw);
    assert.equal(copy, '>\u00a0before</details>');
    assertFiltered(w, dom, raw);
  }
  const prefix = '>\u00a0before`</details>~~~text`</details></details>';
  const partial = await copiedChat(t, prefix + '```\tjarvis-ma');
  assert.equal(partial.copy, prefix);
  assert.equal(partial.dom.querySelector('code').textContent, '</details>~~~text');
  const literal = ['`sample', '</details>```jarvis-matter', 'end`', '', '~~~md', '</details>```jarvis-matter', 'example', '```', '~~~',
    '', 'before</details>~~~ordinary', 'unchanged'].join('\r\n');
  const { copy, dom } = await copiedChat(t, literal);
  assert.equal(copy, literal);
  assert.equal(dom.querySelector('p code').textContent, 'sample </details>```jarvis-matter end');
  assert.equal(dom.querySelector('pre code').textContent, '</details>```jarvis-matter\nexample\n```');
});

test('invalid details tags balance locally in summaries, quotes and nested bodies without becoming elements', async t => {
  const first = '> <details><summary>Title ' + pairedInvalid + '</summary>before' +
    '<details data-x="1">outer<details open><summary>Child</summary>' + pairedInvalid +
    '</details></details>`<details onclick="literal">`</details>';
  const raw = first + '```jarvis-matter\n' + privateLines.join('\n') + '\n> ```\nafter';
  const { dom, w, copy } = await copiedChat(t, raw);
  assert.equal(copy, first + '\nafter');
  const view = w.jarvis.taskReportView(raw, context);
  assert.equal(view.files, null);
  for (const root of [dom, view.body]) {
    assert.doesNotMatch(root.textContent, forbidden);
    assert.equal(root.querySelector('a, pre, [onclick], [data-x]'), null);
    assert.equal(root.querySelectorAll('blockquote details').length, 2);
    assert.equal(root.querySelector('summary').textContent, 'Title ' + pairedInvalid);
    assert.equal(root.querySelector('details details .chat-details-body').textContent, pairedInvalid);
    assert.equal(root.querySelector('code').textContent, '<details onclick="literal">');
    assert.equal(root.querySelector('blockquote').nextElementSibling.textContent, 'after');
  }
  const plain = w.jarvis.taskReportView(pairedInvalid, context).body;
  assert.equal(plain.textContent, pairedInvalid);
  assert.equal(plain.querySelector('details, [onclick]'), null);
});

test('nested quoted details and inline tails retain wrapper formatting and original mixed line endings', async t => {
  const first = '  :::details 外层\r\n>\u00a0<details>first</details><details open><summary>**证据**</summary>';
  const last = '\r\n>\u00a0</details>\n:::\rafter';
  const raw = first + '  ~~~jarvis-matter\r\n' + privateLines.join('\n') + '\n>\u00a0~~~' + last;
  const { dom, w, copy } = await copiedChat(t, raw);
  assert.equal(copy, first + last);
  assertFiltered(w, dom, raw);
  assert.equal(dom.querySelectorAll('blockquote details').length, 2);
  assert.equal(dom.querySelector('summary strong').textContent, '证据');
  assert.ok(dom.textContent.endsWith('after'));
});

for (const [label, initial, updated] of [
  ['second duplicate', 'Part', 'Part two'],
  ['empty', '', 'Part'],
  ['partially bold', '**Part', '**Part two**'],
]) test('streamed ' + label + ' title keeps its own details, summary, open state and focus', async t => {
  const { bubble, d, delta, replace, finish } = await streamingChat(t);
  const before = '<details><summary>Part</summary>first</details>\n<details><summary>';
  delta(before + initial + (initial === '' ? '</summary>' : ''));
  await until(() => bubble()?.querySelectorAll('summary').length === 2, 'two summaries');
  const [first, second] = bubble().querySelectorAll('details');
  const summary = second.firstElementChild;
  second.open = true; summary.focus();
  const check = () => {
    const nodes = bubble().querySelectorAll('details');
    assert.equal(nodes[0], first);
    assert.equal(nodes[1], second);
    assert.equal(second.firstElementChild, summary);
    assert.equal(d.activeElement, summary);
    assert.equal(second.open, true);
    assert.equal(first.open, false);
    if (updated.startsWith('**')) assert.equal(summary.querySelector('strong').textContent, 'Part two');
  };
  if (initial === '') replace(before + updated + '</summary>');
  else delta(updated.slice(initial.length) + '</summary>');
  await until(() => summary.textContent === updated.replaceAll('**', ''), 'in-place title change');
  check();
  delta('body</details>');
  await until(() => second.textContent.endsWith('body'), 'in-place body change');
  check();
  await finish();
  check();
});

for (const wrapper of ['details', 'blockquote']) test('expanding ' + wrapper + ' reconciles nested blocks in place', async t => {
  const { bubble, d, delta, finish } = await streamingChat(t);
  const quoted = wrapper === 'blockquote';
  const lines = ['A | B', '--- | ---', 'a | b', '<details><summary>nested</summary>inner</details>', 'tail'];
  const start = quoted ? lines.map(line => '> ' + line).join('\n') : '<details open><summary>outer</summary>\n' + lines.join('\n');
  delta(start);
  await until(() => bubble()?.textContent.endsWith('tail'), 'initial nested blocks');
  const outer = bubble().querySelector(wrapper);
  const wrap = outer.querySelector('.chat-table-wrap'), table = wrap.querySelector('table');
  const nested = outer.querySelector('details'), summary = nested.firstElementChild;
  wrap.scrollLeft = 65; nested.open = true; summary.focus();
  const check = () => {
    assert.equal(bubble().querySelector(wrapper), outer);
    assert.equal(outer.querySelector('.chat-table-wrap'), wrap);
    assert.equal(outer.querySelector('table'), table);
    assert.equal(outer.querySelector('details'), nested);
    assert.equal(nested.firstElementChild, summary);
    assert.equal(d.activeElement, summary);
    assert.equal(nested.open, true);
    assert.equal(wrap.scrollLeft, 65);
  };
  delta(' grows');
  await until(() => bubble().textContent.endsWith('tail grows'), 'nested paragraph extension');
  check();
  delta(quoted ? '\n> \n> new block' : '\n\nnew block\n</details>');
  await until(() => bubble().textContent.endsWith('new block'), 'new nested paragraph');
  check();
  await finish();
  check();
});

test('a new nested table does not inherit scroll from the old first table', async t => {
  const { bubble, delta, replace, finish } = await streamingChat(t);
  const section = labels => '<details open><summary>tables</summary>\n' +
    labels.map(label => label + ' | 状态\n--- | ---\n行 | 通过').join('\n\n') + '\n</details>';
  const wraps = () => [...bubble().querySelectorAll('.chat-table-wrap')];
  delta(section(['A', 'C']));
  await until(() => bubble() && wraps().length === 2, 'two nested tables');
  wraps()[0].scrollLeft = 20; wraps()[1].scrollLeft = 50;
  replace(section(['NEW', 'A', 'C']));
  await until(() => wraps().length === 3, 'three nested tables');
  assert.deepEqual(wraps().map(wrap => wrap.scrollLeft), [0, 20, 50]);
  await finish();
  assert.deepEqual(wraps().map(wrap => wrap.scrollLeft), [0, 20, 50]);
});

test('reconciled nested tables consume their original share of the reply budget', async t => {
  const { bubble, delta, replace, finish } = await streamingChat(t);
  const table = [
    Array(20).fill('列').join('|'), Array(20).fill('---').join('|'),
    ...Array(29).fill('| 数据 |'),
  ].join('\n');
  const start = '<details open>\n' + [table, table, table].join('\n\n');
  delta(start);
  await until(() => bubble()?.querySelectorAll('table').length === 3, 'full table budget');
  const leading = bubble().querySelector('table');
  const last = '\n\nA | B\n--- | ---\n末尾 | 共享预算';
  delta(last);
  await until(() => bubble().textContent.includes('共享预算'), 'over-budget fallback');
  assert.equal(bubble().querySelector('table'), leading);
  assert.equal(bubble().querySelectorAll('th,td').length, 1800);
  assert.equal(bubble().querySelector('.chat-details-body > p').textContent, last.trim());
  replace('<details open>\n' + table + last);
  await until(() => bubble().querySelectorAll('table').length === 2, 'released table budget');
  assert.equal(bubble().querySelector('table'), leading);
  assert.equal(bubble().querySelectorAll('th,td').length, 604);
  await finish();
});

test('mid-line details are structural only in an HTML body, outside code and with allowed syntax', async t => {
  const { report } = await open(t);
  for (const prefix of ['', '> ']) {
    const body = report(prefix + '<details><summary>Outer</summary>before<details open><summary>Inner</summary>inner</details>outer tail</details>after');
    const outer = body.querySelector('details'), nested = outer.querySelector('details');
    assert.ok(nested);
    assert.equal(nested.open, true);
    assert.equal(nested.previousElementSibling.textContent, 'before');
    assert.equal(nested.querySelector('summary').textContent, 'Inner');
    assert.equal(nested.querySelector('.chat-details-body').textContent, 'inner');
    assert.equal(nested.nextElementSibling.textContent, 'outer tail');
    assert.equal(outer.nextElementSibling.textContent, 'after');
  }
  const prose = report('Example <details> text\nExample <details open> text');
  assert.equal(prose.querySelector('details'), null);
  assert.match(prose.textContent, /Example <details> text/);
  const prefix = '<details>before``<details open> ` </details>``<details open onclick="alert(1)">text<details>real</details></details>';
  const inert = report(prefix + '</details>after');
  assert.equal(inert.querySelectorAll('details').length, 2);
  assert.equal(inert.querySelector('[onclick]'), null);
  assert.equal(inert.querySelector('code').textContent, '<details open> ` </details>');
  assert.match(inert.querySelector('p').textContent, /<details open onclick="alert\(1\)">text/);
  assert.equal(inert.querySelector('details details .chat-details-body').textContent, 'real');
  assert.equal(inert.querySelector('details details').nextElementSibling.textContent, '</details>');
  assert.equal(inert.lastElementChild.textContent, 'after');
  const unfinished = report(prefix + 'after');
  assert.equal(unfinished.querySelector('details details').nextElementSibling.textContent, '</details>after');
  assert.equal(unfinished.querySelector('details').nextElementSibling, null);
});

const evidence = (title, body, open = false) =>
  '<details' + (open ? ' open' : '') + '><summary>' + title + '</summary>' + body + '</details>';

test('inserted and reordered details keep the original siblings, open state and focus through completion', async t => {
  const { bubble, d, delta, replace, finish } = await streamingChat(t);
  const a = evidence('A', 'a'), c = evidence('C', 'c'), added = evidence('NEW', 'new');
  const siblings = () => [...bubble().querySelectorAll('details')];
  delta(a + '\n' + c);
  await until(() => bubble() && siblings().length === 2, 'A and C');
  const [first, last] = siblings(), summary = last.firstElementChild;
  last.open = true; summary.focus();
  replace([added, a, c].join('\n'));
  await until(() => siblings().length === 3, 'NEW before A and C');
  const inserted = siblings()[0];
  const check = expected => {
    const current = siblings();
    assert.deepEqual(current.map(node => node.open), expected.map(node => node === last));
    assert.ok(current.every((node, i) => node === expected[i]), 'each sibling keeps its original element');
    assert.equal(last.firstElementChild, summary);
    assert.equal(d.activeElement, summary);
  };
  check([inserted, first, last]);
  replace([evidence('**C**', 'changed'), added, a].join('\n'));
  await until(() => siblings()[0].textContent === 'Cchanged', 'reordered C with changed body');
  check([last, inserted, first]);
  await finish();
  check([last, inserted, first]);
});

test('unrelated replacement details initialize from their own open marker', async t => {
  const { bubble, delta, replace, finish } = await streamingChat(t);
  delta(evidence('Old', 'old'));
  await until(() => bubble()?.querySelector('details'), 'old details');
  const old = bubble().querySelector('details');
  assert.equal(old.open, false);
  replace(evidence('New', 'new', true));
  await until(() => bubble().textContent === 'Newnew', 'new details');
  const current = bubble().querySelector('details');
  assert.equal(current.open, true);
  assert.notEqual(current, old);
  await finish();
  assert.equal(bubble().querySelector('details'), current);
  assert.equal(current.open, true);
});

test('exact duplicate blocks are reserved before matching edited titles or growing summaries', async t => {
  const { bubble, d, delta, replace, finish } = await streamingChat(t);
  const stable = evidence('Part', 'stable');
  delta(stable + evidence('Part', 'other'));
  await until(() => bubble()?.querySelectorAll('details').length === 2, 'duplicate siblings');
  const [first, second] = bubble().querySelectorAll('details');
  first.open = true; first.firstElementChild.focus();
  replace(evidence('Part', 'edited') + stable);
  await until(() => bubble().textContent.includes('edited'), 'reordered duplicate');
  const check = () => {
    const [left, right] = bubble().querySelectorAll('details');
    assert.ok(left === second && right === first);
    assert.equal(left.open, false);
    assert.equal(right.open, true);
    assert.equal(d.activeElement, first.firstElementChild);
  };
  check();
  await finish();
  check();
});

test('overflow hints follow the same keyboard-accessible table through streaming and completion', async t => {
  const { w, d, bubble, delta, finish } = await streamingChat(t);
  delta('项目 | 状态\n--- | ---\n甲 | 完成\n\n后文');
  await until(() => bubble()?.querySelector('table'), 'wide table');
  const wrap = bubble().querySelector('.chat-table-wrap');
  let width = 220;
  Object.defineProperties(wrap, { clientWidth: { get: () => width }, scrollWidth: { value: 420 } });
  w.dispatchEvent(new w.Event('resize'));
  assert.equal(wrap.tabIndex, 0);
  assert.equal(wrap.getAttribute('aria-label'), '左右滚动查看完整表格');
  assert.equal(wrap.classList.contains('can-scroll-left'), false);
  assert.ok(wrap.classList.contains('can-scroll-right'));
  wrap.focus();
  wrap.scrollLeft = 91;
  wrap.dispatchEvent(new w.Event('scroll'));
  assert.ok(wrap.matches('.can-scroll-left.can-scroll-right'));
  delta('继续');
  await until(() => bubble().textContent.includes('后文继续'), 'tail appended');
  await finish();
  assert.equal(bubble().querySelector('.chat-table-wrap'), wrap);
  assert.equal(wrap.scrollLeft, 91);
  assert.equal(d.activeElement, wrap);
  wrap.scrollLeft = 200;
  wrap.dispatchEvent(new w.Event('scroll'));
  assert.ok(wrap.matches('.can-scroll-left:not(.can-scroll-right)'));
  width = 420;
  w.dispatchEvent(new w.Event('resize'));
  assert.equal(wrap.hasAttribute('tabindex'), false);
  assert.equal(wrap.hasAttribute('aria-label'), false);
  assert.equal(wrap.matches('.can-scroll-left,.can-scroll-right'), false);
});
