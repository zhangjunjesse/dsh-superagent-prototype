/** Read the original executor and Router settings without opening an organization owner. */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { executionRoot } from '../app/execution-environment.ts'
import { PromptConfigSchema } from '../app/prompts.ts'
import { SCHEMA_VERSION, Store, type SettingsVersion } from '../app/store.ts'
import { settingsView } from '../app/views/settings.ts'
import { key } from '../core/index.ts'
import type { Identity } from '../jarvis-gateway/contracts.ts'
import { GatewayLedger } from '../jarvis-gateway/ledger.ts'
import { jarvisKind } from '../jarvis-gateway/source.ts'
import { KV } from '../kv.ts'
import { SettingsSchema, type Settings } from '../policy.ts'
import { feishuKind } from '../sources/feishu.ts'
import { githubKind } from '../sources/github.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { COPY_SEED_FAILED_FILE, COPY_SEED_FILE } from './copy-seed.ts'
import { EngineConfigSchema, type EngineConfig } from './engine-config.ts'
import { readOriginalConfigurationMigration } from './original-config.ts'

interface Inspection {
  workspace: string
  engine: EngineConfig
  fullSettings?: boolean
}

function fileStamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Unexpected settings file')
  return { id: [stat.dev, stat.ino].join(':'), version: [stat.size, stat.ctimeNs, stat.mtimeNs].join(':') }
}

function files(directory: string, file: string) {
  if (fileStamp(join(directory, COPY_SEED_FILE)) || fileStamp(join(directory, COPY_SEED_FAILED_FILE)) ||
      fileStamp(join(directory, 'original-adoption.json')) || fileStamp(file + '-journal')) return
  const main = fileStamp(file), wal = fileStamp(file + '-wal'), shared = fileStamp(file + '-shm')
  if (!main || Boolean(wal) !== Boolean(shared)) return
  return { active: !!wal, identity: [main.id, main.version, wal?.id, wal?.version, shared?.id].join('|') }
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

function ownerStamp(directory: string, identity: Identity, workspace: string) {
  const marker = join(directory, 'process-instance.json'), before = fileStamp(marker)
  if (!before || !isAbsolute(workspace) || relative(realpathSync.native(workspace), workspace)) return
  const fd = openSync(marker, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > 65536n || before.id !== [stat.dev, stat.ino].join(':')) return
    const owner = JSON.parse(readFileSync(fd, 'utf8'))
    if (owner?.instanceId !== identity.deploymentId || !isAbsolute(owner.workspace) || relative(owner.workspace, workspace)) return
    return before.id + ':' + before.version
  } finally { closeSync(fd) }
}

function readDatabase<T>(directory: string, name: string, read: (db: DatabaseSync) => T) {
  const file = join(directory, name), before = files(directory, file)
  if (!before || !checkpointed(file)) return
  // A normal read-only open can create missing WAL sidecars. Conversely, immutable
  // ignores live WAL commits, so only use it when both sidecars are absent.
  const uri = pathToFileURL(file).href + (before.active ? '?mode=ro' : '?mode=ro&immutable=1')
  const db = new DatabaseSync(uri, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN')
    const value = read(db)
    if (files(directory, file)?.identity === before.identity) return value
  } finally { db.close() }
}

// GatewayLedger schema 1. An existing table can still lack columns used by
// the owner when it opens the ledger or prepares recovery queries.
const gatewayColumns = {
  metadata: ['key', 'value'],
  cancelled_autonomy: ['id'],
  commands: ['id', 'trigger_id', 'value', 'transport', 'attempts', 'due', 'lease_until', 'error', 'consumption'],
  worker_stop_intents: ['command_id'],
  work_links: ['work_ref', 'command_id', 'value'],
  targets: ['token', 'value'],
  events: ['id', 'semantic_key', 'conversation_id', 'value', 'batch_id'],
  source_messages: ['id', 'payload_hash', 'event_id'],
  deliveries: ['batch_id', 'conversation_id', 'state', 'value'],
  github_draft_reads: ['operation_id', 'registration', 'since', 'due', 'attempts', 'revision', 'notified'],
} as const
const gatewayIndexes = [
  ['commands_due', 'commands', '(due, lease_until) WHERE consumption IS NULL'],
  ['commands_work', 'commands', "(json_extract(value,'$.workRef'))"],
  ['events_pending', 'events', '(conversation_id, batch_id)'],
  ['events_work', 'events', "(conversation_id, json_extract(value,'$.workRef'))"],
  ['github_draft_due', 'github_draft_reads', '(due) WHERE due IS NOT NULL'],
] as const

function normalizedIndexSql(sql: string) {
  // Fold only simple ASCII names and keywords. Keep string literals (including
  // JSON paths) exact and never turn a quoted identifier into a keyword.
  const tokens = sql.match(/'(?:''|[^'])*'|"\w+"|`\w+`|\[\w+\]|\w+|[^ \t\r\n\f]/g) ?? []
  return tokens.map(token => {
    if (/^\w+$/.test(token)) return token.toLowerCase()
    if (token.length === 1 || token.startsWith("'")) return token
    const name = token.slice(1, -1).toLowerCase()
    return /^(?:create|index|on|where|is|not|null)$/.test(name) ? token : name
  }).join(' ')
}

