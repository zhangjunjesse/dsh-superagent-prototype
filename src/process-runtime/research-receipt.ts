import { z } from 'zod'
import { family } from '../kv.ts'
import { verifiedDelegationArtifacts, type DelegationSnapshot } from './delegation-contract.ts'
import type { ResearchVerdict } from './research-verification.ts'

export type ResearchReceipt = Extract<ResearchVerdict, { status: 'passed' }> & { ticketId: string; assignmentId: string }
export const researchReceipts = family<ResearchReceipt, [string]>('process-runtime:research-verification:')

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const receiptSchema = z.strictObject({
  status: z.literal('passed'), ticketId: z.string().min(1), assignmentId: z.string().min(1),
  tests: z.literal(10), sourceDigest: digest, candidateDigest: digest, testDigest: digest,
  started: z.iso.datetime(), finished: z.iso.datetime(),
})

/** Check machine evidence from the current child, never a success claim in a model summary. */
export function verifyResearchReceipt(text: string, snapshot?: DelegationSnapshot): ResearchReceipt | undefined {
  if (!text.startsWith('[RSI-RESEARCH/') || !text.includes('[RSI-SOURCE/')) return
  const lines = text.split('\n')
  if (!lines.includes('[RSI-VERIFY/metrics-v1]') || snapshot?.status !== 'completed' || snapshot.childInstanceId !== 'development')
    throw new Error('Research completion requires an authorized verified development result')
  const proof = receiptSchema.parse(snapshot.researchVerification)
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
