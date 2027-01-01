/** One legacy incident. No inference from titles, Worker text, or a caller-supplied stage.
 * The offline tool queues a content-bound intent. Only the actual owning Engine may replace a review. */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual as equal } from 'node:util'
import { lockSync } from 'proper-lockfile'
import { z } from 'zod'
import { DecisionLedger } from '../app/scoped-router.ts'
import { SCHEMA_VERSION, Store } from '../app/store.ts'
import { workerDecisionHistory } from '../app/worker-decisions.ts'
import { AcceptanceSpecSchema } from '../core/acceptance-spec.ts'
import { CompletionPolicySchema, hasPendingWork, reportOnly } from '../core/completion-policy.ts'
import { bindDocumentAssignment, delegatedDocumentHandoff, documentCoordinates, recordDocumentEvidence } from '../core/delegated-work.ts'
import { key, latestAssignment, liveTicket, type Assignment, type Engine, type Ticket, type Trigger } from '../core/index.ts'
import { matchesReviewReport } from '../core/result-reviews.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { KV, record, type Key } from '../kv.ts'
import { ArtifactReferenceSchema, CodeCoordinatesSchema } from './artifact-contract.ts'
import { DelegationRequestSchema, verifiedCurrentLineages, verifiedDelegationArtifacts, verifiedDepartmentWaits,
  type DelegationLink, type DelegationRequest, type DepartmentWait } from './delegation-contract.ts'
import type { DelegationBinding } from './delegation-executor.ts'
import { matchesSubmitTaskContext } from './delegation-submission.ts'
import type { InboundDelegations } from './delegation-ingress.ts'
import { DepartmentWaits } from './department-waits.ts'
import { TaskFiles } from './task-files.ts'

const incident = {
  rootTicket: '442bab6db9af9f8590c265d47cabd716', workRef: 'JW-7f03effcd2f4', matter: 'sj-logs-token',
  manager: 'unit-mwr8iikx-ckz0f', parentTicket: '02ba861cb7eb9a6d74ec655b3151a91b', decision: '7093b1e17e40feaf55f5510cce9ca348',
  org: 'unit-mww85x77-haelh', ticket: '25d9a0cffc4f5da720db4f7c8d886679', wait: '792a423cc8ef4af0106059b4b47cca9b',
  review: '26035d99818aa5eab18aa1d9b17b26e8',
} as const
const paths = ['acceptance-checklist.md', 'execution-plan-risks-recovery.md', 'requirements-spec.md']
interface Options { home: string; hubDir: string; org: string; ticket: string; wait: string; apply?: boolean }
interface Owner {
  config: { instanceId: string; stateDir: string }
  store: Store; engine: Engine; departments: DepartmentWaits; inbound: InboundDelegations; held(ticket: Ticket): boolean
}
type Proof = ReturnType<typeof verify>['proof']
interface Intent { version: 1; hubDir: string; digest: string; requestedAt: string }
interface Attestation extends Intent { proof: Proof; at: string; reviewId: string }
const intentKey = record<Intent>('process-planning:pending:' + incident.wait)
const attestationKey = record<Attestation>('process-planning:attestation:' + incident.ticket)
const check: (ok: unknown, message: string) => asserts ok = (ok, message) => { if (!ok) throw new Error(message) }

function fileStamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return
  check(stat.isFile() && stat.nlink === 1n && realpathSync.native(path) === path, '文件路径或权限已变化，请核对文件。')
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':')
}
function read(path: string) {
  const stamp = fileStamp(path)
  check(stamp, '缺少核对所需的文件。')
  const bytes = readFileSync(path)
  check(stamp === fileStamp(path), '核对期间文件已变化，请重新检查。')
  return bytes
}

