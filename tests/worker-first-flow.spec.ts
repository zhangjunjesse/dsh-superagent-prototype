/** Exercise the real Store, original Sessions, engine, tool authorization and delegation protocol with controlled model turns. */
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import type { DelegationRequest } from '../src/process-runtime/delegation-contract.ts'
import { acceptOriginalReview, controlledNative, originalText, routeOriginal } from './fixtures/native-ports.ts'

const close: Array<() => Promise<void>> = []
afterEach(async () => { for (const stop of close.splice(0)) await stop() })

it.each([[2, 'source'], [8, 'source'], [2, 'delegate']] as const)('starts %i independent departments without files, then answers only the requester in the same assignment (%s)', async (count, action) => {
  const root = mkdtempSync(join(tmpdir(), 'worker-first-'))
  const nodes = new Map<string, ProcessRuntime>(), models = new Map<string, ReturnType<typeof controlledNative>>()
  const reviewers = Array.from({ length: count }, (_, i) => i ? 'review-' + i : 'test')
  const targets = ['producer', ...reviewers]
  const transport: DelegationRequest[] = [], starts = new Map<string, number>()
  const hold = Promise.withResolvers<void>()
  close.push(async () => {
    hold.resolve()
    for (const node of [...nodes.values()].reverse()) await node.close()
    rmSync(root, { recursive: true, force: true })
  })
  let requested = '', answer = '', helpCount = 0, checked = 0, reviewed = false, completed = false, transfers = 0
  const provider = vi.fn(() => { throw new Error('No task material service') })
  for (const id of [...targets, 'management']) {
    const manager = id === 'management'
    const workspace = join(root, id, 'work')
    mkdirSync(workspace, { recursive: true })
    const config: ProcessRuntimeConfig = { instanceId: id, organizationName: id, brainName: id, stateDir: join(root, id, 'state'), workspace,
      model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read', 'write'], maxWorkers: 1,
      ...(manager ? { delegationTargets: targets.map(instanceId => ({ instanceId, organizationName: instanceId,
        description: 'Work only on the original authorized version', tools: ['read', 'write'] })) } : { allowedParents: ['management'] }) }
    const host: ProcessHost = {
      taskMaterials: provider,
      async run(request) {
        const call = (name: string, args: unknown) => nodes.get(id)!.tool({ ...request, name, args })
        if (request.sessionKey.startsWith('delegation:')) {
          expect(request.text).not.toContain('producer-private-report')
          await call('delegation_prepare', { summary: 'Follow the assigned outcome with independent evidence.' })
        } else await call('jarvis_work_submit', { operation: 'new', request: { quote: request.text, summary: request.text } })
        return { status: 'complete', text: 'OK' }
      },
      async cancel() {},
      async delegationCatalog() { return { targets: config.delegationTargets ?? [], readyInstanceIds: manager ? targets : [] } },
      async delegate(request) {
        transport.push(request)
        const child = nodes.get(request.targetInstanceId)!, envelope = { sourceInstanceId: id, request }
        if (['query', 'stop'].includes(request.operation)) return child.lifecycleDelegation(envelope)
        const result = await child.delegation(envelope)
        if (request.operation === 'help') {
          expect(result.receipts[request.commandId]).toBe('applied')
          expect((await child.delegation(envelope)).receipts[request.commandId]).toBe('applied')
        }
        return result
      },
      async authorizePull(request) { return nodes.get(request.parent.instanceId)!.authorizePull({ receiver: id, request }) },
      async readArtifact(input) {
        if (input.offset < input.artifact.version.size) transfers++ // EOF authorization probes carry no payload
        nodes.get(id)!.authorizeArtifact(input)
        return nodes.get(input.artifact.instanceId)!.readArtifact({ artifact: input.artifact, offset: input.offset, limit: input.limit, ...(input.pull && { pull: input.pull }) })
      },
    }
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (turn.policy.role === 'orchestrator') {
        if (card.kind === 'candidate') { await routeOriginal(turn, 'Inspect immutable source', manager ? 'producer' : undefined); return }
        if (card.kind === 'worker_help') {
          helpCount++
          expect(manager).toBe(true)
          expect(card.from).toBe('test')
          expect(card.request.missing).toBe('base revision')
          expect(checked).toBe(0)
          const args = { request_id: card.request_id, action, summary: 'Use the approved version',
            ...(action === 'source' ? { source: 'verified-base-location' } : { target_instance_id: 'producer' }) }
          const reply = await turn.tool('orchestrator_resolve_help', args)
          expect(reply).toMatchObject({ request_id: card.request_id })
          await expect(turn.tool('orchestrator_resolve_help', args)).rejects.toThrow('这次请求已失效。')
          return
        }
        if (card.kind !== 'result_review') return
        if (manager && !reviewed) {
          reviewed = true
          await originalText(turn, card.read)
          await turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
            decision: { kind: 'continue', summary: 'Independent checks remain.', instructions: 'Verify the version independently.', target_instance_ids: reviewers } })
        } else {
          await acceptOriginalReview(turn)
          if (manager) completed = true
        }
        return
      }
      if (card.kind === 'worker-help') {
        expect(id).toBe('test')
        answer = turn.policy.assignmentId!
        expect(requested).toBeTruthy()
        if (action === 'delegate') {
          const report = { state: 'progress', summary: 'Read the hint only.', help_resolved: [requested] }
          await expect(turn.tool('orchestrator_report', report)).rejects.toThrow('请先领取')
          const resource = 'ticket/' + turn.policy.ticketId + '/materials'
          const page = await turn.tool('orchestrator_read', { resource }) as { items: { ref: string; version: { path: string } }[] }
          const base = page.items.find(item => item.version.path === 'base.txt')!
          const second = await turn.tool('orchestrator_fetch', { refs: [base.ref], purpose: 'restore baseline' }) as { files: { read: string }[] }
          expect(await originalText(turn, second.files[0]!.read)).toBe('baseline for registered-delta')
          expect(transfers).toBe(3)
        } else expect(card.source).toBe('verified-base-location')
        await turn.tool('orchestrator_report', { state: 'progress', summary: 'Verified the supplied base.', help_resolved: [requested] })
        checked++
        await turn.tool('orchestrator_report', { state: 'ready', summary: 'Verified base and completed checks.' })
        return
      }
      if (!card.ticket_id) return
      starts.set(id, (starts.get(id) ?? 0) + 1)
      expect(card.execution?.handoff ?? []).toEqual([])
      expect(existsSync(join(turn.policy.cwd, '.handoff'))).toBe(false)
      const resource = 'ticket/' + card.ticket_id + '/materials'
      if (id === 'producer') {
        const page = await turn.tool('orchestrator_read', { resource }) as { items: { ref: string; version: { path: string } }[] }
        if (starts.get(id) === 2) {
          expect(page.items).toHaveLength(1)
          expect(page.items[0]!.version.path).toBe('delta.txt')
          const fetch = await turn.tool('orchestrator_fetch', { refs: [page.items[0]!.ref], purpose: 'identify the required base' }) as { files: { read: string }[] }
          expect(fetch).toMatchObject({ status: 'ready', verified: true })
          const delta = await originalText(turn, fetch.files[0]!.read)
          expect(delta).toBe('registered-delta')
          writeFileSync(join(turn.policy.cwd, 'base.txt'), 'baseline for ' + delta)
          await turn.tool('orchestrator_report', { state: 'ready', summary: 'Registered base', artifacts: [{ path: 'base.txt' }] })
          return
        }
        expect(page.items).toEqual([])
        writeFileSync(join(turn.policy.cwd, 'delta.txt'), 'registered-delta')
        await turn.tool('orchestrator_report', { state: 'ready', summary: 'producer-private-report', artifacts: [{ path: 'delta.txt' }] })
        return
      }
      expect(turn.text).not.toContain('producer-private-report')
      if (id !== 'test') {
        await hold.promise
        await turn.tool('orchestrator_report', { state: 'ready', summary: 'Independent review completed.' })
        return
      }
      expect(transfers).toBe(0)
      const page = await turn.tool('orchestrator_read', { resource }) as { items: { ref: string }[] }
      expect(page.items).toHaveLength(1)
      const args = { refs: [page.items[0]!.ref], purpose: 'reproduce candidate' }
      const first = await turn.tool('orchestrator_fetch', args) as { files: { read: string }[] }
      expect(first).toMatchObject({ status: 'ready', verified: true })
      expect(await originalText(turn, first.files[0]!.read)).toBe('registered-delta')
      await turn.tool('orchestrator_fetch', args)
      expect(transfers).toBe(1)
      const progress = { state: 'progress', summary: 'Missing base', help: { missing: 'base revision', checks: ['UI'], searched: ['catalog'], wait: true } }
      const result = await turn.tool('orchestrator_report', progress) as { worker_help: { requests: { id: string }[] } }
      requested = result.worker_help.requests[0]!.id
      await expect(turn.tool('orchestrator_report', { state: 'ready', summary: 'premature' })).rejects.toThrow(/help/i)
    })
    models.set(id, native)
    nodes.set(id, createProcessRuntime(config, host, { native: native.native }))
  }
  await nodes.get('management')!.chat({ id: 'original', text: 'Prepare a version and finish independent inspections.' })
  const healthy = () => { for (const [id, model] of models) expect(model.errors.map(error => error instanceof Error ? error.stack : String(error)), id).toEqual([]) }
  await vi.waitFor(() => { healthy(); expect(starts.size).toBe(targets.length); expect(checked).toBe(1) }, { timeout: 15000 })
  expect(completed).toBe(false)
  expect(helpCount).toBe(1)
  expect(answer).toBe(models.get('test')!.deliveries.find(item => item.policy.role === 'worker')!.policy.assignmentId)
  expect(transport.filter(r => r.operation === 'help').map(r => r.targetInstanceId)).toEqual(['test'])
  if (action === 'delegate') {
    const requester = transport.find(r => r.operation === 'submit' && r.targetInstanceId === 'test')!
    const supplies = transport.filter(r => r.operation === 'submit' && r.targetInstanceId === 'producer'
      && r.parentAssignmentId === requester.parentAssignmentId)
    expect(requester.delegatedWork).toMatchObject({ kind: 'execution', designOwnerInstanceId: 'management' })
    expect(supplies).toHaveLength(1)
    expect(supplies[0]!.delegatedWork).toEqual(requester.delegatedWork)
    expect(supplies[0]!.delegationId).not.toBe(requester.delegationId)
  }
  expect(transport.filter(r => r.operation === 'submit').every(r => r.taskContext?.materialMode === 'pull')).toBe(true)
  expect(provider).not.toHaveBeenCalled()
  hold.resolve()
  await vi.waitFor(() => { healthy(); expect(completed).toBe(true) }, { timeout: 10000 })
  expect(starts.get('producer')).toBe(action === 'delegate' ? 2 : 1)
  expect(reviewers.every(id => starts.get(id) === 1)).toBe(true)
  expect((await nodes.get('management')!.state()).tickets).toHaveLength(1)
}, 30000)
