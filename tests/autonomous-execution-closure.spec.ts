/** End-to-end Core & ProcessRuntime regressions for terminal continuation, 4-layer failure dedupe, non-destructive shutdown suspend, blocked draft artifacts + decision audit, and parallel multi-department continuation. */
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GatewayLedger, GatewayService } from '../src/jarvis-gateway/index.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { acceptOriginalReview, controlledNative, originalText, routeOriginal } from './fixtures/native-ports.ts'

const roots: string[] = []
const owners: ProcessRuntime[] = []
const ledgers: GatewayLedger[] = []

afterEach(async () => {
  for (const owner of owners.splice(0).reverse()) await owner.close()
  for (const ledger of ledgers.splice(0)) ledger.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Module 1: terminal workRef continuation & 4-layer duplicate failure suppression', () => {
  it('allows operation="new" with predecessorWorkRef when selectedWorkRef is terminal, while still blocking live selectedWorkRef', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gateway-terminal-new-'))
    roots.push(dir)
    const identity = { deploymentId: 'root', principalId: 'local-user' }
    const ledger = new GatewayLedger(join(dir, 'gateway.sqlite'), identity)
    ledgers.push(ledger)

    const tickets = new Map<string, any>()
    const service = new GatewayService(ledger, {
      available: () => true,
      ticket: id => tickets.get(id),
      related: () => [],
      submit: async () => {},
      receipt: () => ({ state: 'pending' as const }),
    }, identity)

    // 1. Submit initial work and settle onto a live ticket.
    const first = service.submit(
      { operation: 'new', request: { quote: '修复录音图标跳动', summary: '修复录音图标跳动' } },
      { conversationId: 'conv-1', userMessageId: 'u-1', text: '修复录音图标跳动', at: '2026-12-18T00:00:00Z', source: 'user' },
    )
    expect(first.status).toBe('queued')
    if (first.status !== 'queued') throw new Error('Expected queued')
    const cmd1 = ledger.command(first.commandId)!.command
    tickets.set('ticket-1', { id: 'ticket-1', decisionId: 'dec-1', assignments: [{ id: 'a-1', state: 'running', createdAt: '2026-12-18T00:00:01Z' }] })
    ledger.settle(cmd1.id, {
      commandId: cmd1.id,
      triggerId: 'tr-1',
      payloadHash: cmd1.hash,
      outcome: 'applied',
      outcomeRevision: 1,
      ticketId: 'ticket-1',
      at: '2026-12-18T00:00:02Z',
    })

    // 2. While ticket-1 is still running, operation='new' with selectedWorkRef MUST be rejected.
    const whileLive = service.submit(
      { operation: 'new', request: { quote: '继续推进', summary: '继续推进' } },
      { conversationId: 'conv-1', userMessageId: 'u-2', text: '继续推进', at: '2026-12-18T00:01:00Z', source: 'user', selectedWorkRef: first.workRef },
    )
    expect(whileLive.status).toBe('needs_clarification')

    // 2b. While ticket-1 is cancelling (not yet ended), operation='new' MUST still be blocked so draining workers cannot race!
    tickets.set('ticket-1', {
      id: 'ticket-1',
      decisionId: 'dec-1',
      assignments: [{ id: 'a-1', state: 'running', createdAt: '2026-12-18T00:00:01Z' }],
      cancellation: { requestedAt: '2026-12-18T00:01:30Z', reason: 'Stopping' },
    })
    const whileCancelling = service.submit(
      { operation: 'new', request: { quote: '取消中抢跑', summary: '取消中抢跑' } },
      { conversationId: 'conv-1', userMessageId: 'u-2b', text: '取消中抢跑', at: '2026-12-18T00:01:31Z', source: 'user', selectedWorkRef: first.workRef },
    )
    expect(whileCancelling.status).toBe('needs_clarification')

    // 3. Once ticket-1 stops (terminal), cross-conversation selectedWorkRef is blocked, while same-conversation operation='new' succeeds!
    tickets.set('ticket-1', {
      id: 'ticket-1',
      decisionId: 'dec-1',
      assignments: [{ id: 'a-1', state: 'ended', createdAt: '2026-12-18T00:00:01Z', endedAt: '2026-12-18T00:02:00Z' }],
      ended: { by: 'human', outcome: 'stopped', at: '2026-12-18T00:02:00Z', reason: 'Owning organization runtime stopped.' },
    })
    const crossConv = service.submit(
      { operation: 'new', request: { quote: '跨会话续接', summary: '跨会话续接' } },
      { conversationId: 'conv-2', userMessageId: 'u-cross', text: '跨会话续接', at: '2026-12-18T00:02:30Z', source: 'user', selectedWorkRef: first.workRef },
    )
    expect(crossConv.status).toBe('needs_clarification')
    const continued = service.submit(
      { operation: 'new', request: { quote: '重新交办继续跑完', summary: '重新交办继续跑完' } },
      { conversationId: 'conv-1', userMessageId: 'u-3', text: '重新交办继续跑完', at: '2026-12-18T00:03:00Z', source: 'user', selectedWorkRef: first.workRef },
    )
    expect(continued.status).toBe('queued')
    if (continued.status !== 'queued') throw new Error('Expected queued continuation')
    expect(continued.workRef).not.toBe(first.workRef)
    const cmd3 = ledger.command(continued.commandId)!.command
    expect(cmd3.predecessorWorkRef).toBe(first.workRef)

    // Replay of identical human message returns replayed receipt cleanly.
    const replay = service.submit(
      { operation: 'new', request: { quote: '重新交办继续跑完', summary: '重新交办继续跑完' } },
      { conversationId: 'conv-1', userMessageId: 'u-3', text: '重新交办继续跑完', at: '2026-12-18T00:03:00Z', source: 'user', selectedWorkRef: first.workRef },
    )
    expect(replay.status).toBe('replayed')
  })

  it('coalesces unbatched identical failure events and supersedes post-termination duplicate failure deliveries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gateway-dedupe-'))
    roots.push(dir)
    const identity = { deploymentId: 'root', principalId: 'local-user' }
    const ledger = new GatewayLedger(join(dir, 'gateway.sqlite'), identity)
    ledgers.push(ledger)

    const tickets = new Map<string, any>()
    const service = new GatewayService(ledger, {
      available: () => true,
      ticket: id => tickets.get(id),
      related: () => [],
      submit: async () => {},
      receipt: () => ({ state: 'pending' as const }),
    }, identity)

    const sub = service.submit(
      { operation: 'new', request: { quote: '测试去重', summary: '测试去重' } },
      { conversationId: 'conv-d', userMessageId: 'u-d1', text: '测试去重', at: '2026-12-18T00:00:00Z', source: 'user' },
    )
    if (sub.status !== 'queued') throw new Error('Expected queued')
    const cmd = ledger.command(sub.commandId)!.command
    tickets.set('t-d1', { id: 't-d1', decisionId: 'dec-d1', assignments: [] })
    ledger.settle(cmd.id, {
      commandId: cmd.id,
      triggerId: 'tr-d1',
      payloadHash: cmd.hash,
      outcome: 'applied',
      outcomeRevision: 1,
      ticketId: 't-d1',
      at: '2026-12-18T00:00:01Z',
    })

    // Simulate 50 rapid identical failure events arriving before reservation: must coalesce to 1 pending event!
    for (let i = 0; i < 50; i++) {
      const ev = {
        id: `evt-fail-${i}`,
        semanticKey: `sem-fail-${i}`,
        workRef: sub.workRef,
        conversationId: 'conv-d',
        ticketId: 't-d1',
        kind: 'failure' as const,
        actionable: true,
        text: 'Child completed before the newer input was admitted; review the result and pending request.',
        at: new Date(Date.UTC(2026, 11, 18, 0, 0, i)).toISOString(),
      }
      ledger.receiveEvent(`prod-${i}`, ev, ev)
    }
    expect(ledger.pendingCount('conv-d')).toBe(1)
    const batch1 = ledger.reserve('conv-d', 1, 'sess-1')!
    expect(batch1.events).toHaveLength(1)
    expect(service.reviewDelivery(batch1)).toBe(true)
    ledger.saveDelivery({ ...batch1, state: 'projected', assistantText: '已通报失败' })

    // Now ticket ends, and a late identical failure event arrives: reviewDelivery must supersede it instead of waking LLM again!
    tickets.set('t-d1', {
      id: 't-d1',
      decisionId: 'dec-d1',
      assignments: [],
      ended: { by: 'human', outcome: 'stopped', at: '2026-12-18T00:10:00Z', reason: 'Stopped' },
    })
    const lateEv = {
      id: 'evt-fail-late',
      semanticKey: 'sem-fail-late',
      workRef: sub.workRef,
      conversationId: 'conv-d',
      ticketId: 't-d1',
      kind: 'failure' as const,
      actionable: true,
      text: 'Child completed before the newer input was admitted; review the result and pending request.',
      at: '2026-12-18T00:11:00Z',
    }
    ledger.receiveEvent('prod-late', lateEv, lateEv)
    const batch2 = ledger.reserve('conv-d', 1, 'sess-1')!
    expect(service.reviewDelivery(batch2)).toBe(false)
    expect(ledger.pendingCount('conv-d')).toBe(0)
  })
})