/** Immutable ignores WAL. Only use it with both sidecars absent. Never create missing sidecars on a dry run. */
function inspect<T>(file: string, fn: (db: DatabaseSync) => T): T {
  function stamp() {
    const main = fileStamp(file), wal = fileStamp(file + '-wal'), shm = fileStamp(file + '-shm')
    check(main && !!wal === !!shm && !fileStamp(file + '-journal'), '数据正在更新或文件不完整，请停止服务后重新核对。')
    return { main, wal, shm: shm?.split(':').slice(0, 2) }
  }
  const before = stamp()
  const db = new DatabaseSync(pathToFileURL(file).href + (before.wal ? '?mode=ro' : '?mode=ro&immutable=1'), { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN')
    const result = fn(db)
    check(equal(before, stamp()), '核对期间数据已变化，请重新检查。')
    return result
  } finally { db.close() }
}
function reader(db: DatabaseSync) {
  const get = <T>(name: Key<T>): T | undefined => {
    const row = db.prepare('SELECT value FROM kv WHERE key=?').get(name)
    return row && JSON.parse(String(row.value))
  }
  check(get(KV.store.schema) === SCHEMA_VERSION, '任务数据版本不同，无法核对这次方案。')
  return { get, ticket: (id: string): Ticket => JSON.parse(String(db.prepare('SELECT value FROM ticket WHERE id=?').get(id)?.value)),
    trigger: (id: string): Trigger => JSON.parse(String(db.prepare('SELECT value FROM trigger WHERE id=?').get(id)?.value)) }
}
type Reader = ReturnType<typeof reader>
function active(store: Reader, id: string, digest?: string) {
  const ticket = store.ticket(id), assignment = latestAssignment(ticket), spec = AcceptanceSpecSchema.parse(ticket.acceptanceSpec)
  check(liveTicket(ticket) && ticket.id === id && !ticket.attention && !ticket.delivery && !ticket.undelivered.length
    && assignment?.state === 'running' && assignment.id === key('assignment', id, String(ticket.assignments.length - 1))
    && spec.targetMilestone === 'deployed_prod' && spec.acceptanceSpecDigest === (digest ?? ticket.acceptanceSpec?.acceptanceSpecDigest)
    && equal(spec, ticket.acceptanceSpec) && equal(spec, assignment.acceptanceSpec)
    && reportOnly(CompletionPolicySchema.parse(ticket.completionPolicy)) && equal(assignment.completionPolicy, ticket.completionPolicy)
    && !ticket.follows?.length && !ticket.pullGrants?.length && !ticket.sourcePullThread && !ticket.joinBarrier
    && !ticket.pullRevision && !Object.keys(ticket.pullRepositories ?? {}).length
    && !ticket.completionEvidence?.facts.handoffs?.length && !ticket.completionEvidence?.facts.deliverables?.length
    && ticket.assignments.every(a => !a.verificationCandidates?.length && !a.documentBinding && !a.documentEvidence
      && !a.resultReviews?.some(r => r.candidateDiffs || r.dynamicRequests?.length || r.verification?.observation.candidates?.length
        || r.verification?.observation.demo || r.verification?.verifiedGateReceipts?.length)),
  '工单、派工、验收要求或代码交付记录已变化。')
  const trigger = store.trigger(ticket.origin.triggerId)
  check(trigger.id === ticket.origin.triggerId && !trigger.dispatch?.joinBarrier, '无法核对最初交办的要求。')
  return { store, ticket, assignment, trigger, spec }
}
interface Incoming {
  source: string; phase: string; prepared: boolean; request: DelegationRequest
  preparation?: { bindingHash: string; continuation?: unknown }
  commands: Record<string, { hash: string; request: DelegationRequest; trigger?: Trigger }>
}
function edge(parent: ReturnType<typeof active>, child: ReturnType<typeof active>, owner: string, org: string,
  ancestors: DelegationLink[], wait: DepartmentWait) {
  const { ticket, assignment, trigger, store } = child
  const parentTicketId = parent.ticket.id, parentAssignmentId = parent.assignment.id, parentDecisionId = parent.ticket.decisionId
  const delegationId = key('delegation', owner, parentTicketId, parentAssignmentId), commandId = key(delegationId, 'submit')
  const out = parent.store.get<DelegationBinding>('process-delegation:out:' + key(parentTicketId, parentAssignmentId))
  const row = store.get<Incoming>('process-delegation:in:' + delegationId), command = row?.commands[commandId]
  const snapshot = out?.snapshot, binding = ticket.mandate.basis
  check(out?.accepted && !out.stopped && !out.finished && !out.replacement && !out.handoff && !out.error
    && !out.parallelTarget && !Object.keys(out.commands).length && snapshot?.status === 'running' && !snapshot.executionStopped
    && snapshot.receipts[commandId] === 'applied' && snapshot.ticketId === ticket.id && snapshot.assignmentId === assignment.id
    && !snapshot.githubDraftReceipt && !snapshot.githubDraftFileVerification
    && row?.source === owner && row.phase === 'routed' && row.prepared && Object.keys(row.commands).length === 1 && command?.trigger
    && binding.via === 'delegation' && binding.source === 'delegation' && ticket.mandate.strength === 'explicit'
    && ticket.mandate.actor.source === 'delegation' && ticket.mandate.actor.id === owner, '无法核对原来的上下级委派。')
  const request = DelegationRequestSchema.parse(out.request), requestHash = fingerprint(out.request)
  const { tools, taskContext } = request
  const authority = { delegationId, parentInstanceId: owner, parentTicketId, parentAssignmentId, parentDecisionId, tools }
  const continuation = row.preparation?.continuation
  check(!request.delegatedWork && request.operation === 'submit' && request.commandId === commandId && request.delegationId === delegationId
    && request.parentTicketId === parentTicketId && request.parentAssignmentId === parentAssignmentId && request.parentDecisionId === parentDecisionId
    && request.targetInstanceId === org && equal(request.path, [...ancestors.map(link => link.parentInstanceId), owner])
    && equal(request.lineage ?? [], ancestors) && equal(request.acceptanceSpec, child.spec) && taskContext && tools.includes('read')
    && equal(binding.delegation, authority) && requestHash === fingerprint(row.request) && requestHash === fingerprint(command.request)
    && requestHash === command.hash && row.preparation?.bindingHash === fingerprint(continuation ? [owner, requestHash, continuation] : [owner, requestHash])
    && requestHash === trigger.dispatch?.payloadHash && trigger.dispatch.commandId === commandId && trigger.dispatch.operation === 'new'
    && equal(child.spec, trigger.dispatch.acceptanceSpec) && trigger.source === 'delegation' && !trigger.human
    && trigger.meta.delegationId === delegationId && trigger.text === request.text && matchesSubmitTaskContext(trigger, request)
    && trigger.id === key('delegation', owner, delegationId, commandId) && fingerprint(command.trigger) === fingerprint(trigger)
    && store.get('process-delegation:trigger:' + trigger.id) === delegationId, '原委派内容、权限或验收要求不一致。')
  const link = { ...authority, childInstanceId: org, childTicketId: ticket.id, childAssignmentId: assignment.id,
    childDecisionId: ticket.decisionId, scope: taskContext.scope, strength: taskContext.strength, assignment: taskContext.assignment }
  const lineages = verifiedCurrentLineages(snapshot)
  check(lineages.length === 1 && equal(lineages[0]?.[0], link) && equal(verifiedDepartmentWaits(snapshot), [wait]),
    '上下级记录的派工或等待事项不一致。')
  return { requestHash, delegationId, link, lineage: lineages[0]!, artifacts: verifiedDelegationArtifacts(snapshot) }
}

function verifyOutputs(db: DatabaseSync, stateDir: string, workspace: string, directory: string, assignmentId: string) {
  const { org: instanceId, ticket: ticketId, workRef } = incident
  const files = new TaskFiles(stateDir, workspace, { instanceId })
  const outputs = files.verificationOutputs({ instanceId, ticketId, assignmentId })
  check(equal(outputs.map(ref => ref.version.path).sort(), paths) && files.directory(ticketId) === directory, '原来的三份方案文档不完整。')
  const rows = db.prepare('SELECT * FROM artifact_versions WHERE workRef=?').all(workRef)
  const belongs = (r: typeof rows[number]) => r.instanceId === instanceId && r.ticketId === ticketId && r.assignmentId === assignmentId
  check(rows.length === outputs.length && rows.every(belongs), '文档的所属任务或派工已变化。')
  for (const ref of outputs) {
    const { path, sha256, size, bundle } = ref.version, row = rows.find(item => item.path === path)
    const bytes = read(join(directory, path))
    check(row && row.matterId === incident.matter && row.bundle === bundle && bundle && size > 0 && bytes.length === size
      && createHash('sha256').update(bytes).digest('hex') === sha256 && equal(ArtifactReferenceSchema.parse(JSON.parse(String(row.artifact))), ref)
      && files.readForHost({ artifact: ref, offset: 0, limit: 1 }).verification.file === row.immutablePath, '方案文档的内容或登记信息已变化。')
  }
  const handoffs = db.prepare('SELECT * FROM workspace_code_handoffs WHERE workRef=?').all(workRef)
  const candidates = db.prepare('SELECT * FROM candidate_publication WHERE workRef=?').all(workRef)
  const [handoff] = handoffs, [candidate] = candidates
  check(handoffs.length === 1 && handoff && belongs(handoff) && candidates.length === 1 && candidate && belongs(candidate)
    && candidate.ticketDir === directory && candidate.state === 'committed' && candidate.coordinates === handoff.coordinates
    && equal(JSON.parse(String(candidate.revisions)), []) && !db.prepare('SELECT 1 FROM external_operations WHERE workRef=?').get(workRef),
    '检测到代码交付或外部操作，不能按方案文档恢复。')
  const { codeCoordinates } = z.strictObject({ codeCoordinates: CodeCoordinatesSchema }).parse(JSON.parse(String(handoff.coordinates)))
  check(codeCoordinates.length && documentCoordinates(codeCoordinates) && codeCoordinates.every(c => !/^0+$/.test(c.baseSha)),
    '检测到代码变更或拉取请求，不能按方案文档恢复。')
  return { outputs, candidateId: candidate.candidateId, baselineDigest: fingerprint([candidate.candidateId, codeCoordinates]) }
}

const directory = (root: string, org: string) => join(root, 'instances', org, 'state')
const database = (root: string, org: string) => join(directory(root, org), 'orchestrator.sqlite')
function verify(root: string, hubDir: string, store: Reader) {
  const { manager, org, ticket: id, wait: waitId, workRef } = incident
  const stateDir = directory(root, org)
  const { nodes, identities } = z.object({ version: z.literal(1), identities: z.record(z.string(), z.string()),
    nodes: z.array(z.object({ id: z.string(), parent: z.string().nullable(), workspace: z.string() })) })
    .parse(JSON.parse(read(join(root, 'system-config.json')).toString()))
  const node = (id: string) => nodes.find(item => item.id === id)
  check(new Set(nodes.map(n => n.id)).size === nodes.length && node('root') && !node('root')!.parent
    && node(manager)?.parent === 'root' && node(org)?.parent === manager && !nodes.some(n => n.parent === org),
    '组织关系已变化，不能恢复原方案审核。')
  function workspace(id: string): string {
    const marker = JSON.parse(read(join(directory(root, id), 'process-instance.json')).toString())
    check(marker.instanceId === id && marker.workspace === node(id)?.workspace && marker.workspace === identities[id]
      && realpathSync.native(marker.workspace) === marker.workspace, '组织目录已变化。')
    return marker.workspace
  }
  workspace('root'); workspace(manager)
  const child = active(store, id), { ticket, assignment, spec, trigger } = child
  const previous = ticket.assignments[0], review = assignment.resultReviews?.at(-1)
  const held = DepartmentWaits.planningWait(store, waitId), { wait } = held
  check(!hasPendingWork(ticket) && !ticket.planningAttestation && !store.get(attestationKey) && !store.get('process-task-files:publish:' + id)
    && !store.get('process-runtime:workspace-recovery-error:' + assignment.id)
    && ticket.execution?.directory && wait.ownerInstanceId === org && wait.ticketId === id && wait.assignmentId === assignment.id
    && wait.decisionId === ticket.decisionId && wait.reviewId === incident.review && equal(wait.requiredTools, ['read'])
    && assignment.resultReviews?.length === 1 && review?.id === wait.reviewId && !review.decision && matchesReviewReport(assignment, review)
    && equal(review.verification?.observation.candidates, []) && assignment.execution?.disposition === 'waiting'
    && assignment.execution.lastWorkerReport?.state === 'ready' && assignment.report?.state === 'waiting'
    && review.evidenceRef === key('local-result', assignment.id, 'ready', assignment.report.summary, ''),
    '当前结果、原报告或等待事项与这次故障不符。')
  check(ticket.assignments.length === 2 && previous?.state === 'ended' && previous.endedReason === 'hostRestarted'
    && previous.id === key('assignment', id, '0') && equal(previous.acceptanceSpec, spec)
    && equal(previous.completionPolicy, ticket.completionPolicy) && !assignment.continuation
    && !assignment.executionTarget && !assignment.executionTargets && ticket.inputs.length === 1
    && ticket.inputs[0]?.id === key('input', id, 'restart', assignment.id) && ticket.inputs[0].kind === 'text',
    '无法核对服务重启前后的两次派工。')
  const childDir = ticket.execution.directory
  return inspect(database(root, 'root'), rootDb => inspect(database(root, manager), parentDb => {
    const digest = spec.acceptanceSpecDigest
    const source = active(reader(rootDb), incident.rootTicket, digest), parent = active(reader(parentDb), incident.parentTicket, digest)
    check(source.trigger.source === 'jarvis' && source.trigger.meta.workRef === workRef && source.ticket.mandate.basis.via !== 'delegation'
      && parent.ticket.decisionId === incident.decision, '无法确认最初的任务或负责方案的部门。')
    const first = edge(source, parent, 'root', manager, [], wait)
    const second = edge(parent, child, manager, org, [first.link], wait)
    check(equal(first.lineage, [first.link, second.link]) && equal(second.lineage, [second.link]), '上下级的委派记录不一致。')
    const planning = DecisionLedger.readDispatch(parent.store, manager, first.delegationId, parent.ticket.decisionId)
    const local = DecisionLedger.readDispatch(store, org, second.delegationId, ticket.decisionId)
    check(planning?.outcome === 'accepted' && planning.stage === 'planning' && equal(planning.targets, [org])
      && planning.ticketId === parent.ticket.id && planning.assignmentId === parent.assignment.id
      && local?.outcome === 'accepted' && local.stage === 'planning' && local.ticketId === id && local.assignmentId === previous.id,
      '原决定没有把制定方案的工作交给这个部门。')
    const { outputs, baselineDigest, candidateId } = inspect(join(hubDir, 'hub.sqlite'), db =>
      verifyOutputs(db, stateDir, workspace(org), childDir, assignment.id))
    const publication = store.get<{ state: string; ticketId: string; decisionId: string; workRef?: string; candidateId?: string }>(
      'process-runtime:workspace-publication:' + assignment.id)
    check(!publication || publication.state === 'published' && publication.ticketId === ticket.id && publication.decisionId === ticket.decisionId
      && (!publication.workRef || publication.workRef === workRef) && (!publication.candidateId || publication.candidateId === candidateId),
    '无法确认原来提交的仓库版本。')
    for (const { artifacts } of [first, second]) {
      check(artifacts.length === outputs.length && outputs.every(ref => artifacts.some(({ instanceId, ticketId, assignmentId, version }) =>
        equal(ref, { instanceId, ticketId, assignmentId, version }))), '上级收到的文档版本与原件不一致。')
    }
    const proof = { version: 1 as const, workRef, waitId, waitDigest: fingerprint(held), planning,
      rootRequestHash: first.requestHash, requestHash: second.requestHash, lineage: first.lineage,
      taskDigest: fingerprint([ticket.mandate, ticket.origin, ticket.inputs, ticket.execution, previous, assignment.execution]),
      originalAssignmentId: previous.id, originalReviewId: review.id, reviewDigest: fingerprint(review),
      reportDigest: fingerprint([assignment.report, ticket.completionEvidence]), acceptanceSpecDigest: digest,
      artifactDigest: fingerprint(outputs), baselineDigest }
    return { proof, outputs, trigger, ticket, assignment, review }
  }))
}

/** Before judgement and completion, require the same archived wait and registered artifact versions. */
export function verifyPlanningAttestation(store: Pick<Store, 'get'>, ticket: Ticket, assignment: Assignment) {
  const saved = store.get(attestationKey), binding = assignment.documentBinding, original = assignment.resultReviews?.[0]
  const outputs = assignment.documentEvidence?.artifacts.map(({ version }) => ({
    instanceId: incident.org, ticketId: ticket.id, assignmentId: assignment.id, version,
  }))
  check(saved && saved.version === 1 && saved.proof.version === 1 && saved.digest === fingerprint(saved.proof)
    && saved.digest === ticket.planningAttestation && saved.proof.waitId === incident.wait
    && DepartmentWaits.archivedPlanningWait(store, incident.wait, saved.proof.waitDigest, saved.digest)
    && saved.proof.planning.id === incident.decision && saved.proof.planning.stage === 'planning'
    && ticket.id === incident.ticket && binding?.instanceId === incident.org && binding.work.kind === 'planning'
    && binding.requestHash === saved.proof.requestHash && binding.acceptanceSpecDigest === saved.proof.acceptanceSpecDigest
    && saved.proof.lineage.at(-1)?.childAssignmentId === assignment.id && original?.id === incident.review
    && fingerprint(original) === saved.proof.reviewDigest && assignment.resultReviews?.at(-1)?.id === saved.reviewId
    && outputs && fingerprint(outputs) === saved.proof.artifactDigest, '无法核对原来的方案审核和文档版本。')
}

function status(root: string, hubDir: string, store: Reader) {
  const prior = store.get(attestationKey), intent = store.get(intentKey)
  if (prior) {
    const t = store.ticket(incident.ticket)
    verifyPlanningAttestation(store, t, t.assignments[1]!)
    check(!intent && prior.version === 1 && prior.proof.waitId === incident.wait && prior.digest === fingerprint(prior.proof)
      && prior.digest === t.planningAttestation && prior.hubDir === hubDir && t.assignments[1]?.resultReviews?.some(r => r.id === prior.reviewId),
      '原恢复记录与当前工单不一致。')
    return { status: 'applied' as const, digest: prior.digest, reviewId: prior.reviewId }
  }
  const { proof } = verify(root, hubDir, store), digest = fingerprint(proof)
  check(!intent || intent.version === 1 && intent.digest === digest && intent.hubDir === hubDir, '申请恢复后证据已变化，请保留原记录并人工核对。')
  return { status: intent ? 'queued' as const : 'verified' as const, digest }
}

/** Run offline. This command has no authority to construct an Engine with guessed policy, tool grants or review context. */
export function recoverPlanningHandoff(options: Options) {
  check(options.org === incident.org && options.ticket === incident.ticket && options.wait === incident.wait,
    '只允许恢复此次故障对应的方案、部门和等待记录。')
  const root = join(realpathSync.native(options.home), 'jarvis-state', 'superjarvis'), hubDir = realpathSync.native(options.hubDir)
  const file = database(root, options.org), stateDir = directory(root, options.org)
  const current = inspect(file, db => status(root, hubDir, reader(db)))
  if (!options.apply || current.status !== 'verified') return current
  check(!existsSync(stateDir + '.lock'), '请先停止对应部门，再申请恢复。')
  const release = lockSync(stateDir, { stale: 30_000 })
  try {
    const store = new Store(file)
    try {
      return store.atomic(() => {
        const validated = status(root, hubDir, reader(store.db))
        check(validated.status === 'verified' && validated.digest === current.digest, '核对期间证据已变化，请重新检查。')
        store.set(intentKey, { version: 1, hubDir, digest: validated.digest, requestedAt: new Date().toISOString() })
        return { status: 'queued' as const, digest: validated.digest }
      })
    } finally { store.close() }
  } finally { release() }
}

/** Startup runs after the real grants and Sessions are ready, before Worker resumption and effect dispatch. */
export function resumePlanningHandoffs(owner: Owner) {
  const { store, config, engine, inbound, departments } = owner
  if (config.instanceId !== incident.org) return
  try {
    if (!store.get(intentKey)) return
    store.atomic(() => {
      const intent = store.get(intentKey), root = resolve(realpathSync.native(config.stateDir), '../../..')
      check(intent?.version === 1 && realpathSync.native(config.stateDir) === directory(root, incident.org)
        && store.db.location() === database(root, incident.org), '无法确认处理这次任务的部门。')
      const { proof, outputs, trigger, ticket, assignment, review } = verify(root, intent.hubDir, reader(store.db))
      const digest = fingerprint(proof)
      check(digest === intent.digest && !store.settings().paused && !owner.held(ticket) && inbound.authorize(trigger)
        && inbound.revalidate(ticket.mandate) && inbound.toolsFor(ticket)?.includes('read'), '恢复申请、权限或工作状态已变化。')
      ticket.planningAttestation = digest
      bindDocumentAssignment(ticket, assignment, incident.org, { kind: 'planning', designOwnerInstanceId: incident.manager }, proof.requestHash)
      store.tickets.save(ticket)
      departments.supersedePlanningWait(incident.wait, proof.waitDigest, digest)
      const next = engine.stageResultReview(ticket.id, assignment.id, review.evidenceRef, review.summary)
      const updated = store.tickets.get(ticket.id)!, current = latestAssignment(updated)!
      check(next.id !== review.id && next.contextRef !== review.contextRef && next.stageContext !== review.stageContext
        && !next.decision && current.resultReviews?.at(-1)?.id === next.id && current.id === assignment.id
        && store.db.prepare("SELECT 1 FROM effect WHERE kind='relay' AND key=?").get(next.id), '未能重新安排方案审核。')
      // The production Engine records registered versions in its request callback. A direct owner may supply them here.
      if (!current.documentEvidence)
        recordDocumentEvidence(updated, current, outputs.map(({ version }) => ({ path: version.path, version })),
          workerDecisionHistory(store, updated, incident.org))
      check(delegatedDocumentHandoff(updated, current), '原方案的交付记录不完整。')
      store.tickets.save(updated)
      store.set(attestationKey, { ...intent, proof, at: new Date().toISOString(), reviewId: next.id })
      verifyPlanningAttestation(store, updated, current)
      store.delete(intentKey)
    })
    return 'applied' as const
  } catch {
    // A stale or temporarily unreadable request must not disable other tasks or release the original wait.
    return 'blocked' as const
  }
}
