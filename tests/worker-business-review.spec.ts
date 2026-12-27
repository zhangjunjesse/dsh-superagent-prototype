/** Isolated three-level pull regression. Real Runtime, Store, Gateway, review and lifecycle.
 * Only the native model turns, IPC boundary and application observations are controlled. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import type { GatewayEvent } from '../src/jarvis-gateway/contracts.ts'
import type { BusinessProducer, BusinessQuery } from '../src/process-runtime/business-verification.ts'
import { acceptOriginalReview, controlledNative, routeOriginal } from './fixtures/native-ports.ts'
import { browserObservations, browserPlan } from './fixtures/business-observations.ts'

const requirements = { matterId: 'm-123', requirementsRevision: 'a'.repeat(64), targetMilestone: '提交待审 PR',
  scope: 'Inspect a visible entry', acceptanceCriteria: 'visible entry', requiredChecks: ['visible entry'],
  plan: browserPlan('a'.repeat(64), 'test') }

function observations(query: BusinessQuery, producer: BusinessProducer) {
  const receipt = browserObservations(query, producer, requirements.plan.checks)
  receipt.jobs[0]!.operations[0]!.evidence = 'trace/visible-entry'
  return receipt
}

it.each(['proxy identity', 'cleanup and recovery'])('verifies the actual Worker before submission — %s', async scenario => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-review-'))
  const nodes = new Map<string, ProcessRuntime>()
  const models: ReturnType<typeof controlledNative>[] = []
  const answers: BusinessQuery[] = []
  const stopped: string[] = []
  const boundary = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<void>()
  const children: Record<string,string> = { root: 'management', management: 'test' }
  let proxy: BusinessProducer, leaf: BusinessProducer, accepted = false, ticketId = ''
  const checkErrors = () => expect(models.flatMap(m => m.errors.map(e => e instanceof Error ? e.stack : String(e)))).toEqual([])
  function open(id: string) {
    const next = children[id], workspace = join(dir, id, 'work')
    mkdirSync(workspace, { recursive: true })
    const config: ProcessRuntimeConfig = { instanceId: id, organizationName: id, brainName: id, stateDir: join(dir, id, 'state'),
      workspace, model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read'], maxWorkers: 1,
      ...(id === 'root' ? {} : { allowedParents: [id === 'test' ? 'management' : 'root'] }),
      ...(next ? { delegationTargets: [{ instanceId: next, organizationName: next, description: 'Inspect assigned version', tools: ['read'] }] } : {}) }
    const host: ProcessHost = {
      async run(request) {
        await nodes.get(id)!.tool({ ...request, name: 'delegation_prepare', args: { summary: 'Perform the requested inspection.' } })
        return { status: 'complete', text: 'OK' }
      },
      async cancel() {},
      async delegationCatalog() { return { targets: config.delegationTargets ?? [], readyInstanceIds: next ? [next] : [] } },
      async delegate(request) {
        const child = nodes.get(request.targetInstanceId)!, envelope = { sourceInstanceId: id, request }
        if (request.operation !== 'query' && request.operation !== 'stop') return child.delegation(envelope)
        if (scenario === 'cleanup and recovery' && request.operation === 'stop' && id === 'root') {
          pending.resolve()
          await boundary.promise
        }
        const response = await child.lifecycleDelegation(envelope)
        if (request.operation === 'stop' && response.executionStopped) stopped.push(request.targetInstanceId)
        return response
      },
      async authorizePull() { throw new Error('No material transfer expected') },
      async businessEvidence(query) {
        expect(id).toBe('root')
        answers.push(query)
        return observations(query, scenario === 'proxy identity' && answers.length === 1 ? proxy : leaf)
      },
    }
    const model = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (turn.policy.role === 'orchestrator') {
        if (card.kind === 'candidate') { await routeOriginal(turn, 'Inspect visible entry', next); return }
        if (card.kind !== 'result_review') return
        if (id === 'management') proxy = { instanceId: id, assignmentId: card.assignment_id, ticketId: card.ticket_id }
        if (id === 'root') {
          ticketId = card.ticket_id
          if (scenario === 'proxy identity') await expect(acceptOriginalReview(turn)).rejects.toThrow(/实测/)
        }
        await acceptOriginalReview(turn, 'All checks reconciled.')
        if (id === 'root') accepted = true
        return
      }
      if (!card.ticket_id) return
      expect(id).toBe('test')
      leaf = { instanceId: id, assignmentId: turn.policy.assignmentId!, ticketId: card.ticket_id }
      await turn.tool('orchestrator_report', { state: 'ready', summary: 'User entry inspected.' })
    })
    models.push(model)
    nodes.set(id, createProcessRuntime(config, host, { native: model.native }))
    return nodes.get(id)!
  }
  try {
    open('test')
    open('management')
    const root = open('root')
    const text = 'Verify the visible entry.'
    await root.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'one', userMessageId: 'turn', source: 'user', text, at: new Date().toISOString(), userContext: { requirements } } })
    const results = async () => ((await root.gatewayRequest({ operation: 'events', conversationId: 'one' })) as {items: GatewayEvent[]})
      .items.filter(e => e.kind === 'result')
    if (scenario === 'cleanup and recovery') {
      let awaitingStop = false
      void pending.promise.then(() => { awaitingStop = true })
      await vi.waitFor(() => { checkErrors(); expect(awaitingStop || accepted).toBe(true) }, { timeout: 8000 })
      expect(awaitingStop).toBe(true)
      expect(accepted).toBe(false)
      expect(answers).toEqual([])
      expect(await results()).toEqual([])
      boundary.resolve()
    }
    await vi.waitFor(async () => { checkErrors(); expect(accepted).toBe(true); expect(await results()).toHaveLength(1) }, { timeout: 8000 })
    expect(answers).toHaveLength(scenario === 'proxy identity' ? 2 : 1)
    for (const query of answers) expect(query.producers).toEqual([leaf!])
    expect(stopped).toEqual(['test', 'management'])
    const [report] = await results()
    expect(report!.verification).toMatchObject({ outcome: 'passed', reportRef: report!.reportRef, checks: [{producer: 'test'}] })
    // Cached Gateway events alone would hide a lost binding. Reproject the persisted record with the restarted owner.
    const project = (owner: ProcessRuntime) => owner['original']['business'].project(ticketId, report!.workRef, report!.reportRef)
    const proof = { materialMode: 'pull', verification: report!.verification,
      officialReport: { workRef: report!.workRef, reportRef: report!.reportRef, summary: report!.text } }
    expect(project(root)).toEqual(proof)
    await root.close()
    const reopened = open('root')
    await reopened.ready
    expect(project(reopened)).toEqual(proof)
    expect(stopped).toEqual(['test', 'management'])
    checkErrors()
  } finally {
    boundary.resolve()
    for (const node of [...nodes.values()].reverse()) await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 25000)
