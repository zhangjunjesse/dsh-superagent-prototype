import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { MasterAssessor } from '../src/app/assessment.ts'
import { Effects } from '../src/app/effects.ts'
import { DecisionLedger } from '../src/app/scoped-router.ts'
import { sourceContextOf } from '../src/app/source-context.ts'
import { Store } from '../src/app/store.ts'
import { Engine, type Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { settingsPolicy } from '../src/policy.ts'
import type { DelegationEnvelope } from '../src/process-runtime/delegation-contract.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { feishuKind, feishuTrigger } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { issueTrigger } from '../src/sources/github-trigger.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testDeployment } from './fixtures/deployment.ts'

const disposers: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose() })

function setup(options: { standalone?: boolean; github?: boolean; feishu?: boolean; child?: boolean; wait?: Promise<void> }) {
  const dir = mkdtempSync(join(tmpdir(), 'external-admission-')), store = new Store(join(dir, 'core.sqlite'))
  store.saveSettings({ sources: { github: { enabled: !!options.github },
    feishu: { enabled: !!options.feishu, config: { directMessages: true } } },
    policy: { sources: { github: { allowed: [{ id: 'alice' }] }, feishu: { allowed: [{ id: 'ou_alice' }] } } } })
  const sources = new SourceRegistry(() => store.settings())
  sources.register(githubKind)
  sources.register(feishuKind)
  const deployment = testDeployment(), commands = new Commands(() => deployment, {}, new AbortController().signal)
  const effects = new Effects(store, new HealthBoard())
  const start = vi.fn(), outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }
  const cards: Record<string, unknown>[] = []
  let engine!: Engine, inbound!: InboundDelegations
  const assessor = new MasterAssessor({
    get engine() { return engine }, commands, deployment, effects, settings: () => store.settings(),
    paused: () => false, threadContext: trigger => sources.threadContext(trigger),
    deliver: async (_id, text) => { cards.push(JSON.parse(text)) },
    candidateCard: async candidate => {
      await options.wait
      return { trigger_id: candidate.triggers[0]!.id, source: candidate.triggers[0]!.source }
    },
  })
  engine = new Engine({ repo: store, policy: () => settingsPolicy(store.settings(), sources), assessor, outbox,
    executor: { start, stop: vi.fn(), deliver: vi.fn() },
    scope: options.standalone ? sources : { scope: input => input.source === 'delegation' && inbound.listens(input.meta)
      ? { listened: true, observed: false } : sources.scope(input) },
    delegation: options.standalone ? undefined : { authorize: trigger => inbound.authorize(trigger), revalidate: mandate => inbound.revalidate(mandate) },
  })
  const prepare = vi.fn(async (id, _text, invocation) => {
    inbound.prepare(id, '已核对原始请求。', invocation)
    return { status: 'complete' as const, text: '' }
  })
  if (!options.standalone) {
    inbound = new InboundDelegations({ instanceId: 'leaf', allowedParents: ['parent'], workerTools: ['read'],
      delegationTargets: options.child ? ['child'] : [] }, store, engine, { prepare, cancel: vi.fn() })
    inbound.bindAssessor(assessor, sources)
  }
  effects.start()
  const receive = vi.fn((trigger: Trigger) => {
    const result = engine.receive(trigger)
    engine.evaluateDue()
    return result
  })
  const context = (kind: typeof githubKind | typeof feishuKind) => sourceContextOf({ store, commands, engine, deployment, sources,
    ready: Promise.resolve(), configured: () => true, receive, outbox }, kind)
  disposers.push(async () => {
    await inbound?.close()
    await effects.drain()
    assessor.stop()
    store.close()
    rmSync(dir, { force: true, recursive: true })
  })
  return { inbound, store, engine, context, cards, start, effects, receive, prepare }
}

function request(text = '只读检查任务'): DelegationEnvelope {
  return { sourceInstanceId: 'parent', request: { commandId: 'submit', operation: 'submit', delegationId: 'task',
    targetInstanceId: 'leaf', tools: ['read'], text, path: ['parent'], parentAssignmentId: 'assignment',
    parentDecisionId: 'decision', parentTicketId: 'ticket', taskContext: { scope: text, assignment: text,
      strength: 'explicit', source: { kind: 'jarvis', triggerId: 'source', human: true, actor: { source: 'jarvis', id: 'alice' },
        text, at: new Date(0).toISOString(), origin: { deploymentId: 'deployment', principalId: 'alice',
          conversationId: 'chat', userMessageId: 'turn', originalMessage: text } } } } }
}

