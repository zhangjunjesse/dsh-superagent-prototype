import { describe, expect, it, vi } from 'vitest'
import { delegationWithHostMaterials } from './fixtures/authorized-materials.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Store } from '../src/app/store.ts'
import { Engine, latestAssignment, type Policy } from '../src/core/index.ts'
import { DelegationTaskContextSchema, delegationSourceInputText, delegationSourceOf, delegationSourceText, delegationTaskCard } from '../src/sources/delegation-context.ts'
import { triggerFor } from '../src/jarvis-gateway/source.ts'
import { userAuthorizationFields } from '../src/executor/dsh.ts'
import { preparationInvocation, preparationLaunch, preparationText } from '../src/process-runtime/delegation-preparation.ts'
import { DelegationRequestSchema } from '../src/process-runtime/delegation-contract.ts'
import type { Trigger } from '../src/core/index.ts'

const source = { triggerId: 'human-answer', kind: 'jarvis', actor: { source: 'jarvis', id: 'actual-user' },
  human: true, at: '2026-11-27T06:29:33Z', text: '选‘已结束’。办理中的规则照旧。' }
const evidence = { instanceId: 'group', ticketId: 'original-ticket', decisionId: 'original-decision', inputId: 'actual-input',
  commandId: 'actual-command', operation: 'append', source }
const context = { scope: 'Original request only; final choice remains with the user.', strength: 'explicit', assignment: '',
  source: { ...source, triggerId: 'original', text: 'Compare the two options first; wait for my choice.' }, sourceInputs: [evidence] }
const request = { targetInstanceId: 'management', delegationId: 'bound-delegation', parentTicketId: 'original-ticket',
  parentAssignmentId: 'original-assignment', parentDecisionId: 'original-decision', operation: 'submit', commandId: 'submit',
  text: 'Prepare the requirements.', tools: ['read'], path: ['group'], taskContext: context }

