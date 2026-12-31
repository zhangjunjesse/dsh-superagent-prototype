import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionModel } from './role-models.ts'
import type { RouterFailureCode, RouterRecovery, RouterRequestIdentity, RouterTurnFailure as Failure } from '../core/router-recovery.ts'
import { messageId } from './delivery.ts'
import type { SessionNativePort } from './runtime-ports.ts'
import { ScopedRouter, type RouterAttempt, type RouterDecision, type RouterWork, type ScopedRouterRequest } from './scoped-router.ts'

type Terminal = { event: Failure; messages: ReadonlySet<string>; previous?: number; omitted?: boolean }
type Invalidation = 'quarantined' | 'timeout'
const expiredRequest = (message?: string) => message?.includes('这次请求已失效。') || message?.includes('请求已经失效。')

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
  private turn?: { number: number; model: string; selectedModel: string; messages: Set<string>; attempt?: LlmFailure; responded?: boolean; expiredTool?: boolean }
  private terminal?: Terminal
  private deferred?: Terminal
  /** Use the resolved DSH route on both sides of a comparison, even for default or aliased selections. */
  get model() { return this.route.effective ? modelName(this.route.effective) : this.fallback() }
  constructor(private readonly fallback: () => string,
    private readonly failed: (event: Failure, messages: ReadonlySet<string>, previous?: number) => void,
    private readonly omitted?: (event: Failure, messages: ReadonlySet<string>, previous?: number) => void,
    private readonly request?: RouterRequestIdentity & { nativeRequestId: string },
    private readonly invalidation?: Invalidation) {}

  /** Older turns are relevant only to exact, still-open readiness or review relays. */
  restore(events: readonly SessionEvent[], untracked?: ReadonlySet<string>, idle = true): 'interrupted' | undefined {
    // Later events can belong to a different relay and clear this.terminal. Capture a
    // conclusive stop at its own turn/end, just as the live listener does.
    let stopped: 'interrupted' | undefined
    const replay = (event: SessionEvent, recoverReviews: boolean) => {
      this.observe(event, recoverReviews)
      if (this.endedWithoutReview(event)) stopped = 'interrupted'
    }
    const start = events.findLastIndex(event => event.type === 'turn/start')
    if (start < 0) {
      for (const event of events) replay(event, idle)
      return stopped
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
        if (event.type !== 'user/message' || untracked.has(event.data.id)) replay(event, true)
      } else if (event.type === 'turn/end') this.interrupted = event.data.reason.kind === 'interrupted' ? event.data.turn : undefined
      else this.route.observe(event)
    }
    for (let i = start; i < events.length; ++i) replay(events[i]!, idle)
    return stopped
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
  /** A matching abort or early stop ends the relay without authorizing review redelivery.
   * A busy snapshot can suppress review temporarily and must still wait for idle. */
  endedWithoutReview(event: SessionEvent): boolean {
    return event.type === 'turn/end' && event.seq === this.seq && this.terminal?.event.turn === event.data.turn &&
      this.terminal.event.skipReview === true && !this.deferred
  }
  flushDeferredReview(consume?: (event: Failure, messages: ReadonlySet<string>) => void): void {
    if (!this.deferred) return
    if (consume) consume(this.deferred.event, this.deferred.messages)
    else this.finish(this.deferred, true)
    this.deferred = undefined
  }

  observe(event: SessionEvent, recoverReviews = true, onProgress?: () => void): void {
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
      && event.data.role === 'user' && (!this.request || event.data.id === messageId(this.request.nativeRequestId))) {
      // A session can serve several relays. Attribute turn/start only when this turn actually claims ours.
      if (!turn.messages.size) onProgress?.()
      turn.messages.add(event.data.id)
    }
    if (turn.messages.size && (event.type === 'tool/call' || event.type === 'tool/result') && event.data.turn === turn.number) {
      if (event.type === 'tool/result' && event.data.message.isError && this.invalidation &&
        (expiredRequest(event.data.error?.reason) || event.data.message.content.some(block => block.type === 'text' && expiredRequest(block.text))))
        turn.expiredTool = true
      if (event.type === 'tool/call' || !event.data.message.isError && !event.data.error) onProgress?.()
    }
    if (event.type === 'assistant/attempt' && event.data.turn === turn.number) {
      for (const entry of event.data.stream) {
        if (entry.type === 'chunk' && entry.chunk.type === 'finish' && entry.chunk.reason.kind === 'error')
          turn.attempt = entry.chunk.reason.failure
      }
    }
    if (event.type === 'assistant/message' && event.data.turn === turn.number) {
      turn.attempt = undefined
      if (turn.messages.size && event.data.message.content.some(block =>
        block.type !== 'reasoning' && (block.type !== 'text' || !!block.text.trim()))) {
        turn.responded = true
        if (!event.data.interrupted) onProgress?.()
      }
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
    // Cancellation can end as an abort or a failed tool. Only the fenced relay may turn that into a retry.
    const timedOut = this.invalidation === 'timeout'
    if (this.invalidation && (
      timedOut && (reason.kind === 'aborted' || reason.kind === 'interrupted') ||
      reason.kind === 'completed' && turn.expiredTool ||
      error && (!error.code || error.code === 'UNKNOWN') && !error.status &&
        (expiredRequest(error.message) || turn.expiredTool || timedOut && !turn.attempt ||
          turn.attempt?.code === 'UNKNOWN' && !turn.attempt.status && expiredRequest(turn.attempt.message)))) {
      this.finish({ previous, messages: turn.messages, event: { ...identity, code: 'TIMEOUT' } }, recoverReviews)
      return
    }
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
type NativeResult = (TerminalResult & { receipt?: Failure }) | { state: 'unknown' } | { state: 'absent' }
export interface RouterTurnHost {
  native: Pick<SessionNativePort, 'inspect' | 'holds' | 'current'>
  /** A normal shutdown transfers the pending receipt to the next owner. */
  suspended?(): boolean
  restoredFailure?(request: ScopedRouterRequest): RouterFailureCode | undefined
  /** Check live ownership, policy, pause, and the original candidate/review deadline before each launch. */
  authorize(input: RouterWork): void
  /** Resolve after the native turn, never on mere transport acceptance. */
  run(request: ScopedRouterRequest, signal: AbortSignal, onProgress?: () => void): Promise<TerminalResult | { state: 'unknown' }>
  /** Attach to a running turn after a restart, without sending the relay again. */
  watch?: RouterTurnHost['run']
  cancel?(request: ScopedRouterRequest): Promise<void> | void
  recovery?: RouterRecovery
  model?(request: ScopedRouterRequest): string
  /** The owner's committed tool decision takes precedence over a later stream/transport error. */
  decision(request: ScopedRouterRequest): RouterDecision | undefined
  /** Only a terminal native cancellation or durable negative receipt can prove a lost request safe to reissue. */
  confirmedAbsent?(request: ScopedRouterRequest, signal: AbortSignal): Promise<boolean>
}

export async function reconcileNativeRouterSession(host: RouterTurnHost, request: ScopedRouterRequest, signal: AbortSignal,
  invalidation?: Invalidation): Promise<NativeResult> {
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
    let terminal: NativeResult | undefined
    const failed = (failure: Failure) => {
      if (!failure.skipReview) terminal = { state: 'failed', code: failure.reviewError?.code ?? failure.code, receipt: failure }
    }
    const idle = host.native.current(sessionId)?.status !== 'running' || events.slice(end + 1).some(e => e.type === 'turn/start')
    const tracker = new RouterTurn(() => host.model?.(request) ?? 'default', failed, failed, request, invalidation)
    if (tracker.restore(events.slice(start, end + 1), undefined, idle) === 'interrupted')
      return { state: 'failed', code: 'INTERRUPTED' }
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
async function bounded(idleMs: number, run: (signal: AbortSignal, onProgress: () => void) => Promise<NativeResult>,
  invalidate?: () => void): Promise<NativeResult> {
  const controller = new AbortController()
  const expiry = Promise.withResolvers<NativeResult>()
  const expire = () => {
    // Abort listeners run synchronously and can try to commit the old decision.
    // The Store must retire this exact request before any listener can run.
    try { invalidate?.() } catch (error) { expiry.reject(error); return }
    expiry.resolve({ state: 'unknown' })
    controller.abort()
  }
  let idle: ReturnType<typeof setTimeout> | undefined = setTimeout(expire, idleMs)
  const total = invalidate && setTimeout(expire, Math.min(300_000, idleMs * 4))
  const touch = () => {
    if (!idle || controller.signal.aborted) return
    clearTimeout(idle)
    idle = setTimeout(expire, idleMs)
  }
  const send = async (): Promise<NativeResult> => {
    try { return await run(controller.signal, touch) }
    catch {
      // A transport error cannot prove whether the receiver has already acted.
      return { state: 'unknown' }
    }
  }
  try {
    return await Promise.race([expiry.promise, send()])
  } finally {
    clearTimeout(total)
    clearTimeout(idle)
    idle = undefined
  }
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
    // A restored terminal event must release its scope synchronously. The same business
    // pass can immediately offer a retry when the selected model has changed.
    const restored = (): NativeResult | undefined => {
      const code = host.restoredFailure?.(request)
      if (code) return { state: 'failed', code }
    }
    const reconcile = (): Promise<NativeResult> => {
      const row = scopedRouter.lookup(request.requestId)
      const invalidation = row?.state === 'quarantined' && row.routerRequestSeq === request.routerRequestSeq
        ? row.watchdogExpired ? 'timeout' : 'quarantined' : undefined
      return bounded(Math.min(10_000, timeoutMs), signal => reconcileNativeRouterSession(host, request, signal, invalidation))
    }
    let source: 'run' | 'watch' | 'reconcile' = attempt.state
    let result: NativeResult = { state: 'unknown' }
    if (source === 'reconcile') {
      result = restored() ?? await reconcile()
      if (host.suspended?.()) return { state: 'unknown', request }
      // A watcher receives live events, so it must obey the same ownership checks as a new run.
      if (result.state === 'unknown' && host.watch && scopedRouter.isActive(request) &&
          host.native.current(request.sessionId)?.status === 'running') source = 'watch'
    }
    if (source !== 'reconcile') {
      const observe = source === 'run' ? host.run : host.watch!
      result = await bounded(timeoutMs, (signal, touch) => observe.call(host, { ...request, attribution: { ...attribution } }, signal, touch), () => {
        if (host.suspended?.() || !scopedRouter.invalidateIfActive(request, 'timeout')) return
        // Never block receipt reconciliation on the cancellation transport, even if it throws synchronously.
        void Promise.resolve().then(() => host.cancel?.(request)).catch(() => {})
      })
      if (host.suspended?.()) return { state: 'unknown', request }
      if (result.state === 'unknown' || result.state === 'failed' && result.code === 'TIMEOUT') {
        const saved = scopedRouter.begin(work)
        if (saved.state === 'decided' || saved.state === 'failed') return saved
        if (saved.request.routerRequestSeq !== request.routerRequestSeq) return { state: 'unknown', request: saved.request }
        // An attachment may race the idle notification. Read the journal again before
        // drawing conclusions. The watchdog already fenced any timed-out attachment.
        if (source === 'run') scopedRouter.invalidateIfActive(request)
        source = 'reconcile'
        result = restored() ?? await reconcile()
        if (host.suspended?.()) return { state: 'unknown', request }
      }
    }
    const saved = scopedRouter.begin(work)
    if (saved.state === 'decided' || saved.state === 'failed') return saved
    if (saved.request.routerRequestSeq !== request.routerRequestSeq || result.state === 'unknown'
        || source !== 'reconcile' && !scopedRouter.isActive(request))
      return { state: 'unknown', request: saved.request }
    if (result.state === 'decided') {
      const decision = result.decision
      if (source === 'reconcile') return { state: 'decided', decision: scopedRouter.reconciled(request, decision) }
      return { state: 'decided', decision: scopedRouter.commit(request, () => decision) }
    }
    const decision = host.decision(request)
    if (decision) return { state: 'decided', decision: scopedRouter.reconciled(request, decision) }
    const code = result.state === 'absent' ? 'TIMEOUT' : result.code
    if (code === 'TIMEOUT' || code === 'EMPTY_RESPONSE') {
      scopedRouter.quarantine(request)
      host.authorize(work)
    }
    const failure: Failure | undefined = result.state === 'absent'
      ? { sessionId: request.sessionId, requestId: request.requestId, routerRequestSeq: request.routerRequestSeq,
        turn: 0, code, at: new Date().toISOString(), model: host.model?.(request) ?? 'default' }
      : result.receipt
    attempt = scopedRouter.failed(work, request, code, failure && host.recovery ? { owner: host.recovery, failure } : undefined)
  }
  return attempt
}
