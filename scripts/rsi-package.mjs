import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const read = path => readFileSync(path, 'utf8')
const json = path => JSON.parse(read(path))
const sha = data => createHash('sha256').update(data).digest('hex')
const probe = fileURLToPath(new URL('./rsi-package-health.mjs', import.meta.url))
const health = path => JSON.parse(run(process.execPath, [probe, path], path))
const run = (command, args, cwd) => execFileSync(command, args, {
  cwd, timeout: 15000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
})

function replace(path, data) {
  const temp = path + '.tmp-' + randomUUID()
  try {
    writeFileSync(temp, data, { flag: 'wx', flush: true })
    renameSync(temp, path)
  } catch (error) {
    undo(error, () => rmSync(temp, { force: true }))
  }
}

export function packArchive(root, dir) {
  mkdirSync(dir)
  const [archive] = JSON.parse(run(process.execPath, [
    process.env.npm_execpath, 'pack', '--json', '--offline', '--ignore-scripts',
    '--pack-destination', dir, '--cache', join(dir, 'cache'),
  ], root))
  assert.equal(archive.name, 'dsh-superagent')
  assert.equal(archive.filename, basename(archive.filename))
  return join(dir, archive.filename)
}

function pack(root, dir) {
  const tarball = packArchive(root, dir)
  run('tar', ['-xf', tarball], dir)
  return sha(readFileSync(tarball))
}

function packageFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => join(file.parentPath, file.name).slice(dir.length + 1).replaceAll('\\', '/')).sort()
}

function snapshot(dir) {
  // The self-check creates its own receipts under .artifacts after activation.
  return sha(JSON.stringify(packageFiles(dir).filter(file => !file.startsWith('.artifacts/'))
    .map(file => [file, sha(readFileSync(join(dir, file)))])))
}

function inspect(dir) {
  const files = packageFiles(dir)
  const leaks = files.filter(file => /^jarvis\/.*\.test\.mjs$/.test(file))
  const runtime = files.filter(file => file !== 'package.json' && !leaks.includes(file))
    .map(file => [file, sha(readFileSync(join(dir, file)))])
  return { count: files.length, leaks, runtime: sha(JSON.stringify(runtime)) }
}

function replaceRule(source, from, to) {
  // Use the original JSON token, including any escapes. Never reformat unrelated settings.
  const tokens = []
  JSON.parse(source, (key, value, context) => {
    if (value === from) tokens.push(context.source)
    return value
  })
  assert.equal(tokens.length, 1, 'Proposal exceeds the observed repair scope: ambiguous exclusion')
  return source.replace(tokens[0], () => JSON.stringify(to))
}

const testModules = new Set(['dsh', 'process-runtime', 'operation-logs', 'workspace-hub'])

// An automatic repair and a proposed repair must have the same path boundary.
function exclusionPrefix(file) {
  const [root, module, ...path] = file.split('/')
  if (root !== 'jarvis' || !testModules.has(module) || path.length < 2 ||
      path.some(part => !part || part === '.' || part === '..' || part.includes('\\')) ||
      !/^.+\.test\.mjs$/.test(path.at(-1))) return null
  return '!jarvis/' + module + '/'
}

export function repair(source, leaks) {
  const manifest = JSON.parse(source)
  const revised = new Set()
  for (const file of leaks) {
    const prefix = exclusionPrefix(file)
    if (!prefix) throw new Error('Unexpected test path: ' + file)
    const rule = prefix + '*.test.mjs'
    if (revised.has(rule)) continue
    assert.ok(manifest.files.includes(rule), 'Missing direct exclusion for ' + file)
    const replacement = prefix + '**/*.test.mjs'
    manifest.files[manifest.files.indexOf(rule)] = replacement
    source = replaceRule(source, rule, replacement)
    revised.add(rule)
  }
  assert.deepEqual(JSON.parse(source), manifest)
  return source
}

function undo(error, restore) {
  try { restore() } catch (failure) {
    throw new AggregateError([error, failure], error.message + '; recovery: ' + failure.message)
  }
  throw error
}

