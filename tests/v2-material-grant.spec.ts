import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Engine, key, type Ticket } from '../src/core/index.ts'
import { family } from '../src/kv.ts'
import { DelegationExecutor, type DelegationBinding } from '../src/process-runtime/delegation-executor.ts'
import { BusinessVerification } from '../src/process-runtime/business-verification.ts'
import { TaskFiles, verifyHostAttestedConstraints, type ArtifactVersionAccess } from '../src/process-runtime/task-files.ts'
import { MaterialFetch } from '../src/process-runtime/material-fetch.ts'
import type { MaterialHost } from '../src/process-runtime/handoff.ts'
import type { ArtifactReference, PullGrantRequest } from '../src/process-runtime/artifact-contract.ts'

const { MaterialGrantStore, signHostAttestedConstraints, signReuseProof } =
  await import(new URL('../jarvis/workspace-hub/material-grant-store.mjs', import.meta.url).href)
const { SharedTaskStore } = await import(new URL('../jarvis/workspace-hub/shared-task-store.mjs', import.meta.url).href)
const { Store: DailyStore } = await import(new URL('../jarvis/store.mjs', import.meta.url).href)
const { handleArtifactRequest } = await import(new URL('../jarvis/process-runtime/artifact-http.mjs', import.meta.url).href)
const cleanup: (() => void)[] = []
afterEach(() => { vi.useRealTimers(); while (cleanup.length) cleanup.pop()!() })
function fixture(visibility = 'matter_lineage', ready = true, count = 1) {
  const root = mkdtempSync(join(tmpdir(), 'material-grant-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state'), work = join(root, 'work')
  mkdirSync(stateDir); mkdirSync(work)
  const publisher = new Store(join(stateDir, 'orchestrator.sqlite'))
  const store = new Store(join(root, 'consumer.sqlite'))
  cleanup.push(() => { store.close(); publisher.close() })
  const source = { instanceId: 'producer', ticketId: 'build', assignmentId: 'a' }
  const files = new TaskFiles(stateDir, work, { store: publisher, assignmentId: () => source.assignmentId })
  const original = files.directory('build')
  const producerTicket = { id: 'build', execution: { directory: original },
    assignments: [{ id: 'a', state: 'ended', report: { state: ready ? 'ready' : 'blocked' } }] } as Ticket
  publisher.tickets.save(producerTicket)
  const paths = Array.from({ length: count }, (_, i) => ({ path: i ? 'manual-' + i + '.txt' : 'manual.txt' }))
  for (const { path } of paths) writeFileSync(join(original, path), '按原图制作')
  files.register('build', paths)
  const artifact: ArtifactReference = { ...source, version: files.links('producer', 'build')[0]!.version! }
  const binding = { receiver: 'reader', ticketId: 'review', assignmentId: 'b' }
  const scope = { projectKey: 'project', matterId: 'matter', workRef: 'previous' }
  const live = { ...scope, workRef: 'current', canRead: true, canCopy: false, authorityRevision: 3,
    lineage: ['previous'], restrictedOps: false, operationId: 'verify' }
  const open = () => new MaterialGrantStore({ dataRoot: root, resolveConstraints: () => null, resolveProducer: () => ({ ...scope, visibility, stateDir }),
    resolveConsumer: () => live })
  let grants = open()
  cleanup.push(() => grants.close())
  const request = { ...binding, artifact }
  const issue = () => grants.issueMaterialGrant({ ...request, expiresAt: Date.now() + 60_000 })
  return { root, stateDir, store, publisher, producerTicket, source, binding, original, artifact, request, live,
    get grants() { return grants }, reopen() { grants.close(); grants = open() },
    issue, read: () => grants.authorizeMaterialGrant(request), finalize: () => grants.finalizeArtifacts(source) }
}

function publishedWork() {
  const f = fixture()
  const daily = new DailyStore(join(f.root, 'daily.sqlite'))
  const hub = new SharedTaskStore({ dataRoot: join(f.root, 'hub'), tmutil: false, browserStore: daily })
  cleanup.push(() => { hub.close(); daily.close() })
  const projectKey = 'design', scope = { projectKey, matterId: 'one' }, workRef = 'origin'
  const project = (materialVisibility: string) => {
    const { value, revision } = daily.setting('projects-matters')
    daily.save('projects-matters', revision, { ...value, projects: [{ id: projectKey, materialVisibility }] })
  }
  const asset = (materialVisibility: string) => hub.saveProjectAssets({ projectKey, sources: [], materialVisibility })
  const recipients = [
    { id: 'peer', workRef: 'other', scope: { projectKey, matterId: 'two' } },
    { id: 'outsider', workRef: 'outside', scope: { projectKey: 'other', matterId: 'one' } },
    { id: 'reader', workRef, scope }, { id: 'ops', workRef, scope },
  ]
  const ops = { restrictedOps: true, operationId: 'deploy' }
  hub.bindMaterialConsumer(({ receiver }: { receiver: string }) => {
    const owner = recipients.find(recipient => recipient.id === receiver)
    if (owner) return { ...hub.materialScope(owner.workRef), canRead: true, authorityRevision: 1,
      ...(receiver === 'ops' && ops) }
  })
  const binding = (id: string) => ({ receiver: id, ticketId: 'view', assignmentId: 'v1' })
  for (const { id, workRef, scope } of recipients) {
    hub.setWorkScopes(workRef, [scope])
    hub.bindMaterialWork({ ...binding(id), instanceId: id, workRef })
  }
  hub.bindMaterialWork({ ...f.source, workRef })
  const publish = (metadata = {}) => hub.finalizeReportedArtifacts({ ...f.source, stateDir: f.stateDir, ...metadata })
  const read = (id: string) => hub.authorizeMaterialGrant({ ...binding(id), artifact: f.artifact })
  const list = (id: string) => hub.materialGrants.listFinalizedArtifacts(binding(id))
  return { ...f, hub, daily, project, asset, scope, workRef, publish, ops, read, list }
}

it.each(['project', 'project asset', 'source', 'work', 'report', 'committed report'])(
  'publishes %s visibility to actual project peers and rechecks narrower policy after issuing a grant', location => {
    const f = publishedWork(), materialVisibility = 'project_shared'
    if (location === 'project') f.project(materialVisibility)
    if (location === 'project asset') f.asset(materialVisibility)
    if (location === 'source') f.hub.saveProjectAssets({ projectKey: f.scope.projectKey, sources: [{ materialVisibility }] })
    if (location === 'work') f.hub.setWorkScopes(f.workRef, [{ ...f.scope, materialVisibility }])
    if (location === 'committed report') {
      Object.assign(f.producerTicket.assignments[0]!.report!, { materialVisibility })
      f.publisher.tickets.save(f.producerTicket)
    }
    expect(f.publish(location === 'report' ? { materialVisibility } : {})).toEqual([f.artifact])
    expect(f.list('peer')).toEqual([f.artifact])
    expect(f.read('peer').copiedBytes).toBe(0)
    expect(() => f.read('outsider')).toThrow()
    f.project('matter_lineage')
    expect(f.list('peer')).toEqual([])
    expect(() => f.read('peer')).toThrow()
    expect(f.read('reader').copiedBytes).toBe(0)
  })

it('keeps restricted operations bound to the live assignment even if a less restrictive report or project is replayed', () => {
  const f = publishedWork()
  f.asset('restricted_ops')
  f.publish({ materialVisibility: 'project_shared' })
  expect(() => f.read('reader')).toThrow()
  expect(() => f.read('peer')).toThrow()
  const grant = f.read('ops').grantId
  f.ops.restrictedOps = false
  expect(() => f.read('ops')).toThrow()
  f.ops.restrictedOps = true
  f.ops.operationId = 'another'
  expect(() => f.read('ops')).toThrow()
  f.ops.operationId = 'deploy'
  f.asset('project_shared')
  f.publish({ visibility: 'project_shared' })
  expect(() => f.read('reader')).toThrow()
  expect(f.read('ops').grantId).toBe(grant)
})

it('rejects invalid visibility and never applies a single shared source to a mixed bundle', () => {
  const f = publishedWork()
  expect(() => f.publish({ materialVisibility: 'everyone' })).toThrow()
  expect(() => f.publish({ projectKey: 'other', materialVisibility: 'project_shared' })).toThrow()
  expect(f.list('reader')).toEqual([])
  f.hub.setWorkScopes(f.workRef, [{ ...f.scope, sources: [{ materialVisibility: 'project_shared' }, {}] }])
  f.publish()
  expect(f.read('reader').copiedBytes).toBe(0)
  expect(f.list('peer')).toEqual([])
})

it('preserves the persisted project policy during dispatch and limits later reads when the project is restricted', async () => {
  const f = publishedWork()
  const { collectWorkAssetScopes, mutateProject } = await import(new URL('../jarvis/projects-matters.mjs', import.meta.url).href)
  const id = f.scope.projectKey, read = () => f.daily.setting('projects-matters')
  await mutateProject(f.daily, { action: 'create', revision: read().revision, id, name: '设计', mode: 'sj',
    assets: { sources: [], materialVisibility: 'project_shared' } })
  const [scope] = collectWorkAssetScopes(read().value, { projectIds: [id] })
  expect(scope.materialVisibility).toBe('project_shared')
  f.hub.setWorkScopes(f.workRef, [{ ...scope, matterId: f.scope.matterId }])
  f.publish()
  expect(f.list('peer')).toEqual([f.artifact])
  await mutateProject(f.daily, { action: 'update', revision: read().revision, id,
    assets: { sources: [], materialVisibility: 'restricted_ops' } })
  expect(() => f.read('peer')).toThrow()
  expect(() => f.read('reader')).toThrow()
  expect(() => f.read('ops')).toThrow()
  f.hub.issueBoundMaterialGrants({ instanceId: 'ops', ticketId: 'view', assignmentId: 'v1' })
  expect(f.read('ops').copiedBytes).toBe(0)
})

it('finalizes the committed bundle exactly once and reads it after cancellation, stop and producer removal', () => {
  const f = fixture()
  expect(f.issue).toThrow()
  expect(f.finalize()).toEqual([f.artifact])
  expect(f.finalize()).toEqual([f.artifact])
  const db = f.grants.db
  expect(db.prepare('SELECT count(*) AS n FROM artifact_versions').get().n).toBe(1)
  for (const sql of ['DELETE FROM artifact_versions', "UPDATE artifact_versions SET path='changed'",
    'INSERT OR REPLACE INTO artifact_versions SELECT * FROM artifact_versions']) expect(() => db.exec(sql)).toThrow()
  f.publisher.tickets.save({ ...f.producerTicket, cancellation: {}, ended: { outcome: 'stopped' } } as Ticket)
  expect(f.finalize).toThrow()
  rmSync(f.original, { recursive: true }); rmSync(join(f.stateDir, 'task-files.json'))
  f.reopen()
  const grantId = f.issue()
  expect(f.read()).toMatchObject({ grantId, copyMs: 0, copiedBytes: 0 })
  expect(f.read().readOnlyPath).toBe(f.read().immutablePath)
  expect(readFileSync(f.read().readOnlyPath, 'utf8')).toBe('按原图制作')
  expect(f.grants.listFinalizedArtifacts(f.binding)).toEqual([f.artifact])
  expect(f.grants.resolveArtifactVersion({ ...f.source, path: 'manual.txt', bundle: f.artifact.version.bundle })).toEqual(f.artifact)
})

it('never turns an unpublished draft, wrong assignment or changed file index into a grant', () => {
  const f = fixture('project_shared', false)
  expect(f.finalize).toThrow()
  expect(() => f.grants.finalizeArtifacts({ ...f.source, assignmentId: 'b' })).toThrow()
  const g = fixture()
  const file = join(g.stateDir, 'task-files.json')
  const index = JSON.parse(readFileSync(file, 'utf8'))
  index.tasks.build.versions[0].version.size++
  writeFileSync(file, JSON.stringify(index))
  expect(g.finalize).toThrow()
  expect(g.issue).toThrow()
})

it.each(['matter_lineage', 'project_shared', 'restricted_ops'])('enforces %s on every lookup and refuses cross-project, stale and revoked authority', tier => {
  const f = fixture(tier)
  f.finalize()
  if (tier === 'restricted_ops') { expect(f.issue).toThrow(); f.live.restrictedOps = true }
  f.live.lineage = []
  if (tier !== 'project_shared') expect(f.issue).toThrow()
  else f.live.matterId = 'another-matter'
  f.live.lineage = ['previous']
  const id = f.issue()
  expect(f.read().grantId).toBe(id)
  for (const change of [{ receiver: 'sibling' }, { ticketId: 'other' }, { assignmentId: 'old' },
    { grantId: 'stale' }, { writable: true }, { artifact: { ...f.artifact, assignmentId: 'old' } }])
    expect(() => f.grants.authorizeMaterialGrant({ ...f.request, ...change })).toThrow()
  f.live.operationId = 'other'
  if (tier === 'restricted_ops') expect(f.read).toThrow()
  f.live.operationId = 'verify'
  f.live.projectKey = 'unrelated'
  expect(f.read).toThrow()
  expect(f.grants.listFinalizedArtifacts(f.binding)).toEqual([])
  f.live.projectKey = 'project'
  f.live.authorityRevision++
  expect(f.read).toThrow()
  expect(f.grants.revokeMaterialGrant(id)).toBe(true)
  f.live.authorityRevision--
  expect(f.read).toThrow()
  expect(() => f.grants.db.exec('UPDATE material_grants SET revokedAt=NULL')).toThrow()
  vi.useFakeTimers()
  f.issue()
  vi.advanceTimersByTime(60_000)
  expect(f.read).toThrow()
})

it('refuses a changed or aliased snapshot even after a hot read', () => {
  const f = fixture()
  f.finalize(); f.issue()
  const path = f.read().readOnlyPath
  linkSync(path, join(f.root, 'alias'))
  expect(f.read).toThrow()
  rmSync(join(f.root, 'alias'))
  chmodSync(path, 0o600); writeFileSync(path, '改写的内容'); chmodSync(path, 0o400)
  expect(f.read).toThrow()
  f.reopen()
  expect(f.read).toThrow()
})

it('orchestrator_fetch reads a historical version without a handoff, transfer or local copy and rechecks every reference', async () => {
  const f = fixture()
  f.finalize()
  const grantId = f.issue()
  const ticket = { id: 'review', assignments: [{ id: 'b', state: 'running' }],
    mandate: { basis: { via: 'addressed', addressed: 'direct' } } } as Ticket
  f.store.tickets.save(ticket)
  const host = { materialGrants: f.grants, readArtifact: vi.fn() } as unknown as MaterialHost
  const pull = new MaterialFetch({ host, receiver: 'reader', store: () => f.store,
    files: () => { throw new Error('unexpected copy') }, isPull: () => true, permits: () => true,
    pullParent: () => undefined, authorized: () => [], parentAllowsPull: () => false })
  const list = await pull.read(ticket, 'b', 'materials', undefined, 0) as { items: { ref: string }[] }
  const tool = pull.tools(ticket)[0]!
  const fetch = () => tool.execute(tool.schema.parse({ refs: [list.items[0]!.ref], purpose: '核实原图' }),
    new AbortController().signal, undefined, 'b')
  const result = await fetch() as { files: { path: string; read: string }[] }
  const file = result.files[0]!
  expect(file.path).toBe(f.read().readOnlyPath)
  expect(await pull.authorizePath(ticket, 'b', file.path)).toEqual({ materialRead: true })
  const page = () => pull.read(ticket, 'b', 'material', file.read.split('/').at(-1), 1, 2)
  expect(await page()).toMatchObject({ text: '原图', next_offset: 3 })
  expect(host.readArtifact).not.toHaveBeenCalled()
  expect(readdirSync(f.root, { recursive: true }).some(name => String(name).includes('task-material-pulls'))).toBe(false)
  f.grants.revokeMaterialGrant(grantId)
  await expect(page()).rejects.toThrow()
  await expect(pull.authorizePath(ticket, 'b', file.path)).rejects.toThrow()
  await expect(fetch()).rejects.toThrow()
  expect(host.readArtifact).not.toHaveBeenCalled()
})

it('GET, HEAD, download and legacy links require the authenticated consumer, even with no original task index', async () => {
  const f = fixture()
  f.finalize()
  const grantId = f.issue()
  rmSync(join(f.stateDir, 'task-files.json'))
  const system = { manager: {}, materialGrants: f.grants, materialConsumer: () => ({ ...f.binding, grantId }) }
  const request = async (method: string, versioned = true) => {
    const path = '/api/system/producer/artifacts/build/' + (versioned ? '@version/a/' + f.artifact.version.bundle + '/' : '') + 'manual.txt'
    const chunks: Buffer[] = []
    const res = Object.assign(new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done() } }), { writeHead: vi.fn() })
    await handleArtifactRequest({ path, req: { method, url: path + '?download=1&receiver=reader' }, res, system })
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Disposition': expect.stringContaining('attachment') }))
    return Buffer.concat(chunks).toString()
  }
  expect(await request('GET')).toBe('按原图制作')
  expect(await request('HEAD')).toBe('')
  expect(await request('GET', false)).toBe('按原图制作')
  f.grants.revokeMaterialGrant(grantId)
  for (const method of ['GET', 'HEAD']) for (const versioned of [true, false])
    await expect(request(method, versioned)).rejects.toMatchObject({ status: 403 })
})

