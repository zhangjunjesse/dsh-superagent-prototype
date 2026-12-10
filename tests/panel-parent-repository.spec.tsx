// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { ParentRepositoryInput, ParentRepositoryView } from '../src/client/api.ts'
import { App } from '../src/client/app.tsx'
import { en, zh } from '../src/client/locales.ts'
import { mountSuperagentSettings, type OrganizationSettingsController, type OrganizationSettingsLocation } from '../src/client/organization.tsx'
import { click, field, find, settle, text, translator, type } from './fixtures/panel.tsx'
import { server, usePanelServer } from './fixtures/panel-server.ts'

const firstCommit = '1'.repeat(40), nextCommit = '2'.repeat(40)
const saveSchema = z.union([
  z.object({ revision: z.number().int().nonnegative(), parentId: z.string(), repository: z.string() }).strict(),
  z.object({ revision: z.number().int().nonnegative(), parentId: z.null(), repository: z.null() }).strict(),
])
let view: ParentRepositoryView, tip: string
let read: (() => Promise<Response>) | undefined
let save: ((body: ParentRepositoryInput) => Promise<Response>) | undefined
let controller: OrganizationSettingsController | undefined, host: HTMLElement | undefined, standalone: Root | undefined
let requests: { url: string; method: string; body: unknown; headers: Headers }[]
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
function unmount() {
  act(() => { controller?.unmount(); standalone?.unmount() })
  controller = undefined; standalone = undefined; host?.remove(); host = undefined
}
usePanelServer(unmount)
beforeEach(() => {
  view = { revision: 4, parent: { id: 'management', name: '管理部', repository: 'acme/project' }, selected: null }
  tip = firstCommit; read = undefined; save = undefined; requests = []
  server.settings.sources.github = { enabled: true, config: { ...server.settings.sources.github?.config,
    repository: 'child/notifications', cli: '/own/account-gh' } }
  const original = fetch
  vi.stubGlobal('fetch', vi.fn(async (...args: Parameters<typeof fetch>) => {
    const [url, init] = args
    if (!String(url).endsWith('/parent-repository')) return original(...args)
    const method = init?.method ?? 'GET'
    const body: unknown = init?.body === undefined ? undefined : JSON.parse(String(init.body))
    requests.push({ url: String(url), method, body, headers: new Headers(init?.headers) })
    if (method === 'GET') return read ? read() : reply(view)
    expect(method).toBe('PUT')
    const input = saveSchema.parse(body)
    if (save) return save(input)
    if (input.revision !== view.revision) return reply({ error: '上级仓库配置已变化，请重新读取。' }, 409)
    if (input.parentId !== null && (input.parentId !== view.parent?.id || input.repository !== view.parent?.repository)) {
      return reply({ error: '直属上级仓库已变化，请重新读取。' }, 409)
    }
    view = { ...view, revision: view.revision + 1, selected: input.parentId === null ? null
      : { parentId: input.parentId, repository: input.repository, commit: tip } }
    return reply(view)
  }))
})
async function mount(instanceId = 'child', locale: 'zh' | 'en' = 'zh') {
  host = document.createElement('div'); document.body.append(host)
  const container = host
  await act(async () => { controller = mountSuperagentSettings(container, { instanceId, csrf: 'parent-repository-csrf', locale,
    location: { group: 'resources' }, onNavigate: location => controller?.update(location) }) })
  await settle()
}
const region = () => document.querySelector<HTMLElement>('.dt-parent-repository')
const writes = () => requests.filter(request => request.method !== 'GET')
const githubWrites = () => server.requests.filter(request => request.method !== 'GET')
const selected = (parentId = 'management', repository = 'acme/project') => ({ parentId, repository, commit: firstCommit })
async function navigate(group: OrganizationSettingsLocation['group']) {
  await act(async () => { controller?.update({ group }) })
  await settle()
}
async function openChoices() {
  const change = find(zh.parentRepositoryChange)
  if (change.getAttribute('aria-expanded') === 'false') await click(change)
}

