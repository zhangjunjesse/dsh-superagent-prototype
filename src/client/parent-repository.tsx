/** An explicit fixed project snapshot, independent of the organization's GitHub connection. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { isParentRepositoryView, type ParentRepositoryInput, type ParentRepositoryView } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { Hint } from './widgets.tsx'

type RepositoryState =
  | { kind: 'loading'; view: ParentRepositoryView | null }
  | { kind: 'saving'; view: ParentRepositoryView }
  | { kind: 'failed'; view: ParentRepositoryView | null; error: string }
  | { kind: 'ready'; view: ParentRepositoryView; notice: string }
type RepositoryRequest = { kind: 'read' }
  | { kind: 'save'; view: ParentRepositoryView; body: ParentRepositoryInput }

function useParentRepository() {
  const { call, t, trackDraft, notify } = usePanel()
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
        if (notice && !response.parent && !response.selected) notify(notice)
      }
    } catch (failure) {
      if (mounted.current && current === generation.current) setState(previous => ({ kind: 'failed', view: previous.view, error: errorText(failure) }))
    } finally { if (current === generation.current) locked.current = false }
  }, [call, t, notify])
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

function RepositoryDetails({ view }: { view: ParentRepositoryView }) {
  const { t } = usePanel()
  const { parent, selected } = view
  const expired = selected && parent?.id !== selected.parentId
  const changed = selected && !expired && !parent?.unavailable && parent?.repository !== selected.repository
  return <>
    {parent ? <dl className="dt-parent-repository-facts">
      <dt>{t('parentRepositoryParent')}</dt><dd>{parent.name}</dd>
      <dt>{t('parentRepositoryAvailable')}</dt><dd>{parent.unavailable ? t('parentRepositoryUnavailable')
        : parent.repository ?? t('parentRepositoryUnset')}</dd>
    </dl> : <Hint>{t('parentRepositoryNoParent')}</Hint>}
    {selected ? <div className="dt-parent-repository-selection">
      <h4>{t(expired ? 'parentRepositoryExpiredTitle' : 'parentRepositorySelected')}</h4>
      <dl className="dt-parent-repository-facts"><dt>{t('parentRepositoryRepository')}</dt><dd>{selected.repository}</dd>
        <dt>{t('parentRepositoryCommit')}</dt><dd><code>{selected.commit}</code></dd></dl>
      {changed && <Hint>{t('parentRepositoryChanged')}</Hint>}
      {expired && <p className="dt-error" role="status">{t('parentRepositoryExpired')}</p>}
    </div> : <Hint>{t('parentRepositoryNotSelected')}</Hint>}
  </>
}

export function ParentRepository({ root = false }: { root?: boolean }) {
  const { t } = usePanel()
  const { state, select, remove, reload } = useParentRepository()
  const { view } = state
  const busy = state.kind === 'saving', ready = state.kind === 'ready'
  const selected = view?.selected, parent = view?.parent
  const matches = selected && parent?.id === selected.parentId && (parent.unavailable || parent.repository === selected.repository)
  if ((root && !view && state.kind === 'loading') || (state.kind === 'ready' && !state.view.parent && !state.view.selected)) return null
  return <section className="dt-parent-repository" aria-label={t('parentRepositoryHeading')} aria-busy={busy}>
    <div><h3>{t('parentRepositoryHeading')}</h3><Hint>{t('parentRepositoryHint')}</Hint></div>
    <Hint>{t('parentRepositoryIdentityHint')}</Hint>
    {view && <RepositoryDetails view={view} />}
    {state.kind === 'loading' && <p className="dt-hint" role="status">{t('parentRepositoryLoading')}</p>}
    {busy && <p className="dt-hint" role="status">{t('parentRepositorySaving')}</p>}
    {state.kind === 'failed' && <p className="dt-error" role="alert">{state.error}</p>}
    {state.kind === 'ready' && state.notice && <p className="dt-hint" role="status">{state.notice}</p>}
    <div className="dt-actions dt-parent-repository-actions">
      <Button variant="outline" disabled={!ready || !parent?.repository || parent.unavailable} onClick={select} icon={<Icon name="pull" />}>
        {t(matches ? 'parentRepositoryRefresh' : selected ? 'parentRepositoryReplace' : 'parentRepositorySelect')}</Button>
      {selected && <Button variant="outline" disabled={!ready} onClick={remove}>{t('parentRepositoryRemove')}</Button>}
      <Button disabled={state.kind === 'loading' || busy} onClick={reload}>{t('parentRepositoryReload')}</Button>
    </div>
  </section>
}
