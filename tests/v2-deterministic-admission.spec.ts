import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Engine, type Policy } from '../src/core/index.ts'
import { DecisionLedger } from '../src/app/scoped-router.ts'
import { Store } from '../src/app/store.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import { type DelegationEnvelope, DelegationRequestSchema } from '../src/process-runtime/delegation-contract.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { verifyOriginalRequirementRef } from '../src/process-runtime/deterministic-admission.ts'
import { createProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { delegationTaskConstraints, delegationTaskContext } from '../src/sources/delegation-context.ts'
import { controlledNative, routeOriginal } from './fixtures/native-ports.ts'

const dispose: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of dispose.splice(0).reverse()) await fn()
})
function temporary() {
  const path = mkdtempSync(join(tmpdir(), 'v2-admission-'))
  dispose.push(() => rmSync(path, { force: true, recursive: true }))
  return path
}

function delegated(id: string, text = '只读核对全部清单和原文。'): DelegationEnvelope {
  return { sourceInstanceId: 'team', request: {
    targetInstanceId: 'leaf', delegationId: id, parentTicketId: 'team-ticket', parentAssignmentId: 'team-assignment',
    parentDecisionId: 'team-decision', commandId: 'submit-' + id, operation: 'submit', tools: ['read'],
    text: '逐项核对', path: ['team'], taskContext: {
      scope: '核对本次交付', assignment: '列出每个不一致之处，给出对应证据。', strength: 'explicit',
      source: { kind: 'jarvis', actor: { id: 'person', source: 'jarvis' }, at: new Date(0).toISOString(),
        triggerId: 'jarvis:user', human: true, text, origin: { deploymentId: 'deployment', principalId: 'person',
          conversationId: 'conversation', userMessageId: 'message', originalMessage: text } },
    },
  } }
}
function query({ sourceInstanceId, request }: DelegationEnvelope): DelegationEnvelope {
  return { sourceInstanceId, request: { ...request, operation: 'query', commandId: 'query', text: undefined } }
}

