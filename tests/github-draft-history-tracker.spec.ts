import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { persistentGateway } from './fixtures/gateway-persistence.ts'
import { deferred } from './fixtures/async.ts'
import { githubDraftOperationId, type GithubDraftHistory, type GithubDraftHistoryRegistration } from '../src/process-runtime/github-draft-contract.ts'
import { GithubDraftHistoryTracker } from '../src/process-runtime/github-draft-history.ts'

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'draft-history-')), order = '请在 acme/widget 从 feature/login 到 main 开一个草稿 PR。'
  let now = Date.UTC(2026, 10, 27), gateway = persistentGateway(directory)
  const create = () => new GithubDraftHistoryTracker(gateway.store, gateway.ledger, gateway.service, () => now)
  let tracker = create()
  onTestFinished(async () => {
    tracker.close(); await gateway.close()
    if (dirname(resolve(directory)) !== resolve(tmpdir()) || !basename(directory).startsWith('draft-history-')) throw new Error('Unexpected fixture path')
    rmSync(directory, { recursive: true, force: true })
  })
  const origin = gateway.origin('draft-order', order), queued = gateway.service.submit({ operation: 'new', request: { quote: order, summary: order } }, origin)
  if (!('commandId' in queued)) throw new Error(queued.reason)
  await gateway.pump.tick()
  const command = gateway.ledger.command(queued.commandId)!.command, ticketId = gateway.accept(command).ticketId!
  gateway.advance(); await gateway.pump.tick()
  const workRef = queued.workRef, registration: GithubDraftHistoryRegistration = { ticketId, workRef,
    operationId: githubDraftOperationId('root', workRef, 'acme/widget', 'feature/login', 'main'), ownerInstanceId: 'management',
    repository: 'acme/widget', head: 'feature/login', base: 'main', candidateSha: 'c'.repeat(40), baseSha: 'b'.repeat(40) }
  const pushed: GithubDraftHistory = { operationId: registration.operationId, state: 'pushed', message: '管理部核实来源分支已指向本单提交，草稿尚未核实。',
    actualHeadSha: registration.candidateSha, actualBaseSha: registration.baseSha }
  return { registration, pushed, get gateway() { return gateway }, get tracker() { return tracker },
    detail: () => gateway.service.query({ operation: 'get', workRef }),
    events: () => gateway.ledger.eventPage(origin.conversationId, 0, 50).items.filter(e => e.id.startsWith('github-draft:')),
    advance: (ms = 86400000) => { now += ms },
    async restart() { tracker.close(); await gateway.close(); gateway = persistentGateway(directory); tracker = create() } }
}

it('adds verified source and target versions to the original stopped work and conversation after a restart', async () => {
  const h = await fixture(), r = h.registration
  h.tracker.remember(r); h.gateway.engine.stopTicket(r.ticketId, '集团已经停止工单')
  const stopped = h.gateway.store.tickets.get(r.ticketId)
  await h.restart()
  expect(h.tracker.lookup(r.operationId)).toEqual(r)
  const read = vi.fn(async () => h.pushed)
  await h.tracker.poll(read)
  expect(read).toHaveBeenCalledWith(r)
  expect(h.detail()).toMatchObject({ githubDraftHistory: [expect.objectContaining({ latest: h.pushed })] })
  expect(h.events()).toHaveLength(1)
  expect(h.events()[0]).toMatchObject({ conversationId: 'conversation-1', workRef: r.workRef, actionable: true })
  for (const part of [h.pushed.message, r.head, r.base, r.candidateSha, r.baseSha]) expect(h.events()[0]!.text).toContain(part)
  h.advance(); await h.tracker.poll(read)
  expect(h.events()).toHaveLength(1)
  expect(h.gateway.store.tickets.get(r.ticketId)).toEqual(stopped)
})

