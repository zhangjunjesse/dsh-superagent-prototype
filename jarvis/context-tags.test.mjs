import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { openMatterServers } from './projects-matters.test-helpers.mjs';
import { defaultModel } from './config.mjs';
import { Store, replaysChatTurn } from './store.mjs';
import { mutateMatter, mutateProject } from './projects-matters.mjs';
import { createHash } from 'node:crypto';
import {
  readContextTagsView,
  saveContextTags,
  resolveContextTagsSnapshot,
  normalizeContextTagIds,
  sameContextTagIds,
  validateContextTagsPayload,
  LIMITS,
} from './context-tags.mjs';

const fakeVault = {
  seal: key => Buffer.from(key).toString('base64'),
  open: key => Buffer.from(key, 'base64').toString(),
};

test('context tags validation rejects invalid shapes, control chars, unknown categories, reserved prefixes and duplicates', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ct-val-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const initial = await readContextTagsView(store);
  assert.equal(initial.revision, 0);
  assert.equal(initial.organizationsAvailable, false);
  assert.ok(initial.categories.some(c => c.id === 'cat-mode'));
  assert.ok(initial.tags.some(tag => tag.id === 'tag-mode-plan'));

  for (const bad of [
    null,
    [],
    { revision: -1, categories: [], tags: [], orgNotes: {} },
    { revision: 0, categories: [], tags: [], orgNotes: {}, extra: true },
    { revision: 0, categories: [{ id: 'cat-org', name: '保留前缀', color: 'blue' }], tags: [], orgNotes: {} },
    { revision: 0, categories: [{ id: 'c1', name: 'Bad\nName', color: 'blue' }], tags: [], orgNotes: {} },
    { revision: 0, categories: [{ id: 'c1', name: '颜色错误', color: 'neon' }], tags: [], orgNotes: {} },
    { revision: 0, categories: [{ id: 'c1', name: '分类', color: 'blue' }], tags: [{ id: 'org:fake', categoryId: 'c1', name: 'a', contextText: 'b', pinned: true }], orgNotes: {} },
    { revision: 0, categories: [{ id: 'c1', name: '分类', color: 'blue' }], tags: [{ id: 't1', categoryId: 'missing', name: 'a', contextText: 'b', pinned: true }], orgNotes: {} },
    { revision: 0, categories: [{ id: 'c1', name: '分类', color: 'blue' }], tags: [{ id: 't1', categoryId: 'c1', name: 'a', contextText: 'bad\0ctrl', pinned: true }], orgNotes: {} },
  ]) {
    assert.throws(() => validateContextTagsPayload(bad), err => err.status === 400);
  }

  assert.equal(normalizeContextTagIds(undefined), undefined);
  assert.equal(normalizeContextTagIds([]), undefined);
  assert.throws(() => normalizeContextTagIds('not-array'), err => err.status === 400);
  assert.throws(() => normalizeContextTagIds(['tag-a', 'tag-a']), err => err.status === 400);
  assert.equal(sameContextTagIds(undefined, []), true);
  for (const malformed of ['bad', 123, {}, null]) {
    assert.equal(sameContextTagIds(undefined, malformed), false);
    assert.equal(sameContextTagIds(malformed, undefined), false);
    assert.equal(sameContextTagIds(['tag-a'], malformed), false);
  }
});

test('project and matter tags distinguish a current autonomy grant from an unconfirmed preference', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const setting = () => store.setting('projects-matters');
  await mutateProject(store, { action: 'create', revision: 0, id: 'p', name: '提醒',
    defaultOrgId: 'qa', guardrails: '不得发布' });
  await mutateMatter(store, { action: 'create', revision: setting().revision, id: 'a', title: '检查提醒',
    projectId: 'p', involvement: 'auto' });
  const snapshot = async () => (await resolveContextTagsSnapshot(store, ['proj:p', 'matter:a'])).contextTags;
  const [project, granted] = await snapshot();
  assert.match(project.contextText, /默认负责部门：qa。.*长期注意事项：不得发布/);
  assert.match(granted.contextText, /协作方式：自动推进）。/u);
  const { revision, value } = setting();
  value.projects[0].guardrails = '仅限本地验证';
  value.matters[0].workRefs = ['JW-a'];
  store.save('projects-matters', revision, value);
  const pending = (await snapshot())[1];
  assert.match(pending.contextText, /协作方式：自动推进待确认）。.*关联任务：JW-a。/u);
  assert.match(granted.contextText, /协作方式：自动推进）。/u);
  assert.equal(setting().revision, revision + 1, 'reading tags never changes authorization');
});