it.each(['github', 'feishu'] as const)('keeps the real standalone %s intake, authority and pending assessment', async source => {
  const f = setup({ standalone: true, github: true, feishu: true })
  const trigger = source === 'github' ? issueTrigger({ number: 7, title: '核对清单', body: '@bot 只读检查',
    created_at: new Date(0).toISOString(), html_url: 'https://github.com/acme/demo/issues/7', user: { login: 'alice' } }, 'bot')
    : feishuTrigger({ message_id: 'om_original', chat_id: 'oc_chat', chat_type: 'p2p', sender_id: 'ou_alice',
      sender_type: 'user', content: '只读核对清单', create_time: '1700000000000' }, 'ou_bot', 'cli_bot')!
  Object.assign(trigger.meta, { requirementRef: 'forged', delegationId: 'forged', via: 'delegation' })
  const sourceContext = f.context(source === 'github' ? githubKind : feishuKind)
  expect(await sourceContext.receive(trigger)).toBe('stored')
  await f.effects.idle('assessment')
  expect(f.receive).toHaveBeenCalledWith(trigger)
  expect(f.cards).toEqual([{ kind: 'candidate', source, trigger_id: trigger.id }])
  const candidate = f.engine.candidate(trigger.id)!
  expect(candidate.thread.evaluating?.delivered).toBeTruthy()
  expect(candidate.thread.evaluating?.basis.via).not.toBe('delegation')
  expect(f.start).not.toHaveBeenCalled()
  expect(await sourceContext.receive(trigger)).toBe('duplicate')
  expect(f.engine.candidate(trigger.id)?.evalId).toBe(candidate.evalId)
  expect(() => sourceContext.receive({ ...trigger, source: 'delegation' })).toThrow(/消息来源/)
  expect(f.store.tickets.list()).toHaveLength(0)
})

it.each([{ github: true }, { feishu: true }, { child: true }])('requires full judgment when configured with %o', async options => {
  const f = setup(options)
  const input = request()
  expect((await f.inbound.receive(input)).status).toBe('pending')
  f.inbound.tick()
  await f.inbound.idle(input.request.delegationId)
  f.engine.evaluateDue()
  await f.effects.idle()
  expect(f.prepare).toHaveBeenCalledOnce()
  expect(f.cards).toEqual([expect.objectContaining({ kind: 'candidate', source: 'delegation' })])
  expect(f.store.tickets.list()).toHaveLength(0)
})

it('rechecks external intake after an asynchronous catalog lookup', async () => {
  const pause = Promise.withResolvers<void>()
  const f = setup({ wait: pause.promise })
  const pending = f.inbound.receive(request())
  try {
    await vi.waitFor(() => expect(f.inbound.pendingAdmissionJobs()).toContain('task'))
    const settings = f.store.settings()
    settings.sources.github!.enabled = true
    f.store.saveSettings(settings)
  } finally { pause.resolve() }
  expect((await pending).status).toBe('pending')
  await f.effects.idle()
  expect(f.cards).toHaveLength(1)
  expect(f.start).not.toHaveBeenCalled()
  expect(f.inbound.pendingAdmissionJobs()).toEqual([])
})

it('leaves an explicit request for a plan to the router, even on an otherwise eligible leaf', async () => {
  const f = setup({})
  expect((await f.inbound.receive(request('只读检查，先出方案。'))).status).toBe('pending')
  await f.effects.idle()
  expect(f.cards).toEqual([expect.objectContaining({ risk_profile: expect.objectContaining({ firstStage: 'planning' }) })])
  expect(f.start).not.toHaveBeenCalled()
})

it.each(['accept', 'ignore'] as const)('records an ordinary %s in the same transaction as the router decision', async kind => {
  const f = setup({ child: true }), input = request()
  await f.inbound.receive(input)
  f.inbound.tick()
  await f.inbound.idle(input.request.delegationId)
  f.engine.evaluateDue()
  await f.effects.idle()
  const trigger = f.store.triggers.byCommand('delegation', input.request.commandId)!
  const ledger = new DecisionLedger(f.store, 'leaf')
  const decide = () => f.engine.decide(trigger.id, kind === 'ignore' ? { kind, reason: '这次不执行。' }
    : { kind, title: '核对清单', scope: '只读核对', reason: '按要求核对。' })
  expect(() => f.store.atomic(() => {
    decide()
    expect(ledger.forWork('task')).toHaveLength(1)
    throw new Error('rollback')
  })).toThrow('rollback')
  expect(ledger.forWork('task')).toEqual([])
  const original = decide()
  expect(decide()).toEqual(original)
  expect(ledger.forWork('task')).toEqual([expect.objectContaining({
    kind: 'dispatch', outcome: kind === 'accept' ? 'accepted' : 'rejected', id: original.id,
  })])
})
