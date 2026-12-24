import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { tracingChannel } from 'node:diagnostics_channel'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { metricsProbeRequest } from './rsi-instance.mjs'

const [root, phase, launchId] = process.argv.slice(2)
const phases = ['before', 'candidate', 'restart', 'rollback']
const name = 'rsi-isolated'
const model = 'rsi-local'
const host = '127.0.0.1'
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const save = (file, value) => writeFileSync(file, JSON.stringify(value), { flag: 'wx', flush: true })

// The CLI prints a login URL. Never forward its output, error bodies or assertion values.
let stage = 'isolation'
let output = ''
function fail(error) {
  const line = error?.stack?.match(/rsi-instance\.host\.mjs:(\d+)/)?.[1]
  writeFileSync(2, `Isolated DSH failed at ${stage} (line ${line ?? 'unknown'})\n`)
  process.exit(1)
}
process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)
setTimeout(() => fail(), 21500).unref()
for (const stream of [process.stdout, process.stderr]) {
  stream.write = (chunk, encoding, callback) => {
    output = (output + chunk).slice(-32000)
    const done = typeof encoding === 'function' ? encoding : callback
    done?.()
    return true
  }
}

function directory(path) {
  assert.ok(lstatSync(path).isDirectory())
  assert.equal(realpathSync(path), path)
}

assert.ok(phases.includes(phase))
assert.equal(dirname(root), resolve('.artifacts'))
assert.match(basename(root), /^rsi-instance-[\w-]{6}$/)
directory(root)
assert.equal(realpathSync(join(root, 'node_modules')), realpathSync(resolve('node_modules')))
const receipt = join(root, phase + '.json')
assert.ok(!existsSync(receipt))
const pointer = join(root, 'active.json')
assert.ok(lstatSync(pointer).isFile())
const active = read(pointer)
const installation = read(join(root, 'installation.json'))
if (installation.trial) assert.match(launchId, /^[\da-f-]{36}$/)
const versions = ['before', 'candidate'].map(version => join(root, 'deployments', version))
for (const path of versions) directory(path)
assert.ok(['before', 'candidate'].includes(active))
const deployment = join(root, 'deployments', active)
const entry = join(deployment, 'jarvis/dsh/index.mjs')
assert.equal(realpathSync(entry), entry)
const home = join(root, 'home')
const profile = join(home, 'profiles', name)
const modules = join(profile, 'node_modules')
const cli = process.env.JARVIS_DSH_PACKAGE
  ? realpathSync(resolve(process.env.JARVIS_DSH_PACKAGE))
  : join(process.env.APPDATA, 'npm/node_modules/@deepseek-ai/dsh')
const stateDir = join(root, 'state')
const workspace = join(root, 'workspace')
const config = join(root, 'ports.json')
const link = join(modules, 'dsh-superagent')
const dshModules = join(home, 'profiles/node_modules')
const records = join(stateDir, 'superjarvis')
const rootState = join(records, 'instances/root/state')
const lifecycle = join(rootState, 'lifecycle.jsonl')
const profileFiles = ['plugin.mjs', 'package.json', 'cordis.yml', 'cordis.patch.yml']
const profileHash = () => {
  const paths = [...profileFiles.map(file => join(profile, file)), config]
  return createHash('sha256').update(JSON.stringify(paths.map(path => readFileSync(path, 'utf8')))).digest('hex')
}

// Inspect entries before descending. Only the three expected dependency junctions may cross directories.
function inspectTree(dir) {
  for (const file of readdirSync(dir)) {
    const path = join(dir, file)
    const item = lstatSync(path)
    if ([join(root, 'node_modules'), dshModules, link].includes(path)) {
      assert.ok(item.isSymbolicLink())
    } else if (item.isDirectory()) {
      inspectTree(path)
    } else {
      assert.ok(item.isFile() && item.nlink === 1)
    }
  }
}

