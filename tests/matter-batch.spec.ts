/** Real project and execution stores, controlled native decisions and isolated business jobs. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'
import { UserContextSchema, type GatewayEvent, type MatterRequirements } from '../src/jarvis-gateway/contracts.ts'
import { acceptOriginalReview, controlledNative, routeOriginal } from './fixtures/native-ports.ts'
import { browserObservations, browserStep } from './fixtures/business-observations.ts'

const modules = async () => {
  const { Store } = await import(new URL('../jarvis/store.mjs', import.meta.url).href)
  const { JarvisGateway } = await import(new URL('../jarvis/dsh/gateway.mjs', import.meta.url).href)
  const { resolveContextTagsSnapshotSync } = await import(new URL('../jarvis/context-tags.mjs', import.meta.url).href)
  const matters = await import(new URL('../jarvis/projects-matters.mjs', import.meta.url).href)
  return { Store, JarvisGateway, resolveContextTagsSnapshotSync, ...matters }
}
const directive = (matterId: string, status = 'done') => ({
  assistant: ['```jarvis-matter', JSON.stringify({ op: 'update', status, matterId }), '```'].join('\n'),
})

it.each([2, 8])('binds %i matters to one order and validates each independently across retry, restart and rejection', async count => {
  const { Store, JarvisGateway, mutateMatter, mutateProject, resolveContextTagsSnapshotSync,
    getMatterById, extractAndApplyMatterUpdate, executeProjectTool, projectWriteToolName, requirementReceiptFor, matterRequirements } = await modules()
  const dir = mkdtempSync(join(tmpdir(), 'batch-check-')), workspace = join(dir, 'work'), db = join(dir, 'chat.sqlite')
  mkdirSync(workspace)
  let store = new Store(db)
  const revision = () => store.setting('projects-matters').revision
  const { conversationId, generation, dshSessionId } = store.initializeSessionBinding()
  const projectId = 'proj-reminder', user = '请批量承接提醒需求'
  const ids = Array.from({ length: count }, (_, i) => 'reminder-' + i)
  const first = ids[0]!, last = ids.at(-1)!
  const read = (id: string) => getMatterById(store, id).matter
  const traces = new Map<string, string>(), calls = new Map<string, number>()
  let verified = false
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    const card = JSON.parse(turn.text)
    if (turn.policy.role !== 'orchestrator') {
      await turn.tool('orchestrator_report', { state: 'ready', summary: '检查完成' })
    } else if (card.kind === 'candidate') await routeOriginal(turn, 'Check the requested entries')
    else if (card.kind === 'result_review') {
      await expect(acceptOriginalReview(turn)).rejects.toThrow(last)
      await expect(acceptOriginalReview(turn, '均已完成')).rejects.toThrow(/生产实测/)
      const lines = [...traces.values()].reverse().join('\n')
      await expect(acceptOriginalReview(turn, lines.replace('home', 'admin'))).rejects.toThrow(/生产实测/)
      await acceptOriginalReview(turn, lines)
      verified = true
    }
  })
  const node = createProcessRuntime({ instanceId: 'root', organizationName: 'root', brainName: 'root', stateDir: join(dir,'engine'),
    workspace, model: { provider: 'controlled', model: 'fixture' }, workerTools: ['read'], maxWorkers: 1 }, {
    async run() { throw new Error('No chat') }, async cancel() {}, async authorizePull() { throw new Error('No transfer') },
    async businessEvidence(query) {
      const { matterId, plan } = query.requirements
      calls.set(matterId, (calls.get(matterId) ?? 0) + 1)
      if (matterId === last && calls.get(last) === 1) throw new Error('one unavailable job')
      const data = browserObservations(query, query.producers[0]!, plan!.checks)
      Object.assign(data.jobs[0]!, { environment: 'release-1', production: true })
      const { role, entry, action, version, observed, evidence } = data.jobs[0]!.operations[0]!
      traces.set(matterId, '生产实测 ' + JSON.stringify({ matterId, role, entry, action, version, observed, evidence }))
      return data
    },
  }, { native: native.native })
  try {
    await mutateProject(store, { revision: revision(), action: 'create', id: projectId, name: '提醒' })
    for (const id of ids) await mutateMatter(store, { revision: revision(), action: 'create', id, projectId,
      title: '提醒' + id, scope: '从首页操作' + id, targetMilestone: '更新生产', acceptanceCriteria: '入口' + id, status: 'plan' })
    await mutateMatter(store, { revision: revision(), action: 'batch_dispatch', ids })
    const tags = ['proj:' + projectId, ...ids.map(id => 'matter:' + id)]
    const turn = { ...resolveContextTagsSnapshotSync(store, tags), user, conversationId, id: 'turn', source: 'user', requestId: 'request', generation, dshSessionId,
      createdAt: new Date().toISOString(), gatewayReceipts: [] as { requirementScopes: unknown[] }[] }
    const businessPlan = (q: MatterRequirements) => ({ requirementsRevision: q.requirementsRevision,
      productionTarget: { environment: 'release-1', production: true },
      productionCheckId: q.requiredChecks[0], checks: [{ ...browserStep, instanceId: 'root', id: q.requiredChecks[0] }] })
    const service = { submit: (input: unknown, origin: unknown) => node.gatewayRequest({ operation: 'submit', input, origin }) }
    const runtime = { ctx: { get: () => service }, store, config: { systemManagement: { businessPlan } },
      active: { kind: 'user', turn, lease: {} }, assertLease() {}, allowed: () => true }
    store.addTurn(turn)
    const gw = new JarvisGateway(runtime)
    const context = UserContextSchema.parse(gw.extractUserContext(turn))
    expect(context.requirementsBatch?.map(item => item.matterId)).toEqual(ids)
    expect(context.requirementsBatch?.map(item => item.requiredChecks[0])).toEqual(ids.map(id => '入口' + id))
    const agent = { id: dshSessionId, session: { snapshotEvents: () => [
      { type: 'turn/start' }, { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: turn.requestId } } },
    ] } }
    const input = { operation: 'new', request: { quote: user, summary: user } }
    const { workRef, status } = await gw.submit(agent, input)
    expect(status).toBe('queued')
    expect((await gw.submit(agent, input)).status).toBe('replayed')
    expect(turn.gatewayReceipts).toHaveLength(1)
    expect(turn.gatewayReceipts[0]!.requirementScopes).toHaveLength(count)
    extractAndApplyMatterUpdate(store, { kind: 'user', contextTags: turn.contextTags, conversationId, userText: user,
      gatewayReceipts: turn.gatewayReceipts, turn: { assistant: '已交办' } })
    for (const id of ids) expect(read(id).activeWorkRef).toBe(workRef)
    let event!: GatewayEvent, progress!: GatewayEvent
    await vi.waitFor(async () => {
      const results = await node.gatewayRequest({ operation: 'events', conversationId }) as { items: GatewayEvent[] }
      expect(native.errors).toEqual([])
      expect(verified).toBe(true)
      progress = results.items.find(row => row.businessProgress)!
      expect(progress?.businessProgress).toHaveLength(count)
      event = results.items.find(row => row.kind === 'result')!
      expect(event?.verifications).toHaveLength(count)
    }, { timeout: 8000 })
    expect(calls.size).toBe(count)
    const send = (row: GatewayEvent) => extractAndApplyMatterUpdate(store, { kind: 'background', workRefs: [workRef],
      deliveryEvents: [row], conversationId, turn: directive(first) })
    expect(calls.get(first)).toBe(1)
    expect(calls.get(last)).toBe(2)
    send(progress)
    expect(read(first).shortSub).toContain('已核实')
    expect(read(last).shortSub).toContain('等待补测')
    expect(read(first).actionType).toBeNull()
    const reordered = [...event.verifications!].reverse()
    send({ ...event, verifications: reordered.filter(verdict => verdict.matterId !== last) })
    expect(read(last).actionType).toBe('clarify')
    expect(read(first).actionType).toBe('accept')
    send({ ...event, verifications: reordered })
    store.close()
    store = new Store(db)
    for (const id of ids) {
      expect(read(id).verification?.matterId).toBe(id)
      expect(read(id).actionType).toBe('accept')
    }
    const chat = (userText: string, reply: object) => extractAndApplyMatterUpdate(store, { kind: 'user', conversationId,
      userText, turn: reply, contextTags: [{ kind: 'matter', matterId: first }] })
    chat('现在进展如何？', directive(first))
    expect(read(first).actionType).toBe('accept')
    if (count === 8) await mutateMatter(store, { revision: revision(), id: first, action: 'accept_done' })
    const rejection = '打回修改：补测首页'
    // Gateway submission precedes the completion of the chat turn. It must bind the upcoming revision.
    runtime.store = store
    const again = gw.extractUserContext({ conversationId, user: rejection, contextTagIds: ['matter:' + first], selectedWorkRef: workRef })?.requirements
    expect(again?.rework.reason).toBe('补测首页')
    expect(again.requirementsRevision).not.toBe(context.requirementsBatch![0]!.requirementsRevision)
    extractAndApplyMatterUpdate(store, { kind: 'user', conversationId, userText: rejection,
      contextTags: [{ kind: 'matter', matterId: first }], turn: { assistant: '已收到', selectedWorkRef: workRef },
      gatewayReceipts: [{ workRef, operation: 'append', ...requirementReceiptFor(again) }] })
    expect(matterRequirements(read(first), store.setting('projects-matters').value.projects[0]).requirementsRevision).toBe(again.requirementsRevision)
    expect(read(first).status).toBe('active')
    store.close()
    store = new Store(db)
    chat('现在进展如何？', directive(first, 'cancelled'))
    await expect(executeProjectTool(store, projectWriteToolName, { op: 'mark_done', id: first },
      { userTurn: { conversationId, contextTagIds: ['matter:' + first], user: '已经完成了吗？' } })).rejects.toThrow(/明确/)
    send(event)
    expect(read(first).status).toBe('active')
    expect(read(last).actionType).toBe('accept')
    const reportRef = 'b'.repeat(32)
    send({ ...event, reportRef, verifications: reordered.map(v => ({ ...v, reportRef })) })
    expect(read(first).actionType).not.toBe('accept')
    expect(read(last).actionType).toBe('accept')
    const revised = structuredClone(reordered)
    for (const v of revised) {
      v.reportRef = reportRef
      if (v.matterId !== first) continue
      v.requirementsRevision = again.requirementsRevision
      v.plan = again.plan
    }
    send({ ...event, reportRef, verifications: revised })
    expect(read(first).actionType).not.toBe('accept')
    const check = revised.find(v => v.matterId === first)!.checks[0]!
    const next = { ...event, reportRef, verifications: revised, text: event.text.replace(check.evidence, 'new-trace') }
    check.evidence = 'new-trace'
    send(next)
    expect(read(first).actionType).not.toBe('accept')
    check.jobId = 'new-job'
    check.requestRef = 'new-request'
    check.responseRef = 'new-response'
    send(next)
    expect(read(first).verification?.reportRef).toBe(reportRef)
    send(event)
    expect(read(first).verification?.reportRef).toBe(reportRef)
    expect(read(last).actionType).toBe('accept')
    expect(read(last).verification?.reportRef).toBe(event.reportRef)
    await mutateMatter(store, { revision: revision(), id: first, action: 'accept_done' })
    expect(read(first).status).toBe('done')
  } finally { await node.close(); store.close(); rmSync(dir, { recursive: true, force: true }) }
}, 20000)
