import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished } from 'vitest'
import { z } from 'zod'
import { DelegationRequestSchema } from '../src/process-runtime/delegation-contract.ts'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'
import { controlledNative } from './fixtures/native-ports.ts'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const code = readFileSync('scripts/rsi-metrics.mjs', 'utf8')
const expression = 'spent > units(maximum)'
const rejected = code.replace(expression, 'spent < units(maximum)')

function interrupt() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'research-restart-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const stateDir = join(root, 'state'), workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const config = { instanceId: 'development', organizationName: 'development', brainName: 'dev',
    stateDir, workspace, model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read', 'write'],
    maxWorkers: 1, allowedParents: ['root'] }
  const files = [code.replace(expression, 'spent >= units(maximum)'), readFileSync('scripts/rsi-metrics.test.mjs', 'utf8')]
    .map((content, i) => ({ path: i ? 'scripts/rsi-metrics.test.mjs' : 'scripts/rsi-metrics.mjs', content, sha256: sha(content) }))
  const digest = sha(JSON.stringify(files.map(file => [file.path, file.sha256])))
  const text = ['[RSI-RESEARCH/' + sha('id') + ']', '[RSI-SOURCE/' + digest + ']', 'Read the authorized files.',
    '[RSI-VERIFY/metrics-v1]', '[RSI-AUTO-REPAIR/metrics-v1]'].join('\n')
  const request = { targetInstanceId: 'development', delegationId: 'job', commandId: 'submit', operation: 'submit',
    parentTicketId: 'task', parentAssignmentId: 'work', parentDecisionId: 'decision',
    path: ['root'], tools: ['read', 'write'], text: 'Review metrics',
    taskContext: { scope: 'Review metrics', strength: 'explicit', assignment: 'Read source', researchSource: { files, digest },
      source: { triggerId: 'jarvis:command', kind: 'jarvis', actor: { source: 'jarvis', id: 'user' }, human: true,
        at: '2026-01-01T00:00:00Z', text, origin: { deploymentId: 'root', principalId: 'user', conversationId: 'chat',
          userMessageId: 'msg', originalMessage: text } } } }
  const fixture = fileURLToPath(new URL('./fixtures/research-restart.mjs', import.meta.url))
  const child = spawnSync(process.execPath, ['--experimental-transform-types', fixture], {
    input: JSON.stringify({ config, request, rejected }), timeout: 12000, windowsHide: true, encoding: 'utf8',
  })
  expect(child.error).toBeUndefined()
  expect(child.status, child.stderr).not.toBe(0)
  expect(readdirSync(stateDir), child.stderr).toContain('linked.json')
  // The child is dead. Age only its lease so the real 30-second stale lock check runs immediately.
  utimesSync(stateDir + '.lock', 1, 1)
  const owner = z.object({ assignmentId: z.string(), sessionId: z.string(), cwd: z.string(), ticketId: z.string() })
    .parse(JSON.parse(readFileSync(join(stateDir, 'linked.json'), 'utf8')))
  const candidate = join(owner.cwd, 'rsi-metrics.mjs')
  function failures() {
    const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'), { readOnly: true })
    try {
      const key = 'process-runtime:research-failures:' + owner.assignmentId
      return JSON.parse(String(db.prepare('SELECT value FROM kv WHERE key=?').get(key)?.value))
    } finally { db.close() }
  }
  expect(failures()).toMatchObject([{ automatic: 'attempted', pendingOperation: expect.any(String),
    repair: { baseDigest: sha(rejected), candidateDigest: sha(code) } }])
  expect(lstatSync(candidate).nlink).toBe(2)
  expect(readFileSync(candidate, 'utf8')).toBe(code)
  const { researchSource, ...taskContext } = request.taskContext
  const query = DelegationRequestSchema.parse({ ...request, operation: 'query', commandId: 'query', taskContext })
  return { owner, candidate, config, failures, query }
}

function reopen(config: ReturnType<typeof interrupt>['config'], nativeFileAccess: boolean) {
  const native = controlledNative(), { ensure } = native.native.sessions
  const attempts: Parameters<typeof ensure>[0][] = []
  native.native.sessions.ensure = async input => {
    if (input.recoverAssignmentId) {
      attempts.push(input)
      await native.api().authorize(input.sessionId, 'tool', 'read', { assignmentId: input.recoverAssignmentId, nativeFileAccess })
    }
    return ensure(input)
  }
  const runtime = createProcessRuntime(config, {
    async run() { throw new Error('unexpected new delegation') }, async cancel() {},
  }, { native: native.native })
  return { native, runtime, attempts }
}

it('settles the original linked repair before restarting worker execution without another rejection or rewrite', async () => {
  const { config, candidate, owner, failures } = interrupt()
  const linked = lstatSync(candidate, { bigint: true })
  const { native, runtime, attempts } = reopen(config, true)
  try {
    await runtime.ready
    expect(attempts).toMatchObject([{ sessionId: owner.sessionId, cwd: owner.cwd, role: 'worker',
      recoverAssignmentId: owner.assignmentId, model: config.model, title: expect.any(String) }])
    const records = failures()
    expect(records).toMatchObject([{ automatic: 'applied', repair: { baseDigest: sha(rejected), candidateDigest: sha(code) } }])
    expect(records[0]).not.toHaveProperty('pendingOperation')
    expect(lstatSync(candidate, { bigint: true })).toMatchObject({ ino: linked.ino, mtimeNs: linked.mtimeNs, nlink: 1n })
    expect(readFileSync(candidate, 'utf8')).toBe(code)
    expect(readdirSync(owner.cwd).filter(name => name.startsWith('rsi-metrics.mjs.'))).toEqual([])
    expect(native.errors).toEqual([])
  } finally { await runtime.close() }
}, 20000)

it.each(['permission denied', 'replaced candidate'])('blocks only the interrupted ticket and preserves evidence on restart: %s', async mode => {
  const { config, candidate, owner, failures, query } = interrupt()
  if (mode === 'replaced candidate') {
    rmSync(candidate)
    writeFileSync(candidate, 'another author')
  }
  const evidence = () => readdirSync(owner.cwd).filter(name => name.startsWith('rsi-metrics.mjs')).sort().map(name => {
    const file = join(owner.cwd, name), { ino, nlink, mtimeNs } = lstatSync(file, { bigint: true })
    return { name, ino, nlink, mtimeNs, content: readFileSync(file, 'utf8') }
  })
  const pending = failures(), before = evidence()
  const { native, runtime, attempts } = reopen(config, mode !== 'permission denied')
  try {
    await runtime.ready
    expect(attempts).toMatchObject([{ sessionId: owner.sessionId, recoverAssignmentId: owner.assignmentId }])
    const result = await runtime.lifecycleDelegation({ sourceInstanceId: 'root', request: query })
    expect(result).toMatchObject({ ticketId: owner.ticketId, status: 'blocked' })
    expect(result.summary).toContain(mode === 'permission denied' ? 'file permissions' : 'file conflict')
    expect(result.summary).not.toContain(owner.cwd)
    expect(result.artifacts ?? []).toEqual([])
    expect(result).not.toHaveProperty('researchVerification')
    expect(failures()).toEqual(pending)
    expect(evidence()).toEqual(before)
    expect(native.deliveries.filter(turn => turn.policy.role === 'worker')).toEqual([])
    expect(native.errors).toEqual([])
  } finally { await runtime.close() }
}, 20000)
