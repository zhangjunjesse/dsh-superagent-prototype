import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { readResource, type ResourceHost } from '../src/app/resources.ts'
import { readTool } from '../src/app/tools/tool.ts'
import type { Ticket } from '../src/core/index.ts'
import { ArtifactTransferSchema, type ArtifactReference, type ArtifactTransfer, type PullGrantRequest } from '../src/process-runtime/artifact-contract.ts'
import { MaterialFetch } from '../src/process-runtime/material-fetch.ts'
import type { ProcessHost } from '../src/process-runtime/runtime.ts'
import { TaskFiles } from '../src/process-runtime/task-files.ts'
import { handoffWindow } from '../src/process-runtime/handoff.ts'

const dispose: (() => void)[] = []
afterEach(() => { vi.useRealTimers(); while (dispose.length) dispose.pop()!() })
function fixture(receiverId = 'tester', parentDecisionId = 'decision', manager?: MaterialFetch,
  requiresParent?: (ticket: Ticket, artifact: ArtifactReference) => boolean) {
  const root = mkdtempSync(join(tmpdir(), 'worker-fetch-'))
  dispose.push(() => rmSync(root, { recursive: true, force: true }))
  const directory = (name: string) => {
    const path = join(root, name)
    mkdirSync(path)
    return path
  }
  const source = directory('source-state'), sourceWork = directory('source-work'), sourceDB = join(source, 'publisher.sqlite')
  let publisher = new Store(sourceDB)
  dispose.push(() => publisher.close())
  publisher.tickets.save({ id: 'build', assignments: [{ id: 'publish', state: 'ended', report: { state: 'ready' } }] } as Ticket)
  const openProducer = () => new TaskFiles(source, sourceWork, { assignmentId: () => 'publish', store: publisher })
  let producer = openProducer()
  const restartProducer = () => { publisher.close(); publisher = new Store(sourceDB); producer = openProducer() }
  const input = producer.directory('build')
  writeFileSync(join(input, 'patch.txt'), 'same version 汉字')
  writeFileSync(join(input, 'base.bin'), Buffer.alloc(262145, 66))
  producer.register('build', [{ path: 'patch.txt' }, { path: 'base.bin' }])
  const artifacts: ArtifactReference[] = producer.links('publisher', 'build').map(link => ({
    ticketId: 'build', assignmentId: 'publish', instanceId: 'publisher', version: link.version!,
  }))
  const parentStore = new Store(join(root, 'parent.sqlite'))
  dispose.push(() => parentStore.close())
  const state = directory('receiver-state'), workspace = directory('receiver-work')
  let store = new Store(join(state, 'worker.sqlite'))
  dispose.push(() => store.close())
  const parentIdentity = { instanceId: 'manager', delegationId: 'delivery-' + receiverId }
  const ticket = (id = 'a') => ({ id: 'local', assignments: [{ id, state: 'running' }], mandate: { basis: { via: 'delegation',
    delegation: { tools: ['read'], parentDecisionId, parentTicketId: 'parent', parentAssignmentId: 'start', parentInstanceId: 'manager', delegationId: parentIdentity.delegationId } } } }) as unknown as Ticket
  store.tickets.save(ticket())
  const live = { allowed: true, parent: true, grants: artifacts, transfer: (input: ArtifactTransfer) => Promise.resolve(producer.read(input)) }
  const messages: ArtifactTransfer[] = [], decisions: PullGrantRequest[] = []
  const host = {
    authorizePull: async (request: PullGrantRequest) => {
      decisions.push(request)
      return parent.authorizePull({ receiver: receiverId, request })
    },
    readArtifact: async (input: ArtifactTransfer) => {
      messages.push(input)
      expect(receiver.grants(input)).toContainEqual(input.artifact)
      return live.transfer(input)
    },
  } as ProcessHost
  const owner = { receiver: receiverId, requiresParent, store: () => store, files: () => files, host,
    permits: () => live.allowed, authorized: () => live.grants, isPull: () => true, pullParent: () => parentIdentity,
    parentAllowsPull: (receiver: string, delegationId: string) => live.parent && delegationId === 'delivery-' + receiver }
  const parent = manager ?? new MaterialFetch({ ...owner, receiver: 'manager', store: () => parentStore })
  let receiver = new MaterialFetch(owner), files = new TaskFiles(state, workspace, { store })
  const reopen = () => {
    store.close()
    store = new Store(join(state, 'worker.sqlite'))
    files = new TaskFiles(state, workspace, { store })
    receiver = new MaterialFetch(owner)
  }
  const read = (resource: string, assignment = 'a', offset = 0, limit?: number, worker = 'local') => {
    const resources = { materialFetch: receiver, store } as unknown as ResourceHost
    const tool = readTool('lookup', true, (path, start, size, signal, id) =>
      readResource(resources, path, start, size, worker, signal, id))
    return tool.execute(tool.schema.parse({ resource, offset, limit }), new AbortController().signal, undefined, assignment)
  }
  const list = async (assignment = 'a', offset = 0, limit?: number) =>
    await read('ticket/local/materials', assignment, offset, limit) as { items: { ref: string; version: { path: string } }[]; next_offset: number | null }
  type Receipt = { request_id: string; read: string; status: string; files: { path: string; read: string }[] }
  const fetch = async (refs: string[], assignment = 'a', purpose = 'verify', signal = new AbortController().signal) => {
    const tool = receiver.tools(ticket())[0]!
    return await tool.execute(tool.schema.parse({ refs, purpose }), signal, undefined, assignment) as Receipt
  }
  return { live, list, read, fetch, reopen, get producer() { return producer }, restartProducer, get publisher() { return publisher }, messages, decisions, ticket, artifacts, workspace, state, parent,
    get receiver() { return receiver }, get store() { return store } }
}

