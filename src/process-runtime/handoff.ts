/** A launch shares one durable deadline across every producer, retry, checksum and cancellation. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import { artifactIdentity, type ArtifactDeadline, type ArtifactReference, type HandoffFile } from './artifact-contract.ts'
import type { ProcessHost } from './runtime.ts'
import type { HandoffGroup, PullStorage, TaskFiles } from './task-files.ts'
import { delegationScanVersion } from './delegation-ingress.ts'

/** Per-transfer memo of the decoded ticket only. Live capability, lifecycle,
 * grant, path and byte checks must still run on every call. */
export function handoffTicket(store: Store, id: string) {
  let cached: ReturnType<Store['tickets']['get']>, previous: string | undefined
  return () => {
    const revision = delegationScanVersion(store)
    if (revision === undefined || revision !== previous) {
      cached = store.tickets.get(id)
      previous = revision
    }
    return cached
  }
}

const transferWindow = z.object({
  version: z.literal(1), assignmentId: z.string().min(1), ticketId: z.string().min(1), manifest: z.string().regex(/^[a-f0-9]{64}$/),
  total: z.literal(600000), cleanup: z.literal(10000), started: z.number().int().nonnegative(), elapsed: z.number().int().nonnegative(),
  attempts: z.number().int().positive(),
}).strict()
const windows = family<z.infer<typeof transferWindow>>('process-runtime:handoff-window:')
export function manifestDigest(artifacts: ArtifactReference[]): string {
  const digest = createHash('sha256')
  for (const artifact of artifacts) digest.update(artifactIdentity(artifact)).update('\n')
  return digest.digest('hex')
}

/** The supervising effect owns the timer. A reconnect can consume only the balance of the first attempt. */
export function handoffWindow(store: Store, ticketId: string, assignmentId: string, manifest: string, check: () => void, pullId?: string) {
  const key = windows(JSON.stringify(pullId ? [ticketId, 'pull', pullId] : [ticketId, assignmentId]))
  const origin = performance.now()
  const window = store.atomic(() => {
    const raw = store.get(key), old = raw && transferWindow.parse(raw)
    if (old && (old.manifest !== manifest || (!pullId && old.assignmentId !== assignmentId) || old.ticketId !== ticketId))
      throw new Error('The original handoff manifest changed during recovery')
    const value = transferWindow.parse(old ? { ...old, assignmentId, attempts: old.attempts + 1 }
      : { version: 1, ticketId, assignmentId, manifest, started: Date.now(), total: 600000, elapsed: 0, cleanup: 10000, attempts: 1 })
    store.set(key, value)
    return value
  })
  const prior = Math.max(window.elapsed, Date.now() - window.started)
  const elapsed = () => Math.ceil(Math.max(prior + performance.now() - origin, Date.now() - window.started))
  const controller = new AbortController()
  const budget: ArtifactDeadline = {
    signal: controller.signal,
    remaining(cleanup = false) {
      if (!cleanup) { controller.signal.throwIfAborted(); check() }
      const left = window.total - elapsed() - (cleanup ? 0 : window.cleanup)
      if (left < 1 || Date.now() < window.started) throw new Error('Artifact handoff deadline exhausted or clock changed')
      return left
    },
  }
  const timer = setInterval(() => {
    try { budget.remaining() }
    catch (error) { clearInterval(timer); controller.abort(error) }
  }, 100)
  timer.unref()
  return { budget, finish() {
    clearInterval(timer)
    const latest = store.get(key)
    if (latest?.attempts !== window.attempts || latest.manifest !== manifest) throw new Error('Artifact handoff attempt was superseded')
    store.set(key, { ...window, elapsed: elapsed() })
  } }
}

export async function receiveHandoff(store: Store, files: TaskFiles, host: ProcessHost, receiver: string,
  ticketId: string, assignmentId: string, artifacts: ArtifactReference[], check: () => void, authorized: () => ArtifactReference[],
  register: (verify: () => void) => void,
  pull?: PullStorage & { activate(): Promise<void>; confirm(): Promise<void>; transferred(bytes: number): void }) {
  if (!artifacts.length) {
    register(() => {
      check()
      if (authorized().length) throw new Error('The handoff grant changed before delivery')
    })
    return []
  }
  const manifest = manifestDigest(artifacts)
  const { budget, finish } = handoffWindow(store, ticketId, assignmentId, manifest, check, pull?.stamp.id)
  const confirm = () => {
    budget.remaining()
    if (manifestDigest(authorized()) !== manifest) throw new Error('The current handoff grant changed')
    budget.remaining()
  }
  async function* producers(): AsyncGenerator<HandoffGroup> {
    const groups = new Map<string, ArtifactReference[]>()
    for (const artifact of artifacts) {
      const group = groups.get(artifact.instanceId) ?? []
      group.push(artifact); groups.set(artifact.instanceId, group)
    }
    for (const [producer, group] of groups) {
      confirm()
      const stamp = pull && { pull: pull.stamp }
      const first = { ticketId, assignmentId, ...stamp, artifact: group[0]!, offset: 0, limit: 262144 }
      const localOnly = producer === receiver && group.every(item => item.ticketId === ticketId)
      const lease = localOnly ? undefined : await host.beginArtifactBatch?.({ first, manifest: manifestDigest(group) }, budget)
      let released = false
      try {
        const read = async (input: Parameters<TaskFiles['read']>[0]) => {
          budget.remaining()
          if (pull) { await pull.confirm(); confirm() }
          const transfer = { ...input, ticketId, assignmentId, ...stamp }
          if (!localOnly && !lease && !host.readArtifact) throw new Error('The authenticated artifact transfer is unavailable')
          const chunk = localOnly ? files.read(transfer) : await (lease ? lease.read(transfer) : host.readArtifact!(transfer))
          if (pull) { pull.transferred(Buffer.byteLength(chunk.data, 'base64')); await pull.confirm(); confirm() }
          return chunk
        }
        yield { artifacts: group, read, grant: {
          assignmentId, check: () => { budget.remaining() },
          confirm: lease && (async () => {
            released = true
            await lease.close(true)
            confirm()
          }),
          verify: async artifact => {
            // EOF asks the real owner to recheck the fixed version without transferring its bytes again.
            const proof = await read({ artifact, offset: artifact.version.size, limit: 1 })
            if (proof.nextOffset !== null || proof.data !== '') throw new Error('Invalid artifact end-of-file proof')
            confirm()
          },
        } }
      } finally { if (!released) await lease?.close(false) }
    }
    confirm()
  }
  try {
    if (pull) { confirm(); await pull.activate(); confirm() }
    const delivered = new Map<string, HandoffFile>()
    for (const item of await files.materializeGroups(ticketId, producers(), confirm, pull)) delivered.set(artifactIdentity(item), item)
    confirm()
    if (pull) { await pull.confirm(); confirm() }
    const ordered = artifacts.map(item => delivered.get(artifactIdentity(item))!)
    register(() => {
      confirm()
      files.assertMaterialized(ticketId, ordered, () => { budget.remaining() }, pull)
      confirm()
    })
    return ordered
  } finally { finish() }
}
