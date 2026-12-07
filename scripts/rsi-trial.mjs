import assert from 'node:assert/strict'
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { researchPackage } from './rsi-research.mjs'
import { deliver } from './rsi-organization.fixture.mjs'
import { workerChannel } from './rsi-worker.mjs'

const [mode, file, ...extra] = process.argv.slice(2)
const live = mode === 'live'
assert.ok(!extra.length && ((mode === 'prepare' && !file) || ((mode === 'deliver' || live) && file)),
  'npm run rsi:trial -- prepare | deliver <reply.json> | live <new-channel-directory>')

async function scenario() {
  const clean = await researchPackage({ root: process.cwd() })
  assert.equal(clean.status, 'unchanged', clean.error)
  const root = mkdtempSync(resolve('.artifacts', 'rsi-trial-'))
  cpSync(join(clean.dir, 'before', 'package'), root, { recursive: true })
  const paths = [
    ['process-runtime/artifact-http', 'archive/view'],
    ['process-runtime/worker-catalog', 'archive'],
    ['operation-logs/operation-logs', 'reports/monthly'],
  ]
  const expected = []
  for (const [source, subdir] of paths) {
    const [area, name] = source.split('/')
    const base = join(root, 'jarvis', area, subdir, name)
    mkdirSync(dirname(base), { recursive: true })
    copyFileSync('jarvis/' + source + '.test.mjs', base + '.test.mjs')
    copyFileSync('jarvis/' + area + '/index.mjs', base + '.mjs')
    expected.push('jarvis/' + area + '/' + subdir + '/' + name + '.test.mjs')
  }
  const observed = await researchPackage({ root })
  assert.equal(observed.status, 'awaiting-authorization', observed.error)
  const request = observed.research.request
  assert.deepEqual(request.leaks, expected.sort())
  const relevant = request.files.filter(rule => request.leaks.some(path => path.startsWith(rule.replace(/^!/, '').split('/*')[0] + '/')))
  const prompt = request.text.slice(0, request.text.lastIndexOf('\n') + 1)
    + JSON.stringify({ id: request.id, leaks: request.leaks, files: relevant })
  writeFileSync(join(root, 'request.txt'), prompt)
  return { root, request, observed }
}

if (mode === 'prepare') {
  const { root, request } = await scenario()
  console.log(JSON.stringify({ input: join(root, 'request.txt'), id: request.id }))
} else {
  let reply
  if (!live) {
    assert.ok(statSync(file).isFile() && statSync(file).size <= 16384, 'Expected a small JSON reply')
    const bytes = readFileSync(file)
    assert.ok(bytes.length <= 16384 && isUtf8(bytes), 'Expected a UTF-8 reply up to 16 KiB')
    reply = bytes.toString('utf8')
  }
  const { root, request, observed } = await scenario()
  console.log(root)
  if (!live) assert.equal(JSON.parse(reply).id, request.id, 'Reply does not match the current package observation')
  test('deliver via the native development ticket', { timeout: live ? 380000 : 45000 }, async t => {
    const worker = live ? workerChannel(resolve(file), request) : undefined
    const result = await deliver(t, { root, request, worker, propose: live ? undefined : () => reply })
      .catch(error => {
        writeFileSync(join(root, 'delivery-error.txt'), error.stack)
        throw error
      })
    if (live) reply = worker.reply
    const proposal = JSON.parse(reply)
    const digest = createHash('sha256').update(reply).digest('hex')
    assert.equal(result.research.artifact.version.sha256, digest)
    assert.deepEqual(result.research.proposal, proposal)
    assert.equal(result.status, 'applied', result.error)
    assert.equal(result.candidate.runtime, observed.before.runtime)
    assert.deepEqual(result.health, observed.health)
    assert.deepEqual(result.candidate.leaks, [])
    const replay = JSON.parse(readFileSync(join(result.replay, 'result.json')))
    assert.equal(replay.status, 'unchanged')
    assert.equal(replay.baseArchive, result.candidateArchive)
    const rebuilt = JSON.parse(readFileSync(join(result.rebuilt, 'result.json')))
    assert.equal(rebuilt.dir, result.rebuilt)
    assert.equal(rebuilt.status, 'unchanged', rebuilt.error)
    assert.equal(rebuilt.baseArchive, result.candidateArchive)
    writeFileSync(join(root, 'verified.json'), JSON.stringify({
      observation: request.id, reply: digest, workRef: result.research.receipt.workRef,
      before: observed.before, after: rebuilt.before, archive: rebuilt.baseArchive,
    }, null, 2))
  })
}
