import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const read = path => readFileSync(path, 'utf8')
const json = path => JSON.parse(read(path))
const sha = data => createHash('sha256').update(data).digest('hex')
const probe = fileURLToPath(new URL('./rsi-package-health.mjs', import.meta.url))
const run = (command, args, cwd) => execFileSync(command, args, {
  cwd, timeout: 15000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
})

function replace(path, data) {
  const temp = path + '.tmp-' + process.pid
  writeFileSync(temp, data, { flag: 'wx' })
  renameSync(temp, path)
}

function pack(root, dir) {
  mkdirSync(dir)
  const [archive] = JSON.parse(run(process.execPath, [
    process.env.npm_execpath, 'pack', '--json', '--offline', '--ignore-scripts',
    '--pack-destination', dir, '--cache', join(dir, 'cache'),
  ], root))
  assert.equal(archive.name, 'dsh-superagent')
  const tarball = join(dir, archive.filename)
  run('tar', ['-xf', tarball], dir)
  return sha(readFileSync(tarball))
}

function inspect(dir) {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile())
    .map(file => join(file.parentPath, file.name).slice(dir.length + 1).replaceAll('\\', '/')).sort()
  const leaks = files.filter(file => /^jarvis\/.*\.test\.mjs$/.test(file))
  const runtime = files.filter(file => file !== 'package.json' && !leaks.includes(file))
    .map(file => [file, sha(readFileSync(join(dir, file)))])
  return { count: files.length, leaks, runtime: sha(JSON.stringify(runtime)) }
}

export function repair(source, leaks) {
  const manifest = JSON.parse(source)
  const revised = new Set()
  for (const file of leaks) {
    const match = /^jarvis\/(dsh|process-runtime|operation-logs)\/.+\/[^/]+\.test\.mjs$/.exec(file)
    if (!match) throw new Error('Unexpected test path: ' + file)
    const prefix = '!jarvis/' + match[1] + '/'
    const rule = prefix + '*.test.mjs'
    if (revised.has(rule)) continue
    assert.ok(manifest.files.includes(rule), 'Missing direct exclusion for ' + file)
    const replacement = prefix + '**/*.test.mjs'
    manifest.files[manifest.files.indexOf(rule)] = replacement
    source = source.replace(JSON.stringify(rule), JSON.stringify(replacement))
    revised.add(rule)
  }
  assert.deepEqual(JSON.parse(source), manifest)
  return source
}

export function activate(dir, version, verify) {
  const pointer = join(dir, 'active.json')
  const previous = join(dir, 'previous.json')
  replace(previous, read(pointer))
  replace(pointer, JSON.stringify(version))
  try {
    return verify(join(dir, json(pointer), 'package'))
  } catch (error) {
    renameSync(previous, pointer)
    throw error
  }
}

export function writeBack(dir, manifest, original, next, save) {
  const backup = join(dir, 'original.json')
  const pending = join(dir, 'pending.json')
  writeFileSync(backup, original, { flag: 'wx' })
  writeFileSync(pending, next, { flag: 'wx' })
  assert.equal(sha(read(manifest)), sha(original), 'Source changed during evaluation')
  renameSync(pending, manifest)
  try {
    save('applied')
  } catch (error) {
    assert.equal(sha(read(manifest)), sha(next), 'Source changed during rollback')
    renameSync(backup, manifest)
    throw error
  }
}

export function applyProposal(original, request, proposal) {
  assert.deepEqual(Object.keys(proposal).sort(), ['id', 'replacements'])
  assert.equal(proposal.id, request.id, 'Proposal belongs to another observation')
  assert.ok(Array.isArray(proposal.replacements) && proposal.replacements.length > 0 && proposal.replacements.length <= 3)
  let next = original
  for (const change of proposal.replacements) {
    assert.deepEqual(Object.keys(change).sort(), ['from', 'to'])
    assert.equal(typeof change.from, 'string')
    assert.equal(typeof change.to, 'string')
    const updated = next.replace(JSON.stringify(change.from), () => JSON.stringify(change.to))
    assert.notEqual(sha(updated), sha(next), 'Proposed rule not found')
    next = updated
  }
  assert.equal(sha(next), sha(repair(original, request.leaks)), 'Proposal exceeds the observed repair scope')
  return next
}

async function cycle(root, dir, apply, record, save, research) {
  const manifest = join(root, 'package.json')
  const original = read(manifest)
  const before = join(dir, 'before', 'package')
  const health = path => JSON.parse(run(process.execPath, [probe, path], dir))
  record.baseArchive = pack(root, join(dir, 'before'))
  assert.deepEqual(json(join(before, 'package.json')), JSON.parse(original))
  record.before = inspect(before)
  const pointer = join(dir, 'active.json')
  replace(pointer, JSON.stringify('before'))
  record.health = health(before)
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
    next = applyProposal(original, request, result.proposal)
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
  record.candidate = verify(candidate)
  save('verified')
  try {
    activate(dir, 'candidate', path => {
      verify(path)
      const replay = JSON.parse(run(process.execPath, [join(path, 'scripts/rsi-package.mjs'), '--check'], path))
      assert.equal(replay.status, 'unchanged')
      assert.deepEqual(replay.before, expected)
      assert.deepEqual(replay.health, record.health)
      record.replay = replay.dir
      if (apply) writeBack(dir, manifest, original, next, save)
      else save('isolated')
    })
  } catch (error) {
    assert.equal(json(pointer), 'before')
    assert.deepEqual(health(before), record.health)
    record.rollbackVerified = true
    throw error
  }
}

export async function runPackageCycle({ root, apply = false, check = false, research }) {
  assert.match(process.env.npm_execpath ?? '', /npm-cli\.js$/, 'Use npm run rsi:package')
  root = resolve(root)
  const parent = join(root, '.artifacts', 'rsi-package')
  mkdirSync(parent, { recursive: true })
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
    await cycle(root, dir, record.apply, record, save, research)
  } catch (error) {
    record.error = error.message
    save(record.rollbackVerified ? 'rolled-back' : 'failed')
  }
  return record
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  assert.ok(!args.length || (args.length === 1 && ['--apply', '--check'].includes(args[0])), 'Expected --apply or --check')
  const record = await runPackageCycle({ root: process.cwd(), apply: args[0] === '--apply', check: args[0] === '--check' })
  if (record.error) process.exitCode = 1
  console.log(JSON.stringify(record))
}
