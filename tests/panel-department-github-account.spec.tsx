// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { GithubConnectionView } from '../src/app/github-connection.ts'
import type { ParentRepositoryView } from '../src/client/api.ts'
import { DepartmentGithubAccount } from '../src/client/github-connection.tsx'
import { zh } from '../src/client/locales.ts'
import { mountSuperagentSettings, type OrganizationSettingsController } from '../src/client/organization.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { SettingsProvider } from '../src/client/settings-kit.tsx'
import { SourceSettings } from '../src/client/source.tsx'
import { click, field, find, settle, translator, type } from './fixtures/panel.tsx'
import { problemOf, server, usePanelServer } from './fixtures/panel-server.ts'

let root: Root | undefined, host: HTMLElement | undefined
let controller: OrganizationSettingsController | undefined
usePanelServer(() => {
  act(() => { root?.unmount(); controller?.unmount() }); root = undefined; controller = undefined; host?.remove(); host = undefined
})
async function mount(children: ReactNode = <DepartmentGithubAccount />) {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host)
  await act(async () => {
    root?.render(<PanelProvider t={translator(zh)} apiScope={{ base: '/jarvis/api/system/instances/child/superagent', csrf: 'account-csrf' }}>
      <SettingsProvider>{children}</SettingsProvider>
    </PanelProvider>)
  })
  await settle()
}
async function mountOrganization(focusAccount = false, legacyResources = false) {
  const snapshot: ParentRepositoryView = { revision: 3, parent: { id: 'management', name: '管理部', repository: 'group/project' },
    selected: { parentId: 'management', repository: 'group/project', commit: 'a'.repeat(40) } }
  const original = fetch
  const requests: { url: string; method: string; headers: Headers }[] = []
  vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof fetch>) => {
    const [url, init] = args
    const request = { url: String(url), method: init?.method ?? 'GET', headers: new Headers(init?.headers) }
    requests.push(request)
    if (request.url.endsWith('/parent-repository')) return new Response(JSON.stringify(snapshot), { headers: { 'content-type': 'application/json' } })
    return original(...args)
  }))
  host = document.createElement('div'); document.body.append(host)
  const container = host
  await act(async () => {
    controller = mountSuperagentSettings(container, { instanceId: 'department', csrf: 'department-csrf',
      location: legacyResources ? { group: 'resources', ...focusAccount ? { source: 'github' } : {} }
        : { group: focusAccount ? 'source' : 'execution', ...focusAccount ? { source: 'github' } : {} },
      onNavigate: location => controller?.update(location) })
  })
  await settle()
  return requests
}
const account = () => document.querySelector<HTMLElement>('.dt-department-github-account')!
const mutations = () => server.requests.filter(request => request.method !== 'GET')
function visible(element: HTMLElement) {
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    if (getComputedStyle(current).display === 'none') return false
  }
  return true
}

it('keeps the optional department GitHub account folded until the user chooses to configure it', async () => {
  await mount()
  const toggle = find('本部门 GitHub 账号（可选）', '[data-disclosure-row]')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(account().querySelector('input[type="password"]')).toBeNull()
  expect(mutations()).toEqual([])
  await click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(account().querySelector('.dt-github-status')?.textContent).toContain('@agent-bot')
  expect(mutations()).toEqual([])
})

it('requests a Token only when the user explicitly selects that method for an unconfigured department', async () => {
  server.settings.sources.github = { enabled: false, config: { repository: '', cli: '' } }
  server.setup = { ...server.setup, problem: problemOf('repositoryUnset'), accounts: null }
  await mount()
  await click('本部门 GitHub 账号（可选）')
  expect(account().querySelector('.dt-github-connect-form')).toBeNull()
  expect(account().textContent).toContain(zh.githubDepartmentDisabledHint)
  await click(zh.githubReceivingEnable)
  expect(account().querySelector('input[type="password"]')).toBeNull()
  expect(find(zh.githubConnectionExisting, '[role="tab"]').getAttribute('aria-selected')).toBe('true')
  await click(find(zh.githubConnectionToken, '[role="tab"]'))
  expect(field<HTMLInputElement>(zh.githubConnectionTokenLabel).type).toBe('password')
  expect(mutations()).toEqual([])
})

