import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { messageId } from '../src/app/delivery.ts'
import { ScopedRouter } from '../src/app/scoped-router.ts'
import { Store } from '../src/app/store.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { mainTools, type MainToolsHost } from '../src/app/tools/main.ts'
import { Engine, key, type Ticket } from '../src/core/index.ts'
import { recordWorkerHelp, workerHelpSnapshot, WorkerHelpSchema, type SupplyRead } from '../src/core/worker-help.ts'
import { DelegationExecutor, type DelegationBinding } from '../src/process-runtime/delegation-executor.ts'
import { ParentHelp, readPendingSupplyAction, verifyHelpSnapshot, type SupplyAction, type SupplyActionHost } from '../src/process-runtime/parent-help.ts'
import { gitEnv } from './fixtures/git.ts'
import { feishu, startRuntime } from './fixtures/host.ts'

const permitsPath = '../jarvis/process-runtime/operation-permits.mjs'
const changesPath = '../jarvis/process-runtime/operation-changes.mjs'
const { OperationPermits } = await import(permitsPath)
const { LaunchLock } = await import(changesPath)
const at = '2026-12-12T00:00:00Z'
const committed = Buffer.from('authorized content\0\x01')
const edited = Buffer.from('private workspace edit')
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const candidate: SupplyRead = { operation: 'git_read', repoId: 'project-code', headSha: 'a'.repeat(40), path: 'base.txt' }

