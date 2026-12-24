import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { DelegationRequestSchema } from '../src/process-runtime/delegation-contract.ts'
import { createProcessRuntime, type ProcessRuntime } from '../src/process-runtime/runtime.ts'
import { TaskFiles } from '../src/process-runtime/task-files.ts'
import { declaredTaskMaterials } from './fixtures/authorized-materials.ts'
import { controlledNative, routeOriginal } from './fixtures/native-ports.ts'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
function requestFor(content = '原始输入\r\n', suite = 'original test', verify = false) {
  const files = [content, suite].map((content, index) => ({
    path: index ? 'scripts/rsi-metrics.test.mjs' : 'scripts/rsi-metrics.mjs', content, sha256: sha(content),
  }))
  const digest = sha(JSON.stringify(files.map(file => [file.path, file.sha256])))
  const text = '[RSI-RESEARCH/' + sha('id') + ']\n[RSI-SOURCE/' + digest + ']\nRead the authorized files.' + (verify ? '\n[RSI-VERIFY/metrics-v1]' : '')
  return { targetInstanceId: 'development', delegationId: 'job', commandId: 'submit', operation: 'submit',
    parentTicketId: 'task', parentAssignmentId: 'work', parentDecisionId: 'decision',
    path: ['root'], tools: ['read'], text: 'Review metrics',
    taskContext: { scope: 'Review metrics', strength: 'explicit', assignment: 'Read source', researchSource: { files, digest },
      source: { triggerId: 'jarvis:command', kind: 'jarvis', actor: { source: 'jarvis', id: 'user' }, human: true,
        at: '2026-01-01T00:00:00Z', text, origin: { deploymentId: 'root', principalId: 'user', conversationId: 'chat',
          userMessageId: 'msg', originalMessage: text } } } }
}

const roots: string[] = []
function temporary() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'research-source-'))
  roots.push(root)
  return root
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('delivers only the authorized files before native worker execution and keeps controls free of source bytes', async () => {
  const root = temporary(), workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const request = DelegationRequestSchema.parse(requestFor())
  const { researchSource, ...taskContext } = request.taskContext!
  let runtime: ProcessRuntime, received: string[] | undefined
  const native = controlledNative(async turn => {
    expect(turn.text).not.toContain('原始输入')
    if (!turn.text.startsWith('{')) return
    if (turn.policy.role === 'orchestrator') { await routeOriginal(turn); return }
    received = researchSource!.files.map(file => readFileSync(join(turn.policy.cwd, 'rsi-source', file.path), 'utf8'))
    await expect(turn.tool('orchestrator_report', { state: 'ready', summary: 'verified inputs' })).rejects.toThrow('authorization')
  })
  runtime = createProcessRuntime({ instanceId: 'development', organizationName: 'development', brainName: 'dev',
    stateDir: join(root, 'state'), workspace, model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read'],
    maxWorkers: 1, allowedParents: ['root'] }, {
    async run(input) {
      expect(input.text).not.toContain('原始输入')
      await runtime.tool({ sessionKey: input.sessionKey, role: input.role, requestId: input.requestId,
        name: 'delegation_prepare', args: { summary: 'Read source' } })
      return { status: 'complete', text: 'ack' }
    },
    async cancel() {},
  }, { native: native.native })
  try {
    await runtime.delegation({ sourceInstanceId: 'root', request })
    await runtime.delegation({ sourceInstanceId: 'root', request })
    await vi.waitFor(() => expect(received).toEqual(['原始输入\r\n', 'original test']), { timeout: 4000 })
    const query = await runtime.lifecycleDelegation({ sourceInstanceId: 'root', request: { ...request,
      operation: 'query', commandId: 'query', taskContext } })
    expect(query.ticketId).toBeTruthy()
    expect(query.status).toBe('blocked')
    expect(JSON.stringify(query)).not.toContain('原始输入')
    expect(JSON.stringify(await runtime.state())).not.toContain('原始输入')
    expect(native.errors).toEqual([])
  } finally { await runtime.close() }
})

