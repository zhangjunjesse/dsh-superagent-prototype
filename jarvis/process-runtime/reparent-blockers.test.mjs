import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SystemControl } from './control.mjs';
import { controlledNativeFactory } from './controlled-native-fixture.mjs';
import { createJarvisHandler } from '../dsh/index.mjs';
import { LogStore } from '../operation-logs/store.mjs';

const artifacts = resolve('.artifacts/organization-move/blockers');
mkdirSync(artifacts, { recursive: true });
const model = { provider: 'controlled', model: 'blocker-test' };
const unit = (id, parent = 'root', name = id) => ({ id, parent, kind: 'instance', name, model, workerTools: ['read'] });

function createHttpCaller(port) {
  return (path, { method = 'GET', input } = {}) => new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(`http://127.0.0.1:${port}/jarvis${path}`, {
      method,
      agent: false,
      headers: {
        'content-type': 'application/json',
        'x-jarvis-csrf': 'blocker-csrf',
        'x-test-session': 'signed-session',
        connection: 'close',
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolveReq({ status: res.statusCode, value: text ? JSON.parse(text) : null });
        } catch {
          resolveReq({ status: res.statusCode, value: text });
        }
      });
    });
    req.on('error', rejectReq);
    if (input !== undefined) req.write(JSON.stringify(input));
    req.end();
  });
}

test('HTTP reparent conflict returns 12-item text summary and full untruncated structured blockers across all sources', { timeout: 45000 }, async t => {
  const rootDir = mkdtempSync(join(artifacts, 'all-sources-'));
  let holdGatewayGate;
  const workerGate = new Promise(r => { holdGatewayGate = r; });

  const native = controlledNativeFactory(async ({ text, tool, policy }) => {
    if (!text.startsWith('{')) return;
    const card = JSON.parse(text);
    if (policy.role === 'orchestrator' && card.kind === 'candidate') {
      await tool('orchestrator_route', {
        decisions: [{ kind: 'accept', trigger_id: card.trigger_id, title: card.text, worktree_name: 'blk-task', acknowledgement: 'Working.' }],
      });
      return;
    }
    await workerGate;
  });

  const factory = (config, peer, options) => {
    const host = native.factory(config, peer, options);
    return {
      ...host,
      setCapabilityHold() {},
      capabilityActivity: async () => {
        if (config.instanceId === 'old') {
          const items = Array.from({ length: 7 }, (_, i) => ({
            id: `native-old-${i + 1}`,
            kind: 'native-session',
            title: `原部门原生会话 ${i + 1}`,
            status: 'running',
            ticketId: `TK-OLD-${i + 1}`,
          }));
          return { busy: true, work: items };
        }
        return { busy: false, work: [] };
      },
    };
  };

  const bridgeFactory = config => ({
    run: async () => ({ text: 'ok', status: 'complete' }),
    cancel: async () => {},
    close: async () => {},
    setCapabilityHold() {},
    capabilityActivity: async () => {
      if (config.instanceId === 'new') {
        const items = Array.from({ length: 6 }, (_, i) => ({
          id: `bridge-new-${i + 1}`,
          kind: 'bridge-turn',
          title: `新上级对话会话 ${i + 1}`,
          status: i % 2 === 0 ? 'awaiting_input' : 'stopping',
        }));
        return { busy: true, work: items };
      }
      return { busy: false, work: [] };
    },
  });

  const control = new SystemControl({}, {
    rootDir,
    defaultModel: model,
    validateModel: async () => true,
    managerOptions: { nativeFactory: factory, bridgeFactory },
  });
  t.after(async () => {
    holdGatewayGate?.();
    await control.close();
  });

  const initial = await control.get({ view: 'topology' });
  await control.save({
    revision: initial.revision,
    nodes: [
      ...initial.nodes,
      unit('old', 'root', '旧研发中心'),
      unit('new', 'root', '新平台中心'),
      unit('research', 'old', '基础研究部'),
    ],
  });

  for (const id of ['old', 'new', 'research']) {
    await control.action(id, 'start', control.revision, { view: 'topology' });
  }

  await control.manager.gateway('research', {
    operation: 'submit',
    input: { operation: 'new', request: { quote: 'Research blocker ticket 1', summary: 'Research blocker ticket 1' } },
    origin: { conversationId: 'conv:r1', userMessageId: 'm1', source: 'user', text: 'Research blocker ticket 1', at: new Date().toISOString() },
  });
  await control.manager.gateway('research', {
    operation: 'submit',
    input: { operation: 'new', request: { quote: 'Research blocker ticket 2', summary: 'Research blocker ticket 2' } },
    origin: { conversationId: 'conv:r2', userMessageId: 'm2', source: 'user', text: 'Research blocker ticket 2', at: new Date().toISOString() },
  });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const snap = await control.manager.instance('research').peer.call('topology.activity', {});
    if (snap.tasks.length >= 2) break;
    await delay(20);
  }

  control.manager.foregroundRequests.set('fg:research-1', {
    instanceId: 'research',
    id: 'conversation:fg1',
    title: '正在进行中的前台对话',
    kind: 'conversation',
    status: 'running',
  });

  const ctx = {
    webServer: { port: 0 },
    connection: { requestRejection: req => req.headers['x-test-session'] === 'signed-session' ? undefined : 401 },
  };
  const state = {
    runtime: 'dsh',
    basic: { revision: 1, value: { assistantName: '贾维斯' } },
    model: { revision: 1, hasKey: false, value: { endpoint: model.provider, model: model.model, timeout: '120', stream: true } },
    models: { groups: [{ id: model.provider, name: '测试服务', models: [{ id: model.model, name: '测试模型' }] }] },
    turns: [],
    active: null,
  };
  const server = createServer(createJarvisHandler(ctx, { state: async () => state }, { csrf: 'blocker-csrf', system: control }));
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const port = server.address().port;
  ctx.webServer.port = port;
  t.after(() => new Promise(resolveClose => { server.closeAllConnections(); server.close(resolveClose); }));
  const api = createHttpCaller(port);

  const res = await api('/api/system', {
    method: 'PUT',
    input: { revision: control.revision, update: { id: 'research', changes: { parent: 'new' } } },
  });

  assert.equal(res.status, 409);
  assert.match(res.value.error, /另有 \d+ 项/);
  assert.ok(Array.isArray(res.value.blockers), 'response JSON includes blockers array');
  assert.ok(res.value.blockers.length >= 16, `expected >=16 untruncated blockers, got ${res.value.blockers.length}`);
  for (const blocker of res.value.blockers) {
    assert.deepEqual(Object.keys(blocker).sort(), ['instanceId', 'kind', 'organization', 'status', 'ticketId', 'title']);
    assert.ok(['old', 'new', 'research'].includes(blocker.instanceId));
    assert.ok(blocker.organization.length > 0);
    assert.ok(blocker.title.length > 0);
  }
  assert.ok(res.value.blockers.some(b => b.instanceId === 'old' && b.organization === '旧研发中心' && b.ticketId === 'TK-OLD-1'));
  assert.ok(res.value.blockers.some(b => b.instanceId === 'new' && b.organization === '新平台中心' && b.status === 'awaiting_input'));
  assert.ok(res.value.blockers.some(b => b.instanceId === 'research' && b.organization === '基础研究部' && b.kind === 'conversation'));
});

