/** Standalone browser entry for an organization's complete original Superagent settings. */
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { caller, usePoll } from './api.ts'
import { Button } from './controls.tsx'
import { DepartmentGithubAccount } from './github-connection.tsx'
import { zh, en } from './locales.ts'
import { PanelProvider, usePanel, usePanelData, type DraftActivity } from './provider.tsx'
import { SETTINGS_GROUPS, type Route, type SettingsGroup } from './route.ts'
import { SettingsPage } from './settings.tsx'
import { ModelPickerContext, SettingsProvider, useSettings, type MountModelPicker } from './settings-kit.tsx'
import type { T } from './text.ts'
import { LoadState, SessionButton } from './widgets.tsx'
import { WorkerCapabilities } from './worker-capabilities.tsx'
import { ParentRepository } from './parent-repository.tsx'

export interface OrganizationSettingsLocation { group: SettingsGroup | 'resources'; source?: string; version?: string }
export interface OrganizationSettingsOptions {
  instanceId: string; csrf: string; location: OrganizationSettingsLocation
  onNavigate: (location: OrganizationSettingsLocation) => void
  onDraftStateChange?: (activity: { dirty: boolean; busy: boolean }) => void
  openSession?: (id: string) => Promise<void>; locale?: 'zh' | 'en'
  mountModelPicker?: MountModelPicker
}
export interface OrganizationSettingsController {
  update: (location: OrganizationSettingsLocation) => void
  isDirty: () => boolean; isBusy: () => boolean; discard: () => void; unmount: () => void
}

type ChangeLocation = OrganizationSettingsOptions['onNavigate']

function OrganizationProject({ onNavigate, openAccount }: { onNavigate: ChangeLocation; openAccount: () => void }) {
  const { call } = usePanel()
  const { restarts } = usePanelData()
  const { settings } = useSettings()
  const { data, error } = usePoll(() => call('GET worker-capabilities'), [call, restarts], 30_000)
  const readAccess = error ? 'unavailable' : !data ? 'loading' : data.applied.tools.includes('read') ? 'allowed' : 'denied'
  const ownRepository = settings.sources.find(source => source.id === 'github')?.value.config.repository
  return <ParentRepository ownRepository={typeof ownRepository === 'string' ? ownRepository.trim() || null : null}
    readAccess={readAccess} onOpenConnection={openAccount} onOpenTools={() => onNavigate({ group: 'execution' })} />
}

function OrganizationResources({ visible, focusAccount, onNavigate }: { visible: boolean; focusAccount: boolean; onNavigate: ChangeLocation }) {
  const { t } = usePanel()
  const [accountOpen, setAccountOpen] = useState(focusAccount)
  const account = useRef<HTMLDivElement>(null)
  const openConnection = () => {
    setAccountOpen(true)
    account.current?.scrollIntoView?.({ block: 'nearest' })
    account.current?.querySelector<HTMLElement>('[aria-expanded]')?.focus({ preventScroll: true })
  }
  useEffect(() => { if (focusAccount) openConnection() }, [focusAccount])
  return <div className="dt-form dt-organization-resources">
    {visible && <OrganizationProject onNavigate={onNavigate} openAccount={openConnection} />}
    <div ref={account}><DepartmentGithubAccount open={accountOpen} onOpenChange={setAccountOpen} /></div>
    <div><Button onClick={() => onNavigate({ group: 'source' })}>{t('resourcesTaskSources')}</Button></div>
  </div>
}

function OrganizationPage({ location, onNavigate }: { location: OrganizationSettingsLocation; onNavigate: ChangeLocation }) {
  const { t } = usePanel()
  const { state, error, reload } = usePanelData()
  const resources = location.group === 'resources'
  // Keep visited editors mounted within this organization so switching tabs preserves unsaved account and engine edits.
  const [visitedResources, setVisitedResources] = useState(resources)
  const [lastEngineGroup, setLastEngineGroup] = useState<SettingsGroup | null>(location.group === 'resources' ? null : location.group)
  if (resources && !visitedResources) setVisitedResources(true)
  if (location.group !== 'resources' && location.group !== lastEngineGroup) setLastEngineGroup(location.group)
  if (!state) return <><LoadState error={error} loading />{error && <Button onClick={() => { void reload() }}>{t('engineRetry')}</Button>}</>
  return <>{error && <LoadState error={error} loading={false} />}
    {visitedResources && <div hidden={!resources}><SettingsProvider>
      <OrganizationResources visible={resources} onNavigate={onNavigate} focusAccount={resources && location.source === 'github'} />
    </SettingsProvider></div>}
    {lastEngineGroup && <div hidden={resources}>
      <div className="dt-actions dt-organization-actions"><SessionButton sessionId={state.masterId} label={t('openMaster')} /></div>
      <SettingsPage group={lastEngineGroup} query={resources ? {} : location} state={state} deploymentForm={undefined} machineApi
        keepMounted executionAddon={<WorkerCapabilities />} githubAccountLink={<Button onClick={() => onNavigate({ group: 'resources', source: 'github' })}>{t('resourcesOpenGithubAccount')}</Button>} />
    </div>}</>
}

/** The scope and CSRF token are copied at mount; an existing controller cannot be redirected into another organization. */
export function mountSuperagentSettings(container: HTMLElement, options: OrganizationSettingsOptions): OrganizationSettingsController {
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
  const changeLocation: ChangeLocation = location => { if (!activity.busy) options.onNavigate(location) }
  const navigate = (route: Route) => {
    if (activity.busy) return
    if (route.page === 'settings') changeLocation({ ...route.query })
    else throw new Error(t('engineSettingsOnly'))
  }
  const render = (location: OrganizationSettingsLocation) => {
    if (!mounted || location.group !== 'resources' && !SETTINGS_GROUPS.includes(location.group)) return
    root.render(<PanelProvider t={t} apiScope={apiScope} navigate={navigate} openSession={openSession} portalRoot={portals}
      onDraftStateChange={changed}><ModelPickerContext.Provider value={options.mountModelPicker}>
        <OrganizationPage location={{ ...location }} onNavigate={changeLocation} />
      </ModelPickerContext.Provider></PanelProvider>)
  }
  render(options.location)
  return { update: render, isDirty: () => activity.dirty, isBusy: () => activity.busy,
    discard: () => { if (!activity.busy) activity.discard() }, unmount: () => {
      if (!mounted) return
      mounted = false; root.unmount(); portals.remove(); container.replaceChildren(); container.classList.remove('superagent-organization')
    } }
}
