/** Unified organization project source and explicit fixed parent snapshot selection. */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { isParentRepositoryView, type ParentRepositoryInput, type ParentRepositoryView } from './api.ts'
import { Button, Icon, Tag } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { Hint } from './widgets.tsx'
import STYLES from './parent-repository.css?raw'

type RepositoryState =
  | { kind: 'loading'; view: ParentRepositoryView | null }
  | { kind: 'saving'; view: ParentRepositoryView }
  | { kind: 'failed'; view: ParentRepositoryView | null; error: string; action: 'read' | 'select' | 'update' | 'remove' }
  | { kind: 'ready'; view: ParentRepositoryView; notice: string }
type RepositoryRequest = { kind: 'read' }
  | { kind: 'save'; view: ParentRepositoryView; body: ParentRepositoryInput }

function useParentRepository() {
  const { call, t, trackDraft, notifySettingsChanged } = usePanel()
  const [state, setState] = useState<RepositoryState>({ kind: 'loading', view: null })
  const mounted = useRef(false), locked = useRef(false), generation = useRef(0)
  const request = useCallback(async (input: RepositoryRequest) => {
    if (locked.current) return
    locked.current = true
    const current = ++generation.current
    setState(previous => input.kind === 'read' ? { kind: 'loading', view: previous.view } : { kind: 'saving', view: input.view })
    try {
      const response: unknown = input.kind === 'read' ? await call('GET parent-repository')
        : await call('PUT parent-repository', { body: input.body })
      if (!isParentRepositoryView(response)) throw new Error(t('parentRepositoryInvalid'))
      if (mounted.current && current === generation.current) {
        const notice = input.kind === 'read' ? '' : t(input.body.parentId === null ? 'parentRepositoryRemoved' : 'parentRepositorySaved')
        setState({ kind: 'ready', view: response, notice })
        if (input.kind === 'save') notifySettingsChanged({ kind: 'parent-repository' })
      }
    } catch (failure) {
      if (mounted.current && current === generation.current) setState(previous => ({ kind: 'failed', view: previous.view, error: errorText(failure),
        action: input.kind === 'read' ? 'read' : input.body.parentId === null ? 'remove' : input.view.selected ? 'update' : 'select' }))
    } finally { if (current === generation.current) locked.current = false }
  }, [call, t, notifySettingsChanged])
  useEffect(() => {
    mounted.current = true
    void request({ kind: 'read' })
    return () => { mounted.current = false; generation.current++; locked.current = false }
  }, [request])
  const busy = state.kind === 'saving'
  useEffect(() => {
    trackDraft('parent-project-repository', busy ? { dirty: false, busy: true, discard: () => {} } : undefined)
    return () => trackDraft('parent-project-repository', undefined)
  }, [busy, trackDraft])
  const select = () => {
    if (state.kind !== 'ready') return
    const parent = state.view.parent
    if (!parent?.repository || parent.unavailable) return
    void request({ kind: 'save', view: state.view, body: { revision: state.view.revision, parentId: parent.id, repository: parent.repository } })
  }
  const remove = () => {
    if (state.kind !== 'ready' || !state.view.selected) return
    void request({ kind: 'save', view: state.view, body: { revision: state.view.revision, parentId: null, repository: null } })
  }
  return { state, select, remove, reload: () => { void request({ kind: 'read' }) } }
}

