import { test } from 'node:test';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createServer, request as httpRequest } from 'node:http';
import { duplexPair } from 'node:stream';
import { GatewayLedger, key } from '../../lib/jarvis-gateway.js';
import { Store } from '../../lib/process-runtime.js';
import { TaskVisibility, parseTaskQuery } from './task-visibility.mjs';
import { createJarvisHandler } from './index.mjs';

const at = '2026-11-18T01:00:00.000Z', later = '2026-11-18T02:00:00.000Z';
function fixture(t, ids = ['root', 'studio']) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'jarvis-task-visibility-')), rootDir = join(directory, 'system'), stores = {}, ledgers = {};
  const nodes = ids.map(id => ({ id, parent: id === 'root' ? null : 'root', name: id === 'root' ? '集团中枢' : `组织${id}` }));
  const phases = new Map(ids.map(id => [id, 'running']));
  for (const id of ids) {
    const state = join(rootDir, 'instances', id, 'state'); mkdirSync(state, { recursive: true });
    stores[id] = new Store(join(state, 'orchestrator.sqlite'));
    ledgers[id] = new GatewayLedger(join(state, 'jarvis-gateway.sqlite'), { deploymentId: `test-${id}`, principalId: 'user' });
  }
  let binding = { conversationId: 'conversation-a', dshSessionId: 'daily-a', generation: 3, status: 'ready' };
  const settings = new Map();
  const runtime = { store: { sessionBinding: () => binding, setting: name => settings.get(name) }, state: async () => ({ binding, runtime: 'dsh', turns: [] }),
    gateway: { service: () => undefined, legacyService: () => undefined } };
  const system = { rootDir, nodes, manager: { status: () => ({ instances: [...phases].map(([instanceId, phase]) => ({ instanceId, phase })) }),
    instance: id => ({ config: { stateDir: join(rootDir, 'instances', id, 'state'), workspace: join(rootDir, 'files', id) } }),
    state: () => { throw new Error('Task reads must never invoke state/tick'); }, gateway: () => { throw new Error('Task reads must never invoke Gateway'); },
    management: () => { throw new Error('Task reads must never start a management owner'); } } };
  const tasks = new TaskVisibility({ runtime, system });
  t.after(() => {
    for (const ledger of Object.values(ledgers)) ledger.close(); for (const store of Object.values(stores)) store.close();
    assert.equal(dirname(resolve(directory)), realpathSync(tmpdir())); assert.ok(basename(directory).startsWith('jarvis-task-visibility-'));
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, rootDir, stores, ledgers, runtime, system, phases, tasks, settings, bind: value => { binding = value; } };
}
function work(f, n, { ticketId, summary = `原始任务${n}`, quote = `用户原始目标${n}`, conversationId = 'conversation-a', predecessorWorkRef } = {}) {
  const workRef = `JW-work-${n}`, command = { id: `command-${n}`, workRef, triggerId: `trigger-${n}`, threadId: `thread-${n}`, operation: 'new',
    hash: `hash-${n}`, identity: { deploymentId: 'test-root', principalId: 'user' }, receivedAt: at, summary, quote, references: [],
    ...(predecessorWorkRef ? { predecessorWorkRef } : {}), origin: { conversationId, userMessageId: `user-${n}`, text: quote, source: 'user', at } };
  f.ledgers.root.enqueue(command);
  if (ticketId) f.ledgers.root.settle(command.id, { commandId: command.id, payloadHash: command.hash, triggerId: command.triggerId,
    outcome: 'applied', ticketId, at: later });
  return { command, workRef };
}
function ticket(id, extra = {}) {
  return { id, title: `执行侧任务${id}`, decisionId: `decision-${id}`, mandate: { strength: 'explicit', policyVersion: 'test',
    actor: { source: 'jarvis', id: 'user' }, scope: '既有范围', basis: { via: 'direct' } }, channels: [], inputs: [], undelivered: [],
    origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] }, execution: { name: 'Worker', directory: 'C:\\isolated-task', assignment: '既有派工' },
    assignments: [{ id: `assignment-${id}`, state: 'running', createdAt: at, startedAt: at }], createdAt: at, updatedAt: later, ...extra };
}
function delegated(f, { snapshot = true, phase = 'routed', childReport = 'progress', predecessorWorkRef } = {}) {
  const parent = ticket('parent'), child = ticket('child');
  const task = work(f, 'parent', { ticketId: parent.id, predecessorWorkRef });
  parent.origin = { triggerId: task.command.triggerId, triggerIds: [task.command.triggerId] };
  const request = { targetInstanceId: 'studio', delegationId: 'delegation-1', parentTicketId: parent.id, parentAssignmentId: parent.assignments[0].id,
    parentDecisionId: parent.decisionId, operation: 'submit', commandId: 'delegation-submit', path: ['root'], tools: ['read'], text: parent.title };
  child.mandate.basis = { via: 'delegation', delegation: { delegationId: request.delegationId, parentInstanceId: 'root', parentTicketId: parent.id,
    parentAssignmentId: request.parentAssignmentId, parentDecisionId: parent.decisionId, tools: ['read'], path: ['root'] } };
  child.assignments[0].report = { state: childReport, summary: '下级真实进展', at: later };
  const binding = { request, commands: {}, ...(snapshot ? { snapshot: { delegationId: request.delegationId, parentTicketId: parent.id,
    parentAssignmentId: request.parentAssignmentId, childInstanceId: 'studio', status: 'running', ticketId: child.id, assignmentId: child.assignments[0].id, receipts: {} } } : {}) };
  f.stores.root.tickets.save(parent);
  f.stores.root.set(`process-delegation:route:${parent.origin.triggerId}`, 'studio');
  f.stores.root.set(`process-delegation:out:${key(parent.id, request.parentAssignmentId)}`, binding);
  f.stores.studio.set(`process-delegation:in:${request.delegationId}`, { source: 'root', request, phase,
    commands: { [request.commandId]: { request, hash: 'hash', at } } });
  if (phase === 'routed') f.stores.studio.tickets.save(child);
  return { ...task, parent, child, request, binding };
}

test('strict bounded scopes, references and pagination reject malformed or ambiguous requests', () => {
  for (const query of ['', 'conversationId=', 'conversationId=a&organizationId=root', 'organizationId=../root', 'organizationId=root&organizationId=root',
    'conversationId=a&limit=0', 'conversationId=a&limit=21', 'conversationId=a&cursor=-1', 'conversationId=a&workRef=other',
    'conversationId=a&workRef=JW-a&cursor=1', 'conversationId=a&unknown=x', 'conversationId=a&conversationId=b']) {
    assert.throws(() => parseTaskQuery(new URLSearchParams(query)), error => error.status === 400, query);
  }
  assert.deepEqual(parseTaskQuery(new URLSearchParams('organizationId=root&organizationId=studio&limit=5')).organizations, ['root', 'studio']);
  assert.throws(() => parseTaskQuery(new URLSearchParams('conversationId=a&limit=1'), true), error => error.status === 400);
});

