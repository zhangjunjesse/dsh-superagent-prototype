import { chmodSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import type { Ticket } from '../src/core/index.ts'
import { TaskFiles } from '../src/process-runtime/task-files.ts'
import { receiveHandoff, type MaterialGrantAccess, type MaterialHost } from '../src/process-runtime/handoff.ts'
import type { HandoffFile, ArtifactReference } from '../src/process-runtime/artifact-contract.ts'

const io = vi.hoisted(() => ({ failure: 'EXDEV', modes: [] as number[] }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, copyFileSync(source: string, dest: string, mode: number) {
    io.modes.push(mode)
    if (io.failure) throw Object.assign(new Error(io.failure), { code: io.failure })
    return fs.copyFileSync(source, dest, mode)
  } }
})
const { MaterialGrantStore } = await import(new URL('../jarvis/workspace-hub/material-grant-store.mjs', import.meta.url).href)
const cleanup: (() => void)[] = []
afterEach(() => { io.failure = 'EXDEV'; io.modes.length = 0; while (cleanup.length) cleanup.pop()!() })
type Progress = { batch: string; method: string; offset: number; resumedAt: number; size: number }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'material-copy-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state'), work = join(root, 'work'), local = join(root, 'receiver')
  mkdirSync(stateDir); mkdirSync(work); mkdirSync(local)
  const publisher = new Store(join(stateDir, 'orchestrator.sqlite')), store = new Store(join(local, 'orchestrator.sqlite'))
  cleanup.push(() => { publisher.close(); store.close() })
  const producer = new TaskFiles(stateDir, work, { store: publisher, assignmentId: () => 'a' })
  const source = producer.directory('producer')
  publisher.tickets.save({ id: 'producer', execution: { directory: source },
    assignments: [{ id: 'a', state: 'ended', report: { state: 'ready' } }] } as Ticket)
  const files = new TaskFiles(local, local, { store })
  const workspace = files.directory('consumer'), stagingRoot = join(root, 'staging')
  const live = { projectKey: 'p', matterId: 'm', workRef: 'w', authorityRevision: 1, workspace,
    stagingRoot, canCopy: true, canRead: true }
  const open = () => new MaterialGrantStore({ dataRoot: root, resolveConstraints: () => null, resolveConsumer: () => live,
    resolveProducer: () => ({ ...live, stateDir, visibility: 'matter_lineage' }) })
  let grants = open()
  cleanup.push(() => grants.close())
  mkdirSync(join(source, 'docs'))
  writeFileSync(join(source, 'docs/index.html'), 'data.bin')
  writeFileSync(join(source, 'docs/data.bin'), Buffer.alloc(2 * 1024 * 1024 + 3, 65))
  writeFileSync(join(source, 'empty.txt'), '')
  producer.register('producer', ['docs/index.html', 'docs/data.bin', 'empty.txt'].map(path => ({ path })))
  const artifacts: ArtifactReference[] = grants.finalizeArtifacts({ instanceId: 'build', ticketId: 'producer', assignmentId: 'a' })
  const binding = { receiver: 'test', ticketId: 'consumer', assignmentId: 'b' }
  const ids = artifacts.map(artifact => grants.issueMaterialGrant({ ...binding, artifact, writable: true, expiresAt: Date.now() + 600000 }))
  const request = { ...binding, artifacts, check: vi.fn() }
  const copy = (onProgress?: (status: Progress) => void, signal?: AbortSignal): Promise<HandoffFile[]> =>
    grants.resumeCopy({ ...request, onProgress, signal })
  return { files, source, store, workspace, stagingRoot, ids, artifacts, live, request, copy,
    get grants() { return grants }, reopen() { grants.close(); grants = open() },
    published: () => existsSync(join(workspace, '.handoff')) ? readdirSync(join(workspace, '.handoff')) : [] }
}

