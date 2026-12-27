/** Concurrency, retry, and validation tests for settings saves, pause toggling, and policy synchronization. */
import { afterEach, expect, it, vi } from 'vitest'
import { UserError } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { Setup } from '../src/app/setup.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}
const model = { provider: 'worker-provider', model: 'worker-model' }

async function pendingModelSave(host: Host, signal?: AbortSignal) {
  const { runtime } = host
  await runtime.idle()
  const seen = runtime.settings.view()
  const started = deferred<void>(), checked = deferred<unknown>()
  const llm = (host.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm
  llm.resolveCallConfig.mockImplementationOnce(() => { started.resolve(); return checked.promise })
  const pending = runtime.management({ method: 'PUT', path: 'settings/eval', signal, body: {
    revision: seen.eval.revision, expectedRevision: seen.revision, value: { ...seen.eval.value, model, mode: 'observe' },
  } })
  await started.promise
  return { pending, checked, seen }
}

it('P1-07 refuses a cross-block settings change during model validation before any evaluation write', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const { pending, checked, seen } = await pendingModelSave(h)
  const rules = [{ id: 'review', name: '核对', enabled: true, instruction: '核对交付记录。' }]
  await settings.save('policy', { ...store.settings().policy, rules }, seen.policy.revision, 'panel')
  const history = store.settingsHistory()
  checked.resolve(model)
  expect(await pending).toMatchObject({ status: 409 })
  expect(settings.view().eval).toEqual(seen.eval)
  expect(store.settings().policy.rules).toEqual(rules)
  expect(store.settingsHistory()).toEqual(history)
})

it('P1-11 aborting an organization save during model validation preserves SQLite history and block versions', async () => {
  h = await startRuntime()
  const abort = new AbortController()
  const { pending, checked, seen } = await pendingModelSave(h, abort.signal)
  const history = h.runtime.store.settingsHistory()
  abort.abort()
  checked.resolve(model)
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(h.runtime.settings.view()).toEqual(seen)
  expect(h.runtime.store.settingsHistory()).toEqual(history)
})

for (const changed of [true, false]) it('P2-12 returns the versions from ' + (changed ? 'this write' : 'a no-op') +
  ' even if a later save finishes during delivery', async () => {
  h = await startRuntime()
  const { runtime } = h
  await runtime.idle()
  const { sessions, settings } = runtime
  const seen = settings.view()
  const started = deferred<void>(), delivered = deferred<'injected'>()
  vi.spyOn(sessions, 'delivery').mockImplementationOnce(() => { started.resolve(); return delivered.promise })
  const pending = runtime.management({ method: 'PUT', path: 'settings/eval', body: {
    revision: seen.eval.revision, expectedRevision: seen.revision,
    value: changed ? { ...seen.eval.value, mode: 'observe' } : seen.eval.value,
  } })
  await started.promise
  const committed = settings.view()
  expect(committed.revision).toBe(seen.revision + Number(changed))
  await settings.save('eval', { ...committed.eval.value, mode: 'off' }, committed.eval.revision, 'panel')
  delivered.resolve('injected')
  expect(await pending).toMatchObject({ status: 200, body: {
    saved: true, revision: committed.eval.revision, settingsRevision: committed.revision,
  } })
  expect(settings.view().revision).toBe(committed.revision + 1)
  expect(settings.current().eval.mode).toBe('off')
})

