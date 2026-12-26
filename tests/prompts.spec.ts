import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { prepareHandoffs } from '../scripts/department-handoffs.ts'
import { Store } from '../src/app/store.ts'
import { Prompts, builtInBase, composePrompt, defaultPrompts, policySection, promptParts, type PromptConfig } from '../src/app/prompts.ts'
import { USER_ERRORS, UserError } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, policyVersion } from '../src/policy.ts'
import { guides, handoffPolicy, mainAdmissionPolicy, masterPrompt, sharedPrompt, workerPrompt } from '../src/app/context.ts'
import { promptFile } from '../src/app/skill-files.ts'
import { packagePath } from '../src/infra/paths.ts'
import type { Variable } from '../src/app/execution-environment.ts'

/** The execution environment outside any ticket, as the runtime passes it once setup has finished. */
const variables = (): Variable[] => [{ key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', value: 'acme/widgets', description: { zh: '仓库', en: 'The repository' }, owner: 'github' }]
const ENVIRONMENT_LINE = '- DSH_SUPERAGENT_GITHUB_REPOSITORY = "acme/widgets": The repository.'
const promptsOf = (store: Store, maxChars = 100000) => new Prompts(store, () => maxChars, variables, () => true)
function withStore(body: (store: Store, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'prompts-')); const store = new Store(join(dir, 'db'))
  try { body(store, dir) } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}

it('uses covered ranges and batches for review while leaving hands-on investigation to authorized executors', () => {
  const router = composePrompt(defaultPrompts(), 'orchestrator')
  for (const phrase of ['orchestrator_read({ resources:', 'all_assignments_included', 'all_inputs_included', 'skip page 1',
    'next_offset', 'unread_resources', 'local Worker or direct child department', 'SQLite and production',
    'Never run multi-step bash or file investigations in this shared Router session']) expect(router).toContain(phrase)
})

describe('department handoffs', () => {
  const heading = '## 跨部门取证与版本交接'
  const installed = (name: string) => '---\r\nname: ' + name + '\r\ndescription: Role\r\n---\r\n\r\nLocal instructions'
  const team = (name: string) => ({
    ...defaultPrompts(), skills: { [name]: 'Team procedure', other: 'Keep me' },
    overrides: { 'runtime/orchestrator': { text: 'Manage' }, 'runtime/worker': { text: 'Execute' } }
  })

  it.each([
    ['sj-group-intake', true, false],
    ['sj-rd-management', true, false],
    ['sj-requirements', true, true],
    ['sj-development', false, true],
    ['sj-independent-test', false, true],
  ] as const)('previews and saves only the intended parts for %s', (name, brain, worker) => {
    withStore(store => {
      const prompts = promptsOf(store)
      const before = prompts.save(team(name), 0, 'panel')
      const { request, skill } = prepareHandoffs(before, installed(name))
      const preview = prompts.preview(request.config)
      expect(preview.orchestrator.includes(heading)).toBe(brain)
      expect(preview.worker.includes(heading)).toBe(worker)
      expect(preview.worker).toContain('human_action: null')
      expect(preview.worker).toContain('Omitting human_action preserves')
      expect(preview.worker).toContain('report ready even when the candidate fails')
      expect(preview.worker).toContain('If orchestrator_report lists artifacts')
      expect(preview.worker).toContain('omit artifacts and include the verified local report path in summary')
      expect(preview.orchestrator).toContain('A ready test report')
      if (name === 'sj-rd-management') {
        for (const instructions of [preview.orchestrator, preview.skills[name]!, skill]) {
          expect(instructions).toContain('仅要求测试并出具报告')
          expect(instructions).toContain('不得派研发整改')
          expect(instructions).toContain('只有原任务要求产品验收通过')
          expect(instructions).not.toContain('测试失败或未测则带证据和缺口续派')
        }
      }
      if (name === 'sj-requirements') expect(preview.skills[name]).toContain('human_action: null')
      if (name === 'sj-independent-test') expect(preview.skills[name]).toContain('报告完成')
      expect(preview.orchestrator).toContain('continue the same ticket')
      expect(preview.skills.other).toBe('Keep me')
      expect(preview.skills[name]).toContain(heading)
      expect(skill.replaceAll('\r\n', '\n')).toContain('Local instructions' + preview.skills[name]!.slice('Team procedure'.length))
      const saved = prompts.save(request.config, request.baseRevision, 'panel')
      expect(prompts.version(before.revision).config).toEqual(before.config)
      expect(prepareHandoffs(saved, skill)).toEqual({ request: { baseRevision: saved.revision, config: saved.config }, skill })
      expect(() => prompts.save(request.config, request.baseRevision, 'panel')).toThrow('version changed')
    })
  })

  it('upgrades the exact 7935b9f management procedure once and rejects edits to any of its three copies', () => {
    const name = 'sj-rd-management'
    const previous = `在 result_review 读本次结果和原授权。需求部因缺实现证据正式上报 blocked 时，核对已有直属研发部，在这张管理工单上调用 orchestrator_result_review，带入卡上的 ticket_id、assignment_id、review_id，decision.kind 取 continue，target_instance_id 取实际候选的实例 ID，在 summary 和 instructions 写清取证问题、版本、预期证据及接收条件。研发答复后读取已登记成果并核对版本，在该结果评审继续派回需求部，交还原需求和同版证据，由新承办执行核对交接文件后完成需求。已有部门的普通取证无须用户答复或登记缺部门。每次续派核对回执，只保留一个有效的下一步。

需求与验收就绪后依原授权决定下一步。若范围包含实现与验收，将需求及验收材料交研发。收到候选后，核准候选标识、可取得的精确版本和验收清单，按同一管理工单继续派独立测试。核对接手方能读取同一候选及前序验收材料，所需早期文件未随本次交接时补齐。

先按原单判断验收终点。仅要求测试并出具报告时，核对受测版本、必测项、结论和证据。报告完整就 accept 并经集团原单交付，保留失败结论，不得派研发整改。必测项未测时只补齐授权内的测试条件和报告，无法补齐则说明阻塞。仅分析或仅调查也按约定终点验收。

只有原任务要求产品验收通过且已授权整改时，才带失败证据续派研发，修改产生新候选必须重新独测。缺少整改授权时回报缺口。按原单完成所需质审及其他授权步骤，同版验收通过后才 accept 并经集团原单交付。`
    const section = '\n\n' + heading + '\n\n' + previous + '\n'
    const config = team(name)
    config.overrides['runtime/orchestrator'].text += section
    config.skills[name] += section
    const skill = installed(name) + section.replaceAll('\n', '\r\n')
    const upgraded = prepareHandoffs({ revision: 7, config }, skill)
    expect(upgraded).toEqual(prepareHandoffs({ revision: 7, config: team(name) }, installed(name)))
    expect(upgraded.skill).toContain('实际业务影响')
    expect(prepareHandoffs({ revision: 8, config: upgraded.request.config }, upgraded.skill))
      .toEqual({ request: { ...upgraded.request, baseRevision: 8 }, skill: upgraded.skill })

    for (const copy of ['role', 'saved skill', 'installed skill']) {
      const local = structuredClone(config)
      const edit = (text: string) => text.replace('不得派研发整改', '须派研发整改')
      if (copy === 'role') local.overrides['runtime/orchestrator'].text = edit(local.overrides['runtime/orchestrator'].text)
      if (copy === 'saved skill') local.skills[name] = edit(local.skills[name]!)
      const before = structuredClone(local)
      expect(() => prepareHandoffs({ revision: 7, config: local }, copy === 'installed skill' ? edit(skill) : skill))
        .toThrow('Review the existing handoff section')
      expect(local).toEqual(before)
    }
  })

  it('upgrades the previously installed test procedure across the role and both skill copies', () => {
    const name = 'sj-independent-test'
    const previous = '收到送测委派后先读取交接材料，记录实际取得的候选标识、版本与验收清单。确保运行的是该版本后独立执行，用实际输入和可观察输出逐项记录预期、实际、通过、失败或未测。通过 ready 登记达到本次测试派工终点的报告与证据，报告明确结论，失败可形成已完成的测试报告。缺少候选、规格或权限以致无法开始或完成测试时，用 blocked 向管理部交待具体缺口和恢复条件。复测须核对新的候选版本。'
    const section = '\n\n' + heading + '\n\n' + previous + '\n'
    const config = team(name)
    config.overrides['runtime/worker'].text += section
    config.skills[name] += section
    const upgraded = prepareHandoffs({ revision: 5, config }, installed(name) + section.replaceAll('\n', '\r\n'))
    expect(upgraded).toEqual(prepareHandoffs({ revision: 5, config: team(name) }, installed(name)))
  })

  it('rejects the wrong file and preserves a locally edited handoff section', () => {
    const current = { revision: 3, config: team('sj-development') }
    expect(() => prepareHandoffs(current, installed('sj-requirements'))).toThrow('matching department skill')
    const edited = installed('sj-development') + '\n\n' + heading + '\n\nLocal changes'
    expect(() => prepareHandoffs(current, edited)).toThrow('Review the existing handoff section')
    expect(current.config).toEqual(team('sj-development'))
  })
})

it('saves team sections and skills as versions that survive a restart, with history and rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-config-'))
  let store = new Store(join(dir, 'db'))
  try {
    let prompts = promptsOf(store)
    expect(prompts.current().config).toEqual(defaultPrompts())
    const config = { ...defaultPrompts(), scope: 'Finish what was asked.', delivery: '', skills: { release: 'Tag releases on Fridays.' } }
    prompts.save(config, 0, 'panel')
    expect(composePrompt(prompts.current().config, 'worker')).toContain('## Ticket scope\nFinish what was asked.')
    // An empty team section leaves the prompt; the fixed sections stay.
    expect(promptParts(config, 'worker').map(part => part.name)).not.toContain('delivery')
    expect(store.get('settings-revision')).toBeUndefined()
    store.close(); store = new Store(join(dir, 'db')); prompts = promptsOf(store)
    expect(prompts.current()).toMatchObject({ revision: 1, config })
    prompts.save(prompts.version(0).config, 1, 'tool')
    expect(prompts.current()).toMatchObject({ revision: 2, previousRevision: 1, config: defaultPrompts() })
    expect(prompts.history(0, 1)).toMatchObject({ revisions: [{ revision: 2 }], next_offset: 1 })
    expect(prompts.history(2, 1).next_offset).toBeNull()
    expect(prompts.history(1, 1).revisions[0]).toMatchObject({ revision: 1, changed: ['scope', 'delivery', 'skill/release'] })
    expect(() => prompts.save(config, 1, 'panel')).toThrow('version changed')
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

it('assembles every role from fixed sections around the team sections, whatever the configuration says', () => {
  const config = { communication: 'Say little.', scope: '', delivery: 'Attach screenshots.', skills: {} }
  for (const role of ['orchestrator', 'worker'] as const) {
    const names = promptParts(config, role, 'env').map(part => part.name)
    expect(names).toEqual(['runtime/shared', `runtime/${role}`, 'communication', 'delivery', 'runtime/subscriptions', 'runtime/replies', role === 'orchestrator' ? 'runtime/dispatch' : 'runtime/work', ...role === 'orchestrator' ? ['runtime/admission'] : [], 'runtime/handoff', 'runtime/environment'])
    const prompt = composePrompt(config, role)
    for (const fixed of [sharedPrompt, role === 'orchestrator' ? masterPrompt : workerPrompt, guides.subscriptions!, guides.replies!, handoffPolicy(role)]) expect(prompt).toContain(fixed)
    expect(prompt.endsWith(handoffPolicy(role))).toBe(true)
  }
  expect(composePrompt(config, 'orchestrator')).toContain(mainAdmissionPolicy)
  expect(composePrompt(config, 'worker')).not.toContain(mainAdmissionPolicy)
})

it('loads upward reporting in the active worker and replies parts while honoring independent overrides', () => {
  const defaults = defaultPrompts()
  const parts = promptParts(defaults, 'worker')
  for (const key of ['runtime/worker', 'runtime/replies']) {
    const text = parts.find(part => part.name === key)!.text
    expect(text).toContain('business impact')
    expect(text).toContain('human decision')
    expect(text).toContain('evidence section')
    expect(text).toContain('1,500')
    expect(text).toContain('sanitized')
    expect(text).toContain('read-only')
    const custom = { ...defaults, overrides: { [key]: { text: 'Local procedure' } } }
    const prompt = composePrompt(custom, 'worker')
    expect(prompt).toContain('Local procedure')
    expect(prompt).not.toContain(text)
    expect(prompt).toContain('business impact')
  }
})

it('reads a prompt file whatever its line ends and blank lines, and names a missing or empty one', () => {
  // Keep the fixture on the package's volume: Windows cannot make a relative path across drives.
  const dir = mkdtempSync(packagePath('prompts', '.prompt-file-'))
  // promptFile resolves paths relative to prompts/; use a relative path to reach the temp dir.
  const name = (file: string) => relative(packagePath('prompts'), join(dir, file))
  try {
    writeFileSync(join(dir, 'crlf.md'), 'One.\r\nTwo. \r\n \t\r\n\r\nThree.\r\n')
    writeFileSync(join(dir, 'blank.md'), ' \n\t\n')
    expect(promptFile(name('crlf'))).toBe('One. Two.\nThree.')
    expect(() => promptFile(name('blank'))).toThrow(`Empty packaged file: ${join(dir, 'blank.md')}`)
    expect(() => promptFile(name('absent'))).toThrow(`Missing packaged file: ${join(dir, 'absent.md')}`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('leaves the UI before-and-after evidence to the delivery requirements, which a team can change', () => {
  const config = { ...defaultPrompts(), delivery: 'Only capture the finished screen.' }
  for (const role of ['orchestrator', 'worker'] as const) expect(composePrompt(config, role)).not.toContain('Before and After visual evidence')
})

it.each(['orchestrator', 'worker'] as const)('ends the %s prompt with the fixed handoff rules and the execution environment, and the main Session\'s with its Policy', role => {
  withStore(store => {
    const prompts = promptsOf(store)
    const preview = prompts.preview(defaultPrompts())
    expect(promptParts(defaultPrompts(), role).at(-1)).toEqual({ name: 'runtime/handoff', kind: 'fixed', key: `runtime/handoff/${role}`,
      text: handoffPolicy(role) })
    expect(preview[role]).toBe(prompts.compose(defaultPrompts(), role))
    expect(preview[role]).toContain(`${handoffPolicy(role)}\n\nExecution environment`)
    if (role === 'worker') expect(preview[role].endsWith(ENVIRONMENT_LINE)).toBe(true)
    // Nothing follows the main Session's Policy section, so a Policy change leaves the rest of its prompt as it was.
    else expect(preview[role].endsWith(`${ENVIRONMENT_LINE}\n\n${policySection(store.settings()).text}`)).toBe(true)
    expect(preview.parts[role].at(-1)!.name).toBe(role === 'orchestrator' ? 'runtime/policy' : 'runtime/environment')
  })
})

it('rejects unknown keys, built-in skill names and oversized configuration before persisting', () => {
  withStore(store => {
    const prompts = promptsOf(store)
    expect(() => prompts.save({ ...defaultPrompts(), shared: 'x' }, 0, 'panel')).toThrow()
    expect(() => prompts.save({ communication: '', scope: '' }, 0, 'panel')).toThrow()
    for (const name of ['github', 'feishu']) expect(() => prompts.save({ ...defaultPrompts(), skills: { [name]: 'mine' } }, 0, 'panel')).toThrow('built-in skill')
    expect(() => prompts.save({ ...defaultPrompts(), skills: { 'Bad Name': 'x' } }, 0, 'panel')).toThrow()
    expect(() => promptsOf(store, 1000).save(defaultPrompts(), 0, 'panel')).toThrow('exceeds')
    expect(prompts.current().revision).toBe(0)
  })
})

it('lists a ticket\'s execution environment in its prompt, and says setup is incomplete before setup finished', () => {
  withStore(store => {
    const ticket: Variable[] = [{ key: 'DSH_SUPERAGENT_DIR', value: '/srv/work/fix-1', description: { zh: '', en: 'This ticket\'s directory' }, owner: 'executor' }]
    expect(promptsOf(store).compose(defaultPrompts(), 'worker', ticket).endsWith('- DSH_SUPERAGENT_DIR = "/srv/work/fix-1": This ticket\'s directory.')).toBe(true)
    expect(promptParts(defaultPrompts(), 'worker', 'env').at(-1)).toEqual({ name: 'runtime/environment', kind: 'generated', key: 'runtime/environment',
      text: 'env' })
    expect(new Prompts(store, () => 100000, () => undefined, () => false).compose(defaultPrompts(), 'worker')).toContain('dsh-superagent is waiting for setup')
  })
})

it('registers the built-in Source skills, Feishu only with a Feishu bot, before the team skills', () => {
  withStore(store => {
    const config = { ...defaultPrompts(), skills: { release: 'Tag releases.' } }
    const skills = promptsOf(store).skills(config)
    expect(skills.map(([name]) => name)).toEqual(['feishu', 'github', 'release'])
    expect(skills[1]![1]).toContain('## CLI usage')
    expect(skills[2]![1]).toBe('Tag releases.')
    expect(new Prompts(store, () => 100000, variables, () => false).skills(config).map(([name]) => name)).toEqual(['github', 'release'])
  })
})


describe('overrides of built-in parts', () => {
  const settings = () => SettingsSchema.parse({})
  const config = (overrides: PromptConfig['overrides']) => ({ ...defaultPrompts(), overrides })
  it('compose in place of the built-in texts, for the roles that read each, the handoff per role and the Source skills', () => {
    withStore(store => {
      const prompts = promptsOf(store)
      const edited = prompts.validate(config({ 'runtime/shared': { text: 'Shared, the team way.' }, 'runtime/dispatch': { text: '## dispatch\nRoute well.' },
        'runtime/handoff/worker': { text: 'Hand off as a worker.' }, 'skill/github': { text: 'GitHub, the team way.' } }))
      const main = prompts.compose(edited, 'orchestrator'), worker = prompts.compose(edited, 'worker')
      for (const prompt of [main, worker]) expect(prompt.startsWith('Shared, the team way.\n\n')).toBe(true)
      expect(main).toContain('## dispatch\nRoute well.')
      expect(main).not.toContain(guides.dispatch)
      expect(worker).toContain('Hand off as a worker.')
      expect(main).toContain(handoffPolicy('orchestrator'))
      expect(prompts.skills(edited)).toContainEqual(['github', 'GitHub, the team way.'])
      // The parts say what they are edited by.
      expect(promptParts(edited, 'worker').find(part => part.name === 'runtime/handoff')).toMatchObject({ key: 'runtime/handoff/worker',
        text: 'Hand off as a worker.' })
    })
  })
  it('fill the templates of the generated parts with the data, which stays generated', () => {
    withStore(store => {
      const prompts = promptsOf(store)
      const edited = prompts.validate(config({ 'runtime/environment': { text: 'Where you work:\n{variables}\nAsk nobody for more.' },
        'runtime/policy': { text: '## Policy\nRules of {version} in {mode} mode:\n{rules}' },
        'runtime/policy/none': { text: '## Policy\n{version}, {mode}: nothing to accept.' } }))
      expect(prompts.compose(edited, 'worker').endsWith(`Where you work:\n${ENVIRONMENT_LINE}\nAsk nobody for more.`)).toBe(true)
      const policy = policySection(settings(), edited)
      expect(policy).toEqual({ key: 'runtime/policy', text: `## Policy\nRules of ${policyVersion(settings())} in ${settings().eval.mode} mode:\n`
        + settings().policy.rules.filter(rule => rule.enabled).map(rule => `- ${rule.name} (${rule.id}): ${rule.instruction}`).join('\n') })
      const none = SettingsSchema.parse({ policy: { rules: [] } })
      expect(policySection(none, edited)).toEqual({ key: 'runtime/policy/none', text: `## Policy\n${policyVersion(none)}, ${none.eval.mode}: nothing to accept.` })
      // A rule's text that names a placeholder is not filled again.
      const named = SettingsSchema.parse({ policy: { rules: [{ id: 'x', name: 'X', enabled: true, instruction: 'Keep {mode} and $& as written.' }] } })
      expect(policySection(named, edited).text.endsWith('- X (x): Keep {mode} and $& as written.')).toBe(true)
    })
  })
  it('refuses an unknown part and a template that drops a placeholder, and drops an override equal to the built-in text', () => {
    withStore(store => {
      const prompts = promptsOf(store)
      expect(() => prompts.validate(config({ 'runtime/nothing': { text: 'x' } }))).toThrow(new UserError('unknownPromptPart', { part: 'runtime/nothing' }))
      expect(() => prompts.validate(config({ 'runtime/policy': { text: '## Policy\n{version} {mode}' } })))
        .toThrow(new UserError('promptPlaceholders', { part: 'runtime/policy', placeholders: '{rules}' }))
      expect(() => prompts.validate(config({ 'runtime/environment': { text: 'Where you work.' } })))
        .toThrow(new UserError('promptPlaceholders', { part: 'runtime/environment', placeholders: '{variables}' }))
      // Back to the built-in text: the part follows the built-in text again, so a later upgrade updates it.
      expect(prompts.validate(config({ 'runtime/shared': { text: sharedPrompt } }))).not.toHaveProperty('overrides')
      // The whole configuration, overrides included, stays within the limit.
      expect(() => promptsOf(store, 5000).validate(config({ 'runtime/shared': { text: 'x'.repeat(5000) } }))).toThrow(UserError)
    })
  })
  it('records the built-in text an override was edited from, and lists the overrides whose built-in text changed since', () => {
    withStore(store => {
      const prompts = promptsOf(store)
      // An override edited from today's built-in text has nothing to show.
      const saved = prompts.save(config({ 'runtime/dispatch': { text: '## dispatch\nRoute well.' } }), 0, 'panel')
      expect(saved.config.overrides!['runtime/dispatch']!.base).toBe(builtInBase(`## dispatch\n${guides.dispatch}`))
      expect(prompts.defaultChanged(saved.config)).toEqual([])
      // One edited from a built-in text an earlier version shipped, which this installation kept when it was saved.
      const earlier = '## replies\nAn earlier built-in text.'
      store.set(KV.prompts.builtIn(builtInBase(earlier)), earlier)
      const upgraded = prompts.save(config({ ...saved.config.overrides, 'runtime/replies': { text: 'Our replies.', base: builtInBase(earlier) },
        'runtime/work': { text: 'Our work.', base: 'unknown' } }), saved.revision, 'panel')
      expect(prompts.defaultChanged(upgraded.config)).toEqual([{ part: 'runtime/replies', base: builtInBase(earlier), previous: earlier },
        { part: 'runtime/work', base: 'unknown' }])
      // Kept as it was: an upgrade never replaces the team's text.
      expect(prompts.compose(prompts.current().config, 'worker')).toContain('Our replies.')
    })
  })
  it('reads a configuration saved before overrides existed unchanged', () => {
    withStore(store => {
      const prompts = promptsOf(store)
      const saved = prompts.save({ ...defaultPrompts(), communication: 'Ours.' }, 0, 'panel')
      expect(saved.config).toEqual({ ...defaultPrompts(), communication: 'Ours.' })
      expect(prompts.compose(saved.config, 'orchestrator')).toBe(prompts.compose({ ...defaultPrompts(), communication: 'Ours.', overrides: {} }, 'orchestrator'))
    })
  })
  it('drops an override of a part a later version no longer has, which the saved version holds, and lists it as removed', () => {
    withStore(store => {
      const prompts = promptsOf(store)
      const config = { ...defaultPrompts(), overrides: { 'runtime/retired': { text: 'Old.', base: 'b' } } }
      // Only a part the saved version holds goes quietly; one a client makes up is refused.
      expect(() => prompts.validate(config)).toThrow(new UserError('unknownPromptPart', { part: 'runtime/retired' }))
      store.set(KV.prompts.version(1), { revision: 1, previousRevision: 0, savedAt: '', source: 'panel', config }); store.set(KV.prompts.revision, 1)
      expect(prompts.defaultChanged(config)).toEqual([{ part: 'runtime/retired', base: 'b', removed: true }])
      expect(prompts.validate(config)).toEqual(defaultPrompts())
      expect(USER_ERRORS.unknownPromptPart[0]).toBe('refused')
    })
  })
  it('keeps the base of the saved override of a part when a save omits it, and shows a re-based override as a change', () => {
    withStore(store => {
      const prompts = promptsOf(store)
      const first = prompts.save(config({ 'runtime/shared': { text: 'Ours.', base: 'earlier' } }), 0, 'panel')
      const second = prompts.save(config({ 'runtime/shared': { text: 'Ours, edited.' } }), first.revision, 'tool')
      expect(second.config.overrides!['runtime/shared']).toEqual({ text: 'Ours, edited.', base: 'earlier' })
      // Keeping the team's text after an upgrade changes only the base, which the history names.
      const rebased = prompts.save(config({ 'runtime/shared': { text: 'Ours, edited.', base: builtInBase(sharedPrompt) } }), second.revision, 'panel')
      expect(prompts.history().revisions.find(version => version.revision === rebased.revision)!.changed).toEqual(['runtime/shared'])
    })
  })
  it('refuses a part an object\'s prototype names, and empty text, and fills no placeholder a prototype names', () => {
    withStore(store => {
      const prompts = promptsOf(store)
      for (const part of ['constructor', 'toString']) {
        expect(() => prompts.validate(config(JSON.parse(`{"${part}": { "text": "x" }}`)))).toThrow(new UserError('unknownPromptPart', { part }))
      }
      // The parser drops a __proto__ key, which sets no prototype.
      expect(prompts.validate(config(JSON.parse('{"__proto__": { "text": "x" }}')))).toEqual(defaultPrompts())
      expect(() => prompts.validate(config({ 'runtime/shared': { text: ' \n ' } }))).toThrow(new UserError('promptPartEmpty', { part: 'runtime/shared' }))
      const edited = prompts.validate(config({ 'runtime/environment': { text: '{constructor} {toString}\n{variables}' } }))
      expect(prompts.compose(edited, 'worker').endsWith(`{constructor} {toString}\n${ENVIRONMENT_LINE}`)).toBe(true)
    })
  })
  it('keeps the environment heading as it was, naming the prepare command', () => {
    expect(composePrompt(defaultPrompts(), 'worker', 'x')).not.toContain('The prepare command')
    withStore(store => {
      expect(promptsOf(store).compose(defaultPrompts(), 'worker')).toContain('an empty value means that part is not configured here). '
        + `The prepare command of a ticket directory reads the same variables:\n${ENVIRONMENT_LINE}`)
    })
  })
})