test('original Gateway request stays separate from a mismatched blocked Worker report, without writing authority', t => {
  const f = fixture(t), item = ticket('1', { title: '生成《我的假期》Word', assignments: [{ id: 'actual-assignment', state: 'running', createdAt: at,
    startedAt: at, report: { state: 'blocked', summary: '缺少Word写入权限 api_key=secret-canary', at: later } }] });
  work(f, '1', { ticketId: '1', summary: '整理小红书获奖笔记Markdown', quote: '原始小红书目标 Authorization: Bearer sk-canarysecret' });
  f.stores.root.tickets.save(item);
  const before = f.stores.root.db.prepare('SELECT value FROM ticket').all(), gatewayBefore = f.ledgers.root.db.prepare('SELECT * FROM commands').all();
  const page = f.tasks.list(new URLSearchParams('conversationId=conversation-a'));
  assert.equal(page.binding.generation, 3); assert.equal(page.conversationId, 'conversation-a'); assert.equal(page.items.length, 1);
  const projected = page.items[0]; assert.equal(projected.title, '整理小红书获奖笔记Markdown'); assert.equal(projected.ticketTitle, '生成《我的假期》Word');
  assert.equal(projected.status, 'blocked'); assert.equal(projected.progress.source, 'worker-report'); assert.equal(projected.progress.at, later);
  assert.match(projected.progress.summary, /Word/); assert.equal(projected.progress.summary.includes('secret-canary'), false);
  assert.equal(projected.originalRequest, null); assert.equal(projected.execution.workerId, 'worker-1');
  assert.equal(projected.logs.traceId, 'work:root:JW-work-1');
  const detail = f.tasks.detail('JW-work-1', new URLSearchParams('conversationId=conversation-a')).item;
  assert.match(detail.originalRequest, /原始小红书目标/); assert.equal(detail.originalRequest.includes('sk-canarysecret'), false);
  assert.deepEqual(f.stores.root.db.prepare('SELECT value FROM ticket').all(), before);
  assert.deepEqual(f.ledgers.root.db.prepare('SELECT * FROM commands').all(), gatewayBefore);
  assert.equal(f.ledgers.root.db.prepare('SELECT COUNT(*) AS n FROM targets').get().n, 0);
});

test('exact conversation references include old messages and reject another conversation or a retired binding', t => {
  const f = fixture(t); for (let n = 0; n < 30; n++) work(f, String(n)); work(f, 'other', { conversationId: 'conversation-b' });
  const page = f.tasks.list(new URLSearchParams('conversationId=conversation-a&workRef=JW-work-0&workRef=JW-work-29'));
  assert.deepEqual(new Set(page.items.map(item => item.workRef)), new Set(['JW-work-0', 'JW-work-29']));
  assert.equal(page.items.every(item => item.status === 'queued' && item.execution.kind === 'unassigned' && item.execution.workerId === null), true);
  assert.throws(() => f.tasks.detail('JW-work-other', new URLSearchParams('conversationId=conversation-a')), error => error.status === 404);
  assert.throws(() => f.tasks.list(new URLSearchParams('conversationId=conversation-b')), error => error.status === 404);
  f.bind({ conversationId: 'conversation-new', generation: 4, dshSessionId: 'daily-new' });
  assert.throws(() => f.tasks.detail('JW-work-0', new URLSearchParams('conversationId=conversation-a')), error => error.status === 404);
});

test('task projections expose the owning matter when a work reference is linked', t => {
  const f = fixture(t), { workRef } = work(f, 'matter', { ticketId: 'matter-ticket', summary: '关联事项任务' });
  f.stores.root.tickets.save(ticket('matter-ticket'));
  f.settings.set('projects-matters', { revision: 3, value: { matters: [{ id: 'm-linked', title: '未来提醒支持提前完成', status: 'active', workRefs: [workRef] }] } });
  const item = f.tasks.detail(workRef, new URLSearchParams('conversationId=conversation-a')).item;
  assert.deepEqual(item.matter, { id: 'm-linked', title: '未来提醒支持提前完成', status: 'active' });
  const next = work(f, 'matter-next', { ticketId: 'matter-next-ticket', predecessorWorkRef: workRef });
  f.stores.root.tickets.save(ticket('matter-next-ticket'));
  assert.equal(f.tasks.detail(next.workRef, new URLSearchParams('conversationId=conversation-a')).item.predecessorWorkRef, workRef);
});

test('original task details retain their own GitHub readback with the owning organization stopped', t => {
  const f = fixture(t), { workRef } = work(f, 'draft', { ticketId: 'draft' });
  f.stores.root.tickets.save(ticket('draft', { ended: { outcome: 'stopped', by: 'human', reason: '已停止', at: later } }));
  const url = 'https://github.com/acme/widget/pull/19', registration = { workRef, ticketId: 'draft', repository: 'acme/widget' };
  const history = { registration, summary: '管理部已读回原草稿。', checkedAt: later, latest: { pull: { number: 19, url } } };
  const saved = f.ledgers.root.work(workRef);
  f.ledgers.root.db.prepare('UPDATE work_links SET value=? WHERE work_ref=?').run(JSON.stringify({ ...saved,
    githubDraftHistory: [history, { ...history, registration: { ...registration, ticketId: 'other' }, summary: '别单回执' }] }), workRef);
  f.phases.set('root', 'stopped');
  const item = f.tasks.detail(workRef, new URLSearchParams('conversationId=conversation-a')).item;
  assert.deepEqual(item.githubDraftHistory, [{ summary: history.summary, url, checkedAt: later }]);
  assert.equal(f.tasks.list(new URLSearchParams('conversationId=conversation-a')).items[0].githubDraftHistory, undefined);
});

test('fixed delegated identities expose the actual child Worker while root remains a proxy, and both share the JW trace', t => {
  const f = fixture(t), task = delegated(f);
  const root = f.tasks.detail(task.workRef, new URLSearchParams('conversationId=conversation-a')).item;
  assert.equal(root.execution.kind, 'delegated'); assert.equal(root.owner.instanceId, 'root'); assert.equal(root.execution.instanceId, 'studio');
  assert.equal(root.execution.ticketId, 'child'); assert.equal(root.execution.workerId, 'worker-child');
  assert.equal(root.execution.assignmentId, 'assignment-child'); assert.equal(root.execution.assignment.state, 'running');
  assert.equal(root.assignment.id, 'assignment-parent'); assert.equal(root.progress.organizationId, 'studio'); assert.equal(root.progress.source, 'worker-report');
  const page = f.tasks.list(new URLSearchParams('organizationId=root&organizationId=studio&limit=5'));
  assert.equal(page.organizations.length, 2); assert.equal(page.organizations[0].items.length, 1); assert.equal(page.organizations[1].items.length, 1);
  const child = page.organizations[1].items[0]; assert.equal(child.execution.kind, 'local'); assert.equal(child.organization.instanceId, 'studio');
  assert.equal(child.workRef, task.workRef); assert.equal(child.title, '原始任务parent'); assert.equal(child.logs.traceId, root.logs.traceId);
});

