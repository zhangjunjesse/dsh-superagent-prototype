/** Resolves and seeds per-role default models on sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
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

function effectiveSessionModel(session: Agent['session']): ModelSelection | undefined {
  let lastUsed: ModelSelection | undefined
  let pending: ModelSelection | undefined
  for (const event of session.snapshotEvents()) {
    if (event.type === 'model/selection') {
      const data = event.data as ModelSelection
      pending = {
        provider: data.provider,
        model: data.model,
        ...(data.reasoningEffort === undefined ? {} : { reasoningEffort: data.reasoningEffort }),
      }
    } else if (event.type === 'request/header') {
      const config = (event.data as { header?: { config?: ModelSelection } }).header?.config
      if (!config) continue
      lastUsed = {
        provider: config.provider,
        model: config.model,
        ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(String(config.reasoningEffort)) }),
      }
      if (pending && sameSelection(pending, lastUsed)) pending = undefined
    }
  }
  return pending ?? lastUsed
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
          if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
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
