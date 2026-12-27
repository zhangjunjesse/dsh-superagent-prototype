import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { duplexPair } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { GatewayLedger, GatewayService } from '../../lib/jarvis-gateway.js';
import { JarvisRuntime } from './runtime.mjs';
import { createJarvisHandler } from './index.mjs';
import { detectExplicitInvolvementIntent, mutateProject, getMatterById, requirementReceiptFor } from '../projects-matters.mjs';
import { resolveContextTagsSnapshotSync } from '../context-tags.mjs';

function dshPmFixture(t, { directoryData, workspace } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-dsh-pm-'));
  const callbacks = new Map(), agents = new Map(), sections = new Map(), agentTools = new Map();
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
        agentTools.set(sessionId, definitions);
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
        const text = await responder({ agent, tools: agentTools.get(input.sessionId), signal, turn, input });
        events.push({ seq: events.length, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } }, { seq: events.length + 1, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
      },
    },
  };
  const runtime = new JarvisRuntime(ctx, { dataFile: join(dir, 'state.sqlite'), workspace: workspace ?? dir }, {
    readOrganizationDirectory: directoryData ? async () => directoryData : undefined,
  });
  let failDetail = false, createConnection;
  const buildTaskSnapshot = (workRef, summaryLabel) => ({
    workRef,
    title: '测试任务',
    organization: { name: 'SAMPLE-研发管理部' },
    execution: { name: 'SAMPLE-质量审核部' },
    status: 'completed',
    statusLabel: '已完成',
    progress: { summary: summaryLabel },
    logs: { traceId: `work:root:${workRef}` },
    delegations: [{
      artifacts: [
        { title: '合法报告', url: '/jarvis/api/system/dept-sample/artifacts/tk1/report.md', downloadUrl: '/jarvis/api/system/dept-sample/artifacts/tk1/report.md?download=1' },
        { title: '危险链接', url: 'javascript:alert(1)' },
      ],
    }],
  });
  const tasksMock = {
    detail: (workRef, params) => {
      if (failDetail) throw Object.assign(new Error('未找到当前对话的任务'), { status: 404 });
      return { item: buildTaskSnapshot(workRef, `需求 ${params.get('conversationId')}`) };
    },
    detailByRef: workRef => buildTaskSnapshot(workRef, `跨会话回退摘要 ${workRef}`),
  };
  const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'test-csrf', tasks: tasksMock, invalidateModelCatalog: () => {} }));
  const request = (path, options, callback) => httpRequest(`http://127.0.0.1:${ctx.webServer.port}/jarvis${path}`,
    { ...options, createConnection }, callback);
  t.after(async () => {
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    ctx, runtime, server, request,
    setResponder: fn => { responder = fn; },
    setFailDetail: val => { failDetail = Boolean(val); },
    compose: () => sections.get(runtime.agent.id).get('jarvis-role').text(),
    async listen() {
      await runtime.ready();
      try {
        await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
        ctx.webServer.port = server.address().port;
      } catch (error) {
        if (error.code !== 'EPERM' || error.syscall !== 'listen') throw error;
        // As in system-api.test.mjs, keep both HTTP parsers and the original handler.
        ctx.webServer.port = 4200;
        createConnection = () => {
          const [client, peer] = duplexPair();
          server.emit('connection', peer);
          return client;
        };
        t.diagnostic('Loopback listen denied. Running HTTP over paired streams.');
      }
    },
    async api(path, { method = 'GET', input, headers = {} } = {}) {
      const payload = input === undefined ? undefined : JSON.stringify(input);
      return new Promise((resolve, reject) => {
        const req = request(path, {
          method,
          headers: { 'content-type': 'application/json', 'x-jarvis-csrf': 'test-csrf', 'x-test-login': 'yes', ...headers },
        }, res => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { data += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, value: res.headers['content-type']?.includes('application/json') ? JSON.parse(data) : data }));
        });
        req.on('error', reject);
        if (payload !== undefined) req.write(payload);
        req.end();
      });
    },
  };
}

