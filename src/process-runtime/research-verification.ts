import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ResearchSourceSchema, type ResearchSource } from './delegation-contract.ts'

export type ResearchVerdict =
  | { status: 'passed'; sourceDigest: string; candidateDigest: string; testDigest: string; tests: number; started: string; finished: string }
  | { status: 'rejected'; reason: string }

const reject = (reason: string): ResearchVerdict => ({ status: 'rejected', reason })
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const lf = (text: string) => text.replaceAll('\r\n', '\n')

// metrics-v1 pins executable context and tests independently of the submitted files.
// Only the two operands and comparison operator can vary. The suite decides their correctness.
const suiteHash = '07bb838b90187432d7cb023e71a5c5830878346cbabd3b7fae91b67e0d78b5c2'
const contextHash = '6855d3da1362f8ee24b00d4c7300ef6a71c19fe287347a83110c66142e149262'
const comparison = /(?:spent (?:<=?|>=?|===|!==) units\(maximum\)|units\(maximum\) (?:<=?|>=?|===|!==) spent)/

function reviewed(text: string) {
  const normalized = lf(text)
  const expression = normalized.match(comparison)
  return expression && sha(normalized.replace(comparison, '<comparison>')) === contextHash ? expression[0] : undefined
}

export function verifyResearchCandidate(snapshot: ResearchSource, candidate: Buffer): ResearchVerdict {
  const parsed = ResearchSourceSchema.safeParse(snapshot)
  if (!parsed.success) return reject('Invalid research snapshot')
  const [source, suite] = parsed.data.files
  const original = reviewed(source.content)
  if (!original || sha(lf(suite.content)) !== suiteHash) return reject('Source or tests outside reviewed metrics-v1 scope')
  const candidateDigest = sha(candidate)
  const text = candidate.toString('utf8')
  const proposed = reviewed(text)
  if (sha(text) !== candidateDigest || !proposed || original === proposed) return reject('Expected only a changed metrics comparison')

  let cwd: string | undefined
  try {
    cwd = mkdtempSync(join(tmpdir(), 'rsi-verify-'))
    const implementation = join(cwd, 'rsi-metrics.mjs')
    const tests = join(cwd, 'rsi-metrics.test.mjs')
    writeFileSync(implementation, candidate, { flag: 'wx' })
    writeFileSync(tests, suite.content, { flag: 'wx' })
    const started = new Date().toISOString()
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', tests], {
      cwd, windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 256 * 1024,
      env: { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd, TMPDIR: cwd },
    })
    if (result.error || result.signal || sha(readFileSync(implementation)) !== candidateDigest ||
      sha(readFileSync(tests)) !== suite.sha256) return reject('Incomplete or changed verification run')
    const lines = result.stdout.split(/\r?\n/)
    const failures = lines.filter(line => line.startsWith('not ok ')).map(line => line.slice(0, 200))
    if (failures.length) return reject('Original tests failed: ' + failures.slice(0, 3).join(' | '))
    const names = [...suite.content.matchAll(/^test\('([^']+)'/gm)].map(match => match[1])
    const results = lines.filter(line => line.startsWith('ok '))
    if (result.status !== 0 || names.length !== 10 || results.length !== names.length ||
      names.some((name, i) => results[i] !== 'ok ' + (i + 1) + ' - ' + name) ||
      !['tests 10', 'pass 10', 'fail 0', 'cancelled 0', 'skipped 0', 'todo 0'].every(row => lines.includes('# ' + row))) {
      return reject('Original test inventory did not complete')
    }
    return { status: 'passed', sourceDigest: snapshot.digest, candidateDigest, testDigest: suite.sha256,
      tests: names.length, started, finished: new Date().toISOString() }
  } catch {
    return reject('Verification environment unavailable')
  } finally {
    if (cwd) rmSync(cwd, { recursive: true, force: true })
  }
}