it('preserves account, receiving and advanced drafts when the optional account is folded and reopened', async () => {
  await mount()
  await click('本部门 GitHub 账号（可选）')
  await type(field<HTMLInputElement>(zh.githubDepartmentRepository), 'department/unsaved')
  await click(zh.githubConnectionAdvanced)
  await type(field<HTMLInputElement>(zh.githubConnectionCliLabel), '/department/gh')
  await click('接收仓库里的评论')
  const form = account().querySelector<HTMLFormElement>('.dt-github-connect-form')!
  await click('本部门 GitHub 账号（可选）')
  expect(visible(form)).toBe(false)
  await click('本部门 GitHub 账号（可选）')
  expect(field<HTMLInputElement>(zh.githubDepartmentRepository).value).toBe('department/unsaved')
  expect(field<HTMLInputElement>(zh.githubConnectionCliLabel).value).toBe('/department/gh')
  expect(find('接收仓库里的评论').getAttribute('aria-checked')).toBe('true')
  expect(mutations()).toEqual([])
})

it('keeps department-account credential checks separate from parent-project selection and receiving', async () => {
  await mount()
  await click('本部门 GitHub 账号（可选）')
  expect(account().textContent).toContain('使用上级项目不需要配置本部门 Token')
  expect(account().textContent).toContain('读取、推送和通知访问权限')
  await type(field<HTMLInputElement>('本部门账号使用的仓库'), 'department/notifications')
  await click(find(zh.githubConnectionToken, '[role="tab"]'))
  await type(field<HTMLInputElement>(zh.githubConnectionTokenLabel), 'ghp_department_secret')
  await click('验证并保存本部门账号')
  expect(mutations()).toEqual([{ path: 'github/connection', method: 'POST', body: {
    revision: 0, repository: 'department/notifications', method: 'token', token: 'ghp_department_secret',
  } }])
  expect(field<HTMLInputElement>(zh.githubConnectionTokenLabel).value).toBe('')
  expect(JSON.stringify(Object.values(sessionStorage)) + JSON.stringify(Object.values(localStorage))).not.toContain('ghp_department_secret')
  expect(server.settings.sources.github?.config.repository).toBe('acme/widgets')
})

it('links organization source settings to the single account entry while preserving other source settings', async () => {
  let requested = false
  await mount(<SourceSettings githubAccountLink={<button type="button" onClick={() => { requested = true }}>管理本部门 GitHub 账号</button>} />)
  const github = document.getElementById('dt-source-github')!
  expect(github.querySelector('.dt-github-connect-form')).toBeNull()
  expect(github.querySelector('.dt-github-receiving')).toBeNull()
  expect(document.getElementById('dt-source-feishu')).not.toBeNull()
  await click('管理本部门 GitHub 账号')
  expect(requested).toBe(true)
  expect(mutations()).toEqual([])
})

it('keeps the source focus target unique when resources and engine settings stay mounted together', async () => {
  await mount(<><DepartmentGithubAccount open /><SourceSettings githubAccountLink={<button type="button">管理本部门 GitHub 账号</button>} /></>)
  expect(document.querySelectorAll('#dt-source-github')).toHaveLength(1)
  expect(document.getElementById('dt-source-github')?.querySelector('.dt-github-connect-form')).toBeNull()
})

it('opens the controlled account from the project action and allows its owner to fold it again', async () => {
  function ControlledAccount() {
    const [open, setOpen] = useState(false)
    return <><button type="button" onClick={() => setOpen(true)}>配置账号</button><DepartmentGithubAccount open={open} onOpenChange={setOpen} /></>
  }
  await mount(<ControlledAccount />)
  const toggle = find(zh.githubDepartmentAccountHeading, '[data-disclosure-row]')
  await click('配置账号')
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  await click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
})

