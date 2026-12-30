import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { notificationText } from './dsh/gateway.mjs';
import { OperationLogs, rebuildOperationLogsAttribution } from './operation-logs/index.mjs';
import { LogStore, readModelUsage } from './operation-logs/store.mjs';
import { nativeHash } from './process-runtime/native-journal.mjs';

const org = { organizationId: 'root', organizationName: '集团' };
const start = Date.UTC(2026, 9, 1);
const at = ms => new Date(start + ms).toISOString();
const sum = values => Object.values(values).reduce((n, value) => n + value, 0);
const tokens = rows => rows.reduce((n, row) => n + row.tokens, 0);

async function archive(t) {
  const directory = mkdtempSync(join(tmpdir(), 'sj-operation-replay-'));
  const file = join(directory, 'operation-logs.sqlite');
  const logs = new OperationLogs({}, { dataFile: file });
  t.after(async () => {
    try { await logs.close(); }
    finally { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); }
  });
  await logs.start();
  return logs;
}

function session(logs, role, sessionId, refs = {}) {
  const binding = { ...org, role, sessionId, historyId: nativeHash([sessionId, start]), refs };
  let seq = 0, turn = 0;
  const latest = logs.store.db.prepare('SELECT max(id) AS id FROM entries');
  return (ms, input, usage) => {
    const emit = (offset, type, data) => {
      const event = { seq: seq++, time: start + ms + offset, type, data: { ...data, turn } };
      assert.ok(logs.sessionEvent(binding, event, true)?.inserted, logs.storageFailure || type);
    };
    turn++;
    emit(0, 'turn/start');
    if (input) emit(1, 'user/message', { role: 'user', ...input });
    emit(2, 'step/start', { step: 1 });
    emit(10, 'assistant/message', { step: 1, usage, message: {
      source: { kind: 'model', provider: 'local', model: 'recorded',
        replayState: { response: { responseId: sessionId + '-' + turn } } },
    } });
    const id = latest.get().id;
    emit(12, 'step/end', { step: 1 });
    emit(15, 'turn/end', { reason: { kind: 'stop' } });
    return id;
  };
}

function command(logs, ticket, receivedAt, origin) {
  const { workRef, ticketId } = ticket;
  const record = { id: 'cmd-' + workRef, operation: 'new', workRef, receivedAt, origin,
    triggerId: 'trigger-' + workRef, consumption: { outcome: 'applied', ticketId } };
  const link = logs.links.command('root', record, { ticketId });
  logs.sources.snapshot('gateway', 'command', record.id, record, org, 'gateway', link.refs, receivedAt, link.traceId);
  return record.triggerId;
}

function captureTickets(logs, tickets) {
  for (const [index, ticket] of tickets.entries()) {
    const triggerId = command(logs, ticket, at(index));
    const record = { id: ticket.ticketId, origin: { triggerId }, assignments: [{ id: ticket.assignmentId }],
      updatedAt: at(10000 + index), ended: { outcome: 'completed', at: at(10000 + index) } };
    logs.sources.coreRow('ticket', { id: record.id, value: JSON.stringify(record) }, org, 'core:main');
  }
}

function routerRelay(logs, ticket, number, sessionId, ms, admitted = true) {
  const text = JSON.stringify({ kind: number % 2 ? 'worker_help' : 'department_ready',
    ticket_id: ticket.ticketId, assignment_id: ticket.assignmentId });
  const requestId = nativeHash(['historical-request', number]).slice(0, 32);
  const input = { requestId, sessionId, mode: 'steer', text };
  const id = nativeHash([sessionId, requestId]);
  if (admitted) {
    const record = { id, input, state: 'acknowledged', hash: nativeHash(input), authority: { role: 'orchestrator' } };
    logs.sources.snapshot('instance', 'native-delivery', id, record, org, 'router',
      { sessionId, deliveryId: id }, at(ms - 1));
  }
  return { source: { kind: 'dsh-superagent', form: 'relay' }, id: 'dsh-superagent:' + requestId,
    content: [{ type: 'text', text }] };
}

function digest(db, sql) {
  const hash = createHash('sha256');
  for (const row of db.prepare(sql).iterate()) hash.update(JSON.stringify(row));
  return hash.digest('hex');
}

function checkClock(clock) {
  assert.ok(clock.totalDurationMs > 0);
  assert.equal(sum(clock.states), clock.totalDurationMs);
  assert.equal(sum(clock.buckets), clock.totalDurationMs);
  assert.equal(sum(clock.percentages), 100);
  assert.ok(Object.values(clock.buckets).every(ms => Number.isSafeInteger(ms) && ms >= 0));
  assert.ok(Object.values(clock.percentages).every(p => p >= 0 && p <= 100));
}