it('rejects a stale index during pending publication and refuses a mandatory registration without a host rule', () => {
  const f = fixture()
  f.publisher.db.prepare('INSERT INTO kv(key,value) VALUES(?,?)').run('process-task-files:publish:build', '{}')
  expect(f.finalize).toThrow()
  f.publisher.db.prepare('DELETE FROM kv WHERE key=?').run('process-task-files:publish:build')
  expect(() => f.grants.finalizeArtifacts({ ...f.source, constraintsRequired: true })).toThrow(/原件/)
  expect(f.issue).toThrow()
  f.grants.resolveConstraints = undefined
  expect(f.finalize).toThrow(/原件/)
})

it('rejects a reuse requirement added while the host is registering the bundle', () => {
  const f = fixture()
  const source = { ...f.grants.resolveProducer(f.source), constraintsRequired: false }
  f.grants.resolveProducer = () => source
  f.grants.resolveConstraints = () => { source.constraintsRequired = true; return null }
  expect(f.finalize).toThrow(/原件/)
  expect(f.issue).toThrow()
})

it('selects the matching restricted operation without borrowing a newer grant', () => {
  const f = fixture('restricted_ops')
  f.live.restrictedOps = true
  f.finalize()
  const first = f.issue()
  f.live.operationId = 'other'
  const second = f.issue()
  expect(f.read().grantId).toBe(second)
  f.live.operationId = 'verify'
  expect(f.read().grantId).toBe(first)
  expect(() => f.grants.authorizeMaterialGrant({ ...f.request, grantId: second })).toThrow()
})