it('keeps the active project visible while source choices are folded and lets the user return to its own GitHub project', async () => {
  view.selected = selected()
  await mount()
  expect(region()?.textContent).toContain('acme/project')
  expect(region()?.textContent).toContain('来自上级 · 管理部')
  expect(region()?.textContent).toContain(firstCommit)
  expect(region()?.textContent).toContain('新工单只读使用此版本')
  expect([...region()!.querySelectorAll('button')].some(button => button.textContent === zh.parentRepositoryRemove)).toBe(false)
  const change = find('更改仓库')
  expect(change.getAttribute('aria-expanded')).toBe('false')
  await click(change)
  expect(change.getAttribute('aria-expanded')).toBe('true')
  await click(zh.parentRepositoryRemove)
  expect(region()?.textContent).toContain('child/notifications')
  expect(region()?.textContent).toContain('本部门配置')
  expect(region()?.textContent).toContain('未固定版本')
  expect(region()?.textContent).not.toContain(firstCommit)
  expect(change.getAttribute('aria-expanded')).toBe('false')
  expect(writes()[0]?.body).toEqual({ revision: 4, parentId: null, repository: null })
  expect(githubWrites()).toEqual([])
})

it('uses the applied Worker read permission and opens tools without treating a pending grant as usable', async () => {
  view.selected = selected()
  server.workerCapabilities.applied.tools = ['glob', 'grep']
  server.workerCapabilities.application = { id: 'pending-read', state: 'waiting', savedAt: '2026-11-26T09:00:00Z',
    affected: [], canCancel: true, canRetry: false, canApplyNow: false }
  await mount()
  expect(region()?.textContent).toContain('尚未开启读取权限')
  expect(region()?.textContent).not.toContain('读取工具已开启')
  expect(region()?.textContent).toContain(firstCommit)
  await click('去工具设置')
  expect(document.querySelector('.dt-worker-capabilities')?.closest('[hidden]')).toBeNull()
  expect(document.querySelector('.dt-worker-capabilities')).toBeTruthy()
  expect(writes()).toEqual([])
  expect(githubWrites()).toEqual([])
})

it('keeps read permission unknown while loading and confirms it only from the returned Worker configuration', async () => {
  const pending = Promise.withResolvers<Response>()
  const previous = fetch
  vi.stubGlobal('fetch', vi.fn((...args: Parameters<typeof fetch>) =>
    String(args[0]).endsWith('/worker-capabilities') ? pending.promise : previous(...args)))
  await mount()
  expect(region()?.textContent).toContain(zh.parentRepositoryReadLoading)
  expect(region()?.textContent).not.toContain(zh.parentRepositoryReadAllowed)
  await act(async () => { pending.resolve(reply(server.workerCapabilities)) })
  await settle()
  expect(region()?.textContent).toContain(zh.parentRepositoryReadAllowed)
  expect(writes()).toEqual([])
})

it('shows an unknown permission rather than allowed or denied when the Worker capability request fails', async () => {
  view.selected = selected()
  const previous = fetch
  vi.stubGlobal('fetch', vi.fn((...args: Parameters<typeof fetch>) => String(args[0]).endsWith('/worker-capabilities')
    ? Promise.resolve(reply({ error: '读取 Worker 权限失败。' }, 503)) : previous(...args)))
  await mount()
  expect(region()?.textContent).toContain(zh.parentRepositoryReadUnavailable)
  expect(region()?.textContent).not.toContain(zh.parentRepositoryReadAllowed)
  expect(region()?.textContent).not.toContain(zh.parentRepositoryReadDenied)
  expect(region()?.textContent).toContain(firstCommit)
  await click(zh.parentRepositoryOpenTools)
  expect(document.querySelector('[data-settings-group="execution"]')?.closest('[hidden]')).toBeNull()
  expect(document.querySelector('[data-settings-group="execution"]')).toBeTruthy()
  expect(writes()).toEqual([])
  expect(githubWrites()).toEqual([])
})

it('selects and removes a parent project without requiring an own GitHub repository or token', async () => {
  server.settings.sources.github = { enabled: false, config: { repository: '', cli: '' } }
  await mount()
  expect(region()?.textContent).toContain(zh.parentRepositoryEmpty)
  expect(region()?.textContent).toContain(zh.parentRepositoryNoSource)
  expect(region()?.textContent).not.toContain(zh.parentRepositoryUnfixed)
  expect(document.querySelector('input[type="password"]')).toBeNull()
  await click(zh.parentRepositorySelect)
  expect(region()?.textContent).toContain(firstCommit)
  expect(region()?.textContent).toContain('来自上级 · 管理部')
  expect(writes()[0]?.body).toEqual({ revision: 4, parentId: 'management', repository: 'acme/project' })
  await openChoices()
  await click(zh.parentRepositoryRemoveWithoutOwn)
  expect(region()?.textContent).toContain(zh.parentRepositoryEmpty)
  expect(region()?.textContent).not.toContain(firstCommit)
  expect(writes()[1]?.body).toEqual({ revision: 5, parentId: null, repository: null })
  expect(server.settings.sources.github?.config.repository).toBe('')
  expect(githubWrites()).toEqual([])
})

