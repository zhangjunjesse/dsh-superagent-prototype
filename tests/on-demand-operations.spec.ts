import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../src/app/store.ts'
import type { Ticket } from '../src/core/index.ts'
import { checkWorkerOperation } from '../src/process-runtime/material-checks.ts'
import { MaterialToolSchema, TaskMaterialRequirementSchema, taskRequirementsForTarget, type TaskMaterialProvider,
  type TaskMaterialFact, type TaskMaterialBundle } from '../src/process-runtime/task-materials.ts'

const close: (() => void)[] = []
afterEach(() => { while (close.length) close.pop()!() })
const ci = TaskMaterialRequirementSchema.parse({ id: 'inspect', targetInstanceId: 'test', kind: 'ci', operation: 'verify',
  description: 'Bound test run', resource: 'github/checks', repository: 'demo/test', headSha: '1'.repeat(40), ciRun: 'unit',
  ciAttempt: 3, expectedDigest: '4'.repeat(64), maxAgeMs: 30000 })
const sibling = TaskMaterialRequirementSchema.parse({ ...ci, id: 'private-review', targetInstanceId: 'review' })
const release = TaskMaterialRequirementSchema.parse({ ...ci, id: 'deploy', operation: 'execute', tool: 'orchestrator_deliver_github_draft' })
const verified = (patch: Partial<TaskMaterialFact> = {}): TaskMaterialFact => ({
  requirementId: ci.id, state: 'verified', targetInstanceId: 'test', resource: ci.resource, repository: ci.repository,
  headSha: ci.headSha, ciAttempt: ci.ciAttempt, ciRun: ci.ciRun, digest: ci.expectedDigest,
  observedAt: new Date().toISOString(), principal: 'managed-ci', source: 'ci', ...patch,
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'material-ops-')), path = join(directory, 'worker.sqlite')
  const ticket = { id: 'ticket', decisionId: 'decision', title: 'inspect working version', origin: { triggerId: 'origin' },
    assignments: [{ id: 'worker', state: 'running', instruction: 'not sent' }], inputs: [{ text: 'private input' }],
    mandate: { strength: 'explicit', basis: { via: 'delegation', delegation: { parentInstanceId: 'parent', delegationId: 'direct',
      parentDecisionId: 'decision', parentTicketId: 'parent-work', parentAssignmentId: 'parent-action' } } } } as unknown as Ticket
  const state = { pull: true, allowed: true, declared: [ci, sibling, release] }
  const provider = vi.fn<TaskMaterialProvider>(input => ({ requirements: [...input.declaredRequirements ?? []], facts: [] }))
  const owner = { instanceId: 'test', store: new Store(path), pull: () => state.pull, permits: () => state.allowed,
    requirements: () => state.declared, provider }
  owner.store.tickets.save(ticket)
  close.push(() => { owner.store.close(); rmSync(directory, { force: true, recursive: true }) })
  return { owner, state, provider, ticket, restart: () => { owner.store.close(); owner.store = new Store(path) },
    invoke: async (name = 'bash', assignment = 'worker') => checkWorkerOperation(owner, ticket, name, assignment) }
}

it('checks only the executing department, action and tool, without holding reports, help, local work or legacy tickets', async () => {
  const f = fixture()
  expect(taskRequirementsForTarget(f.state.declared, 'review')).toEqual([sibling])
  for (const name of ['read', 'edit', 'todo_write', 'orchestrator_read', 'orchestrator_fetch', 'orchestrator_report', 'job_kill']) await f.invoke(name)
  f.state.pull = false
  await f.invoke()
  expect(f.provider).not.toHaveBeenCalled()
  f.state.pull = true
  await f.invoke('web_fetch')
  expect(f.provider.mock.calls.at(-1)![0].declaredRequirements).toEqual([])
  await expect(f.invoke('run_model_verification')).rejects.toThrow('inspect (missing)')
  expect(f.provider.mock.calls.at(-1)![0].invocation?.operations).toEqual(['verify'])
  await expect(f.invoke('orchestrator_verify_prior_github_draft')).rejects.toThrow('inspect (missing)')
  const input = f.provider.mock.calls.at(-1)![0]
  expect(input.declaredRequirements).toEqual([ci])
  expect(input.targetInstanceIds).toEqual(['test'])
  expect(input.invocation?.parent?.delegationId).toBe('direct')
  expect(JSON.stringify(input)).not.toMatch(/private-review|private input|not sent/)
  await expect(f.invoke('orchestrator_deliver_github_draft')).rejects.toThrow('deploy (missing)')
  await expect(f.invoke('bash')).rejects.toThrow('inspect (missing)')
  await expect(f.invoke('pwsh')).rejects.toThrow('inspect (missing)')
  f.state.declared = [{ ...ci, tool: 'read', operation: 'read' }]
  await expect(f.invoke('read')).rejects.toThrow('inspect (missing)')
})

