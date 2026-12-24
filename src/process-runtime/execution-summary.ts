/** Read the original executor and Router settings without opening an organization owner. */
import { closeSync, constants, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { executionRoot } from '../app/execution-environment.ts'
import { SCHEMA_VERSION, type SettingsVersion } from '../app/store.ts'
import type { Identity } from '../jarvis-gateway/contracts.ts'
import { KV } from '../kv.ts'
import { SettingsSchema } from '../policy.ts'
import { COPY_SEED_FAILED_FILE, COPY_SEED_FILE } from './copy-seed.ts'

function fileStamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Unexpected settings file')
  return { id: [stat.dev, stat.ino].join(':'), version: [stat.size, stat.ctimeNs, stat.mtimeNs].join(':') }
}

function files(directory: string, file: string) {
  if (fileStamp(join(directory, COPY_SEED_FILE)) || fileStamp(join(directory, COPY_SEED_FAILED_FILE)) || fileStamp(file + '-journal')) return
  const main = fileStamp(file), wal = fileStamp(file + '-wal'), shared = fileStamp(file + '-shm')
  if (!main || Boolean(wal) !== Boolean(shared)) return
  return { active: !!wal, identity: [main.id, main.version, wal?.id, shared?.id].join('|') }
}

/** Only a checkpointed Store in WAL mode is eligible for immutable reads. In rollback
 * mode a database with an exclusive lock may have no visible journal yet. */
function checkpointed(file: string) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const format = Buffer.alloc(2)
    return readSync(fd, format, 0, 2, 18) === 2 && format[0] === 2 && format[1] === 2
  } finally { closeSync(fd) }
}

function revision(value: unknown) {
  if (typeof value !== 'string' || !Number.isSafeInteger(Number(value)) || Number(value) < 0 || String(Number(value)) !== value)
    throw new Error('Invalid settings revision')
  return Number(value)
}

/** One SQLite statement fixes the settings pointer, full snapshot, schema and both
 * block revisions to the same commit, even while a different owner saves a block. */
function snapshot(db: DatabaseSync, directory: string, expectedIdentity?: Identity) {
  const row = db.prepare(`SELECT r.value AS pointer, s.value AS snapshot, e.value AS evaluation, w.value AS executor
    FROM kv r JOIN kv s ON s.key = ? || r.value
    LEFT JOIN kv e ON e.key = ? LEFT JOIN kv w ON w.key = ?
    WHERE r.key = ? AND (SELECT value FROM kv WHERE key = ?) = ?`)
    .get(KV.settings.version.prefix, KV.settings.block('eval'), KV.settings.block('executor'),
      KV.settings.revision, KV.store.schema, String(SCHEMA_VERSION))
  if (!row || typeof row.snapshot !== 'string') return
  const pointer = revision(row.pointer), version = JSON.parse(row.snapshot) as SettingsVersion
  if (!pointer || version?.revision !== pointer || !version.settings) return
  const settings = SettingsSchema.parse(version.settings)
  if (expectedIdentity) {
    const identity = settings.sources.jarvis?.config
    if (!identity || !expectedIdentity.deploymentId || !expectedIdentity.principalId
      || identity.deploymentId !== expectedIdentity.deploymentId || identity.principalId !== expectedIdentity.principalId) return
  }
  const revisions = { eval: revision(row.evaluation ?? '0'), executor: revision(row.executor ?? '0') }
  if (revisions.eval > pointer || revisions.executor > pointer) return
  return { evalModel: settings.eval.model, workerModel: settings.executor.model, maxWorkers: settings.executor.maxWorkers,
    directory: executionRoot(settings, directory), revisions }
}

/** The caller verifies organization ownership. Any uncertain snapshot delegates to
 * the existing management path, including uninitialized stores and pending copies. */
export function readExecutionSummary(stateDir: string, expectedIdentity?: Identity) {
  try {
    if (!lstatSync(stateDir).isDirectory()) return
    const directory = realpathSync.native(stateDir), file = join(directory, 'orchestrator.sqlite')
    const before = files(directory, file)
    if (!before || !before.active && !checkpointed(file)) return
    // A normal read-only open can create missing WAL sidecars. Conversely, immutable
    // ignores live WAL commits, so only use it when both sidecars are absent.
    const uri = pathToFileURL(file).href + (before.active ? '?mode=ro' : '?mode=ro&immutable=1')
    const db = new DatabaseSync(uri, { readOnly: true })
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0')
      const value = snapshot(db, directory, expectedIdentity)
      if (files(directory, file)?.identity === before.identity) return value
    } finally { db.close() }
  } catch { return undefined }
}