it('TaskFiles resolves a stopped producer through its exact immutable version and grant, retaining the original work', () => {
  const f = fixture()
  f.finalize()
  const grantId = f.issue()
  f.publisher.tickets.save({ ...f.producerTicket, cancellation: {}, ended: { outcome: 'stopped' } } as Ticket)
  rmSync(f.original, { recursive: true })
  rmSync(join(f.stateDir, 'task-files.json'))
  f.reopen()
  const files = new TaskFiles(f.root, f.root, { instanceId: 'reader', materialGrants: f.grants })
  const resolved = { ...f.artifact, originWorkRef: 'previous', producerTicketId: 'build', producerAssignmentId: 'a' }
  expect(files.listFinalizedArtifacts(f.binding)).toEqual([resolved])
  expect(files.resolveArtifactVersion(f.binding, f.artifact)).toEqual(resolved)
  expect(() => files.resolveArtifactVersion({ ...f.binding, receiver: 'sibling' }, f.artifact)).toThrow()
  expect(() => files.resolveArtifactVersion(f.binding, { ...f.artifact, assignmentId: 'replacement' })).toThrow()
  const lookup = f.grants.resolveArtifactVersion.bind(f.grants)
  f.grants.resolveArtifactVersion = (input: unknown) => ({ ...lookup(input), originWorkRef: 'wrong' })
  expect(() => files.resolveArtifactVersion(f.binding, f.artifact)).toThrow()
  f.grants.resolveArtifactVersion = (input: unknown) => {
    f.grants.revokeMaterialGrant(grantId)
    return lookup(input)
  }
  expect(() => files.resolveArtifactVersion(f.binding, f.artifact)).toThrow()
  expect(files.listFinalizedArtifacts(f.binding)).toEqual([])
})

