import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { key } from '../src/core/index.ts'
import { OriginalProcess } from '../src/process-runtime/original-runtime.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { controlledNative, originalText, routeOriginal } from './fixtures/native-ports.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean() })
const wait = (check: () => unknown) => vi.waitFor(check, { timeout: 4500, interval: 30 })
const goal = 'Verify the file registered for the original task.'
const quote = 'Verify the existing file at the originally selected revision. Return its verification receipt.'
const followup = 'The old order is for historical context only. ' + quote

async function scenario(mode: 'current' | 'old' | 'automatic' | 'repeat-failure' = 'current') {
  const directory = mkdtempSync(join(tmpdir(), 'followup-admission-'))
  const config = (id: 'parent' | 'child'): ProcessRuntimeConfig => {
    const workspace = join(directory, id, 'work'), stateDir = join(directory, id, 'state')
    mkdirSync(workspace, { recursive: true }); mkdirSync(stateDir, { recursive: true })
    return { instanceId: id, organizationName: id, brainName: id, stateDir, workspace, maxWorkers: 1,
      model: { provider: 'controlled', model: 'original' }, workerTools: ['read'],
      ...(id === 'child' ? { allowedParents: ['parent'] } : { delegationTargets: [
        { instanceId: 'child', organizationName: 'Child', description: 'Verifies original files', tools: ['read'] }] }) }
  }
  const childRuns: string[] = [], workRead: string[] = []
  let child: ProcessRuntime
  const childNative = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    const card = JSON.parse(turn.text)
    if (turn.policy.role === 'orchestrator') { await routeOriginal(turn, goal); return }
    if (!card.ticket_id) return
    workRead.push(await originalText(turn, card.trigger.delegation.assignment.read))
    await turn.tool('orchestrator_report', { state: 'blocked', summary: 'Work received and inspected.' })
  })
  child = createProcessRuntime(config('child'), { run: async request => {
    childRuns.push(request.sessionKey)
    if (childRuns.length === 1 || mode === 'repeat-failure') return { status: 'failed', text: '', error: 'The child could not prepare the task.' }
    await child.tool({ ...request, name: 'delegation_prepare', args: { summary: goal } })
    return { status: 'complete', text: 'Prepared.' }
  }, cancel: async () => ({ cancelled: true }) }, { native: childNative.native })
  const operations: { id: string; operation: string }[] = []
  const transport = { offline: false, changedDuringCleanup: false }
  const options = config('parent'), parentNative = controlledNative(async turn => {
    if (turn.policy.role === 'orchestrator' && turn.text.startsWith('{')) await routeOriginal(turn, goal, 'child')
  })
  const host: ProcessHost = { run: async () => { throw new Error('The parent uses its native Router') }, cancel: async () => ({ cancelled: true }),
    delegationCatalog: async () => ({ targets: options.delegationTargets ?? [], readyInstanceIds: ['child'] }),
    delegate: async request => {
      operations.push({ id: request.delegationId, operation: request.operation })
      const envelope = { sourceInstanceId: 'parent', request }
      if (transport.offline) throw Error('Child transport is disconnected')
      if (transport.changedDuringCleanup && request.operation === 'query' && request.commandId !== key(request.delegationId, 'query')) {
        return { delegationId: request.delegationId, parentTicketId: request.parentTicketId, parentAssignmentId: request.parentAssignmentId,
          childInstanceId: 'child', status: 'missing', receipts: {} }
      }
      return ['query', 'stop'].includes(request.operation) ? child.lifecycleDelegation(envelope) : child.delegation(envelope)
    } }
  const openParent = () => new OriginalProcess(options, host, { native: parentNative.native }, {
    prepare: async () => { throw new Error('The parent has no machine preparation') }, cancel: async () => {} })
  let parent = openParent()
  cleanups.push(async () => { await parent.close(); await child.close(); rmSync(directory, { recursive: true, force: true }) })
  await Promise.all([parent.ready, child.ready])
  const origin = (id: string, text: string) => ({ conversationId: 'business', userMessageId: id, source: 'user' as const, text, at: new Date().toISOString() })
  const initial = parent.gateway.submit({ operation: 'new', request: { quote: goal, summary: goal } }, origin('initial', goal))
  if (initial.status !== 'queued') throw Error('Initial business request was not accepted')
  await parent.pump.tick()
  const ticket = () => parent.runtime.store.tickets.list()[0]!
  await wait(async () => { await parent.delegated.tick(); expect(ticket()?.assignments[0]?.report?.state).toBe('failed') })
  expect((await child.state()).tickets).toHaveLength(0)
  const old = ticket(), originalBinding = parent.delegated.list()[0]!.request.delegationId
  const targetToken = await vi.waitFor(async () => {
    await parent.pump.tick()
    const info = parent.gateway.query({ operation: 'get', workRef: initial.workRef })
    if (!('targetToken' in info) || typeof info.targetToken !== 'string') throw Error('Original work has no target: '+JSON.stringify(info))
    return info.targetToken
  }, { timeout: 4500, interval: 50 })
  const input = { operation: 'append' as const, targetToken, request: { quote, summary: quote } }
  const author = { ...origin('additional-input', followup), selectedWorkRef: initial.workRef, ...(mode === 'old' && { at: old.createdAt }) }
  const append = () => parent.gateway.submit(input, author)
  if (mode === 'automatic') parent.runtime.engine.note(old.id, 'Automated progress observed by the owner.')
  else {
    expect(append().status).toBe('queued'); await parent.pump.tick()
    await wait(() => expect(ticket().inputs.some(i => i.kind === 'trigger' && !old.origin.triggerIds.includes(i.triggerId))).toBe(true))
  }
  return { get parent() { return parent }, child, old, originalBinding, operations, workRead, transport, ticket, append,
    reopen: async () => { await parent.close(); parent = openParent(); await parent.ready } }
}

