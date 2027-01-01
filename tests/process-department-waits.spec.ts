/** Missing departments use the original native tools, durable task bindings and Gateway. */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { messageId } from '../src/app/delivery.ts'
import { declaredTaskMaterials } from './fixtures/authorized-materials.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import type { Capability, DelegationCatalog } from '../src/process-runtime/delegation-contract.ts'
import { acceptOriginalReview, controlledNative, originalText, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'

async function afterDecision(native: ReturnType<typeof controlledNative>, turn: NativeTurn) {
  const api = native.api()
  const { routerRequestSeq } = JSON.parse(turn.text)
  expect(routerRequestSeq).toBeGreaterThan(0)
  expect(await api.policy(turn.sessionId, false)).toMatchObject({ routerRequestSeq })
  await api.authorize(turn.sessionId, 'request')
  await expect(async () => api.policy(turn.sessionId, true)).rejects.toThrow('这次请求已失效。')
}

const directories: string[] = [], owners: ProcessRuntime[] = []
afterEach(async () => {
  for (const owner of owners.splice(0).sort((a, b) => (a.config.allowedParents?.length ?? 0) - (b.config.allowedParents?.length ?? 0))) await owner.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function configuration(id: string): ProcessRuntimeConfig {
  const directory = mkdtempSync(join(tmpdir(), `department-wait-${id}-`)); directories.push(directory)
  const workspace = join(directory, 'workspace'); mkdirSync(workspace)
  return { instanceId: id, organizationName: `Organization ${id}`, brainName: `${id} brain`, stateDir: join(directory, 'state'), workspace,
    description: 'Completes exact task requirements', model: { provider: 'fixture', model: 'original' }, workerTools: ['read', 'write'], maxWorkers: 1 }
}
const requirement = { responsibility: 'Independently measure and certify the repaired marker', required_tools: ['read', 'write'],
  instructions: 'Measure the repaired marker. Retain its exact version and record the observed validation result.' }

async function waitingOrganization() {
  let node: ProcessRuntime, route: unknown, workers = 0
  const native = controlledNative(async turn => {
    if (turn.policy.role === 'worker') { workers++; return }
    if (!turn.text.startsWith('{')) return
    const card = JSON.parse(turn.text)
    if (card.kind === 'candidate') route = await turn.tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id,
      title: 'Repair and independently certify marker', worktree_name: 'marker', acknowledgement: 'Accepted repair and certification.', missing_department: requirement }] })
  })
  const host: ProcessHost = { taskMaterials: declaredTaskMaterials, run: async request => {
    if (request.text !== 'Hello while waiting') await node.tool({ ...request, name: 'jarvis_work_submit', args: {
      operation: 'new', request: { quote: request.text, summary: request.text } } })
    return { status: 'complete', text: 'Understood.' }
  }, cancel: async () => ({ cancelled: true }), delegationCatalog: async () => ({ targets: [], readyInstanceIds: [] }),
    delegate: async () => { throw new Error('No child exists; no submission is authorized') } }
  node = createProcessRuntime(configuration('root'), host, { native: native.native }); owners.push(node)
  await node.chat({ id: 'original-task', text: 'Repair the marker and independently certify its delivered version.' })
  await vi.waitFor(() => expect(route !== undefined || native.errors.length > 0).toBe(true), { timeout: 3000 })
  expect(native.errors).toEqual([])
  expect((await node.state()).tickets).toHaveLength(1)
  const before = await node.state(), ticket = before.tickets[0]!
  expect(route).toMatchObject({ results: [{ decision: 'accept' }] })
  expect(ticket.ended).toBeUndefined()
  expect(ticket.assignments).toHaveLength(1)
  expect(ticket.assignments[0]?.resultReviews).toHaveLength(1)
  expect(ticket.assignments[0]?.resultReviews?.[0]?.decision).toBeUndefined()
  expect(workers).toBe(0)
  return { node, native, host }
}