it('authorizes the exact requested version before a list-only lookup and never enumerates after denial', () => {
  const f = fixture()
  f.finalize()
  const events: string[] = []
  let listed = true
  const access: ArtifactVersionAccess = {
    db: f.grants.db, resumeCopy: vi.fn(),
    authorizeMaterialGrant(input) { events.push('grant'); return f.grants.authorizeMaterialGrant(input) },
    listFinalizedArtifacts(binding) { events.push('list'); return listed ? f.grants.listFinalizedArtifacts(binding) : [] },
  }
  const files = new TaskFiles(f.root, f.root, { materialGrants: access })
  const resolve = () => files.resolveArtifactVersion(f.binding, f.artifact)
  expect(resolve).toThrow()
  expect(events.splice(0)).toEqual(['grant'])
  f.issue()
  expect(resolve()).toMatchObject({ ...f.artifact, originWorkRef: 'previous' })
  expect(events.splice(0)).toEqual(['grant', 'list'])
  listed = false
  expect(resolve).toThrow('无法核对已定版成果的来源或读取权限')
  expect(events).toEqual(['grant', 'list'])
})

it.each(['receiver', 'ticketId', 'assignmentId'] as const)(
  'rejects an otherwise valid grant for the same version issued to a different %s', field => {
    const f = fixture()
    f.finalize()
    f.issue()
    const other = { ...f.binding, [field]: 'other' }
    f.grants.issueMaterialGrant({ ...other, artifact: f.artifact, expiresAt: Date.now() + 60_000 })
    const grant = f.grants.authorizeMaterialGrant({ ...other, artifact: f.artifact })
    const files = new TaskFiles(f.root, f.root, { materialGrants: f.grants })
    const { receiver, assignmentId, ticketId } = f.binding
    expect(files.resolveArtifactVersion({ assignmentId, ticketId, receiver }, f.artifact)).toMatchObject(f.artifact)
    // A valid grant id and matching file alone cannot attest the recipient.
    f.grants.authorizeMaterialGrant = () => grant
    expect(() => files.resolveArtifactVersion(f.binding, f.artifact)).toThrow('无法核对已定版成果的来源或读取权限')
    expect(() => files.listFinalizedArtifacts(f.binding)).toThrow('无法核对已定版成果的来源或读取权限')
  })

it.each(['canRead', 'authorityRevision', 'workRef', 'operationId', 'restrictedOps', 'expiration'])(
  'rejects a change to %s during local version lookup even when the grant was not revoked', change => {
    const restricted = change === 'operationId' || change === 'restrictedOps'
    const f = fixture(restricted ? 'restricted_ops' : 'matter_lineage')
    f.live.restrictedOps = restricted
    f.finalize()
    f.issue()
    const files = new TaskFiles(f.root, f.root, { materialGrants: f.grants })
    expect(files.resolveArtifactVersion(f.binding, f.artifact)).toMatchObject(f.artifact)
    const lookup = f.grants.resolveArtifactVersion.bind(f.grants)
    f.grants.resolveArtifactVersion = (input: unknown) => {
      const row = lookup(input)
      if (change === 'canRead') f.live.canRead = false
      if (change === 'authorityRevision') f.live.authorityRevision++
      if (change === 'workRef') f.live.workRef = 'other'
      if (change === 'operationId') f.live.operationId = 'other'
      if (change === 'restrictedOps') f.live.restrictedOps = false
      if (change === 'expiration') vi.setSystemTime(Date.now() + 120_000)
      return row
    }
    expect(() => files.resolveArtifactVersion(f.binding, f.artifact)).toThrow('无法核对已定版成果的来源或读取权限')
  })

