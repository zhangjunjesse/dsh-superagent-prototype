import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { messageId } from '../src/app/delivery.ts'
import { RouterTurn } from '../src/app/router-turn.ts'

const time = Date.parse('2026-12-20T20:48:06Z')
const id = messageId('review-request')
const turn = 86
const start: SessionEvent<'turn/start'> = { type: 'turn/start', seq: SessionSeq(9), time, data: { turn } }
const relay: SessionEvent<'user/message'> = {
  type: 'user/message', seq: SessionSeq(10), time, surfaceOp: 'append',
  data: { id, role: 'user', source: { kind: 'dsh-superagent', form: 'relay' }, content: [{ type: 'text', text: 'request' }] },
}
const attempt: SessionEvent<'assistant/attempt'> = {
  type: 'assistant/attempt', seq: SessionSeq(11), time, data: { turn, step: 1,
    stream: [{ type: 'chunk', time, chunk: { type: 'finish', reason: { kind: 'error',
      failure: { code: 'QUOTA', message: 'provider-private', providerRetryAfterMs: 61000 } } } }] },
}
const end = (code: string): SessionEvent<'turn/end'> => ({
  type: 'turn/end', seq: SessionSeq(12), time, data: { turn, reason: { kind: 'error', error: { code, message: 'quota reached secret' } } },
})

it.each(['INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'FORBIDDEN'])('keeps %s terminal despite a previous quota attempt and later model switch', code => {
  const failed = vi.fn()
  const tracker = new RouterTurn(() => 'default', failed)
  tracker.restore([
    { type: 'model/selection', seq: SessionSeq(8), time, data: { provider: 'first', model: 'resolved' } },
    start, relay, attempt, end(code),
    { type: 'model/selection', seq: SessionSeq(13), time, data: { provider: 'next', model: 'applied' } },
  ])
  expect(tracker.model).toBe('next/applied')
  expect(failed.mock.calls).toEqual([[expect.objectContaining({ model: 'first/resolved', turn, code: 'AUTH' }), new Set([id]), undefined]])
  expect(JSON.stringify(failed.mock.calls)).not.toMatch(/provider-private|secret/)
})

it('uses the last failed attempt on a matching failed turn and replays a rolled back cursor', () => {
  const failed = vi.fn().mockImplementationOnce(() => { throw new Error('rollback') })
  const tracker = new RouterTurn(() => 'service/model', failed)
  tracker.restore([start, relay, attempt])
  expect(failed).not.toHaveBeenCalled()
  expect(() => tracker.observe(end('UNKNOWN'))).toThrow('rollback')
  tracker.observe(end('UNKNOWN'))
  expect(failed).toHaveBeenCalledTimes(2)
  expect(failed.mock.calls[1]).toEqual([{ at: new Date(time).toISOString(), turn, code: 'QUOTA',
    providerRetryAfterMs: 61000, model: 'service/model' }, new Set([id]), undefined])
})

it('ignores successful turns, notices, incomplete messages and unclassified non-model errors', () => {
  const failed = vi.fn()
  const tracker = new RouterTurn(() => 'default', failed)
  tracker.restore([start, relay, attempt, { ...end(''), data: { turn, reason: { kind: 'completed' } } }])
  tracker.restore([start, { ...relay, data: { ...relay.data, source: { kind: 'dsh-superagent', form: 'notice' as const, summary: 'test' } } }, end('QUOTA')])
  tracker.restore([start, attempt, end('QUOTA')])
  tracker.restore([start, relay, end('UNKNOWN')])
  expect(failed).not.toHaveBeenCalled()
})

it.each(['completed', 'interrupted'] as const)('restores a consumed %s review even before a later unrelated turn', kind => {
  const failed = vi.fn(), omitted = vi.fn(), tracker = new RouterTurn(() => 'default', failed, omitted)
  const events: SessionEvent[] = [
    { type: 'model/selection', seq: SessionSeq(8), time, data: { provider: 'service', model: 'alias' } },
    start, relay,
    { type: 'request/header', seq: SessionSeq(11), time, data: { reason: 'initial', header: { config: { provider: 'service', model: 'resolved' } } } },
    { ...end(''), data: { turn, reason: { kind } } },
    { ...start, seq: SessionSeq(13), data: { turn: turn + 1 } },
    { ...end(''), seq: SessionSeq(14), data: { turn: turn + 1, reason: { kind: 'completed' } } },
  ]
  tracker.restore(events, new Set(['unrelated']))
  expect(failed).not.toHaveBeenCalled()
  expect(omitted).not.toHaveBeenCalled()
  tracker.restore(events, new Set([id]))
  expect((kind === 'completed' ? omitted : failed).mock.calls).toEqual([[
    { turn, at: new Date(time).toISOString(), model: 'service/resolved', selectedModel: 'service/alias', code: 'INTERRUPTED' },
    new Set([id]), undefined,
  ]])
  expect(kind === 'completed' ? failed : omitted).not.toHaveBeenCalled()
})

