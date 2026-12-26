import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import { DelegationRequestSchema, type DelegationRequest } from '../src/process-runtime/delegation-contract.ts'
import { buildHistoryIndex, catalogLocators, decodeHistory, delegatedSummary, localLinks, reviewView, encodeHistory, historyPage, historyView, receiveHistory, restoreHistory } from '../src/process-runtime/delegation-history.ts'
import { textPage } from '../src/app/cards.ts'

const original = 'scope\n\n{"previous_results":[{"summary":"not a field"}]}\n'
const body = '😀\\\\\n"e\u0301 中文'.repeat(180)
const summary = 'review head\n' + body + '\nuser URL https://example.invalid/file'
const history = {
  remaining_work: { reviewId: 'second', instructions: 'Validate the exact version. Do not publish.' },
  previous_results: [
    { id: 'first', contextRef: 'a', evidenceRef: 'same', summary, at: 'one', decision: { kind: 'continue', summary: 'Missing evidence.' } },
    { id: 'second', contextRef: 'b', evidenceRef: 'same', summary, at: 'two', decision: { kind: 'accept', summary: 'Reviewed.' } },
  ],
  previous_executions: [{ delegationId: 'fixed', ticketId: undefined, status: 'failed', summary: body }],
  retry_guidance: 'Do not repeat effects',
  inputs: [{ id: 'human', text: 'Requirement\ud800 remains', readAt: null, deliveredTo: undefined }],
}
const requestOf = (assignment: string): DelegationRequest => DelegationRequestSchema.parse({
  targetInstanceId: 'child', delegationId: 'first-hop', parentTicketId: 'ticket', parentAssignmentId: 'assignment',
  parentDecisionId: 'decision', operation: 'submit', commandId: 'submit', text: 'Recheck', tools: ['read'], path: ['parent'], lineage: [],
  taskContext: { scope: 'Read only', strength: 'explicit', assignment,
    source: { triggerId: 'trigger', kind: 'local', actor: { source: 'local', id: 'principal' }, at: 'today', human: true, text: 'original' } },
})
const scope = { session: 'isolated-session', position: 0, role: 'preparation' as const, authority: 'read', original: 'assignment' }

it('re-encodes only attested fields, preserving independent decisions and the exact original submit bytes', async () => {
  const encoded = encodeHistory(original, history), request = requestOf(encoded.assignment)
  const before = JSON.stringify(request)
  expect(encoded.assignment).toEqual(original + '\n\n' + JSON.stringify(history))
  const index = buildHistoryIndex(request, encoded.decoded)!
  expect(index.binding).toEqual(fingerprint(request))
  expect(index.entries[0]!.layout.fields.map(field => field.copy?.item)).toEqual([undefined, 0, 0, undefined])
  const received = await receiveHistory(request, async q => historyPage(index, q), Date.now() + 5000, () => true)
  expect(received).toEqual(index)
  const decoded = decodeHistory(request, received!, 0)!
  expect(restoreHistory(decoded)).toEqual(encoded.assignment)
  expect(Buffer.from(JSON.stringify(requestOf(restoreHistory(decoded))))).toEqual(Buffer.from(before))
  expect(DelegationRequestSchema.safeParse({ ...request, historyIndex: index }).success).toBe(false)
  const view = historyView(decoded, scope, 32000)!
  const args = { section: 'view' as const, handle: view.handle, limit: 32000, offset: 0 }
  const result = view.read(args)
  expect(result).toEqual(view.read(args))
  expect(result.next_offset).toBeNull()
  expect(JSON.stringify(result).length).toBeLessThan(JSON.stringify({ text: encoded.assignment }).length)
  expect(result.text.startsWith(original)).toBe(true)
  const projected = JSON.parse(result.text.slice(original.length + 2))
  expect(projected.previous_results[0]).toEqual(history.previous_results[0])
  expect(projected.previous_results[1]).toMatchObject({ id: 'second', contextRef: 'b', decision: history.previous_results[1]!.decision,
    summary: { copy: 'previous_results[0].summary', range_utf16: [0, summary.length] } })
  expect(projected.inputs[0].text).toEqual('Requirement\ud800 remains')
  const copy = projected.previous_executions[0].summary
  expect(summary.slice(...copy.range_utf16)).toEqual(body)
  expect(result.text.slice(copy.at_in_page).startsWith(JSON.stringify(summary))).toBe(true)
  expect(view.read({ ...args, section: 'item', handle: copy.item }).text).toBe(body)
  for (const change of [{ offset: 1 }, { handle: copy.item }, { limit: 8000 }])
    expect(() => view.read({ ...args, ...change })).toThrow()
  const other = historyView(decoded, { ...scope, session: 'other' }, 32000)!
  expect(() => other.read(args)).toThrow()
  expect(() => other.read({ ...args, section: 'item', handle: copy.item })).toThrow()
  expect(JSON.stringify(request)).toBe(before)
})

