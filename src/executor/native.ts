/** Real same-process DSH operations for the original executor; also used by host adapters. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { isRouterActivity, type ExecutorNativePort, type NativeSessionEvent } from '../app/runtime-ports.ts'
import { prepareCommand } from '../infra/command-line.ts'
import { runAsWorker, verifyDirectory } from '../infra/environment.ts'
import { cancelled, collectJob, killJobs, runningJobs, stopBackground, stopSubagents, untilQuiet } from './background.ts'

// The standalone executor has no process host journal. Only the owning Session's
// registration and producer settlement can certify the end of a detached shell job.
function pendingShellJobs(sessionId: string, events: readonly { type: string; data: unknown }[]): boolean {
  const pending = new Set<string>()
  for (const event of events) {
    if (event.type !== 'job/registered' && event.type !== 'job/settled') continue
    const data = event.data as { owner: string; kind: string; jobId: string; startedAt: number;
      cause?: string; producerReported?: boolean; status?: string; detail?: string }
    if (data.owner !== sessionId || !['bash', 'pwsh'].includes(data.kind)) continue
    const id = JSON.stringify([data.kind, data.jobId, data.startedAt])
    if (event.type === 'job/registered') pending.add(id)
    else if (data.cause === 'producer' && data.producerReported === true
      && data.status === 'completed' && /^exit code: \d+$/.test(data.detail ?? '')) pending.delete(id)
  }
  return pending.size > 0
}

export function localExecutorNative(ctx: Context, ownsSession?: (sessionId: string) => boolean, lifecycleStopping?: () => boolean): ExecutorNativePort {
  const agent = (id: string) => ctx.agents.get(id as SessionId)
  const requireAgent = (id: string): Agent => {
    const value = agent(id)
    if (!value) throw new Error(`Worker Session ${id} is not loaded`)
    return value
  }
  return {
    current(id) { const value = agent(id); return value ? { id: value.id, status: value.status } : undefined },
    listen(listener: (event: NativeSessionEvent) => void) {
      const owns = (id: string) => !ownsSession || ownsSession(id)
      const userAborts = new Set<string>()
      const disposers = [
        ctx.on('agent/assistant-stream', ({ agent, frame }) => {
          if (agent.id.startsWith('router/') && isRouterActivity(frame) && owns(agent.id))
            listener({ kind: 'activity', sessionId: agent.id })
        }),
        ctx.on('agent/status', ({ agent, status }) => {
          if (!owns(agent.id)) return
          // A shutdown can end several steps, including ones awakened by draining children.
          // Scope this fence to the listener's owner so a reused Agent starts clean.
          const stopped = status === 'idle' && lifecycleStopping?.() === true
          const userAborted = userAborts.delete(agent.id)
          const interrupted = status === 'idle' && (cancelled.delete(agent) || userAborted)
          listener({ kind: 'status', sessionId: agent.id, status, cancelled: stopped || interrupted,
            ...(stopped && { lifecycleStopping: true }) })
        }),
        ctx.on('agent/inbox/claimed', ({ agent, message }) => { if (owns(agent.id)) listener({ kind: 'claimed', sessionId: agent.id, human: message.source.kind === 'user' }) }),
        ctx.on('session/event', (session, event) => {
          if (!owns(session.id)) return
          // Internal cleanup also uses DSH's user cause. Preserve the distinction across the native journal.
          const aborted = event.type === 'turn/end' && event.data.reason.kind === 'aborted' && event.data.reason.reason.kind === 'user'
          const internal = aborted && (lifecycleStopping?.() || cancelled.has(agent(session.id)!))
          if (aborted && !internal) userAborts.add(session.id)
          if (event.type === 'turn/start') userAborts.delete(session.id)
          listener({ kind: 'event', sessionId: session.id, event, ...(internal && { internalCancellation: true }) })
        }),
        ctx.on('agent/error', ({ agent, error }) => {
          if (owns(agent.id)) listener({ kind: 'error', sessionId: agent.id, error,
            ...(lifecycleStopping?.() && { lifecycleStopping: true }) })
        }),
        ctx.on('agent/disposed', ({ agent }) => { if (owns(agent.id)) listener({ kind: 'disposed', sessionId: agent.id }) }),
      ]
      return () => { for (const dispose of disposers) dispose() }
    },
    async cancel(id, keepInbox) {
      const current = agent(id)
      if (!current) return
      if (current.status !== 'idle') cancelled.add(current)
      current.cancel({ kind: 'user' }, { keepInbox })
    },
    async whenIdle(id) { await requireAgent(id).whenIdle() },
    async removePending(id, ids) { for (const message of ids) requireAgent(id).inbox.remove(message as MessageId) },
    async events(id) { return requireAgent(id).session.snapshotEvents() },
    async pendingShell(id) { return pendingShellJobs(id, requireAgent(id).session.snapshotEvents()) },
    async runPrepare(command, cwd, environment, signal) { await runAsWorker(ctx.subprocess, prepareCommand(command), cwd, signal, environment) },
    verifyDirectory: (directory, signal, environment) => verifyDirectory(directory, ctx.subprocess, signal, environment),
    stopBackground: (id, reason, keepInbox) => stopBackground(ctx, id, reason, keepInbox),
    async stopSubagents(id, keepInbox) { const value = agent(id); if (value) await stopSubagents(ctx, value, keepInbox) },
    async runningJobs(id, except) { return runningJobs(ctx, id, except) },
    collectJob: (id, job, signal) => collectJob(ctx, id, job, signal),
    untilQuiet: (id, signal, except) => untilQuiet(ctx, requireAgent(id), signal, except),
    killJobs: (id, reason, except) => killJobs(ctx, id, reason, except),
  }
}
