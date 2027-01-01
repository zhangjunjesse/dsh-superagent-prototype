import { Context } from '@deepseek-ai/cordis'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { loadVersionedSkills, promptFile, readSkillReference, resolvePromptSkills, resolveSkillFiles } from '../src/app/skill-files.ts'
import { defaultPrompts, Prompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { packagePath } from '../src/infra/paths.ts'
import { createProcessRuntime, type ProcessRuntimeConfig } from '../src/process-runtime/runtime.ts'
import { feishu, startRuntime } from './fixtures/host.ts'
import { controlledNative, routeOriginal } from './fixtures/native-ports.ts'

const roleCards = {
  'sj-coordinator': 'routing-and-gates.md',
  'sj-requirements': 'requirements-analysis.md',
  'sj-developer': 'git-and-testing.md',
  'sj-qa-verifier': 'e2e-verification.md',
  'sj-quality-reviewer': 'static-diff-audit.md',
  'sj-release-ops': 'release-safety.md',
}
const runbooks = {
  'ttjf-prod-deploy': 'prod-checklist.md',
  'superjarvis-self-update': 'staging-checklist.md',
}

function contents(name: string) {
  const skill = loadVersionedSkills().get(name)!
  return [skill.content, ...skill.references.map(target => readSkillReference(skill, target))].join('\n')
}

describe('packaged roles and project runbooks', () => {
  it.each(Object.entries({ ...roleCards, ...runbooks }))('loads %s and keeps its reference available separately', (name, file) => {
    const skill = loadVersionedSkills().get(name)!
    const role = Object.hasOwn(roleCards, name)
    const path = packagePath('skills', role ? 'sj-roles' : 'project-runbooks', name, 'SKILL.md')
    const target = 'references/' + file
    expect(skill).toMatchObject({ name, kind: role ? 'role' : 'runbook', path, resourceDirectory: dirname(path) })
    expect(skill.description.trim()).not.toBe('')
    expect(skill.content).not.toContain('description:')
    expect(skill.content).toContain('](' + target + ')')
    expect(skill.references).toContain(target)
    const body = readSkillReference(skill, target)
    expect(body.trim()).not.toBe('')
    expect(body).toBe(readFileSync(join(dirname(path), target), 'utf8').replaceAll('\r\n', '\n'))
    expect(skill.content).not.toContain(body)
    for (const forbidden of ['../SKILL.md', 'references/../SKILL.md', 'references/other.md', path])
      expect(() => readSkillReference(skill, forbidden)).toThrow('未列出')
    expect(() => readSkillReference({ ...skill, references: ['SKILL.md'] }, 'SKILL.md')).toThrow('未列出')
  })

  it.each([
    ['sj-coordinator', ['AcceptanceSpec', 'topologyRevision', '高风险', '独立测试部 ∥ 质量审核部', '用户明确确认', '合并', '生产发布']],
    ['sj-developer', ['branch-write', 'test/', 'git ls-tree', '定向', '回归', 'HostRepoBroker', 'sj/<workRef>/<alias>', 'PR', '禁止上传', '.git.tar', 'node_modules',
      'verification/development.json', 'selfTestEvidence', 'handoff', 'snapshotSha']],
    ['sj-qa-verifier', ['read-verify', 'AcceptanceSpec', 'codeCoordinates', 'headSha', 'git rev-parse HEAD', '完整套件', 'E2E', 'corePathEvidence',
      'verification/qa.json', 'suiteEvidence', 'verdict.instanceId', 'verdict.binding']],
    ['sj-quality-reviewer', ['read-verify', 'git diff', '安全', '测试', 'npm ci', 'Playwright', 'requestDynamicVerification', '独立测试部',
      'verification/quality.json', 'codeEvidence', 'permissionsEvidence', 'testIntegrityEvidence', 'verdict.instanceId', 'verdict.binding']],
    ['sj-release-ops', ['release-merge', 'verifiedGateReceipt', '用户', '确认', '回退']],
  ] as const)('preserves the independent responsibilities of %s', (name, expected) => {
    const text = contents(name)
    for (const term of expected) expect(text, name).toContain(term)
  })

  it('keeps PR authorship out of read-only roles and sends narrowly specified checks to independent QA', () => {
    const review = contents('sj-quality-reviewer')
    const testing = contents('sj-qa-verifier')
    for (const text of [review, testing]) expect(text).not.toMatch(/\bpr_number\b|\bgit push\b|sj\/<workRef>/)
    expect(review).toMatch(/默认不运行 .?npm ci.?、不重跑套件、不重复编写 Playwright/)
    expect(review).toMatch(/requestDynamicVerification[^。]+独立测试部/)
    expect(testing).toMatch(/dynamicReviewRequest[^。]+同一版本/)
    for (const term of ['dynamicEvidence', 'requestId', 'caseId', 'verdict', 'evidenceRef']) expect(testing).toContain(term)
  })

  it('keeps deployment checks specific to the selected project', () => {
    const production = contents('ttjf-prod-deploy')
    for (const term of ['ssh ttjf-prod', 'SQLite', '恢复演练', 'https://miki.zj.cn', 'systemctl is-active ttjf.service',
      '符号链接', '原子切换', '静态', 'changedFiles', 'assetManifest', 'git diff', '完整性'])
      expect(production).toContain(term)
    expect(production).not.toMatch(/assistant-panel\.css|4318/)
    const staging = contents('superjarvis-self-update')
    for (const term of ['scripts/self-update-stage.mjs', 'hub.sqlite', '冷备份', '4318', '网页', '确认']) expect(staging).toContain(term)
    expect(staging).toMatch(/未经确认，禁止自动重启[^。]+4318/)
    expect(staging).not.toMatch(/ttjf-prod|miki\.zj\.cn/)
  })
})

describe('registration and version history', () => {
  it('rejects missing selections and conflicting duplicates, keeping only one entry per logical name', () => {
    const saved = [['sj-developer', '项目的研发步骤'], ['notes', ''], ['notes', '']] as const
    const selected = ['sj-developer', 'sj-qa-verifier', 'sj-qa-verifier', 'notes', 'ttjf-prod-deploy']
    const skills = resolvePromptSkills(saved, selected)
    expect(skills).toEqual([['sj-developer', '项目的研发步骤'], ['notes', ''],
      ['sj-qa-verifier', loadVersionedSkills().get('sj-qa-verifier')!.content],
      ['ttjf-prod-deploy', loadVersionedSkills().get('ttjf-prod-deploy')!.content]])
    expect(resolvePromptSkills(skills, selected)).toEqual(skills)
    expect(() => resolvePromptSkills(saved, ['sj-not-installed'])).toThrow('sj-not-installed')
    expect(() => resolvePromptSkills([...saved, ['notes', 'unrelated']])).toThrow('同名技能')
  })

  it('honors a saved override, keeps selections separate across calls and restores the disk skill after rollback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'role-store-'))
    const store = new Store(join(dir, 'prompts.sqlite'))
    try {
      const prompts = new Prompts(store, () => 100_000, () => [], () => false)
      const config = { ...defaultPrompts(), skills: {
        'sj-developer': '保留本部门的研发要求',
        'superjarvis-self-update': '本项目的升级说明',
        'team-note': '请保留部门自定义步骤',
      } }
      const saved = prompts.save(config, 0, 'panel')
      const current = prompts.runtimeVersion().config
      const plain = prompts.skills(current)
      expect(plain.map(([name]) => name)).toEqual(['github', 'sj-developer', 'superjarvis-self-update', 'team-note'])
      expect(prompts.skills(current, [])).toEqual(plain)
      expect(prompts.skills(current, ['sj-developer', 'sj-developer'])).toEqual(plain)
      expect(prompts.skills(current, ['sj-qa-verifier', 'sj-qa-verifier'])).toEqual([
        ...plain, ['sj-qa-verifier', loadVersionedSkills().get('sj-qa-verifier')!.content],
      ])
      const developer = { roleSkill: 'sj-developer', repoRole: 'branch-write' } as const
      const selected = prompts.preview(current, developer).skills
      expect(Object.keys(selected)).toEqual(['github', 'sj-developer', 'team-note'])
      expect(selected['sj-developer']).toBe('保留本部门的研发要求')
      const release = prompts.preview(current, { roleSkill: 'sj-release-ops', repoRole: 'release-merge',
        projectProfile: { projectId: 'project-one', runbook: 'ttjf-prod-deploy' } }).skills
      expect(release['sj-release-ops']).toBe(loadVersionedSkills().get('sj-release-ops')!.content)
      expect(release['ttjf-prod-deploy']).toBe(loadVersionedSkills().get('ttjf-prod-deploy')!.content)
      expect(release['superjarvis-self-update']).toBeUndefined()
      expect(release['sj-developer']).toBeUndefined()
      const qaContext = { roleSkill: 'sj-qa-verifier', repoRole: 'read-verify' } as const
      const qa = prompts.preview(current, qaContext).skills
      expect(qa).toEqual(Object.fromEntries(prompts.skills(current, qaContext)))
      expect(qa['sj-qa-verifier']).toBe(loadVersionedSkills().get('sj-qa-verifier')!.content)
      expect(qa['sj-developer']).toBeUndefined()
      expect(qa['superjarvis-self-update']).toBeUndefined()
      expect(qa['ttjf-prod-deploy']).toBeUndefined()
      expect(qa['team-note']).toBe('请保留部门自定义步骤')
      expect(qa.github).not.toContain('pr_number')
      expect(prompts.skills(current)).toBe(plain)
      expect(prompts.version(saved.revision).config).toEqual(config)
      prompts.save(prompts.version(0).config, saved.revision, 'panel')
      const restored = prompts.runtimeVersion().config
      expect(prompts.preview(restored, developer).skills['sj-developer']).toBe(loadVersionedSkills().get('sj-developer')!.content)
      expect(prompts.version(saved.revision).config).toEqual(config)
      expect(prompts.history().revisions.map(row => row.revision)).toEqual([2, 1, 0])
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
  })

  it('applies a role transform before folding prompt lines and leaves the original prompt unchanged', () => {
    const before = promptFile('work')
    const raw = readFileSync(packagePath('prompts', 'work.md'), 'utf8').replaceAll('\r\n', '\n')
    const result = promptFile('work', text => {
      expect(text).toBe(raw)
      return '  First.\nSecond.\n\nThird. '
    })
    expect(result).toBe('First. Second.\nThird.')
    expect(promptFile('work')).toBe(before)
  })
})

describe('workspace skill frontmatter', () => {
  function resolveLocal(markdown: string) {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'skill-frontmatter-')))
    try {
      const directory = join(workspace, '.dsh', 'skills', 'content-topic-planner')
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'SKILL.md'), markdown)
      const { cards, missing } = resolveSkillFiles(['content-topic-planner'], { workspace })
      expect(missing).toEqual([])
      return cards.get('content-topic-planner')
    } finally { rmSync(workspace, { recursive: true, force: true }) }
  }

  it('loads the folded content-topic-planner description and keeps Markdown after a single newline', () => {
    const first = '深度选题策划、跨平台评论深挖与多方查证（content-topic-planner）：Run cross-platform social'
    const last = 'comment & nested-reply mining...'
    const content = '# 深度选题策划\n\n---\n保留正文。\n'
    const source = ['---', 'name: content-topic-planner', 'description: >-', '  ' + first, '  ' + last,
      '---', content].join('\n')
    expect(resolveLocal(source.replaceAll('\n', '\r\n'))).toMatchObject({
      name: 'content-topic-planner', description: first + ' ' + last, content,
    })
  })

  it.each(['>', '>-', '>+', '|', '|-', '|+'])('handles %s with blank and more indented lines', style => {
    const source = ['---', 'version: 2', 'description: ' + style, '    A', '    B', '', '    C', '      D', '    E', '',
      'allowed-tools:', '  - read', '  - search', 'metadata:', '  name: unrelated', "name: ' content-topic-planner '",
      '---', '', '# 说明'].join('\n')
    expect(resolveLocal(source)).toMatchObject({ name: 'content-topic-planner', content: '# 说明',
      description: style.startsWith('>') ? 'A B\nC\n  D\nE' : 'A\nB\n\nC\n  D\nE' })
  })

  it.each([
    ['第一行\n  第二行\n  第三行', '第一行 第二行 第三行'],
    ["'  It''s a topic: #1  '", "It's a topic: #1"],
    ['"  选题: \\"案例\\" #1  " # 备注', '选题: "案例" #1'],
  ])('reads plain continuations and quoted scalars in %s', (value, description) => {
    expect(resolveLocal('---\nname: "content-topic-planner"\ndescription: ' + value + '\n---\n正文'))
      .toMatchObject({ name: 'content-topic-planner', description, content: '正文' })
  })

  it.each([
    ['"first line\n  second line"', 'first line second line'],
    ["'first line\n  second line'", 'first line second line'],
    ['"start \t\n  \t\\"quoted\\" and \\\\path\\n\\tend" # note', 'start "quoted" and \\path\n\tend'],
    ["'It''s a\n  # real label\n  with ''quotes'' ' # note", "It's a # real label with 'quotes'"],
    ['"a\n   \n  b\n\n\n  c"', 'a\nb\n\nc'],
    ["'a\n\n  b\n\n\n  c'", 'a\nb\n\nc'],
    ['"cross-\\\n   platform \\\n  text"', 'cross-platform text'],
    ['"slash\\\\\n  next"', 'slash\\ next'],
    ["'slash\\\n  next'", 'slash\\ next'],
    ['"paragraph\\\n\n  next"', 'paragraph\nnext'],
    ['"A\n  ---\n  B" # after quote', 'A --- B'],
  ])('folds a quoted workspace description across lines in %s', (value, description) => {
    const source = ['---', 'description: ' + value, '  # outside', 'name: content-topic-planner', '---', '# 正文'].join('\n')
    expect(resolveLocal(source.replaceAll('\n', '\r\n'))).toMatchObject({ name: 'content-topic-planner', description, content: '# 正文' })
  })

  it.each([
    '"first\n  no end', "'first\n  no end", '"first\n  escaped\\"', "'first\n  escaped''",
    '"first\n  second" garbage', "'first\n  second' garbage", '"first\n  second"\n  garbage',
    '"first\nno indentation"', "'first\nunindented'", '"first\n# unindented\n  second"', '"first\n  bad\\q"',
  ])('refuses invalid quoted continuations in %s', value => {
    expect(() => resolveLocal('---\nname: content-topic-planner\ndescription: ' + value + '\n---\n正文'))
      .toThrow('Invalid packaged skill')
  })

  it.each(['"content-\\\n  topic-planner"', "'content-topic-planner\n  '", '"content-topic-planner\n  "'])(
    'refuses a quoted name that spans lines even if folding would match the directory', name => {
      expect(() => resolveLocal('---\nname: ' + name + '\ndescription: text\n---\n正文')).toThrow('Invalid packaged skill')
    })

  it('rejects missing, ambiguous, empty and non-scalar fields, malformed YAML and an empty body', () => {
    const name = 'name: content-topic-planner'
    for (const fields of ['description: only', name, 'name: "  "\ndescription: text',
      name + '\ndescription: >-\n  ', name + '\ndescription: ""', name + '\ndescription: [one, two]',
      name + '\ndescription: "unfinished', name + '\ndescription: one\ndescription: two']) {
      expect(() => resolveLocal('---\n' + fields + '\n---\n正文')).toThrow('Invalid packaged skill')
    }
    expect(() => resolveLocal('---\n' + name + '\ndescription: text\n---\n  \n')).toThrow('Invalid packaged skill')
  })
})