it('offers shared settings versions on request and rejects stale or invalid versions without changing legacy reads', async () => {
  h = await startRuntime()
  const { runtime } = h
  await runtime.idle()
  const seen = runtime.settings.view()
  const read = { method: 'GET', path: 'settings' }
  const panel = await runtime.management(read)
  expect(panel.status).toBe(200)
  expect(panel.body).not.toHaveProperty('revision')
  const combined = await runtime.management({ ...read, revisionScope: 'settings' })
  expect(combined).toEqual({ status: 200, body: { ...panel.body as object, revision: seen.revision } })
  const save = (expectedRevision: unknown, revision = seen.eval.revision) => runtime.management({
    method: 'PUT', path: 'settings/eval', body: { expectedRevision, revision, value: { ...seen.eval.value, mode: 'observe' } },
  })
  for (const invalid of [-1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) expect((await save(invalid)).status).toBe(400)
  expect((await save(seen.revision + 1)).status).toBe(409)
  expect((await save(seen.revision, seen.eval.revision + 1)).status).toBe(409)
  expect(runtime.settings.view()).toEqual(seen)
})

it('refuses a save of a block that another save changed during its model or account check, and saves nothing of it', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const llm = (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm
  const check = deferred<unknown>()
  llm.resolveCallConfig.mockImplementationOnce(() => check.promise)
  const executor = store.settings().executor
  const revision = store.blockRevision('executor')
  const slow = settings.save('executor', { ...executor, model, maxWorkers: 5 }, revision, 'panel')
  await settings.save('executor', { ...executor, maxWorkers: 2 }, revision, 'panel')
  check.resolve(model)
  await expect(slow).rejects.toThrow(SettingsConflict)
  expect(store.settings().executor).toMatchObject({ maxWorkers: 2, model: executor.model })
  // An account check that a save of the same Source outruns is refused the same way.
  const accounts = deferred<void>()
  vi.spyOn(Setup.prototype, 'checkAccounts').mockImplementationOnce(() => accounts.promise)
  const github = settings.block('source:github')
  const value = github.value as { enabled: boolean; config: Record<string, unknown> }
  const moved = settings.save('source:github', { ...value, config: { ...value.config, cli: '/opt/bin/gh-other' } }, github.revision,
    'panel')
  await settings.save('source:github', { ...value, config: { ...value.config, pollSeconds: 90 } }, github.revision, 'panel')
  accounts.resolve()
  await expect(moved).rejects.toThrow(SettingsConflict)
  expect(store.settings().sources.github!.config).toMatchObject({ cli: value.config.cli, pollSeconds: 90 })
})

it('refuses a Policy sync that a Policy save outran, reports it on sync:feishu, and keeps the save', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const members = deferred<unknown>()
  vi.mocked(Commands.prototype.lark).mockImplementationOnce(() => members.promise as never)
  const syncing = settings.sync('feishu')
  const policy = store.settings().policy
  const rules = [{ id: 'docs', name: 'Docs', enabled: true, instruction: 'Fix docs' }]
  await settings.save('policy', { ...policy, rules }, store.blockRevision('policy'), 'panel')
  members.resolve({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_new', name: 'New' }], has_more: false })
  await expect(syncing).rejects.toThrow(SettingsConflict)
  expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'error',
    detail: expect.stringContaining('Policy changed during synchronization') })
  expect(store.settings().policy).toMatchObject({ rules, sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] } } })
})

it('syncs a Policy part again after a failed sync, a minute later and then after a wait that doubles, until it succeeds', async () => {
  h = await startRuntime()
  const { settings } = h.runtime
  // The syncs the Runtime runs as it starts finish first.
  await vi.waitFor(() => expect(h!.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }))
  await h.runtime.idle()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const lark = vi.mocked(Commands.prototype.lark)
    lark.mockRejectedValueOnce(new Error('network down')).mockRejectedValueOnce(new Error('network down'))
    await expect(settings.sync('feishu')).rejects.toThrow('network down')
    expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'error', detail: expect.stringContaining('network down') })
    const calls = () => lark.mock.calls.filter(([args]) => args.includes('+chat-members-list')).length
    const before = calls()
    await vi.advanceTimersByTimeAsync(60_000)
    // The first retry fails too, so the next waits two minutes.
    expect(calls()).toBe(before + 1)
    lark.mockResolvedValueOnce({ users: [{ member_id: 'ou_alice', name: 'Alice' }], has_more: false })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls()).toBe(before + 1)
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(h!.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }))
    expect(calls()).toBe(before + 2)
    // A success ends the retries.
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(calls()).toBe(before + 2)
  } finally { vi.useRealTimers() }
})
it('records nothing for a pause that changes nothing, refuses a sync while setup waits, and names an unknown block', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const revision = store.blockRevision('pause')
  const inject = h.agents.get(h.runtime.masterId)!.inject
  inject.mockClear()
  expect(await settings.pause(false, 'panel')).toEqual({ paused: false })
  await h.runtime.idle()
  expect([store.blockRevision('pause'), inject.mock.calls.length, h.runtime.effects.pending('notice')]).toEqual([revision, 0, false])
  vi.spyOn(Setup.prototype, 'configured').mockReturnValue(false)
  await expect(settings.sync('feishu')).rejects.toThrow(new UserError('nothingToSync', { source: 'feishu' }))
  vi.mocked(Setup.prototype.configured).mockRestore()
  expect(() => settings.block('source:x')).toThrow(new UserError('unknownBlock', { block: 'source:x' }))
})

it('syncs the live orchestrator session model when saving a changed eval.model, but not on unchanged or executor saves', async () => {
  h = await startRuntime()
  const { settings, store, sessions, masterId } = h.runtime
  const syncSpy = vi.spyOn(sessions, 'syncOrchestratorModel')
  const masterSession = (h.agents.get(masterId)! as unknown as { session: { append: ReturnType<typeof vi.fn> } }).session
  const nextEval = { provider: 'magpie', model: 'agy-tui/gemini-4-neon', reasoningEffort: 'high' }
  const evalBlock = store.settings().eval

  await settings.save('executor', { ...store.settings().executor, model }, store.blockRevision('executor'), 'panel')
  expect(syncSpy).not.toHaveBeenCalled()

  await settings.save('eval', { ...evalBlock, model: nextEval }, store.blockRevision('eval'), 'panel')
  expect(syncSpy).toHaveBeenCalledTimes(1)
  expect(masterSession.append).toHaveBeenCalledWith('model/selection', nextEval)

  await settings.save('eval', { ...store.settings().eval, timeoutSeconds: 90 }, store.blockRevision('eval'), 'panel')
  expect(syncSpy).toHaveBeenCalledTimes(1)
})
