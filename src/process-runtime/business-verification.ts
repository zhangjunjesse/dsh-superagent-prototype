/** Only a trusted observer of the original jobs may supply business observations.
 * Worker summaries, arbitrary attachments and shell exit codes are never input. */
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { latestAssignment, liveTicket, reportReference, type Assignment, type Ticket } from '../core/index.ts'
import { family } from '../kv.ts'
import { BusinessPlanSchema, BusinessStepSchema, fingerprint, UserContextSchema, type GatewayVerification, type MatterRequirements } from '../jarvis-gateway/contracts.ts'
import { isPullTicket } from './pull-policy.ts'

const text = BusinessStepSchema.shape.id
const producer = z.strictObject({ instanceId: text, ticketId: text, assignmentId: text })
export type BusinessProducer = z.infer<typeof producer>
export interface BusinessQuery {
  workRef: string; ticketId: string; decisionId: string; assignmentId: string; reviewId: string; evidenceRef: string
  requirements: MatterRequirements; producers: BusinessProducer[]
}
export type BusinessObserver = (query: BusinessQuery) => Promise<unknown>

// The trusted adapter reads original events from completed jobs. It cannot
// submit the plan here or choose which criterion represents production.
const observation = BusinessStepSchema.extend({
  jobId: text, version: text, observed: text, evidence: text, producer,
  frontendVersion: text.optional(), backendVersion: text.optional(), requestRef: text.optional(), responseRef: text.optional(),
  outcome: z.enum(['passed', 'failed', 'untested']),
})
const observationSet = z.strictObject({
  queryDigest: z.string().length(64), version: text,
  jobs: z.array(z.strictObject({ id: text, producer, workRef: text, matterId: text, requirementsRevision: text, version: text,
    environment: text, production: z.boolean().optional(), finished: z.literal(true), operations: z.array(observation).min(1).max(500) })).min(1).max(500),
})
type Assessment = Omit<GatewayVerification, 'reportRef'>
const results = family<{ ticketId: string; assignmentId: string; assessedAt: string; binding: string; assessment: Assessment; observations: unknown; reportRef?: string }, [string]>('process-delegation:business-results:')
const same = (a: BusinessProducer, b: BusinessProducer) => a.instanceId === b.instanceId && a.ticketId === b.ticketId && a.assignmentId === b.assignmentId