it('holds the original newly accepted task once without launching a local Worker or occupying the user conversation', async () => {
  const { node, native } = await waitingOrganization()
  await vi.waitFor(async () => expect((await node.feedback()).items.filter(event => event.kind === 'message')).toHaveLength(1), { timeout: 3000 })
  const waiting = (await node.feedback()).items.filter(event => event.kind === 'message')
  expect(waiting).toHaveLength(1)
  expect(waiting[0]?.text).toContain(requirement.responsibility)
  expect(waiting[0]?.text).toContain('Organization root')
  expect(waiting[0]?.conversationId).toBe('process:root')
  expect((await node.chat({ id: 'next-message', text: 'Hello while waiting' })).status).toBe('complete')
  expect((await node.conversation()).activeUserTurnId).toBeNull()
  expect((await node.feedback()).items.filter(event => event.kind === 'message')).toHaveLength(1)
  expect(native.errors).toEqual([])
}, 10000)

async function waitingWithCatalog() {
  const { node, native, host } = await waitingOrganization()
  const poll = () => node.gatewayRequest({ operation: 'query', input: { operation: 'search' } })
  await poll() // Commit the initial empty readiness cycle and finish any earlier tick.
  const { departmentWaits } = await node.state({ readOnly: true })
  expect(departmentWaits).toHaveLength(1)
  const readiness = () => {
    const db = new DatabaseSync(join(node.config.stateDir, 'orchestrator.sqlite'), { readOnly: true })
    try {
      const row = db.prepare('SELECT value FROM kv WHERE key = ?').get('process-department:readiness:' + departmentWaits[0]!.id)
      return JSON.parse(String(row?.value))
    } finally { db.close() }
  }
  return { node, native, host, poll, departmentWaits, readiness }
}

it.each(['rejected', 'ready'])('preserves the active wait on shutdown with a late %s catalog response', async outcome => {
  const { node, native, host, poll, departmentWaits, readiness } = await waitingWithCatalog()
  const config = structuredClone(node.config), restartHost = { ...host }
  const before = readiness()
  expect(before.targets).toEqual([])
  const started = Promise.withResolvers<void>(), response = Promise.withResolvers<DelegationCatalog>()
  host.delegationCatalog = () => { started.resolve(); return response.promise }
  const polling = poll()
  await started.promise
  const closing = node.close({ preserveDepartmentWaits: true, suspendInFlight: true })
  const results = Promise.allSettled([closing, polling])
  await setImmediate() // Allow shutdown to reach the pending tick while the RPC is still blocked.
  if (outcome === 'rejected') response.reject(new Error('Delegation source generation is no longer active'))
  else response.resolve({ targets: [{ instanceId: 'certifier', organizationName: 'Certification',
    description: requirement.responsibility, tools: ['read', 'write'] }], readyInstanceIds: ['certifier'] })
  expect(await results).toMatchObject([{ status: 'fulfilled' }, { status: 'fulfilled' }])
  // A new offer changes the readiness cycle even if the original wait row survives.
  expect(readiness()).toEqual(before)
  expect(native.errors).toEqual([])
  const reopened = createProcessRuntime(config, restartHost, { native: controlledNative().native })
  owners.push(reopened)
  expect((await reopened.state({ readOnly: true })).departmentWaits).toEqual(departmentWaits)
}, 10000)

it('propagates catalog errors outside shutdown', async () => {
  const { host, poll } = await waitingWithCatalog()
  const error = new Error('Delegation source generation is no longer active')
  host.delegationCatalog = async () => { throw error }
  await expect(poll()).rejects.toBe(error)
})

it('finishes shutdown even when an earlier part of the in-flight tick rejects', async () => {
  const { node, poll } = await waitingWithCatalog()
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>()
  vi.spyOn(node['delegated'], 'tick').mockImplementationOnce(() => { started.resolve(); return pending.promise })
  const polling = poll()
  await started.promise
  const closing = node.close({ preserveDepartmentWaits: true, suspendInFlight: true })
  const results = Promise.allSettled([closing, polling])
  await setImmediate()
  const error = new Error('Delegation polling failed')
  pending.reject(error)
  expect(await results).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: error }])
})

