import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';

export const revisionNames = Object.freeze(['executionEpoch', 'topologyRevision', 'capabilityRevision', 'repoGrantRevision']);
function scopeKey(scope = {}) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      Object.keys(scope).some(name => !['instanceId', 'ticketId'].includes(name))) throw new Error('Invalid launch scope');
  const { instanceId, ticketId } = scope;
  const fields = ticketId !== undefined ? [instanceId, ticketId] : instanceId !== undefined ? [instanceId] : [];
  if (fields.some(id => typeof id !== 'string' || !id.trim() || id.includes('\0'))) throw new Error('Invalid launch scope');
  return JSON.stringify(fields);
}

// A private SQLite file provides an OS-released mutex across the host and its
// business processes. Only monotonic invalidations and consumed attempt keys
// persist. A durable record can never authorize a launch on its own.
export class LaunchLock {
  constructor(root) {
    const file = join(root, 'operation-launch.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout=1000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS launch_revisions(
        scope TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
        executionEpoch INTEGER NOT NULL DEFAULT 0, topologyRevision INTEGER NOT NULL DEFAULT 0,
        capabilityRevision INTEGER NOT NULL DEFAULT 0, repoGrantRevision INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS supply_attempts(
        request TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 3),
        PRIMARY KEY(request,attempt)
      ) STRICT;`);
    this.current = this.db.prepare(`SELECT max(paused) AS paused,
      ${revisionNames.map(name => 'coalesce(sum(' + name + '),0) AS ' + name).join(',')}
      FROM launch_revisions WHERE scope IN ('[]',?,?)`);
  }
  revisions(scope = {}) {
    const { paused, ...values } = this.current.get(scopeKey({ instanceId: scope.instanceId }), scopeKey(scope));
    return { ...values, notPausedOrStopped: !paused };
  }
  // One autocommit statement serializes with BEGIN IMMEDIATE on every connection.
  // A resume advances the epoch too. A queued start cannot survive pause/resume.
  #advance(name, scope, paused) {
    if (this.db.isTransaction || !revisionNames.includes(name)) throw new Error('Invalid launch change');
    return this.db.prepare(`INSERT INTO launch_revisions(scope,${name},paused) VALUES(?,1,?)
      ON CONFLICT(scope) DO UPDATE SET ${name}=${name}+1${paused === undefined ? '' : ',paused=excluded.paused'}
      RETURNING ${name}`).get(scopeKey(scope), Number(!!paused))[name];
  }
  bumpRevision(name, scope) { return this.#advance(name, scope); }
  pause(scope) { return this.#advance('executionEpoch', scope, true); }
  resume(scope) { return this.#advance('executionEpoch', scope, false); }
  consumeSupplyAttempt(action) {
    const { instanceId, ticketId, decisionId, delegationId, childInstanceId, operation, repoId, headSha, path, attempt } = action;
    const key = createHash('sha256').update(JSON.stringify([instanceId, ticketId, decisionId, delegationId,
      childInstanceId, operation, repoId, headSha, path])).digest('hex');
    // Claim before launch, including across restarts and concurrent hosts.
    if (this.db.isTransaction || this.db.prepare(`INSERT INTO supply_attempts(request,attempt)
      SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM supply_attempts WHERE request=? AND attempt>=?)`)
      .run(key, attempt, key, attempt).changes !== 1)
      throw new Error('这次补交资料已经处理过，请查看原来的结果。');
  }
  run(action) {
    if (types.isAsyncFunction(action) || types.isGeneratorFunction(action)) throw new Error('Launch must be synchronous');
    this.db.exec('BEGIN IMMEDIATE');
    try { return action(); }
    finally { this.db.exec('ROLLBACK'); }
  }
  close() { this.db.close(); }
}

const prefix = 'process-delegation:';
const valid = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
const path = (directory, id) => join(directory, 'operation-epochs', id);
const family = ['process-runtime:capability-hold',
  'process-runtime:worker-capabilities:*', 'process-runtime:operation-contract:*', 'process-runtime:local-retry-stop:*', 'process-retry:intent:*',
  'process-department:wait:*', ...['out:*', 'in:*', 'help:*', 'route:*', 'target-grant:*', 'granted-tools:*', 'capability-limits',
    'pull-v1:*', 'trigger:*'].map(key => prefix + key)];

// This empty, generation-specific marker carries no credentials or permissions.
// It closes the notification race at process creation even if IPC is delayed.
// An owner never recreates an old marker, including after a rolled-back change.
export function currentEpoch(directory, id) {
  if (!valid(id)) return false;
  return lstatSync(path(directory, id), { throwIfNoEntry: false })?.isFile() === true;
}

function ticketAuthority(value) {
  if (!value) return '';
  const ticket = JSON.parse(value), current = ticket.assignments?.at(-1);
  return JSON.stringify([ticket.decisionId, ticket.origin?.triggerId, ticket.mandate, ticket.ended, ticket.cancellation,
    ticket.workerHelp, ticket.inputs?.filter(input => input.kind === 'trigger').map(input => input.triggerId),
    current?.id, current?.state, current?.executionTarget, current?.executionTargets]);
}
function binding(value) {
  if (!value) return null;
  const row = JSON.parse(value), request = row.request;
  return {
    ticket: request?.parentTicketId, delegation: request?.delegationId, target: request?.targetInstanceId,
    demand: JSON.stringify([row.supply?.subscribers, row.snapshot?.status === 'stopped', row.snapshot?.help?.requests]),
    grant: JSON.stringify([row.source, request, row.phase, !!row.submitAttempted,
      !!row.stopped, !!row.finished, !!row.handoff, !!row.replacement, !!row.supply]),
  };
}
function affected(kind, key, before, after) {
  if (key.startsWith('process-runtime:operation-contract:')) return row => row.contract === key;
  if (kind === 'ticket') {
    if (ticketAuthority(before) === ticketAuthority(after)) return;
    return row => row.ticket === key;
  }
  if (key.startsWith(prefix + 'route:')) return row => row.trigger && key === prefix + 'route:' + row.trigger;
  if (key.startsWith(prefix + 'help:')) {
    const tickets = [before, after].filter(Boolean).map(value => JSON.parse(value).ticketId);
    return row => row.needed && tickets.includes(row.ticket) && !row.needed();
  }
  if (key.startsWith(prefix + 'out:') || key.startsWith(prefix + 'in:')) {
    const old = binding(before), next = binding(after);
    const changed = old?.grant !== next?.grant;
    if (!changed && old?.demand === next?.demand) return;
    const bindings = [old, next].filter(Boolean);
    if (key.startsWith(prefix + 'in:')) return row => changed && bindings.some(b => row.upstream === b.delegation);
    return row => bindings.some(b => row.ticket === b.ticket &&
      (changed && row.target === b.target || row.needed && !row.needed()));
  }
  if (key.startsWith(prefix + 'trigger:')) {
    const ids = [before, after].filter(Boolean).map(value => JSON.parse(value));
    return row => ids.includes(row.upstream);
  }
  if (key.startsWith('process-runtime:worker-capabilities:') || key.startsWith(prefix + 'pull-v1:'))
    return row => key === 'process-runtime:worker-capabilities:' + row.ticket || key === prefix + 'pull-v1:' + row.ticket;
  if (key.startsWith('process-runtime:local-retry-stop:'))
    return row => key === 'process-runtime:local-retry-stop:' + row.assignment;
  if (key.startsWith(prefix + 'target-grant:') || key.startsWith('process-retry:intent:') || key.startsWith('process-department:wait:')) {
    const values = [before, after].filter(Boolean).map(value => JSON.parse(value));
    return row => values.some(value => value.ticketId === row.ticket && (!value.target || value.target === row.target));
  }
  if (key.startsWith(prefix + 'granted-tools:'))
    return row => key === prefix + 'granted-tools:' + row.upstream;
  return () => true;
}

// TEMP triggers belong to the exclusive business writer, not to the persistent
// application schema. Never wait for another process inside a Store transaction.
export class OperationChanges {
  #watch = new Map();
  #closed = false;
  constructor(store, directory, peer, lockRoot) {
    this.lock = new LaunchLock(lockRoot);
    this.peer = peer;
    this.directory = directory;
    const folder = join(directory, 'operation-epochs');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!lstatSync(folder).isDirectory()) throw new Error('Invalid operation state directory');
    for (const name of readdirSync(folder)) if (valid(name)) unlinkSync(path(directory, name));
    const sql = store.db;
    sql.function('permit_change', (kind, name, before, after) => {
      if (this.#watch.size && !this.#closed) {
        const filter = affected(kind, name, before, after);
        if (filter) this.#revoke(filter);
      }
      return null;
    });
    // A model-only save appends a new snapshot and advances the revision.
    // Compare only the effective policy and paused flag, including restores.
    const authority = pointer => "(SELECT json_array(json_extract(value,'$.policyVersion')," +
      "json_extract(value,'$.settings.paused'),json_extract(value,'$.settings.policy')," +
      "json_extract(value,'$.settings.eval.mode')) FROM kv WHERE key='settings-version:' || " + pointer + ")";
    sql.exec(`CREATE TEMP TRIGGER permit_settings_revision AFTER UPDATE OF value ON main.kv
      WHEN NEW.key='settings-revision' AND ${authority('OLD.value')} IS NOT ${authority('NEW.value')}
      BEGIN SELECT permit_change('kv',NEW.key,OLD.value,NEW.value); END;`);
    for (const [table, key] of [['ticket','id'], ['kv','key']]) {
      for (const event of ['INSERT','UPDATE','DELETE']) {
        const name = (event === 'DELETE' ? 'OLD.' : 'NEW.') + key;
        const before = event === 'INSERT' ? 'NULL' : 'OLD.value';
        const after = event === 'DELETE' ? 'NULL' : 'NEW.value';
        const filter = table === 'kv' ? [
          ...family.map(pattern => name + " GLOB '" + pattern + "'"),
          ...(event === 'UPDATE' ? [] : [name + "='settings-revision'"]),
          name + " GLOB 'settings-version:*' AND " + name + "='settings-version:' || (SELECT value FROM kv WHERE key='settings-revision')",
        ].join(' OR ') : '1';
        sql.exec(`CREATE TEMP TRIGGER permit_${table}_${event} AFTER ${event} ON main.${table}
          WHEN (${filter}) AND ${before} IS NOT ${after}
          BEGIN SELECT permit_change('${table}',${name},${before},${after}); END`);
      }
    }
  }
  #revoke(filter) {
    const rows = [...this.#watch].filter(([, row]) => filter(row));
    if (rows.length) this.lock.run(() => {
      for (const [key, row] of rows) this.#drop(key, row);
    });
  }
  withdraw(ticket, assignment) {
    this.#revoke(row => row.ticket === ticket && (!assignment || row.assignment === assignment));
  }
  watch(ticket, assignment, { upstream, target, contract, needed, delegation, trigger } = {}) {
    if (this.#closed) throw new Error('Operation owner is closed');
    const key = JSON.stringify([ticket, assignment, upstream, target, contract, !!needed, delegation, trigger]);
    let row = this.#watch.get(key);
    if (!row) {
      row = { ticket, assignment, upstream, target, contract, needed, trigger, id: randomUUID() };
      writeFileSync(path(this.directory, row.id), '', {flag: 'wx', mode: 0o600});
      this.#watch.set(key, row);
    }
    return row.id;
  }
  #drop(key, row) {
    try { unlinkSync(path(this.directory, row.id)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    this.#watch.delete(key);
    // A dropped notification cannot revive an entry. The final synchronous
    // admission checks the old marker even if the new transaction rolled back.
    queueMicrotask(() => {
      if (!this.#closed) void this.peer.call('taskMaterials.revoke', { epoch: row.id }, 5000).catch(() => {});
    });
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#revoke(() => true); }
    finally { this.lock.close(); }
  }
}

// Sending the durable intent must never depend on successful local cleanup.
// Even on disk errors the supervisor can block the full descendant chain.
export async function fenceWorkerStop(peer, changes, input) {
  const pending = peer.call('taskMaterials.stop', input, 5000);
  let failed;
  try { if (input.phase === 'pending') changes?.withdraw(input.ticketId); }
  catch (error) { failed = error; }
  const ack = await pending;
  if (!ack || ['operationId', 'ticketId', 'decisionId', 'phase'].some(key => input[key] !== ack[key]))
    throw new Error('Stop acknowledgement does not match its command');
  if (failed) throw failed;
}

// A validated gateway stop has its own durable source command. Keep only the
// matching host acknowledgement here. No prompt, parameters or keys are stored.
const stopIdentity = (instance, id) => JSON.stringify([instance, id]);
const stopBinding = (instance, id, ticket, decision) =>
  [instance, ticket, decision].every(value => typeof value === 'string' && value.trim() && value.length <= 200 && !value.includes('\0')) &&
  typeof id === 'string' && /^jc_[a-f0-9]{32}$/.test(id);

export class StopFences {
  #blocked = new Map();
  // The manager owns the root lock. Retain the terminal bindings separately so
  // a late retry cannot revoke a new grant even while the journal is unavailable.
  #settled = new Map();
  constructor(root) {
    this.file = join(root, 'operation-stops.sqlite');
    if (existsSync(this.file)) this.#withDb(db => {
      for (const { instance, id, ticket, decision, settled } of db.prepare('SELECT * FROM stops').iterate()) {
        if (!stopBinding(instance, id, ticket, decision) || ![0, 1].includes(settled)) throw new Error('Invalid stored stop receipt');
        const key = stopIdentity(instance, id);
        if (settled) this.#settled.set(key, { ticket, decision });
        else this.#blocked.set(key, { instance, ticket, decision, revoked: true });
      }
    });
  }
  #withDb(action) {
    const db = new DatabaseSync(this.file);
    try {
      chmodSync(this.file, 0o600);
      db.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS stops(instance TEXT, id TEXT, ticket TEXT NOT NULL, decision TEXT NOT NULL,
          settled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(instance,id))`);
      return action(db);
    } finally { db.close(); }
  }
  check(instance, ticket) {
    for (const row of this.#blocked.values())
      if (row.instance === instance && row.ticket === ticket)
        throw Object.assign(new Error('该派工正在撤销，暂不能启动新命令。'), { code: 'TICKET_STOP_FENCED' });
  }
  change(instance, input, revoke) {
    const {operationId: id, ticketId: ticket, decisionId: decision, phase} = input ?? {};
    if (!stopBinding(instance, id, ticket, decision) || !['pending','settled'].includes(phase) ||
        !['operationId','ticketId','decisionId','phase'].every(field => Object.hasOwn(input, field)) ||
        Object.keys(input).length !== 4) throw new Error('Invalid stop receipt');
    const key = stopIdentity(instance, id), ack = { operationId: id, ticketId: ticket, decisionId: decision, phase };
    const prior = this.#blocked.get(key) ?? this.#settled.get(key);
    if (prior && (prior.ticket !== ticket || prior.decision !== decision)) throw new Error('Stop identity conflict');
    if (this.#settled.has(key)) return ack;
    if (phase === 'settled' && !prior?.revoked) throw new Error('Unmatched stop receipt');
    if (phase === 'pending' && !prior?.revoked) {
      // No caller can use a cached grant while a write is failing. On retry,
      // repeat an interrupted revocation but never acknowledge a failed write.
      const row = { instance, ticket, decision, revoked: false };
      this.#blocked.set(key, row);
      revoke(ticket);
      row.revoked = true;
    }
    const settled = this.#withDb(db => {
      if (phase === 'pending')
        db.prepare('INSERT OR IGNORE INTO stops(instance,id,ticket,decision) VALUES(?,?,?,?)').run(instance,id,ticket,decision);
      const row = db.prepare('SELECT * FROM stops WHERE instance=? AND id=?').get(instance,id);
      if (!row || row.ticket !== ticket || row.decision !== decision) throw new Error('Unmatched stop receipt');
      if (phase === 'settled' && !row.settled) {
        const saved = db.prepare('UPDATE stops SET settled=1 WHERE instance=? AND id=? AND ticket=? AND decision=? AND settled=0')
          .run(instance,id,ticket,decision);
        if (saved.changes !== 1) throw new Error('Stop was not durably settled');
      }
      return row.settled || phase === 'settled';
    });
    if (settled) {
      this.#settled.set(key, { ticket, decision });
      this.#blocked.delete(key);
    }
    return ack;
  }
}
