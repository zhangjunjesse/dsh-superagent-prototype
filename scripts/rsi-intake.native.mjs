import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { JSDOM } from 'jsdom'
import { JarvisRuntime } from '../jarvis/dsh/runtime.mjs'
import { createJarvisHandler } from '../jarvis/dsh/index.mjs'
import { TaskVisibility } from '../jarvis/dsh/task-visibility.mjs'
import { prepareResearch, researchSummary } from '../jarvis/dsh/rsi-intake.mjs'
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { JarvisGateway } from '../jarvis/dsh/gateway.mjs'
import { available, nativeFixture } from '../jarvis/process-runtime/native-host-fixture.mjs'
import { Store } from '../jarvis/store.mjs'

test('repair recovery reopens only the original Worker and attests to both live native file tools without delivery',
  { timeout: 12000 }, async t => {
    assert.ok(available, 'Set JARVIS_DSH_PACKAGE to the installed DSH package')
    const f = await nativeFixture(t, { allowedTools: ['read','write'] })
    const { sessionId, role, cwd, assignmentId } = f.policy()
    const recover = (id = assignmentId) => f.transport.sessions.ensure({
      sessionId, role, cwd, title: 'Recovery', model: f.config.model, recoverAssignmentId: id,
    })
    await assert.rejects(recover(), /existing|original/i)
    assert.equal(f.ctx.agents.get(sessionId), undefined)
    await f.ensure()
    await f.restartNative()
    const seen = [], original = f.transport.callbacks.authorize
    f.transport.callbacks.authorize = (...args) => { if (args[3]) seen.push(args[3]); return original(...args); }
    await assert.rejects(recover('obsolete'), /assignment/i)
    await recover()
    assert.deepEqual(seen, [{assignmentId, nativeFileAccess:true}])
    f.setPolicy({allowedTools:['read']})
    await assert.rejects(recover(), /permission|access/i)
    assert.equal(seen.length, 1)
    assert.equal(f.modelCalls.length, 0)
    assert.equal(f.toolCalls.length, 0)
  })

function observationWorkspace(t, regression) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'rsi-native-intake-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'jarvis/dsh'), { recursive: true })
  const cli = 'scripts/rsi-observation.mjs'
  for (const path of [cli, 'jarvis/dsh/rsi-evidence.mjs']) copyFileSync(path, join(root, path))
  if (regression) {
    writeFileSync(join(root, implementation), regression)
    copyFileSync(suite, join(root, suite))
  } else writeFileSync(join(root, 'scripts/rsi-metrics.test.mjs'), `
    import assert from 'node:assert/strict'
    import test from 'node:test'
    test('budget exceeds limit', () => assert.ok(20 <= 10))
  `)
  return { root, cli }
}

function observe(t, regression) {
  const { root, cli } = observationWorkspace(t, regression)
  const result = spawnSync(process.execPath, [cli, '--scenario', 'metrics'], {
    cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
  assert.equal(result.status, 1, result.stderr)
  const record = JSON.parse(result.stdout)
  assert.equal(record.status, 'reproduced')
  assert.equal(record.attempts.length, 2)
  assert.equal(record.selected.file, 'scripts/rsi-metrics.test.mjs')
  t.diagnostic(JSON.stringify({ id: record.id, selected: record.selected }))
  if (regression) {
    assert.equal(record.selected.name, 'comparison counts failed attempts against each task budget and time limit')
    t.diagnostic(JSON.stringify({ before: record.attempts.map(a => a.counts) }))
  }
  return { root, id: record.id }
}

async function until(predicate, message, timeout = 10000) {
  const deadline = Date.now() + timeout
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, message)
    await delay(100)
  }
}

async function nativeTeam(t, request, interrupt = false) {
  const f = await nativeFixture(t, { managementOnly: true, realCapabilities: true, inherited: [], local: [], allowedTools: [] })
  const Manager = await f.managerClass()
  const rootDir = join(f.directory, 'organizations')
  const ids = ['root', 'development']
  const instances = ids.map(instanceId => ({
    instanceId, organizationName: instanceId, brainName: instanceId + ' brain',
    stateDir: join(rootDir, 'instances', instanceId, 'state'), workspace: join(rootDir, 'instances', instanceId, 'work'),
    model: f.config.model, maxWorkers: 1, workerTools: request ? ['read', 'write'] : ['read'],
    ...(instanceId === 'root' ? { children: ['development'] } : { parents: ['root'] }),
  }))
  const manager = new Manager(f.ctx, { rootDir, instances })
  if (interrupt) {
    const entry = manager.entry
    manager.entry = join(f.directory, 'crash-after-link.mjs')
    writeFileSync(manager.entry, `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const link = fs.linkSync
      fs.linkSync = (from, to) => {
        link(from, to)
        if (to.endsWith('rsi-metrics.mjs') && from.startsWith(to + '.') && from.endsWith('.tmp') && fs.existsSync(from + '.rejected')) {
          fs.writeFileSync(${JSON.stringify(join(f.directory, 'linked.json'))}, JSON.stringify({ pid: process.pid, to }), { flag: 'wx' })
          process.kill(process.pid, 'SIGKILL')
        }
      }
      syncBuiltinESMExports()
      await import(${JSON.stringify(pathToFileURL(entry).href)})
    `)
  }
  f.beforeClose(() => manager.close())
  const sources = []
  const delivery = request && controlledDelivery(request, manager)
  return { f, manager, sources, delivery, ids }
}

async function organization(t, root, request, interrupt = false) {
  const { f, manager, sources, delivery, ids } = await nativeTeam(t, request, interrupt)
  routeAndRead(f, sources, delivery)
  for (const id of ids) await manager.start(id)
  const store = new Store(join(f.directory, 'conversation.sqlite'))
  const { conversationId, generation, dshSessionId } = store.initializeSessionBinding()
  assert.ok(Number.isSafeInteger(generation))
  const lease = {}
  const runtime = { ctx: {}, store, config: { workspace: root }, assertLease: current => assert.equal(current, lease) }
  const gateway = new JarvisGateway(runtime)
  gateway.connectOrganization(manager, join(f.directory, 'organization.sqlite'))
  f.beforeClose(async () => { await gateway.close(); store.close() })
  const agent = { id: dshSessionId, session: { snapshotEvents: () => [
    { type: 'turn/start' }, { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: runtime.active.turn.requestId } } },
  ] } }
  function turn(id, user, enabled = true) {
    const turn = { id, source: 'user', requestId: id, createdAt: new Date().toISOString(), user, conversationId, generation, dshSessionId }
    store.addTurn(turn)
    runtime.active = { kind: 'user', turn, lease }
    runtime.allowed = () => enabled
    const origin = gateway.origin(agent)
    assert.equal(origin.conversationId, conversationId)
    assert.equal(origin.generation, generation)
    assert.equal(origin.sessionId, dshSessionId)
  }
  const parent = manager.ready('root')
  await until(async () => (await manager.delegationCatalog(parent, parent.generation)).readyInstanceIds.includes('development'),
    'Development did not confirm admission')
  return { gateway, agent, turn, manager, store, f, sources, delivery }
}

function* reply(text, args) {
  const block = args ? { type: 'tool-call', id: randomUUID(), name: text, arguments: JSON.stringify(args) }
    : { type: 'text', text }
  yield { type: 'block-start', index: 0, blockType: block.type }
  yield args ? { type: 'tool-call-delta', index: 0, id: block.id, name: text, argumentsDelta: block.arguments }
    : { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block }
  yield { type: 'finish', reason: { kind: args ? 'tool-calls' : 'stop' } }
}

const textOf = message => typeof message?.content === 'string' ? message.content
  : (message?.content ?? []).map(block => block.text ?? '').join('')

