import { expect, it } from 'vitest'
import type { DelegationSnapshot } from '../src/process-runtime/delegation-contract.ts'
import { verifyResearchReceipt } from '../src/process-runtime/research-receipt.ts'

const sourceDigest = '1'.repeat(64)
const candidateDigest = '2'.repeat(64)
const testDigest = '3'.repeat(64)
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