describe('verified real-user input material on a fixed delegation', () => {
  it('offers paged reads without exposing the reply before admission', () => {
    const text = preparationText(DelegationRequestSchema.parse(request))
    expect(text).not.toContain(source.text)
    expect(JSON.parse(text)).toMatchObject({ source_inputs: [{ origin_input_id: evidence.inputId,
      read: { tool: 'delegation_context_read', section: 'input', inputIndex: 0, limit: 8000 } }] })
  })

  it('budgets escaped text across the full card, keeps readers and rejects copied legacy frames', () => {
    const invocation = preparationInvocation(request.delegationId, 1)
    const render = (text: string) => preparationText(DelegationRequestSchema.parse({ ...request, taskContext: { ...context,
      sourceInputs: [{ ...evidence, source: { ...source, text } }] } }), () => ({ handle: 'view', chars: 4 }), undefined, invocation)
    const small = render(source.text), input = JSON.parse(small).source_inputs[0]
    expect(input.text).toBe(delegationSourceInputText(DelegationTaskContextSchema.parse(context).sourceInputs![0]!))
    expect(input.text.length).toBe(input.chars)
    expect(JSON.parse(preparationText(DelegationRequestSchema.parse({ ...request, taskContext: undefined, text: small }),
      undefined, undefined, invocation))).toEqual({ title: small })
    expect(small.length).toBeLessThanOrEqual(7800)
    const large = JSON.parse(render('"'.repeat(4000)))
    expect(large).toMatchObject({ inlineCardComplete: true, inlineContextComplete: false,
      assignment: { preferred: { handle: 'view' } }, source_inputs: [{ read: { inputIndex: 0, section: 'input' } }] })
    expect(large).not.toHaveProperty('inlineBinding')
    for (const reader of [large.source, large.assignment, ...large.source_inputs]) expect(reader).not.toHaveProperty('text')
  })

  it.each([1890, 8200])('keeps the recovery card within one page for a %i-character assignment', length => {
    const assignment = 'a'.repeat(length)
    const card = preparationText(DelegationRequestSchema.parse({ ...request, taskContext: { ...context, assignment } }),
      undefined, undefined, preparationInvocation(request.delegationId, 1))
    expect(card.length).toBeLessThanOrEqual(7800)
    const parsed = JSON.parse(card)
    expect(parsed.inlineCardComplete).toBe(true)
    expect(parsed.inlineContextComplete).toBe(length === 1890)
    expect(parsed.assignment.text).toBe(length === 1890 ? assignment : undefined)
    expect(parsed.assignment.read).toMatchObject({ section: 'assignment', limit: 8000 })
  })

  it('snapshots an applied user choice on the first assignment before its child is created, without treating a model note as a choice', () => {
    const directory = mkdtempSync(join(tmpdir(), 'delegation-source-input-')), store = new Store(join(directory, 'core.sqlite'))
    try {
      const policy: Policy = { version: 'test-policy', paused: false, evalTimeoutMs: 60000,
        gate: trigger => trigger.human ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } }
          : { admissible: false, reason: 'not_human' }, revalidate: () => true, admitsInferred: () => false }
      const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
        assessor: { request: vi.fn(), release: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
        outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined } })
      const original: Trigger = { id: 'original', source: 'jarvis', actor: source.actor, human: true, addressed: 'direct', at: source.at,
        threads: [{ source: 'jarvis', id: 'original' }], text: 'Compare first; I will choose later.', meta: {} }
      engine.receive(original)
      const accepted = engine.decide(original.id, { kind: 'accept', title: 'Requirements', scope: 'The original requirements only', reason: 'Actual user request.' })
      const ticket = store.tickets.get(accepted.ticketId!)!
      const answer: Trigger = { ...original, id: 'real-choice', threads: [{ source: 'jarvis', id: 'real-choice' }], text: source.text,
        dispatch: { operation: 'append', commandId: 'real-command', payloadHash: 'real-payload', expectedInitialRecipients: [],
          targetTicketId: ticket.id, controlPrecondition: { mandateDecisionId: ticket.decisionId } } }
      engine.receive(answer); engine.attach(ticket.id, answer.id)
      engine.note(ticket.id, 'A model says the user chose some other option.')
      const current = store.tickets.get(ticket.id)!, assignment = latestAssignment(current)!
      expect(current.assignments).toHaveLength(1)
      const proxy = delegationWithHostMaterials({ instanceId: 'group', workerTools: ['read'], delegationTargets: [{ instanceId: 'management',
        organizationName: 'Management', description: 'Prepare the bounded requirements', tools: ['read'] }] }, store, engine,
        async () => { throw new Error('This snapshot test never sends a remote request') }, () => false, () => true)
      proxy.select(original.id, 'management'); proxy.start(current, assignment)
      const request = proxy.list()[0]!.request
      expect(request.taskContext?.sourceInputs).toHaveLength(1)
      expect(request.taskContext?.sourceInputs?.[0]).toMatchObject({ instanceId: 'group', ticketId: current.id,
        decisionId: current.decisionId, source: { triggerId: answer.id, human: true, actor: source.actor, text: source.text } })
      expect(request.taskContext?.assignment).not.toContain('some other option')
      expect(DelegationRequestSchema.safeParse(request).success).toBe(true)
    } finally {
      store.close(); expect(resolve(dirname(directory))).toBe(resolve(tmpdir())); expect(basename(directory)).toMatch(/^delegation-source-input-/)
      rmSync(directory, { recursive: true, force: true })
    }
  })
  it('keeps an earlier accepted user choice distinct from the original source and the parent routing note', () => {
    const parsed = DelegationTaskContextSchema.parse(context)
    expect(parsed).toHaveProperty('sourceInputs', [evidence])
    const trigger: Trigger = { id: 'machine-trigger', source: 'delegation', actor: { source: 'delegation', id: 'group' },
      human: false, addressed: 'direct', threads: [{ source: 'delegation', id: 'machine-trigger' }], at: source.at,
      text: 'Prepare the requirements.', meta: { taskContext: parsed } }
    const card = delegationTaskCard(trigger)
    expect(card).toMatchObject({ source_inputs: [{ origin_instance_id: 'group', origin_ticket_id: 'original-ticket',
      actor: source.actor, human: true, chars: source.text.length, read: 'delegation/machine-trigger/input/0' }] })
    expect(card?.source_inputs?.[0]).not.toHaveProperty('decisionId')
    expect(trigger.human).toBe(false)
    expect(parsed.source.text).toBe(context.source.text)
  })

  it('rejects input material from an unrelated parent ticket or a changed decision binding', () => {
    expect(DelegationRequestSchema.safeParse(request).success).toBe(true)
    for (const invalid of [{ ticketId: 'other-ticket' }, { decisionId: 'other-decision' }, { instanceId: 'unrelated' }])
      expect(DelegationRequestSchema.safeParse({ ...request, taskContext: { ...context,
        sourceInputs: [{ ...evidence, ...invalid }] } }).success).toBe(false)
  })

  it('does not upgrade a department message to a human input or accept a command with changed quoted text', () => {
    expect(DelegationTaskContextSchema.safeParse({ ...context, sourceInputs: [{ ...evidence,
      source: { ...source, human: false, kind: 'delegation' } }] }).success).toBe(false)
    const control = { ...request, operation: 'append', commandId: 'append', text: source.text, inputContext: evidence }
    expect(DelegationRequestSchema.safeParse(control).success).toBe(true)
    expect(DelegationRequestSchema.safeParse({ ...control, text: 'Unrelated new authorization' }).success).toBe(false)
  })

  it('continues reading historical bindings without inventing missing user material', () => {
    const { sourceInputs: _unused, ...legacy } = context
    expect(DelegationRequestSchema.safeParse({ ...request, taskContext: legacy }).success).toBe(true)
    expect(DelegationTaskContextSchema.parse(legacy)).not.toHaveProperty('sourceInputs')
  })

  it('retains host-attested conversation generation and the full original message behind a paged read', () => {
    const originalMessage = 'Current real user message: ' + source.text + ' ' + 'Additional user context. '.repeat(200)
    const material = { ...evidence, source: { ...source, origin: { deploymentId: 'actual-deployment', principalId: source.actor.id,
      conversationId: 'actual-chat', userMessageId: 'actual-message', generation: 3, sessionId: 'actual-native-session', originalMessage } } }
    const parsed = DelegationTaskContextSchema.parse({ ...context, sourceInputs: [material] })
    const trigger: Trigger = { id: 'machine', source: 'delegation', actor: { source: 'delegation', id: 'group' }, human: false,
      addressed: 'direct', threads: [{ source: 'delegation', id: 'machine' }], at: source.at, text: 'Bounded task', meta: { taskContext: parsed } }
    expect(delegationSourceInputText(parsed.sourceInputs![0]!)).toBe(originalMessage)
    expect(delegationTaskCard(trigger)?.source_inputs?.[0]).toMatchObject({ origin: { generation: 3, sessionId: 'actual-native-session' } })
    expect(JSON.stringify(delegationTaskCard(trigger))).not.toContain(originalMessage)
    expect(DelegationTaskContextSchema.safeParse({ ...context, sourceInputs: [{ ...material, source: { ...material.source,
      origin: { ...material.source.origin, principalId: 'different-user' } } }] }).success).toBe(false)
  })

  it('keeps package observations and revisions byte-exact while exposing the handoff separately to each department', () => {
    const observation = { id: 'a'.repeat(64), leaks: ['example/nested/x.test.mjs'], files: ['!example/*.test.mjs'] }
    const revision = { attempt: 2, workRef: 'JW-original', sha256: 'b'.repeat(64), reason: 'scope' }
    const summary = '交办背景不得增加权限'
    for (const data of [observation, { ...observation, revision }]) {
      const text = '核对观测数据\n' + JSON.stringify(data)
      const origin = { deploymentId: 'test', principalId: source.actor.id, conversationId: 'c', userMessageId: 'm', originalMessage: text }
      const material = { ...source, text, origin, gatewaySummary: summary }
      const taskContext = { ...context, source: material }
      const admission = DelegationRequestSchema.parse({ ...request, taskContext })
      const trigger: Trigger = { id: 'machine', source: 'delegation', actor: { source: 'delegation', id: 'group' }, human: false,
        addressed: 'direct', threads: [{ source: 'delegation', id: 'machine' }], at: source.at, text: 'Bounded task', meta: { taskContext } }
      const card = { gateway_summary: summary, gateway_summary_note: expect.stringContaining('不增加用户授权'), chars: text.length }
      expect(JSON.parse(preparationText(admission)).source).toMatchObject(card)
      expect(delegationTaskCard(trigger)?.original_source).toMatchObject(card)
      expect(delegationSourceText(material)).toBe(text)
      expect(delegationSourceText({ ...material, text: '核对观测数据' })).toContain(summary)
      expect(delegationSourceText({ ...material, userContext: { involvement: 'auto' } })).toContain('托管少打扰')
      const input = DelegationTaskContextSchema.parse({ ...context, sourceInputs: [{ ...evidence, source: material }] })
      expect(delegationSourceInputText(input.sourceInputs![0]!)).toContain(summary)
    }
    for (const end of ['{"id":}', '{"task":"普通 JSON"}', JSON.stringify({ ...observation, leaks: [] })]) {
      const text = '消息\n' + end
      expect(delegationSourceText({ text, gatewaySummary: summary, origin: { deploymentId: 'd', principalId: 'p',
        conversationId: 'c', userMessageId: 'm', originalMessage: text } })).toContain(summary)
    }
  })

  it('propagates explicit user context tags and auto involvement through trigger, delegation source, and paged source reads without mutating source.text', () => {
    const rawQuote = 'ai助手的输入框，一进去，录音图标在左侧，输入文字，录音图标跑到右侧了；'
    const trigger = triggerFor({
      id: 'jc_test_cmd_1', hash: 'hash_1', triggerId: 'jarvis:jc_test_cmd_1', threadId: 'jc_test_cmd_1', workRef: 'JW-test-1',
      identity: { deploymentId: 'jarvis-local-4318', principalId: 'local-owner' },
      origin: {
        conversationId: 'conv-1', userMessageId: 'msg-1', text: rawQuote, at: '2026-12-14T15:19:35Z', source: 'user',
        generation: 7, sessionId: 'jarvis-sess-1',
        userContext: {
          tags: [
            { id: 'tag-bug', name: '解决BUG', categoryName: '任务类型', kind: 'custom', contextText: '明确BUG，按BUG处理' },
            { id: 'tag-prod', name: '推进到生产环境更新', categoryName: '处理方式', kind: 'custom', contextText: '直接推进到提交合并pr一直到上线' },
          ],
          involvement: 'auto',
          targetMilestone: '更新生产',
        },
      },
      operation: 'new', quote: rawQuote, summary: '交办摘要', references: [], receivedAt: '2026-12-14T15:21:09Z',
    })
    const authFields = userAuthorizationFields(trigger)
    expect(authFields).toHaveProperty('user_authorization')
    expect((authFields as { user_authorization: string }).user_authorization).toContain('推进到生产环境更新')
    expect((authFields as { user_authorization: string }).user_authorization).toContain('托管少打扰')

    const delegatedSource = delegationSourceOf(trigger)
    expect(delegatedSource.text).toBe(rawQuote)
    expect(delegatedSource.origin?.originalMessage).toBe(rawQuote)
    expect(delegationSourceText(delegatedSource)).toContain(rawQuote)
    expect(delegationSourceText(delegatedSource)).toContain('[用户显式附带授权与上下文]')
    expect(delegationSourceText(delegatedSource)).toContain('直接推进到提交合并pr一直到上线')
    expect(delegationSourceText(delegatedSource)).toContain('托管少打扰')

    const delegatedReq = DelegationRequestSchema.parse({
      ...request,
      taskContext: { scope: '修复录音图标跳动', strength: 'explicit', assignment: '统筹修复', source: delegatedSource },
    })
    const prep = preparationText(delegatedReq)
    const inline = preparationText(delegatedReq, undefined, undefined, preparationInvocation(request.delegationId, 1))
    expect(JSON.parse(inline).source.text).toBe(delegationSourceText(delegatedSource))
    expect(prep).not.toContain(rawQuote)
    expect(JSON.parse(prep).source).toMatchObject({ gateway_summary: '交办摘要', gateway_summary_note: expect.stringContaining('不增加用户授权') })
    expect(delegationSourceText(delegatedSource)).toContain('交办摘要')
    expect(delegationTaskCard({ ...trigger, source: 'delegation', human: false, meta: { taskContext: delegatedReq.taskContext } })
      ?.original_source).toMatchObject({ gateway_summary: '交办摘要', gateway_summary_note: expect.stringContaining('不增加用户授权') })
    const originalMessage = '保留取消，' + rawQuote + '只改图标'
    const excerpt = delegationSourceOf({ ...trigger, meta: { ...trigger.meta, originalMessage } })
    expect(delegationSourceText(excerpt)).toContain(originalMessage)
    expect(excerpt.text).toBe(rawQuote)
    const research = '[RSI-RESEARCH/' + 'a'.repeat(64) + ']'
    expect(delegationSourceOf({ ...trigger, text: research, meta: { ...trigger.meta, originalMessage: research } })).not.toHaveProperty('gatewaySummary')
    const followup = { ...evidence, source: { ...source, gatewaySummary: 'x'.repeat(500) } }
    const withInput = DelegationRequestSchema.parse({ ...request, taskContext: { ...context, sourceInputs: [followup] } })
    expect(preparationText(withInput)).not.toContain('x'.repeat(500))
    expect(delegationSourceInputText(withInput.taskContext!.sourceInputs![0]!)).toContain('x'.repeat(500))
    expect(JSON.parse(prep).source.user_authorization).toEqual({ tag_count: 2, involvement: 'auto', target_milestone: '更新生产' })

    // Long context tags keep involvement=auto and targetMilestone at the head and expose paged authorization read metadata
    const longTrigger = triggerFor({
      id: 'jc_test_cmd_long', hash: 'hash_long', triggerId: 'jarvis:jc_test_cmd_long', threadId: 'jc_test_cmd_long', workRef: 'JW-test-long',
      identity: { deploymentId: 'jarvis-local-4318', principalId: 'local-owner' },
      origin: {
        conversationId: 'conv-1', userMessageId: 'msg-long', text: rawQuote, at: '2026-12-14T15:19:35Z', source: 'user',
        userContext: {
          tags: [
            { id: 't1', name: '长上下文A', contextText: 'A'.repeat(2600) },
            { id: 't2', name: '长上下文B', contextText: 'B'.repeat(2600) },
          ],
          involvement: 'auto',
          targetMilestone: '更新生产',
        },
      },
      operation: 'new', quote: rawQuote, summary: '交办摘要', references: [], receivedAt: '2026-12-14T15:21:09Z',
    })
    const longFields = userAuthorizationFields(longTrigger) as {
      user_authorization: string
      user_authorization_chars?: number
      user_authorization_read?: string
    }
    expect(longFields.user_authorization.startsWith('[介入策略 · 托管少打扰 (involvement=auto)]')).toBe(true)
    expect(longFields.user_authorization).toContain('[目标交付阶段] 更新生产')
    expect(longFields.user_authorization_chars).toBeGreaterThan(4000)
    expect(longFields.user_authorization_read).toBe('trigger/jarvis:jc_test_cmd_long/authorization')
  })
})

it('keeps oversized preparation cards behind an active paged read without dropping the final input or preferred view', () => {
  const sourceInputs = Array.from({ length: 450 }, (_, i) => ({ ...evidence, inputId: 'input-' + i }))
  const full = preparationText(DelegationRequestSchema.parse({ ...request, taskContext: { ...context, sourceInputs } }),
    () => ({ chars: 2400, handle: 'verified' }))
  expect(full.length).toBeGreaterThan(100000)
  expect(JSON.parse(preparationLaunch(full)).card).toMatchObject({ chars: full.length, read: { section: 'card', limit: 32000 } })
  expect(JSON.parse(preparationLaunch(full))).toMatchObject({ inlineCardComplete: false, inlineContextComplete: false })
  expect(JSON.parse(full).source_inputs.at(-1).origin_input_id).toBe('input-449')
  expect(JSON.parse(full).assignment.preferred.handle).toBe('verified')
  expect(preparationLaunch('a'.repeat(100000))).toHaveLength(100000)
})
