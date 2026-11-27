import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { deliveredGithubFileTool, readDeliveredGithubFile } from '../src/process-runtime/github-draft-file.ts'
import { deliverRemoteDraft } from '../src/process-runtime/github-draft-owner.ts'
import { testDeployment } from './fixtures/deployment.ts'

const candidateSha = 'a'.repeat(40), baseSha = 'b'.repeat(40)
const request = { operationId: '1'.repeat(64), repository: 'acme/widgets', head: 'change', base: 'main', candidateSha, baseSha }
const registration = { ...request, ownerInstanceId: 'management', ticketId: 'group-order', workRef: 'JW-1' }
const file = 'docs/delivery.md'

async function fixture(options: { body?: Buffer; existing?: boolean; loseReceipt?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'delivered-file-')), store = new Store(join(dir, 'core.sqlite'))
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const deployment = testDeployment(), account = { login: 'agent-bot', id: 7 }
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const repo = { id: 701, full_name: request.repository, html_url: 'https://github.com/acme/widgets', permissions: { push: true } }
  const body = options.body ?? Buffer.from('核实正文\n')
  const blobSha = createHash('sha1').update('blob ' + body.length + '\0').update(body).digest('hex')
  const entry = { path: 'delivery.md', type: 'blob', mode: '100644', sha: blobSha, size: body.length }
  const root = 'c'.repeat(40), docs = 'd'.repeat(40), oldRoot = 'e'.repeat(40)
  const objects = new Map<string, unknown>([
    ['git/commits/'+candidateSha, { sha: candidateSha, tree: { sha: root } }],
    ['git/commits/'+baseSha, { sha: baseSha, tree: { sha: options.existing ? root : oldRoot } }],
    ['git/trees/'+root, { sha: root, truncated: false, tree: [{ path: 'docs', type: 'tree', mode: '040000', sha: docs }] }],
    ['git/trees/'+oldRoot, { sha: oldRoot, truncated: false, tree: [] }],
    ['git/trees/'+docs, { sha: docs, truncated: false, tree: [entry] }],
    ['git/blobs/'+blobSha, { sha: blobSha, size: body.length, encoding: 'base64', content: body.toString('base64') }],
  ])
  const pr = { number: 31, body: '', user: account, html_url: repo.html_url + '/pull/31', state: 'open', draft: true,
    head: { repo, ref: request.head, sha: candidateSha }, base: { repo, ref: request.base, sha: baseSha } }
  let issued = false, offline = false, verifying = false
  const run = vi.spyOn(commands, 'run').mockImplementation(async (program, args) => {
    expect(program).toBe(deployment.github.cli); expect(args[0]).toBe('api')
    if (offline) throw new Error('lost response')
    if (verifying) expect(args.slice(2).every(arg => ['--method','GET','--paginate','--slurp'].includes(arg))).toBe(true)
    const route = args[1]
    if (route === 'user') return JSON.stringify(account)
    if (route === 'repos/' + request.repository) return JSON.stringify(repo)
    if (!route?.startsWith('repos/' + request.repository + '/')) throw new Error('Unexpected repository')
    const endpoint = route.slice(('repos/' + request.repository + '/').length)
    if (objects.has(endpoint)) return JSON.stringify(objects.get(endpoint))
    if (endpoint.startsWith('branches/')) {
      const name = endpoint.slice(9); return JSON.stringify({ name, commit: { sha: name === request.head ? candidateSha : baseSha } })
    }
    if (endpoint.startsWith('pulls?')) return JSON.stringify([issued ? [pr] : []])
    if (endpoint === 'pulls/31') return JSON.stringify(pr)
    if (endpoint === 'pulls' && args.includes('POST') && !verifying) {
      issued = true; pr.body = args.find(arg => arg.startsWith('body='))!.slice(5)
      if (options.loseReceipt) { offline = true; throw new Error('lost response') }
      return JSON.stringify(pr)
    }
    throw new Error('Unexpected GitHub operation')
  })
  const owner = { commands, store, authorize: async () => {} }, delivery = deliverRemoteDraft(owner, request)
  if (options.loseReceipt) await expect(delivery).rejects.toThrow()
  else await delivery
  offline = false; verifying = true; run.mockClear()
  repo.permissions.push = false
  const put = vi.spyOn(store, 'set')
  return { run, put, entry, blobSha, body, objects, repo, account,
    read: (path = file, source = registration) => readDeliveredGithubFile(owner, source, path) }
}

