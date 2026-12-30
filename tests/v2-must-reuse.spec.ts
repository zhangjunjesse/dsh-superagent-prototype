import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { messageId } from '../src/app/delivery.ts'
import { Store } from '../src/app/store.ts'
import { Engine, key, latestAssignment, type Trigger } from '../src/core/index.ts'
import { WorkerHelpSchema } from '../src/core/worker-help.ts'
import { AcceptanceSpecSchema } from '../src/core/acceptance-spec.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { buildHistoryIndex, encodeHistory, historyPage, type HistoryIndex } from '../src/process-runtime/delegation-history.ts'
import { pinPull } from '../src/process-runtime/pull-policy.ts'
import { BusinessVerification } from '../src/process-runtime/business-verification.ts'
import { DelegationRequestSchema, type DelegationRequest, type DelegationSnapshot } from '../src/process-runtime/delegation-contract.ts'
import { DelegationExecutor, type DelegationBinding } from '../src/process-runtime/delegation-executor.ts'
import { ParentHelp, resolveMissingMaterial, type MissingMaterial } from '../src/process-runtime/parent-help.ts'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'
import type { MaterialConstraintInput } from '../src/process-runtime/task-files.ts'
import { controlledNative, routeOriginal } from './fixtures/native-ports.ts'

const fallback: MissingMaterial = { ticketId: 'parent', assignmentId: 'assignment', materialId: 'document', policy: 'draft', critical: false,
  originalText: 'The original human requirements.', headSha: 'b'.repeat(40), justification: 'The draft only describes code already pinned.' }

it.each([
  { policy: 'must_reuse' }, { policy: 'required' }, { critical: true }, { critical: undefined }, { originalText: '  ' },
  { headSha: undefined }, { headSha: 'main' }, { headSha: '0'.repeat(40) }, { justification: '' }, { materialId: '' },
] satisfies Partial<MissingMaterial>[])('requires user attention without a safe draft fallback %o', change => {
  const record = vi.fn()
  expect(resolveMissingMaterial({ ...fallback, ...change }, { record })).toMatchObject({ status: 'blocked', needsUser: true })
  expect(record).not.toHaveBeenCalled()
})

it('will not claim permission to continue when recording the decision fails or is deferred', () => {
  expect(() => resolveMissingMaterial(fallback, { record() { throw new Error('write failed') } })).toThrow('write failed')
  expect(() => resolveMissingMaterial(fallback, { record: async () => {} })).toThrow(/保存/)
  expect(WorkerHelpSchema.safeParse({ missing: 'document', policy: 'optional', critical: false }).success).toBe(false)
})

