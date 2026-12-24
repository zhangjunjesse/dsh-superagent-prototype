/** GitHub write authority originates in a complete affirmative user instruction. */
import { liveTicket, type Ticket } from '../core/index.ts'
import { GithubDraftBranchSchema, GithubDraftRepositorySchema } from '../github-draft-refs.ts'
import { githubDraftOperationId, GithubDraftHistoryRegistrationSchema } from '../process-runtime/github-draft-contract.ts'
import { commandFingerprint, commandId, fingerprint, type Command, type SuperagentBackend, type Target, type UserTurn } from './contracts.ts'
import type { GatewayLedger } from './ledger.ts'
import { asksForDraft, deliveryInstruction, quotesActualOrder } from './draft-order.ts'

export interface DraftScope { repository: string; head: string; base: string; draft: true; allowPush: boolean }
export type DraftInstruction = { kind: 'prior-draft'; scope: Pick<DraftScope, 'repository' | 'head' | 'base'> }
  | { kind: 'grant'; scope: DraftScope } | { kind: 'remote-only' } | { kind: 'read-only' }
  | { kind: 'unverified'; reason: string; requested?: true }
export interface DraftGrant extends DraftScope { ticketId: string; decisionId: string; workRef: string; commandId: string; userMessageId: string }
export type DraftRequirement = Pick<DraftGrant, 'ticketId' | 'decisionId' | 'workRef' | 'repository' | 'head' | 'base'>