export function assessBusiness(query: BusinessQuery, raw: unknown): Assessment {
  const { workRef, requirements: { matterId, requiredChecks, targetMilestone, requirementsRevision } } = query
  const base = { workRef, matterId, targetMilestone, requirementsRevision, requiredChecks }
  const incomplete = { ...base, outcome: 'incomplete' as const, checks: [] }
  const original = BusinessPlanSchema.safeParse(query.requirements.plan)
  const parsed = observationSet.safeParse(raw)
  if (!original.success || !parsed.success || parsed.data.queryDigest !== fingerprint(query)
    || !requiredChecks.length || new Set(requiredChecks).size !== requiredChecks.length) return incomplete
  const plan = original.data, { version, jobs } = parsed.data
  const ids = plan.checks.map(step => step.id)
  const metered = new Set(plan.modelChecks)
  if (metered.size !== (plan.modelChecks?.length ?? 0) || metered.size && (!plan.version ||
    [...metered].some(id => id === plan.productionCheckId || !plan.checks.some(step => step.id === id && step.channel === 'browser'))))
    return incomplete
  const positions = new Map(ids.map((id, index) => [id, index]))
  if (plan.requirementsRevision !== requirementsRevision || plan.version && plan.version !== version
    || positions.size !== ids.length || !requiredChecks.every(id => positions.has(id))
    || targetMilestone === '更新生产' && !plan.productionTarget
    || plan.productionTarget && !plan.productionCheckId
    || plan.productionCheckId && !positions.has(plan.productionCheckId)) return incomplete

  const excluded = new Set(query.requirements.rework?.excluded)
  const jobIds = new Set<string>(), evidence = new Set<string>(), traces = new Map<string, string>()
  const checks: Assessment['checks'] = []
  for (const job of jobs) {
    if (excluded.has(fingerprint(['job', [job.producer.instanceId, job.id]]))) return incomplete
    if (jobIds.has(job.id) || job.workRef !== workRef || job.matterId !== matterId || job.requirementsRevision !== requirementsRevision
      || job.version !== version || !query.producers.some(p => same(p, job.producer))) return incomplete
    // The designated production check must run on the pinned deployment.
    // Other SOP work (for example an isolated audit) need not use production.
    const target = plan.productionTarget
    if (target && (job.operations.some(op => op.id === plan.productionCheckId) || job.production || job.environment === target.environment)
      && (job.production !== true || job.environment !== target.environment)) return incomplete
    jobIds.add(job.id)
    let prior = -1
    for (const op of job.operations) {
      if (excluded.has(fingerprint(['evidence', op.evidence]))) return incomplete
      const index = positions.get(op.id)
      if (index === undefined || index <= prior || checks[index] || evidence.has(op.evidence)
        || op.jobId !== job.id || op.version !== version || !same(op.producer, job.producer)) return incomplete
      prior = index
      evidence.add(op.evidence)
      const step = plan.checks[index]!
      if (metered.has(step.id) && (job.environment !== 'isolated-browser' || job.production !== false ||
        !/^test-[a-f0-9]{64}$/.test(job.id) || !/^model-[a-f0-9]{64}$/.test(op.evidence))) return incomplete
      if (op.producer.instanceId !== step.instanceId || op.sopRevision !== step.sopRevision
        || op.channel !== step.channel || op.role !== step.role || op.entry !== step.entry
        || op.action !== step.action || op.expected !== step.expected) return incomplete
      if (op.channel === 'browser' && (op.frontendVersion !== version || op.backendVersion !== version
        || !op.requestRef || !op.responseRef)) return incomplete
      // Multiple assertions may refer to one request in a single trace, but
      // independent jobs must never borrow another job's browser traffic.
      for (const ref of [op.requestRef, op.responseRef]) {
        if (!ref) continue
        if (traces.has(ref) && traces.get(ref) !== job.id) return incomplete
        traces.set(ref, job.id)
      }
      const { producer: actor, ...detail } = op
      const outcome = op.outcome === 'passed' && op.observed !== op.expected ? 'failed' : op.outcome
      checks[index] = { ...detail, producer: actor.instanceId, ticketId: actor.ticketId,
        assignmentId: actor.assignmentId, environment: job.environment,
        ...(job.production !== undefined && { production: job.production }), outcome }
    }
  }
  if (evidence.size !== ids.length) return incomplete
  return { ...base, plan, requiredChecks: ids, checks, outcome: checks.some(c => c.outcome === 'failed') ? 'failed'
    : checks.some(c => c.outcome !== 'passed') ? 'incomplete' : 'passed' }
}