it('lists only granted versions, then independently fetches two batches in one assignment without overwriting the workspace', async () => {
  const f = fixture()
  f.live.grants = []
  expect(await f.list()).toEqual({ items: [], next_offset: null })
  f.live.grants = f.artifacts
  const first = await f.list('a', 0, 1), second = await f.list('a', 1, 1)
  expect(first.next_offset).toBe(1)
  expect(second.next_offset).toBeNull()
  expect(f.messages).toHaveLength(0)
  const a = await f.fetch([first.items[0]!.ref]), b = await f.fetch([second.items[0]!.ref])
  expect(a.request_id).not.toBe(b.request_id)
  expect(a.status).toBe('ready')
  expect(await f.read(a.read)).toEqual(a)
  expect((await f.read(a.files[0]!.read, 'a', 5, 7))).toMatchObject({ text: 'version', next_offset: 12 })
  expect(readFileSync(b.files[0]!.path).length).toBe(262145)
  expect(readdirSync(f.workspace, { recursive: true, encoding: 'utf8' }).some(path => path.includes('.handoff'))).toBe(false)
  expect(f.messages.every(message => message.pull && !ArtifactTransferSchema.safeParse(message).success)).toBe(true)
  expect(f.decisions.filter(item => item.operation === 'activate')).toHaveLength(2)
  const transfers = f.messages.length
  expect(await f.fetch([first.items[0]!.ref], 'a', 'new purpose')).toEqual(a)
  expect(f.messages.slice(transfers).every(input => input.offset === input.artifact.version.size && input.limit === 1)).toBe(true)
  expect(() => f.receiver.grants(f.messages[0]!)).toThrow()
})

it('requires a currently authorized Worker, binding and direct parent even for directory and paginated text reads', async () => {
  const f = fixture()
  await expect(f.list('')).rejects.toThrow()
  await expect(f.list('old')).rejects.toThrow()
  await expect(f.read('ticket/local/materials', 'a', 0, 1, 'sibling')).rejects.toThrow()
  await expect(f.fetch(['0'.repeat(64)])).rejects.toThrow()
  const item = (await f.list()).items[0]!
  const result = await f.fetch([item.ref])
  f.live.allowed = false
  await expect(f.list()).rejects.toThrow()
  await expect(f.read(result.files[0]!.read)).rejects.toThrow()
  f.live.allowed = true
  f.live.parent = false
  await expect(f.list()).rejects.toThrow()
  await expect(f.read(result.files[0]!.read, 'a', 4)).rejects.toThrow()
  await expect(f.fetch([item.ref])).rejects.toThrow()
  f.live.parent = true
  const request = f.decisions.find(message => message.operation === 'activate')!
  await expect(f.parent.authorizePull({ receiver: 'other', request })).rejects.toThrow()
  await expect(f.parent.authorizePull({ receiver: 'tester', request: { ...request, operation: 'confirm',
    pull: { ...request.pull, revision: '0'.repeat(64) } } })).rejects.toThrow()
})

