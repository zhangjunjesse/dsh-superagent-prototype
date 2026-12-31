/** Serves paginated context resources to orchestrator_read so large bodies stay out of model prompts until requested. */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { UserError, key, latestReport, reached, runningAssignment, threadKey, type ResultReview, type Ticket, type Trigger } from '../core/index.ts'
import { isForwardedHelp } from '../core/worker-help.ts'
import { batchOf, gatewaySummaryFields, inputMessage, inputResource, triggerMessage, USER_AUTHORIZATION_NOTE, userAuthorizationFields, userAuthorizationText, workerSessionId } from '../executor/dsh.ts'
import { readGithub } from '../sources/github-read.ts'
import { feishuReferences, feishuRead } from '../sources/feishu-read.ts'
import { feishuRef } from '../sources/feishu.ts'
import { feishuTriggerId } from '../sources/feishu-trigger.ts'
import { ASSIGNMENTS, INPUTS, assignmentLine, coveredPages, decisionCard, decisionDetails, fitTextPage, inputLine, newestPage, preview, textPage, threadCard, ticketCard,
  ticketDetails, triggerCard, type TicketThread } from './cards.ts'
import { threadTitle } from './views/records.ts'
import { transcriptEntry } from './context.ts'
import { builtInParts, defaultPrompts } from './prompts.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Commands } from '../infra/commands.ts'
import type { PromptVersion, Prompts } from './prompts.ts'
import type { Sessions } from './sessions.ts'
import type { Settings } from './settings.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import type { SessionNativePort } from './runtime-ports.ts'
import type { TextCache } from './cache.ts'
import { originalReviewText, readBudget, reviewContinuation, reviewHistory, reviewView } from '../process-runtime/delegation-history.ts'
import { type DelegationViewProvider, delegationSourceInputCard, delegationSourceInputText, delegationSourceText, delegationTaskCard, delegationTaskConstraints, delegationTaskContext } from '../sources/delegation-context.ts'

/** Resource descriptors exposed via orchestrator_read, marking which resources worker sessions may also read for their own ticket. */
export const RESOURCES: readonly { name: string; holds: string; executor?: true }[] = [
  { name: 'tickets', holds: '工单按新到旧排列。报告 ready、blocked、failed 对应 person/review、person/blocked、person/failed。待答复为 person/answer，输入未送达为 person/delivery，执行中或排队为 working 或 working/queued，正在等待后续消息为 idle。已结束的显示结果' },
  { name: 'triggers', holds: '触发消息与去向，最新在前' },
  { name: 'threads', holds: '订阅的讨论、名称、工单、评估和轮询错误，最近活动在前' },
  { name: 'thread/<key>', holds: '讨论名称、链接、工单、最近决策和消息，最新在前', executor: true },
  { name: 'decisions', holds: 'decisions, newest first' },
  { name: 'decision/<id>', holds: 'one decision with its audit' },
  { name: 'ticket/<id>', holds: '工单、触发消息、决策、讨论及最新指派、报告开头和输入，含已显示条数', executor: true },
  { name: 'ticket/<id>/assignment', holds: 'its assignment text', executor: true },
  { name: 'ticket/<id>/assignments', holds: '历次指派和报告开头，最新在前', executor: true },
  { name: 'ticket/<id>/inputs', holds: 'its inputs, newest first', executor: true },
  { name: 'ticket/<id>/result', holds: 'its latest report', executor: true },
  { name: 'ticket/<id>/report/<id>', holds: '该次指派的报告', executor: true },
  { name: 'ticket/<id>/review/<id>', holds: '复核材料。指定 offset 或 limit 可读完整原始证据和判断', executor: true },
  { name: 'ticket/<id>/review/<id>/v/<digest>', holds: '用 next_resource 和 next_offset 续读同一版本', executor: true },
  { name: 'ticket/<id>/continuation/<id>', holds: '原授权内复核后安排的余项', executor: true },
  { name: 'ticket/<id>/transcript', holds: '执行记录，最新在前', executor: true },
  { name: 'ticket/<id>/message/<n>', holds: '指定的一条执行记录', executor: true },
  { name: 'ticket/<id>/input/<id>', holds: '工单收到的一条输入', executor: true },
  { name: 'trigger/<id>', holds: '触发消息原文、去向、所回复的消息和同一讨论中的前后消息', executor: true },
  { name: 'settings', holds: '各项设置及保存所需版本，策略和来源只列摘要，其余完整' },
  { name: 'settings/<block>', holds: 'orchestrator_settings_save 所需完整配置，支持 policy、eval、executor、pause、source:<id>' },
  { name: 'prompts', holds: '各会话使用的提示词版本、技能及版本历史' },
  { name: 'prompts/<revision>', holds: '指定版本的提示词，current 表示当前会话使用的版本', executor: true },
  { name: 'prompts/defaults', holds: '默认提示词配置及可按键名覆盖的原文' },
  { name: 'prompt-preview/<id>', holds: 'orchestrator_prompts_save 生成的完整预览' },
  { name: 'models', holds: 'model providers, the DSH default and each role\'s model' },
  { name: 'models/<provider>', holds: 'one provider\'s models' },
  { name: 'feishu/<trigger-id>/…', holds: 'a Feishu original, as the dsh-superagent-feishu skill describes', executor: true },
  { name: 'github/…', holds: 'a GitHub original, as the dsh-superagent-github skill describes', executor: true },
  { name: 'delegation/<trigger-id>/source', holds: 'the fixed parent task\'s complete original source text; material does not expand the parent accepted scope', executor: true },
  { name: 'delegation/<trigger-id>/input/<index>', holds: 'a real user input already admitted to the fixed originating task, with its preserved source identity; evidence does not expand authority', executor: true },
  { name: 'delegation/<trigger-id>/assignment', holds: 'the fixed parent task\'s original execution assignment and its authorization constraints', executor: true },
  { name: 'delegation/<id>/history/<key>', holds: 'view', executor: true },
  { name: 'page/…', holds: 'oversize JSON by returned URI', executor: true },
  { name: 'delegation/<trigger-id>/ancestor/<index>', holds: 'one verified ancestor assignment; its accepted scope continues to constrain every later delegation', executor: true },
]
export const resourceGrammar = (executor: boolean): string => RESOURCES.filter(resource => !executor || resource.executor)
  .map(resource => `${resource.name}: ${resource.holds}`).join('; ')

