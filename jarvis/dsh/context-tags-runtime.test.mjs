import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { duplexPair } from 'node:stream';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { JarvisRuntime } from './runtime.mjs';
import { createJarvisHandler } from './index.mjs';

function dshFixture(t, { directoryData, workspace } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-dsh-ct-'));
  const callbacks = new Map(), agents = new Map(), sections = new Map();
  let createConnection;
  let responder = async () => 'synthetic ok';
  const subscribe = (name, listener) => {
    const set = callbacks.get(name) ?? new Set();
    set.add(listener);
    callbacks.set(name, set);
    return () => set.delete(listener);
  };
  const ctx = {
    webServer: { port: 0 },
    connection: { requestRejection: req => req.headers['x-test-login'] === 'yes' ? undefined : 401 },
    on: subscribe,
    tools: { get: () => undefined },
    llm: { resolveCallConfig: async () => ({}) },
    sessionPersistence: { flush: async () => {} },
    sessionController: {
      modelCatalog: async () => ({ groups: [], default: { provider: 'fixture', model: 'fixture' } }),
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => {
        const events = [], definitions = new Map(), ownSections = new Map();
        sections.set(sessionId, ownSections);
        const agent = {
          id: sessionId,
          status: 'idle',
          inbox: { nextTurn: [], nextStep: [] },
          session: { snapshotEvents: () => events },
          cancel() { this.status = 'idle'; },
          whenIdle: async () => {},
          ctx: {
            on: subscribe,
            tools: {
              schemas: () => [...definitions.values()],
              guard: () => () => {},
              register: def => { definitions.set(def.name, def); return () => definitions.delete(def.name); },
            },
            systemPrompt: { section: def => { ownSections.set(def.name, def); return () => ownSections.delete(def.name); }, assemble: async () => ({ sections: [], variables: {} }) },
          },
        };
        agents.set(sessionId, agent);
      },
      prompt: async (input, signal) => {
        const agent = agents.get(input.sessionId);
        const events = agent.session.snapshotEvents();
        const turn = events.filter(e => e.type === 'turn/start').length + 1;
        events.push({ seq: events.length, type: 'turn/start', data: { turn } }, { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: input.requestId } } });
        const text = await responder({ agent, signal, turn, input });
        events.push({ seq: events.length, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } }, { seq: events.length + 1, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
      },
    },
  };
  const runtime = new JarvisRuntime(ctx, { dataFile: join(dir, 'state.sqlite'), workspace: workspace ?? dir }, {
    readOrganizationDirectory: directoryData ? async () => directoryData : undefined,
  });
  const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'test-csrf', invalidateModelCatalog: () => {} }));
  t.after(async () => {
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    ctx,
    runtime,
    server,
    dir,
    setResponder: fn => { responder = fn; },
    compose: () => sections.get(runtime.agent.id).get('jarvis-role').text(),
    async listen() {
      await runtime.ready();
      try {
        await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
        ctx.webServer.port = server.address().port;
      } catch (error) {
        if (error.code !== 'EPERM' || error.syscall !== 'listen') throw error;
        t.diagnostic('Loopback listen denied. Running HTTP over paired streams.');
        ctx.webServer.port = 4200;
        createConnection = () => {
          const [client, peer] = duplexPair();
          server.emit('connection', peer);
          return client;
        };
      }
    },
    async api(path, { method = 'GET', input, headers = {} } = {}) {
      const payload = input === undefined ? undefined : JSON.stringify(input);
      return new Promise((resolve, reject) => {
        const req = httpRequest(`http://127.0.0.1:${ctx.webServer.port}/jarvis${path}`, {
          method, createConnection,
          headers: { 'content-type': 'application/json', 'x-jarvis-csrf': 'test-csrf', 'x-test-login': 'yes', ...headers },
        }, res => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { data += chunk; });
          res.on('end', () => {
            resolve({ status: res.statusCode, value: res.headers['content-type']?.includes('application/json') ? JSON.parse(data) : data });
          });
        });
        req.on('error', reject);
        req.end(payload);
      });
    },
  };
}