/** The original review owns the conclusion. Recovery and both gateway delivery paths read that same record. */
export class BusinessVerification {
  constructor(private readonly store: Store, private readonly observer: BusinessObserver | undefined,
    private readonly producers: (ticket: Ticket) => BusinessProducer[]) {}
  scope(ticket: Ticket) {
    if (!isPullTicket(this.store, ticket)) return
    const origin = this.store.triggers.get(ticket.origin.triggerId)
    if (origin?.source !== 'jarvis') return
    const ids = [...new Set([ticket.origin.triggerId, ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])])]
    const scopes = new Map<string, MatterRequirements>()
    const automated = new Set<string>(), revisions = new Map<string, string>()
    for (const id of ids) {
      const trigger = id === ticket.origin.triggerId ? origin : this.store.triggers.get(id)
      if (trigger?.source !== 'jarvis') continue
      const meta = trigger.meta as Record<string, unknown> | undefined
      if (!meta?.userContext) continue
      const context = UserContextSchema.parse(meta.userContext)
      const items = context.requirementsBatch ?? (context.requirements ? [context.requirements] : [])
      const established = scopes.size > 0
      for (const item of items) {
        const prior = scopes.get(item.matterId)
        if (established && !prior) throw new Error('原工单关联的事项不一致')
        const revision = item.matterId + ':' + item.requirementsRevision
        const digest = fingerprint(item)
        if (revisions.has(revision) && revisions.get(revision) !== digest)
          throw new Error('同一事项修订的验收计划发生变化')
        revisions.set(revision, digest)
        if (item.plan !== undefined || item.rework?.requiresPlan) automated.add(item.matterId)
        scopes.set(item.matterId, item)
      }
    }
    // A later revision can restore a missing plan. Never substitute an earlier
    // revision's successful observations for that latest revision.
    for (const id of automated) if (scopes.get(id)?.plan === undefined)
      throw new Error('原工单安排了自动检查，请先核对新要求对应的检查项目。')
    const workRef = (origin.meta as Record<string, unknown> | undefined)?.workRef
    if (scopes.size && typeof workRef === 'string') return { workRef, items: [...scopes.values()] }
  }
  private queries(ticket: Ticket, assignment: Assignment) {
    const scope = this.scope(ticket)
    if (!scope) return
    const review = assignment.resultReviews?.at(-1)
    if (!review) throw new Error('必须按原验收标准复核本次报告')
    // All scoped work still needs the original review. Only an explicit plan
    // authorizes an observer query. Keep the original batch identity for retries.
    const planned = scope.items.filter(item => item.plan !== undefined)
    const manual = scope.items.filter(item => item.plan === undefined)
    const producers = planned.length ? this.producers(ticket) : []
    const queries = planned.map(requirements => ({ workRef: scope.workRef, requirements, ticketId: ticket.id,
      decisionId: ticket.decisionId, assignmentId: assignment.id, reviewId: review.id, evidenceRef: review.evidenceRef, producers }))
    return { workRef: scope.workRef, batch: scope.items.length > 1, queries, manual }
  }
  // Preserve existing single-matter keys. All members of a batch share the review but own different evidence.
  private recordKey(query: BusinessQuery, batch: boolean) {
    return results(batch ? fingerprint([query.reviewId, query.requirements.matterId]) : query.reviewId)
  }
  async refresh(ticketId: string, assignmentId: string, reviewId: string) {
    const read = () => {
      const ticket = this.store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
      if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.resultReviews?.at(-1)?.id !== reviewId)
        throw new Error('原指派或报告已变更')
      return this.queries(ticket, assignment)
    }
    const scope = read()
    if (!scope?.queries.length) return
    const { queries, batch } = scope
    const pending = await Promise.all(queries.map(async query => {
      // Retrying one failed member must not start its siblings again. The immutable review,
      // evidence, producer set and requirements all participate in checked()'s binding.
      const key = this.recordKey(query, batch)
      const existing = batch && this.checked(query, batch)
      if (existing) return { key, value: existing }
      let observations: unknown = null
      try { observations = await this.observer?.(structuredClone(query)) ?? null }
      catch { /* Record this matter as incomplete. A peer's observations remain independent. */ }
      const assessment = assessBusiness(query, observations)
      return { key, value: { ticketId, assignmentId,
        assessedAt: new Date().toISOString(), binding: fingerprint(query), assessment, observations: assessment.checks.length ? observations : null } }
    }))
    this.store.atomic(() => {
      if (fingerprint(read()) !== fingerprint(scope)) throw new Error('验收期间执行方或原要求发生变化')
      for (const { key, value } of pending) this.store.set(key, value)
    })
    if (batch && pending.some(item => item.value.assessment.outcome !== 'passed')) {
      const items = pending.map(({ value: { assessment: { matterId, requirementsRevision, outcome } } }) =>
        ({ matterId, requirementsRevision, outcome }))
      return { workRef: queries[0]!.workRef, reviewId, items }
    }
  }
  private checked(query: BusinessQuery, batch: boolean) {
    const record = this.store.get(this.recordKey(query, batch))
    if (record?.binding === fingerprint(query) && record.assessment.outcome === 'passed'
        && fingerprint(assessBusiness(query, record.observations)) === fingerprint(record.assessment)) return record
  }
  verify(ticket: Ticket, assignment: Assignment, summary = assignment.report?.summary) {
    const scope = this.queries(ticket, assignment)
    if (!scope?.queries.length) return
    const { queries, batch } = scope
    const verified = queries.map(query => {
      const key = this.recordKey(query, batch)
      const record = this.checked(query, batch)
      if (!record) {
        const reason = this.store.get(key)?.assessment.outcome === 'failed' ? '实测失败' : '缺少同版本的完整实测记录'
        throw new Error(query.requirements.matterId + ' ' + reason + '，请交回失败或未测项并继续协调，不能通过验收。')
      }
      return { key, record }
    })
    if (!matchesProduction(summary, verified.map(item => item.record.assessment), scope.manual))
      throw new Error('生产实测与原计划指定的角色、入口、操作或证据不符')
    if (assignment.report?.state === 'ready') {
      const reportRef = reportReference(assignment)
      for (const { key, record } of verified) {
        if (record.reportRef && record.reportRef !== reportRef) throw new Error('验收报告已变更')
        this.store.setIfChanged(key, { ...record, reportRef })
      }
    }
  }
  project(ticketId: string, workRef: string, reportRef?: string) {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket || !isPullTicket(this.store, ticket)) return {}
    const mode = { materialMode: 'pull' as const }
    const assignment = latestAssignment(ticket)
    if (!assignment || !reportRef || ticket.cancellation || assignment.report?.state !== 'ready'
      || reportReference(assignment) !== reportRef) return mode
    if (!ticket.ended && this.scope(ticket)) return { ...mode, deferResult: true }
    if (ticket.ended?.outcome !== 'completed' && ticket.ended?.outcome !== 'merged'
      || assignment.resultReviews?.at(-1)?.decision?.kind !== 'accept') return mode
    const scope = this.queries(ticket, assignment)
    if (!scope || scope.workRef !== workRef) return mode
    const officialReport = { workRef, reportRef, summary: assignment.report.summary }
    const { queries, batch, manual } = scope
    const verifications: GatewayVerification[] = []
    for (const query of queries) {
      const record = this.checked(query, batch)
      if (!record || record.reportRef !== reportRef) return mode
      verifications.push({ ...record.assessment, reportRef })
    }
    if (!matchesProduction(assignment.report.summary, verifications, manual)) return mode
    const manualReview = manual.map(({ matterId, requirementsRevision }) => ({ matterId, requirementsRevision }))
    return { ...mode, officialReport, ...(manualReview.length && { manualReview }),
      ...(verifications.length && (batch ? { verifications } : { verification: verifications[0]! })) }
  }
}