export interface ResourceHost {
  materialFetch?: Pick<import('../process-runtime/material-fetch.ts').MaterialFetch, 'read'>
  readonly delegationView?: DelegationViewProvider
  readonly store: Pick<Store, 'get' | 'settings' | 'triggers' | 'tickets' | 'threads' | 'read' | 'decisions' | 'replyStatus'>
  readonly pages: TextCache
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'skills' | 'defaultChanged'>
  readonly commands: Commands
  readonly masterId: string
  readonly context: Context
  readonly native?: Pick<SessionNativePort, 'inspect' | 'modelCatalog'>
  promptVersion(sessionId: string): PromptVersion
  /** Whether a Session may read `revision` (the revision it currently runs under or any revision it ran under previously). */
  mayRead(sessionId: string, revision: number): boolean
  feishuPageSize(): number
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
}
export interface MainResourceHost extends ResourceHost {
  readonly sessions: Pick<Sessions, 'status' | 'modelRetry'>
  readonly settings: Pick<Settings, 'view' | 'block'>
}
type ReviewCursor = { uri: string; commit?: () => void }
interface Read {
  host: ResourceHost; resource: string; rest: string; offset: number; limit?: number
  explicitPage: boolean
  sessionId: string; ticketId?: string; signal?: AbortSignal; workerAssignment?: string
  reviewCursor?: ReviewCursor
}
type Route = readonly [name: string, read: (read: Read) => unknown]

/** Enforces that main-Session-only resources cannot be read by worker Sessions. */
const main = ({ host, ticketId }: Read): MainResourceHost => {
  if (ticketId || !('settings' in host)) throw new Error('This resource belongs to the main Session')
  return host as MainResourceHost
}
const text = ({ resource, offset, limit, ticketId }: Read, body: string, nextResource?: string) =>
  textPage(resource, body, offset, limit ?? 4000, readBudget(!!ticketId), nextResource)

// All items pass through the same authorized read. Stage cursors per batch until we know which pages fit.
const batchReviewCursors = new AsyncLocalStorage<Map<string, ReviewCursor>>()
function reviewCursor(read: Read, original: string, body: string) {
  const uri = reviewContinuation(original, body, read.sessionId, !!read.ticketId, read.workerAssignment)
  const cacheKey = key('review-cursor', read.sessionId, read.workerAssignment ?? '', original)
  if (read.resource === original && read.offset === 0) {
    const { pages } = read.host
    read.reviewCursor = { uri, commit: () => pages.set(cacheKey, uri) }
  } else {
    const expected = read.resource === original ? read.host.pages.get(cacheKey) : read.resource
    if (!expected) throw new Error('Missing review cursor. Read the original URI at offset 0 or use next_resource')
    if (expected !== uri) throw new Error('Stale review version. The review changed. Restart from the original URI at offset 0')
    read.reviewCursor = { uri }
  }
  return uri
}
function list<T>({ offset, limit }: Read, fetch: (offset: number, count: number) => T[]) {
  const size = Math.min(limit ?? 20, 50)
  const items = fetch(offset, size + 1)
  return { items: items.slice(0, size), next_offset: items.length > size ? offset + size : null }
}
/** Check whether a worker session's ticket is authorized to read a trigger (via delivery, ticket origin, or followed thread). */
const readable = (host: ResourceHost, ticket: Ticket, trigger: Trigger): boolean => reached(ticket, trigger, key => host.store.threads.get(key))
  || ticket.origin.triggerIds.includes(trigger.id) || trigger.threads.some(ref => ticket.follows?.some(follow => follow.thread === threadKey(ref)))
const trigger = (host: ResourceHost, id: string, ticketId?: string): Trigger => {
  const found = host.store.triggers.get(id)
  if (!found) throw new UserError('unknownTrigger')
  const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
  if (ticketId && (!ticket || !readable(host, ticket, found))) throw new UserError('notReached')
  return found
}
/** Fetch and cache a source resource on offset 0, serving subsequent offsets from the session cache. */
async function sourcePage(read: Read, source: string, fetch: () => Promise<unknown>) {
  const { host, resource, offset, sessionId } = read
  const body = offset === 0 ? JSON.stringify(await fetch()) : host.pages.get(`${sessionId}:${resource}`)
  if (body === undefined) throw new Error(`Read this ${source === 'feishu' ? 'Feishu' : 'GitHub'} resource from offset 0 first`)
  if (offset === 0) host.pages.set(`${sessionId}:${resource}`, body)
  return text(read, body)
}
const THREAD_DECISIONS = 5
const triggerLine = (trigger: Trigger) => ({ trigger_id: trigger.id, actor: trigger.actor.id, human: trigger.human, at: trigger.at,
  preview: preview(trigger.text), chars: trigger.text.length, read: `trigger/${trigger.id}` })
