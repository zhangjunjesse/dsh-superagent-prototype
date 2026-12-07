import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ResearchSourceSchema } from '../src/process-runtime/delegation-contract.ts'
import { suggestResearchCandidate, verifyResearchCandidate } from '../src/process-runtime/research-verification.ts'

vi.mock('node:child_process', { spy: true })

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const code = readFileSync('scripts/rsi-metrics.mjs', 'utf8')
const suite = readFileSync('scripts/rsi-metrics.test.mjs', 'utf8')
const original = 'spent > units(maximum)'
const broken = code.replace(original, 'spent >= units(maximum)')

it('checks current authorization before starting each trial', async () => {
  const runner = vi.mocked(execFile)
  runner.mockClear()
  let allowed = true
  const result = await suggestResearchCandidate(snapshot(), undefined, () => {
    if (!allowed) throw new Error('Draft authorization ended')
    allowed = false
  })
  expect(result.status).toBe('unavailable')
  expect(runner).toHaveBeenCalledTimes(1)
}, 20000)

it('waits for native file access before launching the original suite', async () => {
  const runner = vi.mocked(execFile)
  runner.mockClear()
  const reached = Promise.withResolvers<void>()
  const grant = Promise.withResolvers<void>()
  const pending = suggestResearchCandidate(snapshot(), undefined, async () => {
    reached.resolve()
    await grant.promise
    throw new Error('Native write access was removed')
  })
  await reached.promise
  const premature = runner.mock.calls.length
  grant.resolve()
  expect((await pending).status).toBe('unavailable')
  expect(premature).toBe(0)
  expect(runner).not.toHaveBeenCalled()
}, 20000)

it('cancels a running trial before any further search', async () => {
  const stop = new AbortController()
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  const runner = vi.mocked(execFile)
  runner.mockClear()
  let killed = false
  runner.mockImplementationOnce((file, args, options, callback) => {
    const child = real.execFile(file, args, options, callback)
    child.once('spawn', () => {
      stop.abort()
      killed = child.killed
    })
    return child
  })
  const result = await suggestResearchCandidate(snapshot(), stop.signal)
  expect(result.status).toBe('unavailable')
  expect(killed).toBe(true)
  expect(runner).toHaveBeenCalledTimes(1)
}, 20000)
function snapshot(implementation = broken, tests = suite) {
  const files = [implementation, tests].map((content, index) => ({
    path: index ? 'scripts/rsi-metrics.test.mjs' : 'scripts/rsi-metrics.mjs', sha256: sha(content), content,
  }))
  return ResearchSourceSchema.parse({ files, digest: sha(JSON.stringify(files.map(file => [file.path, file.sha256]))) })
}

it.each([original, 'units(maximum) < spent'])('executes original tests and binds an accepted %s to its exact bytes', expression => {
  const input = snapshot()
  const candidate = code.replace(original, expression)
  const result = verifyResearchCandidate(input, Buffer.from(candidate))
  expect(result).toMatchObject({ status: 'passed', tests: 10, sourceDigest: input.digest,
    candidateDigest: sha(candidate), testDigest: sha(suite) })
  if (result.status === 'passed') expect(Date.parse(result.finished)).toBeGreaterThanOrEqual(Date.parse(result.started))
}, 20000)

it('rejects a syntactically allowed wrong fix with actual failing case feedback', () => {
  const result = verifyResearchCandidate(snapshot(), Buffer.from(code.replace(original, 'spent < units(maximum)')))
  expect(result).toMatchObject({status:'rejected', reason:expect.stringContaining('comparison counts failed attempts')})
  if (result.status === 'rejected') {
    expect(result.reason).toContain('Original tests failed: 6/10')
    expect([...result.reason.matchAll(/not ok (\d+) - /g)].map(match => match[1])).toEqual(['4','5','6','7','8','10'])
  }
}, 20000)

it('does not admit unrelated edits, changed tests, unreviewed inputs or unchanged candidates', () => {
  for (const [input, candidate] of [
    [snapshot(), code + '\n// unreviewed'],
    [snapshot(), code.replace(original,'spent > units(maximum) || true')],
    [snapshot(), broken],
    [snapshot(broken, suite + '\n// other tests'), code],
    [snapshot(broken + '\n// other source'), code],
    [{...snapshot(), digest:'0'.repeat(64)}, code],
  ] as const) {
    const result = verifyResearchCandidate(input, Buffer.from(candidate))
    expect(result.status).toBe('rejected')
    expect(result).not.toHaveProperty('repair')
  }
})

