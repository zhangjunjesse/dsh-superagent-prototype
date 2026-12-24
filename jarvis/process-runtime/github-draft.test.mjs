import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DelegatedGithubDrafts, requestDraftAuthorization } from './github-draft.mjs';
import { ProcessPeer } from './ipc.mjs';

const candidate = { repository: 'acme/widgets', head: 'feature/filters', base: 'main', candidateSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) };
const request = { ...candidate, ticketId: 'dev-ticket', assignmentId: 'dev-assignment' };
const link = (parent, child) => ({
  delegationId: parent + '-' + child, parentInstanceId: parent, parentTicketId: parent + '-ticket',
  parentAssignmentId: parent + '-assignment', parentDecisionId: parent + '-decision', childInstanceId: child,
  childTicketId: child + '-ticket', childAssignmentId: child + '-assignment', childDecisionId: child + '-decision',
});

function organizations(beforeCreate = () => {}, authorize = (broker, owner, input) => broker.authorize(owner, 1, input)) {
  let broker, cancelled = false;
  const writes = [], parents = { dev: 'management', management: 'group' }, instances = new Map();
  for (const [id, child] of [['group', 'management'], ['management', 'dev'], ['dev', null]]) {
    const item = { phase: 'running', generation: 1, config: { instanceId: id, allowedParents: parents[id] ? [parents[id]] : [],
      delegationTargets: child ? [{ instanceId: child }] : [] } };
    item.peer = { async call(method, input) {
      if (method === 'githubDraft.binding') {
        assert.equal(input.ticketId, id + '-ticket');
        assert.equal(input.assignmentId, id + '-assignment');
        assert.deepEqual(input.child, child ? link(id, child) : undefined);
        if (id === 'group' && cancelled) throw Error('Original grant revoked');
        return parents[id] ? { parent: link(parents[id], id) } : { operationId: '1'.repeat(64), allowPush: false };
      }
      if (method === 'githubDraft.remember') {
        assert.equal(id, 'group'); assert.equal(input.ownerInstanceId, 'management');
        assert.equal(input.hop.request.candidateSha, candidate.candidateSha);
        return { registered: true };
      }
      assert.equal(method, 'githubDraft.perform');
      assert.equal(id, 'management');
      beforeCreate(() => { cancelled = true; }, instances);
      await authorize(broker, item, { token: input.token, phase: 'create' });
      writes.push(input.operationId);
      return { ...candidate, number: 31, url: 'https://github.com/acme/widgets/pull/31',
        draft: true, observedBaseSha: candidate.baseSha, operationId: input.operationId };
    } };
    instances.set(id, item);
  }
  broker = new DelegatedGithubDrafts(id => instances.get(id), () => false);
  return { deliver: () => broker.deliver(instances.get('dev'), 1, request), writes };
}

test('a department delivers through its actual parent and a replay retains the original operation identity', async () => {
  const team = organizations();
  const receipt = await team.deliver();
  assert.equal(receipt.url, 'https://github.com/acme/widgets/pull/31');
  assert.equal((await team.deliver()).operationId, receipt.operationId);
});

test('a slow three-department authorization can finish both inspect and create, and still observes revocation', async t => {
  for (const revokeAt of [undefined, 24_000]) await t.test(revokeAt ? 'group revokes during the check' : 'all departments confirm', async s => {
    s.mock.timers.enable({ apis: ['setTimeout'] });
    const team = organizations((revoke, instances) => {
      if (revokeAt) setTimeout(revoke, revokeAt);
      for (const item of instances.values()) {
        const call = item.peer.call.bind(item.peer);
        item.peer.call = async (method, ...args) => {
          if (method === 'githubDraft.binding') await new Promise(resolve => setTimeout(resolve, 11_000));
          return call(method, ...args);
        };
      }
    }, async (broker, owner, input) => {
      const channel = new EventEmitter();
      channel.connected = true;
      channel.send = (message, callback) => queueMicrotask(() => { channel.emit('message', message); callback(); });
      const peer = new ProcessPeer(channel, { 'githubDraft.authorize': value => broker.authorize(owner, 1, value) });
      try {
        await requestDraftAuthorization(peer, { token: input.token, phase: 'inspect' });
        await requestDraftAuthorization(peer, input);
      } finally { peer.close(); }
    });
    const result = revokeAt ? assert.rejects(team.deliver(), /revoked/) : team.deliver();
    const settled = Promise.allSettled([result]);
    for (let elapsed = 0; elapsed <= 100_000; elapsed += 1_000) {
      await new Promise(resolve => setImmediate(resolve));
      s.mock.timers.tick(1_000);
    }
    const [outcome] = await settled;
    if (outcome.status === 'rejected') throw outcome.reason;
    assert.equal(team.writes.length, revokeAt ? 0 : 1);
  });
});