it('saves receiving and credentials from the consolidated GitHub Source tab without mixing their scoped APIs', async () => {
  const requests = await mountOrganization(false, true)
  expect(document.querySelector('.dt-project-current h4')?.textContent).toBe('group/project')
  await click(zh.parentRepositoryChange)
  await click(zh.parentRepositoryConfigureOwn)
  const githubCard = () => document.getElementById('dt-source-github')!
  expect(githubCard().closest('[hidden]')).toBeNull()
  await type(field<HTMLInputElement>(zh.githubDepartmentRepository), 'department/notifications')
  await click(find(zh.githubConnectionToken, '[role="tab"]'))
  const password = field<HTMLInputElement>(zh.githubConnectionTokenLabel)
  await type(password, 'ghp_resources_account_secret')
  await click('接收仓库里的新 Issue')
  await click('接收仓库里的评论')
  await click(find(zh.advanced, '#dt-source-github .dt-github-receiving [data-disclosure-row]'))
  await type(field<HTMLInputElement>('轮询间隔 / 秒'), '120')
  await click(find(zh.save, '#dt-source-github .dt-github-receiving button'))
  expect(mutations()).toHaveLength(1)
  expect(mutations()[0]).toMatchObject({ path: 'settings/source:github', method: 'PUT', body: { revision: 0,
    value: { config: { repository: 'acme/widgets', cli: 'gh-agent', observeIssues: true, observeComments: true, pollSeconds: 120 } } } })
  expect(JSON.stringify(mutations()[0])).not.toContain('ghp_resources_account_secret')
  expect(password.value).toBe('ghp_resources_account_secret')
  expect(field<HTMLInputElement>(zh.githubDepartmentRepository).value).toBe('department/notifications')
  await click(zh.githubDepartmentAccountSave)
  expect(mutations()[1]).toEqual({ path: 'github/connection', method: 'POST', body: {
    revision: 1, repository: 'department/notifications', method: 'token', token: 'ghp_resources_account_secret',
  } })
  expect(password.value).toBe('')
  const writes = requests.filter(request => request.method !== 'GET')
  expect(writes.map(request => request.url)).toEqual([
    '/jarvis/api/system/instances/department/superagent/settings/source%3Agithub',
    '/jarvis/api/system/instances/department/superagent/github/connection',
  ])
  expect(writes.every(request => request.headers.get('x-jarvis-csrf') === 'department-csrf')).toBe(true)
  await act(async () => { controller?.update({ group: 'execution' }) }); await settle()
  expect(document.querySelector('[data-settings-group="execution"] .dt-parent-repository')).toBeNull()
  await act(async () => { controller?.update({ group: 'source', source: 'github' }) }); await settle()
  expect(document.querySelector('.dt-project-current h4')?.textContent).toBe('group/project')
})

it('includes account-only repository, Token and CLI edits in the outer dirty guard and clears them on discard', async () => {
  await mountOrganization(true)
  expect(controller?.isDirty()).toBe(false)
  await type(field<HTMLInputElement>(zh.githubDepartmentRepository), 'department/account-only')
  expect(controller?.isDirty()).toBe(true)
  await act(async () => { controller?.discard() }); await settle()
  expect(field<HTMLInputElement>(zh.githubDepartmentRepository).value).toBe('acme/widgets')
  expect(controller?.isDirty()).toBe(false)
  await click(find(zh.githubConnectionToken, '[role="tab"]'))
  const password = field<HTMLInputElement>(zh.githubConnectionTokenLabel)
  await type(password, 'ghp_memory_only_draft')
  expect(controller?.isDirty()).toBe(true)
  expect(JSON.stringify(Object.values(sessionStorage)) + JSON.stringify(Object.values(localStorage))).not.toContain('ghp_memory_only_draft')
  await act(async () => { controller?.discard() }); await settle()
  expect(password.value).toBe('')
  expect(controller?.isDirty()).toBe(false)
  await click(zh.githubConnectionAdvanced)
  await type(field<HTMLInputElement>(zh.githubConnectionCliLabel), '/department/account-cli')
  expect(controller?.isDirty()).toBe(true)
  await act(async () => { controller?.discard() }); await settle()
  expect(field<HTMLInputElement>(zh.githubConnectionCliLabel).value).toBe('')
  expect(controller?.isDirty()).toBe(false)
  expect(mutations()).toEqual([])
})

