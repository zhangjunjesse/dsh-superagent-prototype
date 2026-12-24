/** Use-time admission for pull tickets. Source availability never delays the first Worker turn. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { liveTicket, runningAssignment, type Assignment, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { evaluateTaskMaterialAdmission, MaterialToolSchema, TaskMaterialBundleSchema,
  taskRequirementsForTarget, type MaterialTool, type TaskMaterialBindingInput, type TaskMaterialProvider,
  type TaskMaterialRequirement } from './task-materials.ts'

const identifier = z.string().min(1).max(200)
export const OperationScopeSchema = z.strictObject({
  receiver: identifier,
  parent: z.strictObject({ instanceId: identifier, delegationId: identifier, ticketId: identifier, assignmentId: identifier, decisionId: identifier }),
})
export type OperationScope = z.infer<typeof OperationScopeSchema>
export const OperationAuthoritySchema = OperationScopeSchema.extend({ tool: MaterialToolSchema })
export type OperationAuthority = z.infer<typeof OperationAuthoritySchema>

/** Business adapters keep their own checks. This additional guard only intersects their required native capabilities. */
export function hasOperationGrant(tool: MaterialTool, tools: readonly string[]): boolean {
  switch (tool) {
    case 'read_project_repository':
    case 'orchestrator_read_delivered_github_file':
    case 'orchestrator_verify_prior_github_draft':
      return tools.includes('read')
    case 'orchestrator_inspect_github_draft':
    case 'orchestrator_prepare_github_draft':
    case 'orchestrator_commit_github_draft':
    case 'orchestrator_deliver_github_draft':
      return tools.some(name => ['write', 'edit', 'bash', 'pwsh'].includes(name))
    case 'research_propose_candidate':
      return tools.includes('read') && tools.includes('write')
    default: return tools.includes(tool)
  }
}

type Action = TaskMaterialRequirement['operation']
const actions: Record<MaterialTool, Action[]> = {
  read: ['read'], read_image: ['read'], glob: ['read'], grep: ['read'], write: ['execute'], edit: ['execute'],
  web_fetch: ['read'], web_search: ['read'], read_project_repository: ['read'],
  orchestrator_read_delivered_github_file: ['read'], orchestrator_inspect_github_draft: ['read', 'verify'],
  orchestrator_verify_prior_github_draft: ['read', 'verify'], orchestrator_prepare_github_draft: ['read', 'execute'],
  orchestrator_commit_github_draft: ['execute'], orchestrator_deliver_github_draft: ['execute'], research_propose_candidate: ['execute'],
  run_model_verification: ['verify'],
  // Shell commands are opaque. Never infer a safe subset of their capabilities from a command string.
  bash: ['read', 'verify', 'execute'], pwsh: ['read', 'verify', 'execute'],
}
const local = new Set<MaterialTool>(['read', 'read_image', 'glob', 'grep', 'write', 'edit'])
const contracts = family<TaskMaterialRequirement[], [string, string, string]>('process-runtime:operation-contract:')
interface MaterialOwner {
  store: Store
  instanceId: string
  provider?: TaskMaterialProvider
  verified?(ticket: string, assignment: string, key: string): void
  pull(ticket: Ticket): boolean
  permits(ticket: Ticket, assignment: Assignment, tool: MaterialTool): boolean
  requirements(ticket: Ticket): readonly TaskMaterialRequirement[]
}

const obsolete = () => new Error('Worker operation is no longer authorized for the original assignment')
const unavailable = () => new Error('当前操作的资料或权限暂时无法核实。可继续其他工作，缺少资料时请在原工单求助。')

