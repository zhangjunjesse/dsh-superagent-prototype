import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ResearchSourceSchema, type ResearchSource } from './delegation-contract.ts'

export type ResearchRepair = { baseDigest: string; from: string; to: string; candidateDigest: string }
export type ResearchVerdict =
  | { status: 'passed'; sourceDigest: string; candidateDigest: string; testDigest: string; tests: number; started: string; finished: string }
  | { status: 'rejected'; reason: string; failedComparison?: string; repair?: ResearchRepair }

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

function reviewedComparison([source, suite]: ResearchSource['files']) {
  return sha(lf(suite.content)) === suiteHash ? reviewed(source.content) : undefined
}

/** Preview and execution must agree on the exact pinned source and original test scope. */
export function canVerifyResearchSource(snapshot: unknown): boolean {
  const parsed = ResearchSourceSchema.safeParse(snapshot)
  return parsed.success && !!reviewedComparison(parsed.data.files)
}

// Truth values for left < right, left == right, left > right, respectively.
const relations = new Map([['<', '100'], ['<=', '110'], ['===', '010'], ['!==', '101'], ['>=', '011'], ['>', '001']])

const comparisons = Array.from(relations, ([op, bits]) => [
  { op, bits, reversed: false, expression: `spent ${op} units(maximum)` },
  { op, bits: [...bits].reverse().join(''), reversed: true, expression: `units(maximum) ${op} spent` },
]).flat()

const relation = (expression: string) => comparisons.find(item => item.expression === expression)

/** Change one outcome of the original comparison. Prefer keeping the direction
 * of an inequality. Remove known failures, including reversed spellings, before resolving ties. */
function proposeRepair(original: string, from: string, text: string, previous: readonly string[]): ResearchRepair | undefined {
  const source = relation(original)
  if (!source) return
  const excluded = new Set([from, ...previous].map(expr => relation(expr)?.bits))
  if (excluded.has(undefined)) return
  const neighbors = comparisons.filter(next => next.reversed === source.reversed &&
    [...next.bits].filter((bit, index) => bit !== source.bits[index]).length === 1)
  const sameDirection = neighbors.filter(next => next.op.startsWith(source.op.charAt(0)))
  const choices = (sameDirection.length ? sameDirection : neighbors).filter(next => !excluded.has(next.bits))
  const [choice] = choices
  if (!choice || choices.length !== 1) return
  const to = choice.expression
  return { baseDigest: sha(text), from, to, candidateDigest: sha(text.replace(from, to)) }
}

function suiteCommand(cwd: string) {
  const implementation = join(cwd, 'rsi-metrics.mjs')
  const tests = join(cwd, 'rsi-metrics.test.mjs')
  const args = ['--test', '--test-reporter=tap', tests]
  const options = { cwd, windowsHide: true, encoding: 'utf8' as const, timeout: 15000, maxBuffer: 256 * 1024,
    env: { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd, TMPDIR: cwd } }
  return { implementation, tests, args, options }
}