it.each(['EXDEV', 'ENOTSUP'])('continues at the last durable offset after %s and owner restart, publishing all names at once', async failure => {
  io.failure = failure
  const f = fixture(), controller = new AbortController()
  const interrupt = (p: Progress) => {
    expect(f.published()).toEqual([])
    if (p.offset < p.size) controller.abort(new Error('pause'))
  }
  await expect(f.copy(interrupt, controller.signal)).rejects.toThrow('pause')
  expect(f.published()).toEqual([])
  expect(f.grants.db.prepare('SELECT max(offset) AS n FROM material_copy_checkpoints').get().n).toBe(1024 * 1024)
  const part = readdirSync(f.stagingRoot).find(name => statSync(join(f.stagingRoot, name)).isFile())!
  appendFileSync(join(f.stagingRoot, part), 'uncommitted')
  f.reopen()
  const log: Progress[] = []
  const result = await f.copy(p => { expect(f.published()).toEqual([]); log.push(p) })
  expect(log[0]).toMatchObject({ resumedAt: 1024 * 1024, offset: 2 * 1024 * 1024, method: 'chunk' })
  expect(f.published()).toHaveLength(1)
  expect(f.grants.db.prepare('SELECT count(*) AS n FROM material_copy_checkpoints').get().n).toBe(0)
  for (const file of result) {
    expect(readFileSync(join(f.workspace, file.path)).equals(readFileSync(join(f.source, file.version.path)))).toBe(true)
    expect(statSync(join(f.workspace, file.path)).mode & 0o200).toBeTruthy()
  }
  expect(await f.copy()).toEqual(result)
  writeFileSync(join(f.workspace, result[0]!.path), 'my local change')
  await expect(f.copy()).rejects.toThrow()
  expect(readFileSync(join(f.workspace, result[0]!.path), 'utf8')).toBe('my local change')
  expect(io.modes.every(mode => mode & constants.COPYFILE_FICLONE_FORCE)).toBe(true)
})

it('reauthorizes the exact interrupted .part manifest after 591 seconds with a new bounded deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
  try {
    const f = fixture(), deadlines: number[] = [], progress: Progress[] = [], register = vi.fn()
    const materialGrants: MaterialGrantAccess = {
      listFinalizedArtifacts: input => f.grants.listFinalizedArtifacts(input),
      authorizeMaterialGrant: input => f.grants.authorizeMaterialGrant(input),
      resumeCopy(input) {
        deadlines.push(input.deadline!)
        return f.grants.resumeCopy({ ...input, onProgress(status: Progress) {
          if (deadlines.length === 1 && status.offset < status.size) throw new Error('interrupted')
          progress.push(status)
        } })
      },
    }
    const handoff = (artifacts = f.artifacts) => receiveHandoff(f.store, f.files, { materialGrants } as MaterialHost,
      'test', 'consumer', 'b', artifacts, f.request.check, () => artifacts, register)
    const original = Date.now()
    await expect(handoff()).rejects.toThrow('interrupted')
    expect(f.published()).toEqual([])
    expect(f.grants.db.prepare('SELECT max(offset) AS n FROM material_copy_checkpoints').get().n).toBe(1024 * 1024)
    f.reopen()
    vi.advanceTimersByTime(591000)
    f.live.canCopy = false
    await expect(handoff()).rejects.toMatchObject({ code: 'MATERIAL_DENIED' })
    f.live.canCopy = true
    await expect(handoff(f.artifacts.slice(1))).rejects.toThrow(/manifest changed/)
    expect(deadlines).toEqual([original + 590000])
    expect(register).not.toHaveBeenCalled()
    progress.length = 0
    const files = await handoff()
    expect(deadlines).toEqual([original + 590000, Date.now() + 590000])
    expect(progress[0]).toMatchObject({ resumedAt: 1024 * 1024, offset: 2 * 1024 * 1024 })
    expect(f.published()).toHaveLength(1)
    expect(register).toHaveBeenCalledTimes(1)
    register.mock.calls[0]![0]()
    for (const file of files)
      expect(readFileSync(join(f.workspace, file.path)).equals(readFileSync(join(f.source, file.version.path)))).toBe(true)
    expect(f.grants.db.prepare('SELECT count(*) AS n FROM material_copy_checkpoints').get().n).toBe(0)
  } finally { vi.useRealTimers() }
})

it.each(['stall', 'deadline'])('keeps durable progress private at the current attempt’s %s limit', async limit => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
  try {
    const f = fixture(), log: Progress[] = []
    await expect(f.grants.resumeCopy({ ...f.request, deadline: Date.now() + (limit === 'stall' ? 590000 : 1000),
      onProgress(status: Progress) {
        if (status.offset < status.size) vi.advanceTimersByTime(limit === 'stall' ? 30001 : 1000)
      } })).rejects.toThrow(limit === 'stall' ? /没有进展/ : /超时/)
    expect(f.published()).toEqual([])
    f.reopen()
    await f.copy(p => { log.push(p) })
    expect(log[0]).toMatchObject({ resumedAt: 1024 * 1024, offset: 2 * 1024 * 1024 })
    expect(f.published()).toHaveLength(1)
  } finally { vi.useRealTimers() }
})

