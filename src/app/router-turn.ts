import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionModel } from './role-models.ts'
import type { RouterFailure } from '../core/index.ts'

type Failure = Pick<RouterFailure, 'turn' | 'at' | 'code' | 'model' | 'selectedModel'> & { providerRetryAfterMs?: number }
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
  private terminal?: { event: Failure; messages: ReadonlySet<string>; previous?: number; omitted?: boolean }
  /** Use the resolved DSH route on both sides of a comparison, even for default or aliased selections. */
  get model() { return this.route.effective ? modelName(this.route.effective) : this.fallback() }
  constructor(private readonly fallback: () => string,
    private readonly failed: (event: Failure, messages: ReadonlySet<string>, previous?: number) => void,
    private readonly omitted?: (event: Failure, messages: ReadonlySet<string>, previous?: number) => void) {}

  /** Older failures already live on their owners, except untracked readiness relays from prior releases. */
  restore(events: readonly SessionEvent[], untracked?: ReadonlySet<string>): void {
    const start = events.findLastIndex(event => event.type === 'turn/start')
    if (start < 0) {
      for (const event of events) this.observe(event)
      return
    }
    if (events.at(-1)!.seq < this.seq) return
    this.turn = undefined
    this.seq = -1
    this.route = new SessionModel()
    this.interrupted = undefined
    for (let i = 0; i < start; ++i) {
      const event = events[i]!
      // Restrict historical recovery to the exact still-open message ids. Never re-run an unrelated owner's history.
      if (untracked?.size) {
        if (event.type !== 'user/message' || untracked.has(event.data.id)) this.observe(event)
      } else if (event.type === 'turn/end') this.interrupted = event.data.reason.kind === 'interrupted' ? event.data.turn : undefined
      else this.route.observe(event)
    }
    for (let i = start; i < events.length; ++i) this.observe(events[i]!)
  }

  observe(event: SessionEvent): void {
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
    const error = reason.kind === 'error' ? reason.error : undefined
    if (reason.kind !== 'interrupted' && (reason.kind !== 'error' || !turn.attempt && (!error?.code || error.code === 'UNKNOWN'))) {
      if (!this.omitted) return
      this.terminal = { previous, omitted: true, messages: turn.messages,
        event: { turn: turn.number, at: new Date(event.time).toISOString(), model: turn.model, code: 'INTERRUPTED' } }
      this.omitted(this.terminal.event, turn.messages, previous)
      return
    }
    const terminal = reason.kind === 'interrupted' ? 'INTERRUPTED' : classify(error)
    const code = terminal === 'PROVIDER' && turn.attempt ? classify(turn.attempt) : terminal
    const delay = error?.providerRetryAfterMs ?? turn.attempt?.providerRetryAfterMs
    this.terminal = { previous, messages: turn.messages, event: { turn: turn.number, at: new Date(event.time).toISOString(), model: turn.model,
      ...(delay && Number.isSafeInteger(delay) && delay > 0 && delay < 8.64e15 - event.time && { providerRetryAfterMs: delay }),
      // An unresolved alias still selected after a failed request is not a new model. A selection
      // made while this request was running remains eligible for recovery.
      ...(turn.model !== turn.selectedModel && this.model === turn.selectedModel
        && { selectedModel: turn.selectedModel }), code } }
    this.failed(this.terminal.event, turn.messages, previous)
  }
}