// The original read-only case never reports completion. Only the controlled delivery case can write.
function routeAndRead(f, sources, delivery, chat) {
  const steps = new Map()
  const summary = '调查指标测试重复失败并交付验证证据'
  f.setResponder(async function* ({ tools = [], messages, sessionId }) {
    if (chat && sessionId === chat.sessionId()) return yield* chat.respond(tools, messages)
    const has = name => tools.some(tool => tool.name === name)
    let card
    for (const message of [...messages].reverse()) {
      if (message.role !== 'user') continue
      try { card = JSON.parse(textOf(message)) } catch { continue }
      if (card?.kind || card?.ticket_id || card?.parent_scope) break
    }
    if (!card) return yield* reply('已保留通知。')
    const key = JSON.stringify([sessionId, card])
    const step = steps.get(key) ?? 0
    steps.set(key, step + 1)
    const last = messages.findLast(message => message.role === 'tool')
    if (has('orchestrator_report')) assert.equal(has('research_propose_candidate'), delivery?.drafting === true,
      'Native proposal tool must match the original draft authorization')
    if (delivery && has('orchestrator_report') && last?.isError) return yield* delivery.repair(last, step)
    assert.notEqual(last?.isError, true, textOf(last))
    if (has('delegation_prepare')) {
      if (!step) return yield* reply('delegation_context_read', { section: 'source', offset: 0 })
      const ancestors = card.ancestor_constraints?.length ?? 0
      if (step <= ancestors) return yield* reply('delegation_context_read', {
        section: 'ancestor_assignment', ancestorIndex: step - 1, offset: 0,
      })
      if (step === ancestors + 1) return yield* reply('delegation_prepare', { summary })
    } else if (delivery && has('orchestrator_route') && card.kind === 'result_review') {
      return yield* delivery.review(card, step)
    } else if (has('orchestrator_route') && card.kind === 'candidate' && !step) {
      const delegate = card.execution_targets?.some(target => target.instanceId === 'development')
      return yield* reply('orchestrator_route', { decisions: [{
        kind: 'accept', trigger_id: card.trigger_id, title: summary, worktree_name: 'metrics-intake',
        acknowledgement: '已受理测试失败调查。', ...(delegate && { target_instance_id: 'development' }),
      }] })
    } else if (has('orchestrator_report')) {
      const resource = card.trigger.delegation.original_source.read
      if (!step) return yield* reply('orchestrator_read', { resource, offset: 0, limit: 8000 })
      if (step === 1) {
        const original = JSON.parse(textOf(last))
        assert.equal(original.resource, resource)
        sources.push({ session: sessionId, text: original.text })
        if (delivery) assert.equal(original.text, delivery.request.text)
      }
      if (delivery) return yield* delivery.worker(card, step, textOf(last))
    }
    yield* reply('已保留原请求。')
  })
}

