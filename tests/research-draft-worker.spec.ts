import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DelegationRequestSchema } from '../src/process-runtime/delegation-contract.ts'
import { createProcessRuntime, type ProcessRuntime } from '../src/process-runtime/runtime.ts'
import * as verifier from '../src/process-runtime/research-verification.ts'
import { controlledNative, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'

const toolName = 'research_propose_candidate'
const draft = '[RSI-DRAFT/metrics-v1]'
const verify = '[RSI-VERIFY/metrics-v1]'
const repair = '[RSI-AUTO-REPAIR/metrics-v1]'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const correct = readFileSync('scripts/rsi-metrics.mjs', 'utf8')
const original = correct.replace('spent > units(maximum)', 'spent >= units(maximum)')
const files = [original, readFileSync('scripts/rsi-metrics.test.mjs', 'utf8')].map((content, index) => ({
  path: index ? 'scripts/rsi-metrics.test.mjs' : 'scripts/rsi-metrics.mjs', content, sha256: sha(content),
}))
const digest = sha(JSON.stringify(files.map(file => [file.path, file.sha256])))

async function withWorker(markers: string[], grants: string[], check: (turn: NativeTurn, native: ReturnType<typeof controlledNative>) => Promise<void>) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'rsi-worker-draft-'))
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const text = ['[RSI-RESEARCH/' + sha('id') + ']', '[RSI-SOURCE/' + digest + ']', ...markers].join('\n')
  const request = DelegationRequestSchema.parse({
    targetInstanceId: 'development', delegationId: 'job', commandId: 'submit', operation: 'submit',
    parentTicketId: 'task', parentAssignmentId: 'work', parentDecisionId: 'decision',
    path: ['root'], tools: grants, text: 'Review metrics',
    taskContext: { scope: 'Review metrics', strength: 'explicit', assignment: 'Review metrics', researchSource: { files, digest },
      source: { triggerId: 'jarvis:command', kind: 'jarvis', actor: { source: 'jarvis', id: 'user' }, human: true,
        at: '2026-01-01T00:00:00Z', text, origin: { deploymentId: 'root', principalId: 'user', conversationId: 'chat',
          userMessageId: 'msg', originalMessage: text } } },
  })
  let runtime: ProcessRuntime, done = false
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    if (turn.policy.role === 'orchestrator') {
      expect(turn.policy.tools.map(tool => tool.name)).not.toContain(toolName)
      await routeOriginal(turn)
      return
    }
    await check(turn, native)
    done = true
  }, { nativeFileAccess: true })
  native.native.sessions.assertResearchDraftAccess = async (id, assignment, signal) => {
    signal.throwIfAborted()
    const policy = await native.api().policy(id, false)
    if (policy.assignmentId !== assignment || !['read', 'write'].every(tool => policy.allowedTools.includes(tool)))
      throw new Error('Missing original native Worker file access')
  }
  runtime = createProcessRuntime({ instanceId: 'development', organizationName: 'development', brainName: 'dev',
    stateDir: join(root, 'state'), workspace, model: { provider: 'fixture', model: 'fixture' },
    workerTools: ['read', 'write'], maxWorkers: 1, allowedParents: ['root'] }, {
    async run(input) {
      await runtime.tool({ sessionKey: input.sessionKey, role: input.role, requestId: input.requestId,
        name: 'delegation_prepare', args: { summary: 'Review metrics' } })
      return { status: 'complete', text: 'ack' }
    }, async cancel() {},
  }, { native: native.native })
  try {
    await runtime.delegation({ sourceInstanceId: 'root', request })
    await vi.waitFor(() => expect(done || native.errors.length > 0).toBe(true), { timeout: 40000 })
    if (native.errors.length) throw native.errors[0]
    const { researchSource, ...taskContext } = request.taskContext!
    const query = await runtime.lifecycleDelegation({ sourceInstanceId: 'root', request: { ...request,
      operation: 'query', commandId: 'query', taskContext } })
    expect(query.artifacts ?? []).toEqual([])
    expect(query.researchVerification).toBeUndefined()
  } finally {
    await runtime.close()
    rmSync(root, { recursive: true, force: true })
  }
}

it('returns a draft to the original native worker without writing or publishing it', async () => {
  await withWorker([verify, draft], ['read', 'write'], async (turn, native) => {
    expect(turn.policy.tools.map(tool => tool.name)).toContain(toolName)
    expect(turn.policy.prompt).not.toContain(toolName)
    expect(turn.policy.tools.find(tool => tool.name === toolName)?.description).toContain('native write')
    await expect(turn.tool(toolName, { content: 'use this' })).rejects.toThrow()
    await expect(native.api().tool(turn.sessionId, toolName, {}, new AbortController().signal, 'old', true)).rejects.toThrow()
    await expect(native.api().tool(turn.sessionId, toolName, {}, new AbortController().signal, turn.policy.assignmentId, false)).rejects.toThrow()
    const result = await turn.tool(toolName, {})
    expect(result).toEqual({ status: 'proposed', content: correct, candidateDigest: sha(correct), sourceDigest: digest })
    expect(await turn.tool(toolName, {})).toEqual(result)
    expect(existsSync(join(turn.policy.cwd, 'rsi-metrics.mjs'))).toBe(false)
    expect(readFileSync(join(turn.policy.cwd, 'rsi-source', files[0]!.path), 'utf8')).toBe(original)
  })
}, 45000)