test('direct child organizations synthesize live org: tags while preserving orgNotes and graceful fallback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ct-org-'));
  const store = new Store(join(dir, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let directoryData = {
    configured: true,
    revision: 7,
    rootId: 'root',
    organizations: [
      { id: 'root', parentId: null, name: '集团中枢', phase: 'running', routing: { candidate: false, available: false, status: 'self' } },
      { id: 'dept-ttjf', parentId: 'root', name: 'TTJF-研发管理部', brainName: 'TTJF 大脑', description: '负责孩子端产品方案与交付。', capabilities: ['需求分析', '方案设计'], phase: 'running', routing: { candidate: true, available: true, status: 'ready' } },
      { id: 'dept-sj', parentId: 'root', name: 'superjarvis-研发管理部', brainName: 'SJ 大脑', description: '负责自身产品进化。', capabilities: [], phase: 'stopped', routing: { candidate: true, available: false, status: 'unavailable' } },
      { id: 'grandchild-qa', parentId: 'dept-ttjf', name: '测试验收部', brainName: 'QA', description: '孙子部门', capabilities: [], phase: 'running', routing: { candidate: false, available: false, status: 'not-target' } },
    ],
  };

  const view1 = await readContextTagsView(store, { readOrganizationDirectory: async () => directoryData });
  assert.equal(view1.organizationsAvailable, true);
  assert.equal(view1.systemRevision, 7);
  const orgTags = view1.tags.filter(tag => tag.kind === 'org');
  assert.deepEqual(orgTags.map(tag => tag.id), ['org:dept-ttjf', 'org:dept-sj'], 'only direct children of root become selectable org tags');
  assert.match(orgTags[0].contextText, /运行中.*可以直接接收任务/);
  assert.match(orgTags[1].contextText, /已停止.*先启动该部门/);

  const saved = await saveContextTags(store, {
    revision: 0,
    categories: view1.categories.filter(c => !c.system).map(({ id, name, color, desc }) => ({ id, name, color, ...(desc ? { desc } : {}) })),
    tags: view1.tags.filter(tag => tag.kind !== 'org').map(({ id, categoryId, name, contextText, pinned }) => ({ id, categoryId, name, contextText, pinned })),
    orgNotes: { 'dept-ttjf': { extraNote: '优先兼顾 iPad 触控体验', pinned: false } },
  }, { readOrganizationDirectory: async () => directoryData });

  const updatedOrg = saved.tags.find(tag => tag.id === 'org:dept-ttjf');
  assert.equal(updatedOrg.pinned, false);
  assert.match(updatedOrg.contextText, /个人补充：优先兼顾 iPad 触控体验/);

  const degraded = await readContextTagsView(store, { readOrganizationDirectory: async () => { throw new Error('offline'); } });
  assert.equal(degraded.organizationsAvailable, false);
  assert.ok(degraded.tags.every(tag => tag.kind === 'custom'));
});