it('releases the batch lock when a progress listener never replies within the attempt', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
  try {
    const f = fixture(), observer = Promise.withResolvers<void>()
    const attempt = f.grants.resumeCopy({ ...f.request, deadline: Date.now() + 1000,
      onProgress() { observer.resolve(); return new Promise(() => {}) } })
    const stopped = expect(attempt).rejects.toThrow(/超时/)
    await observer.promise
    await vi.advanceTimersByTimeAsync(1000)
    await stopped
    expect(f.published()).toEqual([])
    expect(await f.copy()).toHaveLength(3)
  } finally { vi.useRealTimers() }
})

it('does not mask a failed or deferred authorization in the handoff adapter', async () => {
  const f = fixture(), register = vi.fn()
  for (const check of [() => false, async () => true, async () => { throw new Error('not authorized') }]) {
    await expect(receiveHandoff(f.store, f.files, { materialGrants: f.grants } as MaterialHost, 'test', 'consumer', 'b',
      f.artifacts, check, () => f.artifacts, register)).rejects.toThrow(/授权/)
  }
  expect(f.published()).toEqual([])
  expect(register).not.toHaveBeenCalled()
})

it('tries the real filesystem clone and checks the writable handoff again at native admission', async () => {
  io.failure = ''
  const f = fixture()
  const host = { materialGrants: f.grants } as MaterialHost
  let admit!: () => void
  const delivered = await receiveHandoff(f.store, f.files, host, 'test', 'consumer', 'b', f.artifacts,
    f.request.check, () => f.artifacts, verify => { admit = verify })
  expect(delivered.length).toBe(3)
  expect(io.modes.length).toBeGreaterThan(0)
  admit()
  writeFileSync(join(f.workspace, delivered[0]!.path), 'replacement')
  expect(admit).toThrow()
  expect(readFileSync(f.grants.authorizeMaterialGrant({ ...f.request, artifact: f.artifacts[0] }).readOnlyPath, 'utf8')).toBe('data.bin')
})

it.each(['extra', 'digest', 'revoke', 'authority', 'redirect', 'link'])('rejects %s during the second file without publishing the first', async fault => {
  const f = fixture()
  const interrupt = (p: Progress) => {
    if (p.offset >= p.size) return
    const tree = join(f.stagingRoot, p.batch + '.part')
    const group = readdirSync(tree)[0]!
    const first = join(tree, group, 'docs/index.html')
    if (fault === 'extra') writeFileSync(join(tree, 'unknown'), 'unlisted')
    if (fault === 'digest') writeFileSync(first, 'same_len')
    if (fault === 'revoke') f.grants.revokeMaterialGrant(f.ids[0])
    if (fault === 'authority') f.live.authorityRevision++
    if (fault === 'redirect') { rmSync(first); symlinkSync(join(f.source, 'docs/index.html'), first) }
    if (fault === 'link') { rmSync(first); linkSync(join(f.source, 'docs/index.html'), first) }
  }
  await expect(f.copy(interrupt)).rejects.toThrow()
  expect(f.published()).toEqual([])
})

it('rejects a manipulated checkpoint prefix, replaced destination folder and read-only grant', async () => {
  const f = fixture()
  await expect(f.copy(p => { if (p.offset < p.size) throw new Error('halt') })).rejects.toThrow('halt')
  const part = readdirSync(f.stagingRoot).find(name => statSync(join(f.stagingRoot, name)).isFile())!
  writeFileSync(join(f.stagingRoot, part), Buffer.alloc(1024 * 1024, 66))
  await expect(f.copy()).rejects.toThrow()
  expect(f.published()).toEqual([])
  const other = fixture()
  symlinkSync(other.source, join(other.workspace, '.handoff'), 'junction')
  await expect(other.copy()).rejects.toThrow()
  expect(readdirSync(other.source).sort()).toEqual(['docs', 'empty.txt'])
  other.grants.revokeMaterialGrant(other.ids[0])
  other.grants.issueMaterialGrant({ ...other.request, artifact: other.artifacts[0], expiresAt: Date.now() + 60000 })
  await expect(other.copy()).rejects.toMatchObject({ code: 'MATERIAL_DENIED' })
})