it('retains a department refusal when the owner reorders its grants, and rechecks a genuine reduction', async () => {
  const config = configuration('manager'), notices: string[] = []
  const candidate: Capability = { instanceId: 'billing', organizationName: 'Billing', description: 'Reads invoices', tools: ['read'] }
  let ready = false, owner: ProcessRuntime
  const open = (workerTools: string[], workerSkills: string[]) => {
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (card.kind === 'candidate') await turn.tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id,
        title: 'Certify the measurements', worktree_name: 'certification', acknowledgement: 'Accepted for certification.',
        missing_department: { ...requirement, required_tools: ['read'] } }] })
      if (card.kind === 'department_ready') {
        await turn.tool('orchestrator_department_defer', { ticket_id: card.ticket_id, assignment_id: card.assignment_id,
          review_id: card.review_id, ready_attempt_id: card.ready_attempt_id, summary: 'Billing cannot certify measurements.' })
        await afterDecision(native, turn)
        notices.push(card.ticket_id)
      }
    })
    owner = createProcessRuntime({ ...config, workerTools, workerSkills, delegationTargets: [candidate] }, {
      taskMaterials: declaredTaskMaterials,
      run: async request => {
        await owner.tool({ ...request, name: 'jarvis_work_submit', args: { operation: 'new', request: { quote: request.text, summary: request.text } } })
        return { status: 'complete', text: 'Accepted.' }
      }, cancel: async () => ({ cancelled: true }), delegate: async () => { throw new Error('Unexpected dispatch') },
      delegationCatalog: async () => ({ targets: [candidate], readyInstanceIds: ready ? [candidate.instanceId] : [] }),
    }, { native: native.native })
    owners.push(owner)
    return async () => {
      await owner.gatewayRequest({ operation: 'query', input: { operation: 'search' } })
      await native.idle()
      expect(native.errors).toEqual([])
    }
  }
  let poll = open(['read', 'grep'], ['measure', 'audit'])
  const reopen = async (tools: string[], skills: string[]) => {
    await owner.close(); owners.splice(owners.indexOf(owner), 1)
    poll = open(tools, skills)
    await owner.ready
    await poll()
  }
  await owner!.chat({ id: 'measurements', text: 'Independently certify the measurements.' })
  await vi.waitFor(async () => expect((await owner.state()).departmentWaits).toHaveLength(1))
  ready = true
  await vi.waitFor(async () => { await poll(); expect(notices).toHaveLength(1) }, { timeout: 3000 })
  const ticketId = notices[0]!
  await reopen(['grep', 'read'], ['measure', 'audit'])
  expect(notices).toEqual([ticketId])
  await reopen(['read'], ['measure', 'audit'])
  await vi.waitFor(async () => { await poll(); expect(notices).toEqual([ticketId, ticketId]) }, { timeout: 3000 })
  // Skills are loaded into the prompt in order. Only the tool allowlist is unordered.
  await reopen(['read'], ['audit', 'measure'])
  await vi.waitFor(async () => { await poll(); expect(notices).toEqual([ticketId, ticketId, ticketId]) }, { timeout: 3000 })
}, 20000)

for (const mode of ['cleanup-failure', 'offline', 'interrupted-ready'] as const) {
  // The interrupted case reopens two complete owners, before and during the matching turn.
  it(`reopens a wait and automatically resumes only after matching real responsibility, recovering ${mode} without user input`,
    () => recoverDepartment(mode), mode === 'interrupted-ready' ? 30000 : 16000)
}
it('commits the resumed planning stage before launching the department and accepts its text plan',
  () => recoverDepartment('cleanup-failure', 'accept'), 16000)
it('keeps planning with the owner when a different department executes the approved plan',
  () => recoverDepartment('cleanup-failure', 'continue'), 16000)

