/** Source status view (health, filtered Triggers, dropped replies) and Source settings cards. */
import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { FieldSpec } from '../sources/kind.ts'
import { usePoll, type DroppedReply, type SourceStatusRow, type SourceView } from './api.ts'
import { DisclosureRow, Dot, Icon, InfoTip, StateDot, Switch, Tag, type DotState } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { GithubSourceCard, receivingConfig } from './github-connection.tsx'
import { sourceMark } from './marks.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { setupPage, settingsRoute, type Route } from './route.ts'
import { ConfigHistory, Fields, SourceField, useBlockDraft, useSettings } from './settings-kit.tsx'
import { actorName, healthText, localized, readableMarkers, reasonLabel, valueLabel, when } from './text.ts'
import { CheckSetupButton, Hint, LabelValue, LoadState, SetupMessage, StatusHead, When } from './widgets.tsx'

function SourceCard({ source }: { source: SourceView }) {
  const { t, call } = usePanel()
  const { running } = usePanelData()
  const { reload } = useSettings()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const refreshLabels = async () => { const { added } = await call('POST sources/:id/labels',
    { id: source.id }); await reload(); return added }
  const draft = useBlockDraft(`source:${source.id}`, source.value, source.revision)
  const value = draft.value
  const { problem, value: saved } = source
  const changed = (key: string) => String(value.config[key] ?? '') !== String(saved.config[key] ?? '')
  // Saving a modified setup-sensitive field restarts dsh-superagent, interrupting running Assignments.
  const restarts = draft.dirty && source.restarts.some(changed)
  const description = localized(t, source.description)
  // Hide derived facts for unsaved field edits until the new value is saved.
  const field = (spec: FieldSpec) => <SourceField key={spec.key} field={spec} value={value.config[spec.key]} saved={saved.config[spec.key]}
    labels={source.labels}
    refreshLabels={refreshLabels} fact={spec.type === 'fact' || !changed(spec.key) ? source.facts[spec.key] : undefined}
    onChange={next => draft.edit({ ...value, config: { ...value.config, [spec.key]: next } })} />
  const primary = source.fields.filter(spec => !spec.advanced)
  const advanced = source.fields.filter(spec => spec.advanced)
  return <form id={`dt-source-${source.id}`} className="dt-card" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <div className="dt-card-head">
        <div className="dt-row-main">
          <div className="dt-row-title">
            <span className="dt-card-title">{localized(t, source.title)}</span>{description && <InfoTip text={description} />}
            {!source.installed ? <Tag tone="warning">{t('sourceNotInstalled')}</Tag>
              : <Tag tone={value.enabled ? 'success' : 'quiet'}>{t(value.enabled ? 'sourceStatusEnabled' : 'sourceStatusDisabled')}</Tag>}
          </div>
        </div>
        {source.installed && <Switch checked={value.enabled} onChange={enabled => draft.edit({ ...value, enabled })}
          label={t('sourceEnable', { name: localized(t, source.title) })} />}
      </div>
      {!source.installed ? <Hint>{t('sourceNotInstalledHint')}</Hint>
        : !value.enabled ? <Hint>{t('sourceDisabledHint')}</Hint>
        : <>
          {problem && <div className="dt-row-buttons dt-setup-alert">
            <p className="dt-error" role="status"><SetupMessage problem={problem} lead /></p><CheckSetupButton />
          </div>}
          {source.fields.length === 0 ? <Hint>{description || t('sourceNoFieldsHint')}</Hint> : <>
            {primary.map(field)}
            {advanced.length > 0 && <DisclosureRow icon={<Icon name="settings" />} title={t('advanced')} open={advancedOpen}
              onToggle={() => setAdvancedOpen(!advancedOpen)}>
              <div className="dt-disclosure-body">{advanced.map(field)}</div>
            </DisclosureRow>}
          </>}
        </>}
    </Fields>
    <SaveBar {...draft} status={restarts && running > 0 ? t('restartInterrupts', { count: running }) : undefined}
      onDiscard={draft.discard} />
  </form>
}