async function batchDiscussion(t) {
  const root = new URL('./public/', import.meta.url);
  const { window: w } = new JSDOM(readFileSync(new URL('index.html', root), 'utf8'), {
    url: 'http://example.invalid/jarvis/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => w.close());
  w.matchMedia = () => ({ matches: false });
  w.TextDecoder = TextDecoder;
  w.assistantIdentity = { name: '贾维斯' };
  const project = { id: 'p-sample', name: '示例项目', defaultOrgId: 'team', defaultTagIds: ['tag-default'] };
  const matters = Array.from({ length: 8 }, (_, i) => ({
    id: `m-test-${i}`, title: `示例事项 ${i}`, projectId: project.id, status: 'plan',
  }));
  const catalog = { revision: 1, limits: LIMITS, categories: [],
    tags: ['tag-manual', 'org:team', 'tag-default'].map(id => ({ id, name: id, contextText: '示例说明' })) };
  const prior = { id: 'reply-old', workRef: 'JW-prior', questionId: 'question-prior' };
  w.jarvis = {
    ready: Promise.resolve(), url: path => path,
    state: { contextTags: true, projectsMatters: true, runtime: 'dsh', csrf: 'fixture', turns: [], active: null,
      model: { value: { endpoint: 'fixture' } }, replyContext: prior,
      binding: { conversationId: 'sample', generation: 1, status: 'ready' } },
    api: async path => {
      if (path === '/api/context-tags') return catalog;
      if (path === '/api/projects-matters') return { revision: 1, projects: [project], matters };
      return {};
    },
  };
  const sent = [];
  w.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    sent.push(payload);
    const turn = { ...payload, user: payload.text, assistant: '收到', status: 'complete' };
    return new Response(JSON.stringify({ type: 'start', turn }) + '\n' + JSON.stringify({ type: 'done', turn }) + '\n');
  };
  for (const name of ['projects-matters', 'context-tags', 'chat']) {
    await w.eval(readFileSync(new URL(name + '.js', root), 'utf8'));
  }
  const tags = w.jarvis.contextTags;
  tags.restoreSelection(['tag-manual']);
  tags.setMatterContext({ id: 'm-old', title: '原事项' }, project);
  assert.deepEqual([...tags.getSelectedIds()], ['matter:m-old', 'tag-manual', 'proj:' + project.id, 'org:team', 'tag-default']);
  w.jarvis.selectWork(prior);
  const reply = w.document.querySelector('.reply-context');
  assert.match(reply.textContent, /JW-prior/);
  const send = async (message, expected) => {
    w.document.getElementById('input').value = message;
    w.document.getElementById('composer').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await delay(0);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].contextTagIds, expected);
    assert.equal(sent[0].selectedWorkRef, undefined);
    assert.equal(sent[0].selectedQuestionId, undefined);
    assert.equal(sent[0].cancelReplyContext, true);
  };
  return { w, tags, matters, project, reply, send };
}

test('an empty batch clears the previous matter and question before sending the next message', async t => {
  const { tags, project, reply, send } = await batchDiscussion(t);
  tags.setBatchMatterContext([], project);
  assert.equal(reply.hidden, true);
  const expected = ['tag-manual', 'proj:' + project.id, 'org:team', 'tag-default'];
  assert.deepEqual([...tags.getSelectedIds()], expected);
  await send('继续讨论项目', expected);
});

test('batch discussion sends all selected matters before project defaults and dismisses an unrelated question', async t => {
  const { w, tags, project, matters, reply, send } = await batchDiscussion(t);
  tags.setBatchMatterContext([matters[0], ...matters], project);
  const expected = [...matters.map(m => 'matter:' + m.id), 'tag-manual', 'proj:' + project.id];
  assert.equal(reply.hidden, true);
  assert.deepEqual([...tags.getSelectedIds()], expected);
  assert.equal((await tags.refresh()).ok, true);
  assert.equal((await w.jarvisProjectsMatters.refresh()).ok, true);
  assert.deepEqual(Array.from(tags.getSelectedSnapshot(), tag => tag.id), expected);
  await send('一起讨论这些事项', expected);
});

