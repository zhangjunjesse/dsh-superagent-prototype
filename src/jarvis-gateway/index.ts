/** Optional same-process plugin. A durable ledger, rather than the timer, owns outstanding work. */
import type { Context } from '@deepseek-ai/cordis'
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type {} from '../app/runtime.ts'
import { GatewayLedger } from './ledger.ts'
import { GatewayService } from './service.ts'
import { GatewayPump } from './pump.ts'
import { jarvisKind, SourceBackend } from './source.ts'
export { GatewayService, GatewayLedger, GatewayPump }
// Read-only host projections share the Core's actual stage and persisted identity rules.
export { ticketStage, latestAssignment, reportReference, key } from '../core/index.ts'
export * from './contracts.ts'

declare module '@deepseek-ai/cordis' { interface Context { jarvisGateway: GatewayService } }
export const name = 'dsh-superagent-jarvis-gateway'
export const inject = ['orchestrator']
export const GatewayConfig = z.object({ stateDir: z.string().refine(isAbsolute), deploymentId: z.string().min(1), principalId: z.string().min(1) }).strict()

const frozenPhases = new Set(['queued', 'draining', 'stopping', 'backing_up', 'switching', 'starting', 'verifying', 'rolling_back', 'releasing'])
const recoveryRequired = z.object({ needsRecovery: z.literal(true) })

// The watchdog replaces files atomically. Include the inode so equal-length
// replacements in the same clock tick still invalidate the cached decision.
function cachedHold(path: string, check: (record: Record<string, unknown>) => boolean) {
  let previous: string | undefined, held = false
  return () => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat) { previous = undefined; return false }
    if (!stat.isFile()) return true
    const key = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
    if (key !== previous) {
      const record = JSON.parse(readFileSync(path, 'utf8'))
      held = !record || typeof record !== 'object' || Array.isArray(record) || check(record)
      previous = key
    }
    return held
  }
}

function verificationHold(home: string | undefined) {
  if (!home) return () => false
  const dir = join(home, 'self-update')
  const journal = join(dir, 'restore-journal.json')
  const transaction = cachedHold(join(dir, 'transaction.json'), tx => frozenPhases.has(String(tx.phase)))
  const recovery = cachedHold(join(dir, 'state.json'), state => state.needsRecovery === true ||
    recoveryRequired.safeParse(state.lastResult).success)
  return () => {
    try { return !!lstatSync(journal, { throwIfNoEntry: false }) || transaction() || recovery() }
    catch { return true } // Retry unreadable or partially replaced records on the next poll.
  }
}

export function apply(ctx: Context, raw: unknown): void {
  const config = GatewayConfig.parse(raw)
  const held = verificationHold(process.env.DSH_HOME)
  if (!held()) return start(ctx, config, held)
  // Opening the ledger can migrate SQLite. Defer the whole plugin until safe.
  ctx.effect(() => {
    const resume = () => {
      if (held()) { timer = setTimeout(resume, 250); return }
      try { start(ctx, config, held) }
      catch (error) {
        ctx.logger.warn('Gateway startup failed: %s', String(error))
        timer = setTimeout(resume, 1000)
      }
    }
    let timer = setTimeout(resume, 250)
    return () => clearTimeout(timer)
  })
}

function start(ctx: Context, config: z.infer<typeof GatewayConfig>, held: () => boolean): void {
  const identity = { deploymentId: config.deploymentId, principalId: config.principalId }
  const ledger = new GatewayLedger(join(config.stateDir,'jarvis-gateway.sqlite'),identity)
  let unregister: (() => void) | undefined
  try {
    const kind = jarvisKind(ledger,identity)
    if (kind.channel) {
      const send = kind.channel.send
      kind.channel.send = async (...args) => {
        if (held()) throw new Error('Gateway delivery paused for update')
        return send(...args)
      }
    }
    unregister = ctx.effect(() => ctx.orchestrator.sources.register(kind))
    const source = ctx.orchestrator.context(kind)
    // Both enqueue and direct SourceBackend.submit check availability.
    const backend = new class extends SourceBackend {
      override available() { return !held() && super.available() }
    }(source, identity)
    const service = new class extends GatewayService {
      override reviewDelivery(...args: Parameters<GatewayService['reviewDelivery']>) {
        return !held() && super.reviewDelivery(...args)
      }
      override resolveAutonomy(...args: Parameters<GatewayService['resolveAutonomy']>) {
        if (held()) throw new Error('Gateway reconciliation paused for update')
        return super.resolveAutonomy(...args)
      }
    }(ledger, backend, identity)
    const pump = new GatewayPump(ledger,backend)
    ctx.provide('jarvisGateway',service)
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined, pending: Promise<void> | undefined
    const step = () => {
      if (stopped) return
      if (held()) { timer = setTimeout(step, 250); return }
      pending = pump.tick(held).then(() => {
        if (held()) return
        const ready = backend.available()
        source.report('jarvis-gateway', {
          state: ready ? 'ready' : 'paused', detail: ready ? 'Jarvis Gateway ready' : 'Waiting for configured Jarvis source',
          at: new Date().toISOString(),
        })
      }).catch(error => {
        if (held()) return
        source.report('jarvis-gateway',{state:'error',detail:'Gateway reconciliation failed',at:new Date().toISOString()})
        ctx.logger.warn('Gateway reconciliation failed: %s',String(error))
      })
        .finally(() => { if (!stopped) timer = setTimeout(step,1000) })
    }
    ctx.effect(() => {
      step()
      return async () => { stopped = true; clearTimeout(timer); await pending; ledger.close() }
    })
  } catch (error) { unregister?.(); ledger.close(); throw error }
}
