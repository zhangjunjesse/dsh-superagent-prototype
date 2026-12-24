import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionModel } from './role-models.ts'
import type { RouterFailure } from '../core/index.ts'
import type { RouterTurnFailure as Failure } from '../core/router-recovery.ts'

type Terminal = { event: Failure; messages: ReadonlySet<string>; previous?: number; omitted?: boolean }

export function modelName(model?: { provider: string; model: string } | null) {
  return model ? model.provider + '/' + model.model : 'default'
}

/** Keep provider response bodies out of business state, health, notifications and logs. */
function classify(failure?: LlmFailure): RouterFailure['code'] {
  const code = String(failure?.code ?? '').toUpperCase()
  if (/AUTH|FORBIDDEN|PERMISSION|CREDENTIAL/.test(code) || [401, 403].includes(Number(failure?.status))) return 'AUTH'
  if (/QUOTA|BUDGET/.test(code)) return 'QUOTA'
  if (/RATE_LIMIT/.test(code) || failure?.status === 429) return 'RATE_LIMIT'
  if (code === 'MALFORMED_RESPONSE') return 'MALFORMED_RESPONSE'
  return 'PROVIDER'
}

/** Correlate the terminal result of the actual master turn. Stream attempts may be retried in that same turn. */
export class RouterTurn {
  private seq = -1
  private route = new SessionModel()
  private interrupted?: number
  private turn?: { number: number; model: string; selectedModel: string; messages: Set<string>; attempt?: LlmFailure }
  private terminal?: Terminal
  private deferred?: Terminal
  /** Use the resolved DSH route on both sides of a comparison, even for default or aliased selections. */
  get model() { return this.route.effective ? modelName(this.route.effective) : this.fallback() }
  constructor(private readonly fallback: () => string,
    private readonly failed: (event: Failure, messages: ReadonlySet<string>, previous?: number) => void,
    private readonly omitted?: (event: Failure, messages: ReadonlySet<string>, previous?: number) => void) {}

  /** Older turns are relevant only to exact, still-open readiness or review relays. */
  restore(events: readonly SessionEvent[], untracked?: ReadonlySet<string>, idle = true): void {
    const start = events.findLastIndex(event => event.type === 'turn/start')
    if (start < 0) {
      for (const event of events) this.observe(event, idle)
      return
    }
    if (events.at(-1)!.seq < this.seq) return
    this.deferred = undefined
    this.turn = undefined
    this.seq = -1
    this.route = new SessionModel()
    this.interrupted = undefined
    for (let i = 0; i < start; ++i) {
      const event = events[i]!
      // Restrict historical recovery to the exact still-open message ids. Never re-run an unrelated owner's history.
      if (untracked?.size) {
        // The final turn may still be running. Earlier matching turn/end receipts are already conclusive.
        if (event.type !== 'user/message' || untracked.has(event.data.id)) this.observe(event)
      } else if (event.type === 'turn/end') this.interrupted = event.data.reason.kind === 'interrupted' ? event.data.turn : undefined
      else this.route.observe(event)
    }
    for (let i = start; i < events.length; ++i) this.observe(events[i]!, idle)
  }

  /** A snapshot can fall between the final turn/end and the agent's idle notification. Keep only that receipt. */
  private finish(terminal: Terminal, recoverReviews: boolean): void {
    if (!recoverReviews && !terminal.event.skipReview) {
      this.deferred = terminal
      terminal = { ...terminal, event: { ...terminal.event, skipReview: true } }
    }
    this.terminal = terminal
    ;(terminal.omitted ? this.omitted : this.failed)?.(terminal.event, terminal.messages, terminal.previous)
  }

  get hasDeferredReview() { return !!this.deferred }
  flushDeferredReview(consume: (event: Failure, messages: ReadonlySet<string>) => void): void {
    if (!this.deferred) return
    consume(this.deferred.event, this.deferred.messages)
    this.deferred = undefined
  }

  observe(event: SessionEvent, recoverReviews = true): void {
    if (!Number.isSafeInteger(event.seq) || event.seq < this.seq) return
    // A later listener or cursor write can roll back the entire owner transaction.
    if (event.seq === this.seq) {
      if (this.terminal && event.type === 'turn/end' && event.data.turn === this.terminal.event.turn)
        (this.terminal.omitted ? this.omitted : this.failed)?.(this.terminal.event, this.terminal.messages, this.terminal.previous)
      return
    }
    this.terminal = undefined
    this.seq = event.seq
    this.route.observe(event)
    if (event.type === 'request/header' && this.turn) this.turn.model = modelName(event.data.header.config)
    if (event.type === 'turn/start') { this.turn = { number: event.data.turn, model: this.model, selectedModel: this.model, messages: new Set() }; return }
    const turn = this.turn
    if (!turn) return
    if (event.type === 'user/message' && event.data.source.kind === 'dsh-superagent' && event.data.source.form === 'relay'
      && event.data.role === 'user') turn.messages.add(event.data.id)
    if (event.type === 'assistant/attempt' && event.data.turn === turn.number) {
      for (const entry of event.data.stream) {
        if (entry.type === 'chunk' && entry.chunk.type === 'finish' && entry.chunk.reason.kind === 'error')
          turn.attempt = entry.chunk.reason.failure
      }
    }
    if (event.type === 'assistant/message' && event.data.turn === turn.number) turn.attempt = undefined
    if (event.type !== 'turn/end') return
    this.turn = undefined
    const previous = this.interrupted
    this.interrupted = undefined
    const reason = event.data.reason
    if (event.data.turn !== turn.number || !Number.isFinite(event.time) || Math.abs(event.time) > 8.63e15) return
    if (reason.kind === 'interrupted') this.interrupted = turn.number
    if (!turn.messages.size) return
    // Keep a retained model alias from looking like a model change after every omitted decision.
    const identity = { turn: turn.number, at: new Date(event.time).toISOString(), model: turn.model,
      ...(turn.model !== turn.selectedModel && this.model === turn.selectedModel && { selectedModel: turn.selectedModel }) }
    const error = reason.kind === 'error' ? reason.error : undefined
    const delay = error?.providerRetryAfterMs ?? turn.attempt?.providerRetryAfterMs
    const retryAfter = delay && Number.isSafeInteger(delay) && delay > 0 && delay < 8.64e15 - event.time
      ? { providerRetryAfterMs: delay } : {}
    if (reason.kind !== 'interrupted' && (reason.kind !== 'error' || !turn.attempt && (!error?.code || error.code === 'UNKNOWN'))) {
      if (!this.omitted) return
      // UNKNOWN cannot establish a candidate or department model failure. A consumed review still needs
      // a terminal receipt to replace retrySentAt. Preserve HTTP status classification without the error body.
      this.finish({ previous, omitted: true, messages: turn.messages,
        event: { ...identity, code: 'INTERRUPTED',
          ...(reason.kind === 'error' ? { reviewError: { code: classify(error), ...retryAfter } }
            : reason.kind !== 'completed' && { skipReview: true }) } }, recoverReviews)
      return
    }
    const terminal = reason.kind === 'interrupted' ? 'INTERRUPTED' : classify(error)
    const code = terminal === 'PROVIDER' && turn.attempt ? classify(turn.attempt) : terminal
    this.finish({ previous, messages: turn.messages, event: { ...identity, code, ...retryAfter } }, recoverReviews)
  }
}