it('keeps the outer busy guard throughout submission and verification, then clears account drafts after success', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true }); onTestFinished(() => { vi.useRealTimers() })
  const pending = Promise.withResolvers<GithubConnectionView>()
  server.githubConnect = () => pending.promise
  await mountOrganization(true)
  await type(field<HTMLInputElement>(zh.githubDepartmentRepository), 'department/verified')
  await click(zh.githubConnectionAdvanced)
  await type(field<HTMLInputElement>(zh.githubConnectionCliLabel), '/department/verified-gh')
  await click(find(zh.githubConnectionToken, '[role="tab"]'))
  const password = field<HTMLInputElement>(zh.githubConnectionTokenLabel)
  await type(password, 'ghp_pending_only_in_memory')
  await click(zh.githubDepartmentAccountSave)
  try {
    expect(controller?.isBusy()).toBe(true)
    expect(password.value).toBe('')
  } finally {
    server.githubConnection = { available: true, tokenSupported: true, browserSupported: false, cli: '/usr/bin/gh',
      connection: { repository: 'acme/widgets', login: 'agent-bot', managed: false, configured: true },
      job: { id: 'department-verification', status: 'checking', message: 'Checking' } }
    await act(async () => { pending.resolve(server.githubConnection!) }); await settle()
  }
  expect(controller?.isBusy()).toBe(true)
  await act(async () => { controller?.discard() }); await settle()
  expect(field<HTMLInputElement>(zh.githubDepartmentRepository).value).toBe('department/verified')
  server.settings.sources.github = { ...server.settings.sources.github!, config: { ...server.settings.sources.github!.config,
    repository: 'department/verified', cli: '/department/verified-gh' } }
  server.revisions['source:github'] = 1
  server.githubConnection = { ...server.githubConnection!,
    connection: { repository: 'department/verified', login: 'agent-bot', managed: true, configured: true },
    job: { id: 'department-verification', status: 'connected', message: 'Connected' } }
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await settle()
  expect(controller?.isBusy()).toBe(false)
  expect(controller?.isDirty()).toBe(false)
  expect(password.value).toBe('')
  expect(field<HTMLInputElement>(zh.githubConnectionCliLabel).value).toBe('')
  expect(field<HTMLInputElement>(zh.githubDepartmentRepository).value).toBe('department/verified')
})

it('lets departments disable GitHub in Source settings, hiding details while preserving saved repository config', async () => {
  let requested = false
  await mount(<SourceSettings githubAccountLink={<button type="button" onClick={() => { requested = true }}>管理本部门 GitHub 账号</button>} />)
  await click(find('GitHub', '[role="tab"]'))
  const github = document.getElementById('dt-source-github')!
  expect(github.textContent).toContain('管理本部门 GitHub 账号')
  expect(github.textContent).toContain('acme/widgets')
  await click('运行来源：GitHub')
  expect(github.textContent).toContain(zh.githubDepartmentDisabledHint)
  expect([...github.querySelectorAll('button')].some(button => button.textContent === '管理本部门 GitHub 账号')).toBe(false)
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(mutations()).toEqual([{
    path: 'settings/source:github',
    method: 'PUT',
    body: {
      revision: 0,
      value: { enabled: false, config: expect.objectContaining({ repository: 'acme/widgets', cli: 'gh-agent' }) },
    },
  }])
  await click('运行来源：GitHub')
  expect(github.textContent).toContain('管理本部门 GitHub 账号')
  await click('管理本部门 GitHub 账号')
  expect(requested).toBe(true)
})
