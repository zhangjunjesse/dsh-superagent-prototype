/** Submission validation and bounded projections, with explicit dependencies and no execution loop. */
import { latestAssignment, ticketStage, type Ticket } from '../core/index.ts'
import { AutonomySchema, boundedText, repeatsFeedback, reviewFailureStates, ticketFailureRef, commandFingerprint, commandId, fingerprint, referenceUrls, referenceIdentity, QuerySchema, SubmitSchema, type Command, type Delivery, type Identity, type SubmitResult,
  type SuperagentBackend, type Target, type UserTurn, type WorkLink } from './contracts.ts'
import { ticketFailureStatus } from './pump.ts'
import type { GatewayLedger } from './ledger.ts'
import { currentDraftGrant, draftInstruction, draftRequirement } from './draft-grant.ts'

function workStatus(work: WorkLink, ticket: Ticket | undefined, record: ReturnType<GatewayLedger['command']>) {
  if (ticket) return ticket.ended?.outcome ?? (ticket.cancellation ? 'cancelling' : ticketStage(ticket))
  return work.ticketId ? 'unavailable' : record?.consumption?.outcome ?? (record?.transport === 'rejected' ? 'rejected' : 'queued')
}

function submitReceipt(status: 'queued' | 'replayed', command: Command) {
  const { id: commandId, workRef, receivedAt, predecessorWorkRef } = command
  return { status, commandId, workRef, receivedAt, ...(predecessorWorkRef ? { predecessorWorkRef } : {}) }
}