test('standalone server persists context tags with CAS, augments model turn content cleanly, and enforces replay match', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ct-server-'));
  const upstreamRequests = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    upstreamRequests.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '收到上下文并回复' }, finish_reason: 'stop' }] }));
  });
  let { app, origin: url, request, endpoint, reopen } = await openMatterServers(t, dir, upstream, fakeVault);
  t.after(async () => { await app.close(); await new Promise(resolve => upstream.close(resolve)); rmSync(dir, { recursive: true, force: true }); });

  let state = await (await request(url + '/api/state')).json();
  assert.equal(state.contextTags, true);

  const api = (path, method = 'GET', body, extra = {}) => request(url + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': state.csrf, ...extra },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  for (const asset of ['/context-tags.js', '/context-tags.css']) {
    const res = await api(asset);
    assert.equal(res.status, 200);
  }
  assert.equal((await api('/api/context-tags', 'PUT', { revision: 0, categories: [], tags: [], orgNotes: {} }, { 'X-Jarvis-CSRF': '' })).status, 403);

  await api('/api/model', 'PUT', {
    revision: state.model.revision,
    value: { ...defaultModel, endpoint, model: 'test-m', stream: false, retries: '0' },
    apiKey: 'k',
  });

  const initialTags = await (await api('/api/context-tags')).json();
  const nextCategories = [
    ...initialTags.categories.map(({ id, name, color, desc }) => ({ id, name, color, ...(desc ? { desc } : {}) })),
    { id: 'cat_report', name: '汇报偏好', color: 'amber', desc: '表达结构偏好' },
  ];
  const nextTags = [
    ...initialTags.tags.map(({ id, categoryId, name, contextText, pinned }) => ({ id, categoryId, name, contextText, pinned })),
    { id: 'tag_conc_first', categoryId: 'cat_report', name: '先给结论', contextText: '第一句直接给结论再展开依据。', pinned: true },
  ];

  const putOk = await api('/api/context-tags', 'PUT', { revision: initialTags.revision, categories: nextCategories, tags: nextTags, orgNotes: {} });
  assert.equal(putOk.status, 200);
  const savedTags = await putOk.json();
  assert.equal(savedTags.revision, 1);

  assert.equal((await api('/api/context-tags', 'PUT', { revision: 0, categories: nextCategories, tags: nextTags, orgNotes: {} })).status, 409);

  // Send a chat message attaching two tags
  const chatRes = await api('/api/chat', 'POST', {
    id: 'msg-ct-0001',
    text: '孩子端 iPad 打字慢怎么办',
    contextTagIds: ['tag-mode-discuss', 'tag_conc_first'],
    binding: { conversationId: state.binding.conversationId, generation: state.binding.generation },
  });
  assert.equal(chatRes.status, 200);
  const doneTurn = (await chatRes.text()).trim().split('\n').map(JSON.parse).at(-1).turn;
  assert.equal(doneTurn.user, '孩子端 iPad 打字慢怎么办');
  assert.deepEqual(doneTurn.contextTagIds, ['tag-mode-discuss', 'tag_conc_first']);
  assert.equal(doneTurn.contextTags.length, 2);

  const sentMsg = upstreamRequests[0].messages.at(-1);
  assert.equal(sentMsg.role, 'user');
  assert.ok(sentMsg.content.startsWith('孩子端 iPad 打字慢怎么办\n\n[用户附带上下文标签]'));
  assert.match(sentMsg.content, /第一句直接给结论再展开依据/);

  // Same ID with mismatched contextTagIds is rejected (409)
  const conflictRes = await api('/api/chat', 'POST', {
    id: 'msg-ct-0001',
    text: '孩子端 iPad 打字慢怎么办',
    contextTagIds: ['tag-mode-plan'],
    binding: { conversationId: state.binding.conversationId, generation: state.binding.generation },
  });
  assert.equal(conflictRes.status, 409);
  assert.throws(() => replaysChatTurn(doneTurn, { text: doneTurn.user, contextTagIds: ['tag-mode-plan'] }), err => err.status === 409);

  // Unknown tag ID rejected (400)
  const missingTagRes = await api('/api/chat', 'POST', {
    id: 'msg-ct-0002',
    text: 'test',
    contextTagIds: ['does-not-exist'],
    binding: { conversationId: state.binding.conversationId, generation: state.binding.generation },
  });
  assert.equal(missingTagRes.status, 400);

  // Reload from disk preserves categories, tags, and frozen turn snapshot even if tag is later edited
  await app.close();
  ({ app, origin: url, request } = await reopen());
  state = await (await request(url + '/api/state')).json();
  const reloadedTags = await (await request(url + '/api/context-tags')).json();
  assert.equal(reloadedTags.revision, 1);
  assert.ok(reloadedTags.categories.some(c => c.id === 'cat_report'));
  assert.equal(state.turns[0].contextTags[1].name, '先给结论');

  await assert.doesNotReject(() => resolveContextTagsSnapshot(app.store, undefined));
});

