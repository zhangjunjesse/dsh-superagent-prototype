/** Shared-host cancellation must be consumed only by the owning original executor. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import { cancelled } from '../src/executor/background.ts'
import { localExecutorNative } from '../src/executor/native.ts'
import type { NativeSessionEvent } from '../src/app/runtime-ports.ts'

it('only clears a detached shell registration on a matching producer exit', async () => {
  const id = 'worker'
  const job = { owner: id, jobId: 'task', kind: 'bash', startedAt: 1 }
  const exit = { ...job, cause: 'producer', producerReported: true, status: 'completed', detail: 'exit code: 1' }
  const events: { type: string; data: object }[] = [{ type: 'job/registered', data: job }]
  const agent = { session: { snapshotEvents: () => events } }
  const port = localExecutorNative({ agents: { get: () => agent } } as unknown as Context)
  expect(await port.pendingShell!(id)).toBe(true)
  for (const change of [{ owner: 'other' }, { startedAt: 0 }, { producerReported: false }, { cause: 'cancelled' }, { detail: '' }]) {
    events.push({ type: 'job/settled', data: { ...exit, ...change } })
    expect(await port.pendingShell!(id)).toBe(true)
  }
  events.push({ type: 'job/settled', data: exit })
  expect(await port.pendingShell!(id)).toBe(false)
})

it('does not consume another instance cancellation before its owner receives the idle event', () => {
  const events = new Map<string, ((...args: never[]) => void)[]>(), receivedA: NativeSessionEvent[] = [], receivedB: NativeSessionEvent[] = []
  const ctx = { on(name: string, listener: (...args: never[]) => void) {
    const list = events.get(name) ?? []; list.push(listener); events.set(name, list)
    return () => { list.splice(list.indexOf(listener), 1) }
  } } as unknown as Context
  const a = localExecutorNative(ctx, id => id === 'worker-A').listen(receivedA.push.bind(receivedA))
  const b = localExecutorNative(ctx, id => id === 'worker-B').listen(receivedB.push.bind(receivedB))
  const agent = { id: 'worker-B' } as Agent
  try {
    cancelled.add(agent)
    for (const listener of events.get('agent/status')!) (listener as (input: object) => void)({ agent, status: 'idle' })
    expect(receivedA).toEqual([])
    expect(receivedB).toEqual([{ kind: 'status', sessionId: 'worker-B', status: 'idle', cancelled: true }])
    expect(cancelled.has(agent)).toBe(false)
  } finally { a(); b(); cancelled.delete(agent) }
})
