import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Ticket } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { ParentRepository } from '../src/process-runtime/parent-repository.ts'
import type { DelegationRequest } from '../src/process-runtime/delegation-contract.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { controlledNative, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'

const roots: string[] = [], stores = new Set<Store>(), runtimes: ProcessRuntime[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) await runtime.close()
  for (const store of stores) store.close()
  stores.clear()
  for (const root of roots.splice(0)) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith('parent-repository-')) throw new Error('Unsafe repository fixture cleanup')
    rmSync(root, { recursive: true, force: true })
  }
})
const signal = () => new AbortController().signal
function fixture(options: { deepState?: boolean; unsupportedState?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'parent-repository-')); roots.push(root)
  const depth = options.unsupportedState ? 5 : options.deepState ? 4 : 0
  const source = join(root, 'source'), stateDir = join(root, ...Array.from({ length: depth }, (_, i) => `department-state-component-${i}`), 'state'), workspace = join(root, 'workspace')
  for (const directory of [source, stateDir, workspace]) mkdirSync(directory, { recursive: true })
  const git = (args: string[], input?: string) => execFileSync('git', ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', '-c', 'user.name=Repository Fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', `core.hooksPath=${join(root, 'no-hooks')}`, ...args],
  { cwd: source, input, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  git(['init', '--initial-branch=main'])
  writeFileSync(join(source, 'README.md'), 'fixed repository version one\n')
  mkdirSync(join(source, 'src')); writeFileSync(join(source, 'src', 'example.txt'), 'nested version one')
  writeFileSync(join(source, 'binary.bin'), Buffer.from([0, 255, 1, 17, 200, 10, 0, 254]))
  writeFileSync(join(source, 'non-utf8.bin'), Buffer.from([255]))
  writeFileSync(join(source, 'unicode.txt'), '中文🙂：固定版本内容')
  writeFileSync(join(source, 'empty.txt'), '')
  git(['add', '.'])
  const link = git(['hash-object', '-w', '--stdin'], '../outside-secret.txt')
  git(['update-index', '--add', '--cacheinfo', `120000,${link},link`])
  git(['commit', '-m', 'Fixed first fixture version'])
  const first = git(['rev-parse', 'HEAD'])
  writeFileSync(join(source, 'README.md'), 'fixed repository version two\n')
  writeFileSync(join(source, 'src', 'example.txt'), 'nested version two')
  git(['add', 'README.md', 'src/example.txt']); git(['update-index', '--add', '--cacheinfo', `160000,${first},dependency`])
  git(['commit', '-m', 'Fixed second fixture version'])
  const second = git(['rev-parse', 'HEAD'])
  const cache = join(stateDir, 'parent-repositories'); mkdirSync(cache)
  for (const commit of [first, second]) {
    const target = depth ? join(root, `seed-${commit}`) : join(cache, commit)
    git(['clone', '--bare', '--no-local', source, target])
    if (depth) renameSync(target, join(cache, commit))
  }
  const select = (commit: string | null, revision = 1, parentId = 'parent') => writeFileSync(join(stateDir, 'parent-repository.json'),
    JSON.stringify({ revision, selected: commit ? { parentId, repository: 'example/project', commit } : null }))
  return { root, source, stateDir, workspace, cache, git, first, second, select }
}
function ticket(id: string): Ticket {
  return { id, title: 'Read the selected repository', decisionId: `decision-${id}`, channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: '2026-11-26T00:00:00.000Z', updatedAt: '2026-11-26T00:00:00.000Z', origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] },
    mandate: { strength: 'explicit', policyVersion: 'fixture', actor: { source: 'fixture', id: 'human' }, scope: 'Inspect only selected project files',
      basis: { via: 'addressed', addressed: 'direct' } } }
}
function owner(value = fixture()) {
  // Keep the independent Store outside the intentionally unsupported path fixture; SQLite's filename limit is a separate boundary.
  const database = join(value.root, 'test.sqlite')
  let store = new Store(database); stores.add(store)
  let parents = ['parent'], canRead = true
  const repository = new ParentRepository({ stateDir: value.stateDir, store: () => store, parents: () => parents, canRead: () => canRead })
  const accept = (id: string) => {
    const current = ticket(id)
    store.atomic(() => { repository.bind(current); store.tickets.save(current) })
    return current
  }
  const read = (current: Ticket, input: object) => {
    const definition = repository.tools(current)[0]
    if (!definition) throw new Error('No repository tool')
    return definition.execute(definition.schema.parse(input), signal())
  }
  return { ...value, repository, accept, read, get store() { return store }, revoke: () => { canRead = false },
    move: () => { parents = ['different-parent'] }, reopen: () => {
      store.close(); stores.delete(store); store = new Store(database); stores.add(store)
    } }
}

