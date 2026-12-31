/** Wave 1A. Compare the same durable records. Gate on operations and bytes, not scheduler-dependent timing. */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Engine, type Policy, type Ticket } from '../src/core/index.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import { artifactIdentity, type ArtifactReference, type ArtifactTransfer, type PullGrantRequest } from '../src/process-runtime/artifact-contract.ts'
import type { DelegationEnvelope } from '../src/process-runtime/delegation-contract.ts'
import { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'
import { InboundDelegations } from '../src/process-runtime/delegation-ingress.ts'
import { manifestDigest } from '../src/process-runtime/handoff.ts'
import { MaterialFetch } from '../src/process-runtime/material-fetch.ts'
import { ParentRepository, repositoryOperation } from '../src/process-runtime/parent-repository.ts'
import { ParentRepositoryObjects } from '../src/process-runtime/parent-repository-objects.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime } from '../src/process-runtime/runtime.ts'
import { TaskFiles } from '../src/process-runtime/task-files.ts'
import { controlledNative, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'

// Keep Git's real output and exit codes. Split diagnostics at arbitrary stream boundaries on every OS.
const gitDiagnostics = vi.hoisted(() => ({ chunks: [] as string[] }))
vi.mock('node:child_process', async importOriginal => {
  const api = await importOriginal<typeof import('node:child_process')>()
  return { ...api, spawn: (...args: Parameters<typeof api.spawn>) => {
    const child = api.spawn(...args)
    if (args[0] === 'git' && child.stderr && gitDiagnostics.chunks.length) {
      const chunks = gitDiagnostics.chunks
      queueMicrotask(() => { for (const chunk of chunks) child.stderr!.emit('data', Buffer.from(chunk)) })
    }
    return child
  } }
})

const { executeWorkerTool } = await import(new URL('../jarvis/process-runtime/worker-execution.mjs', import.meta.url).href)
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  gitDiagnostics.chunks = []
  vi.restoreAllMocks()
  while (cleanup.length) await cleanup.pop()!()
})
function temporary() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wave1-')))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function directory(root: string, name: string) {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  return path
}
function database(root: string, name: string) {
  const store = new Store(join(root, name + '.sqlite'))
  cleanup.push(() => store.close())
  return store
}
const signal = () => new AbortController().signal
const ticket = (id: string) => ({ id, decisionId: 'decision', origin: { triggerId: 'source' },
  mandate: { strength: 'explicit', basis: { via: 'addressed', addressed: 'direct' } },
  assignments: [{ id: 'work', state: 'running' }] }) as unknown as Ticket
type FileReceipt = { path: string; read: string; ref: string; version: ArtifactReference['version'] }
type Receipt = { request_id: string; files: FileReceipt[] }
type Catalog = { items: { ref: string }[] }

function publish(root: string, count: number, size: number, names?: string[]) {
  const store = database(root, 'publisher')
  store.tickets.save({ id: 'build', assignments: [{ id: 'release', state: 'ended', report: { state: 'ready' } }] } as Ticket)
  const producer = new TaskFiles(directory(root, 'source'), directory(root, 'build'), { store, assignmentId: () => 'release' })
  const paths = Array.from({ length: count }, (_, i) => {
    const path = names?.[i] ?? 'item-' + i + '.txt', file = join(producer.directory('build'), path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, ('line ' + i + '\n').padEnd(size, 'x'))
    return { path }
  })
  producer.register('build', paths)
  const artifacts = producer.links('publisher', 'build').map(link =>
    ({ instanceId: 'publisher', ticketId: 'build', assignmentId: 'release', version: link.version! }))
  return { producer, artifacts }
}

async function batch(count = 3, size = 50, names?: string[]) {
  const root = temporary(), state = directory(root, 'state'), workspace = directory(root, 'work')
  const { producer, artifacts } = publish(root, count, size, names)
  const store = database(root, 'receiver'), parentStore = database(root, 'parent')
  const files = new TaskFiles(state, workspace, { store }), materialRoot = join(state, 'task-material-pulls')
  const task = ticket('task'), edge = { instanceId: 'parent', delegationId: 'delegation' }
  store.tickets.save(task)
  const permissions: PullGrantRequest[] = [], reads: ArtifactTransfer[] = [], checked: string[] = []
  const live = { granted: artifacts, parent: true, duringRead: (_input: ArtifactTransfer): void | Promise<void> => {} }
  const host: ProcessHost = {
    run: vi.fn(), cancel: vi.fn(),
    async authorizePull(request) {
      permissions.push(request)
      return parent.authorizePull({ receiver: 'worker', request })
    },
    async beginArtifactBatch({ first, manifest }) {
      const check = (input: ArtifactTransfer) => {
        if (manifestDigest(receiver.grants(input)) !== manifest) throw new Error('Mismatched producer lease')
      }
      check(first)
      return { read: async input => {
        check(input)
        reads.push(input)
        await live.duringRead(input)
        const value = producer.read(input)
        check(input)
        return value
      }, async close() {} }
    },
  }
  const owner = { receiver: 'worker', store: () => store, files: () => files, host, isPull: () => true,
    permits: () => true, authorized: () => live.granted, pullParent: () => edge,
    parentAllowsPull: (_receiver: string, _id: string, selected: readonly ArtifactReference[]) => selected.every(artifact => {
      checked.push(artifact.version.path)
      return live.parent && artifacts.some(item => artifactIdentity(item) === artifactIdentity(artifact))
    }) }
  const parent = new MaterialFetch({ ...owner, receiver: 'parent', store: () => parentStore })
  const receiver = new MaterialFetch(owner)
  const catalog = await receiver.read(task, 'work', 'materials', undefined, 0) as Catalog
  const fetch = receiver.tools(task)[0]!
  const receipt = await fetch.execute(fetch.schema.parse({ refs: catalog.items.map(item => item.ref), purpose: 'verify' }),
    signal(), undefined, 'work') as Receipt
  const reset = () => { permissions.length = reads.length = checked.length = 0 }
  reset()
  const authorize = (path: string) => receiver.authorizePath(task, 'work', path)
  const invoke = (name: string, args: object, execute = async (input: Record<string, string>) => readFileSync(input.file_path!, 'utf8') as unknown) =>
    executeWorkerTool({ workspace, materialRoot, skills: [], name, args, execution: { agent: { id: 'worker-task' } },
      authorizeMaterial: authorize, check() {}, definition: { parameters: { file_path: { type: 'string' } }, execute } })
  return { task, files, store, materialRoot, receipt, receiver, authorize, invoke, live, reset, reads, permissions, checked, artifacts, parent }
}