async function recoverDepartment(mode: 'cleanup-failure' | 'offline' | 'interrupted-ready', planFirst?: 'accept' | 'continue') {
  const executeAfterPlan = planFirst === 'continue'
  const config = configuration('root'), nodes = new Map<string, ProcessRuntime>(), catalogs: NonNullable<ProcessRuntimeConfig['delegationTargets']> = []
  const nativeErrors: unknown[][] = [], submitted: string[] = [], workerCalls: string[] = [], readyCards: NativeTurn[] = []
  let failCleanup = false, failedResume = false, completedResumes = 0, observedOffline = false
  const interruptedTurn = Promise.withResolvers<void>()
  let deferredAttempt = ''
  let cancelled: { turn: NativeTurn; history: Promise<readonly SessionEvent[]> } | undefined
  let root: ProcessRuntime
  function open(input: ProcessRuntimeConfig) {
    const host: ProcessHost = { taskMaterials: declaredTaskMaterials, run: async request => {
      const owner = nodes.get(input.instanceId)!
      if (request.sessionKey.startsWith('delegation:')) await owner.tool({ ...request, name: 'delegation_prepare', args: { summary: 'Validate the exact original version only.' } })
      else await owner.tool({ ...request, name: 'jarvis_work_submit', args: { operation: 'new', request: { quote: request.text, summary: request.text } } })
      return { status: 'complete', text: 'Accepted.' }
    }, cancel: async () => ({ cancelled: true }),
      readArtifact: async request => { nodes.get(input.instanceId)!.authorizeArtifact(request); return nodes.get(request.artifact.instanceId)!.readArtifact({ artifact: request.artifact, offset: request.offset, limit: request.limit }) },
      delegationCatalog: async () => ({ targets: input.instanceId === 'root' ? catalogs : [], readyInstanceIds: input.instanceId === 'root'
        ? (await Promise.all(catalogs.map(async target => await nodes.get(target.instanceId)?.delegationReadiness().then(value => value.ready) ? target.instanceId : undefined))).filter((id): id is string => !!id) : [] }),
      delegate: async request => {
        if (request.operation === 'submit') {
          const planning = planFirst && request.targetInstanceId === 'certifier'
          expect(request.delegatedWork?.kind).toBe(planning ? 'planning' : 'execution')
          submitted.push(request.delegationId)
        }
        const child = nodes.get(request.targetInstanceId)!
        return ['query', 'stop'].includes(request.operation) ? child.lifecycleDelegation({ sourceInstanceId: input.instanceId, request })
          : child.delegation({ sourceInstanceId: input.instanceId, request })
      } }
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (turn.policy.role === 'orchestrator') {
        if (card.kind === 'candidate') {
          if (input.instanceId !== 'root') { await routeOriginal(turn, 'Measure original marker'); return }
          await turn.tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id, title: 'Repair and certify marker',
            worktree_name: 'marker', acknowledgement: 'Accepted repair and certification.', missing_department: requirement }] }); return
        }
        if (card.kind === 'department_ready') {
          readyCards.push(turn)
          expect(await originalText(turn, card.original_request)).toContain('independently certify')
          expect(card.missing_department).toMatchObject(requirement)
          expect(card.execution_targets.every((target: { tools: string[] }) => ['read', 'write'].every(tool => target.tools.includes(tool)))).toBe(true)
          await expect(turn.tool('orchestrator_department_resume', { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
            target_instance_id: 'read-only', summary: 'Read-only is missing a necessary permission.' })).rejects.toThrow('required')
          const target = card.execution_targets.find((item: { description: string }) => item.description === requirement.responsibility)
          if (!target) {
            if (mode === 'interrupted-ready') {
              await turn.tool('orchestrator_department_defer', { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
                ready_attempt_id: card.ready_attempt_id, summary: 'The ready department archives personnel records and cannot certify this repair.' })
              deferredAttempt = card.ready_attempt_id
            }
            if (failedResume) observedOffline = true
            return
          }
          const args = { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id, target_instance_id: target.instanceId,
            summary: 'The actual ready direct department is responsible for independent measurement and certification.' }
          if (!failedResume) {
            failedResume = true
            if (mode === 'cleanup-failure') {
              failCleanup = true
              await expect(turn.tool('orchestrator_department_resume', args)).rejects.toThrow('transient native cleanup failure')
            } else if (mode === 'interrupted-ready') {
              await interruptedTurn.promise // The owner closes after the ready card is consumed but before a decision or cleanup.
            } else {
              const child = nodes.get('certifier')!; await child.close(); owners.splice(owners.indexOf(child), 1); nodes.delete('certifier')
              await expect(turn.tool('orchestrator_department_resume', args)).rejects.toThrow('required')
            }
            return // There is no user message or manual tool retry; the durable owner must drive the next attempt.
          }
          if (mode === 'interrupted-ready') await expect(turn.tool('orchestrator_department_defer', {
            ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
            ready_attempt_id: deferredAttempt, summary: 'Late decision about the previous candidate.'
          })).rejects.toThrow('只能处理本次分派的任务。')
          await turn.tool('orchestrator_department_resume', args)
          await afterDecision(native, turn)
          await expect(turn.tool('orchestrator_department_resume', args)).rejects.toThrow('这次请求已失效。')
          completedResumes++
          return
        }
        if (card.kind === 'result_review') {
          const plan = card.summary.includes('方案已准备好')
          if (executeAfterPlan && plan && input.instanceId === 'root') {
            await turn.tool('orchestrator_result_review', {
              ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
              decision: { kind: 'continue', target_instance_id: 'implementation', summary: '方案已确认。', instructions: '按方案修改按钮。' },
            })
          } else if (planFirst && plan || (!planFirst || executeAfterPlan) && card.summary.includes('Validation passed'))
            await acceptOriginalReview(turn)
        }
        return
      }
      workerCalls.push(input.instanceId)
      expect(input.instanceId).toBe(executeAfterPlan && workerCalls.length === 2 ? 'implementation' : 'certifier')
      if (planFirst && input.instanceId === 'certifier') {
        expect(turn.policy.documentOnly).toBe(true)
        for (const tool of ['write', 'edit', 'bash']) expect(turn.policy.allowedTools).not.toContain(tool)
        await turn.tool('orchestrator_report', { state: 'ready', summary: '方案已准备好。先记录当前版本，再检查修改，发现异常时恢复原版本。' })
        return
      }
      if (executeAfterPlan) {
        expect(turn.policy.documentOnly).toBeUndefined()
        expect(turn.policy.allowedTools).toContain('write')
      }
      writeFileSync(join(turn.policy.cwd, 'certificate.txt'), 'tested_version=marker-v1\npassed=true\n')
      await turn.tool('orchestrator_report', { state: 'ready', summary: 'Validation passed for marker-v1.', artifacts: [{ path: 'certificate.txt', title: 'Versioned certificate' }] })
    }, { cancel: sessionId => {
      const current = readyCards.at(-1)
      if (failedResume && current?.sessionId === sessionId) {
        cancelled = { turn: current, history: native.native.sessions.inspect(sessionId) }
        interruptedTurn.resolve()
      }
    } })
    // A new controlled host has no journal of the previous process. Restore the actual cancelled
    // card only after the prior host observed its delivery and confirmed cancellation.
    if (input.instanceId === 'root' && cancelled) {
      const previous = cancelled
      const ensure = native.native.sessions.ensure
      native.native.sessions.ensure = async input => {
        const session = await ensure(input)
        if (session.id === previous.turn.sessionId && session.status === 'idle') {
          const events = await previous.history
          expect(events.some(event => event.type === 'user/message' && event.data.id === messageId(previous.turn.requestId))).toBe(true)
          native.emit({ kind: 'restored', sessionId: session.id, status: session.status, inboxEmpty: true, events })
        }
        return session
      }
    }
    native.native.executor.stopBackground = async () => { if (failCleanup) { failCleanup = false; throw new Error('transient native cleanup failure') } }
    nativeErrors.push(native.errors)
    const owner = createProcessRuntime(input, host, { native: native.native }); owners.push(owner); nodes.set(input.instanceId, owner)
    return owner
  }
  root = open(structuredClone(config))
  await root.chat({ id: 'original', text: (planFirst ? '先出方案，再改按钮。' : '') +
    'Repair and independently certify the exact delivered marker version.' })
  await vi.waitFor(async () => expect((await root.feedback()).items.filter(event => event.kind === 'message')).toHaveLength(1), { timeout: 4000 })
  const original = (await root.state()).tickets[0]!, oldConversation = (await root.conversation()).turns
  async function reopenRoot() {
    await root.close(); owners.splice(owners.indexOf(root), 1); nodes.delete('root')
    root = open(structuredClone(config)); await root.ready
  }
  if (mode !== 'interrupted-ready') await reopenRoot()
  expect((await root.state()).tickets[0]!.id).toBe(original.id)
  expect((await root.feedback()).items.filter(event => event.kind === 'message')).toHaveLength(1)
  function configureChild(id: string, tools: string[], description: string, start: boolean) {
    const child = configuration(id); child.allowedParents = ['root']; child.workerTools = tools; child.description = description
    catalogs.push({ instanceId: id, organizationName: 'Certification', description, tools: tools as never })
    if (start) open(child)
    return child
  }
  configureChild('read-only', ['read'], requirement.responsibility, true)
  if (executeAfterPlan) configureChild('implementation', ['read', 'write'], 'Implement the reviewed plan', true)
  else configureChild('unrelated', ['read', 'write'], 'Archives unrelated personnel records', true)
  const certifier = configureChild('certifier', ['read', 'write'], requirement.responsibility, false)
  await vi.waitFor(() => expect(readyCards.length).toBeGreaterThan(0), { timeout: 3000 })
  expect(submitted).toEqual([]); expect(workerCalls).toEqual([])
  expect((await root.state()).tickets[0]!.assignments).toHaveLength(1)
  const unmatchedTurns = readyCards.length
  if (mode === 'interrupted-ready') {
    await vi.waitFor(() => expect(deferredAttempt).not.toBe(''))
    await reopenRoot()
  }
  for (let attempt = 0; attempt < 3; attempt++) await root.gatewayRequest({ operation: 'query', input: { operation: 'search' } })
  expect(readyCards).toHaveLength(unmatchedTurns)
  open(certifier)
  if (mode === 'interrupted-ready') {
    await vi.waitFor(() => expect(failedResume).toBe(true), { timeout: 3000 })
    expect(submitted).toEqual([])
    await reopenRoot()
  }
  if (mode === 'offline') {
    await vi.waitFor(() => expect(observedOffline).toBe(true), { timeout: 3000 })
    expect(submitted).toEqual([])
    open(certifier)
  }
  await vi.waitFor(async () => {
    expect(nativeErrors.flat()).toEqual([])
    expect((await root.state()).tickets[0]?.ended?.outcome).toBe('completed')
  }, { timeout: 6000 })
  const completed = (await root.state()).tickets[0]!
  expect(completed.id).toBe(original.id); expect(completed.decisionId).toBe(original.decisionId); expect(completed.mandate).toEqual(original.mandate)
  expect(completed.assignments).toHaveLength(executeAfterPlan ? 3 : 2)
  expect(completed.assignments[1]?.executionTarget).toBe('certifier')
  expect(completed.assignments[1]?.continuation?.instructions).toContain(requirement.instructions)
  expect(completed.assignments[0]?.resultReviews?.[0]?.decision?.kind).toBe('continue')
  expect(submitted).toHaveLength(executeAfterPlan ? 2 : 1)
  expect(workerCalls).toEqual(executeAfterPlan ? ['certifier', 'implementation'] : ['certifier'])
  expect(failedResume).toBe(true); expect(completedResumes).toBe(1)
  expect((await root.feedback()).items.filter(event => event.kind === 'message')).toHaveLength(1)
  expect((await root.conversation()).turns).toEqual(oldConversation)
  expect(nativeErrors.flat()).toEqual([])
}