function stoppedRecord(pid) {
  const record = read(join(records, 'processes.json'))
  assert.equal(record.hostPid, pid)
  assert.equal(record.instances.length, 1)
  const [instance] = record.instances
  assert.equal(instance.instanceId, 'root')
  assert.equal(instance.phase, 'stopped')
  assert.equal(instance.pid, null)
  assert.equal(read(join(rootState, 'lifecycle-cleanup.json')).pending, false)
  const intent = read(join(records, 'root-runtime-intent.json'))
  assert.equal(intent.desiredRunning, false)
  assert.equal(intent.confirmed, true)
}

function exited(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
}

stage = 'profile'
inspectTree(root)
for (const file of ['.env', 'home/.env', 'home/cordis.patch.yml']) assert.ok(!existsSync(join(root, file)))
const fresh = !existsSync(home)
assert.equal(fresh, phase === 'before')
for (const key of Object.keys(process.env)) {
  if (!/^(SystemRoot|WINDIR|ComSpec|PATHEXT|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key)) delete process.env[key]
}
for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
  const path = join(root, 'env-' + key)
  if (fresh) mkdirSync(path)
  directory(path)
  process.env[key] = path
}
// Only the selected Node distribution and system executables can participate in the isolated trial.
const systemBins = process.platform === 'win32'
  ? [join(process.env.SystemRoot, 'System32'), join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0')]
  : ['/usr/bin', '/bin']
Object.assign(process.env, {
  DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', RSI_KEY: 'controlled-local',
  PATH: [dirname(process.execPath), ...systemBins].join(delimiter),
})
process.chdir(root)

async function freePort() {
  const server = createServer()
  await new Promise((ok, reject) => server.once('error', reject).listen(0, host, ok))
  const port = server.address().port
  await new Promise(ok => server.close(ok))
  return port
}

function patches(provider) {
  const local = {
    api: 'openai-completions', baseURL: 'http://' + host + ':' + provider + '/v1', apiKeyEnv: 'RSI_KEY',
    retryPolicy: { mode: 'normal', maxRetries: 0 }, models: [{ id: model, name: model }],
  }
  const plugins = [
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
  ]
  const initialModel = { endpoint: model, model, temperature: '0.1', maxTokens: '1024', reasoning: 'default', timeout: '10', stream: true }
  return [
    { id: 'llm-pi-ai', config: { providers: { [model]: local } } },
    { id: 'agent-preset-registry', config: { default: name } },
    { id: 'session-title-llm', disabled: true },
    { id: 'dsh-superagent', disabled: true },
    { id: 'dsh-superagent-github', disabled: true },
    { insert: [
      { id: 'rsi-preset', name: '@deepseek-ai/dsh-agent-preset', config: { id: name, name, plugins } },
      { id: 'rsi-jarvis', name: './plugin.mjs', config: { stateDir, workspace, preset: name, initialModel } },
    ] },
  ]
}

const previous = phases.slice(0, phases.indexOf(phase)).reverse().map(p => join(root, p + '.json')).find(existsSync)
assert.equal(!previous, fresh)
const old = previous ? read(previous) : { turns: [] }
if (fresh) {
  mkdirSync(modules, { recursive: true })
  mkdirSync(stateDir)
  mkdirSync(workspace)
  symlinkSync(join(cli, 'node_modules'), dshModules, 'junction')
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-superagent']
  save(join(profile, 'package.json'), { name, private: true, dsh: { profile: { bundles } } })
  save(join(profile, 'cordis.yml'), [])
  save(config, { port: await freePort(), provider: await freePort() })
  save(join(profile, 'cordis.patch.yml'), patches(read(config).provider))
  writeFileSync(join(profile, 'plugin.mjs'), "export * from 'dsh-superagent/jarvis'\n", { flag: 'wx' })
}
for (const path of [home, profile, modules, stateDir, workspace]) directory(path)
assert.equal(realpathSync(dshModules), realpathSync(join(cli, 'node_modules')))
assert.deepEqual(readdirSync(profile).sort(), [...profileFiles, 'node_modules'].sort())
assert.deepEqual(readdirSync(join(home, 'profiles')).sort(), ['node_modules', name])
assert.deepEqual(readdirSync(modules), fresh ? [] : ['dsh-superagent'])
const { port, provider } = read(config)
for (const p of [port, provider]) assert.ok(Number.isInteger(p) && p > 1024 && p <= 65535 && p !== 4318)
assert.notEqual(port, provider)
if (!fresh) {
  assert.equal(profileHash(), old.profileHash)
  assert.equal(port, old.port)
  assert.equal(provider, old.provider)
  assert.equal(old.stopped, true)
  stoppedRecord(old.pid)
  exited(old.pid)
  for (const pid of old.childPids) exited(pid)
  // Both the CLI bundle and the stable plugin resolve through this one profile junction.
  const target = realpathSync(link)
  assert.ok(versions.includes(target))
  assert.equal(target, join(root, 'deployments', old.active))
  if (target !== deployment) unlinkSync(link)
}
if (!existsSync(link)) symlinkSync(deployment, link, 'junction')
assert.equal(realpathSync(link), deployment)
const lifecycleOffset = fresh ? 0 : lstatSync(lifecycle).size
const connect = Socket.prototype.connect
Socket.prototype.connect = function (...args) {
  const params = Array.isArray(args[0]) ? args[0] : args
  const options = typeof params[0] === 'object' ? params[0] : { port: params[0], host: params[1] }
  if (!options.path) {
    assert.equal(options.host, host)
    assert.ok([port, provider].includes(Number(options.port)))
  }
  return connect.apply(this, args)
}

let loaded
registerHooks({ load(url, context, next) {
  const result = next(url, context)
  if (url.endsWith('/jarvis/dsh/index.mjs')) {
    loaded = realpathSync(fileURLToPath(url))
    assert.equal(loaded, entry)
  }
  return result
} })

stage = 'model'
const marker = 'probe-' + phase + '-' + randomUUID()
let received = false
const upstream = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('{"object":"list","data":[]}')
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  // DSH can append a separate instruction after the actual user turn.
  const turns = body.messages.filter(message => message.role === 'user').reverse()
  const text = JSON.stringify(turns).match(/probe-[a-z]+-[0-9a-f-]+/)?.[0]
  if (body.model !== model || text !== marker) return res.writeHead(400).end()
  received = true
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const [delta, finish_reason] of [[{ content: 'reply-' + text }, null], [{}, 'stop']]) {
    const choices = [{ index: 0, delta, finish_reason }]
    res.write('data: ' + JSON.stringify({ id: 'local', object: 'chat.completion.chunk', created: 1, model, choices }) + '\n\n')
  }
  res.end('data: [DONE]\n\n')
})
await new Promise((ok, reject) => upstream.once('error', reject).listen(provider, host, ok))

