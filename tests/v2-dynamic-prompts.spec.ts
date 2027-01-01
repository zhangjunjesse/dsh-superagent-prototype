// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultPrompts, PART_KEYS, builtInParts, builtInBase, Prompts, PromptConflict,
  renderDecisionRecordExample, type PromptContext } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { DecisionRecordSchema } from '../src/app/worker-decisions.ts'
import { buildRoleContext } from '../src/process-runtime/role-guidance.ts'
import { createProcessRuntime } from '../src/process-runtime/runtime.ts'
import type { StageQuery, StageResponse } from '../src/process-runtime/business-verification.ts'
import type { Capability, DelegationRequest, DelegationSnapshot } from '../src/process-runtime/delegation-contract.ts'
import { fingerprint } from '../src/jarvis-gateway/contracts.ts'
import { githubKind } from '../src/sources/github.ts'
import { controlledNative, routeOriginal, type NativeTurn } from './fixtures/native-ports.ts'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { routerInboxOwns } from '../src/app/sessions.ts'
import { messageId } from '../src/app/delivery.ts'
import { pendingRouterRequests, ScopedRouter } from '../src/app/scoped-router.ts'
import { zh } from '../src/client/locales.ts'
import { all, at, click, field, mount, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

let directory: string, store: Store, prompts: Prompts
const environment = () => [{ key: 'VARIABLE', value: 'original', owner: 'test', description: { en: 'Example', zh: '示例' } }]
function open() {
  store = new Store(join(directory, 'store.sqlite'))
  prompts = new Prompts(store, () => 200_000, environment, () => true)
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'prompt-layers-'))
  open()
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const verification = {
  channelProfile: 'internal_delegation', repoRole: 'read-verify', roleSkill: 'sj-qa-verifier',
} as const
const topology = {
  instanceId: 'qa', organizationName: '第一小组', parentName: '研发中心', parentInstanceId: 'parent',
  topologyRevision: 2, childNodes: [{ id: 'tools', name: '服务组', parent: 'qa' }], ...verification,
}
const author = { repoRole: 'branch-write', roleSkill: 'sj-developer', channelProfile: 'github' } as const

it('refreshes the committed department and parent on the same native session, rejecting changes during a move', async () => {
  const workspace = join(directory, 'workspaces', 'qa')
  const stateDir = join(directory, 'instances', 'qa', 'state')
  mkdirSync(workspace, { recursive: true })
  const native = controlledNative()
  const saved = (revision: number, name: string, parentName: string, parent = 'root') => {
    const nodes = [
      { id: 'root', name: parentName, parent: null, workspace: join(directory, 'workspaces', 'root') },
      { id: 'next', name: '新上级', parent: 'root', workspace: join(directory, 'workspaces', 'next') },
      { id: 'qa', name, parent, workspace },
    ]
    writeFileSync(join(directory, 'system-config.json'), JSON.stringify({ version: 1, revision, nodes,
      identities: Object.fromEntries(nodes.map(n => [n.id, n.workspace])) }))
  }
  saved(1, '第一小组', '初始总部')
  const turns: string[] = []
  const runtime = createProcessRuntime({ instanceId: 'qa', organizationName: '启动时的旧名', brainName: '助理',
    stateDir, workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 2, workerTools: ['read'],
    allowedParents: ['root'], delegationTargets: [] }, {
    run: async request => { turns.push(request.systemPrompt); return { text: '收到', status: 'complete' } },
    cancel: async () => ({}),
  }, { native: native.native })
  try {
    await runtime.ready
    const app = runtime['original'].runtime
    const policy = () => app.sessions.nativePolicy(app.masterId, false)
    rmSync(join(directory, 'system-config.json'))
    expect(policy).toThrow('组织信息')
    saved(1, '第一小组', '初始总部')
    const first = policy()
    expect(first.prompt).toContain('初始总部')
    expect(first.prompt).not.toContain('启动时的旧名')
    const change = { allowedParents: ['next'], delegationTargets: [], delegationLimits: [{ sourceInstanceId: 'next', tools: ['read'] }] }
    await runtime.topologyPrepare({ operationId: 'first' })
    saved(2, '第二小组', '改名后的总部')
    await expect(runtime.topologyConfigure({ operationId: 'first', ...change })).rejects.toThrow('topology')
    await runtime.topologyRelease({ operationId: 'first' })
    expect(policy().promptRevision).toBe(first.promptRevision)
    expect(policy().prompt).toContain('改名后的总部')
    await runtime.topologyPrepare({ operationId: 'second' })
    await runtime.topologyConfigure({ operationId: 'second', ...change })
    saved(3, '第二小组', '改名后的总部', 'next')
    await runtime.topologyRelease({ operationId: 'second' })
    await runtime.chat({ id: 'after-move', text: '你好' })
    for (const message of [policy().prompt, turns[0]]) {
      expect(message).toContain('新上级')
      expect(message).toContain('第二小组')
      expect(message).toContain('组织版本 3')
      expect(message).not.toMatch(/初始总部|改名后的总部|第一小组|启动时的旧名/)
    }
    saved(2, '旧记录', '不再有效', 'next')
    expect(policy).toThrow('组织版本')
  } finally { await runtime.close() }
})
const channels = { internal_delegation: '内部委派', standalone: '独立任务', github: '消息来自 GitHub', feishu: '消息来自飞书' }
const roles = ['read-verify', 'none', 'branch-write', 'release-merge'] as const
const layers = ['base', 'channelProfile', 'repoRole', 'roleContext', 'projectProfile', 'userOverride']
const authorOnly = /\bpush(?:es|ing)?\b|pr_number|sj\/<workRef>|git filter-branch|--auto --merge|finish the PR|提交实现和回归测试/i