test('topology.prepare conflict populates instanceId and organization on normalized structured blockers', { timeout: 45000 }, async t => {
  const rootDir = mkdtempSync(join(artifacts, 'prepare-source-'));
  const control = new SystemControl({}, {
    rootDir,
    defaultModel: model,
    validateModel: async () => true,
    managerOptions: {
      nativeFactory: controlledNativeFactory().factory,
      bridgeFactory: () => ({
        run: async () => ({ text: 'ok', status: 'complete' }),
        cancel: async () => {},
        close: async () => {},
        setCapabilityHold() {},
        capabilityActivity: async () => ({ busy: false, work: [] }),
      }),
    },
  });
  t.after(() => control.close());

  const initial = await control.get({ view: 'topology' });
  await control.save({
    revision: initial.revision,
    nodes: [
      ...initial.nodes,
      unit('old', 'root', '原直属部门'),
      unit('new', 'root', '新直属部门'),
      unit('research', 'old', '研发执行组'),
    ],
  });
  await control.action('research', 'start', control.revision, { view: 'topology' });

  const owner = control.manager.instance('research');
  const origCall = owner.peer.call.bind(owner.peer);
  owner.peer.call = async (method, payload, timeout) => {
    if (method === 'topology.prepare') {
      return {
        instanceId: 'research',
        prepared: false,
        busy: true,
        tasks: [{ kind: 'delegation', ticketId: 'TK-PREP-42', title: 'Race window delegation', status: 'preparing' }],
      };
    }
    return origCall(method, payload, timeout);
  };

  await assert.rejects(
    control.save({ revision: control.revision, update: { id: 'research', changes: { parent: 'new' } } }),
    error => {
      assert.equal(error.status, 409);
      assert.deepEqual(error.blockers, [{
        kind: 'delegation',
        instanceId: 'research',
        organization: '研发执行组',
        ticketId: 'TK-PREP-42',
        title: 'Race window delegation',
        status: 'preparing',
      }]);
      return true;
    },
  );
});

test('operation log trace filter matches both delegated and local ticket entries via ticket:<org>:<ticketId>', () => {
  const dir = mkdtempSync(join(artifacts, 'logs-ticket-trace-'));
  const store = new LogStore(join(dir, 'logs.sqlite'));
  try {
    store.append({
      at: '2026-12-10T10:00:00Z',
      organizationId: 'research',
      organizationName: '基础研究部',
      role: 'worker',
      level: 'info',
      event: 'ticket/start',
      title: 'Delegated ticket work',
      summary: 'Running under root delegation trace',
      traceId: 'work:root:assign-1',
      refs: { ticketId: 'TK-100', relatedWorkRefs: ['assign-1'] },
      historical: false,
      detail: {},
    }, 's1');
    store.append({
      at: '2026-12-10T10:00:01Z',
      organizationId: 'research',
      organizationName: '基础研究部',
      role: 'jarvis',
      level: 'info',
      event: 'ticket/direct',
      title: 'Direct ticket trace',
      summary: 'Direct ticket trace',
      traceId: 'ticket:research:TK-100',
      refs: {},
      historical: false,
      detail: {},
    }, 's2');
    store.append({
      at: '2026-12-10T10:00:02Z',
      organizationId: 'other',
      organizationName: '其他部',
      role: 'worker',
      level: 'info',
      event: 'ticket/start',
      title: 'Unrelated org ticket',
      summary: 'Same ticketId in different org',
      traceId: 'work:other:assign-2',
      refs: { ticketId: 'TK-100' },
      historical: false,
      detail: {},
    }, 's3');

    const filtered = store.list({ before: null, limit: 50, organization: '', role: '', level: '', q: '', trace: 'ticket:research:TK-100' });
    assert.deepEqual(filtered.items.map(row => row.title).sort(), ['Delegated ticket work', 'Direct ticket trace']);
  } finally {
    store.close();
  }
});
