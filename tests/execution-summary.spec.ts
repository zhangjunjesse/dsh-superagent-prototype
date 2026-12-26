import { createHash } from 'node:crypto'
import childProcess from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Prompts } from '../src/app/prompts.ts'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { settingsView } from '../src/app/views/settings.ts'
import { GatewayLedger } from '../src/jarvis-gateway/ledger.ts'
import { jarvisKind } from '../src/jarvis-gateway/source.ts'
import { KV } from '../src/kv.ts'
import { initializeOriginalConfiguration } from '../src/process-runtime/original-config.ts'
import { COPY_SEED_FAILED_FILE, COPY_SEED_FILE, defaultEngineConfig, feishuKind, githubKind, readExecutionSummary } from '../src/process-runtime/runtime.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

function fixture() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'execution-summary-')))
  const file = join(dir, 'orchestrator.sqlite')
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }))
  const state = () => readdirSync(dir).map(name => {
    const path = join(dir, name)
    // SQLite updates reader lock marks in shared memory while reading an active WAL.
    return name.endsWith('-shm') ? { name } : { name, time: statSync(path).mtimeMs, hash: createHash('sha256').update(readFileSync(path)).digest('hex') }
  })
  const check = (expected: unknown) => {
    const before = state()
    expect(readExecutionSummary(dir)).toEqual(expected)
    expect(state()).toEqual(before)
  }
  return { dir, file, check }
}

function projection(store: Store, dir: string) {
  const { blocks, environment } = settingsView(store, new SourceRegistry(() => store.settings()), {}, {}, dir)
  return { evalModel: blocks.eval.value.model, workerModel: blocks.executor.value.model, maxWorkers: blocks.executor.value.maxWorkers,
    directory: environment.root, revisions: { eval: blocks.eval.revision, executor: blocks.executor.revision } }
}

it('matches the original settings view across live WAL saves, rollback, explicit null and a closed checkpoint', () => {
  const { dir, file, check } = fixture()
  const store = new Store(file)
  const record = { source: 'panel' as const, policyVersion: '', policyChanged: false, notified: [] }
  try {
    check(undefined)
    store.saveSettings({})
    check(projection(store, dir))
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    store.saveSettings({ eval: { model: { provider: 'catalog', model: 'router' } } }, { ...record, block: 'eval' })
    store.saveSettings({ ...store.settings(), executor: { directory: dir, maxWorkers: 5,
      model: { provider: 'catalog', model: 'worker', reasoningEffort: 'high' } } }, { ...record, block: 'executor' })
    const committed = projection(store, dir)
    expect(committed.revisions).toEqual({ eval: 1, executor: 1 })
    expect(statSync(file + '-wal').size).toBeGreaterThan(0)
    check(committed)
    expect(() => store.atomic(() => {
      store.saveSettings({}, { ...record, block: 'executor' })
      check(committed)
      throw new Error('rollback')
    })).toThrow('rollback')
    check(committed)
    store.saveSettings({ ...store.settings(), executor: { ...store.settings().executor, model: null } },
      { ...record, block: 'executor' })
    const cleared = projection(store, dir)
    expect(cleared.workerModel).toBeNull()
    expect(cleared.revisions).toEqual({ eval: 1, executor: 2 })
    check(cleared)
  } finally { store.close() }
  expect(readdirSync(dir)).toEqual(['orchestrator.sqlite'])
  check({ evalModel: { provider: 'catalog', model: 'router' }, workerModel: null, maxWorkers: 5, directory: dir,
    revisions: { eval: 1, executor: 2 } })
})

it('does not create files, repair damage, migrate schema or read during exclusive rollback locking', () => {
  const { dir, file, check } = fixture()
  check(undefined)
  const store = new Store(file)
  try {
    store.saveSettings({})
    for (const version of [SCHEMA_VERSION - 1, SCHEMA_VERSION + 1]) {
      store.set(KV.store.schema, version)
      check(undefined)
    }
    store.set(KV.store.schema, SCHEMA_VERSION)
    const snapshot = store.get(KV.settings.version(1))!
    store.set(KV.settings.revision, 2)
    check(undefined)
    store.set(KV.settings.revision, 1)
    store.set(KV.settings.block('executor'), -1)
    check(undefined)
    store.delete(KV.settings.block('executor'))
    store.set(KV.settings.version(1), { ...snapshot, revision: 2 })
    check(undefined)
    store.set(KV.settings.version(1), { ...snapshot, settings: { ...snapshot.settings, executor: { ...snapshot.settings.executor, maxWorkers: 0 } } })
    check(undefined)
    store.set(KV.settings.version(1), snapshot)
    check(projection(store, dir))
  } finally { store.close() }
  const lock = new DatabaseSync(file)
  try {
    lock.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE')
    check(undefined)
  } finally { lock.close() }
  writeFileSync(file, 'broken database')
  check(undefined)
})


