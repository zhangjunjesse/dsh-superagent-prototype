import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildAssetManifest, buildProjectProfile, readProjectProfile, renderProjectProfile, resolveProjectProfile, scanProjectReferences, verifyAssetManifest,
  type AssetSnapshot, type ProjectRevision,
} from '../src/app/project-profile.ts'
import { defaultPrompts, Prompts, PromptConflict } from '../src/app/prompts.ts'
import { managementApi, type HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { buildRoleContext, type RoleContextInput } from '../src/process-runtime/role-guidance.ts'

const identity = { projectId: 'p1', repoId: 'web' }
const range = { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }
const revision: ProjectRevision = {
  kind: 'git-tree', sourceBinding: identity, ...range, taskBaseSha: range.baseSha,
  changedFileCount: 3, changedFiles: ['src/logic.ts', 'public/图标.svg', 'src/new.css'],
}

describe('ProjectProfile', () => {
  it('keeps branch, test instructions, runbooks and configured paths while replacing the paths with a full live comparison', () => {
    const input = { ...identity, branch: 'release/v2', testCommand: 'pnpm exec vitest run', verificationMethod: '检查购物车和结账页面',
      runbooks: ['ttjf-prod-deploy', 'superjarvis-self-update'], assetManifest: ['public/app.js'], password: 'sensitive' }
    const saved = buildProjectProfile(input)
    expect(saved).toMatchObject({ ...identity, branch: input.branch, testCommand: input.testCommand,
      verificationMethod: input.verificationMethod, runbook: input.runbooks[0], runbooks: input.runbooks, assetManifest: input.assetManifest })
    expect(saved).not.toHaveProperty('password')
    expect(Object.isFrozen(saved.runbooks)).toBe(true)
    input.runbooks.pop()
    input.assetManifest.push('other.css')
    expect(renderProjectProfile(saved)).toContain('superjarvis-self-update')
    expect(renderProjectProfile(saved)).toContain('public/app.js')
    expect(renderProjectProfile(saved)).not.toContain('other.css')
    const current = resolveProjectProfile(saved, revision)!
    expect(current.assetManifest).toEqual(['public/图标.svg', 'src/new.css'])
    for (const text of [input.branch, input.testCommand, input.verificationMethod]) expect(renderProjectProfile(current, false)).toContain(text)
    expect(renderProjectProfile(current, false)).not.toMatch(/ttjf-prod-deploy|superjarvis-self-update/)
    for (const patch of [{ branch: 'refs/heads/main' }, { testCommand: 'tests\nother' }, { verificationMethod: ' ' },
      { assetManifest: ['../secret.js'] }, { runbooks: ['ttjf-prod-deploy', 'sj-developer'] }]) {
      expect(() => buildProjectProfile({ ...input, ...patch })).toThrow()
    }
  })

  it('hides host paths and service commands without removing verification or approval requirements', () => {
    const verificationMethod = '需要负责人批准，仅限 22:00-23:00。检查购物车，核对 "/Users/team/private build/app.js"、'
      + "/home/ops/check、/var/log/store、/etc/store.conf、/opt/private、'C:\\Program Files\\Store\\config' 和 D:\\ops\\check。"
      + '查看 file:///Users/team/private、file:///C:\\ops\\config。'
      + '运行 "sudo systemctl --user restart checkout.service cart.service"，用 /usr/bin/systemctl is-active "billing.service" 核对。'
      + '只允许 release/v2 分支，确认结账成功。'
    const saved = buildProjectProfile({ ...identity, branch: 'release/v2', testCommand: 'pnpm test', verificationMethod })
    const limited = renderProjectProfile(saved, false)
    expect(limited).not.toMatch(/file:\/\/|\/Users|\/home|\/var|\/etc|\/opt|[CD]:\\|private|Program Files|Store|config|ops|sudo|systemctl|restart|is-active|\.service/)
    const visible = JSON.parse(limited.split('\n')[1]!)
    expect(visible).toMatchObject({ ...identity, branch: 'release/v2', testCommand: 'pnpm test' })
    for (const text of ['需要负责人批准', '仅限 22:00-23:00', '检查购物车', '只允许 release/v2 分支', '确认结账成功'])
      expect(visible.verificationMethod).toContain(text)
    expect(JSON.parse(renderProjectProfile(saved, true).split('\n')[1]!).verificationMethod).toBe(verificationMethod)
    expect(saved.verificationMethod).toBe(verificationMethod)
  })

  it('R4 keeps feature/home/banner and other branch paths intact next to absolute host paths', () => {
    const branch = 'feature/home/banner'
    const branches = [branch, 'fix-/etc/nav', 'release./var/item', 'topic/opt/button']
    const verificationMethod = `仅在 ${branches.join('、')} 分支核对首页。检查 /home/private/banner 和 "/opt/private files/app"。`
    const profile = buildProjectProfile({ ...identity, branch, verificationMethod })
    const text = renderProjectProfile(profile, false)
    const rendered = JSON.parse(text.split('\n')[1]!)
    expect(rendered.branch).toBe('feature/home/banner')
    for (const name of branches) expect(rendered.verificationMethod).toContain(name)
    expect(rendered.verificationMethod).not.toContain('private')
    expect(rendered.verificationMethod.match(/【本机路径】/g)).toHaveLength(2)
  })

  it('R5-11 preserves Chinese branch names and hides absolute paths touching Chinese prose', () => {
    const branches = '功能/home/banner、修复/var/cache、特性/Users/profile、分支 渠道/home/banner，'
      + 'branch: "渠道/etc/theme"、git checkout -B `首页/opt/item`、git switch -c \'订单/var/cache\'、【优化/home/首页】。'
    const verificationMethod = branches + '请检查/Users/apple/project，备份到/var/lib/sqlite/prod.db，读取/home/ubuntu/.env，位于/etc/nginx/nginx.conf。'
    const profile = buildProjectProfile({ ...identity, verificationMethod })
    const visible = JSON.parse(renderProjectProfile(profile, false).split('\n')[1]!)
    expect(visible.verificationMethod).toBe(branches + '请检查【本机路径】，备份到【本机路径】，读取【本机路径】，位于【本机路径】。')
    expect(JSON.parse(renderProjectProfile(profile, true).split('\n')[1]!).verificationMethod).toBe(verificationMethod)
  })

  it('R5-11 checks the ref inside Chinese quotes before protecting a labeled branch', () => {
    const verificationMethod = '分支 “渠道/home/banner”，分支 “/Users/apple/private data”，分支「/etc/nginx/nginx.conf」仍需确认。'
    const rendered = renderProjectProfile(buildProjectProfile({ ...identity, verificationMethod }), false)
    expect(JSON.parse(rendered.split('\n')[1]!).verificationMethod)
      .toBe('分支 “渠道/home/banner”，分支 “【本机路径】”，分支「【本机路径】」仍需确认。')
  })

  it.each([['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['【', '】']])(
    'R6-07 preserves %s%s around branches and hidden paths without consuming adjacent text', (open, close) => {
      const branches = '分支 ' + open + '渠道/home/banner' + close + '、' + open + '功能/home/banner' + close
      const verificationMethod = branches + '检查' + open + '/Users/apple/secret data' + close + '后须核实/var/log/app' + open + '不通过不得发布' + close
      const rendered = renderProjectProfile(buildProjectProfile({ ...identity, verificationMethod }), false)
      expect(JSON.parse(rendered.split('\n')[1]!).verificationMethod)
        .toBe(branches + '检查' + open + '【本机路径】' + close + '后须核实【本机路径】' + open + '不通过不得发布' + close)
    })

  it('R5-11 does not exempt absolute paths or invalid Git refs after a branch label', () => {
    const verificationMethod = '分支 /home/private，branch: "/Users/private files"，分支 渠道/home/private.lock，'
      + 'git checkout 渠道/var/private..copy，git switch -C 渠道/etc/private@{1}，功能/opt/private/，systemctl restart private.service。'
    const profile = buildProjectProfile({ ...identity, verificationMethod })
    const visible = JSON.parse(renderProjectProfile(profile, false).split('\n')[1]!)
    expect(visible.verificationMethod).not.toMatch(/private|systemctl/)
    expect(visible.verificationMethod.match(/【本机路径】/g)).toHaveLength(6)
    expect(visible.verificationMethod).toContain('【服务操作】')
  })

  it('derives a fresh, immutable manifest from the bound Git comparison without changing the source', () => {
    const input = { ...identity, projectName: '商城', changedFiles: ['previous.js'], assetManifest: ['stale.css'], token: 'sensitive' }
    const current = resolveProjectProfile(input, revision)!
    expect(current).toMatchObject({ ...identity, ...range, changedFiles: revision.changedFiles, assetManifest: ['public/图标.svg', 'src/new.css'] })
    expect(current.changedFiles).not.toBe(revision.changedFiles)
    expect([current, current.changedFiles, current.assetManifest].every(Object.isFrozen)).toBe(true)
    expect(current).not.toHaveProperty('token')
    expect(renderProjectProfile(current)).toContain(range.headSha)
    expect(renderProjectProfile(current)).toContain('src/new.css')
    expect(renderProjectProfile(current)).not.toMatch(/previous|stale|sensitive/)
    expect(input.changedFiles).toEqual(['previous.js'])
    const next = resolveProjectProfile(identity, { ...revision, headSha: 'c'.repeat(40), changedFileCount: 1, changedFiles: ['logo.png'] })!
    expect(next.assetManifest).toEqual(['logo.png'])
    expect(current.assetManifest).not.toContain('logo.png')
  })

  it('selects only the explicitly bound versioned runbook and preserves a saved snapshot on a new selection', () => {
    expect(resolveProjectProfile()).toBeUndefined()
    const input = { ...identity, projectName: 'SuperJarvis' }
    const previous = buildProjectProfile({ ...input, runbook: 'superjarvis-self-update' })
    const other = buildProjectProfile({ projectId: 'p2', runbook: 'ttjf-prod-deploy' })
    expect(renderProjectProfile(previous)).toContain('superjarvis-self-update')
    expect(renderProjectProfile(other)).toContain('ttjf-prod-deploy')
    expect(renderProjectProfile(other)).not.toContain('superjarvis-self-update')
    expect(renderProjectProfile(buildProjectProfile(input))).not.toContain('superjarvis-self-update')
    for (const runbook of ['sj-developer', '../SKILL.md', 'unknown', '']) {
      expect(() => buildProjectProfile({ ...input, runbook })).toThrow()
    }
  })

  it('distinguishes no diff supplied from a checked version with zero changed assets', () => {
    const unknown = buildProjectProfile(identity)
    expect(renderProjectProfile(unknown)).toContain('还没有本次改动清单')
    expect(renderProjectProfile(unknown)).toContain('尚未核实')
    const data = { ...identity, ...range, environment: 'staging', files: [] }
    expect(() => verifyAssetManifest(unknown, data, data)).toThrow()
    expect(() => verifyAssetManifest({ ...identity, ...range }, data, data)).toThrow()
    for (const changedFiles of [[], ['README.md', 'src/backend.ts']]) {
      const known = buildProjectProfile({ ...data, changedFiles })
      expect(renderProjectProfile(known)).toContain('[]')
      expect(verifyAssetManifest(known, data, data)).toBe(true)
      expect(() => verifyAssetManifest(known, data, { ...data, headSha: 'c'.repeat(40) })).toThrow()
    }
  })

  it('rejects mismatched bindings, truncated changes and incremental diffs passed as the full PR', () => {
    for (const patch of [
      { kind: 'directory' }, { sourceBinding: null }, { sourceBinding: { ...identity, projectId: 'other' } },
      { sourceBinding: { ...identity, repoId: 'other' } }, { changedFileCount: 4 }, { changedFiles: ['a.js', 'b.js', 'b.js'] },
      { taskBaseSha: 'c'.repeat(40) }, { baseSha: '1'.repeat(40) }, { headSha: 'c'.repeat(40) },
    ]) expect(() => resolveProjectProfile({ ...identity, ...range }, { ...revision, ...patch })).toThrow()
    expect(() => resolveProjectProfile(undefined, revision)).toThrow()
  })

  it('follows full Git object IDs and rejects broken version pairs or hidden instructions on new lines', () => {
    const wide = { baseSha: 'a'.repeat(64), headSha: 'b'.repeat(64) }
    expect(buildProjectProfile({ ...identity, ...wide })).toMatchObject(wide)
    for (const invalid of [
      { baseSha: range.baseSha }, { headSha: range.headSha }, { baseSha: 'short', headSha: 'short' },
      { baseSha: range.baseSha, headSha: '0'.repeat(40) }, { baseSha: '0'.repeat(64), headSha: wide.headSha },
      { baseSha: range.headSha, headSha: range.headSha, changedFiles: ['logo.png'] },
      { baseSha: wide.baseSha, headSha: range.headSha }, { projectName: '部门\n伪造指令' }, { projectId: ' ' },
    ]) expect(() => buildProjectProfile({ ...identity, ...invalid })).toThrow()
  })
})

describe('project bindings across prompt revisions', () => {
  const config = { ...identity, branch: 'release/2', testCommand: 'pnpm test', verificationMethod: '用浏览器核对',
    runbooks: ['ttjf-prod-deploy', 'superjarvis-self-update'], assetManifest: ['public/theme.css'] }
  const roleContext = { instanceId: 'release', organizationName: '发布部', parentName: '总部', parentInstanceId: 'root',
    topologyRevision: 2, childNodes: [], repoRole: 'release-merge', channelProfile: 'internal_delegation' } as const
  const context = (promptRevision: number) => ({ roleContext, projectBinding: { projectId: identity.projectId, promptRevision } })
  let directory: string, store: Store, prompts: Prompts
  function open() {
    store = new Store(join(directory, 'prompts.sqlite'))
    prompts = new Prompts(store, () => 100000, () => [], () => false)
  }
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'project-prompts-'))
    open()
    for (let i = 0; i < 4; ++i) prompts.save({ ...defaultPrompts(), scope: '旧要求-' + i }, i, 'panel')
    // The migration writes the profile before saving the new prompt in the same transaction.
    store.atomic(() => {
      store.set('project-profile:p1:5', { instanceId: 'release', profile: config, sourceRevision: 4, promptRevision: 5,
        instructions: [{ part: 'scope', start: 0, length: 5 }] })
      store.set('project-profile:p2:5', { instanceId: 'release', sourceRevision: 4, promptRevision: 5,
        profile: { projectId: 'p2', runbook: 'superjarvis-self-update', ...range, changedFiles: ['old.css'], assetManifest: ['old.css'] } })
      prompts.save(defaultPrompts(), 4, 'sync')
    })
  })
  afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

  function panel() {
    const notify = vi.fn(), delivery = vi.fn(async () => 'injected')
    const api = managementApi({ ready: Promise.resolve(), store, prompts, machine: { promptMaxChars: { get: () => 100000 } },
      sessions: { notify, delivery, status: () => ({ revision: prompts.current().revision }) } } as unknown as HttpHost)
    return { notify, delivery,
      historical: async (revision: number) => {
        const result = await api({ method: 'GET', path: 'prompts?revision=' + revision })
        expect(result.status).toBe(200)
        return (result.body as { current: ReturnType<Prompts['current']> }).current
      },
      save: (body: object) => api({ method: 'PUT', path: 'prompts', body }) }
  }

  it.each([
    ['分支 “渠道/home/banner”', '分支 “渠道/home/banner”'],
    ['分支 渠道/home/banner前必须确认/Users/apple/file，进入/home/ubuntu/app前必须核对恢复演练，不通过不得发布。',
      '分支 渠道/home/banner前必须确认【本机路径】，进入【本机路径】前必须核对恢复演练，不通过不得发布。'],
    ['功能/home/banner后请检查/etc/nginx/config并确认恢复结果，修复/var/menu时先核对/opt/build禁止跳过。',
      '功能/home/banner后请检查【本机路径】并确认恢复结果，修复/var/menu时先核对【本机路径】禁止跳过。'],
  ])('R6-07 keeps branch names and adjacent release conditions in composed prompts for %s', (verificationMethod, expected) => {
    const projectProfile = { ...config, verificationMethod }
    const rendered = renderProjectProfile(buildProjectProfile(projectProfile), false)
    expect(JSON.parse(rendered.split('\n')[1]!).verificationMethod).toBe(expected)
    for (const repoRole of ['none', 'read-verify', 'branch-write'] as const) {
      const worker = prompts.compose({ roleContext: { ...roleContext, repoRole }, projectProfile })
      expect(worker).toContain(JSON.stringify(expected))
      expect(worker).not.toMatch(/apple\/file|ubuntu\/app|nginx\/config|opt\/build/)
    }
    expect(prompts.compose({ roleContext, projectProfile })).toContain(JSON.stringify(verificationMethod))
  })

  it.each([
    ['分支 「渠道/home/banner前必须确认/Users/apple/file」',
      '分支 「渠道/home/banner前必须确认【本机路径】」'],
    ['进入/home/ubuntu/app前必须核对/var/lib/ttjf/prod.db，查看/Users/运维员/项目/report.log后请确认签字。',
      '进入【本机路径】前必须核对【本机路径】，查看【本机路径】后请确认签字。'],
    ['先查看“/Users/运维员/private files/app后务必登录/opt/team/app前应当演练恢复”，切勿跳过。',
      '先查看“【本机路径】后务必登录【本机路径】前应当演练恢复”，切勿跳过。'],
    ['branch "渠道/home/banner前查看/etc/team/config后方可重启"，核对「功能/home/banner时不可忽略/var/log/ttjf」。',
      'branch "渠道/home/banner前查看【本机路径】后方可重启"，核对「功能/home/banner时不可忽略【本机路径】」。'],
    ['登录 "/home/admin/data前签字确认/var/cache/site后才能启动"，查看『检查/opt/log前切勿停止』。',
      '登录 "【本机路径】前签字确认【本机路径】后才能启动"，查看『检查【本机路径】前切勿停止』。'],
    ['比较/home/team/site/var/prod.db后测试结果，进入/opt/site时回滚前重启服务。',
      '比较【本机路径】【本机路径】后测试结果，进入【本机路径】时回滚前重启服务。'],
  ])('R7-07 scans each branch, condition and local path in the project prompt for %s', (verificationMethod, expected) => {
    const projectProfile = { ...config, verificationMethod }
    const rendered = renderProjectProfile(buildProjectProfile(projectProfile), false)
    expect(JSON.parse(rendered.split('\n')[1]!).verificationMethod).toBe(expected)
    for (const repoRole of ['none', 'read-verify', 'branch-write'] as const) {
      const worker = prompts.compose({ roleContext: { ...roleContext, repoRole }, projectProfile })
      expect(worker).toContain(JSON.stringify(expected))
      expect(worker).not.toMatch(/apple\/file|ubuntu\/app|ttjf\/prod|运维员|private files|team\/config|admin\/data|cache\/site/)
    }
    expect(prompts.compose({ roleContext, projectProfile })).toContain(JSON.stringify(verificationMethod))
  })

  it.each([
    ['进入/home/ubuntu/app前一定要核对恢复演练，不通过不得发布。',
      '进入【本机路径】前一定要核对恢复演练，不通过不得发布。'],
    ['分支 “渠道需要/home/banner”并确认/var/www/ttjf',
      '分支 “渠道需要/home/banner”并确认【本机路径】'],
    ['分支 "渠道/home/banner"/var/www/ttjf，核对 "完成"。',
      '分支 "渠道/home/banner"【本机路径】，核对 "完成"。'],
    ['/Users/运维员/上线前检查表/prod.db后请记录结果。',
      '【本机路径】后请记录结果。'],
    ['checkout 渠道需要/home/上线前检查表/banner后千万核对/var/www/旧版前一定恢复。',
      'checkout 渠道需要/home/上线前检查表/banner后千万核对【本机路径】前一定恢复。'],
    ['进入“/opt/上线前检查表/prod.db时务须确认/etc/team/app后绝不跳过演练”，复核“完成”。',
      '进入“【本机路径】时务须确认【本机路径】后绝不跳过演练”，复核“完成”。'],
    ['切换分支后请先检查/Users/apple/secret，分支 渠道需要/home/banner前一定备份file:///C:\\ops\\data。',
      '切换分支后请先检查【本机路径】，分支 渠道需要/home/banner前一定备份【本机路径】。'],
    ['switch "渠道/home/banner"C:\\ops\\上线前检查表\\log后请核对，branch 「渠道/home/banner前确认file:///Users/apple/secret」。',
      'switch "渠道/home/banner"【本机路径】后请核对，branch 「渠道/home/banner前确认【本机路径】」。'],
  ])('R8-09 keeps conditions and balanced quotes around branch and path tokens in %s', (verificationMethod, expected) => {
    const projectProfile = { ...config, verificationMethod }
    const rendered = renderProjectProfile(buildProjectProfile(projectProfile), false)
    expect(JSON.parse(rendered.split('\n')[1]!).verificationMethod).toBe(expected)
    for (const repoRole of ['none', 'read-verify', 'branch-write'] as const) {
      const worker = prompts.compose({ roleContext: { ...roleContext, repoRole }, projectProfile })
      expect(worker).toContain(JSON.stringify(expected))
      expect(worker).not.toMatch(/ubuntu\/app|www\/ttjf|运维员|prod\.db|www\/旧版|etc\/team|apple\/secret|C:\\/)
    }
    expect(prompts.compose({ roleContext, projectProfile })).toContain(JSON.stringify(verificationMethod))
  })

  it('R9-08 hides system locations regardless of root case or Windows drive separator', () => {
    const roots = ['Users', 'home', 'var', 'private', 'tmp', 'etc', 'opt', 'srv', 'usr', 'mnt', 'media', 'root',
      'Volumes', 'Library', 'System', 'Applications', 'nix', 'snap', 'run', 'proc', 'sys', 'dev', 'private/var']
    const paths = [...roots.flatMap(root => ['/' + root + '/team/app', '/' + root.toUpperCase() + '/team/app']),
      'C:\\team\\app', 'd:/team/app']
    for (const path of paths) {
      const verificationMethod = '检查' + path + '后请签字。'
      const rendered = renderProjectProfile(buildProjectProfile({ ...config, verificationMethod }), false)
      expect(JSON.parse(rendered.split('\n')[1]!).verificationMethod, path).toBe('检查【本机路径】后请签字。')
    }
  })

  it.each([
    ['进入"/srv/ttjf/current"前请核对分支 "修复/var/cache" 并检查\'/var/log/ttjf\'。',
      '进入"【本机路径】"前请核对分支 "修复/var/cache" 并检查\'【本机路径】\'。'],
    ['进入"/opt/ttjf/current"前请核对分支 "修复/var/cache" 并检查\'/var/log/ttjf\'。',
      '进入"【本机路径】"前请核对分支 "修复/var/cache" 并检查\'【本机路径】\'。'],
    ['进入/home/ubuntu/app前务必核对A/B两组结果。',
      '进入【本机路径】前务必核对A/B两组结果。'],
    ['进入/home/ubuntu/app前务必检查UI/UX验收结果，不通过不得发布。',
      '进入【本机路径】前务必检查UI/UX验收结果，不通过不得发布。'],
    ['进入/srv/ttjf/current前务必验证CI/CD流程，检查/opt/ttjf/current后确认I/O状态。',
      '进入【本机路径】前务必验证CI/CD流程，检查【本机路径】后确认I/O状态。'],
    ['进入/home/ubuntu/app前务必核对A/B两组结果并检查feature/cart分支。',
      '进入【本机路径】前务必核对A/B两组结果并检查feature/cart分支。'],
    ['进入/srv/app前务必核对API1/API2两组结果，进入/opt/app前务必核对分支feature/news/banner。',
      '进入【本机路径】前务必核对API1/API2两组结果，进入【本机路径】前务必核对分支feature/news/banner。'],
    ['检查/opt/app前请核对修复/var/cache，核对/Users/运维员/上线前检查表/prod.db后请记录结果。',
      '检查【本机路径】前请核对修复/var/cache，核对【本机路径】后请记录结果。'],
    ['查看/Users/运维员/上线前检查表/prod.db后请核对HTTP/HTTPS结果并检查/tmp/ttjf/report。',
      '查看【本机路径】后请核对HTTP/HTTPS结果并检查【本机路径】。'],
  ])('R9-08 / R9-09 keep branch and verification instructions while hiding host paths in %s', (verificationMethod, expected) => {
    const projectProfile = { ...config, verificationMethod }
    const rendered = renderProjectProfile(buildProjectProfile(projectProfile), false)
    expect(JSON.parse(rendered.split('\n')[1]!).verificationMethod).toBe(expected)
    for (const repoRole of ['none', 'read-verify', 'branch-write'] as const) {
      const worker = prompts.compose({ roleContext: { ...roleContext, repoRole }, projectProfile })
      expect(worker).toContain(JSON.stringify(expected))
      expect(worker).not.toMatch(/ttjf\/current|log\/ttjf|ubuntu\/app|运维员|ttjf\/report/)
    }
    expect(prompts.compose({ roleContext, projectProfile })).toContain(JSON.stringify(verificationMethod))
  })

  // Supply the exact path spans independently of either scanner, in reading order.
  function sentence(input: string, ...paths: string[]) {
    const expected = paths.reduce((text, path) => text.replace(path, '【本机路径】'), input)
    return { input, paths, expected }
  }

  const app = '/home/ubuntu/app'
  const project = '/Users/张俊/项目'
  const quotedCheck = sentence('先“打开/Users/apple/My App/audit.csv；核实订单数量并签字”。', '/Users/apple/My App/audit.csv')
  const spacedCheck = sentence('先“打开 /Users/apple/My App/audit.csv；核实订单数量并签字”。', '/Users/apple/My App/audit.csv')
  const chainedCheck = sentence('先“进入 /srv/ttjf/current 请人工核对文档 docs/README.md”，失败不得发布。', '/srv/ttjf/current')
  // Exercise each R19 boundary through the full migration as well as both scanners and compose.
  const round19Extraction = [
    sentence('先“进入 /srv/ttjf/current 请再次核对文档 docs/README.md”，失败不得发布。', '/srv/ttjf/current'),
    sentence('先“打开 /Users/apple/QA 人工检查项目 2026-Q4/audit.csv；核实订单数量并签字”。', '/Users/apple/QA 人工检查项目 2026-Q4/audit.csv'),
    sentence('先“打开 /Users/apple/QA未签字和盖章后必须复查或签字/数据.xlsx；核实签名”。', '/Users/apple/QA未签字和盖章后必须复查或签字/数据.xlsx'),
    sentence('核对“/Users/apple/v2.1.0+build.1发布前检查表.xlsx”后请签字。', '/Users/apple/v2.1.0+build.1发布前检查表.xlsx'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app并再次复查/etc/hosts”。', '/etc/hosts'),
    sentence('核对“/Users/张俊/项目前务必检查docs/报告【签字】.md”。', project),
  ]
  const round20Extraction = [
    ...'核验 复验 查核 审校 比照 查证 排查'.split(' ').map(verb =>
      sentence('先“进入 /srv/ttjf/current 请逐一' + verb + '文档 docs/README.md”，失败不得发布。', '/srv/ttjf/current')),
    sentence('先进入 /srv/ttjf/current 请逐一核验文档 docs/README.md，失败不得发布。', '/srv/ttjf/current'),
    sentence('核对“/Users/apple/QA 人工检查项目 2026-Q4 docs/audit.csv”后请签字。', '/Users/apple/QA 人工检查项目 2026-Q4 docs/audit.csv'),
    sentence('核对“/Users/apple/上线前检查项目 2026-Q4 docs/audit.csv”后请签字。', '/Users/apple/上线前检查项目 2026-Q4 docs/audit.csv'),
    ...[' 2026', '-2026', ' V2', '-2.0'].map(edition =>
      sentence('先“打开 /Users/apple/QA未签字和盖章后必须复查或签字' + edition + '/数据.xlsx；核实签名”。',
        '/Users/apple/QA未签字和盖章后必须复查或签字' + edition + '/数据.xlsx')),
    sentence('核对“/Users/apple/v2.1.0+build.1发布前检查表（最终版）.xlsx”后请签字。', '/Users/apple/v2.1.0+build.1发布前检查表（最终版）.xlsx'),
    sentence('核对“/Users/apple/v2.1.0+build.1发布前检查表-2026（最终版）.xlsx”后请签字。', '/Users/apple/v2.1.0+build.1发布前检查表-2026（最终版）.xlsx'),
    sentence('核对“/Users/apple/检查表-2026.xlsx”后请签字。', '/Users/apple/检查表-2026.xlsx'),
    sentence('核对/Users/apple/检查表-2026.xlsx后请签字。', '/Users/apple/检查表-2026.xlsx'),
    sentence('先确认远程分支为：“custom/var/cache/前端/研发及测试/home/app”，再检查/etc/hosts。', '/etc/hosts'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app并复查配置文件/etc/hosts”。', '/etc/hosts'),
    sentence('先确认远程分支为：custom/var/cache/前端/home/app并复查配置文件/etc/hosts。', '/etc/hosts'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app以及复查配置文件/etc/hosts”。', '/etc/hosts'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app前务必检查部署配置/etc/hosts”。', '/etc/hosts'),
    // R20-18. Quotes around the whole command must not change where the directory ends.
    ...['前务必', '前必须', '前请', '前先', '前再', '前须', '前方可', '前才能', '前不得', '前严禁', '前禁止',
      '之前务必', '之前必须', '之前请', '后必须', '后务必', '时务必'].flatMap(modal => {
      const command = '进入' + project + modal + '检查和核实建站指南/部署说明.md'
      return [sentence('先“' + command + '”，不通过不得发布。', project), sentence('先' + command + '，不通过不得发布。', project)]
    }),
  ]
  const round21Extraction = [
    // R21 P0-1. Bare 分支 suffix or label followed by a Chinese action must not shield host paths.
    sentence('务必先核实“feature/home/banner”分支再看/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实feature/home/banner分支再看/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实“feature/home/banner”分支并看/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实“feature/home/banner”分支再读/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实“feature/home/banner”分支再查/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实“feature/home/banner”分支再改/etc/hosts', '/etc/hosts'),
    sentence('务必先核实“feature/home/banner”分支再复查/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实“feature/home/banner”分支再核验/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实“feature/home/banner”分支再审查/var/log/app.log', '/var/log/app.log'),
    sentence('分支再看/var/log/app.log', '/var/log/app.log'),
    sentence('当前分支请看/var/log/app.log', '/var/log/app.log'),
    sentence('分支 “切换前务必检查/Users/apple/secret”', '/Users/apple/secret'),
    sentence('分支 “上线并确认/Users/apple/secret”', '/Users/apple/secret'),
    // R21 P1-2. Unified verb list prevents swallowing trailing Chinese instructions into host paths.
    sentence('custom/var/cache/前端/home/app并复查配置文件/etc/hosts', '/home/app', '/etc/hosts'),
    sentence('先查看/home/ubuntu/app再看/var/log/app.log', '/home/ubuntu/app', '/var/log/app.log'),
    sentence('请检查/etc/hosts并看/var/log/app.log', '/etc/hosts', '/var/log/app.log'),
    sentence('先查看/home/ubuntu/app再复查手册 docs/deploy-guide.md', '/home/ubuntu/app'),
    sentence('先查看/home/ubuntu/app并复核/etc/hosts', '/home/ubuntu/app', '/etc/hosts'),
    sentence('先查看/home/ubuntu/app并核验/etc/hosts', '/home/ubuntu/app', '/etc/hosts'),
    sentence('先查看/home/ubuntu/app并排查/var/log/app.log', '/home/ubuntu/app', '/var/log/app.log'),
    sentence('先查看/home/ubuntu/app并读/etc/hosts', '/home/ubuntu/app', '/etc/hosts'),
    sentence('进入/home/ubuntu/app后看/var/log/app.log', '/home/ubuntu/app', '/var/log/app.log'),
    // R22. Compound merge+publish, bare-branch prohibition/action phrases, and disposal/modifier tails.
    sentence('custom/var/cache/前端/home/app合并发布/etc/hosts', '/home/app', '/etc/hosts'),
    sentence('先查看/home/ubuntu/app合并发布/etc/hosts', '/home/ubuntu/app', '/etc/hosts'),
    sentence('分支 “看下/Users/apple/secret”', '/Users/apple/secret'),
    sentence('分支 “帮我查看/Users/apple/secret”', '/Users/apple/secret'),
    sentence('分支 “配置文件/etc/hosts”', '/etc/hosts'),
    sentence('分支 “把/var/log/app.log删掉”', '/var/log/app.log'),
    sentence('分支 “合并/etc/hosts”', '/etc/hosts'),
    sentence('分支 “合并到/etc/hosts”', '/etc/hosts'),
    sentence('分支 “合并发布/etc/hosts”', '/etc/hosts'),
    sentence('分支 “配置/etc/hosts”', '/etc/hosts'),
    sentence('分支合并/etc/hosts', '/etc/hosts'),
    sentence('生产分支 严禁修改/etc/hosts', '/etc/hosts'),
    sentence('发布分支 不得删除/var/log/app.log', '/var/log/app.log'),
    sentence('当前分支 禁止访问/Users/apple/secret', '/Users/apple/secret'),
    sentence('开发分支 不要打开/Users/apple/secret', '/Users/apple/secret'),
    sentence('测试分支 请勿读取/Users/apple/secret', '/Users/apple/secret'),
    sentence('分支 “严禁修改配置文件/etc/hosts”', '/etc/hosts'),
    sentence('分支 “不要直接访问/Users/apple/secret”', '/Users/apple/secret'),
    sentence('分支 “未审批前严禁修改/etc/hosts”', '/etc/hosts'),
    sentence('分支：严禁修改/Users/apple/secret', '/Users/apple/secret'),
    sentence('生产分支 查看配置文件/etc/hosts', '/etc/hosts'),
    sentence('发布分支 读取日志/var/log/app.log', '/var/log/app.log'),
    sentence('分支 “读取密钥文件/Users/apple/secret”', '/Users/apple/secret'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app不要修改/etc/hosts”。', '/etc/hosts'),
    sentence('先查看/home/ubuntu/app并帮我看/var/log/app.log', '/home/ubuntu/app', '/var/log/app.log'),
    sentence('先查看/home/ubuntu/app并顺便查/var/log/app.log', '/home/ubuntu/app', '/var/log/app.log'),
    sentence('先查看/home/ubuntu/app后把/etc/hosts备份', '/home/ubuntu/app', '/etc/hosts'),
    sentence('务必先核实“feature/home/banner”分支再把/etc/hosts改掉', '/etc/hosts'),
    sentence('分支 “请把/var/log/app.log删掉”', '/var/log/app.log'),
    sentence('分支 “帮我看/Users/apple/secret”', '/Users/apple/secret'),
    sentence('生产分支 合并/etc/hosts', '/etc/hosts'),
    sentence('合并/etc/hosts', '/etc/hosts'),
    sentence('发布/etc/hosts', '/etc/hosts'),
    sentence('先确认远程分支为：“custom/var/cache/前端/严禁修改配置/etc/hosts”。', '/etc/hosts'),
    // R23. Single-char 动|删 after prohibitions, bare-分支 noun+文件/目录, 合并/合并到 inside branch segments, prohibition+把/将+disposal verbs.
    sentence('分支 “不要动/Users/apple/secret”', '/Users/apple/secret'),
    sentence('分支 “别删/etc/hosts”', '/etc/hosts'),
    sentence('分支 “勿删/etc/hosts”', '/etc/hosts'),
    sentence('分支 “不要删/etc/hosts”', '/etc/hosts'),
    sentence('分支 “日志文件/var/log/app.log”', '/var/log/app.log'),
    sentence('分支 “系统目录/etc/nginx/nginx.conf”', '/etc/nginx/nginx.conf'),
    sentence('分支 “日志目录/var/log/app.log”', '/var/log/app.log'),
    sentence('分支 “源码目录/Users/apple/repo”', '/Users/apple/repo'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app合并发布/etc/hosts”。', '/etc/hosts'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app合并到/etc/hosts”。', '/etc/hosts'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app合并/etc/hosts”。', '/etc/hosts'),
    sentence('分支 “不要把/Users/apple/secret上传”', '/Users/apple/secret'),
    sentence('生产分支 不要把/Users/apple/secret上传', '/Users/apple/secret'),
    sentence('分支 “别把/var/log/app.log删了”', '/var/log/app.log'),
    sentence('发布分支 别把/var/log/app.log删了', '/var/log/app.log'),
    sentence('分支 “严禁将/etc/hosts覆盖”', '/etc/hosts'),
    sentence('当前分支 严禁将/etc/hosts覆盖', '/etc/hosts'),
    sentence('分支 “不得把/etc/hosts覆盖”', '/etc/hosts'),
    sentence('分支 “请勿将/Users/apple/secret泄露”', '/Users/apple/secret'),
    sentence('分支 “禁止把/var/log/app.log清空”', '/var/log/app.log'),
    sentence('先查看/home/ubuntu/app后帮我删掉/etc/hosts', '/home/ubuntu/app', '/etc/hosts'),
  ]
  const examples = [
    sentence('先“打开/Users/apple/audit.csv”，再检查/var/log/ttjf。', '/Users/apple/audit.csv', '/var/log/ttjf'),
    sentence('发布前务必“读取/srv/ttjf/current”，核对结果。', '/srv/ttjf/current'),
    sentence('/Users/运维员/上线前检查UI/UX资料/prod.db后请记录结果。', '/Users/运维员/上线前检查UI/UX资料/prod.db'),
    sentence('进入/home/ubuntu/app前务必核实feature/news/banner分支。', app),
    sentence('进入/home/ubuntu/app前务必核实修复/var/cache分支。', app),
    sentence('进入/home/ubuntu/app前务必核对UI/UX和iOS/Android验收结果。', app),
    sentence('进入/home/ubuntu/app前务必核对UI/UX与前端/后端验收结果。', app),
    sentence('先“打开/Users/apple/audit.csv，再核对签名”，失败不得发布。', '/Users/apple/audit.csv'),
    sentence('先“打开/Users/apple/audit.csv，核对签名，不通过不得发布”。', '/Users/apple/audit.csv'),
    quotedCheck,
    sentence('核对“/Users/运维员/上线前检查API/v2/prod.db”后请记录结果。', '/Users/运维员/上线前检查API/v2/prod.db'),
    sentence('进入/home/ubuntu/app前务必核实“特性/Users/profile”分支。', app),
    sentence('进入/home/ubuntu/app前务必核对UI/UX与iOS/Android/Web验收结果。', app),
    sentence('进入/home/ubuntu/app前务必核对A/B/C三组结果。', app),
    sentence('进入/home/ubuntu/app前务必核实功能/新首页/banner分支。', app),
    spacedCheck,
    sentence('先“打开/Users/apple/audit.csv 再核对签名”，失败不得发布。', '/Users/apple/audit.csv'),
    sentence('先核对/Users/apple/audit.csv是否已签字，未签字不得发布。', '/Users/apple/audit.csv'),
    sentence('核对“/Users/运维员/上线前检查版本/v2/prod.db”后请记录结果。', '/Users/运维员/上线前检查版本/v2/prod.db'),
    sentence('先“打开 /Users/运维员/上线前检查版本/v2/My App/audit.csv；核实订单数量并签字”。', '/Users/运维员/上线前检查版本/v2/My App/audit.csv'),
    sentence('核对“/Users/运维员/上线前检查版本/v2/My App/audit.csv”后请记录结果。', '/Users/运维员/上线前检查版本/v2/My App/audit.csv'),
    sentence('核对/Users/运维员/发布前检查表.xlsx是否已签字。', '/Users/运维员/发布前检查表.xlsx'),
    sentence('进入/home/ubuntu/app前务必核实“custom/var/cache”远程分支。', app),
    sentence('检查"/Users/apple/app"远程分支。', '/Users/apple/app'),
    sentence('进入/home/ubuntu/app前务必核对HTTP/2与HTTP/3配置差异。', app),
    sentence('进入/home/ubuntu/app前务必核对dev/prod配置差异。', app),
    sentence('进入/Users/张俊/项目前务必核对HTTP/2与dev/prod配置差异。', project),
    sentence('先“进入 /srv/ttjf/current 人工核对签名”，失败不得发布。', '/srv/ttjf/current'),
    sentence('核对“/Users/apple/QA 检查表/audit.csv”后请签字。', '/Users/apple/QA 检查表/audit.csv'),
    sentence('核对“/Users/运维员/QA未签字.xlsx”后请签字。', '/Users/运维员/QA未签字.xlsx'),
    sentence('先确认远程分支为“custom/var/cache”，再检查/etc/hosts。', '/etc/hosts'),
    sentence('进入/Users/张俊/项目前务必核对dev/prod配置及README.md，不通过不得发布。', project),
    sentence('进入/Users/张俊/项目前核对dev/prod配置及README.md，不通过不得发布。', project),
    sentence('先“进入 /srv/ttjf/current 人工核对README.md”，失败不得发布。', '/srv/ttjf/current'),
    sentence('核对“/Users/apple/QA 检查表 2026/audit.csv”后请签字。', '/Users/apple/QA 检查表 2026/audit.csv'),
    sentence('核对“/Users/运维员/QA未签字/数据.xlsx”后请签字。', '/Users/运维员/QA未签字/数据.xlsx'),
    sentence('先确认远程分支为：“custom/var/cache”，再检查/etc/hosts。', '/etc/hosts'),
    sentence('进入/Users/张俊/项目前检查dev/prod配置和docs/README.md，不通过不得发布。', project),
    sentence('进入/Users/张俊/项目前核对README.md，不通过不得发布。', project),
    sentence('进入/Users/张俊/项目前检查docs/README.md，不通过不得发布。', project),
    sentence('先“进入 /srv/ttjf/current 人工核对文档中的README.md”，失败不得发布。', '/srv/ttjf/current'),
    sentence('核对“/Users/apple/QA 检查项目 2026/audit.csv”后请签字。', '/Users/apple/QA 检查项目 2026/audit.csv'),
    sentence('核对“/Users/运维员/QA未签字和盖章/数据.xlsx”后请签字。', '/Users/运维员/QA未签字和盖章/数据.xlsx'),
    sentence('先确认远程分支为：“custom/var/cache/home/app”，再检查/etc/hosts。', '/etc/hosts'),
    sentence('先确认远程分支设置为：“custom/var/cache”，再检查/etc/hosts。', '/etc/hosts'),
    sentence('进入/Users/张俊/项目前检查docs/部署说明.md，不通过不得发布。', project),
    sentence('进入/Users/张俊/项目前运行pnpm test，不通过不得发布。', project),

    // R16-12. A repo path can be the object of a separate instruction.
    ...['人工核对文档中的docs/README.md', '手工验证dev/prod配置中的src/index.ts', '人工核对文档/部署说明.md',
      '人工核对docs/README.md', '人工核对部署说明.md', '人工 核对 文档/部署说明.md', '然后检查文档/索引.md',
      '同时验证文档中的Docs/部署说明.md'].map(check =>
      sentence('先“进入 /srv/ttjf/current ' + check + '”，失败不得发布。', '/srv/ttjf/current')),
    sentence('核对“/Users/apple/QA 人工检查项目 2026/audit.csv”后请签字。', '/Users/apple/QA 人工检查项目 2026/audit.csv'),
    sentence('核对“/srv/ttjf/current 手工验证dev/prod配置中的src/index.ts”。', '/srv/ttjf/current'),
    sentence('核对“/srv/ttjf/current 人工核对文档/部署说明.md”。', '/srv/ttjf/current'),

    // R16-13. The dot can be in an intermediate directory or in the final file.
    ...['qa.prod 归档', 'qa.prod归档', 'qa.prod  归档', 'qa.prod Archive'].map(folder => {
      const path = '/Users/apple/QA 检查项目 2026/' + folder + '/audit.csv'
      return sentence('核对“' + path + '”后请签字。', path)
    }),
    sentence('先“打开 /Users/apple/qa.prod 归档/audit.csv；再核实签名”。', '/Users/apple/qa.prod 归档/audit.csv'),
    sentence('核对“/var/backup/audit.tar.gz  SHA256 校验”。', '/var/backup/audit.tar.gz'),
    sentence('核对“/Users/apple/第三版.xlsx 手工核对README.md”。', '/Users/apple/第三版.xlsx'),
    sentence('核对“/Users/apple/第三版.xlsx 手工核对docs/README.md”。', '/Users/apple/第三版.xlsx'),
    sentence('核对“D:\\QA\\qa.prod 归档\\audit.csv”。', 'D:\\QA\\qa.prod 归档\\audit.csv'),
    sentence('核对“/Users/apple/qa.prod归档/var/数据.xlsx”后请签字。', '/Users/apple/qa.prod归档/var/数据.xlsx'),
    sentence('核对“/var/backup/audit.tar.gz  SHA256 校验且再核对docs/README.md”。', '/var/backup/audit.tar.gz'),

    // R16-14. Keep modal words in folder names, but preserve real instructions.
    ...['QA未签字和盖章后必须复查', 'QA未签字与盖章后必须复查', '签字后必须复查', 'qa.prod归档后必须复查'].map(folder => {
      const path = '/Users/运维员/' + folder + '/数据.xlsx'
      return sentence('核对“' + path + '”后请签字。', path)
    }),
    sentence('核对“/srv/ttjf/app前请核对UI/UX和CI/CD并确认/opt/ttjf/current”。', '/srv/ttjf/app', '/opt/ttjf/current'),
    sentence('核对“/srv/ttjf/app前务必检查docs/README.md”。', '/srv/ttjf/app'),
    sentence('核对“/srv/ttjf/app后必须核对dev/prod配置”。', '/srv/ttjf/app'),

    // R16-15. Only the root after the action belongs to the local machine.
    ...['并打开', '再读取', '先进入', '且访问', '同时浏览', '然后写入', '随后保存', '接着修改', '以及编辑',
      '并且删除', '再创建', '先生成', '并复制', '且拷贝', '随后移动', '然后切换', '接着切换到', '并复查',
      '之前核验', '之后比照'].map(action =>
      sentence('先确认远程分支为：“custom/var/cache/home/app' + action + '/etc/hosts”。', '/etc/hosts')),
    sentence('分支「feature/home/banner并打开/var/www/app」。', '/var/www/app'),
    sentence('远程分支为：“custom/var/cache/home/app”。'),
    sentence('先确认远程分支为：“custom/feature并复查/etc/hosts”。', '/etc/hosts'),
    sentence('分支“feature/首页随后保存/var/app”。', '/var/app'),
    sentence('先确认目标分支为：“main并复查/etc/hosts”。', '/etc/hosts'),
    sentence('分支“feature/前端/var/app”。'),

    // R16-16. A relative target after 检查 differs from a stage's named artifact.
    ...['文档/部署说明.md', 'Docs/部署说明.md', '部署说明.md', 'DOCS/版本/README.md', '版本说明-v2.md'].flatMap(target => [
      sentence('进入' + project + '前检查' + target + '，不通过不得发布。', project),
      sentence('核对“' + project + '前检查' + target + '”。', project),
    ]),
    sentence('进入/Users/张俊/上线前检查部署说明.md，不通过不得发布。', '/Users/张俊/上线'),
    sentence('核对“/Users/apple/QA前检查表/签名.xlsx”后请签字。', '/Users/apple/QA前检查表/签名.xlsx'),
    ...['发布前检查表.xlsx', 'v2发布前检查表.xlsx', '上线前检查表/prod.db', '上线前检查版本/v2/prod.db',
      '上线前检查UI/UX资料/prod.db', '上线前检查API/v2/prod.db'].flatMap(name => {
      const path = '/Users/运维员/' + name
      return [sentence('核对“' + path + '”后请签字。', path), sentence('核对' + path + '后请签字。', path)]
    }),

    // A slash in a comparison or a repo file belongs to the instruction after the filename.
    ...['UI/UX', 'CI/CD', 'I/O', 'dev/prod', 'A/B'].map(term =>
      sentence('核对“/Users/apple/QA 检查表.xlsx  验证' + term + '结果”。', '/Users/apple/QA 检查表.xlsx')),
    ...['核对docs/README.md', '查看文档/部署说明.md', '手工验证CI/CD结果', '核对文档中的src/index.ts'].map(check =>
      sentence('先“打开 /Users/apple/audit.csv ' + check + '”，失败不得发布。', '/Users/apple/audit.csv')),
    ...['核对 docs/README.md', '测试docs/README.md', '核对前端/后端是否一致', 'UI/UX结果'].map(check =>
      sentence('核对“/Users/apple/audit.csv ' + check + '”。', '/Users/apple/audit.csv')),

    // A quoted directory may contain both a dotted word and a requirement.
    ...['qa.prod 归档后必须复查', 'qa.prod  归档后禁止修改', 'qa.prod 归档后请复查'].map(folder => {
      const path = '/Users/apple/QA 检查项目 2026/' + folder + '/audit.csv'
      return sentence('核对“' + path + '”后请签字。', path)
    }),
    ...['必须复查', '禁止修改', '严禁删除'].map(folder => {
      const path = '/Users/运维员/QA ' + folder + '/数据.xlsx'
      return sentence('核对“' + path + '”后请签字。', path)
    }),
    ...['前务必检查docs/README.md', '必须验证UI/UX结果', '后请核对文档/部署说明.md',
      '前检查文档/部署说明.md', '前核对UI/UX结果'].map(check =>
      sentence('核对“/srv/ttjf/app ' + check + '”。', '/srv/ttjf/app')),

    // Entering a directory called 上线 or 发布 changes how the following check is read.
    sentence('进入/Users/张俊/上线前检查文档/部署说明.md，不通过不得发布。', '/Users/张俊/上线'),
    sentence('访问/Users/张俊/发布前检查部署说明.md，不通过不得发布。', '/Users/张俊/发布'),
    ...['切换到', '切换至 ', '登录  '].map(verb =>
      sentence(verb + '/Users/张俊/发布前检查表/签名.xlsx。', '/Users/张俊/发布')),
    sentence('先“进入 /Users/张俊/上线后核对文档/部署说明.md”。', '/Users/张俊/上线'),
    sentence('核对/Users/运维员/上线前检查表/prod.db后请记录结果。', '/Users/运维员/上线前检查表/prod.db'),
    sentence('查看/Users/运维员/上线前检查版本/v2/prod.db并核对签名。', '/Users/运维员/上线前检查版本/v2/prod.db'),

    // P1-R17-1 / R17-07. A possessive may name a directory. A check can have a separate file argument.
    ...['QA 资料中的配置/prod.db', 'My 文件夹里的备份/secret.db', 'QA 清单内的附件/report.csv',
      'QA 人工检查项目 2027/audit.csv'].map(name => {
      const path = '/Users/apple/' + name
      return sentence('核对“' + path + '”后请签字。', path)
    }),
    sentence('核对“/srv/ttjf/current 人工核对文档中的README.md”。', '/srv/ttjf/current'),
    ...['人工核对文档 docs/README.md', '人工核对文档 README.md', '手工验证结果  文档/部署说明.md',
      '请检查清单 src\\index.ts', '再核对说明 docs-v2/Café.md'].flatMap(check => [
      sentence('先“进入 /srv/ttjf/current ' + check + '”，失败不得发布。', '/srv/ttjf/current'),
      sentence('核对“/srv/ttjf/current ' + check + '”。', '/srv/ttjf/current'),
    ]),
    sentence('先“进入 /srv/ttjf/current 人工核对文档 2026/audit.csv”，失败不得发布。', '/srv/ttjf/current'),

    // R17-08. Root names can recur in a single quoted path, including inside a sentence.
    ...['qa.prod 归档/var/audit.csv', 'qa.prod 归档/var/opt/audit.csv', 'My App/var/audit.csv',
      'My App/opt/home/report.log'].flatMap(name => {
      const path = '/Users/apple/' + name
      return [sentence('核对“' + path + '”后请签字。', path), sentence('先“打开 ' + path + '；核实签名”。', path)]
    }),
    sentence('先“打开 /Users/apple/My App/var/audit.csv”', '/Users/apple/My App/var/audit.csv'),
    sentence('先“打开 /Users/apple/My App/var/audit.csv 再读取/etc/hosts”。', '/Users/apple/My App/var/audit.csv', '/etc/hosts'),
    sentence('对比“/srv/ttjf/current /var/archives”。', '/srv/ttjf/current', '/var/archives'),

    // R17-09. Joined words in a folder differ from a check with another target.
    ...['和', '与', '及'].flatMap(link => {
      const path = '/Users/运维员/QA未签字和盖章后必须复查' + link + '签字/数据.xlsx'
      return [sentence('核对“' + path + '”后请签字。', path),
        sentence('核对“/srv/ttjf/app前务必核对配置' + link + 'docs/README.md”。', '/srv/ttjf/app')]
    }),
    ...['QA未签字和盖章后必须复查和签字/数据', 'QA未签字和盖章后必须确认与签字/数据.xlsx',
      'qa.prod 归档后必须复查及签字/数据.xlsx', 'qa.prod 归档后必须复查和签字/var/数据.xlsx',
      'qa.prod 归档后必须复查/var/数据.xlsx'].map(name => {
      const path = '/Users/运维员/' + name
      return sentence('核对“' + path + '”后请签字。', path)
    }),
    sentence('核对“/srv/app前务必核对配置和检查文档/部署说明.md”。', '/srv/app'),
    sentence('核对“/srv/app前务必核对配置和参数与检查文档/部署说明.md”。', '/srv/app'),
    sentence('核对“/srv/app前务必核对配置和前端/后端方案”。', '/srv/app'),
    sentence('核对“/srv/ttjf/app后必须复查或签字/确认”。', '/srv/ttjf/app'),

    // R17-10. Only an action after the ref should expose the next root for redaction.
    ...['前端', '后端', '后台', '时间', '并行'].flatMap(noun => [
      sentence('先确认远程分支为：“custom/var/cache/' + noun + '/home/app”。'),
      sentence('先确认远程分支为：“custom/var/app' + noun + '/Users/opt/bin”。'),
    ]),
    ...['并加载', '然后移除', '随后导出到', '之前请备份到'].map(action =>
      sentence('先确认远程分支为：“custom/var/cache/前端/home/app' + action + '/etc/hosts”。', '/etc/hosts')),
    sentence('分支“custom/var/cache/并打开/home/app”。'),
    sentence('分支“custom/var/前检查/home/app”。'),

    // R17-11. Preserve the exact repo filename, including Unicode combining marks.
    ...['文档/部署说明@v2.md', '文档/部署说明+v2.md', 'docs/Café.md', 'docs/Café.md'.normalize('NFD'),
      'Café.md', 'Café.md'.normalize('NFD'), 'docs/@scope/a+b.md', '文档/说明~旧版.md',
      'docs/v2%20draft.md', 'docs/费用$2026.md'].flatMap(target => [
      sentence('进入' + project + '前检查' + target + '，不通过不得发布。', project),
      sentence('核对“' + project + '前检查' + target + '”。', project),
    ]),

    // R18-13 / R18-14. A check takes a repo argument, whereas dated folders belong to the quoted path.
    chainedCheck,
    ...['请先仔细核对文档 docs/README.md', '请 人工 检查清单 src/index.ts', '务必逐项手动验证 scripts/check.ts',
      '然后严格检查报告 tests/验收.md', '请人工检查项目 packages/web/index.ts', '请先手动核对 jarvis/config.mjs'].map(check =>
      sentence('先“进入 /srv/ttjf/current ' + check + '”，失败不得发布。', '/srv/ttjf/current')),
    ...['人工检查项目 2026', '人工检查项目 2026-12', '手动检查目录 2026-12', '人工检查文件夹 2026',
      '人工检查报告 2026-12', '人工检查记录 2026', '人工检查清单 2026-12', '人工检查归档 2026'].flatMap(folder => {
      const path = '/Users/apple/QA ' + folder + '/audit.csv'
      return [sentence('先“打开 ' + path + '；核实订单数量并签字”。', path), sentence('核对“' + path + '”后请签字。', path)]
    }),
    sentence('先“打开 /Users/apple/qa.prod 人工检查项目 2026-12/audit.csv；核实签名”。', '/Users/apple/qa.prod 人工检查项目 2026-12/audit.csv'),
    sentence('先“打开 /Users/apple/QA 人工检查项目 2026-12-14/audit.csv；核实签名”。', '/Users/apple/QA 人工检查项目 2026-12-14/audit.csv'),

    // R18-15. The surrounding quote also covers a path after the opening verb.
    ...['和', '与', '及'].map(link => {
      const path = '/Users/运维员/QA未签字和盖章后必须复查' + link + '签字/数据.xlsx'
      return sentence('先“打开 ' + path + '；核实签名”。', path)
    }),
    sentence('先“打开 /srv/ttjf/app前务必核对配置和docs/README.md；核实签名”。', '/srv/ttjf/app'),

    // R18-16. The version qualifies the artifact name.
    ...['v2.1发布前检查表.xlsx', 'v2.1.0上线前检查表.md', 'V1.2发布后复盘.xlsx',
      '2.1发布前检查表.xlsx', 'v2.1-rc.2发布前检查表.xlsx', 'V3.2_beta上线前检查表.md',
      'v2.1-rc.preview上线前检查表.md', '2.1.0-preview.a5发布前检查表.xlsx'].map(name => {
      const path = '/Users/apple/' + name
      return sentence('核对“' + path + '”后请签字。', path)
    }),
    sentence('进入/Users/apple/v2.1发布前检查docs/README.md。', '/Users/apple/v2.1发布'),

    // R18-17. A branch can contain a stage name and end just before an instruction.
    ...['上线前检查表', '发布前核对', '发版前检查清单'].map(segment =>
      sentence('先确认远程分支为：“custom/var/cache/前端/' + segment + '/home/app”。')),
    ...['并再次打开', '并且重新读取', '然后继续查看', '随后立即检查', '接着马上访问', '再去查阅',
      '且顺便修改', '及手动复制', '以及务必执行', '同时人工核实', '并 先去 打开'].map(action =>
      sentence('先确认远程分支为：“custom/var/cache/前端/home/app' + action + '/etc/hosts”。', '/etc/hosts')),
    sentence('分支“custom/var/cache/前端/上线前检查表/home/app并再次打开/etc/hosts”。', '/etc/hosts'),
    sentence('先确认远程分支为：“custom/发布前核对/home/app”。'),
    sentence('请检查 custom/var/前端/发布前核对/home/app 远程分支。'),

    // R18-18. Inline punctuation belongs to the repo file. Surrounding punctuation stays visible.
    ...['报告（签字）.md', '报告(签字).md', '工程&文档.md', '部署[2026]正式.md', '部署说明=V1.md',
      '工程&部署[签字]=V1(附注).md'].map(file =>
      sentence('核对“' + project + '前务必检查docs/' + file + '”。', project)),
    sentence('核对“（/Users/张俊/项目）”后请签字。', project),
    sentence('先“打开 (/Users/apple/audit.csv)；核实签名”。', '/Users/apple/audit.csv'),
    sentence('核对“（/Users/apple/QA 检查表（签字）.xlsx）”后请签字。', '/Users/apple/QA 检查表（签字）.xlsx'),
    sentence('先“打开 (/Users/apple/QA 检查表.xlsx)；核实签名”。', '/Users/apple/QA 检查表.xlsx'),

    // Neon P2. A noun can look like a verb when it immediately precedes 里的.
    ...['备份里的配置', '检查里的配置'].flatMap(folder => {
      const path = '/Users/apple/QA ' + folder + '/prod.db'
      return [sentence('核对“' + path + '”后请签字。', path), sentence('先“打开 ' + path + '；核实签名”。', path)]
    }),
    ...['核对文档中的配置', '检查目录里的文件'].map(check =>
      sentence('核对“/srv/ttjf/current ' + check + '/prod.db”。', '/srv/ttjf/current')),

    ...round19Extraction,
    sentence('登录 "/home/admin/data前签字确认/var/cache/site后才能启动"，查看『检查/opt/log前切勿停止』。',
      '/home/admin/data', '/var/cache/site', '/opt/log'),
    // R19-14. Vary the modifier, verb, object and repo independently.
    ...['请人工复查文档 docs/README.md', '务必双人核查清单 src/入口.ts', '再三检验 tests/部署 说明.md',
      '请先仔细查阅脚本 scripts/发布#123.sh', '交叉审阅变更 packages/web/README.md',
      '请 逐条 复核配置 .github/workflows/deploy.yml', '请自行过目报告 jarvis/报告【签字】.md',
      '请再次核对文档 研究项目/说明#42【复核】.md'].map(check =>
      sentence('先“进入 /srv/ttjf/current ' + check + '”，失败不得发布。', '/srv/ttjf/current')),
    ...'核对 核实 核查 复查 复核 检查 检验 校验 查验 查看 查阅 审阅 审查 审核 阅读 比对 对比 对照 确认 验收 验证 巡检 抽查 过目'.split(' ').map(verb =>
      sentence('核对“/srv/ttjf/current 请另行' + verb + '文档 docs/手册.md”。', '/srv/ttjf/current')),

    // R19-15. Folder names need no calendar format. A following command still ends the path.
    ...['2026年', '2026上半年', 'v3-final', 'Phase 2', 'FY27 Spring', 'Release.Debug 2', '第十一期'].flatMap(folder => {
      const path = '/Users/apple/QA 人工检查项目 ' + folder + '/audit.csv'
      return [sentence('先“打开 ' + path + '；核实订单数量并签字”。', path), sentence('核对“' + path + '”后请签字。', path)]
    }),
    ...['&&', '||', '|', '--flag'].map(operator =>
      sentence('先“进入 /srv/ttjf/current ' + operator + ' scripts/check.ts”，失败不得发布。', '/srv/ttjf/current')),
    ...['apps', 'test', 'config', 'public'].map(folder =>
      sentence('先“进入 /srv/ttjf/current 务必双人复核文档 ' + folder + '/guide.md”。', '/srv/ttjf/current')),

    // R19-16. Contrast the same link inside a directory and before a repo argument.
    sentence('先“打开 /Users/apple/QA未签字、盖章后必须复查或签字/校审组/数据.xlsx；核实签名”。',
      '/Users/apple/QA未签字、盖章后必须复查或签字/校审组/数据.xlsx'),
    ...['或', '或者', '以及', '、'].flatMap(link => {
      const path = '/Users/apple/QA未签字和盖章后必须复查' + link + '签字/数据.xlsx'
      return [sentence('核对“' + path + '”后请签字。', path),
        sentence('先“打开 ' + path + '；核实订单数量”。', path),
        sentence('核对“/srv/ttjf/app前务必检查说明' + link + 'docs/README.md”。', '/srv/ttjf/app')]
    }),

    // R19-17. Include an identifier beginning with a letter after a dot in the build metadata.
    ...['v2.1.0-rc.1+20261229上线前检查表.md', 'V3.7.11-beta.2+linux.arm64发布前检查表.xlsx',
      '1.0.0+exp.sha.5114f85发版前检查清单.md', 'V2_4_0-rc_1+ci.42上线前检查表.md',
      '2-4-1+nightly.12发布前检查表.xlsx'].map(name => {
      const path = '/Users/apple/' + name
      return sentence('核对“' + path + '”后请签字。', path)
    }),

    // R19-18. Keep entire noun segments and separate the action after the final ref segment.
    ...['发布前检查项目', '上线前核查目录', '验收后复核模块', '部署前检查中心', '投产前确认流程', '交付前检查环境',
      '测试及验收记录', '3.0发布前审核', 'QA发布前核对'].map(segment =>
      sentence('先确认远程分支为：“custom/var/cache/前端/' + segment + '/home/app”。')),
    sentence('先确认远程分支为：“custom/var/cache/前端/并行并再次核查/etc/hosts”。', '/etc/hosts'),
    ...['并且交叉复核', '然后逐条审阅', '随后认真校验', '接着独立查验', '再仔细阅读', '且双人审查',
      '及手动挂载', '以及立即核查', '同时另行验证', '并 再次 复查', '，请再次打开', '；接下来访问'].map(action =>
      sentence('先确认远程分支为：“custom/var/cache/前端/发布前检查项目/home/app' + action + '/etc/hosts”。', '/etc/hosts')),

    // R19-19. Preserve legal filename characters and balanced inner delimiters verbatim.
    ...['部署#123.md', '部署 说明.md', '报告《签字》.md', '报告「签字」.md', '变更（核对[二]）.md',
      '部署【签字 记录】#42.md', '发布+修订@v2~计划%20$1&2=3.md', '报告〔终版〕.123456789012'].map(file =>
      sentence('核对“' + project + '前务必检查docs/' + file + '”。', project)),
    sentence('核对“（' + project + '前务必查阅docs/报告【签字】.md）”，未签字不得发布。', project),
    sentence('核对“' + project + '前务必检查校审区/工程（第一批）/带 空格#修订[1].md”。', project),
    sentence('核对“' + project + '前务必检查校审区/工程（第一批）/特稿「一」#修订[1].md”。', project),
    sentence('先“进入 /srv/ttjf/current 请人工复核说明 docs/部署 说明.md；确认签字”。', '/srv/ttjf/current'),

    ...round20Extraction,
    // R20-13. The modifier, object and relative file stay visible for each inspection verb.
    ...'核准 核定 复审 复测 查对 校对 校核 审定 审验 阅览 确证 验看 测验 浏览 查一下 筛查 清查 自查 自检 详查 点检 点验 检视 审视 巡视 研读'.split(' ').map(verb =>
      sentence('先“进入 /srv/ttjf/current 请逐一' + verb + '文档 docs/README.md”，失败不得发布。', '/srv/ttjf/current')),
    ...'核验 复验 查核 审校 比照 查证'.split(' ').map(verb =>
      sentence('先进入/srv/ttjf/current前请逐一' + verb + '文档docs/README.md，失败不得发布。', '/srv/ttjf/current')),

    // R20-14. The same repository root may follow a dated folder name or introduce a check argument.
    ...['项 V2 src', '工程 2026年 scripts', '专题 2026-Q4 docs', '归档 v3-final tests', '备份 2026-12 packages',
      '配置 V2 apps', '资料 FY27 Spring jarvis', '资产 Phase 2 config', '方案 2026上半年 public', '项目 二期 docs'].flatMap(folder => {
      const path = '/Users/apple/QA 人工检查' + folder + '/audit.csv'
      return [sentence('先“打开 ' + path + '；核实签名”。', path), sentence('核对“' + path + '”后请签字。', path)]
    }),
    sentence('先“打开 /Users/apple/QA 人工检查项目 2026-Q4 docs/audit.csv；核实签名”。', '/Users/apple/QA 人工检查项目 2026-Q4 docs/audit.csv'),
    sentence('核对“/Users/apple/QA 上线前检查项目 2026-Q4 docs/audit.csv”后请签字。', '/Users/apple/QA 上线前检查项目 2026-Q4 docs/audit.csv'),
    sentence('核对“/srv/ttjf/current 请逐一核验项目 docs/audit.csv”。', '/srv/ttjf/current'),

    // R20-15. A state and its edition belong to the same quoted folder, even after whitespace.
    ...['V2', '-V2', '_v2.1+build.1', ' 2.0', ' 2026-Q4', ' 2026年上半年', ' (校审版)', '（终版）', ' [第二版]', '【留档】',
      ' V2 （终版）', '-2026（终版）'].flatMap(edition => {
      const path = '/Users/apple/QA未签字和盖章后必须复查或签字' + edition + '/数据.xlsx'
      return [sentence('先“打开 ' + path + '；核实签名”。', path), sentence('核对“' + path + '”后请签字。', path)]
    }),
    ...['-2026', ' V2', '-2.0'].map(edition => {
      const path = '/Users/apple/QA未签字和盖章后必须复查或签字' + edition + '/数据.xlsx'
      return sentence('核对“' + path + '”后请签字。', path)
    }),

    // R20-16. Keep the entire release artifact through its extension, including its edition.
    ...['-2026', '_v2.1', '.V3', ' 2026', ' 最终版', '(final)', '[复核版]', '【归档】', '（签字版）-2026', ' V2 (final)'].map(edition => {
      const path = '/Users/apple/v2.1.0+build.1发布前检查表' + edition + '.xlsx'
      return sentence('核对“' + path + '”后请签字。', path)
    }),
    sentence('核对“/Users/apple/发布前检查表-2026.xlsx”后请签字。', '/Users/apple/发布前检查表-2026.xlsx'),
    sentence('核对/Users/apple/发布前检查表-2026.xlsx后请签字。', '/Users/apple/发布前检查表-2026.xlsx'),
    sentence('核对/Users/apple/v2.1.0+build.1发布前检查表-2026.xlsx后请签字。', '/Users/apple/v2.1.0+build.1发布前检查表-2026.xlsx'),

    // R20-17. Coordinated nouns are ref segments. A following verb can have an object.
    ...['研发及测试', '设计及研发', '产品及开发', '开发及运维', '测试及产品', '研发及设计', '测试及质量', '审核及验收', '运维及审核',
      '研发与测试', '研发和测试'].flatMap(name => [
      sentence('先确认远程分支为：“custom/var/cache/前端/' + name + '/home/app”。'),
      sentence('先确认远程分支为：custom/var/cache/前端/' + name + '/home/app。'),
    ]),
    ...['并且重新核验部署配置', '然后核准发布方案', '随后逐一复审项目', '接着查阅文档', '再检查服务', '且核实运行环境', '同时校对记录',
      '以及复查部署配置', '及核验配置文件', '后必须核验运行环境'].map(action =>
      sentence('先确认远程分支为：“custom/var/cache/前端/研发及测试/home/app' + action + '/etc/hosts”。', '/etc/hosts')),

    // R20-18. Exercise the path alone in quotes and several actions preceding it.
    ...['前务必', '前须', '前再', '之前请', '后必须', '时务必'].map(modal =>
      sentence('核对“' + project + modal + '检查和核实建站指南/部署说明.md”。', project)),
    ...['访问', '切换到', '切换至', '登录'].flatMap(verb => [
      sentence('先“' + verb + project + '后必须检查和核实建站指南/部署说明.md”，不通过不得发布。', project),
      sentence('先' + verb + project + '前务必检查和核实建站指南/部署说明.md，不通过不得发布。', project),
    ]),

    ...round21Extraction,
    // R21 additional edge cases: spaced branch suffix/label, branch suffix + 请看, labeled ref + short verbs, Chinese dir + short verbs.
    sentence('务必先核实“feature/home/banner”分支 再看/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实feature/home/banner分支请看/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实“custom/var/cache”远程分支再看/var/log/app.log', '/var/log/app.log'),
    sentence('务必先核实custom/var/cache远程分支再看/var/log/app.log', '/var/log/app.log'),
    sentence('分支 再看/var/log/app.log', '/var/log/app.log'),
    sentence('当前分支 请看/var/log/app.log', '/var/log/app.log'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app并看/etc/hosts”。', '/etc/hosts'),
    sentence('先确认远程分支为：“custom/var/cache/前端/home/app再改/etc/hosts”。', '/etc/hosts'),
    sentence('先查看/Users/张俊/项目再看/var/log/app.log', project, '/var/log/app.log'),
    sentence('进入/Users/张俊/项目后看/var/log/app.log', project, '/var/log/app.log'),
    sentence('“进入/home/ubuntu/app 后看/var/log/app.log”', '/home/ubuntu/app', '/var/log/app.log'),
    sentence('“先查看/home/ubuntu/app 再看/var/log/app.log”', '/home/ubuntu/app', '/var/log/app.log'),
    sentence('测试/srv/banner'),
    sentence('合并/home/app'),
  ]

  it.each(examples)('R10-06–09 / R11-06–10 / R12-07–11 / R13-12–16 / R14-13–17 / R15-13–17 / R16-12–16 / P1-R17-1 / R17-07–11 / R18-13–18 / Neon P2 / R19-14–19 / R20-13–18 / R21 · keeps the complete verification instruction in prompts for $input', ({ input, paths, expected }) => {
    expect(scanProjectReferences(input)).toEqual({ text: expected, paths })
    const projectProfile = { ...config, verificationMethod: input }
    for (const repoRole of ['none', 'read-verify', 'branch-write'] as const) {
      const worker = prompts.compose({ roleContext: { ...roleContext, repoRole }, projectProfile })
      expect(worker).toContain(JSON.stringify(expected))
      for (const path of paths) expect(worker).not.toContain(path)
    }
    expect(prompts.compose({ roleContext, projectProfile })).toContain(JSON.stringify(input))
  })

  const migration = '../scripts/migrate-v2-architecture.mjs'
  it.each([quotedCheck, spacedCheck, chainedCheck, ...round19Extraction, ...round20Extraction, ...round21Extraction])('R11-07 / R12-08 / R18-13 / R19-14–19 / R20-13–18 / R21 · migration keeps the whole instruction in $input', async ({ input, expected }) => {
    const { extractPromptOverrideRunbook } = await import(migration)
    const result = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery: input }, { binding: identity })
    const neutral = expected.replaceAll('【本机路径】', '本项目受管目录')
    expect(result.clean.delivery).toBe(neutral)
    expect(result.profile?.verificationMethod).toBe(neutral)
  })

  it('R20-17 · migration leaves coordinated branch refs untouched when no host path is present', async () => {
    const { extractPromptOverrideRunbook } = await import(migration)
    for (const input of [
      '先确认远程分支为：“custom/var/cache/前端/研发及测试/home/app”。',
      '先确认远程分支为：custom/var/cache/前端/研发及测试/home/app。',
      '测试/srv/banner',
      '合并/home/app',
    ]) {
      const result = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery: input }, { binding: identity })
      expect(result.clean.delivery).toBe(input)
      expect(result.profile).toBeUndefined()
    }
  })

  it('R8–R20 · migration and runtime agree on every extracted path and every retained word', async () => {
    const { migrationServices } = await import(migration)
    const { scanMigrationReferences } = await migrationServices()
    const corpus = [
      ...examples,
      sentence('先确认远程分支设置为：custom/var/cache/home/app，再检查/etc/hosts。', '/etc/hosts'),
      sentence('保留 feature/var/cache/home/app 和「修复/Users/app/opt/bin」，检查/var/log/service。', '/var/log/service'),
      sentence('目标分支名称配置为“/Users/apple/app”，再检查/etc/hosts。', '/Users/apple/app', '/etc/hosts'),
      sentence('核对“/Users/apple/QA 检查项目清单.xlsx”后请签字。', '/Users/apple/QA 检查项目清单.xlsx'),
      sentence('先“进入 /srv/ttjf/current 人工检查清单里的版本说明.md”。', '/srv/ttjf/current'),
      sentence('先“进入 /srv/My App 人工核对文档中的README.md”，失败不得发布。', '/srv/My App'),
      sentence('先“进入 /srv/ttjf/current 手工核对文档中的README.md 再检查/etc/hosts”。', '/srv/ttjf/current', '/etc/hosts'),
      sentence('核对“/Users/apple/QA 人工检查项目 2026/audit.csv”后请签字。', '/Users/apple/QA 人工检查项目 2026/audit.csv'),
      sentence('核对“/Users/运维员/QA 未签字和盖章 2026/数据.xlsx”后请签字。', '/Users/运维员/QA 未签字和盖章 2026/数据.xlsx'),
      sentence('核对“/Users/运维员/QA 检查项目 2026/var/db/audit.csv”。', '/Users/运维员/QA 检查项目 2026/var/db/audit.csv'),
      sentence('核对“/Users/apple/QA未签字和盖章/var/数据.xlsx”。', '/Users/apple/QA未签字和盖章/var/数据.xlsx'),
      sentence('核对“/Users/apple/private data”后请确认。', '/Users/apple/private data'),
      sentence('先核对远程分支为：“custom/var/cache/home/app前核实/etc/hosts”。', '/etc/hosts'),
      sentence('先“进入/Users/张俊/项目前运行pnpm test”，核实结果。', project),
      sentence('先「进入 /Users/张俊/项目后执行node scripts/check.mjs」。', project),
      sentence('打开「/Users/apple/QA  检查清单  2026  第三版.xlsx 手工核对README.md」。', '/Users/apple/QA  检查清单  2026  第三版.xlsx'),
      sentence('进入“/srv/ttjf/current 人工核对 docs/README.md；随后执行check.sh”。', '/srv/ttjf/current'),
      sentence('进入“/srv/ttjf/current 人工核对README.md，再查看/etc/hosts”。', '/srv/ttjf/current', '/etc/hosts'),
      sentence('核对“D:\\QA未签字\\数据.xlsx”后记录。', 'D:\\QA未签字\\数据.xlsx'),
      sentence('核对“/Users/apple/QA前检查表/签名.xlsx”后请签字。', '/Users/apple/QA前检查表/签名.xlsx'),
      sentence('核对“/Users/apple/QA 检查UI/UX资料/prod.db”后请签字。', '/Users/apple/QA 检查UI/UX资料/prod.db'),
      sentence('核对“/Users/apple/QA 检查表.xlsx后请签字”。', '/Users/apple/QA 检查表.xlsx'),
      sentence('核对“/Users/apple/QA 检查报告 2026 年度.xlsx后请签名”。', '/Users/apple/QA 检查报告 2026 年度.xlsx'),
      sentence('核对“/Users/apple/QA 上线前检查UI/UX资料/prod.db前务必核对dev/prod配置及README.md”。',
        '/Users/apple/QA 上线前检查UI/UX资料/prod.db'),
      sentence('先“进入 /srv/ttjf/current 上线前检查docs/config/README.md”，失败不得发布。', '/srv/ttjf/current'),
      sentence('确认目标分支名称设为：“/Users/apple/app”，核对/etc/hosts。', '/Users/apple/app', '/etc/hosts'),
      sentence('先「进入 /srv/ttjf/current   手工验证结果，失败不得发布」。', '/srv/ttjf/current'),
      sentence('先“进入 /srv/ttjf/current 再核对dev/prod配置”。', '/srv/ttjf/current'),
      sentence('对比“/srv/ttjf/current  /opt/backup”。', '/srv/ttjf/current', '/opt/backup'),
      sentence('核对“/Users/apple/QA 检查表.xlsx  请确认签名”。', '/Users/apple/QA 检查表.xlsx'),
      sentence('核对“/Users/apple/QA  检查表/audit.csv 手工验证结果”。', '/Users/apple/QA  检查表/audit.csv'),
      sentence('核对“/Users/apple/QA 检查表/签名.xlsx”后请签字。', '/Users/apple/QA 检查表/签名.xlsx'),
      sentence('查看“/Users/apple/QA 检查表/签名”。', '/Users/apple/QA 检查表/签名'),
      sentence('核对“/Users/apple/QA 上线前检查UI/UX资料/prod.db”后请签字。', '/Users/apple/QA 上线前检查UI/UX资料/prod.db'),
      sentence('核对“/Users/运维员/上线前检查版本/v2/My App.xlsx”。', '/Users/运维员/上线前检查版本/v2/My App.xlsx'),
      sentence('先“打开 /Users/apple/QA 上线前检查版本/v2/My App.xlsx 人工核对签名”。', '/Users/apple/QA 上线前检查版本/v2/My App.xlsx'),
      sentence('核对“/Users/运维员/QA 未签字.xlsx前务必核对dev/prod配置及README.md”。', '/Users/运维员/QA 未签字.xlsx'),
      sentence('进入“/srv/ttjf/current 请核对新旧dev/prod配置”。', '/srv/ttjf/current'),
      sentence('进入“/srv/ttjf/current 手工验证dev/prod配置中的README.md”。', '/srv/ttjf/current'),
      sentence('核对/Users/运维员/v2发布前检查表.xlsx后请签字。', '/Users/运维员/v2发布前检查表.xlsx'),
      sentence('核对“/Users/运维员/QA未命名/如意表.xlsx”。', '/Users/运维员/QA未命名/如意表.xlsx'),
      sentence('进入/Users/张俊/项目前务必核对README.md。', project),
      sentence('“进入/home/ubuntu/app 后查看/var/log/app.log”', '/home/ubuntu/app', '/var/log/app.log'),
      sentence('“备份/home/ubuntu/app 后查看/var/log/app.log”', '/home/ubuntu/app', '/var/log/app.log'),
      sentence('进入/Users/张俊/项目前核对版本及README.md。', project),
      sentence('进入/Users/张俊/项目前核对dev/prod配置中的README.md。', project),
      sentence('进入/Users/张俊/项目前核对dev/prod配置，查看/etc/hosts。', project, '/etc/hosts'),
      sentence('先确认远程分支为“/Users/apple/app”，再检查/etc/hosts。', '/Users/apple/app', '/etc/hosts'),
      sentence('进入/home/ubuntu/app前一定要核对恢复演练，不通过不得发布。', app),
      sentence('分支 “渠道需要/home/banner”并确认/var/www/ttjf', '/var/www/ttjf'),
      sentence('/Users/运维员/上线前检查表/prod.db后请记录结果。', '/Users/运维员/上线前检查表/prod.db'),
      sentence('进入"/srv/ttjf/current"前请核对分支 "修复/var/cache" 并检查\'/var/log/ttjf\'。', '/srv/ttjf/current', '/var/log/ttjf'),
      sentence('核对“/Users/运维员/发布前检查表.xlsx”。', '/Users/运维员/发布前检查表.xlsx'),
      sentence('查看/Users/运维员/上线前检查版本/v2/prod.db并核对签名。', '/Users/运维员/上线前检查版本/v2/prod.db'),
      sentence('检查“打开   /Users/apple/My App/audit.csv  核实签名”。', '/Users/apple/My App/audit.csv'),
      sentence('“打开 /Users/apple/My App   核实订单数量”。', '/Users/apple/My App'),
      sentence('进入“查看 /opt/My App    是否已完成”。', '/opt/My App'),
      sentence('进入/home/ubuntu/app前务必核实custom/var/cache远程分支。', app),
      sentence('打开“/var/backup/audit.tar.gz  SHA256 校验”。', '/var/backup/audit.tar.gz'),
      sentence('核对/etc/app.d/conf/config.json内容，查看/opt/web/index.html展示效果。', '/etc/app.d/conf/config.json', '/opt/web/index.html'),
      sentence('核对“/srv/app.service运行正常”。', '/srv/app.service'),
      sentence('先“打开/Users/apple/My App/audit.csv, 再核对签名”。', '/Users/apple/My App/audit.csv'),
      sentence('核对「/opt/data/a,b.csv;确认签字」。', '/opt/data/a,b.csv'),
      sentence('读取“/opt/app/current:请先核实签名”。', '/opt/app/current'),
      sentence('核对“FEAT/var/cache”和「自定义/Users/profile」分支。'),
      sentence('分支 “audit/var/cache”与“ops/home/app” 分支都要检查。'),
      sentence('进入/home/ubuntu/app前务必核实custom/news/banner分支。', app),
      sentence('进入/home/ubuntu/app前务必核实自定义/新首页/banner分支。', app),
      sentence('访问/home/ubuntu/app前务必核实功能/新首页/banner分支。', app),
      sentence('核对“访问/home/ubuntu/app前务必核实功能/新首页/banner分支”。', app),
      sentence('进入/home/ubuntu/app前务必核对前端/后端/移动端验收结果。', app),
      sentence('核对“功能/home/banner”和「fix/var/cache」，完成后使用 ref “团队/Users/profile”。'),
      sentence('进入/home/ubuntu/app之后核实feature/news/banner分支，保留“渠道/var/cache”。', app),
      sentence('“open/Users/apple/audit.csv”', '/Users/apple/audit.csv'),
      sentence('“temporary/home/banner”', '/home/banner'),
      sentence('打开“https://example.org/var/path”。'),
      sentence('核对“/Users/apple/My App (prod)/audit.csv”', '/Users/apple/My App (prod)/audit.csv'),
      sentence('分支 “功能/news/banner前检查/Users/apple/audit.csv”。', '/Users/apple/audit.csv'),
      sentence('“feature/news/banner前核实/Users/apple/report”', '/Users/apple/report'),
      sentence('进入/home/ubuntu/app前务必核实渠道/var/cache分支。', app),
      sentence('进入/home/ubuntu/app前务必核对UI/UX或前端/后端验收结果。', app),
      sentence('进入/home/ubuntu/app前务必核对商品页面的前端/后端验收结果。', app),
      sentence('先“打开/Users/apple/My App/audit.csv”，再检查/var/log/ttjf。', '/Users/apple/My App/audit.csv', '/var/log/ttjf'),
      sentence('核对“/srv/ttjf/app前请核对UI/UX和CI/CD并确认/opt/ttjf/current”。', '/srv/ttjf/app', '/opt/ttjf/current'),
      sentence('分支 "渠道/home/banner"/var/www/ttjf，核对 "完成"。', '/var/www/ttjf'),
      sentence('查看「打开“/Users/apple/My App/report.csv”」和『读取/opt/backups/last』。',
        '/Users/apple/My App/report.csv', '/opt/backups/last'),
      sentence('核对“C:\\Program Files\\Team\\audit.log”后请验证I/O结果，检查file:///srv/ttjf/current。',
        'C:\\Program Files\\Team\\audit.log', 'file:///srv/ttjf/current'),
    ]
    for (const term of 'HTTP/1.1 HTTP/2 HTTP/3 dev/prod stage/prod read/write true/false v1/v2 A/B/C UI/UX iOS/Android/Web 24/7 beta-1/rc_2'.split(' ')) {
      for (const path of [app, project]) corpus.push(sentence('进入' + path + '前务必核对' + term + '配置是否一致。', path))
    }
    for (const modifier of '远程 本地 目标 当前 主 源 上游 下游 基础 基线 开发 测试 预发 发布 生产 线上 特性 功能 修复 热修 候选 临时 工作 默认 对应 指定 原 新 旧 子 父'.split(' ')) {
      const label = modifier + '分支'
      corpus.push(sentence(label + ' “custom/var/cache”，核实「团队/home/app」 ' + label + '。'),
        sentence('进入' + project + '前务必核实团队/var/cache' + label + '。', project),
        sentence('核实“/Users/apple/app”' + label + '。', '/Users/apple/app'))
    }
    for (const clause of '再检查 先核对 并签字 且记录 同时验证 然后执行 随后备份 接着恢复 是否已完成 能否通过 可否查看 有无签名 未通过 若未完成 如已签字 一旦确认'.split(' ')) {
      corpus.push(sentence('进入' + app + clause + '。', app))
    }
    for (const term of 'A/B UI/UX CI/CD I/O HTTP/HTTPS iOS/Android macOS/Windows TCP/IP 前端/后端 线上/线下 新/旧 读/写 国内/海外'.split(' ')) {
      corpus.push(sentence('进入' + app + '之前务必核对' + term + '验收结果，之后查看/tmp/result。', app, '/tmp/result'))
    }
    for (const verb of ['核对', '核实', '检查', '确认', '验证', '查看', '切换', '比对']) {
      corpus.push(sentence('进入' + app + '后请' + verb + '修复/var/cache分支。', app))
    }
    for (const marker of ['分支', 'branch', 'checkout', 'switch', 'merge', 'rebase', 'ref']) {
      corpus.push(sentence(marker + ' “团队/home/banner”并确认/var/www/app。', '/var/www/app'))
    }
    for (const label of ['远程分支名称为', '目标分支名是', '本地分支叫', '开发分支设为', '分支指向', '分支 = ', '分支名：',
      '远程分支为：', '目标分支名称是 : ', '本地分支名叫=', '开发分支设为 ： ', '分支指向 = ',
      'branch=', 'merge : ', 'rebase：', 'ref = ']) {
      corpus.push(sentence(label + '「custom/var/cache」，再检查/etc/hosts。', '/etc/hosts'))
    }
    for (const phrase of '设置为 配置为 指定为 设定为 修改成 更新到 切换至 选定为 更改为 调整为 保持为 默认为 命名为 固定为 绑定到 定为 改为 切到 使用 采用'.split(' ')) {
      corpus.push(sentence('远程分支' + phrase + '：“custom/var/cache/home/app”，核实/etc/hosts。', '/etc/hosts'))
    }
    for (const relation of ['中的', '里的', '内的', '上的', '下的']) {
      corpus.push(sentence('核对“/srv/ttjf/current 人工核对文档' + relation + 'README.md”。', '/srv/ttjf/current'))
    }
    for (const link of ['和', '与', '及']) {
      const path = '/Users/运维员/QA未签字' + link + '盖章/数据.xlsx'
      corpus.push(sentence('检查' + path + '后请签字。', path), sentence('打开「' + path + '」。', path))
    }
    for (const verb of '运行 构建 编译 打包 安装 部署 发布 推送 拉取 合并 提交 同步 清理 刷新 导出 导入 迁移 升级 校验 审核 审批 打开 读取 修改 编辑 删除 创建 生成'.split(' ')) {
      corpus.push(sentence('进入' + project + '前' + verb + '最新版本，不通过不得发布。', project))
    }
    for (const verb of '核对 核实 检查 确认 验证 查看 读取 打开 修改 编辑 运行 执行'.split(' ')) {
      corpus.push(sentence('进入' + project + '前' + verb + 'ops-kit/生产/部署说明.md。', project))
    }
    for (const verb of '核对 核实 检查 确认 验证 查看 比对 对比 测试 比较 打开 读取 进入 修改 编辑 备份 恢复 删除 执行 运行 签字 签名'.split(' ')) {
      corpus.push(sentence('先“进入 /srv/ttjf/current 人工' + verb + 'audit.csv”，失败不得发布。', '/srv/ttjf/current'))
    }
    for (const noun of '表 单 清单 报告 记录 日志 台账 手册 文档 数据 目录 文件 结果 库 包'.split(' ')) {
      const path = '/Users/apple/QA 检查' + noun + ' 2026/audit.csv'
      corpus.push(sentence('核对“' + path + '”后签字。', path))
    }
    for (const verb of '核对 核实 检查 确认 验证 查看 比对 对比 读取 打开'.split(' ')) {
      corpus.push(sentence('进入' + project + '前' + verb + 'audit-v2_1.csv。', project))
    }
    for (const dir of 'docs src test tests lib dist build config configs scripts public packages apps server client bin cmd pkg internal web ui db sql migrations . ..'.split(' ')) {
      corpus.push(sentence('进入' + project + '前检查' + dir + '/guide/README.md。', project))
    }
    for (const prefix of 'feature fix bugfix hotfix chore release docs refactor test perf ci build style revert 功能 修复 优化 渠道 版本 发布 开发 测试 热修 需求 重构'.split(' ')) {
      corpus.push(sentence('保留「' + prefix + '/srv/banner」，先“读取/srv/banner.json”。', '/srv/banner.json'))
    }
    expect(new Set(corpus.map(row => row.input)).size).toBeGreaterThanOrEqual(958)
    for (const { input, paths, expected } of corpus) {
      const runtime = scanProjectReferences(input)
      const migrated = scanMigrationReferences(input)
      expect(runtime.paths, input).toEqual(paths)
      expect(runtime.text, input).toBe(expected)
      expect(migrated.paths, input).toEqual(runtime.paths)
      expect(migrated.text, input).toBe(runtime.text.replaceAll('【本机路径】', '本项目受管目录'))
    }
  })

  it('shows host details only to the release worker, keeping business constraints in every prompt', () => {
    const verificationMethod = '仅在 feature/home/banner 分支核对首页，审批后执行 systemctl restart secret-banner.service，检查 /var/log/secret-banner。'
    const projectProfile = { ...config, verificationMethod }
    for (const repoRole of ['none', 'read-verify', 'branch-write', 'release-merge'] as const) {
      const view = prompts.preview({ roleContext: { ...roleContext, repoRole }, projectProfile })
      for (const prompt of [view.worker, view.orchestrator])
        expect(prompt).toContain('仅在 feature/home/banner 分支核对首页，审批后')
      expect(view.orchestrator).not.toMatch(/systemctl|secret-banner/)
      if (repoRole === 'release-merge') expect(view.worker).toContain(verificationMethod)
      else expect(view.worker).not.toMatch(/systemctl|secret-banner/)
    }
  })

  it('restores only the selected panel revision’s project settings, including an empty snapshot and later draft edits', async () => {
    const { historical, save, notify, delivery } = panel()
    const old = await historical(2), migrated = await historical(5)
    const original = store.get('project-profile:p1:5')
    const draft = { ...old.config, communication: '保留这次编辑。' }
    expect(await save({ baseRevision: 5, restoreFromRevision: 2, config: draft })).toMatchObject({
      status: 200, body: { revision: 6, effect: 'next-request', context_delivery: 'injected' } })
    expect(prompts.current()).toMatchObject({ config: draft, previousRevision: 5, restoredFromRevision: 2 })
    for (const id of ['p1', 'p2']) expect(store.get('project-profile:' + id + ':6')).toBeUndefined()
    expect((await save({ baseRevision: 6, config: draft })).status).toBe(200)
    expect(store.get('project-profile:p1:7')).toBeUndefined()
    expect((await save({ baseRevision: 7, restoreFromRevision: 5, config: migrated.config })).status).toBe(200)
    expect(store.get('project-profile:p1:8')).toMatchObject({ profile: config, sourceRevision: 7, inheritedFrom: 5 })
    expect(prompts.preview(context(8)).skills).toHaveProperty('ttjf-prod-deploy')
    expect(readProjectProfile(store, 'release', { projectId: 'p2', promptRevision: 8 }))
      .toMatchObject({ runbook: 'superjarvis-self-update', assetManifest: [] })
    // The built-in defaults and the migrated revision have identical text, but different bindings.
    const initial = await historical(0)
    expect(initial.config).toEqual(migrated.config)
    expect((await save({ baseRevision: 8, restoreFromRevision: 0, config: initial.config })).status).toBe(200)
    expect(notify).toHaveBeenCalledTimes(4)
    expect(delivery).toHaveBeenCalledTimes(4)
    store.close()
    open()
    expect(prompts.current()).toMatchObject({ revision: 9, previousRevision: 8, restoredFromRevision: 0 })
    for (const id of ['p1', 'p2']) expect(store.get('project-profile:' + id + ':9')).toBeUndefined()
    expect(store.get('project-profile:p1:5')).toEqual(original)
    expect(prompts.version(2)).toEqual(old)
    expect(prompts.version(5)).toEqual(migrated)
    expect(prompts.history().revisions).toHaveLength(10)
  })

  it('rejects stale, unknown and malformed panel restore requests without writes or notifications', async () => {
    const { save, notify, delivery } = panel()
    const before = prompts.current()
    const request = { config: prompts.version(2).config, baseRevision: 5, restoreFromRevision: 2 }
    expect((await save({ ...request, baseRevision: 4 })).status).toBe(409)
    expect((await save({ ...request, restoreFromRevision: 77 })).status).toBe(404)
    for (const restoreFromRevision of [-1, null, 1.5, '2']) {
      expect((await save({ ...request, restoreFromRevision })).status).toBe(400)
    }
    expect(prompts.current()).toEqual(before)
    expect(store.get('prompt-version:6')).toBeUndefined()
    expect(store.get('project-profile:p1:6')).toBeUndefined()
    expect(notify).not.toHaveBeenCalled()
    expect(delivery).not.toHaveBeenCalled()
  })

  it('inherits all verified projects on 5 → 6, reopens SQLite and restores exact historical bindings without replaying old diffs', () => {
    const version = prompts.current(), original = store.get('project-profile:p1:5')
    prompts.save({ ...version.config, delivery: '请列出证据。' }, 5, 'panel')
    expect(store.get('project-profile:p1:6')).toMatchObject({ profile: config, instanceId: 'release', sourceRevision: 5, promptRevision: 6 })
    expect(store.get('project-profile:p2:6')).toMatchObject({ profile: { runbook: 'superjarvis-self-update', assetManifest: [] } })
    expect(JSON.stringify(store.get('project-profile:p2:6'))).not.toContain('old.css')
    store.close()
    open()
    const view = prompts.preview(context(6))
    expect(view.worker).toBe(prompts.compose(context(6)))
    for (const text of ['请列出证据。', ...config.runbooks, config.branch, config.testCommand, config.verificationMethod,
      ...config.assetManifest]) expect(view.worker).toContain(text)
    expect(view.layerSources?.skills['ttjf-prod-deploy']).toBe('projectProfile')
    expect(view.skills).not.toHaveProperty('superjarvis-self-update')
    expect(prompts.preview({ ...context(6), projectBinding: { projectId: 'p2', promptRevision: 6 } }).skills)
      .toHaveProperty('superjarvis-self-update')
    const readOnly = prompts.preview({ ...context(6), roleContext: { ...roleContext, repoRole: 'read-verify' } })
    for (const name of config.runbooks) {
      expect(readOnly.worker).not.toContain(name)
      expect(readOnly.skills).not.toHaveProperty(name)
    }
    expect(() => readProjectProfile(store, 'other', context(6).projectBinding)).toThrow('不一致')
    prompts.save({ ...prompts.current().config, scope: '请保留历史。' }, 6, 'tool')
    expect(prompts.compose(context(7))).toContain(config.testCommand)
    expect(prompts.restore(4, 7, 'panel')).toMatchObject({ revision: 8, config: prompts.version(4).config })
    expect(store.get('project-profile:p1:8')).toBeUndefined()
    expect(() => prompts.compose(context(8))).toThrow()
    expect(prompts.restore(5, 8, 'panel')).toMatchObject({ revision: 9, config: version.config })
    expect(prompts.compose(context(9))).toContain(config.testCommand)
    expect(prompts.version(5)).toEqual(version)
    expect(store.get('project-profile:p1:5')).toEqual(original)
    expect(prompts.preview(prompts.version(6).config, context(6))).toEqual(view)
  })

  it('rolls back every new binding on a corrupted source, a conflict or a transaction failure', () => {
    const original = store.get('project-profile:p2:5')
    store.set('project-profile:p2:5', { instanceId: 'release', sourceRevision: 2, promptRevision: 5, profile: { projectId: 'p2' } })
    expect(() => prompts.save(defaultPrompts(), 5, 'panel')).toThrow('不一致')
    store.set('project-profile:p2:5', original)
    expect(() => prompts.save(defaultPrompts(), 4, 'panel')).toThrow(PromptConflict)
    expect(() => store.atomic(() => {
      prompts.save(defaultPrompts(), 5, 'panel')
      expect(prompts.compose(context(6))).toContain(config.branch)
      throw new Error('cancel save')
    })).toThrow('cancel save')
    expect(prompts.current().revision).toBe(5)
    expect(store.get('prompt-version:6')).toBeUndefined()
    expect(store.get('project-profile:p1:6')).toBeUndefined()
    expect(store.get('project-profile:p2:6')).toBeUndefined()
  })
})