function RepositoryDetails({ view, ownRepository }: { view: ParentRepositoryView; ownRepository: string | null }) {
  const { t } = usePanel()
  const { parent, selected } = view
  const expired = selected && parent?.id !== selected.parentId
  const changed = selected && !expired && !parent?.unavailable && parent?.repository !== selected.repository
  const active = selected && !expired ? selected : null
  return <>
    <div className="dt-project-current">
      <div className="dt-project-current-head"><h4>{active?.repository ?? ownRepository ?? t('parentRepositoryEmpty')}</h4>
        <Tag tone={changed ? 'warning' : active ? 'success' : 'quiet'}>{t(changed ? 'parentRepositoryOldVersion'
          : active ? 'parentRepositorySelected' : ownRepository ? 'parentRepositoryOwn' : 'parentRepositoryNotSelected')}</Tag></div>
      <dl className="dt-parent-repository-facts">
        <div><dt>{t('parentRepositorySource')}</dt><dd>{active && parent ? t('parentRepositoryFromParent', { name: parent.name })
          : ownRepository ? t('parentRepositoryOwn') : t('parentRepositoryNoSource')}</dd></div>
        <div><dt>{t('parentRepositoryCommit')}</dt><dd>{active ? <code>{active.commit}</code>
          : ownRepository ? t('parentRepositoryUnfixed') : '—'}</dd></div>
      </dl>
      {active ? <Hint>{t('parentRepositoryNewTasks')}</Hint>
        : ownRepository && <Hint>{t('parentRepositoryUnfixedHint')}</Hint>}
      {changed && <Hint>{t('parentRepositoryChanged')}</Hint>}
    </div>
    {active && parent?.unavailable && <Hint>{t('parentRepositoryUnavailable')}</Hint>}
    {selected && expired && <div className="dt-parent-repository-selection">
      <h4>{t('parentRepositoryExpiredTitle')}</h4>
      <dl className="dt-parent-repository-facts"><div><dt>{t('parentRepositoryRepository')}</dt><dd>{selected.repository}</dd></div>
        <div><dt>{t('parentRepositoryCommit')}</dt><dd><code>{selected.commit}</code></dd></div></dl>
      <p className="dt-error" role="status">{t('parentRepositoryExpired')}</p>
    </div>}
  </>
}

/** Actual applied Worker capability; individual task grants remain enforced when content is read. */
export type RepositoryReadAccess = 'loading' | 'allowed' | 'denied' | 'unavailable'
export interface ParentRepositoryProps {
  ownRepository: string | null
  readAccess: RepositoryReadAccess
  onOpenTools: () => void
  onOpenConnection: () => void
  hideWhenNoParent?: boolean
}

function ParentChoice({ parent, disabled, label, onSelect }: {
  parent: ParentRepositoryView['parent']; disabled: boolean; label: string; onSelect: () => void
}) {
  const { t } = usePanel()
  return <div className="dt-project-choice"><div className="dt-project-choice-copy">
    <strong>{parent ? t('parentRepositoryFromParent', { name: parent.name }) : t('parentRepositoryNoParent')}</strong>
    {parent && <span>{parent.repository ?? t(parent.unavailable ? 'parentRepositoryUnavailable' : 'parentRepositoryUnset')}</span>}
    {parent?.unavailable && parent.repository && <Hint>{t('parentRepositoryUnavailable')}</Hint>}
  </div><Button variant="outline" disabled={disabled} onClick={onSelect} icon={<Icon name="pull" />}>{label}</Button></div>
}

function ReadPermission({ readAccess, onOpenTools, busy }: Pick<ParentRepositoryProps, 'readAccess' | 'onOpenTools'> & { busy: boolean }) {
  const { t } = usePanel()
  const labels = { loading: 'parentRepositoryReadLoading', allowed: 'parentRepositoryReadAllowed',
    denied: 'parentRepositoryReadDenied', unavailable: 'parentRepositoryReadUnavailable' } satisfies Record<RepositoryReadAccess, DshSuperagentKey>
  return <div className="dt-project-access" data-state={readAccess}><div role="status">
    <span className="dt-project-access-label"><Icon name="shield" size={14} />{t(labels[readAccess])}</span>
    {readAccess === 'allowed' && <Hint>{t('parentRepositoryTaskGrant')}</Hint>}
    {readAccess === 'denied' && <Hint>{t('parentRepositoryReadDeniedHint')}</Hint>}
  </div>{(readAccess === 'denied' || readAccess === 'unavailable') && <Button size="sm" disabled={busy}
    onClick={onOpenTools}>{t('parentRepositoryOpenTools')}</Button>}</div>
}

function RepositoryFailure({ state, reload }: { state: Extract<RepositoryState, { kind: 'failed' }>; reload: () => void }) {
  const { t } = usePanel()
  const titles = { read: 'parentRepositoryLoadFailed', select: 'parentRepositorySelectFailed', update: 'parentRepositoryUpdateFailed',
    remove: 'parentRepositoryRemoveFailed' } satisfies Record<typeof state.action, DshSuperagentKey>
  return <div className="dt-project-message"><strong>{t(titles[state.action])}</strong>
    <p className="dt-error" role="alert">{state.error}</p>
    <Hint>{t(state.view?.selected ? 'parentRepositoryKeepConfirmed' : 'parentRepositoryRetryHint')}</Hint>
    <div><Button variant="outline" size="sm" onClick={reload} icon={<Icon name="refresh" />}>{t('parentRepositoryReload')}</Button></div>
  </div>
}