// Generate the historical workload shape without using a live profile or
// writing any producer attribution into the router or conversation turns.
test('R-15: rebuild 12 tickets and 301 turns on disk, count each shared request once and conserve every timeline', async t => {
  const logs = await archive(t);
  const tickets = Array.from({ length: 12 }, (_, i) => ({
    workRef: 'JW-' + (i + 1), ticketId: 'T-' + (i + 1), assignmentId: 'A-' + (i + 1),
  }));
  const chat = { conversationId: 'daily', generation: 3 };
  const route = session(logs, 'router', 'routing');
  const notify = session(logs, 'jarvis', 'conversation', chat);
  const workers = tickets.map(ticket => session(logs, 'worker', 'worker-' + ticket.ticketId, ticket));
  const ledger = [];
  function record(run, input, owners, invalid = false) {
    const n = ledger.length + 1;
    const usage = { inputTokens: n, cacheReadTokens: 4, cacheWriteTokens: 2, outputTokens: 7,
      totalTokens: n + 13 + Number(invalid) };
    const id = run(n * 30, input, usage);
    const kind = invalid ? 'unverified' : owners.length === 0 ? 'unattributed' : owners.length > 1 ? 'shared' : 'exclusive';
    ledger.push({ id, kind, owners, tokens: invalid ? null : n + 13 });
  }
  assert.ok(logs.links.atomicPage(() => {
    let repeated;
    for (let i = 0; i < 161; i++) {
      const ticket = tickets[i % tickets.length];
      const ms = (ledger.length + 1) * 30;
      // The same admission cannot prove two separate consumptions. An
      // authentic admission from another session is also insufficient.
      const input = i === 158 ? repeated : routerRelay(logs, ticket, i, i === 159 ? 'elsewhere' : 'routing', ms, i !== 160);
      if (i === 157) repeated = input;
      record(route, input, i < 157 ? [ticket] : []);
    }
    for (let i = 0; i < 15; i++) {
      const owners = i < 12 ? [tickets[i]] : i === 12 ? tickets.slice(0, 2) : tickets.slice(1, 4);
      const deliveryId = 'delivery-' + i;
      const events = owners.map(({ workRef }) => ({ workRef, conversationId: chat.conversationId, kind: 'progress', text: '处理中' }));
      if (i === 12) events.push({ ...events[0], text: '已完成检查' });
      const delivery = { ...chat, deliveryId, sessionId: 'conversation', state: 'projected', events };
      logs.sources.snapshot('gateway', 'deliveries', deliveryId, delivery, org, 'gateway',
        { deliveryId }, at((ledger.length + 1) * 30 - 1));
      const text = notificationText(delivery) + (i === 14 ? '改动过的内容' : '');
      record(notify, { id: 'jarvis-gateway:' + deliveryId, source: { kind: 'jarvis-gateway', form: 'relay', deliveryId },
        content: [{ type: 'text', text }] }, i === 14 ? [] : owners);
    }
    for (let i = 0; i < 125; i++) {
      const index = i % tickets.length;
      record(workers[index], null, [tickets[index]], i === 61);
    }
    // The late ticket snapshots were not available when the relays arrived.
    captureTickets(logs, tickets);
  }));
  assert.equal(logs.storageFailure, '');
  const file = logs.dataFile;
  await logs.close();

  const store = new LogStore(file);
  try {
    const { db } = store;
    assert.equal(db.prepare("SELECT count(*) n FROM entries WHERE event='turn/start' AND historical=1").get().n, 301);
    assert.equal(db.prepare("SELECT count(*) n FROM entries WHERE event='core/ticket/snapshot'").get().n, 12);
    assert.equal(db.prepare("SELECT count(*) n FROM entries WHERE event='assistant/message' AND role IN ('router','jarvis') AND trace_id LIKE 'turn:%'").get().n, 176);
    const evidence = 'SELECT * FROM entries ORDER BY id';
    const original = digest(db, evidence);
    const report = rebuildOperationLogsAttribution(store);
    assert.equal(report.changedTurns, 176);
    assert.equal(report.ranges, 176);
    assert.deepEqual(ledger.map(row => row.id), db.prepare('SELECT entry_id FROM usage_allocations ORDER BY entry_id').all().map(row => row.entry_id));
    const exclusive = ledger.filter(row => row.kind === 'exclusive');
    const shared = ledger.filter(row => row.kind === 'shared');
    const unlinked = ledger.filter(row => row.kind === 'unattributed');
    assert.deepEqual(report.allocations, {
      exclusive: { requests: 293, totalTokens: tokens(exclusive) },
      shared: { requests: 2, totalTokens: tokens(shared) },
      unattributed: { requests: 5, totalTokens: tokens(unlinked) },
      unverified: { requests: 1, totalTokens: null },
    });
    for (const allocation of Object.keys(report.allocations)) {
      const ids = [];
      let cursor;
      do {
        const page = store.usage({ groupBy: 'request', allocation, limit: 43, ...(cursor && { cursor }) });
        for (const item of page.items) {
          assert.equal(page.allocationByEntry[item.latestId], allocation);
          ids.push(item.latestId);
        }
        cursor = page.nextCursor;
      } while (cursor);
      assert.deepEqual(ids.sort((a,b) => a - b), ledger.filter(row => row.kind === allocation).map(row => row.id));
    }
    for (const row of [...shared, ...unlinked]) {
      const detail = store.detail(row.id);
      assert.equal(detail.attributionBucket, row.kind);
      assert.equal(detail.refs.workRef, undefined);
      assert.equal(detail.refs.ticketId, undefined);
      assert.deepEqual(detail.refs.relatedWorkRefs, row.owners.map(ticket => ticket.workRef));
    }
    const byWork = store.usage({ groupBy: 'work' });
    assert.equal(byWork.total, tickets.length);
    assert.equal(byWork.summary.verifiedTotalTokens, tokens(exclusive));
    const byTicket = store.usage({ groupBy: 'ticket', role: 'router' });
    assert.equal(byTicket.total, tickets.length);
    assert.equal(byTicket.summary.countedRequests, 157);
    for (const ticket of tickets) {
      const expected = exclusive.filter(row => row.owners.includes(ticket));
      const group = byWork.items.find(item => item.workRef === ticket.workRef);
      assert.equal(group.usage.totalTokens, tokens(expected));
      assert.equal(group.sharedRequests, shared.filter(row => row.owners.includes(ticket)).length);
      const routed = ledger.slice(0, 161).filter(row => row.owners.includes(ticket));
      assert.equal(byTicket.items.find(item => item.ticketId === ticket.ticketId).usage.totalTokens, tokens(routed));
      assert.deepEqual(store.detail(routed[0].id).refs.attribution, { instanceId: 'root', role: 'router', ...ticket });
      const timeline = store.timeline({ trace: 'work:root:' + ticket.workRef });
      assert.equal(timeline.breakdown.verifiedTotalTokens, tokens(expected));
      assert.equal(timeline.totalDurationMs, timeline.wallClock.totalDurationMs);
      checkClock(timeline.wallClock);
      assert.ok(timeline.lanes.length);
      for (const lane of timeline.lanes) checkClock(lane.wallClock);
    }
    const physical = tokens([...exclusive, ...shared, ...unlinked]);
    for (const groupBy of ['request', 'stage', 'session']) {
      const { summary } = store.usage({ groupBy });
      assert.equal(summary.verifiedTotalTokens, physical);
      assert.equal(summary.countedRequests, 300);
      assert.equal(summary.sharedRequests, 2);
    }
    const audit = readModelUsage(file, { limit: 301 });
    assert.equal(audit.items.length, 301);
    for (const [index, item] of audit.items.entries()) {
      const expected = ledger[index];
      assert.equal(item.id, expected.id);
      assert.equal(item.countableForWork, expected.kind === 'exclusive');
      assert.equal(item.countable, expected.kind !== 'unverified');
      assert.deepEqual(item.workRefs, expected.owners.map(ticket => ticket.workRef));
      if (item.countable) assert.equal(item.usage.totalTokens, expected.tokens);
    }
    const allocations = 'SELECT * FROM usage_allocations ORDER BY entry_id';
    const first = digest(db, allocations);
    assert.deepEqual(store.rebuildOperationLogsAttribution(), { ...report, changedTurns: 0 });
    assert.equal(digest(db, allocations), first);
    assert.equal(digest(db, evidence), original);
    assert.equal(db.prepare('SELECT count(*) n FROM usage_dirty').get().n, 0);
    t.diagnostic('12 tickets, 161 router + 15 conversation + 125 worker turns, ' + physical + ' verified tokens');
  } finally { store.close(); }
});