describe('changed static files', () => {
  it('tracks client TypeScript and component sources but excludes tests, declarations and server modules', () => {
    const sources = ['src/client/text.ts', 'frontend/src/main.ts', 'web/index.mts', 'packages/ui/menu.cts',
      'src/browser/labels.ts', 'app/client/boot.ts', 'src/view.jsx', 'src/view.tsx', 'src/menu.vue', 'src/main.svelte', 'type.woff3']
    const changedFiles = [...sources, 'client/text.spec.ts', 'frontend/main.test.ts', 'web/main.d.ts', 'ui/entry.test.cts',
      'browser/types.d.mts', 'public/client/boot.spec.ts', 'src/server/main.ts', 'myclient/tool.ts', 'webtools/edit.mts']
    expect(buildAssetManifest(changedFiles)).toEqual([...sources].sort())
    expect(buildProjectProfile({ ...identity, changedFiles }).assetManifest).toEqual([...sources].sort())
  })

  it('deduplicates full paths, keeping same-named files in other folders and extensionless public assets', () => {
    const assets = ['ui/Home.CSS', 'sub/public/no-extension', 'static/config.json', 'ui/logo.avif', 'web/Home.CSS',
      'client.mjs', '拷贝 1.svg', 'main.html', 'app.webmanifest', 'ui/font.woff2', 'assets/welcome.txt', 'module.wasm']
    const changed = [...assets, 'ui/Home.CSS', 'styles.css.md', 'static-file.ts', 'a.css/notes.md', 'src/logic.ts']
    expect(buildAssetManifest(changed)).toEqual([...assets].sort())
    expect(changed.slice(0, assets.length)).toEqual(assets)
    expect(buildAssetManifest([])).toEqual([])
  })

  it('rejects escaping, malformed or multiline diff paths even outside static folders', () => {
    for (const name of ['../a.css', 'x/../z', '/root/x', 'a//b.js', 'a/./b.js', 'C:\\a.css', 'https://other/a', 'a\0b', 'a\nb', '']) {
      expect(() => buildAssetManifest([name])).toThrow()
      expect(() => buildProjectProfile({ ...identity, changedFiles: [name] })).toThrow()
    }
  })

  const hash = (content: string) => createHash('sha256').update(content).digest('hex')
  const css = { source: 'src/new.css', path: 'dist/app.123.css', sha256: hash('body {}') }
  const script = { source: 'src/root.tsx', path: 'dist/app.456.js', sha256: hash('boot()') }
  const removed = { source: 'public/old.css', path: 'dist/old.css', sha256: null }
  const profile = { ...identity, ...range, environment: 'staging', changedFiles: [css.source, script.source, removed.source] }
  const build: AssetSnapshot = { ...identity, ...range, environment: 'staging', files: [css, script, removed] }

  it('retains independent snapshots for one exact comparison only and rejects missing or mismatched observations', () => {
    const pair = { build, deployed: structuredClone(build) }
    const saved = buildProjectProfile({ ...profile, assetSnapshots: pair })
    expect(saved.assetSnapshots).toEqual(pair)
    expect(saved.assetSnapshots!.build).not.toBe(build)
    expect(Object.isFrozen(saved.assetSnapshots!.deployed.files[0])).toBe(true)
    for (const patch of [{ projectId: 'other' }, { repoId: 'other' }, { environment: 'other' }, { headSha: 'e'.repeat(40) }]) {
      expect(() => buildProjectProfile({ ...profile, assetSnapshots: { build, deployed: { ...build, ...patch } } })).toThrow()
    }
    expect(() => buildProjectProfile({ ...profile, assetSnapshots: { build } as typeof pair })).toThrow()
  })

  it('checks build outputs and confirmed deletions independently of response order', () => {
    const secondary = { ...css, path: 'dist/print.css', sha256: hash('@media print {}') }
    const files = [...build.files, secondary]
    const compiled = { ...build, files }
    expect(verifyAssetManifest(profile, compiled, { ...build, files: [...files].reverse() })).toBe(true)
    expect(() => verifyAssetManifest(profile, compiled, build)).toThrow()
    expect(() => verifyAssetManifest(profile, build, { ...build, files: [css, script, { ...removed, sha256: hash('stale') }] })).toThrow()
  })

  it('keeps staging observations separate from the target even for the same commit', () => {
    const target = buildProjectProfile({ ...profile, environment: 'production' })
    const bound = { ...build, environment: 'production' }
    expect(renderProjectProfile(target)).toContain('production')
    expect(verifyAssetManifest(target, bound, bound)).toBe(true)
    expect(() => verifyAssetManifest(target, bound, build)).toThrow()
    expect(() => verifyAssetManifest(target, bound, { ...build, environment: undefined })).toThrow()
    const unknown = { ...build, environment: undefined }
    expect(() => verifyAssetManifest({ ...profile, environment: undefined }, unknown, unknown)).toThrow()
  })

  it('rejects stale, missing, duplicate or unrelated evidence and cross-project or cross-commit reuse', () => {
    for (const patch of [
      { headSha: 'c'.repeat(40) }, { baseSha: 'c'.repeat(40) }, { projectId: 'p2' }, { repoId: 'api' },
      { files: [css, removed] }, { files: [script, css] }, { files: [css, css, removed] },
      { files: [css, script, removed, { ...css, source: 'previous.css' }] },
      { files: [css, removed, { ...script, sha256: hash('cached') }] },
      { files: [css, removed, { ...script, path: css.path }] }, { files: [css, removed, { ...script, path: 'other.js' }] },
      { files: [css, removed, { ...script, sha256: 'invalid' }] },
    ]) expect(() => verifyAssetManifest(profile, build, { ...build, ...patch })).toThrow()
    const incomplete = { ...build, files: [script] }
    expect(() => verifyAssetManifest(profile, incomplete, incomplete)).toThrow()
  })
})

