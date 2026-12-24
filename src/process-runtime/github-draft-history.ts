/** The group records read-only remote facts independently of the original ticket lifecycle. */
import type { Store } from '../app/store.ts'
import { latestAssignment } from '../core/index.ts'
import { fingerprint, type DraftHistoryView, type GatewayEvent, type WorkLink } from '../jarvis-gateway/contracts.ts'
import type { GatewayLedger, ScheduledDraftRead } from '../jarvis-gateway/ledger.ts'
import type { GatewayService } from '../jarvis-gateway/service.ts'
import { GithubDraftHistoryRegistrationSchema, GithubDraftHistorySchema, type GithubDraftHistory, type GithubDraftHistoryRegistration } from './github-draft-contract.ts'

type Reader = (registration: GithubDraftHistoryRegistration) => Promise<GithubDraftHistory>
const notificationGrace = 30_000
const retryDelay = (attempt: number) => Math.min(15 * 60_000, 2000 * 2 ** Math.min(attempt, 9))

function describe(registration: GithubDraftHistoryRegistration, observation: GithubDraftHistory): string {
  const versions = [registration.repository, registration.head, registration.base, registration.candidateSha, registration.baseSha,
    observation.actualHeadSha, observation.actualBaseSha, observation.pull?.url, observation.pull?.headSha, observation.pull?.baseSha]
  if (versions.every(value => !value || observation.message.includes(value))) return observation.message
  const lines = [observation.message, `${registration.repository} · 来源 ${registration.head} · 本单候选 ${registration.candidateSha}`,
    `目标 ${registration.base} · 交付基线 ${registration.baseSha}`]
  if (observation.actualHeadSha !== undefined) lines.push(`远端来源 ${observation.actualHeadSha ?? '不存在'}`)
  if (observation.actualBaseSha !== undefined) lines.push(`远端目标 ${observation.actualBaseSha ?? '不存在'}`)
  const pr = observation.pull
  if (pr) lines.push(`${observation.pullRead === 'cached' ? '此前保存的' : ''}${pr.draft ? '草稿' : '正式'} PR #${pr.number}（${pr.state === 'open' ? '打开' : '已关闭'}） ${pr.url}`,
    `PR 来源 ${pr.headSha} · 目标 ${pr.baseSha}`)
  return lines.join('\n')
}

function verifiedFacts(value: GithubDraftHistory): GithubDraftHistory | undefined {
  // Older owners certified a fresh PR in the successful pull state. Its presence alone could also mean a cached receipt.
  const currentPull = value.pull && (value.pullRead === 'current' || value.state === 'pull')
  if (!currentPull && value.actualHeadSha === undefined && value.actualBaseSha === undefined && value.state !== 'pushed') return
  if (!value.pull || currentPull) return value
  const { pull: _pull, pullRead: _pullRead, ...fresh } = value
  return fresh
}

/** Reconciles the original group's registered GitHub operations without issuing writes or changing a ticket's business state. */
export class GithubDraftHistoryTracker {
  private active?: Promise<void>
  private closed = false
  constructor(private readonly store: Store, private readonly ledger: GatewayLedger, private readonly gateway: GatewayService,
    private readonly clock: () => number = Date.now) {}

  lookup(operationId: string): GithubDraftHistoryRegistration | undefined { return this.ledger.draftRegistration(operationId) }

  remember(input: GithubDraftHistoryRegistration): void {
    if (this.closed) throw new Error('草稿历史登记已经关闭。')
    const record = GithubDraftHistoryRegistrationSchema.parse(input), existing = this.lookup(record.operationId)
    if (existing) {
      if (fingerprint({ ...existing, repository: existing.repository.toLowerCase() }) !== fingerprint({ ...record, repository: record.repository.toLowerCase() }))
        throw new Error('本操作已绑定其他工单、连接或候选版本。')
      return
    }
    const work = this.ledger.work(record.workRef), ticket = this.store.tickets.get(record.ticketId)
    const scope = ticket && this.gateway.draftRequirement(ticket.id)
    if (!work || work.ticketId && work.ticketId !== record.ticketId || !ticket || this.ledger.command(work.commandId)?.command.triggerId !== ticket.origin.triggerId ||
      !scope || scope.decisionId !== ticket.decisionId || scope.workRef !== record.workRef || scope.repository.toLowerCase() !== record.repository.toLowerCase() ||
      scope.head !== record.head || scope.base !== record.base) throw new Error('草稿历史与已核实的集团原工单或分支范围不符。')
    this.ledger.registerDraftRead(record, this.clock())
  }

