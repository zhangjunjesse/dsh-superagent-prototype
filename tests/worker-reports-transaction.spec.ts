/** Report acceptance is the sole publication boundary for both artifact grants and structured decisions. */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { declaredTaskMaterials } from './fixtures/authorized-materials.ts'
import { Store } from '../src/app/store.ts'
import { type WorkerDecision } from '../src/app/worker-decisions.ts'
import { TaskFiles } from '../src/process-runtime/task-files.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { verifiedWorkerDecisions, type DelegationSnapshot, type VerifiedArtifact } from '../src/process-runtime/delegation-contract.ts'
import { acceptOriginalReview, controlledNative, originalText, routeOriginal } from './fixtures/native-ports.ts'

const roots: string[] = [], owners: ProcessRuntime[] = []
afterEach(async () => {
  for (const owner of owners.splice(0).reverse()) await owner.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function workspaceFor(name: string) {
  const root = mkdtempSync(join(tmpdir(), 'worker-report-' + name + '-'))
  roots.push(root)
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state')
  mkdirSync(workspace)
  mkdirSync(stateDir)
  return { workspace, stateDir }
}

it('rolls back provisional grants and replays an interrupted post-commit index publication without leaking superseded bytes', () => {
  const { workspace, stateDir } = workspaceFor('commit')
  const database = join(stateDir, 'orchestrator.sqlite')
  let store = new Store(database)
  const open = () => new TaskFiles(stateDir, workspace, { store, assignmentId: () => 'a', assignmentExists: (_, id) => id === 'a' })
  try {
    const files = open(), task = files.directory('t'), index = () => readFileSync(join(stateDir, 'task-files.json'), 'utf8')
    const path = 'draft.txt'
    writeFileSync(join(task, path), 'rejected')
    let rejected: ReturnType<TaskFiles['links']>[number] | undefined
    expect(() => store.atomic(() => {
      files.register('t', [{ path, title: 'unpublished' }])
      rejected = files.links('root', 't')[0]
      expect(index()).not.toContain('unpublished')
      throw new Error('reject report')
    })).toThrow('reject report')
    expect(files.links('root', 't')).toEqual([])
    expect(open().links('root', 't')).toEqual([])
    const readRejected = () => files.read({ artifact: { instanceId: 'root', ticketId: 't', assignmentId: 'a', version: rejected!.version! },
      offset: 0, limit: 100 })
    expect(readRejected).toThrow(/not a registered version/)
    writeFileSync(join(task, path), 'committed')
    const lostCallback = vi.spyOn(store, 'afterCommit').mockImplementationOnce(() => {})
    store.atomic(() => files.register('t', [{ path, title: 'committed draft' }]))
    expect(lostCallback).toHaveBeenCalledOnce()
    lostCallback.mockRestore()
    expect(index()).not.toContain('committed draft')
    store.close()
    store = new Store(database)
    const reopened = open(), links = reopened.links('root', 't')
    expect(links).toMatchObject([{ title: 'committed draft' }])
    expect(index()).toContain('committed draft')
    expect(index()).not.toContain('unpublished')
    expect(open().links('root', 't')).toEqual(links)
    const read = reopened.read({ artifact: { instanceId: 'root', ticketId: 't', assignmentId: 'a', version: links[0]!.version! },
      offset: 0, limit: 100 })
    expect(Buffer.from(read.data, 'base64').toString()).toBe('committed')
  } finally { store.close() }
})

it('rejects invalid blocked drafts, persists genuine decisions once and exports historical and local L1 across three owners', async () => {
  type Id = 'root' | 'management' | 'qa'
  const nodes = {} as Record<Id, ProcessRuntime>
  const nativeErrors: unknown[][] = [], answers: DelegationSnapshot[] = []
  const decision = { title: 'Layout', situation: 'Overlapping controls', options: ['grid', 'flex'], chosen: 'grid',
    rationale: 'Stable width', evidence: 'test/controls.ts' }
  let continued = false, rejected = false, completed = false
  for (const id of ['qa', 'management', 'root'] as const) {
    const child = id === 'root' ? 'management' : id === 'management' ? 'qa' : undefined
    const targets: ProcessRuntimeConfig['delegationTargets'] = child ? [{ instanceId: child, organizationName: 'Org ' + child,
      description: 'Inspect candidate', tools: ['read', 'write'] }] : []
    const config: ProcessRuntimeConfig = {
      ...workspaceFor(id), instanceId: id, organizationName: 'Org ' + id, brainName: id, maxWorkers: 1,
      model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read', 'write'], delegationTargets: targets,
      allowedParents: id === 'root' ? [] : [id === 'qa' ? 'management' : 'root'],
    }
    const host: ProcessHost = {
      taskMaterials: declaredTaskMaterials,
      async run(request) {
        await nodes[id].tool({ sessionKey: request.sessionKey, requestId: request.requestId,
          role: request.role, name: 'delegation_prepare', args: { summary: 'Review the candidate.' } })
        return { status: 'complete', text: 'Ready' }
      },
      async cancel() {},
      async delegationCatalog() { return { targets, readyInstanceIds: child ? [child] : [] } },
      async delegate(request) {
        const target = nodes[request.targetInstanceId as Id], envelope = { sourceInstanceId: id, request }
        const snapshot = await (['query', 'stop'].includes(request.operation)
          ? target.lifecycleDelegation(envelope) : target.delegation(envelope))
        if (id === 'root') answers.push(snapshot)
        return snapshot
      },
      async readArtifact(input) {
        nodes[id].authorizeArtifact(input)
        return nodes[input.artifact.instanceId as Id].readArtifact({ artifact: input.artifact, offset: input.offset, limit: input.limit })
      },
    }
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      let card = JSON.parse(turn.text)
      if (turn.policy.role === 'orchestrator') {
        if (card.kind === 'candidate') await routeOriginal(turn, 'Inspect candidate', child)
        if (card.kind !== 'result_review') return
        if (id === 'management' && !continued) {
          await turn.tool('orchestrator_result_review', { ticket_id: card.ticket_id, assignment_id: card.assignment_id,
            review_id: card.review_id, decision: { kind: 'continue', summary: 'Inspect the original QA output', instructions: 'Validate the result locally.' } })
          continued = true
        } else {
          await acceptOriginalReview(turn, 'Verified completion')
          if (id === 'root') completed = true
        }
        return
      }
      if (!card.ticket_id && card.chars && card.read) card = JSON.parse(await originalText(turn, card.read))
      if (!card.ticket_id) return
      if (id === 'qa') {
        writeFileSync(join(turn.policy.cwd, 'withdrawn.txt'), 'Do not publish')
        await expect(turn.tool('orchestrator_report', { state: 'blocked', summary: 'bad report',
          human_action: 'Which action?', question_for_trigger_id: 'does-not-exist',
          artifacts: [{ path: 'withdrawn.txt', title: 'Withdrawn draft' }], decisions: [{ ...decision, title: 'Rejected' }] })).rejects.toThrow()
        await expect(turn.tool('orchestrator_report', { state: 'progress', summary: 'forged authority',
          decisions: [{ ...decision, tier: 'L3', actorRole: 'user' }] })).rejects.toThrow()
        rejected = true
        writeFileSync(join(turn.policy.cwd, 'valid.txt'), 'Verified')
        await turn.tool('orchestrator_report', { state: 'blocked', summary: 'Draft under review',
          artifacts: [{ path: 'valid.txt', title: 'Verified draft' }], decisions: [decision] })
        expect(readFileSync(join(config.stateDir, 'task-files.json'), 'utf8')).not.toContain('withdrawn.txt')
      }
      await turn.tool('orchestrator_report', { state: 'ready', summary: 'Review complete', decisions: [decision] })
    })
    nativeErrors.push(native.errors)
    nodes[id] = createProcessRuntime(config, host, { native: native.native })
    owners.push(nodes[id])
  }
  const conversationId = 'conversation-a'
  const submitted = await nodes.root.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: {
    quote: 'Review the candidate', summary: 'Review the candidate' } }, origin: { conversationId, userMessageId: 'message',
    text: 'Review the candidate', at: '2026-12-18T05:00:00.000Z', source: 'user' } }) as { workRef: string }
  await vi.waitFor(() => {
    expect(nativeErrors.flat()).toEqual([])
    expect(completed).toBe(true)
  }, { timeout: 12000 })
  expect(rejected && continued).toBe(true)
  type Projection = { workerDecisions: WorkerDecision[]; artifacts: VerifiedArtifact[] }
  const projection = await nodes.root.gatewayRequest({ operation: 'query', input: { operation: 'get', workRef: submitted.workRef } }) as Projection
  const page = await nodes.root.gatewayRequest({ operation: 'events', conversationId }) as { works: Projection[] }
  expect(page.works[0]?.workerDecisions).toEqual(projection.workerDecisions)
  expect(projection.artifacts.map(row => row.title)).toEqual(['Verified draft'])
  expect(projection.workerDecisions).toHaveLength(2)
  for (const id of ['qa', 'management']) expect(projection.workerDecisions.find(row => row.instanceId === id))
    .toMatchObject({ ...decision, id: expect.stringMatching(/^dec-[a-f0-9]{32}$/), at: expect.any(String),
      tier: 'L1', actorRole: 'department', actorName: 'Org ' + id })
  const snapshot = answers.findLast(row => row.workerDecisions?.length === 2)!
  expect(verifiedWorkerDecisions(snapshot)).toEqual(projection.workerDecisions)
  expect(() => verifiedWorkerDecisions({ ...snapshot, decisionLineages: undefined })).toThrow(/matching delegated producer/)
  expect(() => verifiedWorkerDecisions({ ...snapshot, workerDecisions: [{ ...projection.workerDecisions[0]!, chosen: 'forged' }] })).toThrow()
}, 20000)
