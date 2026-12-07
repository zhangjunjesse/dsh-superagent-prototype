import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { applyProposal } from './rsi-package.mjs'

const sha = data => createHash('sha256').update(data).digest('hex')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
function only(items) {
  assert.ok(Array.isArray(items))
  assert.equal(items.length, 1)
  return items[0]
}
function archive(dir, files) {
  const name = only(readdirSync(dir).filter(name => name.endsWith('.tgz')))
  const bytes = readFileSync(join(dir, name))
  if (files) verifyTar(bytes, files)
  return sha(bytes)
}

// npm emits regular USTAR entries for this package. Never extract supplied paths or
// execute code from evidence. Reject unsupported extensions and ambiguous duplicates.
function verifyTar(bytes, files) {
  const tar = gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024 })
  const remaining = new Map(files)
  assert.equal(tar.length % 512, 0)
  let offset = 0
  while (tar[offset]) {
    const header = tar.subarray(offset, offset + 512)
    const field = (start, length) => header.toString('utf8', start, start + length).split('\0')[0]
    function octal(start, length) {
      const value = field(start, length).trim()
      assert.match(value, /^[0-7]+$/)
      return Number.parseInt(value, 8)
    }
    assert.equal(field(257, 6), 'ustar')
    assert.equal(header[156], 48, 'Expected a regular file')
    const sum = header.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 32 : byte), 0)
    assert.equal(octal(148, 8), sum, 'Bad tar header checksum')
    const prefix = field(345, 155)
    const name = (prefix ? prefix + '/' : '') + field(0, 100)
    const size = octal(124, 12)
    offset += 512
    assert.ok(name.startsWith('package/'))
    const path = name.slice('package/'.length)
    assert.equal(sha(tar.subarray(offset, offset + size)), remaining.get(path), 'Unexpected tar entry: ' + name)
    remaining.delete(path)
    offset += Math.ceil(size / 512) * 512
  }
  assert.ok(tar.length >= offset + 1024 && tar.subarray(offset).every(byte => byte === 0), 'Invalid tar ending')
  assert.equal(remaining.size, 0, 'Incomplete package archive')
}

// Reconstruct the static responses of jarvis/dsh/index.mjs without executing evidence.
// This binds the probe receipt to archived bytes, not to the availability of a live server.
function verifyHealth(directory, hashes, receipt) {
  const files = new Map(hashes)
  function read(name) {
    assert.ok(files.has(name), 'Missing health asset: ' + name)
    const data = readFileSync(join(directory, name))
    assert.equal(sha(data), files.get(name))
    const text = data.toString('utf8')
    assert.ok(text.trim())
    return text
  }
  const html = read('jarvis/public/index.html')
    .replaceAll('href="/', 'href="/jarvis/').replaceAll('src="/', 'src="/jarvis/')
    .replace('<script src="/jarvis/settings.js">', '<script src="/jarvis/dsh-tools.js"></script>\n<script src="/jarvis/settings.js">')
  const assets = new Set(['/jarvis/organization.js'])
  for (const [, ref] of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi)) {
    const url = new URL(ref, 'http://127.0.0.1/jarvis/')
    assert.equal(url.origin, 'http://127.0.0.1')
    assert.match(url.pathname, /^\/jarvis\/[\w.-]+\.(css|js)$/)
    assets.add(url.pathname + url.search)
  }
  for (const file of ['ui.css', 'chat.js', 'dsh-tools.js']) assert.ok(assets.has('/jarvis/' + file))
  const paths = ['/jarvis/', ...[...assets].sort()]
  assert.deepEqual(receipt.files, paths)
  const digest = createHash('sha256')
  for (const path of paths) {
    const name = path.split('?')[0].slice('/jarvis/'.length)
    const data = !name ? html : read(name === 'organization.js' ? 'lib/organization.js' : 'jarvis/public/' + name)
    digest.update(JSON.stringify([path, Buffer.byteLength(data)])).update(data)
  }
  assert.equal(receipt.digest, digest.digest('hex'))
}