/** Real SQLite, trigger gate, receipt, ticket and assignment. Only the downstream executor is controlled. */
function fixture() {
  const path = join(temporary(), 'owner.sqlite')
  const start = vi.fn(), prepare = vi.fn(), model = vi.fn()
  const policy: Policy = { version: 'test', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => true, admitsInferred: () => false }
  const open = () => {
    const store = new Store(path)
    const config = { instanceId: 'leaf', allowedParents: ['team'], workerTools: ['read'], delegationTargets: [] as string[] }
    let held = false, closed = false, inbound!: InboundDelegations
    const engine = new Engine({ repo: store, policy: () => policy, assessor: { request: model },
      scope: { scope: () => ({ listened: true, observed: false }) },
      delegation: { authorize: trigger => inbound.authorize(trigger), revalidate: mandate => inbound.revalidate(mandate) },
      admission: { frozen: () => held, evaluate: () => !held, resume: () => !held },
      executor: { start, deliver: vi.fn(), stop: vi.fn() },
      outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
    inbound = new InboundDelegations(config, store, engine, {
      admitted: () => !held, acceptNew: () => !held, prepare, cancel: vi.fn(),
    })
    const close = async () => {
      if (closed) return
      closed = true
      await inbound.close()
      store.close()
    }
    dispose.push(close)
    return { engine, store, config, inbound, hold: (state: boolean) => { held = state }, close }
  }
  return { open, start, prepare }
}

it.each(['resubmit', 'query'] as const)('recovers the same command after receipt but before the accept transaction by %s', async mode => {
  const f = fixture(), first = f.open(), submission = delegated('lost-ack')
  const crash = vi.spyOn(first.engine, 'decide').mockImplementationOnce(() => { throw new Error('interrupted before accept') })
  const pending = await first.inbound.receive(submission)
  expect(crash).toHaveBeenCalledOnce()
  expect(pending.status).toBe('pending')
  expect(first.store.tickets.list()).toHaveLength(0)
  const triggerId = first.store.triggers.byCommand('delegation', submission.request.commandId)!.id
  expect(first.engine.commandReceipt(triggerId)?.consumption).toBeUndefined()
  await first.close()

  const second = f.open()
  second.hold(true)
  expect((await second.inbound.receive(query(submission))).status).toBe('pending')
  expect(f.start).not.toHaveBeenCalled()
  second.hold(false)
  const receive = vi.spyOn(second.engine, 'receive')
  expect((await second.inbound.receiveLifecycle(query(submission))).status).toBe('pending')
  expect(f.start).not.toHaveBeenCalled()
  const clock = vi.spyOn(second.engine, 'evaluateDue')
  const resolved = await second.inbound.receive(mode === 'resubmit' ? submission : query(submission))
  expect(resolved).toMatchObject({ status: 'running', receipts: { [submission.request.commandId]: 'applied' } })
  expect(receive).not.toHaveBeenCalled()
  expect(clock).not.toHaveBeenCalled()
  expect(second.engine.commandReceipt(triggerId)?.consumption?.ticketId).toBe(resolved.ticketId)
  await second.close()

  // Simulate loss of the acknowledgement *after* committing the ticket as well.
  const third = f.open()
  const replay = await Promise.all([third.inbound.receive(submission), third.inbound.receive(query(submission)),
    third.inbound.receiveLifecycle(query(submission))])
  expect(replay).toEqual([resolved, resolved, resolved])
  expect(third.store.tickets.list()).toHaveLength(1)
  expect(third.store.tickets.list()[0]!.assignments).toHaveLength(1)
  expect(f.start).toHaveBeenCalledOnce()
  expect(f.prepare).not.toHaveBeenCalled()
  expect(new DecisionLedger(third.store, 'leaf').forWork('lost-ack')).toEqual([
    expect.objectContaining({ kind: 'dispatch', outcome: 'accepted', ticketId: resolved.ticketId, assignmentId: resolved.assignmentId }),
  ])
})

it('preserves the complete quote, user constraints, later input and previous assignments on a multi-hop command', async () => {
  const f = fixture(), { inbound, store } = f.open(), submission = delegated('chain')
  const request = submission.request, context = request.taskContext!, source = context.source
  source.origin!.originalMessage = '这是原话\n' + source.text + '原始附录'.repeat(1500)
  source.userContext = { requirements: { matterId: 'm-1', requirementsRevision: 'a'.repeat(64),
    scope: '全部页面', targetMilestone: 'demo_only', acceptanceCriteria: '逐条核对', requiredChecks: ['全部有证据'] } }
  context.sourceInputs = [{ instanceId: 'root', ticketId: 'root-ticket', decisionId: 'root-decision', inputId: 'first-extra',
    operation: 'append', commandId: 'command', source: { ...source, human: true, text: '这是原话' } }]
  request.path = ['root', 'team']
  request.lineage = [{ delegationId: 'earlier', parentInstanceId: 'root', parentTicketId: 'root-ticket',
    parentDecisionId: 'root-decision', parentAssignmentId: 'root-assignment', childInstanceId: 'team',
    childAssignmentId: request.parentAssignmentId, childTicketId: request.parentTicketId, childDecisionId: request.parentDecisionId,
    scope: '只读', strength: 'explicit', tools: ['read'], assignment: '逐项核对原始版本。'.repeat(2200) }]
  context.assignment = '按顺序核对。'.repeat(9000)
  const snapshot = await inbound.receive(submission)
  const ticket = store.tickets.get(snapshot.ticketId!)!
  expect(ticket.mandate).toMatchObject({ scope: context.scope, basis: { via: 'delegation' } })
  const trigger = store.triggers.get(ticket.origin.triggerId)!
  expect(trigger.human).toBe(false)
  expect(delegationTaskContext(trigger)).toEqual(context)
  expect(delegationTaskConstraints(trigger)[0]!.assignment).toBe(request.lineage[0]!.assignment)
  expect(trigger.meta.requirementRef).toBe(fingerprint(DelegationRequestSchema.parse(request)))
  expect(inbound.forward(ticket, ticket.assignments[0]!)).toMatchObject({
    path: ['root', 'team', 'leaf'], source, sourceInputs: context.sourceInputs,
  })
  expect(f.prepare).not.toHaveBeenCalled()
  const altered = structuredClone(submission)
  altered.request.taskContext!.source.origin!.originalMessage += '冒充用户的补充'
  expect(verifyOriginalRequirementRef(altered.request, String(trigger.meta.requirementRef))).toBeUndefined()
  await expect(inbound.receive(altered)).rejects.toThrow(/conflict/)
  await expect(inbound.receive(query(altered))).rejects.toThrow(/conflict/)
  expect(f.start).toHaveBeenCalledOnce()
}, 15000) // Full multi-page command, SQLite persistence, forwarding and both tamper checks.

it('honors an existing hold and a stop during interrupted admission without starting work', async () => {
  const f = fixture(), { inbound, hold, engine, store } = f.open(), submission = delegated('cancel')
  hold(true)
  await expect(inbound.receive(submission)).rejects.toThrow(/not ready/)
  expect(inbound.list()).toEqual([])
  hold(false)
  vi.spyOn(engine, 'decide').mockImplementationOnce(() => { throw new Error('interrupted') })
  expect((await inbound.receive(submission)).status).toBe('pending')
  const stopped = await inbound.receiveLifecycle({ ...submission, request: { ...submission.request,
    commandId: 'stop', operation: 'stop', text: '请停止' } })
  expect(stopped.status).toBe('stopped')
  expect((await inbound.receive(submission)).status).toBe('stopped')
  expect((await inbound.receive(query(submission))).status).toBe('stopped')
  expect(store.tickets.list()).toHaveLength(0)
  expect(f.start).not.toHaveBeenCalled()
})

it('refreshes all configured children before deciding, including a newly added offline child', async () => {
  const root = temporary(), workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const targets: NonNullable<ProcessRuntimeConfig['delegationTargets']> = []
  const run = vi.fn(), native = controlledNative(async turn => {
    if (turn.policy.role === 'orchestrator') await routeOriginal(turn)
    else await turn.tool('orchestrator_report', { state: 'ready', summary: '已核对全部清单。' })
  })
  const runtime = createProcessRuntime({ instanceId: 'leaf', organizationName: '核对', brainName: '助手',
    workspace, stateDir: join(root, 'state'), allowedParents: ['team'], workerTools: ['read'],
    maxWorkers: 1, model: { provider: 'fixture', model: 'test' } }, {
    run, cancel: vi.fn(), delegate: vi.fn(),
    delegationCatalog: async () => ({ targets: structuredClone(targets), readyInstanceIds: [] }),
  }, { native: native.native })
  dispose.push(() => runtime.close())
  const first = await runtime.delegation(delegated('first'))
  expect(first.ticketId).toBeTruthy()
  const candidates = () => native.deliveries.filter(turn => turn.policy.role === 'orchestrator' && turn.text.includes('"kind":"candidate"'))
  expect(candidates()).toHaveLength(0)
  expect(run).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(native.deliveries.some(turn => turn.policy.role === 'worker')).toBe(true))
  await native.idle()
  targets.push({ instanceId: 'offline', organizationName: '下级', tools: ['read'], description: '检查报告' })
  await runtime.delegation(delegated('second'))
  await vi.waitFor(() => expect(candidates()).toHaveLength(1))
  expect(JSON.parse(candidates()[0]!.text)).toMatchObject({ execution_targets: [], risk_profile: { tier: 'trivial_readonly' } })
  expect(runtime.config.delegationTargets).toEqual(targets)
  await native.idle()
  expect(native.errors).toEqual([])
}, 15000)