it('refuses changed copies, inaccessible handles after reassignment, and stale generation reads', async () => {
  const f = fixture(), ref = (await f.list()).items[0]!.ref, first = await f.fetch([ref])
  f.reopen()
  await expect(f.read(first.files[0]!.read)).rejects.toThrow()
  const second = await f.fetch([ref])
  expect(second.request_id).toBe(first.request_id)
  expect(second.files[0]!.read).not.toBe(first.files[0]!.read)
  f.store.tickets.save(f.ticket('new'))
  await expect(f.fetch([ref], 'new')).rejects.toThrow()
  await expect(f.read(second.read, 'a')).rejects.toThrow()
  const next = (await f.list('new')).items[0]!.ref
  const current = await f.fetch([next], 'new')
  expect(current.request_id).toBe(second.request_id)
  chmodSync(current.files[0]!.path, 0o600)
  writeFileSync(current.files[0]!.path, 'tampered')
  await expect(f.read(current.read, 'new')).rejects.toThrow(/corrupted/)
  await expect(f.fetch([next], 'new')).rejects.toThrow()
})

it('does not expose the first file of a partial batch, including concurrent duplicate calls and revocation', async () => {
  const f = fixture(), refs = (await f.list()).items.map(item => item.ref)
  const seen = new Set<string>()
  let pending = ''
  f.live.transfer = async input => {
    seen.add(input.artifact.version.path)
    if (seen.size === 2) {
      const repeated = await f.fetch([...refs].reverse())
      expect(repeated).toMatchObject({ request_id: input.pull!.id, status: 'active' })
      expect(repeated.files).toBeUndefined()
      pending = repeated.read
      expect(await f.read(repeated.read)).toEqual(repeated)
      expect(() => f.receiver.grants({ ...input, pull: { ...input.pull!, revision: '0'.repeat(64) } })).toThrow()
      f.live.parent = false
    }
    return f.producer.read(input)
  }
  await expect(f.fetch(refs)).rejects.toThrow(/permission/)
  expect(pending).not.toBe('')
  expect(readdirSync(f.workspace, { recursive: true, encoding: 'utf8' }).some(path => /\.tmp|\.bin|\.txt/.test(path))).toBe(false)
  f.live.parent = true
  expect(await f.read(pending)).toMatchObject({ status: 'interrupted' })
  f.reopen()
  f.live.transfer = async input => f.producer.read(input)
  const result = await f.fetch(refs)
  expect(result.status).toBe('ready')
  expect(result.files).toHaveLength(2)
})

it('recovers an authorized interrupted batch under the original budget, without granting another item from its producer', async () => {
  const f = fixture(), ref = (await f.list()).items.find(item => item.version.path === 'base.bin')!.ref
  f.live.transfer = async input => {
    expect(() => f.receiver.grants({ ...input, artifact: f.artifacts.find(item => item.version.path === 'patch.txt')! })).toThrow()
    if (input.offset > 0) throw new Error('disconnected')
    return f.producer.read(input)
  }
  await expect(f.fetch([ref])).rejects.toThrow('disconnected')
  const original = f.messages[0]!.pull!
  f.reopen()
  f.live.transfer = async input => f.producer.read(input)
  const result = await f.fetch([ref])
  expect(result.request_id).toBe(original.id)
  expect(f.messages.at(-1)!.pull!.revision).not.toBe(original.revision)
  expect(f.messages.at(-1)!.pull!.id).toBe(original.id)
})

