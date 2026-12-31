import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { LlmAttemptId, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { runScopedRouterTurn } from '../src/app/router-turn.ts'
import { ScopedRouter } from '../src/app/scoped-router.ts'
import { Store } from '../src/app/store.ts'
import { localExecutorNative } from '../src/executor/native.ts'

function stream(ctx: Context, sessionId: string) {
  const agent = { id: sessionId } as Agent
  const attemptId = LlmAttemptId('test')
  let index = 0
  const emit = (frame: AssistantStreamFrame) => ctx.emit('agent/assistant-stream', { agent, frame })
  return {
    start: () => emit({ type: 'start', attemptId, revision: 1, turn: 1, step: 1 }),
    chunk: (chunk: StreamChunk) => emit({ type: 'chunk', attemptId, revision: index + 2, index: index++, time: Date.now(), chunk }),
    end: () => emit({ type: 'end', attemptId, revision: index + 2, index, outcome: { kind: 'abandoned' } }),
  }
}

it('forwards only owned live progress, without leaking content or listeners', () => {
  const ctx = new Context(), sessionId = 'router/root/JW-1/e1'
  const received = vi.fn(), id = ToolCallId('read')
  const dispose = localExecutorNative(ctx, key => key === sessionId).listen(received)
  const { start, chunk, end } = stream(ctx, sessionId)
  try {
    stream(ctx, 'router/root/JW-2/e1').chunk({ type: 'text-delta', index: 0, text: 'another task' })
    start()
    chunk({ type: 'block-start', index: 0, blockType: 'reasoning' })
    chunk({ type: 'reasoning-delta', index: 0, text: '  ' })
    chunk({ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'private thoughts' } })
    chunk({ type: 'text-delta', index: 1, text: '  ' })
    chunk({ type: 'tool-call-delta', index: 2, id, argumentsDelta: '' })
    expect(received).not.toHaveBeenCalled()
    chunk({ type: 'reasoning-delta', index: 0, text: 'private thoughts' })
    chunk({ type: 'text-delta', index: 1, text: 'visible text' })
    chunk({ type: 'block-start', index: 2, blockType: 'tool-call' })
    chunk({ type: 'tool-call-delta', index: 2, id, name: 'orchestrator_read', argumentsDelta: '' })
    chunk({ type: 'tool-call-delta', index: 2, id, argumentsDelta: '{}' })
    chunk({ type: 'block-end', index: 2, block: { type: 'tool-call', id, name: 'orchestrator_read', arguments: '{}' } })
    chunk({ type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'private error' } } })
    end()
    expect(received.mock.calls).toEqual(Array(6).fill([{ kind: 'activity', sessionId }]))
  } finally { dispose() }
  stream(ctx, sessionId).chunk({ type: 'text-delta', index: 0, text: 'late text' })
  expect(received).toHaveBeenCalledTimes(6)
})

it.each(['worker/root/JW-1', 'chat', 'router-other'])('does not emit activity for a non-router stream (%s)', sessionId => {
  const ctx = new Context(), received = vi.fn()
  const dispose = localExecutorNative(ctx).listen(received)
  try {
    const { chunk } = stream(ctx, sessionId)
    chunk({ type: 'reasoning-delta', index: 0, text: 'thinking' })
    chunk({ type: 'text-delta', index: 1, text: 'reply' })
    chunk({ type: 'block-start', index: 2, blockType: 'tool-call' })
    expect(received).not.toHaveBeenCalled()
  } finally { dispose() }
})

it.each([
  ['text-delta', 140], ['reasoning-delta', 140], ['continuous reasoning', 300_000], ['noise', 80],
] as const)('bounds a router stream with %s at %i ms', async (mode, deadline) => {
  const ctx = new Context(), directory = mkdtempSync(join(tmpdir(), 'native-activity-'))
  const store = new Store(join(directory, 'core.sqlite')), router = new ScopedRouter(store, 'root')
  const input = { workRef: 'JW-1', requestId: 'review', text: '复核', task: { text: '检查日志' } }
  const cancel = vi.fn()
  vi.useFakeTimers()
  try {
    const outcome = runScopedRouterTurn(router, input, {
      native: { inspect: async () => [], holds: async () => false, current: () => undefined },
      authorize: vi.fn(), decision: () => undefined, cancel,
      run(request, signal, touch) {
        const dispose = localExecutorNative(ctx).listen(event => {
          if (event.kind === 'activity' && event.sessionId === request.sessionId) touch?.()
        })
        return new Promise(resolve => signal.addEventListener('abort', () => {
          dispose()
          resolve({ state: 'unknown' })
        }, { once: true }))
      },
    }, mode === 'continuous reasoning' ? 90_000 : 80)
    const { sessionId } = router.lookup(input.requestId)!
    const { chunk } = stream(ctx, sessionId)
    const start = Date.now()
    if (mode === 'continuous reasoning') {
      for (let i = 0; i < 4; ++i) {
        await vi.advanceTimersByTimeAsync(60_000)
        chunk({ type: 'reasoning-delta', index: 0, text: '思考中' })
      }
    } else {
      await vi.advanceTimersByTimeAsync(60)
      if (mode === 'noise') {
        chunk({ type: 'text-delta', index: 0, text: ' ' })
        chunk({ type: 'reasoning-delta', index: 1, text: '\n\t' })
        chunk({ type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'failed' } } })
        stream(ctx, 'worker/root/JW-1').chunk({ type: 'text-delta', index: 0, text: 'other' })
      } else chunk({ type: mode, index: 0, text: '进行中' })
    }
    await vi.advanceTimersByTimeAsync(start + deadline - 1 - Date.now())
    expect(cancel).not.toHaveBeenCalled()
    expect(router.lookup(input.requestId)?.state).toBe('active')
    await vi.advanceTimersByTimeAsync(1)
    expect(cancel).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId }))
    expect(router.lookup(input.requestId)?.state).toBe('quarantined')
    expect(await outcome).toMatchObject({ state: 'unknown' })
  } finally {
    vi.useRealTimers()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