describe('versioned department titles', () => {
  const org: RoleContextInput = {
    instanceId: 'unit', organizationName: '研发一组', parentInstanceId: 'parent', parentName: '研发中心',
    topologyRevision: 1, repoRole: 'read-verify', channelProfile: 'internal_delegation',
    childNodes: [
      { id: 'qa', name: '独立测试部', parent: 'unit' },
      { id: 'sibling', name: '旁系部门', parent: 'parent' },
      { id: 'paused', name: '已停用部门', parent: 'unit', available: false },
    ],
  }
  it('rebuilds titles from the new topology after a move, rename or copy, keeping previous snapshots fixed', () => {
    const original = buildRoleContext(org)
    expect(original.childNodes.map(node => node.id)).toEqual(['qa'])
    expect(original.text).toContain('独立测试部')
    expect(original.text).not.toMatch(/旁系部门|已停用部门/)
    expect([original, original.childNodes, ...original.childNodes].every(Object.isFrozen)).toBe(true)
    const renamed = buildRoleContext({ ...org, organizationName: '验证组', topologyRevision: 2,
      parentInstanceId: 'new', parentName: '交付中心', childNodes: [{ id: 'qa', name: '体验测试部', topologyRevision: 2 }] })
    for (const text of ['验证组', '交付中心', '体验测试部', '2']) expect(renamed.text).toContain(text)
    expect(renamed.text).not.toMatch(/研发一组|研发中心|独立测试部/)
    expect(original.text).toContain('研发中心')
    const copy = buildRoleContext({ ...org, instanceId: 'copy', organizationName: '验证二组', topologyRevision: 'rev-3' })
    expect(copy.childNodes).toEqual([])
    expect(copy.text).toContain('rev-3')
    expect(copy.text).not.toContain('独立测试部')
    const root = buildRoleContext({ ...org, instanceId: 'root', organizationName: '总公司', parentInstanceId: null,
      parentName: null, topologyRevision: 0, childNodes: [] })
    expect(root.text).toContain('没有直属上级')
  })

  it('rejects mixed revisions, incomplete parent identities, cycles, duplicate targets and invalid names', () => {
    for (const patch of [
      { topologyRevision: '' }, { topologyRevision: -1 }, { parentName: null }, { parentInstanceId: null },
      { parentName: null, parentInstanceId: null }, { instanceId: ' unit' }, { childNodes: [{ id: 'root', name: '总部' }] },
      { parentInstanceId: org.instanceId }, { organizationName: '旧名\n新指令' }, { instanceId: 'root' },
      { childNodes: [{ id: org.instanceId, name: '自己' }] },
      { childNodes: [{ id: 'parent', name: '上级' }] },
      { childNodes: [{ id: 'qa', name: '旧版', topologyRevision: 0 }] },
      { childNodes: [{ id: 'qa', name: '测试一' }, { id: 'qa', name: '测试二' }] },
    ]) expect(() => buildRoleContext({ ...org, ...patch })).toThrow()
  })
})