export function ParentRepository({ ownRepository, readAccess, onOpenTools, onOpenConnection, hideWhenNoParent = false }: ParentRepositoryProps) {
  const { t } = usePanel()
  const { state, select, remove, reload } = useParentRepository()
  const [changing, setChanging] = useState(false)
  const choicesId = useId(), changeButtonId = useId()
  useEffect(() => {
    if (state.kind === 'ready' && state.notice) {
      setChanging(false)
      document.getElementById(changeButtonId)?.focus()
    }
  }, [state, changeButtonId])
  const { view } = state
  if (hideWhenNoParent && (state.kind === 'loading' && !state.view || state.kind === 'ready' && !state.view.parent && !state.view.selected && !ownRepository)) return null
  const busy = state.kind === 'saving', ready = state.kind === 'ready'
  const selected = view?.selected, parent = view?.parent
  const matches = selected && parent?.id === selected.parentId && (parent.unavailable || parent.repository === selected.repository)
  const selectLabel = t(matches ? 'parentRepositoryRefresh' : selected ? 'parentRepositoryReplace' : 'parentRepositorySelect')
  const selectionDisabled = !ready || !parent?.repository || parent.unavailable === true
  return <><style>{STYLES}</style><section className="dt-parent-repository" aria-label={t('parentRepositoryHeading')} aria-busy={busy}>
    <div className="dt-project-heading"><span className="dt-project-mark"><Icon name="pull" size={20} /></span>
      <div className="dt-project-heading-copy"><h3>{t('parentRepositoryHeading')}</h3></div>
      <div className="dt-actions">{state.kind !== 'failed' && <Button size="sm" title={t('parentRepositoryReload')} aria-label={t('parentRepositoryReload')}
        disabled={state.kind === 'loading' || busy} onClick={reload} icon={<Icon name="refresh" />} />}
        <Button id={changeButtonId} size="sm" aria-label={t('parentRepositoryChange')} aria-expanded={changing}
          aria-controls={choicesId} disabled={!view || state.kind === 'loading' || busy} onClick={() => setChanging(!changing)}>
          {t('parentRepositoryChange')}<Icon name={changing ? 'chevron-up' : 'chevron-down'} size={14} /></Button></div>
    </div>
    {view && <RepositoryDetails view={view} ownRepository={ownRepository} />}
    {state.kind === 'loading' && <p className="dt-hint" role="status">{t('parentRepositoryLoading')}</p>}
    {busy && <p className="dt-hint" role="status">{t('parentRepositorySaving')}</p>}
    {state.kind === 'failed' && <RepositoryFailure state={state} reload={reload} />}
    {state.kind === 'ready' && state.notice && <p className="dt-hint" role="status">{state.notice}</p>}
    {!changing && matches && <div className="dt-actions dt-parent-repository-actions"><Button variant="outline" size="sm"
      disabled={selectionDisabled} onClick={select} icon={<Icon name="refresh" />}>{selectLabel}</Button></div>}
    {!changing && !matches && parent && <ParentChoice parent={parent} label={selectLabel}
      disabled={selectionDisabled} onSelect={select} />}
    {!view && <div className="dt-actions"><Button variant="outline" disabled>{selectLabel}</Button></div>}
    {changing && <div id={choicesId} className="dt-project-choices">
      <ParentChoice parent={parent ?? null} label={selectLabel} disabled={selectionDisabled} onSelect={select} />
      <div className="dt-project-choice"><div className="dt-project-choice-copy"><strong>{t('parentRepositoryOwn')}</strong>
        <span>{ownRepository ?? t('parentRepositoryOwnUnset')}</span>{ownRepository && <Hint>{t('parentRepositoryUnfixedHint')}</Hint>}</div>
        <div className="dt-actions">{selected && <Button variant="outline" disabled={!ready} onClick={remove}>
          {t(ownRepository ? 'parentRepositoryRemove' : 'parentRepositoryRemoveWithoutOwn')}</Button>}
          <Button size="sm" disabled={busy} onClick={onOpenConnection}>{t('parentRepositoryConfigureOwn')}</Button></div></div>
    </div>}
    <ReadPermission readAccess={readAccess} onOpenTools={onOpenTools} busy={busy} />
    <Hint>{t('parentRepositoryIdentityHint')}</Hint>
  </section></>
}
