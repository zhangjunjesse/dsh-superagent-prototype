/** Independent transport/feedback database. Ticket lifecycle remains owned by superagent. */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ConsumptionReceipt } from '../core/index.ts'
import { commandFingerprint, commandId, feedbackIdentity, fingerprint, repeatsFeedback, ticketFailureRef, type Command, type CommandRecord, type Delivery, type DraftHistoryView, type GatewayEvent, type Identity, type Target, type WorkLink } from './contracts.ts'
import type { GithubDraftHistoryRegistration } from '../process-runtime/github-draft-contract.ts'

export interface ScheduledDraftRead {
  registration: GithubDraftHistoryRegistration; since: number; attempts: number; revision: number; notified: boolean
}

/** Owns only command transport, stable associations and recoverable notification delivery. */
export class GatewayLedger {
  private readonly db: DatabaseSync
  private trackStops = false
  constructor(path: string, private readonly identity: Identity) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000')
      this.db.exec('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      const saved = this.db.prepare('SELECT value FROM metadata WHERE key=?').get('identity')?.value
      if (saved && saved !== JSON.stringify(identity)) throw new Error('Gateway database belongs to another deployment or user')
      const version = this.db.prepare('SELECT value FROM metadata WHERE key=?').get('schema')?.value
      if (version && version !== '1') throw new Error(`Unsupported Gateway schema ${String(version)}`)
      this.atomic(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS cancelled_autonomy (id TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL UNIQUE, value TEXT NOT NULL,
            transport TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0,
            error TEXT, consumption TEXT);
          CREATE INDEX IF NOT EXISTS commands_due ON commands(due, lease_until) WHERE consumption IS NULL;
          CREATE INDEX IF NOT EXISTS commands_work ON commands(json_extract(value,'$.workRef'));
          CREATE TABLE IF NOT EXISTS worker_stop_intents (command_id TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS work_links (work_ref TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS targets (token TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, semantic_key TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL,
            value TEXT NOT NULL, batch_id TEXT);
          CREATE INDEX IF NOT EXISTS events_pending ON events(conversation_id, batch_id);
          CREATE INDEX IF NOT EXISTS events_work ON events(conversation_id, json_extract(value,'$.workRef'));
          CREATE TABLE IF NOT EXISTS event_delivery_state (event_id TEXT PRIMARY KEY, state TEXT NOT NULL
            CHECK(state IN ('active','inactive','replaced')));
          CREATE TABLE IF NOT EXISTS held_failures (event_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS source_messages (id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, event_id TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS deliveries (batch_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, state TEXT NOT NULL, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS github_draft_reads (operation_id TEXT PRIMARY KEY, registration TEXT NOT NULL,
            since INTEGER NOT NULL, due INTEGER, attempts INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0);
          CREATE INDEX IF NOT EXISTS github_draft_due ON github_draft_reads(due) WHERE due IS NOT NULL;
        `)
        this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run('identity', JSON.stringify(identity))
        this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run('schema', '1')
      })
    } catch (error) { this.db.close(); throw error }
  }
  close(): void { this.db.close() }
  draftRegistration(operationId: string): GithubDraftHistoryRegistration | undefined {
    const row = this.db.prepare('SELECT registration FROM github_draft_reads WHERE operation_id=?').get(operationId)
    return row ? JSON.parse(String(row.registration)) : undefined
  }
  registerDraftRead(registration: GithubDraftHistoryRegistration, now: number): void {
    this.db.prepare('INSERT INTO github_draft_reads(operation_id,registration,since,due) VALUES (?,?,?,?)')
      .run(registration.operationId, JSON.stringify(registration), now, now)
  }
  nextDraftRead(now: number): ScheduledDraftRead | undefined {
    const row = this.db.prepare('SELECT registration,since,attempts,revision,notified FROM github_draft_reads WHERE due<=? ORDER BY due,operation_id LIMIT 1').get(now)
    return row ? { registration: JSON.parse(String(row.registration)), since: Number(row.since), attempts: Number(row.attempts),
      revision: Number(row.revision), notified: !!row.notified } : undefined
  }
  saveDraftRead(work: WorkLink, view: DraftHistoryView, schedule: { due: number | null; since: number; attempts: number; revision: number; notified: boolean }, event?: GatewayEvent): void {
    this.atomic(() => {
      const operationId = view.registration.operationId
      this.db.prepare('UPDATE github_draft_reads SET due=?,since=?,attempts=?,revision=?,notified=? WHERE operation_id=?')
        .run(schedule.due, schedule.since, schedule.attempts, schedule.revision, Number(schedule.notified), operationId)
      const current = this.work(work.workRef)!
      this.saveWork({ ...current, githubDraftHistory: [...(current.githubDraftHistory ?? []).filter(item => item.registration.operationId !== operationId), view] })
      if (event) this.receiveEvent(event.id, { operationId, observation: view.latest }, event)
    })
  }
  private depth = 0
  atomic<T>(work: () => T): T {
    const name = `gateway_${this.depth++}`
    this.db.exec(`SAVEPOINT ${name}`)
    try { const result = work(); this.db.exec(`RELEASE ${name}`); return result }
    catch (error) { this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`); throw error }
    finally { this.depth-- }
  }
  command(id: string): CommandRecord | undefined {
    const row = this.db.prepare('SELECT * FROM commands WHERE id=?').get(id)
    return row ? { command: JSON.parse(String(row.value)), transport: row.transport as CommandRecord['transport'], attempts: Number(row.attempts),
      due: Number(row.due), leaseUntil: Number(row.lease_until), ...(row.error ? { error: String(row.error) } : {}),
      ...(row.consumption ? { consumption: JSON.parse(String(row.consumption)) } : {}) } : undefined
  }
  /** Include outstanding commands from before the host gained stop fencing, never historical outcomes. */
  trackWorkerStops(): string[] {
    this.db.exec(`INSERT OR IGNORE INTO worker_stop_intents(command_id)
      SELECT id FROM commands WHERE consumption IS NULL AND transport!='rejected' AND json_extract(value,'$.operation')='stop'`)
    this.trackStops = true
    return this.outstandingWorkerStops()
  }
  outstandingWorkerStops(): string[] {
    return this.db.prepare('SELECT command_id FROM worker_stop_intents ORDER BY rowid').all().map(row => String(row.command_id))
  }
  /** Trust only a committed user selection and its original immutable ticket binding, including after restart. */
  workerStop(id: string) {
    const record = this.command(id)
    if (!record || record.command.operation !== 'stop') throw new Error('Unknown stop command')
    const terminal = !!record.consumption || record.transport === 'rejected'
    if (!this.db.prepare('SELECT 1 FROM worker_stop_intents WHERE command_id=?').get(id)) {
      if (terminal || !this.trackStops) return
      throw new Error('Missing pending stop intent')
    }
    const command = record.command, { origin, target, workRef } = command, work = this.work(workRef)
    const proof = target && this.getTarget(target.token)
    if (!target || !work || !proof || command.id !== id || commandId(this.identity, origin) !== id
      || command.identity.deploymentId !== this.identity.deploymentId || command.identity.principalId !== this.identity.principalId
      || commandFingerprint(command) !== command.hash || origin.source !== 'user' || origin.autonomy
      || origin.userMessageId.startsWith('matter-autonomy:') || origin.selectedQuestionId || !origin.text.includes(command.quote)
      || (origin.selectedWorkRef ? origin.selectedWorkRef !== workRef : !origin.text.includes(workRef))
      || workRef !== target.workRef || workRef !== proof.workRef || work.ticketId !== target.ticketId || proof.ticketId !== target.ticketId
      || proof.decisionId !== target.decisionId || proof.revision !== target.revision || work.revision !== target.revision)
      throw new Error('Unverified worker stop target')
    return { operationId: id, ticketId: target.ticketId, decisionId: target.decisionId, phase: terminal ? 'settled' as const : 'pending' as const }
  }
  acknowledgeWorkerStop(id: string): void {
    this.db.prepare(`DELETE FROM worker_stop_intents WHERE command_id=? AND EXISTS
      (SELECT 1 FROM commands WHERE id=command_id AND (consumption IS NOT NULL OR transport='rejected'))`).run(id)
  }
  workCommands(originTriggerId: string): Command[] {
    return this.db.prepare("SELECT value FROM commands WHERE json_extract(value,'$.workRef')=" +
      "(SELECT json_extract(value,'$.workRef') FROM commands WHERE trigger_id=?) ORDER BY rowid")
      .all(originTriggerId).map(row => JSON.parse(String(row.value)))
  }
  /** Resolve a lost acknowledgement without ever reissuing a background action. */
  resolveAutonomy(id: string) {
    return this.atomic(() => {
      const saved = this.command(id)?.command
      if (!saved) this.db.prepare('INSERT OR IGNORE INTO cancelled_autonomy VALUES (?)').run(id)
      return saved
    })
  }
  enqueue(command: Command): 'queued' | 'replayed' | 'conflict' {
    return this.atomic(() => {
      const old = this.command(command.id)
      if (old) return old.command.hash === command.hash ? 'replayed' : 'conflict'
      if (command.origin.autonomy) {
        // Same-batch replay is handled above. No new successor can race an earlier queued one.
        if (this.db.prepare('SELECT 1 FROM cancelled_autonomy WHERE id=?').get(command.id)) return 'conflict'
        const grant = command.origin.autonomy
        if (this.db.prepare("SELECT 1 FROM commands WHERE json_extract(value,'$.origin.autonomy.grantId')=? AND json_extract(value,'$.origin.autonomy.ordinal')=? LIMIT 1")
          .get(grant.grantId, grant.ordinal)) return 'conflict'
        if (command.predecessorWorkRef && this.db.prepare("SELECT 1 FROM commands WHERE json_extract(value,'$.predecessorWorkRef')=? LIMIT 1")
          .get(command.predecessorWorkRef)) return 'conflict'
      }
      if (command.operation === 'new' && this.work(command.workRef)) return 'conflict'
      if (command.target) {
        const current = this.work(command.workRef)
        if (!current || current.ticketId !== command.target.ticketId || current.revision !== command.target.revision) return 'conflict'
      }
      this.db.prepare('INSERT INTO commands(id,trigger_id,value,transport,due) VALUES (?,?,?,?,?)')
        .run(command.id, command.triggerId, JSON.stringify(command), 'queued', Date.parse(command.receivedAt))
      if (this.trackStops && command.operation === 'stop') this.db.prepare('INSERT INTO worker_stop_intents(command_id) VALUES (?)').run(command.id)
      if (command.operation === 'new') this.saveWork({ workRef: command.workRef, commandId: command.id,
        conversationId: command.origin.conversationId, title: command.summary, revision: 0 })
      return 'queued'
    })
  }
  work(ref: string): WorkLink | undefined {
    const row = this.db.prepare('SELECT value FROM work_links WHERE work_ref=?').get(ref)
    return row ? JSON.parse(String(row.value)) : undefined
  }
  private saveWork(work: WorkLink): void {
    const previous = this.work(work.workRef)
    if (previous && previous.commandId !== work.commandId) throw new Error('Work reference belongs to a different command')
    this.db.prepare('INSERT INTO work_links VALUES (?,?,?) ON CONFLICT(work_ref) DO UPDATE SET value=excluded.value')
      .run(work.workRef, work.commandId, JSON.stringify(work))
  }
  works(query = '', offset = 0, limit = 10): WorkLink[] {
    const escaped = query.replace(/[!%_]/g, value => `!${value}`)
    return this.db.prepare("SELECT value FROM work_links WHERE value LIKE ? ESCAPE '!' ORDER BY rowid DESC LIMIT ? OFFSET ?")
      .all(`%${escaped}%`, limit, offset).map(row => JSON.parse(String(row.value)))
  }
  private versionQuery?: ReturnType<DatabaseSync['prepare']>
  private cursorWrites = 0
  /** All relations, command leases, questions and delivery/dedup records participate.
   * Only this connection's own pagination bookkeeping can be ignored. */
  committedRevision(): string | undefined {
    if (this.db.isTransaction) return
    this.versionQuery ??= this.db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version')
    const sample = this.versionQuery.get()!
    return `${Number(sample.local) - this.cursorWrites}:${sample.external}`
  }
  nextDeadlines() {
    const row = this.db.prepare(`SELECT
      (SELECT MIN(MAX(due,lease_until)) FROM commands WHERE consumption IS NULL AND transport!='rejected') AS command,
      (SELECT MIN(due) FROM github_draft_reads WHERE due IS NOT NULL) AS draft`).get()!
    return { command: Number(row.command ?? Infinity), draft: Number(row.draft ?? Infinity) }
  }
  reconcilePage(limit = 10): WorkLink[] { return this.reconcileWindow(limit).page }
  reconcileWindow(limit = 10) {
    return this.atomic(() => {
      const offset = Number(this.db.prepare("SELECT value FROM metadata WHERE key='work_cursor'").get()?.value ?? 0)
      const page = this.works('', offset, limit)
      const next = page.length < limit ? 0 : offset + page.length
      if (offset !== next) {
        const result = this.db.prepare(`INSERT INTO metadata VALUES ('work_cursor',?) ON CONFLICT(key)
          DO UPDATE SET value=excluded.value WHERE value IS NOT excluded.value`).run(String(next))
        this.cursorWrites += Number(result.changes)
      }
      return { page, offset, next }
    })
  }
  target(value: Target): void { this.db.prepare('INSERT OR IGNORE INTO targets VALUES (?,?)').run(value.token, JSON.stringify(value)) }
  getTarget(token: string): Target | undefined {
    const row = this.db.prepare('SELECT value FROM targets WHERE token=?').get(token)
    return row ? JSON.parse(String(row.value)) : undefined
  }
  /** Lease both unsent commands and recorded-but-not-consumed commands; crashes recover from due+lease. */
  claim(now: number, limit = 10): CommandRecord[] {
    return this.atomic(() => {
      const rows = this.db.prepare("SELECT id FROM commands WHERE consumption IS NULL AND transport!='rejected' AND due<=? AND lease_until<=? ORDER BY due,id LIMIT ?")
        .all(now, now, Math.min(20, limit))
      return rows.map(row => {
        const id = String(row.id)
        this.db.prepare("UPDATE commands SET lease_until=?,transport=CASE WHEN transport='queued' THEN 'delivering' ELSE transport END WHERE id=?").run(now + 30000, id)
        return this.command(id)!
      })
    })
  }
  pending(id: string, now: number): void {
    this.db.prepare("UPDATE commands SET transport='recorded',due=?,lease_until=0,error=NULL WHERE id=? AND consumption IS NULL").run(now + 2000, id)
  }
  failed(id: string, now: number, error: string): void {
    const record = this.command(id)!
    const attempts = record.attempts + 1
    this.db.prepare('UPDATE commands SET attempts=?,due=?,lease_until=0,error=? WHERE id=? AND consumption IS NULL')
      .run(attempts, now + Math.min(60000, 1000 * 2 ** Math.min(attempts, 6)), error.slice(0,1000), id)
  }
  reject(id: string, reason: string, event: GatewayEvent): void {
    this.atomic(() => {
      if (this.command(id)?.consumption) return
      this.db.prepare("UPDATE commands SET transport='rejected',error=?,lease_until=0 WHERE id=? AND consumption IS NULL").run(reason.slice(0,1000),id)
      this.receiveEvent(`transport:${id}`,reason,event)
    })
  }
  /** Retire only pending questions. A reserved or delivered manifest stays
   * immutable, so remember the close separately until the next opening. */
  currentQuestion(workRef: string, attentionId?: string): void {
    const rows = this.db.prepare(`SELECT e.value,e.batch_id,m.key AS closed,s.state,h.event_id AS held FROM events e
      LEFT JOIN event_delivery_state s ON s.event_id=e.id
      LEFT JOIN held_failures h ON h.event_id=e.id
      LEFT JOIN metadata m ON m.key='closed-question:' || e.id WHERE json_extract(e.value,'$.workRef')=?
      AND json_extract(e.value,'$.kind')='question' ORDER BY e.rowid DESC`).all(workRef)
    const seen = new Set<string>()
    for (const row of rows) {
      const event = JSON.parse(String(row.value)) as GatewayEvent
      const current = !!attentionId && event.attentionId === attentionId && !seen.has(attentionId) && !row.closed
      if (event.attentionId) seen.add(event.attentionId)
      if (row.batch_id !== null) {
        if (!row.closed && event.attentionId && event.attentionId !== attentionId)
          this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run('closed-question:' + event.id, '1')
      } else if (!(current && row.held) && (row.state ? row.state === 'active' : event.actionable) !== current) {
        this.db.prepare('INSERT OR REPLACE INTO event_delivery_state VALUES (?,?)').run(event.id, current ? 'active' : 'inactive')
      }
    }
  }
  /** A pending event may already have crossed another ledger's cursor.
   * Corrections always get a new identity, including before reservation. */
  receiveSnapshot(event: GatewayEvent): void {
    this.atomic(() => {
      const question = event.kind === 'question' && event.attentionId
      const report = (event.kind === 'result' || event.kind === 'failure') && event.reportRef
      if (question || report) {
        const row = this.db.prepare(`SELECT value,batch_id FROM events WHERE conversation_id=?
          AND json_extract(value,'$.workRef')=? AND json_extract(value,'$.kind')=?
          AND json_extract(value,?)=? ORDER BY rowid DESC LIMIT 1`)
          .get(event.conversationId, event.workRef, event.kind, question ? '$.attentionId' : '$.reportRef', question || report || null)
        if (row) {
          const previous = JSON.parse(String(row.value)) as GatewayEvent
          const evidence = (value: GatewayEvent) => fingerprint([value.materialMode, value.verification, value.verifications,
            value.manualReview, value.officialReport])
          // A legacy automated result may already have been delivered by another ledger.
          // Compare its original summary as the report without rewriting the stored event.
          if (report && event.kind === 'result' && event.officialReport && !previous.officialReport
            && previous.materialMode === 'pull' && !previous.manualReview && (previous.verification || previous.verifications?.length)
            && evidence({ ...previous, officialReport: { workRef: previous.workRef, reportRef: report, summary: previous.text } }) === evidence(event)) return
          const reopened = question && this.db.prepare('SELECT 1 FROM metadata WHERE key=?').get('closed-question:' + previous.id)
          if (report && evidence(previous) !== evidence(event) || reopened) {
            const id = 'revision:' + fingerprint([event.semanticKey, previous.id, evidence(event)])
            this.receiveEvent('snapshot:' + id, id, { ...event, id, semanticKey: id, ...(report && { revisesReport: true }) })
            return
          }
          if (previous.semanticKey !== event.semanticKey) return
        }
      }
      this.receiveEvent('snapshot:' + event.semanticKey,event.semanticKey,event)
    })
  }
  settle(id: string, receipt: ConsumptionReceipt, event?: GatewayEvent): void {
    this.atomic(() => {
      const record = this.command(id)
      if (!record) throw new Error('Unknown Gateway command')
      if (record.consumption) {
        if (JSON.stringify(record.consumption) !== JSON.stringify(receipt)) throw new Error('Immutable consumption receipt changed')
        return
      }
      if (receipt.commandId !== id || receipt.payloadHash !== record.command.hash) throw new Error('Receipt does not identify the submitted command')
      if (record.command.operation === 'stop' && (receipt.triggerId !== record.command.triggerId
        || (receipt.outcome === 'applied' || receipt.ticketId !== undefined) && receipt.ticketId !== record.command.target?.ticketId))
        throw new Error('Receipt does not identify the stop target')
      if (record.command.operation === 'new' && receipt.outcome === 'applied') {
        if (!receipt.ticketId) throw new Error('Applied new command has no ticket')
        const work = this.work(record.command.workRef)!
        if (work.ticketId && work.ticketId !== receipt.ticketId) throw new Error('Work cannot be rebound')
        this.saveWork({ ...work, ticketId: receipt.ticketId, revision: 1 })
      }
      this.db.prepare("UPDATE commands SET transport='recorded',consumption=?,lease_until=0,error=NULL WHERE id=?")
        .run(JSON.stringify(receipt), id)
      if (event) this.receiveEvent(`consumption:${id}`, receipt, event)
    })
  }
  receiveEvent(producerId: string, payload: unknown, event: GatewayEvent): void {
    this.atomic(() => {
      const hash = fingerprint(payload)
      const old = this.db.prepare('SELECT payload_hash FROM source_messages WHERE id=?').get(producerId)
      if (old) { if (old.payload_hash !== hash) throw new Error('Producer message changed its immutable payload'); return }
      const existingSemantic = this.db.prepare('SELECT id FROM events WHERE semantic_key=?').get(event.semanticKey)
      if (existingSemantic) {
        this.db.prepare('INSERT INTO source_messages VALUES (?,?,?)').run(producerId, hash, String(existingSemantic.id))
        return
      }
      if (event.revisesReport && event.reportRef && (event.kind === 'failure' || event.kind === 'result')) {
        // Also runs in downstream ledgers. A reader may have missed intermediate
        // revisions. A reserved manifest stays intact, but its older report
        // must not become eligible again on retirement or generation transfer.
        this.db.prepare(`INSERT OR REPLACE INTO event_delivery_state
          SELECT id,'replaced' FROM events WHERE conversation_id=?
          AND json_extract(value,'$.workRef')=? AND json_extract(value,'$.kind')=?
          AND json_extract(value,'$.reportRef')=?`).run(event.conversationId, event.workRef, event.kind, event.reportRef)
      } else if (event.actionable && (event.kind === 'failure' || event.kind === 'result')) {
        const dup = this.db.prepare(`SELECT id,value,batch_id FROM events WHERE conversation_id=?
          AND json_extract(value,'$.workRef')=? ORDER BY rowid DESC LIMIT 1`).get(event.conversationId, event.workRef)
        const last = dup?.batch_id === null ? JSON.parse(String(dup.value)) as GatewayEvent : undefined
        if (dup && last?.actionable && feedbackIdentity(last) === feedbackIdentity(event)) {
          this.db.prepare('INSERT INTO source_messages VALUES (?,?,?)').run(producerId, hash, String(dup.id))
          return
        }
      }
      this.db.prepare('INSERT OR IGNORE INTO events(id,semantic_key,conversation_id,value) VALUES (?,?,?,?)')
        .run(event.id, event.semanticKey, event.conversationId, JSON.stringify(event))
      const existing = this.db.prepare('SELECT id FROM events WHERE semantic_key=?').get(event.semanticKey)!
      this.db.prepare('INSERT INTO source_messages VALUES (?,?,?)').run(producerId, hash, String(existing.id))
    })
  }
  hasProjectedEvent(conversationId: string, workRef: string, kind: GatewayEvent['kind'], text: string, event?: GatewayEvent): boolean {
    const identity = feedbackIdentity(event ?? { kind, text })
    const rows = this.db.prepare("SELECT value FROM deliveries WHERE conversation_id=? AND state='projected' ORDER BY rowid DESC LIMIT 50").all(conversationId)
    for (const row of rows) {
      const delivery = JSON.parse(String(row.value)) as Delivery
      const latest = delivery.events.findLast(item => item.workRef === workRef)
      if (latest) return feedbackIdentity(latest) === identity
    }
    return false
  }
  /** The original held_failures table also retains temporarily unverifiable questions.
   * Recheck only these held events. They must not occupy the active delivery slot. */
  async reviewHeld(conversationId: string, check: (delivery: Pick<Delivery, 'conversationId' | 'events'>) =>
    Promise<{ obsolete: string[]; held: string[] } | null>): Promise<void> {
    const rows = this.db.prepare(`SELECT h.batch_id,e.value FROM held_failures h CROSS JOIN events e ON e.id=h.event_id
      JOIN event_delivery_state s ON s.event_id=e.id WHERE e.conversation_id=? AND e.batch_id IS NULL AND s.state='inactive'`).all(conversationId)
    for (let offset = 0; offset < rows.length; offset += 10) {
      const page = rows.slice(offset, offset + 10)
      const events = page.map(row => JSON.parse(String(row.value)) as GatewayEvent)
      const review = await check({ conversationId, events })
      if (!review) continue
      this.atomic(() => {
        for (const [i, event] of events.entries()) {
          if (review.held.includes(event.id)) continue
          if (review.obsolete.includes(event.id)) {
            this.db.prepare('DELETE FROM held_failures WHERE event_id=? AND batch_id=?').run(event.id, page[i]!.batch_id!)
          } else {
            this.db.prepare(`UPDATE event_delivery_state SET state='active' WHERE event_id=? AND state='inactive'
              AND EXISTS(SELECT 1 FROM held_failures WHERE event_id=? AND batch_id=?)`).run(event.id, event.id, page[i]!.batch_id!)
          }
        }
      })
    }
  }
  reserve(conversationId: string, generation: number, sessionId: string): Delivery | undefined {
    return this.atomic(() => {
      const active = this.db.prepare("SELECT value FROM deliveries WHERE conversation_id=? AND state NOT IN ('projected','parked') ORDER BY rowid LIMIT 1").get(conversationId)
      if (active) return JSON.parse(String(active.value))
      const rawEvents = this.db.prepare(`SELECT e.value FROM events e LEFT JOIN event_delivery_state s ON s.event_id=e.id
        WHERE e.conversation_id=? AND e.batch_id IS NULL AND COALESCE(s.state='active',json_extract(e.value,'$.actionable'))=1
        ORDER BY e.rowid LIMIT 25`).all(conversationId).map(row => ({ ...JSON.parse(String(row.value)), actionable: true } as GatewayEvent))
      if (!rawEvents.length) return undefined
      const previous = new Map<string, string>()
      const events: GatewayEvent[] = []
      for (const event of rawEvents) {
        if (repeatsFeedback(previous, event)) {
          this.db.prepare("INSERT OR REPLACE INTO event_delivery_state VALUES (?,'inactive')").run(event.id)
          this.db.prepare('DELETE FROM held_failures WHERE event_id=?').run(event.id)
          continue
        }
        events.push(event)
        if (events.length >= 10) break
      }
      if (!events.length) return undefined
      // A released report can be the sole member again. Never reuse its
      // previous native delivery ID or the text generated under that ID.
      // Keep the prior identity across any further sibling retirements.
      const identities = events.map(event => {
        const held = (event.kind === 'failure' || event.kind === 'question') && this.db.prepare('SELECT batch_id FROM held_failures WHERE event_id=?').get(event.id)
        return held ? [event.id, held.batch_id] : event.id
      })
      const payloadHash = fingerprint(events), batchId = `jb_${fingerprint([conversationId,generation,identities])}`
      const delivery: Delivery = { batchId, conversationId, generation, sessionId, events, payloadHash, attempt: 0,
        deliveryId: `${batchId}:0`, state: 'reserved' }
      for (const event of events) this.db.prepare('UPDATE events SET batch_id=? WHERE id=? AND batch_id IS NULL').run(batchId,event.id)
      this.saveDelivery(delivery)
      return delivery
    })
  }
  saveDelivery(delivery: Delivery): void {
    const old = this.db.prepare('SELECT value FROM deliveries WHERE batch_id=?').get(delivery.batchId)
    if (old) {
      const saved = JSON.parse(String(old.value)) as Delivery
      if (saved.payloadHash !== delivery.payloadHash || saved.generation !== delivery.generation || saved.sessionId !== delivery.sessionId ||
        fingerprint(saved.events) !== fingerprint(delivery.events)) throw new Error('Notification manifest is immutable')
    }
    this.db.prepare('INSERT INTO deliveries VALUES (?,?,?,?) ON CONFLICT(batch_id) DO UPDATE SET state=excluded.state,value=excluded.value')
      .run(delivery.batchId, delivery.conversationId, delivery.state, JSON.stringify(delivery))
    if (delivery.state === 'projected' && delivery.events.some(event => event.kind === 'failure' || event.kind === 'question'))
      this.db.prepare('DELETE FROM held_failures WHERE event_id IN (SELECT id FROM events WHERE batch_id=?)').run(delivery.batchId)
  }
  /** A never-admitted stale batch is retired, retaining its manifest; surviving events form a new batch. */
  supersede(batchId: string, obsoleteIds: string[], held: string[] = []): void {
    this.retire(batchId, obsoleteIds, held)
  }
  /** Only after the host has inspected a completed or cancelled native attempt.
   * A reply generated for a mixed manifest cannot be reused for its surviving events. */
  retireReconciled(attempt: Delivery, review: { obsolete: string[]; held: string[] }): void {
    this.retire(attempt.batchId, review.obsolete, review.held, attempt)
  }
  private retire(batchId: string, obsoleteIds: string[], held: string[], reconciled?: Delivery): void {
    this.atomic(() => {
      const row = this.db.prepare('SELECT value FROM deliveries WHERE batch_id=?').get(batchId)
      if (!row) throw new Error('Unknown notification batch')
      const delivery = JSON.parse(String(row.value)) as Delivery
      if (reconciled) {
        const ids = [...obsoleteIds, ...held]
        if (delivery.deliveryId !== reconciled.deliveryId || delivery.payloadHash !== reconciled.payloadHash
          || delivery.recoveryId !== reconciled.recoveryId || delivery.state === 'projected'
          || (delivery.state === 'parked' && !delivery.lastFailure)
          || !ids.length || ids.some(id => !delivery.events.some(event =>
            event.id === id && ticketFailureRef(event) !== undefined)))
          throw new Error('Notification retirement does not match the reconciled failure attempt')
      } else if (delivery.state !== 'reserved') throw new Error('An admitted notification requires DSH reconciliation before retirement')
      for (const event of delivery.events) {
        const current = this.db.prepare('SELECT 1 FROM events WHERE id=? AND batch_id=?').get(event.id,batchId)
        if (!current) continue
        const obsolete = obsoleteIds.includes(event.id) || held.includes(event.id)
        if (held.includes(event.id) && !obsoleteIds.includes(event.id))
          this.db.prepare('INSERT OR REPLACE INTO held_failures VALUES (?,?)').run(event.id, batchId)
        else if (obsolete) this.db.prepare('DELETE FROM held_failures WHERE event_id=?').run(event.id)
        // The parked batch still owns its original event IDs. A reopened
        // question must not re-create that same batch or revive both copies.
        if (obsoleteIds.includes(event.id) && event.kind === 'question')
          this.db.prepare('INSERT OR IGNORE INTO metadata VALUES (?,?)').run('closed-question:' + event.id, '1')
        if (obsolete) this.db.prepare(`INSERT INTO event_delivery_state VALUES (?,'inactive')
          ON CONFLICT(event_id) DO UPDATE SET state='inactive' WHERE state!='replaced'`).run(event.id)
        this.db.prepare('UPDATE events SET batch_id=NULL WHERE id=?').run(event.id)
      }
      // Retirement is not a failed expression that the user should be invited to retry.
      this.saveDelivery({...delivery,state:'parked',lastFailure:undefined,nextAttemptAt:undefined})
    })
  }
  deliveries(conversationId: string): Delivery[] {
    return this.db.prepare('SELECT value FROM deliveries WHERE conversation_id=? ORDER BY rowid').all(conversationId).map(row => JSON.parse(String(row.value)))
  }
  pendingCount(conversationId: string): number {
    return Number(this.db.prepare(`SELECT COUNT(*) AS count FROM events e LEFT JOIN deliveries d ON e.batch_id=d.batch_id
      LEFT JOIN event_delivery_state s ON s.event_id=e.id
      WHERE e.conversation_id=? AND (e.batch_id IS NOT NULL OR COALESCE(s.state='active',json_extract(e.value,'$.actionable'))=1)
      AND (e.batch_id IS NULL OR d.state!='projected')`).get(conversationId)?.count ?? 0)
  }
  eventPage(conversationId: string, cursor = 0, limit = 20): { items: (GatewayEvent & { cursor: number })[]; nextCursor: number } {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('Invalid event page')
    // actionable is delivery state, excluded from the immutable producer payload.
    const rows = this.db.prepare(`SELECT e.rowid,e.value,s.state FROM events e LEFT JOIN event_delivery_state s ON s.event_id=e.id
      WHERE e.conversation_id=? AND e.rowid>? AND (s.state IS NOT 'replaced' OR e.batch_id IS NOT NULL)
      ORDER BY e.rowid LIMIT ?`).all(conversationId,cursor,limit)
    return { items: rows.map(row => ({ ...JSON.parse(String(row.value)),
      ...(row.state && row.state !== 'replaced' && { actionable: row.state === 'active' }),cursor:Number(row.rowid) })),
      nextCursor: rows.length ? Number(rows.at(-1)!.rowid) : cursor }
  }
  /** Caller must reconcile/cancel every old expression first. No live attempt may silently cross generations. */
  transfer(conversationId: string, fromGeneration: number, target: { generation: number; sessionId: string }, switchId: string): void {
    this.atomic(() => {
      if (target.generation !== fromGeneration + 1 || !target.sessionId || !switchId) throw new Error('Invalid generation transfer')
      const key = `switch:${switchId}`, hash = fingerprint([conversationId,fromGeneration,target])
      const existing = this.db.prepare('SELECT value FROM metadata WHERE key=?').get(key)
      if (existing) { if (existing.value !== hash) throw new Error('Session switch identity conflict'); return }
      const old = this.deliveries(conversationId).filter(delivery => delivery.generation === fromGeneration)
      if (old.some(delivery => !['projected','parked'].includes(delivery.state))) throw new Error('Old generation has an unreconciled notification attempt')
      for (const delivery of old.filter(item => item.state === 'parked')) {
        this.db.prepare('UPDATE events SET batch_id=NULL WHERE batch_id=?').run(delivery.batchId)
      }
      this.db.prepare('INSERT INTO metadata VALUES (?,?)').run(key,hash)
    })
  }
}
