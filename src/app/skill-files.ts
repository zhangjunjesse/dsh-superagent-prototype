/** Loads packaged built-in skill definitions and prompt templates from disk. */
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { packagePath, packageRoot } from '../infra/paths.ts'
import type { RepoRole } from '../process-runtime/role-guidance.ts'

export const SOURCE_SKILL_NAMESPACE = 'dsh-superagent'
/**
 * Reads a packaged text file with normalized Unix line endings.
 * @throws Naming the file when it is missing or whitespace-only, because `dsh-superagent` cannot load without it.
 */
function packaged(path: string): { path: string; text: string } {
  let text: string
  try { text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n') }
  catch (error) {
    throw (error as NodeJS.ErrnoException).code === 'ENOENT' ? new Error(`Missing packaged file: ${path}`, { cause: error }) : error
  }
  if (!text.trim()) throw new Error(`Empty packaged file: ${path}`)
  return { path, text }
}

const fields = { name: z.string().trim().min(1).regex(/^[^\r\n]+$/), description: z.string().trim().min(1) }
const workspaceHeader = z.object(fields), packagedHeader = z.strictObject(fields)

// Each input line includes one implicit final line break. Folding preserves paragraphs
// and breaks on both sides of more-indented text. Chomp before trimming the public fields.
function joinScalar(lines: string[], fold: boolean, chomp: string) {
  const parts: string[] = []
  let empty = 0, previousIndented = false
  for (const line of lines) {
    if (!line) { empty++; continue }
    const indented = /^[ \t]/.test(line)
    if (parts.length && fold && !indented && !previousIndented) parts.push(empty ? '\n'.repeat(empty) : ' ')
    else parts.push('\n'.repeat(empty + (parts.length ? 1 : 0)))
    parts.push(line)
    previousIndented = indented
    empty = 0
  }
  if (chomp !== '-' && parts.length) parts.push('\n')
  if (chomp === '+') parts.push('\n'.repeat(empty))
  return parts.join('')
}

function blockScalar(marker: string, lines: string[]) {
  if (!/^[>|](?:[+-][1-9]?|[1-9][+-]?)?$/.test(marker)) throw new SyntaxError('Invalid block indicator')
  const width = Number(marker.match(/[1-9]/)?.[0]) || lines.find(line => line.trim())?.search(/[^ ]/) || 0
  const prefix = ' '.repeat(width), body: string[] = []
  let ended = false
  for (const line of lines) {
    if (!line.trim()) { if (!ended) body.push(''); continue }
    if (!line.startsWith(prefix) && line.trimStart().startsWith('#')) { ended = true; continue }
    if (!width || ended || !line.startsWith(prefix)) throw new SyntaxError('Invalid block indentation')
    body.push(line.slice(width))
  }
  return joinScalar(body, marker.startsWith('>'), marker.match(/[+-]/)?.[0] ?? '')
}

/** Inside quotes, even a line starting with # is text. Fold physical breaks separately
 * from escaped characters so a quoted newline or tab survives the fold. */
function quotedScalar(value: string, lines: string[], name: boolean) {
  const quote = value[0]!
  const decode = (raw: string): string => quote === "'" ? raw.replaceAll("''", "'")
    : JSON.parse('"' + raw.replaceAll('\t', '\\t') + '"')
  const parts: string[] = []
  let line = value.slice(1), next = 0
  for (;;) {
    let i = 0
    while (i < line.length) {
      if (quote === '"' && line[i] === '\\') i += 2
      else if (quote === "'" && line.startsWith("''", i)) i += 2
      else if (line[i] === quote) break
      else i++
    }
    if (i < line.length) {
      if (!/^(?:[ \t]+(?:#.*)?)?$/.test(line.slice(i + 1)) ||
          lines.slice(next).some(rest => !/^[ \t]*(?:#.*)?$/.test(rest)))
        throw new SyntaxError('Unexpected text after quoted scalar')
      parts.push(decode(line.slice(0, i)))
      return parts.join('')
    }
    if (name) throw new SyntaxError('Skill name must be on one line')
    // Only an unpaired backslash in double quotes consumes the physical line break.
    const escaped = i > line.length
    parts.push(decode(escaped ? line.slice(0, -1) : line.replace(/[ \t]+$/, '')))
    const start = next
    while (next < lines.length && !lines[next]!.trim()) next++
    if (!lines[next]?.startsWith(' ')) throw new SyntaxError('Missing indented continuation of quoted scalar')
    parts.push(next > start ? '\n'.repeat(next - start) : escaped ? '' : ' ')
    line = lines[next++]!.replace(/^[ \t]+/, '')
  }
}

function scalar(value: string, lines: string[], name: boolean) {
  if (/^['"]/.test(value)) return quotedScalar(value, lines, name)
  const plain = (line: string) => line.replace(/(?:^|[ \t])#.*$/, '').trim()
  if (/^[>|]/.test(value)) {
    if (name) throw new SyntaxError('Skill name must be on one line')
    return blockScalar(plain(value), lines)
  }
  const continuation = lines.filter(line => !line.trimStart().startsWith('#')).map(plain)
  if (name && continuation.some(Boolean)) throw new SyntaxError('Unexpected continuation')
  const text = [plain(value), ...continuation]
  // A list, mapping, alias or tag cannot stand in for a skill's text.
  if (/^(?:[\[\]{}&*!|>'"%@\x60]|[-?:](?:[ \t]|$))/.test(text.find(Boolean) ?? '') ||
      text.some(line => /:(?:[ \t]|$)/.test(line))) throw new SyntaxError('Expected a plain scalar')
  return joinScalar(text, true, '-')
}

/** Read only the skill frontmatter dialect. Preserve unknown keys for strict package
 * validation, but never interpret nested workspace metadata as skill instructions. */
function frontmatter(source: string) {
  const result: Record<string, string | null> = Object.create(null)
  const lines = source.slice(0, -1).split('\n')
  for (let i = 0; i < lines.length;) {
    const line = lines[i++]!
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const entry = /^([\w.-]+)[ \t]*:(?:[ \t]+(.*))?$/.exec(line)
    if (!entry || Object.hasOwn(result, entry[1]!)) throw new SyntaxError('Invalid or duplicate skill field')
    const key = entry[1]!, value = entry[2] ?? ''
    const start = i
    while (i < lines.length && (!lines[i]!.trim() || lines[i]!.startsWith(' ') ||
      (!/^[>|]/.test(value) && lines[i]!.startsWith('#')))) i++
    result[key] = key === 'name' || key === 'description' ? scalar(value, lines.slice(start, i), key === 'name') : null
  }
  return result
}

function load(directory: string, localName?: string, file = join(directory, 'SKILL.md')) {
  const { path, text } = packaged(file)
  // Older workspace skills could be standalone Markdown without frontmatter.
  if (localName && !text.startsWith('---')) return { name: localName, description: localName, content: text, path }
  const header = /^---\n([\s\S]*?\n)---\n+/.exec(text)
  const invalid = `Invalid packaged skill: ${path}`
  if (!header) throw new Error(invalid)
  // Validate the body without stripping Markdown indentation or its final newline.
  const content = text.slice(header[0].length)
  if (!content.trim()) throw new Error(invalid)
  let metadata: unknown
  try { metadata = frontmatter(header[1]!) }
  catch (cause) { throw new Error(invalid, { cause }) }
  const result = (localName ? workspaceHeader : packagedHeader).safeParse(metadata)
  if (!result.success) throw new Error(invalid)
  return { ...result.data, content, path }
}
export const bundledSkills = {
  feishu: load(packagePath('skills', `${SOURCE_SKILL_NAMESPACE}-feishu`)),
  github: load(packagePath('skills', `${SOURCE_SKILL_NAMESPACE}-github`)),
}

/** Only the card is registered. Its linked files remain available under the same skill directory on demand. */
export type VersionedSkill = Readonly<ReturnType<typeof load> & {
  kind: 'role' | 'runbook'
  resourceDirectory: string
  references: readonly string[]
}>

// Pin the physical package root. Neither an intermediate directory nor a linked file may redirect a read.
function checkFile(path: string, singleLink: boolean) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || (singleLink && stat.nlink !== 1) || !stat.size || realpathSync(path) !== path)
    throw new Error(`技能文件无效，请检查 ${path}`)
}

function validateReferencePath(resourceDirectory: string, target: string, local: boolean, singleLink: boolean, cardPath: string) {
  const parts = target.split('/')
  const validFormat = local
    ? parts[0] === 'references' && parts.length >= 2 && target.endsWith('.md') &&
      parts.slice(1).every(part => /^[\w-][\w.-]*$/.test(part) && part !== '.' && part !== '..')
    : /^references\/[\w-][\w.-]*\.md$/.test(target)
  if (!validFormat) throw new Error(`技能参考文件路径无效，请检查 ${cardPath}`)
  let current = resolve(resourceDirectory)
  for (let index = 0; index < parts.length - 1; index++) {
    current = join(current, parts[index]!)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat?.isDirectory() || stat.isSymbolicLink() || realpathSync(current) !== current) {
      throw new Error(`技能参考文件路径无效，请检查 ${join(resourceDirectory, target)}`)
    }
  }
  const reference = join(current, parts.at(-1)!)
  checkFile(reference, singleLink)
  return { path: reference, text: singleLink ? packaged(reference).text : undefined }
}

type CardSource = 'package' | 'workspace' | 'inspection'
const discovered = new WeakMap<VersionedSkill, CardSource>()
function readCard(path: string, name: string, kind: VersionedSkill['kind'], source: CardSource = 'package'): VersionedSkill {
  const local = source === 'workspace'
  checkFile(path, source !== 'package')
  const resourceDirectory = dirname(path)
  const skill = load(resourceDirectory, local ? name : undefined, path)
  if (skill.name !== name || !/^[a-z][a-z0-9-]*$/.test(name) || Object.hasOwn(bundledSkills, name))
    throw new Error(`技能名称无效或与目录不一致，请检查 ${path}`)
  const references = [...new Set(Array.from(skill.content.matchAll(/\]\((references\/[^)]+)\)/g), match => match[1]!))]
  if (!local && !references.length) throw new Error(`技能缺少参考文件链接，请检查 ${path}`)
  for (const target of references) {
    validateReferencePath(resourceDirectory, target, local, source !== 'package', path)
  }
  const card = Object.freeze({ ...skill, kind, resourceDirectory, references: Object.freeze(references) })
  discovered.set(card, source)
  return card
}

function discoverSkills(root: string) {
  const seen = new Map<string, VersionedSkill>()
  for (const [kind, directory] of [
    ['role', join(root, 'skills', 'sj-roles')],
    ['runbook', join(root, 'skills', 'project-runbooks')],
  ] as const) {
    if (realpathSync(directory) !== directory) throw new Error(`技能目录不能指向其他位置，请检查 ${directory}`)
    for (const name of readdirSync(directory).sort()) {
      const resourceDirectory = join(directory, name)
      const stat = lstatSync(resourceDirectory)
      if (stat.isSymbolicLink()) throw new Error(`技能目录不能指向其他位置，请检查 ${resourceDirectory}`)
      if (!stat.isDirectory()) continue
      const card = readCard(join(resourceDirectory, 'SKILL.md'), name, kind)
      if (seen.has(name)) throw new Error(`有多份同名技能，请检查 ${card.path}`)
      seen.set(name, card)
    }
  }
  return seen
}

let installed: ReadonlyMap<string, VersionedSkill> | undefined
/** The installed package is fixed for this process. Inspect explicitly supplied package roots independently. */
export function loadVersionedSkills(root?: string): ReadonlyMap<string, VersionedSkill> {
  if (root !== undefined) return discoverSkills(realpathSync(root))
  installed ??= discoverSkills(realpathSync(packageRoot()))
  return new Map(installed)
}

/** A role can narrow existing repository access. Selecting a card never grants access. */
export const roleRepositories = {
  'sj-coordinator': ['none', 'read-verify', 'branch-write', 'release-merge'],
  'sj-requirements': ['none', 'read-verify'],
  'sj-developer': ['branch-write'],
  'sj-qa-verifier': ['read-verify'],
  'sj-quality-reviewer': ['read-verify'],
  'sj-release-ops': ['release-merge'],
} as const satisfies Record<string, readonly RepoRole[]>
export type RoleSkill = keyof typeof roleRepositories

// Keep aliases out of the catalog itself: each installed card is advertised once.
const roleNames = new Map<string, RoleSkill>([
  ['sj-group-intake', 'sj-coordinator'], ['sj-rd-management', 'sj-coordinator'],
  ['sj-development', 'sj-developer'], ['sj-independent-test', 'sj-qa-verifier'],
  ['sj-quality-review', 'sj-quality-reviewer'], ['sj-release', 'sj-release-ops'],
  ['sj-ops', 'sj-release-ops'],
])
for (const name of Object.keys(roleRepositories) as RoleSkill[]) roleNames.set(name, name)

/** Resolves canonical role cards and legacy role aliases to the packaged role skill name. */
export function canonicalRoleSkill(name: string): RoleSkill | undefined {
  return roleNames.get(name)
}

/** External skills can have unrelated names. Only recognized role selections influence the prompt. */
export function selectedRoleSkills(values: readonly string[]): Set<RoleSkill> {
  const roles = new Set<RoleSkill>()
  for (const value of values) {
    const id = value.replaceAll('\\', '/').replace(/\/(?:SKILL\.md)?$/, '').split('/').at(-1)?.replace(/\.md$/, '')
    if (!id || !roleNames.has(id)) continue
    const role = roleNames.get(selection(value).id)
    if (role) roles.add(role)
  }
  return roles
}

function selection(value: string) {
  const path = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '')
  const parts = path.split('/')
  if (/[\0:]/.test(path) || parts.some(part => !part || part === '.' || part === '..'))
    throw new Error('技能路径必须在本部门的工作目录内。')
  const base = parts.at(-1)!
  const id = base === 'SKILL.md' ? parts.at(-2) : base.replace(/\.md$/, '')
  if (!id || !/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('请核对技能名称和文件路径。')
  const file = value === id ? undefined : base.endsWith('.md') ? path : path + '/SKILL.md'
  return { id, file, name: roleNames.get(id) ?? id }
}

type RoleLocations = {
  workspace?: string
  skillDirectory?: string
  roleSkillsDir?: string
  catalog?: ReadonlyMap<string, VersionedSkill>
}

// Walk from the trusted root. Only an absent file can fall back to a packaged card.
// A broken link in an intermediate directory must not look like a missing file.
function localCard(root: string, file: string, id: string) {
  let path = resolve(root)
  for (const part of file.split('/')) {
    path = join(path, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    if (stat.isSymbolicLink() || realpathSync(path) !== path) throw new Error('技能文件不能指向其他目录。')
  }
  return readCard(path, id, 'role', 'workspace')
}

function resolveCard({ id, name, file }: ReturnType<typeof selection>, locations: RoleLocations): VersionedSkill | undefined {
  const { workspace, skillDirectory, roleSkillsDir, catalog } = locations
  const installed = catalog?.get(name)
  if (installed?.kind === 'runbook') return file ? undefined : installed
  const paths = new Map<string, string>()
  if (file) paths.set(file, id)
  if (!file) {
    for (const key of new Set([id, name])) {
      for (const prefix of ['.dsh', '.agents']) paths.set(`${prefix}/skills/${key}/SKILL.md`, key)
    }
  }
  for (const root of new Set([workspace, skillDirectory])) {
    if (!root) continue
    for (const [path, key] of paths) {
      const local = localCard(root, path, key)
      if (local) return local
    }
  }
  // A missing relative path may only stand in for a known built-in role.
  if (file && !roleNames.has(id)) return
  if (roleSkillsDir !== undefined) {
    const path = join(roleSkillsDir, name, 'SKILL.md')
    if (!lstatSync(path, { throwIfNoEntry: false })) return
    return readCard(path, name, 'role', 'inspection')
  }
  return installed
}

/** Use a single selection policy for prompts, save and startup. Never cache a workspace across requests. */
export function resolveSkillFiles(values: Iterable<string>, locations: RoleLocations = {}) {
  const cards = new Map<string, VersionedSkill>(), missing: string[] = []
  const roots = locations.roleSkillsDir === undefined && !locations.catalog
    ? { ...locations, catalog: loadVersionedSkills() } : locations
  for (const value of new Set(values)) {
    const selected = selection(value)
    const card = resolveCard(selected, roots)
    if (!card) {
      missing.push(value)
      continue
    }
    const prior = cards.get(selected.name)
    if (prior && discovered.get(prior) === 'workspace') {
      if (discovered.get(card) !== 'workspace') continue
      if (prior.path !== card.path) throw new Error(`同名技能的内容不一致，请检查 ${selected.name}`)
    }
    cards.set(selected.name, card)
  }
  return { cards, missing }
}

// The process runtime already exports this loader. Keep the read-only health
// check on the same resolver without importing the process runtime into the app.
loadVersionedSkills.resolveSkillFiles = resolveSkillFiles

/** Resolve only links declared by this card and check again in case a file has been replaced. */
export function readSkillReference(skill: VersionedSkill, target: string): string {
  const source = discovered.get(skill)
  if (!source || !skill.references.includes(target)) throw new Error(`技能 ${skill.name} 未列出这个参考文件`)
  const singleLink = source !== 'package'
  const validated = validateReferencePath(skill.resourceDirectory, target, source === 'workspace', singleLink, skill.path)
  return validated.text ?? packaged(validated.path).text
}

/** Retain saved skills verbatim. Add only explicitly selected disk skills, once, without modifying a prompt revision. */
export function resolvePromptSkills(entries: readonly (readonly [string, string])[], selectedNames: readonly string[] = [],
  catalog?: ReadonlyMap<string, VersionedSkill>, workspace?: string): [string, string][] {
  const seen = new Map<string, string>()
  const requested = new Set(selectedNames.map(value => selection(value).name))
  for (const [key, content] of entries) {
    const canonical = roleNames.get(key)
    const name = canonical && requested.has(canonical) ? canonical : key
    if (seen.has(name) && seen.get(name) !== content) throw new Error(`同名技能的内容不一致，请检查 ${name}`)
    seen.set(name, content)
  }
  const pending = selectedNames.filter(value => !seen.has(selection(value).name))
  if (pending.length) {
    const { cards, missing } = resolveSkillFiles(pending, { catalog, workspace })
    if (missing.length) throw new Error(`找不到所选技能 ${missing[0]}，请检查技能名称和安装文件。`)
    for (const [name, skill] of cards) seen.set(name, skill.content)
  }
  return [...seen]
}
/**
 * Loads a built-in prompt file (`prompts/<name>.md`). The optional transform sees normalized one-sentence lines
 * before they are joined with spaces. Blank lines remain paragraph breaks.
 */
export function promptFile(name: string, transform?: (fileText: string) => string): string {
  const { text } = packaged(packagePath('prompts', `${name}.md`))
  const paragraphs = (transform ? transform(text) : text).trim().split(/\n(?:[ \t]*\n)+/)
  return paragraphs.map(paragraph => paragraph.split('\n').map(line => line.trim()).join(' ')).join('\n')
}