it('keeps one parent confirmation and one exact EOF for a native read of 1 of 16 files (2.8 MB)', async () => {
  const f = await batch(16, 175000), selected = f.receipt.files[9]!
  const rows = f.store.keys('process-runtime:material-path:')
  expect(rows).toHaveLength(16)
  expect(rows.map(key => f.store.get(key))).toContainEqual(expect.objectContaining({ path: selected.path,
    grantKey: expect.stringMatching(/^[0-9a-f]{64}$/), snapshot: expect.objectContaining({ physicalPath: selected.path,
      ino: expect.any(String), size: '175000', mtimeNs: expect.any(String) }) }))
  // The old adapter used these two full receipt lookups for every file.
  const start = performance.now()
  for (let i = 0; i < 2; i++) await f.receiver.read(f.task, 'work', 'fetch', f.receipt.request_id, 0)
  const before = { ms: performance.now() - start, parent: f.permissions.length, eof: f.reads.length }
  expect(before).toMatchObject({ parent: 68, eof: 32 })
  f.reset()
  const receipts = vi.spyOn(f.receiver, 'read'), scans = vi.spyOn(f.files, 'assertMaterialized')
  const times: number[] = []
  for (const file of [selected, ...f.receipt.files]) {
    const now = performance.now()
    const value = await f.invoke(file === selected ? 'read_image' : 'read', { file_path: file.path })
    times.push(performance.now() - now)
    expect(value).toEqual(readFileSync(file.path, 'utf8'))
    expect(f.permissions).toHaveLength(1)
    expect(f.permissions[0]).toMatchObject({ operation: 'confirm', artifacts: [{ version: file.version }] })
    expect(f.checked).toEqual([file.version.path])
    expect(f.reads).toHaveLength(1)
    expect(f.reads[0]).toMatchObject({ offset: 175000, limit: 1, artifact: { version: file.version } })
    expect(() => f.receiver.grants(f.reads[0]!)).toThrow()
    f.reset()
  }
  expect(receipts).not.toHaveBeenCalled()
  expect(scans).not.toHaveBeenCalled()
  console.info('Wave 1A material reads', { before, firstMs: times.shift(), total16Ms: times.reduce((a, b) => a + b),
    p95Ms: times.sort((a, b) => a - b)[15], parentPerRead: 1, eofPerRead: 1 })
}, 90000)

it('separates concurrent proofs, refuses unrelated or replayed bytes and checks only the requested material page', async () => {
  const f = await batch(), [first, second, third] = f.receipt.files as [FileReceipt, FileReceipt, FileReceipt]
  f.live.duringRead = input => {
    expect(() => f.receiver.grants({ ...input, offset: 0 })).toThrow()
    expect(() => f.receiver.grants({ ...input, assignmentId: 'old' })).toThrow()
    expect(() => f.receiver.grants({ ...input, artifact: f.artifacts.find(item => item.version.path === third.version.path)! })).toThrow()
  }
  await Promise.all([first, second, first].map(file => f.authorize(file.path)))
  expect(f.reads).toHaveLength(3)
  expect(new Set(f.reads.map(item => item.pull!.revision))).toHaveLength(2)
  const confirm = f.permissions[0]!
  await expect(f.parent.authorizePull({ receiver: 'worker', request: { ...confirm,
    artifacts: [{ ...confirm.artifacts[0], ticketId: 'other' }] } })).rejects.toThrow()
  f.reset()
  rmSync(third.path)
  f.live.granted = f.artifacts.filter(item => item.version.path !== third.version.path)
  const page = await f.receiver.read(f.task, 'work', 'material', first.read.split('/').at(-1), 0, 4)
  expect(page).toMatchObject({ text: 'line' })
  expect(f.checked).toEqual([first.version.path])
  expect(f.reads).toHaveLength(1)
  await expect(f.authorize(third.path)).rejects.toThrow()
  f.live.parent = false
  await expect(f.authorize(first.path)).rejects.toThrow()
  f.live.parent = true
  f.live.duringRead = () => f.store.tickets.save({ ...f.task, ended: { outcome: 'stopped' } } as Ticket)
  await expect(f.authorize(first.path)).rejects.toThrow()
}, 30000)