function OrganizationGithubSourceCard({ source, accountLink }: { source: SourceView; accountLink: ReactNode }) {
  const { t } = usePanel()
  const { running } = usePanelData()
  const saved = { enabled: source.value.enabled, config: receivingConfig(source.value.config) }
  // Match GithubSourceCard's sessionStorage draft schema so toggling stays compatible across mounted views.
  const draft = useBlockDraft(`source:${source.id}`, saved, source.revision, next => ({ ...next,
    config: { ...source.value.config, ...receivingConfig(next.config) } }))
  const enabled = draft.value.enabled
  const { problem } = source
  const description = localized(t, source.description)
  const repository = typeof source.value.config.repository === 'string' ? source.value.config.repository.trim() : ''
  const restarts = draft.dirty && Boolean(source.value.config.repository || source.value.config.cli)
  return <form id={`dt-source-${source.id}`} className="dt-card" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <div className="dt-card-head">
        <div className="dt-row-main">
          <div className="dt-row-title">
            <span className="dt-card-title">{localized(t, source.title)}</span>{description && <InfoTip text={description} />}
            <Tag tone={enabled ? 'success' : 'quiet'}>{t(enabled ? 'sourceStatusEnabled' : 'sourceStatusDisabled')}</Tag>
          </div>
        </div>
        <Switch checked={enabled} onChange={next => draft.edit({ ...draft.value, enabled: next })}
          label={t('sourceEnable', { name: localized(t, source.title) })} />
      </div>
      {enabled ? <>
        {problem && <div className="dt-row-buttons dt-setup-alert">
          <p className="dt-error" role="status"><SetupMessage problem={problem} lead /></p><CheckSetupButton />
        </div>}
        {repository && <div className="dt-github-current"><span className="dt-github-repository"><Icon name="pull" size={15} />{repository}</span></div>}
        <Hint>{t('githubDepartmentAccountLinkHint')}</Hint>
        <div className="dt-actions">{accountLink}</div>
      </> : <Hint>{t('githubDepartmentDisabledHint')}</Hint>}
    </Fields>
    <SaveBar {...draft} status={restarts && running > 0 ? t('restartInterrupts', { count: running }) : undefined}
      onDiscard={draft.discard} />
  </form>
}

export function SourceSettings({ focus, githubAddon, githubAccountLink, githubDepartment = false }: {
  focus?: string; githubAddon?: ReactNode; githubAccountLink?: ReactNode; githubDepartment?: boolean
}) {
  const { t } = usePanel()
  const { sources } = useSettings().settings
  const prefix = useId()
  const [activeId, setActiveId] = useState(() => focus && sources.some(source => source.id === focus) ? focus : sources[0]?.id ?? '')
  useEffect(() => {
    if (!focus) return
    if (sources.some(source => source.id === focus)) setActiveId(focus)
    document.getElementById(`dt-source-${focus}`)?.scrollIntoView?.({ block: 'start' })
  }, [focus])
  const currentId = sources.some(source => source.id === activeId) ? activeId : sources[0]?.id ?? ''
  const walkTabs = (event: KeyboardEvent<HTMLDivElement>) => {
    const ids = sources.map(source => source.id)
    const index = ids.indexOf(currentId)
    if (index < 0) return
    const steps: Record<string, number> = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: ids.length - 1 }
    const next = steps[event.key]
    if (next === undefined) return
    event.preventDefault()
    const target = ids[(next + ids.length) % ids.length]!
    if (target !== currentId) setActiveId(target)
    const list = event.currentTarget
    requestAnimationFrame(() => list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus())
  }
  return <div className="dt-form">
    {sources.length > 0 && <div role="tablist" aria-label={t('sourceTabsLabel')} className="dt-source-tabs" onKeyDown={walkTabs}>
      {sources.map(source => {
        const selected = source.id === currentId
        const dotState: DotState = !source.installed ? 'warning' : source.value.enabled && source.problem ? 'error' : source.value.enabled ? 'done' : 'idle'
        return <button key={source.id} type="button" role="tab" id={`${prefix}-tab-${source.id}`} aria-controls={`${prefix}-panel-${source.id}`}
          aria-selected={selected} tabIndex={selected ? 0 : -1} className="dt-source-tab" onClick={() => setActiveId(source.id)}>
          <StateDot state={dotState} />{localized(t, source.title)}
        </button>
      })}
    </div>}
    {sources.map(source => {
      const selected = source.id === currentId
      const content = source.id !== 'github' || !source.installed ? <SourceCard source={source} />
        : !githubAccountLink ? <GithubSourceCard source={source} department={githubDepartment} id={`dt-source-${source.id}`} />
        : <OrganizationGithubSourceCard source={source} accountLink={githubAccountLink} />
      return <div key={source.id} role="tabpanel" id={`${prefix}-panel-${source.id}`} aria-labelledby={`${prefix}-tab-${source.id}`}
        hidden={!selected} className="dt-source-panel">{source.id === 'github' && githubAddon}{content}</div>
    })}
    <ConfigHistory blocks={['source:']} />
  </div>
}