test('late command evidence must match the user, conversation and clock before a charge moves out of public usage', async t => {
  const logs = await archive(t);
  const conversationId = 'daily';
  const ask = session(logs, 'jarvis', 'user-chat', { conversationId, generation: 1 });
  const usage = { inputTokens: 20, outputTokens: 3, totalTokens: 23 };
  const origins = [1, 2, 3, 4].map(i => ({ userMessageId: 'user-' + i, conversationId }));
  const calls = origins.map(({ userMessageId }, i) => {
    const rpcId = 'rpc-' + i;
    logs.links.userRequest('root', { id: userMessageId, requestId: rpcId, conversationId, generation: 1 });
    return ask(100 * (i + 1), { source: { kind: 'user', rpcId },
      content: [{ type: 'text', text: '请查看 JW-existing 的进展' }] }, usage);
  });
  assert.deepEqual(rebuildOperationLogsAttribution(logs).allocations.unattributed, { requests: 4, totalTokens: 92 });
  const admit = (id, time, origin) => command(logs, { workRef: 'JW-' + id, ticketId: 'T-' + id }, at(time), origin);
  // The actual user message occurred 1 ms after turn/start. This first
  // command predates it despite having the right user and conversation.
  admit('stale', 100, origins[0]);
  admit('other', 205, { ...origins[1], conversationId: 'elsewhere' });
  admit('single', 301, origins[2]);
  admit('left', 404, origins[3]);
  admit('right', 405, origins[3]);
  await logs.refresh();
  const page = await logs.usage({ groupBy: 'request' });
  assert.equal(page.summary.verifiedTotalTokens, 92);
  assert.deepEqual(page.allocations.unattributed, { requests: 2, totalTokens: 46 });
  assert.deepEqual(page.allocations.exclusive, { requests: 1, totalTokens: 23 });
  assert.deepEqual(page.allocations.shared, { requests: 1, totalTokens: 23 });
  for (const id of calls.slice(0, 2)) {
    const detail = await logs.detail(id);
    assert.equal(detail.attributionBucket, 'unattributed');
    assert.deepEqual(detail.refs.relatedWorkRefs, []);
  }
  assert.equal((await logs.detail(calls[2])).traceId, 'work:root:JW-single');
  assert.deepEqual((await logs.detail(calls[3])).refs.relatedWorkRefs, ['JW-left', 'JW-right']);
  for (const workRef of ['JW-stale', 'JW-other', 'JW-left', 'JW-right', 'JW-existing'])
    assert.equal((await logs.usage({ workRef })).summary.verifiedTotalTokens, 0);
  assert.equal((await logs.usage({ workRef: 'JW-single' })).summary.verifiedTotalTokens, 23);
  assert.equal(rebuildOperationLogsAttribution(logs, { ifDirty: true }), undefined);
});

