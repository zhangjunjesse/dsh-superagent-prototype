/** Host-managed grants and the original authenticated transfer protocol share the same launch checks. */
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import { artifactIdentity, ArtifactReferenceSchema, repositoryHandoffError, repositoryPayloadPath,
  type ArtifactDeadline, type ArtifactReference, type HandoffFile } from './artifact-contract.ts'
import type { ProcessHost } from './runtime.ts'
import type { HandoffGroup, PullStorage, TaskFiles } from './task-files.ts'
import { delegationScanVersion } from './delegation-ingress.ts'

export interface MaterialConsumer {
  receiver: string
  ticketId: string
  assignmentId: string
}
/** Bound by the host. Project, lineage, operation and destination never come from tool arguments. */
export interface MaterialGrantAccess {
  listFinalizedArtifacts(consumer: MaterialConsumer): readonly ArtifactReference[]
  authorizeMaterialGrant(input: MaterialConsumer & { artifact: ArtifactReference; grantId?: string; writable?: boolean }): {
    grantId: string; immutablePath: string; readOnlyPath: string; copyMs: 0
  }
  resumeCopy(input: MaterialConsumer & { artifacts: ArtifactReference[]; check(): void; signal?: AbortSignal; deadline?: number }): Promise<HandoffFile[]>
}
export type MaterialHost = ProcessHost & { materialGrants?: MaterialGrantAccess }

export function resolveDirectMaterial(access: MaterialGrantAccess, consumer: MaterialConsumer, artifact: ArtifactReference,
  options: { grantId?: string; writable?: boolean } = {}) {
  if (repositoryPayloadPath(artifact.version.path)) throw new Error(repositoryHandoffError)
  const { instanceId, ticketId, assignmentId, version } = artifact
  const grant = access.authorizeMaterialGrant({ receiver: consumer.receiver, ticketId: consumer.ticketId,
    assignmentId: consumer.assignmentId, artifact: ArtifactReferenceSchema.parse({ instanceId, ticketId, assignmentId, version }),
    grantId: options.grantId, writable: options.writable === true })
  if (!grant || typeof grant.grantId !== 'string' || !grant.grantId || grant.copyMs !== 0
    || options.grantId !== undefined && grant.grantId !== options.grantId
    || grant.immutablePath !== grant.readOnlyPath || !isAbsolute(grant.readOnlyPath))
    throw new Error('这份资料的授权或原件位置无效，请重新核实。')
  return grant
}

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

/** Legacy transfer leases and pulls keep their original deadline. Only a writable
 * copy with fresh grants can start a new attempt against durable .part files. */
export function handoffWindow(store: Store, ticketId: string, assignmentId: string, manifest: string, check: () => void,
  pullId?: string, mode: 'persistent' | 'authorized-copy' = 'persistent') {
  const key = windows(JSON.stringify(pullId ? [ticketId, 'pull', pullId] : [ticketId, assignmentId]))
  const origin = performance.now()
  const fresh = mode === 'authorized-copy' && !pullId
  const window = store.atomic(() => {
    const raw = store.get(key), old = raw && transferWindow.parse(raw)
    if (old && (old.manifest !== manifest || (!pullId && old.assignmentId !== assignmentId) || old.ticketId !== ticketId))
      throw new Error('The original handoff manifest changed during recovery')
    const value = transferWindow.parse({ version: 1, ticketId, assignmentId, manifest, total: 600000, cleanup: 10000,
      started: old && !fresh ? old.started : Date.now(), elapsed: old && !fresh ? old.elapsed : 0, attempts: (old?.attempts ?? 0) + 1 })
    store.set(key, value)
    return value
  })
  const current = () => {
    const latest = store.get(key)
    if (latest?.attempts !== window.attempts || latest.manifest !== manifest) throw new Error('Artifact handoff attempt was superseded')
  }
  const prior = fresh ? 0 : Math.max(window.elapsed, Date.now() - window.started)
  const elapsed = () => Math.ceil(Math.max(prior + performance.now() - origin, Date.now() - window.started))
  const controller = new AbortController()
  const budget: ArtifactDeadline = {
    signal: controller.signal,
    remaining(cleanup = false) {
      if (!cleanup) {
        controller.signal.throwIfAborted()
        if (fresh) current()
        check()
      }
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
    store.atomic(() => {
      current()
      store.set(key, { ...window, elapsed: elapsed() })
    })
  } }
}

export async function receiveHandoff(store: Store, files: TaskFiles, host: MaterialHost, receiver: string,
  ticketId: string, assignmentId: string, artifacts: ArtifactReference[], checkCurrent: () => void, authorized: () => ArtifactReference[],
  register: (verify: () => void) => void,
  pull?: PullStorage & { activate(): Promise<void>; confirm(): Promise<void>; transferred(bytes: number): void }) {
  const check = () => {
    // The runtime returns the current ticket on success. A deferred check cannot guard a synchronous publication.
    const result: unknown = checkCurrent()
    if (result === false) throw new Error('当前任务已暂停或授权已失效，未交接文件。')
    if (result && typeof result === 'object' && 'then' in result && typeof result.then === 'function') {
      void Promise.resolve(result).catch(() => {})
      throw new Error('尚未确认当前任务的授权，未交接文件。')
    }
  }
  if (!artifacts.length) {
    register(() => {
      check()
      if (authorized().length) throw new Error('The handoff grant changed before delivery')
    })
    return []
  }
  const manifest = manifestDigest(artifacts)
  const access = host.materialGrants
  if (access !== undefined) {
    // Read-only pulls are resolved in MaterialFetch. Never downgrade a denied grant to a producer read.
    if (pull) throw new Error('只读资料请直接从已授权的版本读取。')
    const consumer = { receiver, ticketId, assignmentId }
    const confirm = () => {
      check()
      if (host.materialGrants !== access || manifestDigest(authorized()) !== manifest)
        throw new Error('本次交接的资料或授权已变更，请重新核实。')
    }
    confirm()
    const grantIds = artifacts.map(item => resolveDirectMaterial(access, consumer, item, { writable: true }).grantId)
    const { budget, finish } = handoffWindow(store, ticketId, assignmentId, manifest, confirm, undefined, 'authorized-copy')
    let delivered: HandoffFile[]
    try {
      const deadline = Date.now() + budget.remaining()
      delivered = await access.resumeCopy({ ...consumer, artifacts, check: () => { budget.remaining() },
        signal: budget.signal, deadline })
      budget.remaining()
    } finally { finish() }
    const batch = delivered[0]?.path.split('/')[1]
    const verify = () => {
      confirm()
      if (!batch || !/^[a-f0-9]{64}$/.test(batch) || manifestDigest(delivered) !== manifest || delivered.some(file => {
        const group = file.path.split('/')[2]
        return !group || !/^[a-f0-9]{64}$/.test(group) || file.path !== ['.handoff', batch, group, file.version.path].join('/')
      }))
        throw new Error('交接的文件与已授权的版本不一致，请重新核实。')
      for (const [i, file] of delivered.entries())
        resolveDirectMaterial(access, consumer, file, { grantId: grantIds[i], writable: true })
      confirm()
    }
    verify()
    register(() => {
      verify()
      files.assertMaterialized(ticketId, delivered, check)
      verify()
    })
    return delivered
  }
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