describe('immutable parent project content in original Worker tools', () => {
  it('reads actual Git files and paginated directory paths from the selected commit, without exposing host cache paths', async () => {
    const h = owner(); h.select(h.first); const current = h.accept('first')
    const root = await h.read(current, { path: '.', limit: 2 })
    expect(root).toMatchObject({ repository: 'example/project', commit: h.first, kind: 'directory',
      entries: [{ name: 'README.md', path: 'README.md', kind: 'file' }, { name: 'binary.bin', path: 'binary.bin', kind: 'file' }], next_offset: 2 })
    const next = await h.read(current, { path: '.', offset: 2, limit: 2 })
    expect(next).toMatchObject({ entries: [{ name: 'empty.txt' }, { name: 'link', kind: 'symlink' }], next_offset: 4 })
    expect(await h.read(current, { path: 'src' })).toMatchObject({ kind: 'directory', entries: [{ path: 'src/example.txt', kind: 'file' }] })
    expect(await h.read(current, { path: 'src/example.txt' })).toMatchObject({ commit: h.first, encoding: 'utf8', text: 'nested version one', next_offset: null })
    expect(JSON.stringify(root)).not.toContain(h.stateDir)
    expect(JSON.stringify(h.repository.tools(current).map(tool => tool.description))).toContain(h.first)
  })

  it('retains the original SHA across version changes, cancellation, current-parent moves and Store restart', async () => {
    const h = owner(); h.select(h.first); const first = h.accept('first')
    h.select(h.second, 2); const second = h.accept('second')
    expect(await h.read(first, { path: 'README.md' })).toMatchObject({ commit: h.first, text: 'fixed repository version one\n' })
    expect(await h.read(second, { path: 'README.md' })).toMatchObject({ commit: h.second, text: 'fixed repository version two\n' })
    h.select(null, 3); const cancelledSelection = h.accept('cancelled-selection')
    expect(h.repository.tools(cancelledSelection)).toEqual([])
    h.move(); h.select(h.second, 4); const moved = h.accept('moved')
    expect(h.repository.tools(moved)).toEqual([])
    h.reopen()
    expect(await h.read(first, { path: 'README.md' })).toMatchObject({ commit: h.first, text: 'fixed repository version one\n' })
    expect(h.repository.tools(h.store.tickets.get(cancelledSelection.id)!)).toEqual([])
    expect(h.repository.tools(h.store.tickets.get(moved.id)!)).toEqual([])
  })

  it('never retrofits a selection onto an old ticket or a new ticket accepted without selection, and rolls bindings back atomically', () => {
    const h = owner(), legacy = ticket('legacy'); h.store.tickets.save(legacy)
    const unselected = h.accept('unselected')
    h.select(h.first)
    expect(h.repository.tools(legacy)).toEqual([])
    expect(h.repository.tools(unselected)).toEqual([])
    expect(() => h.store.atomic(() => { h.repository.bind(ticket('rolled-back')); throw new Error('reject original admission') })).toThrow('reject original admission')
    h.select(h.second, 2)
    const accepted = h.accept('rolled-back')
    expect(h.repository.tools(accepted)[0]?.description).toContain(h.second)
  })

  it('hides the tool without read permission and rejects captured tools after permission is revoked or the ticket ends', async () => {
    const h = owner(); h.select(h.first); const current = h.accept('first'), definition = h.repository.tools(current)[0]!
    const inFlight = definition.execute(definition.schema.parse({ path: 'README.md' }), signal())
    h.revoke()
    expect(h.repository.tools(current)).toEqual([])
    await expect(inFlight).rejects.toThrow('read permission')
    await expect(definition.execute(definition.schema.parse({ path: 'README.md' }), signal())).rejects.toThrow('read permission')
    const ending = h.accept('ended')
    const captured = new ParentRepository({ stateDir: h.stateDir, store: () => h.store, parents: () => ['parent'], canRead: () => true }).tools(ending)[0]!
    h.store.tickets.save({ ...ending, ended: { by: 'human', at: ending.updatedAt, outcome: 'stopped' } })
    await expect(captured.execute(captured.schema.parse({ path: 'README.md' }), signal())).rejects.toThrow('live ticket')
  })

  it('returns exact paginated binary bytes and valid UTF-8 pages, including invalid-UTF-8 and empty files', async () => {
    const h = owner(); h.select(h.first); const current = h.accept('first')
    const pageSchema = z.object({ encoding: z.literal('base64'), data: z.string(), next_offset: z.number().nullable() })
    let offset: number | null = 0
    const chunks: Buffer[] = []
    while (offset !== null) {
      const page = pageSchema.parse(await h.read(current, { path: 'binary.bin', offset, limit: 3 }))
      chunks.push(Buffer.from(page.data, 'base64')); offset = page.next_offset
    }
    expect(Buffer.concat(chunks)).toEqual(readFileSync(join(h.source, 'binary.bin')))
    expect(await h.read(current, { path: 'non-utf8.bin' })).toMatchObject({ encoding: 'base64', data: '/w==', next_offset: null })
    expect(await h.read(current, { path: 'empty.txt' })).toMatchObject({ bytes: 0, encoding: 'utf8', text: '', next_offset: null })
    const textPage = z.object({ encoding: z.literal('utf8'), text: z.string(), next_offset: z.number().nullable() })
    offset = 0; let text = ''
    while (offset !== null) {
      const page = textPage.parse(await h.read(current, { path: 'unicode.txt', offset, limit: 7 }))
      text += page.text; offset = page.next_offset
    }
    expect(text).toBe('中文🙂：固定版本内容')
  })

  it('never follows repository symlinks or submodules, and rejects traversal and revision-expression paths', async () => {
    const h = owner(); h.select(h.second); const current = h.accept('second')
    writeFileSync(join(h.root, 'outside-secret.txt'), 'MUST NOT LEAK')
    expect(await h.read(current, { path: 'link' })).toMatchObject({ kind: 'symlink', text: '../outside-secret.txt', message: expect.stringContaining('not followed') })
    expect(await h.read(current, { path: 'dependency' })).toMatchObject({ kind: 'submodule', submodule_commit: h.first, message: expect.stringContaining('not be fetched') })
    await expect(h.read(current, { path: 'link/outside-secret.txt' })).rejects.toThrow('cannot traverse')
    for (const path of ['../outside-secret.txt', '/outside-secret.txt', 'C:/outside-secret.txt', 'src\\example.txt', 'src/../README.md', 'README.md\0', '.git/config'])
      await expect(h.read(current, { path })).rejects.toThrow()
    await expect(h.read(current, { path: `${h.first}:README.md` })).rejects.toThrow('does not exist')
  })

  it('ignores replacement refs and cannot fetch absent objects or echo repository credentials in errors', async () => {
    const h = owner(); h.select(h.first); const current = h.accept('first'), directory = join(h.cache, h.first)
    h.git(['--git-dir', directory, 'replace', h.first, h.second])
    h.git(['--git-dir', directory, 'remote', 'set-url', 'origin', 'https://sensitive-token@example.invalid/private.git'])
    expect(await h.read(current, { path: 'README.md' })).toMatchObject({ text: 'fixed repository version one\n' })
    rmSync(join(directory, 'objects'), { recursive: true, force: true }); mkdirSync(join(directory, 'objects'))
    await expect(h.read(current, { path: 'README.md' })).rejects.toThrow('no remote fetch')
    try { await h.read(current, { path: 'README.md' }) } catch (error) { expect(String(error)).not.toContain('sensitive-token') }
  })

  it('rejects a managed cache redirected to another filesystem directory', async () => {
    const h = owner(); h.select(h.first); const current = h.accept('first')
    const outside = join(h.root, 'redirected-cache'); mkdirSync(outside)
    rmSync(h.cache, { recursive: true, force: true }); symlinkSync(outside, h.cache, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(h.read(current, { path: '.' })).rejects.toThrow('managed cache')
  })

  it('validates the same parent/repository identifiers as the host and refuses a linked selection record', () => {
    const h = owner(), file = join(h.stateDir, 'parent-repository.json')
    for (const repository of ['./project', '../project', 'example/.', 'example/..']) {
      writeFileSync(file, JSON.stringify({ revision: 1, selected: { parentId: 'parent', repository, commit: h.first } }))
      expect(() => h.accept(repository)).toThrow('record is invalid')
    }
    h.select(h.first, 2, 'InvalidParent')
    expect(() => h.accept('invalid-parent')).toThrow('record is invalid')
    const outside = join(h.root, 'outside-selection.json')
    writeFileSync(outside, JSON.stringify({ revision: 1, selected: { parentId: 'parent', repository: 'example/project', commit: h.first } }))
    rmSync(file)
    if (process.platform === 'win32') {
      const directory = join(h.root, 'linked-selection'); mkdirSync(directory)
      symlinkSync(directory, file, 'junction')
    } else symlinkSync(outside, file, 'file')
    expect(() => h.accept('linked')).toThrow('record is invalid')
    expect(h.store.tickets.list()).toEqual([])
  })

  it('pages a large blob by file offset after one verified extraction and reuses the durable cache after restart', async () => {
    const h = owner(), bytes = Buffer.alloc(17 * 1024 * 1024, 0x41)
    bytes[0] = 0; bytes[4096] = 255; bytes[bytes.length - 1] = 254
    writeFileSync(join(h.source, 'large.bin'), bytes)
    h.git(['add', 'large.bin']); h.git(['commit', '-m', 'Add large immutable blob'])
    const commit = h.git(['rev-parse', 'HEAD']), directory = join(h.cache, commit)
    h.git(['clone', '--bare', '--no-hardlinks', h.source, directory])
    h.select(commit, 3); const current = h.accept('large')
    const pageSchema = z.object({ encoding: z.literal('base64'), data: z.string(), bytes: z.number() })
    expect(Buffer.from(pageSchema.parse(await h.read(current, { path: 'large.bin', limit: 23 })).data, 'base64')).toEqual(bytes.subarray(0, 23))
    const object = z.string().regex(/^[a-f0-9]{40}$/).parse(h.git(['--git-dir', directory, 'rev-parse', `${commit}:large.bin`]))
    // The real source blob disappears after first materialization. Any repeated whole-object Git read now fails.
    rmSync(join(directory, 'objects', object.slice(0, 2), object.slice(2)))
    for (const offset of [23, 4096, bytes.length - 19]) {
      const page = pageSchema.parse(await h.read(current, { path: 'large.bin', offset, limit: 31 }))
      expect(page.bytes).toBe(bytes.length)
      expect(Buffer.from(page.data, 'base64')).toEqual(bytes.subarray(offset, offset + 31))
    }
    const restored = new ParentRepository({ stateDir: h.stateDir, store: () => h.store, parents: () => ['parent'], canRead: () => true })
    const definition = restored.tools(current)[0]!
    const page = pageSchema.parse(await definition.execute(definition.schema.parse({ path: 'large.bin', offset: 4090, limit: 31 }), signal()))
    expect(Buffer.from(page.data, 'base64')).toEqual(bytes.subarray(4090, 4121))
    writeFileSync(join(h.stateDir, 'parent-repository-blobs', object, 'content'), 'changed', { flag: 'r+' })
    await expect(h.read(current, { path: 'large.bin', offset: 8192 })).rejects.toThrow('cache changed')
    const tampered = new ParentRepository({ stateDir: h.stateDir, store: () => h.store, parents: () => ['parent'], canRead: () => true }).tools(current)[0]!
    await expect(tampered.execute(tampered.schema.parse({ path: 'large.bin' }), signal())).rejects.toThrow('verified source object')
  }, 20000)

  it('reads real Git content in a deep organization state directory on Windows without shortening its path', async () => {
    const h = owner(fixture({ deepState: true })); h.select(h.first); const current = h.accept('deep')
    const packs = join(h.cache, h.first, 'objects', 'pack'), pack = readdirSync(packs).find(name => name.endsWith('.pack'))!
    expect(join(packs, pack).length).toBeGreaterThan(260)
    expect(await h.read(current, { path: 'src/example.txt' })).toMatchObject({ text: 'nested version one', commit: h.first })
  }, 15000)

  it('reports an unsupported Windows Git directory depth and retains the original ticket binding', async () => {
    const h = owner(fixture({ unsupportedState: true })); h.select(h.first); const current = h.accept('unsupported-depth')
    expect(join(h.cache, h.first).length).toBeGreaterThan(260)
    if (process.platform === 'win32') await expect(h.read(current, { path: 'README.md' })).rejects.toThrow('Windows directory depth')
    else expect(await h.read(current, { path: 'README.md' })).toMatchObject({ text: 'fixed repository version one\n' })
    h.select(null, 2)
    expect(h.repository.tools(current)[0]?.description).toContain(h.first)
  }, 15000)
})

function processOwner(value = fixture(), tools: ProcessRuntimeConfig['workerTools'] = ['read', 'grep'], workerSkills?: string[]) {
  const config: ProcessRuntimeConfig = { instanceId: 'child', organizationName: 'Repository department', brainName: 'Reader',
    stateDir: value.stateDir, workspace: value.workspace, allowedParents: ['parent'], workerTools: tools, workerSkills, maxWorkers: 2,
    model: { provider: 'fixture', model: 'fixture' } }
  const workers: NativeTurn[] = []
  let runtime: ProcessRuntime
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    const input = JSON.parse(turn.text)
    if (turn.policy.role === 'orchestrator') {
      if (input.kind === 'candidate') await routeOriginal(turn, 'Read the selected parent project')
      return
    }
    if (!input.ticket_id) return
    workers.push(turn)
    await turn.tool('orchestrator_report', { state: 'blocked', summary: 'Repository Reader is waiting for bounded follow-up.' })
  })
  const host: ProcessHost = {
    run: async request => {
      if (request.sessionKey.startsWith('delegation:')) await runtime.tool({ sessionKey: request.sessionKey, role: request.role, requestId: request.requestId,
        name: 'delegation_prepare', args: { summary: 'Read only the fixed selected repository under the inherited permission ceiling.' } })
      return { status: 'complete', text: 'Prepared the bounded request.' }
    }, cancel: async () => {},
  }
  const open = () => {
    runtime = createProcessRuntime(config, host, { native: native.native, delegationLimits: [{ sourceInstanceId: 'parent', tools: [...tools] }] })
    runtimes.push(runtime)
  }
  open()
  const submit = async (id: string) => {
    await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: `Read parent project ${id}`, summary: `Read repository ${id}` } },
      origin: { conversationId: 'parent-repository-test', userMessageId: id, text: `Read parent project ${id}`, source: 'user', at: new Date().toISOString() } })
  }
  const waitForWorkers = async (count: number) => vi.waitFor(() => { expect(native.errors).toEqual([]); expect(workers).toHaveLength(count) }, { timeout: 8000, interval: 25 })
  return { ...value, get runtime() { return runtime }, config, native, workers, submit, waitForWorkers,
    reopen: async () => { await runtime.close(); runtimes.splice(runtimes.indexOf(runtime), 1); open(); await runtime.ready } }
}