// Replay creates its own ledger inside the extracted candidate. It was never part of the package.
function verifyTree(directory, expected, replay = false) {
  const files = []
  function visit(path, prefix) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const name = prefix + entry.name
      if (replay && name === '.artifacts/rsi-package') continue
      if (entry.isDirectory()) visit(join(path, entry.name), name + '/')
      else {
        assert.ok(entry.isFile(), 'Unexpected package entry: ' + name)
        files.push(name)
      }
    }
  }
  visit(directory, '')
  files.sort()
  assert.equal(files.length, expected.count)
  const leaks = files.filter(name => /^jarvis\/.*\.test\.mjs$/.test(name))
  assert.deepEqual(leaks, expected.leaks)
  const hashes = files.map(name => [name, sha(readFileSync(join(directory, name)))])
  const runtime = hashes.filter(([name]) => name !== 'package.json' && !leaks.includes(name))
  assert.equal(sha(JSON.stringify(runtime)), expected.runtime)
  return hashes
}

const [native, mode, input, ...flags] = process.argv.slice(2)
const legacy = flags.includes('--legacy')
const preRecheck = flags.includes('--pre-recheck')
const expect = flags.includes('--expect-rejected')
assert.ok(native && ['--reply', '--channel'].includes(mode) && input && !(preRecheck && (legacy || expect)) &&
  flags.length === Number(legacy) + Number(expect) + Number(preRecheck),
  'Usage: rsi:verify <native-result.json> (--reply <file|-> | --channel <directory>) [--expect-rejected] [--legacy | --pre-recheck]')
const root = dirname(resolve(native))
const { queued, result, states, errors } = json(native)
const calls = []
const bytes = mode === '--reply' ? readFileSync(input === '-' ? 0 : input) : channel(input)
const { request, receipt, artifact, proposal, status, resultRef } = result.research
const { instanceId, ticketId, assignmentId, version } = artifact
assert.deepEqual(proposal, JSON.parse(bytes))
assert.equal(proposal.id, request.id)
assert.equal(version.path, 'rsi-package.json')
assert.equal(version.sha256, sha(bytes))
assert.equal(version.size, bytes.length)
assert.match(version.bundle, /^[a-f0-9]{64}$/)
assert.equal(queued.research.receipt.status, 'queued')
assert.equal(queued.status, 'waiting-for-work')
assert.equal(queued.apply, false)
assert.equal(queued.check, false)
assert.equal(result.apply, true)
assert.equal(result.check, false)
assert.ok(['replayed', 'resumed'].includes(receipt.status))
assert.equal(queued.research.receipt.workRef, receipt.workRef)
assert.equal(queued.research.receipt.commandId, receipt.commandId)
assert.deepEqual(queued.research.request, request)
assert.equal(status, 'completed')

assert.deepEqual(states.map(s => s.instanceId), ['root', 'development'])
const [parent, dev] = states.map(s => only(s.tickets))
const [owner, worker] = [parent, dev].map(ticket => {
  assert.equal(ticket.ended.outcome, 'completed')
  const assignment = only(ticket.assignments)
  assert.equal(assignment.state, 'ended')
  assert.equal(assignment.report.state, 'ready')
  assert.ok(assignment.report.summary.includes(request.id))
  return assignment
})
assert.notEqual(parent.id, dev.id)
assert.equal(parent.origin.triggerId, 'jarvis:' + receipt.commandId)
assert.equal(parent.mandate.basis.scope.workRef, receipt.workRef)
assert.equal(parent.mandate.basis.scope.originalMessage, request.text)
assert.equal(dev.mandate.basis.scope.taskContext.source.triggerId, parent.origin.triggerId)
assert.equal(dev.mandate.basis.scope.taskContext.source.text, request.text)
assert.equal(resultRef, 'ticket/' + parent.id + '/report/' + owner.id)
assert.equal(instanceId, 'development')
assert.equal(ticketId, dev.id)
assert.equal(assignmentId, worker.id)
assert.ok(worker.report.summary.includes(version.sha256))
assert.ok(worker.report.summary.includes([ticketId, '@version', assignmentId, version.bundle, version.path].join('/')))
const review = only(owner.resultReviews)
assert.equal(review.decision.kind, 'accept')
assert.equal(review.decision.summary, owner.report.summary)
const evidence = JSON.parse(review.summary.trimEnd().split('\n').at(-1))
assert.equal(evidence.evidence_ref, review.evidenceRef)
assert.deepEqual(evidence.producer, { instanceId, ticketId, assignmentId })
const registered = only(evidence.artifacts)
assert.deepEqual(registered.version, version)
for (const key of Object.keys(evidence.producer)) assert.equal(registered[key], artifact[key])
for (const error of errors) {
  assert.equal(error.session, 'worker-' + dev.id)
  assert.equal(error.message, 'Ticket ended; new work needs a new authorized ticket')
}