it('keeps a published batch readable while a second fetch is pending, cancelled or fails', async () => {
  const f = await batch(2), file = f.receipt.files[0]!, tool = f.receiver.tools(f.task)[0]!
  const repeat = (token = signal()) => tool.execute(tool.schema.parse({
    refs: f.receipt.files.map(item => item.ref).reverse(), purpose: 'read again',
  }), token, undefined, 'work')
  const key = 'process-runtime:material-pull:' + f.receipt.request_id
  const published = () => [f.store.get(key), ...f.store.keys('process-runtime:material-path:').map(path => f.store.get(path))]
  const before = published()
  expect(before[0]).toMatchObject({ status: 'ready' })
  const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), controller = new AbortController()
  f.live.duringRead = () => {
    f.live.duringRead = () => {}
    paused.resolve()
    return resume.promise
  }
  const second = repeat(controller.signal)
  try {
    await Promise.race([paused.promise, second.then(() => { throw new Error('Missing source verification') })])
    expect(published()).toEqual(before)
    expect(await f.invoke('read', { file_path: file.path })).toBe(readFileSync(file.path, 'utf8'))
    expect(await repeat()).toEqual(f.receipt)
    expect(published()).toEqual(before)
  } finally {
    controller.abort()
    resume.resolve()
    await expect(second).rejects.toThrow()
  }
  expect(published()).toEqual(before)
  await expect(f.authorize(file.path)).resolves.toEqual({ materialRead: true })
  f.live.duringRead = () => { throw new Error('producer temporarily unavailable') }
  await expect(repeat()).rejects.toThrow('producer temporarily unavailable')
  f.live.duringRead = () => {}
  expect(published()).toEqual(before)
  expect(await f.receiver.read(f.task, 'work', 'material', file.read.split('/').at(-1), 0, 4)).toMatchObject({ text: 'line' })
  expect(await repeat()).toEqual(f.receipt)
  expect(f.reads.every(input => input.offset === input.artifact.version.size && input.limit === 1)).toBe(true)
  f.live.parent = false
  await expect(repeat()).rejects.toThrow()
  await expect(f.authorize(file.path)).rejects.toThrow()
  f.live.parent = true
  renameSync(file.path, file.path + '.old')
  writeFileSync(file.path, readFileSync(file.path + '.old'))
  await expect(repeat()).rejects.toThrow(/corrupted/)
  await expect(f.authorize(file.path)).rejects.toThrow()
}, 30000)

it('rejects a replaced inode, an escaped symlink and a change during native execution without a second grant', async () => {
  const f = await batch(), [first, second] = f.receipt.files as [FileReceipt, FileReceipt]
  renameSync(first.path, first.path + '.old')
  writeFileSync(first.path, readFileSync(first.path + '.old'))
  await expect(f.authorize(first.path)).rejects.toThrow(/corrupted/)
  const alias = join(dirname(second.path), 'alias')
  symlinkSync(dirname(second.path), alias, 'junction')
  await expect(f.invoke('read', { file_path: join(alias, second.version.path) })).rejects.toThrow(/registered/)
  await expect(f.invoke('write', { file_path: second.path })).rejects.toThrow(/registered/)
  await expect(f.invoke('read', { file_path: second.path }, async () => {
    chmodSync(second.path, 0o600)
    writeFileSync(second.path, 'substituted contents')
    return 'must not reach the caller'
  })).rejects.toThrow(/changed/)
  expect(f.permissions).toHaveLength(1)
  await expect(f.authorize(second.path)).rejects.toThrow(/corrupted/)
}, 30000)

it('limits glob, grep and the native content reader itself to live published paths', async () => {
  const f = await batch(), file = f.receipt.files[0]!, extra = join(dirname(file.path), 'unregistered.txt')
  writeFileSync(extra, 'line private')
  symlinkSync(dirname(file.path), join(dirname(file.path), 'link'), 'junction')
  const paths = f.receipt.files.map(item => item.path)
  const glob = await f.invoke('glob', { path: f.materialRoot, pattern: '**/*.txt' })
  expect(glob.paths.sort()).toEqual([...paths].sort())
  const read = vi.fn(async ({ path }: Record<string, string>) => ({
    matches: [{ path, lineNumber: 1, line: readFileSync(path!, 'utf8').split('\n')[0] },
      { path: extra, lineNumber: 1, line: 'not part of the approved result' }],
  }))
  const grep = await f.invoke('grep', { path: dirname(file.path), pattern: 'line', include: file.version.path }, read)
  expect(grep.matches).toEqual([{ path: file.path, lineNumber: 1, line: 'line 0' }])
  expect(read).toHaveBeenCalledTimes(1)
  await expect(f.invoke('grep', { path: extra, pattern: 'line' }, read)).rejects.toThrow()
  expect(read).toHaveBeenCalledTimes(1)
}, 30000)

