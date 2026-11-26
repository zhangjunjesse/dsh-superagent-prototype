// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { ParentRepositoryInput, ParentRepositoryView } from '../src/client/api.ts'
import { App } from '../src/client/app.tsx'
import { en, zh } from '../src/client/locales.ts'
import { mountSuperagentSettings, type OrganizationSettingsController } from '../src/client/organization.tsx'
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
  server.settings.sources.github = { enabled: false, config: { ...server.settings.sources.github?.config,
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
    location: { group: 'source' }, onNavigate: location => controller?.update(location) }) })
  await settle()
}
const region = () => document.querySelector<HTMLElement>('.dt-parent-repository')
const writes = () => requests.filter(request => request.method !== 'GET')
const githubWrites = () => server.requests.filter(request => request.method !== 'GET')
const selected = (parentId = 'management', repository = 'acme/project') => ({ parentId, repository, commit: firstCommit })

it('selects a direct parent snapshot through its scoped API while preserving GitHub account and receiving drafts', async () => {
  const original = structuredClone(server.settings)
  await mount()
  expect(region()?.textContent).toContain('管理部')
  expect(region()?.textContent).toContain('acme/project')
  expect(region()?.textContent).toContain(zh.parentRepositoryIdentityHint)
  expect(region()?.closest('#dt-source-github')).toBeTruthy()
  expect(region()?.closest('form')).toBeNull()
  await type(field<HTMLInputElement>(zh.githubConnectionRepository), 'child/unsaved-repository')
  await click(zh.githubConnectionToken)
  await type(field<HTMLInputElement>(zh.githubConnectionTokenLabel), 'ghp_unsubmitted_own_account')
  await click(find(zh.githubReceivingEnable, '[role="switch"]'))
  expect(controller?.isDirty()).toBe(true)
  await click(zh.parentRepositorySelect)
  expect(writes()).toHaveLength(1)
  expect(writes()[0]).toMatchObject({ url: '/jarvis/api/system/instances/child/superagent/parent-repository', method: 'PUT',
    body: { revision: 4, parentId: 'management', repository: 'acme/project' } })
  expect(writes()[0]?.headers.get('x-jarvis-csrf')).toBe('parent-repository-csrf')
  expect(writes()[0]?.headers.get('x-orchestrator-request')).toBe('1')
  expect(region()?.textContent).toContain(firstCommit)
  expect(region()?.textContent).toContain(zh.parentRepositorySaved)
  expect(field<HTMLInputElement>(zh.githubConnectionRepository).value).toBe('child/unsaved-repository')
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
  await click(find(zh['settingsGroup.execution'], '.dt-settings-link'))
  await click(find(zh['settingsGroup.source'], '.dt-settings-link'))
  expect(region()?.textContent).toContain(nextCommit)
  expect(writes()).toHaveLength(1)
  unmount(); await mount()
  expect(region()?.textContent).toContain(nextCommit)
  await click(zh.parentRepositoryRemove)
  expect(writes()[1]?.body).toEqual({ revision: 5, parentId: null, repository: null })
  expect(region()?.textContent).toContain(zh.parentRepositoryNotSelected)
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
  expect(field<HTMLInputElement>(zh.githubConnectionRepository).value).toBe('child/notifications')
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
  expect(find(zh.parentRepositoryRemove)).toHaveProperty('disabled', false)
  await click(zh.parentRepositoryRemove)
  expect(writes()[0]?.body).toEqual({ revision: 4, parentId: null, repository: null })
  expect(region()?.textContent).toContain(zh.parentRepositoryNotSelected)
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

it('locks repeated actions and settings navigation during a save and releases the existing busy guard afterwards', async () => {
  const pending = Promise.withResolvers<Response>()
  save = () => pending.promise
  await mount()
  await click(zh.parentRepositorySelect)
  expect(controller?.isBusy()).toBe(true)
  expect(region()?.getAttribute('aria-busy')).toBe('true')
  expect(find(zh.parentRepositorySelect)).toHaveProperty('disabled', true)
  expect(find(zh.parentRepositoryReload)).toHaveProperty('disabled', true)
  await click(zh.parentRepositorySelect)
  await click(find(zh['settingsGroup.execution'], '.dt-settings-link'))
  expect(document.querySelector('[data-settings-group="source"]')).toHaveProperty('hidden', false)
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

it('hides an empty root selection but lets root remove an expired saved choice', async () => {
  view = { revision: 4, parent: null, selected: null }
  await mount('root')
  expect(region()).toBeNull()
  expect(requests[0]?.url).toBe('/jarvis/api/system/instances/root/superagent/parent-repository')
  unmount(); view = { ...view, selected: selected('old-parent') }
  await mount('root')
  expect(region()?.textContent).toContain(zh.parentRepositoryExpired)
  expect(find(zh.parentRepositoryReplace)).toHaveProperty('disabled', true)
  await click(zh.parentRepositoryRemove)
  expect(writes()[0]?.body).toEqual({ revision: 4, parentId: null, repository: null })
  expect(region()).toBeNull()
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
  expect(find(en.parentRepositoryRemove).closest('form')).toBeNull()
  expect(writes()).toEqual([])
})
