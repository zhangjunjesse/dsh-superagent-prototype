import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as t from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const banned = [
  'DSH 宿主', 'dsh-superagent', '主 Session', '执行器 Session', '扇出', '研判', '准入',
  '拍板', '定夺', '下发', '承接', '收口', '归口', '护栏', '审核卡点', '阻塞卡点', '卡点',
  '搁置', '结项', '打回', '浮层', '底层工单', '回执', '暂存池', '附着', '速选区', '标色',
  '收拢', '原子写入', '配置种子', '复制种子', '回读', '去噪视图', '步骤心跳', '底层协议',
  '接力链路', '统一事件流', '收录', '版次', '进程代次', '介入程度', '托管少打扰',
  '虚拟入口', '上游前置依赖', '只读询问', '解绑', '项目视图', '总览视图', '推进与计划',
  '计划分类', '随手记', '普通 Worker', 'DSH Agent', '下级实例', '实例配置', '进入实例',
  '推理等级',
];

const incomingStatuses = new Map([
  ['待拍板', '待你决定'], ['卡点', '受阻'], ['已搁置', '已暂停'], ['只读询问', '仅查询'],
]);

// A comment alone never suppresses a diagnostic. Only the literal input of an
// approved pair in chat's single status map can be exempt, never its label.
function incomingKeys(path, file) {
  const allowed = new Set();
  if (path !== 'jarvis/public/chat.js') return allowed;
  const tables = [];
  function locate(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'statusLabels') tables.push(node);
    ts.forEachChild(node, locate);
  }
  locate(file);
  if (tables.length !== 1) return allowed;
  const declaration = tables[0], init = declaration.initializer;
  if (!(declaration.parent.flags & ts.NodeFlags.Const) || !init || !ts.isNewExpression(init) ||
      !ts.isIdentifier(init.expression) || init.expression.text !== 'Map' || init.arguments?.length !== 1) return allowed;
  const rows = init.arguments[0];
  if (!ts.isArrayLiteralExpression(rows)) return allowed;
  const seen = new Set();
  for (const pair of rows.elements) {
    if (!ts.isArrayLiteralExpression(pair) || pair.elements.length !== 2) continue;
    const [key, label] = pair.elements;
    if (!ts.isStringLiteral(key) || !ts.isStringLiteral(label) || incomingStatuses.get(key.text) !== label.text || seen.has(key.text)) continue;
    const tail = file.text.slice(pair.end).split(/\r?\n/, 1)[0];
    if (!/^[ \t]*,?[ \t]*\/\/[ \t]*incoming-model-match[ \t]*$/.test(tail)) continue;
    seen.add(key.text);
    allowed.add(key);
  }
  return allowed;
}

const internalAttribute = /^(?:id|class|data-(?:id|testid|test-id))$/i;
const patterns = banned.map(term => [term, new RegExp(term.replaceAll(' ', '\\s*').replaceAll('-', '\\s*(?:-\\s*)?'), 'gu')]);
const inlineElements = new Set(['span', 'strong', 'b', 'i', 'em', 'u', 's', 'small', 'mark', 'sub', 'sup',
  'abbr', 'bdi', 'bdo', 'code', 'del', 'ins', 'kbd', 'samp', 'var', 'time', 'wbr', 'font', 'a', 'q', 'cite']);

