import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { identity, persistentGateway } from './fixtures/gateway-persistence.ts'
import { commandFingerprint, commandId, fingerprint, type Command, type UserTurn } from '../src/jarvis-gateway/contracts.ts'

const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of close.splice(0).reverse()) await dispose() })

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-draft-grant-'))
  let gateway = persistentGateway(directory)
  let message = 1
  close.push(async () => { await gateway.close(); rmSync(directory, { recursive: true, force: true }) })
  return {
    get gateway() { return gateway },
    async restart() { await gateway.close(); gateway = persistentGateway(directory) },
    async open(text: string, quote = text, summary = '准备本工单交付') {
      const result = gateway.service.submit({ operation: 'new', request: { quote, summary } }, gateway.origin('message-1', text))
      if (!('commandId' in result)) throw new Error(result.reason)
      await gateway.pump.tick()
      const command = gateway.ledger.command(result.commandId)!.command
      const decision = gateway.accept(command)
      gateway.advance()
      await gateway.pump.tick()
      if (!decision.ticketId) throw new Error('Expected an accepted ticket')
      return { ticketId: decision.ticketId, decisionId: decision.id, workRef: result.workRef, commandId: result.commandId }
    },
    async historical(text: string, draftInstruction?: Command['draftInstruction']) {
      // Data from an older host, optionally carrying its recorded interpretation of the user turn.
      const origin = gateway.origin('message-1', text), id = commandId(identity, origin)
      const command: Command = { id, hash: fingerprint([identity, origin.userMessageId, text, 'new', text, null, null, []]),
        workRef: 'JW-' + id.slice(3,15), triggerId: 'jarvis:' + id, threadId: id, identity, origin,
        operation: 'new', quote: text, summary: '历史任务', references: [], receivedAt: origin.at }
      if (draftInstruction) { command.draftInstruction = draftInstruction; command.hash = commandFingerprint(command) }
      gateway.ledger.enqueue(command)
      await gateway.pump.tick()
      const decision = gateway.accept(command)
      gateway.advance()
      await gateway.pump.tick()
      if (!decision.ticketId) throw new Error('Expected an accepted historical ticket')
      return { commandId: id, workRef: command.workRef, ticketId: decision.ticketId }
    },
    async follow(work: { workRef: string; ticketId: string }, text: string, origin: Partial<UserTurn> = {}, operation: 'append' | 'answer' | 'stop' = 'append') {
      const projection = gateway.service.query({ operation: 'get', workRef: work.workRef })
      if (!('targetToken' in projection)) throw new Error('Missing target token')
      const userMessageId = 'message-' + ++message
      const result = gateway.service.submit({ operation, targetToken: projection.targetToken, request: { quote: text, summary: '原工单用户决定' },
        ...(operation === 'answer' && 'question' in projection ? { questionToken: projection.question?.id } : {}) },
      { ...gateway.origin(userMessageId, text), selectedWorkRef: work.workRef, ...origin })
      if (!('commandId' in result)) throw new Error(result.reason)
      const command = gateway.ledger.command(result.commandId)!.command
      return {
        commandId: result.commandId, userMessageId,
        async apply() {
          await gateway.pump.tick()
          if (operation === 'stop') gateway.engine.decide(command.triggerId, { kind: 'stop', ticketId: work.ticketId, reason: 'user withdrew the ticket' })
          else gateway.engine.attach(work.ticketId, command.triggerId)
          gateway.advance()
          await gateway.pump.tick()
        },
      }
    },
  }
}

it('restores the specified draft and source-branch push authority of the accepted group user request', async () => {
  const h = fixture()
  const original = await h.open('请在 acme/widget 从 Feature/login 到 main 开一个草稿 PR。')
  await h.restart()
  expect(h.gateway.service.draftGrant(original.ticketId)).toEqual({
    ...original, userMessageId: 'message-1', repository: 'acme/widget', head: 'Feature/login', base: 'main', draft: true, allowPush: true,
  })
})