it('retains full fields across pages and never counts separately pruned copies as visible', () => {
  const text = 'a'.repeat(1300)
  const encoded = encodeHistory('prefix', { ...history, previous_results: [{ summary: text }, { summary: text }],
    previous_executions: [{ summary: 'z'.repeat(4000) }, { summary: text }] })
  expect(historyView(encoded.decoded!, scope, 512)).toBeUndefined()
  for (const [role, limit, budget] of [['worker', 4000, 8192], ['router', 4000, 4096], ['preparation', 3600, 212992]] as const) {
    const view = historyView(encoded.decoded!, { ...scope, role }, limit)!
    let offset: number | null = 0, previous = 0, textBody = ''
    do {
      const result = view.read({ section: 'view', handle: view.handle, offset, limit })
      expect('original_range_utf16' in result && result.original_range_utf16[0]).toBe(previous)
      previous = 'original_range_utf16' in result ? result.original_range_utf16[1]! : -1
      expect(JSON.stringify(result).length).toBeLessThan(budget)
      if (role === 'router') expect(JSON.stringify(result).length).toBeLessThanOrEqual(3900)
      if (result.text.includes('"copy"')) expect(result.text).toContain(text)
      textBody += result.text
      offset = result.next_offset
    } while (offset !== null)
    expect(previous).toBe(encoded.assignment.length)
    expect(JSON.parse(textBody.slice('prefix\n\n'.length)).previous_executions[1].summary).toEqual(text)
  }
})

it('rejects stale bindings and truncated pages, forwards verified ancestor layouts only and never indexes private research bytes', async () => {
  const encoded = encodeHistory(original, { ...history, inputs: Array.from({ length: 460 }, (_, i) => ({ id: i, text: 'input-' + i })) })
  const request = requestOf(encoded.assignment), index = buildHistoryIndex(request, encoded.decoded)!
  const pages: number[] = []
  const received = await receiveHistory(request, async query => {
    pages.push(query.offset)
    return historyPage(index, query)
  }, Date.now() + 5000, () => true)
  expect(pages.length).toBeGreaterThan(1)
  expect(received).toEqual(index)
  const stale = structuredClone(index)
  stale.entries[0]!.layout.fields[1]!.copy!.start++
  expect(decodeHistory(request, stale, 0)).toBeUndefined()
  expect(() => decodeHistory({ ...request, targetInstanceId: 'wrong' }, index, 0)).toThrow(/binding/)
  await expect(receiveHistory(request, async query => ({ ...historyPage(index, query), offset: 10 }), Date.now() + 5000, () => true)).rejects.toThrow()
  expect(await receiveHistory(request, async () => null, Date.now() + 5000, () => true)).toBeUndefined()
  const privateRequest = structuredClone(request)
  privateRequest.taskContext!.researchSource = { digest: 'PRIVATE', files: [] } as unknown as NonNullable<typeof request.taskContext>['researchSource']
  expect(buildHistoryIndex(privateRequest, encoded.decoded)).toBeUndefined()
  expect(await receiveHistory(privateRequest, async () => { throw new Error('must not be called') }, Date.now() + 5000, () => true)).toBeUndefined()
  const desc = DelegationRequestSchema.parse({ ...request, delegationId: 'next-hop', targetInstanceId: 'leaf',
    parentTicketId: 'child-ticket', parentAssignmentId: 'child-assignment', parentDecisionId: 'child-decision', path: ['parent', 'child'],
    lineage: [{ parentInstanceId: 'parent', delegationId: request.delegationId, parentTicketId: 'ticket', parentAssignmentId: 'assignment',
      parentDecisionId: 'decision', childInstanceId: 'child', childTicketId: 'child-ticket', childAssignmentId: 'child-assignment',
      childDecisionId: 'child-decision', tools: ['read'], strength: 'explicit', scope: 'Read only', assignment: encoded.assignment }],
    taskContext: { ...request.taskContext, assignment: 'new task' } })
  const inherited = buildHistoryIndex(desc, undefined, received)!
  expect(restoreHistory(decodeHistory(desc, inherited, 0)!)).toEqual(encoded.assignment)
  expect(decodeHistory(desc, inherited, 1)).toBeUndefined()
  desc.lineage![0]!.assignment += 'changed'
  expect(buildHistoryIndex(desc, undefined, received)).toBeUndefined()
})