function suiteInventory(content: string, stdout: string, status: number | null) {
  const lines = stdout.split(/\r?\n/)
  const names = [...content.matchAll(/^test\('([^']+)'/gm)].map(match => match[1])
  const results = lines.filter(line => /^(?:not )?ok /.test(line))
  const failures = results.filter(line => line.startsWith('not ok '))
  if (status !== (failures.length ? 1 : 0) || names.length !== 10 || results.length !== names.length ||
    names.some((name, i) => results[i]?.replace(/^not /, '') !== 'ok ' + (i + 1) + ' - ' + name) ||
    !['tests 10', 'pass ' + (10 - failures.length), 'fail ' + failures.length,
      'cancelled 0', 'skipped 0', 'todo 0'].every(row => lines.includes('# ' + row))) return
  return { count: names.length, failures }
}

export function verifyResearchCandidate(snapshot: ResearchSource, candidate: Buffer, previous: readonly string[] = []): ResearchVerdict {
  const parsed = ResearchSourceSchema.safeParse(snapshot)
  if (!parsed.success) return reject('Invalid research snapshot')
  const [, suite] = parsed.data.files
  const original = reviewedComparison(parsed.data.files)
  if (!original) return reject('Source or tests outside reviewed metrics-v1 scope')
  const candidateDigest = sha(candidate)
  const text = candidate.toString('utf8')
  const proposed = reviewed(text)
  if (sha(text) !== candidateDigest || !proposed || original === proposed) return reject('Expected only a changed metrics comparison')

  let cwd: string | undefined
  try {
    cwd = mkdtempSync(join(tmpdir(), 'rsi-verify-'))
    const { implementation, tests, args, options } = suiteCommand(cwd)
    writeFileSync(implementation, candidate, { flag: 'wx' })
    writeFileSync(tests, suite.content, { flag: 'wx' })
    const started = new Date().toISOString()
    const result = spawnSync(process.execPath, args, options)
    if (result.error || result.signal || sha(readFileSync(implementation)) !== candidateDigest ||
      sha(readFileSync(tests)) !== suite.sha256) return reject('Incomplete or changed verification run')
    const inventory = suiteInventory(suite.content, result.stdout, result.status)
    if (!inventory) return reject('Original test inventory did not complete')
    const { count, failures } = inventory
    if (failures.length) {
      const repair = proposeRepair(original, proposed, text, previous)
      return { status: 'rejected', reason: `Original tests failed: ${failures.length}/${count} | ${failures.join(' | ')}`,
        failedComparison: proposed, ...(repair && { repair }) }
    }
    return { status: 'passed', sourceDigest: snapshot.digest, candidateDigest, testDigest: suite.sha256,
      tests: count, started, finished: new Date().toISOString() }
  } catch {
    return reject('Verification environment unavailable')
  } finally {
    if (cwd) rmSync(cwd, { recursive: true, force: true })
  }
}

type ResearchSuggestion =
  | { status: 'proposed'; content: string; sourceDigest: string; candidateDigest: string }
  | { status: 'unavailable'; reason: string }

async function trialComparison(content: string, suite: ResearchSource['files'][1],
  signal?: AbortSignal, authorizeTrial?: () => void | Promise<void>) {
  signal?.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'rsi-verify-'))
  try {
    const { implementation, tests, args, options } = suiteCommand(cwd)
    await writeFile(implementation, content, { flag: 'wx' })
    await writeFile(tests, suite.content, { flag: 'wx' })
    // Authorization can change while the temporary files are being prepared.
    signal?.throwIfAborted()
    await authorizeTrial?.()
    signal?.throwIfAborted()
    let inventory: ReturnType<typeof suiteInventory>
    await new Promise<void>(resolve => {
      // Run this single suite in the process owned by the cancellation signal.
      const isolation = process.versions.node.startsWith('22.') ? '--experimental-test-isolation=none' : '--test-isolation=none'
      const child = execFile(process.execPath, [isolation, ...args], { ...options, signal }, (error, stdout) => {
        if (!error || (!error.killed && !error.signal && error.code === 1))
          inventory = suiteInventory(suite.content, stdout, error ? 1 : 0)
      })
      child.once('close', resolve)
    })
    signal?.throwIfAborted()
    if (!inventory || sha(await readFile(implementation)) !== sha(content) ||
      sha(await readFile(tests)) !== suite.sha256) throw new Error('Incomplete or changed verification run')
    return inventory.failures.length === 0
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

/** Search the reviewed operators in the submitted operand order. Each represents a distinct relation. */
export async function suggestResearchCandidate(snapshot: unknown, signal?: AbortSignal,
  authorizeTrial?: () => void | Promise<void>): Promise<ResearchSuggestion> {
  const parsed = ResearchSourceSchema.safeParse(snapshot)
  if (!parsed.success) return { status: 'unavailable', reason: 'Invalid research snapshot' }
  const { files: [source, suite], digest } = parsed.data
  const expression = reviewedComparison(parsed.data.files)
  const original = expression && relation(expression)
  if (!original) return { status: 'unavailable', reason: 'Source or tests outside reviewed metrics-v1 scope' }
  try {
    const trial = (content: string) => trialComparison(content, suite, signal, authorizeTrial)
    if (await trial(source.content)) return { status: 'unavailable', reason: 'Original tests already pass' }
    let passing: string | undefined
    for (const candidate of comparisons) {
      if (candidate.reversed !== original.reversed || candidate.bits === original.bits) continue
      const content = source.content.replace(original.expression, candidate.expression)
      if (await trial(content)) {
        if (passing !== undefined) return { status: 'unavailable', reason: 'Multiple reviewed comparisons pass' }
        passing = content
      }
    }
    signal?.throwIfAborted()
    await authorizeTrial?.()
    signal?.throwIfAborted()
    if (passing === undefined) return { status: 'unavailable', reason: 'No reviewed comparison passed' }
    return { status: 'proposed', sourceDigest: digest, candidateDigest: sha(passing), content: passing }
  } catch {
    return { status: 'unavailable', reason: 'Incomplete or changed verification run' }
  }
}
