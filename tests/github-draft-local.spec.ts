import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { Store } from '../src/app/store.ts'
import { GithubDraftLocal } from '../src/process-runtime/github-draft-local.ts'
import { gitEnv } from './fixtures/git.ts'

function git(cwd: string, args: string[], input?: Buffer | string): Buffer {
  return execFileSync('git', ['-c', 'core.longpaths=true', '-c', 'user.name=Test Worker', '-c', 'user.email=worker@example.test', ...args], {
    cwd, input, windowsHide: true, env: gitEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }),
  })
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'draft-local-')), origin = join(root, 'origin'), state = join(root, 'state'), directory = join(root, 'task')
  const packs = join(state, 'github-draft-packs')
  for (const folder of [origin, packs, directory]) mkdirSync(folder, { recursive: true })
  git(origin, ['init', '-q', '-b', 'main', '--template='])
  writeFileSync(join(origin, 'code.txt'), 'baseline\n'); writeFileSync(join(origin, 'other.txt'), 'unchanged\n')
  git(origin, ['add', '.']); git(origin, ['commit', '-q', '-m', 'baseline'])
  const baseSha = git(origin, ['rev-parse', 'HEAD']).toString().trim(), seedPack = git(origin, ['pack-objects', '--stdout', '--revs'], baseSha + '\n')
  const seed = { sha256: createHash('sha256').update(seedPack).digest('hex'), bytes: seedPack.length }
  writeFileSync(join(packs, seed.sha256 + '.pack'), seedPack)
  const actor = { ticketId: 'ticket-17', assignmentId: 'assignment-a', directory }
  const scope = { repository: 'acme/project', head: 'feature/ticket', base: 'main', baseSha }
  const input = { ...actor, ...scope, headSha: null, seed, operationId: '3'.repeat(64) }
  let store = new Store(join(state, 'core.sqlite')), local = new GithubDraftLocal(store, state)
  onTestFinished(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  return { root, origin, packs, actor, scope, input, get local() { return local }, restart() {
    store.close(); store = new Store(join(state, 'core.sqlite')); local = new GithubDraftLocal(store, state)
  } }
}

it('exports the exact registered version from a real Git checkout while preserving all three kinds of uncommitted work', async () => {
  const f = fixture()
  writeFileSync(join(f.actor.directory, 'prior-task-file.txt'), 'preserve')
  const prepared = await f.local.prepare(f.input), work = join(f.actor.directory, prepared.worktree)
  expect(git(work, ['rev-parse', 'HEAD']).toString().trim()).toBe(f.scope.baseSha)
  expect(readFileSync(join(work, 'code.txt'), 'utf8')).toBe('baseline\n')
  expect(f.local.hasWorkspace(f.actor.ticketId, f.scope.repository, f.scope.head, f.scope.base)).toBe(true)
  writeFileSync(join(work, 'other.txt'), 'private staged\n'); git(work, ['add', 'other.txt'])
  writeFileSync(join(work, 'code.txt'), 'ticket change\n')
  const { candidateSha } = await f.local.commit({ ...f.actor, paths: ['code.txt'], message: 'Deliver this change' })
  expect(git(work, ['rev-parse', 'HEAD']).toString().trim()).toBe(candidateSha)
  expect(git(work, ['show', candidateSha + ':other.txt']).toString()).toBe('unchanged\n')
  writeFileSync(join(work, 'code.txt'), 'later unstaged\n'); writeFileSync(join(work, 'private.txt'), 'private untracked\n')
  const status = () => git(work, ['--no-optional-locks', 'status', '--porcelain=v1']).toString()
  const before = status(), index = readFileSync(join(work, '.git', 'index'))
  expect(before).toContain('M  other.txt'); expect(before).toContain(' M code.txt'); expect(before).toContain('?? private.txt')
  const proof = await f.local.exportCandidate({ ...f.actor, ...f.scope, candidateSha })
  expect(status()).toBe(before); expect(readFileSync(join(work, '.git', 'index'))).toEqual(index)
  expect(proof.commits).toEqual([candidateSha]); expect(proof.expectedHead).toBeNull()
  const pack = readFileSync(join(f.packs, proof.pack.sha256 + '.pack'))
  expect(pack.length).toBe(proof.pack.bytes); expect(createHash('sha256').update(pack).digest('hex')).toBe(proof.pack.sha256)
  git(f.origin, ['index-pack', '--stdin', '--strict'], pack)
  expect(git(f.origin, ['show', candidateSha + ':code.txt']).toString()).toBe('ticket change\n')
  expect(git(f.origin, ['ls-tree', '-r', '--name-only', candidateSha]).toString().trim().split('\n')).toEqual(['code.txt', 'other.txt'])
  expect(readFileSync(join(f.actor.directory, 'prior-task-file.txt'), 'utf8')).toBe('preserve')
}, 45_000)

it('retains a frozen earlier commit across a restart, a new assignment and a later local commit', async () => {
  const f = fixture(), prepared = await f.local.prepare({ ...f.input, headSha: f.scope.baseSha }), work = join(f.actor.directory, prepared.worktree)
  writeFileSync(join(work, 'code.txt'), 'first'); const first = await f.local.commit({ ...f.actor, paths: ['code.txt'], message: 'First' })
  const nextActor = { ...f.actor, assignmentId: 'continued-assignment' }, candidate = { ...nextActor, ...f.scope, ...first }
  writeFileSync(join(work, 'code.txt'), 'next'); const next = await f.local.commit({ ...nextActor, paths: ['code.txt'], message: 'Next' })
  expect(git(work, ['rev-parse', 'HEAD']).toString().trim()).toBe(next.candidateSha)
  expect(() => f.local.assertCandidate({ ...candidate, ticketId: 'unrelated-ticket' })).toThrow(first.candidateSha)
  const proof = await f.local.exportCandidate(candidate); expect(proof.expectedHead).toBe(f.scope.baseSha)
  f.restart(); expect(await f.local.exportCandidate(candidate)).toEqual(proof)
  await expect(f.local.exportCandidate({ ...candidate, ...next })).rejects.toThrow(first.candidateSha)
}, 45_000)