it('hides the parent project card for a top-level organization without a parent or saved selection', async () => {
  view = { revision: 4, parent: null, selected: null }
  server.settings.sources.github = { enabled: false, config: { repository: '', cli: '' } }
  await mount('root')
  expect(region()).toBeNull()
  expect(document.getElementById('dt-source-github')).toBeTruthy()
  expect(writes()).toEqual([])
  expect(githubWrites()).toEqual([])
})

it('selects a direct parent snapshot through its scoped API while preserving GitHub account and receiving drafts', async () => {
  const original = structuredClone(server.settings)
  await mount()
  expect(region()?.textContent).toContain('管理部')
  expect(region()?.textContent).toContain('acme/project')
  expect(region()?.textContent).toContain(zh.parentRepositoryIdentityHint)
  expect(region()?.closest('[data-settings-group="source"]')).toBeTruthy()
  expect(region()?.closest('#dt-source-github')).toBeNull()
  expect(region()?.closest('form')).toBeNull()
  await openChoices()
  await click(zh.parentRepositoryConfigureOwn)
  await type(field<HTMLInputElement>(zh.githubDepartmentRepository), 'child/unsaved-repository')
  await click(zh.githubConnectionToken)
  await type(field<HTMLInputElement>(zh.githubConnectionTokenLabel), 'ghp_unsubmitted_own_account')
  await click(find('接收仓库里的新 Issue', '[role="switch"]'))
  expect(controller?.isDirty()).toBe(true)
  await click(zh.parentRepositorySelect)
  expect(writes()).toHaveLength(1)
  expect(writes()[0]).toMatchObject({ url: '/jarvis/api/system/instances/child/superagent/parent-repository', method: 'PUT',
    body: { revision: 4, parentId: 'management', repository: 'acme/project' } })
  expect(writes()[0]?.headers.get('x-jarvis-csrf')).toBe('parent-repository-csrf')
  expect(writes()[0]?.headers.get('x-orchestrator-request')).toBe('1')
  expect(region()?.textContent).toContain(firstCommit)
  expect(region()?.textContent).toContain(zh.parentRepositorySaved)
  expect(field<HTMLInputElement>(zh.githubDepartmentRepository).value).toBe('child/unsaved-repository')
  expect(field<HTMLInputElement>(zh.githubConnectionTokenLabel).value).toBe('ghp_unsubmitted_own_account')
  expect(controller?.isDirty()).toBe(true)
  await navigate('execution')
  expect(document.querySelector('[data-settings-group="execution"] .dt-parent-repository')).toBeNull()
  await navigate('source')
  expect(field<HTMLInputElement>(zh.githubDepartmentRepository).value).toBe('child/unsaved-repository')
  expect(field<HTMLInputElement>(zh.githubConnectionTokenLabel).value).toBe('ghp_unsubmitted_own_account')
  expect(controller?.isDirty()).toBe(true)
  expect(server.settings).toEqual(original)
  expect(githubWrites()).toEqual([])
})

it('keeps a saved commit through reload and navigation, refreshes it only on an explicit action, and removes only the project selection', async () => {
  view.selected = selected()
  await mount()
  expect(region()?.textContent).toContain(firstCommit)
  expect(writes()).toEqual([])
  tip = nextCommit
  await click(zh.parentRepositoryReload)
  expect(region()?.textContent).toContain(firstCommit)
  expect(region()?.textContent).not.toContain(nextCommit)
  expect(writes()).toEqual([])
  await click(zh.parentRepositoryRefresh)
  expect(region()?.textContent).toContain(nextCommit)
  expect(writes()[0]?.body).toEqual({ revision: 4, parentId: 'management', repository: 'acme/project' })
  await navigate('execution')
  await navigate('source')
  expect(region()?.textContent).toContain(nextCommit)
  expect(writes()).toHaveLength(1)
  unmount(); await mount()
  expect(region()?.textContent).toContain(nextCommit)
  await openChoices(); await click(zh.parentRepositoryRemove)
  expect(writes()[1]?.body).toEqual({ revision: 5, parentId: null, repository: null })
  expect(region()?.textContent).toContain('child/notifications')
  expect(region()?.textContent).toContain(zh.parentRepositoryOwn)
  expect(region()?.textContent).not.toContain(nextCommit)
  expect(githubWrites()).toEqual([])
})

