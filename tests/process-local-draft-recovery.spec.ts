import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import type { RecoveryResult } from './fixtures/local-draft-recovery.ts'

const runNode = promisify(execFile)
const fixture = fileURLToPath(new URL('./fixtures/local-draft-recovery.ts', import.meta.url))

it.each(['stopped', 'read-only', 'retained'] as const)('reconciles the original local draft after push acknowledgement loss and a process restart (%s)', async scenario => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'local-pr-recovery-')))
  try {
    for (const phase of ['disconnected', 'recovered']) {
      await runNode(process.execPath, ['--experimental-transform-types', '--experimental-test-module-mocks', fixture, directory, phase, scenario],
        { windowsHide: true, timeout: 55000 })
    }
    const result: RecoveryResult = JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8'))
    expect(result.initialPid).not.toBe(result.recoveredPid)
    expect(result.routes).toEqual(['group/management', 'management/development'])
    expect(result.conversation).toBe('process:group')
    expect(result.workRef).toBeTruthy()
    expect(result.firstError).toContain('推送')
    expect(result.candidateSha).toMatch(/^[0-9a-f]{40}$/)
    expect(result.baseSha).toMatch(/^[0-9a-f]{40}$/)
    expect(result.baseSha).not.toBe(result.candidateSha)
    expect([result.source, result.target, result.contents]).toEqual([result.candidateSha, result.baseSha, 'from this order'])
    const push = { phase: 'disconnected', action: 'push', owner: 'management' }
    if (scenario === 'retained') {
      expect(result.retryError).toBe('')
      expect(result.attempts).toEqual([push, { phase: 'recovered', action: 'create', owner: 'management' }])
      expect(result.receipts).toHaveLength(1)
      const [pull] = result.receipts
      expect(pull).toMatchObject({ number: 31, state: 'open', draft: true, head: { ref: 'feature/filters', sha: result.candidateSha }, base: { ref: 'main', sha: result.baseSha } })
      const results = result.events.filter(event => event.kind === 'result' && event.text.includes(pull!.html_url))
      expect(results).toHaveLength(1)
      expect(results[0]!.text).toContain(result.candidateSha)
      return
    }
    expect(result.retryError).not.toBe('')
    if (scenario === 'stopped') expect(result.status).toBe('stopped')
    else {
      expect(result.status).not.toBe('stopped')
      expect(result.retryError).toMatch(/只读|撤销/)
    }
    expect(result.attempts).toEqual([push])
    expect(result.receipts).toEqual([])
    expect(result.history).toMatchObject({ registration: { repository: 'acme/widgets', head: 'feature/filters', base: 'main',
      workRef: result.workRef, candidateSha: result.candidateSha, baseSha: result.baseSha },
      latest: { state: 'pushed', actualHeadSha: result.candidateSha, actualBaseSha: result.baseSha } })
    const confirmed = result.events.filter(event => event.id.startsWith('github-draft:') && event.text.includes('本次读回来源 ' + result.candidateSha))
    expect(confirmed).toHaveLength(1)
    for (const part of ['acme/widgets', 'feature/filters', 'main', result.baseSha, '尚未发出创建草稿的请求']) expect(confirmed[0]!.text).toContain(part)
    expect(result.events.some(event => event.kind === 'result' && /github\.com\/acme\/widgets\/pull\//.test(event.text))).toBe(false)
  } finally { rmSync(directory, { recursive: true, force: true }) }
}, 90000)
