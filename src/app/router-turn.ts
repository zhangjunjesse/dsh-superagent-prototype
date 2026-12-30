import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionModel } from './role-models.ts'
import type { RouterFailureCode, RouterRequestIdentity, RouterTurnFailure as Failure } from '../core/router-recovery.ts'
import { messageId } from './delivery.ts'
import type { SessionNativePort } from './runtime-ports.ts'
import { ScopedRouter, type RouterAttempt, type RouterDecision, type RouterWork, type ScopedRouterRequest } from './scoped-router.ts'

type Terminal = { event: Failure; messages: ReadonlySet<string>; previous?: number; omitted?: boolean }

export function modelName(model?: { provider: string; model: string } | null) {
  return model ? model.provider + '/' + model.model : 'default'
}

/** Keep provider response bodies out of business state, health, notifications and logs. */
function classify(failure?: LlmFailure): RouterFailureCode {
  const code = String(failure?.code ?? '').toUpperCase()
  if (/AUTH|FORBIDDEN|PERMISSION|CREDENTIAL/.test(code) || [401, 403].includes(Number(failure?.status))) return 'AUTH'
  if (/QUOTA|BUDGET/.test(code)) return 'QUOTA'
  if (/RATE_LIMIT/.test(code) || failure?.status === 429) return 'RATE_LIMIT'
  if (code === 'EMPTY_RESPONSE') return 'EMPTY_RESPONSE'
  if (code === 'TIMEOUT' || code === 'REQUEST_TIMEOUT' || code === 'ETIMEDOUT') return 'TIMEOUT'
  if (code === 'MALFORMED_RESPONSE') return 'MALFORMED_RESPONSE'
  return 'PROVIDER'
}

/** Correlate the terminal result of the actual master turn. Stream attempts may be retried in that same turn. */
export class RouterTurn {
  private seq = -1
  private route = new SessionModel()
  private interrupted?: number
  private turn?: { number: number; model: string; selectedModel: string; messages: Set<string>; attempt?: LlmFailure; responded?: boolean }
  private terminal?: Terminal
  private deferred?: Terminal
  /** Use the resolved DSH route on both sides of a comparison, even for default or aliased selections. */
  get model() { return this.route.effective ? modelName(this.route.effective) : this.fallback() }
  constructor(private readonly fallback: () => string,
    private readonly failed: (event: Failure, messages: ReadonlySet<string>, previous?: number) => void,
    private readonly omitted?: (event: Failure, messages: ReadonlySet<string>, previous?: number) => void,
    private readonly request?: RouterRequestIdentity & { nativeRequestId: string }) {}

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
  flushDeferredReview(consume?: (event: Failure, messages: ReadonlySet<string>) => void): void {
    if (!this.deferred) return
    if (consume) consume(this.deferred.event, this.deferred.messages)
    else this.finish(this.deferred, true)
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
      && event.data.role === 'user' && (!this.request || event.data.id === messageId(this.request.nativeRequestId))) turn.messages.add(event.data.id)
    if (event.type === 'assistant/attempt' && event.data.turn === turn.number) {
      for (const entry of event.data.stream) {
        if (entry.type === 'chunk' && entry.chunk.type === 'finish' && entry.chunk.reason.kind === 'error')
          turn.attempt = entry.chunk.reason.failure
      }
    }
    if (event.type === 'assistant/message' && event.data.turn === turn.number) {
      turn.attempt = undefined
      if (turn.messages.size && event.data.message.content.some(block =>
        block.type !== 'reasoning' && (block.type !== 'text' || !!block.text.trim()))) turn.responded = true
    }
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
      ...(this.request && { requestId: this.request.requestId, sessionId: this.request.sessionId, routerRequestSeq: this.request.routerRequestSeq }),
      ...(turn.model !== turn.selectedModel && this.model === turn.selectedModel && { selectedModel: turn.selectedModel }) }
    const error = reason.kind === 'error' ? reason.error : undefined
    if (this.request && reason.kind === 'completed' && !turn.responded) {
      this.finish({ previous, messages: turn.messages, event: { ...identity, code: 'EMPTY_RESPONSE' } }, recoverReviews)
      return
    }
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

type TerminalResult = { state: 'decided'; decision: RouterDecision } | { state: 'failed'; code: RouterFailureCode }
type NativeResult = TerminalResult | { state: 'unknown' } | { state: 'absent' }
export interface RouterTurnHost {
  native: Pick<SessionNativePort, 'inspect' | 'holds' | 'current'>
  /** A normal shutdown transfers the pending receipt to the next owner. */
  suspended?(): boolean
  restoredFailure?(request: ScopedRouterRequest): RouterFailureCode | undefined
  /** Check live ownership, policy, pause, and the original candidate/review deadline before each launch. */
  authorize(input: RouterWork): void
  /** Resolve after the native turn, never on mere transport acceptance. */
  run(request: ScopedRouterRequest, signal: AbortSignal): Promise<TerminalResult | { state: 'unknown' }>
  /** The owner's committed tool decision takes precedence over a later stream/transport error. */
  decision(request: ScopedRouterRequest): RouterDecision | undefined
  /** Only a terminal native cancellation or durable negative receipt can prove a lost request safe to reissue. */
  confirmedAbsent?(request: ScopedRouterRequest, signal: AbortSignal): Promise<boolean>
}

