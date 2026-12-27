/** Original native main Session reviews partial delegation evidence and completes the same authorized task. */
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { messageId } from '../src/app/delivery.ts'
import { declaredTaskMaterials } from './fixtures/authorized-materials.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { key, latestAssignment, reportReference } from '../src/core/index.ts'
import { retryRelay } from '../src/core/router-recovery.ts'
import { acceptOriginalReview, controlledNative, originalText, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'

const directories: string[] = [], owners: ProcessRuntime[] = [], releases: (() => void)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const release of releases.splice(0)) release()
  for (const owner of owners.splice(0).reverse()) await owner.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
function configuration(id: 'parent' | 'child' | 'peer'): ProcessRuntimeConfig {
  const directory = mkdtempSync(join(tmpdir(), `result-review-${id}-`)); directories.push(directory)
  const workspace = join(directory, 'workspace'); mkdirSync(workspace)
  return { instanceId: id, organizationName: id, brainName: `${id} brain`, stateDir: join(directory, 'state'), workspace,
    model: { provider: 'fixture', model: 'unused-default' }, roleModels: {
      router: { provider: 'fixture', model: `${id}-original-router`, reasoningEffort: 'max' },
      worker: { provider: 'fixture', model: `${id}-original-worker`, reasoningEffort: 'high' },
    }, workerTools: ['read', 'write'], maxWorkers: 1,
    ...(id === 'parent' ? { delegationTargets: [{ instanceId: 'child', organizationName: 'Repair', description: 'Repairs the exact task revision', tools: ['read', 'write'] }] }
      : { allowedParents: ['parent'] }) }
}

function textOnly(input: NativeTurn, turn: number, time: number): SessionEvent[] {
  const seq = turn * 10
  return [
    { type: 'turn/start', seq: SessionSeq(seq), time, data: { turn } },
    { type: 'user/message', seq: SessionSeq(seq + 1), time, surfaceOp: 'append', data: { id: messageId(input.requestId),
      role: 'user', content: [{ type: 'text', text: input.text }], source: { kind: 'dsh-superagent', form: 'relay' } } },
    { type: 'assistant/message', seq: SessionSeq(seq + 2), time, surfaceOp: 'append', data: { turn, step: 10, stream: [],
      message: createAssistantMessage({ content: [{ type: 'text', text: 'I have read the material.' }], source: input.policy.initialModel! }) } },
    { type: 'turn/end', seq: SessionSeq(seq + 3), time, data: { turn, reason: { kind: 'completed' } } },
  ]
}