it('refreshes facts on actual use and rejects stale, incomplete or conflicting source observations', async () => {
  const f = fixture()
  const facts = [verified()]
  f.provider.mockImplementation(() => ({ requirements: [ci], facts }))
  await f.invoke()
  for (const patch of [{ ciAttempt: 1 }, { ciRun: 'other' }, { headSha: '2'.repeat(40) }, { digest: '3'.repeat(64) },
    { targetInstanceId: 'review' }, { observedAt: new Date(Date.now() - 40000).toISOString() }, { principal: undefined },
    { expiresAt: new Date(Date.now() - 1).toISOString() }]) {
    facts[0] = verified(patch)
    await expect(f.invoke()).rejects.toThrow()
  }
  facts[0] = verified({ state: 'forbidden', detail: 'PRIVATE KEY' })
  await expect(f.invoke()).rejects.toThrow('inspect (forbidden)')
  f.provider.mockImplementationOnce(() => { throw new Error('PRIVATE KEY') })
  await expect(f.invoke()).rejects.toThrow('资料或权限暂时无法核实')
  expect(f.provider).toHaveBeenCalledTimes(11)
})

it('pins a newly discovered requirement despite failure and restart and does not trust old observations or mutated declarations', async () => {
  const f = fixture()
  f.state.declared = []
  f.provider.mockImplementationOnce(() => ({ requirements: [ci], facts: [] }))
  await expect(f.invoke()).rejects.toThrow('inspect (missing)')
  f.restart()
  await expect(f.invoke()).rejects.toThrow('资料或权限暂时无法核实')
  f.provider.mockImplementationOnce(() => ({ requirements: [{ ...ci, required: false }], facts: [] }))
  await expect(f.invoke()).rejects.toThrow('资料或权限暂时无法核实')
  f.provider.mockImplementationOnce(() => ({ requirements: [ci], facts: [verified()] }))
  await f.invoke()
  f.state.declared = [ci]
  f.provider.mockImplementationOnce(input => {
    const copy = input.declaredRequirements![0]!
    copy.required = false
    return { requirements: [copy], facts: [] }
  })
  await expect(f.invoke()).rejects.toThrow('资料或权限暂时无法核实')
})

it.each(['replace', 'revoke', 'cancel'])('rechecks %s after an asynchronous provider response and before dispatch', async kind => {
  const f = fixture(), pending = Promise.withResolvers<TaskMaterialBundle>()
  f.provider.mockImplementationOnce(() => pending.promise)
  const result = f.invoke()
  if (kind === 'revoke') f.state.allowed = false
  if (kind === 'replace') f.owner.store.tickets.save({ ...f.ticket, assignments: [{ ...f.ticket.assignments[0]!, id: 'other' }] })
  if (kind === 'cancel') f.owner.store.tickets.save({ ...f.ticket, assignments: [{ ...f.ticket.assignments[0]!, state: 'ended' }] })
  pending.resolve({ requirements: [ci], facts: [verified()] })
  await expect(result).rejects.toThrow('no longer authorized')
})

import { controlledNative, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'

it('the original Worker starts without a probe and has to recheck immediately before each native external action', async () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-operation-')), workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const start = Promise.withResolvers<NativeTurn>(), hold = Promise.withResolvers<void>()
  const native = controlledNative(async turn => {
    if (turn.policy.role === 'orchestrator') {
      if (turn.text.startsWith('{')) await routeOriginal(turn)
      return
    }
    start.resolve(turn)
    await hold.promise
  })
  const provider = vi.fn<TaskMaterialProvider>(() => ({ requirements: [ci], facts: [] }))
  const runtime = createProcessRuntime({ instanceId: 'test', organizationName: 'test', brainName: 'test',
    stateDir: join(root, 'state'), workspace, model: { provider: 'fixture', model: 'initial' },
    workerTools: ['read', 'bash'], maxWorkers: 1 }, {
    taskMaterials: provider, authorizePull: async () => { throw new Error('No transfer was requested') },
    run: async () => ({ text: 'conversation', status: 'complete' }), cancel: async () => ({}),
  }, { native: native.native })
  try {
    const quote = 'Perform an independent check'
    await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote, summary: quote } },
      origin: { conversationId: 'conversation', userMessageId: 'operation', text: quote, source: 'user', at: new Date().toISOString() } })
    const worker = await start.promise
    const invoke = async (assignmentId?: string) => native.api().authorize(worker.sessionId, 'tool', 'bash', undefined, assignmentId)
    await worker.tool('orchestrator_report', { state: 'progress', summary: 'Preparing work' })
    await expect(invoke('wrong-worker')).rejects.toThrow('no longer authorized')
    expect(provider).not.toHaveBeenCalled()
    await expect(invoke(worker.policy.assignmentId)).rejects.toThrow('inspect (missing)')
    provider.mockImplementationOnce(() => ({ requirements: [ci], facts: [verified()] }))
    await invoke(worker.policy.assignmentId)
    await expect(invoke(worker.policy.assignmentId)).rejects.toThrow('inspect (missing)')
    expect(provider).toHaveBeenCalledTimes(3)
    expect(native.errors).toEqual([])
  } finally {
    hold.resolve()
    await native.idle()
    await runtime.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 15000)