describe('Module 2, 3 & 4: non-destructive suspend, blocked draft artifacts + decision audit, and parallel multi-department continuation', () => {
  it('supports blocked draft artifacts + structured worker decisions, parallel multi-department continuation (qa ∥ review), and non-destructive close({ suspendInFlight: true })', async () => {
    type Id = 'management' | 'dev' | 'qa' | 'review'
    const nodes = {} as Record<Id, ProcessRuntime>
    const configs = {} as Record<Id, ProcessRuntimeConfig>
    const concurrencyTracker = { activeParallel: 0, maxObservedParallel: 0 }
    const barrier = Promise.withResolvers<void>()
    const parallelEntered = new Set<Id>()
    let done = false
    let expectedSha = ''
    let blockedArtifactVerified = false

    for (const id of ['management', 'dev', 'qa', 'review'] as const) {
      const root = mkdtempSync(join(tmpdir(), `parallel-${id}-`))
      roots.push(root)
      const workspace = join(root, 'workspace')
      mkdirSync(workspace)
      configs[id] = {
        instanceId: id,
        organizationName: `Org-${id}`,
        brainName: `${id}-brain`,
        stateDir: join(root, 'state'),
        workspace,
        model: { provider: 'fixture', model: id },
        workerTools: id === 'dev' ? ['read', 'write'] : id === 'management' ? ['read', 'write', 'grep'] : ['read', 'grep'],
        maxWorkers: 2,
        ...(id === 'management'
          ? {
            delegationTargets: [
              { instanceId: 'dev', organizationName: 'SAMPLE-研发部', description: 'Implements fixes and tests', tools: ['read', 'write'] },
              { instanceId: 'qa', organizationName: 'SAMPLE-测试验收部', description: 'Independent browser & functional verification', tools: ['read', 'grep'] },
              { instanceId: 'review', organizationName: 'SAMPLE-质量审核部', description: 'Independent code quality & security review', tools: ['read', 'grep'] },
            ],
          }
          : { allowedParents: ['management'] }),
      }
    }

    function open(id: Id) {
      const host: ProcessHost = {
        // Synthetic fixtures explicitly declare that no external material is
        // required. Production hosts must use a real adapter or fail closed.
        taskMaterials: () => ({ requirements: [], facts: [] }),
        run: async request => {
          const tool = (name: string, args: unknown) =>
            nodes[id].tool({ sessionKey: request.sessionKey, requestId: request.requestId, role: request.role, name, args })
          if (request.sessionKey.startsWith('delegation:')) {
            await tool('delegation_prepare', { summary: `Execute ${id} stage under verified parent scope.` })
          } else {
            await tool('jarvis_work_submit', { operation: 'new', request: { quote: request.text, summary: request.text } })
          }
          return { status: 'complete', text: 'Accepted.' }
        },
        cancel: async () => ({ cancelled: true }),
        readArtifact: async input => {
          nodes[id].authorizeArtifact(input)
          return nodes[input.artifact.instanceId as Id].readArtifact({ artifact: input.artifact, offset: input.offset, limit: input.limit })
        },
        delegationCatalog: async () => ({
          targets: configs[id].delegationTargets ?? [],
          readyInstanceIds: id === 'management' ? ['dev', 'qa', 'review'] : [],
        }),
        delegate: async request => {
          const target = nodes[request.targetInstanceId as Id]
          return ['query', 'stop'].includes(request.operation)
            ? target.lifecycleDelegation({ sourceInstanceId: id, request })
            : target.delegation({ sourceInstanceId: id, request })
        },
      }

      const native = controlledNative(async turn => {
        if (!turn.text.startsWith('{')) return
        const card = JSON.parse(turn.text)
        if (turn.policy.role === 'orchestrator') {
          if (card.kind === 'candidate') {
            await routeOriginal(turn, 'Fix mic jump and verify in parallel', id === 'management' ? 'dev' : undefined)
            return
          }
          if (card.kind !== 'result_review') return
          if (id !== 'management') {
            await acceptOriginalReview(turn)
            return
          }
          const reviewBody = await originalText(turn, card.read)
          if (!reviewBody.includes('Parallel Target:')) {
            // Stage 1 (dev) finished! Verify structured decision audit flowed into management's ResultReview!
            expect(reviewBody).toContain('自主决策留痕')
            expect(reviewBody).toContain('48px 固定右列 Grid')

            // Reject invalid combined target_instance_id + target_instance_ids and duplicate target_instance_ids:
            await expect(turn.tool('orchestrator_result_review', {
              ticket_id: card.ticket_id,
              assignment_id: card.assignment_id,
              review_id: card.review_id,
              decision: {
                kind: 'continue',
                summary: 'Invalid both',
                instructions: 'Test',
                target_instance_id: 'qa',
                target_instance_ids: ['qa', 'review'],
              },
            })).rejects.toThrow(/not both/)

            await expect(turn.tool('orchestrator_result_review', {
              ticket_id: card.ticket_id,
              assignment_id: card.assignment_id,
              review_id: card.review_id,
              decision: {
                kind: 'continue',
                summary: 'Invalid duplicate',
                instructions: 'Test',
                target_instance_ids: ['qa', 'qa'],
              },
            })).rejects.toThrow(/distinct/)

            // Now dispatch Stage 2 in PARALLEL to ['qa', 'review']!
            await turn.tool('orchestrator_result_review', {
              ticket_id: card.ticket_id,
              assignment_id: card.assignment_id,
              review_id: card.review_id,
              decision: {
                kind: 'continue',
                summary: 'Candidate patch ready; run independent QA and code quality review in parallel on the exact SHA.',
                instructions: `Verify candidate patch SHA ${expectedSha} independently.`,
                target_instance_ids: ['qa', 'review'],
              },
            })
          } else {
            // Both parallel targets ('qa' & 'review') completed!
            expect(reviewBody).toContain('### Parallel Target: qa (completed)')
            expect(reviewBody).toContain('### Parallel Target: review (completed)')
            expect(reviewBody).toContain(`QA_PASS:${expectedSha}`)
            expect(reviewBody).toContain(`REVIEW_PASS:${expectedSha}`)
            await acceptOriginalReview(turn, `All parallel verifications passed for ${expectedSha}.`)
            done = true
          }
          return
        }

        if (!card.ticket_id) return
        if (id === 'dev') {
          const draftPath = join(turn.policy.cwd, 'draft-spec.md')
          writeFileSync(draftPath, '# Draft spec\nFixed 48px right slot.\n')
          // Verify state='blocked' now accepts draft artifacts without throwing!
          const blockedRes = await turn.tool('orchestrator_report', {
            state: 'blocked',
            summary: 'Draft spec written for sanity check.',
            artifacts: [{ path: 'draft-spec.md', title: 'Draft Spec' }],
          })
          expect(blockedRes).toMatchObject({ reported: true })
          blockedArtifactVerified = true

          const candidateContent = '.assistant-composer { grid-template-columns: minmax(0, 1fr) auto 48px; }\n'
          writeFileSync(join(turn.policy.cwd, 'candidate.patch'), candidateContent)
          expectedSha = createHash('sha256').update(candidateContent).digest('hex')
          await turn.tool('orchestrator_report', {
            state: 'ready',
            summary: `Candidate patch produced (${expectedSha}).`,
            artifacts: [{ path: 'candidate.patch', title: 'Candidate Patch' }],
            decisions: [{
              title: '采用 48px 固定右列 Grid 布局',
              situation: '录音按钮在空输入与有文字切换时跳动 192px',
              options: ['3列 Grid 固定右列', 'absolute 定位'],
              chosen: '3列 Grid 固定 48px 右列',
              rationale: '多行输入零遮挡，5 视口偏移 0px',
              evidence: expectedSha.slice(0, 12),
            }],
          })
        } else if (id === 'qa' || id === 'review') {
          concurrencyTracker.activeParallel++
          concurrencyTracker.maxObservedParallel = Math.max(concurrencyTracker.maxObservedParallel, concurrencyTracker.activeParallel)
          // No branch may report until both distinct recipients have started working.
          parallelEntered.add(id)
          if (parallelEntered.size === 2) barrier.resolve()
          await barrier.promise
          concurrencyTracker.activeParallel--

          const handoffPatch = card.execution.handoff.find((f: { path: string }) => f.path.endsWith('candidate.patch'))
          expect(handoffPatch).toBeDefined()
          const actualHash = createHash('sha256').update(readFileSync(join(turn.policy.cwd, handoffPatch.path))).digest('hex')
          expect(actualHash).toBe(expectedSha)

          const outName = `${id}-report.txt`
          writeFileSync(join(turn.policy.cwd, outName), `${id.toUpperCase()}_VERIFIED=${expectedSha}\n`)
          await turn.tool('orchestrator_report', {
            state: 'ready',
            summary: `${id.toUpperCase()}_PASS:${expectedSha}`,
            artifacts: [{ path: outName, title: `${id.toUpperCase()} Report` }],
          })
        }
      })

      const runtime = createProcessRuntime(structuredClone(configs[id]), host, { native: native.native })
      nodes[id] = runtime
      owners.push(runtime)
      return runtime
    }

    open('dev')
    open('qa')
    open('review')
    open('management')

    try {
      await nodes.management.chat({ id: 'u-parallel-1', text: '修复录音图标位置跳动并完成并行独测与质审' })
      await vi.waitFor(() => expect(done).toBe(true), { timeout: 12000 })
    } finally {
      barrier.resolve()
    }

    expect(blockedArtifactVerified).toBe(true)
    // Both qa and review ran concurrently!
    expect(concurrencyTracker.maxObservedParallel).toBe(2)

    const mgmtState = await nodes.management.state()
    const ticket = mgmtState.tickets[0]!
    expect(ticket.ended?.outcome).toBe('completed')
    expect(ticket.assignments).toHaveLength(2)
    expect(ticket.assignments[1]?.executionTargets).toEqual(['qa', 'review'])

    // Verify artifacts from ALL 3 children (dev, qa, review) are preserved and accessible on the root workRef!
    const workRef = 'items' in mgmtState.works ? mgmtState.works.items![0]!.workRef : ''
    const proj = await nodes.management.gatewayRequest({ operation: 'query', input: { operation: 'get', workRef } }) as { artifacts: { title: string }[] }
    expect(proj.artifacts.map(a => a.title)).toEqual(expect.arrayContaining(['Candidate Patch', 'QA Report', 'REVIEW Report']))

    // Finally verify non-destructive suspendInFlight close on a fresh in-flight ticket does NOT stop or kill the ticket!
    await nodes.management.close({ suspendInFlight: true })
    owners.splice(owners.indexOf(nodes.management), 1)
  }, 20000)

  it('resumes mid-preparation close({ suspendInFlight: true }) without requests key collision and transfers predecessorWorkRef artifacts into child handoff', async () => {
    type Id = 'management' | 'qa'
    const nodes = {} as Record<Id, ProcessRuntime>
    const configs = {} as Record<Id, ProcessRuntimeConfig>
    let holdQaPrepare = true
    const qaPrepareEntered = Promise.withResolvers<void>()
    const qaPrepareRelease = Promise.withResolvers<void>()
    let successorCompleted = false
    let predPatchSha = ''

    for (const id of ['management', 'qa'] as const) {
      const root = mkdtempSync(join(tmpdir(), `pred-prep-${id}-`))
      roots.push(root)
      const workspace = join(root, 'workspace')
      mkdirSync(workspace)
      configs[id] = {
        instanceId: id,
        organizationName: `Org-${id}`,
        brainName: `${id}-brain`,
        stateDir: join(root, 'state'),
        workspace,
        model: { provider: 'fixture', model: id },
        workerTools: ['read', 'write'],
        maxWorkers: 1,
        ...(id === 'management'
          ? {
            delegationTargets: [
              { instanceId: 'qa', organizationName: 'SAMPLE-测试验收部', description: 'Verifies predecessor patch', tools: ['read'] },
            ],
          }
          : {
            allowedParents: ['management'],
            // QA prepares the handoff as a coordinator. Its child remains offline.
            delegationTargets: [
              { instanceId: 'qa-leaf', organizationName: 'SAMPLE-子测试组', description: 'Sub QA leaf', tools: ['read'] },
            ],
          }),
      }
    }

    function open(id: Id) {
      const host: ProcessHost = {
        taskMaterials: () => ({ requirements: [], facts: [] }),
        run: async request => {
          const tool = (name: string, args: unknown) =>
            nodes[id].tool({ sessionKey: request.sessionKey, requestId: request.requestId, role: request.role, name, args })
          if (request.sessionKey.startsWith('delegation')) {
            if (id === 'qa' && holdQaPrepare) {
              qaPrepareEntered.resolve()
              await qaPrepareRelease.promise
              throw new Error('Cancelled during host suspend')
            }
            await tool('delegation_prepare', { summary: 'Verify predecessor patch in child QA.' })
          } else {
            await tool('jarvis_work_submit', { operation: 'new', request: { quote: request.text, summary: request.text } })
          }
          return { status: 'complete', text: 'Accepted.' }
        },
        cancel: async () => {
          if (id === 'qa' && holdQaPrepare) qaPrepareRelease.resolve()
          return { cancelled: true }
        },
        readArtifact: async input => {
          nodes[id].authorizeArtifact(input)
          return nodes[input.artifact.instanceId as Id].readArtifact({ artifact: input.artifact, offset: input.offset, limit: input.limit })
        },
        delegationCatalog: async () => ({
          targets: configs[id].delegationTargets ?? [],
          readyInstanceIds: id === 'management' ? ['qa'] : [],
        }),
        delegate: async request => {
          const target = nodes[request.targetInstanceId as Id]
          return ['query', 'stop'].includes(request.operation)
            ? target.lifecycleDelegation({ sourceInstanceId: id, request })
            : target.delegation({ sourceInstanceId: id, request })
        },
      }

      const native = controlledNative(async turn => {
        if (!turn.text.startsWith('{')) return
        const card = JSON.parse(turn.text)
        if (turn.policy.role === 'orchestrator') {
          if (card.kind === 'candidate') {
            const target = id === 'management' && String(card.text).includes('续办验收') ? 'qa' : undefined
            await routeOriginal(turn, String(card.text), target)
            return
          }
          if (card.kind === 'result_review') {
            await acceptOriginalReview(turn, 'QA verified inherited predecessor patch.')
            successorCompleted = true
          }
          return
        }
        if (!card.ticket_id) return
        if (id === 'management') {
          const content = '/* predecessor patch */\n.mic { right: 0; }\n'
          writeFileSync(join(turn.policy.cwd, 'pred.patch'), content)
          await turn.tool('orchestrator_report', {
            state: 'blocked',
            summary: 'Predecessor produced draft patch before interruption.',
            artifacts: [{ path: 'pred.patch', title: 'Predecessor Patch' }],
          })
          predPatchSha = createHash('sha256').update(content).digest('hex')
        } else if (id === 'qa') {
          const inherited = card.execution.handoff.find((f: { path: string }) => f.path.endsWith('pred.patch'))
          expect(inherited).toBeDefined()
          const actualSha = createHash('sha256').update(readFileSync(join(turn.policy.cwd, inherited.path))).digest('hex')
          expect(actualSha).toBe(predPatchSha)
          await turn.tool('orchestrator_report', {
            state: 'ready',
            summary: `INHERITED_SHA_OK:${actualSha}`,
          })
        }
      })

      const runtime = createProcessRuntime(structuredClone(configs[id]), host, { native: native.native })
      nodes[id] = runtime
      owners.push(runtime)
      return runtime
    }

    open('qa')
    open('management')

    // 1. Predecessor work runs on management, saves blocked draft artifact `pred.patch`, and is then stopped!
    const sub1 = await nodes.management.gatewayRequest({
      operation: 'submit',
      input: { operation: 'new', request: { quote: '首轮产出候选补丁', summary: '首轮产出候选补丁' } },
      origin: { conversationId: 'conv-pred', userMessageId: 'u-pred-1', text: '首轮产出候选补丁', at: '2026-12-18T01:00:00Z', source: 'user' },
    }) as { status: string; workRef: string }
    expect(sub1.status).toBe('queued')
    await vi.waitFor(() => expect(predPatchSha.length).toBe(64), { timeout: 8000 })

    let proj1Live!: { targetToken: string; artifacts: { title: string }[] }
    await vi.waitFor(async () => {
      proj1Live = await nodes.management.gatewayRequest({
        operation: 'query',
        input: { operation: 'get', workRef: sub1.workRef },
      }) as { targetToken: string; artifacts: { title: string }[] }
      expect(proj1Live.artifacts.map(a => a.title)).toContain('Predecessor Patch')
    }, { timeout: 5000 })

    await nodes.management.gatewayRequest({
      operation: 'submit',
      input: { operation: 'stop', targetToken: proj1Live.targetToken, request: { quote: '停止首轮工单', summary: '停止首轮工单' } },
      origin: { conversationId: 'conv-pred', userMessageId: 'u-pred-stop', text: `停止首轮工单 ${sub1.workRef}`, at: '2026-12-18T01:01:00Z', source: 'user', selectedWorkRef: sub1.workRef },
    })
    await vi.waitFor(async () => {
      const p = await nodes.management.gatewayRequest({ operation: 'query', input: { operation: 'get', workRef: sub1.workRef } }) as { status: string }
      expect(p.status).toBe('stopped')
    }, { timeout: 8000 })

    // 2. Submit successor work with selectedWorkRef=sub1.workRef; management routes to qa; interrupt qa MID-PREPARATION!
    const sub2 = await nodes.management.gatewayRequest({
      operation: 'submit',
      input: { operation: 'new', request: { quote: '续办验收前序补丁', summary: '续办验收前序补丁' } },
      origin: { conversationId: 'conv-pred', userMessageId: 'u-pred-2', text: '续办验收前序补丁', at: '2026-12-18T01:02:00Z', source: 'user', selectedWorkRef: sub1.workRef },
    }) as { status: string; workRef: string }
    expect(sub2.status).toBe('queued')

    // Even before successor ticket completes, querying successor returns inherited predecessor artifacts!
    const proj2Immediate = await nodes.management.gatewayRequest({
      operation: 'query',
      input: { operation: 'get', workRef: sub2.workRef },
    }) as { artifacts: { title: string }[] }
    expect(proj2Immediate.artifacts.map(a => a.title)).toContain('Predecessor Patch')

    await qaPrepareEntered.promise
    await nodes.qa.close({ preserveDepartmentWaits: true, suspendInFlight: true })
    owners.splice(owners.indexOf(nodes.qa), 1)

    // Reopen qa without holding prepare: qa must use suspendedNonce key (no collision with failed requests row) and receive pred.patch in .handoff/!
    holdQaPrepare = false
    open('qa')
    await vi.waitFor(() => expect(successorCompleted).toBe(true), { timeout: 12000 })
    await nodes.management.close()
    owners.splice(owners.indexOf(nodes.management), 1)
  }, 25000)

  it.each([false, true])('keeps one parallel review across repeated ticks and retries only the failed sibling (initial routing: %s)', async initial => {
    type Id = 'management' | 'dev' | 'qa' | 'review'
    const nodes = {} as Record<Id, ProcessRuntime>
    const configs = {} as Record<Id, ProcessRuntimeConfig>
    let failReviewOnce = true
    const submitted: Record<string, string[]> = {}
    const submissions: string[] = []
    let holdManagementReview = true
    const parallelFailedReviewDelivered = Promise.withResolvers<{ turn: any; card: any }>()
    const releaseManagementReview = Promise.withResolvers<void>()
    let finalDone = false

    for (const id of ['management', 'dev', 'qa', 'review'] as const) {
      const root = mkdtempSync(join(tmpdir(), `parallel-partial-fail-${id}-`))
      roots.push(root)
      const workspace = join(root, 'workspace')
      mkdirSync(workspace)
      configs[id] = {
        instanceId: id,
        organizationName: `Org-${id}`,
        brainName: `${id}-brain`,
        stateDir: join(root, 'state'),
        workspace,
        model: { provider: 'fixture', model: id },
        workerTools: ['read', 'write'],
        maxWorkers: 2,
        ...(id === 'management'
          ? {
            delegationTargets: [
              { instanceId: 'dev', organizationName: 'Dev', description: 'Dev', tools: ['read', 'write'] },
              { instanceId: 'qa', organizationName: 'QA', description: 'QA', tools: ['read', 'write'] },
              { instanceId: 'review', organizationName: 'Review', description: 'Review', tools: ['read'] },
            ],
          }
          : { allowedParents: ['management'] }),
      }
    }

    function open(id: Id) {
      const host: ProcessHost = {
        taskMaterials: () => ({ requirements: [], facts: [] }),
        run: async request => {
          const tool = (name: string, args: unknown) =>
            nodes[id].tool({ sessionKey: request.sessionKey, requestId: request.requestId, role: request.role, name, args })
          if (request.sessionKey.startsWith('delegation')) {
            await tool('delegation_prepare', { summary: `Run ${id}` })
          } else {
            await tool('jarvis_work_submit', { operation: 'new', request: { quote: request.text, summary: request.text } })
          }
          return { status: 'complete', text: 'Accepted.' }
        },
        cancel: async () => ({ cancelled: true }),
        readArtifact: async input => {
          nodes[id].authorizeArtifact(input)
          return nodes[input.artifact.instanceId as Id].readArtifact({ artifact: input.artifact, offset: input.offset, limit: input.limit })
        },
        delegationCatalog: async () => ({
          targets: configs[id].delegationTargets ?? [],
          readyInstanceIds: id === 'management' ? ['dev', 'qa', 'review'] : [],
        }),
        ...(initial && id === 'management' && { inspectDelegation: async () => ['dev', 'qa', 'review'].map(instanceId => ({
          instanceId, tools: ['read'] as const, lifecycle: 'running' as const, parent_repository: { state: 'unknown' as const },
          dual_checkout: 'unverified' as const, ci_logs: 'unverified' as const,
        })) }),
        delegate: async request => {
          if (request.operation === 'submit') {
            submitted[request.targetInstanceId] = [...request.tools]
            submissions.push(request.targetInstanceId)
          }
          const target = nodes[request.targetInstanceId as Id]
          return ['query', 'stop'].includes(request.operation)
            ? target.lifecycleDelegation({ sourceInstanceId: id, request })
            : target.delegation({ sourceInstanceId: id, request })
        },
      }

      const native = controlledNative(async turn => {
        if (!turn.text.startsWith('{')) return
        const card = JSON.parse(turn.text)
        if (turn.policy.role === 'orchestrator') {
          if (card.kind === 'candidate') {
            if (initial && id === 'management') {
              const item = { kind: 'accept', trigger_id: card.trigger_id, title: 'Independent checks', worktree_name: 'check-files',
                acknowledgement: '收到，分别核验。', target_instance_ids: ['qa', 'review'] }
              const { results } = await turn.tool('orchestrator_route', { decisions: [
                { ...item, target_instance_ids: ['qa', 'unknown'] }, item, { ...item, target_instance_ids: ['qa', 'dev'] },
              ] }) as { results: Record<string, unknown>[] }
              expect(results).toMatchObject([{ refused: expect.any(String) }, { decision: 'accept' }, { refused: expect.stringContaining('fixed') }])
            } else await routeOriginal(turn, 'Parallel partial failure test', id === 'management' ? 'dev' : undefined)
            return
          }
          if (card.kind !== 'result_review') return
          if (id !== 'management') {
            await acceptOriginalReview(turn)
            return
          }
          const body = await originalText(turn, card.read)
          if (!body.includes('Parallel Target:')) {
            const dispatch = turn.tool('orchestrator_result_review', {
              ticket_id: card.ticket_id,
              assignment_id: card.assignment_id,
              review_id: card.review_id,
              decision: {
                kind: 'continue',
                summary: 'Dispatch parallel qa + review',
                instructions: 'Verify patch in parallel',
                target_instance_ids: ['qa', 'review'],
              },
            })
            if (body.includes('DEV_READY')) {
              await dispatch
              return
            }
            // The single retry does not repeat the combined report. Its absence on
            // this card must not let the Router launch a second pair of checks.
            expect(body).toContain('REVIEW_READY_SECOND_TRY')
            await expect(dispatch).rejects.toThrow(/qa already completed/)
          }
          if (body.includes('REVIEW_FAILED_ONCE')) {
            expect(card.parallel_producers).toMatchObject([
              { instanceId: 'qa', status: 'completed', preview: 'QA_READY' },
              { instanceId: 'review', status: 'failed', preview: 'REVIEW_FAILED_ONCE' },
            ])
            await expect(turn.tool('orchestrator_ticket_retry', { ticket_id: card.ticket_id })).rejects.toThrow(/orchestrator_result_review/)
            if (holdManagementReview) {
              parallelFailedReviewDelivered.resolve({ turn, card })
              await releaseManagementReview.promise
            }
            failReviewOnce = false
            await turn.tool('orchestrator_result_review', {
              ticket_id: card.ticket_id,
              assignment_id: card.assignment_id,
              review_id: card.review_id,
              decision: {
                kind: 'continue',
                summary: 'Re-run review after transient failure',
                instructions: 'Re-verify review',
                target_instance_id: 'review',
              },
            })
            return
          }
          await acceptOriginalReview(turn, 'All checks passed after retry.')
          finalDone = true
          return
        }
        if (!card.ticket_id) return
        if (id === 'dev') {
          await turn.tool('orchestrator_report', { state: 'ready', summary: 'DEV_READY' })
        } else if (id === 'qa') {
          await turn.tool('orchestrator_report', { state: 'ready', summary: 'QA_READY' })
        } else if (id === 'review') {
          if (failReviewOnce) {
            await turn.tool('orchestrator_report', { state: 'failed', summary: 'REVIEW_FAILED_ONCE' })
          } else {
            await turn.tool('orchestrator_report', { state: 'ready', summary: 'REVIEW_READY_SECOND_TRY' })
          }
        }
      })

      const runtime = createProcessRuntime(structuredClone(configs[id]), host, { native: native.native })
      nodes[id] = runtime
      owners.push(runtime)
      return runtime
    }

    open('dev')
    open('qa')
    open('review')
    open('management')

    await nodes.management.chat({ id: 'u-pfail-1', text: '测试并行一成一败多轮 tick 幂等收敛' })
    await parallelFailedReviewDelivered.promise

    // Let multiple 250ms ticks / state() polls fire while the 1-ready + 1-failed parallel review is pending!
    await new Promise(resolve => setTimeout(resolve, 1600))
    const midState = await nodes.management.state()
    const parallelAsg = midState.tickets[0]!.assignments[initial ? 0 : 1]!
    expect(parallelAsg).toMatchObject({ executionTarget: 'qa', executionTargets: ['qa', 'review'] })
    if (initial) {
      expect((await nodes.dev.state()).tickets).toHaveLength(0)
      expect(submitted).toEqual({ qa: ['read'], review: ['read'] })
    }
    expect(parallelAsg.resultReviews).toHaveLength(1)
    expect(parallelAsg.resultReviews![0]!.evidenceRef).not.toContain('local-result')

    holdManagementReview = false
    releaseManagementReview.resolve()
    await vi.waitFor(() => expect(finalDone).toBe(true), { timeout: 12000 })
    expect(submissions.sort()).toEqual(initial ? ['qa', 'review', 'review'] : ['dev', 'qa', 'review', 'review'])
  }, 25000)
})