test('missing or mismatched child snapshots never fabricate a running local Worker or borrow a child task', t => {
  const f = fixture(t), task = delegated(f, { snapshot: false });
  let root = f.tasks.detail(task.workRef, new URLSearchParams('conversationId=conversation-a')).item;
  assert.equal(root.status, 'routing'); assert.equal(root.execution.workerId, null);
  task.binding.snapshot = { delegationId: 'wrong-delegation', parentTicketId: 'parent', parentAssignmentId: 'assignment-parent', childInstanceId: 'studio',
    status: 'running', ticketId: 'child', assignmentId: 'assignment-child', receipts: {} };
  f.stores.root.set(`process-delegation:out:${key('parent', 'assignment-parent')}`, task.binding);
  root = f.tasks.detail(task.workRef, new URLSearchParams('conversationId=conversation-a')).item;
  assert.equal(root.status, 'unknown'); assert.equal(root.execution.ticketId, null); assert.equal(root.execution.workerId, null);
});

test('a child completing its work does not mark the owning JW complete before parent reconciliation', t => {
  const f = fixture(t), task = delegated(f);
  task.child.ended = { outcome: 'completed', by: 'executor', at: later }; f.stores.studio.tickets.save(task.child);
  const root = f.tasks.detail(task.workRef, new URLSearchParams('conversationId=conversation-a')).item;
  assert.equal(root.status, 'waiting'); assert.match(root.statusLabel, /等待任务汇总/);
  assert.equal(root.acceptance, undefined);
  task.parent.ended = { outcome: 'completed', by: 'executor', at: later }; f.stores.root.tickets.save(task.parent);
  const detail = () => f.tasks.detail(task.workRef, new URLSearchParams('conversationId=conversation-a')).item;
  assert.equal(detail().status, 'completed');
  assert.equal(detail().acceptance, undefined);
  task.parent.assignments.at(-1).resultReviews = [{ id: 'group-review', evidenceRef: 'bound-child-result',
    decision: { kind: 'accept', summary: 'Checked the two exported records against the original request.', at: later } }];
  f.stores.root.tickets.save(task.parent);
  assert.equal(detail().acceptance.summary, 'Checked the two exported records against the original request.');
});

test('group task follows historical assignment bindings to the actual leaf and its artifacts after a move', t => {
  const f = fixture(t, ['root', 'studio', 'research']), first = delegated(f);
  const leaf = ticket('leaf'), manager = first.child, assignment = manager.assignments[0];
  first.parent.assignments[0].executionTarget = 'studio';
  assignment.executionTarget = 'research';
  f.stores.root.tickets.save(first.parent);
  f.stores.studio.tickets.save(manager);
  const { stateDir, workspace } = f.system.manager.instance('research').config;
  leaf.execution.directory = workspace;
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'report.csv'), 'a,b');
  const request = { ...first.request, delegationId: 'second', parentTicketId: manager.id, parentAssignmentId: assignment.id,
    parentDecisionId: manager.decisionId, targetInstanceId: 'research', path: ['root', 'studio'] };
  leaf.mandate.basis = { via: 'delegation', delegation: { ...request, parentInstanceId: 'studio' } };
  const url = '/jarvis/api/system/research/artifacts/leaf/report.csv';
  const artifact = { instanceId: 'research', ticketId: 'leaf', title: 'report.csv', url, downloadUrl: `${url}?download=1` };
  leaf.assignments[0].report = { state: 'ready', at: later, summary: 'export verified' };
  const snapshot = { delegationId: 'second', parentTicketId: manager.id, parentAssignmentId: assignment.id, childInstanceId: 'research',
    ticketId: leaf.id, assignmentId: leaf.assignments[0].id, status: 'completed', summary: 'export verified', artifacts: [artifact], receipts: {} };
  f.stores.studio.set(`process-delegation:route:${manager.origin.triggerId}`, 'research');
  f.stores.studio.set(`process-delegation:out:${key(manager.id, assignment.id)}`, { request, snapshot });
  f.stores.research.tickets.save(leaf);
  const item = f.tasks.detail(first.workRef, { conversationId: 'conversation-a' }).item;
  assert.deepEqual(item.delegations.map(hop => [hop.from.instanceId, hop.to.instanceId, hop.ticketId, hop.childTicketId]),
    [['root', 'studio', first.parent.id, manager.id], ['studio', 'research', manager.id, leaf.id]]);
  assert.equal(item.execution.workerId, 'worker-leaf'); assert.equal(item.execution.instanceId, 'research');
  assert.deepEqual(item.delegations[1].artifacts, [artifact]); assert.equal(item.delegations[1].report.summary, 'export verified');
  const timelineFiles = () => f.tasks.timelineArtifacts(item.logs.traceId).get(artifact.instanceId);
  assert.equal(timelineFiles(), undefined, 'a delegated link alone cannot authorize an existing file');
  writeFileSync(join(stateDir, 'task-files.json'), JSON.stringify({
    version: 1, tasks: { [leaf.id]: { workspace, artifacts: [{ path: 'report.csv' }] } },
  }));
  assert.deepEqual(timelineFiles().map(file => [file.url, file.kind, file.size]), [[url, 'data', null]]);
  assert.equal(f.tasks.list({ organizationId: 'research' }).items[0].logs.traceId, `work:root:${first.workRef}`);
  leaf.mandate.basis.delegation.parentAssignmentId = 'other-assignment'; f.stores.research.tickets.save(leaf);
  assert.equal(timelineFiles(), undefined);
  const mismatch = f.tasks.detail(first.workRef, { conversationId: 'conversation-a' }).item;
  assert.equal(mismatch.execution.workerId, null); assert.equal(mismatch.delegations[1].childTicketId, null);
});

test('preparing child work is visible without a fictitious Worker and does not duplicate a later Core ticket', t => {
  const f = fixture(t), prior = work(f, 'prior');
  const task = delegated(f, { snapshot: false, phase: 'preparing', predecessorWorkRef: prior.workRef });
  let child = f.tasks.list(new URLSearchParams('organizationId=studio')).items;
  assert.equal(child.length, 1); assert.equal(child[0].status, 'routing'); assert.equal(child[0].execution.workerId, null);
  assert.equal(child[0].workRef, task.workRef);
  assert.equal(child[0].predecessorWorkRef, prior.workRef);
  f.stores.studio.tickets.save(task.child);
  child = f.tasks.list(new URLSearchParams('organizationId=studio')).items;
  assert.equal(child.length, 1); assert.equal(child[0].ticketId, 'child');
});

test('stopped, unknown and absent authority preserve historical facts without displaying active execution', t => {
  const f = fixture(t), running = ticket('1'); work(f, '1', { ticketId: '1' }); f.stores.root.tickets.save(running);
  f.phases.set('root', 'stopped');
  let projected = f.tasks.detail('JW-work-1', new URLSearchParams('conversationId=conversation-a')).item;
  assert.equal(projected.availability, 'stored'); assert.equal(projected.status, 'unknown'); assert.equal(projected.recordedStatus, 'running');
  running.ended = { outcome: 'completed', by: 'executor', at: later }; f.stores.root.tickets.save(running);
  assert.equal(f.tasks.detail('JW-work-1', new URLSearchParams('conversationId=conversation-a')).item.status, 'completed');
  f.stores.root.db.prepare('DELETE FROM ticket WHERE id=?').run('1');
  projected = f.tasks.detail('JW-work-1', new URLSearchParams('conversationId=conversation-a')).item;
  assert.equal(projected.status, 'unavailable'); assert.equal(projected.execution.workerId, null);
});

