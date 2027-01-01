import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { key, type Engine, type Ticket } from '../src/core/index.ts'
import type { Capability } from '../src/process-runtime/delegation-contract.ts'
import { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'

const cleanup: (() => void)[] = []
afterEach(() => { while (cleanup.length) cleanup.pop()!() })

function setup(executionTarget = 'dev') {
  const directory = mkdtempSync(join(tmpdir(), 'operation-scope-'))
  const store = new Store(join(directory, 'owner.sqlite'))
  cleanup.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const parent = { instanceId: 'manager', delegationId: 'direct', ticketId: 'plan', decisionId: 'decision', assignmentId: 'assignment' }
  const edge = { receiver: 'dev', parent }
  const ticket = { id: parent.ticketId, decisionId: parent.decisionId, origin: { triggerId: 'origin' },
    assignments: [{ id: parent.assignmentId, state: 'running', executionTarget }], mandate: { basis: { via: 'delegation', delegation: {
      parentInstanceId: 'root', delegationId: 'order', parentTicketId: 'work', parentDecisionId: 'root-decision', parentAssignmentId: 'manage',
    } } } } as unknown as Ticket
  store.tickets.save(ticket)
  store.set('process-delegation:pull-v1:plan', { triggerId: 'origin', decisionId: parent.decisionId })
  const request = { targetInstanceId: edge.receiver, delegationId: parent.delegationId, parentTicketId: ticket.id,
    parentAssignmentId: parent.assignmentId, parentDecisionId: ticket.decisionId, taskContext: { materialMode: 'pull' },
    tools: ['read', 'write', 'bash'] }
  const row = { request, submitAttempted: true }
  const rowKey = 'process-delegation:out:direct'
  store.set(rowKey, row)
  const target: Capability = { instanceId: edge.receiver, organizationName: 'Dev', description: 'Build', tools: ['read', 'write', 'bash', 'pwsh'] }
  const config = { instanceId: parent.instanceId, workerTools: [...target.tools], delegationTargets: [target] }
  const state = { frozen: false, tools: [...target.tools], help: true }
  // Model only the Router's live help authorization. The executor reads all grants and help records from the original Store.
  const engine = { router: { authorizeHelp: () => state.help } } as unknown as Engine
  const executor = new DelegationExecutor(config, store, engine, undefined, () => state.frozen, undefined, () => state.tools)
  executor.enableHelp({ relayHelp: vi.fn(), promptedId: vi.fn() })
  const scope = () => executor.authorizeScope(edge)
  const tools = () => {
    const value = scope()
    if (value.dynamic) throw new Error('Unexpected supplemental work')
    return value.tools
  }
  return { store, ticket, row, rowKey, target, state, executor, scope, tools, bash: () => executor.authorizeOperation({ ...edge, tool: 'bash' }) }
}

it('returns the exact upstream binding, using historical ceilings and the per-tool business rules', () => {
  const f = setup()
  const parent = { instanceId: 'root', delegationId: 'order', ticketId: 'work', decisionId: 'root-decision', assignmentId: 'manage' }
  expect(f.scope()).toMatchObject({ authorized: true, parent })
  expect(f.tools()).toEqual(expect.arrayContaining(['bash', 'read', 'write', 'research_propose_candidate', 'read_project_repository']))
  expect(f.tools()).not.toContain('pwsh')
  expect(f.bash()).toEqual({ authorized: true, parent })
  // Old tickets without a saved target grant also retain prior restrictions for this target.
  f.store.set('process-delegation:out:prior', { ...f.row, finished: true, request: { ...f.row.request,
    parentAssignmentId: 'prior', delegationId: 'prior', tools: ['read', 'bash'] } })
  expect(f.tools()).not.toContain('research_propose_candidate')
  f.store.set('process-delegation:target-grant:' + key('plan', 'dev'), { ticketId: 'plan', target: 'dev', tools: ['read', 'bash'] })
  f.executor.narrowCapabilities(['read'], [f.target])
  f.executor.narrowCapabilities(f.target.tools, [f.target])
  expect(f.tools()).toEqual(['read', 'read_project_repository', 'orchestrator_read_delivered_github_file', 'orchestrator_verify_prior_github_draft'])
  expect(f.bash).toThrow()
  f.state.tools = ['bash']
  expect(f.scope).toThrow()
})

it('does not issue a scope for a frozen, paused, stopped or superseded parent', () => {
  const f = setup()
  f.state.frozen = true
  expect(f.scope).toThrow()
  f.state.frozen = false
  f.store.saveSettings({ paused: true })
  expect(f.scope).toThrow()
  f.store.saveSettings({ paused: false })
  expect(f.tools()).toContain('bash')
  for (const change of [{ stopped: true }, { finished: true }, { replacement: {} }, { handoff: {} }, { submitAttempted: false }]) {
    f.store.set(f.rowKey, { ...f.row, ...change })
    expect(f.scope).toThrow()
    expect(f.bash).toThrow()
  }
  f.store.set(f.rowKey, f.row)
  f.store.tickets.save({ ...f.ticket, decisionId: 'new' })
  expect(f.scope).toThrow()
})

it('marks active supplemental work as dynamic and denies it once the subscription or help grant ends', () => {
  const f = setup('test')
  const request = { id: 'build', revision: 1, assignmentId: 'inspect', status: 'open' }
  const id = key('parent-help', 'test-branch', request.id, '1', request.assignmentId)
  f.store.set(f.rowKey, { ...f.row, supply: { subscribers: [id] } })
  f.store.set('process-delegation:out:test-branch', { ...f.row,
    request: { ...f.row.request, targetInstanceId: 'test', delegationId: 'test-branch' },
    snapshot: { help: { requests: [request] } } })
  const subscription = 'process-delegation:help:' + id
  f.store.set(subscription, { id, ticketId: f.ticket.id, delegationId: 'test-branch', assignmentId: 'assignment', supplier: 'direct' })
  expect(f.scope()).toEqual({ dynamic: true })
  let needed: (() => boolean) | undefined
  expect(f.executor.authorizeOperation({ receiver: 'dev', parent: { instanceId: 'manager', delegationId: 'direct',
    ticketId: 'plan', decisionId: 'decision', assignmentId: 'assignment' }, tool: 'bash' }, check => { needed = check }).authorized).toBe(true)
  expect(needed?.()).toBe(true)
  f.store.tickets.save({ ...f.ticket, assignments: [{ ...f.ticket.assignments[0]!, executionTarget: 'local' }] })
  expect(needed?.()).toBe(false)
  expect(f.scope).toThrow()
  f.store.tickets.save(f.ticket)
  expect(needed?.()).toBe(true)
  f.state.help = false
  expect(f.scope).toThrow()
  expect(f.bash).toThrow()
  f.state.help = true
  f.store.delete(subscription)
  expect(needed?.()).toBe(false)
  expect(f.scope).toThrow()
  expect(f.bash).toThrow()
})