describe('prompt composition on one cached revision', () => {
  it('limits the parent snapshot instructions to workers without a local repository role', () => {
    const snapshot = { channelProfile: 'internal_delegation', repoRole: 'none', parentRepositoryReadOnly: true } as const
    const preview = prompts.preview(snapshot)
    expect(preview.worker).toBe(prompts.compose(snapshot))
    expect(preview.worker).toMatch(/没有可写的本地仓库.*不得.*推送.*合并.*发布/)
    expect(preview.orchestrator).not.toContain('read_project_repository')
    expect(preview.orchestrator).toContain('当前阶段尚未为本轮准备仓库目录')
    for (const mounted of [verification, author])
      expect(prompts.compose({ ...mounted, parentRepositoryReadOnly: true })).toBe(prompts.compose(mounted))
    expect(() => prompts.compose({ ...snapshot, roleSkill: 'sj-developer' })).toThrow('岗位技能')
    expect(() => prompts.save({ ...defaultPrompts(), parentRepositoryReadOnly: true }, 0, 'panel')).toThrow()
  })

  it('previews a parent snapshot without changing the saved prompt or granting local access', () => {
    const config = { ...defaultPrompts(), communication: '核对本次工作范围。' }
    const context = { channelProfile: 'internal_delegation', repoRole: 'none' } as const
    const previewContext = { ...context, parentRepositoryReadOnly: true }
    const choice = { ...config, previewContext }
    const preview = prompts.preview(choice)
    expect(preview.worker).toBe(prompts.compose(config, 'worker', previewContext))
    expect(preview.orchestrator).toBe(prompts.compose(config, 'orchestrator', previewContext))
    expect(preview.worker).toContain('只读项目仓库快照')
    expect(preview.worker).not.toMatch(/本次没有仓库权限|sj-developer|sj-qa-verifier/)
    expect(preview.orchestrator).not.toContain('read_project_repository')
    expect(prompts.preview({ ...config, previewContext: { ...context, parentRepositoryReadOnly: false } }))
      .toEqual(prompts.preview({ ...config, previewContext: context }))
    expect(prompts.preview({ ...config, previewContext: context }).worker).toContain('本次没有仓库权限')
    expect(() => prompts.preview({ ...config, previewContext: { ...context, parentRepositoryReadOnly: 'true' } })).toThrow()
    expect(() => prompts.preview({ ...config, previewContext: { ...previewContext, roleSkill: 'sj-developer' } })).toThrow()
    expect(() => prompts.save(choice, 0, 'panel')).toThrow()
    expect(prompts.current().revision).toBe(0)
  })

  it('keeps requirements analysis available with read access and never turns it into a publishing role', () => {
    for (const repoRole of roles) {
      const context = { ...verification, roleSkill: 'sj-requirements', repoRole } as const
      if (repoRole === 'none' || repoRole === 'read-verify') {
        const preview = prompts.preview(context)
        expect(preview.skills['sj-requirements']).toBeTruthy()
        expect(preview.worker).toContain('sj-requirements')
        expect(preview.worker).not.toMatch(authorOnly)
      } else expect(() => prompts.preview(context)).toThrow()
    }
  })

  it('can load the runtime entry first under native Node ESM', () => {
    const result = execFileSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e',
      "import { fixedRoleInstructions } from './src/process-runtime/role-guidance.ts'; console.log(fixedRoleInstructions().paragraphs.length)"],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    expect(Number(result)).toBeGreaterThan(0)
  }, 60_000)

  it.each(Object.keys(channels) as (keyof typeof channels)[])('assembles all four repository roles for %s', channelProfile => {
    const config = prompts.runtimeVersion().config
    for (const repoRole of roles) {
      const context = { channelProfile, repoRole }
      const preview = prompts.preview(config, context)
      expect(preview.layers?.map(layer => layer.name)).toEqual(layers)
      expect(preview.worker).toBe(prompts.compose(context))
      expect(preview.worker).toBe(prompts.compose(config, 'worker', context))
      expect(prompts.preview(context)).toEqual(preview)
      expect(preview.skills).toEqual(Object.fromEntries(prompts.skills(config, context)))
      for (const role of ['orchestrator', 'worker'] as const) {
        expect(preview[role]).toBe(prompts.compose(config, role, undefined, context))
        expect(preview[role]).toBe(preview.parts[role].map(part => part.text).join('\n\n'))
        expect(preview[role]).toContain(channels[channelProfile])
        expect(preview.parts[role].at(-1)?.name).toBe(role === 'worker' ? 'runtime/environment' : 'runtime/policy')
        expect(Object.keys(preview.layerSources![role])).toEqual(preview.parts[role].map(part => part.name))
        expect(preview.layerSources![role]).toMatchObject({
          'context/channelProfile': 'channelProfile', 'context/repoRole': 'repoRole', 'runtime/shared': 'base',
        })
        if (repoRole !== 'branch-write') expect(preview[role]).not.toMatch(authorOnly)
      }
      if (repoRole === 'branch-write') {
        for (const term of ['sj/<workRef>/<alias>', 'HostRepoBroker', '创建或更新本单 PR', 'pr_number', '受保护分支',
          'Before and After visual evidence', 'This is by an automated agent', '$DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL'])
          expect(preview.worker).toContain(term)
        expect(preview.worker).not.toMatch(/--force-with-lease|--auto --merge|enable auto-merge for the head/)
      } else {
        expect(preview.skills.github).not.toMatch(/pr_number|resolveReviewThread|--method POST/)
        expect(preview.skills.github).toContain('next_resource')
        if (repoRole === 'read-verify') {
          expect(preview.worker).toMatch(/仓库只读。.*codeCoordinates.*SHA.*AcceptanceSpec/)
          expect(preview.worker).toContain('纯查询类核查可直接在已提供的 repo 目录及只读 Git/GitHub 命令下查看分支、提交和 PR 状态')
        }
        if (repoRole === 'none') {
          expect(preview.worker).toContain('没有仓库权限')
          expect(preview.orchestrator).toContain('当前阶段尚未为本轮准备仓库目录')
          expect(preview.orchestrator).not.toContain('本次没有仓库权限')
          expect(preview.orchestrator).not.toContain('不自行连接仓库')
        }
        if (repoRole === 'release-merge') expect(preview.worker).toMatch(/用户明确确认。合并和生产发布分别核对授权/)
      }
      if (channelProfile === 'github' || channelProfile === 'feishu') {
        for (const term of ['orchestrator_ack', 'orchestrator_trigger_handback', 'reply_to_trigger_id', 'question_for_trigger_id', '100 词'])
          expect(preview.worker).toContain(term)
        expect(preview.orchestrator).toContain('orchestrator_reply purpose=attention')
        expect(preview.skills.feishu).toContain('next_resource')
      } else {
        expect(preview.worker).not.toContain('orchestrator_ack')
        expect(preview.skills.github).not.toContain('orchestrator_ack')
        if (channelProfile === 'internal_delegation') expect(preview.worker).toMatch(/reply_channel=false.*不得调用 orchestrator_reply/)
      }
    }
    expect(prompts.compose()).toBe(prompts.preview().worker)
    expect(prompts.runtimeVersion().config).toBe(config)
  })

  it('generates one strict report example and rejects stale fields even on a valid example', () => {
    const example = JSON.parse(renderDecisionRecordExample(DecisionRecordSchema))
    expect(Object.keys(example)).toEqual(Object.keys(DecisionRecordSchema.shape))
    expect(DecisionRecordSchema.parse(example)).toEqual(example)
    for (const field of ['why', 'impact', 'decision', 'alternatives', 'impactScope']) {
      expect(() => renderDecisionRecordExample(DecisionRecordSchema, { ...example, [field]: '过时的字段' })).toThrow()
    }
    for (const name of ['title', 'situation', 'chosen', 'rationale'])
      expect(() => renderDecisionRecordExample(DecisionRecordSchema, { ...example, [name]: '' })).toThrow()
    for (const context of [verification, author]) {
      const prompt = prompts.compose(context)
      expect(prompt.match(/decisions\[\]/g)).toHaveLength(1)
      expect(prompt).toContain(JSON.stringify(example))
      expect(prompt).toContain('业务影响写在 summary')
    }
  })

  it('rebuilds the topology and actual asset list and never trusts cached prompt text, ambient data or a stale version', () => {
    const config = prompts.runtimeVersion().config
    const first = buildRoleContext(topology)
    const context: PromptContext = { roleContext: first, topologyRevision: 2, projectProfile: {
      projectId: 'project-a', projectName: '商城', repoId: 'web', changedFiles: ['ui/one.css', 'server/logic.ts'],
    } }
    const previous = prompts.preview(config, context)
    expect(previous.worker).toContain('研发中心')
    expect(previous.worker).toContain('服务组')
    expect(previous.worker).toContain('ui/one.css')
    expect(previous.worker).not.toContain('server/logic.ts')
    const roleContext = { ...first, organizationName: '第二小组', parentInstanceId: 'delivery', parentName: '交付中心',
      topologyRevision: 3, childNodes: [], text: '过期说明' }
    const next = { ...context, topologyRevision: 3, roleContext,
      projectProfile: { projectId: 'project-b', changedFiles: ['public/new.js'] } }
    const composed = prompts.compose(config, 'worker', [{ ...environment()[0]!, value: 'new' }], next)
    for (const term of ['第二小组', '交付中心', 'public/new.js', '组织版本 3', 'VARIABLE = "new"']) expect(composed).toContain(term)
    expect(composed).not.toMatch(/第一小组|研发中心|服务组|过期说明|ui\/one.css|project-a|商城/)
    expect(prompts.preview(config, context)).toEqual(previous)
    expect(() => prompts.compose({ ...next, topologyRevision: 2 })).toThrow('版本')
    expect(() => prompts.preview(config, { ...next, channelProfile: 'github' })).toThrow('不一致')
    expect(() => prompts.compose({ ...next, repoRole: 'branch-write' })).toThrow('不一致')
    expect(() => prompts.compose({ ...verification, roleSkill: 'sj-developer' })).toThrow('岗位技能')
    expect(() => prompts.preview(config, { repoRole: 'admin' } as unknown as PromptContext)).toThrow()
    expect(() => prompts.compose({ channelProfile: 'invalid' } as unknown as PromptContext)).toThrow()
    expect(prompts.current().revision).toBe(0)
  })

  it('keeps inherited default clauses role-specific while preserving custom text and historical bases', () => {
    const parts = builtInParts()
    const config = { ...defaultPrompts(), delivery: defaultPrompts().delivery + '\n检查对比图。', overrides: {
      'runtime/work': { text: '本部门要求。\n' + parts['runtime/work'].text + '\n核对所有证据。' },
      'runtime/environment': { text: '实际路径\n{variables}' },
      'runtime/policy/none': { text: '当前策略 {version} / {mode}' },
      'skill/github': { text: '核对仓库。\n' + parts['skill/github'].text },
    } }
    const version = prompts.save(config, 0, 'panel')
    const draft = structuredClone(version.config)
    const preview = prompts.preview(draft, { ...verification, roleContext: topology, projectProfile: { projectId: 'project' } })
    expect(new Set(Object.values(preview.layerSources!.worker))).toEqual(new Set(layers))
    expect(preview.layerSources!.worker).toMatchObject({ 'runtime/work': 'userOverride', delivery: 'userOverride',
      'runtime/environment': 'userOverride', 'runtime/handoff': 'base' })
    expect(preview.layerSources!.skills.github).toBe('userOverride')
    for (const phrase of ['检查对比图。', '本部门要求。', '核对所有证据。', '实际路径\n- VARIABLE']) expect(preview.worker).toContain(phrase)
    expect(preview.worker).not.toMatch(authorOnly)
    expect(preview.skills.github).not.toContain('pr_number')
    expect(preview.skills.github).toContain('核对仓库。')
    expect(prompts.preview(draft, author).worker).toContain('pr_number')
    expect(draft).toEqual(version.config)
    expect(prompts.version(1).config.overrides!['runtime/work']!.base).toBe(builtInBase(parts['runtime/work'].text))
  })

  it('preserves every built-in part, skill, copy origin, revision, rollback and conflict across a SQLite reopen', () => {
    expect(PART_KEYS).toHaveLength(15)
    expect(Object.keys(builtInParts())).toEqual(PART_KEYS)
    const overrides = Object.fromEntries(PART_KEYS.map(key => [key, {
      text: ['定制 ' + key, ...builtInParts()[key].placeholders ?? []].join(' '),
    }]))
    const copyOrigin = { sourceId: 'unit', sourceName: '一部', requestId: 'copy-1' }
    const saved = prompts.save({ ...defaultPrompts(), overrides, skills: { extra: '注意事项' } }, 0, 'copy', { copyOrigin })
    const preview = prompts.preview(saved.config, verification)
    for (const key of PART_KEYS) {
      expect(saved.config.overrides![key]!.base).toBe(builtInBase(builtInParts()[key].text))
      if (key.startsWith('runtime/policy')) continue
      for (const role of builtInParts()[key].roles)
        expect(key.startsWith('skill/') ? preview.skills[key.slice(6)] : preview[role]).toContain('定制 ' + key)
    }
    expect(preview.orchestrator).toContain('定制 runtime/policy')
    expect(preview.skills.extra).toBe('注意事项')
    for (let index = 1; index < 22; index++) prompts.save({ ...saved.config, scope: '范围 ' + index }, index, 'panel')
    store.close()
    open()
    expect(prompts.history().next_offset).toBe(20)
    expect(prompts.history(20).revisions.map(row => row.revision)).toEqual([2, 1, 0])
    expect(prompts.version(1)).toEqual(saved)
    expect(() => prompts.save(saved.config, 1, 'panel')).toThrow(PromptConflict)
    expect(() => store.atomic(() => {
      prompts.save(prompts.version(0).config, 22, 'panel')
      expect(prompts.runtimeVersion().revision).toBe(23)
      throw new Error('roll back')
    })).toThrow('roll back')
    expect(prompts.runtimeVersion().revision).toBe(22)
    prompts.save(prompts.version(1).config, 22, 'panel')
    expect(prompts.preview(verification)).toEqual(preview)
    expect(prompts.version(1).copyOrigin).toEqual(copyOrigin)
    expect(prompts.version(0).config).toEqual(defaultPrompts())
    expect(prompts.current().config).not.toHaveProperty('roleContext')
  })

  it('keeps local edits within the defaults without giving a verifier inherited PR or release instructions', () => {
    const parts = builtInParts()
    const edited = { ...defaultPrompts(), delivery: defaultPrompts().delivery.replace('Deliver the outcome', '部门交付约定'),
      overrides: {
        'runtime/work': { text: parts['runtime/work'].text.replace('Proactive-rule', '部门工作约定') },
        'skill/github': { text: parts['skill/github'].text.replace('repository context', '部门资料') },
      } }
    const saved = prompts.save(edited, 0, 'panel')
    const context = { ...verification, projectProfile: { projectId: 'one', runbook: 'ttjf-prod-deploy', changedFiles: ['app.css'] } }
    const preview = prompts.preview(saved.config, context)
    expect(preview.worker).toContain('部门交付约定')
    expect(preview.worker).toContain('部门工作约定')
    expect(preview.worker).toContain('app.css')
    expect(preview.worker).not.toContain('ttjf-prod-deploy')
    expect(preview.skills).not.toHaveProperty('ttjf-prod-deploy')
    expect(preview.skills.github).toContain('部门资料')
    expect(preview.skills.github).not.toContain('pr_number')
    expect(preview.worker).not.toMatch(authorOnly)
    expect(preview.worker.match(/decisions\[\]/g)).toHaveLength(1)
    expect(prompts.current().config.delivery).toEqual(edited.delivery)
    const conflict = prompts.save({ ...edited, delivery: '完成后执行 git push origin HEAD。' }, saved.revision, 'panel')
    expect(() => prompts.compose(conflict.config, 'worker', verification)).toThrow('仓库权限冲突')
    expect(prompts.current()).toEqual(conflict)
  })

  it('validates preview-only choices separately and rejects them in persisted settings', () => {
    const config = defaultPrompts()
    const previewContext = { channelProfile: 'internal_delegation', repoRole: 'read-verify' } as const
    const choice = { ...config, previewContext }
    expect(prompts.preview({}).worker).toBe(prompts.compose({}))
    expect(prompts.preview(choice)).toEqual(prompts.preview(config, previewContext))
    expect(() => prompts.preview(choice, author)).toThrow('预览场景')
    expect(() => prompts.preview({ ...config, previewContext: { ...previewContext, roleContext: topology } })).toThrow()
    expect(() => prompts.save(choice, 0, 'panel')).toThrow()
    expect(prompts.current().revision).toBe(0)
  })

  it('reads the migration record only for the pinned project, department and original prompt history', () => {
    const prior = prompts.save({ ...defaultPrompts(), scope: '迁移前的私有文字' }, 0, 'panel')
    const saved = prompts.save(defaultPrompts(), 1, 'sync')
    const binding = { projectId: 'app', repoId: 'web' }
    const record = { instanceId: 'release', promptRevision: saved.revision, sourceRevision: prior.revision,
      profile: { ...binding, projectName: '商城', runbook: 'ttjf-prod-deploy', changedFiles: ['stale.js'] },
      instructions: [{ part: 'scope', start: 0, length: prior.config.scope.length }] }
    const key = 'project-profile:app:2'
    store.set(key, record)
    store.close()
    open()
    const context = {
      roleContext: buildRoleContext({ ...topology, instanceId: 'release', repoRole: 'release-merge' }),
      projectBinding: { projectId: binding.projectId, promptRevision: saved.revision },
      projectRevision: { kind: 'git-tree', sourceBinding: binding, baseSha: '1'.repeat(40), headSha: '2'.repeat(40),
        changedFiles: ['public/current.js'], changedFileCount: 1 },
    }
    const view = prompts.preview(context)
    expect(view.worker).toBe(prompts.compose(context))
    expect(view.worker).toContain('public/current.js')
    expect(view.worker).toContain('商城')
    expect(view.worker).not.toMatch(/stale.js|迁移前的私有文字/)
    expect(view.orchestrator).toContain('商城')
    expect(view.orchestrator).not.toMatch(/ttjf-prod-deploy|核对发布版本和完整差异|通过 HostRepoBroker 执行获准的合并/)
    expect(view.skills['ttjf-prod-deploy']).toContain('ttjf-prod')
    expect(view.layerSources?.skills['ttjf-prod-deploy']).toBe('projectProfile')
    expect(() => prompts.compose({ ...context, projectProfile: binding })).toThrow()
    expect(() => prompts.compose({ ...context, roleContext: undefined })).toThrow()
    for (const patch of [{ sourceRevision: 0 }, { instanceId: 'other' }, { promptRevision: 3 },
      { profile: { ...record.profile, projectId: 'other' } }]) {
      store.set(key, { ...record, ...patch })
      expect(() => prompts.compose(context)).toThrow('不一致')
    }
    expect(prompts.version(1)).toEqual(prior)
    expect(prompts.version(2)).toEqual(saved)
  })
})