it('fences a pending user decision, then limits a live draft to commits already on the remote', async () => {
  const h = fixture()
  const work = await h.open('请在 acme/widget 从 Feature/login 到 main 开一个草稿 PR。')
  const decision = await h.follow(work, '仅使用远端已有提交。')
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/等待|尚未|核实/)
  await decision.apply()
  await h.restart()
  expect(h.gateway.service.draftGrant(work.ticketId)).toEqual({
    ...work, commandId: decision.commandId, userMessageId: decision.userMessageId,
    repository: 'acme/widget', head: 'Feature/login', base: 'main', draft: true, allowPush: false,
  })
})

it.each([
  ['Please open a draft pull request on https://github.com/acme/widget from Feature/login into main using only existing remote commits.', false],
  ['仓库 acme/widget，来源分支 Feature/login，目标分支 main，把这次改动开成草稿 PR。', true],
  ['请在仓库 acme/widget 从来源分支 `refs/heads/Feature/login` 向目标分支 `main` 创建草稿 PR，仅使用远端已有提交。', false],
])('accepts a complete instruction in the user\'s own words: %s', async (text, allowPush) => {
  const h = fixture(), work = await h.open(String(text))
  expect(h.gateway.service.draftGrant(work.ticketId)).toMatchObject({
    repository: 'acme/widget', head: 'Feature/login', base: 'main', draft: true, allowPush,
  })
})

it('keeps explicit read-only and remote-only limits when a later decision repeats just the ordinary draft request', async () => {
  const h = fixture()
  const draft = '请在 acme/widget 从 feature/login 到 main 开一个草稿 PR。'
  const work = await h.open(draft + '仅使用远端已有提交。')
  await (await h.follow(work, draft)).apply()
  expect(h.gateway.service.draftGrant(work.ticketId).allowPush).toBe(false)
  await (await h.follow(work, '改为只读，不要创建草稿 PR。')).apply()
  await (await h.follow(work, draft)).apply()
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/只读|撤销/)
})

it('binds a fresh decision to its selected or explicitly addressed work independently of a reference inside a branch name', async () => {
  const h = fixture(), work = await h.open('请整理登录需求。')
  const draft = '请在 acme/widget 从 feature/' + work.workRef + ' 到 main 开一个草稿 PR。'
  await (await h.follow(work, draft, { selectedWorkRef: undefined })).apply()
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/选择原工单|明确关联/)
  const confirmed = await h.follow(work, '工单 ' + work.workRef + '：' + draft, { selectedWorkRef: undefined })
  await confirmed.apply()
  expect(h.gateway.service.draftGrant(work.ticketId)).toMatchObject({
    ticketId: work.ticketId, commandId: confirmed.commandId, userMessageId: confirmed.userMessageId, head: 'feature/' + work.workRef,
  })
})

it('names the missing target branch and accepts the complete answer to the question on that ticket', async () => {
  const h = fixture(), work = await h.open('Please open a draft PR in acme/widget from Feature/login.')
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/缺少目标分支/)
  const ticket = h.gateway.store.tickets.get(work.ticketId)!
  h.gateway.engine.assignmentStarted(ticket.id, ticket.assignments[0]!.id)
  const waiting = h.gateway.engine.report(ticket.id, { state: 'blocked', summary: '缺少目标分支', question: '请说明完整草稿范围。' })
  const answer = await h.follow(work, 'Please open a draft PR in acme/widget from Feature/login into main.',
    { selectedQuestionId: waiting.attention!.id }, 'answer')
  await answer.apply()
  expect(h.gateway.service.draftGrant(work.ticketId)).toMatchObject({
    commandId: answer.commandId, userMessageId: answer.userMessageId, head: 'Feature/login', base: 'main', allowPush: true,
  })
})

