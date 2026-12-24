import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { settingsView } from '../src/app/views/settings.ts'
import { KV } from '../src/kv.ts'
import { readExecutionSummary } from '../src/process-runtime/runtime.ts'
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