describe('layered preview in the prompt editor', () => {
  usePanel()
  beforeEach(async () => {
    const fallback = fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/prompts/preview')) return Response.json(prompts.preview(JSON.parse(String(init?.body))))
      return fallback(url, init)
    })
    at({ page: 'settings', query: { group: 'prompts' } })
    await mount()
    await type(field<HTMLTextAreaElement>(zh.promptBody), '保存原有修改')
    await click(tab(zh.promptViewFull))
    await type(field<HTMLSelectElement>(zh.promptPreviewTarget), 'worker')
    await type(field<HTMLSelectElement>('预览消息来源'), 'internal_delegation')
    await type(field<HTMLSelectElement>('预览仓库权限'), 'read-verify')
  })

  it('renders real compositions and switches scenario without saving choices or losing edits', async () => {
    expect(all('[data-layer]').map(element => element.dataset.layer)).toEqual(layers)
    expect(text()).toContain('仓库只读')
    expect(text()).toContain('保存原有修改')
    expect(text()).not.toContain('sj/<workRef>/<alias>')
    await click(zh.promptCompareDefault)
    expect(all('.dt-preview-part del').map(node => node.textContent).join('')).not.toMatch(authorOnly)
    await type(field<HTMLSelectElement>('预览仓库权限'), 'branch-write')
    expect(text()).toContain('sj/<workRef>/<alias>')
    await click('返回当前设置')
    expect(field<HTMLSelectElement>('预览仓库权限').value).toBe('')
    expect(server.requests.some(row => row.method === 'PUT')).toBe(false)
    await click(zh.save)
    expect(server.prompts.current.config).toEqual({ ...defaultPrompts(), communication: '保存原有修改' })
  })

  it('saves only the edited prompt even when the read-only preview is still selected', async () => {
    expect(field<HTMLSelectElement>('预览消息来源').value).toBe('internal_delegation')
    expect(field<HTMLSelectElement>('预览仓库权限').value).toBe('read-verify')
    expect(server.requests.some(row => row.method === 'PUT')).toBe(false)
    await click(zh.save)
    expect(server.requests.filter(row => row.method === 'PUT')).toHaveLength(1)
    expect(server.prompts.current.config).toEqual({ ...defaultPrompts(), communication: '保存原有修改' })
  })
})