function delegatedBasis(parent: PullGrantRequest['parent']): Ticket['mandate']['basis'] {
  return { via: 'delegation', delegation: { parentInstanceId: parent.instanceId, delegationId: parent.delegationId,
    parentTicketId: 'ticket-' + parent.instanceId, parentAssignmentId: 'send', parentDecisionId: 'decision', tools: ['read'] } }
}

function delegatedMaterials() {
  const f = fixture('matter_lineage', true, 6)
  const artifacts: ArtifactReference[] = f.finalize()
  const calls = { list: 0, grant: 0, version: 0 }
  const access: ArtifactVersionAccess = {
    db: f.grants.db, resumeCopy: vi.fn(),
    listFinalizedArtifacts(input) { calls.list++; return f.grants.listFinalizedArtifacts(input) },
    resolveArtifactVersion(input) { calls.version++; return f.grants.resolveArtifactVersion(input) },
    authorizeMaterialGrant(input) { calls.grant++; return f.grants.authorizeMaterialGrant(input) },
  }
  const files = new TaskFiles(f.stateDir, f.root, { materialGrants: access })
  const middle = { instanceId: 'manager', delegationId: 'to-reader' }
  const ancestor = { instanceId: 'root', delegationId: 'to-manager' }
  const setup = (edge: PullGrantRequest['parent'], child: string, upstream?: MaterialFetch) => {
    const { instanceId, delegationId } = edge
    const ticketId = 'ticket-' + instanceId, assignmentId = 'send'
    const binding = { receiver: instanceId, ticketId, assignmentId }
    const grants = artifacts.map(artifact => f.grants.issueMaterialGrant({ ...binding, artifact, expiresAt: Date.now() + 60_000 }))
    const basis = upstream ? delegatedBasis(ancestor) : { via: 'addressed', addressed: 'direct' }
    f.store.tickets.save({ id: ticketId, decisionId: 'decision', origin: { triggerId: 'source' },
      assignments: [{ id: assignmentId, state: 'running' }], mandate: { basis } } as Ticket)
    f.store.set('process-delegation:pull-v1:' + ticketId, { decisionId: 'decision', triggerId: 'source' })
    f.store.set('process-delegation:out:' + delegationId, { submitAttempted: true, commands: {},
      request: { delegationId, parentTicketId: ticketId, parentAssignmentId: assignmentId, parentDecisionId: 'decision',
        targetInstanceId: child, tools: ['read'], taskContext: { materialMode: 'pull', handoff: artifacts } } })
    const target = { instanceId: child, organizationName: child, description: 'Read', tools: ['read' as const] }
    const executor = new DelegationExecutor({ instanceId, workerTools: ['read'], delegationTargets: [target], materialGrants: access },
      f.store, {} as Engine, undefined, undefined, undefined, undefined, undefined, () => files.listFinalizedArtifacts(binding))
    const fetch = new MaterialFetch({ receiver: instanceId, store: () => f.store, files: () => files,
      host: { run: vi.fn(), cancel: vi.fn(), materialGrants: access,
        authorizePull: request => upstream!.authorizePull({ receiver: instanceId, request }) },
      isPull: () => true, permits: () => true, authorized: () => artifacts,
      pullParent: () => upstream && ancestor, upstreamPull: () => upstream && { ticketId, assignmentId },
      parentAllowsPull: executor.authorizePull.bind(executor) })
    return { fetch, grants }
  }
  const root = setup(ancestor, middle.instanceId)
  const manager = setup(middle, 'reader', root.fetch)
  const request: PullGrantRequest = { parent: middle, operation: 'activate', ticketId: 'review', assignmentId: 'b', artifacts,
    pull: { id: '1'.repeat(64), revision: '2'.repeat(64), scope: '3'.repeat(64) } }
  const authorize = (input = request) => manager.fetch.authorizePull({ receiver: 'reader', request: input })
  return { ...f, calls, authorize, request, artifacts, managerGrants: manager.grants, access, files, parent: root.fetch, ancestor }
}

it('checks six finalized files once per synchronous pass across two delegation hops', async () => {
  const f = delegatedMaterials()
  await expect(f.authorize()).resolves.toEqual({ authorized: true })
  // Manager before and after the upstream await, plus one root pass.
  expect(f.calls).toEqual({ list: 3, grant: 18, version: 18 })
  const last = f.artifacts.at(-1)!
  await expect(f.authorize({ ...f.request, operation: 'confirm', artifacts: [last] })).resolves.toEqual({ authorized: true })
  const changed = { ...last, version: { ...last.version, sha256: '0'.repeat(64) } }
  await expect(f.authorize({ ...f.request, operation: 'catalog', pull: undefined,
    artifacts: [...f.artifacts.slice(0, -1), changed] })).rejects.toThrow(/permission/)
})

