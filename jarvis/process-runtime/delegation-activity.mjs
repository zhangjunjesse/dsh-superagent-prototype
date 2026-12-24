import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { COPY_SEED_FAILED_FILE, sameDelegationParent } from '../../lib/process-runtime.js';

// A routed submit precedes the Router decision. Use the consumption receipt for
// this exact command: an unrelated open ticket must never wake a finished binding.
function pending(db, row, request) {
  const original = row.request;
  if (original?.operation !== 'submit' || row.source !== original.path.at(-1)
    || request && !sameDelegationParent(original, request)) return false;
  if (row.phase === 'queued' || row.phase === 'preparing') return true;
  if (row.phase !== 'routed') return false;
  const command = row.commands[original.commandId], trigger = command?.trigger;
  if (trigger?.dispatch?.commandId !== original.commandId || trigger.dispatch.payloadHash !== command.hash) return false;
  const record = db.prepare('SELECT d.value FROM trigger t LEFT JOIN disposition d ON t.id=d.id WHERE t.id=?').get(trigger.id);
  if (!record) return false;
  const receipt = record.value && JSON.parse(record.value).consumption;
  if (!receipt) return true;
  return receipt.outcome === 'applied' && receipt.commandId === original.commandId && receipt.payloadHash === command.hash
    && Boolean(receipt.ticketId && db.prepare('SELECT 1 FROM ticket WHERE id=? AND open=1').get(receipt.ticketId));
}

// Startup scans the active working set. A parent query may only wake its own binding.
export function hasRecoverableWork(stateDir, request) {
  const file = join(stateDir, 'orchestrator.sqlite');
  if (existsSync(join(stateDir, COPY_SEED_FAILED_FILE)) || !existsSync(file)) return false;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('BEGIN');
    if (request) {
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get(`process-delegation:in:${request.delegationId}`);
      return Boolean(row && pending(db, JSON.parse(row.value), request));
    }
    if (db.prepare('SELECT 1 FROM ticket WHERE open=1 LIMIT 1').get()) return true;
    for (const row of db.prepare("SELECT value FROM kv WHERE key LIKE 'process-delegation:out:%'").iterate()) {
      if (JSON.parse(row.value).finished !== true) return true;
    }
    for (const row of db.prepare("SELECT value FROM kv WHERE key LIKE 'process-delegation:in:%'").iterate()) {
      if (pending(db, JSON.parse(row.value))) return true;
    }
    return false;
  } catch {
    // An unreadable or incompatible store is not authorization to start an owner.
    return false;
  } finally { db?.close(); }
}