it('returns no projection for missing or mismatched organization credentials', () => {
  const { dir, file } = fixture()
  const expected = { deploymentId: 'root', principalId: 'local-user' }
  const store = new Store(file)
  try {
    store.saveSettings({})
    expect(readExecutionSummary(dir, expected)).toBeUndefined()
    store.saveSettings({ sources: { jarvis: { enabled: true, config: expected } } })
    expect(readExecutionSummary(dir, expected)).toEqual(projection(store, dir))
    expect(readExecutionSummary(dir, { ...expected, deploymentId: 'other' })).toBeUndefined()
    expect(readExecutionSummary(dir, { ...expected, principalId: 'other' })).toBeUndefined()
  } finally { store.close() }
})

function initializedInspection() {
  const { dir, file } = fixture()
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), 'inspection-work-')))
  onTestFinished(() => rmSync(workspace, { force: true, recursive: true }))
  const identity = { deploymentId: 'example', principalId: 'local-user' }
  const instanceId = identity.deploymentId, engine = defaultEngineConfig()
  writeFileSync(join(dir, 'process-instance.json'), JSON.stringify({ instanceId, workspace }))
  writeFileSync(join(dir, 'child-runtime-intent.json'), JSON.stringify({ version: 1, instanceId, explicitlyStopped: true }))
  const store = new Store(file), ledger = new GatewayLedger(join(dir, 'jarvis-gateway.sqlite'), identity)
  try {
    const prompts = new Prompts(store, () => 100_000, () => [], () => false)
    initializeOriginalConfiguration({ store, prompts, instanceId, legacyEngine: engine,
      source: { reference: 'organization:' + instanceId + ':legacy-engine' },
      initialSettings: { sources: { jarvis: { enabled: true, config: identity },
        github: { enabled: false, config: {} }, feishu: { enabled: false, config: {} } } } })
    store.saveSettings({ ...store.settings(), executor: { ...store.settings().executor, directory: workspace, maxWorkers: 6 } },
      { block: 'executor', source: 'panel', notified: [], policyVersion: '', policyChanged: false })
    const registry = new SourceRegistry(() => store.settings())
    registry.register(jarvisKind(ledger, identity))
    registry.register(githubKind)
    registry.register(feishuKind)
    const original = settingsView(store, registry, {}, {}, dir)
    return { dir, file, identity, workspace, engine, original, execution: projection(store, dir) }
  } finally { store.close(); ledger.close() }
}

it('reads every original settings field for an explicitly stopped owner without forking or writing files', () => {
  const { dir, identity, workspace, engine, original, execution } = initializedInspection()
  const fork = vi.spyOn(childProcess, 'fork')
  onTestFinished(() => { fork.mockRestore() })
  const files = () => readdirSync(dir).map(name => {
    const path = join(dir, name)
    return [name, statSync(path, { bigint: true }).mtimeNs, createHash('sha256').update(readFileSync(path)).digest('hex')]
  })
  const before = files()
  expect(readExecutionSummary(dir, identity, { workspace, engine })).toEqual(execution)
  const full = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings: true })
  expect(full()).toStrictEqual({ ...execution, settings: original })
  const first = full()!
  first.settings!.sources.length = 0
  expect(full()!.settings).toStrictEqual(original)
  expect(fork).not.toHaveBeenCalled()
  expect(files()).toEqual(before)
})

it('declines uncertain ownership, adoption, pending copies, configuration migration and live account checks', () => {
  const { dir, file, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings: true })
  expect(read()).toBeDefined()
  for (const name of [COPY_SEED_FILE, COPY_SEED_FAILED_FILE, 'original-adoption.json', 'orchestrator.sqlite-journal']) {
    writeFileSync(join(dir, name), 'pending')
    expect(read()).toBeUndefined()
    expect(readFileSync(join(dir, name), 'utf8')).toBe('pending')
    rmSync(join(dir, name))
  }
  const changed = structuredClone(engine)
  changed.prompts.worker += ' changed'
  expect(readExecutionSummary(dir, identity, { workspace, engine: changed, fullSettings: true })).toBeUndefined()
  expect(readExecutionSummary(dir, identity, { workspace: dir, engine })).toBeUndefined()
  const store = new Store(file)
  try {
    const settings = store.settings()
    store.saveSettings({ ...settings, sources: { ...settings.sources, github: { enabled: true, config: {} } } })
    expect(read()).toBeUndefined()
    store.saveSettings(settings)
    expect(read()).toBeDefined()
    store.set(KV.prompts.revision, 99)
    expect(read()).toBeUndefined()
  } finally { store.close() }
})