it('recovers only the earlier consumed review while the next turn is running', () => {
  const failed = vi.fn(), omitted = vi.fn(), tracker = new RouterTurn(() => 'default', failed, omitted)
  const nextId = messageId('still-running-review')
  tracker.restore([
    start, relay, { ...end(''), data: { turn, reason: { kind: 'completed' } } },
    { ...start, seq: SessionSeq(13), data: { turn: turn + 1 } },
    { ...relay, seq: SessionSeq(14), data: { ...relay.data, id: nextId } },
  ], new Set([id, nextId]), false)
  expect(omitted.mock.calls).toEqual([[{ turn, at: new Date(time).toISOString(), model: 'default', code: 'INTERRUPTED' },
    new Set([id]), undefined]])
  expect(failed).not.toHaveBeenCalled()
  tracker.observe({ ...end(''), seq: SessionSeq(15), data: { turn: turn + 1, reason: { kind: 'completed' } } })
  expect(omitted.mock.calls[1]).toEqual([expect.objectContaining({ turn: turn + 1 }), new Set([nextId]), undefined])
})

it('requires a matching terminal event and excludes the busy final turn and explicit aborts from immediate review recovery', () => {
  const recover = vi.fn()
  const tracker = new RouterTurn(() => 'default', recover, recover)
  const completed: SessionEvent<'turn/end'> = { ...end(''), data: { turn, reason: { kind: 'completed' } } }
  tracker.restore([start, relay], new Set([id]), false)
  expect(recover).not.toHaveBeenCalled()
  tracker.observe(completed)
  expect(recover.mock.calls[0]![0]).not.toHaveProperty('skipReview')
  recover.mockClear()
  tracker.restore([start, relay, { ...completed, data: { ...completed.data, turn: turn + 1 } }])
  tracker.restore([start, { ...relay, data: { ...relay.data, source: { kind: 'dsh-superagent', form: 'notice' as const, summary: 'notice' } } }, completed])
  expect(recover).not.toHaveBeenCalled()
  tracker.restore([start, relay, completed], new Set([id]), false)
  tracker.restore([start, relay, { ...completed, data: { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } } }])
  expect(recover).toHaveBeenCalledTimes(2)
  for (const [event] of recover.mock.calls) expect(event.skipReview).toBe(true)
})

it.each(['UNKNOWN', '', undefined])('retains omission handling for other owners but recovers reviews after error code %s', code => {
  const failed = vi.fn(), omitted = vi.fn(), tracker = new RouterTurn(() => 'default', failed, omitted)
  const terminal = end(code ?? '')
  if (code === undefined && terminal.data.reason.kind === 'error') Reflect.deleteProperty(terminal.data.reason.error, 'code')
  tracker.restore([start, relay, terminal])
  expect(failed).not.toHaveBeenCalled()
  expect(omitted).toHaveBeenCalledTimes(1)
  const [event, messages] = omitted.mock.calls[0]!
  expect(messages).toEqual(new Set([id]))
  expect(event.skipReview).toBeUndefined()
  expect(event.code).toBe('INTERRUPTED')
  expect(event.reviewError).toEqual({ code: 'PROVIDER' })
  expect(JSON.stringify(event)).not.toContain('secret')
})

