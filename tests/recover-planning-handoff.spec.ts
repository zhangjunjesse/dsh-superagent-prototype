/** Recreate the persisted, pre-stage three-owner incident in private temporary directories. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { DecisionLedger } from '../src/app/scoped-router.ts'
import { AcceptanceSpecSchema } from '../src/core/acceptance-spec.ts'
import { Engine, key, latestAssignment, type Assignment, type Policy, type Ticket, type Trigger } from '../src/core/index.ts'
import { delegatedDocumentHandoff } from '../src/core/delegated-work.ts'
import { retryRelay } from '../src/core/router-recovery.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import { DepartmentWaits } from '../src/process-runtime/department-waits.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { DelegationRequestSchema, type DelegationLink } from '../src/process-runtime/delegation-contract.ts'
import { TaskFiles } from '../src/process-runtime/task-files.ts'
import { recoverPlanningHandoff, resumePlanningHandoffs, verifyPlanningAttestation } from '../src/process-runtime/recover-planning-handoff.ts'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'
import { acceptOriginalReview, controlledNative } from './fixtures/native-ports.ts'

const manager = 'unit-mwr8iikx-ckz0f', org = 'unit-mww85x77-haelh', workRef = 'JW-7f03effcd2f4'
const ticket = '25d9a0cffc4f5da720db4f7c8d886679', names = ['requirements-spec.md', 'acceptance-checklist.md', 'execution-plan-risks-recovery.md']
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function owner(stateDir: string) {
  const config = { stateDir, instanceId: org, organizationName: '需求分析部', workerTools: ['read'], allowedParents: [manager] }
  const store = new Store(join(stateDir, 'orchestrator.sqlite')), effects = new Effects(store, new HealthBoard())
  const sessions = new Sessions({ store, effects, native: {} } as unknown as SessionsHost)
  const policy: Policy = { version: 'policy', paused: false, evalTimeoutMs: 60000,
    gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => true, admitsInferred: () => false }
  let inbound: InboundDelegations
  const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn() }, outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    delegation: { authorize: trigger => inbound.authorize(trigger), revalidate: mandate => inbound.revalidate(mandate) },
    resultReview: { reviewLocal: () => true, authorize: (t, a) => verifyPlanningAttestation(store, t, a),
      verifyCompletion: (t, a) => verifyPlanningAttestation(store, t, a), request: (t, a, r) => {
      if (!departments.held(t)) sessions.relay(r.id, JSON.stringify({ kind: 'result_review', ticket_id: t.id, assignment_id: a.id, review_id: r.id }))
    } } })
  inbound = new InboundDelegations(config, store, engine, { prepare: vi.fn(), cancel: vi.fn() })
  const departments = new DepartmentWaits(config, store, engine, sessions)
  return { store, config, engine, effects, inbound, departments, held: () => false }
}

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'planning-recovery-'))), hubDir = join(home, 'data')
  roots.push(home)
  const rootDir = join(home, 'jarvis-state', 'superjarvis'), state = (id: string) => join(rootDir, 'instances', id, 'state')
  const db = (id: string) => join(state(id), 'orchestrator.sqlite'), hubFile = join(hubDir, 'hub.sqlite')
  const nodes = [{ id: 'root', parent: null }, { id: manager, parent: 'root' }, { id: org, parent: manager }]
    .map(node => ({ ...node, name: node.id === org ? '需求分析部' : node.id, workspace: join(rootDir, 'workspaces', node.id) }))
  for (const { id } of nodes) {
    const workspace = join(rootDir, 'workspaces', id)
    mkdirSync(workspace, { recursive: true }); mkdirSync(state(id), { recursive: true })
    writeFileSync(join(state(id), 'process-instance.json'), JSON.stringify({ instanceId: id, workspace }))
  }
  writeFileSync(join(rootDir, 'system-config.json'), JSON.stringify({ nodes, version: 1, revision: 1,
    identities: Object.fromEntries(nodes.map(node => [node.id, node.workspace])) }))
  const root = new Store(db('root')), parent = new Store(db(manager)), child = owner(state(org))
  const at = new Date().toISOString(), summary = '需求文档已完成'
  const acceptanceSpec = AcceptanceSpecSchema.parse({ targetMilestone: 'deployed_prod', criteria: [{ id: 'c', description: '上线' }],
    mandatoryIds: ['c'], forbiddenChanges: [] })
  const completionPolicy = { mode: 'all_deliverables' as const, reportRequired: true as const, requiredPulls: [], deliverables: [] }
  const from: Trigger = { id: 'jarvis:cmd', source: 'jarvis', actor: { source: 'jarvis', id: 'user' }, human: true, at,
    text: '开发新功能', threads: [], meta: { workRef } }
  root.triggers.save(from)
  function task(id: string, decisionId: string, trigger: Trigger, basis: Ticket['mandate']['basis'], restart = false): Ticket {
    const assignment = (index: number): Assignment => ({ id: key('assignment', id, String(index)), state: 'running',
      createdAt: at, startedAt: at, completionPolicy, acceptanceSpec, report: { state: 'waiting', summary, at } })
    const current = assignment(restart ? 1 : 0)
    return { id, title: 'test', decisionId, origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, mandate: {
      basis, actor: trigger.actor, policyVersion: 'policy', scope: 'scope', strength: 'explicit' }, channels: [],
      createdAt: at, updatedAt: at, undelivered: [], acceptanceSpec, completionPolicy,
      assignments: restart ? [{ ...assignment(0), state: 'ended', endedAt: at, endedReason: 'hostRestarted' }, current] : [current],
      inputs: restart ? [{ id: key('input', id, 'restart', current.id), kind: 'text', text: 'restart', at }] : [] }
  }
  const source = task('442bab6db9af9f8590c265d47cabd716', 'root-decision', from, { via: 'listed' }, true)
  root.tickets.save(source)
  function delegate(store: Store, ownerId: string, previous: Ticket, id: string, decisionId: string, target: string, lineage: DelegationLink[]) {
    const assignment = latestAssignment(previous)!, delegationId = key('delegation', ownerId, previous.id, assignment.id)
    const commandId = key(delegationId, 'submit')
    const authority = { delegationId, parentInstanceId: ownerId, parentTicketId: previous.id,
      parentAssignmentId: assignment.id, parentDecisionId: previous.decisionId, tools: ['read'] as const }
    const { parentInstanceId: _source, ...fields } = authority
    const request = DelegationRequestSchema.parse({ ...fields, targetInstanceId: target,
      operation: 'submit', text: 'plan', commandId, acceptanceSpec, path: [...lineage.map(link => link.parentInstanceId), ownerId], lineage,
      taskContext: { scope: 'scope', strength: 'explicit', assignment: 'plan', source: { triggerId: from.id, kind: 'jarvis', actor: from.actor,
        human: true, at, text: from.text } } })
    const hash = fingerprint(request), trigger: Trigger = { id: key('delegation', ownerId, delegationId, commandId),
      actor: { source: 'delegation', id: ownerId }, source: 'delegation', human: false, at, threads: [], text: 'plan',
      meta: { delegationId, taskContext: request.taskContext },
      dispatch: { operation: 'new', commandId, payloadHash: hash, expectedInitialRecipients: [], acceptanceSpec } }
    store.triggers.save(trigger)
    store.set('process-delegation:in:' + delegationId, { source: ownerId, request, phase: 'routed', prepared: true,
      preparation: { bindingHash: fingerprint([ownerId, hash]) }, commands: { [commandId]: { request, hash, trigger, at } } })
    store.set('process-delegation:trigger:' + trigger.id, delegationId)
    const t = task(id, decisionId, trigger, { source: 'delegation', via: 'delegation', delegation: authority }, target === org)
    store.tickets.save(t)
    const evalId = key('evaluation', trigger.id)
    store.decisions.save({ id: decisionId, kind: 'accept', evalId,
      triggerIds: [trigger.id], threadKey: trigger.id, policyVersion: t.mandate.policyVersion, at, strength: 'explicit',
      reason: [{ code: 'routed', values: { ticket: id } }], ticketId: id, mandate: t.mandate })
    store.triggers.saveDisposition(trigger.id, { fanout: [], at, decisionId, evalId, consumption: { commandId, triggerId: trigger.id,
      payloadHash: hash, outcome: 'applied', outcomeRevision: 1, at, decisionId, ticketId: id } })
    const link: DelegationLink = { ...authority, tools: ['read'], childInstanceId: target, childTicketId: id,
      childDecisionId: decisionId, childAssignmentId: latestAssignment(t)!.id, scope: 'scope', strength: 'explicit', assignment: 'plan' }
    new DecisionLedger(store, target).append(delegationId, { kind: 'dispatch', outcome: 'accepted', stage: 'planning',
      id: decisionId, targets: target === manager ? [org] : undefined, ticketId: id, assignmentId: t.assignments[0]!.id, summary: 'plan' })
    store.set('router:scope:' + key(target, delegationId), { independent: true, planFirst: true,
      plan: { ticketId: id, assignmentId: t.assignments[0]!.id, authors: [org] } })
    return { request, link, t }
  }
  const first = delegate(parent, 'root', source, '02ba861cb7eb9a6d74ec655b3151a91b', '7093b1e17e40feaf55f5510cce9ca348', manager, [])
  const second = delegate(child.store, manager, first.t, ticket, 'leaf-decision', org, [first.link])
  const a = latestAssignment(second.t)!, files = new TaskFiles(state(org), join(rootDir, 'workspaces', org), { instanceId: org, assignmentId: () => a.id })
  const dir = files.directory(ticket)
  for (const path of names) writeFileSync(join(dir, path), 'Contents of ' + path)
  files.register(ticket, names.map(path => ({ path })))
  second.t.execution = { directory: dir, name: 'task', assignment: 'plan' }
  second.t.completionEvidence = { context: 'old', facts: { handoffs: [], deliverables: [] } }
  a.execution = { disposition: 'waiting', lastWorkerReport: { state: 'ready', at }, attempts: 0, revision: 1, turnPurpose: 'work' }
  const reviewId = '26035d99818aa5eab18aa1d9b17b26e8'
  a.resultReviews = [{ id: reviewId, summary, contextRef: 'old', stageContext: 'old', evidenceRef: key('local-result', a.id, 'ready', summary, ''), at,
    verification: { observation: { candidates: [] }, revision: 1, context: 'old', queryDigest: 'old' },
    modelFailure: { code: 'INTERRUPTED', attempt: 1, turn: 3, at, retrySentAt: at, model: 'local' } }]
  child.store.tickets.save(second.t)
  child.store.set('process-runtime:workspace-publication:' + a.id, { state: 'published', ticketId: ticket,
    decisionId: second.t.decisionId, candidateId: 'candidate', workRef })
  for (const id of [reviewId, retryRelay(reviewId, 3)]) child.effects.enqueue('relay', id, { text: 'old' })
  const hold = child.departments.hold(ticket, a.id, reviewId, { required_tools: ['read'], responsibility: '评审', instructions: '审核方案' }, summary)
  child.departments.reconcile(() => [])
  const artifacts = files.links(org, ticket).map(row => ({ ...row, instanceId: org, ticketId: ticket }))
  for (const [store, edge, lineage] of [[root, first, [first.link, second.link]], [parent, second, [second.link]]] as const) {
    const { request, link } = edge
    store.set('process-delegation:out:' + key(request.parentTicketId, request.parentAssignmentId), {
      request, commands: {}, accepted: true, snapshot: { ...link, ticketId: link.childTicketId, assignmentId: link.childAssignmentId,
        status: 'running', receipts: { [request.commandId]: 'applied' }, lineage, departmentWaits: [hold], artifacts } })
  }
  mkdirSync(hubDir)
  const hub = new DatabaseSync(hubFile), baseSha = 'a'.repeat(40)
  hub.exec(`CREATE TABLE workspace_code_handoffs(workRef,instanceId,ticketId,assignmentId,coordinates);
    CREATE TABLE candidate_publication(workRef,instanceId,ticketId,assignmentId,coordinates,state,revisions,ticketDir,candidateId);
    CREATE TABLE artifact_versions(workRef,instanceId,ticketId,assignmentId,artifact,path,bundle,immutablePath,matterId);
    CREATE TABLE external_operations(workRef)`)
  const coordinates = JSON.stringify({ codeCoordinates: [{ repoId: 'repo', baseSha, headSha: baseSha }] })
  const ids = [workRef, org, ticket, a.id]
  hub.prepare('INSERT INTO workspace_code_handoffs VALUES(?,?,?,?,?)').run(...ids, coordinates)
  hub.prepare("INSERT INTO candidate_publication VALUES(?,?,?,?,?,'committed','[]',?,'candidate')").run(...ids, coordinates, dir)
  for (const artifact of files.verificationOutputs({ instanceId: org, ticketId: ticket, assignmentId: a.id })) {
    const { file } = files.readForHost({ artifact, offset: 0, limit: 1 }).verification
    hub.prepare('INSERT INTO artifact_versions VALUES(?,?,?,?,?,?,?,?,?)').run(...ids, JSON.stringify(artifact),
      artifact.version.path, artifact.version.bundle!, file, 'sj-logs-token')
  }
  hub.close(); root.close(); parent.close(); child.store.close()
  const options = { home, hubDir, org, ticket, wait: hold.id }
  const cli = (action: string) => JSON.parse(execFileSync(process.execPath, ['scripts/recover-planning-handoff.mjs', '--home', home,
    '--hub-dir', hubDir, '--org', org, '--ticket', ticket, '--wait', hold.id, action, '--json'],
  { encoding: 'utf8', env: { ...process.env, HOME: home, SUPERJARVIS_DATA_DIR: hubDir, TMPDIR: home } }))
  return { options, cli, reviewId, hold, dir, hubFile, db, owner: () => owner(state(org)), stateDir: state(org) }
}

it('dry-runs without touching state, queues once, then replaces stale review and retry on the original registered documents', () => {
  const f = fixture(), before = readFileSync(f.db(org)), listing = readdirSync(f.stateDir)
  expect(f.cli('--dry-run').status).toBe('verified')
  expect(readdirSync(f.stateDir)).toEqual(listing)
  expect(readFileSync(f.db(org)).equals(before)).toBe(true)
  expect(f.cli('--apply').status).toBe('queued')
  expect(f.cli('--apply').status).toBe('queued')
  const h = f.owner()
  try {
    const raw = () => h.store.db.prepare("SELECT value FROM kv WHERE key LIKE 'process-delegation:in:%'").get()!.value
    const original = raw()
    expect(h.departments.active()).toEqual([f.hold])
    resumePlanningHandoffs(h)
    resumePlanningHandoffs(h)
    const t = h.store.tickets.get(ticket)!, assignment = latestAssignment(t)!, review = assignment.resultReviews!.at(-1)!
    expect(t.planningAttestation).toMatch(/^[a-f0-9]{64}$/)
    expect(h.departments.active()).toEqual([])
    expect(assignment.resultReviews).toHaveLength(2)
    expect(delegatedDocumentHandoff(t, assignment)?.kind).toBe('planning')
    expect(h.effects.pending('relay', f.reviewId)).toBe(false)
    expect(h.effects.pending('relay', retryRelay(f.reviewId, 3))).toBe(false)
    expect(h.effects.pending('relay', review.id)).toBe(true)
    expect(raw()).toBe(original)
    expect(() => h.engine.resolveResultReview(ticket, assignment.id, f.reviewId, { kind: 'accept', summary: 'stale' })).toThrow()
  } finally { h.store.close() }
  expect(f.cli('--apply').status).toBe('applied')
}, 30000)

function change(file: string, sql: string) {
  const db = new DatabaseSync(file)
  try { db.exec(sql) } finally { db.close() }
}

it('rejects recovery before queueing if both copies of the trigger lost the original task context', () => {
  const f = fixture()
  change(f.db(org), `UPDATE trigger SET value=json_remove(value,'$.meta.taskContext');
    UPDATE kv SET value=json_remove(value, '$.commands.' || json_extract(value,'$.request.commandId') || '.trigger.meta.taskContext')
    WHERE key LIKE 'process-delegation:in:%'`)
  const before = readFileSync(f.db(org))
  for (const apply of [false, true]) expect(() => recoverPlanningHandoff({ ...f.options, apply })).toThrow(/原委派内容/)
  expect(readFileSync(f.db(org)).equals(before)).toBe(true)
})

it.each([
  ['execution instead of planning', manager, "UPDATE kv SET value=json_set(value,'$.stage','execution') WHERE key LIKE 'router:decision:%'"],
  ['modified parent payload', manager, "UPDATE kv SET value=json_set(value,'$.request.text','替换方案') WHERE key LIKE 'process-delegation:out:%'"],
  ['modified root payload', 'root', "UPDATE kv SET value=json_set(value,'$.request.text','替换方案') WHERE key LIKE 'process-delegation:out:%'"],
  ['modified child payload', org, "UPDATE kv SET value=json_set(value,'$.request.text','替换方案') WHERE key LIKE 'process-delegation:in:%'"],
  ['unrelated successor', org, "UPDATE ticket SET value=json_set(value,'$.inputs[0].id','other')"],
  ['different published workspace', org, "UPDATE kv SET value=json_set(value,'$.candidateId','other') WHERE key LIKE 'process-runtime:workspace-publication:%'"],
  ['changed requirements', org, "UPDATE ticket SET value=json_set(value,'$.acceptanceSpec.targetMilestone','demo_only')"],
  ['newly available department', org, "UPDATE kv SET value=json_set(value,'$.targets[0]','review') WHERE key LIKE 'process-department:readiness:%'"],
  ['PR follow', org, "UPDATE ticket SET value=json_set(value,'$.follows',json('[{}]'))"],
  ['PR coordinate', 'hub', "UPDATE workspace_code_handoffs SET coordinates=json_set(coordinates,'$.codeCoordinates[0].prNumber',23); UPDATE candidate_publication SET coordinates=(SELECT coordinates FROM workspace_code_handoffs)"],
  ['code diff', 'hub', "UPDATE workspace_code_handoffs SET coordinates=json_set(coordinates,'$.codeCoordinates[0].headSha','" + 'b'.repeat(40) + "'); UPDATE candidate_publication SET coordinates=(SELECT coordinates FROM workspace_code_handoffs)"],
  ['untracked external operation', 'hub', "INSERT INTO external_operations VALUES('JW-7f03effcd2f4')"],
] as const)('refuses %s without creating an intent or changing the wait', (_, id, sql) => {
  const f = fixture()
  change(id === 'hub' ? f.hubFile : f.db(id), sql)
  const before = readFileSync(f.db(org))
  expect(() => recoverPlanningHandoff({ ...f.options, apply: true })).toThrow()
  expect(readFileSync(f.db(org)).equals(before)).toBe(true)
})

it('rechecks changed documents after queueing and rolls back the wait, attestation and effects together on a relay failure', () => {
  const f = fixture()
  expect(() => recoverPlanningHandoff({ ...f.options, wait: 'another', apply: true })).toThrow()
  expect(recoverPlanningHandoff({ ...f.options, apply: true }).status).toBe('queued')
  const h = f.owner()
  try {
    const path = join(f.dir, names[0]!), original = readFileSync(path)
    writeFileSync(path, 'x'.repeat(original.length))
    expect(resumePlanningHandoffs(h)).toBe('blocked')
    expect(h.departments.active()).toEqual([f.hold])
    writeFileSync(path, original)
    h.store.db.exec("CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON effect BEGIN SELECT RAISE(ABORT,'interrupted'); END")
    expect(resumePlanningHandoffs(h)).toBe('blocked')
    expect(h.departments.active()).toEqual([f.hold])
    expect(h.store.tickets.get(ticket)?.planningAttestation).toBeUndefined()
    expect(h.effects.pending('relay', f.reviewId)).toBe(true)
    expect(h.effects.pending('relay', retryRelay(f.reviewId, 3))).toBe(true)
    h.store.db.exec('DROP TRIGGER fail_insert')
    expect(resumePlanningHandoffs(h)).toBe('applied')
    expect(h.store.get('process-department:superseded:' + f.hold.id)).toMatchObject({ wait: f.hold })
    const t = h.store.tickets.get(ticket)!, a = latestAssignment(t)!, r = a.resultReviews!.at(-1)!
    const key = 'process-planning:attestation:' + ticket
    const saved = h.store.get(key)
    h.store.delete(key)
    expect(() => h.engine.resolveResultReview(ticket, a.id, r.id, { kind: 'accept', summary: '方案已核对' })).toThrow()
    h.store.set(key, saved)
    expect(h.engine.resolveResultReview(ticket, a.id, r.id, { kind: 'accept', summary: '方案已核对' }).ended?.outcome).toBe('completed')
  } finally { h.store.close() }
})

it('observes uncheckpointed parent decisions and refuses to consume an obsolete queued intent', () => {
  const f = fixture(), parent = new Store(f.db(manager))
  try {
    expect(recoverPlanningHandoff({ ...f.options, apply: true }).status).toBe('queued')
    parent.db.exec("UPDATE kv SET value=json_set(value,'$.stage','execution') WHERE key LIKE 'router:decision:%'")
    expect(() => recoverPlanningHandoff(f.options)).toThrow()
    const h = f.owner()
    try {
      expect(resumePlanningHandoffs(h)).toBe('blocked')
      expect(h.departments.active()).toEqual([f.hold])
    } finally { h.store.close() }
  } finally { parent.close() }
})

it('processes the queued intent on a real organization boot and delivers the new review through the original Router', async () => {
  const f = fixture()
  expect(recoverPlanningHandoff({ ...f.options, apply: true }).status).toBe('queued')
  const reviews: string[] = []
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    const card = JSON.parse(turn.text)
    if (card.kind === 'result_review') {
      await acceptOriginalReview(turn)
      reviews.push(card.review_id)
    }
  })
  const runtime = createProcessRuntime({ stateDir: f.stateDir, instanceId: org, organizationName: '需求分析部',
    brainName: '助手', model: { provider: 'controlled', model: 'fixture' }, maxWorkers: 1, workerTools: ['read'],
    workspace: join(f.options.home, 'jarvis-state', 'superjarvis', 'workspaces', org), workerSkills: ['sj-requirements'],
    allowedParents: [manager], delegationTargets: [] }, { cancel: vi.fn(), run: vi.fn() }, { native: native.native })
  try {
    await runtime.ready
    const store = runtime['original'].runtime.store
    expect(store.tickets.get(ticket)?.planningAttestation).toMatch(/^[a-f0-9]{64}$/)
    await vi.waitUntil(() => {
      if (native.errors.length) throw native.errors[0]
      return reviews.length > 0
    }, { timeout: 5000 })
    expect(reviews).toHaveLength(1)
    expect(reviews[0]).not.toBe(f.reviewId)
    expect(store.tickets.get(ticket)?.ended?.outcome).toBe('completed')
  } finally { await runtime.close() }
}, 15000)
