import { realpathSync, writeFileSync } from 'node:fs'
import { powershellQuote } from '../../src/infra/command-line.ts'

/** Launch the same fixture through the platform's real CLI entry point. */
export function nodeCli(file: string, body = ''): string {
  if (process.platform === 'win32') {
    writeFileSync(file + '.cjs', body)
    writeFileSync(file + '.ps1', `& ${powershellQuote(process.execPath)} ${powershellQuote(file + '.cjs')} @args\nexit $LASTEXITCODE\n`)
    return realpathSync(file + '.ps1')
  }
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 })
  return file
}