it.each([
  { mode: 'legacy verification', markers: [verify], grants: ['read', 'write'] },
  { mode: 'legacy auto-repair', markers: [verify, repair], grants: ['read', 'write'] },
  { mode: 'missing verification', markers: [draft], grants: ['read', 'write'] },
  { mode: 'ambiguous verification', markers: [verify, verify, draft], grants: ['read', 'write'] },
  { mode: 'ambiguous draft', markers: [verify, draft, '[RSI-DRAFT/v2]'], grants: ['read', 'write'] },
  { mode: 'quoted authorization', markers: [verify, 'request ' + draft], grants: ['read', 'write'] },
  { mode: 'insufficient grants', markers: [verify, draft], grants: ['read'] },
])('omits the draft tool and rejects direct invocation for $mode', async ({ markers, grants }) => {
  await withWorker(markers, grants, async turn => {
    expect(turn.policy.tools.map(tool => tool.name)).not.toContain(toolName)
    await expect(turn.tool(toolName, {})).rejects.toThrow('not registered')
  })
}, 15000)

it('shares concurrent draft searches and withholds both results if the first report was rejected during search', async () => {
  const entered = Promise.withResolvers<(() => void | Promise<void>) | undefined>()
  const finish = Promise.withResolvers<Awaited<ReturnType<typeof verifier.suggestResearchCandidate>>>()
  const search = vi.spyOn(verifier, 'suggestResearchCandidate').mockImplementation((_snapshot, _signal, authorize) => {
    entered.resolve(authorize)
    return finish.promise
  })
  try {
    await withWorker([verify, draft, repair], ['read', 'write'], async turn => {
      const attempts = Promise.allSettled([turn.tool(toolName, {}), turn.tool(toolName, {})])
      const beforeNextTrial = await entered.promise
      try {
        expect(beforeNextTrial).toBeTypeOf('function')
        await beforeNextTrial!()
        await expect(turn.tool('orchestrator_report', { state: 'ready', summary: 'Missing candidate' })).rejects.toThrow('one separate')
        await expect(beforeNextTrial!()).rejects.toThrow('no longer authorized')
      } finally {
        finish.resolve({ status: 'proposed', content: correct, candidateDigest: sha(correct), sourceDigest: digest })
      }
      expect(await attempts).toEqual([0, 1].map(() => ({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('no longer authorized') }) })))
      await expect(turn.tool(toolName, {})).rejects.toThrow('not registered')
      expect(search).toHaveBeenCalledTimes(1)
    })
  } finally {
    finish.resolve({ status: 'unavailable', reason: 'Test ended' })
    search.mockRestore()
  }
}, 15000)

it('retries an unavailable search and reuses the completed proposal', async () => {
  const unavailable = { status: 'unavailable', reason: 'Incomplete or changed verification run' } as const
  const proposed = { status: 'proposed', content: correct, candidateDigest: sha(correct), sourceDigest: digest } as const
  const search = vi.spyOn(verifier, 'suggestResearchCandidate').mockResolvedValueOnce(unavailable).mockResolvedValue(proposed)
  try {
    await withWorker([verify, draft], ['read', 'write'], async turn => {
      expect(await turn.tool(toolName, {})).toEqual(unavailable)
      expect(await turn.tool(toolName, {})).toEqual(proposed)
      expect(await turn.tool(toolName, {})).toEqual(proposed)
      expect(search).toHaveBeenCalledTimes(2)
    })
  } finally { search.mockRestore() }
}, 15000)

it('cancels the shared search when its last caller leaves and permits a subsequent retry', async () => {
  const entered = Promise.withResolvers<AbortSignal | undefined>()
  const finish = Promise.withResolvers<void>()
  const search = vi.spyOn(verifier, 'suggestResearchCandidate').mockImplementationOnce(async (_snapshot, signal) => {
    entered.resolve(signal)
    await finish.promise
    return { status: 'unavailable', reason: 'run ended' }
  }).mockResolvedValue({ status: 'proposed', content: correct, candidateDigest: sha(correct), sourceDigest: digest })
  try {
    await withWorker([verify, draft], ['read', 'write'], async (turn, native) => {
      const a = new AbortController(), b = new AbortController()
      const run = (caller: AbortController) => native.api().tool(turn.sessionId, toolName, {}, caller.signal, turn.policy.assignmentId, true)
      const calls = [run(a), run(b)].map(call => Promise.allSettled([call]))
      const shared = await entered.promise
      try {
        expect(shared).toBeInstanceOf(AbortSignal)
        a.abort()
        expect((await calls[0])?.[0]?.status).toBe('rejected')
        expect(shared?.aborted).toBe(false)
        b.abort()
        expect(shared?.aborted).toBe(true)
      } finally { finish.resolve() }
      expect((await calls[1])?.[0]?.status).toBe('rejected')
      expect(await turn.tool(toolName, {})).toMatchObject({ status: 'proposed' })
      expect(search).toHaveBeenCalledTimes(2)
    })
  } finally { finish.resolve(); search.mockRestore() }
}, 15000)