async function transcript(host: ResourceHost, ticketId: string) {
  if (host.native) return host.native.inspect(workerSessionId(ticketId))
  return (await host.context.sessionController.inspect(workerSessionId(ticketId) as SessionId)).events
}

/** Default review reads retain the original UTF-16 text cursor. Only the authorized, already filtered ticket
 * contributes rows. Incomplete evidence always leads back to the original resource, never to a generated summary. */
function reviewDossier(read: Read, ticket: Ticket, assignment: Ticket['assignments'][number], review: ResultReview) {
  const worker = !!read.ticketId, root = `ticket/${ticket.id}`, budget = readBudget(worker)
  const { evidence, delta, latest_review_id, body } = reviewHistory(read.host.store, ticket, assignment, review)
  const origin = ticket.origin.triggerId
  const source = read.host.store.triggers.get(origin) ? trigger(read.host, origin, read.ticketId) : undefined
  const delegated = source && delegationTaskContext(source)
  const original = delegated ? `delegation/${origin}/source` : `trigger/${origin}`
  const goal = delegated ? delegationSourceText(delegated.source) : source?.text
  const summary = evidence?.summary ?? review.summary
  const versions = evidence?.generated.artifacts ?? []
  const rows = ticket.assignments.slice(-ASSIGNMENTS).reverse().map(item => assignmentLine(ticket, item))
  // A long review chain can outweigh the dossier by itself. Keep its index available on the original list.
  const large = rows.findIndex(row => JSON.stringify(row).length > budget / 3)
  if (large >= 0) rows.length = large
  const inputs = ticket.inputs.slice(-INPUTS).reverse().map(input => {
    const line = inputLine(ticket, input, worker)
    if (input.kind === 'note' && input.text.length <= 160) return { ...line, text: input.text }
    if (input.kind === 'trigger') return { ...line, read: inputResource(ticket.id, input.id) }
    return line
  })
  const cursor = reviewCursor(read, read.resource, body)
  const page = text(read, body, cursor)
  const excerpt = (value: string, max: number) => value.slice(0, (value.codePointAt(max - 1) ?? 0) > 0xffff ? max - 1 : max)
  const goalRead = assignment.continuation && `${root}/continuation/${assignment.id}`
  const artifacts = versions.slice(0, 10)
  let goalChars = 600, summaryChars = 600
  for (;;) {
    const coverage = coveredPages(ticket, rows, inputs)
    const unread = new Set<string>()
    if (goal === undefined || goal.length > goalChars || source && Object.keys(gatewaySummaryFields(source)).length) unread.add(original)
    if (delegated) {
      unread.add(`delegation/${origin}/assignment`)
      if (delegated.sourceInputs?.length || delegationTaskConstraints(source!).length) unread.add(`trigger/${origin}`)
    }
    if (source && userAuthorizationText(source)) unread.add(`trigger/${origin}/authorization`)
    if (ticket.origin.triggerIds.length > 1 || ticket.attention || ticket.delivery) unread.add(root)
    if (goalRead && assignment.continuation!.instructions.length > goalChars) unread.add(goalRead)
    if (delta) unread.add(delta.read)
    if (latest_review_id !== review.id) unread.add(`${root}/review/${latest_review_id}`)
    for (const section of [coverage.assignments, coverage.inputs]) if (section.next_resource) unread.add(section.next_resource)
    for (const input of inputs) if ('read' in input && input.read && !('text' in input)) unread.add(input.read)
    for (const row of rows) {
      if (row.report && (row.id !== assignment.id || assignment.report?.summary !== review.summary)) unread.add(row.report.read)
      if (row.continuation && row.id !== assignment.id) unread.add(row.continuation.read)
      for (const prior of row.result_reviews ?? []) if (prior.id !== review.id) unread.add(prior.read)
    }
    const dossier = {
      ticket_id: ticket.id, assignment_id: assignment.id, review_id: review.id, latest_review_id,
      goal: { title: excerpt(ticket.title, goalChars), scope: excerpt(ticket.mandate.scope, goalChars), original_request: original,
        text: goal === undefined ? undefined : excerpt(goal, goalChars), chars: goal?.length, assignment: root + '/assignment',
        ...(assignment.continuation && { remaining_work: excerpt(assignment.continuation.instructions, goalChars), read: goalRead }) },
      ...coverage, evidence_ref: review.evidenceRef, context_ref: review.contextRef, at: review.at,
      summary: excerpt(summary, summaryChars), summary_chars: summary.length, producer_state: evidence?.generated.status,
      artifacts, artifacts_total: versions.length, has_verified_catalog: !!evidence, delta, original: read.resource,
    }
    if (ticket.mandate.scope.length > goalChars || ticket.title.length > goalChars) unread.add(root)
    const complete = { ...page, dossier, truncated: !!unread.size, unread_resources: [...unread] }
    if (page.next_offset === null && JSON.stringify(complete).length <= budget) return complete
    unread.add(read.resource)
    const partial = fitTextPage({ ...page, dossier, truncated: true, unread_resources: [...unread] }, budget, cursor)
    if (partial) return partial
    // Keep whole rows and version identities, shrinking previews before giving up the last visible artifact.
    if (rows.length > 1) rows.pop()
    else if (inputs.length > 1) inputs.pop()
    else if (artifacts.length > 1) artifacts.pop()
    else if (summaryChars > 80) { summaryChars = Math.floor(summaryChars / 2); goalChars = summaryChars }
    else if (rows.length) rows.pop()
    else if (inputs.length) inputs.pop()
    else if (artifacts.length) artifacts.pop()
    else return { ...page, truncated: true, unread_resources: [...unread, root] }
  }
}