it('consumes the child process version returned with each grant exactly once, including across two hops', async () => {
  const f = delegatedMaterials()
  // The remote port returns provenance with authorization. Only the immediate matching lookup can consume it.
  delete f.access.db
  const authorize = f.access.authorizeMaterialGrant
  let last: ReturnType<NonNullable<ArtifactVersionAccess['resolveArtifactVersion']>> | undefined
  f.access.authorizeMaterialGrant = input => {
    last = undefined
    const grant = authorize(input)
    const { instanceId, ticketId, assignmentId, version: { bundle, path } } = input.artifact
    last = f.grants.resolveFinalizedArtifact({ instanceId, ticketId, assignmentId, bundle, path })
    return grant
  }
  f.access.resolveArtifactVersion = input => {
    f.calls.version++
    const row = last
    last = undefined
    if (row && row.instanceId === input.instanceId && row.ticketId === input.ticketId &&
      row.assignmentId === input.assignmentId && row.version.bundle === input.bundle && row.version.path === input.path) return row
  }
  await expect(f.authorize()).resolves.toEqual({ authorized: true })
  expect(f.calls).toEqual({ list: 3, grant: 18, version: 18 })
  expect(last).toBeUndefined()

  const consumer = { receiver: 'manager', ticketId: 'ticket-manager', assignmentId: 'send' }
  expect(f.files.resolveArtifactVersion(consumer, f.artifacts[0]!)).toMatchObject({ ...f.artifacts[0], originWorkRef: 'previous' })
  expect(last).toBeUndefined()
  expect(f.calls).toEqual({ list: 3, grant: 19, version: 19 })
  f.grants.revokeMaterialGrant(f.managerGrants[0])
  expect(() => f.files.resolveArtifactVersion(consumer, f.artifacts[0]!)).toThrow()
  expect(f.calls.version).toBe(19)
})

it('activates a direct batch in one synchronous check without repeating the catalog lookup', async () => {
  const f = delegatedMaterials()
  await expect(f.parent.authorizePull({ receiver: 'manager', request: { ...f.request, parent: f.ancestor,
    ticketId: 'ticket-manager', assignmentId: 'send' } })).resolves.toEqual({ authorized: true })
  expect(f.calls).toEqual({ list: 1, grant: 6, version: 6 })
})

it('checks the reader and both parents per page even when only a version list is available', async () => {
  const f = delegatedMaterials()
  delete f.access.resolveArtifactVersion
  const parent = f.request.parent
  const ticket = { id: 'review', decisionId: 'decision', origin: { triggerId: 'source' },
    assignments: [{ id: 'b', state: 'running' }], mandate: { basis: delegatedBasis(parent) } } as Ticket
  f.store.tickets.save(ticket)
  const ids = f.artifacts.map(artifact => f.grants.issueMaterialGrant({ ...f.binding, artifact, expiresAt: Date.now() + 60_000 }))
  const authorized = vi.fn(() => f.artifacts)
  const reader = new MaterialFetch({ receiver: 'reader', store: () => f.store, files: () => f.files,
    host: { materialGrants: f.access, run: vi.fn(), cancel: vi.fn(), authorizePull: f.authorize },
    permits: () => true, isPull: () => true, pullParent: () => parent, authorized, parentAllowsPull: () => false })
  const page = () => reader.read(ticket, 'b', 'materials', undefined, 0)
  const versions = async () => {
    const result = await page()
    if (!('items' in result) || !result.items) throw new Error('Expected a catalog page')
    return result.items.map(item => item.version).sort((a, b) => a.path.localeCompare(b.path))
  }
  const expected = (items: ArtifactReference[]) => items.map(item => item.version).sort((a, b) => a.path.localeCompare(b.path))
  expect(await versions()).toEqual(expected(f.artifacts))
  expect(f.calls).toEqual({ list: 5, grant: 30, version: 0 })
  expect(authorized).toHaveBeenCalledTimes(2)
  const inFlight = page()
  f.grants.revokeMaterialGrant(ids[2])
  await expect(inFlight).rejects.toThrow()
  expect(await versions()).toEqual(expected(f.artifacts.filter((_, i) => i !== 2)))
})

it.each(['revoke', 'replace'])('rechecks all six files after awaiting the ancestor and refuses to activate on %s', async action => {
  const f = delegatedMaterials()
  const last = f.artifacts.at(-1)!
  const path = f.access.authorizeMaterialGrant({ receiver: 'manager', ticketId: 'ticket-manager',
    assignmentId: 'send', artifact: last }).readOnlyPath
  const pending = f.authorize()
  if (action === 'revoke') f.grants.revokeMaterialGrant(f.managerGrants[5])
  else { chmodSync(path, 0o600); writeFileSync(path, '损坏的文件'); chmodSync(path, 0o400) }
  await expect(pending).rejects.toThrow()
  await expect(f.authorize({ ...f.request, operation: 'confirm', artifacts: [] })).rejects.toThrow(/permission/)
})

it('checks the signed reuse evidence against the exact staged bundle and rechecks it before publishing', async () => {
  const f = fixture()
  f.finalize()
  f.issue()
  const hostKey = randomBytes(32), stateDir = join(f.root, 'review-state')
  mkdirSync(stateDir)
  const store = new Store(join(stateDir, 'orchestrator.sqlite'))
  cleanup.push(() => store.close())
  const binding = { instanceId: 'reader', ticketId: 'review', assignmentId: 'b' }
  const work = { projectKey: 'project', matterId: 'matter', workRef: 'current' }
  const attestation = signHostAttestedConstraints(hostKey, { ...work, policy: 'must_reuse', assets: [f.artifact],
    requirementsRevision: 1, forbidScratchRewrite: true })
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  const content = 'Derived output', path = 'review.txt'
  const version = { path, sha256: sha(content), size: Buffer.byteLength(content) }
  const output = { ...binding, version: { ...version, bundle: sha(JSON.stringify([version])) } }
  const reuseProof = signReuseProof(hostKey, { ...binding, signature: attestation.signature, action: 'reuse', outputs: [output] })
  const policy = { attestation, requirementsRevision: 1, action: 'reuse', reuseProof }
  const grants = new MaterialGrantStore({ dataRoot: f.root, hostKey, resolveConsumer: () => f.live,
    resolveProducer: () => ({ ...work, stateDir, visibility: 'matter_lineage', constraintsRequired: true }),
    resolveConstraints: () => policy })
  cleanup.push(() => grants.close())
  const host = { instanceId: 'reader', materialGrants: grants, constraintsRequired: () => true }
  const files = new TaskFiles(stateDir, f.root, { ...host, store, assignmentId: () => binding.assignmentId })
  const directory = files.directory('review')
  store.tickets.save({ id: 'review', origin: { triggerId: 'original', triggerIds: ['original'] }, execution: { directory },
    assignments: [{ id: 'b', state: 'ended', report: { state: 'ready' } }] } as Ticket)
  verifyHostAttestedConstraints(host, { ...binding, stage: 'dispatch' })
  writeFileSync(join(directory, path), 'Rewritten instead')
  expect(() => files.register('review', [{ path }])).toThrow(/复用/)
  await expect(files.stageRegistration('review', [{ path }])).rejects.toMatchObject({ status: 'blocked', needsUser: true })
  writeFileSync(join(directory, path), content)
  const attempt = await files.stageRegistration('review', [{ path }])
  policy.action = 'rewrite'
  expect(() => store.atomic(() => attempt.commit())).toThrow(/复用/)
  expect(files.links('reader', 'review')).toEqual([])
  policy.action = 'reuse'
  const valid = await files.stageRegistration('review', [{ path }])
  store.atomic(() => valid.commit())
  expect(files.verificationOutputs(binding)).toEqual([output])
  expect(files.verificationOutputs({ ...binding, assignmentId: 'old' })).toEqual([])
  expect(grants.finalizeArtifacts(binding)).toEqual([output])
  const ticket = store.tickets.get('review')!
  const business = new BusinessVerification(store, undefined, () => [binding], {
    ...host, verificationOutputs: files.verificationOutputs.bind(files),
  })
  business.verify(ticket, ticket.assignments[0]!)
  policy.action = 'rewrite'
  expect(() => business.verify(ticket, ticket.assignments[0]!)).toThrow(/复用/)
  policy.action = 'reuse'
  const immutable = grants.db.prepare('SELECT immutablePath FROM artifact_versions WHERE ticketId=?').get('review').immutablePath
  chmodSync(immutable, 0o600)
  writeFileSync(immutable, 'Tampered')
  expect(() => files.verificationOutputs(binding)).toThrow(/复用/)
  expect(() => business.verify(ticket, ticket.assignments[0]!)).toThrow(/复用/)
})

