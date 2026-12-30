#!/usr/bin/env node
/** Offline, restartable migration. Run from a source checkout with the same Node as the service. */
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  acquireStorageLocks, acquireUpdateLock, assertHubOwnership, readJson, resolveRuntimePaths, waitForRuntimeWriters,
  workspaceDirectories, writeJsonAtomic,
} from '../jarvis/dsh/self-update.mjs'
import { ExternalOperationLedger, needsOperationTableRebuild, normalizeLegacyPushRejection } from '../jarvis/workspace-hub/repo-registry.mjs'
import { redactText } from '../jarvis/operation-logs/redact.mjs'
import { scanGhostMatterWorks } from '../jarvis/dsh/matter-control.mjs'
import { Store as DailyStore } from '../jarvis/store.mjs'
import { PROJECTS_MATTERS_SETTING_ID } from '../jarvis/projects-matters.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
const ensureDir = dir => mkdirSync(dir, { recursive: true, mode: 0o700 })
const inside = (root, file) => file === root || file.startsWith(root + sep)
const sqlite = file => /\.(?:sqlite3?|db)$/i.test(file)
const requireSafePath = file => {
  if (realpathSync(file) !== file || lstatSync(file).isSymbolicLink()) throw new Error('目录或文件指向了其他位置，请检查 ' + file)
  return file
}
function fileHash(file) {
  const fd = openSync(file, 'r'), h = createHash('sha256'), buf = Buffer.allocUnsafe(1024 * 1024)
  try {
    for (let n; (n = readSync(fd, buf)) > 0;) h.update(buf.subarray(0, n))
    return h.digest('hex')
  } finally { closeSync(fd) }
}
function syncParent(file) {
  if (process.platform !== 'win32') {
    const fd = openSync(dirname(file), 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
}
function durable(file, value) {
  writeJsonAtomic(file, value)
  syncParent(file)
}
function readOnlyUri(file) {
  const cold = !['-wal', '-shm', '-journal'].some(suffix => existsSync(file + suffix))
  return pathToFileURL(file).href + '?mode=ro' + (cold ? '&immutable=1' : '')
}
function open(file, readOnly = false) {
  requireSafePath(file)
  const db = new DatabaseSync(readOnly ? readOnlyUri(file) : file, { readOnly })
  db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF')
  return db
}
function use(file, fn, readOnly = false) {
  const db = open(file, readOnly)
  try { return fn(db) } finally { db.close() }
}
function quickCheck(db) {
  const rows = db.prepare('PRAGMA quick_check').all()
  if (rows.length !== 1 || rows[0].quick_check !== 'ok') throw new Error('数据库检查失败，请保留原文件并检查备份。')
}
function atomic(db, action) {
  db.exec('SAVEPOINT migrate_v2')
  try {
    const value = action()
    db.exec('RELEASE migrate_v2')
    return value
  } catch (error) {
    db.exec('ROLLBACK TO migrate_v2; RELEASE migrate_v2')
    throw error
  }
}

// The published runtime does not export Prompts. Load the actual versioned source and bundled
// defaults, without starting an application or installing a process-wide persistent loader.
let services
export function migrationServices() {
  return services ??= (async () => {
    const root = new URL('../src/', import.meta.url).href
    const hook = registerHooks({ load(url, context, next) {
      if (!url.startsWith(root) || !url.endsWith('.ts')) return next(url, context)
      return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(
        readFileSync(new URL(url), 'utf8'), { mode: 'transform', sourceUrl: url }) }
    } })
    try {
      const profile = await import('../src/app/project-profile.ts')
      return { Store: (await import('../src/app/store.ts')).Store, ...await import('../src/app/prompts.ts'), ...profile,
        scanMigrationReferences: text => profile.scanProjectReferences(text, '本项目受管目录'),
        ...await import('../src/app/worker-decisions.ts'), ...await import('../src/app/skill-files.ts'),
        ...await import('../src/app/versions.ts'), ...await import('../src/kv.ts') }
    } finally { hook.deregister() }
  })()
}

function layout(options) {
  if (!options.stateDir) throw new Error('请用 --state-dir 指定要迁移的数据目录。')
  let stateDir = requireSafePath(resolve(options.stateDir))
  if (existsSync(join(stateDir, 'jarvis-state'))) stateDir = requireSafePath(join(stateDir, 'jarvis-state'))
  const home = dirname(stateDir)
  const profile = existsSync(join(home, 'launch.json')) ? resolveRuntimePaths(home) : {}
  if (profile.stateDir && profile.stateDir !== stateDir) throw new Error('启动配置与指定的数据目录不一致。')
  const rootDir = profile.rootDir ?? (existsSync(join(stateDir, 'instances')) ? stateDir : join(stateDir, 'superjarvis'))
  const configured = options.dataRoot ?? profile.workspaceHubDir ?? profile.sharedHubDir ?? profile.externalHubDir
  const candidates = configured ? [resolve(configured)] : [...new Set([stateDir, home, rootDir, join(home, 'workspace-hub'),
    join(stateDir, 'workspace-hub'), process.env.SUPERJARVIS_DATA_DIR].filter(Boolean).map(dir => resolve(dir)))]
  const hubs = candidates.filter(dir => existsSync(join(dir, 'hub.sqlite')))
  if (hubs.length !== 1) throw new Error('无法确定唯一的 hub.sqlite。请用 --data-root 指定工作区数据目录。')
  const dataRoot = requireSafePath(hubs[0]), hub = requireSafePath(join(dataRoot, 'hub.sqlite'))
  if (!existsSync(rootDir) && !existsSync(join(stateDir, 'jarvis-dsh.sqlite'))) throw new Error('找不到组织或对话数据。')
  if (existsSync(rootDir)) requireSafePath(rootDir)
  if (profile.sharedHubDir && profile.sharedHubDir !== dataRoot) throw new Error('指定的共享数据库与启动配置不一致。')
  const shared = !!profile.sharedHubDir || !inside(home, dataRoot) && !inside(stateDir, dataRoot)
  const paths = { ...profile, stateDir, rootDir, ...(shared ? { sharedHubDir: dataRoot } : { workspaceHubDir: dataRoot }) }
  const workspaces = workspaceDirectories(paths)
  const roots = [...new Set([stateDir, rootDir, paths.gatewayStateDir, ...workspaces, !shared && join(dataRoot, 'tasks')].filter(Boolean))]
    .filter(dir => existsSync(dir)).sort((a, b) => a.length - b.length)
    .filter((dir, i, all) => !all.slice(0, i).some(parent => inside(parent, dir)))
  return { stateDir, rootDir, home, hub, dataRoot, paths, workspaces, roots }
}

// Never follow a checkout's .git file, symlinks, or the machine-wide object store.
// The manifest covers state files and non-Git deliverables as well as SQLite snapshots.
function inventory(env) {
  const files = new Set([env.hub]), checkouts = []
  function walk(dir) {
    requireSafePath(dir)
    const git = join(dir, '.git')
    if (existsSync(git) && (lstatSync(git).isFile() || existsSync(join(git, 'HEAD')))) {
      if ([env.stateDir, env.rootDir].includes(dir)) throw new Error('数据目录不能是代码检出目录。')
      checkouts.push(dir)
      return
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name)
      if (file === join(env.home, 'self-update') || file === env.hub ||
        ['pool', 'repos', 'deps', '.trash'].some(part => file === join(env.dataRoot, part)) ||
        /\.(?:sqlite3?|db)-(?:shm|wal|journal)$/i.test(file)) continue
      if (entry.isSymbolicLink()) throw new Error('备份范围内存在链接，请先核实 ' + file)
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.lock') || entry.name === 'node_modules') continue
        walk(file)
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.git.tar')) checkouts.push(file)
        else files.add(file)
      } else throw new Error('无法备份特殊文件 ' + file)
    }
  }
  for (const dir of env.roots) walk(dir)
  return { files: [...files].sort(), checkouts }
}

// A bad database near the end of the inventory must not cause earlier ones to
// checkpoint a WAL, acquire a journal or run schema upgrades. Check every path
// first, then inspect cold files read-only and hot files on private copies.
function preflightStorage(env) {
  const { files } = inventory(env)
  for (const file of files) {
    accessSync(requireSafePath(file), constants.R_OK)
    if (!sqlite(file)) continue
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const stat = lstatSync(file + suffix, { throwIfNoEntry: false })
      if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('数据库文件位置不安全，请先核实 ' + file)
    }
  }
  for (const file of files.filter(sqlite)) {
    if (['-wal', '-shm', '-journal'].some(suffix => existsSync(file + suffix))) {
      const dir = mkdtempSync(join(tmpdir(), 'v2-check-'))
      try { use(copyDatabaseFiles(file, dir), quickCheck) }
      finally { rmSync(dir, { recursive: true, force: true }) }
    } else use(file, quickCheck, true)
  }
}

export async function drainWriters(env) {
  await waitForRuntimeWriters(env.home, { paths: env.paths, writerGraceMs: 0, lockStaleMs: 0 })
  const release = acquireStorageLocks(env.home, env.paths)
  try {
    assertHubOwnership(env.paths, { cold: true })
    const { files } = inventory(env)
    for (const file of files.filter(sqlite)) {
      if (lstatSync(file).nlink !== 1) throw new Error('数据库有多个文件名，请先核实 ' + file)
      try { use(file, db => db.exec('BEGIN IMMEDIATE; ROLLBACK')) }
      catch (cause) { throw new Error('数据库正在写入或无法独占，请停止相关服务后重试 ' + file, { cause }) }
    }
    return release
  } catch (error) { release(); throw error }
}

function signature(file) {
  return ['', '-wal', '-journal'].map(suffix => {
    const info = lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false })
    if (!info) return null
    if (!info.isFile()) throw new Error('数据库文件不安全。')
    return [info.ino, info.mtimeNs, info.size].join('/')
  }).join('|')
}

function copyDatabaseFiles(source, dir) {
  const before = signature(source), copy = join(dir, 'snapshot.sqlite')
  for (const suffix of ['', '-wal', '-journal']) {
    if (existsSync(source + suffix)) copyFileSync(requireSafePath(source + suffix), copy + suffix)
  }
  if (signature(source) !== before) throw new Error('备份期间数据发生了变化，请停止写入后重试。')
  return copy
}