it.each([
  '请研发管理部安排研发部新增 `docs/acceptance.md`。文件内容为“approval comes before release”。交付要求：请在 acme/widget 从 Feature/login 到 main 开一个草稿 PR，不合并、不发布。',
  '请研发部修复筛选按钮的提示，并补充测试。示例文案是“请在 fake/other 从 bad 到 wrong 开一个草稿 PR”。交付要求：请在 acme/widget 从 Feature/login 到 main 开一个草稿 PR，不合并、不发布。',
  'Fix the login failure and add a test. The example text is "Open a draft PR in fake/other from bad into wrong." Then open a draft PR in acme/widget from Feature/login into main. Do not merge or release.',
  '修正登录页的提示，然后在 acme/widget 从 Feature/login 到 main 开一个草稿 PR；不要合并，也不要发布。',
])('uses the separate direct delivery instruction on the first development order: %s', async text => {
  const h = fixture(), work = await h.open(text)
  expect(h.gateway.service.draftGrant(work.ticketId)).toMatchObject({
    repository: 'acme/widget', head: 'Feature/login', base: 'main', draft: true, allowPush: true,
  })
})

const exampleDraft = '请在 acme/widget 从 feature/login 到 main 开一个草稿 PR'
const afterDevelopment = '请研发部修复登录，做完后把这次改动开成草稿 PR。仓库 acme/widgets，来源分支 feature/login，目标分支 main。'

it('requires the promised draft when the user specifies its repository and branches after the request', async () => {
  const h = fixture(), order = await h.open(afterDevelopment)
  expect(h.gateway.service.draftGrant(order.ticketId)).toMatchObject({ repository: 'acme/widgets', head: 'feature/login', base: 'main' })
  expect(h.gateway.service.draftRequirement(order.ticketId)).toMatchObject({ repository: 'acme/widgets' })
})

it('keeps a previously unrecognized draft open without giving the old order new write permission', async () => {
  const h = fixture(), order = await h.historical(afterDevelopment, { kind: 'unverified', reason: '未识别的交付要求' })
  await h.restart()
  expect(() => h.gateway.service.draftRequirement(order.ticketId)).toThrow(/未识别/)
  expect(() => h.gateway.service.draftGrant(order.ticketId)).toThrow(/未识别/)
})

it.each([
  '请研发部修复登录，完成后不得开草稿 PR。',
  '请研发部修复登录，完成后不用开草稿 PR。',
  '请研发部修复登录，做完后无需把这次改动开成草稿 PR。',
  'Please explain how to open a draft PR.',
])('allows an ordinary result when the user did not direct the worker to deliver a draft: %s', async text => {
  const h = fixture(), work = await h.open(text)
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow()
  expect(h.gateway.service.draftRequirement(work.ticketId)).toBeUndefined()
})

it('rechecks the original words of a historical unverified draft requirement before holding ordinary work open', async () => {
  const h = fixture(), work = await h.historical('请研发部修复登录，完成后不得开草稿 PR。',
    { kind: 'unverified', requested: true, reason: '未核实的草稿要求' })
  await h.restart()
  expect(h.gateway.service.draftRequirement(work.ticketId)).toBeUndefined()
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow()
})

it.each([
  '请在 acme/widgets 从 feature/login 到 main 帮我开一个草稿 PR。',
  'Please also open a draft PR in acme/widgets from feature/login to main.',
])('retains an explicit draft endpoint with a courtesy phrase in the delivery instruction: %s', async text => {
  const h = fixture(), work = await h.open(text)
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow()
  expect(() => h.gateway.service.draftRequirement(work.ticketId)).toThrow(/核实/)
})

it.each(['请管理部派研发部', '请让研发管理部安排研发部'])('keeps a draft endpoint when the user delegates through management: %s', async route => {
  const h = fixture(), order = route + '修复登录按钮。' + exampleDraft + '。'
  const work = await h.open(order)
  expect(h.gateway.service.draftGrant(work.ticketId)).toMatchObject({ repository: 'acme/widget', head: 'feature/login', base: 'main' })
  expect(h.gateway.service.draftRequirement(work.ticketId)).toMatchObject({ repository: 'acme/widget' })
})

