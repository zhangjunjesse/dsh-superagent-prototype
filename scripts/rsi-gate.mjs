import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { run } from 'node:test'
import { spec } from 'node:test/reporters'

// Keep required files explicit so deleting a suite cannot silently remove it from the gate.
const files = new Set([
  'rsi-gate.test.mjs', 'rsi-verify.test.mjs', 'rsi-package.test.mjs', 'rsi-worker.test.mjs', 'rsi-package.e2e.mjs',
  'rsi-recovery.test.mjs', 'rsi-research.native.mjs', 'rsi-metrics.test.mjs', 'rsi-instance.e2e.mjs',
])
for (const name of readdirSync('scripts').sort()) {
  if (/^rsi-.*\.(test|native|e2e)\.mjs$/.test(name)) files.add(name)
}
const results = run({ files: Array.from(files, name => 'scripts/' + name), concurrency: 1 })
const missing = new Set(Array.from(files, name => resolve('scripts', name)))
results.on('test:fail', () => { process.exitCode = 1 })
results.on('test:pass', event => {
  if (event.skip || event.todo) process.exitCode = 1
  // Node reports an empty module as a passing test named after the file itself.
  if (event.file && event.details.type === 'test' && resolve(event.name) !== event.file) missing.delete(event.file)
})
results.on('end', () => {
  for (const file of missing) {
    console.error('No tests passed in ' + file)
    process.exitCode = 1
  }
})
results.compose(spec).pipe(process.stdout)