describe('real original Runtime Worker admission and native tool policy', () => {
  it('describes the bound read-only snapshot without assuming a checkout or giving another ticket the same access', async () => {
    const value = fixture(); value.select(value.first)
    const h = processOwner(value, ['read', 'write'], ['sj-developer', 'sj-qa-verifier'])
    await h.submit('snapshot'); await h.waitForWorkers(1)
    const { policy } = h.workers[0]!
    const names = ['read_project_repository', 'search_project_repository', 'batch_read_project_repository', 'list_project_repository_tree']
    expect(policy.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(names))
    expect(policy.prompt).not.toMatch(/本次没有仓库权限|已提供的 repo 目录|sj-developer|sj-qa-verifier/)
    expect(policy.prompt).toContain('只读')
    expect(policy.prompt).toContain('快照')
    expect(policy.prompt).toContain('path="."')
    for (const name of names) expect(policy.prompt).toContain(name)
    expect(policy).toMatchObject({ skillContext: { repoRole: 'none', roleSkill: undefined } })
    expect(policy.skills.map(skill => skill.name).join(' ')).not.toMatch(/sj-developer|sj-qa-verifier/)

    h.select(null, 2)
    await h.submit('unbound'); await h.waitForWorkers(2)
    const unbound = h.workers[1]!.policy
    expect(unbound.promptRevision).toBe(policy.promptRevision)
    expect(unbound.tools.some(tool => names.includes(tool.name))).toBe(false)
    expect(unbound.prompt).toContain('本次没有仓库权限')
    for (const name of names) expect(unbound.prompt).not.toContain(name)
  }, 20000)

  it('exposes the bound repository to the actual original native Worker tool callback and preserves it during selection changes', async () => {
    const value = fixture(); value.select(value.first)
    const h = processOwner(value); await h.submit('first'); await h.waitForWorkers(1)
    const turn = h.workers[0]!
    expect(turn.policy.tools.find(tool => tool.name === 'read_project_repository')?.description).toContain(h.first)
    expect(turn.policy.allowedTools).not.toContain('bash'); expect(turn.policy.allowedTools).not.toContain('pwsh')
    expect(turn.policy.cwd).not.toBe(h.source)
    h.select(h.second, 2)
    expect(await turn.tool('read_project_repository', { path: 'README.md' })).toMatchObject({ commit: h.first, text: 'fixed repository version one\n' })
    await h.submit('second'); await h.waitForWorkers(2)
    expect(await h.workers[1]!.tool('read_project_repository', { path: 'README.md' })).toMatchObject({ commit: h.second, text: 'fixed repository version two\n' })
    h.select(null, 3); await h.submit('none'); await h.waitForWorkers(3)
    expect(h.workers[2]!.policy.tools.some(tool => tool.name === 'read_project_repository')).toBe(false)
    expect(await turn.tool('read_project_repository', { path: 'src/example.txt' })).toMatchObject({ commit: h.first, text: 'nested version one' })
    expect(h.native.prepare).toEqual([]); expect(h.native.errors).toEqual([])
  }, 20000)

  it('does not expose or execute repository reads for a Worker that lacks the selected read capability', async () => {
    const value = fixture(); value.select(value.first)
    const h = processOwner(value, ['grep']); await h.submit('no-read'); await h.waitForWorkers(1)
    expect(h.workers[0]!.policy.tools.some(tool => tool.name === 'read_project_repository')).toBe(false)
    expect(h.workers[0]!.policy.prompt).toContain('本次没有仓库权限')
    expect(h.workers[0]!.policy.prompt).not.toContain('read_project_repository')
    await expect(h.workers[0]!.tool('read_project_repository', { path: 'README.md' })).rejects.toThrow('not registered')
  })

  it('keeps the original repository through actual explicit retry and Runtime restart after the selection was cancelled', async () => {
    const value = fixture(); value.select(value.first)
    const h = processOwner(value); await h.submit('original'); await h.waitForWorkers(1)
    const original = h.workers[0]!, ticketId = original.policy.ticketId!
    h.select(h.second, 2)
    expect(await h.runtime.management({ method: 'POST', path: `tickets/${ticketId}/retry` })).toMatchObject({ status: 200 })
    await h.waitForWorkers(2)
    expect(h.workers[1]!.policy.ticketId).toBe(ticketId)
    expect(h.workers[1]!.policy.assignmentId).not.toBe(original.policy.assignmentId)
    expect(await h.workers[1]!.tool('read_project_repository', { path: 'README.md' })).toMatchObject({ commit: h.first, text: 'fixed repository version one\n' })
    h.select(null, 3); await h.reopen()
    const restored = await h.native.api().policy(original.sessionId, false)
    expect(restored.tools.some(tool => tool.name === 'read_project_repository')).toBe(true)
    expect(restored.prompt).toContain('read_project_repository')
    expect(restored.prompt).not.toContain('本次没有仓库权限')
    expect(await h.runtime.management({ method: 'POST', path: `tickets/${ticketId}/retry` })).toMatchObject({ status: 200 })
    await h.waitForWorkers(3)
    expect(await h.workers[2]!.tool('read_project_repository', { path: 'README.md' })).toMatchObject({ commit: h.first, text: 'fixed repository version one\n' })
  }, 20000)

  it('uses the verified delegated task permission intersection instead of the child organization capability alone', async () => {
    const value = fixture(); value.select(value.first)
    const h = processOwner(value), grants: DelegationRequest['tools'][] = [['read'], ['grep']]
    for (const [index, tools] of grants.entries()) {
      await h.runtime.delegation({ sourceInstanceId: 'parent', request: { targetInstanceId: 'child', delegationId: `delegation-${index}`,
        parentTicketId: `parent-task-${index}`, parentAssignmentId: `parent-assignment-${index}`, parentDecisionId: `parent-decision-${index}`,
        operation: 'submit', commandId: `command-${index}`, text: 'Inspect the selected project without expanding permissions.', tools, path: ['parent'] } })
      await h.waitForWorkers(index + 1)
    }
    expect(await h.workers[0]!.tool('read_project_repository', { path: 'README.md' })).toMatchObject({ commit: h.first, text: 'fixed repository version one\n' })
    expect(h.workers[0]!.policy.prompt).toContain('read_project_repository')
    expect(h.workers[1]!.policy.prompt).toContain('本次没有仓库权限')
    expect(h.workers[1]!.policy.tools.some(tool => tool.name === 'read_project_repository')).toBe(false)
    await expect(h.workers[1]!.tool('read_project_repository', { path: 'README.md' })).rejects.toThrow('not registered')
    expect(h.native.errors).toEqual([])
  }, 20000)
})