function verifyRepack(path, check) {
  const replay = json(join(path, 'result.json'))
  assert.equal(replay.apply, false)
  assert.equal(replay.check, check)
  assert.equal(replay.status, 'unchanged')
  assert.deepEqual(replay.before, candidate)
  assert.deepEqual(replay.health, health)
  assert.equal(replay.baseArchive, candidateArchive)
  assert.equal(archive(join(path, 'before')), candidateArchive)
}

// Only use the run names from recorded paths. Evidence may have been moved from another machine.
const { before, candidate, baseArchive, candidateArchive, health } = result
const recorded = result.dir.replaceAll('\\', '/')
const runs = join(root, '.artifacts', 'rsi-package')
function runName(path) {
  const name = posix.basename(path)
  assert.match(name, /^run-[\w-]+$/)
  return name
}
const dir = join(runs, runName(recorded))
assert.ok(posix.dirname(recorded).endsWith('/.artifacts/rsi-package'))
assert.deepEqual(json(join(dir, 'result.json')), result)
const beforeHashes = verifyTree(join(dir, 'before', 'package'), before)
assert.equal(archive(join(dir, 'before'), beforeHashes), baseArchive)
verifyHealth(join(dir, 'before', 'package'), beforeHashes, health)
assert.ok(!existsSync(join(runs, 'pending-apply.json')), 'Unresolved transaction')
if (legacy) assert.ok(!Object.hasOwn(result, 'transaction') && !Object.hasOwn(result, 'writtenArchive')
  && !existsSync(join(dir, 'written')), 'Current evidence cannot use legacy mode')
assert.equal(result.observationId, request.id)
assert.equal(queued.baseArchive, baseArchive)
assert.deepEqual(queued.before, before)
assert.deepEqual(queued.health, health)
assert.deepEqual(before.leaks, request.leaks)
assert.ok(before.leaks.length > 0)
const proof = { legacy, observation: request.id, workRef: receipt.workRef, root: parent.id, development: dev.id,
  sha256: version.sha256, review: review.decision.kind, status: result.status, calls, postTicketErrors: errors.length }

