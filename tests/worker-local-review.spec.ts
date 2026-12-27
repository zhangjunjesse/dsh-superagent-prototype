/** A prior successful observation must never erase a later failed, blocked or abandoned local review.
 * Real original Core, Runtime, tool dispatch, SQLite and Gateway. Controlled model and application observer. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'
import type { GatewayEvent } from '../src/jarvis-gateway/contracts.ts'
import type { BusinessProducer, BusinessQuery } from '../src/process-runtime/business-verification.ts'
import { acceptOriginalReview, controlledNative, routeOriginal } from './fixtures/native-ports.ts'
import { browserObservations, browserPlan } from './fixtures/business-observations.ts'

const requirements = { matterId: 'm-123', requirementsRevision: 'a'.repeat(64), targetMilestone: '提交待审 PR',
  scope: 'Inspect a visible entry', acceptanceCriteria: 'visible entry', requiredChecks: ['visible entry'],
  plan: browserPlan('a'.repeat(64), 'root') }

function observation(query: BusinessQuery, producer: BusinessProducer) {
  const receipt = browserObservations(query, producer, requirements.plan.checks)
  receipt.jobs[0]!.operations[0]!.evidence = 'trace/' + producer.assignmentId
  return receipt
}

it.each(['failed', 'blocked', 'dropped'])('rejects a local %s report despite prior good evidence and allows further work', async state => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-local-'))
  const workspace = join(dir, 'work')
  mkdirSync(workspace)
  const workers: BusinessProducer[] = []
  const resume = Promise.withResolvers<void>()
  let observations = 0
  let reviews = 0, rejected = false, accepted = false
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    const card = JSON.parse(turn.text)
    if (turn.policy.role !== 'orchestrator') {
      if (!card.ticket_id) return
      workers.push({ instanceId: 'root', assignmentId: turn.policy.assignmentId!, ticketId: card.ticket_id })
      // Use neutral wording so the owner must inspect the original state, including dropped mapped to waiting.
      await turn.tool('orchestrator_report', { state: workers.length === 2 ? state : 'ready', summary: 'Report for the assigned inspection.' })
      return
    }
    if (card.kind === 'candidate') { await routeOriginal(turn, 'Inspect visible entry'); return }
    if (card.kind !== 'result_review') return
    const round = ++reviews
    if (round === 2) {
      await expect(acceptOriginalReview(turn, 'Use the earlier outcome.')).rejects.toThrow(/当前报告/)
      rejected = true
      await resume.promise
    }
    if (round <= 2) {
      await turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
        decision: { kind: 'continue', summary: 'The current inspection remains outstanding.', instructions: 'Perform the remaining page check.' } })
    } else {
      await expect(acceptOriginalReview(turn, 'Trust the failed inspection.')).rejects.toThrow(/实测/)
      await acceptOriginalReview(turn, 'Verified against the new inspection.')
      accepted = true
    }
  })
  const root = createProcessRuntime({ instanceId: 'root', organizationName: 'root', brainName: 'root', stateDir: join(dir, 'state'),
    workspace, model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read'], maxWorkers: 1 }, {
    async authorizePull() { throw new Error('No transfer expected') }, async cancel() {}, async run() { throw new Error('No chat expected') },
    async businessEvidence(query) { return observation(query, workers.length < 3 ? workers[0]! : ++observations === 1 ? workers[1]! : workers[2]!) },
  }, { native: native.native })
  try {
    const text = 'Verify the visible entry.'
    await root.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'one', userMessageId: 'turn', source: 'user', text, at: new Date().toISOString(), userContext: { requirements } } })
    const results = async () => {
      const { items } = await root.gatewayRequest({ operation: 'events', conversationId: 'one' }) as { items: GatewayEvent[] }
      expect(items.filter(e => e.kind === 'failure')).toEqual([])
      return items.filter(e => e.kind === 'result')
    }
    const healthy = () => expect(native.errors.map(e => e instanceof Error ? e.stack : String(e))).toEqual([])
    await vi.waitFor(() => { healthy(); expect(rejected).toBe(true) }, { timeout: 8000 })
    expect(workers).toHaveLength(2)
    expect(await results()).toEqual([])
    resume.resolve()
    await vi.waitFor(async () => { healthy(); expect(accepted).toBe(true); expect(await results()).toHaveLength(1) }, { timeout: 8000 })
    expect(reviews).toBe(3)
    expect(new Set(workers.map(item => item.ticketId)).size).toBe(1)
    expect(new Set(workers.map(item => item.assignmentId)).size).toBe(3)
    const [report] = await results()
    expect(report!.verification).toMatchObject({ outcome: 'passed', reportRef: report!.reportRef,
      checks: [{ producer: 'root', evidence: 'trace/' + workers[2]!.assignmentId }] })
  } finally {
    resume.resolve()
    await root.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 25000)

it('rejects stale local evidence before stopping the worker that received a new note', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-note-'))
  const workspace = join(dir, 'work')
  mkdirSync(workspace)
  const note = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  let verified = false
  const native = controlledNative(async turn => {
    if (turn.text.startsWith('Note from the orchestrator')) { note.resolve(); await finish.promise; return }
    if (!turn.text.startsWith('{')) return
    const card = JSON.parse(turn.text)
    if (turn.policy.role !== 'orchestrator') {
      if (card.ticket_id) await turn.tool('orchestrator_report', { state: 'ready', summary: 'Initial inspection' })
      return
    }
    if (card.kind === 'candidate') return void await routeOriginal(turn, 'Inspect visible entry')
    if (card.kind !== 'result_review') return
    await turn.tool('orchestrator_ticket_note', { ticket_id: card.ticket_id, text: 'Inspect the other page too.' })
    await note.promise
    await expect(turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: card.assignment_id,
      review_id: card.review_id, decision: { kind: 'continue', summary: 'Earlier inspection', instructions: 'Retry' } })).rejects.toThrow(/stale/)
    expect(cancel).not.toHaveBeenCalled()
    expect(await turn.tool('orchestrator_ticket_request_status', { ticket_id: card.ticket_id })).toMatchObject({
      reason: 'Asked the worker for a status report',
    })
    verified = true
  })
  const cancel = vi.spyOn(native.native.executor, 'cancel')
  const root = createProcessRuntime({ instanceId: 'root', organizationName: 'root', brainName: 'root', stateDir: join(dir, 'state'),
    workspace, model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read'], maxWorkers: 1 }, {
    async authorizePull() { throw new Error('No transfer expected') }, async cancel() {}, async run() { throw new Error('No chat expected') },
    async businessEvidence() { throw new Error('Stale review must not request acceptance') },
  }, { native: native.native })
  try {
    const text = 'Verify the visible entry.'
    await root.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'one', userMessageId: 'turn', source: 'user', text, at: new Date().toISOString(), userContext: { requirements } } })
    await vi.waitFor(() => { expect(native.errors).toEqual([]); expect(verified).toBe(true) }, { timeout: 8000 })
  } finally {
    note.resolve()
    finish.resolve()
    await root.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 15000)