it('defers only the busy final receipt once and retains UNKNOWN status and provider delay through rollback', () => {
  const failed = vi.fn(), omitted = vi.fn(), tracker = new RouterTurn(() => 'default', failed, omitted)
  const terminal: SessionEvent<'turn/end'> = { ...end(''), data: { turn, reason: { kind: 'error',
    error: { code: 'UNKNOWN', message: 'secret', status: 429, providerRetryAfterMs: 180000 } } } }
  tracker.restore([start, relay, terminal], new Set([id]), false)
  expect(failed).not.toHaveBeenCalled()
  expect(omitted.mock.calls[0]![0].skipReview).toBe(true)
  const consume = vi.fn().mockImplementationOnce(() => { throw new Error('rollback') })
  expect(() => tracker.flushDeferredReview(consume)).toThrow('rollback')
  tracker.flushDeferredReview(consume)
  tracker.flushDeferredReview(consume)
  expect(consume).toHaveBeenCalledTimes(2)
  expect(consume.mock.calls[1]).toEqual([{ model: 'default', turn, at: new Date(time).toISOString(), code: 'INTERRUPTED',
    reviewError: { code: 'RATE_LIMIT', providerRetryAfterMs: 180000 } }, new Set([id])])
  expect(tracker.hasDeferredReview).toBe(false)
  tracker.restore([start, relay, { ...terminal, data: { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } } }], new Set([id]), false)
  expect(tracker.hasDeferredReview).toBe(false)
})

it('tracks the previous interruption across live events and restored history', () => {
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(6), time, data: { turn: 85 } },
    { type: 'turn/end', seq: SessionSeq(7), time, data: { turn: 85, reason: { kind: 'interrupted' } } },
    start, relay, end('RATE_LIMIT'),
  ]
  for (const restore of [true, false]) {
    const failed = vi.fn()
    const tracker = new RouterTurn(() => 'default', failed)
    if (restore) tracker.restore(events)
    else events.forEach(event => tracker.observe(event))
    expect(failed.mock.calls).toEqual([[expect.objectContaining({ code: 'RATE_LIMIT', turn }), new Set([id]), 85]])
  }
})

it('does not consume a pending switch when the old request header arrives late', () => {
  const switchModel: SessionEvent<'model/selection'> = { type: 'model/selection', seq: SessionSeq(10), time,
    data: { provider: 'new', model: 'applied' } }
  const header: SessionEvent<'request/header'> = { type: 'request/header', seq: SessionSeq(11), time,
    data: { reason: 'initial', header: { config: { provider: 'old', model: 'failed' } } } }
  const events: SessionEvent[] = [{ ...start, seq: SessionSeq(8) }, { ...relay, seq: SessionSeq(9) },
    switchModel, header, end('INVALID_CREDENTIAL')]
  for (const restore of [true, false]) {
    const failed = vi.fn()
    const tracker = new RouterTurn(() => 'default', failed)
    if (restore) tracker.restore(events)
    else events.forEach(event => tracker.observe(event))
    expect(failed.mock.calls[0]![0]).toMatchObject({ model: 'old/failed', code: 'AUTH' })
    expect(tracker.model).toBe('new/applied')
    tracker.observe({ ...header, seq: SessionSeq(13), data: { reason: 'change', header: { config: { provider: 'new', model: 'applied' } } } })
    tracker.observe({ ...header, seq: SessionSeq(14) })
    expect(tracker.model).toBe('old/failed')
  }
})

it.each(['MALFORMED_RESPONSE', 'AUTH', 'QUOTA'])('distinguishes a retained alias from a new selection after %s', code => {
  const failed = vi.fn(), tracker = new RouterTurn(() => 'default', failed)
  const selected: SessionEvent<'model/selection'> = { type: 'model/selection', seq: SessionSeq(8), time,
    data: { provider: 'service', model: 'alias' } }
  const header: SessionEvent<'request/header'> = { type: 'request/header', seq: SessionSeq(11), time,
    data: { reason: 'initial', header: { config: { provider: 'service', model: 'resolved' } } } }
  tracker.restore([selected, start, relay, header, end(code)])
  expect(tracker.model).toBe('service/alias')
  expect(failed.mock.calls[0]![0]).toEqual({ turn, at: new Date(time).toISOString(),
    model: 'service/resolved', selectedModel: 'service/alias', code })
  tracker.restore([selected, start, relay, header, { ...selected, seq: SessionSeq(12), data: { provider: 'new', model: 'selection' } },
    { ...end(code), seq: SessionSeq(13) }])
  expect(tracker.model).toBe('new/selection')
  expect(failed.mock.calls[1]![0]).not.toHaveProperty('selectedModel')
})