/** The original assignment fixes the contract. Every invocation refreshes facts, never authority. */
export function checkWorkerOperation(owner: MaterialOwner, original: Ticket, name: string, assignmentId?: string) {
  if (!owner.pull(original)) return
  const parsed = MaterialToolSchema.safeParse(name)
  if (!parsed.success) return // Reports, source discovery, help and cleanup are independent of external prerequisites.
  const tool = parsed.data, operations = actions[tool]
  const applies = (item: TaskMaterialRequirement) => operations.includes(item.operation)
    && (item.tool ? item.tool === tool : !local.has(tool))
  const read = () => {
    const ticket = owner.store.tickets.get(original.id), assignment = ticket && runningAssignment(ticket)
    if (!ticket || !assignment || !liveTicket(ticket) || ticket.decisionId !== original.decisionId
      || !owner.pull(ticket) || !assignmentId || assignment.id !== assignmentId || !owner.permits(ticket, assignment, tool)) throw obsolete()
    const requirements = taskRequirementsForTarget(owner.requirements(ticket), owner.instanceId).filter(applies)
    const basis = ticket.mandate.basis, parent = basis.via === 'delegation' ? basis.delegation : undefined
    const input: TaskMaterialBindingInput = {
      ticket: { id: ticket.id, title: ticket.title, decisionId: ticket.decisionId, scope: ticket.mandate.scope,
        strength: ticket.mandate.strength, originTriggerId: ticket.origin.triggerId, ...(ticket.execution?.name && { executionName: ticket.execution.name }) },
      assignment: { id: assignment.id, state: assignment.state },
      targetInstanceIds: [owner.instanceId], declaredRequirements: requirements,
      invocation: { tool, operations: [...operations], ...(parent && { parent: {
        instanceId: parent.parentInstanceId, delegationId: parent.delegationId, ticketId: parent.parentTicketId,
        assignmentId: parent.parentAssignmentId, decisionId: parent.parentDecisionId,
      } }) },
    }
    return input
  }
  if (local.has(tool) && !taskRequirementsForTarget(owner.requirements(original), owner.instanceId).some(applies)) return
  const input = read()
  return verify(owner, tool, input, read, applies)
}

async function verify(owner: MaterialOwner, tool: MaterialTool, input: TaskMaterialBindingInput, read: () => TaskMaterialBindingInput,
  applies: (item: TaskMaterialRequirement) => boolean) {
  const key = contracts(input.ticket.id, input.assignment.id, tool)
  let bundle
  try {
    const response = owner.provider ? await owner.provider(structuredClone(input))
      : { requirements: input.declaredRequirements, facts: [] }
    bundle = TaskMaterialBundleSchema.parse(response)
  } catch { throw unavailable() } // Provider errors and malformed data may carry credentials.
  if (!isDeepStrictEqual(read(), input)) throw obsolete()
  const requirements = taskRequirementsForTarget(bundle.requirements, owner.instanceId).filter(applies)
  const byId = new Map(requirements.map(item => [item.id, item]))
  // A failed first probe also binds. Removal, relabelling or a later missing adapter cannot turn it into a pass.
  const prior = owner.store.get(key)
  for (const required of [...input.declaredRequirements ?? [], ...prior ?? []]) {
    if (required.required && !isDeepStrictEqual(byId.get(required.id), required)) throw unavailable()
  }
  if (requirements.length && !isDeepStrictEqual(requirements, prior)) owner.store.set(key, requirements)
  const declared = new Set(bundle.requirements.map(item => item.id))
  if (bundle.facts.some(fact => !declared.has(fact.requirementId))) throw unavailable()
  const facts = bundle.facts.filter(item => byId.has(item.requirementId))
  let result
  try { result = evaluateTaskMaterialAdmission(requirements, facts, Date.now(), owner.instanceId) }
  catch { throw unavailable() }
  if (result.status !== 'ready') {
    const missing = result.requirements.filter(item => item.state !== 'verified' && byId.get(item.id)?.required)
    throw new Error('当前操作缺少可核实资料，请在原工单求助。' + missing.map(item => item.id + ' (' + item.state + ')').join('、'))
  }
  owner.verified?.(input.ticket.id, input.assignment.id, key)
}