test('DSH /api/context-tags enforces login + CSRF, syncs live orgs, and serves static assets', async t => {
  const f = dshFixture(t, {
    directoryData: {
      configured: true,
      revision: 4,
      rootId: 'root',
      organizations: [
        { id: 'root', parentId: null, name: '集团', phase: 'running', routing: { candidate: false, available: false, status: 'self' } },
        { id: 'unit-a', parentId: 'root', name: '示例部门', brainName: '示例助手', description: '应用产品团队', capabilities: ['研发'], phase: 'running', routing: { candidate: true, available: true, status: 'ready' } },
      ],
    },
  });
  await f.listen();

  assert.equal((await f.api('/api/context-tags', { headers: { 'x-test-login': '' } })).status, 401);
  assert.equal((await f.api('/api/context-tags', { method: 'PUT', input: {}, headers: { 'x-jarvis-csrf': '' } })).status, 403);
  assert.equal((await f.api('/context-tags.js')).status, 200);
  assert.equal((await f.api('/context-tags.css')).status, 200);
  assert.match((await f.api('/')).value, /src="\/jarvis\/context-tags\.js"/);

  const stateRes = await f.api('/api/state');
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.value.contextTags, true);

  const tagsRes = await f.api('/api/context-tags');
  assert.equal(tagsRes.status, 200);
  assert.ok(tagsRes.value.tags.some(tag => tag.id === 'org:unit-a'));

  // Saving custom tag works even when a background/active reply is in flight (non-blocking)
  const customCat = tagsRes.value.categories.filter(c => !c.system).map(({ id, name, color, desc }) => ({ id, name, color, ...(desc ? { desc } : {}) }));
  const customTags = [
    ...tagsRes.value.tags.filter(tag => tag.kind !== 'org').map(({ id, categoryId, name, contextText, pinned }) => ({ id, categoryId, name, contextText, pinned })),
    { id: 'tag_sample', categoryId: 'cat-domain', name: '示例应用', contextText: '用于说明应用的使用场景。', pinned: true },
  ];
  const saved = await f.api('/api/context-tags', { method: 'PUT', input: { revision: 0, categories: customCat, tags: customTags, orgNotes: {} } });
  assert.equal(saved.status, 200);
  assert.equal(saved.value.revision, 1);
  assert.equal((await f.api('/api/context-tags', { method: 'PUT', input: { revision: 0, categories: customCat, tags: customTags, orgNotes: {} } })).status, 409);
});

test('DSH active-turn prompt includes attached context tags cleanly, keeps content[0] raw for request.quote, freezes retries, and blocks RSI tags', async t => {
  const f = dshFixture(t, {
    directoryData: {
      configured: true,
      revision: 2,
      rootId: 'root',
      organizations: [
        { id: 'root', parentId: null, name: '集团', phase: 'running', routing: { candidate: false, available: false, status: 'self' } },
        { id: 'unit-a', parentId: 'root', name: '示例部门', brainName: '示例助手', description: '负责应用研发。', capabilities: [], phase: 'running', routing: { candidate: true, available: true, status: 'ready' } },
      ],
    },
  });
  await f.runtime.ready();

  // Idle prompt preview must NOT contain active-turn tag block
  const idlePreview = await f.runtime.prompts();
  assert.doesNotMatch(idlePreview.effectiveText, /当前用户主动附带的上下文标签/);

  // Add a custom tag
  const initial = await f.runtime.contextTags();
  await f.runtime.saveContextTags({
    revision: initial.revision,
    categories: initial.categories.filter(c => !c.system).map(({ id, name, color }) => ({ id, name, color })),
    tags: [
      ...initial.tags.filter(tag => tag.kind !== 'org').map(({ id, categoryId, name, contextText, pinned }) => ({ id, categoryId, name, contextText, pinned })),
      { id: 'tag_sample', categoryId: 'cat-domain', name: '应用', contextText: '初始应用背景描述', pinned: true },
    ],
    orgNotes: {},
  });

  const observed = [];
  f.setResponder(async ({ input }) => {
    observed.push({ inputContent: input.content, promptText: f.compose() });
    if (observed.length === 1) throw new Error('simulated transient interrupt');
    return '已结合标签回复';
  });

  await f.runtime.chat({ id: 'dsh-ct-001', text: '应用打字问题怎么办', contextTagIds: ['org:unit-a', 'tag_sample'] }, () => {}, new AbortController().signal);
  assert.equal(observed[0].inputContent.length, 2);
  assert.equal(observed[0].inputContent[0].text, '应用打字问题怎么办', 'content[0] stays raw user message text');
  assert.match(observed[0].inputContent[1].text, /\[用户附带上下文标签\]/);
  assert.match(observed[0].promptText, /用户在本条对话中主动附带了以下上下文标签/);
  assert.match(observed[0].promptText, /示例部门/);
  assert.match(observed[0].promptText, /初始应用背景描述/);

  const originalTags = f.runtime.store.turn('dsh-ct-001').contextTags;
  assert.equal(originalTags.length, 2);
  assert.equal(originalTags[1].contextText, '初始应用背景描述');

  // Edit the custom tag BEFORE retrying the interrupted turn — retry MUST use the frozen snapshot!
  const beforeEdit = await f.runtime.contextTags();
  await f.runtime.saveContextTags({
    revision: beforeEdit.revision,
    categories: beforeEdit.categories.filter(c => !c.system).map(({ id, name, color }) => ({ id, name, color })),
    tags: beforeEdit.tags.filter(tag => tag.kind !== 'org').map(tag => tag.id === 'tag_sample'
      ? { id: tag.id, categoryId: tag.categoryId, name: '改名后', contextText: '修改后的正文', pinned: tag.pinned }
      : { id: tag.id, categoryId: tag.categoryId, name: tag.name, contextText: tag.contextText, pinned: tag.pinned }),
    orgNotes: {},
  });

  await f.runtime.chat({ id: 'dsh-ct-001', retry: true }, () => {}, new AbortController().signal);
  assert.match(observed[1].promptText, /初始应用背景描述/);
  assert.doesNotMatch(observed[1].promptText, /修改后的正文/);

  assert.deepEqual(f.runtime.store.turn('dsh-ct-001').contextTags, originalTags);
  for (const { inputContent, promptText } of observed) {
    assert.equal(inputContent[0].text, '应用打字问题怎么办');
    for (const tag of originalTags) {
      assert.ok(inputContent[1].text.includes(`[${tag.categoryName} · ${tag.name}]`));
      assert.equal(promptText.split(tag.contextText).length - 1, 1);
      assert.ok(!inputContent[1].text.includes(tag.contextText), 'Keep tag bodies out of persistent DSH messages');
    }
  }

  await f.runtime.chat({ id: 'dsh-ct-002', text: '新话题' }, () => {}, new AbortController().signal);
  assert.doesNotMatch(observed[2].promptText, /初始应用背景描述|修改后的正文/);
  assert.deepEqual(f.runtime.store.turn('dsh-ct-001').contextTags, originalTags);

  // Reject RSI research authorization messages carrying contextTagIds
  const obsId = createHash('sha256').update('sample').digest('hex');
  await assert.rejects(
    f.runtime.chat({ id: 'dsh-rsi-blocked', text: `[RSI-RESEARCH/${obsId}]\n请调查`, contextTagIds: ['tag-mode-plan'] }, () => {}, new AbortController().signal),
    err => err.status === 400,
  );
  // Empty contextTagIds: [] carries zero tags and must not be blocked
  await assert.doesNotReject(() => f.runtime.chat({ id: 'dsh-rsi-empty', text: `[RSI-RESEARCH/${obsId}]\n请调查`, contextTagIds: [] }, () => {}, new AbortController().signal));
});