  poll(read: Reader): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.active) return this.active
    const due = this.ledger.nextDraftRead(this.clock())
    if (!due) return Promise.resolve()
    this.active = Promise.resolve().then(() => this.observe(due, read)).finally(() => { this.active = undefined })
    return this.active
  }

  close(): void { this.closed = true }

  private async observe(due: ScheduledDraftRead, read: Reader): Promise<void> {
    if (this.closed) return
    const r = due.registration, work = this.ledger.work(r.workRef)
    if (!work || work.ticketId && work.ticketId !== r.ticketId) return
    const prior = work.githubDraftHistory?.find(item => item.registration.operationId === r.operationId)
    // A confirmed PR only awaits the original ticket's ordinary receipt or a historical notification after interruption.
    if (prior?.latest.state === 'pull' && prior.latest.reconciliation !== 'pending') { this.record(due, work, prior.latest, prior.checkedAt); return }
    let observation: GithubDraftHistory
    try {
      observation = GithubDraftHistorySchema.parse(await read({ ...r }))
      const pr = observation.pull
      if (observation.operationId !== r.operationId || pr && pr.url.toLowerCase() !== `https://github.com/${r.repository}/pull/${pr.number}`.toLowerCase() ||
        observation.state === 'pull' && pr?.headSha !== r.candidateSha) throw new Error('草稿历史回执与原工单不符。')
    } catch {
      observation = { operationId: r.operationId, state: 'unavailable', message: '管理部暂时无法核实本单 GitHub 远端状态，稍后将继续核对。' }
    }
    if (this.closed) return
    if (observation.state === 'unavailable' && !observation.pull) {
      const previousPull = prior?.latest.pull ?? prior?.lastVerified?.observation.pull
      if (previousPull) observation = { ...observation, pull: previousPull, pullRead: 'cached' }
    }
    this.record(due, work, observation)
  }

  private record(due: ScheduledDraftRead, work: WorkLink, latest: GithubDraftHistory, previouslyChecked?: string): void {
    const r = due.registration, prior = work.githubDraftHistory?.find(item => item.registration.operationId === r.operationId)
    const now = this.clock(), at = new Date(now).toISOString(), changed = !prior || fingerprint(prior.latest) !== fingerprint(latest)
    const since = changed ? now : due.since, attempts = changed ? 0 : due.attempts + 1, revision = due.revision + Number(changed)
    const checkedAt = previouslyChecked ?? at
    const fresh = verifiedFacts(latest)
    const lastVerified = fresh ? { observation: fresh, at: checkedAt } : prior?.lastVerified
    let summary = describe(r, latest)
    if (latest.reconciliation === 'pending') summary += '\n写入仍待原连接核销，后续将继续查证，不会重复发送。'
    if (lastVerified && !fresh) summary += `\n上次核实（${lastVerified.at}）\n${describe(r, lastVerified.observation)}`
    const view: DraftHistoryView = { registration: r, latest, checkedAt, summary, ...(lastVerified && { lastVerified }) }
    const ticket = this.store.tickets.get(r.ticketId), report = ticket && latestAssignment(ticket)?.report
    const alreadyDelivered = latest.state === 'pull' && latest.reconciliation !== 'pending' && ticket?.ended?.outcome === 'completed' && report?.state === 'ready' &&
      report.summary.includes(latest.pull!.url) && report.summary.includes(r.candidateSha)
    const needsUpdate = !!ticket?.cancellation || !!ticket?.ended || report?.state === 'blocked' || report?.state === 'failed' ||
      latest.state === 'conflict' || latest.state === 'unavailable' || now - since >= notificationGrace
    let notified = !changed && due.notified, event: GatewayEvent | undefined
    if (needsUpdate && !alreadyDelivered && !notified) {
      const id = `github-draft:${r.operationId}:${revision}`
      event = { id, semanticKey: id, workRef: r.workRef, conversationId: work.conversationId, kind: 'message', at, actionable: true, text: summary }
      notified = true
    }
    const done = latest.state === 'pull' && latest.reconciliation !== 'pending' && (alreadyDelivered || notified)
    this.ledger.saveDraftRead(work, view, { due: done ? null : now + retryDelay(attempts), since, attempts, revision, notified }, event)
  }
}