it.each([
  ['spent >= units(maximum)', 'spent < units(maximum)', original],
  ['units(maximum) <= spent', 'spent < units(maximum)', 'units(maximum) < spent'],
  ['spent <= units(maximum)', 'spent !== units(maximum)', 'spent < units(maximum)'],
])('derives a proposal from %s after rejecting %s, preserving the submitted line endings', (before, from, to) => {
  const input = snapshot(code.replace(original, before))
  const base = code.replaceAll('\r\n', '\n').replace(original, from)
  const result = verifyResearchCandidate(input, Buffer.from(base))
  expect(result).toMatchObject({status:'rejected', failedComparison:from,
    repair:{baseDigest:sha(base), from, to, candidateDigest:sha(base.replace(from,to))}})
  if (to === 'spent < units(maximum)') {
    const next = verifyResearchCandidate(input, Buffer.from(base.replace(from,to)), [from])
    expect(next.status).toBe('rejected')
    expect(next).not.toHaveProperty('repair')
  }
}, 20000)

it('does not break ties by operator order and excludes equivalent failures across operand order', () => {
  const input = snapshot(code.replace(original, 'spent === units(maximum)'))
  const candidate = Buffer.from(code.replace(original, 'spent !== units(maximum)'))
  const tied = verifyResearchCandidate(input, candidate)
  expect(tied.status).toBe('rejected')
  expect(tied).not.toHaveProperty('repair')
  expect(verifyResearchCandidate(input, candidate, ['units(maximum) >= spent'])).toMatchObject({
    status:'rejected', repair:{to:'spent >= units(maximum)'},
  })
}, 20000)

it('finds a passing comparison from the submitted bytes while the actor remains responsive', async () => {
  const source = code.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n').replace(original, 'units(maximum) === spent')
  const input = snapshot(source)
  const expected = source.replace('units(maximum) === spent', 'units(maximum) < spent')
  let ticked = false
  const timer = setTimeout(() => { ticked = true }, 25)
  try {
    const result = await suggestResearchCandidate(input)
    expect(result).toEqual({ status: 'proposed', content: expected, sourceDigest: input.digest, candidateDigest: sha(expected) })
    expect(ticked).toBe(true)
    expect(verifyResearchCandidate(input, Buffer.from(expected)).status).toBe('passed')
  } finally {
    clearTimeout(timer)
  }
}, 40000)

it.each([original, 'units(maximum) < spent'])('declines an already passing original comparison %s', async expression => {
  const input = snapshot(code.replace(original, expression))
  expect(await suggestResearchCandidate(input)).toEqual({ status: 'unavailable', reason: 'Original tests already pass' })
}, 20000)

it('declines changed inputs outside the reviewed snapshot', async () => {
  for (const input of [null, { ...snapshot(), digest: '0'.repeat(64) }, snapshot(broken, suite + '\n'), snapshot(broken + '\n')]) {
    const result = await suggestResearchCandidate(input)
    expect(result.status).toBe('unavailable')
    expect(result).not.toHaveProperty('content')
  }
})

it.each(['ambiguous', 'incomplete'] as const)('withholds a proposal when trial evidence is %s', async scenario => {
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  const runner = vi.mocked(execFile)
  // The reviewed suite actually distinguishes every relation. At the process boundary
  // inject a second passing run or a truncated report after the first apparent winner.
  const cleanSuite = ['--test', '--test-reporter=tap', resolve('scripts/rsi-metrics.test.mjs')]
  runner.mockImplementationOnce((file, args, options, callback) => real.execFile(file, args, options, callback))
    .mockImplementationOnce((file, _args, options, callback) => real.execFile(file, cleanSuite, options, callback))
    .mockImplementationOnce((file, _args, options, callback) =>
      real.execFile(file, scenario === 'ambiguous' ? cleanSuite : ['-e', ''], options, callback))
  try {
    const result = await suggestResearchCandidate(snapshot())
    expect(result).toEqual({ status: 'unavailable', reason: scenario === 'ambiguous'
      ? 'Multiple reviewed comparisons pass' : 'Incomplete or changed verification run' })
  } finally {
    runner.mockReset()
  }
}, 20000)