function fixture(operation?: SupplyRead['operation']) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'supply-action-')))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', ...args],
    { cwd: dir, encoding: 'utf8', env: gitEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }) }).trim()
  const scope = { ...candidate }
  if (operation) {
    git('init', '--quiet')
    writeFileSync(join(dir, scope.path), committed)
    git('add', '--', scope.path)
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'base')
    scope.operation = operation
    scope.headSha = git('rev-parse', 'HEAD')
    writeFileSync(join(dir, scope.path), edited)
  }
  const store = new Store(join(dir, 'owner.sqlite'))
  const reader = new DatabaseSync(join(dir, 'owner.sqlite'), { readOnly: true })
  const launchLock = new LaunchLock(dir)
  onTestFinished(() => { launchLock.close(); reader.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const ticket: Ticket = { id: 'ticket', decisionId: 'decision', title: 'Verify version',
    mandate: { scope: 'verify', policyVersion: '1', strength: 'explicit', basis: { via: 'listed' }, actor: { source: 'jarvis', id: 'user' } },
    assignments: [{ id: 'assignment', state: 'running', executionTarget: 'qa', createdAt: at }], origin: { triggerId: 't', triggerIds: ['t'] },
    channels: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at }
  const child: Ticket = { ...ticket, id: 'child', assignments: [{ id: 'receiver', state: 'running', createdAt: at }] }
  recordWorkerHelp(child, { request: { missing: 'base', supply: scope, wait: true } })
  const row: DelegationBinding = {
    submitAttempted: true,
    request: { operation: 'submit', parentTicketId: ticket.id, parentDecisionId: ticket.decisionId, parentAssignmentId: 'assignment',
      commandId: 'submit', delegationId: 'delegation', path: ['root'], targetInstanceId: 'qa', tools: ['read'],
      taskContext: { materialMode: 'pull', assignment: 'test', scope: 'verify', strength: 'explicit',
        source: { triggerId: 't', kind: 'jarvis', actor: ticket.mandate.actor, human: true, at, text: 'check' } } },
    snapshot: { delegationId: 'delegation', parentTicketId: ticket.id, parentAssignmentId: 'assignment', childInstanceId: 'qa',
      status: 'running', ticketId: child.id, assignmentId: 'receiver', receipts: {}, help: workerHelpSnapshot(child) }, commands: {} }
  verifyHelpSnapshot({ ...row, snapshot: undefined }, row.snapshot!)
  store.tickets.save(ticket)
  const name = 'process-delegation:out:' + key(ticket.id, 'assignment')
  store.set(name, row)
  const access = { paused: false, tools: ['read'], parentChainGrant: 'read-verify' }
  const engine = new Engine({ repo: store, policy: () => ({ version: '1', paused: access.paused, evalTimeoutMs: 60000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }), revalidate: () => true, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: true, observed: false }) },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, assessor: { request: vi.fn(), release: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
  const item = { phase: 'running', operationProtocol: 2, pullProtocol: 1, generation: 1, stopEpoch: 0, peer: {},
    config: { instanceId: 'root', stateDir: dir, workerTools: ['read'], allowedParents: [], delegationTargets: [{ instanceId: 'qa', tools: ['read'] }] } }
  let owner: ParentHelp
  const permits = new OperationPermits({ instances: new Map([['root', item]]), launchLock, topologyTransitions: new Set(),
    capabilityTransitions: new Set(), capabilityHolds: new Map(), authorizeSupplyAction: (action: SupplyAction) => ({
      supplyAction: readPendingSupplyAction(reader, action), root: dir,
      permission: { userOriginGrant: 'read-verify', birthRepoGrant: 'read-verify', parentChainGrant: access.parentChainGrant,
        orgRepoPolicy: { orgId: 'root', repoAccessRole: 'read-verify', boundRepoIds: [candidate.repoId] }, projectId: 'project', workRef: 'work' },
    }) })
  const execute = vi.fn<SupplyActionHost['executeSupplyAction']>((action, signal) => permits.executeSupplyAction(action, signal))
  const inspect = vi.fn<SupplyActionHost['inspect']>()
  const host: ConstructorParameters<typeof ParentHelp>[0] = {
    engine, store, rows: () => [row], save: value => store.set(name, value),
    current: () => ticket, sessions: { promptedId: messageId, relayHelp: vi.fn() },
    forwarded: () => [], published: () => [], requirements: () => [], ready: () => true, frozen: () => false,
    targets: () => [{ instanceId: 'qa', organizationName: 'QA', description: 'verify', tools: ['read'] }],
    tools: () => access.tools, pinned: vi.fn(), supplyAction: { scope: () => scope, executeSupplyAction: execute, inspect },
  }
  const restart = () => { owner = new ParentHelp(host); owner.observe(row, ticket); return owner }
  const card = restart().pending()[0]!.id
  const args = { request_id: card, action: 'source' as const, source: 'approved file', summary: 'Check this version.' }
  return { get owner() { return owner }, restart, card, args, scope, access, execute, inspect, row, child, store, reader, dir, git, host }
}

it.each(['git_read', 'workspace_read'] as const)('reads only the allowed %s bytes via real Git, SQLite and the launch lock', async operation => {
  const h = fixture(operation)
  const expected = operation === 'git_read' ? committed : edited
  expect(() => h.owner.resolve(h.args)).toThrow(/核实/)
  const reply = await h.owner.resolveWithSupply(h.args)
  expect(h.inspect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operation, headSha: h.scope.headSha, instanceId: 'root',
    childInstanceId: 'qa', ticketId: 'ticket', assignmentId: 'assignment', childAssignmentId: 'receiver', attempt: 1 }), expected)
  expect(await h.restart().resolveWithSupply(h.args)).toEqual(reply)
  expect(h.execute).toHaveBeenCalledTimes(1)
  expect(() => h.owner.authorizeSupplyAction(h.execute.mock.calls[0]![0])).toThrow()
  expect(() => readPendingSupplyAction(h.reader, h.execute.mock.calls[0]![0])).toThrow()
  const journal = String(h.store.db.prepare("SELECT value FROM kv WHERE key LIKE 'process-delegation:supply-action:%'").get()!.value)
  expect(JSON.parse(journal)).toMatchObject([{ status: 'verified', result: { sha256: hash(expected), size: expected.length } }])
  expect(journal + JSON.stringify(h.row.commands)).not.toContain(expected.toString('base64'))
  expect(Object.values(h.row.commands)[0]!.request.tools).toEqual(['read'])
  expect(h.git('rev-parse', 'HEAD')).toBe(h.scope.headSha)
  expect(readFileSync(join(h.dir, h.scope.path))).toEqual(edited)
})