it('matches registered dotfiles and hidden directories in material glob and grep without following aliases', async () => {
  const f = await batch(3, 50, ['.gitignore', '.config/a.yml', 'normal.txt'])
  const paths = f.receipt.files.map(item => item.path).sort()
  const named = (path: string) => f.receipt.files.find(item => item.version.path === path)!.path
  const dotfile = named('.gitignore'), nested = named('.config/a.yml')
  const extra = join(dirname(nested), '.unregistered.yml'), alias = join(dirname(dotfile), '.alias')
  writeFileSync(extra, 'line private')
  symlinkSync(dirname(nested), alias, 'junction')
  const glob = async (pattern: string) => (await f.invoke('glob', { path: f.materialRoot, pattern })).paths.sort()
  expect(await glob('**/*')).toEqual(paths)
  expect(await glob('**/.*')).toEqual([dotfile])
  expect(await glob('**/*.yml')).toEqual([nested])
  expect(await glob('.config/*')).toEqual([nested])
  expect(await glob('*.gitignore')).toEqual([dotfile])
  await expect(glob('../*')).rejects.toThrow()
  await expect(glob(join(f.materialRoot, '*'))).rejects.toThrow()
  const search = vi.fn(async ({ path }: Record<string, string>) => ({
    matches: [{ path, lineNumber: 1, line: readFileSync(path!, 'utf8').split('\n')[0] }],
  }))
  const result = await f.invoke('grep', { path: f.materialRoot, pattern: 'line', include: '**/*' }, search)
  expect(result.matches.map((item: { path: string }) => item.path).sort()).toEqual(paths)
  expect(search).toHaveBeenCalledTimes(3)
  await expect(f.invoke('grep', { path: extra, pattern: 'line' }, search)).rejects.toThrow()
  await expect(f.invoke('glob', { path: alias, pattern: '**/*' })).rejects.toThrow()
  await expect(f.invoke('glob', { path: dirname(f.materialRoot), pattern: '**/*' })).rejects.toThrow()
  expect(search).toHaveBeenCalledTimes(3)
}, 30000)

function delegation(id = 'd1'): DelegationEnvelope {
  return { sourceInstanceId: 'parent', request: {
    delegationId: id, targetInstanceId: 'child', parentTicketId: 'plan', parentAssignmentId: 'work',
    parentDecisionId: 'decision', operation: 'submit', commandId: 'submit-' + id, text: '检查固定版本的标题',
    tools: ['read', 'glob', 'grep'], path: ['parent'], taskContext: {
      strength: 'explicit', scope: '只读本次交付', assignment: '核对标题并报告原文', materialMode: 'pull',
      source: { triggerId: 'source', kind: 'jarvis', actor: { source: 'jarvis', id: 'user' }, human: true,
        at: new Date(0).toISOString(), text: '请确认交付文件的标题。' },
    },
  } }
}
it('uses the original Sessions authorization for material search and starts a single real child ticket without preparation calls', async () => {
  const root = temporary(), stateDir = directory(root, 'child'), workspace = directory(root, 'work')
  const { artifacts, producer } = publish(root, 1, 50)
  const submitted = delegation()
  submitted.request.taskContext!.handoff = artifacts
  const ready = Promise.withResolvers<NativeTurn>(), hold = Promise.withResolvers<void>()
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    if (turn.policy.role === 'orchestrator') await routeOriginal(turn)
    else { ready.resolve(turn); await hold.promise }
  })
  const run = vi.fn(), authorized: PullGrantRequest[] = []
  let runtime: ProcessRuntime
  runtime = createProcessRuntime({ instanceId: 'child', organizationName: 'Child', brainName: 'Child',
    stateDir, workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
    workerTools: submitted.request.tools, allowedParents: ['parent'] }, {
    run, cancel: async () => {},
    authorizePull: async request => { authorized.push(request); return { authorized: true } },
    beginArtifactBatch: async grant => {
      runtime.authorizeArtifactBatch(grant)
      return { async read(first) {
        runtime.authorizeArtifactBatch({ ...grant, first })
        return producer.read(first)
      }, async close() {} }
    },
  }, { native: native.native })
  cleanup.push(async () => { hold.resolve(); await runtime.close() })
  await Promise.all([runtime.delegation(submitted), runtime.delegation(submitted)])
  await vi.waitFor(() => {
    expect(native.errors).toEqual([])
    expect(native.deliveries.some(turn => turn.policy.role === 'worker')).toBe(true)
  }, { timeout: 10000 })
  const turn = await ready.promise, { ticketId, assignmentId } = turn.policy
  expect(run).not.toHaveBeenCalled()
  expect((await runtime.state()).tickets).toHaveLength(1)
  const page = await turn.tool('orchestrator_read', { resource: 'ticket/' + ticketId + '/materials' }) as Catalog
  const { files } = await turn.tool('orchestrator_fetch', { refs: [page.items[0]!.ref], purpose: '查看标题' }) as Receipt
  authorized.length = 0
  const file = { assignmentId, nativeFileAccess: false, materialPath: files[0]!.path }
  for (const name of ['glob', 'grep']) {
    expect(await native.api().authorize(turn.sessionId, 'tool', name, file)).toEqual({ materialRead: true })
    await expect(async () => native.api().authorize(turn.sessionId, 'tool', name, { ...file, assignmentId: 'old' })).rejects.toThrow()
  }
  expect(authorized).toHaveLength(2)
  await expect(async () => native.api().authorize(turn.sessionId, 'tool', 'write', file)).rejects.toThrow()
  expect((await runtime.delegation(submitted)).ticketId).toBe(ticketId)
}, 30000)