const operationalRules = '上线前必须演练本周 SQLite 恢复工单。严禁以 `$DSH_SUPERAGENT_NAME` 作为分支末段名。'

it('keeps a project-wide comparison from selecting a repository release manual', () => {
  const context: PromptContext = { repoRole: 'release-merge', roleSkill: 'sj-release-ops',
    projectProfile: { projectId: 'app', verificationMethod: operationalRules, runbook: 'ttjf-prod-deploy' } }
  expect(prompts.preview(context).skills['ttjf-prod-deploy']).toBeTruthy()
  const shared = prompts.preview({ ...context, projectScope: 'multiple-repositories' })
  expect(shared.skills['ttjf-prod-deploy']).toBeUndefined()
  for (const prompt of [shared.orchestrator, shared.worker]) {
    expect(prompt).toContain(operationalRules)
    expect(prompt).not.toMatch(/ttjf-prod-deploy|核对发布版本和完整差异|通过 HostRepoBroker 执行获准的合并/)
  }
})

it.each(['linked matter', 'read tools only', 'no link', 'missing allowance', 'empty allowance', 'extra project', 'wrong work', 'explicit project'] as const)(
  'checks the original Gateway workspace before admitting a Worker (%s)', async scenario => {
    vi.stubEnv('SUPERJARVIS_WORKSPACE_PROTOCOL', '1')
    const workspace = join(directory, 'workspace')
    mkdirSync(workspace)
    const native = controlledNative(async turn => {
      if (turn.policy.role === 'orchestrator' && JSON.parse(turn.text).kind === 'candidate') await routeOriginal(turn)
    })
    const prepared: object[] = [], released: object[] = []
    const wire = {
      async call(method: string, request: object) {
        if (method === 'releaseTicketWorkspace') { released.push(request); return { managed: true } }
        if (method !== 'prepareTicketWorkspace') throw new Error('Unexpected workspace operation')
        prepared.push(request)
        if (scenario === 'no link') return { managed: false }
        const { ticketDir, workRef } = request as { ticketDir: string; workRef: string }
        mkdirSync(join(ticketDir, 'repo'), { recursive: true })
        const repoScopes = [{ projectId: 'app', repoId: 'web', repoRole: 'branch-write' }]
        if (scenario === 'extra project') repoScopes.push({ projectId: 'other', repoId: 'api', repoRole: 'branch-write' })
        return { managed: true, workRef: scenario === 'wrong work' ? 'JW-other' : workRef, repoScopes,
          ...(scenario !== 'missing allowance' && { allowedProjectIds: scenario === 'empty allowance' ? [] : ['app'] }) }
      },
    }
    const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '开发组', brainName: '助理',
      stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
      workerTools: scenario === 'read tools only' ? ['read'] : ['read', 'write'], workerSkills: ['sj-developer'] }, {
      run: async () => ({ text: '收到', status: 'complete' }), cancel: async () => ({}),
    }, { native: { ...native.native, wire } })
    try {
      await runtime.ready
      const text = '修复项目中的显示问题'
      const explicit = scenario === 'explicit project'
      await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
        origin: { conversationId: 'linked', userMessageId: 'order', source: 'user', text, at: new Date().toISOString(),
          userContext: explicit ? { tags: [{ id: 'proj:other', kind: 'project', name: 'Other', contextText: 'Other' }] } : {} } })
      const { ticket, worker, error } = await vi.waitFor(() => {
        expect(native.errors).toEqual([])
        const ticket = runtime['original'].runtime.store.tickets.list()[0]!
        const worker = native.deliveries.find(turn => turn.policy.role === 'worker')
        const error = ticket?.delivery?.error ?? ticket?.assignments.at(-1)?.report?.summary
        if (!worker && !error) throw new Error('Waiting for workspace preparation')
        return { ticket, worker, error }
      }, { timeout: 7000 })
      expect(prepared.length).toBeGreaterThan(0)
      for (const request of prepared) expect(request).toMatchObject({ source: 'jarvis', originTriggerId: ticket.origin.triggerId,
        workRef: expect.stringMatching(/^JW-/), ticketId: ticket.id, assignmentId: ticket.assignments[0]!.id,
        projectIds: explicit ? ['other'] : [], matterIds: [], orgIds: [] })
      if (scenario === 'linked matter') {
        expect(prepared).toHaveLength(1)
        expect(worker?.policy).toMatchObject({ skillContext: { repoRole: 'branch-write', roleSkill: 'sj-developer' } })
        expect(worker?.policy.skills.map(card => card.name)).toContain('sj-developer')
        expect(worker?.policy.prompt).toContain('只在指定任务分支')
        expect(worker?.policy.prompt).toContain('仅在获准时通过 HostRepoBroker 推送该分支并创建或更新本单 PR')
        expect(worker?.policy.prompt).toContain('禁止直接写入受保护分支、合并、启用自动合并或发布')
        expect(worker?.policy.prompt).not.toMatch(/本次仓库只读|不得改动候选|本次没有仓库权限|只读项目仓库快照/)
      } else if (scenario === 'read tools only') {
        expect(worker?.policy).toMatchObject({ skillContext: { repoRole: 'read-verify' } })
        expect(worker?.policy.skills.map(card => card.name)).not.toContain('sj-developer')
        expect(worker?.policy.prompt).toMatch(/本次仓库只读.*不得改动候选/)
        expect(worker?.policy.prompt).not.toContain('只在指定任务分支')
      } else if (scenario === 'no link') {
        expect(worker?.policy.prompt).toContain('本次没有仓库权限')
      } else {
        expect(error).toContain('仓库信息与当前项目或任务不一致')
        expect(worker).toBeUndefined()
        expect(released).toMatchObject([{ ticketId: ticket.id, assignmentId: ticket.assignments[0]!.id }])
      }
    } finally {
      vi.unstubAllEnvs()
      await runtime.close({ suspendInFlight: true })
    }
  }, 15_000)