it('retains the last verified SHA through downtime, resumes after restart and finishes observing a recovered PR only once', async () => {
  const h = await fixture(), r = h.registration
  h.tracker.remember(r); h.gateway.engine.stopTicket(r.ticketId)
  await h.tracker.poll(async () => h.pushed)
  h.advance(); await h.tracker.poll(async () => { throw new Error('private transport stderr canary') })
  expect(h.detail()).toMatchObject({ githubDraftHistory: [{ latest: { state: 'unavailable' }, lastVerified: { observation: h.pushed } }] })
  expect(h.events().at(-1)?.text).toContain(r.candidateSha); expect(h.events().at(-1)?.text).not.toContain('canary')
  const down = vi.fn(async () => { throw new Error('offline') })
  await h.tracker.poll(down); expect(down).not.toHaveBeenCalled()
  h.advance(); await h.tracker.poll(down); expect(down).toHaveBeenCalledTimes(1); expect(h.events()).toHaveLength(2)
  await h.restart(); h.advance()
  const pull: GithubDraftHistory = { ...h.pushed, state: 'pull', message: '管理部已读回与原工单匹配的草稿。',
    pull: { number: 19, url: 'https://github.com/acme/widget/pull/19', draft: true, state: 'open', headSha: r.candidateSha, baseSha: r.baseSha } }
  const read = vi.fn(async () => pull)
  await h.tracker.poll(read); expect(h.events().at(-1)?.text).toContain(pull.pull!.url)
  await h.restart(); h.advance(); h.tracker.remember(r); await h.tracker.poll(read)
  expect(read).toHaveBeenCalledTimes(1); expect(h.events()).toHaveLength(3)
})

it('keeps one immutable original candidate and ignores a stopped poller when another process reopens the group', async () => {
  const h = await fixture(), r = h.registration
  for (const fields of [{ head: 'other' }, { workRef: 'other' }, { ticketId: 'other' }]) {
    expect(() => h.tracker.remember({ ...r, ...fields })).toThrow(); expect(h.tracker.lookup(r.operationId)).toBeUndefined()
  }
  h.tracker.remember(r); h.tracker.remember(r)
  for (const fields of [{ candidateSha: 'f'.repeat(40) }, { ownerInstanceId: 'other' }]) expect(() => h.tracker.remember({ ...r, ...fields })).toThrow()
  const started = deferred(), response = deferred<GithubDraftHistory>(), read = vi.fn(async () => { started.resolve(); return response.promise })
  const previous = h.tracker.poll(read), same = h.tracker.poll(read); await started.promise
  await h.restart(); response.resolve(h.pushed); await Promise.all([previous, same])
  expect(read).toHaveBeenCalledTimes(1); expect(h.detail()).not.toHaveProperty('githubDraftHistory')
  expect(h.tracker.lookup(r.operationId)).toEqual(r)
  h.gateway.engine.stopTicket(r.ticketId); await h.tracker.poll(async () => ({ ...h.pushed, operationId: 'a'.repeat(64) }))
  expect(h.detail()).toMatchObject({ githubDraftHistory: [{ latest: { state: 'unavailable' } }] })
  expect(h.events()[0]?.text).not.toContain(h.pushed.message)
})

it('keeps the last independently read refs when PR inspection and a later connection both fail', async () => {
  const h = await fixture(), r = h.registration
  h.tracker.remember(r); h.gateway.engine.stopTicket(r.ticketId)
  const partial: GithubDraftHistory = { ...h.pushed, state: 'unavailable', message: '已核实来源和目标，暂时无法查询 PR。' }
  await h.tracker.poll(async () => partial)
  h.advance(); await h.restart(); await h.tracker.poll(async () => { throw new Error('connection unavailable') })
  expect(h.detail()).toMatchObject({ githubDraftHistory: [{ latest: { state: 'unavailable' }, lastVerified: { observation: partial } }] })
  expect(h.events().at(-1)?.text).toContain(partial.message)
})

it('keeps the normal completion notice when the original group has already delivered the same confirmed PR', async () => {
  const h = await fixture(), r = h.registration, url = 'https://github.com/acme/widget/pull/11'
  h.tracker.remember(r)
  const assignment = h.gateway.store.tickets.get(r.ticketId)!.assignments[0]!
  h.gateway.engine.assignmentStarted(r.ticketId, assignment.id)
  const read = vi.fn(async (): Promise<GithubDraftHistory> => ({ ...h.pushed, state: 'pull', message: '核实原工单草稿。',
    pull: { number: 11, url, draft: true, state: 'open', headSha: r.candidateSha, baseSha: r.baseSha } }))
  await h.tracker.poll(read)
  expect(h.events()).toEqual([])
  const checked = (h.detail() as { githubDraftHistory: { checkedAt: string }[] }).githubDraftHistory[0]!.checkedAt
  h.gateway.engine.report(r.ticketId, { state: 'ready', summary: `集团已验收 ${url}，候选 ${r.candidateSha}。` })
  h.advance(); await h.restart()
  await h.tracker.poll(read); h.advance(); await h.tracker.poll(read)
  expect(h.detail()).toMatchObject({ status: 'completed', githubDraftHistory: [{ checkedAt: checked, latest: { pull: { url } } }] })
  expect(read).toHaveBeenCalledTimes(1); expect(h.events()).toEqual([])
})