it('requires an exact original human authorization and a complete bounded digest-bound pair', () => {
  const valid = requestFor('x'.repeat(128 * 1024))
  expect(DelegationRequestSchema.safeParse(valid).success).toBe(true)
  const request = requestFor(), context = request.taskContext, { source, researchSource } = context
  const [first, second] = researchSource.files
  const sourceVariants = [
    { ...source, human: false }, { ...source, kind: 'delegation' }, { ...source, origin: undefined },
    { ...source, actor: { ...source.actor, source: 'local' } }, { ...source, actor: { ...source.actor, id: 'other' } },
    { ...source, origin: { ...source.origin, originalMessage: source.text + ' trailing text' } },
    ...['prefix' + source.text, source.text.replace('[RSI-SOURCE/', 'see [RSI-SOURCE/'),
      source.text.replace(researchSource.digest, sha('other')), source.text + '\n[RSI-SOURCE/' + researchSource.digest + ']']
      .map(text => ({ ...source, text, origin: { ...source.origin, originalMessage: text } })),
  ]
  const snapshotVariants = [{ ...researchSource, extra: true }, { ...researchSource, digest: sha('other') },
    ...[[first], [second, first], [first, second, second], [{ ...first, content: 'changed' }, second],
      [{ ...first, extra: true }, second], [{ ...first, path: '../rsi-metrics.mjs' }, second]]
      .map(files => ({ ...researchSource, files }))]
  for (const invalid of [
    requestFor('测'.repeat(44000)), requestFor('\ud800'),
    ...['query', 'stop', 'append', 'answer'].map(operation => ({ ...request, operation })),
    { ...request, targetInstanceId: 'review' }, { ...request, path: ['other'] }, { ...request, tools: ['write'] },
    ...sourceVariants.map(source => ({ ...request, taskContext: { ...context, source } })),
    ...snapshotVariants.map(researchSource => ({ ...request, taskContext: { ...context, researchSource } })),
  ]) expect(DelegationRequestSchema.safeParse(invalid).success).toBe(false)
})

function storage(assignmentId?: () => string) {
  const root = temporary(), workspace = join(root, 'work'), execution = join(workspace, 'ticket')
  mkdirSync(execution, { recursive: true })
  const files = new TaskFiles(root, workspace, { assignmentId, executionDirectory: id => id === 'ticket' ? execution : undefined })
  const snapshot = DelegationRequestSchema.parse(requestFor()).taskContext!.researchSource!
  const deliver = () => files.materializeResearch('ticket', snapshot)
  return { root, execution, files, snapshot, deliver, inputs: join(execution, 'rsi-source'), scripts: join(execution, 'rsi-source', 'scripts') }
}

it('only replaces the exact rejected file of the current assignment once, never an alias or changed input', () => {
  const { execution, files, snapshot, scripts, deliver } = storage(() => 'attempt')
  deliver()
  const path = join(execution, 'rsi-metrics.mjs'), base = 'x < y', target = 'x > y'
  const change = { from: '<', to: '>', baseDigest:sha(base), candidateDigest:sha(target) }
  const operationId = randomUUID()
  const apply = (patch = change, id = 'attempt') => files.applyResearchRepair('ticket', id, snapshot, patch, operationId)
  writeFileSync(path, base)
  expect(() => apply(change, 'previous')).toThrow()
  expect(() => apply({...change,candidateDigest:sha('other')})).toThrow()
  expect(readFileSync(path,'utf8')).toBe(base)
  writeFileSync(path, 'another version')
  expect(() => apply()).toThrow()
  expect(readFileSync(path,'utf8')).toBe('another version')
  writeFileSync(path,base)
  const alias = join(execution,'alias')
  linkSync(path,alias)
  expect(() => apply()).toThrow()
  rmSync(alias)
  apply()
  const result = files.recoverResearchRepair('ticket','attempt',snapshot,change,operationId)
  if (result.state !== 'applied') throw new Error('Expected applied candidate')
  files.recoverResearchRepair('ticket','attempt',snapshot,change,operationId,result.identity)
  expect(readFileSync(path,'utf8')).toBe(target)
  expect(() => apply()).toThrow()
  expect(files.links('development','ticket')).toEqual([])
  writeFileSync(path,base)
  chmodSync(join(scripts,'rsi-metrics.test.mjs'),0o600)
  writeFileSync(join(scripts,'rsi-metrics.test.mjs'),'changed')
  expect(() => apply()).toThrow()
  expect(readFileSync(path,'utf8')).toBe(base)
})