test('DSH keeps active-turn contextTags out of prompts preview/view and allows >512 KB UTF-8 catalog saves', async t => {
  const f = dshFixture(t);
  await f.listen();

  // Save > 512000 bytes valid Chinese catalog
  const initial = await (await f.api('/api/context-tags')).value;
  const largeText = '文'.repeat(3900);
  const largePayload = {
    revision: initial.revision,
    categories: initial.categories.map(({ id, name, color, desc }) => ({ id, name, color, ...(desc ? { desc } : {}) })),
    tags: Array.from({ length: 55 }, (_, i) => ({
      id: `dsh_bulk_${i}`,
      categoryId: 'cat-domain',
      name: `大中文标签${i}`,
      contextText: largeText,
      pinned: false,
    })),
    orgNotes: {},
  };
  assert.ok(Buffer.byteLength(JSON.stringify(largePayload), 'utf8') > 512000);
  const savedRes = await f.api('/api/context-tags', { method: 'PUT', input: largePayload });
  assert.equal(savedRes.status, 200);

  // Hold an active user turn with attached context tags and verify /api/prompts & /api/prompts/preview stay pure
  const inPrompt = Promise.withResolvers(), releasePrompt = Promise.withResolvers();
  f.setResponder(async () => {
    inPrompt.resolve();
    await releasePrompt.promise;
    return '完成';
  });

  const chatPromise = f.runtime.chat({ id: 'dsh-active-leak-check', text: '测试流式期间预览隔离', contextTagIds: ['dsh_bulk_0'] }, () => {}, new AbortController().signal);
  await inPrompt.promise;

  const promptsView = await f.api('/api/prompts');
  assert.equal(promptsView.status, 200);
  assert.doesNotMatch(promptsView.value.effectiveText, /当前用户主动附带的上下文标签/);
  assert.doesNotMatch(promptsView.value.effectiveText, /大中文标签0/);

  const previewRes = await f.api('/api/prompts/preview', { method: 'POST', input: { text: promptsView.value.text } });
  assert.equal(previewRes.status, 200);
  assert.doesNotMatch(previewRes.value.effectiveText, /当前用户主动附带的上下文标签/);

  releasePrompt.resolve();
  await chatPromise;
});