// Only login and model choices are controlled. The page sends the actual chat
// request and the installed agent loop supplies the user event and tool call.
for (const mode of ['investigate', 'verify', 'repair', 'draft']) test(mode === 'investigate'
  ? 'chat submits a discovered failure through a native user turn and retains the original receipt on repeat'
  : 'chat source delivery through explicit ' + mode + ' preview and native development',
  { timeout: mode === 'draft' ? 150000 : 38000 }, async t => {
    const withSource = mode !== 'investigate', autoRepair = mode === 'repair'
    const trusted = readFileSync(implementation, 'utf8').replaceAll('\r\n', '\n')
    // Reverse the operands for draft mode so restoring the checkout bytes cannot satisfy this case.
    const regression = trusted.replace('spent > units(maximum)',
      mode === 'draft' ? 'units(maximum) <= spent' : 'spent >= units(maximum)')
    const originalTests = readFileSync(suite, 'utf8')
    const { root } = observationWorkspace(t, withSource ? regression : undefined)
    runDevelopment(root)
    const ledger = join(root, '.artifacts/rsi-observations')
    const files = readdirSync(ledger)
    assert.equal(files.length, 1)
    const record = JSON.parse(readFileSync(join(ledger, files[0]), 'utf8'))
    assert.equal(record.source, 'development')
    assert.equal(record.status, 'reproduced')
    assert.equal(record.attempts.length, 2)
    if (mode === 'draft') {
      assert.deepEqual(record.attempts.map(a => [a.counts.tests, a.counts.passed, a.counts.failed]), [[10, 8, 2], [10, 8, 2]])
      t.diagnostic(JSON.stringify({ observed: record.attempts.map(a => a.counts), input: sha(regression) }))
    }
    const { request, snapshot } = prepareResearch(root, record.id, withSource, mode === 'draft' ? mode : autoRepair)
    assert.equal(request.text.includes('[RSI-DRAFT/metrics-v1]'), mode === 'draft')
    const { f, manager, sources, ids, delivery } = await nativeTeam(t, withSource ? request : undefined)
    const errors = []
    f.beforeClose(f.ctx.on('agent/error', ({ agent, error }) => errors.push({ session: agent.id, message: error.message })))
    const dailyConfig = { workspace: root, dataFile: join(f.directory, 'daily.sqlite') }
    let daily = new JarvisRuntime(f.ctx, dailyConfig)
    f.beforeClose(() => daily.close())
    daily.gateway.connectOrganization(manager, join(f.directory, 'daily-gateway.sqlite'))
    let action = withSource ? 'submit' : 'claim'
    const results = []
    if (delivery) delivery.query = async () => {
      await until(() => results[0]?.workRef, 'Missing user receipt')
      return daily.gateway.service().query({ operation: 'get', workRef: results[0].workRef })
    }
    routeAndRead(f, sources, delivery, {
      sessionId: () => daily.sessionId(),
      *respond(tools, messages) {
        // DSH can append its runtime context as a separate user-role message.
        const last = messages.findLastIndex(message => message.role === 'user' &&
          !textOf(message).startsWith('Current runtime context.'))
        const quote = textOf(messages[last])
        if (!quote.startsWith('[RSI-RESEARCH/')) return yield* reply('已收到通知。')
        if (action === 'claim') return yield* reply('已交办 JW-FAKE。')
        const result = messages.slice(last + 1).find(message => message.role === 'tool')
        if (!result) {
          assert.ok(tools.some(tool => tool.name === 'jarvis_work_submit'))
          return yield* reply('jarvis_work_submit', { operation: 'new', request: {
            quote: action === 'alter' ? quote + ' 并发布' : quote, summary: researchSummary,
          } })
        }
        results.push(JSON.parse(textOf(result)))
        return yield* reply('请查看系统回执。')
      },
    })
    for (const id of ids) await manager.start(id)
    await daily.ready()
    const csrf = randomUUID()
    const ctx = { webServer: {}, connection: { requestRejection: req => req.headers.cookie === 'session=local' ? undefined : 401 } }
    const system = { manager, rootDir: join(f.directory, 'organizations'),
      nodes: [{ id: 'root', name: 'root' }, { id: 'development', name: 'development', parent: 'root' }] }
    const handler = () => createJarvisHandler(ctx, daily, { csrf, system, tasks: new TaskVisibility({ runtime: daily, system }) })
    let serve = handler()
    const server = createServer((req, res) => serve(req, res))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    f.beforeClose(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
    ctx.webServer.port = server.address().port
    const origin = 'http://127.0.0.1:' + ctx.webServer.port
    async function local(path, options) {
      const url = new URL(path, origin)
      assert.equal(url.origin, origin)
      const response = await fetch(url, { ...options, redirect: 'error', headers: { ...options?.headers, origin, cookie: 'session=local' } })
      assert.equal(response.status, 200, path)
      return response
    }
    const api = async path => (await local('/jarvis' + path)).json()
    const { suggestions } = await api('/api/rsi/suggestions')
    assert.equal(suggestions.length, 1)
    assert.equal(suggestions[0].id, record.id)
    assert.doesNotMatch(suggestions[0].text, /RSI-SOURCE|RSI-AUTO-REPAIR|RSI-DRAFT/)
    if (withSource) assert.equal(suggestions[0].sourceAvailable, true)
    const preview = '[data-rsi-preview="' + mode + '"]'
    const fill = '[data-rsi-fill="' + mode + '"]'
    let browser
    const browserErrors = []
    if (process.env.JARVIS_RSI_BROWSER === '1') {
      const { chromium } = createRequire(import.meta.url)(process.env.JARVIS_PLAYWRIGHT_MODULE || 'playwright-core')
      browser = await chromium.launch({ executablePath: process.env.JARVIS_CHROME_PATH,
        args: ['--disable-background-networking', '--disable-component-update'] })
      f.beforeClose(() => browser.close())
    }
    const html = await (await local('/jarvis/')).text()
    const script = await (await local('/jarvis/chat.js')).text()
    const byUser = turns => turns.filter(turn => turn.user?.startsWith('[RSI-RESEARCH/'))
    // The user owns the authorization. viewTurns displays its files only on
    // the last reference, which can become a notification between two reads.
    function deliveryTurn(state, submitted, receipt) {
      const users = byUser(state.turns)
      assert.equal(users.length, 1)
      const [saved] = users
      assert.ok(submitted.id && state.binding.conversationId)
      assert.equal(saved.id, submitted.id)
      assert.equal(saved.user, request.text)
      assert.equal(saved.status, 'complete')
      assert.equal(saved.conversationId, state.binding.conversationId)
      assert.deepEqual(saved.gatewayReceipts, [receipt])
      const references = state.turns.filter(turn => [...(turn.workRefs ?? []), ...(turn.gatewayReceipts ?? [])]
        .some(ref => (typeof ref === 'string' ? ref : ref.workRef) === receipt.workRef))
      assert.equal(references[0], saved)
      const last = references.at(-1)
      if (last !== saved) {
        assert.equal(last.source, 'gateway')
        assert.equal(last.role, 'assistant')
        assert.equal(last.status, 'complete')
        assert.equal(last.conversationId, saved.conversationId)
        assert.equal(last.dshSessionId, saved.dshSessionId)
        assert.equal(last.generation, saved.generation)
        assert.ok(last.batchId && last.id === 'notification:' + last.batchId)
        assert.ok(last.workRefs.some(ref => ref.workRef === receipt.workRef))
      }
      for (const prior of references.slice(0, -1)) assert.equal(prior.artifacts, undefined)
      return last
    }
    async function page({ deliveryReceipt, submitted } = {}) {
      let state = await api('/api/state')
      const deadline = Date.now() + 10000
      // Native ticket completion can precede the durable chat projection.
      // Reopen the actual persisted turn. Never substitute the worker result.
      if (deliveryReceipt) {
        await until(async () => {
          if (deliveryTurn(state, submitted, deliveryReceipt).artifacts?.length) return true
          state = await api('/api/state')
          return false
        }, 'Accepted chat turn has no delivered artifact', deadline - Date.now())
      }
      if (browser) {
        const tab = await browser.newPage({ serviceWorkers: 'block' })
        tab.setDefaultTimeout(7000)
        tab.on('pageerror', error => browserErrors.push(error.message))
        await tab.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
        await tab.context().addCookies([{ name: 'session', value: 'local', url: origin }])
        await tab.goto(origin + '/jarvis/')
        await tab.locator('#rsi-suggestions').waitFor()
        return {
          state, close: () => tab.close(),
          async fill() {
            await tab.locator('#rsi-suggestions summary').click()
            if (withSource) {
              await tab.locator(preview).click()
              await tab.locator(fill).waitFor()
              assert.equal(await tab.locator('#input').inputValue(), '')
            }
            await tab.locator(fill).click()
            return tab.locator('#input').inputValue()
          },
          submit: () => tab.locator('#send-message').click(),
          async enter(text) {
            await tab.locator('#input').fill(text)
            return tab.locator('#input').inputValue()
          },
          async openWork(ref) {
            await tab.locator('#rsi-suggestions summary').click()
            const button = tab.locator('[data-rsi-work="' + mode + '"]')
            assert.ok((await button.innerText()).includes(ref))
            await button.click()
            await tab.locator('[data-rsi-work-detail="' + ref + '"]').waitFor()
            assert.equal(await tab.locator('#input').inputValue(), '')
          },
          notices: () => tab.locator('#thread .research-dispatch').allTextContents(),
          async download(path) {
            const drawer = tab.locator('#thread .task-artifacts-drawer')
            await drawer.locator('summary').click()
            assert.equal(await drawer.count(), 1)
            const shown = deliveryTurn(await tab.evaluate(() => ({ binding: jarvis.state.binding, turns: jarvis.state.turns })), submitted, deliveryReceipt)
            assert.equal(await drawer.getAttribute('data-turn-id'), shown.id)
            const link = drawer.locator('.task-artifact a').filter({ hasText: '下载' })
            assert.equal(await link.count(), 1)
            assert.equal(await link.getAttribute('href'), path)
            const [download] = await Promise.all([tab.waitForEvent('download'), link.click()])
            assert.equal(await download.failure(), null)
            return readFileSync(await download.path())
          },
        }
      }
      const dom = new JSDOM(html, { url: origin + '/jarvis/', runScripts: 'outside-only', pretendToBeVisual: true })
      const w = dom.window
      f.beforeClose(() => w.close())
      w.jarvis = { state, ready: Promise.resolve(), url: path => '/jarvis' + path, api }
      w.assistantIdentity = { name: '贾维斯' }
      w.TextDecoder = TextDecoder
      w.AbortController = AbortController
      w.fetch = async (...args) => {
        try { return await local(...args) }
        catch (error) { t.diagnostic('HTTP failure: ' + error.message); throw error }
      }
      w.eval(script)
      const find = selector => w.document.querySelector(selector)
      // The saved artifact and suggestions must both render within the
      // original page deadline. Check the first link, including its address.
      const downloadLink = () => find('#thread .task-artifact a[href$="?download=1"]')
      await until(() => find('#rsi-suggestions button') && (!deliveryReceipt || downloadLink()),
        deliveryReceipt ? 'Missing suggestion or delivered artifact in reopened chat' : 'No development suggestion in chat',
        deadline - Date.now())
      return {
        state, close: () => w.close(),
        async fill() {
          await until(() => !find('#rsi-suggestions').hidden, 'Investigation unavailable')
          find('#rsi-suggestions summary').click()
          if (withSource) {
            find(preview).click()
            await until(() => find(fill), 'No source preview')
            assert.equal(find('#input').value, '')
          }
          find(fill).click()
          return find('#input').value
        },
        submit: () => find('#send-message').click(),
        enter(text) {
          const input = find('#input')
          input.value = text
          input.dispatchEvent(new w.Event('input', { bubbles: true }))
          return input.value
        },
        async openWork(ref) {
          find('#rsi-suggestions summary').click()
          const button = find('[data-rsi-work="' + mode + '"]')
          assert.ok(button?.textContent.includes(ref), 'Missing accepted research work')
          button.click()
          await until(() => find('[data-rsi-work-detail="' + ref + '"]'), 'No detail for selected work')
          assert.equal(find('#input').value, '')
        },
        notices: () => [...find('#thread').querySelectorAll('.research-dispatch')].map(node => node.textContent),
        async download(path) {
          const drawers = w.document.querySelectorAll('#thread .task-artifacts-drawer')
          assert.equal(drawers.length, 1)
          const [drawer] = drawers
          assert.equal(drawer.dataset.turnId, deliveryTurn(state, submitted, deliveryReceipt).id)
          drawer.querySelector('summary').click()
          assert.ok(drawer.open)
          assert.equal(drawer.querySelectorAll('.task-artifact a[href$="?download=1"]').length, 1)
          const link = downloadLink()
          assert.ok(link, 'Missing delivered artifact in reopened chat')
          assert.equal(link.getAttribute('href'), path)
          return Buffer.from(await (await local(link.href)).arrayBuffer())
        },
      }
    }
    const send = async (count, repeatText) => {
      const chat = await page()
      const text = repeatText ? await chat.enter(repeatText) : await chat.fill()
      assert.equal(text, request.text)
      assert.match(text, /^\[RSI-RESEARCH\/[a-f0-9]{64}\]/)
      assert.equal(byUser(daily.store.turns()).length, count - 1)
      await chat.submit()
      await until(() => {
        const turn = byUser(daily.store.turns())[count - 1]
        if (turn && !['streaming', 'complete'].includes(turn.status)) assert.fail(JSON.stringify({
          count, status: turn.status, error: turn.error, errors: f.errors.map(e => e.message),
        }))
        return turn?.status === 'complete'
      }, 'Chat did not complete: ' + count)
      const turn = byUser((await api('/api/state')).turns)[count - 1]
      assert.equal(turn.user, text)
      assert.ok(daily.agent.session.snapshotEvents().some(event =>
        event.type === 'user/message' && event.data.source.kind === 'user' && event.data.source.rpcId === turn.requestId))
      await until(async () => {
        const notices = await chat.notices()
        return notices.length === count && notices.at(-1).includes(turn.gatewayReceipts?.[0]?.workRef ?? '未确认')
      }, 'Missing live dispatch notice')
      await chat.close()
      return turn
    }
    if (withSource) {
      const turn = await send(1)
      assert.deepEqual(results.map(r => r.status), ['queued'])
      const [receipt] = turn.gatewayReceipts
      assert.equal(receipt.workRef, results[0].workRef)
      assert.equal(receipt.commandId, results[0].commandId)
      let reopened
      await checkDelivery(t, { f, manager, delivery, sources, errors, request, queued: { receipt },
        root, id: record.id, trusted, regression, originalTests, autoRepair,
        async download(artifact) {
          const { instanceId, ticketId, assignmentId, version, downloadUrl } = artifact
          reopened = await page({ deliveryReceipt: receipt, submitted: turn })
          const owner = deliveryTurn(reopened.state, turn, receipt)
          assert.equal(owner.artifacts.length, 1)
          assert.deepEqual(owner.artifacts[0], artifact)
          const bytes = await reopened.download(downloadUrl)
          assert.equal(bytes.length, version.size)
          assert.equal(sha(bytes), version.sha256)
          return { id: record.id, workRef: receipt.workRef, artifact: { instanceId, ticketId, assignmentId, version },
            sourceDigest: snapshot.digest, sha256: sha(bytes), content: bytes.toString('utf8') }
        },
      })
      const [saved] = byUser(reopened.state.turns)
      assert.equal(saved.user, request.text)
      assert.deepEqual(saved.gatewayReceipts, [receipt])
      const owner = deliveryTurn(reopened.state, turn, receipt)
      assert.equal(owner.artifacts.length, 1)
      assert.equal(owner.artifacts[0].version.sha256, delivery.reviewVerification.candidateDigest)
      if (mode === 'draft') {
        const { readReleaseWork } = await import('./rsi-release-work.mjs')
        const selection = { origin, cookie: 'session=local', root, conversationId: reopened.state.binding.conversationId, workRef: receipt.workRef,
          id: record.id, candidateDigest: owner.artifacts[0].version.sha256 }
        await assert.rejects(readReleaseWork({ ...selection, candidateDigest: 'a'.repeat(64) }))
        const input = await readReleaseWork(selection)
        assert.deepEqual(input.snapshot, snapshot)
        assert.equal(sha(input.candidate), selection.candidateDigest)
        async function releaseCommand(args, cookie) {
          const { stdout } = await promisify(execFile)(process.execPath, ['scripts/rsi-release-work.mjs', ...args], {
            env: { ...process.env, JARVIS_RSI_COOKIE: cookie }, windowsHide: true, timeout: 55000,
          })
          return JSON.parse(stdout)
        }
        const release = await releaseCommand(['stage', origin, root, selection.conversationId,
          selection.workRef, record.id, selection.candidateDigest], selection.cookie)
        const read = (dir, name) => JSON.parse(readFileSync(join(dir, name)))
        const approved = [release.stagedRelease, release.approvalDigest]
        assert.equal(release.workRef, selection.workRef)
        assert.equal(release.candidateDigest, selection.candidateDigest)
        assert.equal(release.sourceDigest, snapshot.digest)
        assert.equal(release.approvalDigest, sha(readFileSync(join(release.stagedRelease, 'result.json'))))
        const activation = await releaseCommand(['activate', ...approved])
        assert.equal(activation.status, 'candidate-verified')
        assert.equal(activation.approvalDigest, release.approvalDigest)
        assert.equal(activation.workRef, selection.workRef)
        const rollback = await releaseCommand(['rollback', ...approved])
        assert.equal(rollback.status, 'rolled-back')
        assert.equal(rollback.installationId, activation.installationId)
        assert.equal(rollback.instance, activation.instance)
        assert.equal(rollback.workRef, selection.workRef)
        assert.equal(rollback.transaction, read(release.stagedRelease, 'result.json').transaction.id)
        const phases = ['before', 'candidate', 'restart', 'rollback'].map(phase => read(activation.instance, phase + '.json'))
        assert.deepEqual(phases.map(p => p.observation.response.body.comparable), [false, true, true, false])
        const hashes = phases.map(p => p.observation.modules.map(module => module.sha256))
        assert.deepEqual(hashes, [[sha(regression)], [selection.candidateDigest], [selection.candidateDigest], [sha(regression)]])
        for (const [i, phase] of phases.entries()) {
          assert.equal(phase.installationId, activation.installationId)
          assert.equal(phase.sessionId, phases[0].sessionId)
          assert.equal(phase.turns.length, i + 1)
          assert.deepEqual(phase.turns, phases[3].turns.slice(0, i + 1))
          assert.deepEqual(phase.observation.request, phases[0].observation.request)
          assert.equal(phase.stopped, true)
        }
        assert.deepEqual(read(release.stagedRelease, 'activation.json'), activation)
        assert.equal(read(activation.instance, 'rollback-operation.json').status, 'rolled-back')
        t.diagnostic(JSON.stringify({ ...release, instance: activation.instance, phases: phases.map(p => p.phase) }))
      }
      assert.deepEqual(browserErrors, [])
      t.diagnostic(JSON.stringify({ controlled: true, browser: browser?.version() ?? 'JSDOM', mode,
        observation: record.id, user: saved.id, displayedOn: owner.id, workRef: receipt.workRef, candidate: owner.artifacts[0].version.sha256 }))
      return
    }
    const claim = await send(1)
    assert.equal(claim.gatewayReceipts?.length ?? 0, 0)
    action = 'alter'
    const denied = await send(2)
    assert.equal(denied.gatewayReceipts?.length ?? 0, 0)
    assert.equal(results[0]?.status, 'denied')
    for (const id of ids) assert.equal((await manager.state(id)).tickets.length, 0)
    action = 'submit'
    const first = await send(3)
    await until(() => sources.length > 0, 'No development read')
    // Reopen the actual daily store and organization ledger before reading the prior work.
    await daily.close()
    daily = new JarvisRuntime(f.ctx, dailyConfig)
    daily.gateway.connectOrganization(manager, join(f.directory, 'daily-gateway.sqlite'))
    await daily.ready()
    serve = handler()
    const resumed = await api('/api/rsi/suggestions')
    assert.deepEqual(resumed.suggestions[0].works, { investigate: first.gatewayReceipts[0].workRef })
    const previous = await page()
    await previous.openWork(first.gatewayReceipts[0].workRef)
    await previous.close()
    assert.equal(byUser(daily.store.turns()).length, 3)
    // People can still paste the original request. The server must retain one work item.
    const again = await send(4, first.user)
    assert.deepEqual(results.map(r => r.status), ['denied', 'queued', 'resumed'])
    const [receipt] = first.gatewayReceipts
    assert.equal(receipt.workRef, results[1].workRef)
    assert.notEqual(again.id, first.id)
    const [parent, child] = await Promise.all(ids.map(id => manager.state(id)))
    assert.equal(parent.tickets.length, 1)
    assert.equal(child.tickets.length, 1)
    assert.equal(parent.tickets[0].origin.triggerId, 'jarvis:' + receipt.commandId)
    assert.deepEqual(sources, [{ session: 'worker-' + child.tickets[0].id, text: first.user }])
    assert.deepEqual(f.errors, [])
    assert.deepEqual(again.gatewayReceipts, [{ ...receipt, status: 'resumed' }])
    const reopened = await page()
    assert.deepEqual(byUser(reopened.state.turns).at(-1).gatewayReceipts, again.gatewayReceipts)
    const notices = await reopened.notices()
    assert.deepEqual(browserErrors, [])
    assert.equal(notices.length, 4)
    assert.match(notices[0], /未确认/)
    assert.match(notices[1], /未确认/)
    assert.ok(!notices[0].includes('JW-FAKE'))
    assert.ok(notices[2].includes(receipt.workRef) && notices[3].includes(receipt.workRef))
    assert.match(notices[3], /已有工单/)
    t.diagnostic(JSON.stringify({ controlled: true, browser: browser?.version() ?? 'JSDOM', workRef: receipt.workRef, commandId: receipt.commandId,
      observation: record.id, userTurns: [claim.id, denied.id, first.id, again.id], results: results.map(r => r.status),
      parent: parent.tickets[0].id, child: child.tickets[0].id, notices, reads: sources.length }))
  })

function runDevelopment(root) {
  writeFileSync(join(root, 'observe.mjs'), `
    import { run } from 'node:test'
    import { watchDevelopment } from './scripts/rsi-observation.mjs'
    const files = ['scripts/rsi-metrics.test.mjs']
    const stream = run({ files })
    const finish = watchDevelopment(stream, files)
    for await (const event of stream) {}
    await finish()
  `)
  const result = spawnSync(process.execPath, ['observe.mjs'], {
    cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
  assert.equal(result.status, 0, result.stderr)
}

for (const source of ['scenario', 'development']) test(source + ': authorized metrics failure reaches native development once with the original request', { timeout: 32000 }, async t => {
  assert.ok(available, 'Set JARVIS_DSH_PACKAGE to the installed DSH package')
  const observation = observe(t)
  const { intakeObservation, developmentSuggestions } = await import('../jarvis/dsh/rsi-intake.mjs')
  if (source === 'development') {
    const { root } = observation
    assert.deepEqual(await developmentSuggestions(root), [])
    runDevelopment(root)
    const suggestions = await developmentSuggestions(root)
    assert.equal(suggestions.length, 1)
    assert.notEqual(suggestions[0].id, observation.id)
    observation.id = suggestions[0].id
    assert.equal((await intakeObservation(observation)).request.text, suggestions[0].text)
  }
  const preview = await intakeObservation(observation)
  assert.equal(preview.status, 'awaiting-authorization')
  const { request } = preview
  assert.ok(request.text.includes(observation.id))
  assert.ok(request.text.includes('scripts/rsi-metrics.test.mjs'))
  const { gateway, agent, turn, manager, store, f, sources } = await organization(t, observation.root)
  const intake = () => intakeObservation({ ...observation, gateway, agent })
  turn('disabled', request.text, false)
  const denied = await intake()
  assert.equal(denied.status, 'denied')
  turn('wrong', request.text + ' and publish')
  await assert.rejects(intake(), /authorization/)
  const malformed = await gateway.submit(agent, {
    operation: 'new', request: { quote: request.text, summary: request.summary },
  })
  assert.equal(malformed.status, 'denied')
  for (const id of ['disabled', 'wrong']) assert.equal(store.turn(id).gatewayReceipts?.length ?? 0, 0)
  for (const id of ['root', 'development']) assert.equal((await manager.state(id)).tickets.length, 0)

  turn('approved', request.text)
  const queued = await intake()
  assert.equal(queued.status, 'queued')
  const { commandId, workRef } = queued.receipt
  assert.ok(commandId && workRef)
  assert.equal(store.turn('approved').gatewayReceipts[0].workRef, workRef)
  const replay = await intake()
  assert.deepEqual(replay.receipt, { ...queued.receipt, status: 'replayed' })
  assert.equal(store.turn('approved').gatewayReceipts.length, 1)
  await until(() => sources.length || f.errors.length, 'Development did not read the original request')
  await Promise.all([...f.ctx.agents.list()].map(agent => agent.whenIdle()))
  assert.deepEqual(f.errors, [])
  turn('repeat', request.text)
  const repeat = await intake()
  assert.equal(repeat.status, 'resumed')
  assert.deepEqual(repeat.receipt, { ...queued.receipt, status: 'resumed' })
  const [parent, child] = await Promise.all(['root', 'development'].map(id => manager.state(id)))
  assert.equal(parent.tickets.length, 1)
  assert.equal(child.tickets.length, 1)
  assert.equal(parent.tickets[0].origin.triggerId, 'jarvis:' + commandId)
  assert.deepEqual(sources, [{ session: 'worker-' + child.tickets[0].id, text: request.text }])
  t.diagnostic(JSON.stringify({ disabled: denied.status, malformed: malformed.status, generation: gateway.origin(agent).generation,
    queued: queued.receipt, replay: replay.receipt, repeat: repeat.receipt,
    root: parent.tickets[0].id, development: child.tickets[0].id, sources }))
})

const implementation = 'scripts/rsi-metrics.mjs'
const suite = 'scripts/rsi-metrics.test.mjs'
const sha = content => createHash('sha256').update(content).digest('hex')

// Installed DSH displays numbered lines without their original line terminators.
function readLines(output) {
  const lines = [...output.matchAll(/^(\d+): (.*)$/gm)]
  assert.ok(lines.length && output.includes('(End of file - total ' + lines.length + ' lines)'), 'Incomplete native read')
  return lines.map(([, number, line], i) => {
    assert.equal(Number(number), i + 1)
    return line + '\n'
  }).join('')
}

function applyProposal(candidate, feedback) {
  const prefix = 'RSI-REPAIR/metrics-v1 '
  const line = feedback.trimEnd().split('\n').at(-1)
  assert.ok(line.startsWith(prefix), 'Missing product repair proposal in ' + feedback)
  const proposal = JSON.parse(line.slice(prefix.length))
  const { baseDigest, from, to, candidateDigest } = proposal
  assert.equal(baseDigest, sha(candidate), 'Repair base digest mismatch')
  assert.ok(typeof from === 'string' && from.length > 0)
  assert.equal(typeof to, 'string')
  const offset = candidate.indexOf(from)
  assert.ok(offset >= 0 && offset === candidate.lastIndexOf(from), 'Repair must match exactly once')
  const content = candidate.replace(from, () => to)
  assert.notEqual(sha(content), baseDigest)
  assert.equal(sha(content), candidateDigest, 'Repair candidate digest mismatch')
  return { content, proposal }
}

test('controlled worker refuses stale, inconsistent or ambiguous proposals before issuing a write', () => {
  const feedback = proposal => 'Rejected\nRSI-REPAIR/metrics-v1 ' + JSON.stringify(proposal)
  const proposal = { baseDigest: sha('a'), from: 'a', to: '$&', candidateDigest: sha('$&') }
  assert.throws(() => applyProposal('ab', feedback(proposal)), /base digest mismatch/)
  assert.throws(() => applyProposal('a', feedback({ ...proposal, candidateDigest: sha('b') })), /candidate digest mismatch/)
  assert.throws(() => applyProposal('aa', feedback({ ...proposal, baseDigest: sha('aa') })), /match exactly once/)
  assert.equal(applyProposal('a', feedback(proposal)).content, '$&')
})

// Controlled model responses exercise transport, not autonomous diagnosis or acceptance.
function controlledDelivery(request, manager) {
  const path = 'rsi-metrics.mjs'
  const automatic = request.text.includes('[RSI-AUTO-REPAIR/metrics-v1]')
  const drafting = request.text.includes('[RSI-DRAFT/metrics-v1]')
  let candidate, verified
  return {
    request, drafting,
    async *repair(last, step) {
      const feedback = textOf(last)
      if (automatic || drafting) {
        this.failedReport = feedback
        return yield* reply('初稿已拒收，停止。')
      }
      assert.equal(step, 7, feedback)
      assert.match(feedback, /Original tests failed: .*not ok 5 - comparison counts failed attempts against each task budget and time limit/)
      assert.match(feedback, /Original tests failed: 6\/10 .*not ok 10 - no-change controls cannot inflate autonomous repair rate/)
      assert.match(feedback, /Repair and report again on this assignment\. Attempts remaining: 2/)
      const [parent, child, detail] = await Promise.all([manager.state('root'), manager.state('development'), this.query()])
      for (const state of [parent, child]) {
        assert.equal(state.tickets.length, 1)
        assert.equal(state.tickets[0].ended, undefined)
      }
      assert.notEqual(detail.status, 'completed')
      assert.deepEqual(detail.artifacts, [])
      const ticket = child.tickets[0]
      assert.equal(child.delegations.incoming.length, 1)
      assert.equal(child.delegations.incoming[0].status, 'running')
      assert.equal(child.delegations.incoming[0].researchVerification, undefined)
      assert.equal(ticket.assignments.length, 1)
      assert.notEqual(ticket.assignments[0].report?.state, 'ready')
      const version = { path, sha256: verified, size: Buffer.byteLength(candidate) }
      const artifact = { instanceId: 'development', ticketId: ticket.id, assignmentId: ticket.assignments[0].id,
        version: { ...version, bundle: sha(JSON.stringify([version])) } }
      await assert.rejects(manager.ready('development').peer.call('artifact.read', { artifact, offset: 0, limit: 1 }, 10000),
        /not a registered version/)
      this.rejected = { feedback, sha256: verified, at: new Date().toISOString(), workRef: detail.workRef,
        status: detail.status, artifacts: detail.artifacts, parentId: parent.tickets[0].id,
        ticketId: ticket.id, assignmentId: ticket.assignments[0].id, unregistered: artifact.version }
      const { content, proposal } = applyProposal(candidate, feedback)
      assert.equal(proposal.baseDigest, verified)
      candidate = content
      assert.notEqual(sha(candidate), verified)
      this.proposal = proposal
      return yield* reply('write', { file_path: path, content: candidate })
    },
    async *worker(card, step, output) {
      if (automatic && this.initial) return yield* reply('初稿已提交。')
      if (step === 1) return yield* reply('orchestrator_read', {
        resource: card.trigger.delegation.assignment.read, offset: 0, limit: 8000,
      })
      if (drafting) {
        if (step === 2) return yield* reply('research_propose_candidate', {})
        if (step === 3) {
          const proposal = JSON.parse(output)
          assert.equal(proposal.status, 'proposed')
          assert.ok(request.text.includes('[RSI-SOURCE/' + proposal.sourceDigest + ']'))
          candidate = proposal.content
          verified = sha(candidate)
          assert.equal(verified, proposal.candidateDigest)
          const [child, detail] = await Promise.all([manager.state('development'), this.query()])
          const [ticket] = child.tickets
          assert.equal(existsSync(join(ticket.execution.directory, path)), false, 'Proposal wrote a file')
          assert.equal(ticket.ended, undefined)
          assert.equal(ticket.assignments[0].report, undefined)
          assert.deepEqual(detail.artifacts, [])
          return yield* reply('write', { file_path: path, content: candidate })
        }
        if (step === 4) return yield* reply('read', { file_path: path })
        if (step !== 5) return yield* reply('候选已提交。')
        assert.equal(readLines(output), candidate)
        return yield* reply('orchestrator_report', {
          state: 'ready', summary: '产品初稿，待独立复验 ' + request.id,
          artifacts: [{ path, title: '指标限额判断候选' }],
        })
      }
      if (step === 2) return yield* reply('read', { file_path: 'rsi-source/' + implementation })
      if (step === 3) {
        const source = readLines(output)
        assert.ok(request.text.includes(implementation + ' SHA-256 ' + sha(source)))
        candidate = source.replace('spent >= units(maximum)', 'spent < units(maximum)')
        assert.notEqual(candidate, source)
        return yield* reply('read', { file_path: 'rsi-source/' + suite })
      }
      if (step === 4) {
        assert.equal(readLines(output), readFileSync(suite, 'utf8').replaceAll('\r\n', '\n'))
        return yield* reply('write', { file_path: path, content: candidate })
      }
      if (step === 5 || step === 8) return yield* reply('read', { file_path: path })
      if (step === 6 || step === 9) {
        assert.equal(readLines(output), candidate)
        verified = sha(candidate)
        if (automatic) {
          const [parent, child, detail] = await Promise.all([manager.state('root'), manager.state('development'), this.query()])
          const [ticket] = child.tickets
          assert.equal(ticket.assignments.length, 1)
          assert.equal(child.delegations.incoming[0].status, 'running')
          assert.equal(child.delegations.incoming[0].researchVerification, undefined)
          assert.deepEqual(detail.artifacts, [])
          assert.equal(sha(readFileSync(join(ticket.execution.directory, path))), verified)
          this.initial = { sha256: verified, size: Buffer.byteLength(candidate), workRef: detail.workRef,
            status: detail.status, artifacts: detail.artifacts, parentId: parent.tickets[0].id,
            ticketId: ticket.id, assignmentId: ticket.assignments[0].id }
        }
        return yield* reply('orchestrator_report', {
          state: 'ready', summary: '受控边界修复候选，待独立复验 ' + request.id,
          artifacts: [{ path, title: '指标限额判断候选' }],
        })
      }
      yield* reply('已提交候选。')
    },
    async *review(card, step) {
      const resources = [card.read, card.original_request, card.original_assignment, card.inputs, card.history]
      if (step < resources.length) return yield* reply('orchestrator_read', { resource: resources[step], offset: 0, limit: 8000 })
      assert.ok(verified)
      if (step > resources.length) return yield* reply('已提交复核。')
      const ticket = (await manager.state('root')).tickets.find(t => t.id === card.ticket_id)
      const assignment = ticket.assignments.find(a => a.id === card.assignment_id)
      const review = assignment.resultReviews.find(r => r.id === card.review_id)
      assert.equal(review.evidenceRef, card.evidence_ref)
      assert.ok(review.summary.includes(request.id))
      const evidence = JSON.parse(review.summary.trimEnd().split('\n').at(-1))
      assert.equal(evidence.evidence_ref, review.evidenceRef)
      assert.equal(evidence.artifacts.length, 1)
      if (automatic) {
        assert.equal(evidence.researchVerification.autoRepair.baseDigest, verified)
        assert.equal(evidence.artifacts[0].version.sha256, evidence.researchVerification.autoRepair.candidateDigest)
      } else assert.equal(evidence.artifacts[0].version.sha256, verified)
      this.reviewVerification = evidence.researchVerification
      return yield* reply('orchestrator_result_review', {
        ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
        decision: { kind: 'accept', summary: '受控复核，仅确认候选交付 ' + request.id },
      })
    },
  }
}

test('controlled native development rejects a failing candidate and verifies the repair before completion',
  { timeout: 36000 }, t => verifyDelivery(t, false))
test('native automatic repair completes one failing ready report without worker revision or resubmission',
  { timeout: 36000 }, t => verifyDelivery(t, true))
test('native restart rechecks the linked repair and completes the original assignment without resubmission',
  { timeout: 58000 }, t => verifyDelivery(t, true, true))

async function automaticEvidence(f, manager, delivery, interrupt) {
  const initial = delivery.initial
  const { rejectedAt, reason, ...proposal } = delivery.reviewVerification.autoRepair
  assert.match(reason, /^Original tests failed: 6\/10 /)
  assert.deepEqual([...reason.matchAll(/not ok (\d+) - /g)].map(m => m[1]), ['4', '5', '6', '7', '8', '10'])
  const session = 'worker-' + initial.ticketId
  const { events } = await f.ctx.sessionController.inspect(session)
  const calls = events.filter(e => e.type === 'tool/call' && ['write', 'orchestrator_report'].includes(e.data.name))
  assert.deepEqual(calls.map(e => e.data.name), ['write', 'orchestrator_report'])
  const draft = JSON.parse(calls[0].data.arguments)
  assert.equal(draft.file_path, 'rsi-metrics.mjs')
  assert.equal(sha(draft.content), initial.sha256)
  assert.equal(JSON.parse(calls[1].data.arguments).state, 'ready')
  const parts = draft.content.split(proposal.from)
  assert.equal(parts.length, 2)
  assert.equal(createHash('sha256').update(parts[0]).update(proposal.to).update(parts[1]).digest('hex'), proposal.candidateDigest)
  const version = { path: draft.file_path, sha256: initial.sha256, size: initial.size }
  const unregistered = { ...version, bundle: sha(JSON.stringify([version])) }
  const artifact = { instanceId: 'development', ticketId: initial.ticketId, assignmentId: initial.assignmentId, version: unregistered }
  await assert.rejects(manager.ready('development').peer.call('artifact.read', { artifact, offset: 0, limit: 1 }, 10000),
    /not a registered version/)
  const nativeCalls = calls.map(({ data: { name, callId, turn, step } }) => {
    const results = events.filter(e => e.type === 'tool/result' && e.data.message.toolCallId === callId)
    assert.equal(results.length, 1)
    const { message } = results[0].data
    if (interrupt && name === 'orchestrator_report') {
      assert.equal(message.isError, true)
      assert.match(textOf(message), /^Error: Instance process (disconnected|exited|is not connected)$/)
      return { session, name, callId, turn, step, interrupted: true, error: textOf(message) }
    }
    assert.notEqual(message.isError, true, textOf(message))
    if (name === 'write') return { session, name, callId, turn, step, sha256: sha(draft.content) }
    const result = JSON.parse(textOf(message))
    assert.equal(result.reported, true)
    assert.deepEqual(result.researchVerification, delivery.reviewVerification)
    return { session, name, callId, turn, step, state: 'ready', result }
  })
  return { rejected: { ...initial, at: rejectedAt, feedback: reason, unregistered }, proposal, nativeCalls }
}

async function draftEvidence(f, artifact, verification) {
  const session = 'worker-' + artifact.ticketId
  const { events } = await f.ctx.sessionController.inspect(session)
  const calls = events.filter(e => e.type === 'tool/call')
  assert.deepEqual(calls.map(call => call.data.name),
    ['orchestrator_read', 'orchestrator_read', 'research_propose_candidate', 'write', 'read', 'orchestrator_report'])
  const nativeCalls = calls.map(({ data }) => {
    const results = events.filter(e => e.type === 'tool/result' && e.data.message.toolCallId === data.callId)
    assert.equal(results.length, 1)
    const { message } = results[0].data
    assert.notEqual(message.isError, true, textOf(message))
    return { session, name: data.name, callId: data.callId, turn: data.turn, step: data.step,
      args: JSON.parse(data.arguments), result: textOf(message) }
  })
  const [, , propose, write, read, report] = nativeCalls
  assert.deepEqual(propose.args, {})
  const { content, ...proposal } = JSON.parse(propose.result)
  assert.equal(proposal.status, 'proposed')
  assert.equal(proposal.sourceDigest, verification.sourceDigest)
  assert.equal(proposal.candidateDigest, sha(content))
  assert.equal(proposal.candidateDigest, artifact.version.sha256)
  assert.deepEqual(write.args, { file_path: artifact.version.path, content })
  assert.deepEqual(read.args, { file_path: artifact.version.path })
  assert.equal(readLines(read.result), content)
  assert.equal(report.args.state, 'ready')
  assert.deepEqual(report.args.artifacts.map(a => a.path), [artifact.version.path])
  const reported = JSON.parse(report.result)
  assert.equal(reported.reported, true)
  assert.deepEqual(reported.researchVerification, verification)
  return { proposal, nativeCalls }
}

async function verifyDelivery(t, autoRepair, interrupt = false) {
  assert.ok(available, 'Set JARVIS_DSH_PACKAGE to the installed DSH package')
  const { intakeObservation, readResearchCandidate } = await import('../jarvis/dsh/rsi-intake.mjs')
  // Use the same LF representation as DSH read. Preserve the original test bytes.
  const trusted = readFileSync(implementation, 'utf8').replaceAll('\r\n', '\n')
  const originalTests = readFileSync(suite, 'utf8')
  const regression = trusted.replace('spent > units(maximum)', 'spent >= units(maximum)')
  assert.notEqual(regression, trusted)
  const observation = { ...observe(t, regression), withSource: true, autoRepair }
  const { root, id } = observation
  const preview = await intakeObservation(observation)
  assert.equal(preview.status, 'awaiting-authorization')
  const { request } = preview
  assert.ok(request.text.includes('[RSI-VERIFY/metrics-v1]'))
  assert.equal(request.text.includes('[RSI-AUTO-REPAIR/metrics-v1]'), autoRepair)
  assert.ok(request.text.includes(implementation + ' SHA-256 ' + sha(regression)))
  assert.ok(request.text.includes(suite + ' SHA-256 ' + sha(originalTests)))
  const { gateway, agent, turn, manager, f, sources, delivery } = await organization(t, root, request, interrupt)
  const errors = []
  f.beforeClose(f.ctx.on('agent/error', ({ agent, error }) => errors.push({ session: agent.id, message: error.message })))
  turn('approve-snapshot', request.text)
  const queued = await intakeObservation({ ...observation, gateway, agent })
  assert.equal(queued.status, 'queued')
  const { workRef } = queued.receipt
  delivery.query = () => gateway.query({ operation: 'get', workRef })
  if (interrupt) {
    const marker = join(f.directory, 'linked.json')
    const owner = manager.ready('development')
    const pid = owner.child.pid
    await until(() => existsSync(marker), 'Repair never reached the link')
    await owner.exited
    const linked = JSON.parse(readFileSync(marker, 'utf8'))
    assert.equal(linked.pid, pid)
    assert.equal(lstatSync(linked.to).nlink, 2)
    const lock = owner.config.stateDir + '.lock'
    const elapsed = Date.now() - lstatSync(lock).mtimeMs
    assert.deepEqual(errors, [{ session: 'worker-' + delivery.initial.ticketId, message: 'Instance process is not connected' }])
    assert.equal(delivery.failedReport, undefined)
    await delay(Math.max(0, 30500 - elapsed))
    await manager.start('development')
    assert.notEqual(manager.ready('development').child.pid, pid)
    t.diagnostic(JSON.stringify({ pid, replacement: manager.ready('development').child.pid, elapsed, errors }))
    assert.equal(lstatSync(linked.to).nlink, 1)
    const state = await manager.state('development')
    const assignments = state.tickets[0].assignments
    assert.equal(assignments.length, 1, JSON.stringify(assignments.map(a => [a.id, a.state, a.report?.state])))
    assert.equal(assignments[0].id, delivery.initial.assignmentId)
    assert.equal(assignments[0].report?.state, 'ready', JSON.stringify(assignments[0].report))
  }
  await checkDelivery(t, { f, manager, delivery, sources, errors, request, queued, root, id,
    trusted, regression, originalTests, autoRepair, interrupt,
    download: () => readResearchCandidate({ gateway, agent, id, root, workRef }) })
}

async function checkDelivery(t, { f, manager, delivery, sources, errors, request, queued, root, id,
  trusted, regression, originalTests, autoRepair, interrupt = false, download }) {
  const { workRef } = queued.receipt
  let detail
  await until(async () => {
    detail = await delivery.query()
    assert.equal(delivery.failedReport, undefined, delivery.failedReport)
    assert.equal(detail.workRef, workRef)
    for (const error of errors.slice(interrupt ? 1 : 0)) assert.equal(error.message, 'Ticket ended; new work needs a new authorized ticket')
    return detail.status === 'completed'
  }, 'Snapshot work did not complete', delivery.drafting ? 30000 : undefined)
  await Promise.all([...f.ctx.agents.list()].map(agent => agent.whenIdle()))
  t.diagnostic(JSON.stringify({ controlled: true, id, detail, errors }))
  assert.equal(detail.originalRequest, request.text)
  assert.equal(detail.artifacts.length, 1)
  const [artifact] = detail.artifacts
  const evidence = delivery.drafting ? await draftEvidence(f, artifact, delivery.reviewVerification)
    : autoRepair ? await automaticEvidence(f, manager, delivery, interrupt) : delivery
  const { rejected, proposal, nativeCalls } = evidence
  if (!delivery.drafting) {
    assert.ok(rejected, 'Work completed without rejecting the failing candidate ' + artifact.version.sha256)
    assert.equal(rejected.workRef, workRef)
    assert.equal(rejected.sha256, sha(regression.replace('spent >= units(maximum)', 'spent < units(maximum)')))
    assert.notEqual(artifact.version.sha256, rejected.sha256)
    assert.equal(proposal.baseDigest, rejected.sha256)
    assert.equal(proposal.candidateDigest, artifact.version.sha256)
    assert.equal(artifact.ticketId, rejected.ticketId)
    assert.equal(artifact.assignmentId, rejected.assignmentId)
  }
  const parent = await manager.state('root')
  const child = await manager.state('development')
  assert.equal(parent.tickets.length, 1)
  if (rejected) assert.equal(parent.tickets[0].id, rejected.parentId)
  assert.equal(parent.tickets[0].origin.triggerId, 'jarvis:' + queued.receipt.commandId)
  assert.equal(parent.tickets[0].ended?.outcome, 'completed')
  assert.equal(child.tickets.length, 1)
  assert.equal(child.tickets[0].ended?.outcome, 'completed')
  const input = join(child.tickets[0].execution.directory, 'rsi-source')
  assert.equal(readFileSync(join(input, implementation), 'utf8'), regression)
  assert.equal(readFileSync(join(input, suite), 'utf8'), originalTests)
  assert.equal(artifact.instanceId, 'development')
  assert.equal(artifact.ticketId, child.tickets[0].id)
  assert.equal(artifact.version.path, 'rsi-metrics.mjs')
  assert.deepEqual(sources, [{ session: 'worker-' + artifact.ticketId, text: request.text }])
  // The native loop can request another turn after report. Only that ended worker may be refused.
  const settled = errors.length
  for (const error of errors.slice(interrupt ? 1 : 0)) {
    assert.equal(error.session, 'worker-' + artifact.ticketId)
    assert.equal(error.message, 'Ticket ended; new work needs a new authorized ticket')
  }
  const candidate = await download(artifact)
  assert.equal(candidate.sha256, artifact.version.sha256)
  if (delivery.drafting) {
    const comparison = /units\(maximum\) (?:<=?|>=?|===|!==) spent/g
    assert.equal([...candidate.content.matchAll(comparison)].length, 1)
    assert.equal(candidate.content.replace(comparison, '<comparison>'), regression.replace(comparison, '<comparison>'))
    assert.notEqual(candidate.sha256, sha(regression))
    assert.notEqual(candidate.sha256, sha(trusted))
  } else {
    assert.equal(candidate.content, trusted)
    assert.equal(candidate.sha256, sha(trusted))
  }
  assert.equal(readFileSync(join(child.tickets[0].execution.directory, artifact.version.path), 'utf8'), candidate.content)
  assert.equal(child.tickets[0].assignments.length, 1)
  const [assignment] = child.tickets[0].assignments
  assert.equal(assignment.id, artifact.assignmentId)
  assert.equal(assignment.report.state, 'ready')
  const line = assignment.report.summary.trimEnd().split('\n').at(-1)
  assert.match(line, /^RSI-VERIFY\/metrics-v1 /)
  const verification = JSON.parse(line.slice('RSI-VERIFY/metrics-v1 '.length))
  assert.equal(child.delegations.incoming.length, 1)
  assert.equal(child.delegations.incoming[0].status, 'completed')
  assert.deepEqual(child.delegations.incoming[0].researchVerification, verification)
  assert.deepEqual(delivery.reviewVerification, verification)
  if (autoRepair) assert.deepEqual(verification.autoRepair, { ...proposal, rejectedAt: rejected.at, reason: rejected.feedback })
  else assert.equal(verification.autoRepair, undefined)
  assert.equal(verification.status, 'passed')
  assert.equal(verification.ticketId, artifact.ticketId)
  assert.equal(verification.assignmentId, artifact.assignmentId)
  assert.equal(verification.sourceDigest, candidate.sourceDigest)
  assert.equal(verification.candidateDigest, candidate.sha256)
  assert.equal(verification.testDigest, sha(originalTests))
  assert.equal(verification.tests, 10)
  const times = { ...(rejected && { rejected: rejected.at }), started: verification.started, finished: verification.finished,
    ready: assignment.report.at, childEnded: child.tickets[0].ended.at, parentEnded: parent.tickets[0].ended.at }
  const sequence = Object.values(times).map(value => Date.parse(value))
  assert.ok(sequence.every((time, i) => Number.isFinite(time) && (!i || time >= sequence[i - 1])), JSON.stringify(times))
  assert.ok(Date.parse(verification.finished) > Date.parse(verification.started))
  t.diagnostic(JSON.stringify({ rejected, verification, times }))

  mkdirSync('.artifacts', { recursive: true })
  const clean = mkdtempSync(join('.artifacts', delivery.drafting ? 'rsi-draft-candidate-'
    : autoRepair ? 'rsi-auto-candidate-' : 'rsi-candidate-'))
  t.diagnostic(clean)
  writeFileSync(join(clean, 'delivery.json'), JSON.stringify({ controlled: true, id, request, receipt: queued.receipt,
    detail, errors, sources, rejected, proposal, nativeCalls, verification, reviewVerification: delivery.reviewVerification, times, candidate }, null, 2))
  mkdirSync(join(clean, 'scripts'))
  writeFileSync(join(clean, implementation), candidate.content)
  writeFileSync(join(clean, suite), originalTests)
  const record = '.artifacts/rsi-observations/' + id + '.json'
  mkdirSync(join(clean, '.artifacts/rsi-observations'), { recursive: true })
  mkdirSync(join(clean, 'jarvis/dsh'), { recursive: true })
  const cli = 'scripts/rsi-observation.mjs'
  for (const path of [record, cli, 'jarvis/dsh/rsi-evidence.mjs']) copyFileSync(join(root, path), join(clean, path))
  const result = spawnSync(process.execPath, [cli, '--recheck', id], {
    cwd: clean, encoding: 'utf8', timeout: 10000, windowsHide: true, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const after = JSON.parse(result.stdout)
  assert.equal(after.previous, id)
  assert.equal(after.testHash, sha(originalTests))
  assert.equal(after.status, 'clean')
  assert.equal(after.attempts.length, 1)
  assert.ok(Date.parse(after.attempts[0].started) >= Date.parse(times.parentEnded))
  assert.equal(after.attempts[0].counts.passed, after.inventory.length)
  if (delivery.drafting) assert.deepEqual([after.attempts[0].counts.tests, after.attempts[0].counts.failed], [10, 0])
  t.diagnostic(JSON.stringify({ candidate: candidate.sha256, tests: after.testHash, after: after.attempts[0].counts }))
  assert.equal(readFileSync(join(root, implementation), 'utf8'), regression)
  assert.equal(readFileSync(join(root, suite), 'utf8'), originalTests)
  assert.deepEqual(readdirSync(join(root, 'scripts')).sort(), ['rsi-metrics.mjs', 'rsi-metrics.test.mjs', 'rsi-observation.mjs'])
  assert.equal(f.errors.length, settled)
}
