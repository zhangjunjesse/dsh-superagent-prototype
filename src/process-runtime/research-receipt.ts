import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { family } from '../kv.ts'
import { verifiedDelegationArtifacts, type DelegationSnapshot } from './delegation-contract.ts'
import type { ResearchRepair, ResearchVerdict } from './research-verification.ts'

export type AutomaticRepair = ResearchRepair & { rejectedAt: string; reason: string }
export interface ResearchRejection {
  at: string; reason: string; candidateDigest?: string; repair?: ResearchRepair; automatic?: 'attempted' | 'applied'
}

export function verifyAppliedRepair(content: string, proof: AutomaticRepair, failure?: ResearchRejection): void {
  const { rejectedAt, reason, ...repair } = proof
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  if (failure?.automatic !== 'applied' || failure.at !== rejectedAt || failure.reason !== reason ||
    failure.candidateDigest !== repair.baseDigest || !isDeepStrictEqual(failure.repair, repair) ||
    sha(content) !== repair.candidateDigest || !content.includes(repair.to) ||
    content.indexOf(repair.to) !== content.lastIndexOf(repair.to) ||
    sha(content.replace(repair.to, () => repair.from)) !== repair.baseDigest)
    throw new Error('Automatic repair does not match the rejected and delivered versions')
}
export type ResearchReceipt = Extract<ResearchVerdict, { status: 'passed' }> & {
  ticketId: string; assignmentId: string; autoRepair?: AutomaticRepair
}
export function hasAutoRepairGrant(text: string): boolean {
  const markers = text.split(/\r?\n/).filter(line => line.startsWith('[RSI-AUTO-REPAIR/'))
  return markers.length === 1 && markers[0] === '[RSI-AUTO-REPAIR/metrics-v1]'
}
export const researchReceipts = family<ResearchReceipt, [string]>('process-runtime:research-verification:')

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const receiptSchema = z.strictObject({
  status: z.literal('passed'), ticketId: z.string().min(1), assignmentId: z.string().min(1),
  tests: z.literal(10), sourceDigest: digest, candidateDigest: digest, testDigest: digest,
  started: z.iso.datetime(), finished: z.iso.datetime(),
  autoRepair: z.strictObject({
    baseDigest: digest, candidateDigest: digest, from: z.string().min(1), to: z.string().min(1),
    rejectedAt: z.iso.datetime(), reason: z.string().startsWith('Original tests failed: '),
  }).optional(),
})

/** Check machine evidence from the current child, never a success claim in a model summary. */
export function verifyResearchReceipt(text: string, snapshot?: DelegationSnapshot): ResearchReceipt | undefined {
  if (!text.startsWith('[RSI-RESEARCH/') || !text.includes('[RSI-SOURCE/')) return
  const lines = text.split('\n')
  if (!lines.includes('[RSI-VERIFY/metrics-v1]') || snapshot?.status !== 'completed' || snapshot.childInstanceId !== 'development')
    throw new Error('Research completion requires an authorized verified development result')
  const proof = receiptSchema.parse(snapshot.researchVerification)
  const repair = proof.autoRepair
  if (repair && (!hasAutoRepairGrant(text) || repair.candidateDigest !== proof.candidateDigest ||
    repair.baseDigest === proof.candidateDigest || repair.from === repair.to ||
    Date.parse(repair.rejectedAt) > Date.parse(proof.started))) throw new Error('Invalid automatic repair evidence')
  const artifacts = verifiedDelegationArtifacts(snapshot)
  const [artifact] = artifacts
  if (proof.ticketId !== snapshot.ticketId || proof.assignmentId !== snapshot.assignmentId ||
    Date.parse(proof.finished) < Date.parse(proof.started) ||
    !lines.includes('[RSI-SOURCE/' + proof.sourceDigest + ']') ||
    !lines.includes('scripts/rsi-metrics.test.mjs SHA-256 ' + proof.testDigest) ||
    artifacts.length !== 1 || artifact?.instanceId !== snapshot.childInstanceId ||
    artifact.ticketId !== proof.ticketId || artifact.assignmentId !== proof.assignmentId ||
    artifact.version?.path !== 'rsi-metrics.mjs' || artifact.version.sha256 !== proof.candidateDigest)
    throw new Error('Research verification does not match the authorized sources and delivered candidate')
  return proof
}