test('the original group cancelling after inspection prevents the management connection from creating a draft', async () => {
  const team = organizations(revoke => revoke());
  await assert.rejects(team.deliver(), /revoked/);
  assert.deepEqual(team.writes, []);
});

test('restarting the worker organization fences the old request before a remote write', async () => {
  const team = organizations((_revoke, instances) => { instances.get('dev').generation++; });
  await assert.rejects(team.deliver(), /no longer owns/);
  assert.deepEqual(team.writes, []);
});

test('removing a direct department relationship prevents a previously dispatched draft from being created', async () => {
  const team = organizations((_revoke, instances) => { instances.get('management').config.delegationTargets = []; });
  await assert.rejects(team.deliver(), /relationship changed/);
  assert.deepEqual(team.writes, []);
});

test('the original group can still check its delivery when the worker and its task have stopped', async () => {
  const operationId = 'd'.repeat(64), record = { operationId, ownerInstanceId: 'management' }, methods = [];
  const group = { config:{instanceId:'group'}, generation:2, phase:'running', peer:{ async call(method, args) {
    assert.equal(method,'githubDraft.historyBinding'); return args.operationId === operationId ? record : null;
  } } };
  const owner = { config:{instanceId:'management'}, generation:3, phase:'stopped', peer:{ async call(method, args) {
    methods.push(method); assert.equal(args.groupInstanceId,'group'); assert.deepEqual(args.record,record);
    return {operationId,state:'pushed',message:'来源分支已推送。'};
  } } };
  const broker = new DelegatedGithubDrafts(id => id === 'management' ? owner : undefined, () => false);
  assert.equal((await broker.history(group, 2, {operationId})).state, 'unavailable');
  await assert.rejects(broker.history(group, 2, {operationId:'e'.repeat(64)}), /没有登记/);
  owner.phase = 'running';
  assert.equal((await broker.history(group, 2, {operationId})).state, 'pushed');
  assert.deepEqual(methods,['githubDraft.observe']);
});

test('the original order supplies the two departments with separate object packs and fences a local upload after withdrawal', async t => {
  const directory = await mkdtemp(join(tmpdir(),'sj-draft-hops-'));
  t.after(() => rm(directory,{recursive:true, force:true}));
  const departments = new Map(), order = 'd'.repeat(64);
  let allowPush = true, attempts = 0, registrations = 0, restrictOnRegistration = false;
  async function pack(id, bytes) {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await writeFile(join(directory,id,'github-draft-packs',sha256+'.pack'), bytes);
    return {sha256,bytes:bytes.length};
  }
  const read = (id, descriptor) => readFile(join(directory,id,'github-draft-packs',descriptor.sha256+'.pack'),'utf8');
  const broker = new DelegatedGithubDrafts(id => departments.get(id), () => false);
  for (const [id, parent, child] of [['group',null,'management'],['management','group','dev'],['dev','management',null]]) {
    const stateDir = join(directory,id);
    await mkdir(join(stateDir,'github-draft-packs'), {recursive:true});
    const item = {phase:'running', generation:1, config:{instanceId:id,stateDir,allowedParents:parent?[parent]:[],
      delegationTargets:child?[{instanceId:child}]:[]}};
    item.peer = {async call(method, input) {
      if (method === 'githubDraft.binding') return parent ? {parent:link(parent,id)} : {operationId:order,allowPush};
      if (method === 'githubDraft.remember') {
        assert.equal(id,'group'); assert.equal(input.operationId,order);
        registrations++;
        if (restrictOnRegistration) allowPush = false;
        return { registered:true };
      }
      if (method === 'githubDraft.seed') {
        assert.equal(id,'management'); assert.equal(input.operationId,order);
        return {operationId:order,seed:await pack(id,'initial repository tree')};
      }
      if (method === 'githubDraft.export') {
        assert.equal(id,'dev'); assert.equal(input.request.ticketId,'dev-ticket');
        return {operationId:order,pack:await pack(id,'authorized committed objects')};
      }
      assert.equal(method,'githubDraft.performLocal'); assert.equal(id,'management');
      assert.equal(await read(id,input.proof.pack),'authorized committed objects');
      await broker.authorize(item,1,{token:input.token,phase:'push'}); attempts++;
      return {number:7};
    }};
    departments.set(id,item);
  }
  const dev = departments.get('dev'), seed = await broker.prepare(dev,1,request);
  assert.equal(await read('dev',seed.seed),'initial repository tree');
  assert.deepEqual(await broker.deliverLocal(dev,1,request),{number:7});
  assert.equal(registrations,1);
  restrictOnRegistration = true;
  await assert.rejects(broker.deliverLocal(dev,1,request),/remote commits only/);
  assert.equal(registrations,2);
  await assert.rejects(broker.deliverLocal(dev,1,request),/remote commits only/);
  assert.equal(registrations,2);
  assert.equal(attempts,1);
});