it('forwards a partial-result department wait up the immutable delegation path and recovers it without a user resend', async () => {
  const configs = { group: configuration('group'), division: configuration('division'), lab: configuration('lab') }
  configs.division.allowedParents = ['group']; configs.lab.allowedParents = ['division']
  configs.group.delegationTargets = [{ instanceId: 'division', organizationName: 'Delivery', description: 'Repair and coordinate certification', tools: ['read', 'write'] }]
  const nodes = {} as Record<keyof typeof configs, ProcessRuntime>, errors: unknown[][] = [], workers: string[] = [], submits: string[] = []
  let repairFile = '', repairHash = '', heldReport: unknown
  const labCapability = { instanceId: 'lab', organizationName: 'Testing', description: requirement.responsibility, tools: ['read', 'write'] as ('read' | 'write')[] }
  const divisionCatalog: typeof labCapability[] = []
  function open(id: keyof typeof configs) {
    const host: ProcessHost = { taskMaterials: declaredTaskMaterials, run: async request => {
      await nodes[id].tool({ ...request, name: request.sessionKey.startsWith('delegation:') ? 'delegation_prepare' : 'jarvis_work_submit', args:
        request.sessionKey.startsWith('delegation:') ? { summary: 'Repair and independently certify the fixed version.' }
          : { operation: 'new', request: { quote: request.text, summary: request.text } } })
      return { status: 'complete', text: 'Accepted.' }
    }, cancel: async () => ({ cancelled: true }),
      readArtifact: async input => { nodes[id].authorizeArtifact(input); return nodes[input.artifact.instanceId as keyof typeof nodes].readArtifact({ artifact: input.artifact, offset: input.offset, limit: input.limit }) },
      delegationCatalog: async () => {
        const targets = id === 'division' ? divisionCatalog : configs[id].delegationTargets ?? []
        const readyInstanceIds: string[] = []
        for (const target of targets) if (nodes[target.instanceId as keyof typeof nodes] && (await nodes[target.instanceId as keyof typeof nodes].delegationReadiness()).ready) readyInstanceIds.push(target.instanceId)
        return { targets, readyInstanceIds }
      }, delegate: async request => {
        const child = nodes[request.targetInstanceId as keyof typeof nodes]
        if (request.operation === 'submit') submits.push(request.delegationId)
        return ['query', 'stop'].includes(request.operation) ? child.lifecycleDelegation({ sourceInstanceId: id, request }) : child.delegation({ sourceInstanceId: id, request })
      } }
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (turn.policy.role === 'orchestrator') {
        if (card.kind === 'candidate') { await routeOriginal(turn, 'Repair and certify original marker', id === 'group' ? 'division' : undefined); return }
        if (card.kind === 'department_ready') {
          const review = await originalText(turn, card.read)
          expect(review).toContain(repairHash)
          expect(await originalText(turn, card.original_request)).toContain('independently certify the exact delivered version')
          const args = { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
            target_instance_id: 'lab', summary: 'The ready laboratory certifies the delivered version within every original permission.' }
          await turn.tool('orchestrator_department_resume', args)
          await afterDecision(native, turn)
          await expect(turn.tool('orchestrator_department_resume', args)).rejects.toThrow('这次请求已失效。')
          return
        }
        if (card.kind === 'result_review' && card.summary.includes('Certified sha256')) await acceptOriginalReview(turn)
        return
      }
      workers.push(id)
      if (id === 'division') {
        repairFile = join(turn.policy.cwd, 'repair.txt'); writeFileSync(repairFile, 'repaired-original-marker-v1\n')
        repairHash = createHash('sha256').update('repaired-original-marker-v1\n').digest('hex')
        const args = { state: 'blocked', summary: `Repaired sha256 ${repairHash}; independent certification remains unaccepted.`,
          artifacts: [{ path: 'repair.txt', title: 'Original repaired version' }], missing_department: { ...requirement, instructions: `${requirement.instructions} Test exactly sha256 ${repairHash}.` } }
        heldReport = await turn.tool('orchestrator_report', args)
      } else if (id === 'lab') {
        expect(await originalText(turn, card.trigger.delegation.assignment.read)).toContain(repairHash)
        const [file] = card.execution.handoff
        expect(createHash('sha256').update(readFileSync(join(turn.policy.cwd, file.path))).digest('hex')).toBe(repairHash)
        writeFileSync(join(turn.policy.cwd, 'validation.txt'), `tested_sha256=${repairHash}\npassed=true\nsource=${repairFile}\n`)
        await turn.tool('orchestrator_report', { state: 'ready', summary: `Certified sha256 ${repairHash}; observed the repaired marker.`, artifacts: [{ path: 'validation.txt', title: 'Certification of original version' }] })
      } else throw new Error('The group must not execute a local Worker')
    })
    errors.push(native.errors)
    const owner = createProcessRuntime(structuredClone(configs[id]), host, { native: native.native }); nodes[id] = owner; owners.push(owner)
    return owner
  }
  open('division'); open('group')
  await nodes.group.chat({ id: 'repair-source', text: 'Repair the marker and independently certify the exact delivered version.' })
  await vi.waitFor(() => { expect(errors.flat()).toEqual([]); expect(heldReport).toBeDefined() }, { timeout: 4000 })
  await vi.waitFor(async () => expect((await nodes.group.feedback()).items.filter(event => event.kind === 'message')).toHaveLength(1), { timeout: 4000 })
  const group = (await nodes.group.state()).tickets[0]!, division = (await nodes.division.state()).tickets[0]!
  const notice = (await nodes.group.feedback()).items.find(event => event.kind === 'message')!
  expect(notice.text).toContain('Organization division'); expect(notice.text).toContain(requirement.responsibility)
  expect(notice.conversationId).toBe('process:group')
  expect(workers).toEqual(['division'])
  expect((await nodes.division.state()).departmentWaits).toMatchObject([{ ticketId: division.id, assignmentId: division.assignments[0]!.id, decisionId: division.decisionId }])
  const binding = (await nodes.group.state()).delegations.outgoing[0]!.request
  const duplicate = await nodes.division.delegation({ sourceInstanceId: 'group', request: binding })
  expect(duplicate.departmentWaits).toHaveLength(1)
  await nodes.division.close(); owners.splice(owners.indexOf(nodes.division), 1)
  open('division'); await nodes.division.ready
  expect((await nodes.division.state()).tickets[0]!.id).toBe(division.id)
  divisionCatalog.push(labCapability)
  open('lab')
  await vi.waitFor(async () => { expect(errors.flat()).toEqual([]); expect((await nodes.group.state()).tickets[0]?.ended?.outcome).toBe('completed') }, { timeout: 8000 })
  const finalDivision = (await nodes.division.state()).tickets[0]!, finalGroup = (await nodes.group.state()).tickets[0]!
  expect(finalDivision.id).toBe(division.id); expect(finalDivision.mandate).toEqual(division.mandate)
  expect(finalGroup.id).toBe(group.id); expect(finalGroup.mandate).toEqual(group.mandate)
  expect(finalDivision.assignments).toHaveLength(2); expect(finalGroup.assignments).toHaveLength(1)
  expect(workers).toEqual(['division', 'lab']); expect(new Set(submits).size).toBe(2); expect(submits).toHaveLength(2)
  expect((await nodes.group.feedback()).items.filter(event => event.kind === 'message')).toHaveLength(1)
  const groupState = await nodes.group.state()
  const workRef = 'items' in groupState.works ? groupState.works.items![0]!.workRef : ''
  const projection = await nodes.group.gatewayRequest({ operation: 'query', input: { operation: 'get', workRef } }) as { artifacts: { title: string }[] }
  expect(projection.artifacts.map(item => item.title)).toEqual(expect.arrayContaining(['Original repaired version', 'Certification of original version']))
}, 20000)