function setup(policy: MissingMaterial['policy'], acceptanceSpec?: ReturnType<typeof AcceptanceSpecSchema.parse>) {
  const dir = mkdtempSync(join(tmpdir(), 'missing-material-')), store = new Store(join(dir, 'test.sqlite'))
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const engine = new Engine({ repo: store, policy: () => ({ version: '1', paused: false, evalTimeoutMs: 60000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }), revalidate: () => true, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: true, observed: false }) },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, assessor: { request: vi.fn(), release: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
  const origin: Trigger = {
    id: 'origin', source: 'jarvis', threads: [{ source: 'jarvis', id: 'thread' }], actor: { source: 'jarvis', id: 'user' },
    human: true, addressed: 'direct', at: '2026-12-01T00:00:00Z', text: fallback.originalText!,
    meta: { deploymentId: 'local', userMessageId: 'request', conversationId: 'conversation', principalId: 'user' },
    dispatch: { ...(acceptanceSpec && { acceptanceSpec }), commandId: 'command:origin', payloadHash: key('origin'), operation: 'new', expectedInitialRecipients: [] },
  }
  engine.receive(origin)
  const ticketId = engine.decide(origin.id, { kind: 'accept', title: 'Check file', scope: origin.text, reason: 'User request' }).ticketId!
  const current = () => store.tickets.get(ticketId)!
  const assignmentId = latestAssignment(current())!.id
  engine.assignmentStarted(ticketId, assignmentId)
  const inputIds = current().undelivered
  engine.inputsDelivered(ticketId, assignmentId, inputIds)
  engine.inputsRead(ticketId, inputIds)
  const row: DelegationBinding = {
    request: { operation: 'submit', parentTicketId: ticketId, parentDecisionId: current().decisionId, parentAssignmentId: assignmentId,
      commandId: 'submit', delegationId: 'delegation', path: ['root'], targetInstanceId: 'qa', tools: ['read'],
      taskContext: { materialMode: 'pull', assignment: 'test', scope: origin.text, strength: 'explicit',
        source: { triggerId: origin.id, kind: origin.source, actor: origin.actor, human: true, at: origin.at, text: origin.text } } },
    snapshot: { delegationId: 'delegation', parentTicketId: ticketId, parentAssignmentId: assignmentId, childInstanceId: 'qa',
      ticketId: 'child', assignmentId: 'receiver', status: 'running', receipts: {}, help: { sequence: 1,
        requests: [{ id: 'missing', revision: 1, sequence: 1, assignmentId: 'receiver', missing: 'document', status: 'open' }] } }, commands: {} }
  const relayHelp = vi.fn()
  let missing = true
  const host: ConstructorParameters<typeof ParentHelp>[0] = { engine, store, rows: () => [row], save: vi.fn(), current,
    sessions: { promptedId: messageId, relayHelp }, forwarded: () => [], published: () => [], requirements: () => [], ready: () => true,
    frozen: () => false, targets: () => [], tools: () => [], pinned: vi.fn(),
    missingMaterial: () => missing ? { ...fallback, policy } : null }
  const observe = () => {
    const owner = new ParentHelp(host)
    store.atomic(() => owner.observe(row, current()))
    return owner
  }
  const decisions = () => store.db.prepare("SELECT value FROM kv WHERE key LIKE 'process-delegation:material-decision:%'")
    .all().map(record => JSON.parse(String(record.value)))
  const answer = () => {
    const attentionId = current().attention!.id
    const trigger: Trigger = { ...origin, id: 'answer', threads: [{ source: 'jarvis', id: 'answer-thread' }], text: 'Use the file now.',
      dispatch: { commandId: 'command:answer', payloadHash: key('answer'), operation: 'answer', expectedInitialRecipients: [],
        attentionId, targetTicketId: ticketId, controlPrecondition: { mandateDecisionId: current().decisionId } } }
    engine.receive(trigger)
    engine.attach(ticketId, trigger.id)
    return { trigger, inputId: engine.commandReceipt(trigger.id)!.consumption!.inputId! }
  }
  return { row, ticketId, assignmentId, observe, current, answer, decisions, relayHelp, store, engine,
    supply: () => { missing = false }, withdraw: () => { missing = true }, requireOriginal: () => { policy = 'must_reuse' } }
}

it('must_reuse blocks before the Router sees a continuation, survives restart and requires verified supply after the user answers', () => {
  const h = setup('must_reuse')
  const owner = h.observe()
  const attention = h.current().attention
  expect(attention?.question).toContain('原件')
  expect(latestAssignment(h.current())?.report?.state).toBe('blocked')
  expect(h.relayHelp).not.toHaveBeenCalled()
  expect(h.decisions()).toEqual([])
  expect(owner.pending()).toEqual([])
  expect(owner.ready(h.row, true)).toBe(false)
  const id = key('parent-help', 'delegation', 'missing', '1', 'receiver')
  expect(() => owner.resolve({ request_id: id, action: 'source', source: 'scratch', summary: 'rewrite' })).toThrow()
  const restarted = h.observe()
  expect(h.current().attention).toEqual(attention)
  const { trigger, inputId } = h.answer()
  expect(() => restarted.userAnswer(h.current(), h.row, trigger, inputId)).toThrow(/原件/)
  expect(h.row.commands).toEqual({})
  h.supply()
  expect(restarted.userAnswer(h.current(), h.row, trigger, inputId)).toBe(true)
  expect(Object.values(h.row.commands)).toMatchObject([{ inputId, request: { help: { text: trigger.text } } }])
  const command = Object.keys(h.row.commands)[0]!
  h.withdraw()
  expect(restarted.maySend(h.row, command)).toBe(false)
  h.supply()
  expect(restarted.maySend(h.row, command)).toBe(true)
})