function withPackage(check: (root: string, directory: string, card: string, source: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'role-package-'))
  try {
    const directory = join(root, 'skills', 'sj-roles', 'sj-audit')
    mkdirSync(join(directory, 'references'), { recursive: true })
    mkdirSync(join(root, 'skills', 'project-runbooks'))
    const card = join(directory, 'SKILL.md')
    const source = '---\r\nname: sj-audit\r\ndescription: 审查\r\n---\r\n\r\n[参考](references/check.md)\r\n'
    writeFileSync(card, source)
    writeFileSync(join(directory, 'references', 'check.md'), '核对本次改动。\r\n')
    check(root, directory, card, source)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

describe('package integrity', () => {
  it('keeps workspace metadata out of packaged cards', () => {
    withPackage((root, _directory, card, source) => {
      writeFileSync(card, source.replace('description:', 'version: 1\r\ndescription:'))
      expect(() => loadVersionedSkills(root)).toThrow('Invalid packaged skill')
    })
  })

  it('normalizes CRLF and refuses names that disagree with the directory or appear in two categories', () => {
    withPackage((root, _directory, card, source) => {
      const skill = loadVersionedSkills(root).get('sj-audit')!
      expect(skill.content).toBe('[参考](references/check.md)\n')
      expect(readSkillReference(skill, 'references/check.md')).toBe('核对本次改动。\n')
      writeFileSync(card, source.replace('sj-audit', 'sj-other'))
      expect(() => loadVersionedSkills(root)).toThrow('名称')
      writeFileSync(card, source)
      const duplicate = join(root, 'skills', 'project-runbooks', 'sj-audit')
      mkdirSync(join(duplicate, 'references'), { recursive: true })
      writeFileSync(join(duplicate, 'SKILL.md'), source)
      writeFileSync(join(duplicate, 'references', 'check.md'), '另一个操作手册')
      expect(() => loadVersionedSkills(root)).toThrow('同名技能')
    })
  })

  it('rejects traversal, missing files, malformed or empty cards and an empty linked file', () => {
    withPackage((root, directory, card, source) => {
      for (const invalid of [' ', 'invalid', source.replace('references/check.md', 'references/../SKILL.md'),
        source.replace('references/check.md', 'references/missing.md'), source.replace('references/check.md', 'https://example.test/a')]) {
        writeFileSync(card, invalid)
        expect(() => loadVersionedSkills(root)).toThrow()
      }
      writeFileSync(card, source)
      writeFileSync(join(directory, 'references', 'check.md'), '')
      expect(() => loadVersionedSkills(root)).toThrow('check.md')
    })
  })

  it('rejects a linked reference directory even when swapped in after discovery', () => {
    withPackage((root, directory) => {
      const skill = loadVersionedSkills(root).get('sj-audit')!
      const references = join(directory, 'references')
      const outside = join(root, 'outside')
      renameSync(references, outside)
      symlinkSync(outside, references, process.platform === 'win32' ? 'junction' : 'dir')
      expect(() => loadVersionedSkills(root)).toThrow('check.md')
      expect(() => readSkillReference(skill, 'references/check.md')).toThrow('check.md')
    })
  })
})

it('binds a saved runbook to the mounted repository, original grant, live ancestors and exact Git diff', async () => {
  const { NativeHost, registerPromptWorkspace } = await import(new URL('../jarvis/process-runtime/native-host.mjs', import.meta.url).href)
  const { WorkspaceAllocator } = await import(new URL('../jarvis/process-runtime/slot-workspace-mount.mjs', import.meta.url).href)
  const { ensureBareHub, gitRun, RepoRegistry, SharedTaskStore, syncLocalRepo } =
    await import(new URL('../jarvis/workspace-hub/index.mjs', import.meta.url).href)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'role-mount-'))), ctx = new Context()
  const hub = new SharedTaskStore({ dataRoot: join(root, 'hub'), tmutil: false })
  const repoRegistry = new RepoRegistry(hub.db), workspaceAllocator = new WorkspaceAllocator({ store: hub })
  const instanceId = 'ops', projectId = 'project', repoId = 'code', workRef = 'JW-100', ticketId = 'ticket', assignmentId = 'assignment'
  const config = { instanceId, allowedParents: ['root'], stateDir: root, workspace: root }
  const ticketDir = join(root, 'ticket'), sessionId = 'worker-ticket'
  const context = { repoRole: 'release-merge', roleSkill: 'sj-release-ops', projectId, repoId, runbook: 'ttjf-prod-deploy' }
  const policy = { sessionId, ticketId, assignmentId, role: 'worker', promptRevision: 1, prompt: '任务', complete: false,
    skillContext: context, cwd: ticketDir, skillDirectory: root, tools: [], allowedTools: [],
    skills: [{ name: context.runbook, content: '保存的说明' }, { name: 'superjarvis-self-update', content: '无关说明' }],
    selectedSkills: [context.runbook, context.roleSkill, 'sj-developer', 'custom', 'custom'] }
  ctx.reflect.provide('subprocess', {})
  ctx.reflect.provide('sessionPersistence', { flush: async () => {} })
  const host = new NativeHost(ctx, config, { handlers: {}, call: async () => ({ value: policy }) }, { workspaceAllocator })
  const instances = new Map<string, object>([['root', { config: { instanceId: 'root', allowedParents: [] } }], [instanceId, { config, native: host }]])
  const detach = registerPromptWorkspace({ ctx, instances, workspaceRuntime: { workspaceHub: hub, repoRegistry } })
  try {
    const local = join(root, 'source')
    mkdirSync(local)
    const git = async (...args: string[]) => (await gitRun(local, args)).trim()
    const commit = async () => {
      await git('add', '.')
      await git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'stage')
      return git('rev-parse', 'HEAD')
    }
    await git('init', '--quiet', '-b', 'main')
    writeFileSync(join(local, 'before.css'), 'body{}')
    const baseSha = await commit()
    renameSync(join(local, 'before.css'), join(local, 'after.css'))
    const headSha = await commit()
    const hubDir = await ensureBareHub(hub.dataRoot, repoId)
    await syncLocalRepo(hubDir, local)
    await hub.publishRevision({ workRef, repoKey: repoId, kind: 'git-tree', sourceBinding: { projectId, repoId },
      baseSha, headSha, changedFiles: ['after.css'] })
    repoRegistry.upsertProjectRepository({ projectId, repoId, alias: 'main', slug: 'org/code' })
    const grant = (orgId: string, repoAccessRole: string) => repoRegistry.setOrgRepoPolicy({ orgId, projectId, repoAccessRole })
    grant('root', 'release-merge')
    grant(instanceId, 'release-merge')
    const request = { workRef, instanceId, ticketId, assignmentId, ticketDir, userOriginGrant: 'release-merge',
      birthRepoGrant: 'release-merge', repositories: [{ projectId, repoId, projectKey: repoId, alias: 'main',
        hubDir, commitSha: headSha, userLocalPath: local, repoAccessRole: 'release-merge', skipInstall: true }] }
    const prepared = await host.dispatch('prepareTicketWorkspace', request, new AbortController().signal)
    expect(prepared.repoScopes).toEqual([{ repoId, projectId, repoRole: 'release-merge' }])
    expect(prepared.projectRevision).toMatchObject({ baseSha, headSha, changedFileCount: 2, changedFiles: ['after.css', 'before.css'] })
    const selected = await host.policy(sessionId)
    expect(selected.selectedSkills).toEqual(['custom'])
    expect(selected.skills.map((skill: { name: string }) => skill.name)).toEqual([context.roleSkill, context.runbook])
    expect(selected.skills[1]).toMatchObject({ content: '保存的说明', resourceDirectory: loadVersionedSkills().get(context.runbook)!.resourceDirectory })
    context.repoId = 'other'
    await expect(host.policy(sessionId)).rejects.toThrow('操作手册')
    context.repoId = repoId
    grant('root', 'read-verify')
    await expect(host.policy(sessionId)).rejects.toThrow('操作手册')
    const narrowed = await host.dispatch('prepareTicketWorkspace', request, new AbortController().signal)
    expect(narrowed.repoScopes).toEqual([{ repoId, projectId, repoRole: 'read-verify' }])
    detach()
    await expect(host.policy(sessionId)).rejects.toThrow('操作手册')
  } finally {
    detach()
    try { await host.close(); await workspaceAllocator.close() }
    finally { hub.close(); await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
  }
}, 30_000)