it('protects must_not_touch subtrees through registration and declines missing or asynchronous proof', async () => {
  const f = fixture(), work = join(f.root, 'work')
  mkdirSync(join(f.original, 'docs'))
  const path = 'docs/private.txt'
  writeFileSync(join(f.original, path), 'protected')
  const options = { instanceId: f.source.instanceId, store: f.publisher, assignmentId: () => f.source.assignmentId }
  const blocked = new TaskFiles(f.stateDir, work, { ...options, constraintsRequired: true })
  expect(() => blocked.register('build', [{ path }])).toThrow(/复用/)
  const delayed = new TaskFiles(f.stateDir, work, { ...options, constraintsRequired: true,
    verifyHostAttestedConstraints: () => Promise.resolve(true) as unknown as boolean })
  await expect(delayed.stageRegistration('build', [{ path }])).rejects.toMatchObject({ code: 'MUST_REUSE' })
  const paths: string[] = []
  const protectedFiles = new TaskFiles(f.stateDir, work, { ...options, mustNotTouch: () => paths })
  const staged = await protectedFiles.stageRegistration('build', [{ path }])
  paths.push('docs')
  expect(staged.commit).toThrow(/禁止修改/)
  expect(() => protectedFiles.register('build', [{ path }])).toThrow(/禁止修改/)
  expect(protectedFiles.verificationOutputs(f.source)).toEqual([f.artifact])
})