function findings(path, source) {
  const hits = new Set();
  function check(text, lineAt) {
    if (!text) return;
    for (const [term, pattern] of patterns) {
      for (const match of text.matchAll(pattern)) hits.add(path + ':' + lineAt(match.index) + ':' + term);
    }
  }
  function htmlText(text, line) {
    check(text, index => line + text.slice(0, index).split(/\r\n?|\n/).length - 1);
  }

  // Preserve the original location of a match after replacing a character
  // reference or removing an inline tag, even across concatenated literals.
  function transform(text, lineAt, pattern, replace) {
    const offsets = [];
    let removed = 0;
    const result = text.replace(pattern, (match, index) => {
      const value = replace(match);
      if (value !== match) {
        removed += match.length - value.length;
        offsets.push({ end: index + match.length - removed, removed });
      }
      return value;
    });
    return [result, index => lineAt(index + (offsets.findLast(change => change.end <= index)?.removed ?? 0))];
  }

  function checkLiteral(text, lineAt) {
    if (!text) return;
    if (text.includes('&')) {
      [text, lineAt] = transform(text, lineAt, /&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);?/gi,
        entity => JSDOM.fragment(entity).textContent);
    }
    // Check attributes and HTML-like JS comments before joining inline labels.
    check(text, lineAt);
    if (text.includes('<')) {
      const [joined, originalLine] = transform(text, lineAt, /<\/?[a-z][\w-]*\b[^<>]*>/gi,
        tag => inlineElements.has(tag.match(/[\w-]+/)[0].toLowerCase()) ? '' : tag);
      if (joined !== text) check(joined, originalLine);
    }
  }

  // Parse instead of stripping comments. The compiler supplies cooked literal
  // values (including escaped Unicode) while retaining original source offsets.
  function script(code, firstLine) {
    const file = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true,
      path.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    assert.equal(file.parseDiagnostics.length, 0, path + ' contains invalid script');
    const allowed = incomingKeys(path, file);
    const plus = node => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
    const literal = node => ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node);

    // Fold consecutive literal pieces, even when one side of a longer expression
    // is dynamic. Never evaluate expressions or join across a variable.
    function visit(node) {
      if (allowed.has(node)) return;
      if (ts.isIdentifier(node) && ts.isPropertyAssignment(node.parent) && node.parent.name === node) {
        check(node.text, () => firstLine + file.getLineAndCharacterOfPosition(node.getStart(file)).line);
        return;
      }
      if (!literal(node) && !plus(node) && !ts.isTemplateExpression(node)) {
        ts.forEachChild(node, visit);
        return;
      }
      let text = '';
      const parts = [];
      function flush() {
        // Only structural attributes in generated tags are internal. HTML-like
        // comments inside JS strings are literal text and must still be checked.
        const visible = text.replace(/<[a-z][^<>]*>/gi, tag => tag.replace(
          /\s([\w-]+)\s*=\s*(?:"[^"]*"|'[^']*')/g,
          (attr, name) => internalAttribute.test(name) ? ' '.repeat(attr.length) : attr));
        checkLiteral(visible, index => {
          const part = parts.findLast(piece => piece.start <= index);
          return part.line + text.slice(part.start, index).split('\n').length - 1;
        });
        parts.length = 0;
        text = '';
      }
      function collect(piece) {
        if (ts.isParenthesizedExpression(piece)) collect(piece.expression);
        else if (plus(piece)) {
          collect(piece.left);
          collect(piece.right);
        } else if (ts.isTemplateExpression(piece)) {
          collect(piece.head);
          for (const span of piece.templateSpans) {
            collect(span.expression);
            collect(span.literal);
          }
        } else if (literal(piece)) {
          const line = file.getLineAndCharacterOfPosition(piece.getStart(file)).line;
          parts.push({ start: text.length, line: firstLine + line });
          text += /[\r\n]/.test(piece.getText(file)) ? piece.text : piece.text.replace(/[\r\n]/g, ' ');
        } else {
          flush();
          visit(piece);
        }
      }
      collect(node);
      flush();
    }
    ts.forEachChild(file, visit);
  }

  if (path.endsWith('.html')) {
    const dom = new JSDOM(source, { includeNodeLocations: true });
    // Inline formatting can split one label across several text nodes. Keep
    // their source locations and never join independent blocks or controls.
    let run = '';
    const pieces = [];
    function flush() {
      check(run, index => {
        const piece = pieces.findLast(part => part.start <= index);
        return piece.line + run.slice(piece.start, index).split('\n').length - 1;
      });
      pieces.length = 0;
      run = '';
    }
    function visit(node) {
      const loc = dom.nodeLocation(node);
      const boundary = node.nodeType === node.ELEMENT_NODE && !inlineElements.has(node.localName);
      if (boundary) flush();
      if (node.nodeType === node.TEXT_NODE && loc) {
        if (node.parentElement?.localName === 'script') script(node.data, loc.startLine);
        else if (node.parentElement?.localName !== 'style') {
          pieces.push({ start: run.length, line: loc.startLine });
          run += node.data;
        }
      }
      for (const attr of node.attributes || []) {
        if (internalAttribute.test(attr.name)) continue;
        const range = loc?.attrs?.[attr.name];
        if (range) htmlText(attr.value, range.startLine);
      }
      for (const child of (node.localName === 'template' ? node.content : node).childNodes) visit(child);
      if (boundary) flush();
    }
    try { visit(dom.window.document); flush(); } finally { dom.window.close(); }
  } else script(source, 1);
  return [...hits];
}

