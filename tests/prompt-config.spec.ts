import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SKILL_NAME, Prompts, defaultPrompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { changedSections, lineDiff, partText, partWith, sectionText, skillNameFree, withOverride, withOverrides, withSection, withoutSkill }
  from '../src/client/prompt-config.ts'

it('reuses committed static sections while keeping environment, skill visibility and revision changes live', () => {
  const directory = mkdtempSync(join(tmpdir(), 'prompt-snapshot-'))
  const store = new Store(join(directory, 'store.sqlite'))
  try {
    let enabled = false
    const variables = ['Z', 'A'].map(key => ({ key, value: key, owner: 'test', description: { en: key, zh: key } }))
    const prompts = new Prompts(store, () => 100000, () => variables, () => enabled)
    const saved = prompts.save({ ...defaultPrompts(), skills: { zeta: 'last', alpha: 'first' } }, 0, 'panel')
    const first = prompts.runtimeVersion()
    expect(prompts.runtimeVersion()).toBe(first)
    expect(Object.isFrozen(first.config.skills)).toBe(true)
    const skills = prompts.skills(first.config)
    expect(prompts.skills(first.config)).toBe(skills)
    expect(skills.map(([name]) => name)).toEqual(['github', 'alpha', 'zeta'])
    enabled = true
    expect(prompts.skills(first.config).map(([name]) => name)).toEqual(['feishu', 'github', 'alpha', 'zeta'])
    for (const role of ['worker', 'orchestrator'] as const) {
      const text = prompts.compose(first.config, role)
      variables.reverse()
      expect(prompts.compose(first.config, role)).toBe(text)
      expect(text).toBe(prompts.preview(saved.config)[role])
    }
    variables[0]!.value = 'live-value'
    expect(prompts.compose(first.config, 'worker')).toContain('live-value')
    expect(() => store.atomic(() => {
      prompts.save({ ...saved.config, scope: 'rolled back' }, 1, 'panel')
      expect(prompts.runtimeVersion().config.scope).toBe('rolled back')
      throw new Error('abort save')
    })).toThrow('abort save')
    expect(prompts.runtimeVersion()).toEqual(first)
    const replacement = { ...saved, config: { ...saved.config, scope: 'replacement', skills: { alpha: 'changed' } } }
    store.set(KV.prompts.version(1), replacement)
    const current = prompts.runtimeVersion()
    expect(prompts.compose(current.config, 'worker')).toContain('replacement')
    expect(prompts.skills(current.config).at(-1)).toEqual(['alpha', 'changed'])
    prompts.save({ ...current.config, scope: 'next revision' }, 1, 'panel')
    expect(prompts.runtimeVersion()).toMatchObject({ revision: 2, config: { scope: 'next revision' } })
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

it('reads and writes a configuration by section, and lists the sections two configurations differ in', () => {
  const config = withSection(defaultPrompts(), 'skill/testing', 'Run the tests.')
  expect(sectionText(config, 'skill/testing')).toBe('Run the tests.')
  expect([sectionText(config, 'runtime/shared'), sectionText(config, 'skill/github'), sectionText(config, 'skills')])
    .toEqual([undefined, undefined, undefined])
  expect(changedSections(withSection(config, 'scope', 'Mine'), withoutSkill(config, 'skill/testing'))).toEqual(['scope', 'skill/testing'])
  expect(['testing', 'github', 'Bad Name', 'ok-2'].map(name => skillNameFree(name, config, { skillName: SKILL_NAME.source,
    builtin: ['github'] }))).toEqual([false, false, false, true])
})

it('diffs two texts by line, folding a long unchanged run to its ends, and reads a team part with another text', () => {
  expect(lineDiff('a\nb\nc\nd\ne\nf\nold', 'a\nb\nc\nd\ne\nf\nnew')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'fold', count: 4 },
    { kind: 'same', text: 'f' }, { kind: 'ins', text: 'new' }, { kind: 'del', text: 'old' }])
  expect(lineDiff('a\nb', 'a\nx\nb')).toEqual([{ kind: 'same', text: 'a' }, { kind: 'ins', text: 'x' }, { kind: 'same', text: 'b' }])
  expect(partWith({ name: 'scope', heading: '## Ticket scope' }, 'Theirs')).toBe('## Ticket scope\nTheirs')
  expect(partWith({ name: 'skill/testing' }, 'Theirs')).toBe('Theirs')
})

it('overrides a built-in part, keeping the built-in text it was edited from until re-based, and drops an override equal to the built-in text', () => {
  const part = { key: 'runtime/shared', roles: ['orchestrator', 'worker'] as ('orchestrator' | 'worker')[], text: 'Built in.', base: 'now' }
  const edited = withOverride(defaultPrompts(), part, 'Ours.')
  expect(edited.overrides).toEqual({ 'runtime/shared': { text: 'Ours.', base: 'now' } })
  expect([sectionText(edited, 'part/runtime/shared'), partText(edited, part), partText(defaultPrompts(), part)]).toEqual(['Ours.', 'Ours.', 'Built in.'])
  // An override edited from an earlier built-in text keeps that base while edited, and takes the current one when re-based.
  const earlier = { ...defaultPrompts(), overrides: { 'runtime/shared': { text: 'Ours.', base: 'earlier' } } }
  expect(withOverride(earlier, part, 'Ours, edited.').overrides).toEqual({ 'runtime/shared': { text: 'Ours, edited.', base: 'earlier' } })
  const rebased = withOverride(earlier, part, 'Ours.', true)
  expect(rebased.overrides).toEqual({ 'runtime/shared': { text: 'Ours.', base: 'now' } })
  expect(changedSections(rebased, earlier)).toEqual(['part/runtime/shared'])
  // The editor keeps no overrides as an empty map, which the host stores as none.
  expect(withOverride(edited, part, 'Built in.')).toEqual(withOverrides(defaultPrompts()))
  expect(withOverride(edited, part, undefined)).toEqual({ ...defaultPrompts(), overrides: {} })
})