const clarification = '请在原工单明确仓库、来源分支、目标分支和草稿动作，例如“请在 owner/repo 从 feature/name 到 main 开一个草稿 PR”。'
const fieldNames = ['head', 'base', 'repository'] as const
const labels = { repository: '仓库', head: '来源分支', base: '目标分支' }
const literal = '(?:\\x60[^\\x60\\s]+\\x60|[A-Za-z0-9_+./@-]+)'
const repository = '(?:https://github\\.com/)?[A-Za-z0-9-]+/[A-Za-z0-9_.-]+(?:/)?'
const scopeFields = {
  head: new RegExp('^(?:从\\s*(?:(?:来源|源)?分支)?|(?:来源|源)(?:分支)?|from\\s+(?:(?:the\\s+)?(?:source\\s+)?branch\\s+)?|(?:source|head)(?:\\s+branch)?\\b)\\s*[:：=]?\\s*(' + literal + ')', 'iu'),
  base: new RegExp('^(?:(?:到|至|向)\\s*(?:目标分支|分支)?|目标(?:分支)?|(?:into|to)\\s+(?:(?:the\\s+)?(?:target\\s+)?branch\\s+)?|(?:target|base)(?:\\s+branch)?\\b)\\s*[:：=]?\\s*(' + literal + ')', 'iu'),
  repository: new RegExp('^(?:(?:在|于)\\s*(?:(?:GitHub\\s*)?仓库)?|(?:GitHub\\s*)?仓库|(?:in|on|for)\\s+(?:(?:the\\s+)?(?:GitHub\\s+)?repo(?:sitory)?\\b)?|(?:GitHub\\s+)?repo(?:sitory)?\\b)?\\s*[:：=]?\\s*(\\x60' + repository + '\\x60|' + repository + ')', 'iu'),
} satisfies Record<'repository' | 'head' | 'base', RegExp>
const action = /^(?:(?:开(?:成|为)?|创建|建立|新建|发起|提交)\s*(?:一个|一张|个)?\s*(?:草稿\s*(?:PR|pull\s+request|拉取请求)|draft\s+(?:PR|pull\s+request)|PR\s*草稿)|(?:open|create|raise|make)\s+(?:(?:a|the)\s+)?draft\s+(?:PR\b|pull\s+request\b))/iu
const remoteOnly = /^(?:(?:仅|只)(?:允许)?(?:使用|用|基于)\s*(?:远端|远程)(?:分支)?(?:上)?(?:已有|已存在|现有)(?:的)?提交|(?:use\s+only|using\s+only|only\s+use)\s+(?:existing\s+remote\s+commits|commits\s+already\s+on\s+the\s+remote)\b|(?:不允许|禁止|不要|不)(?:推送|上传)(?:本地提交)?|(?:do\s+not|don't|never)\s+(?:push|upload)(?:\s+(?:local\s+)?commits)?\b)/iu
const readOnly = /^(?:(?:(?:这(?:个|张)工单|本单|本工单|任务)\s*)?(?:(?:改|更改|设|调整)为|保持|只允许)?(?:只读|仅查看)|(?:不允许|禁止|不要|不得|别|不再)(?:创建|开|建|发起)(?:一个)?(?:草稿)?\s*(?:PR|拉取请求)|撤销(?:本单|本工单)?(?:的)?(?:GitHub\s*)?(?:写入|写|草稿\s*PR)(?:授权|权限)|(?:make\s+(?:this|the)\s+ticket\s+|switch\s+to\s+|keep\s+(?:it\s+)?)?read[ -]only\b|(?:do\s+not|don't|never)\s+(?:open|create)\s+(?:(?:a|the)\s+)?(?:draft\s+)?(?:PR\b|pull\s+request\b))/iu
const noMergeOrRelease = /^(?:(?:不要|不得|不允许|禁止|不)(?:合并|发布|部署)|(?:do\s+not|don't|never)\s+(?:merge|release|publish|deploy)\b(?:\s+(?:or|and)\s+(?:merge|release|publish|deploy)\b)*)/iu
const connective = /^(?:[,，;；。、]|\s+|请(?:帮我|你)?|麻烦(?:帮我|你)?|please\b|(?:交付(?:要求|方式)?|delivery(?:\s+(?:instructions?|requirement))?)\s*[:：]|(?:把|将|为)(?:本次|这次|本工单|这个工单)(?:的)?(?:修改|改动|变更|提交)|for\s+(?:this|the)\s+(?:change|ticket)\b|并且|并|但是|但|且|也|最后|然后|(?:and|but|then)\b)/iu
const unquote = (value: string) => value.replace(/^\x60(.*)\x60$/u, '$1')

// Courtesy phrases can identify a requested outcome even when the complete wording still needs clarification.
const courtesy = /^(?:帮我|替我|帮忙|烦请|顺便|也请|(?:also|kindly)\b)\s*/iu

/** Only recognized request modifiers and explicit scope fields can precede the imperative. */
function startsDraft(clause: string): boolean {
  while (clause) {
    if (action.test(clause)) return true
    const prefix = connective.exec(clause) ?? courtesy.exec(clause) ?? fieldNames.map(name => scopeFields[name].exec(clause)).find(Boolean)
    if (!prefix) break
    clause = clause.slice(prefix[0].length)
  }
  return false
}

function branchName(value: string): string | undefined {
  const name = value.startsWith('refs/heads/') ? value.slice('refs/heads/'.length) : value
  return GithubDraftBranchSchema.safeParse(name).data
}

function repositoryName(value: string): string | undefined {
  const pair = /^(?:https:\/\/github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9_.-]{1,100})\/?$/iu.exec(value)
  const name = pair?.[2]?.replace(/\.git$/iu, '')
  return pair && name ? GithubDraftRepositorySchema.safeParse(pair[1] + '/' + name).data : undefined
}

/** A read-only order must say that the existing result is the requested outcome. No creation verb is accepted. */
function priorOrder(origin: UserTurn, quote: string): DraftInstruction | undefined {
  if (!origin.selectedWorkRef || origin.source !== 'user' || origin.autonomy || !quotesActualOrder(origin.text, quote)) return
  const text = origin.text.trim().replace(/[。.!！]$/u, '')
  const match = /^(?:请)?在\s*(\S+)\s+从\s*(\S+)\s+到\s*(\S+)\s*核实并复用前序工单的草稿\s*PR$/iu.exec(text)
    ?? /^(?:请)?核实并复用前序工单在\s*(\S+)\s+从\s*(\S+)\s+到\s*(\S+)\s*的草稿\s*PR$/iu.exec(text)
    ?? /^(?:please\s+)?verify and reuse the previous (?:order|ticket)'s draft PR in (\S+) from (\S+) (?:to|into) (\S+)$/iu.exec(text)
  if (!match) return
  const repository = repositoryName(unquote(match[1]!)), head = branchName(unquote(match[2]!)), base = branchName(unquote(match[3]!))
  if (!repository || !head || !base || head === base) return
  return { kind: 'prior-draft', scope: { repository, head, base } }
}

export function draftInstruction(origin: UserTurn, quote: string, target?: Target): DraftInstruction {
  const prior = !target && priorOrder(origin, quote)
  if (prior) return prior
  let rest = origin.text.trim().replace(/[。.!！]$/u, '')
  if (target) {
    const address = /^(?:(?:工单|任务|ticket|work item)\s*[:：#]?\s*)?(JW-[a-f0-9]{12})(?:\s*[:：,，;；。]\s*|\s+)/iu.exec(rest)
    if (address?.[1] === target.workRef) rest = rest.slice(address[0].length)
    else if (origin.selectedWorkRef !== target.workRef || address) return { kind: 'unverified', reason: '请先选择原工单，或在决定开头明确关联该工单编号。' }
  }
  rest = deliveryInstruction(rest)
  let draft = false, remote = false, revoked = false
  const fields: Partial<Pick<DraftScope, 'repository' | 'head' | 'base'>> = {}
  // Every word must belong to the directive. Extracting a positive substring would also accept
  // quotations, conditional examples, instructions about another ticket or a trailing negation.
  while (rest) {
    const connector = connective.exec(rest)
    if (connector) { rest = rest.slice(connector[0].length); continue }
    const extraLimit = noMergeOrRelease.exec(rest)
    if (extraLimit) { rest = rest.slice(extraLimit[0].length); continue }
    const deny = readOnly.exec(rest)
    if (deny) { revoked = true; rest = rest.slice(deny[0].length); continue }
    const limit = remoteOnly.exec(rest)
    if (limit && !remote) { remote = true; rest = rest.slice(limit[0].length); continue }
    const grant = action.exec(rest)
    if (grant && !draft) { draft = true; rest = rest.slice(grant[0].length); continue }
    const field = fieldNames.find(name => scopeFields[name].test(rest))
    if (!field || fields[field]) return { kind: 'unverified', ...(draft || asksForDraft(origin.text, startsDraft) ? { requested: true } : {}),
      reason: field ? labels[field] + '出现多次，无法唯一确定。' : '完整用户原话中的草稿指令或限制尚未核实。' }
    const match = scopeFields[field].exec(rest)!
    rest = rest.slice(match[0].length)
    const token = match[1]!
    fields[field] = unquote(token.endsWith('.') && !token.endsWith('..') && /^\s/u.test(rest) ? token.slice(0, -1) : token)
  }
  if (revoked) return { kind: 'read-only' }
  if (remote && !draft && !Object.keys(fields).length) return { kind: 'remote-only' }
  const missing = fieldNames.filter(name => !fields[name]).map(name => labels[name])
  if (!draft) missing.push('创建草稿 PR 的决定')
  if (missing.length) return { kind: 'unverified', ...(draft ? { requested: true } : {}), reason: '草稿交办缺少' + missing.join('、') + '。' }
  const repo = repositoryName(fields.repository!)
  const head = branchName(fields.head!), base = branchName(fields.base!)
  if (!repo || !head || !base) return { kind: 'unverified', requested: true, reason: '请核对' + (!repo ? labels.repository : !head ? labels.head : labels.base) + '的完整名称。' }
  if (head === base) return { kind: 'unverified', requested: true, reason: '来源分支和目标分支需要分别指定为不同分支。' }
  if (!quotesActualOrder(origin.text, quote)) return { kind: 'unverified', requested: true, reason: '交办摘引未关联到用户实际要求的工作或草稿交付。' }
  return { kind: 'grant', scope: { repository: repo, head, base, draft: true, allowPush: !remote } }
}

function appliedToTicket(ticket: Ticket, original: Command, command: Command, backend: SuperagentBackend): boolean {
  if (command.origin.source !== 'user' || command.id !== commandId(original.identity, command.origin) || command.hash !== commandFingerprint(command))
    throw new Error('集团原始用户消息、范围或决定的完整性无法核实。')
  const receipt = backend.receipt(command.triggerId).consumption
  if (receipt?.outcome !== 'applied') return false
  if (receipt.triggerId !== command.triggerId || receipt.commandId !== command.id || receipt.payloadHash !== command.hash || receipt.ticketId !== ticket.id)
    throw new Error('接纳回执与原用户消息或当前工单不匹配。')
  if (command.operation === 'new' ? receipt.decisionId !== ticket.decisionId :
    command.target?.ticketId !== ticket.id || command.target.decisionId !== ticket.decisionId)
    throw new Error('用户决定与当前工单的授权关联不一致。')
  if (command.operation !== 'new' && (!receipt.inputId || !ticket.inputs.some(input =>
    input.kind === 'trigger' && input.triggerId === command.triggerId && input.id === receipt.inputId) ||
    (command.operation === 'answer' && receipt.attentionId !== command.questionId)))
    throw new Error('尚未核实该决定已作为用户输入应用到本工单。')
  return true
}

interface DraftHistory { current?: DraftGrant; requirement?: DraftRequirement; reason: string }

/** A previous host's interpretation can narrow the current grant, never override the user's actual words. */
function effectiveOrder(command: Command): DraftInstruction | undefined {
  const recorded = command.draftInstruction
  if (!recorded || recorded.kind === 'unverified') {
    const checked = draftInstruction(command.origin, command.quote, command.target)
    if (checked.kind === 'prior-draft' || checked.kind === 'grant' || checked.kind === 'unverified' && checked.requested)
      return { kind: 'unverified', requested: true, reason: recorded?.reason ?? '历史草稿交办尚无可核实的授权。' }
    if (recorded) return { kind: 'unverified', reason: recorded.reason }
    return
  }
  if (recorded.kind === 'prior-draft') {
    if (fingerprint(priorOrder(command.origin, command.quote) ?? null) !== fingerprint(recorded))
      throw new Error('原始用户消息未授权复用前序草稿。')
    return recorded
  }
  if (recorded.kind !== 'grant') return recorded
  const checked = draftInstruction(command.origin, command.quote, command.target)
  if (checked.kind === 'grant' && checked.scope.repository.toLowerCase() === recorded.scope.repository.toLowerCase() &&
    checked.scope.head === recorded.scope.head && checked.scope.base === recorded.scope.base)
    return { kind: 'grant', scope: { ...recorded.scope, allowPush: recorded.scope.allowPush && checked.scope.allowPush } }
  return { kind: 'unverified', requested: true, reason: checked.kind === 'unverified' ? checked.reason : '登记的草稿范围与用户原话尚未核实为一致。' }
}

function draftHistory(commands: Command[], backend: SuperagentBackend, ticket: Ticket): DraftHistory {
  const original = commands[0]
  const history: DraftHistory = { reason: clarification }
  if (original?.origin.source !== 'user' || original.operation !== 'new' || original.triggerId !== ticket.origin.triggerId) return history
  if (ticket.mandate.strength !== 'explicit' || ticket.mandate.actor.source !== 'jarvis' || ticket.mandate.actor.id !== original.identity.principalId)
    throw new Error('未核实集团原工单的实际用户身份和明确授权。')
  let allowPush = true
  for (const command of commands) {
    const order = effectiveOrder(command)
    let fence = ''
    if (command.operation === 'stop') fence = '集团已登记本工单的停止请求，GitHub 写入已暂停。'
    else if (!appliedToTicket(ticket, original, command, backend)) fence = '集团用户的交办或后续决定尚未核实为已接纳，本工单暂停 GitHub 写入。'
    else if (order?.kind === 'read-only') fence = '集团用户已将本工单设为只读或撤销了草稿写入授权。'
    if (fence) {
      delete history.current
      history.reason = fence
      break
    }
    const evidence = { commandId: command.id, userMessageId: command.origin.userMessageId }
    if (order?.kind === 'prior-draft') {
      history.requirement = { ticketId: ticket.id, decisionId: ticket.decisionId, workRef: original.workRef, ...order.scope }
      history.reason = '本单只允许核验前序工单已存在的草稿，不可发起写入。'
      break
    }
    if (order?.kind === 'grant') {
      const { repository, head, base } = order.scope
      allowPush &&= order.scope.allowPush
      history.requirement = { ticketId: ticket.id, decisionId: ticket.decisionId, workRef: original.workRef, repository, head, base }
      history.current = { ...history.requirement, ...evidence, draft: true, allowPush }
    } else if (order?.kind === 'remote-only') {
      allowPush = false
      if (history.current) history.current = { ...history.current, ...evidence, allowPush }
    } else if (order?.kind === 'unverified' || !order) {
      delete history.current
      if (order?.requested) delete history.requirement
      history.reason = (order?.reason ?? '历史工单指令没有保存可核实的草稿授权。') + clarification
    }
  }
  return history
}

export function currentDraftGrant(ledger: GatewayLedger, backend: SuperagentBackend, ticketId: string): DraftGrant {
  if (!backend.available()) throw new Error('集团工单授权暂时无法核实，请在连接恢复后重试。')
  const ticket = backend.ticket(ticketId)
  if (!ticket || !liveTicket(ticket)) throw new Error('原工单已取消、结束或不存在。')
  const history = draftHistory(ledger.workCommands(ticket.origin.triggerId), backend, ticket)
  if (!history.current) throw new Error(history.reason)
  return history.current
}

/** Read-only reconciliation can verify an already completed operation after withdrawal. */
export function draftRequirement(ledger: GatewayLedger, backend: SuperagentBackend, ticketId: string): DraftRequirement | undefined {
  const ticket = backend.ticket(ticketId)
  if (!ticket) throw new Error('无法核实原工单。')
  const commands = ledger.workCommands(ticket.origin.triggerId)
  if (!commands.some(command => {
    const order = effectiveOrder(command)
    return order?.kind === 'prior-draft' || order?.kind === 'grant' || order?.kind === 'unverified' && order.requested
  })) return
  const history = draftHistory(commands, backend, ticket)
  if (!history.requirement) throw new Error(history.reason)
  return history.requirement
}

/** Rebuild the link from both applied commands and their immutable predecessors. The current order can never inherit write authority. */
export function priorIntentLink(ledger: GatewayLedger, backend: SuperagentBackend, instanceId: string, ticket: Ticket) {
  const commands = ledger.workCommands(ticket.origin.triggerId), current = commands[0]
  if (current?.draftInstruction?.kind !== 'prior-draft') return
  const fail = () => new Error('无法核实同一会话、前序草稿原授权、当前核验范围或固定版本。')
  if (!backend.available() || !liveTicket(ticket) || commands.length !== 1 || current.origin.autonomy || current.references.length ||
      current.origin.source !== 'user' || current.origin.text.includes('[RSI-') || current.operation !== 'new' || !current.predecessorWorkRef ||
      current.predecessorWorkRef !== current.origin.selectedWorkRef) throw fail()
  const requirement = draftHistory(commands, backend, ticket).requirement
  const owner = ledger.work(current.workRef)
  if (!requirement || owner?.ticketId !== ticket.id || owner.commandId !== current.id ||
      owner.conversationId !== current.origin.conversationId) throw fail()
  const visited = new Set([current.workRef]), chain: string[] = []
  let ref: string | undefined = current.predecessorWorkRef
  for (let i = 0; ref && i < 8; i++) {
    const work = ledger.work(ref), original = work && ledger.command(work.commandId)?.command
    if (visited.has(ref) || !work || work.workRef !== ref || work.conversationId !== owner.conversationId ||
        !original || original.workRef !== ref || original.operation !== 'new' || original.origin.source !== 'user' ||
        original.origin.conversationId !== owner.conversationId || original.origin.autonomy || original.origin.text.includes('[RSI-') ||
        original.identity.principalId !== current.identity.principalId || original.identity.deploymentId !== current.identity.deploymentId ||
        original.predecessorWorkRef !== original.origin.selectedWorkRef || !work.ticketId) throw fail()
    visited.add(ref)
    const previous = backend.ticket(work.ticketId)
    if (!previous?.ended || previous.cancellation || previous.origin.triggerId !== original.triggerId ||
        !appliedToTicket(previous, original, original, backend)) throw fail()
    const past = ledger.workCommands(previous.origin.triggerId)
    if (past.some(command => command.origin.text.includes('[RSI-') || command.origin.autonomy ||
        command.origin.conversationId !== owner.conversationId)) throw fail()
    chain.push(fingerprint([original.id, work.ticketId, previous.decisionId, past.map(item => item.hash)]))
    const operationId = githubDraftOperationId(instanceId, ref, requirement.repository, requirement.head, requirement.base)
    const record = ledger.draftRegistration(operationId)
    if (record) {
      const registration = GithubDraftHistoryRegistrationSchema.parse(record), grant = draftHistory(past, backend, previous).requirement
      if (!past.some(item => effectiveOrder(item)?.kind === 'grant') || !grant || grant.workRef !== ref || grant.ticketId !== previous.id || grant.decisionId !== previous.decisionId ||
          grant.repository.toLowerCase() !== requirement.repository.toLowerCase() || grant.head !== requirement.head ||
          grant.base !== requirement.base || registration.ticketId !== work.ticketId || registration.workRef !== ref ||
          registration.operationId !== operationId || registration.repository.toLowerCase() !== requirement.repository.toLowerCase() ||
          registration.head !== requirement.head || registration.base !== requirement.base) throw fail()
      return { schemaVersion: 1 as const, registration, current: requirement, commandId: current.id, commandHash: current.hash,
        conversationId: owner.conversationId, chain, revision: fingerprint([current.hash, chain, requirement, registration]) }
    }
    ref = original.predecessorWorkRef
  }
  throw fail()
}
