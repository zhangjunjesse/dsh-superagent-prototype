import { expect, it } from 'vitest'
import type { DelegationSnapshot } from '../src/process-runtime/delegation-contract.ts'
import { createHash } from 'node:crypto'
import { verifyAppliedRepair, verifyResearchReceipt } from '../src/process-runtime/research-receipt.ts'

const sourceDigest = '1'.repeat(64)
const candidateDigest = '2'.repeat(64)
const testDigest = '3'.repeat(64)

it('reconstructs the rejected bytes from the registered revision and checks its recorded rejection', () => {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  const base = 'x < y', final = 'x > y'
  const repair = {baseDigest:hash(base), candidateDigest:hash(final), from:'<', to:'>'}
  const at = '2026-12-07T00:59:59.000Z', reason = 'Original tests failed: 1/10 | not ok 5 - boundary'
  const applied = {...repair,rejectedAt:at,reason}
  const failure = {at,reason,repair,automatic:'applied' as const,candidateDigest:repair.baseDigest}
  expect(() => verifyAppliedRepair(final,applied,failure)).not.toThrow()
  expect(() => verifyAppliedRepair(final,applied,undefined)).toThrow()
  expect(() => verifyAppliedRepair(final,applied,{...failure,automatic:'attempted'})).toThrow()
  expect(() => verifyAppliedRepair(final,applied,{...failure,reason:'unrelated'})).toThrow()
  expect(() => verifyAppliedRepair('z > y',applied,failure)).toThrow()
  const invented = {...repair,baseDigest:hash('different')}
  expect(() => verifyAppliedRepair(final,{...applied,...invented},{...failure,repair:invented,candidateDigest:invented.baseDigest})).toThrow()
})
const text = ['[RSI-RESEARCH/' + '4'.repeat(64) + ']', '[RSI-SOURCE/' + sourceDigest + ']',
  '[RSI-VERIFY/metrics-v1]', 'scripts/rsi-metrics.test.mjs SHA-256 ' + testDigest].join('\n')
const proof = { status: 'passed' as const, ticketId: 'child', assignmentId: 'attempt', tests: 10,
  started: '2026-12-07T01:00:00.000Z', finished: '2026-12-07T01:00:02.000Z', sourceDigest, candidateDigest, testDigest }
const path = 'rsi-metrics.mjs'
const url = '/jarvis/api/system/development/artifacts/child/@version/attempt/' + candidateDigest + '/' + path
const artifact = { instanceId: 'development', ticketId: 'child', assignmentId: 'attempt', title: 'candidate',
  version: { path, sha256: candidateDigest, size: 9000 }, url, downloadUrl:url+'?download=1' }
const complete: DelegationSnapshot = { delegationId:'job', parentTicketId:'root-ticket', parentAssignmentId:'work',
  ticketId:'child', assignmentId:'attempt', childInstanceId:'development', status:'completed',
  receipts:{}, summary:'passed', artifacts:[artifact], researchVerification:proof }

it('requires explicit authority and an earlier rejection for the auto-repaired version', () => {
  const grant = text + '\n[RSI-AUTO-REPAIR/metrics-v1]'
  const repair = {baseDigest:'5'.repeat(64),candidateDigest,from:'spent < units(maximum)',to:'spent > units(maximum)',
    rejectedAt:'2026-12-07T00:59:59.000Z',reason:'Original tests failed: 1/10 | not ok 5 - boundary'}
  const check = (message:string, autoRepair = repair) => verifyResearchReceipt(message, {...complete,researchVerification:{...proof,autoRepair}})
  expect(check(grant)).toEqual({...proof,autoRepair:repair})
  expect(() => check(text)).toThrow()
  expect(() => check(grant + '\n[RSI-AUTO-REPAIR/metrics-v1]')).toThrow()
  for (const change of [{candidateDigest:testDigest},{baseDigest:candidateDigest},{rejectedAt:proof.finished},{from:repair.to},{reason:''}])
    expect(() => check(grant,{...repair,...change})).toThrow()
})

it('requires the original authorized child candidate and a matching execution receipt before parent acceptance', () => {
  expect(verifyResearchReceipt(text,complete)).toEqual(proof)
  for (const wrong of [undefined, {...complete,researchVerification:undefined}, {...complete,artifacts:[]},
    {...complete,artifacts:[artifact,artifact]}, {...complete,assignmentId:'another'}, {...complete,ticketId:'another'}]) {
    expect(()=>verifyResearchReceipt(text,wrong)).toThrow()
  }
  for (const change of [{tests:9}, {assignmentId:'old'}, {ticketId:'other'}, {candidateDigest:testDigest},
    {sourceDigest:testDigest}, {testDigest:sourceDigest}, {finished:'invalid'}, {started:'2027-01-01T00:00:00.000Z'}]) {
    expect(()=>verifyResearchReceipt(text,{...complete,researchVerification:{...proof,...change}})).toThrow()
  }
  expect(()=>verifyResearchReceipt(text.replace('[RSI-VERIFY/metrics-v1]',''),complete)).toThrow()
  expect(verifyResearchReceipt('ordinary work',undefined)).toBeUndefined()
})