it('resumes an identical partial delivery, keeps inputs separate and refuses conflicting retries', () => {
  const { execution, files, snapshot, deliver, scripts } = storage()
  mkdirSync(scripts, { recursive: true })
  const first = join(scripts, 'rsi-metrics.mjs')
  writeFileSync(first, snapshot.files[0].content)
  deliver()
  deliver()
  expect(readFileSync(join(scripts, 'rsi-metrics.test.mjs'), 'utf8')).toBe('original test')
  expect(() => files.register('ticket', [{ path: 'rsi-source/scripts/rsi-metrics.mjs' }], snapshot)).toThrow('separate')
  writeFileSync(join(execution, 'rsi-metrics.mjs'), 'candidate')
  expect(files.register('ticket', [{ path: 'rsi-metrics.mjs' }], snapshot)).toEqual([{ path: 'rsi-metrics.mjs' }])
  writeFileSync(first, 'conflict')
  expect(deliver).toThrow('changed or linked')
  expect(readFileSync(first, 'utf8')).toBe('conflict')
  expect(() => files.register('ticket', [{ path: 'rsi-metrics.mjs' }], snapshot)).toThrow('changed or linked')
  expect(() => files.materializeResearch('other', snapshot)).toThrow()
})

it('rejects a candidate replaced between verification and publication before registering any version', () => {
  const { execution, files, snapshot, deliver } = storage()
  deliver()
  const artifacts = [{ path: 'rsi-metrics.mjs' }], candidate = join(execution, 'rsi-metrics.mjs')
  writeFileSync(candidate, 'first')
  const digest = createHash('sha256').update(files.researchCandidate('ticket', artifacts, snapshot)).digest('hex')
  writeFileSync(candidate, 'second')
  expect(() => files.register('ticket', artifacts, snapshot, digest)).toThrow('changed after verification')
  expect(files.links('development', 'ticket')).toEqual([])
})

it.each(['execution', 'inputs', 'scripts'] as const)('rejects a redirected %s directory before writing', key => {
  const fixture = storage(), outside = temporary()
  if (key === 'execution') rmSync(fixture.execution, { recursive: true })
  if (key === 'scripts') mkdirSync(fixture.inputs)
  symlinkSync(outside, fixture[key], 'junction')
  expect(fixture.deliver).toThrow()
  for (const path of ['rsi-source', 'scripts', 'rsi-metrics.mjs']) expect(existsSync(join(outside, path))).toBe(false)
})

it('refuses a hard link even when its bytes match and preflights both files before writing', () => {
  const { root, deliver, scripts } = storage()
  mkdirSync(scripts, { recursive: true })
  const other = join(root, 'other')
  writeFileSync(other, 'original test')
  linkSync(other, join(scripts, 'rsi-metrics.test.mjs'))
  expect(deliver).toThrow('changed or linked')
  expect(existsSync(join(scripts, 'rsi-metrics.mjs'))).toBe(false)
})