const ROUTES: readonly Route[] = [
  ['tickets', read => {
    const host = main(read), tickets = host.store.tickets.list()
    const card = (ticket: Ticket) => ({ ...ticketCard(ticket), ...host.sessions.modelRetry(runningAssignment(ticket) && workerSessionId(ticket.id)) })
    return list(read, (offset, count) => tickets.slice(offset, offset + count).map(card))
  }],
  ['triggers', read => {
    const { store } = main(read)
    return list(read, (offset, count) => store.read.recentTriggers(offset, count).map(item => triggerCard(item, store.triggers.disposition(item.id))))
  }],
  ['threads', read => {
    const { store } = main(read)
    const threads = store.read.subscribedThreads().sort((a, b) => (b.lastAt ?? b.createdAt).localeCompare(a.lastAt ?? a.createdAt))
    return list(read, (offset, count) => threads.slice(offset, offset + count).map(thread => threadCard(thread, threadTitle(store, thread))))
  }],
  ['thread/', read => {
    const { host, rest, ticketId } = read
    const thread = host.store.threads.get(rest)
    const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
    // Worker Sessions may only read threads their own ticket subscribes to or follows.
    if (!thread || (ticketId && !(thread.subscriptions.includes(ticketId) || ticket?.follows?.some(follow => follow.thread === rest)))) {
      throw new Error('Unknown or inaccessible thread')
    }
    const { store } = host
    const { read: _read, tickets: ids, ...card } = threadCard(thread, threadTitle(store, thread))
    const page = list(read, (offset, count) => store.read.threadPage(thread.key, offset, count).map(triggerLine))
    // Worker sessions cannot inspect other tickets or decisions on a shared thread.
    if (ticketId) return { ...card, ...page }
    const tickets = ids.flatMap(id => { const found = store.tickets.get(id); return found ? [ticketCard(found)] : [] })
    const decisions = store.decisions.byThread(thread.key).slice(-THREAD_DECISIONS).reverse().map(decisionCard)
    return { ...card, tickets, decisions, ...page }
  }],
  ['decisions', read => list(read, (offset, count) => main(read).store.read.recentDecisions(offset, count).map(decisionCard))],
  ['decision/', read => {
    const decision = main(read).store.decisions.get(read.rest)
    if (!decision) throw new Error('Unknown decision')
    return decisionDetails(decision)
  }],
  ['settings', read => main(read).settings.view()],
  ['settings/', read => text(read, JSON.stringify(main(read).settings.block(read.rest)))],
  ['prompts', read => {
    const host = main(read), current = host.prompts.current(), status = host.sessions.status()
    const history = host.prompts.history(read.offset, Math.min(read.limit ?? 20, 50)), skills = host.prompts.skills(current.config).map(([name]) => name)
    // The built-in parts whose text changed since the team overrode them, and those this version no longer has, which the
    // panel shows and the next save drops.
    const changes = host.prompts.defaultChanged(current.config)
    const changed = changes.filter(item => !item.removed).map(item => item.part)
    const removed = changes.filter(item => item.removed).map(item => item.part)
    return { revision: status.revision, read: `prompts/${current.revision}`, notification_pending: status.notificationPending,
      ...changed.length ? { default_changed: changed } : {}, ...removed.length ? { removed_parts: removed } : {},
      sessions: status.sessions.map(session => ({ session_id: session.sessionId, revision: session.revision })),
      skills: { built_in: skills.filter(name => !(name in current.config.skills)).map(name => `dsh-superagent-${name}`),
        team: Object.keys(current.config.skills).map(name => `dsh-superagent-${name}`) },
      items: history.revisions.map(({ previousRevision, savedAt, ...version }) =>
        ({ ...version, previous_revision: previousRevision, saved_at: savedAt })),
      next_offset: history.next_offset }
  }],
  // A worker Session may read only its current prompt revision and revisions it previously ran under.
  ['prompts/', read => {
    const { host, resource, rest, sessionId, ticketId } = read
    const prompts = host.prompts
    const bound = host.promptVersion(sessionId)
    const parts = () => Object.fromEntries(Object.entries(builtInParts()).map(([key, part]) => [key, part.text]))
    const version = rest === 'current' ? bound : rest === 'defaults' && !ticketId ? { revision: 0, config: defaultPrompts(), parts: parts() }
      : /^\d+$/.test(rest) ? (Number(rest) === 0 && prompts.current().revision === 0 ? prompts.current() : prompts.version(Number(rest))) : undefined
    if (!version || (ticketId && !host.mayRead(sessionId, version.revision))) throw new Error('Unknown or inaccessible prompt version')
    return text({ ...read, resource: rest === 'current' ? `prompts/${version.revision}` : resource }, JSON.stringify(version))
  }],
  ['prompt-preview/', read => {
    const body = main(read).pages.get(`${read.sessionId}:${read.resource}`)
    if (body === undefined) throw new Error('Unknown preview for this Session')
    return text(read, body)
  }],
  ['models', async read => {
    const host = main(read), catalog = await (host.native ? host.native.modelCatalog() : host.context.sessionController.modelCatalog()), settings = host.store.settings()
    const roles = { orchestrator: settings.eval.model, worker: settings.executor.model }
    return { default: catalog.default, roles, failures: catalog.failures,
      providers: catalog.groups.map(group => ({ id: group.id, name: group.name, count: group.models.length, read: `models/${group.id}` })) }
  }],
  ['models/', async read => {
    const host = main(read)
    const models = (await (host.native ? host.native.modelCatalog() : host.context.sessionController.modelCatalog())).groups.find(group => group.id === read.rest)?.models
    if (!models) throw new Error('Unknown model provider')
    return list(read, (offset, count) => models.slice(offset, offset + count))
  }],
  ['feishu/', async read => {
    const source = trigger(read.host, read.rest.split('/')[0]!, read.ticketId)
    const ref = feishuRef(source)
    if (!ref) throw new Error('A Feishu source trigger is required')
    const commands = read.host.commands.withSignal(read.signal)
    return sourcePage(read, 'feishu', () => feishuRead(commands, ref, read.resource, read.host.feishuPageSize()))
  }],
  ['github/', read => sourcePage(read, 'github', () => readGithub(read.host.commands.withSignal(read.signal), read.resource))],
  ['delegation/', read => {
    const [id, section, index, ...more] = read.rest.split('/')
    if (id && !more.length && section === 'history' && index && /^[vi]\.\d+\.(?:\d+\.)?[a-f0-9]{32}$/.test(index)) {
      const source = trigger(read.host, id, read.ticketId), limit = read.limit ?? 4000
      const view = read.host.delegationView?.(source, read.sessionId, !!read.ticketId, Number(index.split('.')[1]), limit)
      if (!view) throw new Error('No verified assignment view. Read the original delegation resource')
      return view.read({ handle: index, section: index.startsWith('v.') ? 'view' : 'item', offset: read.offset, limit })
    }
    if (!id || more.length || !['source', 'assignment', 'ancestor', 'input'].includes(section ?? '')
      || (['ancestor', 'input'].includes(section ?? '') ? !/^(0|[1-9]\d*)$/.test(index ?? '') : index !== undefined)) throw new Error('Unknown delegation context resource')
    const source = trigger(read.host, id, read.ticketId), context = delegationTaskContext(source)
    if (!context) throw new Error('This trigger has no verified delegated parent context')
    if (section === 'input') {
      const input = context.sourceInputs?.[Number(index)]
      if (!input) throw new Error('Unknown delegated source input')
      return { parent_scope: context.scope, parent_strength: context.strength,
        source_input: delegationSourceInputCard(input, read.resource), ...text(read, delegationSourceInputText(input)) }
    }
    if (section === 'ancestor') {
      const constraint = delegationTaskConstraints(source)[Number(index)]
      if (!constraint) throw new Error('Unknown delegation ancestor constraint')
      return { parent_scope: constraint.scope, parent_strength: constraint.strength, ...text(read, constraint.assignment) }
    }
    return { parent_scope: context.scope, parent_strength: context.strength, ...text(read, section === 'source' ? delegationSourceText(context.source) : context.assignment) }
  }],
  ['trigger/', async read => {
    const { host, rest, ticketId, offset, signal } = read
    const [id, sub, ...more] = rest.split('/')
    if (!id || more.length || (sub !== undefined && sub !== 'authorization')) throw new Error('Unknown context resource')
    const found = trigger(host, id, ticketId)
    if (sub === 'authorization') {
      const authText = userAuthorizationText(found)
      if (!authText) throw new Error('This trigger has no user authorization context')
      return { trigger_id: found.id, user_authorization_note: USER_AUTHORIZATION_NOTE, ...text(read, authText) }
    }
    const ref = feishuRef(found)
    // Redact decision IDs, other tickets, and unreachable neighbour triggers when a worker session reads a trigger.
    const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
    const shown = (item: Trigger | undefined) => item && (!ticket || readable(host, ticket, item)) ? item : undefined
    const disposition = host.store.triggers.disposition(found.id)
    const visible = disposition && ticket ? { ...disposition, decisionId: undefined, fanout: disposition.fanout.filter(id => id === ticket.id) }
      : disposition
    // Omit card preview and self-reference because this resource returns the full text.
    const { preview: _preview, chars: _chars, read: _read, ...card } = triggerCard(found, visible)
    const parent = found.source === 'feishu' && typeof found.meta.parentId === 'string' ? found.meta.parentId : undefined
    const repliedTo = shown(parent ? host.store.triggers.get(feishuTriggerId(parent)) : undefined)
    const neighbours = host.store.read.neighbours(threadKey(found.threads[0]!), found.at, found.id)
    const around = { before: shown(neighbours.before), after: shown(neighbours.after) }
    const viewLimit = ticketId ? 8000 : 4000
    const delegation = delegationTaskCard(found, position => host.delegationView?.(found, read.sessionId, !!ticketId, position, viewLimit), viewLimit)
    return { ...card, ...await host.sourceLink(found, signal), acknowledgement: host.store.replyStatus(key('ack', found.id)) ?? 'not_requested',
      ...(delegation ? { delegation } : {}),
      ...(ref ? { context: feishuReferences(ref) } : {}),
      ...(offset === 0 ? {
        ...gatewaySummaryFields(found),
        ...userAuthorizationFields(found),
        ...repliedTo ? { replied_to: triggerLine(repliedTo) } : {},
        around: { ...around.before ? { before: triggerLine(around.before) } : {}, ...around.after ? { after: triggerLine(around.after) } : {} },
      } : {}),
      ...text(read, found.text) }
  }],
  ['ticket/', async read => {
    const { host, resource, rest, ticketId, signal } = read
    const [id, section, part, ...more] = rest.split('/')
    const versioned = section === 'review' && !!part && more.length === 2 && more[0] === 'v' && /^[a-f0-9]{32}$/.test(more[1]!)
    if (!id || more.length && !versioned) throw new Error('Unknown context resource')
    if (ticketId && ticketId !== id) throw new Error('Ticket does not belong to this worker')
    const original = host.store.tickets.get(id)
    if (!original) throw new UserError('unknownTicket')
    // A machine answer belongs to the Worker that asked. Do not re-export it through cards, paging, or a reused Session.
    const inputs = original.inputs?.filter(item => item.kind !== 'worker-help' || (!!ticketId && !!read.workerAssignment
      && runningAssignment(original)?.id === read.workerAssignment && !isForwardedHelp(original, item.answer.id)
      && original.workerHelp?.requests.some(request => request.id === item.answer.id && request.assignmentId === read.workerAssignment)))
    const hidden = inputs?.length !== original.inputs?.length
    if (hidden && (section === 'message' || section === 'transcript')) throw new Error('Private Worker answers are not available in this Session')
    const ticket = hidden ? { ...original, inputs } : original
    if (section === 'materials' || section === 'material' || section === 'fetch') {
      if (!ticketId || !read.workerAssignment || !host.materialFetch || (section === 'materials' ? part !== undefined : !part))
        throw new Error('Material resources require a current Worker and its ticket')
      return host.materialFetch.read(ticket, read.workerAssignment, section, part, read.offset, read.limit, signal)
    }
    const reviewCard = (assignment: string, review: ResultReview) => {
      const view = reviewView(host.store, ticket.id, assignment, review, read.sessionId, !!ticketId)
      return view && { preferred: view.preferred }
    }
    if (section === undefined) {
      const running = runningAssignment(ticket) && workerSessionId(ticket.id)
      const retry = 'sessions' in host ? (host as MainResourceHost).sessions.modelRetry(running) : {}
      // Merge subscribed threads (including context-only subscriptions) and source-bound threads without duplicates.
      const bound = new Set((ticket.follows ?? []).map(follow => follow.thread))
      const subscribed = host.store.read.subscribedThreads().filter(thread => thread.subscriptions.includes(id))
      const marked = (key: string, context: boolean): TicketThread =>
        ({ thread: key, ...context ? { context: true } : {}, ...bound.has(key) ? { bound: true } : {} })
      const threads = [...subscribed.map(thread => marked(thread.key, !!thread.context?.includes(id))),
        ...[...bound].filter(key => !subscribed.some(thread => thread.key === key)).map(key => marked(key, false))]
      const budget = readBudget(!!ticketId) - Math.max(0, JSON.stringify(retry).length - 1)
      return { ...ticketDetails(ticket, threads, batchOf(host, ticket), !!ticketId, reviewCard, budget), ...retry }
    }
    if (section === 'assignments' || section === 'inputs') {
      if (part !== undefined) throw new Error('Unknown context resource')
      const size = Math.min(read.limit ?? (section === 'assignments' ? ASSIGNMENTS : INPUTS), 50)
      const { items, next_offset } = section === 'assignments'
        ? newestPage(ticket.assignments, read.offset, size, item => assignmentLine(ticket, item, reviewCard), resource)
        : newestPage(ticket.inputs, read.offset, size, input => inputLine(ticket, input, !!ticketId), resource)
      return { items, next_offset: next_offset ?? null }
    }
    let body: string
    if (section === 'input' && part) {
      // Render the input on demand with its resolved source link, matching either its short key or full input ID.
      const input = ticket.inputs.find(item => key(item.id) === part || item.id === part)
      const trigger = input?.kind === 'trigger' ? host.store.triggers.get(input.triggerId) : undefined
      const card = trigger && input?.kind === 'trigger' ? triggerMessage(trigger, await host.sourceLink(trigger, signal), input.note) : undefined
      const message = input && inputMessage(input, card)
      if (message === undefined) throw new Error('Unknown ticket input')
      body = message
    } else if (section === 'message' && part && /^\d+$/.test(part)) {
      const event = (await transcript(host, id))[Number(part)]
      const entry = event && transcriptEntry(event)
      if (!entry) throw new Error('Unknown transcript entry')
      body = JSON.stringify(entry)
    } else if (section === 'review' && part) {
      const exact = ticket.assignments.some(item => item.resultReviews?.some(review => review.id === part))
      const reviewId = exact ? part : part.replace(/\.[a-f0-9]{32}$/, '')
      const assignment = ticket.assignments.find(item => item.resultReviews?.some(review => review.id === reviewId))
      const review = assignment?.resultReviews?.find(item => item.id === reviewId)
      if (!review) throw new Error('Unknown result review')
      if (part !== reviewId) {
        const view = reviewView(host.store, ticket.id, assignment!.id, review, read.sessionId, !!ticketId)
        if (view?.preferred.read !== resource || read.offset !== 0 || (read.limit ?? 4000) < view.preferred.chars)
          throw new Error('Incomplete or expired review view. Read the original review from offset 0')
        return view.page
      }
      if (!versioned && !read.explicitPage) return reviewDossier(read, ticket, assignment!, review)
      body = originalReviewText(host.store, ticket.id, assignment!.id, review)
      const cursor = reviewCursor(read, `ticket/${id}/review/${reviewId}`, body)
      return text(read, body, cursor)
    } else if (section === 'continuation' && part) {
      const continuation = ticket.assignments.find(item => item.id === part)?.continuation
      if (!continuation) throw new Error('Unknown remaining work')
      body = continuation.instructions
    } else if (section === 'report' && part) {
      const report = ticket.assignments.find(item => item.id === part)?.report
      if (!report) throw new Error('Unknown assignment report')
      body = report.summary
    } else if (part !== undefined) throw new Error('Unknown context resource')
    else if (section === 'assignment') body = ticket.execution?.assignment ?? ''
    else if (section === 'result') body = latestReport(ticket)?.summary ?? ''
    else if (section === 'transcript') {
      body = (await transcript(host, id)).flatMap((event, index) => {
        const entry = transcriptEntry(event)
        const said = entry?.message.content.map(block => block.type === 'text' ? block.text : `[${block.type}]`).join(' ') ?? ''
        return entry ? [{ type: entry.type, preview: preview(said).slice(0, 80), chars: JSON.stringify(entry).length,
          read: `ticket/${id}/message/${index}` }] : []
      }).reverse().map(event => JSON.stringify(event)).join('\n')
    } else throw new Error('Unknown context resource')
    return text(read, body)
  }],
]

