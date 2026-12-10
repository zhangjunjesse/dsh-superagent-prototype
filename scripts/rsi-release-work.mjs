import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { prepareResearch } from '../jarvis/dsh/rsi-intake.mjs'

const digest = /^[a-f0-9]{64}$/
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function readBounded(response, limit) {
  assert.ok(response.ok, 'Isolated Jarvis request failed (HTTP ' + response.status + ')')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    assert.ok(size <= limit, 'Release evidence exceeds its limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// The operator selects the live work and exact version separately from the original research grant.
export async function readReleaseWork({ origin, cookie, root, conversationId, workRef, id, candidateDigest }) {
  const url = new URL(origin)
  assert.ok(url.origin === origin && url.protocol === 'http:' && url.hostname === '127.0.0.1' &&
    Number(url.port) > 1024 && url.port !== '4318', 'Expected an isolated loopback Jarvis origin')
  assert.ok(typeof cookie === 'string' && cookie.length > 0 && !/[\r\n]/.test(cookie), 'Missing DSH session cookie')
  assert.ok(typeof conversationId === 'string' && conversationId.length > 0 && conversationId.length <= 196)
  assert.match(workRef, /^JW-[A-Za-z0-9-]{1,196}$/)
  assert.match(id, digest)
  assert.match(candidateDigest, digest)
  const get = path => fetch(new URL(path, origin), { headers: { cookie, origin }, redirect: 'error',
    signal: AbortSignal.timeout(10000) })
  const detailPath = '/jarvis/api/tasks/' + workRef + '?' + new URLSearchParams({ conversationId })
  async function selection() {
    const page = JSON.parse(await readBounded(await get(detailPath), 2 * 1024 * 1024))
    const task = page.item
    assert.ok(page.available && page.conversationId === conversationId && page.binding?.conversationId === conversationId &&
      task?.conversationId === conversationId && task.workRef === workRef && task.status === 'completed' &&
      task.acceptance && task.owner?.instanceId === 'root' && task.organization?.instanceId === 'root',
    'Expected an accepted work item in the selected conversation')
    const mode = task.originalRequest?.includes('[RSI-DRAFT/') ? 'draft' : task.originalRequest?.includes('[RSI-AUTO-REPAIR/') ? 'repair' : 'verify'
    const { snapshot, request } = prepareResearch(root, id, true, mode)
    assert.ok(request.text === task.originalRequest, 'Source or research authorization changed')
    const proofPath = '/jarvis/api/rsi/release-binding?' + new URLSearchParams({ observation: id,
      conversationId, workRef, userMessageId: task.userMessageId })
    const binding = JSON.parse(await readBounded(await get(proofPath), 8192))
    assert.ok(isDeepStrictEqual(binding, { id, workRef, conversationId, userMessageId: task.userMessageId,
      sourceDigest: snapshot.digest, issue: request.issue, mode }), 'Registered research binding changed')
    const execution = task.execution
    const hops = task.delegations.filter(hop => hop.ticketId === task.ticketId && hop.childTicketId === execution.ticketId &&
      hop.childAssignmentId === execution.assignmentId && hop.from.instanceId === 'root' && hop.to.instanceId === 'development' &&
      hop.status === 'completed')
    assert.ok(execution.kind === 'delegated' && execution.instanceId === 'development' && hops.length === 1 &&
      hops[0].artifacts.length === 1, 'Expected a single completed development delivery')
    const [artifact] = hops[0].artifacts
    const { ticketId, assignmentId, version } = artifact
    assert.ok(ticketId === execution.ticketId && assignmentId === execution.assignmentId && artifact.instanceId === 'development' &&
      /^[\w-]+$/.test(ticketId) && /^[\w-]+$/.test(assignmentId) && digest.test(version?.bundle) &&
      version.path === 'rsi-metrics.mjs' && version.sha256 === candidateDigest &&
      Number.isSafeInteger(version.size) && version.size > 0 && version.size <= 128 * 1024, 'Selected artifact version mismatch')
    const path = '/jarvis/api/system/development/artifacts/' + ticketId + '/@version/' + assignmentId + '/' + version.bundle + '/rsi-metrics.mjs'
    assert.ok(artifact.url === path && artifact.downloadUrl === path + '?download=1', 'Unexpected versioned download address')
    return { binding: page.binding, parentTicket: task.ticketId, messageId: task.userMessageId,
      ticketId, assignmentId, snapshot, artifact }
  }
  const first = await selection()
  const bytes = await readBounded(await get(first.artifact.downloadUrl), first.artifact.version.size)
  assert.ok(bytes.length === first.artifact.version.size && sha(bytes) === candidateDigest, 'Downloaded content differs from selected version')
  const candidate = bytes.toString('utf8')
  assert.ok(sha(candidate) === candidateDigest, 'Invalid UTF-8 candidate')
  assert.ok(isDeepStrictEqual(await selection(), first), 'Work or source changed during download')
  return { snapshot: first.snapshot, candidate, id, workRef, candidateDigest,
    ticketId: first.ticketId, assignmentId: first.assignmentId }
}

export function approvedMetricsRelease(directory, approvalDigest) {
  assert.match(approvalDigest, digest)
  const dir = resolve(directory)
  assert.ok(dirname(dir) === resolve('.artifacts') && /^rsi-metrics-release-[\w-]{6}$/.test(basename(dir)) &&
    realpathSync(dir) === dir, 'Unexpected staged release directory')
  const path = join(dir, 'result.json')
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 32768 && realpathSync(path) === path, 'Invalid staged receipt')
  const bytes = readFileSync(path)
  assert.ok(sha(bytes) === approvalDigest, 'Selected receipt digest differs from staged release')
  const record = JSON.parse(bytes)
  assert.ok(record.dir === dir && record.kind === 'metrics-v1-trial' && record.status === 'staged-for-trial' &&
    record.verification?.status === 'passed' && record.verification.candidateDigest === record.evidence?.candidateDigest,
  'Selected receipt is not a staged metrics release')
  return record
}

async function activate(directory, approvalDigest) {
  const record = approvedMetricsRelease(directory, approvalDigest)
  const { installTrial, launchTrialHost, switchTrial } = await import('./rsi-instance.mjs')
  const path = join(record.dir, 'activation.json')
  const receipt = { workRef: record.evidence.workRef, approvalDigest, status: 'installing' }
  const save = () => {
    const temp = path + '.' + randomUUID()
    writeFileSync(temp, JSON.stringify(receipt), { flag: 'wx', flush: true })
    renameSync(temp, path)
  }
  // Reserve this release before creating an isolated profile. An interrupted attempt stays inspectable.
  writeFileSync(path, JSON.stringify(receipt), { flag: 'wx', flush: true })
  try {
    receipt.instance = installTrial(record)
    receipt.installationId = JSON.parse(readFileSync(join(receipt.instance, 'installation.json'))).trial.id
    receipt.status = 'checking-before'
    save()
    launchTrialHost(receipt.instance, 'before')
    receipt.status = 'switching'
    save()
    const result = switchTrial(receipt.instance)
    receipt.status = result.status
    save()
  } catch (error) {
    receipt.status = 'recovery-required'
    save()
    throw error
  }
  return receipt
}

async function rollback(directory, approvalDigest) {
  const record = approvedMetricsRelease(directory, approvalDigest)
  const path = join(record.dir, 'activation.json')
  assert.ok(realpathSync(path) === path && lstatSync(path).isFile(), 'Invalid activation receipt')
  const activation = JSON.parse(readFileSync(path))
  assert.ok(activation.status === 'candidate-verified' && activation.workRef === record.evidence.workRef &&
    activation.approvalDigest === approvalDigest, 'Expected a successful activation of this release')
  const instance = activation.instance
  assert.ok(typeof instance === 'string' && dirname(instance) === resolve('.artifacts') &&
    /^rsi-instance-[\w-]{6}$/.test(basename(instance)) && realpathSync(instance) === instance)
  assert.equal(JSON.parse(readFileSync(join(instance, 'installation.json'))).trial.id, activation.installationId,
    'Activation belongs to another installation')
  const { rollbackTrial } = await import('./rsi-instance.mjs')
  const result = rollbackTrial(instance, record)
  return { ...result, workRef: activation.workRef, approvalDigest, instance }
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2)
  const cookie = process.env.JARVIS_RSI_COOKIE
  delete process.env.JARVIS_RSI_COOKIE
  let result
  if (command === 'stage' && args.length === 6) {
    const [origin, workspace, conversationId, workRef, id, candidateDigest] = args
    const input = await readReleaseWork({ origin, cookie, root: resolve(workspace), conversationId, workRef, id, candidateDigest })
    const { prepareMetricsRelease } = await import('./rsi-metrics-release.mjs')
    const record = prepareMetricsRelease(input)
    result = { stagedRelease: record.dir, workRef, candidateDigest, sourceDigest: input.snapshot.digest,
      approvalDigest: sha(readFileSync(join(record.dir, 'result.json'))) }
  } else if (command === 'activate' && args.length === 2) {
    result = await activate(args[0], args[1])
    if (result.status !== 'candidate-verified') process.exitCode = 1
  } else if (command === 'rollback' && args.length === 2) {
    result = await rollback(args[0], args[1])
    if (result.status !== 'rolled-back') process.exitCode = 1
  } else {
    throw new Error('Usage: rsi:release stage <loopback-origin> <source-workspace> <conversation> <work> <observation> <candidate-sha256> | activate|rollback <staged-directory> <receipt-sha256>')
  }
  console.log(JSON.stringify(result))
}