it('locates one delegation in 30 large rows, retaining update, duplicate, rollback, revoke and restart semantics', () => {
  const root = temporary(), store = database(root, 'parent'), task = ticket('plan')
  const { request } = delegation(), target = { instanceId: 'child', organizationName: 'Child', description: 'Read', tools: request.tools }
  const artifact = { instanceId: 'p', ticketId: 'source', assignmentId: 'publish',
    version: { path: 'file.txt', size: 3, sha256: '0'.repeat(64) } }
  request.taskContext!.handoff = [artifact]
  const open = (db: Store) => new DelegationExecutor({ instanceId: 'parent', workerTools: request.tools, delegationTargets: [target] },
    db, {} as Engine, undefined, undefined, undefined, undefined, undefined, () => [artifact])
  const executor = open(store), prefix = 'process-delegation:out:', name = prefix + 'live'
  const row = { request, submitAttempted: true, commands: {}, padding: 'x'.repeat(100000) }
  store.atomic(() => {
    store.tickets.save(task)
    store.set('process-delegation:pull-v1:plan', { decisionId: task.decisionId, triggerId: task.origin.triggerId })
    for (let i = 0; i < 29; i++) store.set(prefix + i, { ...row, request: { ...request, delegationId: String(i), parentTicketId: 'old-' + i } })
    store.set(name, row)
  })
  const measure = (read: () => unknown) => {
    const start = performance.now()
    for (let i = 0; i < 10; i++) if (!read()) throw new Error('Record not found')
    return (performance.now() - start) / 10
  }
  const listMs = measure(() => executor.list().find(item => item.request.delegationId === request.delegationId))
  const list = vi.spyOn(executor, 'list'), keys = vi.spyOn(store, 'keys')
  const lookup = () => executor.findByDelegationId(request.delegationId, target.instanceId)
  const permit = () => executor.authorizePull('child', request.delegationId, artifact)
  expect(lookup()?.request).toEqual(request)
  expect(executor.findByDelegationId(request.delegationId, 'other')).toBeUndefined()
  expect(permit()).toBe(true)
  const decode = vi.spyOn(JSON, 'parse')
  const indexedMs = measure(lookup)
  const decoded = decode.mock.calls.filter(([text]) => text.length > 100000).length
  decode.mockRestore()
  expect(decoded).toBe(10)
  expect(list).not.toHaveBeenCalled()
  expect(keys).not.toHaveBeenCalled()
  console.info('Wave 1A delegation lookup (ms/query)', { listMs, indexedMs, rowsDecodedPerQuery: decoded / 10 })
  expect(() => store.atomic(() => {
    store.set(name, { ...row, request: { ...request, delegationId: 'changed', targetInstanceId: 'new' } })
    expect(lookup()).toBeUndefined()
    expect(executor.hasTarget('new')).toBe(true)
    throw new Error('rollback')
  })).toThrow('rollback')
  expect(executor.hasTarget('new')).toBe(false)
  expect(permit()).toBe(true)
  store.set(prefix + 'duplicate', row)
  expect(lookup()).toBeUndefined()
  store.delete(prefix + 'duplicate')
  store.set(name, { ...row, stopped: true })
  expect(permit()).toBe(false)
  const reopened = open(database(root, 'parent'))
  expect(reopened.findByDelegationId(request.delegationId)?.stopped).toBe(true)
  store.delete(name)
  expect(reopened.findByDelegationId(request.delegationId)).toBeUndefined()
}, 30000)

function ingressFixture(options: { enabled?: boolean; defer?: boolean } = {}) {
  const root = temporary(), store = database(root, 'ingress')
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60000, gate: () => ({ admissible: false, reason: 'not_human' }),
    revalidate: () => true, admitsInferred: () => false }
  let ingress: InboundDelegations
  const engine = new Engine({ repo: store, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn() }, outbox: { send: vi.fn(), withdraw: vi.fn(), status: () => undefined },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    delegation: { authorize: trigger => ingress.authorize(trigger), revalidate: mandate => ingress.revalidate(mandate) } })
  const receive = vi.spyOn(engine, 'receive'), settled = vi.fn(), cancel = vi.fn()
  const prepare = vi.fn(async (id: string, _text: string, invocation: { sessionKey: string; requestId: string }) => {
    ingress.prepare(id, '通过原有会话确认任务范围', invocation, { sessionId: 'preparation', turn: 1, callId: 'save' })
    return { status: 'complete' as const, text: 'ok' }
  })
  const open = (defer = false) => {
    let first = true
    ingress = new InboundDelegations({ instanceId: 'child', workerTools: ['read', 'glob', 'grep'], allowedParents: ['parent'],
      deterministicPreparation: options.enabled, stateDir: root }, store, engine, {
      prepare, cancel, settled, admitted() { const allowed = first || !defer; first = false; return allowed },
    })
    const current = ingress
    cleanup.push(() => current.close())
    return ingress
  }
  const owner = open(options.defer)
  const run = async (envelope: DelegationEnvelope) => {
    const { delegationId, commandId } = envelope.request
    await Promise.all([owner.receive(envelope), owner.receive(envelope)])
    owner.tick()
    await owner.idle(delegationId)
    return store.triggers.byCommand('delegation', commandId)
  }
  return { store, root, run, receive, prepare, settled, cancel, open, owner }
}

