/** Resolves and seeds per-role default models on sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { RoleModel } from '../policy.ts'

type ControllerAgents = {
  selectForNextRequest?: (agent: Agent, selection: ModelSelection) => void
}

const fallbackOverrides = new WeakMap<Agent, () => void>()

function sameSelection(left: ModelSelection, right: ModelSelection): boolean {
  const leftEffort = left.reasoningEffort === undefined ? undefined : String(left.reasoningEffort)
  const rightEffort = right.reasoningEffort === undefined ? undefined : String(right.reasoningEffort)
  return left.provider === right.provider && left.model === right.model && leftEffort === rightEffort
}

/** Track selections for the next request separately from headers of an already assembled request. */
export class SessionModel {
  private lastUsed?: ModelSelection
  private pending?: ModelSelection
  get effective() { return this.pending ?? this.lastUsed }

  observe(event: SessionEvent) {
    if (event.type === 'model/selection') {
      const { provider, model, reasoningEffort } = event.data
      this.pending = { provider, model, ...(reasoningEffort !== undefined && { reasoningEffort: ReasoningEffortId(reasoningEffort) }) }
    } else if (event.type === 'request/header') {
      const config = event.data.header?.config
      if (!config) return
      this.lastUsed = {
        provider: config.provider,
        model: config.model,
        ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(String(config.reasoningEffort)) }),
      }
      if (this.pending && sameSelection(this.pending, this.lastUsed)) this.pending = undefined
    }
  }
}

function effectiveSessionModel(session: Agent['session']): ModelSelection | undefined {
  const model = new SessionModel()
  for (const event of session.snapshotEvents()) model.observe(event)
  return model.effective
}

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/**
 * Seed a role's configured model onto a brand-new session before its first request, or sync an existing
 * session (such as a long-lived orchestrator) when `syncExisting` is true and its effective model differs.
 */
export async function initializeRoleModel(
  ctx: Context,
  agent: Agent,
  model: RoleModel | null,
  options?: { syncExisting?: boolean },
): Promise<void> {
  if (!model) return
  const existing = effectiveSessionModel(agent.session)
  if (existing && !options?.syncExisting) return
  const selected = await resolveRoleModel(ctx, model)
  if (existing && sameSelection(existing, selected)) return
  // Prefer DSH's Session-local selection API when mounted so live selection state, request notices, and
  // modelSelection projections stay synchronized without mutating the global DSH default.
  const controllerAgents = (ctx as unknown as { sessionController?: { agents?: ControllerAgents } }).sessionController?.agents
  if (typeof controllerAgents?.selectForNextRequest === 'function') {
    controllerAgents.selectForNextRequest(agent, selected)
  } else {
    fallbackOverrides.get(agent)?.()
    agent.session.append('model/selection', selected)
    let initial = true
    let assembled: ModelSelection | undefined
    const dispose = agent.ctx.effect(() => {
      const disposers = [
        agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
          const selection = initial ? selected : undefined
          const result = await next()
          assembled = selection
          return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
        }, { prepend: true }),
        agent.ctx.on('agent/request', async (_payload, next) => {
          const result = await next()
          if (!assembled) return result
          const { reasoningEffort: _inherited, ...rest } = result
          return { ...rest, ...assembled }
        }, { prepend: true }),
        ctx.on('session/event', (session, event) => {
          if (session !== agent.session) return
          if (event.type === 'model/selection' || event.type === 'request/header' && sameSelection(event.data.header.config, selected))
            initial = false
        }),
      ]
      return () => {
        if (fallbackOverrides.get(agent) === dispose) fallbackOverrides.delete(agent)
        disposers.forEach(stop => stop())
      }
    })
    fallbackOverrides.set(agent, dispose)
  }
  await ctx.sessionPersistence.flush()
}