it('delivers one private job result to the idle Worker without changing its instructions or leaking the command', async () => {
  const runtime = await startRuntime()
  try {
    const { sessionId } = await runtime.acceptedTicket(feishu('1', '@bot 检查结果'))
    const agent = runtime.agents.get(sessionId)!
    const previous = runtime.runtime.sessions.nativePolicy(sessionId, false).prompt
    const job = runtime.jobs.run(sessionId, 'check --token=private-marker')
    await runtime.runTool(sessionId, 'orchestrator_report', { state: 'blocked', summary: '等待用户确认。' })
    await runtime.runtime.idle()
    agent.status = 'idle'
    runtime.ctx.emit('agent/status', { agent, status: 'idle' } as never)
    await runtime.runtime.idle()
    await vi.waitFor(() => expect(runtime.jobs.service.wait).toHaveBeenCalledWith(job, expect.any(Number), sessionId, expect.anything()))
    runtime.jobs.end(job, 'failed')
    const notices = () => agent.inject.mock.calls.map(([message]) => message)
      .filter(message => message.id === runtime.runtime.sessions.promptedId('ended:' + job))
    await vi.waitFor(() => expect(notices()).toHaveLength(1))
    expect(notices()[0]).toMatchObject({ source: { form: 'notice' }, content: [{ type: 'text', text: expect.stringContaining(job + ' ended: failed') }] })
    expect(JSON.stringify(notices())).not.toContain('private-marker')
    expect(agent.status).toBe('idle')
    expect(runtime.runtime.sessions.nativePolicy(sessionId, false).prompt).toBe(previous)
  } finally { await runtime.stop() }
})

