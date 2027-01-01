/** Session tool registration, role-scoped resource reads, and routing/settings tool contracts. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { reportRelay, resultRelay } from '../src/app/notices.ts'
import { mainTools, routerCanReply, type MainToolsHost } from '../src/app/tools/main.ts'
import { ScopedRouter } from '../src/app/scoped-router.ts'
import { TICKET_STATES, withReplySources } from '../src/app/cards.ts'
import { builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { key, UserError } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { RESOURCES } from '../src/app/resources.ts'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'
import { DelegationExecutor } from '../src/process-runtime/delegation-executor.ts'
import { delegatedSummary, localLinks, reviewView } from '../src/process-runtime/delegation-history.ts'
import { triggerMessage } from '../src/executor/dsh.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { IM_WORDS, NOTE_WORDS } from '../src/infra/text.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'
import { controlledNative } from './fixtures/native-ports.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ')
const read = (resource: string, page: { offset?: number; limit?: number } = {}) =>
  h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, ...page })

type Batch = { results: { resource: string; status: string; value?: Record<string, unknown> }[]
  next_offset: number | null; unread_resources: string[]; truncated: boolean }
const batch = (resources: string[], options: { limit?: number; offset?: number } = {}, session = h.runtime.masterId) =>
  h.runTool(session, 'orchestrator_read', { resources, ...options }) as Promise<Batch>

it('validates exclusive, unique batch URIs including legacy aliases and keeps single reads unchanged', async () => {
  for (const args of [{}, { resources: [] }, { resources: [' '] }, { resource: 'tickets', resources: ['triggers'] },
    { resources: ['tickets', 'tickets'] }, { resources: ['task/t', 'ticket/t'] },
    { resources: ['tickets', 'threads', 'triggers', 'decisions', 'prompts'] }]) {
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_read', args)).rejects.toThrow()
  }
  const names = ['tickets', 'threads', 'triggers', 'decisions']
  for (const resources of [names.slice(0, 1), names]) {
    const response = await batch(resources)
    expect(response).toEqual({ results: await Promise.all(resources.map(async resource =>
      ({ resource, status: 'ok', value: await read(resource) }))), truncated: false, unread_resources: [], next_offset: null })
    expect(JSON.stringify(response).length).toBeLessThanOrEqual(3900)
  }
  await expect(batch(names, { limit: 1 })).rejects.toThrow('limit too small')
})

it('authorizes each batch URI independently and redacts unrelated tickets, triggers and provider errors', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 核对材料'))
  const other = await h.acceptedTicket(feishu('2', '@bot unrelated-sensitive-marker'))
  const own = 'ticket/' + ticket.id
  const response = await batch([own, 'task/' + other.ticket.id, 'trigger/' + other.trigger.id, 'settings'], {}, sessionId)
  expect(response.results.map(item => item.status)).toEqual(['ok', 'error', 'error', 'error'])
  expect(response.results[0]!.value).toEqual(await h.runTool(sessionId, 'orchestrator_read', { resource: own }))
  expect(response.results[0]!.value).not.toHaveProperty('decision_id')
  expect(JSON.stringify(response)).not.toContain('unrelated-sensitive-marker')
  expect(response.results.slice(1).every(item => !('value' in item))).toBe(true)
  const missing = await batch([own + '/review/unknown', own])
  expect(missing.results.map(item => item.status)).toEqual(['error', 'ok'])
})

it('packs escaped text up to the combined cap, with independent lossless text and batch cursors', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 核对材料'))
  const raw = '😀"\\\n\u0001'.repeat(1400)
  h.runtime.engine.report(ticket.id, { state: 'progress', summary: raw })
  const names = [`ticket/${ticket.id}/result`, `ticket/${ticket.id}/inputs`]
  for (const limit of [700, 3900, 8000]) {
    const response = await batch(names, { limit })
    expect(JSON.stringify(response).length).toBeLessThanOrEqual(Math.min(limit, 3900))
    expect(response).toMatchObject({ truncated: true, next_offset: 1, unread_resources: names })
    expect((await batch(names, { offset: response.next_offset! })).results[0]?.resource).toBe(names[1])
    let page = response.results[0]!.value as { text: string; next_offset: number | null }
    let restored = page.text
    while (page.next_offset !== null) {
      expect(page.next_offset).toBe(restored.length)
      page = await read(names[0]!, { offset: page.next_offset, limit: 8000 }) as typeof page
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(3900)
      expect(page.text.isWellFormed()).toBe(true)
      restored += page.text
    }
    expect(restored).toBe(raw)
  }
})

it('keeps oversized ticket metadata and indivisible list rows readable, scoped and bound to one snapshot', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 核对文件'))
  const root = 'ticket/' + ticket.id
  const scope = 'long "scope" \n'.repeat(600)
  ticket.mandate.scope = scope
  ticket.assignments[0]!.resultReviews = Array.from({ length: 45 }, (_, i) =>
    ({ id: 'r' + i, at: 'now', contextRef: 'ctx', evidenceRef: 'evidence-' + i, summary: 'version ' + i }))
  h.runtime.store.tickets.save(ticket)
  const details = await read(root)
  expect(details).toMatchObject({ truncated: true, assignments_covered: 0, all_assignments_included: false,
    assignments: { next_resource: root + '/assignments', next_offset: 0 } })
  const list = await read(root + '/assignments')
  const restore = async (uri: string) => {
    let text = '', offset: number | null = 0
    while (offset !== null) {
      const page = await read(uri, { offset })
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(3900)
      text += page.text
      offset = page.next_offset as number | null
    }
    return JSON.parse(text)
  }
  expect((await restore(String(details.read))).scope).toBe(scope)
  expect((await restore(String(list.read))).items[0].result_reviews).toHaveLength(45)
  await expect(h.runTool(sessionId, 'orchestrator_read', { resource: details.read })).rejects.toThrow(/changed/)
  ticket.mandate.scope += ' changed'
  h.runtime.store.tickets.save(ticket)
  await expect(read(String(details.read))).rejects.toThrow(/changed/)
})

it('batches a small ticket and its complete review, preserves raw paging and suppresses private Worker inputs', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 核对文件'))
  const root = 'ticket/' + ticket.id, assignment = ticket.assignments[0]!
  const review = { id: 'review', contextRef: 'context', evidenceRef: 'evidence', at: 'now', summary: 'Verified' }
  assignment.resultReviews = [review]
  ticket.inputs.push({ kind: 'text', id: 'first', text: 'Keep both files', at: 'today' },
    { kind: 'worker-help', id: 'private', answer: { id: 'private', revision: 1, text: 'private-answer' }, at: 'today' })
  h.runtime.store.tickets.save(ticket)
  const uri = root + '/review/review', raw = JSON.stringify({ ticket_id: ticket.id, assignment_id: assignment.id, ...review })
  for (const session of [h.runtime.masterId, sessionId]) {
    const response = await batch([root, uri], {}, session)
    expect(JSON.stringify(response).length).toBeLessThanOrEqual(3900)
    expect(JSON.stringify(response)).not.toContain('private-answer')
    const coverage = { assignments_covered: 1, assignments_total: 1, inputs_covered: 1, inputs_total: 1,
      all_inputs_included: true, all_assignments_included: true }
    expect(response).toMatchObject({ truncated: false, results: [
      { resource: root, status: 'ok', value: coverage },
      { resource: uri, status: 'ok', value: { next_offset: null, text: raw, dossier: { ...coverage,
        goal: { text: trigger.text, scope: ticket.mandate.scope }, evidence_ref: 'evidence', summary: 'Verified', delta: null } } },
    ] })
  }
  expect(await read(uri, { offset: 0 })).toEqual({ resource: uri, text: raw, total_chars: raw.length, offset: 0, next_offset: null })
  expect(await read(uri, { limit: 5 })).toEqual({ resource: uri, text: raw.slice(0, 5), total_chars: raw.length, offset: 0, next_offset: 5,
    next_resource: expect.stringMatching(new RegExp('^' + uri + '/v/[a-f0-9]{32}$')) })
})

it('lists only incomplete origin previews as unread until the batch also returns their full triggers', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 核对'))
  const short = { ...feishu('2', '@bot 完整消息'), text: 'a'.repeat(160) }
  const long = { ...feishu('3', '@bot 长消息'), text: 'b'.repeat(160) + '这部分须读原文' }
  for (const source of [short, long]) {
    h.runtime.store.triggers.save(source)
    ticket.origin.triggerIds.push(source.id)
  }
  h.runtime.store.tickets.save(ticket)
  const root = 'ticket/' + ticket.id, uri = 'trigger/' + long.id
  for (const session of [h.runtime.masterId, sessionId]) {
    const card = await batch([root], {}, session)
    expect(JSON.stringify(card).length).toBeLessThanOrEqual(3900)
    expect(card).toMatchObject({ truncated: true, next_offset: null, unread_resources: [uri] })
    expect(JSON.stringify(card)).not.toContain('这部分须读原文')
    const complete = await batch([root, 'event/' + long.id], {}, session)
    expect(JSON.stringify(complete).length).toBeLessThanOrEqual(3900)
    expect(complete).toMatchObject({ truncated: false, unread_resources: [], results: [
      { status: 'ok' }, { status: 'ok', value: { text: long.text, next_offset: null } },
    ] })
  }
})

it('clears a complete ticket card from the review batch even without a card next_offset', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 核对'))
  ticket.attention = { id: 'question', question: 'Which version?' }
  ticket.assignments[0]!.resultReviews = [{ id: 'r', at: 'now', evidenceRef: 'e', contextRef: 'c', summary: 'done' }]
  h.runtime.store.tickets.save(ticket)
  const root = 'ticket/' + ticket.id, uri = root + '/review/r'
  expect(await read(uri)).toMatchObject({ truncated: true, unread_resources: [root], next_offset: null })
  for (const names of [[root, uri], [uri, root.replace('ticket/', 'task/')]]) {
    const response = await batch(names)
    expect(JSON.stringify(response).length).toBeLessThanOrEqual(3900)
    expect(response).toMatchObject({ truncated: false, unread_resources: [], next_offset: null })
    const card = response.results.find(item => item.resource !== uri)!.value
    expect(card).toMatchObject({ all_assignments_included: true, all_inputs_included: true })
    expect(card).not.toHaveProperty('next_offset')
    expect(response.results.find(item => item.resource === uri)!.value)
      .toMatchObject({ next_offset: null, truncated: false, unread_resources: [] })
  }
  ticket.inputs = Array.from({ length: 12 }, (_, i) => ({ kind: 'text', id: String(i), text: 'entry', at: 'now' }))
  h.runtime.store.tickets.save(ticket)
  const incomplete = await batch([uri, root])
  expect(incomplete).toMatchObject({ truncated: true, unread_resources: expect.arrayContaining([root, root + '/inputs']) })
})

it('rejects a raw review offset without a matching first page in the current session', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 核对'))
  const review = { id: 'r', at: 'now', evidenceRef: 'e', contextRef: 'c', summary: 'verified' }
  const owner = ticket.assignments[0]!, uri = 'ticket/' + ticket.id + '/review/r'
  owner.resultReviews = [review]
  h.runtime.store.tickets.save(ticket)
  await expect(read(uri, { offset: 1 })).rejects.toThrow(/offset 0|next_resource/i)
  const first = await read(uri, { offset: 0, limit: 12 })
  await expect(h.runTool(sessionId, 'orchestrator_read', { resource: uri, offset: 12 })).rejects.toThrow(/offset 0|next_resource/i)
  const tail = await read(uri, { offset: 12 })
  expect(String(first.text) + tail.text).toBe(JSON.stringify({ ticket_id: ticket.id, assignment_id: owner.id, ...review }))
  expect((await read(String(first.next_resource), { offset: 12 })).text).toBe(tail.text)
})

it('keeps the previous raw review cursor when the batch budget drops the changed review', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 核对'))
  const root = 'ticket/' + ticket.id, uri = root + '/review/r'
  const review = { id: 'r', at: 'now', evidenceRef: 'e', contextRef: 'c', summary: '' }
  ticket.assignments[0]!.resultReviews = [review]
  const save = (letter: string) => {
    review.summary = letter.repeat(5000)
    h.runtime.store.tickets.save(ticket)
  }
  save('a')
  const droppedCold = await batch([root + '/inputs', uri], { limit: 500 })
  expect(droppedCold.unread_resources).toEqual([uri])
  await expect(read(uri, { offset: 300 })).rejects.toThrow(/offset 0|next_resource/i)
  const first = await read(uri, { offset: 0, limit: 300 })
  save('b')
  const dropped = await batch([root + '/inputs', uri], { limit: 500 })
  expect(JSON.stringify(dropped).length).toBeLessThanOrEqual(500)
  expect(dropped).toMatchObject({ results: [{ resource: root + '/inputs', status: 'ok' }],
    truncated: true, next_offset: 1, unread_resources: [uri] })
  await expect(read(uri, { offset: 300 })).rejects.toThrow(/stale|changed/i)
  await expect(batch([uri, root + '/review/missing'])).rejects.toThrow(/unavailable/)
  await expect(read(uri, { offset: 300 })).rejects.toThrow(/stale|changed/i)
  save('a')
  expect((await read(uri, { offset: 300, limit: 10 })).text).toBe('a'.repeat(10))
  save('b')
  const returned = await batch([uri])
  const page = returned.results[0]!.value!
  expect(JSON.stringify(returned).length).toBeLessThanOrEqual(3900)
  expect(page.next_resource).not.toBe(first.next_resource)
  expect(page.next_offset).toBeGreaterThan(0)
  const offset = Number(page.next_offset)
  expect((await read(uri, { offset })).text).toBe((await read(String(page.next_resource), { offset })).text)
})

it('binds the continuation when only the batch envelope makes a complete review partial', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 核对'))
  const owner = ticket.assignments[0]!, uri = 'ticket/' + ticket.id + '/review/r'
  const review = { id: 'r', at: 'now', evidenceRef: 'e', contextRef: 'c', summary: 'x'.repeat(850) }
  owner.resultReviews = [review]
  h.runtime.store.tickets.save(ticket)
  const complete = await read(uri)
  expect(complete.next_offset).toBeNull()
  const limit = JSON.stringify(complete).length - 1
  const packed = await batch([uri], { limit })
  expect(JSON.stringify(packed).length).toBeLessThanOrEqual(Math.min(3900, limit))
  const page = packed.results[0]!.value!
  expect(page.next_resource).toMatch(new RegExp('^' + uri + '/v/[a-f0-9]{32}$'))
  expect(page.next_offset).toBe(String(page.text).length)
  const tail = await read(String(page.next_resource), { offset: Number(page.next_offset) })
  expect(String(page.text) + tail.text).toBe(complete.text)
  // Even a same-length change invalidates this cursor.
  review.summary = 'y'.repeat(850)
  h.runtime.store.tickets.save(ticket)
  await expect(read(String(page.next_resource), { offset: Number(page.next_offset) })).rejects.toThrow(/stale/i)
})

it('removes complete sibling reviews from batch unread resources while retaining partial siblings', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 核对'))
  const owner = ticket.assignments[0]!
  owner.resultReviews = ['a', 'b'].map(id => ({ id, at: 'now', evidenceRef: id, contextRef: id, summary: id }))
  h.runtime.store.tickets.save(ticket)
  const uris = owner.resultReviews.map(review => 'ticket/' + ticket.id + '/review/' + review.id)
  expect(await read(uris[0]!)).toMatchObject({ unread_resources: [uris[1]], truncated: true })
  for (const names of [uris, [uris[1]!.replace('ticket/', 'task/'), uris[0]!]]) {
    const complete = await batch(names)
    expect(JSON.stringify(complete).length).toBeLessThanOrEqual(3900)
    expect(complete.results.map(item => item.value?.next_offset)).toEqual([null, null])
    expect(complete).toMatchObject({ unread_resources: [], truncated: false, next_offset: null })
    for (const item of complete.results) expect(item.value).toMatchObject({ unread_resources: [], truncated: false })
  }
  owner.resultReviews[1]!.summary = 'x'.repeat(5000)
  h.runtime.store.tickets.save(ticket)
  const partial = await batch(uris)
  expect(JSON.stringify(partial).length).toBeLessThanOrEqual(3900)
  expect(partial).toMatchObject({ unread_resources: [uris[1]], truncated: true })
})

async function localArtifactReview() {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 核对本地文件'))
  const store = h.runtime.store, owner = ticket.assignments[0]!, prefix = 'Original "report"\n原始证据'
  const artifacts = Array.from({ length: 8 }, (_, n) => {
    const path = 'files/' + 'a'.repeat(130) + '-' + n + '.txt', bundle = 'f'.repeat(64)
    const version = { path, size: 100 + n, sha256: String(n).repeat(64), bundle }
    const url = '/jarvis/api/system/local/artifacts/' + ticket.id + '/@version/' + owner.id + '/' + bundle + '/' + path
    return { instanceId: 'local', ticketId: ticket.id, assignmentId: owner.id, title: 'File "' + n + '"', version,
      url, downloadUrl: url + '?download=1' }
  })
  const summary = prefix + '\n\n' + localLinks(store, ticket.id, owner.id, prefix, 'ready', artifacts)
  return { ticket, sessionId, store, owner, prefix, artifacts, summary }
}

it('rejects an eight-artifact review continuation after resolveResultReview changes its original JSON', async () => {
  const { ticket, sessionId, owner, summary, artifacts } = await localArtifactReview()
  const engine = h.runtime.engine
  const review = engine.stageResultReview(ticket.id, owner.id, 'proof', summary)
  const uri = 'ticket/' + ticket.id + '/review/' + review.id
  const first = await read(uri, { offset: 0, limit: 8000 })
  expect(first.next_resource).toMatch(new RegExp('^' + uri + '/v/[a-f0-9]{32}$'))
  const cursor = String(first.next_resource)
  const dossier = await read(uri)
  expect(dossier.next_resource).toBe(cursor)
  const next = await read(cursor, { offset: Number(first.next_offset), limit: 8000 })
  expect(next.next_resource).toBe(cursor)
  for (const page of [first, dossier, next]) expect(JSON.stringify(page).length).toBeLessThanOrEqual(3900)
  expect(next.next_offset).toBeGreaterThan(Number(first.next_offset))
  await expect(h.runTool(sessionId, 'orchestrator_read', { resource: cursor, offset: first.next_offset })).rejects.toThrow(/stale|changed/i)
  await expect(read(cursor + '/extra')).rejects.toThrow()
  engine.resolveResultReview(ticket.id, owner.id, review.id, { kind: 'accept', summary: 'verified' })
  await expect(read(cursor, { offset: Number(next.next_offset) })).rejects.toThrow(/stale|changed/i)
  await expect(read(uri, { offset: Number(next.next_offset) })).rejects.toThrow(/stale|changed/i)
  expect((await batch([cursor])).results[0]).toMatchObject({ status: 'error' })
  let text = '', page = await read(uri, { offset: 0 })
  expect(page.next_resource).not.toBe(cursor)
  for (;;) {
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(3900)
    expect(page.offset).toBe(text.length)
    text += page.text
    if (page.next_offset === null) break
    expect(page.next_offset).toBe(text.length)
    page = await read(String(page.next_resource), { offset: text.length })
  }
  const record = JSON.parse(text)
  expect(record.decision).toMatchObject({ kind: 'accept', summary: 'verified' })
  expect(record.generated.artifacts.map((item: { version: unknown }) => item.version)).toEqual(artifacts.map(item => item.version))
})

it('pages all eight structured local artifact versions when the signed review exceeds the Router budget', async () => {
  const { ticket, store, owner, prefix, artifacts, summary } = await localArtifactReview()
  const review = { id: 'local', at: 'now', evidenceRef: 'evidence', contextRef: 'context', summary }
  owner.resultReviews = [review]
  store.tickets.save(ticket)
  const uri = 'ticket/' + ticket.id + '/review/local'
  expect(reviewView(store, ticket.id, owner.id, review, h.runtime.masterId, false)).toBeUndefined()
  const dossier = await read(uri)
  expect(JSON.stringify(dossier).length).toBeLessThanOrEqual(3900)
  expect(dossier).toMatchObject({ dossier: { artifacts_total: 8, has_verified_catalog: true },
    truncated: true, unread_resources: expect.arrayContaining([uri]) })
  let text = '', offset: number | null = 0
  const sizes = []
  while (offset !== null) {
    const page = await read(uri, { offset, limit: 8000 })
    sizes.push(JSON.stringify(page).length)
    expect(page.offset).toBe(text.length)
    expect(page).not.toHaveProperty('dossier')
    expect(String(page.text).length).toBeGreaterThan(0)
    text += page.text
    offset = page.next_offset as number | null
    if (offset !== null) expect(offset).toBe(text.length)
    else expect(page.total_chars).toBe(text.length)
  }
  expect(sizes.length).toBeGreaterThan(1)
  expect(Math.max(...sizes)).toBeLessThanOrEqual(3900)
  expect(text.slice(0, Number(dossier.next_offset))).toBe(dossier.text)
  const raw = JSON.parse(text)
  expect(raw).toMatchObject({ ...review, ticket_id: ticket.id, assignment_id: owner.id })
  expect(raw.generated?.artifacts).toHaveLength(8)
  expect(raw.generated.artifacts.map((item: { version: unknown }) => item.version)).toEqual(artifacts.map(item => item.version))
  expect(JSON.stringify({ ...raw, summary: prefix }).length).toBeGreaterThan(3900)
  // A modified copy of the same links has no attested version metadata.
  review.summary = 'changed ' + summary
  store.tickets.save(ticket)
  expect(await read(uri)).toMatchObject({ dossier: { has_verified_catalog: false, artifacts_total: 0 } })
  expect((await read(uri, { offset: 0 })).total_chars).toBe(JSON.stringify({ ticket_id: ticket.id, assignment_id: owner.id, ...review }).length)
})

it('compares attested artifact versions across reviews and rejects stale, cross-role and incomplete signed reads', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 验证文件版本'))
  const store = h.runtime.store, owner = ticket.assignments[0]!, root = 'ticket/' + ticket.id
  const make = (id: string, sha: string, count: number, prose: string) => {
    const artifacts = Array.from({ length: count }, (_, n) => {
      const path = 'file-' + n + '.txt', sha256 = sha.repeat(64)
      const url = '/jarvis/api/system/team/artifacts/example/@version/run/' + sha256 + '/' + path
      return { instanceId: 'team', ticketId: 'example', assignmentId: 'run', title: path, version: { path, sha256, size: 7 },
        url, downloadUrl: url + '?download=1' }
    })
    return { id, at: 'same-time', evidenceRef: 'proof-' + id, contextRef: 'ctx-' + id,
      summary: delegatedSummary(store, ticket.id, owner.id, prose, 'completed', { artifacts }) }
  }
  const previous = make('previous', 'a', 4, 'First delivery')
  const latest = make('latest', 'b', 15, '"\\\n😀'.repeat(2200))
  owner.resultReviews = [previous, latest]
  store.tickets.save(ticket)
  const signed = reviewView(store, ticket.id, owner.id, previous, h.runtime.masterId, false)!.preferred
  expect(await read(signed.read)).toMatchObject({ next_offset: null, original: root + '/review/previous' })
  for (const args of [{ offset: 1 }, { limit: signed.chars - 1 }])
    await expect(read(signed.read, args)).rejects.toThrow(/Incomplete or expired/)
  expect((await batch([signed.read], {}, sessionId)).results[0]?.status).toBe('error')
  const uri = root + '/review/latest', response = await read(uri)
  expect(JSON.stringify(response).length).toBeLessThanOrEqual(3900)
  expect(response).toMatchObject({ truncated: true, unread_resources: expect.arrayContaining([root + '/review/previous', uri]),
    dossier: { review_id: 'latest', evidence_ref: 'proof-latest', artifacts_total: 15,
      artifacts: expect.arrayContaining([expect.objectContaining({ version: { path: 'file-0.txt', size: 7, sha256: 'b'.repeat(64) } })]),
      delta: { previous_review_id: 'previous', summary_changed: true, context_changed: true, evidence_changed: true,
        versions_added: 15, versions_removed: 4 } } })
  let restored = String(response.text), offset = response.next_offset as number | null
  while (offset !== null) {
    expect(offset).toBe(restored.length)
    const page = await read(uri, { offset, limit: 8000 })
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(3900)
    expect(page).not.toHaveProperty('dossier')
    restored += page.text
    offset = page.next_offset as number | null
  }
  expect(restored).toBe(JSON.stringify({ ticket_id: ticket.id, assignment_id: owner.id, ...latest }))
  previous.contextRef = 'changed'
  store.tickets.save(ticket)
  await expect(read(signed.read)).rejects.toThrow(/expired/)
  expect((await batch([signed.read, root + '/inputs'])).results.map(item => item.status)).toEqual(['error', 'ok'])
})

it('reads the lists, a ticket, a decision, the settings, the prompts and the models as resources', async () => {
  const { ticket, trigger } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.acceptedTicket(feishu('2', '@bot 再修一个'))
  const tickets = await read('tickets', { limit: 1 })
  expect(tickets).toEqual({ items: [expect.objectContaining({ ticket_id: expect.any(String), state: 'working' })], next_offset: 1 })
  expect(await read('tickets', { offset: 1 })).toMatchObject({ items: [expect.objectContaining({ ticket_id: ticket.id })], next_offset: null })
  const triggers = await read('triggers') as { items: { trigger_id: string }[] }
  expect(triggers.items.map(item => item.trigger_id)).toEqual([expect.any(String), trigger.id])
  expect(await read('threads')).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ tickets: [ticket.id] })]) })
  const decisions = await read('decisions') as { items: { decision_id: string; read: string }[] }
  const accepted = expect.objectContaining({ kind: 'accept', ticket_id: ticket.id, trigger_ids: [trigger.id], read: expect.stringMatching(/^decision\//) })
  expect(decisions.items).toContainEqual(accepted)
  expect(await read(decisions.items.at(-1)!.read)).toMatchObject({ kind: 'accept', ticket_id: ticket.id, mandate: { strength: 'explicit' } })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ ticket_id: ticket.id, state: 'working', directory: ticket.execution!.directory,
    trigger_id: trigger.id, assignments: { items: [expect.objectContaining({ state: 'running' })] }, assignment: `ticket/${ticket.id}/assignment` })
  // The settings name each block's revision and hold the small blocks; a block reads whole by the name a save takes.
  const settings = await read('settings')
  expect(settings).toMatchObject({ eval: { value: { mode: 'auto' } }, policy: { revision: expect.any(Number), allowed: { feishu: 1, github: 1 }, read: 'settings/policy' },
    pause: { value: { paused: false } }, sources: expect.arrayContaining([expect.objectContaining({ id: 'github', read: 'settings/source:github' })]) })
  expect(JSON.stringify(settings)).not.toContain('ou_alice')
  for (const block of ['policy', 'eval', 'executor', 'pause', 'source:github']) {
    const page = await read(`settings/${block}`) as { text: string }
    expect(JSON.parse(page.text)).toEqual({ block, revision: h.runtime.store.blockRevision(block as 'policy'), value: h.runtime.settings.block(block).value })
  }
  expect(JSON.parse((await read('settings/policy') as { text: string }).text).value.sources.feishu.allowed).toEqual([{ id: 'ou_alice', name: 'Alice' }])
  await expect(read('settings/source:retired')).rejects.toThrow('Unknown settings block')
  const skills = { built_in: ['dsh-superagent-feishu', 'dsh-superagent-github'], team: [] }
  expect(await read('prompts')).toMatchObject({ revision: 0, read: 'prompts/0', skills, items: [expect.objectContaining({ revision: 0 })], next_offset: null })
  const models = [{ id: 'm1', name: 'One' }, { id: 'm2', name: 'Two' }]
  const catalog = { default: { provider: 'p', model: 'm1' }, groups: [{ id: 'p', name: 'Provider', models }], failures: [] }
  Object.assign(h.controller, { modelCatalog: vi.fn(async () => catalog) })
  expect(await read('models')).toMatchObject({ providers: [{ id: 'p', count: 2, read: 'models/p' }], roles: expect.any(Object) })
  expect(await read('models/p', { limit: 1 })).toEqual({ items: [models[0]], next_offset: 1 })
  await expect(read('ticket')).rejects.toThrow('Unknown context resource')
  // A list page holds at most 50 items, the prompt history too.
  const config = h.runtime.prompts.current().config
  for (let revision = 0; revision < 51; revision++) h.runtime.prompts.save({ ...config, scope: `Scope ${revision}.` }, revision, 'panel')
  const revisions: number[] = []
  let offset: number | null = 0
  while (offset !== null) {
    const page = await read('prompts', { offset, limit: 8000 }) as { items: { revision: number }[]; next_offset: number | null }
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(3900)
    expect(page.items.length).toBeLessThanOrEqual(50)
    expect(page.items.length).toBeGreaterThan(0)
    revisions.push(...page.items.map(item => item.revision))
    offset = page.next_offset
    if (offset !== null) expect(offset).toBe(revisions.length)
  }
  expect(revisions).toEqual(Array.from({ length: 52 }, (_, i) => 51 - i))
})

it('lists in prompts the built-in parts whose text changed since the team overrode them, and the built-in parts in prompts/defaults', async () => {
  const read = (resource: string, offset = 0) => h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, offset, limit: 8000 })
  expect(await read('prompts')).not.toHaveProperty('default_changed')
  // An override edited from the built-in text of an earlier version.
  h.runtime.prompts.save({ ...defaultPrompts(), overrides: { 'runtime/dispatch': { text: '## dispatch\nOurs.', base: 'earlier' } } }, 0, 'panel')
  expect(await read('prompts')).toMatchObject({ default_changed: ['runtime/dispatch'] })
  // A text page at a time, which the whole text joins.
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await read('prompts/defaults', offset) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  const defaults = JSON.parse(text) as { parts: Record<string, string> }
  expect(defaults.parts).toEqual(Object.fromEntries(Object.entries(builtInParts()).map(([key, part]) => [key, part.text])))
})

it('saves with the prompt save tool an override without its base, refuses a part no version has, and drops a removed one read back', async () => {
  const save = (overrides: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save',
    { config: { ...defaultPrompts(), overrides }, baseRevision: h.runtime.prompts.current().revision })
  await expect(save({ constructor: { text: 'x' } })).rejects.toThrow(new UserError('unknownPromptPart', { part: 'constructor' }))
  await save({ 'runtime/dispatch': { text: '## dispatch\nOurs.' } })
  const dispatch = { text: '## dispatch\nOurs.', base: builtInBase(builtInParts()['runtime/dispatch'].text) }
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The saved version overrides a part this version no longer has: saving back the configuration as read drops it.
  const { revision } = h.runtime.prompts.current(), read = { ...defaultPrompts(), overrides: { 'runtime/dispatch': dispatch,
    'runtime/retired': { text: 'Old.', base: 'b' } } }
  h.runtime.store.set(KV.prompts.version(revision + 1), { revision: revision + 1, previousRevision: revision, savedAt: '', source: 'panel', config: read })
  h.runtime.store.set(KV.prompts.revision, revision + 1)
  await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config: read, baseRevision: revision + 1 })
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The tool describes the overrides once, in its schema.
  const tool = h.tools.get(h.runtime.masterId)!.get('orchestrator_prompts_save') as unknown as { description: string }
  expect(tool.description).not.toContain('overrides')
})

it('keeps the main Session\'s resources from an Executor Session, which lists only its own', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  for (const resource of ['tickets', 'triggers', 'threads', 'decisions', 'settings', 'prompts', 'models']) {
    await expect(h.runTool(sessionId, 'orchestrator_read', { resource })).rejects.toThrow('belongs to the main Session')
  }
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}` })).toMatchObject({ ticket_id: ticket.id })
  type Registered = { description: string; parameters: { properties: { resource: { description: string } } } }
  const registered = h.tools.get(sessionId)!.get('orchestrator_read') as unknown as Registered
  const offered = registered.description + registered.parameters.properties.resource.description
  for (const { name, executor } of RESOURCES) expect(offered.includes(`${name}:`), name).toBe(!!executor)
  expect(offered).not.toMatch(/preview/i)
})

it('returns already_pending without another delivery or waiting notice and keeps new evidence visible', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 核对版本'))
  const current = () => h.runtime.store.tickets.get(ticket.id)!
  const ask = () => h.runTool(h.runtime.masterId, 'orchestrator_ticket_request_status', { ticket_id: ticket.id })
  const waiting = h.runtime.engine.report(ticket.id, { state: 'waiting', summary: 'No result yet' })
  const notice = resultRelay(waiting, 'waiting', 'No result yet')
  const [first, duplicate] = await Promise.all([ask(), ask()])
  expect(first).toMatchObject({ reason: 'Asked the worker for a status report' })
  expect(duplicate).toMatchObject({ already_pending: true, ticket: { ticket_id: ticket.id } })
  await h.runtime.idle()
  expect(current().undelivered).toEqual([])
  expect(await ask()).toMatchObject({ already_pending: true })
  expect(current().inputs.filter(input => input.id.startsWith('status:'))).toHaveLength(1)
  expect(resultRelay(current(), 'waiting', 'No result yet').id).toEqual(notice.id)
  const unchanged = h.runtime.engine.report(ticket.id, { state: 'waiting', summary: 'No result yet' })
  expect(resultRelay(unchanged, 'waiting', 'No result yet').id).toEqual(notice.id)
  expect(await ask()).toMatchObject({ already_pending: true })
  h.step(sessionId)
  await Promise.resolve()
  expect(current().assignments[0]!.execution?.probe?.entered).toBe(true)
  const next = h.runtime.engine.report(ticket.id, { state: 'waiting', summary: 'Checked a new revision' })
  expect(resultRelay(next, 'waiting', 'Checked a new revision').id).not.toBe(notice.id)
  expect(await ask()).toMatchObject({ reason: 'Asked the worker for a status report' })
  expect(current().inputs.filter(input => input.id.startsWith('status:'))).toHaveLength(2)
})

it('does not announce completion for a late status response to a blocked worker', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 查看进度'))
  const { engine, store } = h.runtime
  engine.report(ticket.id, { state: 'progress', summary: 'Implementing' })
  expect(engine.requestStatus(ticket.id)).toBe(true)
  await h.runtime.idle()
  engine.report(ticket.id, { state: 'blocked', summary: 'Need a decision', question: 'Which version?' })
  h.step(sessionId)
  await Promise.resolve()
  expect(store.tickets.get(ticket.id)!.assignments[0]!.execution?.probe?.entered).toBe(true)
  const result = await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Late status' })
  expect(result).toMatchObject({ reported: false, notification: 'internal_only' })
  expect(result).not.toHaveProperty('terminal_completion')
  await h.runtime.idle()
  expect(store.tickets.get(ticket.id)!.attention?.question).toBe('Which version?')
  expect(relaysOf('worker_report')).toHaveLength(0)
})

it('reports failed delivery instead of telling the Router a status request is still pending', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 查看进度'))
  const { engine } = h.runtime
  engine.report(ticket.id, { state: 'waiting', summary: 'idle' })
  expect(engine.requestStatus(ticket.id)).toBe(true)
  engine.deliveryFailed(ticket.id, ticket.assignments[0]!.id, 'delivery unavailable')
  const result = await h.runTool(h.runtime.masterId, 'orchestrator_ticket_request_status', { ticket_id: ticket.id })
  expect(result).not.toHaveProperty('already_pending')
  expect(result).toMatchObject({ ticket: { state: 'person/delivery' }, reason: expect.stringMatching(/delivery failed/i) })
  expect(h.runtime.store.tickets.get(ticket.id)!.inputs.filter(item => item.id.startsWith('status:'))).toHaveLength(1)
})

it('answers every routing tool in one shape: the decision it recorded, why, and the ticket card', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const card = expect.objectContaining({ ticket_id: ticket.id })
  const run = (name: string, args: unknown) => h.runTool(h.runtime.masterId, name, args)
  const route = async (item: Record<string, unknown>) => ((await run('orchestrator_route', { decisions: [item] })).results as unknown[])[0]
  const other = feishu('3', '@bot 顺便看看这个')
  h.runtime.receive(other); await h.runtime.idle()
  expect(await route({ kind: 'attach', ticket_id: ticket.id, trigger_id: other.id })).toEqual({ trigger_id: other.id, kind: 'attach',
    reason: expect.any(String), ticket: card })
  const status = await run('orchestrator_ticket_request_status', { ticket_id: ticket.id })
  expect(status).toEqual({ reason: 'No status request is available for this ticket right now. Nothing was sent.', ticket: card })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'The build broke.' })
  expect(await run('orchestrator_ticket_retry', { ticket_id: ticket.id })).toEqual({ reason: 'Started a new assignment', ticket: card })
  const chatter = feishu('4', '@bot 谢谢')
  h.runtime.receive(chatter); await h.runtime.idle()
  expect(await route({ kind: 'ignore', trigger_id: chatter.id, reason: 'thanks' })).toEqual({ trigger_id: chatter.id, kind: 'ignore', decision: 'ignore',
    reason: 'thanks' })
  // A stop needs the person's stop message, which the gate judges; the ticket keeps the reason given.
  await expect(run('orchestrator_route', { decisions: [{ kind: 'stop', ticket_id: ticket.id, reason: 'Not needed after all' }] })).rejects.toThrow()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  const request = feishu('5', '@bot 不用修了')
  h.runtime.receive(request); await h.runtime.idle()
  const stopped = await route({ kind: 'stop', ticket_id: ticket.id, trigger_id: request.id, reason: 'Not needed after all' }) as { ticket: { state: string } }
  const ended = expect.objectContaining({ by: 'human', reason: 'Not needed after all' })
  expect(stopped).toEqual({ trigger_id: request.id, kind: 'stop', decision: 'stop', reason: 'Not needed after all',
    ticket: expect.objectContaining({ ticket_id: ticket.id, state: 'stopped', ended }) })
  expect(TICKET_STATES).toContain(stopped.ticket.state)
})

it('routes several triggers in one call, in order, and answers a refused or failed item without undoing the others', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const thanks = feishu('2', '@bot 谢谢'), request = feishu('3', '@bot 另一个问题'), other = feishu('4', '@bot 顺便看看这个'), more = feishu('6', '@bot 还有这个')
  for (const trigger of [thanks, request, other, more]) h.runtime.receive(trigger)
  await h.runtime.idle()
  // One attach fails unexpectedly, as a busy database would.
  const attach = h.runtime.engine.attach.bind(h.runtime.engine)
  vi.spyOn(h.runtime.engine, 'attach').mockImplementation((ticketId, triggerId, note) => {
    if (triggerId === more.id) throw new Error('database is locked')
    return attach(ticketId, triggerId, note)
  })
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    // A stop without its ticket is refused, alone.
    { kind: 'stop', trigger_id: request.id },
    { kind: 'accept', trigger_id: request.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。' },
    { kind: 'attach', trigger_id: other.id, ticket_id: 'no-such-ticket' },
    { kind: 'attach', trigger_id: more.id, ticket_id: ticket.id },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Thanks only.' },
    { trigger_id: request.id, kind: 'stop', refused: 'stop needs ticket_id' },
    expect.objectContaining({ trigger_id: request.id, kind: 'accept', decision: 'accept', ticket: expect.objectContaining({ title: 'Other' }) }),
    { trigger_id: other.id, kind: 'attach', refused: 'Unknown ticket' },
    // An unexpected failure recorded nothing, which the item may be sent again for.
    { trigger_id: more.id, kind: 'attach', refused: 'Not recorded: database is locked; retry this item' },
  ])
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
})

it('refuses alone an item that lacks a field its kind needs or breaks a field\'s limit, naming the field, and ignores unused fields', async () => {
  const triggers = ['2', '3', '4', '5', '6'].map(id => feishu(id, `@bot 请求 ${id}`))
  for (const trigger of triggers) h.runtime.receive(trigger)
  await h.runtime.idle()
  const [a, b, c, d, e] = triggers.map(trigger => trigger.id) as [string, string, string, string, string]
  const accept = { kind: 'accept', title: 'Fix', acknowledgement: '收到。' }
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: a },
    { ...accept, trigger_id: b, worktree_name: 'one-two-three-four-five' },
    { ...accept, trigger_id: c, worktree_name: 'fix-c', note: words(NOTE_WORDS + 1) },
    { ...accept, trigger_id: d, worktree_name: 'fix-d', title: '' },
    // Fields of another kind, null or not, are left unread.
    { kind: 'ignore', trigger_id: e, reason: 'chat', ticket_id: null, title: null, note: null },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: a, kind: 'accept', refused: 'accept needs worktree_name' },
    { trigger_id: b, kind: 'accept', refused: expect.stringMatching(/^worktree_name: /) },
    { trigger_id: c, kind: 'accept', refused: expect.stringMatching(new RegExp(`^note: .*${NOTE_WORDS} words`)) },
    { trigger_id: d, kind: 'accept', refused: 'accept needs title' },
    { trigger_id: e, kind: 'ignore', decision: 'ignore', reason: 'chat' },
  ])
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('requires acknowledgement only for triggers with an external human channel while validating optional acknowledgements', async () => {
  const humanTrigger = feishu('90', '@bot 需要外部回复确认')
  h.runtime.receive(humanTrigger)
  await h.runtime.idle()
  const deniedHuman = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'accept', trigger_id: humanTrigger.id, title: 'Human request', worktree_name: 'human-ack-check' },
  ] }) as { results: Record<string, unknown>[] }
  expect(deniedHuman.results).toEqual([
    { trigger_id: humanTrigger.id, kind: 'accept', refused: 'accept needs acknowledgement' },
  ])

  const rootDir = mkdtempSync(join(tmpdir(), 'tools-delegation-ack-'))
  const workspace = join(rootDir, 'workspace')
  mkdirSync(workspace)
  const native = controlledNative()
  const runtime = createProcessRuntime({
    instanceId: 'child',
    organizationName: '研发管理部',
    brainName: '研发管理负责人',
    stateDir: join(rootDir, 'state'),
    workspace,
    model: { provider: 'fixture', model: 'fixture' },
    workerTools: ['read'],
    maxWorkers: 1,
    allowedParents: ['parent'],
  }, {
    async run(request) {
      await runtime.tool({
        sessionKey: request.sessionKey,
        role: request.role,
        requestId: request.requestId,
        name: 'delegation_prepare',
        args: { summary: 'Review delegated requirement.' },
      })
      return { status: 'complete', text: 'prepared' }
    },
    async cancel() {},
  }, { native: native.native })

  try {
    await runtime.delegation({
      sourceInstanceId: 'parent',
      request: {
        targetInstanceId: 'child',
        delegationId: 'delegation-optional-ack',
        commandId: 'submit-once',
        operation: 'submit',
        parentTicketId: 'parent-ticket',
        parentAssignmentId: 'parent-assignment',
        parentDecisionId: 'parent-decision',
        path: ['parent'],
        tools: ['read'],
        text: 'Inspect internal delegation acceptance without external acknowledgement.',
      },
    })
    const turn = await vi.waitFor(() => {
      const candidate = native.deliveries.find(item => item.text.startsWith('{') && JSON.parse(item.text).kind === 'candidate')
      if (!candidate) throw new Error('Waiting for delegation candidate')
      return candidate
    }, { timeout: 5000 })
    const triggerId = JSON.parse(turn.text).trigger_id as string
    const app = runtime['original'].runtime
    expect(app.store.triggers.get(triggerId)).toMatchObject({ source: 'delegation', human: false })
    expect(app.store.triggers.get(triggerId)?.channel).toBeUndefined()

    const oversized = await turn.tool('orchestrator_route', { decisions: [
      { kind: 'accept', trigger_id: triggerId, title: 'Delegated work', worktree_name: 'delegated-work', acknowledgement: words(IM_WORDS + 1) },
    ] }) as { results: Record<string, unknown>[] }
    expect(oversized.results).toEqual([
      { trigger_id: triggerId, kind: 'accept', refused: expect.stringMatching(/^acknowledgement: /) },
    ])
    expect(app.store.tickets.list()).toEqual([])

    const accepted = await turn.tool('orchestrator_route', { decisions: [
      { kind: 'accept', trigger_id: triggerId, title: 'Delegated work', worktree_name: 'delegated-work' },
    ] }) as { results: Record<string, unknown>[] }
    expect(accepted.results).toEqual([
      expect.objectContaining({ trigger_id: triggerId, kind: 'accept', decision: 'accept', ticket: expect.objectContaining({ title: 'Delegated work' }) }),
    ])
    expect(app.store.tickets.list()).toHaveLength(1)
    expect(app.store.receipts.waiting()).toEqual([])
    expect(app.store.db.prepare('SELECT count(*) AS count FROM outbox').get()).toEqual({ count: 0 })
    expect(native.errors).toEqual([])
  } finally {
    await runtime.close()
    rmSync(rootDir, { recursive: true, force: true })
  }
}, 15_000)

it('reports the exact name constraint before routing and accepts only one corrected ticket', async () => {
  const trigger = feishu('12', '@bot 核验版本')
  h.runtime.receive(trigger); await h.runtime.idle()
  const route = async (worktree_name: string) => {
    const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
      { kind: 'accept', trigger_id: trigger.id, title: 'Verify build', acknowledgement: '收到，核验版本。', worktree_name },
    ] }) as { results: { refused?: string; ticket?: { ticket_id: string } }[] }
    return results[0]!
  }
  for (const name of ['pr42-verify-build', '2-build', 'check-Build', 'check--build', 'check-a-b-c-d', 'a'.repeat(33)]) {
    const result = await route(name)
    expect(result.refused).toMatch(/^worktree_name: .*first word.*lowercase ASCII letters/)
    expect(result.refused).toContain('same turn')
    expect(result.refused).toContain('only worktree_name')
    expect(h.runtime.store.triggers.disposition(trigger.id)?.decisionId).toBeUndefined()
    expect(h.runtime.store.tickets.list()).toEqual([])
  }
  const accepted = await route('verify-pr42-build')
  expect(accepted.ticket?.ticket_id).toBeTruthy()
  expect((await route('verify-pr42-build')).ticket?.ticket_id).toBe(accepted.ticket!.ticket_id)
  expect(h.runtime.store.tickets.list()).toHaveLength(1)
})

it('decides a candidate\'s batch with its card\'s trigger: a second accept keeps the first, and no other decision contradicts it', async () => {
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  h.runtime.receive(first); h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accept = { kind: 'accept', worktree_name: 'retitle', acknowledgement: '收到。' }
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: first.id, title: 'Retitle' },
    { ...accept, trigger_id: second.id, title: 'Another title' },
    { kind: 'ignore', trigger_id: second.id, reason: 'chat' },
  ] }) as { results: { ticket?: { ticket_id: string } }[] }
  const ticketId = results[0]!.ticket!.ticket_id
  expect(results).toEqual([
    expect.objectContaining({ trigger_id: first.id, decision: 'accept' }),
    expect.objectContaining({ trigger_id: second.id, decision: 'accept', reason: `Already accepted as ${ticketId}; title and acknowledgement unchanged` }),
    { trigger_id: second.id, kind: 'ignore', refused: `Decided in this call with ${first.id}, whose Decision took its batch` },
  ])
  expect(h.runtime.store.tickets.get(ticketId)!.title).toBe('Retitle')
})

it('states each routing field\'s limit in its description, which the schema leaves to the item\'s check', () => {
  type Schema = { parameters: { properties: { decisions: { items: { properties: Record<string, { description?: string }> } } } } }
  const fields = (h.tools.get(h.runtime.masterId)!.get('orchestrator_route') as unknown as Schema).parameters.properties.decisions.items.properties
  const limits: Record<string, string[]> = { title: ['200 characters'], worktree_name: ['kebab-case', '32 characters', 'first word', 'lowercase ASCII letters'],
    acknowledgement: [`${IM_WORDS} words`], note: [`${NOTE_WORDS} words`, 'Never add implementation instructions'], reason: ['500 characters'] }
  for (const [field, phrases] of Object.entries(limits)) for (const phrase of phrases) expect(fields[field]!.description, field).toContain(phrase)
})

it('stops one follow-up for each ticket it reached, in one call', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const two = await h.acceptedTicket(feishu('3', '@bot 另一件事'))
  // The second ticket follows the first's thread too, so a person's stop there reaches both.
  h.runtime.engine.bindThread(two.ticket.id, { source: 'feishu', id: `${CHAT}:om_1` }, false)
  const stop = feishu('7', '都先停一下', { mentions: [], root_id: 'om_1' })
  h.runtime.receive(stop); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'stop', trigger_id: stop.id, ticket_id: one.ticket.id }, { kind: 'stop', trigger_id: stop.id, ticket_id: two.ticket.id }] }) as
    { results: Record<string, unknown>[] }
  expect(results.map(result => result.decision)).toEqual(['stop', 'stop'])
  expect([one, two].map(item => h.runtime.store.tickets.get(item.ticket.id)!.ended?.outcome)).toEqual(['stopped', 'stopped'])
})

it('ignores a proactive candidate from its card beside other decisions, marked so, and leaves accepting one to an assessment', async () => {
  const chat = feishu('2', '中午吃什么', { mentions: [] }), thanks = feishu('3', '@bot 谢谢'), proposal = feishu('4', '把标题改短一点', { mentions: [] })
  for (const trigger of [chat, thanks, proposal]) h.runtime.receive(trigger)
  await h.runtime.pump(); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: chat.id, reason: 'Lunch chat.' },
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    { kind: 'accept', trigger_id: proposal.id, title: 'Shorter title', worktree_name: 'short-title', acknowledgement: '收到。' },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: chat.id, kind: 'ignore', decision: 'ignore', reason: 'Ignored from its card, without a rule assessment; Lunch chat.' },
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Thanks only.' },
    { trigger_id: proposal.id, kind: 'accept', refused: expect.stringContaining('assess proactive candidates with orchestrator_eval') },
  ])
})

it('returns where a reply stands: sent, or dropped when its conversation can no longer receive it', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  const reply = (text: string) => h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text })
  expect(await reply('修好了。')).toEqual({ status: 'sent' })
  vi.mocked(Commands.prototype.lark).mockRejectedValue(new CliError('the message was withdrawn', 230011))
  expect(await reply('修好了，请看 PR。')).toEqual({ status: 'dropped' })
})

it('checks an acknowledgement against the IM word limit, not a character count', async () => {
  const trigger = feishu('1', '@bot 修一下回归')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accept = (acknowledgement: string) => h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix-regression', acknowledgement })
  await expect(accept(words(IM_WORDS + 1))).rejects.toThrow(`at most ${IM_WORDS} words`)
  expect(await accept(words(IM_WORDS))).toMatchObject({ decision: 'accept', ticket: { title: 'Fix' } })
})

it('saves a settings block by name, a Source\'s block with the Source\'s id', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const github = { config: h.runtime.store.settings().sources.github!.config, revision: h.runtime.store.blockRevision('source:github') }
  const off = { enabled: false, config: github.config }
  await expect(save({ block: 'source', value: off, revision: github.revision })).rejects.toThrow('source names the Source')
  await expect(save({ block: 'source:github', value: off, revision: github.revision })).rejects.toThrow()
  expect(await save({ block: 'source', source: 'github', value: off, revision: github.revision })).toMatchObject({ saved: true })
  expect(h.runtime.store.settings().sources.github?.enabled).toBe(false)
  expect(await save({ block: 'pause', value: { paused: true }, revision: 0 })).toEqual({ paused: true })
})

it('previews a prompt configuration without saving it, and saves one only against the revision it edits', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', args)
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  const preview = await save({ config, preview: true }) as { previews: { role: string; read: string }[] }
  expect(preview.previews.map(item => item.role)).toEqual(['orchestrator', 'worker'])
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await read(preview.previews[1]!.read, { offset, limit: 8000 }) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  expect(text).toContain('## Ticket scope\nFinish what was asked.')
  expect(h.runtime.prompts.current().revision).toBe(0)
  await expect(save({ config })).rejects.toThrow('baseRevision')
  expect(await save({ config, baseRevision: 0 })).toMatchObject({ revision: 1 })
})

it('releases the tools it registered for a Session once its agent is disposed, and leaves the other Sessions\' tools', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const worker = `worker-${ticket.id}`
  expect(h.tools.get(worker)!.size).toBeGreaterThan(0)
  h.ctx.emit('agent/disposed', { agent: h.agents.get(worker) } as never)
  expect([h.tools.get(worker)!.size, h.tools.get(h.runtime.masterId)!.size > 0]).toEqual([0, true])
  // Releasing again, as at shutdown, finds nothing left of it.
  h.ctx.emit('agent/disposed', { agent: h.agents.get(worker) } as never)
  expect(h.tools.get(worker)!.size).toBe(0)
})

it('reads a thread by the key cards show: its label, tickets, latest decisions and triggers, newest first, also for its own worker', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const key = `feishu:${CHAT}:om_1`
  const threads = await read('threads') as { items: { thread: string; label: string; read: string }[] }
  expect(threads.items[0]).toMatchObject({ thread: key, label: '@bot 修一下回归', read: `thread/${key}` })
  const thread = await read(`thread/${key}`)
  expect(thread).toMatchObject({ thread: key, label: '@bot 修一下回归', tickets: [expect.objectContaining({ ticket_id: ticket.id })],
    decisions: [expect.objectContaining({ kind: 'accept', ticket_id: ticket.id })], items: [expect.objectContaining({ trigger_id: trigger.id, read: `trigger/${trigger.id}` })],
    next_offset: null })
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `thread/${key}` })).toMatchObject({ thread: key })
  const elsewhere = feishu('5', '@bot 别的事', { chat_id: 'oc_other' })
  h.runtime.store.triggers.save(elsewhere)
  h.runtime.store.threads.save({ key: `feishu:oc_other:om_5`, ref: { source: 'feishu', id: 'oc_other:om_5' }, createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} })
  await expect(h.runTool(sessionId, 'orchestrator_read', { resource: 'thread/feishu:oc_other:om_5' })).rejects.toThrow('Unknown or inaccessible thread')
})

it('reads a ticket with the ids it is tied to, its reports by assignment, and its assignments and inputs a page at a time, each by the name its line gives or by its id', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const stored = h.runtime.store.tickets.get(ticket.id)!
  const at = (n: number) => `2026-10-05T00:${String(n).padStart(2, '0')}:00.000Z`
  const report = (n: number) => ({ state: 'progress' as const, summary: `Report ${n}: ${'checked the config and the build. '.repeat(46)}`.slice(0, 1500), at: at(n) })
  const assignments = [1, 2, 3, 4, 5, 6, 7].map(n => ({ ...stored.assignments[0]!, id: `a${n}`, state: n < 7 ? 'ended' as const : 'running' as const, report: report(n), createdAt: at(n) }))
  const inputs = Array.from({ length: 24 }, (_, n) => n === 23 ? { id: 'text:long', kind: 'text' as const, text: `Note: ${'check the margin on mobile as well. '.repeat(4)}`, at: at(n) }
    : n % 2 ? { id: `text:${n}`, kind: 'text' as const, text: `Note ${n}: check the margin.`, at: at(n) }
    : { id: `trigger:${n}`, kind: 'trigger' as const, triggerId: `trigger-${n}`, at: at(n) })
  h.runtime.store.tickets.save({ ...stored, assignments, inputs: [...stored.inputs, ...inputs] })
  type Page = { items: { read?: string; report: { read: string } }[]; next_resource?: string; next_offset?: number }
  const details = await read(`ticket/${ticket.id}`) as { inputs: Page; assignments: Page }
  expect(details).toMatchObject({ trigger_id: ticket.origin.triggerId, decision_id: ticket.decisionId, threads: [{ thread: `feishu:${CHAT}:om_1` }],
    inputs: { next_resource: `ticket/${ticket.id}/inputs`, next_offset: 10 }, assignments: { next_resource: `ticket/${ticket.id}/assignments`, next_offset: 3 } })
  expect([details.inputs.items.length, details.assignments.items.length]).toEqual([10, 3])
  // The earlier assignments read on, so a worker reaches every report it continues from.
  const earlier = await read(details.assignments.next_resource!, { offset: details.assignments.next_offset! }) as Page
  expect([earlier.items.map(item => (item as { id?: string }).id), earlier.next_offset]).toEqual([['a4', 'a3', 'a2'], 6])
  expect(await read(details.assignments.next_resource!, { offset: 6 })).toEqual({ next_offset: null,
    items: [expect.objectContaining({ id: 'a1', report: expect.objectContaining({ read: `ticket/${ticket.id}/report/a1` }) })] })
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}/report/a1` })).toMatchObject({ text: report(1).summary })
  expect(JSON.stringify(details).length).toBeLessThan(3000)
  const page = await read(details.inputs.items[0]!.read!) as { text: string }
  expect(page.text).toContain('check the margin on mobile as well.')
  // An Input also reads by the id it has on the ticket.
  expect(await read(`ticket/${ticket.id}/input/text:long`)).toMatchObject({ text: page.text })
  expect(await read(`ticket/${ticket.id}/inputs`, { offset: 20 })).toMatchObject({ items: expect.objectContaining({ length: 4 }), next_offset: null })
  expect(await read(details.assignments.items[0]!.report.read)).toMatchObject({ text: report(7).summary.slice(0, 4000) })
  vi.mocked(h.controller.inspect).mockResolvedValueOnce({ events: [{ type: 'assistant/message', data: { message: { role: 'assistant',
    content: [{ type: 'text', text: `I fixed the margin. ${'Details. '.repeat(20)}` }] } } }] } as never)
  const transcript = JSON.parse((await read(`ticket/${ticket.id}/transcript`) as { text: string }).text) as { preview: string; read: string }
  expect(transcript).toMatchObject({ preview: expect.stringMatching(/^I fixed the margin\./), read: `ticket/${ticket.id}/message/0` })
  expect(transcript.preview.length).toBeLessThanOrEqual(80)
})

it('reads a trigger once with the message it replies to and the messages around it on its thread, without the CI runs', async () => {
  const at = (minute: number) => `2026-10-06T00:0${minute}:00.000Z`
  const message = (id: string, minute: number, overrides: Record<string, unknown> = {}) => ({ ...feishu(id, `message ${id}`, { root_id: 'om_root', ...overrides }), at: at(minute) })
  const ci = (id: string, minute: number) => ({ ...message(id, minute), source: 'github', human: false, text: '{"check":"build"}', meta: { ci: true } })
  const asked = message('asked', 1), replying = message('reply', 3, { parent_id: 'om_asked' })
  for (const item of [message('root', 0, { root_id: undefined }), asked, ci('ci-1', 2), replying, ci('ci-2', 4), message('later', 5)]) h.runtime.store.triggers.save(item)
  const page = await read(`trigger/${replying.id}`)
  expect(page).toMatchObject({ trigger_id: replying.id, replied_to: { trigger_id: asked.id, read: `trigger/${asked.id}` },
    around: { before: { trigger_id: asked.id }, after: { trigger_id: feishu('later', '').id } }, text: 'message reply' })
  // The page holds the text once, and no pointer to itself.
  expect(page).not.toHaveProperty('preview')
  expect(page).not.toHaveProperty('read')
})

const relaysOf = (kind: string) => h.relays(h.runtime.masterId).filter(item => item.kind === kind)
const notices = () => h.agents.get(h.runtime.masterId)!.inject.mock.calls
  .map(([message]) => JSON.parse(message.content.map(block => block.type === 'text' ? block.text : '').join('')) as Record<string, unknown>)

it('shows a candidate with its thread\'s tickets open first, the tickets it reached, those its text names, and a short next step', async () => {
  const first = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const a = first.ticket
  // Requests on its thread reach its worker, which hands back what is not its own; the main Session then routes them.
  const handBack = async (id: string) => {
    await h.runTool(first.sessionId, 'orchestrator_trigger_handback', { trigger_id: id, reason: 'Another change.' })
    await h.runtime.pump(); await h.runtime.idle()
  }
  const second = feishu('2', '@bot 另一个问题', { root_id: 'om_1' })
  h.runtime.receive(second); await h.runtime.idle()
  await handBack(second.id)
  const b = (await h.route({ kind: 'accept', trigger_id: second.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。' })).ticket as
    { ticket_id: string }
  h.runtime.engine.stopTicket(b.ticket_id)
  // A follow-up reaches the live ticket without an Eval; handed back, its candidate shows where it went.
  const more = feishu('3', '@bot 还有按钮', { root_id: 'om_1' })
  h.runtime.receive(more); await h.runtime.idle()
  await handBack(more.id)
  const followup = relaysOf('candidate').at(-1)!
  expect((followup.related_tickets as { ticket_id: string }[]).map(card => card.ticket_id)).toEqual([a.id, b.ticket_id])
  expect(followup).toMatchObject({ tickets_total: 2, delivered_to: [a.id], thread: `feishu:${CHAT}:om_1` })
  expect(String(followup.next_action).length).toBeLessThanOrEqual(100)
  // A message elsewhere that names a pull request reads the tickets that follow it.
  const thread = { key: 'github:123', ref: { source: 'github', id: '123' }, createdAt: '', subscriptions: [a.id], correlated: [], pending: [], meta: {} }
  h.runtime.store.threads.save(thread)
  h.runtime.receive(feishu('4', '@bot 看看 #123 的进展')); await h.runtime.idle()
  expect(relaysOf('candidate').at(-1)).toMatchObject({ related_tickets: [], tickets_total: 0, referenced_tickets: [{ ticket_id: a.id }] })
})

it('rejects attachments in ordinary DSH and delivers a failed check as a ready report with its local path', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 验证修复并提交测试报告'))
  const tool = h.tools.get(sessionId)?.get('orchestrator_report')
  expect(tool).toHaveProperty('parameters.properties.summary')
  expect(tool).not.toHaveProperty('parameters.properties.artifacts')

  const path = 'reports/regression.md'
  const summary = `回归验证未通过，登录用例仍然失败。本地报告：${path}`
  const result = `ticket/${ticket.id}/result`
  await expect(h.runTool(sessionId, 'orchestrator_report', {
    state: 'ready', summary, artifacts: [{ path }],
  })).rejects.toThrow()
  await h.runtime.idle()
  expect(await read(result)).toMatchObject({ text: '' })
  expect(relaysOf('worker_report')).toHaveLength(0)

  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary })
  await h.runtime.idle()
  expect(await read(result)).toMatchObject({ text: summary })
  expect(relaysOf('worker_report')).toEqual([expect.objectContaining({ state: 'ready', summary, read: result })])
})

it('relays a worker\'s report with its ticket card and the start of its summary, and a question with the card alone', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Needs a decision.', human_action: 'Desktop too?' })
  await h.runtime.idle()
  expect(relaysOf('worker_attention').at(-1)).toEqual({ kind: 'worker_attention', state: 'progress', read: `ticket/${ticket.id}/result`,
    ticket: expect.objectContaining({ ticket_id: ticket.id, state: 'person/answer', attention: expect.objectContaining({ question: 'Desktop too?' }) }) })
  const summary = 'Done. ' + 'Evidence. '.repeat(100)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary, human_action: null })
  await h.runtime.idle()
  const report = relaysOf('worker_report').at(-1)!
  expect(report).toMatchObject({ ticket: { ticket_id: ticket.id, title: ticket.title }, trigger_id: trigger.id, state: 'ready', chars: summary.length,
    read: `ticket/${ticket.id}/result` })
  expect(String(report.summary)).toBe(summary.slice(0, 600))
  expect(report.ticket).not.toHaveProperty('preview')
  // The end of the ticket, which the ready report brought, comes with its card.
  expect(notices().at(-1)).toMatchObject({ ticket_ended: { ticket_id: ticket.id, state: 'completed' } })
})

it('tells the main Session of the settings, prompts, requeues and unsubscriptions others made, never of its own', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const evaluation = h.runtime.store.settings().eval
  await h.runtime.settings.save('eval', { ...evaluation, mode: 'observe' }, h.runtime.store.blockRevision('eval'), 'panel')
  await h.runtime.idle()
  expect(notices().at(-1)).toEqual({ settings_saved: 'eval', changed: ['eval.mode'], read: 'settings/eval' })
  const before = notices().length
  expect(await save({ block: 'eval', value: { ...evaluation, mode: 'auto' }, revision: h.runtime.store.blockRevision('eval') })).not.toHaveProperty('context_delivery')
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config, baseRevision: 0 })).not.toHaveProperty('context_delivery')
  await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const thanks = feishu('5', '@bot 谢谢')
  h.runtime.receive(thanks); await h.runtime.idle()
  await h.route({ kind: 'ignore', trigger_id: thanks.id, reason: 'thanks' })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_trigger_requeue', { trigger_id: thanks.id })).toEqual({ queued: true })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_thread_unsubscribe', { thread: `feishu:${CHAT}:om_1` })).toEqual({ removed: true, thread: `feishu:${CHAT}:om_1` })
  await h.runtime.idle()
  expect(notices().slice(before).filter(notice => !('ticket_ended' in notice))).toEqual([])
})

it('answers a policy sync with the counts and what changed, not the whole list', async () => {
  vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_bob', name: 'Bob' }], has_more: false })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_policy_sync', { source: 'feishu' })).toEqual({ source: 'feishu', allowed: 2, added: ['Bob'], removed: [] })
})

it('shows an Executor Session no id it cannot read: no Decision, no other ticket, no Trigger its ticket did not reach', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const another = feishu('2', '@bot 再修一个', { root_id: 'om_1' })
  h.runtime.receive(another); await h.runtime.idle()
  await h.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: another.id, reason: 'Another fix.' })
  const other = await h.acceptedTicket(another)
  const worker = (resource: string) => h.runTool(sessionId, 'orchestrator_read', { resource })
  const thread = await worker(`thread/feishu:${CHAT}:om_1`)
  expect(thread).not.toHaveProperty('tickets')
  expect(thread).not.toHaveProperty('decisions')
  for (const page of [thread, await worker(`ticket/${ticket.id}`), await worker(`trigger/${trigger.id}`)]) {
    const shown = JSON.stringify(page)
    expect(shown).not.toContain(ticket.decisionId)
    expect(shown).not.toContain(other.ticket.id)
  }
  expect(await read(`thread/feishu:${CHAT}:om_1`)).toMatchObject({ tickets: expect.arrayContaining([expect.objectContaining({ ticket_id: other.ticket.id })]),
    decisions: expect.arrayContaining([expect.objectContaining({ decision_id: ticket.decisionId })]) })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ decision_id: ticket.decisionId })
})

it('marks the threads a worker follows for context apart from those a Source bound its ticket to', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '12' }, true)
  await h.runTool(sessionId, 'orchestrator_thread_follow', { thread: 'github:9', reason: 'The Issue it fixes.' })
  const { threads } = await read(`ticket/${ticket.id}`) as { threads: { thread: string }[] }
  expect(threads).toEqual(expect.arrayContaining([{ thread: `feishu:${CHAT}:om_1` }, { thread: 'github:12', bound: true }, { thread: 'github:9', context: true }]))
  expect(threads).toHaveLength(3)
})

it('gives a worker the other messages of the request its ticket was accepted from, in its first message and on its ticket', async () => {
  // Pause while receiving two messages so they are evaluated as a single batch.
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  await h.runtime.receive(first); await h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: second.id, title: 'Retitle', worktree_name: 'retitle', acknowledgement: '收到。' })
  await h.runtime.idle()
  const ticket = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
  const other = ticket.origin.triggerIds.find(id => id !== ticket.origin.triggerId)!
  expect(ticket.origin.triggerIds).toHaveLength(2)
  const message = h.relays(`worker-${ticket.id}`)[0]!
  expect(message.batch).toEqual([expect.objectContaining({ trigger_id: other, preview: expect.any(String), read: `trigger/${other}` })])
  const page = await h.runTool(`worker-${ticket.id}`, 'orchestrator_read', { resource: `ticket/${ticket.id}` })
  expect(page).toMatchObject({ batch: [{ trigger_id: other, read: `trigger/${other}` }] })
  expect(await h.runTool(`worker-${ticket.id}`, 'orchestrator_read', { resource: `trigger/${other}` })).toMatchObject({ trigger_id: other })
})

it('exposes Jarvis gateway_summary and non-authoritative note on trigger reads and triggerMessage when summary differs from text', async () => {
  const trigger = {
    id: 'jarvis:jc_short',
    source: 'jarvis',
    threads: [{ source: 'jarvis', id: 'jc_short' }],
    actor: { source: 'jarvis', id: 'local-owner' },
    human: true,
    at: '2026-12-11T15:34:49.571Z',
    text: '再来',
    meta: { summary: '重新交办：为示例应用的输入问题提供方案' },
  }
  h.runtime.store.triggers.save(trigger)
  const page = await read(`trigger/${trigger.id}`)
  expect(page).toMatchObject({
    trigger_id: trigger.id,
    text: '再来',
    gateway_summary: '重新交办：为示例应用的输入问题提供方案',
    gateway_summary_note: expect.stringContaining('does not expand'),
  })
  expect(triggerMessage(trigger, {})).toMatchObject({
    trigger_id: trigger.id,
    text: '再来',
    gateway_summary: '重新交办：为示例应用的输入问题提供方案',
    gateway_summary_note: expect.stringContaining('does not expand'),
  })

  const same = { ...trigger, id: 'jarvis:jc_same', text: '修复登录', meta: { summary: '修复登录' } }
  h.runtime.store.triggers.save(same)
  expect(await read(`trigger/${same.id}`)).not.toHaveProperty('gateway_summary')
  expect(triggerMessage(same, {})).not.toHaveProperty('gateway_summary')

  const otherSource = feishu('9', '再来')
  otherSource.meta.summary = '不应展示'
  h.runtime.store.triggers.save(otherSource)
  expect(await read(`trigger/${otherSource.id}`)).not.toHaveProperty('gateway_summary')
  expect(triggerMessage(otherSource, {})).not.toHaveProperty('gateway_summary')
})

it('shows the local read boundary and accepts only strict report decisions with a situation', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('71', '@bot 核对版本'))
  const other = await h.acceptedTicket(feishu('72', '@bot 另查文件'))
  const own = h.tools.get(sessionId)!
  expect(own.get('orchestrator_read')).toMatchObject({ description: expect.stringContaining('ticket_id is ' + ticket.id) })
  await expect(h.runTool(sessionId, 'orchestrator_read', { resource: 'ticket/' + other.ticket.id })).rejects.toThrow('does not belong')
  const decisions = (own.get('orchestrator_report') as unknown as { parameters: {
    properties: { decisions: { description: string; items: { additionalProperties: boolean; required: string[] } } }
  } }).parameters.properties.decisions
  expect(decisions.items.additionalProperties).toBe(false)
  expect(decisions.items.required).toContain('situation')
  const decision = JSON.parse(decisions.description.match(/\{[^{}]+\}/)![0])
  const report = (item: unknown) => h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: '不影响已交付文件。', decisions: [item] })
  await expect(report({ ...decision, impact: 'extra' })).rejects.toThrow()
  const { situation, ...missing } = decision
  expect(situation).toBeTruthy()
  await expect(report(missing)).rejects.toThrow()
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments[0]!.report).toBeUndefined()
  expect(await report(decision)).not.toHaveProperty('terminal_completion')
})

it('binds direct orchestrator_route acceptance to the Engine decision and delegates design to the coordinator', async () => {
  const { store, engine } = h.runtime
  const trigger = feishu('510', '@bot 数据库迁移')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  const workRef = key('source-work', trigger.source, trigger.id)
  const router = new ScopedRouter(store, 'root')
  router.isCoordinator = target => target === 'coordinator'
  const executor = new DelegationExecutor({ instanceId: 'root', workerTools: ['read'], delegationTargets: [
    { instanceId: 'coordinator', organizationName: '研发管理部', description: '组织研发', tools: ['read'] },
  ] }, store, engine, vi.fn(), () => false, () => true)
  const attempt = router.begin({ workRef, requestId: 'routing', task: { text: trigger.text }, text: trigger.text })
  if (attempt.state !== 'run') throw new Error('Expected a fresh request')
  const { request } = attempt
  const host: MainToolsHost = { ...(h.runtime as unknown as { toolHost: MainToolsHost }).toolHost,
    scopedRouter: router, routerRequest: () => ({ ...request, stage: request.riskProfile.firstStage }),
    selectTarget(id, target, run) { executor.select(id, target); return run() } }
  const route = mainTools(host, { id: SessionId(request.sessionId) }).find(tool => tool.name === 'orchestrator_route')!
  await expect(route.execute(route.schema.parse({ decisions: [{ kind: 'accept', trigger_id: trigger.id,
    title: '数据库迁移', acknowledgement: '收到，先准备方案。', worktree_name: 'migration', target_instance_id: 'coordinator' }] }),
  new AbortController().signal)).resolves.toMatchObject({ results: [{ decision: 'accept' }] })
  const ticket = store.tickets.list()[0]!, first = ticket.assignments[0]!
  expect(router.decisionLedger.forWork(workRef)).toMatchObject([{ id: ticket.decisionId,
    ticketId: ticket.id, assignmentId: first.id, targets: ['coordinator'] }])
  const scope = store.get('router:scope:' + key('root', workRef))
  expect(scope).toMatchObject({ designOwnerInstanceId: 'coordinator', coordinatorRequiresDesignReview: true })
  expect(scope).not.toHaveProperty('plan')
  expect(router.delegatedWork(ticket, first, 'coordinator')).toEqual({
    kind: 'coordinate', designOwnerInstanceId: 'coordinator', requiresDesignReview: true })
})

it('refuses malformed parallel route items independently without falling back to a local assignment', async () => {
  const trigger = feishu('73', '@bot 并行核对')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  const item = { trigger_id: trigger.id, kind: 'accept', title: 'Check', worktree_name: 'check', acknowledgement: '收到。' }
  const decisions = [[], ['a'], ['a', 1], [null, 'b'], ['a', {}], ['a', 'a'], ['a', ' '], ['local', 'a'], Array.from('abcdefghi'), ['a', 'b']]
    .map(target_instance_ids => ({ ...item, target_instance_ids }))
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [...decisions,
    { ...item, target_instance_ids: ['a', 'b'], target_instance_id: 'a' }, { ...item, target_instance_id: '' },
    { kind: 'ignore', trigger_id: trigger.id, reason: 'Already checked' }] }) as { results: Record<string, unknown>[] }
  expect(results).toHaveLength(decisions.length + 3)
  for (const result of results.slice(0, -1)) expect(result.refused).toBeTruthy()
  expect(results.at(-1)).toMatchObject({ decision: 'ignore' })
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('checks a shared subscribed thread once across ignored questions and unrelated channel-free tickets', async () => {
  const first = feishu('74', '@bot 检查材料'), second = feishu('75', '@bot 核对清单')
  delete first.channel
  delete second.channel
  await h.acceptedTicket(first)
  const { ticket } = await h.acceptedTicket(second)
  const store = h.runtime.store
  const decision = store.decisions.get(ticket.decisionId)!
  const ids = ['76', '77', '78'].map(id => {
    const question = feishu(id, '需要确认吗？', { root_id: 'om_75' })
    store.triggers.save(question)
    return question.id
  })
  store.decisions.save({ ...decision, id: 'ignored-questions', kind: 'ignore', triggerIds: ids, ticketId: undefined })
  const lookup = vi.spyOn(store.threads, 'get')
  try {
    expect(routerCanReply(store)).toBe(false)
    expect(lookup).toHaveBeenCalledTimes(1)
  } finally { lookup.mockRestore() }
})

it('relays an internal delegation question only for a linked external human asker', async () => {
  const trigger = feishu('79', '@bot 核对版本')
  delete trigger.channel
  const { ticket } = await h.acceptedTicket(trigger)
  expect(ticket.channels).toEqual([])
  ticket.mandate.basis = { via: 'delegation', delegation: { delegationId: 'request', parentInstanceId: 'parent',
    parentTicketId: 'original', parentAssignmentId: 'assignment', parentDecisionId: 'decision', tools: ['read'] } }
  const asker = feishu('80', '需要什么版本？')
  ticket.inputs.push({ id: 'attached', kind: 'trigger', triggerId: asker.id, human: true, at: asker.at })
  const question = '请确认要核对的版本。'
  const relay = () => withReplySources(h.runtime.store.triggers, () =>
    reportRelay(ticket, { state: 'progress', summary: 'Checking', question }))
  ticket.attention = { id: 'question', question }
  expect(relay()).toBeUndefined()
  ticket.attention.triggerId = asker.id
  expect(relay()).toBeUndefined()
  h.runtime.store.triggers.save(asker)
  expect(JSON.parse(relay()!.text)).toMatchObject({ kind: 'worker_attention', ticket: {
    reply_channel: true, attention: { trigger_id: asker.id }, result_delivery: expect.stringContaining('parent'),
  } })
})