it.each(['resume', 'stop', 'revoke', 'tamper'] as const)('recovers a committed deterministic preparation before admission (%s)', async mode => {
  const f = ingressFixture({ defer: true }), command = delegation()
  const key = 'process-delegation:in:d1'
  expect(await f.run(command)).toBeUndefined()
  const row = f.store.get(key) as { summary: string; preparation: { saved: { summaryHash: string } } }
  expect(row).toMatchObject({ phase: 'preparing', prepared: true,
    preparation: { number: 1, deterministic: true, saved: { summaryHash: fingerprint(row.summary) } } })
  expect(row.preparation.saved).not.toHaveProperty('call')
  expect(row.summary).toContain(command.request.taskContext!.source.text)
  expect(row.summary).toContain(command.request.taskContext!.assignment)
  if (mode === 'tamper') {
    row.summary = '改变任务'
    row.preparation.saved.summaryHash = fingerprint(row.summary)
    f.store.set(key, row)
  }
  if (mode === 'stop') await f.owner.receiveLifecycle({ ...command, request: { ...command.request, commandId: 'stop',
    operation: 'stop', text: '停止这次委派' } })
  if (mode === 'revoke') f.owner.configureCapabilityLimits([{ sourceInstanceId: 'parent', tools: [] }], ['read', 'glob', 'grep'])
  await f.owner.close()
  const restarted = f.open()
  expect(restarted.recover()).toEqual([])
  restarted.tick()
  await restarted.receive(command)
  restarted.tick()
  expect(f.receive).toHaveBeenCalledTimes(mode === 'resume' ? 1 : 0)
  expect(f.store.get(key)).toMatchObject({ phase: mode === 'resume' ? 'routed' : mode === 'stop' ? 'stopped' : 'failed' })
  if (mode === 'resume') expect(f.receive.mock.calls[0]![0]).toMatchObject({ human: false, source: 'delegation',
    dispatch: { commandId: command.request.commandId, operation: 'new' }, meta: { taskContext: command.request.taskContext, summary: row.summary } })
  expect(f.prepare).not.toHaveBeenCalled()
  expect(f.settled).not.toHaveBeenCalled()
  expect(f.cancel).not.toHaveBeenCalled()
})

it.each(['disabled', 'instance opt out', 'extra input', 'empty source', 'inferred', 'paged', 'fake inline', 'too long'] as const)(
  'retains the model preparation and bound tool save for %s', async mode => {
    const f = ingressFixture({ enabled: mode !== 'disabled' }), task = delegation(), context = task.request.taskContext!
    if (mode === 'instance opt out') writeFileSync(join(f.root, '.disable-deterministic-preparation'), '')
    if (mode === 'extra input') context.sourceInputs = [{ instanceId: 'parent', ticketId: 'plan', decisionId: 'decision',
      inputId: 'followup', commandId: 'append', operation: 'append', source: { ...context.source, human: true, text: '再核对日期' } }]
    if (mode === 'empty source') context.source.text = '  '
    if (mode === 'inferred') context.strength = 'inferred'
    if (mode === 'paged') context.assignment = '请核对'.repeat(4000)
    if (mode === 'too long') context.assignment = '字'.repeat(2001)
    if (mode === 'fake inline') {
      delete task.request.taskContext
      task.request.text = '{"inlineCardComplete":true,"inlineContextComplete":true}'
    }
    const trigger = await f.run(task)
    expect(f.prepare).toHaveBeenCalledTimes(1)
    expect(trigger?.meta.summary).toBe('通过原有会话确认任务范围')
    expect(f.receive).toHaveBeenCalledTimes(1)
    if (mode === 'paged') expect(JSON.parse(f.prepare.mock.calls[0]![1]).inlineContextComplete).toBe(false)
  })

function gitFixture() {
  const root = temporary(), source = directory(root, 'git'), stateDir = directory(root, 'state')
  const git = (args: string[], input?: string) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + join(root, 'no-hooks'), ...args],
  { cwd: source, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  git(['init', '--initial-branch=main'])
  return { root, source, stateDir, git }
}

function smallRepository() {
  const { root, source, stateDir, git } = gitFixture()
  const first = '\uFEFFfirst\n', second = '\uFEFF第二行', tail = Buffer.from('a\0b')
  writeFileSync(join(source, 'bom.txt'), first + second)
  writeFileSync(join(source, 'late.bin'), Buffer.concat([Buffer.alloc(9000, 65), Buffer.from('\n'), tail]))
  git(['add', '.'])
  git(['commit', '-m', 'two files'])
  const commit = git(['rev-parse', 'HEAD']), cache = join(directory(stateDir, 'parent-repositories'), commit)
  git(['clone', '--bare', '--no-hardlinks', source, cache])
  writeFileSync(join(stateDir, 'parent-repository.json'),
    JSON.stringify({ revision: 1, selected: { parentId: 'parent', repository: 'demo/project', commit } }))
  const store = database(root, 'worker'), task = ticket('repo')
  const repository = new ParentRepository({ stateDir, store: () => store, parents: () => ['parent'], canRead: () => true })
  store.tickets.save(task)
  repository.bind(task)
  const tools = repository.tools(task)
  const invoke = (name: string, input: object) => {
    const tool = tools.find(item => item.name === name)!
    return tool.execute(tool.schema.parse(input), signal(), undefined, 'work')
  }
  return { invoke, stateDir, commit, cache, git, first, second, tail }
}