test('DSH matter dispatch, continuation replay and replies preserve one binding across both Gateway ledgers', async t => {
  const f = dshPmFixture(t);
  const { runtime } = f;
  await runtime.ready();
  const identity = { deploymentId: 'root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(runtime.config.workspace, 'root.sqlite'), identity);
  t.after(() => ledger.close());
  const tickets = new Map();
  const service = new GatewayService(ledger, { available: () => true, ticket: id => tickets.get(id), related: () => [] }, identity);
  const operations = [];
  runtime.gateway.connectOrganization({
    async gateway(owner, request) {
      assert.equal(owner, 'root');
      operations.push(request.operation);
      if (request.operation === 'submit') return service.submit(request.input, request.origin);
      if (request.operation === 'query') return service.query(request.input);
      if (request.operation === 'workAvailability') return service.submissionHints(request.workRefs);
      if (request.operation === 'events') return ledger.eventPage(request.conversationId, request.cursor, request.limit);
      assert.fail(request.operation);
    },
  }, join(runtime.config.workspace, 'organization.sqlite'));
  const id = 'planned', title = '修复录音按钮跳动';
  await runtime.saveMatter({ revision: 0, action: 'create', id, title, status: 'plan' });
  const view = async () => {
    const { matters } = await runtime.projectsMatters();
    assert.equal(matters.length, 1);
    assert.equal(matters[0].id, id);
    assert.equal(matters[0].title, title);
    return matters[0];
  };
  const submit = async (turnId, text, operation, selectedWorkRef, questionId) => {
    const results = [];
    f.setResponder(async ({ tools, signal }) => {
      const request = { operation, request: { quote: text, summary: text } };
      if (operation !== 'new') {
        const info = await tools.get('jarvis_work_query').execute({ operation: 'get', workRef: selectedWorkRef }, { signal });
        request.targetToken = info.targetToken;
        if (questionId) request.questionToken = questionId;
      }
      const tool = tools.get('jarvis_work_submit');
      results.push(await tool.execute(request, { signal }));
      if (operation === 'new' && selectedWorkRef) results.push(await tool.execute(request, { signal }));
      return ['已提交', '```jarvis-matter', JSON.stringify({ op: 'update', matterId: id, title: text }), '```'].join('\n');
    });
    await runtime.chat({ id: turnId, text, selectedWorkRef, selectedQuestionId: questionId }, () => {}, new AbortController().signal);
    const turn = runtime.store.turn(turnId);
    assert.equal(turn.status, 'complete', turn.error);
    assert.equal(turn.matterId, id);
    assert.equal(turn.gatewayReceipts.length, 1);
    const [receipt] = turn.gatewayReceipts;
    const predecessor = operation === 'new' ? selectedWorkRef : undefined;
    assert.deepEqual(results.map(r => r.status), predecessor ? ['queued', 'replayed'] : ['queued']);
    for (const result of results) assert.equal(result.predecessorWorkRef, predecessor);
    assert.equal(receipt.predecessorWorkRef, predecessor);
    assert.equal(ledger.command(receipt.commandId).command.predecessorWorkRef, predecessor);
    assert.equal(receipt.operation, operation);
    assert.equal((await view()).status, 'active');
    return receipt;
  };
  const accept = receipt => {
    const { command } = ledger.command(receipt.commandId);
    const ticket = { id: 'ticket-' + receipt.workRef, decisionId: 'decision', assignments: [], inputs: [], updatedAt: receipt.receivedAt };
    tickets.set(ticket.id, ticket);
    ledger.settle(command.id, { commandId: command.id, triggerId: command.triggerId, payloadHash: command.hash,
      outcome: 'applied', outcomeRevision: 1, ticketId: ticket.id, at: receipt.receivedAt });
    return ticket;
  };
  const block = async () => runtime.saveMatter({ revision: runtime.store.setting('projects-matters').revision,
    action: 'update', id, status: 'blocked' });
  assert.equal((await view()).activeWorkCanSubmit, false);
  const first = await submit('dispatch-first', '请按原计划下发', 'new');
  assert.equal((await view()).activeWorkCanSubmit, false);
  const old = accept(first);
  operations.length = 0;
  assert.equal((await view()).activeWorkCanSubmit, true);
  assert.deepEqual(operations, ['workAvailability']);
  old.ended = { by: 'human', outcome: 'stopped', at: first.receivedAt };
  assert.equal((await view()).activeWorkCanSubmit, false);
  await block();
  const next = await submit('dispatch-next', '确认继续工单 ' + first.workRef, 'new', first.workRef);
  assert.deepEqual((await view()).workRefs, [next.workRef, first.workRef]);
  assert.equal((await view()).activeWorkRef, next.workRef);
  assert.equal(ledger.works().length, 2);
  const current = accept(next);
  await block();
  await submit('dispatch-append', '补充平板场景', 'append', next.workRef);
  assert.match((await view()).shortSub, /已向后台工单追加说明/);
  current.attention = { id: 'question-1', question: '允许继续吗？' };
  await block();
  await submit('dispatch-answer', '同意，继续。', 'answer', next.workRef, current.attention.id);
  assert.match((await view()).shortSub, /已回复后台问题/);
  current.ended = { by: 'executor', outcome: 'completed', at: next.receivedAt };
  assert.equal((await view()).activeWorkCanSubmit, false);
});

async function batchFixture(t, { managed = false } = {}) {
  const f = dshPmFixture(t);
  const { runtime } = f;
  await runtime.ready();
  const identity = { deploymentId: managed ? 'root' : 'demo', principalId: 'local-user' };
  const directory = managed ? join(runtime.config.workspace, 'instances', 'root', 'state') : runtime.config.workspace;
  const ledger = new GatewayLedger(join(directory, 'jarvis-gateway.sqlite'), identity);
  t.after(() => ledger.close());
  const service = new GatewayService(ledger, { available: () => true, ticket: () => undefined, related: () => [] }, identity);
  if (managed) {
    runtime.getSystem = () => ({ rootDir: runtime.config.workspace });
    runtime.gateway.connectOrganization({
      async gateway(owner, request) {
        assert.equal(owner, 'root');
        if (request.operation === 'submit') {
          service.submit(request.input, request.origin);
          throw new Error('模拟交办后断开连接');
        }
        if (request.operation === 'events') return {
          ...ledger.eventPage(request.conversationId, request.cursor, request.limit), works: ledger.works(),
        };
        if (request.operation === 'workAvailability') return service.submissionHints(request.workRefs);
        assert.fail(request.operation);
      },
    }, join(runtime.config.workspace, 'organization.sqlite'));
    runtime.gateway.pause();
  } else f.ctx.get = name => name === 'jarvisGateway' ? service : undefined;
  runtime.refreshGatewayTools();
  const projectId = 'proj-demo';
  const ids = ['m-item-1', 'm-item-2', 'm-item-3'];
  let view = await runtime.saveProject({ revision: 0, action: 'create', id: projectId, name: '示例项目' });
  for (const id of [...ids, 'm-other']) {
    view = await runtime.saveMatter({ revision: view.revision, action: 'create', id, status: 'plan', projectId,
      title: '调整入口 ' + id, targetMilestone: '更新生产', acceptanceCriteria: '入口可以打开' });
  }
  const { conversationId, generation, dshSessionId: sessionId } = runtime.store.sessionBinding();
  const read = id => getMatterById(runtime.store, id).matter;
  const contextTagIds = ['proj:' + projectId, ...ids.map(id => 'matter:' + id)];
  const other = read('m-other');
  const dispatch = async afterSubmit => {
    const input = { id: 'dispatch-batch', text: '把这三项一起交给团队。', contextTagIds };
    f.setResponder(async ({ tools, signal }) => {
      await tools.get('jarvis_work_submit').execute({
        operation: 'new', request: { quote: input.text, summary: input.text },
      }, { signal });
      return afterSubmit?.() ?? '已提交。';
    });
    await runtime.chat(input, () => {}, new AbortController().signal);
    return runtime.store.turn(input.id);
  };
  const deliver = (event, assistant) => runtime.gateway.project({
    batchId: 'batch-demo', deliveryId: 'batch-demo:1', conversationId, generation, sessionId, events: [{ conversationId, ...event }],
  }, assistant);
  const assertDelivered = async workRef => {
    assert.equal((await runtime.projectsMatters()).matters.length, ids.length + 1);
    assert.deepEqual(read('m-other'), other);
    for (const id of ids) {
      const matter = read(id);
      assert.equal(matter.projectId, projectId);
      assert.equal(matter.conversationId, conversationId);
      assert.deepEqual(matter.workRefs, [workRef]);
      assert.equal(matter.activeWorkRef, workRef);
      assert.equal(matter.status, 'attention');
      assert.equal(matter.actionType, 'accept');
      assert.equal(matter.productionCheck.evidence, '检查记录 ' + id);
      assert.equal(matter.autoContinueCount, 0);
    }
  };
  return { runtime, ids, contextTagIds, conversationId, ledger, read, dispatch, deliver, assertDelivered };
}

function batchResult(workRef, manualReview, { legacy = false } = {}) {
  const reportRef = 'report-demo';
  const text = '入口均已上线，实测通过。';
  const summary = [text, ...manualReview.map(({ matterId }) => '生产实测 ' + JSON.stringify({
    matterId, version: 'v1', role: '普通用户', entry: '入口 ' + matterId, action: '打开页面',
    observed: '显示内容 ' + matterId, evidence: '检查记录 ' + matterId,
  }))].join('\n');
  if (legacy) return { kind: 'result', workRef, reportRef, text: summary };
  return { kind: 'result', workRef, reportRef, materialMode: 'pull', manualReview, text,
    officialReport: { workRef, reportRef, summary } };
}

for (const outcome of ['complete', 'failed', 'interrupted']) {
  test(`a committed batch survives chat status ${outcome} and each member gets its own production check`, async t => {
    const { runtime, ids, conversationId, ledger, read, dispatch, deliver, assertDelivered } = await batchFixture(t);
    if (outcome === 'interrupted') t.mock.timers.enable({ apis: ['setTimeout'] });
    const turn = await dispatch(() => {
      if (outcome === 'complete') return '已提交。\n```jarvis-matter\n{"op":"update","matterId":"m-other","status":"blocked"}\n```';
      if (outcome === 'interrupted') t.mock.timers.tick(Number(runtime.model().value.timeout) * 1000);
      throw new Error('模拟交办后回复中断');
    });
    assert.equal(turn.status, outcome);
    if (outcome === 'interrupted') assert.equal(turn.error, '回复超时，已停止');
    assert.equal(turn.assistant, outcome === 'complete' ? '已提交。' : '');
    assert.equal(turn.matterId, undefined);
    assert.equal(turn.gatewayReceipts.length, 1);
    const [{ workRef, commandId, requirementScopes }] = turn.gatewayReceipts;
    assert.equal(ledger.work(workRef).commandId, commandId);
    const { origin } = ledger.command(commandId).command;
    assert.equal(origin.userMessageId, turn.id);
    assert.deepEqual(requirementScopes, origin.userContext.requirementsBatch.map(requirementReceiptFor));
    assert.deepEqual(requirementScopes.map(row => row.matterId), ids);
    for (const id of ids) {
      const matter = read(id);
      assert.equal(matter.status, 'active');
      assert.equal(matter.conversationId, conversationId);
      assert.deepEqual(matter.workRefs, [workRef]);
      assert.equal(matter.activeWorkRef, workRef);
      assert.equal(matter.timeline.filter(row => row.workRef === workRef).length, 1);
      assert.deepEqual(matter.pendingVerificationWorkRefs, [workRef]);
    }
    const result = batchResult(workRef, requirementScopes);
    deliver(result, result.text);
    await assertDelivered(workRef);
    const delivered = ids.map(read);
    runtime.reconcile();
    deliver(result, result.text);
    assert.deepEqual(ids.map(read), delivered);
    assert.equal(ledger.works().length, 1);
  });
}

test('a shared delivery retries the entire revision and stays pending when all three writes conflict', async t => {
  const { runtime, ledger, ids, conversationId, dispatch, deliver, assertDelivered } = await batchFixture(t);
  const turn = await dispatch();
  const [{ workRef, requirementScopes }] = turn.gatewayReceipts;
  const event = batchResult(workRef, requirementScopes);
  const { store } = runtime;
  const original = store.setting('projects-matters');
  const save = store.save.bind(store);
  let conflicts = 3;
  const attempts = [];
  t.mock.method(store, 'save', (key, revision, value) => {
    if (key !== 'projects-matters') return save(key, revision, value);
    attempts.push(ids.map(id => value.matters.find(item => item.id === id).actionType));
    return save(key, conflicts-- > 0 ? revision - 1 : revision, value);
  });
  assert.throws(() => deliver(event, event.text), { status: 409 });
  assert.equal(attempts.length, 3);
  assert.deepEqual(store.setting('projects-matters'), original);
  assert.equal(store.turn('notification:batch-demo'), null);
  assert.ok(!ledger.deliveries(conversationId).some(row => row.state === 'projected'));
  conflicts = 1;
  deliver(event, event.text);
  assert.equal(attempts.length, 5);
  for (const statuses of attempts) assert.deepEqual(statuses, ['accept', 'accept', 'accept']);
  assert.equal(store.setting('projects-matters').revision, original.revision + 1);
  await assertDelivered(workRef);
  assert.equal(ledger.deliveries(conversationId).filter(row => row.state === 'projected').length, 1);
});

test('a late batch acknowledgement still binds the original selection after the timeout response', async t => {
  const { runtime, ids, read, dispatch, deliver, assertDelivered } = await batchFixture(t);
  const service = runtime.gateway.service();
  const submit = service.submit.bind(service);
  const committed = Promise.withResolvers(), reply = Promise.withResolvers();
  t.mock.method(service, 'submit', (command, origin) => {
    committed.resolve(submit(command, origin));
    return reply.promise;
  });
  runtime.config.lifecycleDrainTimeoutMs = 35;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = dispatch();
  const result = await Promise.race([committed.promise, chat]);
  const active = runtime.active;
  try {
    assert.equal(result.status, 'queued');
    t.mock.timers.tick(Number(runtime.model().value.timeout) * 1000);
    t.mock.timers.tick(runtime.config.lifecycleDrainTimeoutMs);
    const turn = await chat;
    assert.equal(turn.error, '回复超时，已停止');
    assert.equal(turn.gatewayReceipts, undefined);
    assert.equal(active.kind, 'draining');
  } finally {
    reply.resolve(result);
    await active?.done;
  }
  const turn = runtime.store.turn(active.turn.id);
  assert.equal(turn.status, 'interrupted');
  assert.equal(turn.gatewayReceipts[0].workRef, result.workRef);
  for (const id of ids) assert.equal(read(id).activeWorkRef, result.workRef);
  const event = batchResult(result.workRef, turn.gatewayReceipts[0].requirementScopes);
  deliver(event, event.text);
  await assertDelivered(result.workRef);
});

for (const mode of ['direct', 'adopted', 'mismatched']) {
  test(`lost batch acknowledgement checks the original gateway command and turn identity (${mode})`, async t => {
    const { runtime, ids, ledger, read, dispatch, deliver, assertDelivered } = await batchFixture(t);
    const before = ids.map(read);
    const service = runtime.gateway.service();
    const submit = service.submit.bind(service);
    t.mock.method(service, 'submit', (command, origin) => {
      submit(command, origin);
      throw new Error('交办已保存，返回结果前连接断开');
    });
    const turn = await dispatch();
    assert.equal(turn.status, 'failed');
    assert.equal(turn.gatewayReceipts, undefined);
    assert.deepEqual(ids.map(read), before);
    const [{ workRef, commandId }] = ledger.works();
    const { origin } = ledger.command(commandId).command;
    assert.equal(origin.userMessageId, turn.id);
    if (mode === 'mismatched') runtime.store.updateTurn({ ...turn, generation: turn.generation + 1, dshSessionId: 'other-session' });
    const result = batchResult(workRef, origin.userContext.requirementsBatch.map(requirementReceiptFor));
    if (mode === 'adopted') {
      // The same command is now reached through the organization's original delivery ledger.
      const stateDir = runtime.config.workspace;
      runtime.gateway.connectOrganization(undefined, join(stateDir, 'organization.sqlite'), { adoptedRoot: { stateDir, identity: service.identity } });
      runtime.gateway.pause();
      const { conversationId, generation, dshSessionId } = turn;
      const event = { ...result, id: 'batch-result', semanticKey: 'batch-result', conversationId, at: turn.createdAt, actionable: true };
      ledger.receiveEvent(event.id, event, event);
      const delivery = runtime.gateway.service().ledger.reserve(conversationId, generation, dshSessionId);
      runtime.gateway.project(delivery, result.text);
    } else deliver(result, result.text);
    assert.equal(service.submit.mock.callCount(), 1);
    const saved = runtime.store.turn(turn.id);
    assert.equal(saved.status, 'failed');
    if (mode === 'mismatched') {
      assert.deepEqual(ids.map(read), before);
      assert.equal(saved.gatewayReceipts, undefined);
    } else {
      await assertDelivered(workRef);
      assert.equal(saved.gatewayReceipts.length, 1);
      assert.equal(saved.gatewayReceipts[0].commandId, commandId);
      assert.deepEqual(saved.gatewayReceipts[0].requirementScopes, origin.userContext.requirementsBatch.map(requirementReceiptFor));
    }
  });
}

for (const mode of ['current', 'switched']) {
  test(`a timed-out batch survives cleared turns using only the committed command (${mode})`, async t => {
    const { runtime, ids, ledger, read, dispatch, assertDelivered } = await batchFixture(t);
    const service = runtime.gateway.service();
    const submit = service.submit.bind(service);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(service, 'submit', (command, origin) => {
      submit(command, origin);
      t.mock.timers.tick(Number(runtime.model().value.timeout) * 1000);
      throw new Error('交办记录已保存，等待回复超时');
    });
    const turn = await dispatch();
    t.mock.timers.reset();
    assert.equal(turn.status, 'interrupted');
    assert.equal(turn.gatewayReceipts, undefined);
    const [{ workRef, commandId }] = ledger.works();
    const { origin } = ledger.command(commandId).command;
    if (mode === 'switched') await runtime.clear();
    else runtime.store.clear();
    const { conversationId, generation, dshSessionId } = runtime.store.sessionBinding();
    assert.equal(generation, turn.generation + Number(mode === 'switched'));
    assert.deepEqual(runtime.store.turns(), []);
    for (const id of ids) assert.equal(read(id).activeWorkRef, null);
    const result = batchResult(workRef, origin.userContext.requirementsBatch.map(requirementReceiptFor));
    const event = { ...result, id: 'late-result', semanticKey: 'late-result', conversationId, at: turn.createdAt, actionable: true };
    ledger.receiveEvent(event.id, event, event);
    const delivery = ledger.reserve(conversationId, generation, dshSessionId);
    runtime.gateway.project(delivery, result.text);
    await assertDelivered(workRef);
    const delivered = ids.map(read);
    runtime.gateway.project(delivery, result.text);
    assert.deepEqual(ids.map(read), delivered);
    assert.equal(runtime.store.turn(turn.id), null);
    assert.deepEqual(runtime.store.turns().map(row => row.source), ['gateway']);
    assert.equal(service.submit.mock.callCount(), 1);
  });
}

test('clearing the chat preserves an interrupted tagged batch even without a readable command', async t => {
  const { runtime, ids, read, contextTagIds, conversationId, assertDelivered } = await batchFixture(t);
  const { generation, dshSessionId } = runtime.store.sessionBinding();
  const tags = resolveContextTagsSnapshotSync(runtime.store, contextTagIds);
  const workRef = 'JW-batch004';
  const createdAt = new Date().toISOString();
  const turn = { id: 'legacy-batch', source: 'user', user: '一起处理。', conversationId, generation, dshSessionId,
    status: 'interrupted', createdAt, ...tags,
    gatewayReceipts: [{ operation: 'new', workRef, status: 'queued', receivedAt: createdAt, commandId: 'batch-command' }] };
  runtime.store.addTurn(turn);
  const scopes = runtime.gateway.extractUserContext(turn).requirementsBatch.map(requirementReceiptFor);
  const saved = runtime.store.setting('projects-matters');
  const conflict = t.mock.method(runtime.store, 'save', () => { throw Object.assign(new Error('事项已变化'), { status: 409 }); });
  await assert.rejects(runtime.clear(), { status: 409 });
  assert.equal(runtime.store.pendingSessionSwitch().phase, 'binding-committed');
  assert.deepEqual(runtime.store.turn(turn.id), turn);
  assert.deepEqual(runtime.store.setting('projects-matters'), saved);
  conflict.mock.restore();
  await runtime.resumeSessionSwitch();
  assert.deepEqual(runtime.store.turns(), []);
  for (const id of ids) assert.equal(read(id).activeWorkRef, workRef);
  const binding = runtime.store.sessionBinding();
  const result = batchResult(workRef, scopes, { legacy: true });
  const response = ['已上线，请验收。', '```jarvis-matter', '{"op":"update","status":"done","acceptanceChecks":["入口可以打开"]}', '```'].join('\n');
  runtime.gateway.project({ batchId: 'late-batch', deliveryId: 'late-batch:1', conversationId,
    generation: binding.generation, sessionId: binding.dshSessionId, events: [{ ...result, conversationId }] }, response);
  await assertDelivered(workRef);
  assert.equal(runtime.store.turn(turn.id), null);
});

test('a command without its chat turn needs the original session and unchanged verified scope', async t => {
  const { runtime, ledger, conversationId, dispatch } = await batchFixture(t);
  const service = runtime.gateway.service();
  const submit = service.submit.bind(service);
  t.mock.method(service, 'submit', (command, origin) => {
    submit(command, origin);
    throw new Error('交办后连接中断');
  });
  await dispatch();
  const [{ workRef, commandId }] = ledger.works();
  const saved = ledger.command(commandId);
  await runtime.clear();
  for (const change of [
    origin => { origin.sessionId = 'unrelated'; },
    origin => { origin.generation++; },
    origin => { origin.userContext.requirementsBatch[0].matterId = 'm-other'; },
    origin => { origin.source = 'background'; },
  ]) {
    const record = structuredClone(saved);
    change(record.command.origin);
    const mock = t.mock.method(ledger, 'command', () => record);
    assert.equal(runtime.dispatchFromLedger(ledger, workRef, conversationId, () => assert.fail('不能使用来源不明的交办记录')), undefined);
    mock.mock.restore();
  }
  assert.deepEqual(runtime.store.turns(), []);
});

for (const cleared of [false, true]) {
  test(`an imported notification can recover an interrupted dispatch from the original organization ledger (cleared: ${cleared})`, async t => {
    const { runtime, ledger, dispatch, assertDelivered } = await batchFixture(t, { managed: true });
    const turn = await dispatch();
    assert.equal(turn.gatewayReceipts, undefined);
    const [{ workRef, commandId }] = ledger.works();
    const { origin } = ledger.command(commandId).command;
    const result = batchResult(workRef, origin.userContext.requirementsBatch.map(requirementReceiptFor));
    if (cleared) await runtime.clear();
    const { conversationId, generation, dshSessionId } = runtime.store.sessionBinding();
    const event = { ...result, id: 'imported-result', semanticKey: 'imported-result', conversationId, at: turn.createdAt, actionable: true };
    ledger.receiveEvent(event.id, event, event);
    const service = runtime.gateway.service();
    await service.sync();
    const delivery = service.ledger.reserve(conversationId, generation, dshSessionId);
    const getSystem = runtime.getSystem;
    runtime.getSystem = () => ({ rootDir: join(runtime.config.workspace, 'unavailable') });
    assert.throws(() => runtime.gateway.project(delivery, result.text), /暂时无法核对原交办记录/);
    assert.equal(runtime.store.turn('notification:' + delivery.batchId), null);
    assert.equal(service.ledger.deliveries(conversationId).some(item => item.state === 'projected'), false);
    runtime.getSystem = getSystem;
    runtime.gateway.project(delivery, result.text);
    await assertDelivered(workRef);
    if (cleared) assert.equal(runtime.store.turn(turn.id), null);
    else assert.equal(runtime.store.turn(turn.id).gatewayReceipts[0].commandId, commandId);
    assert.equal(ledger.works().length, 1);
  });
}

for (const via of ['contextTags', 'requirementScopes']) {
  test(`background delivery recovers a missed batch projection from the original turn's ${via}`, async t => {
    const { runtime, contextTagIds, conversationId, deliver, assertDelivered } = await batchFixture(t);
    const { generation, dshSessionId } = runtime.store.sessionBinding();
    const turn = { id: 'interrupted-batch', source: 'user', conversationId, generation, dshSessionId,
      user: '请一起处理。', assistant: '', status: 'interrupted', createdAt: new Date().toISOString() };
    const tags = resolveContextTagsSnapshotSync(runtime.store, contextTagIds);
    const scopes = runtime.gateway.extractUserContext({ ...turn, ...tags }).requirementsBatch.map(requirementReceiptFor);
    const workRef = 'JW-batch001';
    const receipt = { operation: 'new', status: 'queued', workRef, commandId: 'batch-command', receivedAt: turn.createdAt };
    // A restart after the receipt was saved but before the matter transaction. Older turns have only tags.
    if (via === 'contextTags') Object.assign(turn, tags);
    else receipt.requirementScopes = scopes;
    runtime.store.addTurn({ ...turn, gatewayReceipts: [receipt] });
    runtime.store.addTurn({ ...turn, id: 'later-control', ...resolveContextTagsSnapshotSync(runtime.store, ['matter:m-other']),
      gatewayReceipts: [{ ...receipt, operation: 'append', commandId: 'later-command' }] });
    const result = batchResult(workRef, scopes, { legacy: via === 'contextTags' });
    const directive = { op: 'update', status: 'done', matterIds: ['m-other'], acceptanceChecks: ['入口可以打开'] };
    deliver(result, ['已上线，请验收。', '```jarvis-matter', JSON.stringify(directive), '```'].join('\n'));
    await assertDelivered(workRef);
  });
}

test('reconcile restores a committed batch without native reply events and never applies a partial directive', async t => {
  const { runtime, ids, contextTagIds, conversationId, read } = await batchFixture(t);
  const { generation, dshSessionId } = runtime.store.sessionBinding();
  const other = read('m-other');
  const workRef = 'JW-batch003';
  runtime.store.addTurn({ id: 'missed-batch', source: 'user', conversationId, generation, dshSessionId,
    ...resolveContextTagsSnapshotSync(runtime.store, contextTagIds),
    user: '一起处理。', assistant: '```jarvis-matter\n{"op":"update","matterId":"m-other","status":"blocked"}\n```',
    status: 'interrupted', gatewayReceipts: [{ operation: 'new', workRef, commandId: 'batch-command', status: 'queued' }] });
  runtime.reconcile();
  for (const id of ids) {
    assert.equal(read(id).status, 'active');
    assert.deepEqual(read(id).workRefs, [workRef]);
  }
  assert.deepEqual(read('m-other'), other);
  const saved = runtime.store.setting('projects-matters');
  runtime.reconcile();
  assert.deepEqual(runtime.store.setting('projects-matters'), saved);
  assert.equal(runtime.store.turn('missed-batch').status, 'interrupted');
  assert.equal(runtime.store.turn('missed-batch').assistant, '');
});

test('a background directive cannot recover a batch from an unrelated, denied or non-user turn', async t => {
  const { runtime, ids, contextTagIds, conversationId, read, deliver } = await batchFixture(t);
  const before = ids.map(read);
  const workRef = 'JW-batch002';
  const tags = resolveContextTagsSnapshotSync(runtime.store, contextTagIds);
  const receipt = { operation: 'new', status: 'queued', workRef, commandId: 'unrelated-command' };
  const base = { source: 'user', conversationId, ...tags, user: '一起处理。', assistant: '', status: 'interrupted' };
  runtime.store.addTurn({ ...base, id: 'other-conversation', conversationId: 'another', gatewayReceipts: [receipt] });
  runtime.store.addTurn({ ...base, id: 'other-reference', selectedWorkRef: workRef, gatewayReceipts: [{ ...receipt, workRef: 'JW-other' }] });
  runtime.store.addTurn({ ...base, id: 'denied-order', gatewayReceipts: [{ ...receipt, status: 'denied' }] });
  runtime.store.addTurn({ ...base, id: 'machine-turn', source: 'gateway', role: 'assistant', gatewayReceipts: [receipt] });
  deliver({ kind: 'result', workRef, text: '已交付。' },
    ['请验收。', '```jarvis-matter', JSON.stringify({ op: 'update', matterIds: ids, status: 'done' }), '```'].join('\n'));
  assert.deepEqual(ids.map(read), before);
});

test('DSH projects new dispatch metadata without changing Gateway replay and settles a read-only pull response', async t => {
  const f = dshPmFixture(t);
  const { runtime } = f;
  await runtime.ready();
  const identity = { deploymentId: 'root', principalId: 'local-user' };
  const ledger = new GatewayLedger(join(runtime.config.workspace, 'inquiries.sqlite'), identity);
  t.after(() => ledger.close());
  const service = new GatewayService(ledger, { available: () => true, ticket: () => undefined, related: () => [] }, identity);
  runtime.gateway.service = () => service;
  runtime.refreshGatewayTools();
  await mutateProject(runtime.store, { revision: 0, action: 'create', id: 'sample', name: '示例应用 APP' });
  const text = '去问一下';
  const summary = '向 SAMPLE 研发管理部确认示例应用 APP（仓库 org/sample-app，生产 https://app.example.test）近期情况：1) 近期已合并/发布的代码清单...';
  const results = [];
  f.setResponder(async ({ tools, signal }) => {
    const tool = tools.get('jarvis_work_submit');
    const command = { operation: 'new', request: { quote: text, summary } };
    results.push(await tool.execute({ ...command, workKind: 'inquiry' }, { signal }));
    results.push(await tool.execute(command, { signal }));
    return '已向研发管理部询问。';
  });
  await runtime.chat({ id: 'daily-inquiry', text }, () => {}, new AbortController().signal);
  const turn = runtime.store.turn('daily-inquiry');
  assert.equal(turn.status, 'complete', turn.error);
  assert.deepEqual(results.map(r => r.status), ['queued', 'replayed']);
  assert.equal(ledger.works().length, 1);
  assert.equal(turn.gatewayReceipts.length, 1);
  const [{ workRef, workKind }] = turn.gatewayReceipts;
  assert.equal(workKind, 'inquiry');
  assert.deepEqual(turn.matterSummary, { id: turn.matterId, title: '向 SAMPLE 研发管理部确认示例应用 APP 近期情况',
    projectId: 'sample', status: 'active', actionType: null, kind: 'inquiry' });
  const binding = runtime.store.sessionBinding();
  const failed = runtime.gateway.project({
    batchId: 'inquiry-failed', deliveryId: 'inquiry-failed:1', conversationId: binding.conversationId,
    generation: binding.generation, sessionId: binding.dshSessionId,
    events: [{ workRef, kind: 'result', materialMode: 'pull', text: '清单已交回',
      verifications: [{ matterId: turn.matterId, outcome: 'passed' }, { outcome: 'failed' }] }],
  }, '研发管理部已回复。');
  assert.equal(failed.matterSummary.status, 'active');
  assert.equal(getMatterById(runtime.store, turn.matterId).matter.doneAt, null);
  const answer = runtime.gateway.project({
    batchId: 'inquiry-result', deliveryId: 'inquiry-result:1', conversationId: binding.conversationId,
    generation: binding.generation, sessionId: binding.dshSessionId,
    events: [{ workRef, kind: 'result', materialMode: 'pull', verification: { matterId: turn.matterId, outcome: 'passed' },
      text: '近期发布清单已核实。' }],
  }, '研发管理部已回复近期发布清单。');
  assert.deepEqual(answer.matterSummary, { ...turn.matterSummary, status: 'done' });
  const [matter] = (await runtime.projectsMatters()).matters;
  assert.equal(matter.kind, 'inquiry');
  assert.equal(matter.targetMilestone, '');
  assert.equal(matter.shortSub, answer.assistant);
  assert.ok(matter.doneAt);
  assert.equal(matter.timeline[0].text, '已收到答复，仅查询的事项已自动结束');
});

test('DSH matter receipts validate legacy predecessor hints and exclude denied submissions', async t => {
  const f = dshPmFixture(t);
  const { runtime } = f;
  await runtime.ready();
  runtime.gateway.service = () => ({
    ledger: { deliveries: () => [], pendingCount: () => 0 },
    query: () => ({ items: [] }),
    submit: (_input, origin) => origin.userMessageId === 'legacy-denied'
      ? { status: 'denied', reason: '未获授权' }
      : { status: 'queued', commandId: origin.userMessageId, workRef: 'JW-' + origin.userMessageId, receivedAt: origin.at },
  });
  runtime.refreshGatewayTools();
  f.setResponder(async ({ tools, signal }) => {
    await tools.get('jarvis_work_submit').execute({ operation: 'new', request: { quote: '继续', summary: '继续' } }, { signal });
    return '已核对';
  });
  for (const [id, selectedWorkRef] of [['legacy-valid', 'JW-old'], ['legacy-bad', 'JW-a/b'],
    ['legacy-self', 'JW-legacy-self'], ['legacy-denied', 'JW-old']]) {
    await runtime.chat({ id, text: '继续', selectedWorkRef }, () => {}, new AbortController().signal);
    const turn = runtime.store.turn(id);
    assert.equal(turn.status, 'complete');
    if (id === 'legacy-denied') assert.equal(turn.gatewayReceipts, undefined);
    else assert.equal(turn.gatewayReceipts[0].predecessorWorkRef, id === 'legacy-valid' ? 'JW-old' : undefined);
  }
});

test('a question without event text keeps its identity and asks for a reply even if the background reports completion', async t => {
  const { runtime } = dshPmFixture(t);
  await runtime.ready();
  const ledger = new GatewayLedger(join(runtime.config.workspace, 'question.sqlite'), { deploymentId: 'root', principalId: 'local-user' });
  t.after(() => ledger.close());
  runtime.gateway.service = () => ({ ledger });
  const binding = runtime.store.sessionBinding();
  const workRef = 'JW-abc123456789';
  const notification = runtime.gateway.project({
    batchId: 'batch-question', deliveryId: 'batch-question:1',
    conversationId: binding.conversationId, generation: binding.generation, sessionId: binding.dshSessionId,
    events: [{ workRef, kind: 'question', attentionId: 'q-pm-1' }],
  }, '团队需要确认接口参数，请在回复后继续。\n```jarvis-matter\n{"op":"update","status":"done"}\n```');
  assert.equal(notification.assistant, '团队需要确认接口参数，请在回复后继续。');
  assert.equal(ledger.deliveries(binding.conversationId)[0].state, 'projected');
  assert.ok(notification.matterId);
  const { matter } = getMatterById(runtime.store, notification.matterId);
  assert.equal(matter.status, 'attention');
  assert.equal(matter.actionType, 'clarify');
  assert.equal(matter.needAction, '团队正在等你回答问题，请到对话中回复。');
  assert.equal(matter.activeQuestionId, 'q-pm-1');
  assert.equal(matter.activeWorkRef, workRef);
  assert.deepEqual(matter.workRefs, [workRef]);
  assert.deepEqual(matter.acceptanceChecks, []);
  assert.equal(matter.doneAt, null);
});

test('DSH /api/projects-matters enforces login + CSRF, prompt isolation, background rules & safe lazy audit', async t => {
  const f = dshPmFixture(t, {
    directoryData: {
      configured: true,
      rootId: 'root',
      revision: 3,
      organizations: [
        { id: 'root', parentId: null, name: '集团中枢', phase: 'running', routing: { status: 'self' } },
        { id: 'dept-sample', parentId: 'root', name: 'SAMPLE-研发管理部', phase: 'running', routing: { candidate: true, available: true, status: 'ready' } },
        { id: 'child-qa', parentId: 'dept-sample', name: '质量子组', phase: 'stopped', routing: { status: 'not-target' } },
      ],
    },
  });
  await f.listen();

  // Auth & CSRF guards
  assert.equal((await f.api('/api/projects-matters', { headers: { 'x-test-login': 'no' } })).status, 401);
  assert.equal((await f.api('/api/projects-matters/projects', { method: 'PUT', headers: { 'x-jarvis-csrf': 'wrong' }, input: { revision: 0, action: 'create', name: 'SAMPLE' } })).status, 403);

  const st = await f.api('/api/state');
  assert.equal(st.value.projectsMatters, true);

  // Seed a project via API (direct-child organizations exposed, grandchildren excluded)
  const created = await f.api('/api/projects-matters/projects', {
    method: 'PUT',
    input: { revision: 0, action: 'create', id: 'proj-sample', name: 'SAMPLE', defaultOrgId: 'dept-sample', guardrails: '不合并 main' },
  });
  assert.equal(created.status, 200);
  assert.deepEqual(created.value.organizations.map(o => o.id), ['dept-sample']);

  // Settings prompt view/preview MUST NOT leak active-turn Projects & Matters protocol
  const settingsView = await f.runtime.prompts();
  assert.doesNotMatch(settingsView.effectiveText, /jarvis-matter/);
  const previewView = await f.runtime.previewPrompts({ text: '定制角色' });
  assert.doesNotMatch(previewView.effectiveText, /jarvis-matter/);

  // Active user turn injects protocol, preserves pure user text in content[0], extracts & strips directive
  const captured = [];
  f.setResponder(async ({ input }) => {
    captured.push({ system: f.compose(), content: input.content });
    return '已收到，准备方案给你。\n```jarvis-matter\n{"op":"upsert","projectId":"proj-sample","title":"平板输入适配","workRefs":["JW-FAKE-IGNORED"],"status":"attention","actionType":"decide","needAction":"怎么推进？","options":[{"title":"提交待审 PR","recommended":true}]}\n```';
  });

  await f.runtime.chat({
    id: 'dsh-pm-turn-1',
    text: '平板上打字不便，帮我推进',
    contextTagIds: ['proj:proj-sample'],
  }, () => {}, new AbortController().signal);

  assert.equal(captured.length, 1);
  assert.match(captured[0].system, /仅集团贾维斯（root）负责维护用户的「项目与事项」视图/);
  assert.match(captured[0].system, /```jarvis-matter/);
  assert.equal(captured[0].content[0].text, '平板上打字不便，帮我推进');
  assert.match(captured[0].content[1].text, /当前项目 · SAMPLE/);

  const savedTurn = f.runtime.store.turn('dsh-pm-turn-1');
  assert.equal(savedTurn.assistant, '已收到，准备方案给你。');
  assert.ok(savedTurn.matterId);
  assert.deepEqual(getMatterById(f.runtime.store, savedTurn.matterId).matter.workRefs, []);

  // RSI research turns skip matter protocol injection even during execution
  const obs = createHash('sha256').update('dsh-rsi').digest('hex');
  f.setResponder(async () => {
    captured.push({ rsiSystem: f.compose() });
    return 'RSI reply';
  });
  await f.runtime.chat({ id: 'dsh-rsi-turn-1', text: `[RSI-RESEARCH/${obs}]\nrun checks` }, () => {}, new AbortController().signal);
  assert.doesNotMatch(captured[1].rsiSystem, /jarvis-matter/);

  // Connect gateway service mock cleanly, then verify background gateway snapshot preserves ["jarvis_work_query"]
  const binding = f.runtime.store.sessionBinding();
  const fakeLedger = { deliveries: () => [], saveDelivery() {}, pendingCount: () => 0 };
  const fakeService = { query: () => ({ items: [] }), submit: () => ({ status: 'queued' }), ledger: fakeLedger };
  f.runtime.gateway.service = () => fakeService;
  f.runtime.refreshGatewayTools();

  const bgSnapshot = f.runtime.promptSettings.snapshot('background');
  assert.match(bgSnapshot.effectiveText, /\["jarvis_work_query"\]/);
  const bgPrepared = await f.runtime.promptSettings.prepare(bgSnapshot, f.runtime.agent, { turn: { source: 'gateway' }, kind: 'background' });
  assert.match(bgPrepared.effectiveText, /\["jarvis_work_query"\]/);
  assert.match(bgPrepared.effectiveText, /当前为后台反馈轮次约束/);
  const doneDirective = '\n```jarvis-matter\n{"op":"update","status":"done"}\n```';
  const delivery = {
    batchId: 'batch-pm-1',
    deliveryId: 'batch-pm-1:1',
    conversationId: binding.conversationId,
    generation: binding.generation,
    sessionId: binding.dshSessionId,
    events: [{ workRef: 'JW-abc123456789', kind: 'result', text: '测试报告已交付，请验收。' }],
  };
  const notifTurn = f.runtime.gateway.project(
    delivery,
    '测试报告已交付，请验收。' + doneDirective,
  );
  assert.equal(notifTurn.assistant, '测试报告已交付，请验收。');
  assert.ok(notifTurn.matterId);
  const bgMatter = getMatterById(f.runtime.store, notifTurn.matterId).matter;
  assert.equal(bgMatter.status, 'attention', 'background directive done coerced to attention/accept');
  assert.equal(bgMatter.actionType, 'accept');
  assert.deepEqual(bgMatter.workRefs, ['JW-abc123456789']);
  assert.equal(bgMatter.activeQuestionId, null);
  assert.equal(bgMatter.doneAt, null);

  // A pending question cannot become a delivery even with the same terminal directive.
  const questionTurn = f.runtime.gateway.project({
    ...delivery, batchId: 'batch-pm-2', deliveryId: 'batch-pm-2:1',
    events: [{ workRef: 'JW-def123456789', kind: 'question', attentionId: 'q-pm-1', text: '请确认接口参数。' }],
  }, '团队需要确认接口参数，请在回复后继续。' + doneDirective);
  assert.equal(questionTurn.assistant, '团队需要确认接口参数，请在回复后继续。');
  assert.ok(questionTurn.matterId);
  assert.notEqual(questionTurn.matterId, notifTurn.matterId);
  const question = getMatterById(f.runtime.store, questionTurn.matterId).matter;
  assert.equal(question.status, 'attention');
  assert.equal(question.actionType, 'clarify');
  assert.equal(question.activeQuestionId, 'q-pm-1');
  assert.equal(question.activeWorkRef, 'JW-def123456789');
  assert.deepEqual(question.workRefs, ['JW-def123456789']);
  assert.equal(question.needAction, '请确认接口参数。');
  assert.deepEqual(question.acceptanceChecks, []);
  assert.equal(question.doneAt, null);
  assert.deepEqual(getMatterById(f.runtime.store, notifTurn.matterId).matter, bgMatter);

  // Lazy /audit aggregates verified ticket info + valid artifact URLs only (strips javascript: links)
  const auditRes = await f.api(`/api/projects-matters/matters/${encodeURIComponent(notifTurn.matterId)}/audit`);
  assert.equal(auditRes.status, 200);
  assert.equal(auditRes.value.tickets.length, 1);
  assert.equal(auditRes.value.tickets[0].traceId, 'work:root:JW-abc123456789');
  assert.equal(auditRes.value.tickets[0].status, '已完成');
  assert.match(auditRes.value.tickets[0].summary, /^需求 /);
  assert.equal(auditRes.value.files.length, 1);
  assert.equal(auditRes.value.files[0].title, '合法报告');

  // After conversation reset (tasks.detail 404), matterAudit falls back cleanly to detailByRef
  f.setFailDetail(true);
  const fallbackAuditRes = await f.api(`/api/projects-matters/matters/${encodeURIComponent(notifTurn.matterId)}/audit`);
  f.setFailDetail(false);
  assert.equal(fallbackAuditRes.status, 200);
  assert.equal(fallbackAuditRes.value.tickets.length, 1);
  assert.equal(fallbackAuditRes.value.tickets[0].status, '已完成');
  assert.equal(fallbackAuditRes.value.tickets[0].summary, '跨会话回退摘要 JW-abc123456789');
  assert.equal(fallbackAuditRes.value.files.length, 1);
  assert.equal(fallbackAuditRes.value.files[0].title, '合法报告');

  // Verify static assets projects-matters.js / projects-matters.css served under strict CSP
  const pmJs = await new Promise((resolve, reject) => {
    f.request('/projects-matters.js', {}, res => {
      let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, csp: res.headers['content-security-policy'], body }));
    }).on('error', reject).end();
  });
  assert.equal(pmJs.status, 200);
  assert.match(pmJs.csp, /script-src 'self'/);
  assert.match(pmJs.body, /window\.jarvisProjectsMatters/);
});

test('runtime & gateway resilience: malformed directives (B1) and reconcile crash recovery (M5)', async t => {
  const f = await dshPmFixture(t);
  await f.listen();

  // B1 user chat() with malformed directive fields still completes cleanly without stalling
  f.setResponder(async () => '已完成梳理。\n```jarvis-matter\n{"op":"upsert","title":"容错单","status":"attention","actionType":"decide","options":["bad"],"acceptanceChecks":[123]}\n```');
  await f.runtime.chat({ id: 'dsh-b1-user', text: '创建一个容错事项' }, () => {}, new AbortController().signal);
  const b1Turn = f.runtime.store.turn('dsh-b1-user');
  assert.equal(b1Turn.status, 'complete');
  assert.equal(b1Turn.assistant, '已完成梳理。');
  assert.ok(b1Turn.matterId);

  // B1 gateway.project() with malformed options completes delivery projection cleanly
  const binding = f.runtime.store.sessionBinding();
  const savedDeliveries = [];
  const fakeLedger = { deliveries: () => [], saveDelivery: d => savedDeliveries.push(d), pendingCount: () => 0 };
  f.runtime.gateway.service = () => ({ query: () => ({ items: [] }), submit: () => ({ status: 'queued' }), ledger: fakeLedger });
  f.runtime.refreshGatewayTools();

  const b1Notif = f.runtime.gateway.project(
    {
      batchId: 'batch-b1-1',
      deliveryId: 'batch-b1-1:1',
      conversationId: binding.conversationId,
      generation: binding.generation,
      sessionId: binding.dshSessionId,
      events: [{ workRef: 'JW-b1-notif-1', kind: 'progress' }],
    },
    '后台进度说明。\n```jarvis-matter\n{"op":"update","status":"attention","options":["bad"]}\n```',
  );
  assert.equal(b1Notif.assistant, '后台进度说明。');
  assert.equal(savedDeliveries.length, 1);

  // M5 reconcile() crash recovery extracts & persists jarvis-matter when a recovered turn transitions to complete
  const events = f.runtime.agent.session.snapshotEvents();
  const nextSeq = events.length;
  const turnNum = events.filter(e => e.type === 'turn/start').length + 1;
  const recTurn = {
    id: 'dsh-reconcile-1',
    role: 'user',
    source: 'user',
    conversationId: binding.conversationId,
    generation: binding.generation,
    dshSessionId: f.runtime.agent.id,
    dshStartSeq: nextSeq,
    requestId: 'rec-req-1',
    user: '恢复未落盘事项',
    assistant: '',
    status: 'interrupted',
    error: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  f.runtime.store.addTurn(recTurn);
  events.push(
    { seq: nextSeq, type: 'turn/start', data: { turn: turnNum } },
    { seq: nextSeq + 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: 'rec-req-1' } } },
    { seq: nextSeq + 2, type: 'assistant/message', data: { turn: turnNum, message: { content: [{ type: 'text', text: '崩溃恢复完成。\n```jarvis-matter\n{"op":"upsert","title":"崩溃恢复出的事项"}\n```' }] } } },
    { seq: nextSeq + 3, type: 'turn/end', data: { turn: turnNum, reason: { kind: 'completed' } } },
  );

  f.runtime.reconcile();
  const reconciled = f.runtime.store.turn('dsh-reconcile-1');
  assert.equal(reconciled.status, 'complete');
  assert.equal(reconciled.assistant, '崩溃恢复完成。');
  assert.ok(reconciled.matterId);
  assert.equal(getMatterById(f.runtime.store, reconciled.matterId).matter.title, '崩溃恢复出的事项');

  // Context tags & involvement='auto' propagate via gateway.submit and live saveMatter toggle (skipping completed workRefs and negated phrases)
  assert.equal(detectExplicitInvolvementIntent('不要你直接定，先问我'), 'deep');
  assert.equal(detectExplicitInvolvementIntent('别切托管，我要重点参与'), 'deep');
  assert.equal(detectExplicitInvolvementIntent('不能全权定夺'), undefined);
  for (const text of ['请解释托管少打扰是什么意思？', '我不想切为托管', '他提到“你直接定”', '切为托管吗', '我不允许你直接定', '我不同意切为托管', '请修复托管少打扰按钮']) {
    assert.notEqual(detectExplicitInvolvementIntent(text), 'auto');
  }
  assert.equal(detectExplicitInvolvementIntent('退出托管'), 'deep');
  assert.equal(detectExplicitInvolvementIntent('不要先问我，你直接定'), 'auto');

  const submittedCalls = [];
  const statusesByRef = new Map([
    ['JW-done-old', 'completed'],
    ['JW-auto-prop-1', { stage: 'working' }],
  ]);
  f.runtime.gateway.service = () => ({
    query: ({ workRef }) => ({ workRef, status: statusesByRef.get(workRef) ?? { stage: 'working' }, canSubmit: true, targetToken: `tok:${workRef}` }),
    submit: (input, originArg) => {
      submittedCalls.push({ input, origin: originArg });
      return { status: 'queued', commandId: `jc_${submittedCalls.length}`, workRef: 'JW-auto-prop-1', receivedAt: new Date().toISOString() };
    },
    ledger: fakeLedger,
  });
  f.runtime.refreshGatewayTools();
  await f.runtime.saveContextTags({
    revision: 0,
    categories: [{ id: 'cat-mode', name: '处理方式', color: 'violet', desc: '测试' }],
    tags: [{ id: 'tag-prod', categoryId: 'cat-mode', name: '推进到生产', pinned: true, contextText: '直接合并PR并更新生产' }],
    orgNotes: {},
  });
  f.setResponder(async ({ tools, signal }) => {
    const res = await tools.get('jarvis_work_submit').execute(
      { operation: 'new', request: { quote: '不要你直接定，先问我；修一下录音图标跳动', summary: '交由研发管理部修复' } },
      { signal },
    );
    assert.equal(res.status, 'queued');
    return '已立项交办。\n```jarvis-matter\n{"op":"upsert","title":"修复录音图标","targetMilestone":"更新生产","activeWorkRef":"JW-done-old","workRefs":["JW-auto-prop-1","JW-done-old"],"status":"active"}\n```';
  });
  await f.runtime.chat(
    { id: 'dsh-auto-turn-1', text: '不要你直接定，先问我；修一下录音图标跳动', contextTagIds: ['tag-prod'] },
    () => {},
    new AbortController().signal,
  );
  assert.equal(submittedCalls.length, 1);
  assert.equal(submittedCalls[0].origin.userContext.tags[0].name, '推进到生产');
  assert.equal(submittedCalls[0].origin.userContext.tags[0].contextText, '直接合并PR并更新生产');
  assert.equal(submittedCalls[0].origin.userContext.involvement, undefined, 'negated phrase must never grant involvement=auto');

  const autoTurn = f.runtime.store.turn('dsh-auto-turn-1');
  assert.ok(autoTurn.matterId);
  const pmBefore = await f.runtime.projectsMatters();
  await f.runtime.saveMatter({ revision: pmBefore.revision, action: 'update', id: autoTurn.matterId, involvement: 'auto' });
  assert.equal(submittedCalls.length, 2, 'switching involvement to auto skips completed workRef and appends only to live workRef');
  assert.equal(submittedCalls[1].input.operation, 'append');
  assert.equal(submittedCalls[1].origin.selectedWorkRef, 'JW-auto-prop-1');
  assert.match(submittedCalls[1].origin.userMessageId, /:JW-auto-prop-1$/);
  assert.equal(submittedCalls[1].origin.userContext.involvement, 'auto');
  assert.equal(submittedCalls[1].origin.userContext.targetMilestone, '更新生产');

  // Direct maintenance via jarvis_projects_write / jarvis_projects_read in genuine user chat turn + HTTP /api/projects-matters/trash
  f.setResponder(async ({ agent, tools, signal }) => {
    const writeRes = await tools.get('jarvis_projects_write').execute({
      operations: [
        { op: 'create_project', id: 'proj-native', name: '助手托管项目', mode: 'external', goal: '测试对话维护', groups: ['待办'] },
        { op: 'create_matter', id: 'm-native-1', projectId: 'proj-native', group: '待办', status: 'active', title: '对话创建事项' },
      ],
    }, { agent, signal });
    assert.equal(writeRes.ok, true);
    const delMatterRes = await tools.get('jarvis_projects_write').execute({
      op: 'delete_matter',
      matterId: 'm-native-1',
      reason: '测试进回收站',
    }, { agent, signal });
    assert.equal(delMatterRes.results[0].deleted, true);
    assert.ok(delMatterRes.results[0].trashId);
    const readRes = await tools.get('jarvis_projects_read').execute({ view: 'trash' }, { agent, signal });
    assert.equal(readRes.trashCount, 1);
    return '已创建项目并将测试事项移入回收站。';
  });
  await f.runtime.chat({ id: 'dsh-native-pm-1', text: '帮我新建项目并删掉测试事项' }, () => {}, new AbortController().signal);
  const midState = await f.api('/api/projects-matters');
  assert.equal(midState.status, 200);
  assert.ok(midState.value.projects.some(p => p.id === 'proj-native'));
  assert.equal(midState.value.matters.some(m => m.id === 'm-native-1'), false);
  assert.equal(midState.value.trash.length, 1);

  // Restore deleted matter via HTTP PUT /api/projects-matters/trash
  const trashRestoreHttp = await f.api('/api/projects-matters/trash', {
    method: 'PUT',
    input: { revision: midState.value.revision, action: 'restore', trashId: midState.value.trash[0].id },
  });
  assert.equal(trashRestoreHttp.status, 200);
  assert.equal(trashRestoreHttp.value.trash.length, 0);
  const restoredNativeMatter = trashRestoreHttp.value.matters.find(m => m.id === 'm-native-1');
  assert.ok(restoredNativeMatter);
  assert.equal(restoredNativeMatter.projectId, 'proj-native');
  assert.equal(restoredNativeMatter.group, '待办');
});