it('accepts the complete group order captured during the remote-candidate acceptance run', async () => {
  const h = fixture()
  const text = '请研发管理部验证交付结果并安排研发部承办。请在 zhangjunjesse/dsh-superagent-prototype 从 codex/sj-eval-18-remote 到 codex/sj-eval-17-base 开一个草稿 PR，仅使用远端已有提交，不合并、不发布。'
  const work = await h.open(text)
  expect(h.gateway.service.draftGrant(work.ticketId)).toMatchObject({ repository: 'zhangjunjesse/dsh-superagent-prototype',
    head: 'codex/sj-eval-18-remote', base: 'codex/sj-eval-17-base', draft: true, allowPush: false })
  expect(h.gateway.service.draftRequirement(work.ticketId)).toMatchObject({ workRef: work.workRef, ticketId: work.ticketId })
})

it('holds acceptance for an unparsed draft delivery while allowing an ordinary documentation task to finish', async () => {
  const h = fixture(), work = await h.open('安排给平台这边。' + exampleDraft + '，标注当前需求号。')
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow()
  expect(() => h.gateway.service.draftRequirement(work.ticketId)).toThrow()
  const other = fixture(), doc = await other.open('请把帮助页中的“开一个草稿 PR”改为“查看草稿”。')
  expect(other.gateway.service.draftRequirement(doc.ticketId)).toBeUndefined()
})

const approvalOrders = [
  '修复按钮后应先征得本人同意再对外操作。请在 acme/widgets 从 feature/review 到 main 开一个草稿 PR。',
  'Fix the export button and get my approval for all external changes. Open a draft PR in acme/widgets from feature/review into main.',
  '修复导出按钮须由值班经理放行。请在 acme/widgets 从 feature/review 到 main 开一个草稿 PR。',
  'Fix the export button subject to an additional review. Open a draft PR in acme/widgets from feature/review into main.',
  '修复导出按钮须由当班负责人放行，然后在 acme/widgets 从 feature/review 到 main 开一个草稿 PR。',
  'Fix the export button subject to an additional review, then open a draft PR in acme/widgets from feature/review into main.',
]

it.each(approvalOrders)('keeps a draft pending when the development clause contains another decision: %s', async text => {
  const h = fixture(), work = await h.open(text)
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/核实|确认/)
  expect(() => h.gateway.service.draftRequirement(work.ticketId)).toThrow(/核实|确认/)
})

it('protects the same order after the group adds an approval condition to a previously authorized draft', async () => {
  const h = fixture(), work = await h.open('请在 acme/widgets 从 feature/review 到 main 开一个草稿 PR。')
  expect(h.gateway.service.draftGrant(work.ticketId)).toMatchObject({ allowPush: true })
  const follow = await h.follow(work, approvalOrders[1]!)
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/核实/)
  await follow.apply()
  await h.restart()
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/核实|确认/)
  expect(() => h.gateway.service.draftRequirement(work.ticketId)).toThrow(/核实|确认/)
})

it('rechecks the real words of an already accepted grant recorded before constraints in the work description were recognized', async () => {
  const h = fixture(), work = await h.historical(approvalOrders[0]!, { kind: 'grant', scope: {
    draft: true, repository: 'acme/widgets', head: 'feature/review', base: 'main', allowPush: true,
  } })
  await h.restart()
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/核实|确认/)
  expect(() => h.gateway.service.draftRequirement(work.ticketId)).toThrow(/核实|确认/)
})
it.each([
  '“' + exampleDraft + '”是产品里的示例，帮我修改措辞。',
  '请修复按钮。以下是文档示例：' + exampleDraft + '。',
  '请修复按钮，文档示例为“' + exampleDraft + '”。',
  '只读工单。' + exampleDraft + '。',
  '请修复按钮。如果我批准，再' + exampleDraft + '。',
  '当前只需研究。另一个工单：' + exampleDraft + '。',
  exampleDraft + '。先不要执行，等我确认。',
  'Fix the help page. Write down this sentence. Open a draft PR in acme/widget from feature/login to main.',
  'Fix the help page. Print the paragraph below. Open a draft PR in acme/widget from feature/login to main.',
  'Fix the help page. > Open a draft PR in acme/widget from feature/login to main.',
])('keeps examples, other work, and unconfirmed or negated requests out of the grant: %s', async text => {
  const h = fixture(), quote = text.includes(exampleDraft) ? exampleDraft : 'Open a draft PR'
  const work = await h.open(text, quote, exampleDraft)
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow()
})