stage = 'launch'
const bin = join(cli, 'lib/bin.js')
process.argv = [process.execPath, bin, '--profile', name, '--host', host, '--port', String(port), '--no-open']
const { runCli } = await import(pathToFileURL(bin))
void runCli()
while (!output.includes('?token=')) await sleep(50)
const token = output.match(/\?token=([A-Za-z0-9_.%~-]+)/)?.[1]
assert.ok(token)
const request = (path, options) => fetch('http://' + host + ':' + port + path, {
  redirect: 'manual', signal: AbortSignal.timeout(8000), ...options,
})
stage = 'health'
const health = await request('/jarvis/api/health')
assert.equal(health.status, 200)
assert.deepEqual(await health.json(), { ready: true, app: 'jarvis', runtime: 'dsh', pid: process.pid })
assert.equal(loaded, entry)
stage = 'login'
assert.equal((await request('/jarvis/api/state')).status, 401)
const login = await request('/?token=' + token)
assert.equal(login.status, 303)
const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
assert.ok(cookie)
let csrf
async function api(path, body) {
  const options = { headers: { cookie } }
  if (body) {
    options.method = path === 'system' ? 'PUT' : 'POST'
    options.headers['content-type'] = 'application/json'
    options.headers['x-jarvis-csrf'] = csrf
    options.body = JSON.stringify(body)
  }
  const response = await request('/jarvis/api/' + path, options)
  assert.ok(response.ok)
  return JSON.parse((await response.text()).trim().split('\n').at(-1))
}
const topology = () => api('system?view=topology')
const action = async op => api('system/root/' + op, { revision: (await topology()).revision, view: 'topology' })

