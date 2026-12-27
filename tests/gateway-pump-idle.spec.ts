import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import type { Ticket, ConsumptionReceipt } from '../src/core/index.ts'
import type { Command, SuperagentBackend } from '../src/jarvis-gateway/contracts.ts'
import { GatewayLedger } from '../src/jarvis-gateway/ledger.ts'
import { GatewayPump } from '../src/jarvis-gateway/pump.ts'

const dispose: (() => void)[] = []
afterEach(() => { for (const close of dispose.splice(0).reverse()) close() })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pump-'))
  const identity = { deploymentId: 'test', principalId: 'test' }
  const path = join(root, 'state.sqlite'), transport = join(root, 'transport.sqlite')
  const store = new Store(path), ledger = new GatewayLedger(transport, identity)
  dispose.push(() => { ledger.close(); store.close(); rmSync(root, { recursive: true, force: true }) })
  let now = 1_700_000_000_000
  const at = new Date(now).toISOString()
  const command = (id: string): Command => ({
    id, hash: id, triggerId: id, threadId: id, workRef: 'sample-' + id, operation: 'new', identity,
    origin: { source: 'user', conversationId: 'test', userMessageId: id, text: id, at },
    summary: id, quote: id, references: [], receivedAt: at,
  })
  const receipt = (id: string): ConsumptionReceipt => ({ commandId: id, payloadHash: id, triggerId: id,
    outcome: 'applied', outcomeRevision: 1, ticketId: id, decisionId: id, at })
  function finish(id: string) {
    ledger.enqueue(command(id))
    ledger.settle(id, receipt(id))
    store.tickets.save({ id, updatedAt: at, ended: { outcome: 'completed', at }, inputs: [],
      assignments: [{ id, state: 'ended', report: { state: 'ready', summary: id, at } }] } as unknown as Ticket)
  }
  const backend: SuperagentBackend = { available: () => true, ticket: id => store.tickets.get(id),
    receipt: id => ({ state: 'terminal', consumption: receipt(id) }), submit: async () => {}, related: () => [] }
  const project = vi.fn(() => ({}))
  const sql = { operations: 0, cursor: 0 }
  for (const db of [store.db, (ledger as unknown as { db: DatabaseSync }).db]) {
    const prepare = db.prepare.bind(db), exec = db.exec.bind(db)
    db.exec = statement => { sql.operations++; exec(statement) }
    db.prepare = statement => {
      const query = prepare(statement)
      for (const method of ['all', 'get', 'run', 'iterate'] as const) {
        const original = query[method]
        Object.defineProperty(query, method, { value(...args: unknown[]) {
          sql.operations++
          if (method === 'run' && statement.includes('work_cursor')) sql.cursor++
          return Reflect.apply(original, query, args)
        } })
      }
      return query
    }
  }
  const pump = new GatewayPump(ledger, backend, () => now, project)
  pump.observeStore(() => store.committedVersions()?.revision)
  return { store, ledger, path, transport, finish, pump, project, sql, command, backend, advance: (ms: number) => now += ms }
}

it('retries an unreadable ticket without blocking other work or recording a complete sweep', async () => {
  const h = fixture()
  h.finish('first'); h.finish('second')
  const lookup = h.backend.ticket
  h.backend.ticket = id => {
    if (id === 'first') throw new Error('ticket temporarily unreadable')
    return lookup(id)
  }
  await h.pump.tick()
  expect(h.ledger.eventPage('test').items.map(event => event.text)).toEqual(['second'])
  expect(h.pump.idleRevision()).toBeUndefined()
  h.finish('third')
  await h.pump.tick()
  expect(h.ledger.eventPage('test').items.map(event => event.text)).toEqual(['second', 'third'])
  h.backend.ticket = lookup
  await h.pump.tick()
  expect(h.ledger.eventPage('test').items.map(event => event.text)).toEqual(['second', 'third', 'first'])
})

