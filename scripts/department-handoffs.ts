import { createHash } from 'node:crypto'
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

// Only replace exact, LF-normalized procedure bodies from 0ec09b9, 470641a, 7935b9f and 02552bb. Local edits require review.
const previousBodies = new Map<string, readonly string[]>([
  ['sj-rd-management.orchestrator', [
    '44198a60472cfa8b075625565ce7186d738bc983ce2a50c776296942a72deec3',
    '624e0842682e9b41aa4885007576fc73b112b22ab105fda5e97f2c8c0efa9944',
    '1ec0bb37efab3a28ae7115342fb0f4da1f6a5ee0d3e709c8043af60fe6c58e9b',
  ]],
  ['sj-requirements.worker', ['a2abcab27ad11b8c7132139d259d2e1a0fba5d21a2ef3515e3fd33880915fe4b']],
  ['sj-requirements', ['c65409c3bc00bf70575aa7cf55ee4744674890156cb64611732ada83dd2926c0']],
  ['sj-independent-test.worker', ['d40a27b771a0ce0a987235cfe1ca570aae515f03363ab1dc5160cf8198c3fd8f']],
])

function append(text: string, instructions: string, key: string): string {
  const heading = '## 跨部门取证与版本交接'
  const prefix = heading + '\n\n'
  const section = prefix + instructions
  const normalized = text.replaceAll('\r\n', '\n')
  const start = normalized.indexOf(heading)
  let addition = '\n\n' + section + '\n'
  if (start !== -1) {
    const current = normalized.slice(start).trimEnd()
    if (current === section) return text
    const digest = createHash('sha256').update(current.slice(prefix.length)).digest('hex')
    if (!current.startsWith(prefix) || !previousBodies.get(key)?.includes(digest)) {
      throw new Error('Review the existing handoff section before updating')
    }
    addition = section + '\n'
    text = text.slice(0, text.indexOf(heading))
  }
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
    override.text = append(override.text, text, name + '.' + role)
    instructions.push(text)
  }
  const procedure = instructions.join('\n\n')
  const key = targets.length === 1 ? name + '.' + targets[0] : name
  config.skills[name] = append(config.skills[name]!, procedure, key)
  return { request: { config, baseRevision: current.revision }, skill: append(skillText, procedure, key) }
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
