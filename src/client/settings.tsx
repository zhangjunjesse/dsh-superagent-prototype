/** Settings tab shell routing between stage settings (Sources, Eval, Execution), Prompts, and Deployment. */
import { useState, type ReactNode } from 'react'
import type { StateView } from './api.ts'
import { DeploymentPage, type DeploymentForm } from './deployment.tsx'
import { EvalSettings } from './eval.tsx'
import { ExecutionSettings } from './execution.tsx'
import { PromptsPage } from './prompts.tsx'
import { usePanel } from './provider.tsx'
import { SETTINGS_GROUPS, settingsRoute, type SettingsGroup } from './route.ts'
import { SettingsProvider } from './settings-kit.tsx'
import { SourceSettings } from './source.tsx'

const STAGE_GROUPS: readonly SettingsGroup[] = ['source', 'eval', 'execution']
export function SettingsPage({ group, query, state, deploymentForm, machineApi, executionAddon, promptsAddon, githubAddon, githubAccountLink, routerModelHref, githubDepartment = false, keepMounted = false }: {
  group: SettingsGroup; query: { source?: string; version?: string }; state: StateView; deploymentForm: DeploymentForm
  machineApi?: boolean; executionAddon?: ReactNode; promptsAddon?: ReactNode; githubAddon?: ReactNode; githubAccountLink?: ReactNode; routerModelHref?: string; githubDepartment?: boolean; keepMounted?: boolean
}) {
  const { t, navigate } = usePanel()
  const [visited, setVisited] = useState<SettingsGroup[]>([group])
  if (keepMounted && !visited.includes(group)) setVisited([...visited, group])
  const shown = keepMounted ? visited : [group]
  const stageGroups = shown.filter(item => STAGE_GROUPS.includes(item))
  const otherGroups = shown.filter(item => !STAGE_GROUPS.includes(item))
  const content = (current: SettingsGroup) => {
    switch (current) {
      case 'source': return <SourceSettings githubAddon={githubAddon} githubAccountLink={githubAccountLink}
        githubDepartment={githubDepartment} {...query.source ? { focus: query.source } : {}} />
      case 'eval': return <EvalSettings version={query.version} routerModelHref={routerModelHref} />
      case 'execution': return <><ExecutionSettings />{executionAddon}</>
      case 'prompts': return <><PromptsPage />{promptsAddon}</>
      case 'deployment': return <DeploymentPage setup={state.setup} form={deploymentForm} machineApi={machineApi} />
    }
  }
  return <div className="dt-settings">
    <nav className="dt-settings-nav" aria-label={t('tab.settings')}>
      {SETTINGS_GROUPS.map(value => <button key={value} type="button" className="dt-settings-link" data-stage={STAGE_GROUPS.includes(value)
        || undefined}
        aria-current={value === group ? 'page' : undefined} onClick={() => navigate(settingsRoute(value),
          true)}>{t(`settingsGroup.${value}`)}</button>)}
    </nav>
    <div className="dt-settings-body">
      <h2 className="dt-settings-title">{t(`settingsGroup.${group}`)}</h2>
      {stageGroups.length > 0 && <SettingsProvider>
        {stageGroups.map(current => <div key={current} hidden={current !== group}
          className="dt-settings-group" data-settings-group={current}>{content(current)}</div>)}
      </SettingsProvider>}
      {otherGroups.map(current => <div key={current} hidden={current !== group}
        className="dt-settings-group" data-settings-group={current}>{content(current)}</div>)}
    </div>
  </div>
}