it('measures all statement executions on both connections for 40 idle ticks after reconciliation', async () => {
  const h = fixture()
  for (let i = 0; i < 6; i++) h.finish(String(i))
  for (let i = 0; i < 3; i++) await h.pump.tick()
  expect(h.ledger.eventPage('test').items).toHaveLength(6)
  h.sql.operations = h.sql.cursor = 0
  h.project.mockClear()
  for (let i = 0; i < 40; i++) { h.advance(250); await h.pump.tick() }
  console.log('40 ticks', h.sql, 'projections', h.project.mock.calls.length)
  expect(h.sql.cursor).toBe(0)
  expect(h.sql.operations).toBeLessThanOrEqual(80)
  expect(h.project).not.toHaveBeenCalled()
})

it('reprojects immediately on late reviews, follow-ups, evidence, producers, repairs and reopened questions', async () => {
  const h = fixture()
  h.finish('a')
  await h.pump.tick()
  await h.pump.tick()
  const db = h.store.db
  const changes = [
    () => db.exec(`UPDATE ticket SET value=json_set(value,'$.assignments[0].resultReviews',json('[{"id":"late"}]'))`),
    () => db.exec(`UPDATE ticket SET value=json_set(value,'$.inputs',json('[{"kind":"trigger","triggerId":"late"}]'))`),
    () => db.exec(`INSERT INTO trigger VALUES ('late','{"meta":{"plan":1}}','now')`),
    () => db.exec(`UPDATE trigger SET value='{"meta":{"plan":2}}'`),
    () => db.exec(`INSERT INTO kv VALUES ('process-delegation:business-results:late','{}')`),
    () => db.exec(`INSERT INTO kv VALUES ('process-delegation:out:late','{}')`),
    () => db.exec(`UPDATE ticket SET value=json_set(value,'$.delivery',json('{"error":"retry"}'))`),
  ]
  for (const change of changes) {
    h.project.mockClear()
    change()
    await h.pump.tick()
    expect(h.project).toHaveBeenCalled()
  }
  expect(h.ledger.eventPage('test').items.map(row => row.text)).toEqual(['a', 'retry'])
  await h.pump.tick()
  const external = new DatabaseSync(h.path), gateway = new DatabaseSync(h.transport)
  dispose.push(() => { external.close(); gateway.close() })
  external.exec(`UPDATE ticket SET value=json_set(json_remove(value,'$.ended','$.delivery'),
    '$.attention',json('{"id":"question","question":"continue?"}'))`)
  await h.pump.tick()
  expect(h.ledger.eventPage('test').items.find(row => row.kind === 'question')?.actionable).toBe(true)
  await h.pump.tick()
  db.exec(`UPDATE ticket SET value=json_set(value,'$.attention.answeredBy','reply')`)
  await h.pump.tick()
  expect(h.ledger.eventPage('test').items.find(row => row.kind === 'question')?.actionable).toBe(false)
  await h.pump.tick()
  gateway.exec(`DELETE FROM source_messages; DELETE FROM events WHERE json_extract(value,'$.kind')='result'`)
  await h.pump.tick()
  expect(h.ledger.eventPage('test').items.filter(row => row.kind === 'result')).toHaveLength(1)
  await h.pump.tick()
  gateway.exec(`UPDATE work_links SET value=json_set(value,'$.revision',2)`)
  h.project.mockClear()
  await h.pump.tick()
  expect(h.project).toHaveBeenCalledOnce()
})