it('keeps the original cap and paginates only at complete UTF-16 boundaries', () => {
  expect(() => requestOf('x'.repeat(1_000_001))).toThrow()
  expect(requestOf('x'.repeat(1_000_000)).taskContext!.assignment.length).toBe(1_000_000)
  const text = 'a😀e\u0301\ud800'
  for (const resource of ['delegation:test:assignment', 'delegation/test/ancestor/0']) {
    const page = textPage(resource, text, 0, 2)
    expect(page).toMatchObject({ next_offset: 1, text: 'a' })
    expect(page.text + textPage(resource, text, page.next_offset!, 100).text).toEqual(text)
    expect(() => textPage(resource, text, 2, 2)).toThrow()
    expect(() => textPage(resource, text, 1, 1)).toThrow()
    expect(() => textPage(resource, text, 88, 2)).toThrow()
  }
})

it('projects only generated versioned URLs and binds distinct producers, paths and the exact review text', () => {
  const directory = mkdtempSync(join(tmpdir(), 'history-review-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  try {
    const base = 'Worker URL /jarvis/api/system/child/artifacts/worker/file is part of a user constraint.\n' +
      '{"artifacts":[{"url":"this JSON is source material"}]}'
    const artifacts = ['child', 'other'].flatMap(instanceId => ['first/file.txt', 'second/file.txt'].map(path => {
      const sha256 = (instanceId === 'child' ? 'a' : 'b').repeat(64)
      const url = '/jarvis/api/system/' + instanceId + '/artifacts/ticket/@version/assignment/' + sha256 + '/' + path
      return { ticketId: 'ticket', assignmentId: 'assignment', instanceId, title: 'file.txt', version: { sha256, size: 100, path },
        url, downloadUrl: url + '?download=1' }
    }))
    const local = localLinks(store, 'parent', 'a1', base, 'blocked', artifacts)
    const delegated = delegatedSummary(store, 'parent', 'a1', base, 'completed', { artifacts, evidence_ref: 'verified' })
    for (const summary of [base + '\n\n' + local, delegated]) {
      const review = { id: 'review', summary, contextRef: 'ctx', evidenceRef: 'verified', at: 'today' }
      const projected = reviewView(store, 'parent', 'a1', review, 'router', false)!
      expect(JSON.stringify(projected.page).length).toBeLessThanOrEqual(3900)
      expect(projected.page.text).not.toContain('?download=1')
      const parsed = JSON.parse(projected.page.text)
      expect(parsed.summary).toBe(base)
      expect(parsed.generated.original).toBe('ticket/parent/review/review')
      expect(parsed.generated.artifacts).toHaveLength(4)
      expect(parsed.generated.artifacts.map((a: { instanceId: string; version: unknown }) => [a.instanceId, a.version]))
        .toEqual(artifacts.map(a => [a.instanceId, a.version]))
      expect(reviewView(store, 'parent', 'a1', review, 'worker', true)?.preferred.read).not.toBe(projected.preferred.read)
      expect(reviewView(store, 'parent', 'a1', { ...review, summary: summary + '!' }, 'router', false)).toBeUndefined()
      expect(reviewView(store, 'parent', 'another', review, 'router', false)).toBeUndefined()
    }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

it('indexes repeated attested file lists across pages without omitting evidence, arbitrary text or the latest instructions', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dispatch-history-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  try {
    const artifacts = Array.from({ length: 100 }, (_, n) => {
      const sha256 = 'a'.repeat(64), path = 'evidence/' + n + '.txt'
      const url = '/jarvis/api/system/team/artifacts/work/@version/launch/' + sha256 + '/' + path
      return { instanceId: 'team', ticketId: 'work', assignmentId: 'launch', version: { path, sha256, size: 12 },
        title: '验收 😀 ' + n, url, downloadUrl: url + '?download=1' }
    })
    const list = JSON.stringify(artifacts)
    const prose = '用户要求保留取消按钮 😀 {"artifacts":[{"url":"unchanged"}]} ' + artifacts[0]!.url
    const quoted = prose + list + '严禁删除。'
    const summary = delegatedSummary(store, 'ticket', 'prior', quoted, 'failed', { artifacts, evidence_ref: 'failed' })
    const review = { id: 'review', summary, contextRef: 'ctx', evidenceRef: 'failed', at: 'today' }
    const ticket = { id: 'ticket', assignments: [{ id: 'prior', state: 'ended' as const, createdAt: 'today', resultReviews: [review] }] }
    const previous = { ...history, previous_results: [review], previous_executions: [{ status: 'failed', summary: quoted }],
      inputs: [{ text: prose, id: 'new-constraint' }] }
    const { assignment, decoded } = encodeHistory(original, previous)
    const request = requestOf(assignment)
    request.taskContext!.handoff = artifacts.map(({ instanceId, ticketId, assignmentId, version }) => ({ instanceId, ticketId, assignmentId, version }))
    const catalogs = catalogLocators(store, ticket, decoded, request.taskContext!.handoff)
    expect(catalogs).toHaveLength(1)
    expect(catalogLocators(store, ticket, decoded, artifacts.slice(1))).toEqual([])
    expect(catalogLocators(store, { ...ticket, id: 'not-the-owner' }, decoded, artifacts)).toEqual([])
    const index = buildHistoryIndex(request, decoded, undefined, catalogs)!
    expect(JSON.stringify(index)).not.toContain(artifacts[0]!.url)
    const received = await receiveHistory(request, async query => historyPage(index, query), Date.now() + 5000, () => true)
    const restored = decodeHistory(request, received!, 0)!
    expect(restoreHistory(restored) === assignment).toBe(true)
    for (const role of ['preparation', 'router', 'worker'] as const) {
      const limit = role === 'preparation' ? 32000 : 4000
      const view = historyView(restored, { ...scope, role }, limit)!
      const read = (section: 'item' | 'view', handle: string) => {
        let text = '', offset: number | null = 0
        while (offset !== null) {
          const result = view.read({ section, handle, limit, offset })
          expect(JSON.stringify(result).length).toBeLessThan(role === 'router' ? 4096 : role === 'worker' ? 8192 : 212992)
          if (role === 'router') expect(JSON.stringify(result).length).toBeLessThanOrEqual(3900)
          text += result.text; offset = result.next_offset
        }
        return text
      }
      const serialized = read('view', view.handle)
      expect(serialized.length).toBeLessThan(assignment.length / 10)
      const projected = JSON.parse(serialized.slice(original.length + 2))
      expect(projected.inputs).toEqual(previous.inputs)
      expect(projected.remaining_work).toEqual(previous.remaining_work)
      const parts = projected.previous_results[0].summary.parts
      expect(parts[0]).toBe(prose)
      expect(parts[1]).toEqual(parts[3])
      expect(parts[1].file_count).toBe(100)
      const handle = parts[1].item.split('/').at(-1)
      const bytes = read('item', handle)
      expect(bytes === list).toBe(true)
      expect(parts.map((part: unknown) => typeof part === 'string' ? part : bytes).join('') === summary).toBe(true)
      expect(projected.previous_executions[0].status).toBe('failed')
      const other = historyView(restored, { ...scope, role, session: 'other' }, limit)!
      expect(() => other.read({ section: 'item', handle, limit, offset: 0 })).toThrow()
    }
    const corrupted = structuredClone(index)
    corrupted.entries[0]!.catalogs![0]!.prefix++
    expect(decodeHistory(request, corrupted, 0)).toBeUndefined()
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

it('references only byte-identical ancestor instructions in forwarded appends and always retains the full user update', () => {
  const request = requestOf('scope '.repeat(3000))
  const lineage = [{ parentInstanceId: 'parent', delegationId: request.delegationId, parentTicketId: 'ticket', parentAssignmentId: 'assignment',
    parentDecisionId: 'decision', childInstanceId: 'child', childTicketId: 'child-ticket', childAssignmentId: 'child-assignment',
    childDecisionId: 'child-decision', tools: ['read'], strength: 'explicit', scope: 'Read only', assignment: request.taskContext!.assignment }]
  for (const change of ['', ' Do not publish']) {
    const update = { id: 'update', text: 'Keep the original cancel action.', source: { human: false, source: 'delegation',
      meta: { delegationId: request.delegationId, taskContext: { ...request.taskContext, assignment: lineage[0]!.assignment + change } } } }
    const { assignment, decoded } = encodeHistory(original, { retry_guidance: 'Do not repeat actions', previous_results: [],
      previous_executions: [], inputs: [update] })
    const child = DelegationRequestSchema.parse({ ...request, delegationId: 'next-hop', targetInstanceId: 'leaf',
      parentTicketId: 'child-ticket', parentAssignmentId: 'child-assignment', parentDecisionId: 'child-decision', path: ['parent', 'child'],
      lineage, taskContext: { ...request.taskContext, assignment } })
    const rebuilt = decodeHistory(child, buildHistoryIndex(child, decoded)!, 1)!
    expect(restoreHistory(rebuilt) === assignment).toBe(true)
    const view = historyView(rebuilt, { ...scope, position: 1 }, 32000)
    if (change) { expect(view).toBeUndefined(); continue }
    const page = view!.read({ section: 'view', handle: view!.handle, offset: 0, limit: 32000 })
    expect(JSON.parse(page.text.slice(original.length + 2)).inputs[0]).toMatchObject({ text: update.text,
      source: { human: false, meta: { taskContext: { scope: 'Read only', assignment: { ancestor_index: 0 } } } } })
  }
})
