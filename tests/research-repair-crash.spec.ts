import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { ResearchSourceSchema } from '../src/process-runtime/delegation-contract.ts'
import { TaskFiles } from '../src/process-runtime/task-files.ts'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const inputs = ['original source', 'original test'].map((content, i) => ({
  path: i ? 'scripts/rsi-metrics.test.mjs' : 'scripts/rsi-metrics.mjs', content, sha256: sha(content),
}))
const snapshot = ResearchSourceSchema.parse({
  files: inputs, digest: sha(JSON.stringify(inputs.map(({ path, sha256 }) => [path, sha256]))),
})
const name = 'rsi-metrics.mjs', base = 'x < y', patched = 'x > y'
const repair = { from: '<', to: '>', baseDigest: sha(base), candidateDigest: sha(patched) }
const fixture = fileURLToPath(new URL('./fixtures/research-repair-crash.mjs', import.meta.url))
const identity = (path: string) => lstatSync(path, { bigint: true }).ino

function interrupt(checkpoint: 'moved' | 'linked') {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'repair-crash-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const execution = join(root, 'work'), file = join(execution, name), operationId = randomUUID()
  mkdirSync(execution)
  const reopen = (assignment = 'attempt') => new TaskFiles(root, execution, {
    executionDirectory: id => id === 'ticket' ? execution : undefined,
    assignmentId: () => assignment,
  })
  reopen().materializeResearch('ticket', snapshot)
  writeFileSync(file, base)
  const original = identity(file)
  let committedIdentity: string | undefined
  const killAt = (checkpoint: 'moved' | 'linked' | 'restoring' | 'cleaning') => {
    const child = spawnSync(process.execPath, ['--experimental-transform-types', fixture], {
      input: JSON.stringify({ root, execution, file, checkpoint, snapshot, repair, operationId, committedIdentity }),
      timeout: 10000, encoding: 'utf8', windowsHide: true,
    })
    expect(child.error).toBeUndefined()
    expect(child.status, child.stderr).not.toBe(0)
    expect(readFileSync(join(root, checkpoint), 'utf8'), child.stderr).toBe(checkpoint)
  }
  killAt(checkpoint)
  expect(existsSync(file)).toBe(checkpoint === 'linked')
  const leftovers = () => readdirSync(execution).filter(entry => entry !== name && entry !== 'rsi-source')
  const displaced = leftovers().map(entry => join(execution, entry)).find(path => identity(path) === original)
  if (!displaced) throw new Error('Rejected file missing after process death')
  expect(readFileSync(displaced, 'utf8')).toBe(base)
  const recover = (applied: boolean, assignment = 'attempt') => {
    const result = reopen(assignment).recoverResearchRepair('ticket', 'attempt', snapshot, repair, operationId,
      applied ? committedIdentity : undefined)
    if (result.state === 'applied') committedIdentity = result.identity
    return result.state
  }
  const candidate = () => reopen().researchCandidate('ticket', [{ path: name }], snapshot).toString()
  return { file, original, displaced, recover, candidate, leftovers, killAt }
}

it('restores the displaced original after a kill before linking, even on repeated restart', () => {
  const f = interrupt('moved')
  for (let restart = 0; restart < 2; restart++) {
    expect(f.recover(false)).toBe('restored')
    expect(identity(f.file)).toBe(f.original)
    expect(f.candidate()).toBe(base)
    expect(f.leftovers()).toEqual([])
  }
})

it('retains ownership evidence across restarts until the applied record is durable', () => {
  const f = interrupt('linked'), linked = identity(f.file)
  expect(() => f.recover(false, 'reassigned')).toThrow()
  for (let restart = 0; restart < 2; restart++) {
    expect(f.recover(false)).toBe('applied')
    expect(identity(f.file)).toBe(linked)
    expect(lstatSync(f.file).nlink).toBe(2)
    expect(readFileSync(f.displaced, 'utf8')).toBe(base)
  }
  for (let restart = 0; restart < 2; restart++) {
    expect(f.recover(true)).toBe('applied')
    expect(identity(f.file)).toBe(linked)
    expect(f.candidate()).toBe(patched)
    expect(f.leftovers()).toEqual([])
  }
})