it('withdraws a queued draft fallback if the original becomes mandatory before dispatch', () => {
  const h = setup('draft'), owner = h.observe()
  const command = Object.keys(h.row.commands)[0]!
  expect(owner.maySend(h.row, command)).toBe(true)
  h.requireOriginal()
  expect(owner.maySend(h.row, command)).toBe(false)
  expect(h.row.commands[command]).toMatchObject({ settled: true, rejected: true })
  expect(h.current().attention?.question).toContain('原件')
  expect(latestAssignment(h.current())?.report?.state).toBe('blocked')
  h.supply()
  const { trigger, inputId } = h.answer()
  expect(owner.userAnswer(h.current(), h.row, trigger, inputId)).toBe(true)
  const next = Object.keys(h.row.commands).find(id => id !== command)!
  expect(owner.maySend(h.row, command)).toBe(false)
  expect(owner.maySend(h.row, next)).toBe(true)
})

it.each(['optional', 'draft'] as const)('records one %s decision before offering the original version and no private text', policy => {
  const h = setup(policy)
  h.observe()
  h.observe()
  expect(h.current().attention).toBeUndefined()
  expect(h.relayHelp).not.toHaveBeenCalled()
  expect(h.decisions()).toMatchObject([{ ticketId: h.ticketId, assignmentId: h.assignmentId, materialId: 'document',
    policy, originalSha256: createHash('sha256').update(fallback.originalText!).digest('hex'),
    headSha: fallback.headSha, justification: fallback.justification }])
  const answers = Object.values(h.row.commands)
  expect(answers).toHaveLength(1)
  expect(answers[0]!.request.help?.source).toContain(fallback.headSha)
  expect(JSON.stringify([h.decisions(), answers[0]!.request.help])).not.toContain(fallback.originalText!)
})

it('does not send an optional fallback if SQLite refuses the decision record', () => {
  const h = setup('optional')
  h.store.db.exec(`CREATE TEMP TRIGGER fail_record BEFORE INSERT ON kv WHEN NEW.key GLOB 'process-delegation:material-decision:*'
    BEGIN SELECT RAISE(ABORT,'decision storage unavailable'); END`)
  expect(h.observe).toThrow(/decision storage unavailable/)
  expect(h.decisions()).toEqual([])
  expect(h.row.commands).toEqual({})
  expect(h.relayHelp).not.toHaveBeenCalled()
})

it('rechecks availability when a queued Router answer arrives after a mandatory original was withdrawn', async () => {
  const h = setup('must_reuse')
  h.supply()
  const owner = h.observe()
  const id = owner.pending()[0]!.id
  h.withdraw()
  const receipt = await owner.resolveWithSupply({ request_id: id, action: 'source', source: 'old copy', summary: 'continue' })
  expect(receipt.action).toBe('escalate')
  expect(h.current().attention?.question).toContain('原件')
  expect(h.row.commands).toEqual({})
  expect(h.decisions()).toEqual([])
})