it('rejects a failed or cancelled approval immediately and detects a lost destination on repeat', async () => {
  const f = fixture()
  await expect(f.grants.resumeCopy({ ...f.request, check: () => false })).rejects.toThrow()
  const controller = new AbortController()
  await expect(f.grants.resumeCopy({ ...f.request, check: () => controller.abort(), signal: controller.signal })).rejects.toThrow()
  expect(f.published()).toEqual([])
  const files = await f.copy()
  let checks = 0
  await expect(f.grants.resumeCopy({ ...f.request, check() {
    if (++checks === 3) writeFileSync(join(f.workspace, files[0]!.path), 'tampered')
  } })).rejects.toThrow()
  expect(checks).toBe(3)
})

it('resumes a completed read-only clone when its owner stopped before changing permissions', async () => {
  const f = fixture()
  const file = f.artifacts[0]!
  await expect(f.copy(p => { if (p.offset === file.version.size) throw new Error('interrupted') })).rejects.toThrow('interrupted')
  const path = join(f.stagingRoot, readdirSync(f.stagingRoot).find(name => statSync(join(f.stagingRoot, name)).isFile())!)
  f.grants.db.exec('DELETE FROM material_copy_checkpoints')
  chmodSync(path, 0o400)
  f.reopen()
  const progress: Progress[] = []
  const [first] = await f.copy(p => { progress.push(p) })
  expect(progress[0]).toMatchObject({ method: 'clone', resumedAt: file.version.size })
  expect(statSync(join(f.workspace, first!.path)).mode & 0o200).toBeTruthy()
})

it('reads a granted immutable path through the native Worker, fencing revocation before launch and before delivery', async () => {
  const { executeWorkerTool } = await import(new URL('../jarvis/process-runtime/worker-execution.mjs', import.meta.url).href)
  const { OperationPermits } = await import(new URL('../jarvis/process-runtime/operation-permits.mjs', import.meta.url).href)
  const { LaunchLock } = await import(new URL('../jarvis/process-runtime/operation-changes.mjs', import.meta.url).href)
  const f = fixture()
  const launchLock = new LaunchLock(f.workspace)
  cleanup.push(() => launchLock.close())
  const ticket = { instanceId: 'test', ticketId: 'consumer' }
  const item = { phase: 'running', operationProtocol: 2, pullProtocol: 1, generation: 1, stopEpoch: 0, peer: {},
    config: { stateDir: f.workspace, instanceId: 'test', workerTools: ['read'], allowedParents: [], delegationTargets: [] } }
  const permits = new OperationPermits({ instances: new Map([['test', item]]), topologyTransitions: new Set(),
    capabilityTransitions: new Set(), capabilityHolds: new Map(), launchLock })
  const grant = () => f.grants.authorizeMaterialGrant({ receiver: 'test', ticketId: 'consumer', assignmentId: 'b',
    artifact: f.artifacts.find(a => a.version.path === 'docs/index.html') })
  const path = grant().readOnlyPath
  const read = vi.fn(({ file_path }: { file_path: string }) => readFileSync(file_path, 'utf8'))
  const authorize = vi.fn(async (file: string) => file === grant().readOnlyPath)
  const call = (extra = {}) => executeWorkerTool({ ...ticket, assignmentId: 'b', sessionId: 'worker-consumer', execution: {},
    workspace: f.workspace, definition: { execute: read }, name: 'read', args: { file_path: path }, check() {},
    materialRoot: f.stagingRoot, operationGate: permits.gate(item, 1), authorizeOperation: async (id: string) => ({ id }),
    authorizeMaterial: authorize, ...extra })
  expect(await call()).toBe('data.bin')
  expect(authorize).toHaveBeenCalledTimes(2)
  expect(read).toHaveBeenCalledTimes(1)
  expect(f.published()).toEqual([])
  await expect(call({ authorizeOperation: undefined })).rejects.toThrow()
  await expect(call({ name: 'write' })).rejects.toThrow()
  await expect(call({ args: { file_path: grant().immutablePath }, authorizeMaterial: () => false })).rejects.toThrow()
  await expect(call({ authorizeMaterial: async () => { launchLock.bumpRevision('repoGrantRevision', ticket) } })).rejects.toThrow()
  expect(read).toHaveBeenCalledTimes(1)
  read.mockImplementationOnce(() => { f.live.canRead = false; return 'revoked' })
  await expect(call()).rejects.toThrow()
  expect(read).toHaveBeenCalledTimes(2)
})