it('honors command leases, pending retries, draft deadlines and newly queued commands on an idle pump', async () => {
  const h = fixture()
  const check = vi.spyOn(h.backend, 'receipt')
  await h.pump.tick()
  h.ledger.enqueue(h.command('lease'))
  h.ledger.claim(h.advance(0))
  await h.pump.tick()
  h.advance(29999)
  await h.pump.tick()
  expect(check).not.toHaveBeenCalled()
  h.advance(1)
  await h.pump.tick()
  expect(check).toHaveBeenCalledOnce()
  h.ledger.enqueue(h.command('retry'))
  check.mockReturnValueOnce({ state: 'pending' })
  await h.pump.tick()
  expect(check).toHaveBeenCalledTimes(2)
  h.advance(1999)
  await h.pump.tick()
  expect(check).toHaveBeenCalledTimes(2)
  h.advance(1)
  await h.pump.tick()
  expect(check).toHaveBeenCalledTimes(3)
  expect(h.ledger.command('retry')?.consumption?.ticketId).toBe('retry')
  const peer = new DatabaseSync(h.transport)
  dispose.push(() => peer.close())
  peer.prepare("INSERT INTO github_draft_reads(operation_id,registration,since,due) VALUES ('draft','{}',0,?)").run(h.advance(0) + 500)
  await h.pump.tick()
  expect(h.pump.idleRevision(true)).toBeDefined()
  h.advance(500)
  expect(h.pump.idleRevision(true)).toBeUndefined()
  expect(h.ledger.nextDraftRead(h.advance(0))).toBeDefined()
})

it('requires a complete stable sweep across page boundaries and after a failed projection', async () => {
  const h = fixture()
  for (let i = 0; i < 12; i++) h.finish(String(i))
  await h.pump.tick()
  expect(h.pump.idleRevision()).toBeUndefined()
  h.store.db.exec(`UPDATE ticket SET value=json_set(value,'$.delivery',json('{"error":"repair"}')) WHERE id='11'`)
  await h.pump.tick()
  expect(h.pump.idleRevision()).toBeUndefined()
  h.project.mockImplementationOnce(() => { throw new Error('retry projection') })
  await expect(h.pump.tick()).rejects.toThrow('retry projection')
  for (let i = 0; i < 6; i++) await h.pump.tick()
  expect(h.pump.idleRevision()).toBeDefined()
  expect(h.ledger.eventPage('test').items.filter(row => row.text === 'repair')).toHaveLength(1)
})

it('replaces stale verification on the same report and delivers corrections without changing a reserved batch', async () => {
  const h = fixture()
  h.finish('verify')
  h.project.mockImplementation(() => {
    const evidence = h.store.db.prepare("SELECT value FROM kv WHERE key='sample-evidence'").get()
    return evidence ? { materialMode: 'pull', ...JSON.parse(String(evidence.value)) } : { materialMode: 'pull' }
  })
  const save = (outcome: string) => h.store.db.prepare("INSERT OR REPLACE INTO kv VALUES ('sample-evidence',?)")
    .run(JSON.stringify({ verification: { outcome } }))
  const events = () => h.ledger.eventPage('test').items
  save('passed')
  await h.pump.tick()
  const ref = events()[0]!.reportRef
  expect(ref).toBeTruthy()
  expect(events()[0]?.verification?.outcome).toBe('passed')
  const original = events()[0]!
  expect(h.ledger.eventPage('test').nextCursor).toBe(1)
  save('failed')
  await h.pump.tick()
  expect(events()).toHaveLength(1)
  expect(events()[0]).toMatchObject({ reportRef: ref, verification: { outcome: 'failed' } })
  expect(events()[0]?.id).not.toBe(original.id)
  const revoked = h.ledger.eventPage('test', 1)
  expect(revoked.items).toEqual(events())
  expect(revoked.nextCursor).toBeGreaterThan(1)
  await h.pump.tick()
  expect(h.ledger.eventPage('test', revoked.nextCursor).items).toHaveLength(0)
  expect(h.ledger.pendingCount('test')).toBe(1)
  save('passed')
  await h.pump.tick()
  expect(h.ledger.eventPage('test', revoked.nextCursor).items).toEqual(events())
  expect(new Set([original.id, revoked.items[0]!.id, events()[0]!.id]).size).toBe(3)
  const batch = h.ledger.reserve('test', 1, 'session')!
  expect(batch.events).toHaveLength(1)
  expect(batch.events[0]?.verification?.outcome).toBe('passed')
  h.store.db.exec("DELETE FROM kv WHERE key='sample-evidence'")
  await h.pump.tick()
  await h.pump.tick()
  expect(events()).toHaveLength(2)
  expect(events()[1]?.reportRef).toBe(ref)
  expect(events()[1]?.verification).toBeUndefined()
  expect(h.ledger.reserve('test', 1, 'session')).toEqual(batch)
  h.ledger.saveDelivery({ ...batch, state: 'projected' })
  const correction = h.ledger.reserve('test', 1, 'session')!
  expect(correction.events[0]?.id).toBe(events()[1]?.id)
  expect(correction.events[0]?.verification).toBeUndefined()
  h.store.db.prepare("INSERT INTO kv VALUES ('sample-evidence',?)")
    .run(JSON.stringify({ verifications: [{ outcome: 'passed' }, { outcome: 'failed' }] }))
  await h.pump.tick()
  expect(events().at(-1)?.verifications?.map(v => v.outcome)).toEqual(['passed','failed'])
})