stage = 'history'
const initial = await api('state')
csrf = initial.csrf
assert.ok(csrf)
assert.equal(initial.model.value.endpoint, model)
assert.equal(initial.model.value.model, model)
const sessionId = initial.binding.dshSessionId
assert.ok(sessionId)
if (previous) assert.equal(sessionId, old.sessionId)
assert.deepEqual(initial.turns, old.turns)
const top = await topology()
if (!top.configured) {
  assert.ok(fresh)
  await api('system', { revision: top.revision, nodes: top.nodes })
}
let turns, observation
try {
  stage = 'start'
  if (!initial.instance.canChat) await action('start')
  assert.ok((await api('state')).instance.canChat)
  stage = 'chat'
  const id = randomUUID()
  const { turn } = await api('chat', { id, text: marker })
  assert.ok(received)
  assert.equal(turn.id, id)
  assert.equal(turn.user, marker)
  assert.equal(turn.status, 'complete')
  assert.equal(turn.assistant, 'reply-' + marker)
  assert.equal(turn.dshSessionId, sessionId)
  turns = [...old.turns, turn]
  assert.deepEqual((await api('state')).turns, turns)
  if (installation.trial) {
    stage = 'compare'
    const inputs = metricsProbeRequest()
    const modules = []
    const metrics = join(deployment, 'scripts/rsi-metrics.mjs')
    const launches = tracingChannel('child_process.spawn').end
    function recordMetrics({ process: child }) {
      if (child.spawnfile === process.execPath && child.spawnargs[1] === metrics) {
        modules.push({ path: realpathSync(metrics), sha256: createHash('sha256').update(readFileSync(metrics)).digest('hex') })
      }
    }
    let status = null, body = null
    launches.subscribe(recordMetrics)
    try {
      const response = await request('/jarvis/api/rsi/compare', {
        method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-jarvis-csrf': csrf },
        body: JSON.stringify(inputs),
      })
      status = response.status
      if (status === 200) body = await response.json()
    } catch {
      // Preserve the observed failure and complete shutdown so the coordinator can check recovery.
    } finally {
      launches.unsubscribe(recordMetrics)
    }
    observation = { request: inputs, response: { status, body }, modules }
  }
} finally {
  const prior = stage
  stage = 'stop'
  await action('stop')
  const stopped = await api('state')
  assert.equal(stopped.instance.phase, 'stopped')
  assert.equal(stopped.binding.dshSessionId, sessionId)
  if (turns) assert.deepEqual(stopped.turns, turns)
  stage = prior
}
stage = 'processes'
stoppedRecord(process.pid)
const events = readFileSync(lifecycle).subarray(lifecycleOffset).toString('utf8').trim().split('\n').map(JSON.parse)
assert.ok(events.every(row => row.hostPid === process.pid && row.instanceId === 'root'))
const byEvent = event => events.filter(row => row.event === event)
const children = byEvent('start').map(row => row.pid)
assert.equal(children.length, 1)
assert.deepEqual(byEvent('ready').map(row => row.pid), children)
assert.deepEqual(byEvent('stop').map(row => row.pid), children)
assert.deepEqual(byEvent('exit').map(row => [row.code, row.signal]), [[0, null]])
const management = byEvent('management-open').map(row => row.managementPid)
assert.deepEqual(byEvent('management-close').map(row => row.managementPid), management)
const childPids = [...new Set([...children, ...management])]
for (const pid of childPids) exited(pid)
stage = 'receipt'
assert.equal(read(pointer), active)
assert.equal(realpathSync(link), deployment)
assert.equal(loaded, entry)
// DSH generates the root cordis.yml on first boot. Pin its actual bytes for subsequent starts.
const hash = profileHash()
if (!fresh) assert.equal(hash, old.profileHash)
save(receipt, { phase, active, pid: process.pid, loaded, sessionId, turns, port, provider, childPids, profileHash: hash, stopped: true,
  ...(installation.trial && { installationId: installation.trial.id, launchId, observation }) })
process.exit(0)