export function activate(dir, version, verify, beforeUndo) {
  const pointer = join(dir, 'active.json')
  const previous = join(dir, 'previous.json')
  replace(previous, read(pointer))
  replace(pointer, JSON.stringify(version))
  try {
    return verify(join(dir, json(pointer), 'package'))
  } catch (error) {
    beforeUndo?.(error)
    undo(error, () => renameSync(previous, pointer))
  }
}

export function writeBack(dir, manifest, original, next, save, beforeUndo) {
  const backup = join(dir, 'original.json')
  const pending = join(dir, 'pending.json')
  writeFileSync(backup, original, { flag: 'wx', flush: true })
  writeFileSync(pending, next, { flag: 'wx', flush: true })
  assert.equal(sha(read(manifest)), sha(original), 'Source changed during evaluation')
  renameSync(pending, manifest)
  try {
    save('applied')
  } catch (error) {
    beforeUndo?.(error)
    undo(error, () => {
      assert.equal(sha(read(manifest)), sha(next), 'Source changed during rollback')
      assert.equal(sha(read(backup)), sha(original), 'Original backup changed')
      replace(manifest, original)
    })
  }
}

// Only wildcard path components are allowed. A recursive arm must still cover
// direct tests. npm pack independently checks the actual files left in the archive.
function recursiveTestGlob(prefix, rule) {
  if (!rule.startsWith(prefix) || !rule.endsWith('.test.mjs')) return false
  const glob = rule.slice(prefix.length, -'.test.mjs'.length)
  const union = glob.startsWith('{') && glob.endsWith('}') && glob.includes(',')
  const arms = union ? glob.slice(1, -1).split(',') : [glob]
  return arms.every(arm => /^(?:\*{1,2}\/)*\*$/.test(arm)) &&
    arms.some(arm => /^(?:\*\*\/)+\*$/.test(arm))
}

export function applyProposal(original, request, proposal) {
  assert.deepEqual(Object.keys(proposal).sort(), ['id', 'replacements'])
  assert.equal(proposal.id, request.id, 'Proposal belongs to another observation')
  assert.ok(Array.isArray(proposal.replacements) && proposal.replacements.length > 0 && proposal.replacements.length <= testModules.size)
  const scope = 'Proposal exceeds the observed repair scope'
  const manifest = JSON.parse(original)
  assert.ok(Array.isArray(manifest.files), scope + ': missing files array')
  const allowed = new Map(request.leaks.map(file => {
    const prefix = exclusionPrefix(file)
    assert.ok(prefix, scope)
    return [prefix + '*.test.mjs', prefix]
  }))
  let next = original
  for (const change of proposal.replacements) {
    assert.deepEqual(Object.keys(change).sort(), ['from', 'to'])
    assert.equal(typeof change.from, 'string')
    assert.equal(typeof change.to, 'string')
    const prefix = allowed.get(change.from)
    assert.ok(prefix, scope + ': unexpected or repeated exclusion ' + change.from)
    allowed.delete(change.from)
    const index = manifest.files.indexOf(change.from)
    assert.ok(index >= 0 && index === manifest.files.lastIndexOf(change.from), scope + ': missing or ambiguous exclusion')
    assert.ok(recursiveTestGlob(prefix, change.to), scope + ': expected a recursive test exclusion in ' + prefix)
    manifest.files[index] = change.to
    next = replaceRule(next, change.from, change.to)
  }
  assert.equal(allowed.size, 0, scope + ': missing affected module')
  assert.deepEqual(JSON.parse(next), manifest, scope + ': changes must be confined to files')
  return next
}

function verifyRollback(dir, manifest, originalHash, record) {
  assert.equal(json(join(dir, 'active.json')), 'before')
  assert.equal(sha(read(manifest)), originalHash, 'Original manifest not restored')
  const before = join(dir, 'before', 'package')
  if (record.transaction) assert.equal(snapshot(before), record.transaction.before, 'Original package changed')
  assert.deepEqual(inspect(before), record.before)
  assert.deepEqual(health(before), record.health)
  record.rollbackVerified = true
}