function applied() {
  assert.equal(result.status, 'applied')
  assert.equal(json(join(dir, 'active.json')), 'candidate')
  assert.equal(archive(join(dir, 'recheck')), baseArchive)
  const original = readFileSync(join(dir, 'original.json'))
  assert.equal(sha(JSON.stringify([baseArchive, sha(original)])), request.id)
  assert.deepEqual(JSON.parse(original).files, request.files)
  assert.deepEqual(json(join(dir, 'before', 'package', 'package.json')), JSON.parse(original))
  const next = applyProposal(original.toString(), request, proposal)
  const expected = JSON.parse(next)
  assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), next)
  assert.deepEqual(json(join(dir, 'candidate', 'package', 'package.json')), expected)
  assert.deepEqual(candidate, { ...before, count: before.count - before.leaks.length, leaks: [] })
  const hashes = verifyTree(join(dir, 'candidate', 'package'), candidate, true)
  assert.equal(archive(join(dir, 'candidate'), hashes), candidateArchive)
  if (preRecheck) assert.ok(!Object.hasOwn(result.transaction ?? {}, 'rebuild'), 'Source-bound evidence cannot be downgraded')
  if (!legacy && !preRecheck) {
    assert.match(result.transaction?.rebuild, /^run-[a-f0-9-]{36}$/, 'Missing source recheck transaction')
    assert.ok(result.rebuilt, 'Missing source recheck path')
  }
  if (Object.hasOwn(result, 'transaction')) {
    const { transaction } = result
    assert.ok(transaction.id)
    assert.equal(transaction.original, sha(original))
    assert.equal(transaction.next, sha(next))
    assert.equal(transaction.before, sha(JSON.stringify(beforeHashes)))
    assert.equal(transaction.candidate, sha(JSON.stringify(hashes)))
  }
  const written = join(dir, 'written')
  if (!legacy) {
    assert.equal(result.writtenArchive, candidateArchive)
    assert.equal(archive(written), candidateArchive)
    assert.deepEqual(verifyTree(join(written, 'package'), candidate), hashes)
    assert.deepEqual(json(join(written, 'package', 'package.json')), expected)
  }
  const replay = result.replay.replaceAll('\\', '/')
  assert.equal(posix.dirname(replay), recorded + '/candidate/package/.artifacts/rsi-package')
  const replayDir = join(dir, 'candidate', 'package', '.artifacts', 'rsi-package', runName(replay))
  assert.equal(json(join(replayDir, 'result.json')).dir, result.replay)
  verifyRepack(replayDir, true)
  const trial = posix.basename(posix.join(recorded, '../../..')).startsWith('rsi-trial-')
  const rebuiltTrial = trial || existsSync(join(root, 'verified.json'))
  if (rebuiltTrial) {
    assert.deepEqual(json(join(root, 'verified.json')), {
      observation: request.id, reply: version.sha256, workRef: receipt.workRef, before, after: candidate, archive: candidateArchive,
    })
    if (!result.rebuilt) {
      const rebuilt = readdirSync(runs).filter(name => name.startsWith('run-'))
        .map(name => join(runs, name)).filter(path => json(join(path, 'result.json')).status === 'unchanged')
      verifyRepack(only(rebuilt), false)
    }
  }
  if (result.transaction?.rebuild) {
    assert.equal(runName(result.rebuilt.replaceAll('\\', '/')), result.transaction.rebuild)
    assert.equal(json(join(runs, result.transaction.rebuild, 'result.json')).parentTransaction, result.transaction.id)
  }
  if (result.rebuilt) {
    const path = result.rebuilt.replaceAll('\\', '/')
    assert.equal(posix.dirname(path), posix.dirname(recorded))
    const rebuilt = join(runs, runName(path))
    assert.equal(json(join(rebuilt, 'result.json')).dir, result.rebuilt)
    verifyRepack(rebuilt, false)
  }
  return { ...proof, leaks: [before.leaks.length, candidate.leaks.length], archive: candidateArchive,
    replay: true, rebuilt: Boolean(result.rebuilt) || rebuiltTrial, writtenVerified: !legacy, sourceBound: !legacy && !preRecheck }
}

function rejected() {
  assert.equal(result.status, 'failed')
  assert.match(result.error, /^Proposal exceeds the observed repair scope\b/)
  assert.equal(json(join(dir, 'active.json')), 'before')
  assert.equal(existsSync(join(root, 'verified.json')), false)
  const original = readFileSync(join(root, 'package.json'))
  assert.equal(sha(JSON.stringify([baseArchive, sha(original)])), request.id)
  assert.deepEqual(original, readFileSync(join(dir, 'before', 'package', 'package.json')))
  assert.deepEqual(JSON.parse(original).files, request.files)
  assert.throws(() => applyProposal(original.toString(), request, proposal),
    { message: /^Proposal exceeds the observed repair scope\b/ })
  return { ...proof, scopeRejected: true, unchanged: true, active: 'before' }
}

console.log(JSON.stringify(expect ? rejected() : applied()))