it.each([false, true])('reads the changed file from immutable Git objects after delivery, including a lost response (%s)', async loseReceipt => {
  const f = await fixture({ loseReceipt }), result = await f.read()
  expect(result).toMatchObject({ receipt: { ...request, number: 31 }, path: file, change: 'added', blobSha: f.blobSha,
    bytes: f.body.length, text: '核实正文\n', truncated: false })
  expect(f.put).not.toHaveBeenCalled()
  const read = vi.fn(async () => result), binding = { ticketId: 'follow-up', assignmentId: 'check-only' }
  const tool = deliveredGithubFileTool(binding, read)
  const input = { repository: request.repository, head: request.head, base: request.base, candidate_sha: candidateSha, path: file }
  expect(tool.requiresAssignment).toBe(true)
  expect(await tool.execute(input, new AbortController().signal)).toEqual(result)
  expect(read).toHaveBeenCalledWith({ ...binding, repository: request.repository, head: request.head, base: request.base, candidateSha, path: file })
})

it('rejects different orders, candidates, and paths before requesting a blob', async () => {
  const f = await fixture()
  await expect(f.read(file, { ...registration, operationId: '2'.repeat(64) })).rejects.toThrow()
  await expect(f.read(file, { ...registration, candidateSha: baseSha })).rejects.toThrow()
  for (const path of ['../delivery.md', '/docs/delivery.md', '.git/config', 'docs\\delivery.md']) await expect(f.read(path)).rejects.toThrow()
  expect(f.run).not.toHaveBeenCalled()
  await expect(f.read('docs/absent.md')).rejects.toThrow(/普通文件/)
  expect(f.run.mock.calls.some(([,args]) => args[1]?.includes('/git/blobs/'))).toBe(false)
})

it('rejects an unchanged file, a symlink, and a response with different bytes', async () => {
  const old = await fixture({ existing: true })
  await expect(old.read()).rejects.toThrow(/不在本工单/)
  const f = await fixture()
  f.entry.mode = '120000'
  await expect(f.read()).rejects.toThrow(/普通文件/)
  f.entry.mode = '100644'
  f.objects.set('git/blobs/'+f.blobSha, { sha: f.blobSha, size: f.body.length, encoding: 'base64', content: Buffer.alloc(f.body.length).toString('base64') })
  await expect(f.read()).rejects.toThrow(/摘要/)
})

it('limits large files before fetching blob data and does not decode binary bytes as text', async () => {
  const large = await fixture({ body: Buffer.alloc(64 * 1024) })
  expect(await large.read()).toMatchObject({ content: 'too_large', truncated: true, bytes: 64 * 1024 })
  expect(large.run.mock.calls.some(([,args]) => args[1]?.includes('/git/blobs/'))).toBe(false)
  const binary = await fixture({ body: Buffer.from([0,255]) })
  const result = await binary.read()
  expect(result.content).toBe('binary'); expect(result).not.toHaveProperty('text')
})

it.each(['account', 'repository'] as const)('requires the original live connection identity when the %s changes', async change => {
  const f = await fixture()
  if (change === 'account') f.account.id++
  else f.repo.id++
  await expect(f.read()).rejects.toThrow(/账号|仓库/)
  expect(f.run.mock.calls.some(([,args]) => args[1]?.includes('/git/'))).toBe(false)
})