function verifyActive(dir, manifest, record) {
  assert.equal(json(join(dir, 'active.json')), 'candidate', 'Candidate no longer active')
  const candidate = join(dir, 'candidate/package')
  assert.equal(snapshot(candidate), record.transaction.candidate, 'Committed candidate has changed')
  assert.deepEqual(health(candidate), record.health)
  assert.equal(record.writtenArchive, record.candidateArchive)
  if (record.transaction.rebuild) {
    assert.match(record.transaction.rebuild, /^run-[a-f0-9-]{36}$/)
    assert.equal(record.rebuilt, join(dirname(dir), record.transaction.rebuild))
    const rebuilt = json(join(record.rebuilt, 'result.json'))
    assert.equal(rebuilt.dir, record.rebuilt)
    assert.equal(rebuilt.parentTransaction, record.transaction.id)
    assert.equal(rebuilt.status, 'unchanged')
    assert.equal(rebuilt.apply, false)
    assert.equal(rebuilt.check, false)
    assert.equal(rebuilt.baseArchive, record.candidateArchive)
    assert.deepEqual(rebuilt.before, record.candidate)
    assert.deepEqual(rebuilt.health, record.health)
    const folder = join(record.rebuilt, 'before')
    const archives = readdirSync(folder).filter(file => file.endsWith('.tgz'))
    assert.equal(archives.length, 1)
    assert.equal(sha(readFileSync(join(folder, archives[0]))), record.candidateArchive)
  }
  for (const stage of ['candidate', 'written']) {
    const archives = readdirSync(join(dir, stage)).filter(file => file.endsWith('.tgz'))
    assert.equal(archives.length, 1)
    assert.equal(sha(readFileSync(join(dir, stage, archives[0]))), record.candidateArchive)
  }
  assert.equal(sha(read(manifest)), record.transaction.next, 'Committed manifest has changed')
}

function recover(root, parent, journal) {
  const pending = json(journal)
  assert.match(pending.run, /^run-[a-zA-Z0-9_-]+$/)
  const dir = join(parent, pending.run)
  const receipt = join(dir, 'result.json')
  const record = json(receipt)
  assert.equal(record.dir, dir)
  assert.equal(record.apply, true)
  assert.equal(record.check, false)
  assert.ok(record.transaction?.id, 'Missing update transaction')
  assert.deepEqual(record.transaction, pending.transaction)
  assert.ok(['verified', 'applied', 'rolled-back', 'recovery-required'].includes(record.status), 'Unknown update stage')
  const manifest = join(root, 'package.json')
  const pointer = join(dir, 'active.json')
  const current = sha(read(manifest))
  if (record.status === 'applied') {
    assert.equal(pack(root, join(dir, 'resume-' + randomUUID())), record.candidateArchive)
    verifyActive(dir, manifest, record)
    rmSync(journal)
    return record
  }
  record.rollbackVerified = false
  record.error = record.error ?? pending.error ?? 'Interrupted package update'
  try {
    assert.ok(['before', 'candidate'].includes(json(pointer)), 'Unknown active version')
    if (current !== record.transaction.original) {
      assert.equal(current, record.transaction.next, 'External manifest change; recovery blocked')
      const backup = read(join(dir, 'original.json'))
      assert.equal(sha(backup), record.transaction.original, 'Invalid recovery backup')
      replace(manifest, backup)
    }
    replace(pointer, JSON.stringify('before'))
    verifyRollback(dir, manifest, record.transaction.original, record)
    record.status = 'rolled-back'
  } catch (error) {
    record.status = 'recovery-required'
    record.error += '; recovery: ' + error.message
  }
  replace(receipt, JSON.stringify(record, null, 2))
  if (record.rollbackVerified) rmSync(journal)
  return record
}

function observe(root, dir, original) {
  const before = join(dir, 'before', 'package')
  const baseArchive = pack(root, join(dir, 'before'))
  assert.deepEqual(json(join(before, 'package.json')), JSON.parse(original))
  replace(join(dir, 'active.json'), JSON.stringify('before'))
  return { baseArchive, before: inspect(before), health: health(before) }
}

