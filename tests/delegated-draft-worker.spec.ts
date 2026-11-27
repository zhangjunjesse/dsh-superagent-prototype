import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultPrompts } from '../src/app/prompts.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime } from '../src/process-runtime/runtime.ts'
import type { Capability } from '../src/process-runtime/delegation-contract.ts'
import { acceptOriginalReview, controlledNative, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'
import { deferred } from './fixtures/async.ts'

const candidate = {
  repository: 'example/project', head: 'tickets/button', base: 'main',
  candidateSha: 'b'.repeat(40), baseSha: 'a'.repeat(40),
}
const receipt = {
  // Operation identity for the fixed group order JW-b4f4e6157a26 and these authorized branches.
  ...candidate, observedBaseSha: candidate.baseSha, operationId: '5becaa8b597e094235e18ed9c3f8d26d3c2390941cffc18191422309818138a8',
  url: 'https://github.com/example/project/pull/27', number: 27, draft: true as const,
}
const input = { repository: candidate.repository, head: candidate.head, base: candidate.base,
  candidate_sha: candidate.candidateSha, base_sha: candidate.baseSha }
const toolName = 'orchestrator_deliver_github_draft'
const original = '请在 example/project 从 tickets/button 到 main 开一个草稿 PR。'
const savedWorkerPrompt = 'Preserve the development team’s release instructions and use orchestrator_report for other results.'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

type Id = 'group' | 'management' | 'development'
async function organizationChain(deliverGithubDraft: NonNullable<ProcessHost['deliverGithubDraft']>, inspectGithubDraft?: ProcessHost['inspectGithubDraft'],
  workerOrganization: 'group' | 'development' = 'development') {
  const directory = mkdtempSync(join(tmpdir(), 'delegated-draft-worker-'))
  const nodes = {} as Record<Id, ProcessRuntime>, sessions = {} as Record<Id, ReturnType<typeof controlledNative>>
  const ids: Id[] = ['group', 'management', 'development']
  for (const [index, id] of ids.entries()) {
    const child = ids[index + 1], parent = ids[index - 1], workspace = join(directory, id, 'work')
    mkdirSync(workspace, { recursive: true })
    const targets: Capability[] = child ? [{ instanceId: child, organizationName: child, description: 'Carry out the original task', tools: ['read', 'write'] }] : []
    const host: ProcessHost = {
      async run(request) {
        if (request.sessionKey.startsWith('delegation:')) await nodes[id].tool({ ...request,
          name: 'delegation_prepare', args: { summary: 'Deliver the authorized candidate as a draft.' } })
        else await nodes[id].tool({ ...request, name: 'jarvis_work_submit', args: { operation: 'new',
          request: { quote: request.text, summary: request.text } } })
        return { status: 'complete', text: 'Queued' }
      },
      async cancel() {},
      async delegationCatalog() { return { targets, readyInstanceIds: child ? [child] : [] } },
      async delegate(request) {
        const target = nodes[request.targetInstanceId as Id], envelope = { sourceInstanceId: id, request }
        return ['query', 'stop'].includes(request.operation) ? target.lifecycleDelegation(envelope) : target.delegation(envelope)
      },
      ...(id === 'development' ? { deliverGithubDraft, inspectGithubDraft } : {}),
    }
    const native = sessions[id] = controlledNative(async turn => {
      if (turn.policy.role !== 'orchestrator' || !turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (card.kind === 'result_review') {
        if (card.producer_state === 'completed') await acceptOriginalReview(turn, id + ' checked the requested draft.')
      } else await routeOriginal(turn, 'Deliver the requested draft', id === workerOrganization ? undefined : child)
    })
    nodes[id] = createProcessRuntime({ instanceId: id, organizationName: id, brainName: id, workspace,
      stateDir: join(directory, id, 'state'), workerTools: ['read', 'write'], maxWorkers: 1,
      model: { provider: 'controlled', model: 'fixture' }, allowedParents: parent ? [parent] : [], delegationTargets: targets },
    host, { native: native.native })
  }
  cleanup.push(async () => {
    for (const id of ids) await nodes[id].close()
    if (dirname(resolve(directory)) !== resolve(tmpdir()) || !basename(directory).startsWith('delegated-draft-worker-')) throw new Error('Unexpected fixture directory')
    rmSync(directory, { recursive: true, force: true })
  })
  expect((await nodes.development.management({ method: 'PUT', path: 'prompts', body: { baseRevision: 0,
    config: { ...defaultPrompts(), overrides: { 'runtime/worker': { text: savedWorkerPrompt } } } } })).status).toBe(200)
  await nodes.group.chat({ id: 'original', text: original })
  let worker: NativeTurn | undefined
  await vi.waitFor(() => {
    expect(ids.flatMap(id => sessions[id].errors)).toEqual([])
    worker = sessions[workerOrganization].deliveries.find(turn => turn.policy.role === 'worker')
    expect(worker).toBeDefined()
  }, { timeout: 8000, interval: 35 })
  return { nodes, worker: worker!, sessions }
}

it('delivers the managed draft from the actual development assignment and records the remote result on that ticket', async () => {
  const deliver = vi.fn(async () => receipt)
  const { nodes, worker } = await organizationChain(deliver)
  expect(worker.policy.tools.map(tool => tool.name)).toContain(toolName)
  expect(worker.policy.prompt).toContain(savedWorkerPrompt)
  expect(worker.policy.prompt).toContain('The successful delivery records its verified ready report')
  await expect(worker.tool(toolName, input)).resolves.toEqual(receipt)
  const [ticket] = (await nodes.development.state()).tickets
  expect(deliver).toHaveBeenCalledWith({ ticketId: ticket!.id, assignmentId: ticket!.assignments[0]!.id, ...candidate })
  expect(ticket!.ended?.outcome).toBe('completed')
  const summary = ticket!.assignments[0]!.report!.summary
  for (const part of [receipt.url, candidate.head, candidate.base, candidate.candidateSha, candidate.baseSha]) expect(summary).toContain(part)
}, 20000)

it('preserves the verified development receipt through both reviews and the result in the original group conversation', async () => {
  const { nodes, worker, sessions } = await organizationChain(async () => receipt)
  const conversation = await nodes.group.conversation({ turnId: 'original' })
  await worker.tool(toolName, input)
  await vi.waitFor(async () => {
    expect(Object.values(sessions).flatMap(native => native.errors)).toEqual([])
    const group = await nodes.group.state()
    expect(group.tickets[0]?.ended?.outcome).toBe('completed')
    const result = group.events.items.find(event => event.kind === 'result')
    expect(result?.conversationId).toBe(conversation.conversationId)
    expect(result?.text).toContain('group checked the requested draft.')
    expect(result?.text).toContain(receipt.url)
    expect(result?.text).toContain(candidate.candidateSha)
  }, { timeout: 8000, interval: 35 })
  const leaf = (await nodes.development.state()).tickets[0]!
  for (const id of ['group', 'management'] as const) {
    const state = await nodes[id].state()
    expect(state.delegations.outgoing[0]?.snapshot?.githubDraftReceipt).toEqual({
      instanceId: 'development', ticketId: leaf.id, assignmentId: leaf.assignments[0]!.id, receipt,
    })
    expect(state.tickets[0]?.assignments[0]?.report?.summary).toContain(receipt.url)
  }
}, 25000)

it('keeps the candidate bound to this assignment across an unconfirmed delivery and allows a retry of that same candidate', async () => {
  const received: string[] = []
  const { worker } = await organizationChain(async request => {
    received.push(request.candidateSha)
    if (received.length === 1) throw new Error('The result of the first draft request is not yet known.')
    return receipt
  })
  await expect(worker.tool(toolName, input)).rejects.toThrow('not yet known')
  await expect(worker.tool(toolName, { ...input, candidate_sha: 'c'.repeat(40) })).rejects.toThrow(/bound.*candidate|candidate.*bound/i)
  await expect(worker.tool(toolName, input)).resolves.toEqual(receipt)
  expect(received).toEqual([candidate.candidateSha, candidate.candidateSha])
}, 20000)

it('returns the connection owner’s reason on the original order when a requested draft cannot be delivered', async () => {
  const reason = 'The source branch no longer points to the bound candidate. No draft was created.'
  const { worker, nodes } = await organizationChain(async () => { throw new Error(reason) })
  await expect(worker.tool(toolName, input)).rejects.toThrow(reason)
  await vi.waitFor(async () => {
    const group = await nodes.group.state()
    expect(group.events.items.some(event => event.kind === 'failure' && event.text.includes(reason))).toBe(true)
    expect(group.tickets[0]!.ended).toBeUndefined()
  }, { timeout: 8000, interval: 35 })
}, 22000)

it('retains a verified in-flight readback on the stopped producer without completing it or granting another write', async () => {
  const started = deferred(), remote = deferred<typeof receipt>()
  const deliver = vi.fn(async () => { started.resolve(); return remote.promise })
  const { nodes, worker } = await organizationChain(deliver)
  const pending = worker.tool(toolName, input)
  await started.promise
  const [binding] = (await nodes.management.state()).delegations.outgoing
  const control = (operation: 'query' | 'stop') => nodes.development.lifecycleDelegation({ sourceInstanceId: 'management',
    request: { ...binding!.request, operation, commandId: 'producer-' + operation, text: 'Stop the original development task.' } })
  try { expect((await control('stop')).status).toBe('stopped') }
  finally { remote.resolve(receipt) }
  await expect(pending).rejects.toThrow(/current development assignment/)
  const snapshot = await control('query')
  expect(snapshot.status).toBe('stopped')
  expect(snapshot.githubDraftReceipt).toEqual({ instanceId: 'development', ticketId: worker.policy.ticketId, assignmentId: worker.policy.assignmentId, receipt })
  await expect(worker.tool(toolName, input)).rejects.toThrow()
  expect(deliver).toHaveBeenCalledTimes(1)
}, 20000)

it('returns the same receipt to both concurrent requests for one bound delivery', async () => {
  const started = deferred(), remote = deferred<typeof receipt>()
  const deliver = vi.fn(async () => { started.resolve(); return remote.promise })
  const { worker, nodes } = await organizationChain(deliver)
  const first = worker.tool(toolName, input)
  await started.promise
  const duplicate = worker.tool(toolName, input)
  remote.resolve(receipt)
  expect(await Promise.all([first, duplicate])).toEqual([receipt, receipt])
  expect(deliver).toHaveBeenCalledTimes(1)
  expect((await nodes.development.state()).tickets[0]!.ended?.outcome).toBe('completed')
}, 20000)

it('rejects an old native tool invocation after a replacement starts in the same Worker session', async () => {
  const deliver = vi.fn(async () => receipt)
  const { nodes, worker, sessions } = await organizationChain(deliver)
  await worker.tool('orchestrator_report', { state: 'failed', summary: 'The initial local check failed. The original ticket needs a retry.' })
  expect(await nodes.development.management({ method: 'POST', path: `tickets/${worker.policy.ticketId}/retry` })).toMatchObject({ status: 200 })
  const replacement = await vi.waitFor(() => {
    const next = sessions.development.deliveries.find(turn => turn.policy.role === 'worker' && turn.policy.assignmentId !== worker.policy.assignmentId)
    expect(next).toBeDefined()
    return next!
  }, { timeout: 6000 })
  expect(replacement.sessionId).toBe(worker.sessionId)
  await expect(worker.tool(toolName, input)).rejects.toThrow(/obsolete|assignment/i)
  await expect(sessions.development.api().tool(worker.sessionId, toolName, input, new AbortController().signal)).rejects.toThrow(/assignment/i)
  await expect(replacement.tool(toolName, { ...input, assignmentId: worker.policy.assignmentId })).rejects.toThrow()
  await expect(replacement.tool('orchestrator_report', { state: 'ready', summary: 'A claimed PR', pr_number: 27 })).rejects.toThrow(/verified GitHub/)
  expect(deliver).not.toHaveBeenCalled()
  await expect(replacement.tool(toolName, input)).resolves.toEqual(receipt)
  expect(deliver).toHaveBeenCalledWith({ ticketId: worker.policy.ticketId, assignmentId: replacement.policy.assignmentId, ...candidate })
}, 22000)

it('binds a verified remote candidate to the delegated Worker and rejects a different version before contacting management', async () => {
  const branches = { repository: candidate.repository, head: candidate.head, base: candidate.base }
  const inspect = vi.fn<NonNullable<ProcessHost['inspectGithubDraft']>>()
    .mockResolvedValueOnce({ ...branches, headSha: null, baseSha: candidate.baseSha })
    .mockResolvedValueOnce({ ...branches, headSha: candidate.candidateSha, baseSha: candidate.baseSha })
  const deliver = vi.fn(async () => receipt), { worker, nodes } = await organizationChain(deliver, inspect)
  const inspectName = 'orchestrator_inspect_github_draft'
  expect(worker.policy.tools.map(tool => tool.name)).toContain(inspectName)
  await expect(worker.tool(inspectName, branches)).resolves.toEqual({ ...branches, headSha: null, baseSha: candidate.baseSha })
  await expect(worker.tool(inspectName, branches)).resolves.toEqual({ ...branches, headSha: candidate.candidateSha, baseSha: candidate.baseSha })
  expect(inspect).toHaveBeenCalledWith({ ...branches, ticketId: worker.policy.ticketId, assignmentId: worker.policy.assignmentId })
  await expect(worker.tool(toolName, { ...input, candidate_sha: 'c'.repeat(40) })).rejects.toThrow(/different draft candidate/)
  expect(deliver).not.toHaveBeenCalled()
  expect((await nodes.development.state()).tickets[0]?.ended).toBeUndefined()
  await expect(worker.tool(toolName, input)).resolves.toEqual(receipt)
}, 20000)

it.each(['text', 'another order'] as const)('keeps the original draft order open when its only evidence is %s', async source => {
  const { nodes, worker, sessions } = await organizationChain(async () => ({ ...receipt, operationId: 'a-different-original-order' }))
  if (source === 'text') await worker.tool('orchestrator_report', { state: 'ready', summary: 'Draft PR delivered: ' + receipt.url })
  else await worker.tool(toolName, input)
  await vi.waitFor(() => expect(sessions.group.deliveries.some(turn => turn.text.includes('"kind":"result_review"'))).toBe(true),
    { timeout: 6000 })
  await sessions.group.idle()
  const state = await nodes.group.state()
  expect(state.tickets[0]?.ended).toBeUndefined()
  expect(state.events.items.some(event => event.kind === 'result')).toBe(false)
  expect(sessions.group.errors.map(String).join(' ')).toMatch(/原工单.*草稿回执/)
}, 22000)

it('keeps the draft order open when the group routes its first assignment to a local worker that reports plain text', async () => {
  const deliver = vi.fn(async () => receipt)
  const { nodes, worker } = await organizationChain(deliver, undefined, 'group')
  await expect(worker.tool('orchestrator_report', { state: 'ready', summary: '已完成代码检查。' })).rejects.toThrow(/草稿回执/)
  const state = await nodes.group.state()
  expect(state.tickets[0]?.ended).toBeUndefined()
  expect(state.events.items.some(event => event.kind === 'result')).toBe(false)
  expect(deliver).not.toHaveBeenCalled()
}, 15000)
