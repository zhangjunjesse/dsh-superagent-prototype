import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { DelegationExecutor, type DelegationBinding } from '../src/process-runtime/delegation-executor.ts'
import { OriginalProcess } from '../src/process-runtime/original-runtime.ts'
import { GatewayLedger } from '../src/jarvis-gateway/ledger.ts'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'notice-scan-'))
  const path = join(dir, 'tickets.sqlite'), store = new Store(path), writer = new DatabaseSync(path)
  const ledger = new GatewayLedger(join(dir, 'ledger.sqlite'), { deploymentId: 'root', principalId: 'user' })
  onTestFinished(() => { ledger.close(); writer.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const delegated: DelegationExecutor = Object.assign(Object.create(DelegationExecutor.prototype), { store, config: { instanceId: 'root' } })
  const open = (): OriginalProcess => Object.assign(Object.create(OriginalProcess.prototype), {
    runtime: { store }, delegated, ledger, departments: { forTicket: () => [] },
  })
  const link = (id: string) => ledger['saveWork']({ workRef: id, ticketId: id, commandId: id, conversationId: 'chat', title: id, revision: 1 })
  link('one')
  const name = 'process-delegation:out:legacy'
  const row: DelegationBinding = {
    request: { delegationId: 'd', parentTicketId: 'one', parentAssignmentId: 'a', parentDecisionId: 'decision', targetInstanceId: 'child',
      operation: 'submit', commandId: 'submit', tools: ['read'], path: ['root'] }, commands: {},
    snapshot: { delegationId: 'd', parentTicketId: 'one', parentAssignmentId: 'a', childInstanceId: 'child', status: 'running',
      ticketId: 'two', assignmentId: 'b', receipts: {}, lineage: [{ delegationId: 'd', parentInstanceId: 'root',
        parentTicketId: 'one', parentAssignmentId: 'a', parentDecisionId: 'decision', childInstanceId: 'child',
        childTicketId: 'two', childAssignmentId: 'b', childDecisionId: 'child-decision',
        tools: ['read'], scope: 'read', strength: 'explicit', assignment: 'read' }] },
  }
  store.db.prepare('INSERT INTO ticket VALUES (?,?)').run('one', JSON.stringify({ id: 'one', assignments: [{ id: 'a' }] }))
  store.set(name, row)
  return { store, writer, ledger, open, delegated, name, row, link }
}

it('preserves legacy binding keys, excludes other assignments and avoids unrelated history after index recovery', () => {
  const { store, delegated, row, name } = fixture()
  store.set(name + '-old', { ...row, request: { ...row.request, parentAssignmentId: 'old' } })
  expect(delegated.results('one')).toEqual([row.snapshot])
  const keys = vi.spyOn(store, 'keys')
  expect(delegated['entriesFor']('one', 'a')).toEqual([{ name, row }])
  expect(delegated['entriesFor']('local', 'assignment')).toEqual([])
  expect(delegated.workerDecisions('one')).toEqual([])
  expect(delegated.artifactLineages('local')).toEqual([])
  expect(delegated.decisionLineages('local')).toEqual([])
  expect(keys).not.toHaveBeenCalled()
})

it('only skips committed empty tickets, rechecks independent links and restarts, and rejects changed grants', () => {
  const { store, writer, open, row, name, link } = fixture()
  const owner = open(), scan = vi.spyOn(owner, 'departmentWaitsForTicket')
  owner.reconcileDepartmentNotices()
  owner.reconcileDepartmentNotices()
  expect(scan).toHaveBeenCalledTimes(1)
  link('new')
  owner.reconcileDepartmentNotices()
  expect(scan.mock.calls).toEqual([['one'], ['new']])
  const fresh = open(), freshScan = vi.spyOn(fresh, 'departmentWaitsForTicket')
  fresh.reconcileDepartmentNotices()
  expect(freshScan).toHaveBeenCalledTimes(2)
  expect(() => store.atomic(() => {
    store.delete(name)
    owner.reconcileDepartmentNotices()
    throw new Error('rollback')
  })).toThrow('rollback')
  owner.reconcileDepartmentNotices()
  expect(scan).toHaveBeenCalledTimes(6)
  writer.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify({ ...row, request: { ...row.request, tools: [] } }), name)
  expect(() => owner.reconcileDepartmentNotices()).toThrow(/grant/)
  expect(() => owner.reconcileDepartmentNotices()).toThrow(/grant/)
})

it('retries failed delivery and lets the ledger deduplicate live waits until withdrawal', () => {
  const { store, ledger, open, row, name } = fixture()
  const owner = open()
  owner.reconcileDepartmentNotices()
  row.snapshot!.departmentWaits = [{ id: 'wait', ownerInstanceId: 'child', ownerOrganizationName: 'Child', ticketId: 'two',
    assignmentId: 'b', decisionId: 'child-decision', reviewId: 'review', responsibility: 'test', requiredTools: ['read'],
    instructions: 'test', summary: 'needed', at: new Date().toISOString() }]
  store.set(name, row)
  const deliver = vi.spyOn(ledger, 'receiveEvent').mockImplementationOnce(() => { throw new Error('busy') })
  expect(() => owner.reconcileDepartmentNotices()).toThrow('busy')
  owner.reconcileDepartmentNotices()
  owner.reconcileDepartmentNotices()
  store.delete(name)
  owner.reconcileDepartmentNotices()
  expect(deliver).toHaveBeenCalledTimes(3)
  expect(ledger.eventPage('chat', 0, 50).items).toHaveLength(1)
})