test('V2 revokes a same-generation grant while a delayed registration is still pending and does not fall back on mixed versions', async t => {
  for (const mode of ['revoked', 'old peer', 'sent']) await t.test(mode, async () => {
    const instances = new Map(), writes = [], tombstones = new Set();
    const broker = new DelegatedGithubDrafts(id => instances.get(id), () => false, { protocol: 2 });
    const operationId = 'c'.repeat(64);
    for (const [id, parent, child] of [['group', null, 'management'], ['management','group','dev'], ['dev','management',null]]) {
      const item = { phase: 'running', generation: 1, config: { instanceId: id, allowedParents: parent ? [parent] : [],
        delegationTargets: child ? [{ instanceId: child }] : [] } };
      item.peer = { async call(method, input) {
        if (method === 'githubDraft.binding') return parent ? { parent: link(parent,id) } : { operationId, allowPush: false };
        if (method === 'githubDraft.remember') return { registered: true };
        if (method === 'githubDraft.permitV2') {
          if (id === 'group' && mode === 'old peer') throw new Error('Unsupported private method');
          if (id === 'group' && mode === 'revoked') await broker.revoke(item, 'group-ticket');
          return { protocol: 2, registered: true, operationId, instanceId: id, token: input.token, revision: 'd'.repeat(64) };
        }
        assert.equal(id, 'management');
        if (method === 'githubDraft.revokeV2') {
          tombstones.add(input.token);
          return { revoked: true, ...input, issued: writes.length ? ['create'] : [] };
        }
        assert.equal(method, 'githubDraft.performV2');
        await broker.authorize(item, 1, { token: input.token, phase: 'create' });
        assert.equal(tombstones.has(input.token), false);
        writes.push(input.token);
      } };
      instances.set(id, item);
    }
    const result = broker.deliver(instances.get('dev'), 1, request);
    if (mode === 'sent') await result;
    else await assert.rejects(result, /撤销|Unsupported/);
    assert.equal(tombstones.size, 1);
    assert.equal(writes.length, mode === 'sent' ? 1 : 0);
  });
});