t.test('copy guard preserves URLs and source lines and distinguishes comments from visible text', () => {
  const code = [
    '// 归口', '/* 收录', '回读 */ const a = "https://example.org/拍板"; // 护栏',
    'const b = `标题', '${a ? "收口" : `下发`}底层工单`;',
    'const c = "只读询问"; // incoming-model-match',
    'const d = "卡点 // incoming-model-match";',
    'const e = {"准入": "/* 结项 */"};',
    'const f = new Map([["卡点", "下发"]]); // incoming-model-match',
    'const g = `<a data-id="下发" title="主  Session">查看</a>`;',
  ].join('\n');
  assert.deepEqual(findings('a.js', code), [
    'a.js:3:拍板', 'a.js:5:收口', 'a.js:5:下发', 'a.js:5:底层工单', 'a.js:6:只读询问', 'a.js:7:卡点', 'a.js:8:准入', 'a.js:8:结项',
    'a.js:9:卡点', 'a.js:9:下发', 'a.js:10:主 Session',
  ]);
  const html = '<meta name="viewport" content="width=device-width"><!-- 随手记\n收录 -->\n<button data-id="拍板" title="定夺">回执</button>\n<script>// 结项\nalert("浮层")</script>';
  assert.deepEqual(findings('b.html', html), ['b.html:3:定夺', 'b.html:3:回执', 'b.html:5:浮层']);
});

t.test('only the exact legacy status map inputs in chat are allowed', () => {
  const table = 'const statusLabels = new Map([\n  ["卡点", "受阻"], // incoming-model-match\n]);';
  const chat = 'jarvis/public/chat.js';
  assert.deepEqual(findings(chat, table), []);
  assert.deepEqual(findings('other.js', table), ['other.js:2:卡点']);
  assert.deepEqual(findings(chat, table.replace('statusLabels', 'other')), [chat + ':2:卡点']);
  assert.deepEqual(findings(chat, table.replace('-match', '-match-extra')), [chat + ':2:卡点']);
  assert.deepEqual(findings(chat, table.replace('受阻', '拍板')), [chat + ':2:卡点', chat + ':2:拍板']);
  assert.deepEqual(findings(chat, table + '\nnotice("拍板"); // incoming-model-match'), [chat + ':4:拍板']);
  assert.deepEqual(findings(chat, table.replace('卡点', '归口')), [chat + ':2:归口']);
});

t.test('folds adjacent literals and checks cooked strings, templates and HTML-like comments in JS', () => {
  const code = [
    '"拍" + "板";',
    'const b = "\\u62cd\\u677f";',
    'const c = "<!--拍板-->";',
    'const d = `标题\\u{62cd}\\u{677f}`;',
    'const e = name + "拍" + ("板" + tag);',
    'const f = `标题\n\\u62cd\\u677f`;',
    'const g = `拍${"板"}`;',
    'const h = `<i data-tooltip="拍板"></i>`;',
    'const i = "拍" + unknown + "板";',
    'const j = "拍" +\n"板";',
  ].join('\n');
  assert.deepEqual(findings('view.ts', code), [1, 2, 3, 4, 5, 7, 8, 9, 11].map(line => 'view.ts:' + line + ':拍板'));
});

t.test('HTML text and visible attributes are checked, including template content and decoded entities', () => {
  const html = ['<!-- 拍板 -->', '<template>', '<button title="拍板"', 'aria-label="拍板"', 'data-tooltip="拍板">确定</button>',
    '<input placeholder="拍板">', '<img alt="拍板">', '<span>&#x62cd;板</span>', '</template>'].join('\n');
  assert.deepEqual(findings('view.html', html), [3, 4, 5, 6, 7, 8].map(line => 'view.html:' + line + ':拍板'));
});

