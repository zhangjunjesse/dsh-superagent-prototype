import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { credentialHelper, workerGitConfig } from '../src/infra/environment.ts'
import { createProcessRuntime, type ProcessHost, type ProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { GithubDraftObservationSchema } from '../src/process-runtime/github-draft-contract.ts'
import { declaredTaskMaterials } from './fixtures/authorized-materials.ts'
import { controlledNative, routeOriginal, acceptOriginalReview } from './fixtures/native-ports.ts'

it.each(['normal', 'lost response and cancelled', 'file review', 'disabled owner'] as const)('returns management’s remote facts to the original group order (%s)', async scenario => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'delegated-github-draft-')))
  const order = '请在 acme/widgets 从 feature/filters 到 main 开一个草稿 PR。'
  const repository = { id: 291, full_name: 'acme/widgets', html_url: 'https://github.com/acme/widgets', permissions: { push: true } }
  const head = { ref: 'feature/filters', sha: 'a'.repeat(40), repo: repository }, base = { ref: 'main', sha: 'b'.repeat(40), repo: repository }
  const url = 'https://github.com/acme/widgets/pull/31'
  const makePull = (body: string) => ({ number: 31, body, html_url: url, state: 'open', draft: true, user: { login: 'management-bot' }, head, base })
  const pulls: ReturnType<typeof makePull>[] = [], writers: string[] = []
  let offline = false, requestedVerification = false
  const fileText = 'Reviewed contents.\n', fileBytes = Buffer.from(fileText)
  const blob = createHash('sha1').update('blob '+fileBytes.length+'\0').update(fileBytes).digest('hex')
  const candidateTree = '4'.repeat(40), baselineTree = '5'.repeat(40)
  const external = vi.spyOn(Commands.prototype, 'run').mockImplementation(async function (this: Commands, program, args) {
    expect(this.deployment.github?.login).toBe('management-bot')
    expect(program).toBe(process.execPath)
    if (offline) throw new Error('Simulated connection loss')
    const [path, query] = String(args[1]).split('?')
    if (path === 'repos/acme/widgets') return JSON.stringify(repository)
    if (path === 'user') return JSON.stringify({ login: 'management-bot', id: 71 })
    const ref = [head, base].find(item => path === 'repos/acme/widgets/branches/' + encodeURIComponent(item.ref))
    if (ref) return JSON.stringify({ name: ref.ref, commit: { sha: ref.sha } })
    for (const [sha, tree] of [[head.sha, candidateTree], [base.sha, baselineTree]]) {
      if (path === 'repos/acme/widgets/git/commits/'+sha) return JSON.stringify({sha,tree:{sha:tree}})
      if (path === 'repos/acme/widgets/git/trees/'+tree) return JSON.stringify({sha:tree,truncated:false,
        tree: tree === candidateTree ? [{path:'release.md',type:'blob',mode:'100644',sha:blob,size:fileBytes.length}] : []})
    }
    if (path === 'repos/acme/widgets/git/blobs/'+blob) return JSON.stringify({sha:blob,size:fileBytes.length,encoding:'base64',content:fileBytes.toString('base64')})
    if (path === 'repos/acme/widgets/pulls' && args.includes('POST')) {
      writers.push(this.deployment.stateDir)
      const pr = makePull(args.find(arg => arg.startsWith('body='))!.slice(5)); pulls.push(pr)
      if (scenario === 'lost response and cancelled') { offline = true; throw new Error('Response lost after GitHub stored the draft') }
      return JSON.stringify(pr)
    }
    if (path === 'repos/acme/widgets/pulls' && query) return JSON.stringify(args.includes('--slurp') ? [pulls] : pulls)
    if (path === 'repos/acme/widgets/pulls/31') return JSON.stringify(pulls[0])
    throw new Error('Unexpected remote operation: ' + path)
  })
  const ids = ['group', 'management', 'development'] as const
  type Id = typeof ids[number]
  const configs = {} as Record<Id, ProcessRuntimeConfig>, nodes = new Map<Id, ProcessRuntime>()
  const peers = new Map<Id, { config: ProcessRuntimeConfig; phase: string; generation: number; peer: { call(name: string, input: unknown): unknown } }>()
  const nativeErrors: unknown[][] = [], workers: Id[] = [], dispatches: string[] = []
  const brokerModule = '../jarvis/process-runtime/github-draft.mjs'
  const { DelegatedGithubDrafts } = await import(brokerModule)
  const broker = new DelegatedGithubDrafts((id: Id) => peers.get(id), () => false)
  function open(id: Id) {
    const config = configs[id], child = config.delegationTargets?.[0]?.instanceId as Id | undefined
    const host: ProcessHost = {
      taskMaterials: declaredTaskMaterials,
      async run(request) {
        const call = (name: string, args: unknown) => nodes.get(id)!.tool({ ...request, name, args })
        if (request.sessionKey.startsWith('delegation:')) await call('delegation_prepare', { summary: order })
        else await call('jarvis_work_submit', { operation: 'new', request: { quote: order, summary: order } })
        return { status: 'complete', text: 'Queued' }
      },
      async cancel() {},
      async delegationCatalog() { return { targets: config.delegationTargets ?? [], readyInstanceIds: child ? [child] : [] } },
      async delegate(request) {
        const envelope = { sourceInstanceId: id, request }, node = nodes.get(request.targetInstanceId as Id)!
        if (request.operation === 'submit') dispatches.push(id + '/' + request.targetInstanceId)
        return ['query', 'stop'].includes(request.operation) ? node.lifecycleDelegation(envelope) : node.delegation(envelope)
      },
      deliverGithubDraft: request => broker.deliver(peers.get(id), 1, request),
      inspectGithubDraft: input => broker.inspect(peers.get(id), 1, input),
      readGithubDraftHistory: input => broker.history(peers.get(id), 1, input),
      readDeliveredGithubFile: input => broker.readDeliveredFile(peers.get(id), 1, input),
      authorizeGithubDraft: input => broker.authorize(peers.get(id), 1, input),
    }
    const native = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (turn.policy.role === 'orchestrator') {
        if (card.kind === 'candidate') await routeOriginal(turn, order, child)
        if (card.kind === 'result_review' && (card.producer_state === 'completed' ||
          id === 'management' && requestedVerification && card.summary === '已核实用户要求的文档。')) {
          if (scenario === 'file review' && id === 'management' && !requestedVerification) {
            requestedVerification = true
            await turn.tool('orchestrator_result_review',{ticket_id:card.ticket_id, assignment_id:card.assignment_id, review_id:card.review_id,
              decision:{kind:'continue',summary:'已收到草稿，请在固定版本核验文件。',instructions:'核验 release.md 的实际内容，再回报。'}})
          } else await acceptOriginalReview(turn, '核实草稿交付。')
        }
        return
      }
      if (!card.ticket_id) return
      workers.push(id)
      const branches = { repository: repository.full_name, head: head.ref, base: base.ref }
      if (id === 'management' && requestedVerification) {
        expect(await turn.tool('orchestrator_read_delivered_github_file',{...branches,candidate_sha:head.sha,path:'release.md'}))
          .toMatchObject({path:'release.md',text:fileText,blobSha:blob})
        await turn.tool('orchestrator_report',{state:'ready',summary:'已核实用户要求的文档。'})
        return
      }
      const observation = GithubDraftObservationSchema.parse(await turn.tool('orchestrator_inspect_github_draft', branches))
      expect(observation.headSha).toBe(head.sha)
      await turn.tool('orchestrator_deliver_github_draft', { repository: repository.full_name, head: head.ref, base: base.ref,
        candidate_sha: observation.headSha, base_sha: observation.baseSha })
    })
    nativeErrors.push(native.errors)
    native.native.deployment.probe = async (argv, stateDir) => {
      if (argv[1] === 'api') return JSON.stringify(argv[2] === 'user' ? { login: 'management-bot', id: 71 } : { name: repository.full_name, push: true })
      if (argv[0] === 'git' && argv.at(-1) === 'credential.https://github.com.helper')
        return [`file:${workerGitConfig(stateDir)}`, credentialHelper(process.execPath), ''].join('\0')
      return ''
    }
    const node = createProcessRuntime(config, host, { native: native.native })
    peers.set(id, { config, phase: 'running', generation: 1, peer: { call(name, input) {
      if (name === 'githubDraft.binding') return node.githubDraftBinding(input)
      if (name === 'githubDraft.remember') return node.rememberGithubDraft(input)
      if (name === 'githubDraft.historyBinding') return node.githubDraftHistoryBinding(input)
      if (name === 'githubDraft.observe') return node.observeGithubDraftHistory(input)
      if (name === 'githubDraft.fileBinding') return node.githubDraftFileBinding(input)
      if (name === 'githubDraft.readIssuedFile') return node.readDeliveredGithubFile(input)
      if (name === 'githubDraft.perform') return node.performGithubDraft(input)
      if (name === 'githubDraft.inspect') return node.inspectGithubDraftBranches(input)
      throw new Error('Unexpected private method: ' + name)
    } } })
    nodes.set(id, node)
    return node
  }
  try {
    for (const [i, id] of ids.entries()) {
      const child = ids[i + 1], parent = ids[i - 1], workspace = join(directory, id, 'work')
      mkdirSync(workspace, { recursive: true })
      configs[id] = { instanceId: id, organizationName: id, brainName: id, workspace, stateDir: join(directory, id, 'state'),
        model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read', 'write'], maxWorkers: 1,
        allowedParents: parent ? [parent] : [], delegationTargets: child ? [{ instanceId: child, organizationName: child,
          description: 'Deliver this ticket through the authorized development organization', tools: ['read', 'write'] }] : [] }
    }
    const first = open('management'); await first.ready; await first.close(); nodes.delete('management')
    const management = new Store(join(configs.management.stateDir, 'orchestrator.sqlite'))
    try {
      const settings = management.settings()
      management.saveSettings({ ...settings, sources: { ...settings.sources, github: { enabled: scenario !== 'disabled owner',
        config: { repository: repository.full_name, cli: process.execPath } } } })
    } finally { management.close() }
    for (const id of [...ids].reverse()) await open(id).ready
    const group = nodes.get('group')!
    await group.chat({ id: 'original', text: order })
    if (scenario === 'disabled owner') {
      await vi.waitFor(() => expect(nativeErrors.flat().map(String).join(' ')).toMatch(/没有连接/), { timeout: 12000 })
      expect(external).not.toHaveBeenCalled()
      expect(writers).toEqual([])
      expect(pulls).toEqual([])
      expect((await group.state()).tickets.some(ticket => ticket.ended?.outcome === 'completed')).toBe(false)
      return
    }
    if (scenario !== 'lost response and cancelled') await vi.waitFor(async () => {
      expect(nativeErrors.flat().map(String)).toEqual([])
      const state = await group.state()
      expect(state.tickets[0]?.ended, JSON.stringify({workers,requestedVerification,dispatches})).toBeDefined()
      expect(state.events.items.filter(event => event.kind === 'result').map(event => event.text),
        JSON.stringify({ workers, writers, events: state.events.items.map(event => ({ kind: event.kind, text: event.text })) }))
        .toEqual(expect.arrayContaining([expect.stringContaining(url)]))
    }, { timeout: 20000, interval: 60 })
    else {
      await vi.waitFor(() => expect(pulls).toHaveLength(1), { timeout: 12000 })
      const workRef = (await group.state()).events.items[0]?.workRef
      if (!workRef) throw new Error('The group did not retain its original work reference')
      const get = (node: ProcessRuntime) => node.gatewayRequest({ operation: 'query', input: { operation: 'get', workRef } })
      const { targetToken } = await get(group) as { targetToken: string }
      const stop = '停止这张草稿交付工单'
      expect(await group.gatewayRequest({ operation: 'submit', input: { operation: 'stop', targetToken,
        request: { quote: stop, summary: stop } }, origin: { source: 'user', conversationId: 'process:group', selectedWorkRef: workRef,
        userMessageId: 'stop-draft', text: stop, at: new Date().toISOString() } })).toMatchObject({ status: 'queued' })
      await vi.waitFor(async () => expect((await group.state()).tickets[0]?.ended?.outcome).toBe('stopped'), { timeout: 15000 })
      for (const id of ids) await nodes.get(id)!.close()
      offline = false
      for (const id of [...ids].reverse()) await open(id).ready
      const reopened = nodes.get('group')!
      await vi.waitFor(async () => {
        const detail = await get(reopened)
        expect(detail).toMatchObject({ status: 'stopped' })
        expect(JSON.stringify(detail)).toContain(url)
        const events = (await reopened.state()).events.items.filter(event => event.workRef === workRef && event.text.includes(url))
        expect(events).toHaveLength(1)
      }, { timeout: 25000, interval: 150 })
    }
    expect(dispatches).toEqual(['group/management', 'management/development'])
    expect(workers).toEqual(scenario === 'file review' ? ['development','management'] : ['development'])
    expect(writers).toEqual([configs.management.stateDir])
    expect(pulls).toHaveLength(1)
  } finally {
    try { for (const id of ids) await nodes.get(id)?.close() }
    finally { external.mockRestore(); rmSync(directory, { recursive: true, force: true }) }
  }
}, 60000)