it('rejects an ordinary unregistered commit and a merge with an unregistered second parent before export', async () => {
  const f = fixture(), prepared = await f.local.prepare(f.input), work = join(f.actor.directory, prepared.worktree)
  writeFileSync(join(work, 'code.txt'), 'trusted'); const owned = await f.local.commit({ ...f.actor, paths: ['code.txt'], message: 'Owned' })
  git(work, ['checkout', '-qb', 'unrelated', f.scope.baseSha]); writeFileSync(join(work, 'other.txt'), 'other ticket')
  git(work, ['add', 'other.txt']); git(work, ['commit', '-qm', 'Other ticket']); const other = git(work, ['rev-parse', 'HEAD']).toString().trim()
  await expect(f.local.commit({ ...f.actor, paths: ['other.txt'], message: 'Claim the existing parent' })).rejects.toThrow(other)
  await expect(f.local.exportCandidate({ ...f.actor, ...f.scope, candidateSha: other })).rejects.toThrow(other)
  git(work, ['checkout', '-q', 'work']); git(work, ['merge', '--no-ff', '--no-edit', 'unrelated']); const mixed = git(work, ['rev-parse', 'HEAD']).toString().trim()
  expect(git(work, ['rev-parse', mixed + '^2']).toString().trim()).toBe(other)
  await expect(f.local.exportCandidate({ ...f.actor, ...f.scope, candidateSha: mixed })).rejects.toThrow(mixed)
  const proof = await f.local.exportCandidate({ ...f.actor, ...f.scope, ...owned }); expect(proof.commits).toEqual([owned.candidateSha])
}, 45_000)

it('checks the seed hash and the issued export bytes before using a previous receipt', async () => {
  const f = fixture(), seedFile = join(f.packs, f.input.seed.sha256 + '.pack'), original = readFileSync(seedFile)
  const corrupt = Buffer.from(original); corrupt[12] = corrupt[12]! ^ 1; writeFileSync(seedFile, corrupt)
  await expect(f.local.prepare(f.input)).rejects.toThrow(/SHA-256/)
  expect(f.local.hasWorkspace(f.actor.ticketId, f.scope.repository, f.scope.head, f.scope.base)).toBe(false)
  writeFileSync(seedFile, original); const prepared = await f.local.prepare(f.input), work = join(f.actor.directory, prepared.worktree)
  writeFileSync(join(work, 'code.txt'), 'checked'); const commit = await f.local.commit({ ...f.actor, paths: ['code.txt'], message: 'Checked' })
  const proof = await f.local.exportCandidate({ ...f.actor, ...f.scope, ...commit }), out = join(f.packs, proof.pack.sha256 + '.pack')
  writeFileSync(out, 'broken'); f.restart()
  await expect(f.local.exportCandidate({ ...f.actor, ...f.scope, ...commit })).rejects.toThrow(/SHA-256/)
}, 45_000)

it('finishes the same interrupted local commit after reopening SQLite without disturbing another Git lock', async () => {
  const f = fixture(), prepared = await f.local.prepare(f.input), work = join(f.actor.directory, prepared.worktree)
  const lock = join(work, '.git', 'index.lock'); writeFileSync(lock, 'other command')
  writeFileSync(join(work, 'code.txt'), 'after recovery'); const request = { ...f.actor, paths: ['code.txt'], message: 'Restartable' }
  await expect(f.local.commit(request)).rejects.toThrow(/其他 Git 操作/)
  expect(readFileSync(lock, 'utf8')).toBe('other command'); expect(git(work, ['rev-parse', 'HEAD']).toString().trim()).toBe(f.scope.baseSha)
  f.restart(); unlinkSync(lock); const commit = await f.local.commit({ ...request, assignmentId: 'next-assignment' })
  expect(git(work, ['rev-list', '--count', f.scope.baseSha + '..HEAD']).toString().trim()).toBe('1')
  expect(await f.local.commit(request)).toEqual(commit); expect(existsSync(lock)).toBe(false)
}, 45_000)

it('keeps witness Git isolated from the editable checkout config and rejects an invalidated live assignment', async () => {
  const f = fixture(), prepared = await f.local.prepare(f.input), work = join(f.actor.directory, prepared.worktree)
  const config = join(work, '.git', 'config'), original = readFileSync(config)
  writeFileSync(config, 'deliberately invalid config text\n'); writeFileSync(join(work, 'binary.dat'), Buffer.from([0, 1, 250]))
  const request = { ...f.actor, paths: ['binary.dat'], message: 'Retain binary' }
  await expect(f.local.commit({ ...request, check() { throw new Error('Assignment was replaced') } })).rejects.toThrow('Assignment was replaced')
  const commit = await f.local.commit(request); writeFileSync(config, original)
  expect(git(work, ['show', commit.candidateSha + ':binary.dat'])).toEqual(Buffer.from([0, 1, 250]))
}, 45_000)