function matchesProduction(summary: string | undefined, assessments: Assessment[], manual: MatterRequirements[]) {
  const expected = assessments.filter(item => item.targetMilestone === '更新生产')
  if (!assessments.length) return true
  const lines = summary?.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('生产实测 ')) ?? []
  const optional = new Set(manual.filter(item => item.targetMilestone === '更新生产').map(item => item.matterId))
  if (!expected.length && !optional.size) return true
  const sources = new Set(assessments.flatMap(item => item.checks.map(check => check.evidence.trim())))
  const missing = new Set(expected.map(item => item.matterId))
  for (const line of lines) {
    let row: Record<string, unknown>
    try { row = JSON.parse(line.slice('生产实测 '.length)) } catch { return false }
    if (!row || typeof row !== 'object') return false
    if (typeof row.matterId === 'string' && optional.delete(row.matterId)) {
      if (typeof row.evidence !== 'string' || !row.evidence.trim() || sources.has(row.evidence.trim())) return false
      sources.add(row.evidence.trim())
      continue
    }
    const item = !manual.length && assessments.length === 1 && row.matterId === undefined ? expected[0] : expected.find(a => a.matterId === row.matterId)
    if (!item || !missing.delete(item.matterId)) return false
    const op = item.checks.find(c => c.id === item.plan?.productionCheckId)
    if (!op || !(['version','role','entry','action','observed','evidence'] as const).every(field =>
      op[field] === row[field] && op[field].length <= 240)) return false
  }
  return missing.size === 0
}