function DroppedReplies({ items }: { items: DroppedReply[] }) {
  const { t, navigate } = usePanel()
  const [open, setOpen] = useState(false)
  // Link to the message's Ticket, or fall back to its Thread for messages queued before receipts recorded `ticketId`.
  const target = (item: DroppedReply): { route: Route; name: string } | undefined => item.ticket
    ? { route: { page: 'execution', id: item.ticket.id }, name: item.ticket.title }
    : item.thread ? { route: { page: 'trigger', id: item.thread }, name: t('term.thread') } : undefined
  return <DisclosureRow icon={<Icon name="dismiss" />} title={<>{t('sourceDroppedTitle')} <span
    className="dt-count">{items.length}</span></>} open={open}
    onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('sourceDroppedHint')}</Hint>
      <ul className="dt-list">{items.map(item => {
        const link = target(item)
        return <li key={item.id} className="dt-row"><Dot state="idle" /><div className="dt-row-main">
          <div className="dt-row-title dt-line">{readableMarkers(t, item.preview) || t('empty')}</div>
          <div className="dt-row-meta">
            <Tag tone="neutral">{reasonLabel(t, item.dropped.reason)}</Tag><When at={item.dropped.at} />
            {link && <button type="button" className="dt-textlink" onClick={() => navigate(link.route)}>{link.name}</button>}
          </div>
        </div></li>
      })}</ul>
    </div>
  </DisclosureRow>
}
function SourceRow({ source }: { source: SourceStatusRow }) {
  const { t, navigate } = usePanel()
  const { setup } = usePanelData()
  const [filteredOpen, setFilteredOpen] = useState(false)
  const { problem, dropped } = source
  const { dot, label: state } = sourceMark(t, source.state)
  const { received, filtered, lastAt } = source.stats
  // Omit healthy parts and suppress per-part notes when a setup problem already explains why the Source is stopped.
  const notes = source.enabled && !problem && !setup?.problem ? source.health.filter(item => item.state === 'error'
    || item.state === 'paused') : []
  return <li className="dt-row">
    <Dot state={dot} label={state} />
    <div className="dt-row-main">
      <div className="dt-row-title"><span className="dt-row-name">{localized(t, source.title)}</span><span className="dt-status-text"
        data-state={dot}>{state}</span></div>
      <div className="dt-row-meta">
        {received > 0 && <LabelValue label={t('sourceReceivedLabel')}
          value={received} />}{filtered > 0 && <LabelValue label={t('sourceFilteredLabel')} value={filtered} />}
        {lastAt && <LabelValue label={t('sourceLatestLabel')} value={when(lastAt, t('lang'))} />}
      </div>
      {problem && <p className="dt-error">
        <SetupMessage problem={problem} lead /> <button type="button" className="dt-textlink"
          onClick={() => navigate(settingsRoute('source', { source: source.id }))}>
          {t('sourceOpenSettings')}
        </button>
      </p>}
      {notes.map(item => <p key={item.name} className={item.state === 'error' ? 'dt-error dt-clamp' : 'dt-hint dt-clamp'}>
        {valueLabel(t, 'health', item.name)}{t('labelSeparator')}<span className={item.code ? undefined : 'dt-mono'}>{healthText(t,
          item)}</span>
      </p>)}
      {source.filtered.length > 0 && <DisclosureRow icon={<Icon name="filter" />} title={t('sourceFilteredTitle')} open={filteredOpen}
        onToggle={() => setFilteredOpen(!filteredOpen)}>
        <div className="dt-disclosure-body">
          <ul className="dt-list">{source.filtered.map(item => <li key={item.id} className="dt-row"><Dot state="idle" /><div
            className="dt-row-main">
            <div className="dt-row-title">{actorName(t, item.actor)}{t('labelSeparator')}{readableMarkers(t, item.preview)
              || t('empty')}</div>
            <div className="dt-row-meta"><Tag tone="neutral">{reasonLabel(t, item.reason)}</Tag><When at={item.at} /></div>
          </div></li>)}</ul>
        </div>
      </DisclosureRow>}
      {dropped.length > 0 && <DroppedReplies items={dropped} />}
    </div>
  </li>
}

export function SourceStatus() {
  const { t, call, navigate } = usePanel()
  const { setup } = usePanelData()
  const { data, error } = usePoll(() => call('GET sources'), [])
  // Global deployment setup problems halt all Sources and show at the top; Source-specific setup problems show on that Source's row.
  const elsewhere = setup?.problem?.place === 'deployment' ? setup.problem : undefined
  return <div className="dt-form">
    <StatusHead hint={t('sourceStatusIntro')} settings="source" />
    {elsewhere && <p className="dt-error">
      <SetupMessage problem={elsewhere} lead /> <button type="button" className="dt-textlink"
        onClick={() => navigate(setupPage(elsewhere.place))}>{t('setupFixLink')}</button>
    </p>}
    <LoadState error={error} loading={!data} />
    {data && <ul className="dt-list">{data.map(source => <SourceRow key={source.id} source={source} />)}</ul>}
  </div>
}