async function coldBackup(env, dir) {
  const { files, checkouts } = inventory(env)
  const entries = []
  ensureDir(dir)
  for (const source of files) {
    const name = String(entries.length) + (sqlite(source) ? '.sqlite' : '.file')
    const dest = join(dir, name)
    if (sqlite(source)) {
      // Read raw files first so even opening a WAL database cannot create -shm on a dry run.
      const scratch = mkdtempSync(join(dir, 'snapshot-'))
      try {
        const db = open(copyDatabaseFiles(source, scratch))
        try { quickCheck(db); await backup(db, dest) } finally { db.close() }
      } finally { rmSync(scratch, { recursive: true, force: true }) }
    } else {
      copyFileSync(requireSafePath(source), dest)
      if (fileHash(source) !== fileHash(dest)) throw new Error('文件在备份时发生了变化。')
    }
    const fd = openSync(dest, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
    entries.push({ source, name, sha256: fileHash(dest) })
  }
  const manifest = { entries, checkouts, stateDir: env.stateDir, hub: env.hub }
  durable(join(dir, 'manifest.json'), manifest)
  return manifest
}

export async function verifyBackupRestore(dir, expectedHash) {
  const file = requireSafePath(join(dir, 'manifest.json'))
  if (expectedHash && fileHash(file) !== expectedHash) throw new Error('备份清单已变化。')
  const manifest = readJson(file)
  const temp = mkdtempSync(join(tmpdir(), 'v2-restore-'))
  try {
    for (const [i, entry] of manifest.entries.entries()) {
      if (entry.name !== String(i) + (sqlite(entry.source) ? '.sqlite' : '.file')) throw new Error('备份路径不正确。')
      const restored = join(temp, entry.name)
      copyFileSync(requireSafePath(join(dir, entry.name)), restored)
      if (fileHash(restored) !== entry.sha256) throw new Error('备份内容校验失败。')
      if (sqlite(entry.source)) use(restored, quickCheck)
      rmSync(restored)
    }
    return manifest
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

function kvStore(db) {
  return {
    atomic: fn => atomic(db, fn),
    get(name) {
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get(name)
      if (row) return JSON.parse(row.value)
    },
    set(name, value) {
      db.prepare('INSERT INTO kv(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(name, JSON.stringify(value))
    },
    keys: family => db.prepare('SELECT key FROM kv WHERE substr(key,1,?)=?').all(family.prefix.length, family.prefix).map(row => row.key),
  }
}

function systemFiles(env) {
  return new Set([env.rootDir, env.stateDir].flatMap(root =>
    ['system-config.json', 'system.json'].map(name => join(root, name))))
}

// A copied executor setting can still point to the machine that produced
// the snapshot. Never discover additional skill roots through those paths.
function executionSkills(settings, workspace, env) {
  const directory = settings?.executor?.directory ?? settings?.execution?.directory
  if (typeof directory !== 'string' || !directory) return
  const path = resolve(workspace, directory)
  if (![workspace, env.rootDir, env.stateDir].some(root => inside(root, path))) return
  return existsSync(path) ? requireSafePath(path) : undefined
}

// Identify roles with the same resolver used by prompts and HealthInspector. A
// local card can have a legacy name; replacing that name could change its content.
function normalizeRoles(values, locations, services) {
  const { catalog, resolveSkillFiles } = services
  const lookup = value => resolveSkillFiles([value], { catalog, ...locations }).cards
  const results = [], roles = new Map()
  for (const value of values) {
    if (typeof value !== 'string' || !/(?:^|[\\/])sj-[a-z0-9-]+(?:[\\/]SKILL\.md|\.md|[\\/])?$/.test(value) ||
      /^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.[\\/]/i.test(value)) {
      results.push(value)
      continue
    }
    const [match] = resolveSkillFiles([value], { catalog }).cards
    if (!match || match[1].kind !== 'role') {
      results.push(value)
      continue
    }
    const [name, builtin] = match
    const card = lookup(value).get(name)
    const local = card !== builtin
    // Managed workerSkills accepts IDs. Shorten a local path only if the
    // original ID selects exactly that file, including the provider priority.
    const normalized = local ? (lookup(card.name).get(name)?.path === card.path ? card.name : value) : name
    const prior = roles.get(name)
    if (!prior) {
      roles.set(name, { index: results.length, local: local && card.path })
      results.push(normalized)
    } else if (local) {
      if (prior.local && prior.local !== card.path) throw new Error('同一岗位有不同的本地技能，请核对 ' + name)
      prior.local = card.path
      results[prior.index] = normalized
    }
  }
  return results
}

// Only visit selection fields. Never rewrite prompt bodies, directory names,
// ticket permissions, previous capability applications or historical versions.
function normalizeSelection(record, locations, services, fields, prefix = '') {
  if (!record || typeof record !== 'object') return
  for (const key of ['workerSkills', 'skills', 'roleSkills', 'roleSkill']) {
    const old = record[key]
    if (!Array.isArray(old) && typeof old !== 'string') continue
    const values = normalizeRoles(Array.isArray(old) ? old : [old], locations, services)
    const next = Array.isArray(old) ? values : values[0]
    if (JSON.stringify(old) === JSON.stringify(next)) continue
    fields.push({ field: prefix + key, before: hash(JSON.stringify(old)), after: hash(JSON.stringify(next)) })
    record[key] = next
  }
  for (const key of ['worker', 'execution', 'executor'])
    if (record[key]) normalizeSelection(record[key], locations, services, fields, prefix + key + '.')
}

function settingsPlan(db, locations, services, env) {
  const { KV, Versions } = services, store = kvStore(db)
  const versions = new Versions(store, KV.settings.revision, KV.settings.version)
  const revision = versions.revision(), active = versions.current()
  if (revision && (!Number.isSafeInteger(revision) || revision < 0 || active?.revision !== revision || !active.settings))
    throw new Error('无法核实当前设置版本，请检查组织的设置历史。')
  const legacy = new Map(['settings', 'superagent/settings'].map(key => [key, store.get(key)]))
  const fields = [], blocks = new Set()
  const payload = value => value?.settings ?? value
  const current = active?.settings ?? payload(legacy.get('settings')) ?? payload(legacy.get('superagent/settings'))
  locations.skillDirectory ??= executionSkills(current, locations.workspace, env)
  function normalize(settings, prefix, versioned) {
    if (!settings) return
    const directory = executionSkills(settings, locations.workspace, env)
    const paths = directory ? { ...locations, skillDirectory: directory } : locations
    const start = fields.length
    normalizeSelection(settings, paths, services, fields, prefix)
    if (versioned && fields.slice(start).some(row => row.field.startsWith(prefix + 'executor.'))) blocks.add('executor')
    for (const [id, source] of Object.entries(settings.sources ?? {})) {
      const before = fields.length
      normalizeSelection(source?.config, paths, services, fields, prefix + 'sources.' + id + '.config.')
      if (versioned && fields.length !== before) blocks.add('source:' + id)
    }
  }
  normalize(active?.settings, 'settings-version:' + revision + '.', true)
  const append = fields.length > 0
  for (const [key, value] of legacy) {
    const before = fields.length
    normalize(payload(value), key + '.', false)
    if (before === fields.length) legacy.delete(key)
  }
  const keys = [...legacy.keys()]
  if (append) {
    if (!Number.isSafeInteger(revision + 1) || store.get(KV.settings.version(revision + 1)) !== undefined)
      throw new Error('新设置编号已有记录，请先核对历史版本。')
    keys.push(KV.settings.revision, KV.settings.version(revision), KV.settings.version(revision + 1))
    for (const block of blocks) keys.push(KV.settings.block(block))
  }
  return { fields, keys, apply(candidate) {
    const target = kvStore(candidate)
    atomic(candidate, () => {
      for (const [key, value] of legacy) target.set(key, value)
      if (!append) return
      const history = new Versions(target, KV.settings.revision, KV.settings.version)
      if (history.revision() !== revision || target.get(KV.settings.version(revision + 1)) !== undefined)
        throw new Error('组织设置版本已变化，请重新核对。')
      history.save(next => ({ revision: next, savedAt: new Date().toISOString(), source: 'internal',
        policyVersion: active.policyVersion, policyChanged: false, notified: [], settings: active.settings }))
      for (const block of blocks) {
        const key = KV.settings.block(block), prior = target.get(key) ?? 0
        if (!Number.isSafeInteger(prior) || prior < 0 || prior > revision) throw new Error('组织设置的版本号有误。')
        target.set(key, prior + 1)
      }
    })
  } }
}

// Derive all edits from the verified backup, even when resuming with a partly
// published stage. Only field names and digests go into the review and journal.
async function planRoleSkills(ctx, orgs, manifest) {
  const { env, backupDir } = ctx
  const { KV, Versions, resolveSkillFiles, loadVersionedSkills } = await migrationServices()
  const services = { KV, Versions, resolveSkillFiles, catalog: loadVersionedSkills() }
  const backup = new Map(manifest.entries.map(e => [e.source, join(backupDir, e.name)]))
  const systems = new Map(), settings = new Map(), roots = new Map(), changes = []
  const location = id => {
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id)) throw new Error('无法核实技能所属的组织。')
    if (!roots.has(id)) roots.set(id, { workspace: join(env.rootDir, 'workspaces', id) })
    return roots.get(id)
  }
  for (const source of systemFiles(env)) {
    if (!backup.has(source)) continue
    const config = readJson(backup.get(source))
    const nodes = config.nodes ?? config.instances ?? []
    if (!Array.isArray(nodes)) throw new Error('无法读取组织列表，请核对 ' + basename(source))
    systems.set(source, { config, nodes })
    // The active system-config.json owns the binding. A legacy system.json
    // can contain an older workspace for the same department.
    const byId = new Map(nodes.map(node => [node.id ?? node.instanceId, node]))
    for (const id of new Set([...byId.keys(), ...Object.keys(config.identities ?? {})])) {
      if (roots.has(id)) continue
      const paths = location(id), node = byId.get(id)
      const specified = node?.workspace || config.identities?.[id]
      if (specified) {
        const workspace = resolve(dirname(source), specified)
        if (!env.workspaces.includes(workspace) && !inside(env.stateDir, workspace) && !inside(env.rootDir, workspace))
          throw new Error('无法核实部门的技能目录，请核对 ' + id)
        paths.workspace = existsSync(workspace) ? requireSafePath(workspace) : workspace
      }
      paths.skillDirectory = executionSkills(node, paths.workspace, env)
    }
  }
  for (const org of orgs) {
    const plan = use(backup.get(org.source), db => settingsPlan(db, location(org.id), services, env), true)
    if (plan.fields.length) {
      settings.set(org.id, plan)
      changes.push({ instanceId: org.id, file: 'orchestrator.sqlite', fields: plan.fields })
    }
  }
  for (const [source, { config, nodes }] of systems) {
    const start = changes.length
    const visit = (node, id, prefix) => {
      const fields = []
      normalizeSelection(node, location(id), services, fields, prefix)
      if (fields.length) changes.push({ instanceId: id, file: relative(env.stateDir, source), fields })
    }
    for (const node of nodes) visit(node, node.id ?? node.instanceId, '')
    for (const entry of config.capabilityApplications ?? [])
      if (['waiting', 'applying', 'failed'].includes(entry.state)) visit(entry, entry.instanceId, 'capabilityApplications.')
    if (changes.length === start) systems.delete(source)
    else if (config.revision !== undefined) {
      if (!Number.isSafeInteger(config.revision) || config.revision < 0 || !Number.isSafeInteger(config.revision + 1))
        throw new Error('组织配置版本号有误。')
      config.revision++
    }
  }
  return { systems, settings, changes }
}

const recipes = [
  { runbook: 'ttjf-prod-deploy', match: /\bssh\s+ttjf-prod\b|https:\/\/miki\.zj\.cn\b|\bttjf\.service\b|^Authorized TTJF Release-Ops Merge Rule:/im },
  { runbook: 'superjarvis-self-update', match: /\bself-update-stage\.mjs\b/i },
]
const drill = /sqlite.*(?:备份|恢复|演练|backup|restore)|(?:备份|恢复|演练|backup|restore).*sqlite/i
const stale = /assistant-panel\.css|\bpr_number\b|\{[^{}\n]*\bwhy\b[^{}\n]*\bimpact\b[^{}\n]*\}|\{[^{}\n]*\bimpact\b[^{}\n]*\bwhy\b[^{}\n]*\}/i
const wrongParent = /superjarvis-(?:[\w-]*[\u3400-\u9fff]+?部|[\w-]*(?:manager|management|parent|root)\b)/gi

// The generated release guide has numbered steps, indented commands and
// continuations. Splitting on semicolons first used to leave executable fragments.
const releaseGuide = /^<!-- ttjf-autonomous-closure:\d+:worker -->\r?\n## [^\n]*TTJF 发布运维部[^\n]*M15[^\n]*M16[^\n]*\n/m
const releaseLine = /^(?:[1-4]\. \*\*|[ \t]+(?:- |\x60))/
const fixedTestExample = /（(?:如|例如)\s*\x60node test\/assistant-panel-browser\.cjs\x60(?: 及相关回归)?）/g

function updateRoleReferences(sentence) {
  return sentence.replace(fixedTestExample, '')
    .replace(/交给直属的「superjarvis-研发管理部」/gi, '交给负责本项目的直属研发管理部')
    .replace(/superjarvis-研发管理部职责增量/gi, '研发管理部职责增量')
    .replace(/superjarvis-研发管理部直属需求分析部/gi, '本组织需求分析部')
    .replace(wrongParent, '当前直属上级')
}

// These exact legacy clauses were copied into read-only roles too. Preserve the
// authorization condition, and distinguish the author from the reviewing team.
function updatePullResponsibilities(part, sentence) {
  if (part.startsWith('skill/sj-')) {
    sentence = sentence.replace('**PR及发布**：获准创建/更新PR才外发',
      '**PR及发布**：未经本次明确授权不得创建或更新 PR。只有获准写入分支的研发人员可以对外提交')
  }
  if (part === 'skill/sj-rd-management') {
    return sentence.replace('**触发事件** 条件｜授权终点包含创建或更新 PR',
      '**触发事件** 条件｜用户已明确授权研发部新建或修改本次 PR')
      .replace('**本轮做什么** 在授权内建或更新 PR',
        '**本轮做什么** 由研发部在授权范围内新建或修改 PR，管理部负责检查结果')
  }
  return sentence
}

// Keep the authorization, evidence and reporting clauses of the generated
// project addenda. A command and its preconditions often shared a sentence.
function projectInstruction(text, runbook) {
  if (runbook === 'superjarvis-self-update' && /\bself-update-stage\.mjs\b/.test(text)) {
    return text.includes('派单给')
      ? '- 仅在获授权后交发布运维部按项目手册准备候选版本，完成隔离启动检查和截图预检后登记到网页，等待用户确认。'
      : '   按本次项目绑定的自升级手册执行候选版本预检和登记命令。\n'
  }
  if (runbook !== 'ttjf-prod-deploy') return ''
  if (text.startsWith('- **同树证据直通合并与生产发布**') && text.includes('原单授权终点')) {
    return '- 仅在独测、独立质量审核均覆盖同一版本及实际 PR 差异，且用户明确授权合并和生产更新时，才可复用仍然有效的同版证据。通过 orchestrator_result_review 继续交给当前获授权的发布运维部按项目手册执行。'
  }
  if (text.includes('管理部获授权') && text.includes('M15')) {
    return '- 分别核实管理部派工和用户对合并及生产发布的授权。'
  }
  if (text.includes('同版独测') && text.includes('生产 SQLite')) {
    return '核对同版独测、质量审核证据及 commit/tree SHA，交由获授权的执行人员按项目手册完成合并、备份、恢复演练、切换和公网资源核验，再向管理部报告。'
  }
  return ''
}

const branchExample = '（如 `fix/assistant-mic-fixed-right`'
const neutralBranchExample = '（使用本次任务获准的分支名'

// A previous migration may already have replaced the example. Match the
// restriction itself, keeping Markdown and unrelated private text in the role.
const branchProhibition = /(?:^|[（(，,。；;：:\s])(\*{1,2}|_{1,2})?\s*((?:严禁|禁止|不得|不可)[^，,（）。；;\n]+?分支(?:末段)?名)\s*\1(?=[，,）)。；;\s]|$)/gu

function projectReferences(text) {
  return text
    .replace('收到管理部关于 `zhangjunjesse/TTJF` 合并并更新生产的授权派工后，严格按以下顺序执行并落盘脱敏回执（如 `release-receipt.json`）：',
      '收到管理部派工后，分别核实合并与更新生产的授权。按当前项目的发布手册执行，核对实际改动涉及的资源，保存脱敏记录。未找到匹配的手册时停止。')
    .replace('5. **收口回报**', '- **结果报告**')
    .replace('收到 `48300` 完整回执后立即 `accept` 回集团结单', '收到发布运维部的完整证据并核实已达到授权目标后，再用 `accept` 向集团报告')
    .replace('推送分支并在 `zhangjunjesse/TTJF` 创建或更新就绪 PR',
      '由获准写入分支的研发部在本次授权内将候选分支提交到项目仓库并新建或修改就绪 PR')
    .replaceAll(/ ?`unit-[a-z0-9-]+`（TTJF-研发部）/g, '当前负责本项目的直属研发部')
    .replace(/ \*\*`target_instance_ids: \["unit-[a-z0-9-]+", "unit-[a-z0-9-]+"\]`\*\*/, '本次核实的两个直属部门编号 `target_instance_ids`')
    .replace('「TTJF-测试验收部」与「TTJF-质量审核部」', '本项目的独立测试和质量审核部门')
    .replace('TTJF（`zhangjunjesse/TTJF`）', '本次获授权的项目仓库的')
    .replaceAll('--repo zhangjunjesse/TTJF', '--repo <owner/repo>')
}

function decisionInstruction(text) {
  if (text.includes('在 `托管少打扰` 模式下') && text.includes('（填写') && text.includes('`why`、`impact`')) {
    return text.slice(0, text.indexOf('（填写')) + '，按当前字段说明决定、所处情形、选择和理由，业务影响写入 `summary`。'
  }
  if (text.includes('本轮 L1 技术决策') && text.includes('tree SHA')) {
    return '在 `summary` 中写明 PR 编号、URL、head commit SHA、tree SHA 与测试结果，在 `decisions` 中记录本轮 L1 技术决策并向管理部报告。'
  }
  if (text.includes('调用 `orchestrator_report') && text.includes('`pr_number`')) {
    return '按本次实际结果向管理部报告。'
  }
  return ''
}

const serviceChecks = {
  restart: '按本项目手册重启并核对服务状态',
  reload: '按本项目手册重新加载配置并核对服务状态',
  status: '按本项目手册核对服务状态',
  start: '按本项目手册启动并核对服务状态',
  stop: '按本项目手册停止并核对服务状态',
}

const serviceCommand = /(?:执行[ \t]*)?(`?)\b(?:sudo\s+)?systemctl\s+(restart|reload|status|start|stop)\s+(?:"[^"\n]+"|'[^'\n]+'|[^\s`'"“”‘’「」『』【】，。；、！？：,;（）()|&\u3400-\u9fff]+)\1/ig

function neutralReferences(sentence) {
  return sentence.replace(/\bssh\s+ttjf-prod\b/ig, '按本项目手册连接生产环境')
    .replace(/https:\/\/miki\.zj\.cn\b/ig, '本项目网站')
    .replace(/\bttjf\.service\b/ig, '本项目的服务')
    .replace(/\b(?:scripts\/)?self-update-stage\.mjs\b/ig, '本项目手册里的更新步骤')
}

// Only role-independent requirements belong in the shared prompt.
function operationalCondition(sentence, safe) {
  if (!/(?:必须|不得|务必|禁止|切勿|需要|只有|仅当|先核对|先检查|须|应当|\b(?:must|before|after|never|unless)\b)/i.test(sentence)) return ''
  const neutral = neutralReferences(safe)
  return neutral !== sentence && !drill.test(neutral) && !stale.test(neutral) ? redactText(neutral) : ''
}

// The review's source ranges are not part of a rendered ProjectProfile.
// Carry the actual checks into its versioned verification method, without
// turning a legacy command or credentials into a new execution instruction.
function projectCheck(sentence) {
  let text = redactText(sentence).replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim()
  text = text.replace(/^(?:[1-4]\.\s+|-\s+)/, '')
    .replace(/\s+--[\w-]+[= ]+\[REDACTED\]/gi, '')
    .replace(/\x60(?:ssh|scp|systemctl|gh|git|rsync|curl|node|sqlite3)\s+[^\x60\u3400-\u9fff]*\x60/gi, '本项目手册中的操作')
  if (/^(?:ssh ttjf-prod|https:\/\/miki\.zj\.cn\/?|ttjf\.service|(?:执行\s*)?(?:scripts\/)?self-update-stage\.mjs|本项目手册中的操作)[。；;]?$/i.test(text)) return ''
  return neutralReferences(cleanStaleClause(text, false)).trim()
}

// A stale example may be just one phrase of a longer, still binding rule.
// Remove stand-alone obsolete demands. Otherwise replace only the obsolete
// references, leaving authorization, timing and other conditions intact.
function cleanStaleClause(sentence, ttjf) {
  const trimmed = sentence.trim().replace(/[。；;]$/, '').replaceAll('`', '').trim()
  if (/^(?:(?:必须|强制|请|需要|务必|应当|须)?(?:填写|上传|提交|提供|包含|传入|返回|给出)\s*)?(?:pr_number|assistant-panel\.css|\{\s*(?:why\s*,\s*impact|impact\s*,\s*why)\s*\})$/i.test(trimmed)) return ''
  if (ttjf) {
    const mapped = decisionInstruction(sentence)
    if (mapped) return mapped
  }
  return updateRoleReferences(sentence)
    .replace(/\bpr_number\b/ig, '本次合并请求的编号')
    .replace(/assistant-panel\.css/ig, '本次改动涉及的样式文件')
    .replace(/\{[^{}\n]*\b(?:why\b[^{}\n]*\bimpact|impact\b[^{}\n]*\bwhy)\b[^{}\n]*\}/ig, '本次决定的理由和影响')
}

const sentenceQuotes = { '"': '"', "'": "'", '`': '`', '“': '”', '‘': '’', '「': '」', '『': '』', '【': '】', '[': ']' }

/** Keep quoted checks together and preserve the offsets into the original prompt. */
export function splitSentencesPreservingQuotes(line) {
  const sentences = [], closing = []
  let start = 0
  for (let i = 0; i < line.length; i++) {
    const char = line[i], close = sentenceQuotes[char]
    if (char === closing.at(-1)) closing.pop()
    else if (close && line.includes(close, i + 1)) closing.push(close)
    else if (!closing.length && /[。；;]/u.test(char)) {
      sentences.push(line.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < line.length || !sentences.length) sentences.push(line.slice(start))
  return sentences
}

/** Compare the saved base as well as the current defaults. Only known obsolete directives and
 * explicit operational instructions move. Never guess a project from a department's name. */
export async function extractPromptOverrideRunbook(config, { store, binding, instanceId } = {}) {
  const { builtInParts, builtInBase, defaultPrompts, buildProjectProfile, readProjectProfile, scanMigrationReferences } = await migrationServices()
  // Convert legacy service instructions before the shared path scan. Keep the
  // original paths in the source revision, never in the migrated profile.
  const neutralHostReferences = text => scanMigrationReferences(
    text.replace(serviceCommand, (_, quote, action) => serviceChecks[action.toLowerCase()])).text
  const defaults = defaultPrompts(), parts = builtInParts(), clean = structuredClone(config)
  const sections = [], comparisons = [], instructions = []
  for (const key of ['scope', 'delivery', 'communication']) sections.push([key, clean, key, defaults[key]])
  for (const key of Object.keys(clean.skills)) sections.push(['skill/' + key, clean.skills, key, ''])
  for (const [key, item] of Object.entries(clean.overrides ?? {})) {
    if (!Object.hasOwn(parts, key)) throw new Error('找不到原提示词段落，请先核实 ' + key)
    const previous = item.base && store?.get('prompt-built-in:' + item.base)
    sections.push([key, item, 'text', parts[key].text, previous])
  }
  const custom = sections.map(([, obj, key, base, previous]) =>
    obj[key].replaceAll(previous || base || '\0', '').replaceAll(base || '\0', '')).join('\n')
  const matches = recipes.filter(r => r.match.test(custom))
  function boundProject() {
    if (typeof binding === 'function') binding = binding()
    return binding?.projectId
  }
  if (matches.length || drill.test(custom)) boundProject()
  if (matches.length > 1 || (matches.length && binding?.runbook && binding.runbook !== matches[0].runbook))
    throw new Error('操作手册与项目不一致，请核对 ' + instanceId)
  const runbook = matches[0]?.runbook ?? (drill.test(custom) ? binding?.runbook : undefined)
  if (runbook && !binding?.projectId) throw new Error('请先为这个部门指定唯一项目，再迁移操作手册 ' + instanceId)
  const checks = new Set()
  for (const [part, obj, key, base, previous] of sections) {
    const original = obj[key]
    if (original === base && !part.startsWith('runtime/') && !Object.hasOwn(parts, part)) continue
    comparisons.push({ part, before: hash(original), base: hash(base), previous: previous ? hash(previous) : undefined })
    let offset = 0
    const edit = text => {
      const guide = runbook === 'ttjf-prod-deploy' && releaseGuide.exec(text)
      const body = guide ? offset + guide.index + guide[0].length : Infinity
      let finished = false, project
      return text.split(/(?<=\n)/u).map(line => {
        if (/^<!--|^# /.test(line)) project = /^<!-- (ttjf-autonomous-closure|superjarvis-self-update):\d+:[a-z]+ -->/.exec(line)?.[1]
        if (offset >= body && /^(?:<!--|#+ |5\. )/.test(line)) finished = true
        const command = offset >= body && !finished && releaseLine.test(line)
        return (command ? [line] : splitSentencesPreservingQuotes(line)).map(sentence => {
          const start = offset
          offset += sentence.length
          const ttjf = project === 'ttjf-autonomous-closure'
          // An explicit project binding also covers overrides without a generated section marker.
          const clause = sentence.includes(branchExample) && (ttjf || boundProject())
            ? sentence.replaceAll(branchExample, neutralBranchExample) : sentence
          const safe = neutralHostReferences(clause)
          const hasHostReference = safe !== clause
          for (const [, , rule] of safe.matchAll(branchProhibition)) checks.add(redactText(rule))
          if (hasHostReference && !runbook && boundProject()) {
            const check = projectCheck(safe)
            if (check) checks.add(check)
          }
          if (runbook && (command || hasHostReference || matches.some(r => r.match.test(sentence)) || drill.test(sentence))) {
            // Save the actual clause, not just a digest. Its exact unredacted
            // source stays available in the immutable revision by range.
            instructions.push({ part, digest: hash(sentence.trim()), start, length: sentence.length,
              text: redactText(sentence.trim()) })
            const retained = !command && operationalCondition(clause, safe)
            const mapped = project && projectInstruction(safe, runbook)
            if (!retained || mapped || hasHostReference || sentence.startsWith('Authorized TTJF Release-Ops Merge Rule:')) {
              const check = projectCheck(safe)
              if (check) checks.add(check)
            }
            if (part === 'delivery' && sentence.startsWith('Authorized TTJF Release-Ops Merge Rule:')) {
              return '仅获授权的发布运维部可按本次项目手册处理合并。先核实明确派工、同一提交和代码树的独立测试与质量审核均通过，PR 仍打开且不是草稿，当前提交与批准的 SHA 一致。通过受管仓库工具限定批准的提交，完成后核对合并时间和实际提交。生产发布须另行核实授权。\n'
            }
            if (command) return ''
            return mapped || retained
          }
          if (stale.test(safe)) return cleanStaleClause(safe, ttjf)
          const role = updatePullResponsibilities(part, updateRoleReferences(safe))
          return ttjf ? projectReferences(role) : role
        }).join('')
      }).join('')
    }
    const from = previous && original.includes(previous) ? previous : base
    const value = from && original.includes(from) ? original.split(from).map((chunk, index) => {
      if (index) offset += from.length
      return edit(chunk)
    }).join(base) : edit(original)
    if (value === original && !Object.hasOwn(parts, part)) continue
    if (Object.hasOwn(parts, part) && obj !== clean.skills && (!value.trim() || value.trim() === base.trim())) delete clean.overrides[part]
    else if (obj === clean.skills && !value.trim() && value !== original) delete obj[key]
    else {
      obj[key] = value
      if (previous && previous !== base && from === previous && obj !== clean.skills) obj.base = builtInBase(base)
    }
  }
  if (clean.overrides && !Object.keys(clean.overrides).length) delete clean.overrides
  let profile
  if (runbook || (checks.size && boundProject())) {
    const { projectId, projectName, repoId, environment } = binding
    const promptRevision = store?.get('prompt-revision')
    const previous = promptRevision && store.get('project-profile:' + projectId + ':' + promptRevision)
      ? readProjectProfile(store, instanceId, { projectId, promptRevision }) : undefined
    if (previous && (runbook && previous.runbook && previous.runbook !== runbook ||
        previous.repoId && repoId && previous.repoId !== repoId ||
        previous.environment && environment && previous.environment !== environment))
      throw new Error('项目原有的操作手册、仓库或环境与本次选择不一致，请先核对。')
    const priorChecks = neutralHostReferences(previous?.verificationMethod ?? '')
    const verificationMethod = [priorChecks, ...[...checks].filter(check => !priorChecks.includes(check))].filter(Boolean).join(' ')
    if (verificationMethod.length > 20000) throw new Error('项目的检查要求过长，请先核对原文，避免遗漏。')
    profile = buildProjectProfile({ ...previous, projectId, projectName: projectName ?? previous?.projectName,
      repoId: repoId ?? previous?.repoId, environment: environment ?? previous?.environment, runbook: runbook ?? previous?.runbook,
      ...(verificationMethod && { verificationMethod }) })
  }
  return { clean, profile, comparisons, instructions }
}

const reviewName = 'prompt-migration-review.json'

function verifyReviewFile(file, digest) {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
    throw new Error('请先使用 --review-only 核对改动，再用 --apply --approve-review 指定完整的 64 位摘要。')
  let verified = false
  try {
    const stat = lstatSync(requireSafePath(file))
    verified = stat.isFile() && stat.nlink === 1 && hash(JSON.stringify(readJson(file))) === digest
  } catch { /* Missing, unreadable or malformed files cannot authorize a write. */ }
  if (!verified) throw new Error('缺少与摘要一致的核对记录，请重新使用 --review-only 核对。')
}

function reviewPrompts(ctx, orgs) {
  // Generate the review from the actual saved revisions. A resumed migration
  // produces the same diff without keeping private prompt bodies in the journal.
  const sections = config => new Map([
    ...['scope', 'delivery', 'communication'].map(key => [key, config[key]]),
    ...Object.entries(config.skills).map(([key, text]) => ['skill/' + key, text]),
    ...Object.entries(config.overrides ?? {}).map(([key, item]) => [key, item.text]),
  ])
  const organizations = ctx.journal.prompts.map(({ instanceId, revision, sourceDigest, savedRevision, runbook, projectId }) => {
    const org = orgs.find(org => org.id === instanceId)
    const result = { instanceId, revision, sourceDigest, savedRevision, runbook, projectId, changes: [], instructions: [] }
    if (!revision) return result
    return use(org.file, db => {
      const store = kvStore(db)
      const source = store.get('prompt-version:' + revision).config
      result.sourceDigest = hash(JSON.stringify(source))
      if (sourceDigest && sourceDigest !== result.sourceDigest) throw new Error('部门的提示词已变化，请重新核对。')
      if (!savedRevision) return result
      const target = store.get('prompt-version:' + savedRevision).config
      result.targetDigest = hash(JSON.stringify(target))
      const before = sections(source), after = sections(target)
      for (const part of new Set([...before.keys(), ...after.keys()])) {
        const old = before.get(part), next = after.get(part)
        if (old === next) continue
        result.changes.push({ part, before: old == null ? null : redactText(old), after: next == null ? null : redactText(next),
          beforeHash: old == null ? null : hash(old), afterHash: next == null ? null : hash(next) })
      }
      if (projectId) {
        const { profile, instructions } = store.get('project-profile:' + projectId + ':' + savedRevision)
        result.instructions = instructions
        result.profileDigest = hash(JSON.stringify(profile))
        if (profile.verificationMethod) result.verificationMethod = redactText(profile.verificationMethod)
      }
      return result
    }, true)
  }).sort((a, b) => a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0)
  const review = { stateDir: ctx.env.stateDir, hub: ctx.env.hub, organizations }
  if (ctx.journal.roleSkills?.length) review.roleSkills = ctx.journal.roleSkills
  const reviewPath = join(ctx.env.home, 'self-update', 'migration-v2', reviewName)
  const digest = hash(JSON.stringify(review))
  if (ctx.journal.reviewDigest && ctx.journal.reviewDigest !== digest)
    throw new Error('上次核对的提示词已变化。请先检查备份。')
  ctx.journal.reviewDigest = digest
  if (ctx.reviewOnly) {
    ensureReviewDirectory(ctx.env.home)
    durable(reviewPath, review)
    ctx.journal.reviewPath = reviewPath
    ctx.journal.reviewOnly = true
  } else if (!ctx.isolated) {
    // A newly generated candidate or an old journal cannot approve itself.
    ctx.journal.reviewRequired = ctx.approveReview !== undefined || organizations.some(org => org.savedRevision) ||
      !!review.roleSkills || existsSync(reviewPath)
    if (ctx.journal.reviewRequired) {
      verifyReviewFile(reviewPath, ctx.approveReview)
      if (ctx.approveReview !== digest) throw new Error('提示词或项目已变化，请重新使用 --review-only 核对。')
      ctx.journal.approvedReview = digest
    }
    ctx.journal.reviewPath = join(ctx.runDir, reviewName)
    if (!existsSync(ctx.journal.reviewPath)) durable(ctx.journal.reviewPath, review)
    verifyReviewFile(ctx.journal.reviewPath, digest)
  }
}

function checkPendingReview(ctx) {
  const { reviewRequired, reviewDigest, reviewPath } = ctx.journal
  if (!reviewRequired) return
  verifyReviewFile(join(dirname(ctx.runDir), reviewName), ctx.approveReview)
  verifyReviewFile(reviewPath, reviewDigest)
}

function ensureReviewDirectory(home) {
  let dir = home
  for (const part of ['self-update', 'migration-v2']) {
    dir = join(dir, part)
    ensureDir(dir)
    requireSafePath(dir)
  }
  return dir
}

function projectBinding(env, ctx, id) {
  const supplied = ctx.bindings?.[id]
  const nodes = readJson(join(env.rootDir, 'system-config.json'), {}).nodes ?? []
  const lineage = new Set()
  let parent = id
  while (parent && !lineage.has(parent)) {
    lineage.add(parent)
    parent = nodes.find(node => node.id === parent)?.parent
  }
  const policies = ctx.policies.filter(p => p.orgId === id && p.repoAccessRole !== 'none')
  const projects = ctx.daily?.projects ?? []
  const candidates = policies.length ? policies.map(p => p.projectId)
    : projects.filter(p => lineage.has(p.defaultOrgId)).map(p => p.id)
  const projectId = supplied?.projectId ?? (candidates.length === 1 ? candidates[0] : undefined)
  if (!projectId) return
  if (candidates.length && !candidates.includes(projectId)) throw new Error('组织和项目记录不一致 ' + id)
  const policy = policies.find(p => p.projectId === projectId)
  const allowed = policy?.boundRepoIdsJson && JSON.parse(policy.boundRepoIdsJson)
  const repos = ctx.repos.filter(r => r.projectId === projectId && (!allowed || allowed.includes(r.repoId)))
  const repoId = supplied?.repoId ?? (repos.length === 1 ? repos[0] : repos.find(r => r.isDefault))?.repoId
  if ((supplied?.repoId && !repos.some(r => r.repoId === repoId)) || (repos.length > 1 && !repoId))
    throw new Error('请为操作手册指定已关联的仓库 ' + id)
  return { ...supplied, projectId, projectName: projects.find(p => p.id === projectId)?.name, repoId }
}

async function migratePrompts(file, id, env, ctx) {
  const { Prompts } = await migrationServices()
  const db = open(file)
  try {
    const store = kvStore(db), prompts = new Prompts(store, () => ctx.promptMaxChars ?? 100000, () => undefined, () => false)
    const current = prompts.current()
    const sourceDigest = hash(JSON.stringify(current.config))
    if (!current.revision) return { instanceId: id, revision: 0, sourceDigest, comparisons: [] }
    const binding = () => projectBinding(env, ctx, id)
    const delta = await extractPromptOverrideRunbook(current.config, { store, binding, instanceId: id })
    const report = { instanceId: id, revision: current.revision, sourceDigest, comparisons: delta.comparisons,
      runbook: delta.profile?.runbook, projectId: delta.profile?.projectId, instructions: delta.instructions.length }
    const previous = delta.profile && store.get('project-profile:' + delta.profile.projectId + ':' + current.revision)
    if (JSON.stringify(delta.clean) === JSON.stringify(current.config) &&
        previous?.profile?.verificationMethod === delta.profile?.verificationMethod) return report
    const next = current.revision + 1
    if (store.get('prompt-version:' + next) !== undefined) throw new Error('新提示词编号已有记录，请先核对历史版本。')
    atomic(db, () => {
      if (delta.profile) {
        const key = 'project-profile:' + delta.profile.projectId + ':' + next
        if (store.get(key) !== undefined) throw new Error('项目已有同版本的操作手册，请先核对。')
        store.set(key, { instanceId: id, profile: delta.profile, sourceRevision: current.revision,
          promptRevision: next, instructions: delta.instructions })
      }
      const saved = prompts.save(delta.clean, current.revision, 'sync')
      if (saved.revision !== next || JSON.stringify(prompts.version(current.revision)) !== JSON.stringify(current))
        throw new Error('无法核实历史提示词，已停止保存。')
      report.savedRevision = saved.revision
    })
    return report
  } finally { db.close() }
}

async function auditOperations(file, observer, ctx) {
  const db = open(file)
  try {
    // Our reconciliation commits use this connection. An external commit
    // during a remote observation must not become the new trusted baseline.
    const version = db.prepare('PRAGMA data_version')
    const before = version.get().data_version
    if (!ctx.isolated) checkExternal(ctx)
    const ledger = new ExternalOperationLedger(db)
    const submitted = ledger.getActiveSubmittedOperations()
    for (const op of ledger.getUnresolvedOperations()) {
      if (observer && ['submitted', 'unknown'].includes(op.state)) await ledger.reconcileOperation(op.operationId, observer)
    }
    const unresolved = ledger.getUnresolvedOperations()
    if (unresolved.length) throw new Error('请先核实外部操作结果，再继续迁移 ' + unresolved.map(op => op.operationId).join('、'))
    const audit = { operations: operationStamp(db), submitted: submitted.length, policies: db.prepare('SELECT * FROM org_repo_policies').all(),
      repos: db.prepare('SELECT projectId,repoId,isDefault FROM project_repositories').all() }
    if (observer && version.get().data_version !== before) throw new Error('核实期间外部操作记录已变化，请重新核对。')
    return audit
  } finally { db.close() }
}

// Read the same admitted Gateway work links as the online monitor, per conversation.
// Neither an active-work pointer nor a similar title establishes a historical binding.
async function ghostTickets(store, orgs) {
  const conversations = new Map()
  for (const org of orgs) {
    if (!org.gateway) continue
    use(org.file, core => use(org.gateway, gateway => {
      const lookup = core.prepare('SELECT value FROM ticket WHERE id=?')
      for (const row of gateway.prepare(`SELECT w.work_ref,w.value,c.value cmd,c.consumption
        FROM work_links w JOIN commands c ON c.id=w.command_id WHERE c.transport!='rejected'`).iterate()) {
        const work = JSON.parse(row.value), cmd = JSON.parse(row.cmd), receipt = JSON.parse(row.consumption)
        if (work.workRef !== row.work_ref || work.commandId !== cmd.id || cmd.workRef !== work.workRef ||
          cmd.operation !== 'new' || !work.conversationId || work.conversationId !== cmd.origin?.conversationId) continue
        const ticket = work.ticketId && JSON.parse(lookup.get(work.ticketId)?.value ?? 'null')
        if (ticket && (ticket.origin?.triggerId !== cmd.triggerId || ticket.ended || ticket.cancellation ||
          receipt?.commandId !== cmd.id || receipt.outcome !== 'applied' || receipt.ticketId !== ticket.id)) continue
        if (!ticket && (work.ticketId || receipt)) continue
        const items = conversations.get(work.conversationId) ?? []
        const question = ticket?.attention
        items.push({ workRef: work.workRef, conversationId: work.conversationId, title: work.title,
          status: ticket ? 'running' : 'queued', pendingQuestion: question && { ...question, text: question.question } })
        conversations.set(work.conversationId, items)
      }
    }, true), true)
  }
  const ghosts = []
  for (const [conversationId, items] of conversations) {
    // A read-only historical view, never installed as the user's active session.
    const view = { db: store.db, setting: key => store.setting(key), mattersForWork: store.mattersForWork.bind(store),
      sessionBinding: () => ({ status: 'ready', conversationId }) }
    const found = await scanGhostMatterWorks({ store: view }, {
      list({ cursor, limit }) {
        const end = Number(cursor) + Number(limit)
        return { items: items.slice(Number(cursor), end), nextCursor: end < items.length ? end : null }
      },
    })
    for (const { workRef, matterId, pendingQuestion, reason } of found)
      ghosts.push({ workRef, matterId, pendingQuestion: !!pendingQuestion, reason })
  }
  return ghosts
}

const decisionTables = ['work_matter_links', 'matter_decisions_projection', 'matter_decision_issues']
async function rebuildHistory(orgs, dailyFile, logFile) {
  if (!dailyFile) throw new Error('找不到日常对话数据库，无法核实事项与决定。')
  const report = {}
  const store = new DailyStore(dailyFile)
  const root = mkdtempSync(join(dirname(dailyFile), 'history-'))
  try {
    const configs = orgs.map(({ id, file, gateway }) => {
      const stateDir = join(root, id)
      ensureDir(stateDir)
      copyFileSync(file, join(stateDir, 'orchestrator.sqlite'))
      if (gateway) copyFileSync(gateway, join(stateDir, 'jarvis-gateway.sqlite'))
      return { instanceId: id, stateDir }
    })
    report.decisions = store.rebuildMatterDecisions(configs)
    if (report.decisions.unresolved.some(row => !row.ticketId)) throw new Error('无法完整读取原组织的决定记录。')
    report.ghosts = await ghostTickets(store, orgs)
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
  if (logFile) {
    const { LogStore, rebuildOperationLogsAttribution } = await import('../jarvis/operation-logs/store.mjs')
    const logs = new LogStore(logFile)
    try { report.attribution = rebuildOperationLogsAttribution(logs) } finally { logs.close() }
  }
  return report
}

// A content check is stable across SQLite BACKUP, WAL checkpoints and process restarts.
// Compare only the records we own. Runtime activity in another organization
// table does not invalidate a prompt change, or get copied back on rollback.
const conversationTables = ['turns', 'session_binding', 'session_switches']
const promptKeys = "(key='prompt-revision' OR key GLOB 'prompt-version:*' OR key GLOB 'prompt-built-in:*' OR key GLOB 'project-profile:*')"
function orgSelection(scope) {
  if (scope === 'prompts' || scope === 'all') return { filter: promptKeys, params: [] }
  if (!Array.isArray(scope?.settings) || !scope.settings.length || scope.settings.some(key =>
    !/^(?:settings|superagent\/settings|settings-revision|settings-version:\d+|settings-block-revision:(?:executor|source:[a-z][a-z0-9-]*))$/.test(key)))
    throw new Error('无法确认要迁移的组织设置。')
  const keys = 'key IN (SELECT value FROM json_each(?))'
  return { filter: scope.prompts ? '(' + promptKeys + ' OR ' + keys + ')' : keys, params: [JSON.stringify(scope.settings)] }
}
function fingerprint(file, scope) {
  if (scope === 'system') return fileHash(requireSafePath(file))
  const daily = scope === 'daily'
  const selection = scope === 'prompts' || scope?.settings ? orgSelection(scope) : null
  const digest = db => {
    const h = createHash('sha256')
    for (const { name, sql } of db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name").all()) {
      if (daily && !decisionTables.includes(name) && name !== 'settings') continue
      if (selection && name !== 'kv') continue
      h.update(JSON.stringify([name, sql]))
      const table = '"' + name.replaceAll('"', '""') + '"'
      const stmt = db.prepare('SELECT * FROM ' + table + (daily && name === 'settings' ? " WHERE id='projects-matters'" :
        selection ? ' WHERE ' + selection.filter + ' ORDER BY key' : name === 'kv' ? ' ORDER BY key' : ''))
      stmt.setReadBigInts(true)
      for (const row of stmt.iterate(...(selection?.params ?? []))) h.update(JSON.stringify(row, (_, v) => typeof v === 'bigint' ? [String(v)] : v))
    }
    return h.digest('hex')
  }
  return typeof file === 'string' ? use(file, digest, true) : digest(file)
}

export async function preserveConversationTurns(source, destination) {
  const rows = use(source, db => {
    db.exec('BEGIN')
    return Object.fromEntries(conversationTables.filter(t => hasTable(db, t)).map(t =>
      [t, db.prepare('SELECT * FROM ' + t + (t === 'turns' ? ' ORDER BY seq' : '')).all()]))
  }, true)
  durable(destination, rows)
  return rows.turns?.length ?? 0
}

export async function replayConversationTurns(file, exported) {
  const snapshot = readJson(exported)
  const apply = db => atomic(db, () => {
    for (const name of conversationTables) {
      if (!snapshot[name]) continue
      // Keep all backup turns. Apply any later text/status of the same id and preserve
      // the cursor of a new message. A conflicting sequence is a hard failure.
      const keys = { turns: ['seq', 'id', 'value'], session_binding: ['id', 'value'], session_switches: ['id', 'phase', 'value'] }[name]
      const statement = db.prepare('INSERT INTO ' + name + '(' + keys.join(',') + ') VALUES (' + keys.map(() => '?') +
        ') ON CONFLICT(id) DO UPDATE SET ' + keys.filter(k => k !== 'id').map(k => k + '=excluded.' + k).join(','))
      for (const row of snapshot[name]) statement.run(...keys.map(k => row[k]))
      const read = db.prepare('SELECT * FROM ' + name + ' WHERE id=?')
      for (const row of snapshot[name]) {
        const actual = read.get(row.id)
        if (keys.some(k => actual?.[k] !== row[k])) throw new Error('无法恢复全部对话，已保留导出文件。')
      }
    }
  })
  return typeof file === 'string' ? use(file, apply) : apply(file)
}

// Publish only decision projections, under a SQLite writer lock. Never replace a live
// chat file. Even a concurrent conversation switch cannot be lost in a file swap.
async function publishDecisions(ctx, source, target, restoring, expected, current) {
  const db = open(target)
  const exported = join(ctx.runDir, restoring ? 'rollback-turns.json' : 'incoming-turns.json')
  try {
    ctx.locks.check()
    db.prepare('ATTACH DATABASE ? AS snapshot').run(pathToFileURL(source).href + '?mode=ro&immutable=1')
    db.exec('BEGIN IMMEDIATE')
    if (fingerprint(db, 'daily') !== current) throw new Error('事项记录已变化，无法安全更新。')
    const count = await preserveConversationTurns(target, exported)
    const schema = db.prepare("SELECT sql FROM snapshot.sqlite_schema WHERE type='table' AND name=?")
    for (const table of decisionTables) {
      const definition = schema.get(table)
      if (!definition) {
        if (!restoring) throw new Error('决定记录不完整。')
        db.exec('DROP TABLE IF EXISTS main.' + table)
        continue
      }
      if (!hasTable(db, table)) db.exec(definition.sql)
      db.exec('DELETE FROM main.' + table + '; INSERT INTO main.' + table + ' SELECT * FROM snapshot.' + table)
    }
    if (restoring) {
      await replayConversationTurns(db, exported)
      ctx.journal.restoredTurns = count
    }
    quickCheck(db)
    if (fingerprint(db, 'daily') !== expected) throw new Error('无法确认事项决定记录。')
    db.exec('COMMIT')
    ctx.update()
  } finally { db.close() }
}

// Restore a log snapshot on an isolated copy, replaying only subsequent
// archive writes. A source event and its receipts stay together. The original
// triggers invalidate/rebuild derived counters, so never transplant aggregates
// computed against a different attribution or log schema.
function mergeRuntimeLogs(candidate, prior, target) {
  use(candidate, db => {
    db.prepare('ATTACH DATABASE ? AS prior').run(pathToFileURL(prior).href + '?mode=ro&immutable=1')
    db.prepare('ATTACH DATABASE ? AS live').run(readOnlyUri(target))
    const quote = name => '"' + name.replaceAll('"', '""') + '"'
    const schema = alias => new Map(db.prepare('SELECT name,sql FROM ' + alias +
      ".sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all().map(row => [row.name, row.sql]))
    atomic(db, () => {
      const previous = schema('prior'), desired = schema('main'), live = schema('live')
      const extra = []
      for (const [name, sql] of live) {
        if (/^(?:usage_|attribution_ranges$|routing_refs$)/.test(name)) continue
        const table = quote(name)
        if (!desired.has(name)) {
          if (!/^CREATE TABLE /i.test(sql)) throw new Error('无法核实新增的日志表。')
          db.prepare(sql).run()
          extra.push(name)
        }
        const columns = db.prepare('PRAGMA live.table_info(' + table + ')').all()
        const keys = columns.filter(c => c.pk).map(c => quote(c.name))
        const fields = columns.map(c => quote(c.name))
        if (!keys.length) { keys.push('rowid'); fields.unshift('rowid') }
        const sameKey = keys.map(key => 'a.' + key + ' IS b.' + key).join(' AND ')
        const sameRow = fields.map(field => 'a.' + field + ' IS b.' + field).join(' AND ')
        const moved = 'SELECT ' + fields.map(field => 'a.' + field).join(',') + ' FROM live.' + table + ' a WHERE ' +
          (previous.has(name) && desired.has(name) ?
            'NOT EXISTS (SELECT 1 FROM prior.' + table + ' b WHERE ' + sameKey + ' AND ' + sameRow + ')' : '1')
        if (previous.has(name) && desired.has(name)) {
          // Honour retention and committed removals. A deleted runtime row
          // must not reappear just because an old snapshot still contains it.
          db.exec('DELETE FROM main.' + table + ' AS a WHERE EXISTS (SELECT 1 FROM prior.' + table + ' b WHERE ' +
            sameKey + ') AND NOT EXISTS (SELECT 1 FROM live.' + table + ' b WHERE ' + sameKey + ')')
        }
        const assignments = fields.filter(field => !keys.includes(field)).map(field => field + '=excluded.' + field)
        db.exec('INSERT INTO main.' + table + '(' + fields + ') ' + moved +
          ' ON CONFLICT(' + keys + ') DO ' + (assignments.length ? 'UPDATE SET ' + assignments : 'NOTHING'))
        if (db.prepare('SELECT 1 FROM (' + moved + ') a WHERE NOT EXISTS (SELECT 1 FROM main.' + table +
          ' b WHERE ' + sameKey + ' AND ' + sameRow + ') LIMIT 1').get())
          throw new Error('无法确认新日志已全部保留。')
      }
      for (const name of extra) {
        for (const { sql } of db.prepare("SELECT sql FROM live.sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL").all(name))
          db.prepare(sql).run()
      }
      quickCheck(db)
    })
  })
}

function prepareChanges(ctx, manifest, restoring, temp) {
  const { journal, backupDir, runDir } = ctx
  if (manifest.hub !== ctx.env.hub || manifest.stateDir !== ctx.env.stateDir) throw new Error('备份与本次迁移目录不一致。')
  const systems = systemFiles(ctx.env)
  // Settings-only edits also depend on the original workspace bindings.
  if (!restoring && journal.roleSkills?.length) {
    for (const file of systems) {
      const entry = manifest.entries.find(item => item.source === file)
      if (entry && journal.changes[entry.name]) continue
      if (entry ? fileHash(requireSafePath(file)) !== entry.sha256 : existsSync(file))
        throw new Error('组织配置已变化，为保护新记录，请重新核对部门的工作目录。')
    }
  }
  const pending = []
  for (const entry of manifest.entries) {
    const plan = journal.changes[entry.name]
    if (!plan) continue
    const target = requireSafePath(entry.source)
    const scope = plan.scope ?? (target === ctx.dailyFile ? 'daily' : 'all')
    if ((scope === 'system') !== systems.has(target)) throw new Error('无法核实组织配置文件。')
    const originalStamp = signature(target)
    const current = fingerprint(target, scope)
    const before = join(backupDir, entry.name), after = join(runDir, 'stage', entry.name)
    const prior = restoring ? after : before, initial = restoring ? plan.after : plan.before
    let source = restoring ? before : after, expected = restoring ? plan.before : plan.after
    if (current === expected) continue
    if (fingerprint(source, scope) !== expected) throw new Error('恢复或迁移文件已变化。')
    if (current !== initial) {
      if (target !== join(ctx.env.stateDir, 'operation-logs.sqlite'))
        throw new Error('数据在迁移期间已被修改，为保护新记录，已停止覆盖 ' + target)
      if (fingerprint(prior, scope) !== initial) throw new Error('原日志副本已变化。')
      const candidate = join(temp, entry.name)
      copyFileSync(source, candidate)
      mergeRuntimeLogs(candidate, prior, target)
      source = candidate
      expected = fingerprint(candidate, scope)
    }
    pending.push({ source, target, scope, current, expected, originalStamp })
  }
  return pending
}

// Restore the exact original bytes, including a legacy file's indentation and
// line endings. Recheck under the writer lock just before the atomic rename.
function publishSystem(ctx, { source, target, current, expected }) {
  const next = target + '.' + randomUUID() + '.tmp'
  try {
    const bytes = readFileSync(requireSafePath(source))
    if (hash(bytes) !== expected) throw new Error('组织配置副本已变化。')
    writeFileSync(next, bytes, { flag: 'wx', flush: true, mode: 0o600 })
    ctx.locks.check()
    if (fileHash(requireSafePath(target)) !== current || lstatSync(target).nlink !== 1)
      throw new Error('组织配置已变化，已停止覆盖。')
    renameSync(next, target)
    syncParent(target)
    if (fileHash(target) !== expected) throw new Error('无法核实更新后的组织配置。')
  } finally { rmSync(next, { force: true }) }
}

async function publishDb(ctx, change, restoring) {
  const { source, target, scope, current, expected, originalStamp } = change
  ctx.locks.check()
  if (scope === 'daily') return publishDecisions(ctx, source, target, restoring, expected, current)
  if (scope === 'system') publishSystem(ctx, change)
  else if (basename(target) === 'orchestrator.sqlite') {
    const { filter, params } = orgSelection(scope)
    use(target, db => {
      db.prepare('ATTACH DATABASE ? AS snapshot').run(pathToFileURL(source).href + '?mode=ro&immutable=1')
      db.exec('BEGIN IMMEDIATE')
      if (fingerprint(db, scope) !== current) throw new Error('组织数据已变化，无法安全更新。')
      db.prepare(`DELETE FROM main.kv WHERE ${filter} AND key NOT IN (SELECT key FROM snapshot.kv)`).run(...params)
      db.prepare(`INSERT INTO main.kv(key,value) SELECT key,value FROM snapshot.kv WHERE ${filter}
        ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE main.kv.value<>excluded.value`).run(...params)
      if (fingerprint(db, scope) !== expected) throw new Error('无法核实迁移后的提示词或组织设置。')
      quickCheck(db)
      db.exec('COMMIT')
    })
  } else {
    if (target !== join(ctx.env.stateDir, 'operation-logs.sqlite')) throw new Error('无法核实需要恢复的数据库。')
    const db = open(source, true)
    try {
      quickCheck(db)
      if (originalStamp !== signature(target) && fingerprint(target, scope) !== current)
        throw new Error('工作记录正在变化，已停止更新。')
      await backup(db, target)
    } finally { db.close() }
    use(target, quickCheck, true)
    if (fingerprint(target, scope) !== expected) throw new Error('无法确认数据已恢复。')
  }
  ctx.update()
}

// A missing optional column in an older ledger means NULL. Column order, a
// legacy lease_id and ALTER TABLE ... ADD COLUMN sendingUntil must not change
// the evidence stamp. A non-null sending deadline is still part of the proof.
const operationFields = ['operationId', 'idempotencyKey', 'kind', 'orgId', 'workRef', 'runId', 'assignmentId',
  'repoId', 'targetRef', 'environment', 'expectedBeforeJson', 'expectedAfterJson', 'authorityRevision',
  'executionEpoch', 'state', 'errorText', 'resultJson', 'issuedAt', 'submittedAt', 'observedAt', 'leaseId',
  'batchId', 'sendingPid', 'sendingStartedAt', 'sendingUntil', 'refOutcome', 'refDetailsJson', 'resolutionJson']
function operationStamp(source) {
  const read = db => atomic(db, () => {
    const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='external_operations'").get()
    if (!table) return { raw: hash('[]'), normalized: hash('[]') }
    const legacy = needsOperationTableRebuild(table.sql)
    const names = new Set(db.prepare('PRAGMA table_info(external_operations)').all().map(row => row.name))
    const fields = operationFields.map(name => names.has(name) ? name :
      name === 'leaseId' && names.has('lease_id') ? 'lease_id AS leaseId' : 'NULL AS ' + name)
    const rows = db.prepare('SELECT ' + fields.join(',') + ' FROM external_operations ORDER BY operationId')
    rows.setReadBigInts(true)
    const stamp = records => hash(JSON.stringify(records, (_, value) => typeof value === 'bigint' ? JSON.rawJSON(String(value)) : value))
    const records = rows.all(), raw = stamp(records)
    return { raw, normalized: legacy ? stamp(records.map(normalizeLegacyPushRejection)) : raw, legacy }
  })
  return typeof source === 'string' ? use(source, read, true) : read(source)
}
function checkExternal(ctx) {
  const current = operationStamp(ctx.env.hub)
  // Until the actual schema upgrade, even the old error text must be identical.
  const expected = current.legacy ? ctx.journal.legacyOperations ?? ctx.journal.operations : ctx.journal.operations
  if (expected !== current.raw) throw new Error('外部操作记录已变化，请先核实结果。')
}

async function phaseOne(ctx, undo = false, preflight = false) {
  const { reclaimLegacyWorkspaces, restoreReclaimedWorkspaces, verifyWorkspaceRestorePlan } = await import('../jarvis/workspace-hub/workspace-reclaimer.mjs')
  const db = open(ctx.isolated ? ctx.files.get(ctx.env.hub) : ctx.env.hub, preflight)
  try {
    const args = { db, dataRoot: ctx.env.dataRoot, stateDir: ctx.env.rootDir, runId: ctx.journal.runId,
      mainRepo: resolve(import.meta.dirname, '..'), dryRun: ctx.isolated || preflight,
      orgFiles: ctx.isolated ? ctx.files : undefined, expected: ctx.journal.reclaim?.queued ?? [] }
    if (undo && preflight) return verifyWorkspaceRestorePlan(args)
    return undo ? await restoreReclaimedWorkspaces(args) : await reclaimLegacyWorkspaces(args)
  } finally { db.close() }
}

async function publishChanges(ctx, manifest, restoring) {
  const { journal, update } = ctx
  const temp = mkdtempSync(join(tmpdir(), 'v2-publish-'))
  try {
    checkExternal(ctx)
    const pending = prepareChanges(ctx, manifest, restoring, temp)
    if (!restoring || journal.reclaimStarted) await phaseOne(ctx, restoring, true)
    ctx.locks.check()
    checkExternal(ctx)
    if (!restoring) checkPendingReview(ctx)
    journal.phase = restoring ? 'restoring' : 'applying'
    update()
    if (restoring && journal.reclaimStarted) await phaseOne(ctx, true)
    for (const change of restoring ? pending.reverse() : pending) {
      checkExternal(ctx)
      await publishDb(ctx, change, restoring)
    }
    checkExternal(ctx)
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

async function recover(ctx) {
  const { journal, backupDir, update } = ctx
  const manifest = await verifyBackupRestore(backupDir, journal.manifestHash)
  await publishChanges(ctx, manifest, true)
  journal.phase = 'rolled_back'
  update()
}

function organizationFiles(env, files) {
  const orgs = []
  for (const [source, file] of files) {
    if (basename(source) !== 'orchestrator.sqlite' || !inside(env.rootDir, source)) continue
    const parts = relative(env.rootDir, source).split(sep)
    if (parts[0] !== 'instances' || parts.length !== 4 || parts[2] !== 'state') continue
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(parts[1])) throw new Error('无法核实组织编号。')
    const id = parts[1], marker = readJson(join(dirname(source), 'process-instance.json'))
    if (marker?.instanceId && id !== marker.instanceId) throw new Error('组织状态目录与实际身份不一致。')
    orgs.push({ id, source, file, gateway: files.get(join(dirname(source), 'jarvis-gateway.sqlite')) })
  }
  return orgs
}

async function runSteps(ctx, options) {
  const { env, runDir, backupDir, journal, update, isolated } = ctx
  async function done(step) {
    journal.step = step
    update()
    await options.onStep?.(step, { runId: journal.runId, backupDir })
    ctx.locks?.check()
  }
  if (journal.step < 1) await done(1)
  if (journal.step < 2) {
    await coldBackup(env, backupDir)
    journal.manifestHash = fileHash(join(backupDir, 'manifest.json'))
  }
  const manifest = await verifyBackupRestore(backupDir, journal.manifestHash)
  if (manifest.hub !== env.hub || manifest.stateDir !== env.stateDir) throw new Error('备份与本次迁移目录不一致。')
  if (journal.step < 2) await done(2)
  const stage = join(runDir, 'stage')
  ensureDir(stage)
  requireSafePath(stage)
  const files = ctx.files = new Map()
  const systems = systemFiles(env)
  for (const entry of manifest.entries.filter(e => sqlite(e.source) || systems.has(e.source))) {
    const target = join(stage, entry.name)
    if (journal.staged[entry.name]) requireSafePath(target)
    else {
      // A crash can leave a WAL next to an unfinished candidate. Never reopen it as a completed step.
      for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(target + suffix, { force: true })
      copyFileSync(join(backupDir, entry.name), target)
    }
    files.set(entry.source, target)
  }
  const originalHub = files.get(env.hub)
  if (!isolated && journal.step < 3) {
    // Capture both forms before the ledger constructor can upgrade either copy.
    const snapshot = operationStamp(originalHub)
    journal.operations = snapshot.normalized
    if (snapshot.legacy) journal.legacyOperations = snapshot.raw
  }
  // Reconciliation is durable and is never reverted along with local configuration.
  const reconcileLive = !isolated && !!options.observeOperation
  const audit = await auditOperations(reconcileLive ? env.hub : originalHub, journal.step < 3 ? options.observeOperation : null, ctx)
  if (journal.step < 3) {
    if (isolated || reconcileLive) journal.operations = audit.operations.normalized
    else if (audit.operations.raw !== journal.operations)
      throw new Error('备份后外部操作发生了变化，请重新核实。')
    await done(3)
  }
  if (!isolated) checkExternal(ctx)
  const orgs = organizationFiles(env, files)
  const daily = files.get(ctx.dailyFile), logs = files.get(join(env.stateDir, 'operation-logs.sqlite'))
  const inputs = { ...audit, bindings: options.bindings, promptMaxChars: options.promptMaxChars,
    daily: daily && use(daily, db => JSON.parse(db.prepare('SELECT value FROM settings WHERE id=?')
      .get(PROJECTS_MATTERS_SETTING_ID).value), true) }
  function stageResult(file, changed, scope = file === daily ? 'daily' : file === logs ? 'logs' : 'prompts') {
    if (!file) return
    const entry = manifest.entries.find(e => files.get(e.source) === file)
    if (changed) {
      const before = fingerprint(join(backupDir, entry.name), scope), after = fingerprint(file, scope)
      if (before !== after) journal.changes[entry.name] = { scope, before, after }
    }
    journal.staged[entry.name] = true
  }
  const roles = await planRoleSkills(ctx, orgs, manifest)
  if (!journal.roleSkills && roles.changes.length && (journal.step >= 4 || orgs.some(org => journal.staged[basename(org.file)])))
    throw new Error('上次迁移没有检查岗位技能，请重新运行迁移。')
  if (journal.roleSkills && JSON.stringify(journal.roleSkills) !== JSON.stringify(roles.changes))
    throw new Error('部门的本地技能已变化，请重新核对后迁移。')
  if (journal.step < 4) {
    journal.roleSkills = roles.changes
    for (const [source, { config }] of roles.systems) {
      const file = files.get(source)
      if (journal.staged[basename(file)]) continue
      durable(file, config)
      stageResult(file, true, 'system')
      update()
    }
    for (const org of orgs) {
      if (journal.staged[basename(org.file)]) continue
      const report = await migratePrompts(org.file, org.id, env, inputs)
      const settings = roles.settings.get(org.id)
      if (settings) use(org.file, settings.apply)
      journal.prompts.push(report)
      stageResult(org.file, !!report.savedRevision || !!settings,
        settings && { prompts: !!report.savedRevision, settings: settings.keys })
      update()
    }
  }
  // Re-validate the reviewed content even after interruption at step 4 or 5.
  reviewPrompts(ctx, orgs)
  if (journal.step < 4) await done(4)
  if (journal.step < 5) {
    journal.history = await rebuildHistory(orgs, daily, logs)
    stageResult(daily, true)
    stageResult(logs, true)
    await done(5)
  }
  if (!isolated) {
    const checked = await planRoleSkills(ctx, orgs, manifest)
    if (JSON.stringify(checked.changes) !== JSON.stringify(roles.changes))
      throw new Error('迁移期间本地技能已变化，请重新核对。')
    await publishChanges(ctx, manifest, false)
    journal.reclaimStarted = true
    update()
  }
  if (journal.step < 6) {
    if (!isolated) checkExternal(ctx)
    journal.reclaim = await phaseOne(ctx)
    await done(6)
  }
  if (!isolated) checkExternal(ctx)
  journal.phase = 'complete'
  journal.backupCount = manifest.entries.length
  journal.checkoutCount = manifest.checkouts.length
  update()
  if (journal.reviewRequired) {
    // The immutable per-run review stays beside progress.json. Consume the
    // pending review only after success, without removing a newer preview.
    const pending = join(dirname(runDir), reviewName)
    try {
      if (existsSync(pending) && hash(JSON.stringify(readJson(requireSafePath(pending)))) === journal.reviewDigest)
        rmSync(pending)
    } catch {
      // Cleanup cannot turn a committed and verified publication into a failed migration.
      journal.reviewCleanupWarning = '本次迁移已完成。下次迁移前请重新核对提示词。'
    }
  }
}

export async function migrateV2Architecture(options = {}) {
  const env = layout(options), isolated = !!(options.shadow || options.dryRun || options.reviewOnly)
  if (isolated && options.rollback) throw new Error('恢复备份时不能同时试运行。')
  if (options.apply && (isolated || options.rollback)) throw new Error('请单独使用 --apply 确认迁移。')
  if (options.approveReview !== undefined && (isolated || options.rollback))
    throw new Error('只能在执行迁移时确认核对结果。')
  if (!isolated && !options.rollback && (options.apply || options.approveReview !== undefined || options.observeOperation))
    verifyReviewFile(join(env.home, 'self-update', 'migration-v2', reviewName), options.approveReview)
  preflightStorage(env)
  const base = isolated ? mkdtempSync(join(tmpdir(), 'v2-shadow-')) : join(env.home, 'self-update', 'migration-v2')
  const journalFile = join(base, 'journal.json')
  let release, locks
  try {
    if (!isolated) {
      release = await acquireUpdateLock(env.home)
      locks = await drainWriters(env)
    }
    ensureDir(base)
    requireSafePath(base)
    const previous = readJson(journalFile)
    if (options.rollback && (!previous || previous.phase === 'rolled_back')) throw new Error('找不到可恢复的迁移记录。')
    const resume = previous && (options.rollback || !['complete', 'rolled_back', 'failed'].includes(previous.phase))
    const journal = resume ? previous : { runId: randomUUID(), stateDir: env.stateDir, hub: env.hub,
      phase: 'preparing', step: 0, changes: {}, staged: {}, prompts: [] }
    if (journal.backupName && !/^backup-[a-f0-9-]{36}$/.test(journal.backupName)) throw new Error('备份目录不正确。')
    if (!/^[a-f0-9-]{36}$/.test(journal.runId) || journal.hub !== env.hub || journal.stateDir !== env.stateDir)
      throw new Error('迁移记录与数据目录不一致。')
    const runDir = join(base, journal.runId)
    ensureDir(runDir)
    requireSafePath(runDir)
    const update = () => {
      durable(join(runDir, 'progress.json'), journal)
      durable(journalFile, journal)
    }
    const ctx = { env, journal, isolated, locks, runDir, update, reviewOnly: options.reviewOnly, approveReview: options.approveReview,
      dailyFile: join(env.stateDir, 'jarvis-dsh.sqlite'),
      backupDir: join(runDir, journal.backupName ?? 'backup') }
    if (journal.step < 2 && existsSync(ctx.backupDir)) {
      journal.backupName = 'backup-' + randomUUID()
      ctx.backupDir = join(runDir, journal.backupName)
      update()
    }
    if (options.rollback || journal.phase === 'restoring') {
      if (!['complete', 'applying', 'restoring'].includes(journal.phase)) throw new Error('尚未改动原数据，没有需要恢复的内容。')
      await recover(ctx)
    } else {
      try { await runSteps(ctx, options) }
      catch (error) {
        if (!isolated && journal.phase === 'applying') {
          try { await recover(ctx) }
          catch (recoveryError) {
            throw new AggregateError([error, recoveryError], '迁移未完成，恢复也未核实。请保留备份。' + recoveryError.message)
          }
        } else { journal.phase = 'failed'; update() }
        throw error
      }
    }
    return { ...journal, isolated, ...(!isolated && { backupDir: ctx.backupDir }) }
  } finally {
    try { locks?.() } finally { release?.() }
    if (isolated) rmSync(base, { recursive: true, force: true })
  }
}

export const migrateV2 = migrateV2Architecture
async function purgeExpired(options) {
  const env = layout(options)
  const { WorkspaceReclaimer } = await import('../jarvis/workspace-hub/workspace-reclaimer.mjs')
  const db = open(env.hub)
  try {
    const reclaimer = new WorkspaceReclaimer({ db, dataRoot: env.dataRoot, stateDir: env.rootDir,
      mainRepo: resolve(import.meta.dirname, '..') })
    return await reclaimer.purgeExpiredTrashQueue(Date.now())
  } finally { db.close() }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { 'state-dir': { type: 'string' }, 'data-root': { type: 'string' },
      'purge-expired': { type: 'boolean' }, confirm: { type: 'boolean' },
      'review-only': { type: 'boolean' }, apply: { type: 'boolean' }, 'approve-review': { type: 'string' },
      shadow: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, rollback: { type: 'boolean' } } })
    const modes = [values['purge-expired'], values['review-only'], values.apply, values.rollback, values.shadow || values['dry-run']]
    if (values['approve-review'] !== undefined && !values.apply) throw new Error('请将 --approve-review 与 --apply 一起使用。')
    if (values['purge-expired'] !== values.confirm) throw new Error('清理已过保护期的旧目录需要同时使用 --purge-expired 和 --confirm。')
    if (modes.filter(Boolean).length !== 1) throw new Error('请用 --review-only 核对改动，确认后使用 --apply --approve-review <摘要>。回退、试运行或清理目录请分别执行。')
    const options = { stateDir: values['state-dir'], dataRoot: values['data-root'],
      dryRun: values['dry-run'], shadow: values.shadow, rollback: values.rollback,
      reviewOnly: values['review-only'], apply: values.apply, approveReview: values['approve-review'] }
    const result = values['purge-expired'] ? await purgeExpired(options) : await migrateV2Architecture(options)
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