it('keeps the blocked restart instructions until the explicit retry is accepted and delivers human input separately', async () => {
  const host = await startRuntime()
  try {
    const { sessionId, ticket } = await host.acceptedTicket(feishu('1', '@bot 检查变更'))
    const { engine, store } = host.runtime
    const current = () => store.tickets.get(ticket.id)!
    engine.assignmentInterrupted(ticket.id, current().assignments.at(-1)!.id)
    const blocked = current().assignments.at(-1)!
    const followup = feishu('2', '@bot 还有一条普通消息。')
    engine.receive(followup)
    engine.attach(ticket.id, followup.id)
    engine.blockRecovery(ticket.id, blocked.id, '先核对命令是否已经结束。')
    const reminder = current().inputs.find(input => input.kind === 'text')
    if (reminder?.kind !== 'text') throw new Error('缺少恢复说明。')
    await host.runtime.idle()
    const input = current().inputs.find(item => item.kind === 'trigger' && item.triggerId === followup.id)!
    expect(current().undelivered).toEqual([reminder.id, input.id])
    expect(current().assignments.at(-1)).toMatchObject({ state: 'pending', report: { state: 'blocked' } })
    host.deliveries.mockClear()
    engine.retryTicket(ticket.id)
    await host.runtime.idle()
    const delivered = host.deliveries.mock.calls.map(([entry]) => entry).filter(entry => entry.sessionId === sessionId)
    expect(delivered.map(item => item.mode)).toEqual(['queue', 'steer'])
    expect(JSON.parse(delivered[0]!.text)).toMatchObject({ ticket_id: ticket.id, recovery_note: reminder.text })
    expect(delivered[1]!.text).toContain('还有一条普通消息。')
    expect(current().undelivered).toEqual([])
    expect(current().inputs).toContainEqual(reminder)
  } finally { await host.stop() }
})