test('completed adoption does not consult a retired legacy owner behind the configured Gateway', t => {
  const f = fixture(t); work(f, '1'); let consulted = false;
  f.runtime.gateway.service = () => ({ legacy: () => undefined });
  f.runtime.gateway.legacyService = () => { consulted = true; throw new Error('Retired legacy owner must not be consulted'); };
  assert.equal(f.tasks.list(new URLSearchParams('conversationId=conversation-a')).available, true);
  assert.equal(consulted, false);
});

test('a new queued assignment keeps the last real report without borrowing its old execution status', t => {
  const f = fixture(t), queued = ticket('1');
  queued.assignments[0].state = 'ended';
  queued.assignments[0].report = { state: 'blocked', summary: '上次真实回报' + '文'.repeat(5000), at };
  queued.assignments.push({ id: 'next-assignment', state: 'pending', createdAt: later });
  work(f, '1', { ticketId: '1' }); f.stores.root.tickets.save(queued);
  const current = f.tasks.detail('JW-work-1', new URLSearchParams('conversationId=conversation-a')).item;
  assert.equal(current.status, 'queued'); assert.equal(current.progress.state, 'blocked'); assert.equal(current.progress.at, at);
  assert.equal(current.progress.summary.endsWith('…'), true); assert.equal(current.execution.workerId, null);
});

test('organization lists prioritize active work, paginate actual rows and never inspect unselected organizations', t => {
  const f = fixture(t, ['root', 'studio', 'broken']);
  for (let n = 0; n < 8; n++) f.stores.root.tickets.save(ticket(String(n), n < 6 ? { ended: { outcome: 'completed', by: 'executor', at } } : {}));
  f.stores.broken.close(); delete f.stores.broken;
  writeFileSync(join(f.rootDir, 'instances', 'broken', 'state', 'orchestrator.sqlite'), 'not-sqlite');
  const first = f.tasks.list(new URLSearchParams('organizationId=root&limit=3'));
  assert.equal(first.available, true); assert.equal(first.items.length, 3); assert.ok(first.items.slice(0, 2).every(item => item.status === 'running'));
  assert.equal(first.nextCursor, 3);
  const next = f.tasks.list(new URLSearchParams(`organizationId=root&limit=3&cursor=${first.nextCursor}`));
  assert.equal(new Set([...first.items, ...next.items].map(item => item.id)).size, 6);
  assert.throws(() => f.tasks.list(new URLSearchParams('organizationId=missing')), error => error.status === 404);
  assert.equal(f.tasks.list(new URLSearchParams('organizationId=broken')).available, false);
});

test('managed source junction escapes are not read', t => {
  const f = fixture(t), external = join(f.directory, 'external'); mkdirSync(external);
  const state = join(f.rootDir, 'instances', 'escaped', 'state'); mkdirSync(dirname(state), { recursive: true });
  symlinkSync(external, state, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(external, 'orchestrator.sqlite'), 'outside-canary');
  f.system.nodes.push({ id: 'escaped', parent: 'root', name: 'escaped' });
  const result = f.tasks.list(new URLSearchParams('organizationId=escaped'));
  assert.equal(result.available, false); assert.deepEqual(result.items, []); assert.equal(JSON.stringify(result).includes('outside-canary'), false);
});

test('timeline retains registered versions without a separate bundle hash across a department stop and completion', t => {
  const id = 'dept-spec', f = fixture(t, ['root', id]), task = ticket('sample');
  const assignment = task.assignments[0], trace = 'ticket:' + id + ':' + task.id;
  const digest = value => createHash('sha256').update(value).digest('hex');
  const version = { path: 'report.md', size: 0, sha256: digest('') };
  const { stateDir: state, workspace } = f.system.manager.instance(id).config;
  task.execution.directory = workspace;
  mkdirSync(workspace, { recursive: true });
  const versionRoot = join(state, 'task-artifact-versions', digest(task.id), digest(assignment.id), version.sha256);
  mkdirSync(versionRoot, { recursive: true });
  writeFileSync(join(versionRoot, version.path), '');
  const register = currentBundle => writeFileSync(join(state, 'task-files.json'), JSON.stringify({
    version: 1, tasks: { [task.id]: { currentBundle, workspace: task.execution.directory,
      versions: [{ assignmentId: assignment.id, path: version.path, version }] } },
  }));
  register({ assignmentId: assignment.id, bundle: version.sha256 });
  f.stores[id].tickets.save(task);
  const read = () => f.tasks.timelineArtifacts(trace).get(id);
  const [file] = read();
  assert.equal(file.size, 0);
  assert.equal(file.at, assignment.startedAt);
  assert.equal(file.url, '/jarvis/api/system/dept-spec/artifacts/sample/@version/' + assignment.id + '/' + version.sha256 + '/report.md');
  f.phases.set(id, 'stopped');
  assert.deepEqual(read(), [file]);
  assignment.endedAt = later;
  assignment.state = 'ended';
  task.ended = { outcome: 'completed', by: 'executor', at: later };
  f.stores[id].tickets.save(task);
  assert.deepEqual(read(), [{ ...file, at: later }]);
  register({ assignmentId: 'other', bundle: version.sha256 });
  assert.equal(read(), undefined);
});

function bindTimelineChild(f, source, parent, assignment, target, child) {
  const identity = { delegationId: 'link-' + child.id, parentTicketId: parent.id, parentAssignmentId: assignment.id };
  const request = { ...identity, parentDecisionId: parent.decisionId, targetInstanceId: target, operation: 'submit', commandId: 'send-' + child.id };
  const snapshot = { ...identity, childInstanceId: target, ticketId: child.id, assignmentId: child.assignments[0].id, status: 'running' };
  f.stores[source].set('process-delegation:out:' + key(parent.id, assignment.id), { request, snapshot });
  child.mandate.basis = { via: 'delegation', delegation: { ...identity, parentInstanceId: source, parentDecisionId: parent.decisionId } };
}

function saveTimelineChildren(f, id, children) {
  const { stateDir, workspace } = f.system.manager.instance(id).config, tasks = {};
  mkdirSync(workspace, { recursive: true });
  for (const child of children) {
    const path = child.id + '.md';
    if (child.execution) child.execution.directory = workspace;
    f.stores[id].tickets.save(child);
    writeFileSync(join(workspace, path), child.id);
    tasks[child.id] = { workspace, artifacts: [{ path }] };
  }
  writeFileSync(join(stateDir, 'task-files.json'), JSON.stringify({ version: 1, tasks }));
}