async function durableOrganizations(t) {
  const rootDir = await mkdtemp(join(tmpdir(), 'sj-draft-journal-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const instances = new Map(), calls = [], writes = [];
  const open = () => new DelegatedGithubDrafts(id => instances.get(id), () => false, { protocol: 2, rootDir,
    ownerDirectories: () => [...instances.values()].map(entry => entry.config.stateDir) });
  let broker = open();
  const config = { offline: false, pending: false, repositoryId: 73 };
  function organization(id, parent, children) {
    const item = { phase: 'running', generation: 1, config: { instanceId: id, stateDir: join(rootDir, id),
      allowedParents: parent ? [parent] : [], delegationTargets: children.map(instanceId => ({ instanceId })) } };
    item.peer = { async call(method, input) {
      const operationId = (id === 'group' && input.child?.childInstanceId === 'second' ? 'a' : 'b').repeat(64);
      if (method === 'githubDraft.binding') return parent ? { parent: link(parent, id) } : { operationId, allowPush: false };
      if (method === 'githubDraft.remember') return { registered: true };
      if (method === 'githubDraft.permitV2') return { protocol: 2, registered: true, operationId: input.operationId,
        instanceId: id, token: input.token, revision: 'd'.repeat(64) };
      if (method === 'githubDraft.revokeV2') {
        calls.push([id, input.token]);
        if (config.offline) throw new Error('owner disconnected');
        if (config.nextGeneration) item.generation++;
        return { revoked: true, ...input, issued: writes.includes(input.token) ? ['create'] : [], pending: config.pending };
      }
      assert.equal(method, 'githubDraft.performV2');
      await broker.authorize(item, 1, { token: input.token, phase: 'create', repositoryId: config.repositoryId });
      writes.push(input.token);
    } };
    instances.set(id, item);
  }
  organization('group', null, ['first', 'second']);
  for (const name of ['first', 'second']) {
    organization(name, 'group', [name + '-dev']);
    organization(name + '-dev', name, []);
  }
  return { config, calls, writes, rootDir, restart() { broker = open(); },
    revoke: () => broker.revoke(instances.get('group'), 'group-ticket'),
    deliver: (name = 'first', changes = {}) => broker.deliver(instances.get(name + '-dev'), 1, { ...request, ...changes,
      ticketId: name + '-dev-ticket', assignmentId: name + '-dev-assignment' }) };
}

test('a lost revocation remains discoverable after the delivery exits, repeated failures and broker restart', async t => {
  const f = await durableOrganizations(t);
  f.config.offline = true;
  await assert.rejects(f.deliver(), /disconnected/);
  await assert.rejects(f.revoke(), /disconnected/);
  f.restart();
  await assert.rejects(f.revoke(), /disconnected/);
  f.config.offline = false;
  await f.revoke(); f.restart(); await f.revoke();
  assert.deepEqual(f.calls, Array.from({ length: 4 }, () => ['first', f.writes[0]]));
});

test('a late revocation acknowledgement from a replaced generation cannot clear the durable attempt', async t => {
  const f = await durableOrganizations(t);
  f.config.nextGeneration = true;
  await assert.rejects(f.deliver(), /撤销回执/);
  assert.equal(f.writes.length, 1);
  f.restart();
  f.config.nextGeneration = false;
  await f.revoke();
  await f.revoke();
  assert.deepEqual(f.calls, [['first', f.writes[0]], ['first', f.writes[0]]]);
});

test('a second owner cannot send to an unresolved repository ID and source after broker restart, including repository rename', async t => {
  const f = await durableOrganizations(t);
  f.config.pending = true;
  await f.deliver();
  f.restart();
  await assert.rejects(f.deliver('second', { repository: 'acme/renamed', candidateSha: 'd'.repeat(40) }), /待原连接核实/);
  assert.equal(f.writes.length, 1);
  f.config.offline = true;
  await assert.rejects(f.deliver('second'), /disconnected/);
  assert.equal(f.writes.length, 1);
  f.config.offline = false;
  await f.deliver('second', { head: 'separate' });
  assert.equal(f.writes.length, 2);
  f.config.pending = false;
  await f.deliver('second');
  assert.equal(f.writes.length, 3);
});

test('a pre-index pending write in a stopped owner store blocks the same repository and branch under another owner', async t => {
  const f = await durableOrganizations(t), directory = join(f.rootDir, 'first');
  await mkdir(directory);
  const db = new DatabaseSync(join(directory, 'orchestrator.sqlite'));
  try {
    db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO kv VALUES (?,?)').run('process-runtime:github-draft-owner:old', JSON.stringify({
      repositoryId: f.config.repositoryId, request: candidate, step: { kind: 'submitted' } }));
  } finally { db.close(); }
  await assert.rejects(f.deliver('second'), /待原连接核实/);
  assert.equal(f.writes.length, 0);
  await f.deliver('second', { head: 'unrelated' });
  assert.equal(f.writes.length, 1);
});