t.test('literal and computed property keys are checked even if their values contain no copy', () => {
  const code = ['const labels = {', '  "准入": true,', '  ["拍板"]: "ok",', '  ["下" + "发"]: 1,',
    '  研判: false,', '  [`收${"口"}`]: null,', '};'].join('\n');
  assert.deepEqual(findings('keys.ts', code), [
    'keys.ts:2:准入', 'keys.ts:3:拍板', 'keys.ts:4:下发', 'keys.ts:5:研判', 'keys.ts:6:收口',
  ]);
});

t.test('numeric and named references in JS strings, templates, HTML text and attributes are decoded', () => {
  const code = ['const a = "&#x62cd;&#x677f;";', 'const b = "&#25293;" + "板";',
    'const c = `<i title="DSH&nbsp;宿主"></i>`;', 'const d = "普通&Tab;Worker";',
    'const e = "&amp;" +', '  "&#25293;&#26495;";'].join('\n');
  assert.deepEqual(findings('entities.js', code), [
    'entities.js:1:拍板', 'entities.js:2:拍板', 'entities.js:3:DSH 宿主', 'entities.js:4:普通 Worker', 'entities.js:6:拍板',
  ]);
  const html = ['<div>&#x62cd;&#x677f;</div>', '<input title="&#25293;&#26495;">', '<p>主&nbsp;Session</p>'].join('\n');
  assert.deepEqual(findings('entities.html', html), [
    'entities.html:1:拍板', 'entities.html:2:拍板', 'entities.html:3:主 Session',
  ]);
});

t.test('inline formatting cannot split a label, and separate buttons stay separate', () => {
  const html = ['<button>拍<span>板</span></button>', '<p><b>底</b>层<em>工<strong>单</strong></em></p>',
    '<button>拍</button><button>板</button>', '<template><label>拍<span', ' title="说明">&#x677f;</span></label></template>',
    '<p>拍<!-- comment -->板</p>', '<p>拍<br>板</p>'].join('\n');
  assert.deepEqual(findings('inline.html', html), [
    'inline.html:1:拍板', 'inline.html:2:底层工单', 'inline.html:4:拍板', 'inline.html:6:拍板',
  ]);
  const generated = ['const label = "<button>" +', '  "&#25293;<span title=\\"归口\\">板</span></button>";'].join('\n');
  assert.deepEqual(findings('inline.js', generated), ['inline.js:2:归口', 'inline.js:2:拍板']);
});

t.test('multi-token terms cannot be hidden by removing or changing spaces', () => {
  const terms = ['DSH 宿主', '主 Session', '执行器 Session', '普通 Worker', 'DSH Agent', 'dsh-superagent'];
  for (const term of terms) {
    for (const separator of ['', ' ', '\t', '\u00a0', '  ']) {
      const value = term.replace(/[ -]/, separator);
      assert.deepEqual(findings('copy.js', JSON.stringify(value)), ['copy.js:1:' + term]);
      assert.deepEqual(findings('copy.html', '<button>' + value + '</button>'), ['copy.html:1:' + term]);
    }
  }
  assert.deepEqual(findings('copy.js', '"dsh - superagent"'), ['copy.js:1:dsh-superagent']);
});

// A suite lets --test-name-pattern select a single file without matching a parent test.
t.describe('plain language', () => {
  const root = new URL('../', import.meta.url);
  const files = readdirSync(new URL('jarvis/public/', root))
    .filter(name => /\.(?:html|js)$/.test(name)).sort().map(name => 'jarvis/public/' + name);
  for (const relativePath of [...files, 'src/client/locales.ts', 'jarvis/context-tags.mjs', 'jarvis/projects-matters.mjs', 'jarvis/dsh/org-management-tools.mjs']) {
    t.test(relativePath, () => {
      const hits = findings(relativePath, readFileSync(new URL(relativePath, root), 'utf8'));
      assert.equal(hits.length, 0, hits.join('\n'));
    });
  }
});