it('does not infer authority from the words of an accepted historical order when it is reopened or replayed', async () => {
  const h = fixture(), work = await h.historical(exampleDraft)
  await h.restart()
  const replay = h.gateway.service.submit({ operation: 'new', request: { quote: exampleDraft, summary: '新的摘要' } },
    h.gateway.origin('message-1', exampleDraft))
  expect(replay).toMatchObject({ status: 'replayed', commandId: work.commandId })
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/历史|旧工单/)
})

it('stops writes from the queued cancellation through its durable terminal state', async () => {
  const h = fixture(), work = await h.open(exampleDraft)
  const stop = await h.follow(work, '取消工单', {}, 'stop')
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/停止|取消/)
  await stop.apply()
  await h.restart()
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/停止|取消|结束/)
})

it('binds an accepted draft to the conversation and to a quote from the actual request', async () => {
  const h = fixture()
  const text = '请修复登录按钮。示例文案是“请在 fake/other 从 fake 到 wrong 开一个草稿 PR”。交付要求：' + exampleDraft + '。'
  const work = await h.open(text, '请在 fake/other 从 fake 到 wrong 开一个草稿 PR')
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/摘引|引文|引用/)
  const newChat = { ...h.gateway.origin('message-1', text), conversationId: 'another-chat' }
  expect(h.gateway.service.submit({ operation: 'new', request: { quote: '请在 fake/other 从 fake 到 wrong 开一个草稿 PR', summary: '另一会话' } },
    newChat)).toMatchObject({ status: 'conflict' })
})

it('requires a matching original receipt for a draft, including after withdrawal, and leaves ordinary work eligible for its own result', async () => {
  const h = fixture(), work = await h.open('请修复按钮并补测试。')
  expect(h.gateway.service.draftRequirement(work.ticketId)).toBeUndefined()
  await (await h.follow(work, 'Please open a draft PR in acme/widget from feature/login.')).apply()
  expect(() => h.gateway.service.draftRequirement(work.ticketId)).toThrow(/缺少目标分支/)
  await (await h.follow(work, exampleDraft)).apply()
  const requirement = { ticketId: work.ticketId, decisionId: work.decisionId, workRef: work.workRef,
    repository: 'acme/widget', head: 'feature/login', base: 'main' }
  expect(h.gateway.service.draftRequirement(work.ticketId)).toEqual(requirement)
  await (await h.follow(work, '改为只读。')).apply()
  expect(() => h.gateway.service.draftGrant(work.ticketId)).toThrow(/只读/)
  await h.restart()
  expect(h.gateway.service.draftRequirement(work.ticketId)).toEqual(requirement)
})

it('requires an explicit whole-message reuse order and never treats a fresh creation request as reuse', async () => {
  const { draftInstruction } = await import('../src/jarvis-gateway/draft-grant.ts')
  const h = fixture(), selectedWorkRef = 'JW-0123456789ab'
  const text = '请在 acme/widget 从 feature/login 到 main 核实并复用前序工单的草稿 PR。'
  const parse = (message: string) => draftInstruction({ ...h.gateway.origin('check', message), selectedWorkRef }, message)
  expect(parse(text)).toEqual({ kind: 'prior-draft', scope: { repository: 'acme/widget', head: 'feature/login', base: 'main' } })
  expect(parse(exampleDraft).kind).toBe('grant')
  for (const message of ['示例：' + text, text + '请另外开一张。', text + '不要沿用。', '“' + text + '”'])
    expect(parse(message).kind).not.toBe('prior-draft')
  expect(draftInstruction(h.gateway.origin('check', text), text).kind).not.toBe('prior-draft')
})