it('shows a missing parent repository without pretending it is selectable or changing the GitHub connection', async () => {
  view.parent = { id: 'management', name: '管理部', repository: null }
  await mount()
  expect(region()?.textContent).toContain(zh.parentRepositoryUnset)
  expect(find(zh.parentRepositorySelect)).toHaveProperty('disabled', true)
  await click(zh.parentRepositorySelect)
  expect(writes()).toEqual([])
  expect(githubWrites()).toEqual([])
  await openChoices(); await click(zh.parentRepositoryConfigureOwn)
  expect(field<HTMLInputElement>(zh.githubDepartmentRepository).value).toBe('child/notifications')
})

it('distinguishes an unreadable parent connection from a parent that has no repository configured', async () => {
  view.parent = { id: 'management', name: '管理部', repository: null, unavailable: true }
  await mount()
  expect(region()?.textContent).toContain(zh.parentRepositoryUnavailable)
  expect(region()?.textContent).not.toContain(zh.parentRepositoryUnset)
  expect(region()?.textContent).toContain('child/notifications')
  expect(find(zh.parentRepositorySelect)).toHaveProperty('disabled', true)
  expect(writes()).toEqual([])
})

it('reports failed reads, retries only when requested, and never turns a retry into selection', async () => {
  read = async () => reply({ error: '无法读取直属上级仓库。' }, 503)
  await mount()
  expect(region()?.querySelector('[role="alert"]')?.textContent).toBe('无法读取直属上级仓库。')
  expect(requests).toHaveLength(1)
  expect(find(zh.parentRepositorySelect)).toHaveProperty('disabled', true)
  read = undefined
  await click(zh.parentRepositoryReload)
  expect(region()?.querySelector('[role="alert"]')).toBeNull()
  expect(region()?.textContent).toContain('acme/project')
  expect(find(zh.parentRepositorySelect)).toHaveProperty('disabled', false)
  expect(writes()).toEqual([])
})

it('lets an existing selection be removed when the current parent repository is temporarily unreadable', async () => {
  view.parent = { id: 'management', name: '管理部', repository: selected().repository, unavailable: true }
  view.selected = selected()
  await mount()
  expect(region()?.textContent).toContain(zh.parentRepositoryUnavailable)
  expect(region()?.textContent).toContain(firstCommit)
  expect(region()?.textContent).not.toContain(zh.parentRepositoryChanged)
  expect(region()?.textContent).not.toContain(zh.parentRepositoryExpired)
  expect(find(zh.parentRepositoryRefresh)).toHaveProperty('disabled', true)
  await openChoices()
  expect(find(zh.parentRepositoryRemove)).toHaveProperty('disabled', false)
  await click(zh.parentRepositoryRemove)
  expect(writes()[0]?.body).toEqual({ revision: 4, parentId: null, repository: null })
  expect(region()?.textContent).toContain('child/notifications')
  expect(region()?.textContent).toContain(zh.parentRepositoryOwn)
  expect(region()?.textContent).toContain(zh.parentRepositoryUnavailable)
  expect(githubWrites()).toEqual([])
})