test('standalone server enforces single-flight concurrency, 2 MiB context-tag payload budget, and RSI empty-array handling', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-ct-guard-'));
  let releaseUpstream;
  let upstreamEntered = Promise.withResolvers();
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    upstreamEntered.resolve();
    await new Promise(resolve => { releaseUpstream = resolve; });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '完成' }, finish_reason: 'stop' }] }));
  });
  const { app, origin: url, request, endpoint } = await openMatterServers(t, dir, upstream, fakeVault);
  t.after(async () => { releaseUpstream?.(); await app.close(); await new Promise(resolve => upstream.close(resolve)); rmSync(dir, { recursive: true, force: true }); });

  const state = await (await request(url + '/api/state')).json();
  const api = (path, method = 'GET', body) => request(url + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Jarvis-CSRF': state.csrf },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  await api('/api/model', 'PUT', {
    revision: state.model.revision,
    value: { ...defaultModel, endpoint, model: 'test-m', stream: false, retries: '0' },
    apiKey: 'k',
  });

  // 1. Valid Chinese catalog > 512000 UTF-8 bytes (~600 KB) must succeed (not 413)
  const initialTags = await (await api('/api/context-tags')).json();
  const largeText = '中'.repeat(3900);
  const largeTags = Array.from({ length: 55 }, (_, i) => ({
    id: `tag_bulk_${i}`,
    categoryId: 'cat-domain',
    name: `大容量标签${i}`,
    contextText: largeText,
    pinned: false,
  }));
  const largePayload = {
    revision: initialTags.revision,
    categories: initialTags.categories.map(({ id, name, color, desc }) => ({ id, name, color, ...(desc ? { desc } : {}) })),
    tags: largeTags,
    orgNotes: {},
  };
  assert.ok(Buffer.byteLength(JSON.stringify(largePayload), 'utf8') > 512000);
  const bulkRes = await api('/api/context-tags', 'PUT', largePayload);
  assert.equal(bulkRes.status, 200);

  // 2. Concurrent POST /api/chat while first is active returns 409 single-flight conflict
  const binding = { conversationId: state.binding.conversationId, generation: state.binding.generation };
  const firstChatPromise = api('/api/chat', 'POST', { id: 'ct-conc-0001', text: '第一条并发请求', contextTagIds: ['tag_bulk_0'], binding });
  await upstreamEntered.promise;
  const secondChatRes = await api('/api/chat', 'POST', { id: 'ct-conc-0002', text: '第二条并发请求', contextTagIds: ['tag_bulk_1'], binding });
  assert.equal(secondChatRes.status, 409);
  releaseUpstream();
  assert.equal((await firstChatPromise).status, 200);

  // 3. RSI empty contextTagIds: [] allowed while non-empty is blocked with 400
  const obsId = createHash('sha256').update('standalone-rsi').digest('hex');
  const rsiBlocked = await api('/api/chat', 'POST', { id: 'ct-rsi-0001', text: `[RSI-RESEARCH/${obsId}]\n调查`, contextTagIds: ['tag_bulk_0'], binding });
  assert.equal(rsiBlocked.status, 400);
  upstreamEntered = Promise.withResolvers();
  const rsiEmptyPromise = api('/api/chat', 'POST', { id: 'ct-rsi-0002', text: `[RSI-RESEARCH/${obsId}]\n调查`, contextTagIds: [], binding });
  await upstreamEntered.promise;
  releaseUpstream();
  assert.equal((await rsiEmptyPromise).status, 200);
});