it('authorizes only a live root submit from the actual original ticket and rejects replaced request fields', async () => {
  const root = temporary(), workspace = join(root, 'workspace'), text = requestFor().taskContext.source.text
  mkdirSync(workspace)
  const targets = [{ instanceId: 'development', organizationName: 'dev', description: 'Review metrics', tools: ['read' as const] }]
  const native = controlledNative(async turn => {
    if (turn.text.startsWith('{')) await routeOriginal(turn, 'Review metrics', 'development')
  })
  let runtime: ProcessRuntime, sent: unknown, allowed: boolean | undefined
  runtime = createProcessRuntime({ instanceId: 'root', organizationName: 'root', brainName: 'root-brain',
    stateDir: join(root, 'state'), workspace, model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read'],
    maxWorkers: 1, delegationTargets: targets }, {
    taskMaterials: declaredTaskMaterials,
    async run(input) {
      await runtime.tool({ sessionKey: input.sessionKey, role: input.role, requestId: input.requestId,
        name: 'jarvis_work_submit', args: { operation: 'new', request: { quote: text, summary: 'Review metrics' } } })
      return { status: 'complete', text: 'ack' }
    },
    async cancel() {},
    async delegationCatalog() { return { targets, readyInstanceIds: ['development'] } },
    async delegate(request) {
      if (request.operation === 'submit') {
        sent = request
        allowed = runtime.authorizeResearch(request)
      }
      return { delegationId: request.delegationId, parentTicketId: request.parentTicketId,
        parentAssignmentId: request.parentAssignmentId, childInstanceId: request.targetInstanceId,
        status: request.operation === 'stop' ? 'stopped' : sent ? 'pending' : 'missing', receipts: {}, executionStopped: request.operation === 'stop' }
    },
  }, { native: native.native })
  try {
    await runtime.chat({ id: 'research', text })
    await vi.waitFor(() => expect(sent).toBeDefined(), { timeout: 4000 })
    expect(allowed).toBe(true)
    const request = DelegationRequestSchema.parse(sent)
    for (const change of [{ text: 'forged' }, { parentTicketId: 'wrong' }, { parentDecisionId: 'wrong' },
      { parentAssignmentId: 'wrong' }, { targetInstanceId: 'other' }, { operation: 'query' },
      { taskContext: { ...request.taskContext, assignment: 'forged' } }])
      expect(runtime.authorizeResearch({ ...request, ...change })).toBe(false)
    expect(runtime.authorizeResearch(null)).toBe(false)
    expect(native.errors).toEqual([])
  } finally { await runtime.close() }
  expect(runtime.authorizeResearch(sent)).toBe(false)
})

it('stops an in-flight research preparation through the confirmed capability change without resending source bytes', async () => {
  const root = temporary(), workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const envelope = { sourceInstanceId: 'root', request: DelegationRequestSchema.parse(requestFor()) }
  const runtime = createProcessRuntime({ instanceId: 'development', organizationName: 'development', brainName: 'dev',
    stateDir: join(root, 'state'), workspace, model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read'],
    maxWorkers: 1, allowedParents: ['root'] }, {
    async run() { started.resolve(); await release.promise; return { status: 'cancelled', text: '' } },
    async cancel() { release.resolve() },
  }, { native: controlledNative().native })
  try {
    await runtime.delegation(envelope)
    await started.promise
    const operationId = 'revoke'
    await runtime.capabilitiesHold({ held: true, operationId })
    const frozen = await runtime.capabilitiesFreeze({ operationId })
    await runtime.capabilitiesStop({ operationId, fingerprint: frozen.fingerprint })
    expect((await runtime.delegation(envelope)).status).toBe('stopped')
    expect((await runtime.state()).tickets).toEqual([])
  } finally { release.resolve(); await runtime.close() }
})

it('publishes only one new bounded UTF-8 root candidate and refuses aliases, links or copies of either input', () => {
  const { execution, files, snapshot, deliver } = storage()
  deliver()
  const path = 'rsi-metrics.mjs', candidate = join(execution, path)
  const publish = (...paths: string[]) => files.register('ticket', paths.map(path => ({ path })), snapshot)
  writeFileSync(candidate, 'candidate')
  writeFileSync(join(execution, 'other.mjs'), 'other')
  for (const paths of [[], ['other.mjs'], [path, 'other.mjs'], ['./' + path], ['rsi-source/../' + path]])
    expect(() => publish(...paths)).toThrow()
  for (const content of ['', 'x'.repeat(128 * 1024 + 1), 'nul\0', Buffer.from([0xff]), ...snapshot.files.map(file => file.content)]) {
    writeFileSync(candidate, content)
    expect(() => publish(path)).toThrow()
  }
  writeFileSync(candidate, 'candidate')
  linkSync(candidate, join(execution, 'alias'))
  expect(() => publish(path)).toThrow()
  rmSync(candidate)
  symlinkSync(join(execution, 'other.mjs'), candidate, 'file')
  expect(() => publish(path)).toThrow()
  expect(files.links('development', 'ticket')).toEqual([])
})