it('will not infer repository permission from read alone or retry beyond the persisted budget', async () => {
  const h = fixture('git_read')
  h.access.parentChainGrant = 'none'
  for (let attempt = 1; attempt <= 3; attempt++) {
    await expect(h.restart().resolveWithSupply(h.args)).rejects.toThrow()
    expect(h.execute.mock.calls.at(-1)![0].attempt).toBe(attempt)
  }
  h.access.parentChainGrant = 'read-verify'
  await expect(h.restart().requestSupplyAction(h.card)).rejects.toThrow(/三次/)
  expect(h.execute).toHaveBeenCalledTimes(3)
  expect(h.inspect).not.toHaveBeenCalled()
  expect(h.row.commands).toEqual({})
})

it('forbids authority fields, shell commands, nonliteral git refs, traversal and rewriting a previously bound scope', () => {
  for (const change of [{ permission: 'admin' }, { args: ['status'] }, { operation: 'git_push' }, { headSha: 'HEAD' }, { headSha: '0'.repeat(40) },
    { path: '../base.txt' }, { path: '.git/config' }, { path: 'C:\\base.txt' }, { path: '/etc/passwd' }, { path: '--help' }])
    expect(WorkerHelpSchema.safeParse({ missing: 'file', supply: { ...candidate, ...change } }).success).toBe(false)
  const h = fixture()
  const id = h.child.workerHelp!.requests[0]!.id
  expect(() => recordWorkerHelp(h.child, { request: { id, missing: 'base', supply: { ...candidate, path: 'other' } } })).toThrow()
  const replacement = structuredClone(h.row.snapshot!)
  replacement.help!.sequence++
  Object.assign(replacement.help!.requests[0]!, { sequence: 2, revision: 2, supply: { ...candidate, path: 'other' } })
  expect(() => verifyHelpSnapshot(h.row, replacement)).toThrow()
})

it('rejects missing host or wider source, stale receiving assignment, revoked child capability and paused parent before launch', async () => {
  const h = fixture(), adapter = h.host.supplyAction!
  h.host.supplyAction = undefined
  await expect(h.owner.requestSupplyAction(h.card)).rejects.toThrow()
  h.host.supplyAction = adapter
  h.scope.path = 'another'
  await expect(h.owner.requestSupplyAction(h.card)).rejects.toThrow()
  h.scope.path = 'base.txt'
  h.row.snapshot!.assignmentId = 'new'
  await expect(h.owner.requestSupplyAction(h.card)).rejects.toThrow()
  h.row.snapshot!.assignmentId = 'receiver'
  h.access.tools = []
  await expect(h.owner.requestSupplyAction(h.card)).rejects.toThrow()
  h.access.tools = ['read']
  h.access.paused = true
  await expect(h.owner.requestSupplyAction(h.card)).rejects.toThrow()
  expect(h.execute).not.toHaveBeenCalled()
})

it('fences forged action ids, concurrent attempts, cancellation during host inspection and incorrect digests', async () => {
  const h = fixture()
  const result = { data: committed.toString('base64'), size: committed.length, sha256: hash(committed) }
  const gate = Promise.withResolvers<typeof result>()
  h.execute.mockImplementationOnce(() => gate.promise).mockResolvedValueOnce({ ...result, sha256: hash(edited) })
  const first = h.owner.requestSupplyAction(h.card), action = h.execute.mock.calls[0]![0]
  for (const change of [{ id: 'other' }, { instanceId: 'other' }, { path: 'other' }, { childAssignmentId: 'other' }, { revision: 2 }]) {
    expect(() => h.owner.authorizeSupplyAction({ ...action, ...change })).toThrow()
    expect(() => readPendingSupplyAction(h.reader, { ...action, ...change })).toThrow()
  }
  expect(readPendingSupplyAction(h.reader, action)).toEqual(action)
  await expect(h.owner.requestSupplyAction(h.card)).rejects.toThrow(/正在/)
  h.row.stopped = true
  h.host.save(h.row)
  expect(() => readPendingSupplyAction(h.reader, action)).toThrow()
  gate.resolve(result)
  await expect(first).rejects.toThrow()
  h.row.stopped = false
  await expect(h.owner.requestSupplyAction(h.card)).rejects.toThrow(/不符/)
  expect(h.inspect).not.toHaveBeenCalled()
  expect(h.row.commands).toEqual({})
})

