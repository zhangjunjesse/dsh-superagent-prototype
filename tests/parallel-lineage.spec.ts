/** Validate the actual delegation snapshot composer and the independent receiving-side checks. */
import { expect, it } from 'vitest'
import {
  currentDelegationTree, verifiedCurrentLineages, verifiedDepartmentWaits, verifiedGithubDraftReceipt, verifiedGithubDraftFileCheck,
  type DelegationLink, type DelegationSnapshot, type DepartmentWait,
} from '../src/process-runtime/delegation-contract.ts'

function snapshot(parent: string, child: string, status: DelegationSnapshot['status'] = 'running'): DelegationSnapshot {
  const link: DelegationLink = {
    delegationId: parent + '-' + child, parentInstanceId: parent, childInstanceId: child,
    parentTicketId: parent + '-ticket', childTicketId: child + '-ticket',
    parentAssignmentId: parent + '-assignment', childAssignmentId: child + '-assignment',
    parentDecisionId: parent + '-decision', childDecisionId: child + '-decision',
    tools: ['read'], scope: 'Inspect result', strength: 'explicit', assignment: 'Review the assigned change',
  }
  return { delegationId: link.delegationId, parentTicketId: link.parentTicketId, parentAssignmentId: link.parentAssignmentId,
    childInstanceId: child, ticketId: link.childTicketId, assignmentId: link.childAssignmentId, status, receipts: {}, lineage: [link] }
}

function wait(id: string): DepartmentWait {
  return { id, ownerInstanceId: id, ownerOrganizationName: id, ticketId: id + '-ticket', assignmentId: id + '-assignment',
    decisionId: id + '-decision', reviewId: 'review', responsibility: 'Audit evidence', requiredTools: ['read'],
    instructions: 'Inspect files', summary: 'Missing auditor', at: '2026-12-18T08:30:00.000Z' }
}

function tree() {
  const root = snapshot('root', 'management'), qa = snapshot('management', 'qa'), review = snapshot('management', 'review')
  const nested = currentDelegationTree(review, [snapshot('review', 'ui'), snapshot('review', 'audit')])
  return { ...root, ...currentDelegationTree(root, [qa, { ...review, ...nested }]), departmentWaits: [wait('qa'), wait('audit')] }
}

it('accepts current wait, draft and check evidence on independent nested branches with no repeated prefix', () => {
  const result = tree()
  expect(result.parallelLinks?.map(link => link.childInstanceId)).toEqual(['review', 'ui', 'audit'])
  expect(verifiedCurrentLineages(result).map(path => path.map(link => link.childInstanceId))).toEqual([
    ['management', 'qa'], ['management', 'review', 'ui'], ['management', 'review', 'audit'],
  ])
  expect(verifiedDepartmentWaits(result)).toEqual(result.departmentWaits)
  const receipt = { repository: 'example/project', head: 'tickets/button', base: 'main', candidateSha: 'b'.repeat(40),
    baseSha: 'a'.repeat(40), observedBaseSha: 'a'.repeat(40), operationId: '5becaa8b597e094235e18ed9c3f8d26d3c2390941cffc18191422309818138a8',
    url: 'https://github.com/example/project/pull/27', number: 27, draft: true as const }
  const draft = { instanceId: 'ui', ticketId: 'ui-ticket', assignmentId: 'ui-assignment', receipt }
  const check = { instanceId: 'audit', ticketId: 'audit-ticket', assignmentId: 'audit-assignment', receipt, path: 'result', blobSha: 'c'.repeat(40), bytes: 5 }
  expect(verifiedGithubDraftReceipt({ ...result, githubDraftReceipt: draft })).toEqual(draft)
  expect(verifiedGithubDraftFileCheck({ ...result, githubDraftFileVerification: check })).toEqual(check)
  expect(() => verifiedGithubDraftReceipt({ ...result, githubDraftReceipt: { ...draft, assignmentId: 'replaced' } })).toThrow()
  expect(() => verifiedGithubDraftFileCheck({ ...result, githubDraftFileVerification: { ...check, instanceId: 'qa' } })).toThrow()
})

it('never borrows authority from another ticket, stale assignment, cycle, widened grant or historical result path', () => {
  const result = tree()
  for (const change of [{ parentTicketId: 'other' }, { parentAssignmentId: 'old' }, { parentDecisionId: 'superseded' },
    { parentInstanceId: 'unrelated' }, { childInstanceId: 'root' }, { childInstanceId: 'qa' }, { tools: ['write' as const] }]) {
    const parallelLinks = result.parallelLinks!.map((link, index) => index === 0 ? { ...link, ...change } : link)
    expect(() => verifiedDepartmentWaits({ ...result, parallelLinks })).toThrow()
  }
  const artifactLineages = verifiedCurrentLineages(result)
  expect(() => verifiedDepartmentWaits({ ...result, parallelLinks: undefined, artifactLineages })).toThrow()
  expect(() => verifiedDepartmentWaits({ ...result, departmentWaits: [{ ...wait('audit'), assignmentId: 'old' }] })).toThrow()
})

it('keeps single-target shape and exposes a bound sibling while the other child has no ticket yet', () => {
  const root = snapshot('root', 'management'), qa = snapshot('management', 'qa')
  const single = currentDelegationTree(root, [qa])
  expect(single).toEqual({ lineage: [...root.lineage!, ...qa.lineage!] })
  const pending = { ...snapshot('management', 'review', 'pending'), ticketId: undefined, assignmentId: undefined, lineage: undefined }
  expect(currentDelegationTree(root, [pending, qa])).toEqual(single)
  expect(verifiedCurrentLineages({ ...root, lineage: undefined })).toEqual([])
})