it('retrieves a stopped delegation by its granted assignment without accepting neighboring or revoked versions', () => {
  const f = fixture()
  f.finalize()
  const grant = f.issue()
  f.publisher.tickets.save({ ...f.producerTicket, cancellation: {}, ended: { outcome: 'stopped' } } as Ticket)
  rmSync(f.original, { recursive: true })
  f.reopen()
  const engine = new Engine({ repo: f.store, policy: vi.fn(), scope: { scope: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, assessor: { request: vi.fn(), release: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: vi.fn() } })
  const executor = new DelegationExecutor({ instanceId: 'reader', workerTools: ['read'], materialGrants: f.grants }, f.store, engine)
  f.store.tickets.save({ id: 'review', decisionId: 'decision', assignments: [{ id: 'b', state: 'running' }] } as Ticket)
  const name = family<DelegationBinding, [string]>('process-delegation:out:')(key('review', 'b'))
  const binding = { delegationId: 'delegated', parentTicketId: 'review', parentAssignmentId: 'b' }
  const save = (assignmentId: string) => f.store.set(name, { stopped: true, finished: true, commands: {},
    request: { ...binding, operation: 'submit', commandId: 'submit', parentDecisionId: 'decision',
      path: ['reader'], targetInstanceId: 'producer', tools: ['read'] },
    snapshot: { ...binding, childInstanceId: 'producer', ticketId: 'build', assignmentId,
      status: 'stopped', executionStopped: true, receipts: {}, artifacts: [] } })
  save('other')
  expect(executor.artifacts('review', true)).toEqual([])
  save('a')
  const url = '/jarvis/api/system/producer/artifacts/build/@version/a/' + f.artifact.version.bundle + '/manual.txt'
  expect(executor.artifacts('review', true)).toEqual([{ ...f.artifact, title: 'manual.txt', originWorkRef: 'previous',
    producerTicketId: 'build', producerAssignmentId: 'a', url, downloadUrl: url + '?download=1' }])
  f.grants.revokeMaterialGrant(grant)
  expect(executor.artifacts('review')).toEqual([])
})

it('skips consumer grant lookup when the receiving ticket or its latest assignment has ended', () => {
  const f = fixture()
  f.finalize()
  f.issue()
  const baseList = f.grants.listFinalizedArtifacts.bind(f.grants)
  let allowLive = false
  const listSpy = vi.spyOn(f.grants, 'listFinalizedArtifacts').mockImplementation((raw: unknown) => {
    const consumer = raw as { receiver: string; ticketId: string; assignmentId: string }
    if (!allowLive) throw Object.assign(new Error('Current consumer grant is not active'), { code: 'MATERIAL_DENIED' })
    return baseList(consumer)
  })
  const engine = new Engine({ repo: f.store, policy: vi.fn(), scope: { scope: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, assessor: { request: vi.fn(), release: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: vi.fn() } })
  const executor = new DelegationExecutor({ instanceId: 'reader', workerTools: ['read'], materialGrants: f.grants }, f.store, engine)
  const name = family<DelegationBinding, [string]>('process-delegation:out:')(key('review', 'b'))
  const binding = { delegationId: 'delegated', parentTicketId: 'review', parentAssignmentId: 'b' }
  f.store.set(name, { stopped: true, finished: true, commands: {},
    request: { ...binding, operation: 'submit', commandId: 'submit', parentDecisionId: 'decision',
      path: ['reader'], targetInstanceId: 'producer', tools: ['read'] },
    snapshot: { ...binding, childInstanceId: 'producer', ticketId: 'build', assignmentId: 'a',
      status: 'completed', executionStopped: true, receipts: {}, artifacts: [{
        instanceId: 'producer', ticketId: 'build', assignmentId: 'a', title: 'manual.txt',
        url: '/jarvis/api/system/producer/artifacts/build/@version/a/' + f.artifact.version.bundle + '/manual.txt',
        downloadUrl: '/jarvis/api/system/producer/artifacts/build/@version/a/' + f.artifact.version.bundle + '/manual.txt?download=1',
        version: f.artifact.version,
      }] } })

  // 1. Ended consumer ticket (both releasedOnly=false and releasedOnly=true) skips grant lookup.
  f.store.tickets.save({ id: 'review', decisionId: 'decision', ended: { outcome: 'completed' },
    assignments: [{ id: 'b', state: 'ended' }] } as Ticket)
  expect(executor.artifacts('review')).toEqual([])
  expect(executor.artifacts('review', true)).toEqual([])
  expect(executor.artifactLineages('review')).toEqual([])
  expect(executor.hasDelegatedArtifacts('review')).toBe(true)

  // 2. Live ticket whose latest assignment already ended skips grant lookup.
  f.store.tickets.save({ id: 'review', decisionId: 'decision',
    assignments: [{ id: 'b', state: 'ended' }] } as Ticket)
  expect(executor.artifacts('review')).toEqual([])
  expect(executor.artifacts('review', true)).toEqual([])

  // 3. Cancelled-in-flight ticket (!liveTicket) with a still-running latest assignment skips grant lookup.
  f.store.tickets.save({ id: 'review', decisionId: 'decision', cancellation: {},
    assignments: [{ id: 'b', state: 'running' }] } as Ticket)
  expect(executor.artifacts('review')).toEqual([])
  expect(executor.artifacts('review', true)).toEqual([])
  expect(listSpy).not.toHaveBeenCalled()

  // 4. Live ticket whose earlier assignment ended while the latest assignment is still running queries listFinalizedArtifacts for the latest assignment.
  allowLive = true
  f.store.tickets.save({ id: 'review', decisionId: 'decision',
    assignments: [{ id: 'a', state: 'ended' }, { id: 'b', state: 'running' }] } as Ticket)
  const resolved = executor.artifacts('review')
  expect(resolved).toHaveLength(1)
  expect(resolved[0]!.title).toBe('manual.txt')
  expect(listSpy).toHaveBeenCalledWith({ receiver: 'reader', ticketId: 'review', assignmentId: 'b' })
})

it('handles inactive-grant and stop-fence errors only when an explicit fallback callback is provided', () => {
  const f = fixture()
  f.finalize()
  f.issue()
  const engine = new Engine({ repo: f.store, policy: vi.fn(), scope: { scope: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, assessor: { request: vi.fn(), release: vi.fn() },
    outbox: { send: vi.fn(), withdraw: vi.fn(), status: vi.fn() } })
  const executor = new DelegationExecutor({ instanceId: 'reader', workerTools: ['read'], materialGrants: f.grants }, f.store, engine)
  f.store.tickets.save({ id: 'review', decisionId: 'decision', assignments: [{ id: 'b', state: 'running' }] } as Ticket)
  const name = family<DelegationBinding, [string]>('process-delegation:out:')(key('review', 'b'))
  const binding = { delegationId: 'delegated', parentTicketId: 'review', parentAssignmentId: 'b' }
  f.store.set(name, { stopped: true, finished: true, commands: {},
    request: { ...binding, operation: 'submit', commandId: 'submit', parentDecisionId: 'decision',
      path: ['reader'], targetInstanceId: 'producer', tools: ['read'] },
    snapshot: { ...binding, childInstanceId: 'producer', ticketId: 'build', assignmentId: 'a',
      status: 'completed', executionStopped: true, receipts: {}, artifacts: [{
        instanceId: 'producer', ticketId: 'build', assignmentId: 'a', title: 'manual.txt',
        url: '/jarvis/api/system/producer/artifacts/build/@version/a/' + f.artifact.version.bundle + '/manual.txt',
        downloadUrl: '/jarvis/api/system/producer/artifacts/build/@version/a/' + f.artifact.version.bundle + '/manual.txt?download=1',
        version: f.artifact.version,
      }] } })

  for (const err of [
    Object.assign(new Error('没有这份材料的有效授权，请核对当前任务和可见范围。'), { code: 'MATERIAL_DENIED' }),
    Object.assign(new Error('该派工正在撤销，暂不能启动新命令。'), { code: 'TICKET_STOP_FENCED' }),
  ]) {
    vi.spyOn(f.grants, 'listFinalizedArtifacts').mockImplementation(() => { throw err })
    expect(() => executor.artifacts('review')).toThrow(err.message)
    const onUnavailable = vi.fn()
    expect(executor.artifacts('review', false, onUnavailable)).toEqual([])
    expect(onUnavailable).toHaveBeenCalledOnce()
  }

  for (const err of [
    new Error('该派工正在撤销，暂不能启动新命令。'),
    new Error('database I/O failure'),
  ]) {
    vi.spyOn(f.grants, 'listFinalizedArtifacts').mockImplementation(() => { throw err })
    const onUnavailable = vi.fn()
    expect(() => executor.artifacts('review', false, onUnavailable)).toThrow(err.message)
    expect(onUnavailable).not.toHaveBeenCalled()
  }
})