// Both constructors normally create or migrate tables. Bind their original read
// methods to the verified read-only transactions for the duration of settingsView.
function verifyInspection(db: DatabaseSync, directory: string, identity: Identity, settings: Settings, inspection: Inspection):
  { settings?: ReturnType<typeof settingsView> } | undefined {
  const store: Store = Object.create(Store.prototype, { db: { value: db }, settings: { value: () => settings } })
  const instanceId = identity.deploymentId
  const source = { reference: `organization:${instanceId}:legacy-engine` }
  const evidence = JSON.stringify({ instanceId, source, legacyEngine: EngineConfigSchema.parse(inspection.engine) })
  const migration = readOriginalConfigurationMigration(store, instanceId)
  if (migration?.version !== 1 || migration.instanceId !== instanceId || migration.id !== key('original-config-migration', evidence)
    || JSON.stringify({ instanceId, source: migration.source, legacyEngine: migration.legacyEngine }) !== evidence
    || migration.sha256 !== createHash('sha256').update(evidence).digest('hex')) return
  const prompts = store.get(KV.prompts.revision)
  if (prompts === undefined) {
    if (store.keys(KV.prompts.version.prefix).length) return
  } else {
    if (!Number.isSafeInteger(prompts) || prompts < 0) return
    const target = store.get(KV.prompts.version(prompts))
    if (target?.revision !== prompts || !PromptConfigSchema.safeParse(target.config).success) return
  }
  return readDatabase(directory, 'jarvis-gateway.sqlite', gateway => {
    const metadata = gateway.prepare('SELECT value FROM metadata WHERE key=?')
    if (metadata.get('identity')?.value !== JSON.stringify(identity) || metadata.get('schema')?.value !== '1') return
    const tables = new Set(gateway.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
    for (const [table, required] of Object.entries(gatewayColumns)) {
      if (!tables.has(table)) return
      // Positional inserts depend on order. Include generated and hidden columns.
      const columns = gateway.prepare(`PRAGMA table_xinfo("${table}")`).all()
      if (columns.length !== required.length || columns.some((column, i) => column.hidden !== 0 || column.name !== required[i])) return
    }
    const indexes = new Map(gateway.prepare("SELECT lower(name) AS name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
      .all().map(row => [row.name, row]))
    for (const [name, table, definition] of gatewayIndexes) {
      const index = indexes.get(name)
      if (index?.tbl_name !== table || typeof index.sql !== 'string'
        || normalizedIndexSql(index.sql) !== normalizedIndexSql(`CREATE INDEX ${name} ON ${table}${definition}`)) return
    }
    // Recovery orders intents by rowid. Only the owner can reconcile pending or orphaned stops.
    if (gateway.prepare('SELECT rowid, command_id FROM worker_stop_intents LIMIT 1').get()) return
    // Detect legacy stops that GatewayLedger.trackWorkerStops() would add on startup.
    if (gateway.prepare(`SELECT 1 FROM commands WHERE consumption IS NULL AND transport != 'rejected'
      AND json_extract(value, '$.operation') = 'stop' LIMIT 1`).get()) return
    // The small execution projection and the complete view require the same
    // ownership, migration and history evidence. Only rendering differs.
    if (!inspection.fullSettings) return {}
    // Active external accounts require the owner's live setup and health checks.
    if (settings.sources.github?.enabled !== false || settings.sources.feishu?.enabled !== false) return
    const ledger: GatewayLedger = Object.create(GatewayLedger.prototype, { db: { value: gateway }, identity: { value: identity } })
    const sources = new SourceRegistry(() => settings)
    sources.register(jarvisKind(ledger, identity))
    sources.register(githubKind)
    sources.register(feishuKind)
    return { settings: settingsView(store, sources, {}, {}, directory) }
  })
}

/** One SQLite statement fixes the settings pointer, full snapshot, schema and both
 * block revisions to the same commit, even while a different owner saves a block. */
function snapshot(db: DatabaseSync, directory: string, expectedIdentity?: Identity, inspection?: Inspection) {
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
  const verified = inspection && expectedIdentity && verifyInspection(db, directory, expectedIdentity, settings, inspection)
  if (inspection && !verified) return
  return { evalModel: settings.eval.model, workerModel: settings.executor.model, maxWorkers: settings.executor.maxWorkers,
    directory: executionRoot(settings, directory), revisions, ...verified }
}

/** The caller verifies organization ownership. Any uncertain snapshot delegates to
 * the existing management path, including uninitialized stores and pending copies. */
export function readExecutionSummary(stateDir: string, expectedIdentity?: Identity, inspection?: Inspection) {
  try {
    if (!lstatSync(stateDir).isDirectory()) return
    const directory = realpathSync.native(stateDir)
    const owner = inspection && expectedIdentity && ownerStamp(directory, expectedIdentity, inspection.workspace)
    if (inspection && (!owner || relative(directory, stateDir))) return
    const value = readDatabase(directory, 'orchestrator.sqlite', db => snapshot(db, directory, expectedIdentity, inspection))
    if (!inspection || expectedIdentity && owner === ownerStamp(directory, expectedIdentity, inspection.workspace)) return value
  } catch { return undefined }
}