function channel(folder) {
  const ticket = only(states[1].tickets)
  const { request, artifact } = result.research
  const prefix = 'delegation/' + ticket.origin.triggerId
  const source = prefix + '/source'
  const assignment = prefix + '/assignment'
  const nonces = new Set()
  const seen = new Set()
  let previous, content, checked = false, revision = 0
  for (let i = 1; i <= 12; i++) {
    const turn = json(join(folder, i + '.json'))
    assert.equal(turn.session, 'worker-' + ticket.id)
    assert.equal(turn.turn, i)
    assert.equal(turn.source, source)
    assert.equal(turn.assignment, assignment)
    assert.match(turn.nonce, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
    assert.ok(!nonces.has(turn.nonce), 'Reused worker nonce')
    nonces.add(turn.nonce)
    assert.equal(turn.previous, previous?.tool)
    if (previous?.tool === 'orchestrator_read') {
      const actual = JSON.parse(turn.result)
      assert.equal(actual.resource, previous.args.resource)
      if (actual.resource === source) assert.equal(actual.text, request.text)
      seen.add(actual.resource)
    }
    if (previous?.tool === 'read') {
      const [path, type, start, ...lines] = turn.result.split(/\r?\n/)
      assert.match(path, /^<path>[^<>]*[\\/]rsi-package\.json<\/path>$/)
      assert.equal(type, '<type>file</type>')
      assert.equal(start, '<content>')
      const expected = content.replace(/\r?\n$/, '').split(/\r?\n/)
      assert.deepEqual(lines.splice(-3), ['', '(End of file - total ' + expected.length + ' lines)', '</content>'])
      assert.deepEqual(lines, expected.map((line, i) => (i + 1) + ': ' + line))
      const { review } = turn
      if (review) {
        assert.equal(review.revision, revision)
        assert.equal(review.remaining, 3 - revision)
        assert.equal(review.sha256, sha(content))
        const validate = () => applyProposal(JSON.stringify({ files: request.files }), request, JSON.parse(content))
        if (review.status === 'revise') {
          assert.ok(review.reason && review.remaining > 0)
          assert.throws(validate)
        } else {
          assert.equal(review.status, 'eligible')
          validate()
        }
      } else {
        assert.ok(legacy && revision === 1, 'Missing revision review')
      }
      checked = !review || review.status === 'eligible'
    }
    const call = json(join(folder, turn.nonce + '.json'))
    const { tool, args } = call
    // Check recorded responses against the worker's strict action contract, never the supplied schema.
    assert.deepEqual(call, { tool, args })
    calls.push(tool)
    if (tool === 'orchestrator_read') {
      assert.ok([source, assignment].includes(args.resource))
      assert.deepEqual(args, { resource: args.resource, offset: 0, limit: 8000 })
    } else if (tool === 'write') {
      assert.ok(seen.has(source) && seen.has(assignment))
      assert.deepEqual(args, { file_path: artifact.version.path, content: args.content })
      assert.ok(typeof args.content === 'string' && args.content.length && Buffer.byteLength(args.content) <= 16384)
      assert.ok(++revision <= 3)
      content = args.content
      checked = false
    } else if (tool === 'read') {
      assert.ok(content)
      assert.deepEqual(args, { file_path: artifact.version.path })
    } else {
      assert.equal(tool, 'orchestrator_report')
      assert.ok(checked, 'Latest revision missing successful read-back')
      const { title } = only(args.artifacts)
      assert.ok(typeof title === 'string' && title.length > 0 && title.length <= 100)
      assert.deepEqual(args, { state: 'ready', summary: args.summary, artifacts: [{ path: artifact.version.path, title }] })
      assert.ok(typeof args.summary === 'string' && args.summary.length <= 500 && args.summary.includes(request.id))
      assert.ok(only(ticket.assignments).report.summary.includes(args.summary))
      assert.ok(!existsSync(join(folder, (i + 1) + '.json')), 'Extra turn after report')
      return Buffer.from(content)
    }
    previous = call
  }
  assert.fail('Missing final worker report')
}