/** Connects one trusted local principal to their Gateway work; model input never supplies identity. */
export class GatewayService {
  constructor(readonly ledger: GatewayLedger, readonly backend: SuperagentBackend, readonly identity: Identity,
    private readonly clock: () => number = Date.now,
    private readonly options: { resumeCompletedCommands?: boolean; canResumeCompleted?: (ticket: Ticket) => boolean } = {}) {}
  private canResume(ticket: Ticket): boolean {
    return this.options.resumeCompletedCommands === true && ticket.ended?.outcome === 'completed' && ticket.ended.by !== 'human'
      && (this.options.canResumeCompleted?.(ticket) ?? true)
  }
  private canSubmit(ticket: Ticket): boolean {
    return (!ticket.ended && !ticket.cancellation) || this.canResume(ticket)
  }
  /** Display hint only. Read through the original ledger and ticket authority
   * without minting a target token or resolving files, decisions or questions. */
  submissionHints(workRefs: readonly string[], { includeStatus = false } = {}) {
    return workRefs.map(workRef => {
      const work = this.ledger.work(workRef)
      const ticket = work?.ticketId && this.backend.available() ? this.backend.ticket(work.ticketId) : undefined
      const hint = { workRef, canSubmit: !!ticket && this.canSubmit(ticket) }
      if (!includeStatus) return hint
      const status = work ? workStatus(work, ticket, work.ticketId ? undefined : this.ledger.command(work.commandId)) : 'not_found'
      return { ...hint, status: typeof status === 'string' ? status : status.stage }
    })
  }
  /** In-process equivalent of the organization gateway's per-owner batch. */
  workAvailability(workRefs: readonly string[], options?: { includeStatus?: boolean }) {
    return new Map(this.submissionHints(workRefs, options).map(({ workRef, ...hint }) => [workRef, hint]))
  }
  private isTerminalSelection(workRef: string, conversationId: string): boolean {
    const work = this.ledger.work(workRef)
    if (!work || work.conversationId !== conversationId) return false
    if (work.ticketId) {
      if (!this.backend.available()) return false
      const ticket = this.backend.ticket(work.ticketId)
      return !!ticket && !!ticket.ended && !this.canResume(ticket)
    }
    const record = this.ledger.command(work.commandId)
    return !!record && (record.transport === 'rejected' || (!!record.consumption && record.consumption.outcome !== 'applied'))
  }
  /** Called by the host against the original group ticket immediately before each write. */
  draftGrant(ticketId: string) { return currentDraftGrant(this.ledger, this.backend, ticketId) }
  /** Only the original result reviewer consumes this historical scope; it conveys no permission to write. */
  draftRequirement(ticketId: string) { return draftRequirement(this.ledger, this.backend, ticketId) }
  submit(raw: unknown, origin: UserTurn): SubmitResult {
    if (origin.source !== 'user' || origin.autonomy || origin.userMessageId?.startsWith('matter-autonomy:'))
      return { status: 'denied', reason: '后台反馈没有用户交办权限。' }
    return this.enqueue(raw, origin)
  }
  resolveAutonomy(origin: UserTurn) {
    const grant = origin.autonomy
    if (!grant || origin.source !== 'background' || origin.userMessageId !== `matter-autonomy:${grant.matterId}:${grant.batchId}`) return
    const saved = this.ledger.resolveAutonomy(commandId(this.identity, origin))
    if (!saved || saved.origin.conversationId !== origin.conversationId || saved.origin.autonomy?.grantId !== grant.grantId
      || saved.origin.autonomy.ordinal !== grant.ordinal) return { status: 'denied' }
    return submitReceipt('replayed', saved)
  }
  /** Internal host entry, separate from the user-turn submission surface. */
  submitAutonomous(raw: unknown, origin: UserTurn): SubmitResult {
    const proof = AutonomySchema.safeParse(origin.autonomy), input = SubmitSchema.safeParse(raw)
    const denied = { status: 'denied' as const, reason: '托管命令与已核实授权不一致。' }
    if (!proof.success || !input.success || origin.source !== 'background' || origin.userContext?.involvement !== 'auto'
      || !origin.sessionId || !Number.isSafeInteger(origin.generation) || origin.selectedWorkRef !== proof.data.workRef
      || origin.userMessageId !== `matter-autonomy:${proof.data.matterId}:${proof.data.batchId}`
      || input.data.operation !== proof.data.operation || (input.data.operation === 'new' && input.data.references.length)
      || (input.data.operation === 'answer' && origin.selectedQuestionId !== input.data.questionToken)
      || [origin.text, input.data.request.summary].some(text => text.includes('[RSI-'))) return denied
    const work = this.ledger.work(proof.data.workRef), order = work && this.ledger.command(work.commandId)?.command
    if (!order || !work || work.conversationId !== origin.conversationId || order.origin.text.includes('[RSI-')
      || order.origin.autonomy && order.origin.autonomy.matterId !== proof.data.matterId) return denied
    const ticket = work.ticketId ? this.backend.ticket(work.ticketId) : undefined
    if (ticket?.ended?.by === 'human' || ticket?.cancellation || ticket?.attention && !ticket.attention.answeredBy && input.data.operation !== 'answer') return denied
    return this.enqueue(input.data, origin)
  }
  private enqueue(raw: unknown, origin: UserTurn): SubmitResult {
    const parsed = SubmitSchema.safeParse(raw)
    if (!parsed.success) return { status: 'needs_clarification', reason: '交办参数不完整或超出支持范围。' }
    const input = parsed.data
    if (origin.selectedQuestionId && input.operation !== 'answer') {
      return { status: 'needs_clarification', reason: '当前消息正在回答一个具体问题；如要另行交办或停止任务，请先取消问题关联并明确说明。' }
    }
    if (!origin.userMessageId || !origin.conversationId || !origin.text.includes(input.request.quote)) {
      return { status: 'denied', reason: '要求必须引用当前真实用户消息中的原文。' }
    }
    let predecessorWorkRef: string | undefined
    if (origin.selectedWorkRef && input.operation === 'new') {
      const id = commandId(this.identity, origin), existing = this.ledger.command(id)
      if (existing?.command.predecessorWorkRef === origin.selectedWorkRef || this.isTerminalSelection(origin.selectedWorkRef, origin.conversationId)) {
        predecessorWorkRef = origin.selectedWorkRef
      } else {
        return { status: 'needs_clarification', reason: '当前消息已关联一个任务；如要新建任务，请先取消任务关联。' }
      }
    }
    const id = commandId(this.identity, origin)
    const target = 'targetToken' in input ? this.ledger.getTarget(input.targetToken) : undefined
    if ('targetToken' in input && !target) return { status: 'conflict', reason: '任务引用已失效，请重新查询。' }
    if (target && this.ledger.work(target.workRef)?.conversationId !== origin.conversationId) {
      return { status: 'denied', reason: '这项工作属于其他对话，请回到原对话操作。' }
    }
    if (target && origin.selectedWorkRef && origin.selectedWorkRef !== target.workRef) {
      return { status: 'needs_clarification', reason: `当前消息已关联任务 ${origin.selectedWorkRef}，请使用该任务的最新引用。` }
    }
    if (target && !origin.selectedWorkRef && !origin.text.includes(target.workRef)) {
      return { status: 'needs_clarification', reason: `请确认任务 ${target.workRef}；搜索结果本身不代表用户选择。` }
    }
    const questionId = input.operation === 'answer' ? input.questionToken : undefined
    if (questionId && origin.selectedQuestionId && origin.selectedQuestionId !== questionId) {
      return { status: 'conflict', reason: '你回复的问题已经改变，不能把旧答案应用到新问题。' }
    }
    if (questionId && !origin.selectedQuestionId && !origin.text.includes(questionId)) {
      return { status: 'needs_clarification', reason: '请从对应问题选择回答，确认答案所对应的问题。' }
    }
    if (questionId && questionId !== target?.attentionId) return { status: 'conflict', reason: '问题已改变，请查看当前问题。' }
    const references = input.operation === 'new' ? input.references : []
    const userReferences = new Set(referenceUrls(origin.text).map(value => referenceIdentity(value)))
    if (references.some(url => !userReferences.has(referenceIdentity(url)))) return { status: 'denied', reason: '资料引用必须来自当前用户消息中的完整链接。' }
    const workRef = target?.workRef ?? `JW-${id.slice(3,15)}`
    // A changed model summary is not a different authorization or a second action slot.
    const old = this.ledger.command(id)
    const evidence = { identity: this.identity, origin, operation: input.operation, quote: input.request.quote, references,
      ...(target ? { target } : {}), ...(questionId ? { questionId } : {}),
      ...(predecessorWorkRef ? { predecessorWorkRef } : {}),
      draftInstruction: origin.autonomy ? undefined : old ? old.command.draftInstruction : draftInstruction(origin, input.request.quote, target) }
    const hash = commandFingerprint(evidence)
    if (old) return old.command.hash === hash
      ? submitReceipt('replayed', old.command)
      : { status: 'conflict', reason: '这条用户消息已登记另一项操作，不能在重试中改目标或操作。' }
    if (!this.backend.available()) return { status: 'unavailable', reason: '任务执行入口尚未就绪，未提交。' }
    if (target) {
      const ticket = this.backend.ticket(target.ticketId)
      const resumesCompleted = input.operation === 'append' && !!ticket && this.canResume(ticket)
      if (ticket && ticket.decisionId === target.decisionId && input.operation === 'append' && this.options.resumeCompletedCommands
        && ticket.ended?.outcome === 'completed' && ticket.ended.by !== 'human' && !resumesCompleted) {
        return { status: 'unsupported', reason: '这个已完成的下级任务暂不支持原任务续改；未提交新任务，请先明确新的交办要求。' }
      }
      if (!ticket || ticket.decisionId !== target.decisionId || ((ticket.ended || ticket.cancellation) && input.operation !== 'stop' && !resumesCompleted)) {
        return { status: 'conflict', reason: '任务已结束或授权关联改变，请重新查询。' }
      }
      if (questionId && (ticket.attention?.id !== questionId || ticket.attention?.answeredBy)) return { status: 'conflict', reason: '原问题已不再等待回答。' }
    } else if (references.length && this.backend.related(references).length) {
      return { status: 'unsupported', reason: '该资料已关联到底座现有任务；首期不自动接管或另建重复任务。' }
    }
    const command: Command = { ...evidence, id, hash, triggerId: `jarvis:${id}`, threadId: id, workRef,
      origin: structuredClone(origin), summary: input.request.summary, receivedAt: new Date(this.clock()).toISOString() }
    const result = this.ledger.enqueue(command)
    return result === 'conflict' ? { status: 'conflict', reason: '任务关联在提交时已改变。' }
      : submitReceipt(result, command)
  }
  query(raw: unknown) {
    const input = QuerySchema.parse(raw)
    if (input.operation === 'get') {
      const work = this.ledger.work(input.workRef)
      return work ? this.project(work, true) : { status: 'not_found' }
    }
    const items = this.ledger.works(input.query, input.cursor, input.limit + 1)
    return { items: items.slice(0,input.limit).map(work => this.project(work, false)),
      nextCursor: items.length > input.limit ? input.cursor + input.limit : null }
  }
  /** Private, read-only delivery check. Unknown authority must neither authorize nor discard a notification. */
  failureStates(conversationId: string, reports: readonly { workRef: string; failureRef: string }[]) {
    return reports.map(request => {
      try {
        const work = this.ledger.work(request.workRef)
        if (!work?.ticketId || work.conversationId !== conversationId) return { ...request, status: 'missing' }
        if (!this.backend.available()) return { ...request, status: 'unavailable' }
        const ticket = this.backend.ticket(work.ticketId)
        const status = ticket?.id === work.ticketId ? ticketFailureStatus(ticket, request.failureRef, this.backend) : 'missing'
        return { ...request, status }
      } catch {
        return { ...request, status: 'unavailable' }
      }
    })
  }
  reviewFailures(delivery: Pick<Delivery, 'events' | 'conversationId'>) {
    const failures = delivery.events.filter(event => ticketFailureRef(event) !== undefined)
    const reports = failures.map(event => ({ workRef: event.workRef, failureRef: ticketFailureRef(event)! }))
    return reviewFailureStates(failures, this.failureStates(delivery.conversationId, reports))
  }
  /** A question needs a live answer target. Unknown ownership defers only that question. */
  reviewPending(delivery: Pick<Delivery, 'events' | 'conversationId'>) {
    const review = this.reviewFailures(delivery)
    for (const event of delivery.events) {
      if (event.kind !== 'question') continue
      let ticket: Ticket | undefined
      try {
        const work = this.ledger.work(event.workRef)
        if (work?.ticketId && work.conversationId === delivery.conversationId && this.backend.available()) {
          const current = this.backend.ticket(work.ticketId)
          if (current?.id === work.ticketId) ticket = current
        }
      } catch { /* A failed lookup is not evidence that the question closed. */ }
      if (!ticket) review.held.push(event.id)
      else if (ticket.ended || !ticket.attention || ticket.attention.id !== event.attentionId || ticket.attention.answeredBy)
        review.obsolete.push(event.id)
    }
    return review
  }
  /** Call only after DSH inspection proves this reserved attempt has not been admitted. */
  reviewDelivery(delivery: Delivery): boolean {
    const stale = this.reviewPending(delivery)
    const previous = new Map<string, string>()
    const obsolete = delivery.events.filter(event => {
      if (stale.obsolete.includes(event.id) || repeatsFeedback(previous, event)) return true
      if (event.kind !== 'failure' || stale.held.includes(event.id)
        || !this.ledger.hasProjectedEvent(delivery.conversationId, event.workRef, 'failure', event.text, event)) return false
      if (ticketFailureRef(event) !== undefined) return true
      const work = this.ledger.work(event.workRef)
      return !!(work?.ticketId && this.backend.ticket(work.ticketId)?.ended)
    }).map(event => event.id)
    if (obsolete.length || stale.held.length) {
      this.ledger.supersede(delivery.batchId, obsolete, stale.held)
      return false
    }
    return true
  }
  private project(work: WorkLink, detail: boolean) {
    const record = this.ledger.command(work.commandId)
    const ticket = work.ticketId && this.backend.available() ? this.backend.ticket(work.ticketId) : undefined
    const previous = record?.command.predecessorWorkRef
    const head = { workRef: work.workRef, title: work.title, ...(record ? { receivedAt: record.command.receivedAt } : {}),
      ...(previous && previous !== work.workRef && this.ledger.work(previous)?.conversationId === work.conversationId
        ? { predecessorWorkRef: previous } : {}),
      ...(detail && work.githubDraftHistory?.length ? { githubDraftHistory: work.githubDraftHistory } : {}) }
    const status = workStatus(work, ticket, record)
    if (!ticket) {
      const reason = record?.consumption?.reason ?? record?.error
      return { ...head, status,
        ...(reason === undefined ? {} : { reason }), canSubmit: false }
    }
    const target: Target = { token: `jt_${fingerprint([this.identity,work.workRef,work.revision,ticket.id,ticket.decisionId,ticket.attention?.id,!!ticket.ended])}`,
      workRef: work.workRef, ticketId: ticket.id, revision: work.revision, decisionId: ticket.decisionId,
      ended: !!ticket.ended, ...(ticket.attention ? { attentionId: ticket.attention.id } : {}) }
    this.ledger.target(target)
    const assignment = latestAssignment(ticket)
    // DSH validates the returned value before JSON rendering; absent fields must not contain undefined.
    return { ...head, status, updatedAt: ticket.updatedAt, canSubmit: this.canSubmit(ticket),
      ...(ticket.ended?.by === 'human' ? { stoppedByUser: true } : {}),
      targetToken: target.token, ...(!ticket.ended && ticket.attention && !ticket.attention.answeredBy
        ? { question: { id: ticket.attention.id, text: boundedText(ticket.attention.question) } } : {}),
      ...(assignment?.report ? { result: { state: assignment.report.state, summary: boundedText(assignment.report.summary, detail ? 4000 : 240),
        ref: `ticket/${ticket.id}/report/${assignment.id}` } } : {}),
      ...(detail ? { originalRequest: boundedText(record?.command.quote ?? '',4000), references: record?.command.references ?? [] } : {}) }
  }
}