describe('requirements analysis and legacy role selections', () => {
  const aliases = [
    ['sj-group-intake', 'sj-coordinator'], ['sj-rd-management', 'sj-coordinator'],
    ['sj-development', 'sj-developer'], ['sj-independent-test', 'sj-qa-verifier'],
    ['sj-quality-review', 'sj-quality-reviewer'], ['sj-release', 'sj-release-ops'],
    ['sj-ops', 'sj-release-ops'], ['sj-requirements', 'sj-requirements'],
  ] as const

  it('delivers the configured requirements card and its references to the live Worker without a repository', async () => {
    const { NativeHost } = await import(new URL('../jarvis/process-runtime/native-host.mjs', import.meta.url).href)
    const { encodeEnvironment } = await import(new URL('../jarvis/process-runtime/native-environment.mjs', import.meta.url).href)
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'requirements-session-')))
    const name = 'sj-requirements', card = loadVersionedSkills().get(name)!
    const config: ProcessRuntimeConfig = { instanceId: 'root', organizationName: '需求分析部', brainName: '助理',
      workspace: join(directory, 'workspace'), stateDir: join(directory, 'state'), maxWorkers: 1,
      model: { provider: 'fixture', model: 'test' }, workerTools: ['read'], workerSkills: [name] }
    mkdirSync(config.workspace)
    const finish = Promise.withResolvers<void>()
    const native = controlledNative(async turn => {
      if (turn.policy.role === 'orchestrator') await routeOriginal(turn, '核对验收要求')
      else await finish.promise
    })
    const runtime = createProcessRuntime(config, {
      run: async () => { throw new Error('Unexpected chat turn') }, cancel: async () => ({}),
    }, { native: native.native })
    try {
      await runtime.ready
      const text = '核对需求边界，列出可验证的验收要求。'
      await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
        origin: { conversationId: 'analysis', userMessageId: 'requirements', source: 'user', text, at: new Date().toISOString() } })
      const worker = await vi.waitFor(() => {
        expect(native.errors).toEqual([])
        const turn = native.deliveries.find(item => item.policy.role === 'worker')
        if (!turn) throw new Error('Waiting for the assigned Worker')
        return turn
      }, { timeout: 7000 })
      expect(worker.policy.selectedSkills).toContain(name)
      expect(worker.policy).toMatchObject({ skillContext: { roleSkill: name, repoRole: 'none' } })
      expect(worker.policy.prompt).toContain(name)
      const expected = [{ name, description: card.description, content: card.content, resourceDirectory: card.resourceDirectory }]
      expect(worker.policy.skills.filter(skill => skill.name.startsWith('sj-'))).toEqual(expected)
      const ctx = new Context()
      ctx.reflect.provide('subprocess', {})
      ctx.reflect.provide('sessionPersistence', { flush: async () => {} })
      const value = { ...worker.policy, environment: encodeEnvironment(worker.policy.environment) }
      const host = new NativeHost(ctx, config, { handlers: {}, call: async () => ({ value }) })
      try {
        const prepared = await host.policy(worker.sessionId)
        const roles = prepared.skills.filter((skill: { name: string }) => skill.name.startsWith('sj-'))
        expect(roles).toEqual(expected)
        expect(readFileSync(join(roles[0].resourceDirectory, card.references[0]!), 'utf8')).toContain('AcceptanceSpec')
      } finally {
        await host.close()
        await ctx.fiber.dispose()
      }
    } finally {
      finish.resolve()
      await native.idle()
      await runtime.close()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 30_000)

  it('loads the requirements card separately from its acceptance and boundary instructions', () => {
    const card = loadVersionedSkills().get('sj-requirements')!
    const target = 'references/requirements-analysis.md'
    expect(card).toMatchObject({ kind: 'role', name: 'sj-requirements', references: [target],
      path: packagePath('skills', 'sj-roles', 'sj-requirements', 'SKILL.md') })
    expect(card.content).toContain('](' + target + ')')
    const reference = readSkillReference(card, target)
    expect(card.content).not.toContain(reference)
    for (const term of ['AcceptanceSpec', 'criteria', 'mandatoryIds', 'forbiddenChanges', 'targetMilestone',
      '澄清边界', '不得简化', 'title', 'situation', 'chosen', 'rationale', 'options', 'evidence'])
      expect(reference).toContain(term)
    expect(contents(card.name)).not.toMatch(/https?:\/\/|\b(?:why|impact|pr_number)\b|TTJF|SuperJarvis/i)
  })

  it.each(aliases)('maps %s and its old workspace paths to one %s card with the original references', (legacy, name) => {
    const catalog = loadVersionedSkills(), card = catalog.get(name)!
    const selections = [legacy, name, '.dsh/skills/' + legacy + '/SKILL.md', './.agents/skills/' + legacy,
      'skills/sj-roles/' + name + '/SKILL.md', 'old\\skills\\' + legacy + '\\SKILL.md', 'old/' + legacy + '.md']
    for (const value of selections) {
      const resolved = loadVersionedSkills.resolveSkillFiles([value], { catalog }).cards.get(name)
      expect(resolved).toBe(card)
      expect(readSkillReference(resolved!, card.references[0]!)).toBeTruthy()
    }
    expect(resolvePromptSkills([], selections, catalog)).toEqual([[name, card.content]])
    expect(resolvePromptSkills([], selections.toReversed(), catalog)).toEqual([[name, card.content]])
    expect(resolvePromptSkills([[legacy, '已保存的要求']], [name, legacy])).toEqual([[name, '已保存的要求']])
    expect(resolvePromptSkills([[name, '已保存的要求']], [legacy])).toEqual([[name, '已保存的要求']])
  })

  it('deduplicates both coordinator and release aliases without changing saved prompt history', () => {
    const saved = [['sj-group-intake', '本部门的协调步骤']] as const
    const selected = ['sj-rd-management', 'sj-ops', 'sj-release', 'sj-coordinator', 'sj-release-ops']
    const expected = [['sj-coordinator', saved[0][1]], ['sj-release-ops', loadVersionedSkills().get('sj-release-ops')!.content]]
    expect(resolvePromptSkills(saved, selected)).toEqual(expected)
    expect(saved).toEqual([['sj-group-intake', '本部门的协调步骤']])
    expect(() => resolvePromptSkills([...saved, ['sj-coordinator', '不同的说明']], selected)).toThrow('同名技能')
  })

  it('prefers an actual local card in either selection order, isolates workspaces and falls back only after removal', () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'role-local-')))
    const relative = '.dsh/skills/sj-development', directory = join(workspace, relative)
    const path = relative + '/SKILL.md', target = 'references/local.md'
    const catalog = loadVersionedSkills(), builtin = catalog.get('sj-developer')!
    const resolve = (names: string[]) => resolvePromptSkills([], names, catalog, workspace)
    try {
      expect(resolve([path])).toEqual([[builtin.name, builtin.content]])
      mkdirSync(join(directory, 'references'), { recursive: true })
      const content = '自定义研发流程，见[步骤](' + target + ')。'
      writeFileSync(join(directory, target), '本部门的独立资料')
      writeFileSync(join(workspace, path), '---\nname: sj-development\ndescription: 研发\n---\n\n' + content)
      const override = loadVersionedSkills.resolveSkillFiles([path], { catalog, workspace }).cards.get('sj-developer')!
      expect(override.resourceDirectory).toBe(directory)
      expect(readSkillReference(override, target)).toBe('本部门的独立资料')
      for (const names of [[builtin.name, path], [path, builtin.name], ['sj-development', builtin.name]])
        expect(resolve(names)).toEqual([[builtin.name, content]])
      expect(resolvePromptSkills([], [path], catalog)).toEqual([[builtin.name, builtin.content]])
      rmSync(join(directory, target))
      expect(() => resolve([builtin.name, path])).toThrow('local.md')
      writeFileSync(join(workspace, path), '  ')
      expect(() => resolve([path])).toThrow()
      writeFileSync(join(workspace, path), '# 本地说明')
      expect(resolve(['sj-development'])).toEqual([[builtin.name, '# 本地说明']])
      const second = join(workspace, '.dsh/skills/sj-developer')
      mkdirSync(second)
      writeFileSync(join(second, 'SKILL.md'), '# 另一份说明')
      expect(() => resolve(['sj-development', 'sj-developer'])).toThrow('同名技能')
      rmSync(second, { recursive: true })
      rmSync(join(workspace, path))
      expect(resolve([path])).toEqual([[builtin.name, builtin.content]])
    } finally { rmSync(workspace, { recursive: true, force: true }) }
  })

  it('does not turn a missing custom file, a runbook path or an unsafe role path into a built-in skill', () => {
    for (const value of ['nonexistent-broken-skill', '.dsh/skills/nonexistent-broken-skill/SKILL.md',
      'old/ttjf-prod-deploy/SKILL.md', '../sj-development/SKILL.md', '/old/sj-development',
      'C:\\skills\\sj-development', 'old/../sj-developer', 'old/sj-developer/other.md'])
      expect(() => resolvePromptSkills([], [value])).toThrow()
  })

  it('allows safe nested reference paths for workspace cards while still blocking traversal, missing files and nested symlink escapes', () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'role-nested-ref-')))
    const skillDir = join(workspace, '.dsh', 'skills', 'sj-group-intake')
    const nestedDir = join(skillDir, 'references', 'methods', 'pstack', 'skills', 'check')
    try {
      mkdirSync(nestedDir, { recursive: true })
      const nestedTarget = 'references/methods/pstack/skills/check/SKILL.md'
      writeFileSync(join(skillDir, nestedTarget), '# 核对清单\n')
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: sj-group-intake\ndescription: 协调\n---\n\n[核对](' + nestedTarget + ')\n')
      const { cards, missing } = resolveSkillFiles(['sj-group-intake'], { workspace })
      expect(missing).toEqual([])
      const card = cards.get('sj-coordinator')!
      expect(card.references).toEqual([nestedTarget])
      expect(readSkillReference(card, nestedTarget)).toBe('# 核对清单\n')

      // Traversal, non-md and missing nested target are still rejected.
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: sj-group-intake\ndescription: 协调\n---\n\n[越界](references/methods/../SKILL.md)\n')
      expect(() => resolveSkillFiles(['sj-group-intake'], { workspace })).toThrow('技能参考文件路径无效')
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: sj-group-intake\ndescription: 协调\n---\n\n[脚本](references/methods/run.sh)\n')
      expect(() => resolveSkillFiles(['sj-group-intake'], { workspace })).toThrow('技能参考文件路径无效')
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: sj-group-intake\ndescription: 协调\n---\n\n[缺失](references/methods/missing.md)\n')
      expect(() => resolveSkillFiles(['sj-group-intake'], { workspace })).toThrow('技能文件无效')

      // Swapping an intermediate directory for a symlink is blocked on load and readSkillReference.
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: sj-group-intake\ndescription: 协调\n---\n\n[核对](' + nestedTarget + ')\n')
      const outside = realpathSync(mkdtempSync(join(tmpdir(), 'role-outside-')))
      try {
        mkdirSync(join(outside, 'skills/check'), { recursive: true })
        writeFileSync(join(outside, 'skills/check/SKILL.md'), '# 外部文件\n')
        const realPstack = join(skillDir, 'references', 'methods', 'pstack')
        rmSync(realPstack, { recursive: true, force: true })
        symlinkSync(outside, realPstack, process.platform === 'win32' ? 'junction' : 'dir')
        expect(() => resolveSkillFiles(['sj-group-intake'], { workspace })).toThrow('技能参考文件路径无效')
        expect(() => readSkillReference(card, nestedTarget)).toThrow('技能参考文件路径无效')
      } finally { rmSync(outside, { recursive: true, force: true }) }
    } finally { rmSync(workspace, { recursive: true, force: true }) }
  })
})