it('uses the authenticated parent edge, rejecting a replaced decision or an unsupported native action', async () => {
  const root = mkdtempSync(join(tmpdir(), 'worker-parent-operation-'))
  let parent: ReturnType<typeof createProcessRuntime>, child: ReturnType<typeof createProcessRuntime>
  const start = Promise.withResolvers<NativeTurn>(), hold = Promise.withResolvers<void>()
  let tester: ReturnType<typeof controlledNative>
  const create = (id: string) => {
    const manager = id === 'manager', workspace = join(root, id, 'work')
    mkdirSync(workspace, { recursive: true })
    const native = controlledNative(async turn => {
      if (turn.policy.role === 'orchestrator') {
        if (turn.text.startsWith('{')) await routeOriginal(turn, 'Independent verification', manager ? 'test' : undefined)
        return
      }
      start.resolve(turn)
      await hold.promise
    })
    if (!manager) tester = native
    return createProcessRuntime({ instanceId: id, organizationName: id, brainName: id, workspace,
      stateDir: join(root, id, 'state'), model: { provider: 'fixture', model: 'initial' }, maxWorkers: 1, workerTools: ['read', 'bash'],
      ...(manager ? { delegationTargets: [{ instanceId: 'test', organizationName: 'test', description: 'Verification', tools: ['read', 'bash'] }] }
        : { allowedParents: ['manager'] }),
    }, {
      authorizePull: async () => { throw new Error('No transfer was requested') },
      taskMaterials: input => {
        const auth = { receiver: id, tool: input.invocation?.tool, parent: input.invocation?.parent }
        expect(parent.authorizeWorkerOperation(auth)).toEqual({ authorized: true })
        expect(() => parent.authorizeWorkerOperation({ ...auth, tool: 'pwsh' })).toThrow()
        expect(() => parent.authorizeWorkerOperation({ ...auth, parent: { ...auth.parent, decisionId: 'other' } })).toThrow()
        expect(() => parent.authorizeWorkerOperation({ ...auth, receiver: 'sibling' })).toThrow()
        const edge = { receiver: id, parent: auth.parent }
        const scope = parent.authorizeWorkerScope(edge)
        if (scope.dynamic) throw new Error('Ordinary delegation must return an operation scope')
        expect(scope.parent).toBeUndefined()
        expect(scope.tools).toContain('bash')
        expect(scope.tools).not.toContain('pwsh')
        for (const tool of MaterialToolSchema.options) {
          const check = () => parent.authorizeWorkerOperation({ ...edge, tool })
          if (scope.tools.includes(tool)) expect(check()).toEqual({ authorized: true })
          else expect(check).toThrow()
        }
        expect(() => parent.authorizeWorkerScope(auth)).toThrow()
        expect(() => parent.authorizeWorkerScope({ ...edge, receiver: 'sibling' })).toThrow()
        for (const field of ['instanceId', 'assignmentId', 'ticketId', 'decisionId', 'delegationId', 'tools'])
          expect(() => parent.authorizeWorkerScope({ ...edge, parent: { ...edge.parent, [field]: 'other' } })).toThrow()
        return { requirements: [ci], facts: [verified()] }
      },
      run: async request => {
        await child.tool({ ...request, name: 'delegation_prepare', args: { summary: 'Confirm the actual version.' } })
        return { text: 'Prepared', status: 'complete' }
      },
      cancel: async () => ({}),
      async delegationCatalog() { return { targets: manager
        ? [{ instanceId: 'test', organizationName: 'test', description: 'Verification', tools: ['read', 'bash'] }] : [],
      readyInstanceIds: manager ? ['test'] : [] } },
      async delegate(request) {
        const envelope = { sourceInstanceId: id, request }
        if (['query', 'stop'].includes(request.operation)) return child.lifecycleDelegation(envelope)
        return child.delegation(envelope)
      },
    }, { native: native.native })
  }
  child = create('test')
  parent = create('manager')
  try {
    const quote = 'Work with the testing department on the same candidate'
    await parent.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote, summary: quote } },
      origin: { conversationId: 'conversation', userMessageId: 'operation', text: quote, source: 'user', at: new Date().toISOString() } })
    const worker = await start.promise
    await tester!.api().authorize(worker.sessionId, 'tool', 'bash', undefined, worker.policy.assignmentId)
  } finally {
    hold.resolve()
    await parent.close()
    await child.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 18000)