it.each(['single', 'batch'])('does not redeliver a projected legacy automated report on upgrade (%s)', async mode => {
  const h = fixture()
  h.finish('report')
  const verdict = { outcome: 'passed', matterId: 'first' }
  const proof = mode === 'single' ? { verification: verdict } : { verifications: [verdict, { ...verdict, matterId: 'second' }] }
  h.project.mockReturnValue({ materialMode: 'pull', ...proof })
  await h.pump.tick()
  const delivery = h.ledger.reserve('test', 1, 'session')!
  h.ledger.saveDelivery({ ...delivery, state: 'projected' })
  const before = h.ledger.eventPage('test')
  const event = delivery.events[0]!
  expect(event.officialReport).toBeUndefined()
  const officialReport = { workRef: event.workRef, reportRef: event.reportRef!, summary: event.text }
  const upgraded = { ...event, officialReport }
  h.ledger.receiveSnapshot(upgraded)
  h.ledger.receiveSnapshot(upgraded)
  expect(h.ledger.eventPage('test')).toEqual(before)
  expect(h.ledger.pendingCount('test')).toBe(0)
  expect(h.ledger.reserve('test', 1, 'session')).toBeUndefined()

  const revoke = { outcome: 'failed' as const }
  h.ledger.receiveSnapshot({ ...upgraded,
    verification: event.verification && { ...event.verification, ...revoke },
    verifications: event.verifications?.map((entry, i) => i ? entry : { ...entry, ...revoke }) })
  const correction = h.ledger.reserve('test', 1, 'session')!
  expect(correction.events).toHaveLength(1)
  expect(correction.events[0]!.id).not.toBe(event.id)
  expect(correction.events[0]!.officialReport).toEqual(officialReport)
})

it.each(['transfer', 'supersede'])('does not resurrect a corrected report after %s releases the old batch', async route => {
  const h = fixture()
  h.finish('report')
  await h.pump.tick()
  const old = h.ledger.reserve('test', 1, 'first')!
  const event = old.events[0]!
  const officialReport = { workRef: event.workRef, reportRef: event.reportRef!, summary: event.text }
  h.ledger.receiveSnapshot({ ...event, officialReport, materialMode: 'pull',
    manualReview: [{ matterId: 'ordinary', requirementsRevision: 'a'.repeat(64) }] })
  expect(h.ledger.reserve('test', 1, 'first')).toEqual(old)
  if (route === 'transfer') {
    h.ledger.saveDelivery({ ...old, state: 'parked' })
    h.ledger.transfer('test', 1, { generation: 2, sessionId: 'second' }, 'change')
  } else h.ledger.supersede(old.batchId, [])
  expect(h.ledger.pendingCount('test')).toBe(1)
  const next = h.ledger.reserve('test', 2, 'second')!
  expect(next.events).toHaveLength(1)
  expect(next.events[0]?.id).not.toBe(event.id)
  expect(next.events[0]?.officialReport).toEqual(officialReport)
  expect(h.ledger.deliveries('test')[0]?.events).toEqual(old.events)
})