it.each([false, true])('requires the migration for the configured engine with fullSettings=%s', fullSettings => {
  const { dir, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
  expect(read()).toBeDefined()
  engine.prompts.worker += ' updated'
  expect(read()).toBeUndefined()
})

it.each([false, true])('checks the prompt history pointer and its target with fullSettings=%s', fullSettings => {
  const { dir, file, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
  const store = new Store(file)
  try {
    const prompts = new Prompts(store, () => 100_000, () => [], () => false)
    const saved = prompts.save(prompts.current().config, 0, 'panel')
    expect(read()).toBeDefined()
    store.set(KV.prompts.revision, saved.revision + 1)
    expect(read()).toBeUndefined()
    store.delete(KV.prompts.revision)
    expect(read()).toBeUndefined()
    store.set(KV.prompts.revision, saved.revision)
    store.set(KV.prompts.version(saved.revision), { ...saved, revision: saved.revision + 1 })
    expect(read()).toBeUndefined()
    store.set(KV.prompts.version(saved.revision), saved)
    expect(read()).toBeDefined()
  } finally { store.close() }
})

it.each([false, true])('checks the paired gateway identity and schema with fullSettings=%s', fullSettings => {
  const { dir, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
  const file = join(dir, 'jarvis-gateway.sqlite')
  const db = new DatabaseSync(file)
  try {
    const change = db.prepare('UPDATE metadata SET value=? WHERE key=?')
    expect(read()).toBeDefined()
    change.run(JSON.stringify({ ...identity, principalId: 'other' }), 'identity')
    expect(read()).toBeUndefined()
    change.run(JSON.stringify(identity), 'identity')
    expect(read()).toBeDefined()
    change.run('2', 'schema')
    expect(read()).toBeUndefined()
    db.exec("DELETE FROM metadata WHERE key='schema'")
    expect(read()).toBeUndefined()
    db.exec("INSERT INTO metadata VALUES ('schema','1'); DROP TABLE commands")
    expect(read()).toBeUndefined()
  } finally { db.close() }
  rmSync(file)
  expect(read()).toBeUndefined()
  expect(readdirSync(dir)).not.toContain('jarvis-gateway.sqlite')
})

it.each([false, true])('rejects incomplete gateway columns even when all tables exist with fullSettings=%s', fullSettings => {
  const { dir, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
  const db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
  try {
    expect(read()).toBeDefined()
    db.exec('ALTER TABLE commands RENAME COLUMN due TO missing_due')
    expect(read()).toBeUndefined()
    db.exec('DROP TABLE commands; CREATE TABLE commands (id TEXT PRIMARY KEY)')
    expect(read()).toBeUndefined()
    expect(db.prepare('PRAGMA table_info(commands)').all().map(row => row.name)).toEqual(['id'])
  } finally { db.close() }
})

it.each([false, true])('rejects extra or reordered gateway columns with fullSettings=%s', fullSettings => {
  const { dir, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
  const db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
  try {
    expect(read()).toBeDefined()
    db.exec('ALTER TABLE metadata ADD COLUMN extra TEXT')
    expect(read()).toBeUndefined()
    db.exec('ALTER TABLE metadata DROP COLUMN extra')
    expect(read()).toBeDefined()
    db.exec('ALTER TABLE metadata ADD COLUMN computed TEXT GENERATED ALWAYS AS (key) VIRTUAL')
    expect(read()).toBeUndefined()
    db.exec('ALTER TABLE metadata DROP COLUMN computed')
    expect(read()).toBeDefined()
    db.exec('DROP TABLE targets; CREATE TABLE targets (value TEXT NOT NULL, token TEXT PRIMARY KEY)')
    expect(read()).toBeUndefined()
  } finally { db.close() }
})

it.each([false, true])('leaves missing commands_work and malformed command JSON for management with fullSettings=%s', fullSettings => {
  const { dir, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
  const db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
  try {
    expect(read()).toBeDefined()
    db.exec('DROP INDEX commands_work')
    db.prepare('INSERT INTO commands (id, trigger_id, value, transport, due) VALUES (?, ?, ?, ?, ?)')
      .run('example', 'trigger', '{', 'pending', 0)
    expect(read()).toBeUndefined()
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='commands_work'").get()).toBeUndefined()
    expect(db.prepare('SELECT value FROM commands').get()?.value).toBe('{')
  } finally { db.close() }
})

it.each([false, true])('requires every named gateway index on its original table with fullSettings=%s', fullSettings => {
  const { dir, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
  const db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
  try {
    for (const name of ['commands_due', 'commands_work', 'events_pending', 'events_work', 'github_draft_due']) {
      expect(read()).toBeDefined()
      db.exec(`DROP INDEX ${name}`)
      expect(read(), name).toBeUndefined()
      db.exec(`CREATE INDEX ${name} ON targets(token)`)
      expect(read(), name).toBeUndefined()
      db.exec(`DROP INDEX ${name}`)
      new GatewayLedger(join(dir, 'jarvis-gateway.sqlite'), identity).close()
    }
    expect(read()).toBeDefined()
  } finally { db.close() }
})

it.each([false, true])('accepts equivalent gateway index formatting with fullSettings=%s', fullSettings => {
  const { dir, identity, workspace, engine } = initializedInspection()
  const db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
  try {
    db.exec(`DROP INDEX commands_work;
      CREATE INDEX "Commands_Work" ON [commands]
        ( JsOn_ExTrAcT ( "VaLuE" , '$.workRef' ) );
      DROP INDEX commands_due;
      CREATE INDEX commands_due ON commands(\`due\`, [lease_until]) where "consumption" is null`)
    expect(readExecutionSummary(dir, identity, { workspace, engine, fullSettings })).toBeDefined()
  } finally { db.close() }
})

for (const fullSettings of [false, true]) {
  it.each([
    ['commands_work', 'commands(id)'],
    ['commands_work', "commands(json_extract(value,'$.workRef')) WHERE consumption IS NULL"],
    ['commands_work', "commands(json_extract(value,'$.workref'))"],
    ['commands_due', 'commands(due, lease_until)'],
    ['events_pending', 'events(batch_id, conversation_id)'],
    ['events_work', "events(conversation_id, json_extract(value,'$.workRef '))"],
    ['github_draft_due', 'github_draft_reads(due) WHERE due IS NULL'],
  ])(`rejects a changed %s definition on %s with fullSettings=${fullSettings}`, (name, definition) => {
    const { dir, identity, workspace, engine } = initializedInspection()
    const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
    const db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
    try {
      expect(read()).toBeDefined()
      db.exec(`DROP INDEX ${name}; CREATE INDEX ${name} ON ${definition}`)
      expect(read()).toBeUndefined()
    } finally { db.close() }
  })

  it.each([
    { status: 'pending', transport: 'queued', consumption: null },
    { status: 'rejected', transport: 'rejected', consumption: null },
    { status: 'consumed', transport: 'recorded', consumption: '{}' },
  ])(`checks a $status legacy stop without a stop intent with fullSettings=${fullSettings}`, ({ status, transport, consumption }) => {
    const { dir, identity, workspace, engine } = initializedInspection()
    const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
    const db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
    try {
      const insert = db.prepare('INSERT INTO commands (id, trigger_id, value, transport, consumption, due) VALUES (?, ?, ?, ?, ?, 0)')
      insert.run('other', 'trigger-other', JSON.stringify({ operation: 'query' }), 'queued', null)
      expect(read()).toBeDefined()
      insert.run('stop', 'trigger-stop', JSON.stringify({ operation: 'stop' }), transport, consumption)
      const intents = db.prepare('SELECT 1 FROM worker_stop_intents LIMIT 1')
      expect(intents.get()).toBeUndefined()
      if (status === 'pending') expect(read()).toBeUndefined()
      else expect(read()).toBeDefined()
      expect(intents.get()).toBeUndefined()
      expect(db.prepare("SELECT transport, consumption FROM commands WHERE id='stop'").get()).toEqual({ transport, consumption })
    } finally { db.close() }
  })
}

it.each([false, true])('leaves orphaned worker stop intents for management with fullSettings=%s', fullSettings => {
  const { dir, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
  const db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
  try {
    expect(read()).toBeDefined()
    db.exec("INSERT INTO worker_stop_intents(command_id) VALUES ('orphan')")
    expect(read()).toBeUndefined()
    expect(db.prepare('SELECT command_id FROM worker_stop_intents').get()?.command_id).toBe('orphan')
    db.exec('DELETE FROM worker_stop_intents')
    expect(read()).toBeDefined()
  } finally { db.close() }
})

it.each([false, true])('requires rowid even on empty worker_stop_intents with fullSettings=%s', fullSettings => {
  const { dir, identity, workspace, engine } = initializedInspection()
  const read = () => readExecutionSummary(dir, identity, { workspace, engine, fullSettings })
  const db = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
  try {
    expect(read()).toBeDefined()
    db.exec('DROP TABLE worker_stop_intents; CREATE TABLE worker_stop_intents (command_id TEXT PRIMARY KEY) WITHOUT ROWID')
    expect(read()).toBeUndefined()
  } finally { db.close() }
})