it('a pull keeps its first deadline across restarts and assignment changes, with independent windows for the next request', () => {
  const f = fixture(), manifest = '0'.repeat(64), id = '1'.repeat(64)
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
  const original = handoffWindow(f.store, 'local', 'a', manifest, () => {}, id)
  vi.advanceTimersByTime(580000)
  original.finish()
  f.reopen()
  expect(() => handoffWindow(f.store, 'local', 'new', id, () => {}, id)).toThrow(/manifest changed/)
  const retry = handoffWindow(f.store, 'local', 'new', manifest, () => {}, id)
  expect(retry.budget.remaining()).toBe(10000)
  const next = handoffWindow(f.store, 'local', 'new', manifest, () => {}, '2'.repeat(64))
  vi.advanceTimersByTime(11000)
  expect(() => retry.budget.remaining()).toThrow(/deadline/)
  expect(next.budget.remaining()).toBe(579000)
  retry.finish()
  next.finish()
})

it.each([2, 8])('shares one authenticated producer verification among %i independent Workers and across producer restart', async count => {
  const source = fixture('publisher-manager')
  const workers = Array.from({ length: count }, (_, i) => fixture('recipient-' + i, 'same', source.parent))
  const prepared = () => source.publisher.keys('process-task-files:verified-pull:')
  const readers = () => source.publisher.keys('process-task-files:verified-reader:')
  const request = async (worker: typeof source) => {
    worker.live.transfer = async input => source.producer.read(input)
    return worker.fetch([(await worker.list()).items[0]!.ref])
  }
  expect(prepared()).toHaveLength(0)
  const results = await Promise.all(workers.map(request))
  expect(prepared()).toHaveLength(1)
  expect(source.publisher.get(prepared()[0]!)).toMatchObject({ status: 'ready', attempts: 1 })
  expect(readers()).toHaveLength(count)
  expect(new Set(results.map(result => result.request_id)).size).toBe(count)
  expect(new Set(results.map(result => result.files[0]!.path)).size).toBe(count)
  const copy = results[0]!.files[0]!.path
  chmodSync(copy, 0o600)
  writeFileSync(copy, 'changed')
  await expect(workers[0]!.read(results[0]!.read)).rejects.toThrow()
  for (let i = 1; i < count; i++) expect(await workers[i]!.read(results[i]!.read)).toMatchObject({ verified: true })
  source.restartProducer()
  await request(fixture('reconnected', 'same', source.parent))
  expect(source.publisher.get(prepared()[0]!)).toMatchObject({ status: 'ready', attempts: 1 })
  expect(readers()).toHaveLength(count + 1)
  await request(fixture('different-mandate', 'different', source.parent))
  expect(prepared()).toHaveLength(2)
  const ticket = source.publisher.tickets.get('build')!
  source.publisher.tickets.save({ ...ticket, ended: { outcome: 'stopped' } } as Ticket)
  await expect(request(fixture('after-cancel', 'same', source.parent))).rejects.toThrow(/producer authority/)
  expect(readers()).toHaveLength(count + 2)
})

it('denies raw input and transcript routes to a different assignment or Router if a Worker-only answer is present', async () => {
  const f = fixture()
  f.store.tickets.save({ ...f.ticket(), inputs: [{ id: 'answer-id', kind: 'worker-help', answer: { id: 'question', text: 'private' } }],
    workerHelp: { requests: [{ id: 'question', assignmentId: 'a' }] }, undelivered: [] } as unknown as Ticket)
  const path = 'ticket/local/'
  expect(await f.read(path + 'inputs')).toMatchObject({ items: [{ kind: 'worker-help' }] })
  for (const reader of ['old', '']) {
    expect(await f.read(path + 'inputs', reader)).toMatchObject({ items: [] })
    await expect(f.read(path + 'input/answer-id', reader)).rejects.toThrow()
    await expect(f.read(path + 'transcript', reader)).rejects.toThrow(/Private Worker/)
    await expect(f.read(path + 'message/0', reader)).rejects.toThrow(/Private Worker/)
  }
  await expect(readResource({ store: f.store } as unknown as ResourceHost, path + 'message/0', 0, 20)).rejects.toThrow(/Private Worker/)
})

