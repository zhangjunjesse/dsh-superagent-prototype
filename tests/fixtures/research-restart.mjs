import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createProcessRuntime } from '../../src/process-runtime/runtime.ts'
import { TaskFiles } from '../../src/process-runtime/task-files.ts'
import { controlledNative, routeOriginal } from './native-ports.ts'

const { config, request, rejected, afterCleanup } = JSON.parse(readFileSync(0, 'utf8'))
const native = controlledNative(async turn => {
  if (!turn.text.startsWith('{')) return
  if (turn.policy.role === 'orchestrator') { await routeOriginal(turn); return }
  const path = 'rsi-metrics.mjs', cwd = turn.policy.cwd
  writeFileSync(join(cwd, path), rejected)
  const crash = () => {
    writeFileSync(join(config.stateDir, 'linked.json'), JSON.stringify({
      cwd, sessionId: turn.sessionId, assignmentId: turn.policy.assignmentId, ticketId: turn.policy.ticketId,
    }))
    process.kill(process.pid, 'SIGKILL')
  }
  const apply = TaskFiles.prototype.applyResearchRepair
  TaskFiles.prototype.applyResearchRepair = function (...args) {
    apply.call(this, ...args)
    if (!afterCleanup) crash()
    // The next candidate read occurs after both settlement transactions commit.
    this.researchCandidate = crash
  }
  await turn.tool('orchestrator_report', { state: 'ready', summary: 'candidate', artifacts: [{ path }] })
}, { nativeFileAccess: true })
const runtime = createProcessRuntime(config, {
  async run(input) {
    await runtime.tool({ sessionKey: input.sessionKey, role: input.role, requestId: input.requestId,
      name: 'delegation_prepare', args: { summary: 'Read source' } })
    return { status: 'complete', text: 'ack' }
  }, async cancel() {},
}, { native: native.native })
await runtime.delegation({ sourceInstanceId: 'root', request })
setTimeout(() => { throw new AggregateError(native.errors, 'Worker did not reach the link') }, 5000)