it('selects the migrated manual and live diff only for the Worker with the matching project and repository', async () => {
  vi.stubEnv('SUPERJARVIS_WORKSPACE_PROTOCOL', '1')
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const finish = Promise.withResolvers<void>()
  const native = controlledNative(async turn => {
    if (turn.policy.role === 'orchestrator') { await routeOriginal(turn); return }
    await finish.promise
  })
  const wire = {
    async call(method: string, request: object) {
      if (method !== 'prepareTicketWorkspace') return { managed: true }
      const { ticketDir, projectIds, workRef } = request as { ticketDir: string; projectIds: string[]; workRef: string }
      mkdirSync(ticketDir, { recursive: true })
      const projectId = projectIds[0], repoId = 'web'
      return { managed: true, workRef, repoScopes: [{ projectId, repoId, repoRole: 'release-merge' }],
        projectRevision: { kind: 'git-tree', sourceBinding: { projectId, repoId },
          baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), changedFileCount: 1, changedFiles: [projectId + '.css'] } }
    },
  }
  const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '发布组', brainName: '助理',
    stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 2,
    workerTools: ['read'], workerSkills: ['sj-release-ops'] }, {
    run: async () => ({ text: '收到', status: 'complete' }), cancel: async () => ({}),
  }, { native: { ...native.native, wire } })
  try {
    await runtime.ready
    const app = runtime['original'].runtime
    const prior = app.prompts.save({ ...defaultPrompts(), scope: '旧版私有操作说明' }, app.prompts.current().revision, 'panel')
    const saved = app.prompts.save(defaultPrompts(), prior.revision, 'sync')
    app.store.set('project-profile:app:' + saved.revision, { promptRevision: saved.revision, instanceId: 'root',
      sourceRevision: prior.revision, profile: { projectId: 'app', repoId: 'web', runbook: 'ttjf-prod-deploy',
        verificationMethod: operationalRules, changedFiles: ['old.css'] } })
    const workers = () => native.deliveries.filter(turn => turn.policy.role === 'worker')
    for (const projectId of ['app', 'other']) {
      const text = '核对项目 ' + projectId + ' 的改动清单'
      await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
        origin: { conversationId: projectId, userMessageId: projectId, source: 'user', text, at: new Date().toISOString(),
          userContext: { tags: [{ id: 'proj:' + projectId, kind: 'project', name: projectId, contextText: text }] } } })
      await vi.waitFor(() => expect(workers()).toHaveLength(projectId === 'app' ? 1 : 2), { timeout: 7000 })
    }
    const [appTurn, otherTurn] = workers()
    const [router, otherRouter] = native.deliveries.filter(turn => turn.policy.role === 'orchestrator' &&
      JSON.parse(turn.text).kind === 'candidate')
    expect(router!.policy.prompt).toContain(operationalRules)
    expect(router!.policy.prompt).not.toMatch(/ttjf-prod-deploy|核对发布版本和完整差异|old\.css|旧版私有操作说明/)
    expect(router!.policy.skills.map(card => card.name)).not.toContain('ttjf-prod-deploy')
    expect(otherRouter!.policy.prompt).not.toContain(operationalRules)
    // Even after the release Worker mounts its repository, the same ticket only gives
    // the coordinator the checks to enforce, never the release procedure.
    const context = runtime['original']['taskPromptContext']({ role: 'orchestrator', version: app.prompts.runtimeVersion(),
      ticket: app.store.tickets.get(appTurn!.policy.ticketId!) })
    expect(context).toMatchObject({ repoRole: 'read-verify',
      projectProfile: { projectId: 'app', repoId: 'web', verificationMethod: operationalRules } })
    expect(app.prompts.compose(saved.config, 'orchestrator', context)).not.toMatch(/ttjf-prod-deploy|核对发布版本和完整差异|通过 HostRepoBroker 执行获准的合并/)
    expect(appTurn!.policy.prompt).toContain(operationalRules)
    expect(appTurn!.policy.prompt).toContain('app.css')
    expect(appTurn!.policy.prompt).not.toMatch(/old\.css|旧版私有操作说明/)
    expect(appTurn!.policy.skills.map(card => card.name)).toEqual(expect.arrayContaining(['sj-release-ops', 'ttjf-prod-deploy']))
    expect(otherTurn!.policy.promptRevision).toBe(appTurn!.policy.promptRevision)
    expect(otherTurn!.policy.prompt).toContain('other.css')
    expect(otherTurn!.policy.prompt).not.toMatch(/app\.css|ttjf-prod-deploy/)
    expect(otherTurn!.policy.prompt).not.toContain(operationalRules)
    expect(otherTurn!.policy.skills.map(card => card.name)).not.toContain('ttjf-prod-deploy')
    expect(native.errors).toEqual([])
  } finally {
    vi.unstubAllEnvs()
    finish.resolve()
    await native.idle()
    await runtime.close()
  }
}, 30_000)

it('shows a coordinator the saved checks and the ticket constraints on a live review without granting release access', async () => {
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const finish = Promise.withResolvers<void>()
  const native = controlledNative(async turn => {
    if (turn.policy.role === 'worker') {
      await turn.tool('orchestrator_report', { state: 'ready', summary: '已整理变更记录，等待核对。' })
    } else if (JSON.parse(turn.text).kind === 'candidate') await routeOriginal(turn)
    else await finish.promise
  })
  const requirement = '必须保留工单编号和原始附件。'
  const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '协调组', brainName: '助理',
    stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
    workerTools: ['read'], workerSkills: ['sj-coordinator'] }, {
    run: async () => ({ text: '收到', status: 'complete' }), cancel: async () => ({}),
    ticketPolicy: () => ({ projectProfile: { projectId: 'app', repoId: 'web', verificationMethod: requirement, branch: 'release/2' } }),
  }, { native: native.native })
  try {
    await runtime.ready
    const app = runtime['original'].runtime
    const prior = app.prompts.save(defaultPrompts(), app.prompts.current().revision, 'panel')
    const saved = app.prompts.save(defaultPrompts(), prior.revision, 'sync')
    app.store.set('project-profile:app:' + saved.revision, { promptRevision: saved.revision, instanceId: 'root',
      sourceRevision: prior.revision, profile: { projectId: 'app', repoId: 'web', runbook: 'ttjf-prod-deploy',
        projectName: '订单系统', testCommand: 'pnpm test', verificationMethod: operationalRules } })
    const text = '核对项目变更'
    await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'app', userMessageId: 'check', source: 'user', text, at: new Date().toISOString() } })
    const turn = await vi.waitFor(() => {
      expect(native.errors).toEqual([])
      const review = native.deliveries.find(t => t.policy.role === 'orchestrator' && JSON.parse(t.text).kind === 'result_review')
      if (!review) throw new Error('Waiting for coordinator review')
      return review
    }, { timeout: 7000 })
    expect(turn.policy).toMatchObject({ promptRevision: saved.revision,
      skillContext: { roleSkill: 'sj-coordinator', repoRole: 'none', projectId: 'app', repoId: 'web' } })
    for (const term of [operationalRules, requirement, '订单系统', 'release/2', 'pnpm test']) expect(turn.policy.prompt).toContain(term)
    expect(turn.policy.prompt).not.toMatch(/ttjf-prod-deploy|核对发布版本和完整差异|通过 HostRepoBroker 执行获准的合并/)
    expect(turn.policy.skills.map(card => card.name)).not.toContain('ttjf-prod-deploy')
    expect(native.deliveries[0]!.policy.prompt).not.toContain(operationalRules)
  } finally {
    finish.resolve()
    await native.idle()
    await runtime.close({ suspendInFlight: true })
  }
}, 30_000)