test('timeline follows initial single-department routes across two levels without assignment targets', t => {
  const spec = 'dept-spec', dev = 'dept-dev', f = fixture(t, ['root', spec, dev]);
  f.system.nodes.find(node => node.id === dev).parent = spec;
  const parent = ticket('parent', { execution: undefined }), child = ticket('child', { execution: undefined }), leaf = ticket('leaf');
  const { workRef } = work(f, parent.id, { ticketId: parent.id });
  const route = 'process-delegation:route:' + parent.origin.triggerId;
  f.stores.root.tickets.save(parent);
  // bindInitialTargets only populates executionTargets for parallel selections.
  f.stores.root.set(route, { target: spec });
  f.stores[spec].set('process-delegation:route:' + child.origin.triggerId, { target: dev });
  bindTimelineChild(f, 'root', parent, parent.assignments[0], spec, child);
  bindTimelineChild(f, spec, child, child.assignments[0], dev, leaf);
  saveTimelineChildren(f, spec, [child]);
  saveTimelineChildren(f, dev, [leaf]);
  const read = () => [...f.tasks.timelineArtifacts('work:root:' + workRef)]
    .flatMap(([id, files]) => files.map(file => [id, file.ticketId, file.name]));
  const expected = [[spec, child.id, 'child.md'], [dev, leaf.id, 'leaf.md']];
  assert.deepEqual(read(), expected);
  f.stores.root.set(route, { target: dev });
  assert.deepEqual(read(), [], 'a route cannot authorize a binding to a different department');
  f.stores.root.set(route, { target: 'local' });
  const { kv } = countTimelineQueries(t);
  assert.deepEqual(read(), [], 'local selection must not follow a stale binding');
  assert.ok(kv.every(sql => !sql.includes('process-delegation:out:')), 'a local selection needs no outbound lookup even before execution starts');
  f.stores.root.delete(route);
  assert.deepEqual(read(), expected, 'a ticket without local execution can still have a verified outgoing binding');
  parent.execution = { directory: f.system.manager.instance('root').config.workspace };
  f.stores.root.tickets.save(parent);
  assert.deepEqual(read(), [], 'a local ticket without a route must ignore a stray outbound row');
  f.stores.root.set(route, spec);
  assert.deepEqual(read(), expected, 'legacy string routes are also valid when an execution directory was recorded');
  leaf.mandate.basis.delegation.parentDecisionId = 'wrong';
  f.stores[dev].tickets.save(leaf);
  assert.deepEqual(read(), [expected[0]], 'the route and outbound row alone cannot authorize a child');
});

function countTimelineQueries(t) {
  const kv = [], tickets = [];
  // Count executions rather than prepares, including a single statement reused in a loop.
  for (const method of ['get', 'all', 'iterate']) {
    const run = StatementSync.prototype[method];
    t.mock.method(StatementSync.prototype, method, function (...args) {
      if (/\bFROM\s+kv\b/i.test(this.sourceSQL)) kv.push([this.sourceSQL, ...args].join(' '));
      if (/\bFROM\s+ticket\b/i.test(this.sourceSQL)) tickets.push(this.sourceSQL);
      return run.apply(this, args);
    });
  }
  return { kv, tickets };
}

test('timeline batches 100 verified child tickets and their route lookups in the same department', t => {
  const target = 'dept-dev', next = 'dept-test', f = fixture(t, ['root', target, next]);
  f.system.nodes.find(node => node.id === next).parent = target;
  const parent = ticket('parent', { execution: undefined });
  parent.assignments = Array.from({ length: 100 }, (_, i) =>
    ({ id: 'round-' + i, state: 'ended', startedAt: at, executionTarget: target }));
  f.stores.root.tickets.save(parent);
  const children = parent.assignments.map((assignment, i) => {
    const child = ticket('child-' + i);
    bindTimelineChild(f, 'root', parent, assignment, target, child);
    return child;
  });
  saveTimelineChildren(f, target, children);
  const { kv, tickets } = countTimelineQueries(t);
  const files = f.tasks.timelineArtifacts('ticket:root:parent').get(target);
  assert.deepEqual(new Set(files.map(file => file.ticketId)), new Set(children.map(child => child.id)));
  assert.equal(tickets.length, 2, 'one parent read and one child batch');
  assert.match(tickets[1], /\bid\s+IN\s*\(/i);
  const outbound = kv.filter(sql => sql.includes('process-delegation:out:'));
  assert.equal(outbound.length, 1);
  assert.match(outbound[0], /\bkey\s+IN\s*\(/i);
  assert.ok(kv.length <= 2, 'at most one additional route batch for local children');

  // Two distinct parents at the next level also share one batch per department.
  const leaves = children.slice(0, 2).map((child, i) => {
    const leaf = ticket('leaf-' + i);
    child.assignments[0].executionTarget = next;
    f.stores[target].tickets.save(child);
    bindTimelineChild(f, target, child, child.assignments[0], next, leaf);
    return leaf;
  });
  saveTimelineChildren(f, next, leaves);
  tickets.length = kv.length = 0;
  const results = f.tasks.timelineArtifacts('ticket:root:parent');
  assert.deepEqual(results.get(next).map(file => file.ticketId).sort(), leaves.map(leaf => leaf.id));
  assert.equal(tickets.length, 3);
  assert.equal(kv.filter(sql => sql.includes('process-delegation:out:')).length, 2);
});

test('timeline polling skips local outbound lookups and reuses only unchanged file indexes', t => {
  const f = fixture(t, ['root', 'dept-dev']);
  const task = ticket('sample'), trace = 'ticket:root:sample';
  task.assignments = Array.from({ length: 100 }, (_, i) => ({ id: 'round-' + i, state: 'ended', startedAt: at }));
  const { stateDir, workspace } = f.system.manager.instance('root').config;
  task.execution.directory = workspace;
  f.stores.root.tickets.save(task);
  mkdirSync(workspace, { recursive: true });
  const file = join(workspace, 'report.md'), index = join(stateDir, 'task-files.json');
  const register = title => writeFileSync(index, JSON.stringify({
    version: 1, tasks: { [task.id]: { workspace, artifacts: [{ path: 'report.md', title }] } },
  }));
  writeFileSync(file, '内容');
  register('初稿');
  const { kv } = countTimelineQueries(t);
  const read = () => f.tasks.timelineArtifacts(trace).get('root')?.[0]?.title;
  const spy = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  const reads = () => spy.mock.calls.filter(call => call.arguments[0] === index).length;
  try {
    assert.equal(read(), '初稿');
    assert.equal(read(), '初稿');
    assert.ok(kv.length <= 2, 'at most one route lookup per poll');
    assert.ok(kv.every(sql => sql.includes('process-delegation:route:') && !sql.includes('process-delegation:out:')));
    assert.equal(reads(), 1);
    f.stores.root.set('process-delegation:route:' + task.origin.triggerId, { target: 'local' });
    register('终稿');
    fs.utimesSync(index, new Date(at), new Date(at)); // Same number of bytes, different modification time.
    assert.equal(read(), '终稿');
    assert.equal(reads(), 2);
    register('修改后的报告');
    assert.equal(read(), '修改后的报告');
    assert.equal(reads(), 3);
    rmSync(file);
    assert.equal(read(), undefined, 'a cached registration cannot hide a file deletion');
    writeFileSync(file, '已恢复');
    assert.equal(read(), '修改后的报告');
    assert.equal(reads(), 3);
    assert.ok(kv.every(sql => !sql.includes('process-delegation:out:')));
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

async function api(t, tasks, runtime = { state: async () => ({ runtime: 'dsh' }) }) {
  const ctx = { webServer: { port: 0 }, connection: { requestRejection: req => req.headers['x-test-session'] === 'signed' ? undefined : 401 } };
  const server = createServer(createJarvisHandler(ctx, runtime, { csrf: 'csrf', tasks }));
  let createConnection;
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
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest(`http://127.0.0.1:${ctx.webServer.port}/jarvis${path}`, { method, createConnection,
      headers: { 'x-test-session': 'signed', 'x-jarvis-csrf': 'csrf', ...headers } }, res => {
      let value = ''; res.setEncoding('utf8'); res.on('data', chunk => { value += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, value: JSON.parse(value) }));
    }); req.on('error', reject); req.end();
  });
}
test('task HTTP routes require login and same-origin, reject mutations, advertise capability and preserve conversation scope', async t => {
  const f = fixture(t); work(f, '1'); const request = await api(t, f.tasks, f.runtime);
  for (const path of ['/api/tasks?conversationId=conversation-a', '/api/tasks/JW-work-1?conversationId=conversation-a']) {
    assert.equal((await request(path, { headers: { 'x-test-session': '' } })).status, 401);
    for (const headers of [{ origin: 'https://external.invalid' }, { 'sec-fetch-site': 'cross-site' }, { host: 'external.invalid' }]) assert.equal((await request(path, { headers })).status, 403);
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await request(path, { method })).status, 405);
    assert.equal((await request(path)).headers['cache-control'], 'no-store');
  }
  assert.equal((await request('/api/state')).value.tasksAvailable, true);
  assert.equal((await request('/api/tasks/JW-work-1?conversationId=other')).status, 404);
  assert.equal((await request('/api/tasks')).status, 400);
  const unavailable = await api(t); assert.equal((await unavailable('/api/tasks?conversationId=conversation-a')).status, 503);
  const failure = await api(t, { list: () => { throw new Error('private-path-password'); } });
  assert.deepEqual((await failure('/api/tasks?conversationId=conversation-a')).value, { error: '服务暂时无法处理请求' });
});