/** Legacy pointers must remain readable and count as the same URI in a batch. */
export const canonicalResource = (name: string) => name.replace(/^event\//, 'trigger/').replace(/^task\//, 'ticket/').replace(/^observation\//, 'decision/')

type ObjectPage = Record<string, unknown>
const record = (value: unknown): value is ObjectPage => !!value && typeof value === 'object'
const plainTextPage = (value: unknown): value is ObjectPage & ReturnType<typeof textPage> =>
  record(value) && typeof value.resource === 'string' && typeof value.text === 'string' && typeof value.offset === 'number'
  && typeof value.total_chars === 'number' && !('version' in value) && !('end' in value)

/** Page an indivisible card or list row as its exact JSON. Re-run the original authorized projection on every
 * page and refuse a changed snapshot. The pointer itself grants no access and stores no private response. */
function overflow(read: Read, value: unknown, cursor?: { resource: string; offset: number; limit?: number }) {
  const { resource, sessionId, workerAssignment, offset, limit } = read
  const serialized = JSON.stringify(value)
  const identity = key(sessionId, workerAssignment ?? '', resource, serialized)
  const uri = `page/${offset}/${limit ?? 0}/${identity}/${resource}`
  if (cursor) {
    if (uri !== cursor.resource) throw new Error('Resource changed. Restart from its original URI')
    return textPage(uri, serialized, cursor.offset, cursor.limit ?? 4000, readBudget(!!read.ticketId))
  }
  return { truncated: true, read: uri, unread_resources: [uri] }
}

function bounded(read: Read, value: unknown, cursor?: Parameters<typeof overflow>[2]) {
  const budget = readBudget(!!read.ticketId)
  if (!record(value) || JSON.stringify(value).length <= budget) {
    if (cursor) throw new Error('Resource changed. Restart from its original URI')
    return value
  }
  if (plainTextPage(value)) {
    const fitted = fitTextPage(value, budget)
    if (fitted && !cursor) return fitted
    const { resource, text, offset, next_offset, total_chars, ...metadata } = value
    const extra = overflow(read, metadata, cursor)
    if (cursor) return extra
    // Keep the raw text cursor independent of very large trigger or delegation metadata.
    const page = fitTextPage({ resource, text, offset, next_offset, total_chars, ...extra }, budget)
    if (page) return page
  } else {
    if (Array.isArray(value.items) && !cursor) {
      for (let count = value.items.length - 1; count > 0; count--) {
        const page = { ...value, items: value.items.slice(0, count), next_offset: read.offset + count }
        if (JSON.stringify(page).length <= budget) return page
      }
    }
    const page = overflow(read, value, cursor)
    if (!cursor && 'assignments_covered' in value && 'inputs_covered' in value) {
      const { ticket_id, assignments, assignments_covered, assignments_total, all_assignments_included,
        inputs, inputs_covered, inputs_total, all_inputs_included } = value
      const card = { ...page, ticket_id, assignments, assignments_covered, assignments_total, all_assignments_included,
        inputs, inputs_covered, inputs_total, all_inputs_included }
      if (JSON.stringify(card).length <= budget) return card
    }
    if (JSON.stringify(page).length <= budget) return page
  }
  throw new Error('The resource name and page metadata exceed the read budget')
}

/** Read one resource, including all the original role, ticket, assignment and signed-view checks. */
export async function readResource(host: ResourceHost, resource: string, offset: number | undefined, limit: number | undefined, ticketId?: string,
  signal?: AbortSignal, workerAssignment?: string) {
  const pointer = /^page\/(\d+)\/(\d+)\/[a-f0-9]{32}\/(.+)$/.exec(resource)
  const cursor = pointer ? { resource, offset: offset ?? 0, limit } : undefined
  if (pointer) {
    offset = Number(pointer[1])
    limit = Number(pointer[2]) || undefined
    if (!Number.isSafeInteger(offset) || limit && limit > 8000) throw new Error('Invalid JSON page')
  }
  const name = canonicalResource(pointer?.[3] ?? resource)
  const route = ROUTES.find(([route]) => route.endsWith('/') ? name.startsWith(route) : name === route)
  if (!route) throw new Error('Unknown context resource')
  const sessionId = ticketId ? workerSessionId(ticketId) : host.masterId
  const rest = route[0].endsWith('/') ? name.slice(route[0].length) : ''
  const read: Read = { host, workerAssignment, resource: name, rest, offset: offset ?? 0, sessionId, limit, ticketId, signal,
    explicitPage: offset !== undefined || limit !== undefined }
  const value = bounded(read, await route[1](read), cursor)
  if (read.reviewCursor && !cursor && plainTextPage(value)) {
    const pending = batchReviewCursors.getStore()
    if (pending) pending.set(name, read.reviewCursor)
    else read.reviewCursor.commit?.()
  }
  return value
}

type BatchItem = { resource: string; status: 'ok'; value: unknown } | { resource: string; status: 'error'; error: string }

/** A batch cursor counts URIs. A value's cursor still counts the original text characters or list items.
 * Run every selected read before fitting the envelope so even a late, over-budget URI goes through its own checks. */
export async function readBatch(resources: string[], offset: number, limit: number | undefined, worker: boolean,
  read: (resource: string) => Promise<unknown>, signal: AbortSignal) {
  if (offset >= resources.length) throw new Error('Batch offset must name a resource')
  const budget = Math.min(limit ?? Infinity, readBudget(worker))
  const page = (results: BatchItem[]) => {
    const end = offset + results.length, unread = new Set<string>()
    // Only count complete values that fit this candidate envelope. Two reviews may refer to each other.
    const complete = new Set(results.flatMap(item => {
      if (item.status !== 'ok' || !record(item.value)) return []
      const uri = canonicalResource(item.resource), value = item.value
      const fullCard = /^ticket\/[^/]+$/.test(uri) && value.all_assignments_included === true
        && value.all_inputs_included === true && !value.truncated
      return value.next_offset === null || fullCard ? [uri] : []
    }))
    const remaining = (uri: string) => !complete.has(canonicalResource(uri))
    const included = results.map(item => {
      if (item.status !== 'ok' || !record(item.value)) return item
      const value = item.value
      if (typeof value.next_offset === 'number') unread.add(item.resource)
      if (/^ticket\/[^/]+$/.test(canonicalResource(item.resource)) && Array.isArray(value.batch)) {
        for (const origin of value.batch) {
          if (record(origin) && origin.truncated === true && typeof origin.read === 'string' && remaining(origin.read)) unread.add(origin.read)
        }
      }
      for (const list of [value.assignments, value.inputs]) {
        if (record(list) && typeof list.next_resource === 'string' && remaining(list.next_resource)) unread.add(list.next_resource)
      }
      if (!Array.isArray(value.unread_resources)) return item
      const pending = value.unread_resources.filter(remaining)
      for (const uri of pending) unread.add(uri)
      if (pending.length === value.unread_resources.length) return item
      return { ...item, value: { ...value, unread_resources: pending, truncated: pending.length > 0 || typeof value.next_offset === 'number' } }
    })
    for (const uri of resources.slice(end)) unread.add(uri)
    return { results: included, truncated: unread.size > 0, next_offset: results.length && end < resources.length ? end : null, unread_resources: [...unread] }
  }
  const results: BatchItem[] = []
  if (JSON.stringify(page(results)).length > budget) throw new Error('Batch limit too small for the unread URIs. Increase limit or read individually')
  const cursors = new Map<string, ReviewCursor>()
  const items = await Promise.all(resources.slice(offset).map(async (resource): Promise<BatchItem> => {
    signal.throwIfAborted()
    try { return { resource, status: 'ok', value: await batchReviewCursors.run(cursors, read, resource) } }
    catch {
      signal.throwIfAborted()
      // An inaccessible URI must not disclose whether it exists or include any underlying provider error.
      return { resource, status: 'error', error: 'Resource unavailable, expired or not authorized' }
    }
  }))
  signal.throwIfAborted()
  for (const item of items) {
    const candidate = page([...results, item])
    if (JSON.stringify(candidate).length <= budget) { results.push(item); continue }
    if (item.status === 'ok' && record(item.value) && Array.isArray(item.value.items)) {
      for (let count = item.value.items.length - 1; count > 0; count--) {
        const value = { ...item.value, items: item.value.items.slice(0, count), next_offset: count }
        if (JSON.stringify(page([...results, { ...item, value }])).length <= budget) {
          results.push({ ...item, value })
          break
        }
      }
    } else if (item.status === 'ok' && plainTextPage(item.value)) {
      const source = 'dossier' in item.value && Array.isArray(item.value.unread_resources)
        ? { ...item.value, truncated: true, unread_resources: [...new Set([...item.value.unread_resources, item.value.resource])] }
        : item.value
      const partial = { ...source, next_offset: source.offset + 1 }
      const overhead = JSON.stringify(page([...results, { ...item, value: partial }])).length - JSON.stringify(partial).length
      const value = fitTextPage(source, budget - overhead, cursors.get(canonicalResource(item.resource))?.uri)
      if (value && JSON.stringify(page([...results, { ...item, value }])).length <= budget) results.push({ ...item, value })
    }
    break
  }
  if (items.slice(results.length).some(item => item.status === 'error'))
    throw new Error('Batch contains unavailable resources. Read them individually')
  const response = page(results)
  for (const item of response.results) {
    if (item.status === 'ok') cursors.get(canonicalResource(item.resource))?.commit?.()
  }
  return response
}
