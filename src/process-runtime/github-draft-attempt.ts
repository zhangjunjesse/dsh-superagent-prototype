/** Private single-use send authority. The operation and its external identity still belong to the original connection. */
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import { fingerprint } from '../jarvis-gateway/contracts.ts'
import { GithubDraftHopSchema, GithubDraftRequestSchema } from './github-draft-contract.ts'
import type { RemoteDraftRequest } from './github-draft-owner.ts'

const id = z.string().min(1).max(200)
export const DraftAttemptKey = z.object({ token: z.string().uuid(), operationId: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export const DraftPermitSchema = DraftAttemptKey.extend({
  hop: GithubDraftHopSchema.extend({ request: GithubDraftRequestSchema }),
  ownerInstanceId: id, repositoryId: z.number().int().positive().safe().optional(), generation: z.number().int().positive().safe(), phase: z.enum(['create', 'push']),
}).strict()
export type DraftPermit = z.infer<typeof DraftPermitSchema>
type Attempt = z.infer<typeof DraftAttemptKey>
type Hop = DraftPermit & { instanceId: string; revision: string }
type State = {
  schemaVersion: 1; version: number; updatedAt: string; operationId: string; token: string
  revokedAt?: string
  push?: { authority: Hop; issuedAt?: string }
  create?: { authority: Hop; issuedAt?: string }
}
const attempts = family<State>('process-runtime:github-draft-attempt:v2:')
const now = () => new Date().toISOString()

function current(store: Store, attempt: Attempt): State {
  const previous = store.get(attempts(attempt.token))
  if (previous && (previous.operationId !== attempt.operationId || previous.token !== attempt.token || previous.schemaVersion !== 1))
    throw new Error('草稿授权尝试与当前操作不符。')
  return { schemaVersion: 1, token: attempt.token, operationId: attempt.operationId, ...previous,
    version: (previous?.version ?? 0) + 1, updatedAt: now() }
}

/** Persist a tombstone even if the registration IPC is still in transit. An issued operation remains subject to reconciliation. */
export function revokeDraftAttempt(store: Store, input: unknown) {
  const attempt = DraftAttemptKey.parse(input)
  return store.atomic(() => {
    const state = current(store, attempt)
    if (!state.revokedAt) store.set(attempts(state.token), { ...state, revokedAt: state.updatedAt })
    return { revoked: true, token: state.token, operationId: state.operationId,
      issued: (['push', 'create'] as const).filter(phase => state[phase]?.issuedAt) }
  })
}

/** Every department validates its own live link in the same transaction as its registration. */
export function registerDraftPermit(store: Store, instanceId: string, input: unknown, revision: (permit: DraftPermit) => string) {
  const permit = DraftPermitSchema.parse(input)
  return store.atomic(() => {
    const state = current(store, permit)
    if (state.revokedAt) throw new Error('本次草稿授权已经撤销。')
    const authority = { ...permit, instanceId, revision: revision(permit) }, prior = state[permit.phase]
    if (prior && fingerprint(prior.authority) !== fingerprint(authority)) throw new Error('本次草稿授权的来源或修订已经改变。')
    if (!prior) store.set(attempts(state.token), { ...state, [permit.phase]: { authority } })
    return { registered: true, protocol: 2, instanceId, token: state.token, operationId: state.operationId, revision: authority.revision }
  })
}

/** Called in the owner's existing send transaction. No await is permitted between this CAS, commit and transport invocation. */
export function consumeDraftPermit(store: Store, instanceId: string, token: string, request: RemoteDraftRequest, phase: DraftPermit['phase'],
  revision: (permit: DraftPermit) => string, repositoryId?: number): void {
  const state = current(store, { token, operationId: request.operationId }), entry = state[phase]
  if (state.revokedAt || !entry || entry.issuedAt || entry.authority.repositoryId !== repositoryId || entry.authority.ownerInstanceId !== instanceId || entry.authority.instanceId !== instanceId)
    throw new Error('草稿发送资格已使用、已撤销或不属于此连接。')
  const { ticketId: _ticket, assignmentId: _assignment, ...candidate } = entry.authority.hop.request
  if (fingerprint({ ...candidate, operationId: state.operationId }) !== fingerprint(request) ||
    revision(entry.authority) !== entry.authority.revision) throw new Error('草稿发送资格与目标或当前授权不一致。')
  store.set(attempts(token), { ...state, [phase]: { ...entry, issuedAt: state.updatedAt } })
}
