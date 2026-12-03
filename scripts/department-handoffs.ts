import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { PromptConfig, PromptVersion } from '../src/app/prompts.ts'

const roles = new Map<string, ('orchestrator' | 'worker')[]>([
  ['sj-group-intake', ['orchestrator']],
  ['sj-rd-management', ['orchestrator']],
  ['sj-requirements', ['orchestrator', 'worker']],
  ['sj-development', ['worker']],
  ['sj-independent-test', ['worker']],
])

function append(text: string, instructions: string): string {
  const heading = '## 跨部门取证与版本交接'
  const section = heading + '\n\n' + instructions
  const normalized = text.replaceAll('\r\n', '\n')
  const start = normalized.indexOf(heading)
  if (start !== -1) {
    if (normalized.slice(start).trimEnd() !== section) throw new Error('Review the existing handoff section before updating')
    return text
  }
  const addition = '\n\n' + section + '\n'
  return text + (text.includes('\r\n') ? addition.replaceAll('\n', '\r\n') : addition)
}

/** Prepare the saved team configuration and the separately installed Worker skill together. */
export function prepareHandoffs(current: Pick<PromptVersion, 'revision' | 'config'>, skillText: string) {
  const name = /^---\r?\nname: ([a-z0-9-]+)\r?\n/.exec(skillText)?.[1]
  const targets = name && roles.get(name)
  if (!name || !targets || !Object.hasOwn(current.config.skills, name)) throw new Error('Expected the matching department skill')
  if (!Number.isSafeInteger(current.revision) || current.revision < 0) throw new Error('Missing current prompt revision')
  const config: PromptConfig = structuredClone(current.config)
  const instructions = []
  for (const role of targets) {
    const override = config.overrides?.['runtime/' + role]
    if (!override) throw new Error('Expected a configured department prompt for ' + role)
    const file = new URL('../prompts/departments/' + name + '.' + role + '.md', import.meta.url)
    const text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trim()
    if (!text) throw new Error('Empty handoff instructions for ' + name)
    override.text = append(override.text, text)
    instructions.push(text)
  }
  const procedure = instructions.join('\n\n')
  config.skills[name] = append(config.skills[name]!, procedure)
  return { request: { config, baseRevision: current.revision }, skill: append(skillText, procedure) }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [view, skill, output] = process.argv.slice(2)
  if (!view || !skill || !output || process.argv.length !== 5) {
    throw new Error('Usage: node scripts/department-handoffs.ts prompts.json SKILL.md new-output-directory')
  }
  const { current } = JSON.parse(readFileSync(view, 'utf8').replace(/^\uFEFF/, ''))
  const draft = prepareHandoffs(current, readFileSync(skill, 'utf8'))
  mkdirSync(output, { mode: 0o700 })
  writeFileSync(join(output, 'SKILL.md'), draft.skill, { flag: 'wx', mode: 0o600 })
  writeFileSync(join(output, 'request.json'), JSON.stringify(draft.request, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}