function dispatchFixture(authorized: boolean) {
  const acceptanceSpec = AcceptanceSpecSchema.parse({ criteria: [{ id: 'reuse', description: 'Preserve the original' }],
    mandatoryIds: ['reuse'], forbiddenChanges: ['No new draft'], targetMilestone: 'demo_only' })
  const h = setup('must_reuse', acceptanceSpec)
  const send = vi.fn(async (request: DelegationRequest): Promise<DelegationSnapshot> => ({
    delegationId: request.delegationId, parentTicketId: request.parentTicketId, parentAssignmentId: request.parentAssignmentId,
    childInstanceId: request.targetInstanceId, status: 'missing', receipts: {},
  }))
  const check = vi.fn(() => authorized)
  const executor = new DelegationExecutor({ instanceId: 'root', workerTools: ['read'], constraintsRequired: true,
    verifyHostAttestedConstraints: check, delegationTargets: [{ instanceId: 'qa', organizationName: 'QA', description: 'Check', tools: ['read'] }],
    inspectSubmission: async () => new Map([['qa', ['read']]]) }, h.store, h.engine, send, () => false, () => true)
  pinPull(h.store, h.current(), true)
  executor.select('origin', 'qa')
  return { ...h, acceptanceSpec, executor, check, send, start: () => executor.start(h.current(), latestAssignment(h.current())!) }
}

it('blocks an unproved dispatch before creating a child and keeps the user question on the real ticket', async () => {
  const h = dispatchFixture(false)
  await h.start()
  expect(h.check).toHaveBeenCalledWith({ instanceId: 'root', ticketId: h.ticketId, assignmentId: h.assignmentId,
    constraintsRequired: true, stage: 'dispatch' })
  expect(h.executor.list()).toHaveLength(0)
  expect(h.current().attention?.question).toContain('原件')
  expect(latestAssignment(h.current())?.report?.state).toBe('blocked')
  expect(h.send).not.toHaveBeenCalled()
})

it('preserves the signed-off criteria in the outbound binding and rechecks material authorization before submit', async () => {
  const h = dispatchFixture(true)
  await h.start()
  const request = h.executor.list()[0]!.request
  const copy = DelegationRequestSchema.parse(request)
  expect(copy.acceptanceSpec).toEqual(h.acceptanceSpec)
  expect(Object.isFrozen(copy.acceptanceSpec?.criteria[0])).toBe(true)
  expect(() => DelegationRequestSchema.parse({ ...request, acceptanceSpec: { ...h.acceptanceSpec, forbiddenChanges: [] } })).toThrow()
  h.check.mockReturnValue(false)
  await h.executor.tick()
  expect(h.send.mock.calls.map(([request]) => request.operation)).toEqual(['query'])
  expect(h.current().attention?.question).toContain('原件')
  expect(h.executor.list()[0]?.submitAttempted).toBe(false)
})

