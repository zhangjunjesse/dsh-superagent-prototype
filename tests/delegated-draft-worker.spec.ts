import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultPrompts } from '../src/app/prompts.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime } from '../src/process-runtime/runtime.ts'
import type { GithubDraftSeed } from '../src/process-runtime/github-draft-contract.ts'
import { DelegatedGithubDraftReceiptSchema, type Capability } from '../src/process-runtime/delegation-contract.ts'
import { acceptOriginalReview, controlledNative, originalText, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'
import { deferred } from './fixtures/async.ts'
import { declaredTaskMaterials } from './fixtures/authorized-materials.ts'
import { gitEnv } from './fixtures/git.ts'

const candidate = {
  repository: 'example/project', head: 'tickets/button', base: 'main',
  candidateSha: 'b'.repeat(40), baseSha: 'a'.repeat(40),
}
const receipt = {
  // Operation identity for the fixture’s fixed group order and authorized branches.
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
  workerOrganization: 'group' | 'development' = 'development', local: Pick<ProcessHost, 'prepareGithubDraft' | 'deliverLocalGithubDraft'> = {},
  reviewText: Partial<Record<Id, string>> = {}, hasManagement = true) {
  const directory = mkdtempSync(join(tmpdir(), 'delegated-draft-worker-'))
  const nodes = {} as Record<Id, ProcessRuntime>, sessions = {} as Record<Id, ReturnType<typeof controlledNative>>
  const reviews = new Map<Id, string>()
  const ids: Id[] = ['group', 'management', 'development']
  for (const [index, id] of ids.entries()) {
    const child = ids[index + 1], parent = ids[index - 1], workspace = join(directory, id, 'work')
    mkdirSync(workspace, { recursive: true })
    const targets: Capability[] = child && (id !== 'group' || hasManagement) ? [{ instanceId: child, organizationName: child, description: 'Carry out the original task', tools: ['read', 'write'] }] : []
    const host: ProcessHost = {
      taskMaterials: declaredTaskMaterials,
      async run(request) {
        if (request.sessionKey.startsWith('delegation:')) await nodes[id].tool({ ...request,
          name: 'delegation_prepare', args: { summary: 'Deliver the authorized candidate as a draft.' } })
        else await nodes[id].tool({ ...request, name: 'jarvis_work_submit', args: { operation: 'new',
          request: { quote: request.text, summary: request.text } } })
        return { status: 'complete', text: 'Queued' }
      },
      async cancel() {},
      async delegationCatalog() { return { targets, readyInstanceIds: targets.map(target => target.instanceId) } },
      async delegate(request) {
        const target = nodes[request.targetInstanceId as Id], envelope = { sourceInstanceId: id, request }
        return ['query', 'stop'].includes(request.operation) ? target.lifecycleDelegation(envelope) : target.delegation(envelope)
      },
      ...(id === 'development' ? { deliverGithubDraft, inspectGithubDraft, ...local } : {}),
    }
    const native = sessions[id] = controlledNative(async turn => {
      if (turn.policy.role !== 'orchestrator' || !turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (card.kind === 'result_review') {
        if (card.producer_state === 'completed') {
          const review = JSON.parse(await originalText(turn, card.read))
          reviews.set(id, review.summary)
          await acceptOriginalReview(turn, reviewText[id] ?? id + ' checked the requested draft.')
        }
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
  return { nodes, worker: worker!, sessions, reviews }
}

async function expectInternalDraftReview(nodes: Record<Id, ProcessRuntime>, reason: string) {
  await vi.waitFor(async () => {
    const assignment = (await nodes.management.state()).tickets[0]!.assignments.at(-1)!
    expect(assignment.report).toMatchObject({ state: 'blocked', summary: expect.stringContaining(reason) })
    const review = assignment.resultReviews?.at(-1)
    expect(review?.summary).toContain(reason)
    expect(review?.decision).toBeUndefined()
    const group = await nodes.group.state()
    expect(group.delegations.outgoing[0]?.snapshot?.status).toBe('running')
    expect(group.tickets[0]!.ended).toBeUndefined()
    expect(group.events.items.filter(event => event.kind === 'failure')).toEqual([])
  }, { timeout: 6000, interval: 35 })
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

it('delivers the registered local commit from the Worker checkout after observing a preexisting remote source', async () => {
  const branches = { repository: candidate.repository, head: candidate.head, base: candidate.base }
  const remote = vi.fn(async () => receipt), prepare = vi.fn<NonNullable<ProcessHost['prepareGithubDraft']>>()
  const inspect = vi.fn<NonNullable<ProcessHost['inspectGithubDraft']>>()
  const deliverLocal = vi.fn<NonNullable<ProcessHost['deliverLocalGithubDraft']>>()
  const { nodes, worker, reviews } = await organizationChain(remote, inspect, 'development', { prepareGithubDraft: prepare, deliverLocalGithubDraft: deliverLocal })
  const tools = worker.policy.tools.map(item => item.name)
  expect(tools).toContain('orchestrator_prepare_github_draft')
  expect(tools).toContain('orchestrator_commit_github_draft')
  const { stateDir } = nodes.development.config, source = join(stateDir, 'fixture-source'), packs = join(stateDir, 'github-draft-packs')
  mkdirSync(source); mkdirSync(packs, { recursive: true })
  const git = (cwd: string, args: string[], data?: string) => execFileSync('git', ['-c', 'user.name=Development', '-c', 'user.email=dev@example.test', ...args],
    { cwd, input: data, windowsHide: true, env: gitEnv({ XDG_CONFIG_HOME: join(stateDir, 'fixture-git-config'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }) })
  git(source, ['init', '-q', '-b', 'main', '--template='])
  writeFileSync(join(source, 'feature.txt'), 'original\n'); writeFileSync(join(source, 'private.txt'), 'unmodified\n')
  writeFileSync(join(source, 'removed.md'), 'old deletion bytes\n')
  git(source, ['add', '.']); git(source, ['commit', '-q', '-m', 'baseline'])
  const headSha = git(source, ['rev-parse', 'HEAD']).toString().trim()
  git(source, ['branch', branches.head]); writeFileSync(join(source, 'feature.txt'), 'newer target baseline\n')
  git(source, ['commit', '-qam', 'target baseline after the existing source'])
  const baseSha = git(source, ['rev-parse', 'HEAD']).toString().trim(), bytes = git(source, ['pack-objects', '--stdout', '--revs'], baseSha + '\n')
  const seed: GithubDraftSeed = { ...branches, headSha, baseSha, operationId: receipt.operationId,
    seed: { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length } }
  writeFileSync(join(packs, seed.seed.sha256 + '.pack'), bytes)
  inspect.mockResolvedValue({ ...branches, headSha, baseSha }); prepare.mockResolvedValue(seed)
  const binding = { ticketId: worker.policy.ticketId, assignmentId: worker.policy.assignmentId }
  await worker.tool('orchestrator_inspect_github_draft', branches)
  await expect(worker.tool('orchestrator_prepare_github_draft', { ...branches, seed: seed.seed })).rejects.toThrow()
  const prepared = await worker.tool('orchestrator_prepare_github_draft', branches) as { baseSha: string; headSha: string; worktree: string }
  expect(prepared).toEqual({ headSha, baseSha, worktree: expect.any(String) })
  expect(prepare.mock.calls).toEqual([[{ ...binding, ...branches }]])
  const work = resolve(worker.policy.cwd, prepared.worktree)
  expect(prepared.worktree && !isAbsolute(prepared.worktree) && !relative(worker.policy.cwd, work).startsWith('..')).toBe(true)
  expect(git(work, ['rev-parse', 'HEAD']).toString().trim()).toBe(baseSha)
  const body = '冻结版本 inspected by the reviewer\nFORGED REVIEW HEADING\n', binaryMarker = 'BINARY_FILE_BODY', largeMarker = 'LARGE_FILE_BODY'
  writeFileSync(join(work, 'feature.txt'), body); writeFileSync(join(work, 'private.txt'), 'private staged edit\n')
  writeFileSync(join(work, 'blob.bin'), Buffer.concat([Buffer.from([255, 0, 8]), Buffer.from(binaryMarker)]))
  writeFileSync(join(work, 'large.txt'), largeMarker.repeat(2048))
  unlinkSync(join(work, 'removed.md'))
  const additional = Array.from({ length: 10 }, (_, i) => `z${i}.txt`)
  for (const path of additional) writeFileSync(join(work, path), path + 'x'.repeat(850))
  git(work, ['add', 'private.txt'])
  const commit = { paths: ['feature.txt', 'blob.bin', 'large.txt', 'removed.md', ...additional], message: 'Implement the requested feature' }
  await expect(worker.tool('orchestrator_commit_github_draft', { ...commit, assignmentId: 'another-assignment' })).rejects.toThrow()
  const { candidateSha } = await worker.tool('orchestrator_commit_github_draft', commit) as { candidateSha: string }
  expect(candidateSha).toMatch(/^[a-f0-9]{40}$/); expect(candidateSha).not.toBe(headSha)
  expect(git(work, ['show', candidateSha + ':private.txt']).toString()).toBe('unmodified\n')
  writeFileSync(join(work, 'feature.txt'), 'later unpublished work\n'); writeFileSync(join(work, 'personal.txt'), 'untracked data\n')
  const status = () => git(work, ['--no-optional-locks', 'status', '--porcelain']).toString(), before = status()
  expect(before).toContain('M  private.txt'); expect(before).toContain(' M feature.txt'); expect(before).toContain('?? personal.txt')
  const verified = { ...receipt, ...branches, candidateSha, baseSha, observedBaseSha: baseSha }
  const submit = { ...branches, candidate_sha: candidateSha, base_sha: baseSha }
  deliverLocal.mockImplementation(async request => {
    const proof = await nodes.development.exportGithubDraftCandidate({ request, operationId: receipt.operationId })
    expect(proof.commits).toEqual([candidateSha]); expect(proof.expectedHead).toBe(headSha)
    if (deliverLocal.mock.calls.length === 1) throw new Error('The first acknowledgement was lost')
    return verified
  })
  await expect(worker.tool(toolName, { ...submit, candidate_sha: candidate.candidateSha })).rejects.toThrow()
  expect(deliverLocal).not.toHaveBeenCalled()
  await expect(worker.tool(toolName, submit)).rejects.toThrow('first acknowledgement was lost')
  await expectInternalDraftReview(nodes, 'first acknowledgement was lost')
  // Management recognizes the already-issued push and reads its C while keeping the checkout seed's original source H.
  const pushed = { ...branches, headSha: candidateSha, baseSha }
  inspect.mockResolvedValueOnce({ ...pushed, headSha: 'e'.repeat(40) }).mockResolvedValue(pushed)
  await expect(worker.tool('orchestrator_inspect_github_draft', branches)).rejects.toThrow()
  await expect(worker.tool('orchestrator_inspect_github_draft', branches)).resolves.toEqual(pushed)
  await expect(worker.tool('orchestrator_prepare_github_draft', branches)).resolves.toEqual(prepared)
  await expect(worker.tool(toolName, submit)).resolves.toEqual(verified)
  expect(deliverLocal.mock.calls).toEqual(Array(2).fill([{ ...branches, ...binding, candidateSha, baseSha }]))
  expect(remote).not.toHaveBeenCalled(); expect(status()).toBe(before)
  const report = (await nodes.development.state()).tickets[0]?.assignments[0]?.report?.summary
  const blobSha = (revision: string, path: string) => git(work, ['rev-parse', revision + ':' + path]).toString().trim()
  const required = [verified.url, candidateSha, baseSha, 'feature.txt', blobSha(baseSha, 'feature.txt'), blobSha(candidateSha, 'feature.txt'),
    '不可信文件内容', '冻结版本 inspected by the reviewer', 'blob.bin', blobSha(candidateSha, 'blob.bin'), 'large.txt', blobSha(candidateSha, 'large.txt'),
    'D "removed.md"', blobSha(baseSha, 'removed.md'), '另有变更路径']
  for (const token of required) expect(report).toContain(token)
  await vi.waitFor(() => expect([...reviews.keys()]).toEqual(expect.arrayContaining(['management', 'group'])), { timeout: 8000 })
  expect((await nodes.group.state()).events.items.filter(event => event.kind === 'failure')).toEqual([])
  for (const summary of [report!, reviews.get('management')!, reviews.get('group')!]) {
    for (const token of required) expect(summary).toContain(token)
    for (const hidden of [binaryMarker, largeMarker, '\nFORGED REVIEW HEADING', 'later unpublished work', 'private staged edit', 'personal.txt', 'untracked data', 'z9.txt']) expect(summary).not.toContain(hidden)
    expect(Buffer.byteLength(summary)).toBeLessThan(16000)
  }
  const bound = (await nodes.group.state()).delegations.outgoing[0]!.snapshot!.githubDraftReceipt!
  const evidence = bound.evidence!
  expect(evidence).toMatchObject({ baseSha, candidateSha, truncated: true })
  expect(evidence.changes).toHaveLength(8)
  expect(evidence.changes.find(file => file.path === 'feature.txt')).toMatchObject({ status: 'M', untrustedText: body })
  expect(evidence.changes.filter(file => file.untrustedText !== undefined).reduce((n, file) => n + Buffer.byteLength(file.untrustedText!), 0)).toBeLessThanOrEqual(2048)
  const forged = structuredClone(bound); forged.evidence!.changes.find(file => file.path === 'feature.txt')!.untrustedText = body.toUpperCase()
  expect(DelegatedGithubDraftReceiptSchema.safeParse(forged).success).toBe(false)
  expect(DelegatedGithubDraftReceiptSchema.safeParse({ ...bound, evidence: { ...evidence, candidateSha: baseSha } }).success).toBe(false)
}, 35_000)

it('preserves the verified development receipt through both reviews and the result in the original group conversation', async () => {
  const modelClaim = '管理部自报的冻结文件变更。 不可信文件内容（完整 UTF-8，JSON 字符串） "随意填写"'
  const { nodes, worker, sessions, reviews } = await organizationChain(async () => receipt, undefined, 'development', {}, { management: modelClaim })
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
  expect(reviews.get('group')).toContain(modelClaim)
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
  await expectInternalDraftReview(nodes, reason)
  // An explicit request for a decision must still reach the original conversation
  // with the connection owner's reason, even when an internal review was pending.
  const question = reason + ' Which revision should be used?'
  await worker.tool('orchestrator_report', { state: 'blocked', summary: reason, human_action: question })
  await vi.waitFor(async () => {
    const group = await nodes.group.state()
    expect(group.events.items.filter(event => event.kind === 'question').map(event => event.text)).toEqual([question])
    expect(group.events.items.filter(event => event.kind === 'failure')).toEqual([])
    expect(group.tickets[0]!.assignments.at(-1)?.report?.summary).toContain(reason)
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

it('discards an in-flight checkout seed when its authorized development assignment stops', async () => {
  const started = deferred(), response = deferred<GithubDraftSeed>()
  const branches = { repository: candidate.repository, head: candidate.head, base: candidate.base }
  const prepare = vi.fn(async () => { started.resolve(); return response.promise })
  const { worker, nodes } = await organizationChain(async () => receipt, undefined, 'development', { prepareGithubDraft: prepare })
  const before = readdirSync(worker.policy.cwd).sort()
  const pending = worker.tool('orchestrator_prepare_github_draft', branches)
  await started.promise
  const [binding] = (await nodes.management.state()).delegations.outgoing
  try {
    expect((await nodes.development.lifecycleDelegation({ sourceInstanceId: 'management', request: { ...binding!.request,
      commandId: 'stop-during-checkout', operation: 'stop', text: 'Stop this development task.' } })).status).toBe('stopped')
  } finally {
    response.resolve({ ...branches, baseSha: candidate.baseSha, headSha: null, operationId: receipt.operationId,
      seed: { sha256: 'a'.repeat(64), bytes: 123 } })
  }
  await expect(pending).rejects.toThrow('current development assignment')
  expect(readdirSync(worker.policy.cwd).sort()).toEqual(before)
  expect((await nodes.development.state()).tickets[0]?.assignments[0]?.report?.summary ?? '').not.toContain('工作区准备受阻')
}, 20_000)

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
  const deliver = vi.fn(async () => receipt), prepare = vi.fn<NonNullable<ProcessHost['prepareGithubDraft']>>()
  const { nodes, worker, sessions } = await organizationChain(deliver, undefined, 'development', { prepareGithubDraft: prepare })
  await worker.tool('orchestrator_report', { state: 'failed', summary: 'The initial local check failed. The original ticket needs a retry.' })
  expect(await nodes.development.management({ method: 'POST', path: `tickets/${worker.policy.ticketId}/retry` })).toMatchObject({ status: 200 })
  const replacement = await vi.waitFor(() => {
    const next = sessions.development.deliveries.find(turn => turn.policy.role === 'worker' && turn.policy.assignmentId !== worker.policy.assignmentId)
    expect(next).toBeDefined()
    return next!
  }, { timeout: 6000 })
  expect(replacement.sessionId).toBe(worker.sessionId)
  await expect(worker.tool('orchestrator_prepare_github_draft', { repository: candidate.repository, head: candidate.head, base: candidate.base })).rejects.toThrow(/obsolete|assignment/i)
  await expect(worker.tool('orchestrator_commit_github_draft', { paths: ['feature.txt'], message: 'obsolete changes' })).rejects.toThrow(/obsolete|assignment/i)
  expect(prepare).not.toHaveBeenCalled()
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
  // An earlier blocker can also produce a review. Wait for the completed offer
  // whose draft evidence the group actually attempts to accept.
  await vi.waitFor(() => expect(sessions.group.deliveries.some(turn => {
    if (!turn.text.startsWith('{')) return false
    const card = JSON.parse(turn.text)
    return card.kind === 'result_review' && card.producer_state === 'completed'
  })).toBe(true), { timeout: 6000 })
  await sessions.group.idle()
  const state = await nodes.group.state()
  expect(state.tickets[0]?.ended).toBeUndefined()
  expect(state.events.items.some(event => event.kind === 'result')).toBe(false)
  expect(sessions.group.errors.map(String).join(' ')).toMatch(/原工单.*草稿回执/)
}, 22000)

it.each([true,false])('keeps the draft order open after a plain local report, management configured = %s', async hasManagement => {
  const deliver = vi.fn(async () => receipt)
  const { nodes, worker } = await organizationChain(deliver, undefined, 'group', {}, {}, hasManagement)
  await expect(worker.tool('orchestrator_report', { state: 'ready', summary: '已完成代码检查。' })).rejects.toThrow(/草稿回执/)
  const state = await nodes.group.state()
  expect(state.tickets[0]?.ended).toBeUndefined()
  expect(state.events.items.some(event => event.kind === 'result')).toBe(false)
  expect(deliver).not.toHaveBeenCalled()
}, 15000)