function recheckSource(root, record) {
  // Keep the original writer lock until a fresh source observation and its receipt agree.
  const dir = join(dirname(record.dir), record.transaction.rebuild)
  mkdirSync(dir)
  const start = Date.now()
  const observed = observe(root, dir, read(join(root, 'package.json')))
  assert.equal(observed.baseArchive, record.candidateArchive)
  assert.deepEqual(observed.before, record.candidate)
  assert.deepEqual(observed.health, record.health)
  const receipt = { dir, started: new Date(start).toISOString(), elapsedMs: Date.now() - start,
    apply: false, check: false, parentTransaction: record.transaction.id, ...observed, status: 'unchanged' }
  const path = join(dir, 'result.json')
  replace(path, JSON.stringify(receipt, null, 2))
  assert.deepEqual(json(path), receipt)
  return dir
}

async function cycle(root, dir, apply, record, save, research, journal) {
  const manifest = join(root, 'package.json')
  const original = read(manifest)
  const before = join(dir, 'before', 'package')
  Object.assign(record, observe(root, dir, original))
  save('observed')
  if (!record.before.leaks.length) return save('unchanged')
  if (record.check) throw new Error('Test modules found in the package')

  let next
  if (research) {
    const id = sha(JSON.stringify([record.baseArchive, sha(original)]))
    const request = { id, leaks: record.before.leaks, files: JSON.parse(original).files }
    record.observationId = id
    const result = await research(structuredClone(request), event => {
      record.research = event
      save('researching')
    })
    if (result.pending) return save(result.pending)
    if (result.invalidJson) {
      record.rejection = 'Invalid JSON. Submit a UTF-8 JSON proposal for the same observation.'
      throw new Error(record.rejection)
    }
    try {
      next = applyProposal(original, request, result.proposal)
    } catch (error) {
      record.rejection = 'Proposal format or scope invalid. Change only the observed exclusion rules.'
      throw error
    }
    assert.equal(sha(read(manifest)), sha(original), 'Manifest changed during research')
    assert.equal(pack(root, join(dir, 'recheck')), record.baseArchive, 'Package changed during research')
  } else {
    next = repair(original, record.before.leaks)
  }
  const source = join(dir, 'source')
  cpSync(before, source, { recursive: true })
  writeFileSync(join(source, 'package.json'), next)
  record.candidateArchive = pack(source, join(dir, 'candidate'))
  const candidate = join(dir, 'candidate', 'package')
  const expected = { ...record.before, count: record.before.count - record.before.leaks.length, leaks: [] }
  function verify(path) {
    assert.deepEqual(json(join(path, 'package.json')), JSON.parse(next))
    const observed = inspect(path)
    assert.deepEqual(observed, expected)
    assert.deepEqual(health(path), record.health)
    return observed
  }
  try {
    record.candidate = verify(candidate)
  } catch (error) {
    if (research && error.code === 'ERR_ASSERTION') {
      record.rejection = 'Package verification failed. Remove only observed tests and preserve all runtime files and health checks.'
    }
    throw error
  }
  if (apply) record.transaction = {
    id: randomUUID(), original: sha(original), next: sha(next), before: snapshot(before), candidate: snapshot(candidate),
    ...(research && { rebuild: 'run-' + randomUUID() }),
  }
  save('verified')
  if (apply) replace(journal, JSON.stringify({ run: basename(dir), transaction: record.transaction }))
  function beforeUndo(error) {
    if (!apply) return
    // A second crash may interrupt either restoration before the final receipt exists.
    try {
      replace(journal, JSON.stringify({ ...json(journal), error: error.message }))
    } catch (failure) {
      error.message += '; journal: ' + failure.message
    }
  }
  try {
    activate(dir, 'candidate', path => {
      verify(path)
      const replay = JSON.parse(run(process.execPath, [join(path, 'scripts/rsi-package.mjs'), '--check'], path))
      assert.equal(replay.status, 'unchanged')
      assert.equal(replay.baseArchive, record.candidateArchive)
      assert.deepEqual(replay.before, expected)
      assert.deepEqual(replay.health, record.health)
      record.replay = replay.dir
      if (!apply) return save('isolated')
      writeBack(dir, manifest, original, next, status => {
        record.writtenArchive = pack(root, join(dir, 'written'))
        assert.equal(record.writtenArchive, record.candidateArchive, 'Written package differs from verified candidate')
        verify(join(dir, 'written', 'package'))
        if (research) record.rebuilt = recheckSource(root, record)
        verifyActive(dir, manifest, record)
        save(status)
      }, beforeUndo)
    }, beforeUndo)
  } catch (error) {
    record.rollbackVerified = false
    undo(error, () => verifyRollback(dir, manifest, sha(original), record))
  }
}

