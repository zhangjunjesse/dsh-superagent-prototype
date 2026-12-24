/** A disposable business process. The first invocation exits with its SQLite databases open. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../../src/app/store.ts'
import { CliError, Commands } from '../../src/infra/commands.ts'
import { credentialHelper, workerGitConfig } from '../../src/infra/environment.ts'
import type { DraftHistoryView, GatewayEvent } from '../../src/jarvis-gateway/contracts.ts'
import type { LocalDraftOwner } from '../../src/process-runtime/github-draft-push.ts'
import type { ProcessHost, ProcessRuntime, ProcessRuntimeConfig } from '../../src/process-runtime/runtime.ts'
import { acceptOriginalReview, controlledNative, routeOriginal, type NativeTurn } from './native-ports.ts'
import { gitEnv } from './git.ts'

const [root, phase, scenario] = process.argv.slice(2) as [string, string, string]
const branches = { repository: 'acme/widgets', head: 'feature/filters', base: 'main' }
const order = '请在 acme/widgets 从 feature/filters 到 main 开一个草稿 PR。'
const stop = '停止这张草稿交付工单', restrict = '改为只读，不要创建草稿 PR。'
const ids = ['group', 'management', 'development'] as const
type Id = typeof ids[number]
type Native = ReturnType<typeof controlledNative>
const repository = { id: 291, full_name: branches.repository, html_url: 'https://github.com/' + branches.repository, permissions: { push: true } }
const identity = { id: 71, login: 'management-bot' }
const gitEnvironment = gitEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid' })
const remote = join(root, 'remote.git'), writes = join(root, 'writes.jsonl'), pullsFile = join(root, 'pulls.json')
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnvironment, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
function branch(name: string): string | null {
  try { return git(remote, ['rev-parse', '--verify', 'refs/heads/' + name]) } catch { return null }
}
function makePull(body: string) {
  return { number: 31, state: 'open', draft: true, body, html_url: repository.html_url + '/pull/31', user: identity,
    head: { ref: branches.head, sha: branch(branches.head), repo: repository }, base: { ref: branches.base, sha: branch(branches.base), repo: repository } }
}
function pulls(): ReturnType<typeof makePull>[] { return JSON.parse(readFileSync(pullsFile, 'utf8')) }
type WriteAttempt = { phase: string; action: 'push' | 'create'; owner: string }
function attempt(action: WriteAttempt['action'], owner: string) {
  appendFileSync(writes, JSON.stringify({ phase, action, owner } satisfies WriteAttempt) + '\n')
}
let offline = false
const transport: NonNullable<LocalDraftOwner['gitTransport']> = async ({ directory, url, args }) => {
  assert.equal(url, repository.html_url + '.git')
  assert.ok(args.includes(url) && ['fetch', 'push'].includes(args[0]!))
  if (args[0] === 'push') attempt('push', 'management')
  if (offline) throw new Error('Git connection unavailable')
  const output = git(directory, args.map(arg => arg === url ? remote : arg))
  if (phase === 'disconnected' && args[0] === 'push') {
    offline = true
    throw new Error('Connection lost after the remote stored the source ref')
  }
  return output
}
const ownerModule = new URL('../../src/process-runtime/github-draft-push.ts', import.meta.url)
const original = await import('../../src/process-runtime/github-draft-push.ts')
const localOwner = (owner: LocalDraftOwner) => {
  assert.equal(owner.commands.deployment.stateDir, join(root, 'management', 'state'))
  return { ...owner, gitTransport: transport }
}
const prepareDraftSeed: typeof original.prepareDraftSeed = (owner, ...args) => original.prepareDraftSeed(localOwner(owner), ...args)
const deliverLocalDraft: typeof original.deliverLocalDraft = (owner, ...args) => original.deliverLocalDraft(localOwner(owner), ...args)
// Only replace the HTTPS transport. Both public owner operations, all Git commands and the owner journal run normally.
mock.module(ownerModule, { namedExports: { ...original, prepareDraftSeed, deliverLocalDraft } })
const { createProcessRuntime } = await import('../../src/process-runtime/runtime.ts')
const { declaredTaskMaterials } = await import('./authorized-materials.ts')
const brokerModule = '../../jarvis/process-runtime/github-draft.mjs'
const { DelegatedGithubDrafts } = await import(brokerModule)
Commands.prototype.run = async function (program, args) {
  assert.equal(program, process.execPath)
  assert.equal(this.deployment.stateDir, join(root, 'management', 'state'))
  const path = args[1]!, prefix = 'repos/' + branches.repository, route = path.slice(prefix.length + 1)
  if (args.includes('POST')) { assert.equal(route, 'pulls'); attempt('create', 'management') }
  if (offline) throw new Error('API connection unavailable')
  if (path === 'user') return JSON.stringify(identity)
  if (path === prefix) return JSON.stringify(repository)
  if (route.startsWith('branches/')) {
    const name = decodeURIComponent(route.slice('branches/'.length)), sha = branch(name)
    if (!sha) throw new CliError('Missing branch', 404)
    return JSON.stringify({ name, commit: { sha } })
  }
  if (route.startsWith('pulls?')) return JSON.stringify(args.includes('--slurp') ? [pulls()] : pulls())
  if (route === 'pulls' && args.includes('POST')) {
    assert.ok(args.includes('draft=true') && args.includes('head=' + branches.head) && args.includes('base=' + branches.base))
    const result = makePull(args.find(arg => arg.startsWith('body='))!.slice(5))
    writeFileSync(pullsFile, JSON.stringify([...pulls(), result]))
    return JSON.stringify(result)
  }
  if (route === 'pulls/31') return JSON.stringify(pulls().at(0))
  if (route.startsWith('compare/')) {
    const [from, to] = route.slice('compare/'.length).split('?')[0]!.split('...') as [string, string]
    const ahead = Number(git(remote, ['rev-list', '--count', to, '^' + from])), behind = Number(git(remote, ['rev-list', '--count', from, '^' + to]))
    return JSON.stringify({ base_commit: { sha: from }, merge_base_commit: { sha: git(remote, ['merge-base', from, to]) },
      ahead_by: ahead, behind_by: behind, status: ahead ? behind ? 'diverged' : 'ahead' : behind ? 'behind' : 'identical' })
  }
  throw new Error('Unexpected fixture API route ' + path)
}

interface Checkpoint { workRef: string; conversation: string; baseSha: string; candidateSha: string; sessionId: string; ticketId: string;
  assignmentId: string; firstError: string; routes: string[]; admissions: Record<string, { sessions: string[]; deliveries: string[] }> }
export interface RecoveryResult { workRef: string; conversation: string; baseSha: string; candidateSha: string; firstError: string; retryError: string;
  status: string; history?: DraftHistoryView; events: GatewayEvent[]; routes: string[]; attempts: WriteAttempt[]; receipts: ReturnType<typeof makePull>[];
  source: string | null; target: string | null; contents: string; initialPid: number; recoveredPid: number }
const checkpointPath = join(root, 'checkpoint.json')
const checkpoint: Checkpoint = existsSync(checkpointPath) ? JSON.parse(readFileSync(checkpointPath, 'utf8')) :
  { workRef: '', conversation: '', baseSha: '', candidateSha: '', sessionId: '', ticketId: '', assignmentId: '', firstError: '', routes: [], admissions: {} }
const nodes = new Map<Id, ProcessRuntime>(), natives = new Map<Id, Native>()
const peers = new Map<Id, { config: ProcessRuntimeConfig; phase: string; generation: number; peer: { call(name: string, input: unknown): unknown } }>()
const broker = new DelegatedGithubDrafts((id: Id) => peers.get(id), () => false)
let originalWorker: NativeTurn | undefined
let changeTrigger = ''
function submitCandidate() { return { ...branches, base_sha: checkpoint.baseSha, candidate_sha: checkpoint.candidateSha } }
function open(id: Id) {
  const i = ids.indexOf(id), child = ids[i + 1], parent = ids[i - 1], workspace = join(root, id, 'work')
  mkdirSync(workspace, { recursive: true })
  const config: ProcessRuntimeConfig = { instanceId: id, organizationName: id, brainName: id, workspace, stateDir: join(root, id, 'state'),
    model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read', 'write'], maxWorkers: 1, allowedParents: parent ? [parent] : [],
    delegationTargets: child ? [{ instanceId: child, organizationName: child, description: 'Deliver the original order', tools: ['read', 'write'] }] : [] }
  const host: ProcessHost = {
    taskMaterials: declaredTaskMaterials,
    async run(request) {
      const call = (name: string, args: unknown) => nodes.get(id)!.tool({ ...request, name, args })
      if (request.sessionKey.startsWith('delegation:')) await call('delegation_prepare', { summary: order })
      else if (request.text === order) await call('jarvis_work_submit', { operation: 'new', request: { quote: order, summary: order } })
      else if (request.text === stop || request.text === restrict) {
        const detail = await call('jarvis_work_query', { operation: 'get', workRef: checkpoint.workRef }) as { targetToken: string }
        const result = await call('jarvis_work_submit', { operation: request.text === stop ? 'stop' : 'append', targetToken: detail.targetToken,
          request: { quote: request.text, summary: request.text } }) as { status: string; commandId: string; workRef: string }
        assert.equal(result.status, 'queued'); assert.equal(result.workRef, checkpoint.workRef)
        changeTrigger = 'jarvis:' + result.commandId
      }
      return { status: 'complete', text: '已处理原工单。' }
    },
    async cancel() {},
    async delegationCatalog() { return { targets: config.delegationTargets!, readyInstanceIds: child ? [child] : [] } },
    async delegate(request) {
      if (request.operation === 'submit') checkpoint.routes.push(id + '/' + request.targetInstanceId)
      const target = nodes.get(request.targetInstanceId as Id)!, input = { sourceInstanceId: id, request }
      return ['query', 'stop'].includes(request.operation) ? target.lifecycleDelegation(input) : target.delegation(input)
    },
    inspectGithubDraft: input => broker.inspect(peers.get(id), 1, input), prepareGithubDraft: input => broker.prepare(peers.get(id), 1, input),
    deliverLocalGithubDraft: input => broker.deliverLocal(peers.get(id), 1, input), deliverGithubDraft: input => broker.deliver(peers.get(id), 1, input),
    readGithubDraftHistory: input => broker.history(peers.get(id), 1, input), authorizeGithubDraft: input => broker.authorize(peers.get(id), 1, input),
  }
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    const card = JSON.parse(turn.text)
    if (turn.policy.role === 'orchestrator') {
      if (card.kind === 'candidate') await routeOriginal(turn, order, child)
      if (card.kind === 'result_review' && card.producer_state === 'completed') await acceptOriginalReview(turn, '已核实原工单的草稿。')
      return
    }
    if (!card.ticket_id || phase !== 'disconnected' || originalWorker) return
    assert.equal(id, 'development')
    originalWorker = turn
    const prepared = await turn.tool('orchestrator_prepare_github_draft', branches) as { worktree: string; baseSha: string; headSha: string | null }
    assert.equal(prepared.headSha, null)
    writeFileSync(join(turn.policy.cwd, prepared.worktree, 'widget.txt'), 'from this order\n')
    const commit = await turn.tool('orchestrator_commit_github_draft', { paths: ['widget.txt'], message: 'Implement this order' }) as { candidateSha: string }
    Object.assign(checkpoint, { baseSha: prepared.baseSha, candidateSha: commit.candidateSha, sessionId: turn.sessionId,
      ticketId: turn.policy.ticketId, assignmentId: turn.policy.assignmentId })
    try { await turn.tool('orchestrator_deliver_github_draft', submitCandidate()) }
    catch (error) { checkpoint.firstError = String(error) }
  })
  const previous = checkpoint.admissions[id]
  if (previous) {
    // DSH is a separate service. Restore its idle Sessions and delivery receipts, leaving task and grant recovery to the runtime.
    for (const sid of previous.sessions) native.sessions.set(sid, { id: sid, status: 'idle' })
    const holds = native.native.sessions.holds
    native.native.sessions.holds = async (sid, request) => previous.deliveries.includes(sid + ':' + request) || await holds(sid, request)
  }
  native.native.deployment.probe = async (argv, stateDir) => {
    if (argv[1] === 'api') return JSON.stringify(argv[2] === 'user' ? identity : { name: branches.repository, push: true })
    if (argv[0] === 'git' && argv.at(-1) === 'credential.https://github.com.helper') return [`file:${workerGitConfig(stateDir)}`, credentialHelper(process.execPath), ''].join('\0')
    return ''
  }
  const node = createProcessRuntime(config, host, { native: native.native })
  peers.set(id, { config, phase: 'running', generation: 1, peer: { call(name, input) {
    switch (name) {
      case 'githubDraft.binding': return node.githubDraftBinding(input)
      case 'githubDraft.remember': return node.rememberGithubDraft(input)
      case 'githubDraft.historyBinding': return node.githubDraftHistoryBinding(input)
      case 'githubDraft.observe': return node.observeGithubDraftHistory(input)
      case 'githubDraft.perform': return node.performGithubDraft(input)
      case 'githubDraft.inspect': return node.inspectGithubDraftBranches(input)
      case 'githubDraft.seed': return node.prepareGithubDraftSeed(input)
      case 'githubDraft.export': return node.exportGithubDraftCandidate(input)
      case 'githubDraft.performLocal': return node.performLocalGithubDraft(input)
      default: throw new Error('Unexpected private method ' + name)
    }
  } } })
  nodes.set(id, node); natives.set(id, native)
  return node
}

async function until(check: () => boolean | Promise<boolean>, description: string, timeout = 16000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const errors = [...natives.values()].flatMap(native => native.errors)
    if (errors.length) throw errors[0]
    if (await check()) return
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + description + '; checkpoint ' + JSON.stringify(checkpoint) +
      '; tickets ' + JSON.stringify(await Promise.all([...nodes].map(async ([id, node]) => [id, (await node.state()).tickets.map(t => ({ id: t.id, state: t.ended, report: t.assignments.at(-1)?.report?.summary }))]))))
    await delay(75)
  }
}
async function run() {
  if (phase === 'disconnected') {
    git(root, ['init', '--bare', '--template=', '--initial-branch=main', remote])
    const seed = join(root, 'initial')
    git(root, ['init', '--template=', '--initial-branch=main', seed]); writeFileSync(join(seed, 'widget.txt'), 'initial\n')
    git(seed, ['add', 'widget.txt']); git(seed, ['commit', '-m', 'Initial revision']); git(seed, ['push', remote, 'HEAD:refs/heads/main'])
    writeFileSync(pullsFile, '[]'); writeFileSync(writes, ''); writeFileSync(join(root, 'initial-pid'), String(process.pid))
    const management = open('management'); await management.ready; await management.close(); nodes.delete('management')
    const store = new Store(join(management.config.stateDir, 'orchestrator.sqlite'))
    try { const settings = store.settings(); store.saveSettings({ ...settings, sources: { ...settings.sources, github: { enabled: true,
      config: { repository: branches.repository, cli: process.execPath } } } }) } finally { store.close() }
  }
  for (const id of [...ids].reverse()) await open(id).ready
  const group = nodes.get('group')!
  if (phase === 'disconnected') {
    await group.chat({ id: 'original', text: order })
    await until(() => !!checkpoint.firstError, 'push acknowledgement loss')
    assert.equal(branch(branches.head), checkpoint.candidateSha); assert.equal(pulls().length, 0)
    const original = await group.conversation({ turnId: 'original' })
    checkpoint.conversation = original.conversationId
    checkpoint.workRef = (await group.state()).events.items[0]!.workRef
    if (scenario !== 'retained') {
      await group.chat({ id: 'change', text: scenario === 'stopped' ? stop : restrict, selectedWorkRef: checkpoint.workRef })
      await until(async () => { const ticket = (await group.state()).tickets[0]!
        return scenario === 'stopped' ? ticket.ended?.outcome === 'stopped' : ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === changeTrigger)
      }, 'group applying the restriction')
    }
    for (const [id, native] of natives) checkpoint.admissions[id] = { sessions: [...native.sessions.keys()], deliveries: native.deliveries.map(t => t.sessionId + ':' + t.requestId) }
    writeFileSync(checkpointPath, JSON.stringify(checkpoint))
    return // Main exits without running the business shutdown that would drain the active delegation.
  }

  const detail = () => group.gatewayRequest({ operation: 'query', input: { operation: 'get', workRef: checkpoint.workRef } }) as
    Promise<{ status: string; githubDraftHistory?: DraftHistoryView[] }>
  const events = async () => (await group.feedback({ cursor: 0, limit: 50 })).items.filter(e => e.conversationId === checkpoint.conversation && e.workRef === checkpoint.workRef)
  const api = natives.get('development')!.api(), deliver = 'orchestrator_deliver_github_draft'
  let retryError = ''
  try {
    const policy = await api.policy(checkpoint.sessionId, true)
    assert.equal(policy.ticketId, checkpoint.ticketId); assert.equal(policy.assignmentId, checkpoint.assignmentId)
    await api.authorize(checkpoint.sessionId, 'tool', deliver)
    await api.tool(checkpoint.sessionId, deliver, submitCandidate(), new AbortController().signal, policy.assignmentId)
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error
    retryError = String(error)
  }
  if (scenario === 'retained' && retryError) throw new Error('Retained original assignment retry failed: ' + retryError)
  if (scenario === 'retained') await until(async () => (await events()).some(e => e.kind === 'result' && e.text.includes(repository.html_url + '/pull/31')), 'original verified group result')
  else await until(async () => (await detail()).githubDraftHistory?.[0]?.latest.state === 'pushed' &&
    (await events()).some(e => e.id.startsWith('github-draft:') && e.text.includes('本次读回来源 ' + checkpoint.candidateSha) && e.text.includes('尚未发出创建草稿的请求')), 'verified partial result in the original conversation', 39000)
  const view = await detail()
  const result: RecoveryResult = { workRef: checkpoint.workRef, conversation: checkpoint.conversation, baseSha: checkpoint.baseSha,
    candidateSha: checkpoint.candidateSha, firstError: checkpoint.firstError, retryError, status: view.status, events: await events(), history: view.githubDraftHistory?.at(0),
    routes: checkpoint.routes, attempts: readFileSync(writes, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), receipts: pulls(),
    source: branch(branches.head), target: branch(branches.base), contents: git(remote, ['show', 'refs/heads/' + branches.head + ':widget.txt']),
    initialPid: Number(readFileSync(join(root, 'initial-pid'), 'utf8')), recoveredPid: process.pid }
  writeFileSync(join(root, 'result.json'), JSON.stringify(result))
  for (const id of ids) await nodes.get(id)!.close()
}
try { await run(); process.exit(0) }
catch (error) { console.error(error); process.exit(1) }