it('preserves interrupted attempts across owner replacement and ignores late bytes from the superseded attempt', async () => {
  const h = fixture()
  const result = { data: committed.toString('base64'), size: committed.length, sha256: hash(committed) }
  const gate = Promise.withResolvers<typeof result>()
  h.execute.mockImplementationOnce(() => gate.promise).mockResolvedValueOnce(result)
  const old = h.owner.requestSupplyAction(h.card)
  await h.restart().resolveWithSupply(h.args)
  gate.resolve(result)
  await expect(old).rejects.toThrow()
  expect(h.inspect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attempt: 2 }), committed)
  const journal = String(h.store.db.prepare("SELECT value FROM kv WHERE key LIKE 'process-delegation:supply-action:%'").get()!.value)
  expect(JSON.parse(journal)).toMatchObject([{ status: 'interrupted' }, { status: 'verified' }])
})

it('rolls back the original routing command on participant or stage refusal before dispatching a supply task', async () => {
  const h = await startRuntime()
  onTestFinished(h.stop)
  const router = new ScopedRouter(h.runtime.store, 'root')
  const tools = (h.runtime as unknown as { toolHost: MainToolsHost }).toolHost
  // Router decisions use the Engine's committed selection, including parallel targets.
  const executor = new DelegationExecutor({ instanceId: 'root', workerTools: ['read'],
    delegationTargets: ['qa', 'product'].map(instanceId => ({
      instanceId, organizationName: instanceId, description: instanceId, tools: ['read'] })),
  }, h.runtime.store, h.runtime.engine, vi.fn(), () => false, () => true)
  h.runtime['options'].prepareTicket = ticket => {
    executor.bindInitialTargets(ticket)
    return ticket
  }
  for (const [id, text] of [['101', '只读查看材料'], ['102', '先准备方案，再修改材料']] as const) {
    const trigger = feishu(id, '@bot ' + text)
    h.runtime.receive(trigger)
    await h.runtime.idle()
    const result = router.begin({ workRef: id, requestId: id, task: { text, planFirst: id === '102' }, text })
    if (result.state !== 'run') throw new Error('Expected a fresh request')
    const { request } = result
    let stage: 'execution' | 'planning' = 'execution'
    const host: MainToolsHost = { ...tools, scopedRouter: router,
      routerRequest(sessionId, owner) {
        expect(sessionId).toBe(request.sessionId)
        expect(owner).toEqual({ triggerId: trigger.id })
        return { ...request, stage }
      },
      selectTarget(id, target, apply) { executor.select(id, target); return apply() } }
    const route = mainTools(host, { id: SessionId(request.sessionId) }).find(tool => tool.name === 'orchestrator_route')!
    const accept = (parallel = false) => route.execute(route.schema.parse({ decisions: [{
      kind: 'accept', trigger_id: trigger.id, title: text, acknowledgement: '收到，核对材料。', worktree_name: 'verify-material',
      ...(parallel ? { target_instance_ids: ['qa', 'product'] } : { target_instance_id: 'qa' }),
    }] }), new AbortController().signal)
    const count = h.runtime.store.tickets.list().length
    await expect(accept(id === '101')).resolves.toMatchObject({ results: [{ refused: expect.stringMatching(id === '101' ? /一个部门/ : /先准备方案/) }] })
    expect(h.runtime.store.tickets.list()).toHaveLength(count)
    expect(h.runtime.store.triggers.disposition(trigger.id)?.decisionId).toBeUndefined()
    expect(router.isActive(request)).toBe(true)
    expect(router.decisionLedger.forWork(id)).toEqual([])
    stage = request.riskProfile.firstStage
    // A refresh must not silently use the newer authorization in the original invocation.
    const original = host.routerRequest!
    host.prepareTarget = async () => { host.routerRequest = () => ({ ...request, stage, routerRequestSeq: request.routerRequestSeq + 1 }) }
    await expect(accept()).resolves.toMatchObject({ results: [{ refused: expect.stringContaining('分派请求已改变') }] })
    expect(h.runtime.store.tickets.list()).toHaveLength(count)
    host.routerRequest = original
    delete host.prepareTarget
    await expect(accept()).resolves.toMatchObject({ results: [{ decision: 'accept' }] })
    expect(h.runtime.store.tickets.list()).toHaveLength(count + 1)
    expect(router.decisionLedger.forWork(id)).toMatchObject([{ kind: 'dispatch', outcome: 'accepted', stage, targets: ['qa'] }])
  }
})