it('keeps every parallel producer on the initial and retry cards and refuses an unseen-result repeat before cleanup', async () => {
  const first = 'First check, version one'.padEnd(599, '.') + '😀' + 'a'.repeat(50_000) + 'END-OF-FIRST'
  const second = 'Second check detected a rendering defect on version one.'
  const targets = ['child', 'peer'] as const, ids = [...targets, 'parent'] as const
  type Id = typeof ids[number]
  const nodes = {} as Record<Id, ProcessRuntime>, ports = {} as Record<Id, ReturnType<typeof controlledNative>>
  const turns: NativeTurn[] = [], completions: string[] = [], submitted: string[] = [], stops: string[] = []
  const releaseFirst = Promise.withResolvers<void>()
  releases.push(() => releaseFirst.resolve())
  let history = '', pages = 0, reassessed = false
  for (const id of ids) {
    const config = configuration(id)
    if (id === 'parent') config.delegationTargets = targets.map(instanceId => ({
      instanceId, organizationName: 'Team ' + instanceId, description: 'Independent checks', tools: ['read'],
    }))
    const host: ProcessHost = {
      taskMaterials: declaredTaskMaterials, cancel: async () => ({ cancelled: true }),
      delegationCatalog: async () => ({ targets: config.delegationTargets ?? [], readyInstanceIds: id === 'parent' ? [...targets] : [] }),
      inspectDelegation: async () => (config.delegationTargets ?? []).map(({ instanceId, tools }) => ({
        instanceId, tools, lifecycle: 'running', parent_repository: { state: 'unknown' }, dual_checkout: 'unverified', ci_logs: 'unverified',
      })),
      delegate: async request => {
        const target = request.targetInstanceId as Id, envelope = { sourceInstanceId: id, request }
        if (request.operation === 'submit') submitted.push(target)
        if (request.operation === 'stop') stops.push(target)
        const result = await (['query', 'stop'].includes(request.operation)
          ? nodes[target].lifecycleDelegation(envelope) : nodes[target].delegation(envelope))
        if (result.status === 'completed' && !completions.includes(target)) {
          completions.push(target)
          if (target === 'peer') releaseFirst.resolve()
        }
        return result
      },
      run: async request => {
        const call = (name: string, args: unknown) => nodes[id].tool({ sessionKey: request.sessionKey, role: request.role, requestId: request.requestId, name, args })
        if (request.sessionKey.startsWith('delegation:')) {
          if (id === 'peer' && submitted.length === 3) {
            let offset: number | null = 0
            while (offset !== null) {
              const page = await call('delegation_context_read', { section: 'assignment', offset, limit: 32000 }) as { text: string; next_offset: number | null }
              history += page.text
              pages++
              offset = page.next_offset
            }
          }
          await call('delegation_prepare', { summary: 'Check the assigned revision.' })
        } else await call('jarvis_work_submit', { operation: 'new', request: { quote: request.text, summary: request.text } })
        return { status: 'complete', text: 'Accepted.' }
      },
    }
    const port = ports[id] = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (turn.policy.role === 'worker') {
        if (id === 'child') await releaseFirst.promise
        await turn.tool('orchestrator_report', { state: 'ready', summary: id === 'child' ? first : submitted.length === 3 ? 'Fixed on version two.' : second })
      } else if (id !== 'parent') await routeOriginal(turn)
      else if (card.kind === 'candidate') await turn.tool('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id,
        title: 'Independent checks', acknowledgement: 'I will check both results.', worktree_name: 'check-both', target_instance_ids: targets }] })
      else if (card.kind === 'result_review') {
        if (submitted.length < 3) turns.push(turn)
        else {
          expect(card.rework_producer).toMatchObject({ instanceId: 'peer', status: 'completed',
            evidenceRef: card.evidence_ref, read: card.read })
          expect(card.evidence_ref).not.toBe(justification.evidence_ref)
          const before = [...stops]
          for (const decision of [blind, change]) {
            await expect(turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id,
              assignment_id: card.assignment_id, review_id: card.review_id, decision })).rejects.toThrow(/peer already completed/)
          }
          expect(stops).toEqual(before)
          await acceptOriginalReview(turn, 'Checked the corrected version.')
          reassessed = true
        }
      }
    })
    nodes[id] = createProcessRuntime(config, host, { native: port.native })
    owners.push(nodes[id])
  }
  await nodes.parent.chat({ id: 'check-both', text: 'Check both results and reassess any defect on the corrected version.' })
  const noErrors = () => { for (const id of ids) expect(ports[id].errors).toEqual([]) }
  await vi.waitFor(() => { noErrors(); expect(turns).toHaveLength(1) }, { timeout: 7000 })
  await ports.parent.idle()
  expect(completions).toEqual(['peer', 'child'])
  vi.useFakeTimers({ toFake: ['Date'] })
  const now = Date.now()
  for (const event of textOnly(turns[0]!, 146, now)) ports.parent.emit({ kind: 'event', sessionId: turns[0]!.sessionId, event })
  vi.setSystemTime(now + 30_000)
  await vi.waitFor(() => { noErrors(); expect(turns).toHaveLength(2) }, { timeout: 5000 })
  const [initial, retry] = turns.map(turn => JSON.parse(turn.text))
  expect(initial.retry_of_turn).toBeUndefined()
  expect(retry).toMatchObject({ retry_of_turn: 146, review_id: initial.review_id, evidence_ref: initial.evidence_ref })
  expect(retry.parallel_producers).toEqual(initial.parallel_producers)
  for (const card of [initial, retry]) {
    expect(card.producer_state).toBe('completed')
    expect(card.parallel_producers).toHaveLength(2)
    const full = JSON.parse(await originalText(turns[1]!, card.read))
    expect(full.summary).toContain(first)
    expect(full.summary).toContain(second)
    const manifest = JSON.parse(full.summary.slice(full.summary.lastIndexOf('\n\n') + 2))
    for (const [index, target] of targets.entries()) {
      const child = (await nodes[target].state()).tickets[0]!
      expect(card.parallel_producers[index]).toMatchObject({ instanceId: target, organizationName: 'Team ' + target, status: 'completed',
        ticketId: child.id, assignmentId: child.assignments[0]!.id, evidenceRef: manifest.parallel_producers[index].evidence_ref, read: card.read,
        preview: index ? second : first.slice(0, 599), chars: index ? second.length : first.length })
      const [start, end] = card.parallel_producers[index].summary_range_utf16
      if (index) expect(start).toBeGreaterThan(50_000)
      expect(full.summary.slice(start, end)).toBe(index ? second : first)
    }
  }
  const decide = (decision: object) => turns[1]!.tool('orchestrator_result_review',
    { ticket_id: retry.ticket_id, assignment_id: retry.assignment_id, review_id: retry.review_id, decision })
  const blind = { kind: 'continue', target_instance_id: 'peer', summary: 'Second result is missing.', instructions: 'Repeat version one.' }
  await expect(decide(blind)).rejects.toThrow(/already completed/)
  const justification = { instance_id: 'peer', evidence_ref: retry.parallel_producers[1].evidenceRef, reason: 'changed_version',
    detail: 'Version two fixes the rendering defect found on version one.' }
  await expect(decide({ ...blind, rework: [{ ...justification, evidence_ref: retry.parallel_producers[0].evidenceRef }] })).rejects.toThrow(/already completed/)
  expect(stops).toEqual([])
  expect(submitted).toHaveLength(2)
  expect((await nodes.parent.state()).tickets[0]!.assignments).toHaveLength(1)
  const change = { ...blind, summary: 'Reassess version two.', instructions: 'Verify the rendering fix on version two.', rework: [justification] }
  await decide(change)
  await decide(change)
  await expect(decide(blind)).rejects.toThrow(/different decision/)
  await vi.waitFor(() => { noErrors(); expect(reassessed).toBe(true) }, { timeout: 7000 })
  expect(submitted.filter(item => item === 'peer')).toHaveLength(2)
  expect(submitted.filter(item => item === 'child')).toHaveLength(1)
  expect(pages).toBeGreaterThan(1)
  expect(history).toContain(first)
  expect(history).toContain(second)
  const assignments = (await nodes.parent.state()).tickets[0]!.assignments
  expect(assignments).toHaveLength(2)
  expect(assignments[0]!.resultReviews![0]!.decision).toMatchObject({
    rework: [{ instanceId: 'peer', evidenceRef: justification.evidence_ref, reason: justification.reason, detail: justification.detail }],
  })
}, 25000)

