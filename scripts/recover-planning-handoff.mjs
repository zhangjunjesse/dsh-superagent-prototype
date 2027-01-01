#!/usr/bin/env node
/** Run against a stopped DSH profile. --apply queues a verified request for the next start of its original department. */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const usage = `node scripts/recover-planning-handoff.mjs --home <DSH 主目录> --org <部门编号> --ticket <工单编号> --wait <等待编号> [--hub-dir <hub.sqlite 所在目录>] [--dry-run | --apply] [--json]
默认只核对。请先停止有关服务并保留备份。--apply 会登记恢复申请。
原部门下次启动时会重新核对，并安排审核这三份文档。之后再次运行 --dry-run 查看结果。`
const source = new URL('../src/process-runtime/recover-planning-handoff.ts', import.meta.url)
const useSource = existsSync(source) && !fileURLToPath(source).split(/[\\/]/).includes('node_modules')
if (useSource && !process.execArgv.includes('--experimental-transform-types')) {
  const child = spawnSync(process.execPath, ['--experimental-transform-types', '--disable-warning=ExperimentalWarning',
    fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit' })
  process.exitCode = child.status ?? 1
} else {
  const json = process.argv.includes('--json')
  try {
    const { values } = parseArgs({ options: {
      home: { type: 'string' }, org: { type: 'string' }, ticket: { type: 'string' }, wait: { type: 'string' },
      'hub-dir': { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' },
      json: { type: 'boolean' }, help: { type: 'boolean' },
    } })
    if (values.help) console.log(usage)
    else {
      if (!values.home || !values.org || !values.ticket || !values.wait || values['dry-run'] && values.apply) throw new Error(usage)
      const { recoverPlanningHandoff } = await import(useSource ? source.href : '../lib/process-runtime.js')
      const result = recoverPlanningHandoff({ ...values, hubDir: values['hub-dir'] ?? process.env.SUPERJARVIS_DATA_DIR ?? join(homedir(), '.superjarvis') })
      const message = { verified: '三份文档和委派记录核对通过。尚未申请恢复。', queued: '已登记恢复申请，等待原部门启动后重新核对。', applied: '原部门已重新安排方案审核。' }
      console.log(json ? JSON.stringify(result) : message[result.status])
    }
  } catch (error) {
    const message = error.name === 'ZodError' ? '记录格式不符，不能恢复。' : error.message
    console.error(json ? JSON.stringify({ status: 'blocked', message }) : message)
    process.exitCode = 1
  }
}