it.each(['repair', 'exhaust', 'legacy', 'auto', 'readOnly', 'wrongRepair', 'noGrant', 'missingNative', 'secondReport', 'stale', 'replacement',
  'recoverReport', 'recoverFile'] as const)('enforces original tests on the same assignment before publication and completion: %s', async mode => {
  const code = readFileSync('scripts/rsi-metrics.mjs', 'utf8'), suite = readFileSync('scripts/rsi-metrics.test.mjs', 'utf8')
  const expression = 'spent > units(maximum)'
  const input = requestFor(code.replace(expression, mode === 'wrongRepair' ? 'spent <= units(maximum)' : 'spent >= units(maximum)'), suite, true)
  const automatic = !['repair', 'exhaust', 'legacy', 'noGrant'].includes(mode)
  if (automatic) {
    input.taskContext.source.text += '\n[RSI-AUTO-REPAIR/metrics-v1]'
    input.taskContext.source.origin.originalMessage = input.taskContext.source.text
  }
  if (automatic && mode !== 'readOnly' || mode === 'noGrant') input.tools.push('write')
  const request = DelegationRequestSchema.parse(input)
  const { researchSource, ...taskContext } = request.taskContext!
  const root = temporary(), workspace = join(root, 'workspace'), stateDir = join(root, 'state')
  mkdirSync(workspace)
  let runtime: ProcessRuntime, done = false
  const native = controlledNative(async turn => {
    if (!turn.text.startsWith('{')) return
    if (turn.policy.role === 'orchestrator') { await routeOriginal(turn); return }
    const path = 'rsi-metrics.mjs', candidate = join(turn.policy.cwd, path)
    const report = (artifacts?: { path: string }[]) => turn.tool('orchestrator_report', { state: 'ready', summary: 'candidate', artifacts })
    if (automatic || mode === 'noGrant') {
      if (mode === 'replacement') {
        // Restore a ticket with an earlier ended assignment. The live Worker is still the latest.
        const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'))
        try {
          const row = db.prepare('SELECT value FROM ticket WHERE id=?').get(turn.policy.ticketId!)
          const ticket = JSON.parse(String(row?.value))
          ticket.assignments.unshift({...ticket.assignments[0], id:'previous', state:'ended'})
          db.prepare('UPDATE ticket SET value=? WHERE id=?').run(JSON.stringify(ticket), ticket.id)
        } finally { db.close() }
      }
      if (mode === 'secondReport') await expect(report()).rejects.toThrow('one separate')
      const first = code.replace(expression, mode === 'wrongRepair' ? 'spent !== units(maximum)' : 'spent < units(maximum)')
      writeFileSync(candidate, first)
      if (mode === 'recoverReport' || mode === 'recoverFile') {
        const apply = TaskFiles.prototype.applyResearchRepair
        const interrupted = vi.spyOn(TaskFiles.prototype,'applyResearchRepair').mockImplementationOnce(function(this:TaskFiles,...args) {
          apply.call(this,...args)
          throw new Error('interrupted after linking')
        })
        try { await expect(report([{path}])).rejects.toThrow('interrupted after linking') }
        finally { interrupted.mockRestore() }
        const file = lstatSync(candidate, {bigint:true})
        expect(readFileSync(candidate,'utf8')).toBe(code)
        if (mode === 'recoverFile') {
          const authorize = (assignmentId: string, nativeFileAccess: boolean) =>
            Promise.resolve().then(() => native.api().authorize(turn.sessionId, 'tool', 'write', {assignmentId,nativeFileAccess}))
          await expect(authorize('expired',true)).rejects.toThrow()
          await expect(authorize(turn.policy.assignmentId!,false)).rejects.toThrow()
          expect(lstatSync(candidate).nlink).toBe(2)
          await authorize(turn.policy.assignmentId!,true)
          await authorize(turn.policy.assignmentId!,true)
          expect(lstatSync(candidate).nlink).toBe(1)
        }
        expect(await report([{path}])).toMatchObject({reported:true, researchVerification:{
          candidateDigest:sha(code), autoRepair:{baseDigest:sha(first), candidateDigest:sha(code)} }})
        expect(lstatSync(candidate,{bigint:true}).ino).toBe(file.ino)
        expect(lstatSync(candidate).nlink).toBe(1)
      } else if (mode === 'auto') {
        expect(await report([{path}])).toMatchObject({reported:true, researchVerification:{
          candidateDigest:sha(code), autoRepair:{ baseDigest:sha(first),candidateDigest:sha(code),reason:expect.stringContaining('6/10') } }})
        expect(readFileSync(candidate,'utf8')).toBe(code)
      } else if (mode === 'stale') {
        const apply = TaskFiles.prototype.applyResearchRepair
        const change = vi.spyOn(TaskFiles.prototype,'applyResearchRepair').mockImplementationOnce(function(this:TaskFiles,...args) {
          writeFileSync(candidate, 'concurrent edit')
          return apply.call(this,...args)
        })
        try { await expect(report([{path}])).rejects.toThrow('base changed') }
        finally { change.mockRestore() }
        expect(readFileSync(candidate,'utf8')).toBe('concurrent edit')
        writeFileSync(candidate,code)
        const manual = await report([{path}])
        expect(manual).toMatchObject({reported:true,researchVerification:{candidateDigest:sha(code)}})
        expect(manual).not.toHaveProperty('researchVerification.autoRepair')
      } else if (mode === 'wrongRepair') {
        await expect(report([{path}])).rejects.toThrow('Attempts remaining: 1')
        expect(readFileSync(candidate,'utf8')).toBe(code.replace(expression, 'spent < units(maximum)'))
        writeFileSync(candidate,first)
        await expect(report([{path}])).rejects.toThrow('limit')
        expect(readFileSync(candidate,'utf8')).toBe(first)
      } else {
        await expect(report([{path}])).rejects.toThrow('Attempts remaining: ' + (mode === 'secondReport' ? 1 : 2))
        expect(readFileSync(candidate,'utf8')).toBe(first)
      }
      done = true
      return
    }
    if (mode === 'legacy') {
      writeFileSync(candidate, code.replace(expression, 'spent !== units(maximum)'))
      await expect(report([{ path }])).rejects.toThrow('Original tests failed')
      // Reopen the first rejection in the durable pre-repair format.
      const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'))
      try {
        const key = 'process-runtime:research-failures:' + turn.policy.assignmentId
        expect(db.prepare("UPDATE kv SET value=json_remove(value,'$[0].failedComparison','$[0].repair') WHERE key=?").run(key).changes).toBe(1)
      } finally { db.close() }
    } else await expect(report()).rejects.toThrow('one separate')
    writeFileSync(candidate, code.replace(expression, 'spent < units(maximum)'))
    const rejection = await report([{ path }]).then(() => '', error => String(error))
    expect(rejection).toContain('comparison counts failed attempts')
    expect(rejection).toContain('Original tests failed: 6/10')
    if (mode === 'legacy') expect(rejection).not.toContain('RSI-REPAIR/')
    else {
      const suggestion = JSON.parse(rejection.split('RSI-REPAIR/metrics-v1 ')[1]!)
      expect(suggestion).toEqual({ baseDigest: sha(readFileSync(candidate, 'utf8')), from: 'spent < units(maximum)',
        to: expression, candidateDigest: sha(code) })
      if (mode === 'repair') writeFileSync(candidate, readFileSync(candidate, 'utf8').replace(suggestion.from, suggestion.to))
    }
    const interim = await runtime.lifecycleDelegation({ sourceInstanceId: 'root', request: { ...request,
      operation: 'query', commandId: 'check-rejection', taskContext } })
    expect(interim.status).not.toBe('completed')
    expect(interim.artifacts ?? []).toEqual([])
    expect(interim).not.toHaveProperty('researchVerification')
    if (mode !== 'repair') {
      const stopped = await report([{ path }]).then(() => '', error => String(error))
      expect(stopped).toContain('limit')
      expect(stopped).not.toContain('RSI-REPAIR/')
      writeFileSync(candidate, code)
    }
    if (mode === 'repair') {
      expect(await report([{ path }])).toMatchObject({ reported: true, researchVerification: {
        assignmentId: turn.policy.assignmentId, ticketId: turn.policy.ticketId, sourceDigest: researchSource!.digest,
        candidateDigest: sha(code), testDigest: sha(suite), tests: 10, status: 'passed' } })
    } else await expect(report([{ path }])).rejects.toThrow('limit')
    done = true
  }, { nativeFileAccess: mode !== 'missingNative' })
  runtime = createProcessRuntime({ instanceId: 'development', organizationName: 'development', brainName: 'dev',
    stateDir, workspace, model: { provider: 'fixture', model: 'fixture' }, workerTools: ['read', 'write'],
    maxWorkers: 1, allowedParents: ['root'] }, {
    async run(input) {
      await runtime.tool({ sessionKey: input.sessionKey, role: input.role, requestId: input.requestId,
        name: 'delegation_prepare', args: { summary: 'Read source' } })
      return { status: 'complete', text: 'ack' }
    }, async cancel() {},
  }, { native: native.native })
  try {
    await runtime.delegation({ sourceInstanceId: 'root', request })
    await vi.waitFor(() => expect(done || native.errors.length > 0).toBe(true), { timeout: 5000 })
    expect(native.errors).toEqual([])
    const result = await runtime.lifecycleDelegation({ sourceInstanceId: 'root', request: { ...request,
      operation: 'query', commandId: 'query', taskContext } })
    if (mode === 'auto' || mode === 'recoverReport' || mode === 'recoverFile') {
      expect(result).toMatchObject({status:'completed',researchVerification:{candidateDigest:sha(code), autoRepair:{candidateDigest:sha(code)}}})
      expect(result.artifacts?.map(item => item.version?.sha256)).toEqual([sha(code)])
      return
    }
    if (mode === 'stale') {
      expect(result.status).toBe('completed')
      expect(result.researchVerification).not.toHaveProperty('autoRepair')
      return
    }
    if (automatic || mode === 'noGrant') {
      expect(result.status).not.toBe('completed')
      expect(result.artifacts ?? []).toEqual([])
      expect(result).not.toHaveProperty('researchVerification')
      return
    }
    const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'), { readOnly: true })
    try {
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get('process-runtime:research-failures:' + result.assignmentId)
      const failures = JSON.parse(String(row?.value))
      expect(failures).toHaveLength(mode === 'repair' ? 2 : 3)
      expect(failures[1]).toMatchObject({ reason: expect.stringContaining('comparison counts failed attempts'),
        failedComparison: 'spent < units(maximum)',
        candidateDigest: sha(code.replace(expression, 'spent < units(maximum)')), testDigest: sha(suite), sourceDigest: researchSource!.digest })
      expect(failures[1].reason).toContain('Original tests failed: 6/10')
      expect(failures[1].reason).toContain('not ok 10 - no-change controls')
      if (mode === 'legacy') expect(failures[1]).not.toHaveProperty('repair')
      else expect(failures[1].repair).toMatchObject({candidateDigest:sha(code)})
      if (mode !== 'repair') expect(failures[2]).not.toHaveProperty('repair')
    } finally { db.close() }
    if (mode === 'repair') expect(result).toMatchObject({ status: 'completed', researchVerification: {
      assignmentId: result.assignmentId, ticketId: result.ticketId, candidateDigest: sha(code) } })
    else {
      expect(result.status).toBe('blocked')
      expect(result).not.toHaveProperty('researchVerification')
      expect(result.artifacts ?? []).toEqual([])
    }
  } finally { await runtime.close() }
}, 10000)