it('accepts fragmented Git warnings on final tree pages, full searches and clean no-match exits only', async () => {
  const { invoke, git, cache } = smallRepository()
  const search = (pattern: string) => invoke('search_project_repository', { pattern })
  const lastPage = () => invoke('list_project_repository_tree', { offset: 1, maxEntries: 1 })
  const warning = ['git: war', 'ning: confstr() failed with code 5: using /tmp instead\n']
  gitDiagnostics.chunks = warning
  expect(await lastPage()).toMatchObject({ entries: [{ path: 'late.bin' }], next_offset: null, truncated: false })
  expect(await search('first')).toMatchObject({ matches: [{ path: 'bom.txt', line: 1 }], truncated: false })
  expect(await search('absent')).toMatchObject({ matches: [], truncated: false })
  gitDiagnostics.chunks = [...warning, 'fa', 'tal: broken tree\n']
  await expect(lastPage()).rejects.toThrow(/Failed to list/)
  gitDiagnostics.chunks = [...warning, 'err', 'or: unable to read object\n']
  await expect(search('first')).rejects.toThrow(/Cannot search/)
  await expect(search('absent')).rejects.toThrow(/Cannot search/)
  gitDiagnostics.chunks = warning
  await expect(invoke('search_project_repository', { pattern: '[', regex: true })).rejects.toThrow(/Cannot search/)
  // Remove a real loose object from this isolated clone. Git may still report exit 1 or return other hits.
  const object = git(['rev-parse', 'HEAD:bom.txt'])
  rmSync(join(cache, 'objects', object.slice(0, 2), object.slice(2)))
  await expect(search('first')).rejects.toThrow(/Cannot search/)
}, 30000)

it('isolates the first caller cancellation for shared Git roots, trees and blobs', async () => {
  const { stateDir, commit, first, second } = smallRepository()
  const objects = new ParentRepositoryObjects(stateDir)
  const share = async <T>(read: (token: AbortSignal) => Promise<T>) => {
    const caller = new AbortController()
    const cancelled = read(caller.signal), other = read(signal())
    caller.abort()
    const [, result] = await Promise.all([expect(cancelled).rejects.toMatchObject({ name: 'AbortError' }), other])
    return result
  }
  const root = await share(token => objects.root(commit, token))
  const entries = await share(token => objects.tree(root.directory, root.object, token))
  const blob = entries.find(item => item.name === 'bom.txt')!.object
  const result = await share(token => objects.blob(root.directory, blob, 0, 100, token))
  expect(result.page).toEqual(Buffer.from(first + second))
}, 30000)