it('surfaces the same question again after an answer, including after projection', async () => {
  const h = fixture()
  h.finish('ask')
  const db = h.store.db
  db.exec(`UPDATE ticket SET value=json_set(json_remove(value,'$.ended'),'$.assignments',json('[]'),
    '$.attention',json('{"id":"same","question":"continue?"}'))`)
  const questions = () => h.ledger.eventPage('test').items.filter(item => item.kind === 'question')
  const cycle = async () => {
    db.exec("UPDATE ticket SET value=json_set(value,'$.attention.answeredBy','reply')")
    await h.pump.tick()
    expect(h.ledger.pendingCount('test')).toBe(0)
    db.exec("UPDATE ticket SET value=json_remove(value,'$.attention.answeredBy')")
    await h.pump.tick()
    await h.pump.tick()
    expect(h.ledger.pendingCount('test')).toBe(1)
    expect(questions().at(-1)).toMatchObject({ attentionId: 'same', actionable: true })
  }
  await h.pump.tick()
  await cycle()
  expect(questions()).toHaveLength(1)
  const first = h.ledger.reserve('test', 1, 'session')!
  h.ledger.saveDelivery({ ...first, state: 'projected' })
  await cycle()
  expect(questions()).toHaveLength(2)
  const second = h.ledger.reserve('test', 1, 'session')!
  expect(second.batchId).not.toBe(first.batchId)
  expect(second.events[0]?.attentionId).toBe('same')
  db.exec("UPDATE ticket SET value=json_set(value,'$.attention.answeredBy','reply')")
  await h.pump.tick()
  h.ledger.supersede(second.batchId, [second.events[0]!.id])
  db.exec("UPDATE ticket SET value=json_remove(value,'$.attention.answeredBy')")
  await h.pump.tick()
  expect(h.ledger.pendingCount('test')).toBe(1)
  const third = h.ledger.reserve('test', 1, 'session')!
  expect(third.events).toHaveLength(1)
  expect(third.events[0]?.attentionId).toBe('same')
  expect(third.batchId).not.toBe(second.batchId)
})

it('reserves only the revoked result seen by an incremental reader, even across another work item', async () => {
  const h = fixture()
  h.finish('first')
  h.project.mockImplementation(() => ({ verification: { outcome: 'passed' } }))
  await h.pump.tick()
  const first = h.ledger.eventPage('test')
  expect(first.nextCursor).toBe(1)
  h.finish('second')
  await h.pump.tick()
  const second = h.ledger.eventPage('test', 1)
  expect(second.items).toHaveLength(1)
  const original = first.items[0]!
  const { cursor, ...event } = original
  const revoked = { ...event, verification: { ...event.verification!, outcome: 'failed' as const } }
  h.ledger.receiveSnapshot(revoked)
  h.ledger.receiveSnapshot(revoked)
  const updated = h.ledger.eventPage('test', second.nextCursor)
  expect(updated.items).toHaveLength(1)
  expect(updated.items[0]).toMatchObject({ reportRef: original.reportRef, verification: { outcome: 'failed' } })
  expect(updated.items[0]!.id).not.toBe(original.id)
  const db = new DatabaseSync(h.transport)
  try {
    const saved = db.prepare('SELECT rowid, value FROM events WHERE id=?').get(original.id)!
    expect({ ...JSON.parse(String(saved.value)), cursor: saved.rowid }).toEqual(original)
  } finally { db.close() }
  expect(h.ledger.eventPage('test', cursor).items).toEqual([...second.items, ...updated.items])
  const batch = h.ledger.reserve('test', 1, 'session')!
  const { cursor: _next, ...correction } = updated.items[0]!
  expect(batch.events.filter(item => item.workRef === original.workRef)).toEqual([correction])
  expect(correction).toMatchObject({ ...revoked, id: correction.id, semanticKey: correction.semanticKey })
  expect(h.ledger.reserve('test', 1, 'session')).toEqual(batch)
  h.ledger.saveDelivery({ ...batch, state: 'projected' })
  expect(h.ledger.reserve('test', 1, 'session')).toBeUndefined()
})