it('authorizes only issued native read paths and refuses a superseded source version or withdrawn assignment', async () => {
  const f = fixture()
  const ref = (await f.list()).items[0]!.ref, result = await f.fetch([ref])
  const path = result.files[0]!.path
  const permit = (name = path, assignmentId = 'a') => f.receiver.authorizePath(f.ticket(), assignmentId, name)
  expect(await permit()).toEqual({ materialRead: true })
  await expect(permit(path, 'old')).rejects.toThrow()
  await expect(permit(path + '.tmp')).rejects.toThrow()
  await expect(permit(join(path, '..'))).rejects.toThrow()
  f.live.allowed = false
  await expect(permit()).rejects.toThrow()
  f.live.allowed = true
  const dir = f.producer.directory('build')
  writeFileSync(join(dir, 'patch.txt'), 'replacement')
  f.producer.register('build', [{ path: 'patch.txt' }])
  await expect(permit()).rejects.toThrow(/producer authority/)
  await expect(f.fetch([ref])).rejects.toThrow(/producer authority/)
})

it('rechecks inherited references at the ancestor on lookup, activation, transfer and reuse', async () => {
  const f = fixture(), calls: PullGrantRequest[] = []
  const ancestor = { delegationId: 'ancestry', instanceId: 'root' }
  const authority = { parentInstanceId: 'root', delegationId: 'ancestry', tools: ['read'] }
  f.store.tickets.save({ ...f.ticket(), id: 'manager-ticket',
    mandate: { basis: { via: 'delegation', delegation: authority } } } as unknown as Ticket)
  let revoked = false
  const manager = new MaterialFetch({
    receiver: 'manager', store: () => f.store, files: () => f.producer,
    host: { authorizePull: async (request: PullGrantRequest) => {
      calls.push(request)
      if (revoked) throw new Error('Ancestor has withdrawn its material permission')
      return { authorized: true }
    } } as unknown as ProcessHost,
    permits: () => true, authorized: () => f.artifacts, isPull: () => true, pullParent: () => ancestor,
    parentAllowsPull: () => true, upstreamPull: () => ({ ticketId: 'manager-ticket', assignmentId: 'a' }),
  })
  const worker = fixture('child', 'test', manager)
  const ref = (await worker.list()).items[0]!.ref, result = await worker.fetch([ref])
  expect(calls.length).toBeGreaterThan(3)
  expect(calls.every(call => call.operation === 'catalog' && call.parent.instanceId === 'root'
    && call.ticketId === 'manager-ticket' && call.assignmentId === 'a')).toBe(true)
  revoked = true
  await expect(worker.read(result.files[0]!.read)).rejects.toThrow(/Ancestor/)
  await expect(worker.list()).rejects.toThrow(/Ancestor/)
  await expect(worker.fetch([ref])).rejects.toThrow(/Ancestor/)
})

it('does not publish bytes registered from a blocked report even if a caller still holds the former reference', async () => {
  const f = fixture(), ref = (await f.list()).items[0]!.ref
  const current = f.publisher.tickets.get('build')!
  current.assignments[0]!.report!.state = 'blocked'
  f.publisher.tickets.save(current)
  await expect(f.fetch([ref])).rejects.toThrow(/producer authority/)
  expect(f.publisher.keys('process-task-files:verified-pull:')).toHaveLength(0)
})

it('separates local downstream products from inherited parent references in the same page and request', async () => {
  const f = fixture('manager-local', 'delivery', undefined, (_ticket, item) => item.version.path === 'base.bin')
  const refs = (await f.list()).items
  expect(refs).toHaveLength(2)
  expect(f.decisions[0]!.artifacts.map(item => item.version.path)).toEqual(['base.bin'])
  await f.fetch(refs.map(item => item.ref))
  expect(f.decisions.find(item => item.operation === 'activate')?.artifacts.map(item => item.version.path)).toEqual(['base.bin'])
  f.live.parent = false
  const local = refs.find(item => item.version.path === 'patch.txt')!.ref
  expect(await f.fetch([local])).toMatchObject({ status: 'ready' })
  await expect(f.fetch(refs.map(item => item.ref))).rejects.toThrow()
})