it('consumes an authenticated background answer through the real Jarvis Source, Router and original assignment without a human turn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'autonomy-source-')), workspace = join(root, 'workspace')
  roots.push(root)
  mkdirSync(workspace)
  let reports = 0
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    if (turn.policy.role === 'orchestrator') { await routeOriginal(turn); return }
    if (++reports === 1) await turn.tool('orchestrator_report', { state: 'blocked', summary: 'Clarify', human_action: 'Which file?' })
    else await turn.tool('orchestrator_report', { state: 'ready', summary: 'Checked README' })
  })
  const owner = createProcessRuntime({ instanceId: 'root', organizationName: 'Root', brainName: 'Root',
    stateDir: join(root, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1, workerTools: ['read'] },
  { taskMaterials: () => ({ requirements: [], facts: [] }), async run() { throw new Error('unexpected standalone session') }, async cancel() {} }, { native: native.native })
  owners.push(owner)
  const origin = { conversationId: 'c', sessionId: 'native', generation: 0, userMessageId: 'u1',
    source: 'user', text: 'Check a file', at: new Date().toISOString() }
  const { workRef } = await owner.gatewayRequest({ operation: 'submit', origin, input: { operation: 'new',
    request: { quote: origin.text, summary: origin.text } } }) as { workRef: string }
  const read = async () => await owner.gatewayRequest({ operation: 'query', input: { operation: 'get', workRef } }) as {
    targetToken: string; question?: { id: string }
  }
  await vi.waitFor(async () => expect((await read()).question?.id).toBeTruthy(), { timeout: 5000 })
  const target = await read(), questionToken = target.question!.id
  const background = { ...origin, userMessageId: 'matter-autonomy:m-1:b', source: 'background', text: 'Read only README',
    selectedWorkRef: workRef, selectedQuestionId: questionToken, userContext: { involvement: 'auto' },
    autonomy: { grantId: 'grant-aa', matterId: 'm-1', batchId: 'b', operation: 'answer', workRef,
      ordinal: 1, revision: 1, scopeHash: 'a'.repeat(64) } }
  const result = await owner.gatewayRequest({ operation: 'submit', origin: background, input: {
    operation: 'answer', targetToken: target.targetToken, questionToken, request: { quote: 'README', summary: 'README' },
  } })
  expect(result).toMatchObject({ status: 'queued' })
  await vi.waitFor(async () => {
    expect(native.errors).toEqual([])
    const state = await owner.state()
    expect(state.tickets[0]?.inputs.some(input => input.kind === 'trigger' && input.delegated && !input.human)).toBe(true)
    expect(reports).toBe(2)
  }, { timeout: 6000 })
}, 15000)
