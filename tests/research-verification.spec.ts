import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { ResearchSourceSchema } from '../src/process-runtime/delegation-contract.ts'
import { verifyResearchCandidate } from '../src/process-runtime/research-verification.ts'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const code = readFileSync('scripts/rsi-metrics.mjs', 'utf8')
const suite = readFileSync('scripts/rsi-metrics.test.mjs', 'utf8')
const original = 'spent > units(maximum)'
const broken = code.replace(original, 'spent >= units(maximum)')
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
}, 20000)

it('does not admit unrelated edits, changed tests, unreviewed inputs or unchanged candidates', () => {
  for (const [input, candidate] of [
    [snapshot(), code + '\n// unreviewed'],
    [snapshot(), code.replace(original,'spent > units(maximum) || true')],
    [snapshot(), broken],
    [snapshot(broken, suite + '\n// other tests'), code],
    [snapshot(broken + '\n// other source'), code],
    [{...snapshot(), digest:'0'.repeat(64)}, code],
  ] as const) expect(verifyResearchCandidate(input, Buffer.from(candidate)).status).toBe('rejected')
})