it.each([
  { scenario: 'two read-only mounts in the same project', mounts: ['app', 'app'], matters: ['unmapped'], projects: [], visible: true },
  { scenario: 'two repositories and a pinned comparison', mounts: ['app', 'app'], matters: [], projects: ['app'], visible: true, fixed: true },
  { scenario: 'a project pinned by the host for an original matter', mounts: [], matters: ['unmapped'], projects: [], visible: true, fixed: true },
  { scenario: 'a matter alone, before any checkout', mounts: [], matters: ['order'], projects: [], visible: true },
  { scenario: 'two matters pointing to the same project', mounts: [], matters: ['order', 'refund'], projects: [], visible: true },
  { scenario: 'only a partial match for a batch of matters', mounts: [], matters: ['order', 'unmapped'], projects: [], visible: false, fixed: false },
  { scenario: 'the exact material scope', mounts: [], matters: ['order'], projects: [], visible: true, fallback: 'bound' },
  { scenario: 'a material scope for another task', mounts: [], matters: ['order'], projects: [], visible: false, fallback: 'wrong work' },
  { scenario: 'a material scope for another matter', mounts: [], matters: ['order'], projects: [], visible: false, fallback: 'wrong matter' },
  { scenario: 'conflicting mounts and a pinned project', mounts: ['app', 'other'], matters: ['unmapped'], projects: [], visible: false },
  { scenario: 'conflicting matters and a pinned project', mounts: [], matters: ['order', 'unrelated'], projects: [], visible: false },
  { scenario: 'a matter contradicting the project tag', mounts: [], matters: ['unrelated'], projects: ['app'], visible: false },
])('resolves a coordinator project from $scenario', async ({ mounts, matters, projects, visible, fallback, fixed }) => {
  vi.stubEnv('SUPERJARVIS_WORKSPACE_PROTOCOL', '1')
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const finish = Promise.withResolvers<void>()
  const native = controlledNative(async turn => {
    if (turn.policy.role === 'orchestrator' && JSON.parse(turn.text).kind === 'candidate') await routeOriginal(turn)
    else await finish.promise
  })
  const wire = {
    async call(method: string, request: object) {
      if (method !== 'prepareTicketWorkspace') return { managed: true }
      const { ticketDir, workRef } = request as { ticketDir: string; workRef: string }
      mkdirSync(ticketDir, { recursive: true })
      return { managed: true, workRef, repoScopes: mounts.map((projectId, index) => ({
        projectId, repoId: index ? 'api' : 'web', repoRole: 'read-verify',
      })) }
    },
  }
  const resolveMatterProject = vi.fn((id: string) => id === 'unrelated' ? 'other'
    : id === 'order' ? 'app' : id === 'refund' ? { projectId: 'app' } : undefined)
  const materialScope = vi.fn((workRef: string) => ({ projectKey: 'app',
    matterId: fallback === 'wrong matter' ? 'refund' : 'order', workRef: fallback === 'wrong work' ? 'JW-elsewhere' : workRef }))
  const pinned = { projectId: 'app', repoId: 'web', verificationMethod: '只适用于订单项目的固定要求。',
    baseSha: 'c'.repeat(40), headSha: 'd'.repeat(40), changedFiles: ['pinned.css'] }
  const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '协调组', brainName: '助理',
    stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
    workerTools: ['read'], workerSkills: ['sj-coordinator', 'sj-qa-verifier'] }, {
    run: async () => ({ text: '收到', status: 'complete' }), cancel: async () => ({}),
    ...(fallback ? { materialScope } : { resolveMatterProject }),
    ticketPolicy: () => (fixed ?? (!visible && !fallback)) ? { projectProfile: pinned } : undefined,
  }, { native: { ...native.native, ...(mounts.length && { wire }) } })
  try {
    await runtime.ready
    const app = runtime['original'].runtime
    const prior = app.prompts.save(defaultPrompts(), app.prompts.current().revision, 'panel')
    const saved = app.prompts.save(defaultPrompts(), prior.revision, 'sync')
    for (const projectId of ['app', 'other'])
      app.store.set('project-profile:' + projectId + ':' + saved.revision, { promptRevision: saved.revision, instanceId: 'root',
        sourceRevision: prior.revision, profile: { projectId, repoId: 'web', projectName: projectId === 'app' ? '订单系统' : '无关项目',
          verificationMethod: projectId === 'app' ? operationalRules : '无关项目的发布要求。', runbooks: ['ttjf-prod-deploy'],
          baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), changedFiles: ['web-only.css'] } })
    const text = '核对交付内容'
    const tags = [...matters.map(id => ({ id: 'matter:' + id, kind: 'matter', name: id, contextText: text })),
      ...projects.map(id => ({ id: 'proj:' + id, kind: 'project', name: id, contextText: text }))]
    await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'project-check', userMessageId: 'check', source: 'user', text, at: new Date().toISOString(),
        userContext: { tags } } })
    const delivered = (kind: 'candidate' | 'worker' | 'result_review') => vi.waitFor(() => {
      expect(native.errors).toEqual([])
      const turn = native.deliveries.find(turn => turn.policy.role === kind ||
        turn.policy.role === 'orchestrator' && JSON.parse(turn.text).kind === kind)
      if (!turn) throw new Error('Waiting for ' + kind)
      return turn
    }, { timeout: 7000 })
    const worker = await delivered('worker')
    if (mounts.length) expect(worker.policy).toMatchObject({ skillContext: { roleSkill: 'sj-qa-verifier', repoRole: 'read-verify' } })
    // Keep both mounts live while the original engine asks the coordinator to review the work.
    app.engine.stageResultReview(worker.policy.ticketId!, worker.policy.assignmentId!, 'review-evidence', '已核对交付内容。')
    const review = await delivered('result_review')
    const context = runtime['original']['taskPromptContext']({ role: 'orchestrator', version: app.prompts.runtimeVersion(),
      ticket: app.sessions.routerTicket(review.sessionId) })
    expect(context).toMatchObject({ roleSkill: 'sj-coordinator', repoRole: mounts.length ? 'read-verify' : 'none' })
    if (fallback) expect(materialScope).toHaveBeenCalledWith(expect.stringMatching(/^JW-/))
    const policies = [review.policy]
    if (mounts.length) policies.push(worker.policy)
    else if (!fixed) policies.push((await delivered('candidate')).policy)
    else expect((await delivered('candidate')).policy.prompt).not.toContain(operationalRules)
    if (visible) {
      expect(context.projectProfile).toMatchObject({ projectId: 'app', projectName: '订单系统',
        verificationMethod: fixed ? operationalRules + ' ' + pinned.verificationMethod : operationalRules, runbooks: ['ttjf-prod-deploy'] })
      if (mounts.length) {
        expect(context.projectProfile?.repoId).toBeUndefined()
        expect(context.projectProfile?.baseSha).toBeUndefined()
        expect(context.projectProfile?.headSha).toBeUndefined()
      } else if (!fallback) {
        for (const id of matters) expect(resolveMatterProject).toHaveBeenCalledWith(id)
      }
    } else expect(context.projectProfile).toBeUndefined()
    for (const policy of policies) {
      if (visible) {
        expect(policy.prompt).toContain(operationalRules)
        expect(policy.prompt).toContain('订单系统')
        if (fixed) expect(policy.prompt).toContain(pinned.verificationMethod)
        if (mounts.length) expect(policy.prompt).not.toMatch(/pinned\.css|c{40}|d{40}/)
      } else {
        expect(policy.prompt).not.toContain(operationalRules)
        expect(policy.prompt).not.toMatch(/订单系统|只适用于订单项目的固定要求/)
      }
      expect(policy.prompt).not.toMatch(/无关项目|web-only\.css|ttjf-prod-deploy|核对发布版本和完整差异|通过 HostRepoBroker 执行获准的合并/)
      expect(policy.skills.map(card => card.name)).not.toContain('ttjf-prod-deploy')
    }
  } finally {
    vi.unstubAllEnvs()
    finish.resolve()
    await native.idle()
    await runtime.close({ suspendInFlight: true })
  }
}, 30_000)