it('V2 verifies a terminal predecessor through its real gateway and refreshes the original owner before accepting the successor', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'prior-draft-order-')))
  const scope = { repository: 'acme/widgets', head: 'feature/prior', base: 'main' }
  const head = 'a'.repeat(40), base = 'b'.repeat(40), login = 'management-bot'
  const repository = { id: 291, full_name: scope.repository, html_url: 'https://github.com/acme/widgets', permissions: { push: true } }
  const user = { login, id: 71 }, url = repository.html_url + '/pull/31', calls: string[] = []
  let marker: string | undefined
  const external = vi.spyOn(Commands.prototype, 'run').mockImplementation(async function (this: Commands, program, args) {
    expect(this.deployment.github?.login).toBe(login)
    expect(program).toBe(process.execPath)
    const path = args[1]!, prefix = 'repos/' + scope.repository, route = path.slice(prefix.length + 1)
    calls.push(args.includes('POST') ? 'POST' : route)
    if (path === 'user') return JSON.stringify(user)
    if (path === prefix) return JSON.stringify(repository)
    for (const [name, sha] of [[scope.head, head], [scope.base, base]]) {
      if (route === 'branches/' + encodeURIComponent(name!)) return JSON.stringify({ name, commit: { sha } })
    }
    if (route === 'pulls' && args.includes('POST')) marker = args.find(item => item.startsWith('body='))!.slice(5)
    const pr = { number: 31, body: marker, html_url: url, draft: true, state: 'open', user,
      head: { ref: scope.head, sha: head, repo: repository }, base: { ref: scope.base, sha: base, repo: repository } }
    if (route.startsWith('pulls?')) return JSON.stringify([marker ? [pr] : []])
    if (route === 'pulls/31' || route === 'pulls' && args.includes('POST')) return JSON.stringify(pr)
    throw new Error('Unexpected call')
  })
  const brokerModule = '../jarvis/process-runtime/github-draft.mjs', { DelegatedGithubDrafts } = await import(brokerModule)
  const peers = new Map<string, { config: ProcessRuntimeConfig; phase: string; generation: number; peer: { call(name: string, input: unknown): unknown } }>()
  const instances = new Map<string, ProcessRuntime>(), failures: unknown[][] = []
  const broker = new DelegatedGithubDrafts((id: string) => peers.get(id), () => false, { protocol: 2 })
  let order = '请在 acme/widgets 从 feature/prior 到 main 开一个草稿 PR。'
  let successor = false, checks = 0
  function open(id: string) {
    const child = id === 'development' ? undefined : id === 'group' ? 'management' : 'development'
    const tools = ['read', 'write'] as const
    const config: ProcessRuntimeConfig = { instanceId: id, organizationName: id, brainName: id,
      stateDir: join(root, id, 'state'), workspace: join(root, id, 'work'), workerTools: [...tools], maxWorkers: 1,
      model: { provider: 'fixture', model: 'fixture' }, allowedParents: id === 'group' ? [] : [id === 'management' ? 'group' : 'management'],
      delegationTargets: child ? [{ instanceId: child, organizationName: child, description: 'Development', tools: [...tools] }] : [] }
    mkdirSync(config.workspace, { recursive: true })
    const controlled = controlledNative(async turn => {
      if (!turn.text.startsWith('{')) return
      const card = JSON.parse(turn.text)
      if (turn.policy.role === 'orchestrator') {
        if (card.kind === 'candidate') await routeOriginal(turn, order, child)
        if (card.kind === 'result_review' && card.producer_state === 'completed') await acceptOriginalReview(turn, '已复核。')
      } else if (card.ticket_id) {
        if (!successor) await turn.tool('orchestrator_deliver_github_draft', { ...scope, candidate_sha: head, base_sha: base })
        else {
          await expect(turn.tool('orchestrator_verify_prior_github_draft', scope)).resolves.toMatchObject({ prior: true, receipt: { url } })
          await turn.tool('orchestrator_report', { state: 'ready', summary: '已核验前序版本。' })
        }
      }
    })
    failures.push(controlled.errors)
    controlled.native.deployment.probe = async (argv, stateDir) => {
      if (argv[1] === 'api') return JSON.stringify(argv[2] === 'user' ? user : { name: repository.full_name, push: true })
      if (argv[0] === 'git' && argv.at(-1) === 'credential.https://github.com.helper')
        return [`file:${workerGitConfig(stateDir)}`, credentialHelper(process.execPath), ''].join('\0')
      return ''
    }
    const host: ProcessHost = {
      taskMaterials: declaredTaskMaterials,
      async run(input) {
        const prepare = input.sessionKey.startsWith('delegation:')
        await instances.get(id)!.tool({ ...input, name: prepare ? 'delegation_prepare' : 'jarvis_work_submit',
          args: prepare ? { summary: order } : { operation: 'new', request: { quote: order, summary: order } } })
        return { status: 'complete', text: 'Queued' }
      },
      async cancel() {},
      async delegationCatalog() { return { targets: config.delegationTargets ?? [], readyInstanceIds: child ? [child] : [] } },
      async delegate(request) {
        const envelope = { sourceInstanceId: id, request }, target = instances.get(request.targetInstanceId)!
        return ['query', 'stop'].includes(request.operation) ? target.lifecycleDelegation(envelope) : target.delegation(envelope)
      },
      draftDeliveryProtocol: 2, deliverGithubDraft: input => broker.deliver(peers.get(id), 1, input),
      verifyPriorDraft: input => broker.prior(peers.get(id), 1, input), refreshPriorDraft: input => broker.refresh(peers.get(id), 1, input),
      authorizeGithubDraft: input => broker.authorize(peers.get(id), 1, input),
    }
    const node = createProcessRuntime(config, host, { native: controlled.native })
    instances.set(id, node)
    peers.set(id, { config, generation: 1, phase: 'running', peer: { call(name, input) {
      switch (name) {
        case 'githubDraft.binding': return node.githubDraftBinding(input)
        case 'githubDraft.remember': return node.rememberGithubDraft(input)
        case 'githubDraft.permitV2': return node.registerGithubDraftPermit(input)
        case 'githubDraft.revokeV2': return node.revokeGithubDraftPermit(input)
        case 'githubDraft.performV2': return node.performGithubDraft(input, 2)
        case 'githubDraft.priorBindingV2': return node.githubPriorBinding(input)
        case 'githubDraft.priorReviewV2': return node.priorReviewBinding(input)
        case 'githubDraft.priorRecordV2': return node.recordPriorDraft(input)
        case 'githubDraft.verifyPriorV2': checks++; return node.verifyPriorDraft(input)
        default: throw new Error('Unexpected private method ' + name)
      }
    } } })
    return node
  }
  try {
    const first = open('management')
    await first.ready
    await first.close()
    const db = new Store(join(root, 'management', 'state', 'orchestrator.sqlite'))
    const settings = db.settings()
    db.saveSettings({ ...settings, sources: { ...settings.sources, github: { enabled: true, config: { repository: scope.repository, cli: process.execPath } } } })
    db.close()
    for (const id of ['development', 'management', 'group']) await open(id).ready
    const group = instances.get('group')!
    await group.chat({ id: 'original', text: order })
    const ready = async (count: number) => vi.waitFor(async () => {
      expect(failures.flat().map(String)).toEqual([])
      const state = await group.state()
      expect(state.tickets.filter(t => t.ended?.outcome === 'completed'), JSON.stringify(state.events.items)).toHaveLength(count)
    }, { timeout: 20000, interval: 60 })
    await ready(1)
    const selectedWorkRef = (await group.state()).events.items[0]!.workRef
    order = '请在 acme/widgets 从 feature/prior 到 main 核实并复用前序工单的草稿 PR。'
    successor = true
    await group.chat({ id: 'successor', text: order, selectedWorkRef })
    await ready(2)
    expect(checks).toBe(2)
    expect(calls.filter(call => call === 'POST')).toHaveLength(1)
    const state = await group.state()
    expect(state.events.items.some(e => e.workRef !== selectedWorkRef && e.text.includes(selectedWorkRef) && e.text.includes(url))).toBe(true)
    expect(state.tickets.every(ticket => !ticket.follows?.length)).toBe(true)
  } finally {
    try { for (const id of ['group', 'management', 'development']) await instances.get(id)?.close() }
    finally { external.mockRestore(); rmSync(root, { recursive: true, force: true }) }
  }
}, 60000)