it.each(['local', 'child', 'indexed child', 'live omission', 'restart omission', 'restart interruption',
  'busy restart', 'before idle', 'unknown retry', 'exhausted', 'answered blocker'] as const)('reviews a repair, continues %s validation, checks its version and only then delivers completion', async scenario => {
  const indexed = scenario === 'indexed child', target = indexed || scenario === 'child' ? 'child' : 'local'
  const busy = scenario === 'busy restart' || scenario === 'before idle'
  const restart = scenario === 'restart omission' || scenario === 'restart interruption' || busy
  const answered = scenario === 'answered blocker'
  const recovery = answered || scenario === 'live omission' || restart || scenario === 'exhausted' || scenario === 'unknown retry'
  const unsuccessfulTurns = scenario === 'exhausted' ? 3 : scenario === 'unknown retry' ? 2 : 1
  const omitted: NativeTurn[] = []
  let history: SessionEvent[] | undefined
  const repeated = indexed ? 'review-sample'.repeat(90) : ''
  const reads: string[] = []
  const configs = { parent: configuration('parent'), child: configuration('child') }
  const nodes = {} as Record<'parent' | 'child', ProcessRuntime>, natives = {} as Record<'parent' | 'child', ReturnType<typeof controlledNative>>
  const firstGate = Promise.withResolvers<void>(), finalGate = Promise.withResolvers<void>()
  releases.push(() => firstGate.resolve(), () => finalGate.resolve())
  const reviews: { turn: NativeTurn; saved: { summary: string; evidenceRef: string } }[] = [], workers: { instance: string; turn: NativeTurn }[] = []
  const transports: { delegationId: string; parentAssignmentId: string; operation: string }[] = []
  let repairedFile = '', revision = '', validatedRevision = '', continued = false, delivered = false
  const source = 'Repair the marker and validate the delivered version. Both repair and validation evidence are required.'
  function open(id: 'parent' | 'child') {
    const host: ProcessHost = {
      taskMaterials: declaredTaskMaterials,
      historyIndex: indexed ? async query => nodes.parent.delegationHistoryIndex({ target: id, query }) : undefined,
      run: async request => {
        const call = (name: string, args: unknown) => nodes[id].tool({ sessionKey: request.sessionKey, role: request.role, requestId: request.requestId, name, args })
        if (indexed && request.sessionKey.startsWith('delegation:') && repairedFile) {
          const { assignment } = JSON.parse(request.text)
          const { tool, chars, ...args } = assignment.preferred
          const projected = await call(tool, args) as { text: string; next_offset: number | null }
          expect(projected.next_offset).toBeNull()
          expect(await call(tool, args)).toEqual(projected)
          expect(projected.text.split(repeated)).toHaveLength(2)
          expect(projected.text).toContain('previous_results[0].summary')
          const raw = await call(tool, { section: 'assignment', limit: 32000 }) as { text: string }
          expect(raw.text.split(repeated)).toHaveLength(3)
          reads.push('preparation')
        }
        if (request.sessionKey.startsWith('delegation:')) await call('delegation_prepare', { summary: 'Execute the exact remaining scope and return versioned evidence.' })
        else if (answered && request.text === 'Use repair.txt') {
          const search = await call('jarvis_work_query', { operation: 'search' }) as { items: { targetToken: string; question: { id: string } }[] }
          const work = search.items[0]!
          await call('jarvis_work_submit', { operation: 'answer', targetToken: work.targetToken, questionToken: work.question.id,
            request: { quote: request.text, summary: request.text } })
        } else if (request.role === 'jarvis') await call('jarvis_work_submit', { operation: 'new', request: { quote: request.text, summary: request.text } })
        else throw new Error('All task work must pass through the original native Runtime')
        return { status: 'complete', text: 'Work accepted.' }
      },
      cancel: async () => ({ cancelled: true }),
      readArtifact: async input => {
        nodes[id].authorizeArtifact(input)
        return nodes[input.artifact.instanceId as 'parent' | 'child'].readArtifact({ artifact: input.artifact, offset: input.offset, limit: input.limit })
      },
      delegationCatalog: async () => ({ targets: configs[id].delegationTargets ?? [],
        readyInstanceIds: id === 'parent' && (await nodes.child.delegationReadiness()).ready ? ['child'] : [] }),
      delegate: async request => {
        transports.push({ delegationId: request.delegationId, parentAssignmentId: request.parentAssignmentId, operation: request.operation })
        const envelope = { sourceInstanceId: id, request }
        return ['query', 'stop'].includes(request.operation) ? nodes.child.lifecycleDelegation(envelope) : nodes.child.delegation(envelope)
      },
    }
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (turn.policy.role === 'orchestrator') {
        if (indexed && id === 'child' && card.kind === 'candidate' && repairedFile) {
          const source = await turn.tool('orchestrator_read', { resource: 'trigger/' + card.trigger_id }) as any
          const preferred = source.delegation.assignment.preferred
          expect(preferred).toBeUndefined()
          expect((await originalText(turn, source.delegation.assignment.read)).split(repeated)).toHaveLength(3)
          reads.push('router-full')
        }
        if (card.kind === 'candidate') { await routeOriginal(turn, 'Repair and validate marker', id === 'parent' ? 'child' : undefined); return }
        if (card.kind !== 'result_review' || id !== 'parent') return
        expect(card.reply_channel).toBe(true)
        expect(card.instruction).toContain('remaining_work')
        expect(turn.policy.tools.some(tool => tool.name === 'orchestrator_reply')).toBe(true)
        expect(card.dossier).toEqual({ resource: card.read })
        const page = await turn.tool('orchestrator_read', card.dossier)
        expect(JSON.stringify(page).length).toBeLessThanOrEqual(3900)
        expect(page).toMatchObject({ dossier: { ticket_id: card.ticket_id, assignment_id: card.assignment_id,
          review_id: card.review_id, evidence_ref: card.evidence_ref, goal: { original_request: card.original_request },
          assignments_total: reviews.length + 1, delta: reviews.length ? expect.objectContaining({
            previous_review_id: JSON.parse(reviews.at(-1)!.turn.text).review_id,
          }) : null } })
        const saved = JSON.parse(await originalText(turn, card.read))
        expect(await originalText(turn, card.original_request)).toContain(source)
        expect(card.scope).toBe('Repair and validate marker')
        if (recovery && !reviews.length) {
          if (omitted.length) {
            const original = JSON.parse(omitted[0]!.text)
            expect(card).toMatchObject({ review_id: original.review_id, assignment_id: original.assignment_id,
              ticket_id: original.ticket_id, evidence_ref: original.evidence_ref, retry_of_turn: 145 + omitted.length })
            expect(turn.requestId).toBe(key(retryRelay(original.review_id, card.retry_of_turn)))
            expect(card.instruction).toContain(original.instruction)
            expect(card.instruction).toMatch(/must call orchestrator_result_review/i)
            expect(card.instruction).toContain('orchestrator_report')
            expect(card.instruction).toMatch(/notes.*unconsumed.*accept is forbidden.*decision.kind=continue/)
          }
          if (omitted.length < unsuccessfulTurns) {
            omitted.push(turn)
            return
          }
        }
        reviews.push({ turn, saved })
        if (reviews.length === 1) {
          await expect(turn.tool('orchestrator_reply', { ticket_id: card.ticket_id, purpose: 'result', text: 'Done prematurely.' })).rejects.toThrow('not ready')
          await firstGate.promise
          await expect(turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
            decision: { kind: 'continue', summary: 'Repair exists, validation is absent.', instructions: `Verify exactly sha256 ${revision}; preserve repair.txt and record the tested revision.`,
              target_instance_id: 'not-authorized' } })).rejects.toThrow('not ready')
          const decision = { kind: 'continue', summary: 'The repair is present; the original validation condition remains.',
            instructions: `Validate repair.txt at sha256 ${revision}. Record the tested SHA and observed result. Keep the original repair evidence.`,
            ...(target === 'child' ? { target_instance_id: 'child' } : {}) }
          const args = { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id, decision }
          expect(await turn.tool('orchestrator_result_review', args)).toMatchObject({ reply_channel: true, ticket: { reply_channel: true } })
          await turn.tool('orchestrator_result_review', args)
          continued = true
        } else {
          expect(validatedRevision).toBe(revision)
          expect(saved.summary).toContain(revision)
          await finalGate.promise
          await acceptOriginalReview(turn, `Repaired and validated the original marker at sha256 ${revision}. Both original conditions are evidenced.`)
          await turn.tool('orchestrator_reply', { ticket_id: card.ticket_id, purpose: 'result', text: `Repaired and validated the original marker at sha256 ${revision}.` })
          delivered = true
        }
        return
      }
      if (!card.ticket_id && !card.trigger_id) return
      workers.push({ instance: id, turn })
      await expect(turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: 'invented', review_id: 'invented',
        decision: { kind: 'accept', summary: 'Worker cannot accept its own result.' } })).rejects.toThrow()
      await expect(turn.authorize('grep')).rejects.toThrow()
      if (answered && workers.length === 1) {
        await turn.tool('orchestrator_report', { state: 'blocked', summary: 'Need the file name', human_action: 'Which file?' })
        return
      }
      if (!repairedFile) {
        repairedFile = join(turn.policy.cwd, 'repair.txt'); writeFileSync(repairedFile, 'repaired-marker-v1\n')
        revision = digest(repairedFile)
        await turn.tool('orchestrator_report', { state: 'ready', summary: `Repair is present at sha256 ${revision}. Validation is not yet performed.${repeated}`,
          artifacts: [{ path: 'repair.txt', title: 'Repaired version' }] })
      } else {
        if (id === 'parent') expect(JSON.stringify(card.remaining_work)).toContain(revision)
        else {
          const ticket = await turn.tool('orchestrator_read', { resource: `ticket/${card.ticket_id}` }) as { trigger_id: string }
          expect(await originalText(turn, `delegation/${ticket.trigger_id}/assignment`)).toContain(revision)
          if (indexed) {
            const source = await turn.tool('orchestrator_read', { resource: 'trigger/' + ticket.trigger_id }) as any
            const preferred = source.delegation.assignment.preferred
            const view = await turn.tool('orchestrator_read', { resource: preferred.read, limit: preferred.limit }) as any
            expect(view.text.split(repeated)).toHaveLength(2)
            expect(JSON.stringify(view).length).toBeLessThan(8192)
            reads.push('worker')
          }
        }
        const handoff = card.execution.handoff as { path: string; version: { sha256: string } }[]
        expect(handoff).toHaveLength(1)
        const received = join(turn.policy.cwd, handoff[0]!.path)
        expect(received).not.toBe(repairedFile)
        validatedRevision = digest(received)
        expect(validatedRevision).toBe(handoff[0]!.version.sha256)
        expect(readFileSync(received, 'utf8')).toBe('repaired-marker-v1\n')
        writeFileSync(join(turn.policy.cwd, 'validation.txt'), `tested_sha256=${validatedRevision}\nobserved=repaired-marker-v1\npassed=true\n`)
        const reported = await turn.tool('orchestrator_report', { state: 'ready', summary: `Validation passed for sha256 ${validatedRevision}; observed the repaired marker.`,
          artifacts: [{ path: 'validation.txt', title: 'Versioned validation evidence' }] })
        if (id === 'parent') expect(reported).not.toHaveProperty('terminal_completion')
      }
    })
    if (id === 'parent' && history) {
      const ensure = native.native.sessions.ensure
      native.native.sessions.ensure = async input => {
        const session = await ensure(input)
        if (input.role === 'orchestrator') {
          expect(session.id).toBe(omitted[0]!.sessionId)
          if (busy) session.status = 'running'
          const restored = { kind: 'restored', sessionId: session.id, status: session.status, inboxEmpty: true, events: history! } as const
          native.emit(restored)
          native.emit(restored)
        }
        return session
      }
    }
    natives[id] = native
    nodes[id] = createProcessRuntime(configs[id], host, { native: native.native }); owners.push(nodes[id])
  }
  open('child'); open('parent')
  async function artifacts() {
    const state = await nodes.parent.state()
    if (!('items' in state.works) || !state.works.items?.[0]) throw new Error('No original work link')
    const result = await nodes.parent.gatewayRequest({ operation: 'query', input: { operation: 'get', workRef: state.works.items[0].workRef } })
    return (result as { artifacts: { title: string }[] }).artifacts
  }
  await nodes.parent.chat({ id: 'repair-and-validate', text: source })
  if (answered) {
    const work = await vi.waitFor(async () => {
      const { works } = await nodes.parent.state()
      const match = 'items' in works && works.items?.find(item => 'targetToken' in item && 'question' in item)
      if (!match) throw new Error('Waiting for the child question')
      return match as { workRef: string; question: { id: string } }
    }, { timeout: 6000 })
    await nodes.parent.chat({ id: 'answer-file', selectedWorkRef: work.workRef, selectedQuestionId: work.question.id, text: 'Use repair.txt' })
  }
  if (recovery) {
    await vi.waitFor(() => expect(omitted).toHaveLength(1), { timeout: 6000 })
    await natives.parent.idle()
    const ticket = (await nodes.parent.state()).tickets[0]!, assignment = latestAssignment(ticket)!, review = assignment.resultReviews!.at(-1)!
    expect(assignment.report).toMatchObject({ state: answered ? 'blocked' : 'waiting', summary: review.summary })
    if (answered) {
      expect(ticket.undelivered).toEqual([])
      expect(!ticket.attention || !!ticket.attention.answeredBy).toBe(true)
      expect(transports.some(item => item.operation === 'answer')).toBe(true)
    }
    expect(review.modelFailure).toBeUndefined()
    const sessionId = omitted[0]!.sessionId
    const emit = (event: SessionEvent) => natives.parent.emit({ kind: 'event', sessionId, event })
    vi.useFakeTimers({ toFake: ['Date'] })
    for (let i = 0; i < unsuccessfulTurns; ++i) {
      await vi.waitFor(() => { expect(natives.parent.errors).toEqual([]); expect(omitted).toHaveLength(i + 1) }, { timeout: 4000 })
      await natives.parent.idle()
      const time = Date.now(), events = textOnly(omitted[i]!, 146 + i, time)
      const unknown = scenario === 'unknown retry' && i === 1
      if (restart) {
        natives.parent.sessions.get(sessionId)!.status = 'running'
        natives.parent.emit({ kind: 'restored', sessionId, status: 'running', inboxEmpty: true, events })
        expect(latestAssignment((await nodes.parent.state()).tickets[0]!)!.resultReviews![0]!.modelFailure).toBeUndefined()
        await nodes.parent.close({ suspendInFlight: true })
        owners.splice(owners.indexOf(nodes.parent), 1)
        history = events
        if (scenario === 'busy restart') history.push({ type: 'turn/start', seq: SessionSeq(1470), time, data: { turn: 147 } })
        if (scenario === 'restart interruption') history = [...events.slice(0, -1),
          { type: 'turn/end', seq: SessionSeq(1463), time, data: { turn: 146, reason: { kind: 'interrupted' } } },
          { type: 'turn/start', seq: SessionSeq(1470), time, data: { turn: 147 } },
          { type: 'turn/end', seq: SessionSeq(1471), time, data: { turn: 147, reason: { kind: 'completed' } } }]
        if (busy) {
          vi.useRealTimers()
          vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
        }
        vi.setSystemTime(time + 60_000)
        open('parent')
        await nodes.parent.ready
        if (busy) {
          // A business pass with the master still running must preserve turn 146 without sending anything.
          await vi.advanceTimersByTimeAsync(2100)
          const pending = latestAssignment((await nodes.parent.state()).tickets[0]!)!.resultReviews![0]!.modelFailure
          if (scenario === 'before idle') expect(pending).toBeUndefined()
          else {
            expect(pending).toMatchObject({ turn: 146, attempt: 1 })
            expect(pending!.retrySentAt).toBeUndefined()
            emit({ type: 'turn/end', seq: SessionSeq(1471), time: Date.now(), data: { turn: 147, reason: { kind: 'completed' } } })
          }
          expect(natives.parent.deliveries).toHaveLength(0)
          natives.parent.sessions.get(sessionId)!.status = 'idle'
          natives.parent.emit({ kind: 'status', sessionId, status: 'idle', cancelled: false })
          await vi.advanceTimersByTimeAsync(2100)
        }
      } else if (unknown) {
        const prior = latestAssignment((await nodes.parent.state()).tickets[0]!)!.resultReviews![0]!.modelFailure
        expect(prior).toMatchObject({ turn: 146, retrySentAt: expect.any(String) })
        events.slice(0, 2).forEach(emit)
        const terminal: SessionEvent<'turn/end'> = { type: 'turn/end', seq: SessionSeq(1472), time,
          data: { turn: 147, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'private-error' } } } }
        emit(terminal); emit(terminal)
      } else events.forEach(emit)
      const state = await nodes.parent.state(), current = latestAssignment(state.tickets[0]!)!
      expect(current.report).toEqual(assignment.report)
      expect(current.resultReviews).toHaveLength(1)
      expect(current.resultReviews![0]!.decision).toBeUndefined()
      const failure = current.resultReviews![0]!.modelFailure
      expect(failure).toMatchObject({ turn: 146 + i, attempt: i + 1, code: unknown ? 'PROVIDER' : 'INTERRUPTED', reportRef: reportReference(assignment) })
      if (unknown) {
        expect(failure!.retrySentAt).toBeUndefined()
        expect(JSON.stringify([state.health, failure])).not.toContain('private-error')
      }
      if (i < 2) {
        const due = time + (i === 0 ? 30_000 : 120_000)
        expect(failure!.retryAt).toBe(new Date(due).toISOString())
        if (!restart) vi.setSystemTime(due)
      } else {
        expect(failure!.retryAt).toBeUndefined()
        expect(failure!.retrySentAt).toBeUndefined()
        expect(state.health.models).toMatchObject({ state: 'error', detail: expect.stringMatching(/复核.*重试.*耗尽.*切换/) })
        expect(state.health.models!.detail).toContain(ticket.id)
        expect(state.tickets[0]!.ended).toBeUndefined()
        expect(state.tickets[0]!.attention).toBeUndefined()
        expect(state.tickets[0]!.delivery).toBeUndefined()
        emit({ type: 'model/selection', seq: SessionSeq(1490), time: Date.now(), data: { provider: 'fixture', model: 'replacement' } })
      }
    }
    expect(workers).toHaveLength(answered ? 2 : 1)
    expect(transports.filter(item => item.operation === 'submit')).toHaveLength(1)
  }
  await vi.waitFor(() => expect(reviews).toHaveLength(1), { timeout: 6000 })
  let state = await nodes.parent.state(), original = state.tickets[0]!
  expect(original.ended).toBeUndefined()
  expect(original.assignments).toHaveLength(1)
  expect(original.assignments[0]?.resultReviews?.[0]?.decision).toBeUndefined()
  expect(await artifacts()).toHaveLength(1)
  expect((await nodes.parent.feedback()).items.some(event => event.kind === 'result')).toBe(false)
  firstGate.resolve()
  await vi.waitFor(() => { expect(natives.parent.errors).toEqual([]); expect(natives.child.errors).toEqual([])
    expect(continued).toBe(true); expect(reviews).toHaveLength(2) }, { timeout: 6000 })
  state = await nodes.parent.state()
  expect(state.tickets[0]!.id).toBe(original.id)
  expect(state.tickets[0]!.decisionId).toBe(original.decisionId)
  expect(state.tickets[0]!.mandate).toEqual(original.mandate)
  expect(state.tickets[0]!.assignments).toHaveLength(2)
  expect(state.tickets[0]!.ended).toBeUndefined()
  expect(latestAssignment(state.tickets[0]!)?.executionTarget).toBe(target)
  expect((await artifacts()).map(item => item.title)).toEqual(expect.arrayContaining(['Repaired version', 'Versioned validation evidence']))
  const reviewTurn = reviews[1]!.turn
  expect(reviewTurn.policy.initialModel).toEqual(configs.parent.roleModels!.router)
  expect(workers.at(-1)!.turn.policy.initialModel).toEqual(configs[target === 'local' ? 'parent' : 'child'].roleModels!.worker)
  expect(reviewTurn.policy.prompt).toContain('[dsh-superagent prompt revision')
  expect(reviewTurn.policy.complete).toBe(true)
  finalGate.resolve()
  await vi.waitFor(async () => expect((await nodes.parent.state()).tickets[0]?.ended?.outcome).toBe('completed'), { timeout: 6000 })
  await vi.waitFor(() => expect(delivered).toBe(true))
  if (scenario === 'exhausted') {
    await vi.waitFor(async () => expect((await nodes.parent.state()).health.models?.state).toBe('ready'), { timeout: 4000 })
    expect((await nodes.parent.state()).health.models?.detail).not.toContain('复核受阻')
  }
  expect((await nodes.parent.feedback()).items.some(event => event.kind === 'result' && event.text.includes(revision))).toBe(true)
  expect(natives.parent.errors).toEqual([]); expect(natives.child.errors).toEqual([])
  const submitted = transports.filter(item => item.operation === 'submit')
  expect(submitted).toHaveLength(target === 'local' ? 1 : 2)
  expect(new Set(submitted.map(item => item.delegationId)).size).toBe(submitted.length)
  if (indexed) expect(reads).toEqual(expect.arrayContaining(['preparation', 'router-full', 'worker']))
  expect(workers).toHaveLength(answered ? 3 : 2)
  expect((await nodes.parent.conversation()).turns).toHaveLength(answered ? 2 : 1)
}, 15000)
