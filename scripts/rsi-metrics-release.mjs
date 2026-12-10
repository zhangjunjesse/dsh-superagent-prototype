import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { verifyResearchCandidate } from '../lib/process-runtime.js'
import { packageEntries } from './rsi-archive.mjs'
import { packArchive } from './rsi-package.mjs'

const checkout = dirname(import.meta.dirname)
const target = 'scripts/rsi-metrics.mjs'
const suiteName = 'scripts/rsi-metrics.test.mjs'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function trustedPackage(dir) {
  const cli = process.env.npm_execpath ?? ''
  assert.ok(isAbsolute(cli) && basename(cli) === 'npm-cli.js', 'Run via npm with an installed npm CLI')
  const bytes = readFileSync(packArchive(checkout, dir))
  const entries = packageEntries(bytes)
  assert.ok(entries.has(target), 'Trusted package lacks the metrics entry point')
  return { entries, digest: sha(bytes) }
}

function checkTree(files, trusted, metricsDigest) {
  assert.equal(files.size, trusted.size, 'Archive file count changed')
  const hashes = []
  for (const name of [...trusted.keys()].sort()) {
    const actual = files.get(name)
    assert.ok(actual, 'Archive missing: ' + name)
    const digest = sha(actual)
    assert.ok(name === target ? digest === metricsDigest : actual.equals(trusted.get(name)), 'Archive changed: ' + name)
    hashes.push([name, digest])
  }
  return sha(JSON.stringify(hashes))
}

function checkedArchive(source, dir, trusted, metricsDigest) {
  const bytes = readFileSync(packArchive(source, dir))
  const files = packageEntries(bytes)
  return { archive: sha(bytes), count: files.size, tree: checkTree(files, trusted, metricsDigest) }
}

function evidenceFile(path, limit) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= limit && realpathSync(path) === path, 'Unexpected evidence file')
  return readFileSync(path)
}

function verifiedStage(record, stage, trusted) {
  const dir = join(record.dir, stage)
  assert.equal(realpathSync(dir), dir, 'Unexpected staged archive directory')
  const names = readdirSync(dir).filter(name => name.endsWith('.tgz'))
  assert.equal(names.length, 1, 'Expected one staged archive')
  const bytes = evidenceFile(join(dir, names[0]), 128 * 1024 * 1024)
  const before = stage === 'before'
  assert.equal(sha(bytes), before ? record.baseArchive : record.candidateArchive, 'Staged archive digest differs')
  const files = packageEntries(bytes)
  assert.equal(files.size, record[stage].count, 'Staged file count differs')
  const tree = checkTree(files, trusted, before ? record.evidence.originalDigest : record.evidence.candidateDigest)
  assert.equal(tree, record.transaction[stage], 'Staged tree differs')
  return files
}

/** Check staged evidence against this product and return the bytes that may be installed. */
export function verifyMetricsRelease(record) {
  assert.equal(record.kind, 'metrics-v1-trial')
  assert.equal(record.status, 'staged-for-trial')
  assert.equal(dirname(record.dir), join(checkout, '.artifacts'), 'Unexpected staged release directory')
  assert.match(basename(record.dir), /^rsi-metrics-release-[\w-]{6}$/)
  assert.equal(realpathSync(record.dir), record.dir)
  const temp = mkdtempSync(join(tmpdir(), 'rsi-release-check-'))
  try {
    const trusted = trustedPackage(join(temp, 'package'))
    assert.equal(trusted.digest, record.trustedArchive, 'Current trusted package differs from staged reference')
    const before = verifiedStage(record, 'before', trusted.entries)
    const candidate = verifiedStage(record, 'candidate', trusted.entries)
    let suite
    try {
      suite = evidenceFile(join(record.dir, 'original-suite.mjs'), 128 * 1024)
    } catch (error) {
      // Older receipts omitted the suite. The checkout can supply it only at the exact recorded digest.
      if (error.code !== 'ENOENT') throw error
      suite = readFileSync(join(checkout, suiteName))
    }
    assert.equal(sha(suite), record.evidence.testDigest, 'Original test digest differs')
    const files = [[target, before.get(target)], [suiteName, suite]].map(([path, bytes]) =>
      ({ path, content: bytes.toString('utf8'), sha256: sha(bytes) }))
    const snapshot = { files, digest: record.evidence.sourceDigest }
    const verdict = verifyResearchCandidate(snapshot, candidate.get(target))
    assert.equal(verdict.status, 'passed', verdict.reason)
    for (const key of ['status', 'sourceDigest', 'candidateDigest', 'testDigest', 'tests']) {
      assert.equal(verdict[key], record.verification[key], 'Staged verification differs: ' + key)
    }
    return { before, candidate }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

/** Stage a new trial from the calling product's package and a previously authorized delivery. */
export function prepareMetricsRelease({ snapshot, candidate, candidateDigest, id, workRef, ticketId, assignmentId }) {
  assert.match(id, /^[0-9a-f]{64}$/)
  for (const ref of [workRef, ticketId, assignmentId]) assert.ok(typeof ref === 'string' && ref.trim(), 'Missing delivery identity')
  assert.ok(typeof candidate === 'string' && candidate.isWellFormed(), 'Expected UTF-8 candidate')
  const next = Buffer.from(candidate)
  assert.equal(sha(next), candidateDigest, 'Candidate digest mismatch')
  const verification = verifyResearchCandidate(snapshot, next)
  assert.equal(verification.status, 'passed', verification.reason)
  const [original, suite] = snapshot.files
  assert.equal(verification.candidateDigest, candidateDigest)
  assert.equal(verification.sourceDigest, snapshot.digest)
  assert.equal(verification.testDigest, suite.sha256)
  assert.equal(original.path, target)
  const old = Buffer.from(original.content)
  assert.equal(sha(old), original.sha256)
  assert.notEqual(original.sha256, candidateDigest)
  const artifacts = join(checkout, '.artifacts')
  mkdirSync(artifacts, { recursive: true })
  assert.equal(realpathSync(artifacts), artifacts, 'Trial artifacts must reside in this checkout')
  const dir = mkdtempSync(join(artifacts, 'rsi-metrics-release-'))
  const baseline = trustedPackage(join(dir, 'trusted'))
  const trusted = baseline.entries
  writeFileSync(join(dir, 'original-suite.mjs'), suite.content, { flag: 'wx', flush: true })
  const source = join(dir, 'source')
  for (const [name, content] of trusted) {
    const path = join(source, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, name === target ? old : content, { flag: 'wx' })
  }
  const before = checkedArchive(source, join(dir, 'before'), trusted, original.sha256)
  writeFileSync(join(source, target), next)
  const after = checkedArchive(source, join(dir, 'candidate'), trusted, candidateDigest)
  const record = {
    kind: 'metrics-v1-trial', status: 'staged-for-trial', dir,
    trustedArchive: baseline.digest, baseArchive: before.archive, candidateArchive: after.archive,
    before: { count: before.count }, candidate: { count: after.count },
    transaction: { id: randomUUID(), before: before.tree, candidate: after.tree },
    evidence: { id, workRef, ticketId, assignmentId, sourceDigest: snapshot.digest, originalDigest: original.sha256,
      candidateDigest, testDigest: suite.sha256 },
    verification,
  }
  const pending = join(dir, 'result.tmp')
  writeFileSync(pending, JSON.stringify(record, null, 2), { flag: 'wx', flush: true })
  renameSync(pending, join(dir, 'result.json'))
  return record
}