it('retains the previous snapshot after a refused save and requires reloading before another explicit attempt', async () => {
  view.selected = selected()
  await mount()
  save = async () => reply({ error: '配置版本已变化，请重新读取。' }, 409)
  await click(zh.parentRepositoryRefresh)
  expect(region()?.querySelector('[role="alert"]')?.textContent).toBe('配置版本已变化，请重新读取。')
  expect(region()?.textContent).toContain(firstCommit)
  expect(find(zh.parentRepositoryRefresh)).toHaveProperty('disabled', true)
  await openChoices()
  expect(find(zh.parentRepositoryRemove)).toHaveProperty('disabled', true)
  view = { ...view, revision: 8, parent: { id: 'management', name: '管理部', repository: 'acme/new-project' } }
  save = undefined; tip = nextCommit
  await click(zh.parentRepositoryReload)
  expect(writes()).toHaveLength(1)
  expect(region()?.textContent).toContain(firstCommit)
  expect(region()?.textContent).toContain(zh.parentRepositoryChanged)
  expect(region()?.textContent).not.toContain(zh.parentRepositoryExpired)
  await click(zh.parentRepositoryReplace)
  expect(writes()[1]?.body).toEqual({ revision: 8, parentId: 'management', repository: 'acme/new-project' })
  expect(region()?.textContent).toContain(nextCommit)
  expect(region()?.textContent).not.toContain(zh.parentRepositoryChanged)
  expect(githubWrites()).toEqual([])
})

it('explains an unconfirmed update and preserves the last confirmed project until a fresh read succeeds', async () => {
  view.selected = selected()
  await mount()
  save = async () => reply({ error: '上级仓库暂时无法连接。' }, 503)
  await click(zh.parentRepositoryRefresh)
  expect(region()?.textContent).toContain('更新失败')
  expect(region()?.textContent).toContain('仍显示上次确认的版本，请重新读取核对后再试。')
  expect(region()?.querySelector('[role="alert"]')?.textContent).toBe('上级仓库暂时无法连接。')
  expect(region()?.textContent).toContain('acme/project')
  expect(region()?.textContent).toContain(firstCommit)
  expect(find(zh.parentRepositoryRefresh)).toHaveProperty('disabled', true)
  expect(find(zh.parentRepositoryReload).textContent).toContain(zh.parentRepositoryReload)
  save = undefined
  await click(zh.parentRepositoryReload)
  expect(region()?.querySelector('[role="alert"]')).toBeNull()
  expect(find(zh.parentRepositoryRefresh)).toHaveProperty('disabled', false)
  expect(writes()).toHaveLength(1)
})

it('locks repeated actions and settings navigation during a save and releases the existing busy guard afterwards', async () => {
  const pending = Promise.withResolvers<Response>()
  save = () => pending.promise
  server.workerCapabilities.applied.tools = ['glob', 'grep']
  await mount()
  await click(zh.parentRepositorySelect)
  expect(controller?.isBusy()).toBe(true)
  expect(region()?.getAttribute('aria-busy')).toBe('true')
  expect(find(zh.parentRepositorySelect)).toHaveProperty('disabled', true)
  expect(find(zh.parentRepositoryReload)).toHaveProperty('disabled', true)
  await click(zh.parentRepositorySelect)
  expect(find(zh.parentRepositoryOpenTools)).toHaveProperty('disabled', true)
  await click(zh.parentRepositoryOpenTools)
  await click(find(zh['settingsGroup.execution'], '.dt-settings-link'))
  expect(region()?.closest('[hidden]')).toBeNull()
  expect(document.querySelector('[data-settings-group="execution"]')).toBeNull()
  expect(writes()).toHaveLength(1)
  await act(async () => { pending.resolve(reply({ ...view, revision: 5, selected: selected() })) })
  await settle()
  expect(controller?.isBusy()).toBe(false)
  expect(region()?.textContent).toContain(firstCommit)
  expect(find(zh.parentRepositoryRefresh)).toHaveProperty('disabled', false)
  expect(githubWrites()).toEqual([])
})

it('marks an old parent selection as expired for new tasks and replaces it only with the current direct parent', async () => {
  view = { revision: 7, parent: { id: 'new-parent', name: '新管理部', repository: 'acme/current' }, selected: selected('old-parent') }
  await mount()
  expect(region()?.textContent).toContain(zh.parentRepositoryExpiredTitle)
  expect(region()?.textContent).toContain(zh.parentRepositoryExpired)
  expect(region()?.textContent).toContain(firstCommit)
  expect(writes()).toEqual([])
  await click(zh.parentRepositoryReplace)
  expect(writes()[0]?.body).toEqual({ revision: 7, parentId: 'new-parent', repository: 'acme/current' })
  expect(region()?.textContent).not.toContain(zh.parentRepositoryExpired)
  expect(githubWrites()).toEqual([])
})