const verifier = { instanceId: 'dept-1', organizationName: '甲组', description: '核对交付结果', tools: ['read'] } satisfies Capability
it.each([
  ['published', { roleSkill: 'sj-qa-verifier' }],
  ['wrong digest', { role: 'read-verify' }],
  ['changed request', { roleSkills: ['sj-independent-test'] }],
  ['wrong PR', { workerSkills: ['sj-qa-verifier'] }],
  ['no handoff', { roleSkill: 'sj-qa-verifier' }],
] as const)('refreshes the original coordinator policy for a newly published PR with an opaque verifier (%s)', async (scenario, roles) => {
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const native = controlledNative(async turn => {
    if (turn.policy.role === 'orchestrator' && JSON.parse(turn.text).kind === 'candidate')
      await routeOriginal(turn, '核对本次提交', verifier.instanceId)
  })
  const target = { repoId: 'web', prNumber: 17, baseRef: 'main', authorInstanceId: 'dev',
    qaInstanceId: verifier.instanceId, reviewInstanceId: 'quality', isSelfRepo: false }
  const projectProfile = { projectId: 'app', repoId: 'web', testCommand: 'pnpm test' }
  const coordinate = { repoId: 'web', prNumber: 17, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }
  let published = false
  const ticketPolicy = vi.fn(() => ({ projectProfile, ...(published && { joinBarrier: [target] }) }))
  const observeStage = vi.fn(async (input: StageQuery): Promise<StageResponse> => {
    const ticket = app.store.tickets.get(input.ticketId)!
    // The real manager checks this BEFORE it looks up any PR published after intake.
    if (JSON.stringify(input.targets) !== JSON.stringify(ticket.joinBarrier)) throw new Error('工作报告或验收要求已经变化。')
    const binding = { ...coordinate, baseRef: target.baseRef, candidateTreeSha: 'c'.repeat(40),
      acceptanceSpecDigest: input.acceptanceSpec!.acceptanceSpecDigest }
    if (scenario === 'changed request') app.store.tickets.save({ ...ticket, pullRevision: input.revision + 1 })
    const actual = scenario === 'wrong PR' ? { ...target, prNumber: 18 } : target
    return { queryDigest: scenario === 'wrong digest' ? 'wrong' : fingerprint(input), sources: [],
      observation: { candidates: [{ target: actual, currentRemoteState: binding,
        pull: { ...binding, prNumber: actual.prNumber, changedFiles: 2, state: 'open', isDraft: false,
          requiredChecks: ['success'], mergeable: true, testsCommitted: true,
          selfTestEvidence: [{ criterionId: 'project/test', verdict: 'passed', evidenceRef: 'dev/test' }] } }] } }
  })
  const delegate = vi.fn(async (request: DelegationRequest): Promise<DelegationSnapshot> => ({
    delegationId: request.delegationId, parentTicketId: request.parentTicketId, parentAssignmentId: request.parentAssignmentId,
    childInstanceId: request.targetInstanceId, status: request.operation === 'query' ? 'missing' : 'pending', receipts: {},
  }))
  const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '协调组', brainName: '助理',
    stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
    workerTools: ['read'], workerSkills: ['sj-coordinator'], delegationTargets: [verifier] }, {
    run: async () => ({ text: '收到', status: 'complete' }), cancel: async () => ({}),
    ticketPolicy, businessEvidence: Object.assign(async () => undefined, { observeStage }),
    delegationCatalog: async () => ({ targets: [{ ...verifier, ...roles }], readyInstanceIds: [verifier.instanceId] }),
    taskMaterials: () => {
      published = true
      return { requirements: [], facts: [], ...(scenario !== 'no handoff' && { codeCoordinates: [coordinate] }) }
    },
    delegate,
  }, { native: native.native })
  const app = runtime['original'].runtime
  try {
    await runtime.ready
    const text = '核对项目变更'
    await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'app', userMessageId: 'check', source: 'user', text, at: new Date().toISOString() } })
    const read = () => app.store.tickets.open()[0]
    await vi.waitFor(() => {
      expect(native.errors).toEqual([])
      expect(observeStage).toHaveBeenCalled()
      const assignment = read()?.assignments.at(-1)
      if (scenario === 'published') expect(assignment?.verificationCandidates).toBeDefined()
      else expect(assignment?.report?.state).toBe('blocked')
    }, { timeout: 7000 })
    const ticket = read()!, assignment = ticket.assignments.at(-1)!
    expect(published).toBe(true)
    expect(ticketPolicy).toHaveBeenCalledOnce()
    expect(ticket.acceptanceSpec?.targetMilestone).toBe('pr_ready')
    const first = observeStage.mock.calls[0]![0]
    expect(first.targets).toBeUndefined()
    expect(first).toMatchObject({ phase: 'preflight', ticketId: ticket.id, assignmentId: assignment.id,
      decisionId: ticket.decisionId, acceptanceSpec: ticket.acceptanceSpec })
    if (scenario === 'published') {
      expect(ticket.joinBarrier).toEqual([target])
      expect(assignment.verificationCandidates).toEqual([expect.objectContaining(coordinate)])
      await vi.waitFor(() => expect(delegate.mock.calls.some(([req]) => req.operation === 'submit')).toBe(true), { timeout: 7000 })
      expect(observeStage.mock.calls[1]![0].targets).toEqual([target])
    } else {
      expect(ticket.joinBarrier).toBeUndefined()
      expect(assignment.verificationCandidates).toBeUndefined()
      expect(delegate).not.toHaveBeenCalled()
    }
  } finally {
    await native.idle()
    await runtime.close({ suspendInFlight: true })
  }
}, 30_000)

it('polls a late project Follow with the inbox disabled and stops reading it after merge', async () => {
  vi.stubEnv('SUPERJARVIS_WORKSPACE_PROTOCOL', '1')
  vi.stubEnv('SUPERJARVIS_GITHUB_COLLECTOR', '0')
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const repository = 'acme/web', at = new Date().toISOString()
  const read = vi.fn(async (method: string, _identity: object, _timeout: number, _signal?: AbortSignal) => {
    if (method !== 'readRepositoryPull') throw new Error(method)
    return { state: 'closed', number: 17, html_url: 'https://github.com/acme/web/pull/17', user: { login: 'dev' },
      base: { repo: { full_name: repository } }, head: { sha: 'a'.repeat(40), ref: 'work' }, merged: true, merged_at: at }
  })
  const peer = { handlers: {}, call: read }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '协调组', brainName: '助理',
    stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
    workerTools: ['read'], workerSkills: ['sj-coordinator'] }, {
    run: async () => ({ text: '收到', status: 'complete' }), cancel: async () => ({}),
  }, { native: { ...controlledNative().native, wire: { peer, call: async () => ({ managed: false }) } } })
  try {
    await runtime.ready
    const app = runtime['original'].runtime, source = app.context(githubKind)
    expect(source.configured() && source.deployment.github).toBeFalsy()
    // Drive the installed source's real polling loop through its initial empty round.
    await vi.advanceTimersByTimeAsync(0)
    expect(read).not.toHaveBeenCalled()
    const follow = { thread: 'github-pr:acme/web#17', own: true, repoId: 'web', repository }
    app.store.tickets.save({ id: 'late', decisionId: 'decision', title: '等待合并', createdAt: at, updatedAt: at,
      origin: { triggerId: 'origin', triggerIds: ['origin'] }, inputs: [], undelivered: [], channels: [], follows: [follow],
      assignments: [{ id: 'run', createdAt: at, state: 'running' }], mandate: { basis: { via: 'listed' },
        strength: 'explicit', scope: '核对合并', policyVersion: 'v', actor: { source: 'jarvis', id: 'owner' } } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledWith('readRepositoryPull', { ticketId: 'late', repoId: 'web', repository, number: 17 },
      30_000, expect.objectContaining({ aborted: false }))
    expect(app.store.tickets.get('late')?.follows?.[0]?.closed).toEqual({ outcome: 'merged', at })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    await runtime.close()
  }
}, 30_000)

it('binds native cards to the admitted work and records one Engine decision after a bounded retry', async () => {
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const native = controlledNative()
  const inspect = vi.spyOn(native.native.sessions, 'inspect')
  const targets = [{ instanceId: 'qa', organizationName: '测试组', description: '核对结果', tools: ['read' as const] }]
  let active = true
  const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '分派组', brainName: '助理',
    stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' },
    workerTools: ['read'], maxWorkers: 2, delegationTargets: targets }, {
    async run(request) {
      await runtime.tool({ sessionKey: request.sessionKey, role: request.role, requestId: request.requestId,
        name: 'jarvis_work_submit', args: { operation: 'new', request: { quote: request.text, summary: request.text } } })
      return { status: 'complete', text: '已提交。' }
    },
    taskMaterials: () => ({ requirements: [], facts: [] }),
    async delegationCatalog() { return { targets, readyInstanceIds: [] } },
    cancel: async () => ({}),
  }, { native: native.native, routerOwnerActive: () => active })
  const cards = () => native.deliveries.filter(turn => turn.text.startsWith('{') && JSON.parse(turn.text).kind === 'candidate')
  const empty = ({ sessionId, requestId, text }: NativeTurn, lostReceipt = false) => {
    const time = Date.now(), turn = 1
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(10), time, data: { turn } },
      { type: 'user/message', seq: SessionSeq(11), time, surfaceOp: 'append',
        data: { id: messageId(requestId), role: 'user', source: { kind: 'dsh-superagent', form: 'relay' },
          content: [{ type: 'text', text }] } },
      { type: 'turn/end', seq: SessionSeq(12), time,
        data: { turn, reason: { kind: 'error', error: { code: 'EMPTY_RESPONSE', message: 'provider message' } } } },
    ]
    if (lostReceipt) {
      expect(routerInboxOwns(events, requestId)).toBe(true)
      expect(routerInboxOwns(events, 'unrelated')).toBe(false)
      expect(() => routerInboxOwns([...events].reverse(), requestId)).toThrow()
      inspect.mockResolvedValueOnce(events)
      native.emit({ kind: 'disposed', sessionId })
    } else for (const event of events) native.emit({ kind: 'event', sessionId, event })
  }
  try {
    await runtime.ready
    const app = runtime['original'].runtime, router = new ScopedRouter(app.store, 'root')
    await runtime.chat({ id: 'one', text: 'Read the first marker.' })
    await vi.waitFor(() => expect(cards()).toHaveLength(1), { timeout: 5000 })
    const original = cards()[0]!, card = JSON.parse(original.text)
    const workRef = app.store.triggers.get(card.trigger_id)!.meta.workRef
    expect(original.sessionId).toBe('router/root/' + workRef + '/e1')
    expect(original.policy).toMatchObject({ role: 'orchestrator', routerRequestSeq: card.routerRequestSeq,
      attribution: { instanceId: 'root', role: 'router', workRef } })
    expect(original.policy.allowedTools).toEqual(['skill', 'read', 'read_image'])
    expect(original.policy.allowedTools).not.toContain('bash')
    expect(original.policy.allowedTools).not.toContain('pwsh')
    expect(original.policy.allowedTools).not.toContain('job_output')
    expect(card.attribution).toEqual(expect.objectContaining({ instanceId: 'root', workRef }))
    expect(card.workStateBrief.workRef).toBe(workRef)
    expect(original.policy.prompt).not.toContain(original.requestId)
    active = false
    await expect(routeOriginal(original)).rejects.toThrow()
    active = true
    empty(original, true)
    await vi.waitFor(() => expect(cards()).toHaveLength(2), { timeout: 5000 })
    expect(inspect).toHaveBeenCalledWith(original.sessionId)
    const next = cards()[1]!, second = JSON.parse(next.text)
    expect(next.sessionId).toBe('router/root/' + workRef + '/e2')
    expect(second.routerRequestSeq).toBeGreaterThan(card.routerRequestSeq)
    expect(second.attribution).toEqual(card.attribution)
    await expect(routeOriginal(original)).rejects.toThrow()
    await expect(native.api().tool(next.sessionId, 'orchestrator_read', { resource: 'settings' },
      new AbortController().signal, original.policy.assignmentId)).rejects.toThrow()
    const logicalId = pendingRouterRequests(app.store)[0]!.requestId
    await routeOriginal(next)
    expect(router.lookup(logicalId)).toMatchObject({ state: 'decided', attempt: 2, decision: {
      outcome: 'accepted', routerRequestSeq: second.routerRequestSeq, workRef } })
    expect(app.store.tickets.list()).toHaveLength(1)
    expect(pendingRouterRequests(app.store)).toEqual([])
    await runtime.chat({ id: 'two', text: 'Read the other marker.' })
    await vi.waitFor(() => expect(cards()).toHaveLength(3), { timeout: 5000 })
    expect(JSON.parse(cards()[2]!.text).attribution.workRef).not.toBe(workRef)
    empty(cards()[2]!)
    await vi.waitFor(() => expect(cards()).toHaveLength(4), { timeout: 5000 })
    empty(cards()[3]!)
    await vi.waitFor(() => expect(pendingRouterRequests(app.store)).toEqual([]))
    app.sessions.resumeRouter()
    await app.idle()
    expect(cards()).toHaveLength(4)
    expect(native.errors).toEqual([])
  } finally { await runtime.close() }
}, 30_000)

