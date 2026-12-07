import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { packageEntries } from './rsi-archive.mjs'
import { prepareMetricsRelease, verifyMetricsRelease } from './rsi-metrics-release.mjs'
import { packArchive } from './rsi-package.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const target = 'scripts/rsi-metrics.mjs'
const suite = 'scripts/rsi-metrics.test.mjs'
const read = name => readFileSync(join(import.meta.dirname, '..', name), 'utf8')
const source = read(target)
const makeFile = (path, content) => ({ path, content, sha256: sha(content) })
function request(originalSuite = read(suite)) {
  const old = source.replace('spent > units(maximum)', 'units(maximum) <= spent')
  const candidate = old.replace('units(maximum) <= spent', 'units(maximum) < spent')
  const files = [makeFile(target, old), makeFile(suite, originalSuite)]
  return { snapshot: { files, digest: sha(JSON.stringify(files.map(file => [file.path, file.sha256]))) },
    candidate, candidateDigest: sha(candidate), id: sha('observation'), workRef: 'work-18',
    ticketId: 'ticket-18', assignmentId: 'assignment-18' }
}

function archive(dir, stage, digest) {
  const folder = join(dir, stage)
  const names = readdirSync(folder).filter(name => name.endsWith('.tgz'))
  assert.equal(names.length, 1)
  const bytes = readFileSync(join(folder, names[0]))
  assert.equal(sha(bytes), digest)
  return packageEntries(bytes)
}

test('stages actual npm archives with one adopted byte change and reruns the original suite', () => {
  const input = request()
  const record = prepareMetricsRelease(input)
  assert.equal(record.kind, 'metrics-v1-trial')
  assert.equal(record.status, 'staged-for-trial')
  assert.equal(record.writtenArchive, undefined)
  assert.equal(read(target), source)
  assert.deepEqual(JSON.parse(readFileSync(join(record.dir, 'result.json'))), record)
  assert.equal(record.verification.status, 'passed')
  assert.equal(record.verification.tests, 10)
  assert.deepEqual(record.evidence, { id: input.id, workRef: input.workRef, ticketId: input.ticketId,
    assignmentId: input.assignmentId, sourceDigest: input.snapshot.digest, originalDigest: input.snapshot.files[0].sha256,
    candidateDigest: input.candidateDigest, testDigest: input.snapshot.files[1].sha256 })
  const before = archive(record.dir, 'before', record.baseArchive)
  const candidate = archive(record.dir, 'candidate', record.candidateArchive)
  assert.equal(before.size, record.before.count)
  assert.equal(candidate.size, record.candidate.count)
  assert.deepEqual([...candidate.keys()].sort(), [...before.keys()].sort())
  assert.deepEqual([...candidate.keys()].filter(path => !before.get(path).equals(candidate.get(path))), [target])
  assert.equal(before.get(target).toString(), input.snapshot.files[0].content)
  assert.equal(candidate.get(target).toString(), input.candidate)
  for (const stage of ['before', 'candidate']) {
    const entries = stage === 'before' ? before : candidate
    const hashes = [...entries.keys()].sort().map(name => [name, sha(entries.get(name))])
    assert.equal(sha(JSON.stringify(hashes)), record.transaction[stage])
  }
})

test('refuses mismatched byte receipts, unreviewed tests and an independently failing candidate', () => {
  const input = request()
  assert.throws(() => prepareMetricsRelease({ ...input, candidateDigest: sha('other') }), /candidate digest/i)
  assert.throws(() => prepareMetricsRelease({ ...input, snapshot: { ...input.snapshot, digest: sha('other') } }), /snapshot/i)
  assert.throws(() => prepareMetricsRelease(request(read(suite) + '\nthrow Error("unreviewed")')), /reviewed/i)
  const candidate = source.replace('spent > units(maximum)', 'spent === units(maximum)')
  assert.throws(() => prepareMetricsRelease({ ...input, candidate, candidateDigest: sha(candidate) }), /original tests failed/i)
})