function pending(f, phase = 'preparing') {
  const task = delegated(f, { snapshot: false, phase });
  const { request, parent, binding } = task;
  const out = 'process-delegation:out:' + key(parent.id, request.parentAssignmentId);
  const incoming = 'process-delegation:in:' + request.delegationId;
  binding.snapshot = { delegationId: request.delegationId, parentTicketId: parent.id, parentAssignmentId: request.parentAssignmentId,
    childInstanceId: 'studio', status: 'pending', receipts: { [request.commandId]: 'pending' } };
  parent.assignments[0].report = { state: 'waiting', summary: 'Waiting for child admission.', at };
  f.stores.root.tickets.save(parent);
  f.stores.root.set(out, binding);
  return { ...task, out, incoming, read: () => f.tasks.detail(task.workRef, { conversationId: 'conversation-a' }).item };
}

test('an active outgoing binding shows the real department during wake, preparation and admission without claiming a Worker', t => {
  const f = fixture(t), task = pending(f);
  f.system.nodes[1].name = '测试验收部';
  f.system.autoWakeChildren = true;
  f.stores.root.set(task.out, { request: task.request, submitAttempted: false });
  f.stores.studio.delete(task.incoming);
  f.phases.set('studio', 'stopped');
  assert.match(task.read().statusLabel, /等待唤醒/);
  const status = f.system.manager.status;
  f.system.manager.status = () => ({ instances: status().instances.map(item =>
    item.instanceId === 'studio' ? { ...item, explicitlyStopped: true } : item) });
  assert.equal(task.read().status, 'unknown');
  f.system.manager.status = status;
  f.phases.set('studio', 'starting');
  assert.match(task.read().statusLabel, /启动中/);
  f.phases.set('studio', 'running');
  assert.match(task.read().statusLabel, /等待接单/);
  f.stores.root.set(task.out, task.binding);
  for (const [phase, label] of [['queued', /排队/], ['preparing', /准备/], ['routed', /等待接单确认/]]) {
    f.stores.studio.set(task.incoming, { source: 'root', request: task.request, phase, summary: 'private preparation contents' });
    const detail = task.read();
    for (const item of [detail, f.tasks.list({ conversationId: 'conversation-a' }).items[0], f.tasks.list({ organizationId: 'root' }).items[0]]) {
      assert.equal(item.status, 'routing');
      assert.equal(item.execution.name, '测试验收部');
      assert.equal(item.execution.ticketId, null);
      assert.equal(item.execution.workerId, null);
      assert.match(item.statusLabel, label);
      assert.match(item.progress.summary, /测试验收部/);
      assert.doesNotMatch(JSON.stringify(item), /private preparation contents|Waiting for child admission/);
    }
    assert.equal(detail.delegations[0].statusLabel, detail.statusLabel);
    assert.match(f.tasks.list({ organizationId: 'studio' }).items[0].statusLabel, label);
  }
  for (const [patch, label] of [[{ prepared: true }, /准备完成/], [{ preparation: { pausedAt: 1 } }, /挂起/],
    [{ preparation: { retryAt: 1 } }, /重试/]]) {
    f.stores.studio.set(task.incoming, { source: 'root', request: task.request, phase: 'preparing', ...patch });
    assert.match(task.read().statusLabel, label);
  }
  f.stores.studio.tickets.save(task.child);
  f.stores.root.set(task.out, { ...task.binding, snapshot: { ...task.binding.snapshot, ticketId: task.child.id, status: 'running' } });
  assert.equal(task.read().execution.workerId, 'worker-child');
  assert.equal(task.read().progress.summary, '下级真实进展');
});

test('a pending snapshot cannot override blocked, cancelled, terminal, stale or unverified state', t => {
  const f = fixture(t), { read, binding, out, parent, incoming, request } = pending(f);
  for (const patch of [{ stopped: true }, { finished: true }, { error: 'private IPC failure' }, { replacement: {} },
    { request: { ...request, parentDecisionId: 'other' } }, { snapshot: { ...binding.snapshot, delegationId: 'other' } },
    { snapshot: { ...binding.snapshot, receipts: { [request.commandId]: 'denied' } } }]) {
    f.stores.root.set(out, { ...binding, ...patch });
    assert.equal(read().status, 'unknown');
    assert.doesNotMatch(JSON.stringify(read()), /private IPC failure/);
  }
  f.stores.root.set(out, binding);
  for (const id of ['root', 'studio']) {
    f.phases.set(id, 'failed');
    assert.equal(read().status, 'unknown');
    f.phases.set(id, 'running');
  }
  f.stores.studio.set(incoming, { source: 'other', request, phase: 'preparing' });
  assert.equal(read().status, 'unknown');
  f.stores.studio.set(incoming, { source: 'root', request, phase: 'failed', error: 'private IPC failure' });
  assert.equal(read().status, 'failed');
  f.stores.studio.set(incoming, { source: 'root', request, phase: 'preparing' });
  for (const [patch, label] of [
    [{ assignments: [{ ...parent.assignments[0], report: { state: 'blocked', summary: '执行受阻回报', at } }] }, '执行受阻'],
    [{ attention: { id: 'q', question: '请确认' } }, '等待答复'],
    [{ cancellation: { requestedAt: at } }, '正在取消，等待确认'],
    [{ ended: { outcome: 'completed', at } }, '已完成'],
  ]) {
    f.stores.root.tickets.save({ ...parent, ...patch });
    const item = read();
    assert.equal(item.statusLabel, label);
    assert.doesNotMatch(JSON.stringify(item), /正在准备|等待接单/);
  }
});

