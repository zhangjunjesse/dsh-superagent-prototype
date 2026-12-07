import assert from 'node:assert/strict'
import { copyFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { available } from '../jarvis/process-runtime/native-host-fixture.mjs'
import { deliver } from './rsi-organization.fixture.mjs'
import { researchPackage } from './rsi-research.mjs'
import { controlledProposal } from './rsi-research.fixture.mjs'

for (const overbroad of [false, true]) {
  test(overbroad ? 'independent acceptance rejects a completed native ticket that would remove runtime files'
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
      propose: source => controlledProposal(source, request, overbroad) })
    assert.equal(result.status, overbroad ? 'failed' : 'applied', result.error ?? JSON.stringify(result.research))
    if (overbroad) {
      assert.match(result.error, /scope/)
      assert.equal(readFileSync(manifest, 'utf8'), old)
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