export async function reconcileNativeRouterSession(host: RouterTurnHost, request: ScopedRouterRequest, signal: AbortSignal): Promise<NativeResult> {
  const { sessionId, nativeRequestId } = request
  const events = await host.native.inspect(sessionId)
  signal.throwIfAborted()
  const held = await host.native.holds(sessionId, nativeRequestId)
  signal.throwIfAborted()
  const committed = host.decision(request)
  if (committed) return { state: 'decided', decision: committed }
  const id = messageId(nativeRequestId)
  const consumed = events.findIndex(event => event.type === 'user/message' && event.data.id === id &&
    event.data.role === 'user' && event.data.source.kind === 'dsh-superagent' && event.data.source.form === 'relay')
  if (consumed >= 0) {
    // A later turn can belong to another request. Inspect only the one containing this exact relay.
    const start = events.slice(0, consumed).findLastIndex(event => event.type === 'turn/start')
    const end = events.findIndex((event, i) => i > consumed && (event.type === 'turn/end' || event.type === 'turn/start'))
    if (start < 0 || end < 0 || events[end]?.type !== 'turn/end') return { state: 'unknown' }
    let terminal: TerminalResult | undefined
    const failed = (failure: Failure) => {
      if (!failure.skipReview) terminal = { state: 'failed', code: failure.reviewError?.code ?? failure.code }
    }
    const idle = host.native.current(sessionId)?.status !== 'running' || events.slice(end + 1).some(e => e.type === 'turn/start')
    new RouterTurn(() => 'default', failed, failed, request).restore(events.slice(start, end + 1), undefined, idle)
    return terminal ?? { state: 'unknown' }
  }
  if (!held && host.native.current(sessionId)?.status !== 'running' && await host.confirmedAbsent?.(request, signal)) {
    signal.throwIfAborted()
    const decision = host.decision(request)
    return decision ? { state: 'decided', decision } : { state: 'absent' }
  }
  return { state: 'unknown' }
}

/** The sender may ignore AbortSignal. Stop waiting anyway and leave the durable request fenced. */
async function bounded(ms: number, run: (signal: AbortSignal) => Promise<NativeResult>, invalidate?: () => void): Promise<NativeResult> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const send = async (): Promise<NativeResult> => {
    try { return await run(controller.signal) }
    catch {
      // A transport error cannot prove whether the receiver has already acted.
      return { state: 'unknown' }
    }
  }
  try {
    return await Promise.race([new Promise<NativeResult>((resolve, reject) => {
      timer = setTimeout(() => {
        // Abort listeners run synchronously and can try to commit the old decision.
        // The Store must retire this exact request before any listener can run.
        try { invalidate?.() } catch (error) { reject(error); return }
        resolve({ state: 'unknown' })
        controller.abort()
      }, ms)
    }), send()])
  } finally { clearTimeout(timer) }
}

export type RouterTurnResult = Exclude<RouterAttempt, { request: ScopedRouterRequest }> | { state: 'unknown'; request: ScopedRouterRequest }

/** Drive the work-scoped native turn. The same entry point resumes a request after an owner restart. */
export async function runScopedRouterTurn(scopedRouter: ScopedRouter, input: RouterWork, host: RouterTurnHost,
  timeoutMs = 90_000): Promise<RouterTurnResult> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 90_000) throw new Error('请将等待时间设在 90 秒以内。')
  const work = structuredClone(input)
  host.authorize(work)
  let attempt = scopedRouter.begin(work)
  while ('request' in attempt) {
    const request = attempt.request, { attribution } = request
    let result: NativeResult = { state: 'unknown' }
    if (attempt.state === 'run') {
      result = await bounded(timeoutMs, signal => host.run({ ...request, attribution: { ...attribution } }, signal),
        () => scopedRouter.invalidateIfActive(request))
      if (host.suspended?.()) return { state: 'unknown', request }
      if (result.state === 'unknown' || result.state === 'failed' && result.code === 'TIMEOUT') {
        const saved = scopedRouter.begin(work)
        if (saved.state === 'decided' || saved.state === 'failed') return saved
        if (saved.request.routerRequestSeq !== request.routerRequestSeq) return { state: 'unknown', request: saved.request }
        scopedRouter.invalidateIfActive(request)
        result = { state: 'unknown' }
      }
    }
    const reconciling = result.state === 'unknown'
    if (reconciling) {
      const code = host.restoredFailure?.(request)
      result = code ? { state: 'failed', code }
        : await bounded(Math.min(10_000, timeoutMs), signal => reconcileNativeRouterSession(host, request, signal))
      if (host.suspended?.()) return { state: 'unknown', request }
    }
    const saved = scopedRouter.begin(work)
    if (saved.state === 'decided' || saved.state === 'failed') return saved
    if (saved.request.routerRequestSeq !== request.routerRequestSeq || result.state === 'unknown'
        || !reconciling && !scopedRouter.isActive(request))
      return { state: 'unknown', request: saved.request }
    if (result.state === 'decided') {
      const decision = result.decision
      if (reconciling) return { state: 'decided', decision: scopedRouter.reconciled(request, decision) }
      return { state: 'decided', decision: scopedRouter.commit(request, () => decision) }
    }
    const decision = host.decision(request)
    if (decision) return { state: 'decided', decision: scopedRouter.reconciled(request, decision) }
    const code = result.state === 'absent' ? 'TIMEOUT' : result.code
    if (code === 'TIMEOUT' || code === 'EMPTY_RESPONSE') {
      scopedRouter.quarantine(request)
      host.authorize(work)
    }
    attempt = scopedRouter.failed(work, request, code)
  }
  return attempt
}
