import assert from 'node:assert/strict'
import { copyFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { available } from '../jarvis/process-runtime/native-host-fixture.mjs'
import { deliver } from './rsi-organization.fixture.mjs'
import { researchPackage } from './rsi-research.mjs'
import { controlledProposal } from './rsi-research.fixture.mjs'

for (const mode of ['accept', 'reject', 'revise']) {
  const overbroad = mode !== 'accept'
  test(mode === 'revise' ? 'a rejected completed ticket requires fresh authorization and delivers a distinct revision once'
    : overbroad ? 'independent acceptance rejects a completed native ticket that would remove runtime files'
    : 'an authorized observation reaches native development once, survives replay and passes independent acceptance',
  { timeout: 49000 }, async t => {
    assert.ok(available, 'Set JARVIS_DSH_PACKAGE to the installed DSH package')
    const clean = await researchPackage({ root: process.cwd(), gateway: { origin: () => assert.fail('clean package requested work') } })
    assert.equal(clean.status, 'unchanged', clean.error)
    const root = mkdtempSync(resolve('.artifacts', 'rsi-native-'))
    t.diagnostic(root)
    cpSync(join(clean.dir, 'before', 'package'), root, { recursive: true })
    const manifest = join(root, 'package.json')
    const good = readFileSync(manifest, 'utf8')
    const old = good.replace('!jarvis/dsh/**/*.test.mjs', '!jarvis/dsh/*.test.mjs')
    assert.notEqual(old, good)
    writeFileSync(manifest, old)
    const leaked = ['desktop-entry/client', 'desktop-entry/desktop-entry-host', 'desktop-entry/model-host',
      'desktop-entry/model-host-official', 'panel/client'].map(name => 'jarvis/dsh/' + name + '.test.mjs')
    for (const path of leaked) copyFileSync(path, join(root, path))
    const observation = await researchPackage({ root })
    assert.equal(observation.status, 'awaiting-authorization', observation.error)
    const request = observation.research.request
    assert.deepEqual(request.leaks, leaked.sort())
    const result = await deliver(t, { root, request, resume: overbroad,
      afterDelivery: mode !== 'revise' ? undefined : async ({ result, options, startTurn, respond, manager, settle, errors }) => {
        assert.equal(result.status, 'failed')
        assert.match(result.error, /scope/)
        assert.equal(readFileSync(manifest, 'utf8'), old)
        const observed = await researchPackage({ root })
        assert.equal(observed.status, 'awaiting-authorization')
        const next = observed.research.request
        assert.equal(next.id, request.id)
        assert.equal(next.revision?.workRef, result.research.receipt.workRef)
        assert.equal(next.revision.sha256, result.research.artifact.version.sha256)
        assert.match(next.revision.reason, /scope/)
        assert.notEqual(next.text, request.text)
        const stale = await researchPackage({ ...options, apply: true })
        assert.match(stale.error, /authorization/)
        assert.equal((await manager.state('development')).tickets.length, 1)
        respond(next, source => controlledProposal(source, next, false))
        startTurn('authorize-revision', next.text)
        const queued = await researchPackage(options)
        assert.equal(queued.research.receipt.status, 'queued', queued.error)
        assert.notEqual(queued.research.receipt.workRef, next.revision.workRef)
        // As for the original submission, do not block the host's admission
        // RPC with a synchronous repack. Charge admission to the same 15 s.
        const started = Date.now()
        const trigger = 'jarvis:' + queued.research.receipt.commandId
        let revision
        for (;;) {
          const parent = (await manager.state('root')).tickets.find(ticket => ticket.origin.triggerId === trigger)
          if (parent) {
            revision = (await manager.state('development')).tickets.find(ticket => {
              const binding = ticket.mandate?.basis?.delegation
              return binding?.parentInstanceId === 'root' && binding.parentTicketId === parent.id &&
                binding.parentDecisionId === parent.decisionId && binding.parentAssignmentId === parent.assignments.at(-1)?.id
            })
          }
          assert.ok(Date.now() - started < 10000, 'Development did not receive the authorized revision')
          if (revision) break
          await delay(150)
        }
        assert.notEqual(revision.id, result.research.artifact.ticketId)
        startTurn('resume-revision', next.text)
        const fixed = await researchPackage({ ...options, apply: true, waitMs: 15000 - (Date.now() - started) })
        assert.equal(fixed.status, 'applied', fixed.error)
        assert.equal(fixed.research.artifact.ticketId, revision.id)
        assert.equal(fixed.research.receipt.workRef, queued.research.receipt.workRef)
        assert.notEqual(fixed.research.artifact.version.sha256, next.revision.sha256)
        assert.equal(readFileSync(manifest, 'utf8'), good)
        assert.deepEqual(fixed.candidate.leaks, [])
        await settle()
        const states = await Promise.all(['root', 'development'].map(org => manager.state(org)))
        writeFileSync(join(root, 'revision-result.json'), JSON.stringify({ observed, queued, fixed, states, errors }, null, 2))
        for (const state of states) {
          assert.equal(state.tickets.length, 2)
          assert.ok(state.tickets.every(ticket => ticket.ended?.outcome === 'completed'))
        }
        for (const error of errors) {
          assert.ok(states[1].tickets.some(ticket => error.session === 'worker-' + ticket.id))
          assert.equal(error.message, 'Ticket ended; new work needs a new authorized ticket')
        }
      },
      propose: source => controlledProposal(source, request, overbroad) })
    assert.equal(result.status, overbroad ? 'failed' : 'applied', result.error ?? JSON.stringify(result.research))
    if (overbroad) {
      assert.match(result.error, /scope/)
      assert.equal(readFileSync(manifest, 'utf8'), mode === 'revise' ? good : old)
      assert.equal(JSON.parse(readFileSync(join(result.dir, 'active.json'))), 'before')
      return
    }
    assert.equal(readFileSync(manifest, 'utf8'), good)
    assert.equal(result.candidate.runtime, clean.before.runtime)
    assert.deepEqual(result.health, clean.health)
    assert.deepEqual(result.candidate.leaks, [])
    const replay = JSON.parse(readFileSync(join(result.replay, 'result.json')))
    assert.equal(replay.status, 'unchanged')
    assert.equal(replay.baseArchive, result.candidateArchive)
    assert.equal(replay.baseArchive, clean.baseArchive)
  })
}
