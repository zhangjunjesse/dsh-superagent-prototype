/** Standalone browser entry for an organization's complete original Superagent settings. */
import { useCallback, useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { WorkerCapabilitiesView } from '../app/api.ts'
import { caller, usePoll } from './api.ts'
import { Button } from './controls.tsx'
import { zh, en } from './locales.ts'
import { PanelProvider, usePanel, usePanelData, type DraftActivity, type SettingsChangeEvent } from './provider.tsx'
import { SETTINGS_GROUPS, type Route, type SettingsGroup } from './route.ts'
import { SettingsPage } from './settings.tsx'
import { ModelPickerContext, SettingsProvider, useSettings, type MountModelPicker } from './settings-kit.tsx'
import { RouterModelSettings } from './eval.tsx'
import type { T } from './text.ts'
import { LoadState, SessionButton } from './widgets.tsx'
import { WorkerCapabilities } from './worker-capabilities.tsx'
import { ParentRepository } from './parent-repository.tsx'

export interface OrganizationSettingsLocation { group: SettingsGroup | 'resources'; source?: string; version?: string }
export interface OrganizationSettingsOptions {
  instanceId: string; csrf: string; location: OrganizationSettingsLocation
  onNavigate: (location: OrganizationSettingsLocation) => void
  onDraftStateChange?: (activity: { dirty: boolean; busy: boolean }) => void
  onSettingsChanged?: (event: SettingsChangeEvent) => void
  openSession?: (id: string) => Promise<void>; locale?: 'zh' | 'en'
  mountModelPicker?: MountModelPicker
}
export interface OrganizationSettingsController {
  update: (location: OrganizationSettingsLocation) => void
  isDirty: () => boolean; isBusy: () => boolean; discard: () => void; unmount: () => void
}

export type RouterModelOptions = Omit<OrganizationSettingsOptions, 'location' | 'onNavigate'>
export type RouterModelController = Omit<OrganizationSettingsController, 'update'>

type ChangeLocation = OrganizationSettingsOptions['onNavigate']

function normalizeLocation(location: OrganizationSettingsLocation): { group: SettingsGroup; source?: string; version?: string } {
  if (location.group !== 'resources') return { group: location.group, ...location.source !== undefined ? { source: location.source } : {},
    ...location.version !== undefined ? { version: location.version } : {} }
  return { group: 'source', source: location.source ?? 'github', ...location.version !== undefined ? { version: location.version } : {} }
}

type SharedCapabilities = { data: WorkerCapabilitiesView | undefined; error: Error | undefined; reload: () => Promise<void> }

function CapabilitiesPoller({ onUpdate }: { onUpdate: (value: SharedCapabilities) => void }) {
  const { call } = usePanel()
  const { restarts } = usePanelData()
  const result = usePoll(() => call('GET worker-capabilities'), [call, restarts])
  useEffect(() => { onUpdate({ data: result.data, error: result.error, reload: result.reload }) },
    [onUpdate, result.data, result.error, result.reload])
  return null
}

function OrganizationGithubAddonView({ capabilities, onNavigate }: {
  capabilities: SharedCapabilities; onNavigate: ChangeLocation
}) {
  const { settings } = useSettings()
  const readAccess = capabilities.error ? 'unavailable' : !capabilities.data ? 'loading'
    : capabilities.data.applied.tools.includes('read') ? 'allowed' : 'denied'
  const githubSource = settings.sources.find(source => source.id === 'github')
  const ownRepository = githubSource?.value.enabled ? githubSource.value.config.repository : ''
  return <ParentRepository hideWhenNoParent
    ownRepository={typeof ownRepository === 'string' ? ownRepository.trim() || null : null}
    readAccess={readAccess}
    onOpenConnection={() => {
      onNavigate({ group: 'source', source: 'github' })
      document.getElementById('dt-source-github')?.scrollIntoView?.({ block: 'start' })
    }}
    onOpenTools={() => {
      onNavigate({ group: 'execution' })
      document.querySelector('.dt-worker-capabilities')?.scrollIntoView?.({ block: 'start' })
    }} />
}

function PolledOrganizationGithubAddon({ onNavigate }: { onNavigate: ChangeLocation }) {
  const { call } = usePanel()
  const { restarts } = usePanelData()
  const polled = usePoll(() => call('GET worker-capabilities'), [call, restarts])
  return <OrganizationGithubAddonView capabilities={polled} onNavigate={onNavigate} />
}

function OrganizationGithubAddon({ capabilities, onNavigate }: {
  capabilities: SharedCapabilities | undefined; onNavigate: ChangeLocation
}) {
  return capabilities
    ? <OrganizationGithubAddonView capabilities={capabilities} onNavigate={onNavigate} />
    : <PolledOrganizationGithubAddon onNavigate={onNavigate} />
}

function OrganizationPage({ location, onNavigate, instanceId }: { location: OrganizationSettingsLocation | undefined; onNavigate: ChangeLocation; instanceId: string }) {
  const { t } = usePanel()
  const { state, error, reload } = usePanelData()
  const normalized = location && normalizeLocation(location)
  const needsCapabilities = normalized?.group === 'source' || normalized?.group === 'execution'
  const [capabilitiesActive, setCapabilitiesActive] = useState(needsCapabilities)
  if (needsCapabilities && !capabilitiesActive) setCapabilitiesActive(true)
  const [capabilities, setCapabilities] = useState<SharedCapabilities>()
  const handleCapabilities = useCallback((next: SharedCapabilities) => { setCapabilities(next) }, [])
  if (!state) return <><LoadState error={error} loading />{error && <Button onClick={() => { void reload() }}>{t('engineRetry')}</Button>}</>
  // Scope drafts only after the real master identity is known, including on a cold management start.
  if (!normalized) return <SettingsProvider><RouterModelSettings instanceId={instanceId} /></SettingsProvider>
  return <>{capabilitiesActive && <CapabilitiesPoller onUpdate={handleCapabilities} />}
    {error && <LoadState error={error} loading={false} />}
    <div className="dt-actions dt-organization-actions"><SessionButton sessionId={state.masterId} label={t('openMaster')} /></div>
    <SettingsPage group={normalized.group} query={normalized} state={state} deploymentForm={undefined} machineApi
      keepMounted githubDepartment routerModelHref={`#settings/organization/${encodeURIComponent(instanceId)}/organization?focus=router`}
      githubAddon={<OrganizationGithubAddon capabilities={capabilities} onNavigate={onNavigate} />}
      executionAddon={<WorkerCapabilities shared={capabilities} />} /></>
}

/** The scope and CSRF token are copied at mount; an existing controller cannot be redirected into another organization. */
function mountOrganizationPanel(container: HTMLElement, options: OrganizationSettingsOptions | RouterModelOptions): OrganizationSettingsController {
  if (!options.instanceId || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(options.instanceId)) throw new Error('Invalid organization identity')
  const instanceId = options.instanceId
  const apiScope = { base: `/jarvis/api/system/instances/${encodeURIComponent(instanceId)}/superagent`, csrf: options.csrf }
  // Validate before mounting, so a malformed target never leaves an unusable React root.
  caller(() => { throw new Error('Only validating the API scope') }, apiScope)
  const dictionary = options.locale === 'en' ? en : zh
  const t = ((key: keyof typeof dictionary, params?: Record<string, unknown>) => {
    const template = dictionary[key] ?? key
    return params ? template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match) : template
  }) as T
  const content = document.createElement('div'), portals = document.createElement('div')
  content.className = 'dt-organization-content'; portals.className = 'superagent-organization dt-organization-portals'
  container.classList.add('superagent-organization')
  container.replaceChildren(content)
  // Body-level portals retain the original viewport focus/mask behavior outside the engine's scrolling query container.
  document.body.append(portals)
  const root = createRoot(content)
  let mounted = true, activity: DraftActivity = { dirty: false, busy: false, discard: () => {} }
  const changed = (value: DraftActivity) => { activity = value; if (mounted) options.onDraftStateChange?.(value) }
  const openSession = options.openSession ?? (async (id: string) => { throw new Error(t('engineSessionUnavailable', { id })) })
  const changeLocation: ChangeLocation = location => { if (!activity.busy && 'onNavigate' in options) options.onNavigate(location) }
  const navigate = (route: Route) => {
    if (activity.busy) return
    if (route.page === 'settings') changeLocation({ ...route.query })
    else throw new Error(t('engineSettingsOnly'))
  }
  const render = (location: OrganizationSettingsLocation | undefined) => {
    if (!mounted || location && location.group !== 'resources' && !SETTINGS_GROUPS.includes(location.group)) return
    root.render(<PanelProvider t={t} apiScope={apiScope} navigate={navigate} openSession={openSession} portalRoot={portals}
      onDraftStateChange={changed} onSettingsChanged={options.onSettingsChanged}><ModelPickerContext.Provider value={options.mountModelPicker}>
        <OrganizationPage instanceId={instanceId} location={location && { ...location }} onNavigate={changeLocation} />
      </ModelPickerContext.Provider></PanelProvider>)
  }
  render('location' in options ? options.location : undefined)
  return { update: render, isDirty: () => activity.dirty, isBusy: () => activity.busy,
    discard: () => { if (!activity.busy) flushSync(() => activity.discard()) }, unmount: () => {
      if (!mounted) return
      mounted = false; root.unmount(); portals.remove(); container.replaceChildren(); container.classList.remove('superagent-organization')
    } }
}

export function mountSuperagentSettings(container: HTMLElement, options: OrganizationSettingsOptions): OrganizationSettingsController {
  return mountOrganizationPanel(container, options)
}

/** The focused editor uses the same immutable management endpoint and revision checks as the full panel. */
export function mountSuperagentRouterModel(container: HTMLElement, options: RouterModelOptions): RouterModelController {
  return mountOrganizationPanel(container, options)
}