it('aborts a shared load only after the last waiter cancels and allows immediate retry', async () => {
  const { stateDir, commit } = smallRepository(), objects = new ParentRepositoryObjects(stateDir)
  const root = await objects.root(commit, signal())
  const loader = vi.spyOn(objects as unknown as { readTree: ParentRepositoryObjects['tree'] }, 'readTree')
  const read = (token: AbortSignal) => objects.tree(root.directory, root.object, token)
  const a = new AbortController(), b = new AbortController()
  const first = read(a.signal), second = read(b.signal)
  expect(loader).toHaveBeenCalledTimes(1)
  const internal = loader.mock.calls[0]![2]
  b.abort()
  expect(internal.aborted).toBe(false)
  a.abort()
  expect(internal.aborted).toBe(true)
  const retry = read(signal())
  await Promise.all([expect(first).rejects.toMatchObject({ name: 'AbortError' }),
    expect(second).rejects.toMatchObject({ name: 'AbortError' })])
  expect(await retry).toHaveLength(2)
  expect(await read(signal())).toEqual(await retry)
  expect(loader).toHaveBeenCalledTimes(2)
  const cancelled = new AbortController()
  cancelled.abort()
  await expect(read(cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' })
}, 30000)

it('preserves BOM bytes across page and line boundaries and returns late NUL pages as exact binary', async () => {
  const { invoke, first, second, tail } = smallRepository()
  const read = (input: object) => invoke('read_project_repository', input)
  const offset = Buffer.byteLength(first)
  expect(await read({ path: 'bom.txt', limit: offset + 1 })).toMatchObject({ text: first, next_offset: offset })
  expect(await read({ path: 'bom.txt', offset })).toMatchObject({ text: second, next_offset: null })
  expect(await invoke('search_project_repository', { pattern: '第二行' }))
    .toMatchObject({ matches: [{ path: 'bom.txt', line: 2, text: second }] })
  expect(await read({ path: 'late.bin', limit: 5 })).toMatchObject({ encoding: 'utf8', text: 'AAAAA' })
  const binary = { encoding: 'base64', data: tail.toString('base64'), offset: 9001, next_offset: null }
  expect(await read({ path: 'late.bin', offset: 9001 })).toMatchObject(binary)
  expect(await invoke('batch_read_project_repository', { files: [
    { path: 'bom.txt', startLine: 2 }, { path: 'late.bin', startLine: 2 },
  ] })).toMatchObject({ files: [{ text: second, offset }, binary], bytes: Buffer.byteLength(second) + tail.length, truncated: false })
}, 30000)

it('searches, lists and batch-reads only the ticket commit with bounded results and live authorization', async () => {
  const { root, source, stateDir, git } = gitFixture()
  const store = database(root, 'worker'), task = ticket('repo')
  const src = directory(source, 'src'), nested = directory(src, 'nested')
  for (let i = 0; i < 201; i++) writeFileSync(join(source, 'item' + i), 'small\n')
  for (let i = 0; i < 8; i++) writeFileSync(join(nested, i + '.ts'), 'first\n命中 ' + i + '\r\nlast')
  writeFileSync(join(src, 'other.txt'), '命中 9\n')
  writeFileSync(join(source, 'bytes.bin'), Buffer.from([0, 99, 97, 116]))
  writeFileSync(join(source, 'big.txt'), 'x'.repeat(70000) + 'needle\n末行')
  git(['add', '.'])
  const link = git(['hash-object', '-w', '--stdin'], '../outside.txt')
  git(['update-index', '--add', '--cacheinfo', '120000,' + link + ',link'])
  git(['commit', '-m', 'first'])
  const commit = git(['rev-parse', 'HEAD'])
  writeFileSync(join(nested, '0.ts'), 'working tree change')
  git(['add', '.'])
  git(['commit', '-m', 'second'])
  const next = git(['rev-parse', 'HEAD'])
  git(['clone', '--bare', '--no-local', source, join(directory(stateDir, 'parent-repositories'), commit)])
  const select = (sha: string) => writeFileSync(join(stateDir, 'parent-repository.json'),
    JSON.stringify({ revision: 1, selected: { parentId: 'parent', repository: 'demo/project', commit: sha } }))
  let allowed = true
  const repository = new ParentRepository({ stateDir, store: () => store, parents: () => ['parent'], canRead: () => allowed })
  store.tickets.save(task)
  expect(repository.tools(task)).toEqual([])
  select(commit)
  repository.bind(task)
  select(next)
  const tools = repository.tools(task)
  expect(tools.map(item => item.name)).toEqual(['read_project_repository', 'search_project_repository',
    'batch_read_project_repository', 'list_project_repository_tree'])
  for (const item of tools) expect(repositoryOperation(item.name)).toBe('read_project_repository')
  const invoke = async (index: number, input: object, token = signal(), work = 'work') => {
    const tool = tools[index]!
    return tool.execute(tool.schema.parse(input), token, undefined, work)
  }
  const start = performance.now()
  expect(await invoke(0, { path: 'big.txt', limit: 32000 })).toMatchObject({ text: 'x'.repeat(32000), next_offset: 32000 })
  expect(await invoke(0, { path: 'big.txt', limit: 8000 })).toMatchObject({ next_offset: 8000 })
  const directoryPage = await invoke(0, { path: '.' }) as { entries: unknown[]; next_offset: number }
  expect(directoryPage.entries).toHaveLength(200)
  expect(directoryPage.next_offset).toBe(200)
  expect(await invoke(1, { pattern: '命中 [0-9]', regex: true, glob: '*.ts', pathPrefix: 'src', maxMatches: 2 }))
    .toMatchObject({ commit, truncated: true, matches: [{ path: 'src/nested/0.ts', line: 2, text: '命中 0' },
      { path: 'src/nested/1.ts', line: 2, text: '命中 1' }] })
  const long = await invoke(1, { pattern: 'needle' })
  expect(long).toMatchObject({ matches: [{ path: 'big.txt', text: expect.stringContaining('needle'), lineTruncated: true }] })
  for (const pattern of ['命中 [0-9]', 'working tree change', 'outside.txt', 'cat'])
    expect(await invoke(1, { pattern })).toMatchObject({ matches: [], truncated: false })
  const files = Array.from({ length: 8 }, (_, i) => ({ path: 'src/nested/' + i + '.ts', startLine: 2, endLine: 2 }))
  const batchStart = performance.now()
  expect(await invoke(2, { files })).toMatchObject({ commit, bytes: Buffer.byteLength('命中 0\r\n') * 8, truncated: false,
    files: files.map(({ path }, i) => ({ path, text: '命中 ' + i + '\r\n', truncated: false })) })
  const batchMs = performance.now() - batchStart
  expect(await invoke(2, { files, maxBytes: 4 })).toMatchObject({ bytes: 3, truncated: true, files: [{ text: '命' }] })
  expect(await invoke(2, { files: [{ path: 'big.txt', startLine: 2 }, { path: 'bytes.bin' }] })).toMatchObject({
    files: [{ text: '末行' }, { encoding: 'base64', data: 'AGNhdA==' }] })
  expect(await invoke(3, { path: 'src', maxEntries: 2 })).toMatchObject({ commit, entries: [
    { path: 'src/nested/0.ts', kind: 'file' }, { path: 'src/nested/1.ts', kind: 'file' }], next_offset: 2, truncated: true })
  expect(await invoke(3, { path: 'src', offset: 8 })).toMatchObject({ entries: [{ path: 'src/other.txt' }], next_offset: null })
  console.info('Wave 1A fixed Git snapshot', { filesPerBatch: 8, batchMs, elapsedMs: performance.now() - start })
  for (const [index, input] of [[0, { limit: 32001 }], [1, { pattern: 'x', glob: '../*' }], [1, { pattern: 'x', pathPrefix: '/etc' }],
    [1, { pattern: '[', regex: true }], [2, { files: [{ path: 'link' }] }], [2, { files: [{ path: 'x', startLine: 4, endLine: 3 }] }],
    [2, { files: [{ path: '../other' }] }], [3, { path: 'link/child' }], [3, { path: '..' }]] as const)
    await expect(invoke(index, input)).rejects.toThrow()
  for (const [index, input] of [[1, { pattern: 'first' }], [2, { files }], [3, {}]] as const) {
    const aborted = new AbortController()
    aborted.abort()
    await expect(invoke(index, input, aborted.signal)).rejects.toThrow()
    await expect(invoke(index, input, signal(), 'old')).rejects.toThrow(/permission/)
    const inFlight = invoke(index, input)
    allowed = false
    await expect(inFlight).rejects.toThrow(/permission/)
    expect(repository.tools(task)).toEqual([])
    allowed = true
  }
  store.set('process-runtime:parent-repository:repo', { revision: 2, version: 1,
    selected: { parentId: 'parent', repository: 'demo/project', commit: next } })
  await expect(invoke(3, {})).rejects.toThrow(/binding changed/)
}, 60000)