describe('system saves and the current department graph', async () => {
  const { SystemControl } = await import(new URL('../jarvis/process-runtime/control.mjs', import.meta.url).href)
  const { SharedTaskStore, ExternalOperationLedger, RepoRegistry } = await import(new URL('../jarvis/workspace-hub/index.mjs', import.meta.url).href)
  const model = { provider: 'local', model: 'approved' }
  const catalog = vi.fn(() => ({ groups: [{ id: model.provider, models: [{ id: model.model }] }] }))
  const department = (id: string, parent = 'root') => ({ id, parent, kind: 'instance', name: id, model, workerTools: ['read'] })
  let directory: string, control: InstanceType<typeof SystemControl>
  const update = (id: string, changes: object) => control.save({ revision: control.revision, update: { id, changes } })
  const role = (id: string) => control.runtimeConfig(control.nodes)
    .find((row: { instanceId: string }) => row.instanceId === id).roleContext
  beforeEach(async () => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), 'v2-organization-')))
    catalog.mockClear()
    control = new SystemControl({}, { rootDir: join(directory, 'org'), defaultModel: model,
      validateModel: async () => true, requiredWorkerTools: ['read'],
      managerOptions: { modelCatalog: catalog, nativeFactory: () => null } })
    const { nodes, revision } = await control.get({ view: 'topology' })
    await control.save({ revision, nodes: [...nodes, department('old'), department('new'),
      department('team', 'old'), department('leaf', 'team'), department('other')] })
  })
  afterEach(async () => {
    try { await control.close() }
    finally { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }) }
  })

  it('checks live models and required tools, without opening a project database for a rename', async () => {
    expect(catalog).toHaveBeenCalledTimes(1)
    const before = readFileSync(control.file, 'utf8')
    await expect(update('team', { model: { ...model, model: 'absent' } })).rejects.toMatchObject({ status: 400 })
    catalog.mockImplementationOnce(() => { throw new Error('catalog offline') })
    await expect(update('team', { model: { ...model, model: 'missing' } })).rejects.toMatchObject({ status: 400 })
    const changed = structuredClone(control.nodes)
    changed.find((row: { id: string }) => row.id === 'team').workerTools = ['glob']
    await expect(control.save({ revision: control.revision, nodes: changed })).rejects.toMatchObject({ status: 400 })
    expect(readFileSync(control.file, 'utf8')).toBe(before)
    const openWorkspaceHub = vi.fn(() => { throw new Error('unexpected workspace initialization') })
    control.manager.workspaceRuntime = { openWorkspaceHub }
    catalog.mockClear()
    const result = await update('old', { name: '研发中心' })
    expect(result.workspaceTrash).toEqual([])
    expect(result.teamProvisions).toEqual([])
    expect(role('team')).toMatchObject({ parentName: '研发中心', topologyRevision: result.revision })
    expect(catalog).not.toHaveBeenCalled()
    expect(openWorkspaceHub).not.toHaveBeenCalled()
    await expect(control.save({ restoreWorkspace: 'reclaim-' + 'a'.repeat(36) })).rejects.toMatchObject({ status: 403 })
    await expect(control.save({ rollbackTeam: 'missing' })).rejects.toMatchObject({ status: 403 })
    expect(openWorkspaceHub).not.toHaveBeenCalled()
  })

  it('commits a reviewed copy once, publishes its progress and rebuilds both levels of titles', async () => {
    const source = role('team')
    const request = { requestId: 'copy-team', source: 'team', parent: 'new', names: { team: '交付组', leaf: '测试组' } }
    const plan = await control.copyPlan(request)
    const input = { revision: control.revision, copy: { ...request, planDigest: plan.digest } }
    const result = await control.save(input)
    expect(result.teamProvisions).toEqual([result.saved.teamProvision])
    expect(await control.get()).toMatchObject({ teamProvisions: result.teamProvisions, workspaceTrash: [] })
    expect(result.saved.teamProvision.state).toBe('complete')
    const [team, leaf] = result.saved.units
    expect(role(team.newId)).toMatchObject({ parentName: 'new', organizationName: '交付组', topologyRevision: result.revision,
      childNodes: [{ id: leaf.newId, name: '测试组', topologyRevision: result.revision }] })
    expect(role(leaf.newId).parentName).toBe('交付组')
    expect(source.parentName).toBe('old')
    expect((await control.save(input)).revision).toBe(result.revision)
    expect(catalog).toHaveBeenCalledTimes(2)
  })

  it('keeps a failed copy unpublished and requires its owner to withdraw the interrupted request', async () => {
    const request = { requestId: 'copy-denied', source: 'leaf', parent: 'new', names: { leaf: '核对组' } }
    const plan = await control.copyPlan(request)
    const before = readFileSync(control.file, 'utf8')
    catalog.mockReturnValueOnce({ groups: [] })
    await expect(control.save({ revision: control.revision, copy: { ...request, planDigest: plan.digest } }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('模型') })
    expect(readFileSync(control.file, 'utf8')).toBe(before)
    expect((await control.get({ view: 'topology' })).teamProvisions)
      .toMatchObject([{ requestId: request.requestId, state: 'interrupted' }])
    const rollback = { rollbackTeam: request.requestId }
    await expect(control.save(rollback, { requireOwner: () => false })).rejects.toMatchObject({ status: 403 })
    expect(await control.save(rollback, { requireOwner: () => true })).toMatchObject({ state: 'rolled-back' })
    expect(readFileSync(control.file, 'utf8')).toBe(before)
  })

  it('rechecks the frozen subtree before commit and leaves unrelated renames and work alone', async () => {
    const hub = new SharedTaskStore({ dataRoot: join(directory, 'hub'), tmutil: false })
    const ledger = new ExternalOperationLedger(hub.db)
    const manager = control.manager
    manager.workspaceRuntime = { workspaceHub: hub, openWorkspaceHub: () => hub, externalOperationLedger: ledger }
    const prepare = (orgId: string) => ledger.prepareOperation({ idempotencyKey: 'push-' + orgId, kind: 'git_push', orgId,
      workRef: 'JW-1', runId: 'run', assignmentId: 'a', repoId: 'art', targetRef: 'refs/heads/feature', authorityRevision: 4,
      executionEpoch: 3, expectedBefore: { headSha: 'old', baseSha: 'main' }, expectedAfter: { headSha: 'new', baseSha: 'main' } })
    try {
      const original = manager.githubDrafts.revoke.bind(manager.githubDrafts)
      const before = readFileSync(control.file, 'utf8')
      manager.githubDrafts.revoke = async (item: { config: { instanceId: string } }) => {
        await original(item)
        if (item.config.instanceId === 'leaf' && manager.topologyTransitions.has('leaf')) prepare('leaf')
      }
      await expect(update('team', { parent: 'new' })).rejects.toMatchObject({ status: 409, blockers: [expect.objectContaining({ instanceId: 'leaf' })] })
      expect(readFileSync(control.file, 'utf8')).toBe(before)
      expect(manager.instance('team').config.allowedParents).toEqual(['old'])
      expect(manager.topologyTransitions.size).toBe(0)
      const renamed = structuredClone(control.nodes)
      for (const node of renamed) if (['old', 'new', 'team'].includes(node.id)) node.name += '-renamed'
      await control.save({ revision: control.revision, nodes: renamed })
      await ledger.reconcilePendingOperations()
      prepare('other')
      manager.githubDrafts.revoke = original
      const moved = await update('team', { parent: 'new' })
      expect(role('team')).toMatchObject({ parentName: 'new-renamed', topologyRevision: moved.revision, childNodes: [{ id: 'leaf' }] })
      expect(role('old').childNodes).toEqual([])
      expect(manager.instance('team').config.allowedParents).toEqual(['new'])
    } finally { hub.close() }
  })

  it('rejects a changed parent revision after the freeze, restoring the original manager links', async () => {
    const manager = control.manager, revoke = manager.githubDrafts.revoke.bind(manager.githubDrafts)
    const before = readFileSync(control.file, 'utf8')
    manager.githubDrafts.revoke = async (item: { config: { instanceId: string } }) => {
      await revoke(item)
      if (item.config.instanceId === 'old' && manager.topologyTransitions.has('team')) manager.configurationRevision++
    }
    await expect(update('team', { parent: 'new' })).rejects.toMatchObject({ status: 409 })
    expect(manager.instance('team').config.allowedParents).toEqual(['old'])
    expect(manager.topologyTransitions.size).toBe(0)
    expect(readFileSync(control.file, 'utf8')).toBe(before)
  })

  it('checks a descendant’s live repository grant against the new parent without blocking content-only edits', async () => {
    const hub = new SharedTaskStore({ dataRoot: join(directory, 'hub'), tmutil: false })
    try {
      const registry = new RepoRegistry(hub.db)
      registry.upsertProjectRepository({ projectId: 'project', repoId: 'web', alias: 'web', slug: 'example/test' })
      for (const orgId of ['root', 'old', 'leaf', 'new']) registry.setOrgRepoPolicy({
        projectId: 'project', orgId, repoAccessRole: orgId === 'new' ? 'read-verify' : 'branch-write', boundRepoIds: ['web'],
      })
      control.manager.workspaceRuntime = { workspaceHub: hub, repoRegistry: registry,
        externalOperationLedger: new ExternalOperationLedger(hub.db) }
      await update('other', { description: '编辑说明文档' })
      const before = readFileSync(control.file, 'utf8')
      await expect(update('team', { parent: 'new' })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('仓库') })
      expect(readFileSync(control.file, 'utf8')).toBe(before)
      expect(registry.getOrgRepoPolicy('leaf', 'project').repoAccessRole).toBe('branch-write')
    } finally { hub.close() }
  })
})