it('releases the failed workspace candidate and verifies revised bytes on the same live assignment', async () => {
  vi.stubEnv('SUPERJARVIS_WORKSPACE_PROTOCOL', '1')
  const root = mkdtempSync(join(tmpdir(), 'reuse-publication-')), workspace = join(root, 'work')
  mkdirSync(workspace)
  const hold = Promise.withResolvers<void>()
  const native = controlledNative(async turn => {
    if (turn.policy.role === 'worker') await hold.promise
    else if (JSON.parse(turn.text).kind === 'candidate') await routeOriginal(turn)
  })
  const publications: string[] = []
  const wire = {
    async call(method: string, request: object) {
      const { ticketDir, workRef, publication } = request as { ticketDir: string; workRef: string; publication?: string }
      if (method === 'prepareTicketWorkspace') mkdirSync(ticketDir, { recursive: true })
      if (method === 'releaseTicketWorkspace' && publication) {
        publications.push(publication)
        if (publications.length === 1) throw new Error('Workspace rejected the first candidate')
        if (publication === 'stage') return { managed: true, candidateId: randomUUID() }
      }
      return { managed: true, workRef }
    },
  }
  // Model a verifier that holds a single provisional proof until its exact bundle is released.
  let active: string | undefined
  const verify = vi.fn((input: MaterialConstraintInput) => {
    if (input.stage === 'dispatch') return true
    const bundle = input.outputs?.[0]?.version.bundle
    if (!bundle || active && active !== bundle) return false
    active = bundle
    return true
  })
  const discardReuseProof = vi.fn(({ bundle }: { bundle: string }) => {
    if (active === bundle) active = undefined
  })
  const runtime = createProcessRuntime({ instanceId: 'studio', organizationName: '制作组', brainName: '助理',
    stateDir: join(root, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
    workerTools: ['read', 'write'], workerSkills: [] }, {
    run: async () => ({ text: '收到', status: 'complete' }), cancel: async () => ({}),
    constraintsRequired: true, verifyHostAttestedConstraints: verify, discardReuseProof,
  }, { native: { ...native.native, wire } })
  try {
    await runtime.ready
    const text = '核对原件并交付修订说明'
    await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'work', userMessageId: 'revision', source: 'user', text, at: new Date().toISOString(),
        userContext: { tags: [{ id: 'proj:app', kind: 'project', name: 'app', contextText: text }] } } })
    const worker = await vi.waitFor(() => {
      expect(native.errors).toEqual([])
      const turn = native.deliveries.find(item => item.policy.role === 'worker')
      if (!turn) throw new Error('Waiting for the execution assignment')
      return turn
    }, { timeout: 7000 })
    const binding = { instanceId: 'studio', ticketId: worker.policy.ticketId!, assignmentId: worker.policy.assignmentId! }
    const path = 'report.txt', files = runtime['original'].taskFiles
    const publish = async (content: string) => {
      await worker.authorize('write')
      writeFileSync(join(worker.policy.cwd, path), content)
      return worker.tool('orchestrator_report', { state: 'ready', summary: '已核对原件。', artifacts: [{ path }] })
    }
    await expect(publish('A')).rejects.toThrow('未能保存仓库版本')
    const checks = () => verify.mock.calls.map(([input]) => input).filter(input => input.stage === 'registration')
    const first = checks()[0]!
    expect(first).toMatchObject({ ...binding, outputs: [{ ...binding, version: {
      path, size: 1, sha256: createHash('sha256').update('A').digest('hex') } }] })
    expect(discardReuseProof).toHaveBeenCalledOnce()
    expect(discardReuseProof.mock.calls[0]![0]).toMatchObject({ ...binding, bundle: first.outputs![0]!.version.bundle, outputs: first.outputs })
    expect(active).toBeUndefined()
    expect(files.verificationOutputs(binding)).toEqual([])
    await expect(publish('B')).resolves.toMatchObject({ reported: true })
    const second = files.verificationOutputs(binding)
    expect(second).toMatchObject([{ ...binding, version: {
      path, size: 1, sha256: createHash('sha256').update('B').digest('hex'), bundle: active } }])
    expect(active).not.toBe(first.outputs![0]!.version.bundle)
    expect(checks().slice(1)).toMatchObject([{ ...binding, outputs: second }, { ...binding, outputs: second }])
    expect(discardReuseProof).toHaveBeenCalledOnce()
    expect(publications).toEqual(['stage', 'stage', 'commit'])
    expect(native.errors).toEqual([])
  } finally {
    hold.resolve()
    await native.idle()
    await runtime.close({ suspendInFlight: true })
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)

it('requires proof for each producer at acceptance even without a business plan or external job', () => {
  const h = setup('must_reuse'), ticket = h.current(), assignment = latestAssignment(ticket)!
  const local = { instanceId: 'root', ticketId: ticket.id, assignmentId: assignment.id }
  const remote = { instanceId: 'qa', ticketId: 'child', assignmentId: 'receiver' }
  const output = { ...remote, version: { path: 'manual.txt', sha256: 'a'.repeat(64), bundle: 'b'.repeat(64), size: 8 } }
  const verify = vi.fn(() => true)
  const host = { instanceId: 'root', constraintsRequired: true, verificationOutputs: vi.fn(() => [output]), verifyHostAttestedConstraints: verify }
  const business = new BusinessVerification(h.store, undefined, () => [remote], host)
  business.verify(ticket, assignment)
  expect(verify).toHaveBeenCalledWith({ ...remote, stage: 'verification', constraintsRequired: true, outputs: [output] })
  verify.mockReturnValueOnce(false)
  expect(() => business.verify(ticket, assignment)).toThrow(/原件/)
  host.verificationOutputs.mockReturnValueOnce([{ ...output, ...local }])
  expect(() => business.verify(ticket, assignment)).toThrow(/不符/)
  host.verificationOutputs.mockReturnValueOnce([])
  expect(() => business.verify(ticket, assignment)).toThrow(/原件/)
  expect(() => new BusinessVerification(h.store, undefined, () => [], { constraintsRequired: true }).verify(ticket, assignment)).toThrow()
})

