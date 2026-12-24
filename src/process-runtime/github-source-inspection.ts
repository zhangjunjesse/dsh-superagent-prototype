/** Read only the current local GitHub Source settings, without CLI discovery or connection repair. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { SCHEMA_VERSION } from '../app/store.ts'
import { KV } from '../kv.ts'
import { githubKind } from '../sources/github.ts'

const basis = { revision: z.number().int().positive(), saved_at: z.iso.datetime() }
const githubFields = JSON.stringify(githubKind.fields.map(field => field.key))
export const GithubSourceFact = z.discriminatedUnion('state', [
  z.strictObject({ state: z.enum(['forbidden', 'unknown']) }),
  z.strictObject({ state: z.enum(['disabled', 'missing']), ...basis }),
  z.strictObject({ state: z.literal('configured'), ...basis, account: z.literal('unverified'), matches_parent: z.boolean().nullable() }),
])
export const GithubSourceQuery = z.strictObject({ parent: z.string().min(1).max(200),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/).max(300).nullable() })
type Owner = { instanceId: string; stateDir: string; workspace: string; allowedParents?: string[] }
const identity = z.strictObject({ instanceId: z.string(), workspace: z.string() })
const unknown = { state: 'unknown' } as const

function stamp(file: string) {
  const info = lstatSync(file, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n || relative(file, realpathSync.native(file))) throw new Error('Invalid organization file')
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':')
}

/** The same single statement selects the version pointer, its payload and the organization.
 * The CLI is reduced to presence in SQLite. No credential, executable path or other Source is selected. */
function snapshot(db: DatabaseSync, config: Owner, repository: string | null): z.infer<typeof GithubSourceFact> {
  const row = db.prepare(`SELECT r.value AS pointer, s.value ->> '$.revision' AS revision, s.value ->> '$.savedAt' AS saved_at,
    s.value -> '$.settings.sources.github.enabled' AS enabled,
    json_replace(s.value -> '$.settings.sources.github.config', '$.cli',
      CASE WHEN json_type(s.value, '$.settings.sources.github.config.cli') = 'text'
        THEN CASE WHEN length(trim(s.value ->> '$.settings.sources.github.config.cli', char(9,10,13,32))) > 0 THEN 'selected' ELSE '' END
      END) AS config
    FROM kv r JOIN kv s ON s.key = ? || r.value
    WHERE r.key = ? AND (SELECT value FROM kv WHERE key = ?) = ?
      AND json_type(s.value, '$.revision') = 'integer'
      AND s.value ->> '$.settings.sources.jarvis.config.deploymentId' = ?
      AND s.value ->> '$.settings.sources.jarvis.config.principalId' = 'local-user'
      AND s.value ->> '$.settings.executor.directory' = ?
      AND json_type(s.value, '$.settings.sources.github.config') = 'object'
      AND NOT EXISTS (SELECT 1 FROM json_each(s.value, '$.settings.sources.github') WHERE key NOT IN ('enabled','config'))
      AND NOT EXISTS (SELECT 1 FROM json_each(s.value, '$.settings.sources.github.config')
        GROUP BY key HAVING count(*) > 1 OR key NOT IN (SELECT value FROM json_each(?)))`)
    .get(KV.settings.version.prefix, KV.settings.revision, KV.store.schema, String(SCHEMA_VERSION), config.instanceId, config.workspace, githubFields)
  if (!row || row.pointer !== String(row.revision) || typeof row.config !== 'string' || !['true', 'false'].includes(String(row.enabled))) return unknown
  const { revision, saved_at } = z.object(basis).parse(row)
  const source = githubKind.schema.parse(JSON.parse(row.config))
  if (row.enabled === 'false') return { state: 'disabled', revision, saved_at }
  if (!source.repository || !source.cli) return { state: 'missing', revision, saved_at }
  return { state: 'configured', revision, saved_at, account: 'unverified',
    matches_parent: repository === null ? null : source.repository.toLowerCase() === repository.toLowerCase() }
}

/** A running owner reads its own WAL. A stopped owner must have a stable checkpoint and no journal.
 * A normal read-only SQLite open can create WAL/SHM files, so the cold path uses immutable URI mode. */
export function inspectGithubSource(config: Owner, raw: unknown, active?: DatabaseSync): z.infer<typeof GithubSourceFact> {
  try {
    const { parent, repository } = GithubSourceQuery.parse(raw)
    if (!config.allowedParents?.includes(parent)) return { state: 'forbidden' }
    const { stateDir, workspace, instanceId } = config
    if (relative(stateDir, realpathSync.native(stateDir)) || relative(workspace, realpathSync.native(workspace))) return unknown
    const marker = join(stateDir, 'process-instance.json'), original = stamp(marker)
    const fd = openSync(marker, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > 65536n || original !== [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':')) return unknown
      const owner = identity.parse(JSON.parse(readFileSync(fd, 'utf8')))
      if (owner.instanceId !== instanceId || owner.workspace !== workspace) return unknown
    } finally { closeSync(fd) }
    const file = join(stateDir, 'orchestrator.sqlite'), before = stamp(file)
    const journal = () => ['-wal', '-shm', '-journal'].some(ext => lstatSync(file + ext, { throwIfNoEntry: false }))
    if (!active && journal()) return unknown
    const db = active ?? new DatabaseSync(pathToFileURL(file).href + '?immutable=1&mode=ro', { readOnly: true })
    try {
      if (!active) db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
      const result = snapshot(db, config, repository)
      if (before !== stamp(file) || original !== stamp(marker) || !active && journal()) return unknown
      return result
    } finally { if (!active) db.close() }
  } catch { return unknown }
}
