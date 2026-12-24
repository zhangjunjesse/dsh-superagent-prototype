import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { agentEvents, installModelSelection, type Agent, type ModelSelection, type ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
async function fixture() {
  const ctx = new Context(); contexts.push(ctx); await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const session = Session.create(SessionId('role-model'))
  const agent = { ctx, session } as Agent
  const host: ModelSelectionRef = { get current() { return session.requestHeader()?.config ?? { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') } }, assembled: undefined }
  installModelSelection(ctx, host)
  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ provider: 'seed', model: 'seed' }))
  const record = (selection: ModelSelection) => { const event = session.append('request/header', { header: { config: selection }, reason: 'initial' }); ctx.emit('session/event', session, event) }
  return { ctx, agent, host, resolve, flush, request, record }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('retains a pending role selection when an earlier request reports its header late', async () => {
  const { ctx, agent, record, request } = await fixture()
  const next = { provider: 'next', model: 'router' }
  await initializeRoleModel(ctx, agent, next)
  record({ provider: 'old', model: 'earlier' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(next)
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, host, request } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  Object.defineProperty(host, 'current', { value: manual, configurable: true })
  const event = agent.session.append('model/selection', manual); ctx.emit('session/event', agent.session, event)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})

it('syncs existing orchestrator sessions when syncExisting is true without duplicating matching selections', async () => {
  const { ctx, agent, resolve, flush, request, record } = await fixture()
  const stale = { provider: 'jarvis-provider', model: 'deepseek-flash', reasoningEffort: ReasoningEffortId('max') }
  const next = { provider: 'magpie', model: 'agy-tui/gemini-4-neon', reasoningEffort: ReasoningEffortId('high') }
  record(stale)
  await initializeRoleModel(ctx, agent, next, { syncExisting: true })
  expect(resolve).toHaveBeenCalledTimes(1)
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: next.provider, model: next.model })
  expect(await request()).toEqual(next)
  expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(1)
  expect(flush).toHaveBeenCalledTimes(1)

  // Calling again with the same effective model is an idempotent no-op.
  await initializeRoleModel(ctx, agent, next, { syncExisting: true })
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(1)

  // A later manual selection or stale pending selection is also replaced when syncExisting is true.
  const other = { provider: 'desktop:local-astra62', model: 'codex/gpt-6.2-astra', reasoningEffort: ReasoningEffortId('max') }
  agent.session.append('model/selection', other)
  await initializeRoleModel(ctx, agent, next, { syncExisting: true })
  expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection').at(-1)?.data).toEqual(next)
})

it('uses sessionController.agents.selectForNextRequest when available', async () => {
  const { ctx, agent, flush } = await fixture()
  const selectForNextRequest = vi.fn((target, selection) => { target.session.append('model/selection', selection) })
  ctx.reflect.provide('sessionController', { agents: { selectForNextRequest } })
  const next = { provider: 'magpie', model: 'agy-tui/gemini-4-neon', reasoningEffort: ReasoningEffortId('high') }
  await initializeRoleModel(ctx, agent, next, { syncExisting: true })
  expect(selectForNextRequest).toHaveBeenCalledExactlyOnceWith(agent, next)
  expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(1)
  expect(flush).toHaveBeenCalledOnce()
})