it('shows the root project from its own saved GitHub settings without claiming a fixed task version', async () => {
  view = { revision: 4, parent: null, selected: null }
  await mount('root')
  expect(region()?.getAttribute('aria-label')).toBe('项目仓库')
  expect(region()?.textContent).toContain('child/notifications')
  expect(region()?.textContent).toContain('本部门配置')
  expect(region()?.textContent).toContain('未固定版本')
  expect(region()?.textContent).not.toContain(firstCommit)
  expect(requests[0]?.url).toBe('/jarvis/api/system/instances/root/superagent/parent-repository')
  expect(writes()).toEqual([])
})

it('lets root remove an expired saved choice while keeping its own project visible', async () => {
  view = { revision: 4, parent: null, selected: selected('old-parent') }
  await mount('root')
  expect(region()?.textContent).toContain(zh.parentRepositoryExpired)
  await openChoices()
  expect(find(zh.parentRepositoryReplace)).toHaveProperty('disabled', true)
  await click(zh.parentRepositoryRemove)
  expect(writes()[0]?.body).toEqual({ revision: 4, parentId: null, repository: null })
  expect(region()?.textContent).toContain('child/notifications')
  expect(text()).toContain(zh.parentRepositoryRemoved)
  expect(githubWrites()).toEqual([])
})

it('rejects an incomplete snapshot response and recovers through a read without offering an unverified version', async () => {
  read = async () => reply({ ...view, selected: { ...selected(), commit: 'latest' } })
  await mount()
  expect(region()?.querySelector('[role="alert"]')?.textContent).toBe(zh.parentRepositoryInvalid)
  expect(region()?.textContent).not.toContain('latest')
  expect(find(zh.parentRepositorySelect)).toHaveProperty('disabled', true)
  read = undefined
  await click(zh.parentRepositoryReload)
  expect(region()?.querySelector('[role="alert"]')).toBeNull()
  expect(writes()).toEqual([])
})

it.each([
  { name: 'null', response: null },
  { name: 'array', response: [] },
  { name: 'empty object', response: {} },
  { name: 'negative revision', response: { revision: -1, parent: null, selected: null } },
  { name: 'fractional revision', response: { revision: 1.5, parent: null, selected: null } },
  { name: 'invalid parent repository', response: { revision: 1, parent: { id: 'management', name: '管理部', repository: 42 }, selected: null } },
  { name: 'empty selected repository', response: { revision: 1, parent: null, selected: { parentId: 'management', repository: '', commit: firstCommit } } },
])('shows a retryable error for a malformed project response: $name', async ({ response }) => {
  read = async () => reply(response)
  await mount()
  expect(region()?.querySelector('[role="alert"]')?.textContent).toBe(zh.parentRepositoryInvalid)
  expect(find(zh.parentRepositorySelect)).toHaveProperty('disabled', true)
  expect(writes()).toEqual([])
})

it('keeps the original standalone source settings independent of the organization project reference', async () => {
  host = document.createElement('div'); document.body.append(host)
  const container = host
  sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route: { page: 'settings', query: { group: 'source' } }, stack: [] }))
  await act(async () => { standalone = createRoot(container); standalone.render(<App t={translator(zh)} openSession={async () => {}}
    deploymentForm={undefined} />) })
  await settle()
  expect(document.querySelector('#dt-source-github')).toBeTruthy()
  expect(region()).toBeNull()
  expect(requests).toEqual([])
})

it('renders the same fixed-version and identity boundaries in English', async () => {
  view.selected = selected()
  await mount('child', 'en')
  expect(region()?.getAttribute('aria-label')).toBe(en.parentRepositoryHeading)
  expect(region()?.textContent).toContain(en.parentRepositoryIdentityHint)
  expect(region()?.textContent).toContain(firstCommit)
  expect(find(en.parentRepositoryRefresh)).toBeTruthy()
  await click(en.parentRepositoryChange)
  expect(find(en.parentRepositoryRemove).closest('form')).toBeNull()
  expect(writes()).toEqual([])
})

it('hides a disabled organization GitHub repository from the project repository card', async () => {
  server.settings.sources.github = { enabled: false, config: { repository: 'child/hidden-repo', cli: '/own/gh' } }
  await mount()
  expect(region()?.textContent).not.toContain('child/hidden-repo')
  expect(region()?.textContent).toContain(zh.parentRepositoryEmpty)
  expect(region()?.textContent).toContain(zh.parentRepositoryNoSource)
})