test('rejects unrelated changes during npm archive preparation', t => {
  const input = request()
  const write = fs.writeFileSync
  let changed = false
  t.mock.method(fs, 'writeFileSync', function (path, contents, ...args) {
    const result = write(path, contents, ...args)
    if (path.toString().endsWith('rsi-metrics.mjs') && contents.toString() === input.candidate &&
        path.toString().includes('.artifacts')) {
      write(join(path, '../..', 'README.md'), 'unrelated edit')
      changed = true
    }
    return result
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => prepareMetricsRelease(input), /archive.*README\.md/i)
    assert.equal(changed, true)
    assert.equal(read(target), source)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

function readTrialArchive(dir, stage) {
  const folder = join(dir, stage)
  const name = readdirSync(folder).find(file => file.endsWith('.tgz'))
  return join(folder, name)
}

test('activation verifies both complete archives against a fresh checkout before returning the install bytes', () => {
  const input = request(read(suite).replaceAll('\r\n', '\n').replaceAll('\n', '\r\n'))
  const record = prepareMetricsRelease(input)
  const verified = verifyMetricsRelease(record)
  assert.deepEqual(verified.before, archive(record.dir, 'before', record.baseArchive))
  assert.deepEqual(verified.candidate, archive(record.dir, 'candidate', record.candidateArchive))
  const changed = structuredClone(record)
  changed.transaction.before = sha('unapproved tree')
  assert.throws(() => verifyMetricsRelease(changed), /tree/i)
  const candidate = readTrialArchive(record.dir, 'candidate')
  const originalArchive = readFileSync(candidate)
  writeFileSync(candidate, Buffer.concat([originalArchive, Buffer.from([0])]))
  assert.throws(() => verifyMetricsRelease(record), /archive digest/i)
})

function changeStagedFile(record, stage, name, bytes) {
  const entry = join(record.dir, 'source', name)
  writeFileSync(entry, bytes)
  const altered = readFileSync(packArchive(join(record.dir, 'source'), join(record.dir, 'altered-' + stage)))
  writeFileSync(readTrialArchive(record.dir, stage), altered)
  const files = packageEntries(altered)
  record[stage === 'before' ? 'baseArchive' : 'candidateArchive'] = sha(altered)
  record.transaction[stage] = sha(JSON.stringify([...files.keys()].sort().map(path => [path, sha(files.get(path))])))
}

test('activation rejects self-consistent archive receipts that change an unrelated file', () => {
  const input = request()
  const record = prepareMetricsRelease(input)
  const name = 'jarvis/dsh/index.mjs'
  const altered = read(name) + '\n// different package\n'
  writeFileSync(join(record.dir, 'source', target), input.snapshot.files[0].content)
  changeStagedFile(record, 'before', name, altered)
  writeFileSync(join(record.dir, 'source', target), input.candidate)
  changeStagedFile(record, 'candidate', name, altered)
  writeFileSync(join(record.dir, 'result.json'), JSON.stringify(record))
  assert.throws(() => verifyMetricsRelease(record), /archive changed: jarvis\/dsh\/index\.mjs/i)
})

test('activation independently pins the original module, the suite and the passing candidate', () => {
  const input = request()
  const record = prepareMetricsRelease(input)
  const suitePath = join(record.dir, 'original-suite.mjs')
  const foreign = input.snapshot.files[1].content + '\n// unreviewed\n'
  function changeSource(selected, content) {
    const files = input.snapshot.files.map(file => file.path === selected ? makeFile(selected, content) : file)
    record.evidence.sourceDigest = sha(JSON.stringify(files.map(file => [file.path, file.sha256])))
    record.verification.sourceDigest = record.evidence.sourceDigest
  }
  writeFileSync(suitePath, foreign)
  record.evidence.testDigest = record.verification.testDigest = sha(foreign)
  changeSource(suite, foreign)
  assert.throws(() => verifyMetricsRelease(record), /outside reviewed/i)
  writeFileSync(suitePath, input.snapshot.files[1].content)
  record.evidence.testDigest = record.verification.testDigest = input.snapshot.files[1].sha256
  const foreignOriginal = input.snapshot.files[0].content + '\n// different context\n'
  changeStagedFile(record, 'before', target, foreignOriginal)
  record.evidence.originalDigest = sha(foreignOriginal)
  changeSource(target, foreignOriginal)
  assert.throws(() => verifyMetricsRelease(record), /outside reviewed/i)
  const wrong = prepareMetricsRelease(input)
  const failing = source.replace('spent > units(maximum)', 'spent === units(maximum)')
  changeStagedFile(wrong, 'candidate', target, failing)
  wrong.evidence.candidateDigest = wrong.verification.candidateDigest = sha(failing)
  assert.throws(() => verifyMetricsRelease(wrong), /original tests failed/i)
})