test('a legacy database without allocations rebuilds from receipts after restart and retracts a revoked admission', async t => {
  const logs = await archive(t);
  const ticket = { workRef: 'JW-12', ticketId: 'T-12', assignmentId: 'A-12' };
  const route = session(logs, 'router', 'legacy');
  const id = route(100, routerRelay(logs, ticket, 12, 'legacy', 100),
    { inputTokens: 34, outputTokens: 5, totalTokens: 39 });
  captureTickets(logs, [ticket]);
  const initial = rebuildOperationLogsAttribution(logs);
  assert.equal(initial.allocations.exclusive.totalTokens, 39);
  const sql = 'SELECT * FROM usage_allocations ORDER BY entry_id';
  const original = digest(logs.store.db, sql);
  // Simulate an older archive that retained usage facts and original
  // events but predates allocation storage. Only the test DB is changed.
  logs.store.db.exec('DROP TABLE usage_allocations');
  await logs.close();
  const reopened = new LogStore(logs.dataFile);
  try {
    assert.deepEqual(reopened.rebuildOperationLogsAttribution().allocations, initial.allocations);
    assert.equal(digest(reopened.db, sql), original);
    assert.equal(reopened.detail(id).refs.ticketId, ticket.ticketId);
    assert.equal(reopened.db.prepare("DELETE FROM entries WHERE event='instance/native-delivery/snapshot'").run().changes, 1);
    const changed = reopened.rebuildOperationLogsAttribution({ ifDirty: true });
    assert.equal(changed.changedTurns, 1);
    assert.equal(changed.allocations.exclusive.totalTokens, 0);
    assert.deepEqual(changed.allocations.unattributed, { requests: 1, totalTokens: 39 });
    assert.equal(reopened.detail(id).attributionBucket, 'unattributed');
    assert.equal(reopened.usage({ ticketId: ticket.ticketId }).summary.verifiedTotalTokens, 0);
    assert.equal(reopened.timeline({ trace: 'work:root:' + ticket.workRef }).breakdown.verifiedTotalTokens, 0);
    assert.equal(reopened.rebuildOperationLogsAttribution().changedTurns, 0);
  } finally { reopened.close(); }
});