it.each(['live', 'restart'] as const)('continues the original order once with the full verified follow-up after failed child admission (%s)', async mode => {
  const s = await scenario()
  if (mode === 'restart') await s.reopen()
  await wait(async () => { await s.parent.delegated.tick(); expect(s.ticket().assignments).toHaveLength(2) })
  await wait(async () => { await s.parent.delegated.tick(); expect(s.workRead).toHaveLength(1) })
  expect(s.workRead[0]).toContain(followup)
  expect(s.ticket().id).toBe(s.old.id)
  expect(s.ticket().mandate).toEqual(s.old.mandate)
  const oldStop = s.operations.findIndex(c => c.id === s.originalBinding && c.operation === 'stop')
  expect(oldStop).toBeGreaterThan(-1)
  expect(s.operations.findIndex(c => c.id !== s.originalBinding && c.operation === 'submit')).toBeGreaterThan(oldStop)
  expect(s.append().status).toBe('replayed')
  await s.parent.pump.tick(); await s.parent.delegated.tick()
  expect(s.operations.filter(c => c.operation === 'submit')).toHaveLength(2)
}, 15000)

it('leaves a late-arriving older user message visible for intervention without recreating the child task', async () => {
  const s = await scenario('old')
  await s.parent.delegated.tick()
  expect(s.ticket().delivery?.error).toMatch(/child/i)
  expect(s.ticket().assignments).toHaveLength(1)
  expect(s.operations.filter(item => item.operation === 'stop')).toEqual([])
}, 10000)

it('keeps an ordinary automatic note from restarting rejected work', async () => {
  const s = await scenario('automatic')
  await s.parent.delegated.tick()
  expect(s.ticket().assignments).toHaveLength(1)
  expect(s.operations.some(item => item.operation === 'stop')).toBe(false)
}, 10000)

it('keeps the human input attached and exposes a failed second admission without issuing a third task', async () => {
  const s = await scenario('repeat-failure')
  await wait(async () => { await s.parent.delegated.tick(); expect(s.ticket().assignments[1]?.report?.state).toBe('failed') })
  expect(s.append().status).toBe('replayed')
  await s.parent.pump.tick(); await s.parent.delegated.tick(); await s.parent.delegated.tick()
  expect(s.ticket().assignments).toHaveLength(2)
  expect(s.operations.filter(item => item.operation === 'submit')).toHaveLength(2)
  expect((await s.child.state()).tickets).toHaveLength(0)
}, 12000)

it('retains the fixed producer while disconnected and resumes only after the original refusal can be confirmed again', async () => {
  const s = await scenario()
  s.transport.offline = true
  await s.parent.delegated.tick()
  expect(s.ticket().assignments).toHaveLength(1)
  expect(s.operations.some(item => item.operation === 'stop')).toBe(false)
  s.transport.offline = false
  await wait(async () => { await s.parent.delegated.tick(); expect(s.ticket().assignments).toHaveLength(2) })
}, 12000)

it('keeps the human follow-up actionable when the child admission outcome becomes unknown during recovery', async () => {
  const s = await scenario()
  s.transport.changedDuringCleanup = true
  await wait(async () => { await s.parent.delegated.tick(); expect(s.ticket().delivery?.error).toMatch(/changed/) })
  expect(s.operations.some(item => item.operation === 'stop')).toBe(false)
  expect(s.ticket().assignments).toHaveLength(1)
  expect((await s.child.state()).tickets).toHaveLength(0)
  s.transport.changedDuringCleanup = false
  s.parent.runtime.engine.retryTicket(s.old.id)
  await wait(async () => { await s.parent.delegated.tick(); expect(s.ticket().assignments).toHaveLength(2) })
}, 12000)

it('retains a real delivery failure without starting a child after the original capability is revoked', async () => {
  const s = await scenario()
  s.parent.configureCapabilities({ workerTools: [], workerSkills: [], delegationTargets: [
    { instanceId: 'child', organizationName: 'Child', description: 'Verifies original files', tools: [] }], delegationLimits: [] })
  await s.parent.delegated.tick()
  expect(s.ticket().delivery?.error).toMatch(/child/i)
  expect(s.operations.some(item => item.operation === 'stop')).toBe(false)
  expect(s.ticket().assignments).toHaveLength(1)
}, 10000)
