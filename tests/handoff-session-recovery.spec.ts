/** The original durable Session relay and department-ready path both recover an interrupted producer handoff. */
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { messageId } from '../src/app/delivery.ts'
import { key } from '../src/core/index.ts'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { OriginalProcess } from '../src/process-runtime/original-runtime.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { acceptOriginalReview, controlledNative, originalText, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'

const roots: string[] = [], parents: OriginalProcess[] = [], children: ProcessRuntime[] = [], release: (() => void)[] = []
afterEach(async () => {
  release.splice(0).forEach(done => done())
  for (const parent of parents.splice(0).reverse()) await parent.close()
  for (const child of children.splice(0).reverse()) await child.close()
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }))
})

it.each(['review', 'department_wait', 'malformed-department', 'malformed-aborted', 'quota', 'quota-passive', 'quota-unverified', 'quota-claimed', 'quota-failed'] as const)('reopens SQLite and checks recovery of the original %s through its native Session without new user input', async mode => {
  const quota = mode.startsWith('quota'), malformed = mode.startsWith('malformed'), aborted = mode === 'malformed-aborted'
  const department = mode === 'department_wait' || malformed
  let selectReplacement: (() => void) | undefined
  const root = mkdtempSync(join(tmpdir(), 'handoff-session-recovery-')); roots.push(root)
  function configuration(id: string): ProcessRuntimeConfig {
    const workspace = join(root, id, 'work'), stateDir = join(root, id, 'state')
    mkdirSync(workspace, { recursive: true }); mkdirSync(stateDir, { recursive: true })
    return { instanceId: id, organizationName: id, brainName: id, stateDir, workspace, workerTools: ['read', 'write'], maxWorkers: 1,
      model: { provider: 'controlled', model: 'original-router-and-worker' }, ...(id === 'management' ? { delegationTargets: [
        { instanceId: 'producer', organizationName: 'Producer', description: 'Produces the original version', tools: ['read', 'write'] },
        { instanceId: 'inspector', organizationName: 'Inspector', description: 'Independently validates the registered original version', tools: ['read', 'write'] },
      ] } : { allowedParents: ['management'] }) }
  }
  const spec = join(root, 'request.txt')
  writeFileSync(spec, 'Produce and independently validate the original exact version.')
  const digest = () => createHash('sha256').update(readFileSync(spec)).digest('hex')
  const expectedDigest = digest()
  const config = configuration('management'), nodes = new Map<string, ProcessRuntime>(), errors: unknown[][] = []
  const workerGate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(), parked = Promise.withResolvers<never>()
  release.push(() => workerGate.resolve())
  const cards: { boot: number; kind: string; reviewId: string; turn: NativeTurn }[] = [], submits: string[] = [], stops: string[] = [], workers: string[] = []
  let parent: OriginalProcess, boot = 0, ready = !department, suspendQuery = false, version = '', resumed = false, finished = false
  const requirement = { responsibility: 'Independently validates the registered original version', required_tools: ['read', 'write'],
    instructions: 'Validate the registered original version and retain its exact SHA-256 in the report.' }
  function child(id: string) {
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (turn.policy.role === 'orchestrator') { await routeOriginal(turn, 'Original bounded work'); return }
      if (!card.ticket_id) return
      workers.push(id)
      if (id === 'producer') {
        if (mode === 'quota-failed') {
          await turn.tool('orchestrator_report', { state: 'failed', summary: 'Child validation failed.' })
          return
        }
        writeFileSync(join(turn.policy.cwd, 'result.txt'), 'registered-original-version\n')
        version = createHash('sha256').update('registered-original-version\n').digest('hex')
        await turn.tool('orchestrator_report', { state: 'ready', summary: `Produced sha256 ${version}; independent validation remains.`, artifacts: [{ path: 'result.txt' }] })
        await workerGate.promise // Completion text is not proof that the original native execution has drained.
      } else {
        const [file] = card.execution.handoff
        expect(createHash('sha256').update(readFileSync(join(turn.policy.cwd, file.path))).digest('hex')).toBe(version)
        expect(file.version.sha256).toBe(version)
        await turn.tool('orchestrator_report', { state: 'ready', summary: `Validated sha256 ${version}; the original conditions passed.` })
      }
    }, { cancel: () => { if (id === 'producer') workerGate.resolve() } })
    errors.push(native.errors)
    let node: ProcessRuntime
    const host: ProcessHost = { run: async request => {
      await node.tool({ ...request, name: 'delegation_prepare', args: { summary: 'Continue only the exact authorized original work.' } })
      return { status: 'complete', text: 'Prepared.' }
    }, cancel: async () => ({ cancelled: true }), delegationCatalog: async () => ({ targets: [], readyInstanceIds: [] }),
      readArtifact: async input => { node.authorizeArtifact(input); return nodes.get(input.artifact.instanceId)!.readArtifact({ artifact: input.artifact, offset: input.offset, limit: input.limit }) } }
    node = createProcessRuntime(configuration(id), host, { native: native.native }); children.push(node); nodes.set(id, node)
  }
  function open() {
    const generation = ++boot
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (card.kind === 'candidate') { await routeOriginal(turn, 'Produce and validate the original exact version', 'producer'); return }
      if (!['result_review', 'department_ready'].includes(card.kind)) return
      if (card.kind === 'result_review') {
        expect(card.user_path_evidence).toContain('生产实测 ')
        expect(card.user_path_evidence).toContain('visible entry')
        expect(card.user_path_evidence).toContain('result after reload')
      }
      cards.push({ boot: generation, kind: card.kind, reviewId: card.review_id, turn })
      if (generation === 1) {
        if (department && card.kind === 'result_review') {
          const args = { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
            ...requirement, summary: 'The registered version still requires independent validation.' }
          await turn.tool('orchestrator_department_wait', args)
          expect(await native.api().policy(turn.sessionId, false)).toMatchObject({ routerRequestSeq: card.routerRequestSeq })
          await native.api().authorize(turn.sessionId, 'request')
          await expect(turn.tool('orchestrator_department_wait', args)).rejects.toThrow('这次请求已失效。')
        }
        return // The first admitted ready/review turn is deliberately consumed before the owner is interrupted.
      }
      expect(await originalText(turn, card.original_request)).toContain('original exact version')
      const review = await originalText(turn, card.read)
      if (mode === 'quota-failed') {
        expect(card.producer_state).toBe('failed')
        expect(review).toContain('Child validation failed.')
        return
      }
      expect(review).toContain(version)
      if (card.kind === 'result_review' && card.summary.includes('Validated sha256')) { await acceptOriginalReview(turn); finished = true; return }
      if (department) {
        expect(card.kind).toBe('department_ready')
        expect(card.missing_department).toMatchObject(requirement)
        await turn.tool('orchestrator_department_resume', { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
          target_instance_id: 'inspector', summary: 'The current ready Inspector fulfills the original retained responsibility and permissions.' })
      } else await turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
        decision: { kind: 'continue', summary: 'The registered version is present; original validation remains.', instructions: requirement.instructions, target_instance_id: 'inspector' } })
      resumed = true
    })
    if ((quota || malformed) && generation === 2) {
      const ensure = native.native.sessions.ensure
      native.native.sessions.ensure = async input => {
        const session = await ensure(input)
        if (input.role !== 'orchestrator') return session
        const original = cards.at(aborted ? -2 : -1)!.turn, time = Date.now() - 1000
        const events: SessionEvent[] = [
          { type: 'model/selection', seq: SessionSeq(9), time, data: malformed ? { provider: 'controlled', model: 'original-router-and-worker' } : { provider: 'previous', model: 'expired' } },
          { type: 'turn/start', seq: SessionSeq(10), time, data: { turn: 86 } },
          { type: 'user/message', seq: SessionSeq(11), time, surfaceOp: 'append', data: {
            id: messageId(original.requestId), role: 'user', content: [{ type: 'text', text: original.text }],
            source: { kind: 'dsh-superagent', form: 'relay' } } },
          { type: 'turn/end', seq: SessionSeq(12), time, data: { turn: 86,
            reason: { kind: 'error', error: malformed
              ? { code: 'MALFORMED_RESPONSE', message: 'DeepSeek Messages SSE event type mismatch private-canary' }
              : { code: 'QUOTA', message: 'quota reached api_key=private-canary' } } } },
          { type: 'model/selection', seq: SessionSeq(13), time, data: { provider: 'controlled', model: 'original-router-and-worker' } },
        ]
        // An unrelated later turn must neither hide the incident on upgrade nor own its retry.
        if (aborted) {
          const last = cards.at(-1)!.turn
          events.push({ type: 'turn/start', seq: SessionSeq(14), time, data: { turn: 87 } },
            { type: 'user/message', seq: SessionSeq(15), time, surfaceOp: 'append', data: { id: messageId(last.requestId), role: 'user',
              content: [{ type: 'text', text: last.text }], source: { kind: 'dsh-superagent', form: 'relay' } } },
            { type: 'turn/end', seq: SessionSeq(16), time, data: { turn: 87, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
        } else if (malformed) events.push({ type: 'turn/start', seq: SessionSeq(14), time, data: { turn: 87 } },
          { type: 'turn/end', seq: SessionSeq(15), time, data: { turn: 87, reason: { kind: 'completed' } } })
        if (malformed) selectReplacement = () => native.emit({ kind: 'event', sessionId: input.sessionId,
          event: { type: 'model/selection', seq: SessionSeq(20), time: Date.now(), data: { provider: 'controlled', model: 'replacement' } } })
        const restored = { kind: 'restored', sessionId: input.sessionId, status: 'idle', inboxEmpty: malformed || mode === 'quota' || mode === 'quota-failed', events,
          ...(mode === 'quota-passive' || mode === 'quota-claimed' ? { passiveReviewInbox: true as const } : {}) } as const
        native.emit(restored); native.emit(restored)
        if (mode === 'quota-claimed') native.emit({ kind: 'claimed', sessionId: input.sessionId, human: false })
        return session
      }
    }
    errors.push(native.errors)
    const host: ProcessHost = { run: async () => { throw new Error('Daily chat is not used to resume this original task') }, cancel: async () => ({ cancelled: true }),
      taskMaterials: () => ({
        requirements: [{ id: 'request', kind: 'artifact', resource: 'request.txt', expectedDigest, required: true, operation: 'read', description: 'Original test request' }],
        facts: [{ requirementId: 'request', state: 'verified', source: 'host', principal: 'management', resource: 'request.txt',
          digest: digest(), observedAt: new Date().toISOString() }],
      }),
      delegationCatalog: async () => ({ targets: config.delegationTargets!, readyInstanceIds: ready ? ['producer', 'inspector'] : ['producer'] }),
      delegate: async request => {
        if (request.operation === 'submit') submits.push(request.delegationId)
        if (request.operation === 'stop') stops.push(request.delegationId)
        if (suspendQuery && request.targetInstanceId === 'producer' && request.operation === 'query') { suspendQuery = false; entered.resolve(); return parked.promise }
        const node = nodes.get(request.targetInstanceId)!, envelope = { sourceInstanceId: 'management', request }
        return ['query', 'stop'].includes(request.operation) ? node.lifecycleDelegation(envelope) : node.delegation(envelope)
      } }
    const owner = new OriginalProcess(structuredClone(config), host, { native: native.native }, {
      prepare: async () => ({ status: 'complete', text: 'Prepared exact task.' }), cancel: async () => ({ cancelled: true }),
    })
    parents.push(owner); return owner
  }
  async function tick() {
    await parent.pump.tick()
    await parent.delegated.tick()
    await parent.reconcileDepartments()
    // Drive the original business pass as well as the Gateway. Never wait for a wall-clock interval between them.
    await parent.runtime.pump()
  }
  child('producer'); child('inspector'); parent = open(); await parent.ready
  const text = readFileSync(spec, 'utf8')
  expect(parent.gateway.submit({ operation: 'new', request: { quote: text, summary: text } }, {
    conversationId: 'original-conversation', userMessageId: 'original-request', text, at: new Date().toISOString(), source: 'user',
  }).status).toBe('queued')
  await vi.waitFor(async () => { await tick(); expect(errors.flat()).toEqual([]); expect(cards.some(card => card.kind === 'result_review')).toBe(true) }, { timeout: 6000 })
  if (department) {
    ready = true
    await vi.waitFor(async () => { await tick(); expect(errors.flat()).toEqual([]); expect(cards.some(card => card.kind === 'department_ready')).toBe(true) }, { timeout: 4000 })
  }
  if (aborted) {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    try {
      await vi.waitFor(async () => { await tick(); expect(cards.filter(card => card.kind === 'department_ready')).toHaveLength(2) })
    } finally { clock.mockRestore() }
    // Reopen the actual legacy cycle schema. Keep both issued identities and the complete original catalog.
    const name = 'process-department:readiness:' + JSON.parse(cards.at(-1)!.turn.text).wait_id
    const { reviewId, workSignature, ...legacy } = parent.runtime.store.get<Record<string, unknown>>(name)!
    expect(reviewId).toBe(cards.at(-1)!.reviewId)
    expect(workSignature).toBeTruthy()
    parent.runtime.store.set(name, legacy)
  }
  const original = parent.runtime.store.tickets.list()[0]!, assignment = original.assignments[0]!, review = assignment.resultReviews!.at(-1)!, master = parent.runtime.masterId
  if (!quota && !malformed) {
    suspendQuery = true
    void parent.prepareReview(original.id, 'inspector', assignment.id, review.id).catch(() => {})
    await entered.promise
  }
  await parent.close(); parents.splice(parents.indexOf(parent), 1)
  parent = open(); await parent.ready
  expect(parent.runtime.masterId).toBe(master)
  if (malformed) {
    const id = JSON.parse(cards.at(-1)!.turn.text).ready_attempt_id
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 127 * 60_000)
    try {
      await tick(); await tick()
      expect(errors.flat()).toEqual([])
      expect(parent.runtime.engine.router.pending()).toEqual([{
        target: { kind: 'department', id, ticketId: original.id, assignmentId: assignment.id, turn: 86 },
        failure: { turn: 86, code: 'MALFORMED_RESPONSE', at: expect.any(String), model: 'controlled/original-router-and-worker', attempt: 1,
          ...(aborted && { previousRelay: JSON.parse(cards.at(-2)!.turn.text).ready_attempt_id }) },
      }])
      expect(parent.runtime.health.models).toMatchObject({ state: 'error', detail: expect.stringContaining('MALFORMED_RESPONSE') })
      expect(JSON.stringify(parent.runtime.health)).not.toContain('private-canary')
      expect(cards.filter(card => card.boot === 2)).toEqual([])
      expect(workers).toEqual(['producer']); expect(submits).toHaveLength(1)
      expect(parent.runtime.store.tickets.get(original.id)!.assignments[0]!.report).toEqual(assignment.report)
    } finally { clock.mockRestore() }
    selectReplacement!()
  }
  if (mode === 'quota-failed') {
    expect(assignment.report?.state).toBe('failed')
    await tick(); await tick()
    const retries = cards.filter(card => card.boot === 2)
    expect(retries.map(card => [card.reviewId, card.turn.requestId])).toEqual([[review.id, key('router-retry:' + review.id + ':86')]])
    expect(errors.flat()).toEqual([])
    const current = parent.runtime.store.tickets.get(original.id)!
    expect(current.assignments).toHaveLength(1)
    expect(current.assignments[0]?.report).toEqual(assignment.report)
    expect(current.assignments[0]?.resultReviews).toMatchObject([{ id: review.id, modelFailure: { code: 'QUOTA', attempt: 1 } }])
    expect(current.assignments[0]?.resultReviews?.[0]?.decision).toBeUndefined()
    expect(workers).toEqual(['producer']); expect(submits).toHaveLength(1); expect(stops).toHaveLength(0)
    return
  }
  if (mode === 'quota-unverified' || mode === 'quota-claimed') {
    await tick(); await tick()
    expect(errors.flat()).toEqual([])
    expect(parent.runtime.engine.router.pending()).toMatchObject([{ target: { kind: 'review', id: review.id, turn: 86 } }])
    expect(cards.filter(card => card.boot === 2)).toEqual([])
    expect(workers).toEqual(['producer']); expect(submits).toHaveLength(1)
    return
  }
  await vi.waitFor(async () => { await tick(); expect(errors.flat()).toEqual([]); expect(finished).toBe(true) }, { timeout: 7000 })
  const final = parent.runtime.store.tickets.get(original.id)!
  expect(resumed).toBe(true); expect(final.ended?.outcome).toBe('completed'); expect(final.mandate).toEqual(original.mandate)
  expect(final.assignments).toHaveLength(2); expect(final.assignments[1]!.executionTarget).toBe('inspector')
  if (quota) {
    const retries = cards.filter(card => card.boot === 2 && card.reviewId === review.id)
    expect(retries).toHaveLength(1)
    expect(retries[0]!.turn.requestId).toBe(key('router-retry:' + review.id + ':86'))
    expect(final.assignments[0]!.resultReviews).toHaveLength(1)
    expect(final.assignments[0]!.resultReviews![0]!.modelFailure).toMatchObject({ turn: 86, code: 'QUOTA', attempt: 1 })
    expect(JSON.stringify(final)).not.toContain('private-canary')
    expect(parent.runtime.engine.router.pending()).toHaveLength(0)
  } else if (malformed) {
    const originalId = JSON.parse(cards.findLast(card => card.boot === 1 && card.kind === 'department_ready')!.turn.text).ready_attempt_id
    const retry = cards.filter(card => card.boot === 2 && card.kind === 'department_ready')
    expect(retry).toHaveLength(1)
    expect(retry[0]!.turn.requestId).toBe(key('router-retry:' + originalId + ':86'))
    expect(parent.runtime.engine.router.pending()).toEqual([])
  } else expect(cards.filter(card => card.boot === 2 && (mode === 'review' ? card.kind === 'result_review' : card.kind === 'department_ready'))[0]!.reviewId).not.toBe(review.id)
  expect(workers).toEqual(['producer', 'inspector']); expect(submits).toHaveLength(2); expect(new Set(submits).size).toBe(2)
  expect(stops.length).toBeGreaterThan(0); expect(parent.ledger.works('', 0, 20)).toHaveLength(1)
}, 20000)