it('pins acceptance through child admission and preserves full indexed and unindexed rework for preparation', async () => {
  const h = dispatchFixture(true)
  await h.start()
  const original = h.executor.list()[0]!.request
  const directory = mkdtempSync(join(tmpdir(), 'qa-acceptance-'))
  const store = new Store(join(directory, 'qa.sqlite'))
  let inbound: InboundDelegations, index: HistoryIndex | undefined
  const cards: { assignment: string; indexed: boolean }[] = []
  const engine = new Engine({ repo: store, policy: () => ({ version: '1', paused: false, evalTimeoutMs: 60000,
    gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => true, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: true, observed: false }) },
    delegation: { authorize: trigger => inbound.authorize(trigger), revalidate: mandate => inbound.revalidate(mandate) },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, assessor: { request: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
  inbound = new InboundDelegations({ instanceId: 'qa', allowedParents: ['root'], workerTools: ['read'] }, store, engine, {
    historyIndex: async query => index ? historyPage(index, query) : null,
    prepare: async (id, _, invocation) => {
      cards.push({ assignment: inbound.preparationContext(id, invocation).assignment,
        indexed: !!inbound.preparationView(id, invocation, 0, 32000) })
      inbound.prepare(id, '核对原文和已有成果。', invocation)
      return { status: 'complete', text: '' }
    },
    cancel: vi.fn(),
  })
  onTestFinished(async () => { await inbound.close(); store.close(); rmSync(directory, { recursive: true, force: true }) })
  const submit = (request: DelegationRequest) => inbound.receive({ sourceInstanceId: 'root', request })
  const first = await submit(original)
  const ticket = store.tickets.get(first.ticketId!)!, assignment = latestAssignment(ticket)!
  expect(store.triggers.get(ticket.origin.triggerId)?.dispatch?.acceptanceSpec).toEqual(h.acceptanceSpec)
  expect(ticket.acceptanceSpec).toEqual(h.acceptanceSpec)
  expect(assignment.acceptanceSpec).toEqual(h.acceptanceSpec)
  expect(inbound.forward(ticket, assignment)?.acceptanceSpec).toEqual(h.acceptanceSpec)
  await expect(submit({ ...original, operation: 'query', commandId: 'replay', acceptanceSpec: undefined })).rejects.toThrow()
  expect(cards).toEqual([])
  for (const [id, summary] of [['short', 'existing report'], ['paged', 'evidence'.repeat(7000)]] as const) {
    // An index can reference a complete value on the same page, never a fragment across pages.
    const repeated = id === 'paged' ? 'shared report'.repeat(200) : summary
    const prior = encodeHistory(original.taskContext!.assignment, {
      previous_results: [{ summary: repeated }], previous_executions: [{ summary: repeated }, { summary }],
      retry_guidance: 'Check the same evidence', inputs: [] })
    const request = DelegationRequestSchema.parse({ ...original, delegationId: id, commandId: 'submit-' + id,
      taskContext: { ...original.taskContext, assignment: prior.assignment } })
    index = buildHistoryIndex(request, prior.decoded)
    await submit(request)
    inbound.tick(id)
    await inbound.idle(id)
    expect(cards.at(-1)?.assignment === prior.assignment).toBe(true)
    expect(cards.at(-1)?.indexed).toBe(id === 'paged')
  }
  expect(cards).toHaveLength(2)
})