it.each(['another writer', patched, base])('preserves a concurrent arrival after the move without claiming "%s"', content => {
  const f = interrupt('moved')
  writeFileSync(f.file, content, { flag: 'wx' })
  const arrival = identity(f.file)
  for (let restart = 0; restart < 2; restart++) {
    expect(() => f.recover(false)).toThrow()
    expect(identity(f.file)).toBe(arrival)
    expect(readFileSync(f.file, 'utf8')).toBe(content)
    expect(readFileSync(f.displaced, 'utf8')).toBe(base)
  }
  rmSync(f.file)
  expect(f.recover(false)).toBe('restored')
  expect(f.candidate()).toBe(base)
})

it('rejects a concurrent in-place edit even when the candidate and stage still share identity', () => {
  const f = interrupt('linked')
  const linked = identity(f.file)
  expect(lstatSync(f.file).nlink).toBe(2)
  writeFileSync(f.file, 'third-party changes')
  expect(() => f.recover(false)).toThrow()
  expect(identity(f.file)).toBe(linked)
  expect(readFileSync(f.file, 'utf8')).toBe('third-party changes')
  expect(readFileSync(f.displaced, 'utf8')).toBe(base)
  writeFileSync(f.file, patched)
  expect(f.recover(false)).toBe('applied')
  expect(f.recover(true)).toBe('applied')
  expect(f.candidate()).toBe(patched)
})

it('survives a second kill after restoring the rejected link but before releasing its backup', () => {
  const f = interrupt('moved')
  f.killAt('restoring')
  expect(identity(f.file)).toBe(f.original)
  expect(identity(f.displaced)).toBe(f.original)
  expect(lstatSync(f.file).nlink).toBe(2)
  expect(f.recover(false)).toBe('restored')
  expect(f.candidate()).toBe(base)
  expect(f.leftovers()).toEqual([])
})

it('resumes committed cleanup after a second kill just after unlinking the stage', () => {
  const f = interrupt('linked'), published = identity(f.file)
  expect(f.recover(false)).toBe('applied')
  f.killAt('cleaning')
  expect(lstatSync(f.file).nlink).toBe(1)
  expect(readFileSync(f.displaced, 'utf8')).toBe(base)
  expect(f.recover(true)).toBe('applied')
  expect(identity(f.file)).toBe(published)
  expect(f.candidate()).toBe(patched)
  expect(f.leftovers()).toEqual([])
})

it('does not complete cleanup when a different file contains the same approved revision', () => {
  const f = interrupt('linked')
  expect(f.recover(false)).toBe('applied')
  f.killAt('cleaning')
  const protectedCopy = f.file + '.displaced'
  linkSync(f.file, protectedCopy)
  rmSync(f.file)
  writeFileSync(f.file, patched, { flag:'wx' })
  const replacement = identity(f.file)
  expect(replacement).not.toBe(identity(protectedCopy))
  expect(() => f.recover(true)).toThrow()
  expect(identity(f.file)).toBe(replacement)
  expect(readFileSync(f.displaced,'utf8')).toBe(base)
})

it.each(['moved', 'linked'] as const)('keeps a damaged backup and blocks recovery after %s', checkpoint => {
  const f = interrupt(checkpoint)
  writeFileSync(f.displaced, 'damaged backup')
  const before = f.leftovers()
  expect(() => f.recover(false)).toThrow()
  expect(f.leftovers()).toEqual(before)
  expect(readFileSync(f.displaced, 'utf8')).toBe('damaged backup')
  if (checkpoint === 'linked') expect(readFileSync(f.file, 'utf8')).toBe(patched)
  else expect(existsSync(f.file)).toBe(false)
})

it('preserves the staged link if the backup disappears before committed cleanup starts', () => {
  const f = interrupt('linked')
  expect(f.recover(false)).toBe('applied')
  rmSync(f.displaced)
  expect(() => f.recover(true)).toThrow(/conflict/)
  expect(lstatSync(f.file).nlink).toBe(2)
  expect(readFileSync(f.file,'utf8')).toBe(patched)
})

it('refuses an extra link to the revision during recognition and committed cleanup', () => {
  const f = interrupt('linked'), alias = f.file + '.alias'
  expect(f.recover(false)).toBe('applied')
  linkSync(f.file, alias)
  for (const applied of [false, true]) {
    expect(() => f.recover(applied)).toThrow()
    expect(lstatSync(f.file).nlink).toBe(3)
    expect(readFileSync(alias, 'utf8')).toBe(patched)
    expect(readFileSync(f.displaced, 'utf8')).toBe(base)
  }
  rmSync(alias)
  expect(f.recover(false)).toBe('applied')
  expect(f.recover(true)).toBe('applied')
  expect(f.candidate()).toBe(patched)
})