it('permits relay settlement during file staging and fences new incoming messages or a revised report', async () => {
  const h = await startRuntime()
  onTestFinished(h.stop)
  const tools = (h.runtime as unknown as { toolHost: ExecutorToolsHost }).toolHost
  for (const change of ['input', 'report', 'revision', 'settled'] as const) {
    const { ticket } = await h.acceptedTicket(feishu(change, '@bot 核对材料'))
    if (change === 'revision') ticket.assignments[0]!.execution ??= { disposition: 'active', revision: 1, attempts: 0, turnPurpose: 'work' }
    ticket.assignments[0]!.report = { state: 'blocked', summary: 'waiting for material', at, routerRelay: { id: 'relay', pending: true } }
    ticket.delivery = { at, error: 'retrying' }
    ticket.undelivered = ['outgoing']
    h.runtime.store.tickets.save(ticket)
    const stage = async () => {
      await Promise.resolve()
      const current = h.runtime.store.tickets.get(ticket.id)!
      const report = current.assignments[0]!.report!
      report.routerRelay!.pending = false
      delete current.delivery
      current.undelivered = []
      if (change === 'input') current.inputs.push({ id: 'new', kind: 'trigger', triggerId: 'another', at, human: true })
      if (change === 'report') report.summary = 'new evidence'
      if (change === 'revision') current.assignments[0]!.execution!.revision++
      h.runtime.store.tickets.save(current)
      return {}
    }
    const host = { ...tools, reportArtifacts: Object.assign(() => '', { stage }) }
    const report = executorTools(host, ticket).find(tool => tool.name === 'orchestrator_report')!
    const response = report.execute(report.schema.parse({ state: 'ready', summary: 'verified' }), new AbortController().signal)
    if (change === 'settled') await expect(response).resolves.toMatchObject({ reported: true, terminal_completion: { outcome: 'completed' } })
    else await expect(response).rejects.toThrow(/新的消息或进展/)
  }
})

it('awaits the authenticated parent inspection through DelegationExecutor before sending a source reply', async () => {
  const h = fixture('git_read')
  const missingMaterial = vi.fn(() => null)
  const executor = new DelegationExecutor({ instanceId: 'root', workerTools: ['read'], delegationTargets: [...h.host.targets()],
    supplyAction: h.host.supplyAction, missingMaterial }, h.store, h.host.engine, vi.fn(), () => false, () => true)
  executor.enableHelp(h.host.sessions)
  const ticket = h.store.tickets.get('ticket')!
  ticket.assignments[0]!.executionTarget = 'local'
  h.store.tickets.save(ticket)
  await expect(executor.resolveHelp(h.args)).rejects.toThrow(/读取权限已失效/)
  expect(h.execute).not.toHaveBeenCalled()
  expect(h.inspect).not.toHaveBeenCalled()
  expect(executor.list()[0]?.commands).toEqual({})

  ticket.assignments[0]!.executionTarget = 'qa'
  h.store.tickets.save(ticket)
  const inspection = Promise.withResolvers<void>()
  const execute = h.execute.getMockImplementation()!
  h.execute.mockImplementationOnce(async (...args) => { await inspection.promise; return execute(...args) })
  const resolution = executor.resolveHelp(h.args)
  expect(h.execute).toHaveBeenCalledOnce()
  expect(h.inspect).not.toHaveBeenCalled()
  expect(executor.list()[0]?.commands).toEqual({})
  inspection.resolve()
  const reply = await resolution
  expect(h.inspect).toHaveBeenCalledOnce()
  expect(missingMaterial).toHaveBeenCalled()
  expect(reply.action).toBe('source')
  expect(Object.values(executor.list()[0]!.commands)).toHaveLength(1)
  expect(await executor.resolveHelp(h.args)).toEqual(reply)
  expect(h.execute).toHaveBeenCalledOnce()
})