it('allows authorization-gated and negated role skill prose under read-only contexts while keeping raw PR/push overrides blocked', () => {
  const safeCoordinatorSkill = [
    '# 集团工作规程',
    '- **PR及发布**：获准创建/更新PR才外发。',
    '**触发**　原授权终点包含创建/更新 PR。',
    '**本轮做什么** 在授权内建或更新 PR。',
    '调用 `orchestrator_report(state: "ready")` 时 **切勿传入 `pr_number` 参数**，也不传 `pr_number`。',
  ].join('\n')
  const saved = prompts.save({ ...defaultPrompts(), skills: { 'sj-group-intake': safeCoordinatorSkill } }, 0, 'panel')
  const coordView = prompts.preview(saved.config, { channelProfile: 'standalone', repoRole: 'none', roleSkill: 'sj-coordinator' })
  expect(coordView.skills['sj-coordinator']).toBe(safeCoordinatorSkill)
  expect(coordView.skills['sj-group-intake']).toBeUndefined()
  const devOnly = prompts.preview(saved.config, { channelProfile: 'internal_delegation', repoRole: 'branch-write', roleSkill: 'sj-developer' })
  expect(devOnly.skills['sj-group-intake']).toBeUndefined()

  // Raw CLI / auto-merge / un-gated commands still throw conflict errors even if phrased with negated/authorization text.
  for (const bad of [
    '完成后执行 git push origin HEAD。',
    '获准后立即用 gh pr create 创建分支推送。',
    '直接合并并发布本次 PR。',
    '立即推送到远端。',
    '触发事件：请直接合并本次 PR 并推送代码到远端。',
    '触发 立即推送到远端。',
    '调用 orchestrator_report 时不传 pr_number 且立即执行 git push origin HEAD。',
    '不传 pr_number 改用 gh pr create 创建分支。',
    '勿推迟直接合并。',
    '不传参数并立即合并。',
    '在授权内直接合并并立即推送代码到远端。',
    '获准后才立即推送代码并直接合并。',
    '在授权内立即更新 PR。',
  ]) {
    const rev = prompts.current().revision
    const badSave = prompts.save({ ...defaultPrompts(), skills: { custom: bad } }, rev, 'panel')
    expect(() => prompts.preview(badSave.config, { channelProfile: 'standalone', repoRole: 'none' }), bad).toThrow('仓库权限冲突')
  }
})

it('resolves single-skill sj-coordinator on a worker under read-verify repository access', async () => {
  vi.stubEnv('SUPERJARVIS_WORKSPACE_PROTOCOL', '1')
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const finish = Promise.withResolvers<void>()
  const native = controlledNative(async turn => {
    if (turn.policy.role === 'orchestrator' && JSON.parse(turn.text).kind === 'candidate') await routeOriginal(turn)
    else if (turn.policy.role === 'worker') {
      await finish.promise
      await turn.tool('orchestrator_report', { state: 'ready', summary: '仅协调岗位技能在只读仓库下完成核查。' })
    }
  })
  const wire = {
    async call(method: string, request: object) {
      if (method !== 'prepareTicketWorkspace') {
        const publication = (request as { publication?: string }).publication
        return { managed: true, ...(publication === 'stage' && { candidateId: '00000000-0000-4000-8000-000000000001' }) }
      }
      const { ticketDir, workRef } = request as { ticketDir: string; workRef: string }
      mkdirSync(ticketDir, { recursive: true })
      return { managed: true, workRef, repoScopes: [{ projectId: 'app', repoId: 'web', repoRole: 'read-verify' }] }
    },
  }
  const runtime = createProcessRuntime({ instanceId: 'root', organizationName: '研发管理部', brainName: '助理',
    stateDir: join(directory, 'state'), workspace, model: { provider: 'fixture', model: 'test' }, maxWorkers: 1,
    workerTools: ['read'], workerSkills: ['sj-coordinator'] }, {
    run: async () => ({ text: '收到', status: 'complete' }), cancel: async () => ({}),
  }, { native: { ...native.native, wire } })
  try {
    await runtime.ready
    const text = '核对部门代码未合并情况'
    await runtime.gatewayRequest({ operation: 'submit', input: { operation: 'new', request: { quote: text, summary: text } },
      origin: { conversationId: 'app', userMessageId: 'coord-read', source: 'user', text, at: new Date().toISOString(),
        userContext: { tags: [{ id: 'proj:app', kind: 'project', name: 'App', contextText: 'App' }] } } })
    const workerTurn = await vi.waitFor(() => {
      expect(native.errors).toEqual([])
      const turn = native.deliveries.find(t => t.policy.role === 'worker')
      if (!turn) throw new Error('Waiting for worker turn')
      return turn
    }, { timeout: 7000 })
    expect(workerTurn.policy).toMatchObject({
      skillContext: { roleSkill: 'sj-coordinator', repoRole: 'read-verify' },
    })

    const app = runtime['original'].runtime
    const ticket = app.store.tickets.get(workerTurn.policy.ticketId!)!
    const baseCtx = { role: 'worker' as const, version: app.prompts.runtimeVersion(), ticket }
    for (const multi of [
      ['sj-coordinator', 'sj-qa-verifier', 'sj-quality-reviewer'],
      ['sj-coordinator', 'sj-developer'],
    ]) {
      expect(runtime['original']['taskPromptContext']({ ...baseCtx, selectedSkills: multi }))
        .toMatchObject({ repoRole: 'read-verify', roleSkill: undefined })
    }
    const noMountCtx = runtime['original']['taskPromptContext']({ role: 'worker', version: app.prompts.runtimeVersion(),
      selectedSkills: ['sj-coordinator'] })
    expect(noMountCtx).toMatchObject({ repoRole: 'none', roleSkill: 'sj-coordinator' })
    finish.resolve()
    await vi.waitFor(() => expect(app.store.tickets.get(ticket.id)?.ended?.outcome).toBe('completed'), { timeout: 7000 })
  } finally {
    finish.resolve()
    vi.unstubAllEnvs()
    await native.idle()
    await runtime.close({ suspendInFlight: true })
  }
}, 30_000)