export async function runPackageCycle({ root, apply = false, check = false, research }) {
  assert.ok(typeof apply === 'boolean' && typeof check === 'boolean' && !(apply && check), 'Invalid package mode')
  assert.match(process.env.npm_execpath ?? '', /npm-cli\.js$/, 'Use npm run rsi:package')
  root = resolve(root)
  const parent = join(root, '.artifacts', 'rsi-package')
  mkdirSync(parent, { recursive: true })
  // Checks must not observe a partial write. Process exit releases the lock but keeps the journal.
  const { DatabaseSync } = await import('node:sqlite')
  const owner = new DatabaseSync(join(parent, 'writer.sqlite'))
  try {
    try {
      owner.exec('BEGIN IMMEDIATE')
    } catch (error) {
      if (error.errcode === 5) return { status: 'busy', error: 'Another package update is running' }
      throw error
    }
    return await runOnce(root, parent, apply, check, research)
  } finally {
    owner.close()
  }
}

async function runOnce(root, parent, apply, check, research) {
  const journal = join(parent, 'pending-apply.json')
  if (existsSync(journal)) {
    if (!apply) return { status: 'recovery-required', error: 'Unresolved package update; reconcile before checking' }
    try {
      return recover(root, parent, journal)
    } catch (error) {
      return { status: 'recovery-required', error: error.message, rollbackVerified: false }
    }
  }
  const dir = mkdtempSync(join(parent, 'run-'))
  const start = Date.now()
  const record = { dir, started: new Date(start).toISOString(), apply, check }
  function save(status) {
    record.status = status
    record.elapsedMs = Date.now() - start
    replace(join(dir, 'result.json'), JSON.stringify(record, null, 2))
  }
  save('started')
  try {
    await cycle(root, dir, record.apply, record, save, research, journal)
  } catch (error) {
    record.error = error.message
    try {
      save(record.rollbackVerified === false ? 'recovery-required' : record.rollbackVerified ? 'rolled-back' : 'failed')
      if (record.rejection && record.research?.status === 'completed') {
        const { request, receipt, artifact } = record.research
        const attempt = request.revision?.attempt ?? 1
        replace(join(parent, 'requests', request.id + '.rejected.json'), JSON.stringify({
          attempt, run: basename(dir), workRef: receipt.workRef, sha256: artifact.version.sha256, reason: record.rejection,
        }))
      }
    } catch (receiptError) {
      record.error += '; receipt: ' + receiptError.message
      if (apply && existsSync(journal)) {
        record.status = 'recovery-required'
        record.rollbackVerified = false
        try {
          replace(journal, JSON.stringify({ ...json(journal), error: record.error }))
        } catch (journalError) {
          record.error += '; journal: ' + journalError.message
        }
      }
      return record
    }
  }
  if (apply && (record.status === 'applied' || record.rollbackVerified)) rmSync(journal)
  return record
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  assert.ok(!args.length || (args.length === 1 && ['--apply', '--check'].includes(args[0])), 'Expected --apply or --check')
  const record = await runPackageCycle({ root: process.cwd(), apply: args[0] === '--apply', check: args[0] === '--check' })
  if (record.error) process.exitCode = 1
  console.log(JSON.stringify(record))
}