test('the matter audit and task list include a pending parallel leaf without replacing a real Worker or borrowing old assignments', async t => {
  const f = fixture(t, ['root', 'studio', 'qa', 'review']), task = delegated(f);
  f.system.nodes[3].parent = 'qa';
  const assignment = task.parent.assignments[0];
  assignment.executionTargets = ['studio', 'qa'];
  f.stores.root.tickets.save(task.parent);
  f.stores.root.delete('process-delegation:out:' + key(task.parent.id, assignment.id));
  for (const target of assignment.executionTargets) {
    const request = { ...task.request, targetInstanceId: target, delegationId: target };
    f.stores.root.set('process-delegation:out:' + key(task.parent.id, assignment.id, target), {
      ...(target === 'studio' ? task.binding : { request, snapshot: { ...task.binding.snapshot, delegationId: target, childInstanceId: target, ticketId: 'qa-1' } }),
      parallelTarget: target,
    });
    if (target !== 'qa') continue;
    const qa = ticket('qa-1');
    qa.mandate.basis = { via: 'delegation', delegation: { ...request, parentInstanceId: 'root' } };
    f.stores.qa.tickets.save(qa);
    const leaf = { ...request, targetInstanceId: 'review', delegationId: 'review', parentTicketId: qa.id, parentDecisionId: qa.decisionId,
      parentAssignmentId: qa.assignments[0].id, path: ['root', 'qa'] };
    f.stores.qa.set('process-delegation:out:' + key(qa.id, leaf.parentAssignmentId), { request: leaf });
    f.stores.review.set('process-delegation:in:review', { source: 'qa', request: leaf, phase: 'preparing' });
  }
  const item = f.tasks.list({ conversationId: 'conversation-a' }).items[0];
  assert.equal(item.execution.workerId, 'worker-child');
  assert.equal(item.progress.summary, '下级真实进展');
  assert.match(item.statusLabel, /组织review.*准备/);
  assignment.executionTargets.reverse();
  f.stores.root.tickets.save(task.parent);
  const reversed = f.tasks.list({ conversationId: 'conversation-a' }).items[0];
  assert.equal(reversed.execution.workerId, 'worker-child');
  assert.equal(reversed.progress.summary, '下级真实进展');
  const request = await api(t, f.tasks, f.runtime);
  f.runtime.store.setting = () => ({ revision: 1, value: { projects: [], matters: [
    { id: 'm-test', title: '待准备的任务', workRefs: [task.workRef], conversationId: 'conversation-a' },
  ] } });
  const audit = await request('/api/projects-matters/matters/m-test/audit');
  assert.equal(audit.status, 200);
  const row = audit.value.tickets[0];
  assert.match(row.organizationName, /组织studio.*组织review/);
  assert.match(row.status, /组织review.*准备/);
  assert.equal(row.summary, '下级真实进展');
  assignment.state = 'ended';
  task.parent.assignments.push({ id: 'latest', executionTarget: 'local', state: 'pending', createdAt: later });
  f.stores.root.tickets.save(task.parent);
  const after = f.tasks.detail(task.workRef, { conversationId: 'conversation-a' }).item;
  assert.equal(after.status, 'queued');
  assert.doesNotMatch(after.statusLabel, /组织review/);
});

test('polling scans admitted identities once per query, preserving local, pending and failed rows through pagination', t => {
  const f = fixture(t), { request } = delegated(f);
  f.stores.studio.tickets.save(ticket('local'));
  for (const phase of ['preparing', 'failed']) {
    f.stores.studio.set('process-delegation:in:' + phase, {
      source: 'root', phase, request: { ...request, delegationId: phase, parentTicketId: phase },
    });
  }
  const prepare = DatabaseSync.prototype.prepare, plans = [];
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('process-delegation:in:%')) {
      const query = prepare.call(this, 'EXPLAIN QUERY PLAN ' + sql);
      plans.push(query.all(...(sql.includes('LIMIT') ? [2, 0] : [])).map(row => row.detail).join('\n'));
    }
    return prepare.call(this, sql);
  });
  const results = [];
  let cursor = 0;
  do {
    const page = f.tasks.list({ organizationId: 'studio', cursor, limit: 1 });
    assert.equal(page.available, true);
    assert.equal(page.items.length, 1);
    results.push(page.items[0].id);
    cursor = page.nextCursor;
  } while (cursor != null && results.length < 6);
  assert.deepEqual(results, ['studio:delegation:preparing', 'studio:local', 'studio:child', 'studio:delegation:failed']);
  assert.ok(plans.length);
  for (const plan of plans) assert.doesNotMatch(plan, /CORRELATED/);
});

test('a live intermediate department can confirm leaf admission while its own parent is blocked', t => {
  const f = fixture(t, ['root', 'studio', 'review']);
  const { parent, child, workRef, request } = delegated(f);
  f.system.nodes[2].parent = 'studio';
  parent.assignments[0].report = { state: 'blocked', summary: '等待下级连接恢复', at };
  child.assignments[0].report = { state: 'waiting', summary: 'Waiting for child admission.', at };
  f.stores.root.tickets.save(parent);
  f.stores.studio.tickets.save(child);
  const leaf = { ...request, path: ['root', 'studio'], targetInstanceId: 'review', delegationId: 'review',
    parentTicketId: child.id, parentDecisionId: child.decisionId, parentAssignmentId: child.assignments[0].id };
  f.stores.studio.set('process-delegation:out:' + key(child.id, leaf.parentAssignmentId), { request: leaf });
  f.stores.review.set('process-delegation:in:review', { source: 'studio', request: leaf, phase: 'routed' });
  const read = () => f.tasks.detail(workRef, { conversationId: 'conversation-a' }).item;
  const item = read();
  assert.equal(item.status, 'blocked');
  assert.match(item.statusLabel, /执行受阻.*组织review.*等待接单确认/);
  assert.equal(item.progress.summary, '等待下级连接恢复');
  assert.equal(item.delegations.at(-1).childTicketId, null);
  assert.doesNotMatch(JSON.stringify(item), /Waiting for child admission/);
  f.phases.set('studio', 'stopped');
  assert.doesNotMatch(JSON.stringify(read()), /等待接单确认/);
});

