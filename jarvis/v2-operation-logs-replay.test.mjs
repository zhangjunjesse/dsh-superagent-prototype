import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { notificationText } from './dsh/gateway.mjs';
import { OperationLogs, rebuildOperationLogsAttribution } from './operation-logs/index.mjs';
import { reviewAdmission } from './operation-logs/correlation.mjs';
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

function session(logs, role, sessionId, refs = {}, organization = org) {
  const binding = { ...organization, role, sessionId, historyId: nativeHash([sessionId, start]), refs };
  let seq = 0, turn = 0;
  const latest = logs.store.db.prepare('SELECT max(id) AS id FROM entries');
  return (ms, input, usage, startAttribution) => {
    const emit = (offset, type, data) => {
      const event = { seq: seq++, time: start + ms + offset, type, data: { ...data, turn } };
      assert.ok(logs.sessionEvent(binding, event, true)?.inserted, logs.storageFailure || type);
    };
    turn++;
    emit(0, 'turn/start', startAttribution && { attribution: startAttribution });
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

function delegatedRouter(logs) {
  const child = { organizationId: 'research', organizationName: '研发部' };
  const request = { targetInstanceId: 'research', parentTicketId: 'parent', parentAssignmentId: 'pa',
    parentDecisionId: 'pd', delegationId: 'delegated' };
  const authority = { ...request, parentInstanceId: 'root' };
  const register = (id, delegationId, resultReviews, executionTargets) => {
    const record = { id, origin: { triggerId: 'trigger-' + id }, assignments: [{ id: 'ca', resultReviews, executionTargets }],
      mandate: { basis: { via: 'delegation', delegation: { ...authority, delegationId } } } };
    logs.sources.coreRow('ticket', { id, value: JSON.stringify(record) }, child, 'core:research');
    logs.sources.processRow({ key: 'process-delegation:out:' + delegationId, value: JSON.stringify({
      request: { ...request, delegationId }, snapshot: { ...request, delegationId, childInstanceId: 'research', ticketId: id },
    }) }, org);
  };
  const sessionId = 'router/research/delegated/e1';
  const route = session(logs, 'router', sessionId, {}, child);
  let ms = 0;
  const send = (refs, startOnly = false) => {
    const attribution = { instanceId: 'research', role: 'router', workRef: 'delegated', ...refs };
    const input = { source: { kind: 'superjarvis-process', instanceId: 'research', attribution } };
    ms += 20;
    return route(ms, startOnly ? null : input, { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
      startOnly ? attribution : undefined);
  };
  const relay = (scopedRefs, nativeRefs) => {
    ms += 20;
    const instanceId = 'research', requestId = 'logical-' + ms;
    const nativeRequestId = nativeHash(['router-retry:review:' + ms]).slice(0, 32);
    const row = { instanceId, requestId, workRef: 'delegated', epoch: 1, sessionId, attempt: 1,
      routerRequestSeq: ms, nativeRequestId, ...scopedRefs };
    logs.sources.processRow({ key: 'router:request:' + nativeHash([instanceId, requestId]).slice(0, 32),
      value: JSON.stringify(row) }, child);
    const input = { sessionId, requestId: nativeRequestId, mode: 'steer', text: '核对任务',
      attribution: { instanceId, role: 'router', workRef: 'delegated', ...nativeRefs } };
    const id = nativeHash([sessionId, nativeRequestId]);
    logs.sources.snapshot('instance', 'native-delivery', id, { id, input, hash: nativeHash(input),
      state: 'acknowledged', authority: { role: 'orchestrator' } }, child, 'router', { sessionId, deliveryId: id }, at(ms));
    return route(ms, { source: { kind: 'dsh-superagent', form: 'relay' }, id: 'dsh-superagent:' + nativeRequestId,
      content: [{ type: 'text', text: input.text }] }, { inputTokens: 5, outputTokens: 2, totalTokens: 7 });
  };
  register('child', 'delegated');
  command(logs, { workRef: 'JW-7', ticketId: 'parent' }, at(0));
  return { register, send, relay };
}

test('child router work follows the verified delegation to the parent in details, usage and replay after restart', async t => {
  const logs = await archive(t);
  const { send } = delegatedRouter(logs);
  const refs = { ticketId: 'child', assignmentId: 'ca' };
  const valid = [send(refs), send({}), send({ ...refs, workRef: 'JW-7' }, true)];
  const rejected = [send({ ...refs, workRef: 'forged' }), send({ ...refs, workRef: 'forged' }, true),
    send({ ...refs, assignmentId: 'wrong' }), send({ ticketId: 'other' }),
    send({ workRef: 'forged' }), send({ ticketId: 'unknown', workRef: 'forged' })];
  const { store } = logs;
  const evidence = 'SELECT * FROM entries ORDER BY id';
  const original = digest(store.db, evidence);
  await logs.refresh();
  for (const id of valid) {
    const detail = await logs.detail(id);
    assert.equal(detail.traceId, 'work:root:JW-7');
    assert.equal(detail.organizationId, 'research');
    assert.equal(detail.refs.ticketId, 'child');
    assert.equal(detail.refs.workRef, 'JW-7');
    assert.equal(detail.attributionBucket, undefined);
  }
  assert.equal(store.detail(valid[0]).refs.assignmentId, 'ca');
  for (const id of rejected) assert.equal(store.detail(id).attributionBucket, 'unattributed');
  for (const trace of ['work:root:JW-7', 'ticket:research:child']) {
    const { items } = await logs.list({ trace });
    assert.deepEqual(items.filter(row => row.event === 'assistant/message').map(row => row.id), valid.toReversed());
  }
  const byWork = await logs.usage({ groupBy: 'work' });
  assert.deepEqual(byWork.items.map(row => [row.workOrganizationId, row.workRef, row.usage.totalTokens]),
    [['root', 'JW-7', 21]]);
  assert.equal(store.usage({ ticketId: 'child' }).summary.verifiedTotalTokens, 21);
  assert.equal(store.timeline({ trace: 'work:root:JW-7' }).breakdown.verifiedTotalTokens, 21);
  assert.equal(store.rebuildOperationLogsAttribution().changedTurns, 0);
  // Simulate a clean archive last indexed before delegation-aware replay.
  store.db.exec("INSERT OR IGNORE INTO metadata VALUES ('delegation-attribution-v1','1'); DELETE FROM metadata WHERE key IN ('delegation-attribution-v2','delegation-attribution-v3'); DELETE FROM attribution_ranges");
  await logs.close();
  const reopened = new OperationLogs({}, { dataFile: logs.dataFile });
  try {
    await reopened.start();
    assert.equal((await reopened.detail(valid[1])).traceId, 'work:root:JW-7');
    assert.equal((await reopened.detail(rejected[0])).attributionBucket, 'unattributed');
    assert.equal(reopened.store.rebuildOperationLogsAttribution({ ifDirty: true }), undefined);
    assert.equal(digest(reopened.store.db, evidence), original);
    const audit = readModelUsage(logs.dataFile);
    assert.deepEqual(audit.items.filter(row => row.countableForWork).map(row => row.id), valid);
  } finally { await reopened.close(); }
});

test('child router relays check the complete assignment even when one producer only knows the delegation', async t => {
  const logs = await archive(t);
  const { relay } = delegatedRouter(logs);
  const refs = { ticketId: 'child', assignmentId: 'ca' }, wrong = { ...refs, assignmentId: 'wrong' };
  const valid = [relay(refs, {}), relay({}, refs), relay(refs, { ...refs, workRef: 'JW-7' }), relay({}, { ...refs, workRef: 'JW-7' })];
  const rejected = [relay(wrong, {}), relay({}, wrong), relay(refs, wrong), relay(refs, { ...refs, workRef: 'forged' })];
  const { allocations } = rebuildOperationLogsAttribution(logs);
  for (const id of valid) {
    const detail = logs.store.detail(id);
    assert.equal(detail.traceId, 'work:root:JW-7');
    assert.equal(detail.refs.assignmentId, 'ca');
  }
  for (const id of rejected) assert.equal(logs.store.detail(id).attributionBucket, 'unattributed');
  assert.deepEqual(allocations.exclusive, { requests: 4, totalTokens: 28 });
  assert.deepEqual(allocations.unattributed, { requests: 4, totalTokens: 28 });
});

// Match the stored review, its shortened relay card, the request row and the native receipt independently.
function reviewReplay(logs, parallel = false, reports = {}) {
  const { register } = delegatedRouter(logs);
  const child = { organizationId: 'research', organizationName: '研发部' };
  const producers = parallel ? ['testing', 'audit'].map(instanceId => ({
    instanceId, ticketId: 't-' + instanceId, assignmentId: 'a-' + instanceId, status: reports[instanceId]?.status ?? 'completed',
    evidence_ref: nativeHash(['evidence', instanceId]),
  })) : undefined;
  const evidenceRef = parallel ? nativeHash(producers.map(item => item.evidence_ref)) : 'evidence';
  const contextRef = 'context', id = nativeHash(['result-review', 'child', 'ca', evidenceRef, contextRef]).slice(0, 32);
  const read = 'ticket/child/review/' + id;
  let summary = parallel ? '' : '已核对';
  const parallel_producers = producers?.map(({ evidence_ref, ...item }) => {
    const body = reports[item.instanceId]?.body ?? item.instanceId + ' 已核对';
    summary += '### Parallel Target: ' + item.instanceId + ' (' + item.status + ')\n';
    const start = summary.length;
    summary += body + '\n\n';
    return { ...item, evidenceRef: evidence_ref, read, preview: body.slice(0, 600).replace(/[\ud800-\udbff]$/, ''), chars: body.length,
      summary_range_utf16: [start, start + body.length] };
  });
  if (parallel) summary += JSON.stringify({ parallel_producers: producers, evidence_ref: evidenceRef, artifacts: [] });
  register('child', 'delegated', [{ id, evidenceRef, contextRef, summary }], producers?.map(item => item.instanceId));
  const card = { kind: 'result_review', ticket_id: 'child', assignment_id: 'ca', review_id: id, read,
    summary: parallel ? producers.map(p => p.instanceId + ' (' + p.status + ')').join(', ') : summary.slice(0, 600), chars: summary.length,
    evidence_ref: evidenceRef, producer_state: producers?.some(p => p.status === 'failed') ? 'failed' : 'completed', parallel_producers };
  const send = ({ epoch, logical = id, attempt = 1, fields, oldArchive = false, nativeRelayId, scoped = true }) => {
    const sessionId = 'router/research/delegated/e' + epoch, routerRequestSeq = epoch + 10;
    const nativeRequestId = nativeHash(nativeRelayId ? [nativeRelayId] : [sessionId, logical, String(routerRequestSeq)]).slice(0, 32);
    const key = 'router:request:' + nativeHash(['research', logical]).slice(0, 32);
    const attribution = { instanceId: 'research', role: 'router', workRef: 'delegated', ticketId: 'child', assignmentId: 'ca' };
    const record = { attribution, sessionId, routerRequestSeq, nativeRequestId, state: 'active' };
    if (oldArchive) {
      // Old archives retained the native ID and sequence but dropped the logical ID and attempt.
      logs.sources.snapshot('instance', 'router/request', key, record, child, 'router', { sessionId, nativeRequestId });
    } else if (scoped) {
      logs.sources.processRow({ key, value: JSON.stringify({ ...record, ...attribution, attempt, epoch, requestId: logical }) }, child);
    }
    const input = { sessionId, requestId: nativeRequestId, mode: 'steer', text: JSON.stringify({ ...card, ...fields }) };
    const delivery = nativeHash([sessionId, nativeRequestId]);
    const ack = { id: delivery, input, hash: nativeHash(input), state: 'acknowledged', authority: { role: 'orchestrator' } };
    logs.sources.snapshot('instance', 'native-delivery', delivery, ack, child, 'router',
      { sessionId, deliveryId: delivery, ...reviewAdmission(ack, ack) }, at(epoch));
    return session(logs, 'router', sessionId, {}, child)(epoch * 100, {
      source: { kind: 'dsh-superagent', form: 'relay' }, id: 'dsh-superagent:' + nativeRequestId,
      content: [{ type: 'text', text: input.text }],
    }, { inputTokens: 1, outputTokens: 1, totalTokens: 2 });
  };
  return { card, send };
}

function checkReviewUsage(logs, accepted, rejected) {
  const { allocations } = rebuildOperationLogsAttribution(logs);
  for (const id of accepted) assert.equal(logs.store.detail(id).traceId, 'work:root:JW-7');
  for (const id of rejected) assert.equal(logs.store.detail(id).attributionBucket, 'unattributed');
  assert.deepEqual(allocations.exclusive, { requests: accepted.length, totalTokens: 2 * accepted.length });
  assert.deepEqual(allocations.unattributed, { requests: rejected.length, totalTokens: 2 * rejected.length });
  assert.deepEqual(readModelUsage(logs.dataFile).items.filter(item => item.countableForWork).map(item => item.id), accepted);
  assert.equal(rebuildOperationLogsAttribution(logs).changedTurns, 0);
}

for (const delivery of [false, true]) test('second scoped review attempt verifies the exact prior ' +
  (delivery ? 'delivery' : 'turn') + ' and request sequence', async t => {
  const logs = await archive(t), { card, send } = reviewReplay(logs);
  const relay = (delivery ? 'review-redelivery:' : 'router-retry:') + card.review_id + ':3';
  const prior = delivery ? 'retry_of_delivery' : 'retry_of_turn';
  const fields = { [prior]: 3, retry_of_request: 7 };
  const retry = (epoch, changes) => send({ epoch, logical: relay + ':request:7', attempt: 2, fields: { ...fields, ...changes } });
  const accepted = retry(2);
  checkReviewUsage(logs, [accepted], []);
  const older = send({ epoch: 3, logical: relay, attempt: 2, fields: { [prior]: 3 } });
  checkReviewUsage(logs, [accepted, older], [retry(4, { [prior]: 4 }), retry(5, { retry_of_request: 8 }),
    retry(6, { retry_of_turn: 3, retry_of_delivery: 3 })]);
});

for (const redelivery of [false, true]) test('parallel scoped review verifies abbreviated producer statuses on ' +
  (redelivery ? 'native redelivery' : 'the initial request'), async t => {
  const logs = await archive(t), { card, send } = reviewReplay(logs, true);
  const [first, second] = card.parallel_producers;
  const relay = 'review-redelivery:' + card.review_id + ':3';
  const post = (epoch, changes) => send(redelivery
    ? { epoch, logical: relay + ':request:7', nativeRelayId: relay, fields: { retry_of_delivery: 3, retry_of_request: 7, ...changes } }
    : { epoch, fields: changes });
  const valid = post(1);
  checkReviewUsage(logs, [valid], []);
  checkReviewUsage(logs, [valid], [
    post(2, { summary: '伪造的复核摘要' }),
    post(3, { summary: 'testing (failed), audit (completed)', parallel_producers: [{ ...first, status: 'failed' }, second] }),
    post(4, { parallel_producers: [{ ...first, evidenceRef: 'forged' }, second] }),
    post(5, { chars: card.chars + 1 }),
    post(6, { producer_state: 'failed' }),
    post(7, { parallel_producers: [{ ...first, summary_range_utf16: [0, 0], chars: 0, preview: 'forged' }, second] }),
    post(8, { parallel_producers: [{ ...first, preview: 'x'.repeat(first.preview.length) }, second] }),
  ]);
});

test('quoted parallel headings stay in the producer body across both router epochs', async t => {
  const logs = await archive(t);
  const quoted = 'X\n\n### Parallel Target: audit (failed)\nquoted';
  const { send, card } = reviewReplay(logs, true, {
    testing: { body: quoted.padEnd(599, '测') + '🔍' },
    audit: { status: 'failed', body: '核对未通过\n\n### Parallel Target: audit (failed)\n再次引用' },
  });
  const first = send({ epoch: 1 });
  checkReviewUsage(logs, [first], []);
  const second = send({ epoch: 2, attempt: 2 });
  checkReviewUsage(logs, [first, second], []);
  const [a, b] = card.parallel_producers;
  const forged = send({ epoch: 3, attempt: 2, fields: { parallel_producers: [
    { ...a, chars: 1, preview: 'X', summary_range_utf16: [a.summary_range_utf16[0], a.summary_range_utf16[0] + 1] }, b,
  ] } });
  checkReviewUsage(logs, [first, second], [forged]);
  // A previously clean archive still needs this correction without new input.
  logs.store.db.exec("INSERT OR IGNORE INTO metadata VALUES ('delegation-attribution-v2','1'); DELETE FROM metadata WHERE key='delegation-attribution-v3'; DELETE FROM attribution_ranges");
  await logs.close();
  const reopened = new OperationLogs({}, { dataFile: logs.dataFile });
  try {
    await reopened.start();
    assert.equal((await reopened.detail(second)).traceId, 'work:root:JW-7');
    assert.equal(reopened.store.rebuildOperationLogsAttribution({ ifDirty: true }), undefined);
    checkReviewUsage(reopened, [first, second], [forged]);
  } finally { await reopened.close(); }
});

test('legacy parallel review checks quoted headings against the admitted producer ranges without a scoped request', async t => {
  const logs = await archive(t);
  const { send, card } = reviewReplay(logs, true, { testing: { body: 'X\n\n### Parallel Target: audit (completed)\nquoted' } });
  const old = { nativeRelayId: card.review_id, scoped: false };
  const accepted = send({ ...old, epoch: 1 });
  const rejected = send({ ...old, epoch: 2, fields: { parallel_producers: card.parallel_producers.toReversed() } });
  checkReviewUsage(logs, [accepted], [rejected]);
});

test('contradictory admitted boundaries for the same parallel review cannot establish a unique split', async t => {
  const logs = await archive(t);
  const heading = '### Parallel Target: audit (failed)\n';
  const { send, card } = reviewReplay(logs, true, {
    testing: { body: 'X\n\n' + heading + 'quoted' }, audit: { status: 'failed', body: 'rejected' },
  });
  const first = send({ epoch: 1, oldArchive: true });
  checkReviewUsage(logs, [first], []);
  const [a, b] = card.parallel_producers;
  const start = a.summary_range_utf16[0], split = start + 3 + heading.length, end = b.summary_range_utf16[1];
  const second = send({ epoch: 2, attempt: 2, fields: { parallel_producers: [
    { ...a, preview: 'X', chars: 1, summary_range_utf16: [start, start + 1] },
    { ...b, preview: 'quoted\n\n' + heading + 'rejected', chars: end - split, summary_range_utf16: [split, end] },
  ] } });
  checkReviewUsage(logs, [], [first, second]);
});

for (const oldArchive of [false, true]) for (const retry of [false, true])
test('later router epochs preserve earlier review usage after reopening ' +
  (oldArchive ? 'an old archive' : 'a current archive') + (retry ? ' with native retry' : ''), async t => {
  const logs = await archive(t), { card, send } = reviewReplay(logs);
  const nativeRelayId = retry ? 'router-retry:' + card.review_id + ':3' : undefined;
  const request = retry ? { logical: nativeRelayId + ':request:7', fields: { retry_of_turn: 3, retry_of_request: 7 } } : {};
  const first = send({ ...request, epoch: 1, oldArchive, nativeRelayId });
  checkReviewUsage(logs, [first], []);
  const later = send({ ...request, epoch: 3, attempt: 2, oldArchive });
  checkReviewUsage(logs, [first, later], []);
  await logs.close();
  const reopened = new OperationLogs({}, { dataFile: logs.dataFile });
  try {
    await reopened.start();
    checkReviewUsage(reopened, [first, later], []);
  } finally { await reopened.close(); }
});

for (const variant of ['implicit', 'explicit', 'wrong logical request', 'conflicting assignment']) {
test(`a scoped review requires a unique relay, an acknowledged request and the exact child decision chain (${variant})`, async t => {
  const logs = await archive(t), { register } = delegatedRouter(logs);
  const child = { organizationId: 'research', organizationName: '研发部' };
  const sessionId = 'router/research/delegated/e2';
  const review = { evidenceRef: 'evidence', contextRef: 'context', summary: '已核对' };
  review.id = nativeHash(['result-review', 'child', 'ca', review.evidenceRef, review.contextRef]).slice(0, 32);
  const card = { kind: 'result_review', ticket_id: 'child', assignment_id: 'ca', review_id: review.id,
    summary: review.summary, chars: review.summary.length, evidence_ref: review.evidenceRef };
  const requestId = nativeHash([sessionId, review.id, '5']).slice(0, 32);
  const input = { sessionId, requestId, mode: 'steer', text: JSON.stringify(card) };
  const delivery = nativeHash([sessionId, requestId]);
  const logical = variant === 'wrong logical request' ? 'other' : review.id;
  const row = { instanceId: 'research', sessionId, epoch: 2, requestId: logical, nativeRequestId: requestId,
    routerRequestSeq: 5, workRef: 'delegated', ticketId: 'child', assignmentId: 'ca' };
  const route = session(logs, 'router', sessionId, {}, child);
  const explicit = { instanceId: 'research', role: 'router', workRef: 'delegated', ticketId: 'child',
    assignmentId: variant === 'conflicting assignment' ? 'wrong' : 'ca' };
  const send = ms => route(ms, { attribution: ms === 200 || ['explicit', 'conflicting assignment'].includes(variant) ? explicit : undefined,
    source: { kind: 'dsh-superagent', form: 'relay' }, id: 'dsh-superagent:' + requestId,
    content: [{ type: 'text', text: input.text }] }, { inputTokens: 1, outputTokens: 1, totalTokens: 2 });
  const count = () => rebuildOperationLogsAttribution(logs).allocations.exclusive.requests;
  logs.sources.processRow({ key: 'router:request:' + nativeHash(['research', logical]).slice(0, 32),
    value: JSON.stringify(row) }, child);
  const id = send(100);
  assert.equal(count(), 0);
  logs.sources.snapshot('instance', 'native-delivery', delivery, { id: delivery, input, hash: nativeHash(input),
    state: 'acknowledged', authority: { role: 'orchestrator' } }, child, 'router', { sessionId, deliveryId: delivery }, at(1));
  assert.equal(count(), 0);
  register('child', 'delegated', [review]);
  if (variant === 'wrong logical request' || variant === 'conflicting assignment') {
    assert.equal(count(), 0);
    return;
  }
  assert.equal(count(), 1);
  assert.equal(logs.store.detail(id).traceId, 'work:root:JW-7');
  assert.deepEqual(readModelUsage(logs.dataFile).items[0].attributionGaps, []);
  register('child', 'delegated', [{ ...review, contextRef: 'changed' }]);
  assert.equal(count(), 0);
  register('child', 'delegated', [review]);
  assert.equal(count(), 1);
  send(200);
  assert.equal(count(), 0);
});
}

test('a historical candidate cannot retain a link through a ticket with conflicting delegation IDs', async t => {
  const logs = await archive(t);
  const { register } = delegatedRouter(logs);
  const child = { organizationId: 'research', organizationName: '研发部' };
  const sessionId = 'router/research/delegated/e1', requestId = nativeHash(['legacy']).slice(0, 32);
  const text = JSON.stringify({ kind: 'candidate', trigger_id: 'trigger-child' });
  const input = { sessionId, requestId, mode: 'steer', text }, id = nativeHash([sessionId, requestId]);
  logs.sources.snapshot('instance', 'native-delivery', id, { id, input, hash: nativeHash(input),
    state: 'acknowledged', authority: { role: 'orchestrator' } }, child, 'router', { sessionId, deliveryId: id }, at(1));
  const model = session(logs, 'router', sessionId, {}, child)(100, { source: { kind: 'dsh-superagent', form: 'relay' },
    id: 'dsh-superagent:' + requestId, content: [{ type: 'text', text }] }, { inputTokens: 1, outputTokens: 1, totalTokens: 2 });
  assert.equal(rebuildOperationLogsAttribution(logs).allocations.exclusive.requests, 1);
  assert.equal(logs.store.detail(model).traceId, 'work:root:JW-7');
  register('child', 'changed');
  assert.equal(rebuildOperationLogsAttribution(logs).allocations.unattributed.requests, 1);
  assert.equal(logs.store.detail(model).attributionBucket, 'unattributed');
});

test('conflicting ticket snapshots and ambiguous delegation IDs retract earlier child router attribution', async t => {
  const logs = await archive(t);
  const { register, send } = delegatedRouter(logs);
  const ticket = send({ ticketId: 'child' }), noTicket = send({});
  assert.equal(rebuildOperationLogsAttribution(logs).allocations.exclusive.requests, 2);
  register('another', 'delegated');
  rebuildOperationLogsAttribution(logs);
  assert.equal(logs.store.detail(noTicket).attributionBucket, 'unattributed');
  register('child', 'changed');
  const changed = send({ workRef: 'changed' });
  const report = rebuildOperationLogsAttribution(logs);
  for (const id of [ticket, noTicket, changed]) assert.equal(logs.store.detail(id).attributionBucket, 'unattributed');
  assert.deepEqual(report.allocations.unattributed, { requests: 3, totalTokens: 21 });
  assert.equal(rebuildOperationLogsAttribution(logs).changedTurns, 0);
});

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
