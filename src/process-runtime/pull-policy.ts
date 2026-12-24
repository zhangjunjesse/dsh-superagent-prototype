/** Pin the protocol with the ticket. An upgraded host cannot reinterpret an old assignment. */
import type { Store } from '../app/store.ts'
import type { Ticket, Trigger } from '../core/index.ts'
import { family } from '../kv.ts'
import { delegationTaskContext } from '../sources/delegation-context.ts'

const pulls = family<{ decisionId: string; triggerId: string }, [string]>('process-delegation:pull-v1:')

export function pullOrigin(trigger: Trigger | undefined, available: boolean): boolean {
  if (!trigger) return false
  if (trigger.source === 'delegation') return delegationTaskContext(trigger)?.materialMode === 'pull'
  // Research exercises carry their own fixed source snapshot and evidence protocol.
  if (!available || trigger.source !== 'jarvis') return false
  const context = trigger.meta?.userContext as { requirements?: unknown } | undefined
  return !!context?.requirements || !/^\[RSI-RESEARCH\/[a-f0-9]{64}\](?:\r?\n|$)/.test(trigger.text)
}

export function pinPull(store: Store, ticket: Ticket, available: boolean): boolean {
  if (!pullOrigin(store.triggers.get(ticket.origin.triggerId), available)) return false
  if (!available) throw new Error('This process cannot serve the requested material protocol')
  store.set(pulls(ticket.id), { decisionId: ticket.decisionId, triggerId: ticket.origin.triggerId })
  return true
}

export function isPullTicket(store: Store, ticket: Ticket): boolean {
  const binding = store.get(pulls(ticket.id))
  if (binding === undefined) return false
  if (binding.decisionId !== ticket.decisionId || binding.triggerId !== ticket.origin.triggerId)
    throw new Error('The original material protocol binding changed')
  return true
}

export const pullRule = 'Start authorized Workers even if sources, credentials or CI are missing. Assign the outcome, scope and acceptance criteria. Each Worker chooses its own inputs after launch. Coordinate help through the original direct assignment, keep independent branches running, verify each dependent operation and judge the actual delivered version. A source, health check or report alone is never a passing result.'