test('a parent Router failure survives the completed child projection without claiming a running Worker', t => {
  const f = fixture(t), { parent, child, workRef } = delegated(f);
  child.ended = { outcome: 'completed', at: later };
  f.stores.studio.tickets.save(child);
  const a = parent.assignments[0];
  a.report = { state: 'waiting', at, summary: 'review the exact evidence' };
  a.resultReviews = [{ id: 'review', summary: a.report.summary, modelFailure: { code: 'QUOTA', model: 'fixture/expired', turn: 86, at: later,
    reportRef: key('report', a.id, a.report.state, at, a.report.summary) } }];
  f.stores.root.tickets.save(parent);
  const read = () => f.tasks.detail(workRef, { conversationId: 'conversation-a' }).item;
  const item = read();
  assert.equal(item.status, 'blocked'); assert.match(item.statusLabel, /复核受阻.*配额/);
  assert.equal(item.execution.workerId, null); assert.equal(item.progress.organizationId, 'root');
  assert.match(item.progress.summary, /fixture\/expired/);
  assert.equal(item.delegations[0].status, 'completed');
  a.resultReviews[0].modelFailure.retrySentAt = later;
  f.stores.root.tickets.save(parent);
  assert.match(read().statusLabel, /已重投/);
  a.report.at = later;
  f.stores.root.tickets.save(parent);
  assert.notEqual(read().progress.source, 'router');
});

test('a queued work shows only its own active Router evaluation, even before ticket creation', t => {
  const f = fixture(t), { workRef, command } = work(f, 'route');
  const ref = { source: 'jarvis', id: command.threadId }, thread = 'jarvis:' + ref.id;
  const trigger = { id: command.triggerId, threads: [ref], actor: { id: 'user', source: 'jarvis' }, human: true, at };
  f.stores.root.triggers.save(trigger);
  f.stores.root.triggers.saveDisposition(trigger.id, { evalId: 'current' });
  f.stores.root.threads.save({ key: thread, pending: [], evaluating: { id: 'current', triggerIds: [trigger.id],
    modelFailure: { turn: 12, code: 'AUTH', at, model: 'example/unavailable' } } });
  const read = () => f.tasks.detail(workRef, { conversationId: 'conversation-a' }).item;
  assert.match(read().statusLabel, /派工受阻.*认证/); assert.equal(read().execution.workerId, null);
  f.stores.root.triggers.saveDisposition(trigger.id, { evalId: 'other' });
  assert.equal(read().status, 'queued');
});

test('matter and predecessor links fail closed for conflicting and cross-conversation records', t => {
  const f = fixture(t), prior = work(f, 'prior', { conversationId: 'conversation-b' });
  const { workRef } = work(f, 'next', { predecessorWorkRef: prior.workRef });
  const read = () => f.tasks.detail(workRef, { conversationId: 'conversation-a' }).item;
  const matter = { id: 'private', title: 'private', workRefs: [workRef], conversationId: 'conversation-b' };
  f.settings.set('projects-matters', { value: { matters: [matter] } });
  assert.equal(read().matter, undefined); assert.equal(read().predecessorWorkRef, undefined);
  f.settings.set('projects-matters', { value: { matters: [{ ...matter, conversationId: 'conversation-a' }, matter] } });
  assert.equal(read().matter, undefined);
});

test('a live help request is bound to its original department and revision without granting read or starting work', t => {
  const f = fixture(t), { workRef, binding, parent, child, request } = delegated(f);
  const help = { id: 'gap', revision: 1, assignmentId: child.assignments[0].id, status: 'open', missing: '缺基础版本',
    continuing: '准备页面测试', checks: ['积分流水'] };
  request.taskContext = { materialMode: 'pull' };
  binding.snapshot.help = { sequence: 1, requests: [help] };
  f.stores.root.set('process-delegation:out:' + key(parent.id, request.parentAssignmentId), binding);
  const id = key('parent-help', request.delegationId, help.id, '1', help.assignmentId);
  const row = { id, delegationId: request.delegationId, request: help, ticketId: parent.id, assignmentId: request.parentAssignmentId, receivedAt: at };
  f.stores.root.set('process-delegation:help:' + id, row);
  const read = () => f.tasks.detail(workRef, new URLSearchParams('conversationId=conversation-a')).item;
  const before = f.stores.root.db.prepare('SELECT value FROM kv').all();
  const gap = read().delegations[0].help[0];
  assert.equal(gap.label, '上级已收到，待处理');
  assert.equal(gap.missing, '缺基础版本');
  assert.equal(gap.continuing, '准备页面测试');
  assert.deepEqual(f.stores.root.db.prepare('SELECT value FROM kv').all(), before);
  f.stores.root.set('process-delegation:help:' + id, { ...row, modelFailure: { code: 'AUTH', model: 'controlled', at } });
  assert.match(read().delegations[0].help[0].error, /认证失败/);
  f.stores.root.set('process-delegation:help:' + id, { ...row, assignmentId: 'other' });
  assert.equal(read().delegations[0].help, undefined);
  const receiver = 'replacement';
  binding.snapshot.assignmentId = receiver;
  binding.snapshot.help.requests = [{ ...help, status: 'answered', revision: 2, assignmentId: receiver }];
  binding.snapshot.receipts = { response: 'applied' };
  binding.snapshot.awaitingWorker = ['response'];
  binding.commands = { response: { request: { ...request, commandId: 'response', help } } };
  f.stores.root.set('process-delegation:help:' + id, { ...row, reply: 'response', receivingAssignmentId: receiver });
  const refresh = () => {
    f.stores.root.set('process-delegation:out:' + key(parent.id, request.parentAssignmentId), binding);
    return read().delegations[0].help[0];
  };
  assert.equal(refresh().label, '答复已到部门，等待 Worker 读取');
  binding.snapshot.awaitingWorker = [];
  binding.commands.response.settled = true;
  assert.equal(refresh().label, 'Worker 已读取答复，待核实补件');
});

test('the owner shows the current verification gap while completed children stay completed', t => {
  const f = fixture(t), { parent, child, workRef } = delegated(f);
  child.ended = { outcome: 'completed', at: later };
  f.stores.studio.tickets.save(child);
  const a = parent.assignments[0];
  a.report = { state: 'waiting', at, summary: 'Review' };
  a.resultReviews = [{ id: 'review', summary: a.report.summary }];
  f.stores.root.tickets.save(parent);
  const read = () => f.tasks.detail(workRef, { conversationId: 'conversation-a' }).item;
  for (const outcome of ['failed', 'incomplete']) {
    f.stores.root.set('process-delegation:business-results:review', { ticketId: parent.id, assignmentId: a.id, assessedAt: later,
      assessment: { outcome }, observations: { raw: 'hidden-evidence' } });
    const item = read();
    assert.equal(item.status, 'blocked');
    assert.match(item.statusLabel, outcome === 'failed' ? /未达到/ : /尚缺/);
    assert.equal(item.delegations[0].status, 'completed');
    assert.equal(item.execution.workerId, null);
    assert.doesNotMatch(JSON.stringify(item), /hidden-evidence/);
  }
  a.resultReviews[0].id = 'replaced';
  f.stores.root.tickets.save(parent);
  assert.doesNotMatch(read().statusLabel, /尚缺/);
});
