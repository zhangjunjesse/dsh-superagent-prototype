/** Prompts settings group: section/skill editor, full composed prompt preview with diffing, and revision history. */
import { Fragment, useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { PromptContext, PromptLayer } from '../app/prompts.ts'
import type { PromptConfig, PromptsView } from './api.ts'
import { SaveBar, useDraft, type DraftWords } from './draft.tsx'
import { changedSections, isPart, isSkill, lineDiff, partKey, partText, partWith, sectionLabel, sectionText, skillNameFree, withOverride,
  withOverrides, withSection, withoutSkill, type BuiltInPart, type DiffLine } from './prompt-config.ts'
import { useAction, usePanel } from './provider.tsx'
import { errorText, valueLabel, when, type T } from './text.ts'
import { Hint, LoadState } from './widgets.tsx'
import { Button, Icon, Input, SegmentedControl } from './controls.tsx'

type Tab = 'edit' | 'full' | 'history'
type Origin = { revision: number } | 'defaults' | { reset: string }
interface PromptNote { from?: Origin; selection?: string }
// A historical profile can differ even when every prompt byte matches. Keep its revision in the
// persisted, comparable draft value, separate from the editable config and the optimistic save base.
type PromptDraft = PromptConfig & { restoreFromRevision?: number }
const historicalRevision = (from?: Origin) => typeof from === 'object' && 'revision' in from ? from.revision : undefined
const originText = (t: T, view: PromptsView, from: Origin | undefined): string | undefined => from === undefined ? undefined
  : from === 'defaults' ? t('promptDraftFromDefaults') : 'revision' in from ? t('promptDraftFromHistory', { revision: from.revision })
  : t('promptDraftSectionReset', { part: sectionLabel(t, view, from.reset) })

export function PromptsPage() {
  const { call } = usePanel()
  const [view, setView] = useState<PromptsView>()
  const [error, setError] = useState<Error>()
  const reload = useCallback(async () => { setView(await call('GET prompts')) }, [call])
  useEffect(() => { reload().catch(setError) }, [reload])
  return view ? <PromptsEditor view={view} reload={reload} /> : <LoadState loading error={error} />
}

function PromptsEditor({ view, reload }: { view: PromptsView; reload: () => Promise<void> }) {
  const { t, call, notify, notifySettingsChanged } = usePanel()
  const saved = useMemo(() => withOverrides(view.current.config), [view.current.config])
  const draft = useDraft<PromptDraft, PromptNote>({ key: `dsh-superagent/prompts/${view.masterId}`, saved, revision: view.revision,
    reload,
    save: async ({ restoreFromRevision, ...config }, baseRevision): Promise<ApiResponse<'PUT prompts'>> => {
      // Drafts kept by earlier clients stored the source only in the history note.
      const source = restoreFromRevision ?? historicalRevision(draft.meta?.from)
      const result = await call('PUT prompts', { body: { config, baseRevision,
        ...(source !== undefined && { restoreFromRevision: source }) } })
      notify(t(result.context_delivery === 'pending' ? 'promptSavedPending' : 'saved'))
      notifySettingsChanged({ kind: 'prompts' })
      return result
    } })
  const { restoreFromRevision } = draft.value
  const config = useMemo(() => {
    const { restoreFromRevision: _revision, ...editable } = draft.value
    return editable
  }, [draft.value])
  const [tab, setTab] = useState<Tab>('edit')
  const [selection, select] = useState(draft.meta?.selection ?? 'communication')
  // Fall back to the first section when the selected section (e.g., a skill removed by discard) is no longer in the draft.
  const exists = isPart(selection) ? view.parts.some(part => part.key === partKey(selection)) : sectionText(config, selection) !== undefined
  const selected = exists ? selection : 'communication'
  const changed = changedSections(config, saved)
  const edit = (next: PromptConfig, note: PromptNote = {}) => {
    const from = note.from ?? draft.meta?.from
    const source = from === 'defaults' ? undefined : historicalRevision(from) ?? restoreFromRevision ?? historicalRevision(draft.meta?.from)
    draft.edit(source === undefined ? next : { ...next, restoreFromRevision: source }, { from, selection: note.selection ?? selected })
  }
  const open = (name: string) => { select(name); setTab('edit') }
  const words: DraftWords = { merged: revision => t('promptConflict', { revision }),
    conflict: (revision, paths) => t('promptConflictParts', { revision, parts: paths.map(([name, item]) => sectionLabel(t, view,
      item === undefined ? name! : name === 'skills' ? `skill/${item}` : name === 'overrides' ? `part/${item}` : name!)).join(t('listSeparator')) }),
    editing: [t('promptsDraftVersion', { revision: draft.revision }), t('promptChanges', { count: changed.length }),
      restoreFromRevision !== undefined && historicalRevision(draft.meta?.from) === undefined &&
        originText(t, view, { revision: restoreFromRevision }),
      originText(t, view, draft.meta?.from)].filter(Boolean).join(' · ') }
  const tabs = [{ value: 'edit' as const, label: t('promptViewEdit') }, { value: 'full' as const, label: t('promptViewFull') },
    { value: 'history' as const, label: t('promptViewHistory') }]
  const removed = view.defaultChanged.filter(item => item.removed).map(item => item.part)
  return <div className="dt-form">
    <div className="dt-subtabs" role="tablist" aria-label={t('promptViews')}>{tabs.map(item => <button key={item.value} type="button"
      role="tab" className="dt-subtab" aria-selected={tab === item.value} onClick={() => setTab(item.value)}>{item.label}</button>)}</div>
    {removed.length > 0 && <Hint>{t('promptRemovedParts', { parts: removed.join(t('listSeparator')) })}</Hint>}
    {tab === 'edit' && <PromptSections config={config} view={view} changed={changed} selected={selected} onSelect={select} onEdit={edit} />}
    {tab === 'full' && <FullPrompt config={config} view={view} dirty={draft.dirty} revision={draft.revision} onEdit={open} />}
    {tab === 'history' && <PromptHistory key={view.revision} view={view} from={draft.meta?.from}
      onLoad={(next, from) => edit(withOverrides(next, view.parts), { from })} />}
    <SaveBar {...draft} words={words} onSave={() => { void draft.submit() }}
      onDiscard={() => { draft.discard(); reload().catch(failure => notify(errorText(failure))) }} />
  </div>
}

function PromptSections({ config, view, changed, selected, onSelect, onEdit }: {
  config: PromptConfig; view: PromptsView; changed: string[]; selected: string; onSelect: (name: string) => void
  onEdit: (next: PromptConfig, note?: PromptNote) => void
}) {
  const { t } = usePanel()
  const [name, setName] = useState('')
  const [invalid, setInvalid] = useState(false)
  const item = (section: string, children: ReactNode) => <button key={section} type="button" className="dt-nav-item"
    aria-current={section === selected ? 'true' : undefined} onClick={() => onSelect(section)}>{children}</button>
  const unsaved = (section: string) => changed.includes(section) && <span className="dt-changed-dot" aria-label={t('unsaved')} />
  const add = (event: FormEvent) => {
    event.preventDefault()
    if (!skillNameFree(name.trim(), config, view)) { setInvalid(true); return }
    const section = `skill/${name.trim()}`
    setName('')
    onEdit(withSection(config, section, ''), { selection: section }); onSelect(section)
  }
  const part = isPart(selected) ? view.parts.find(item => item.key === partKey(selected)) : undefined
  return <div className="dt-prompt">
    <nav className="dt-prompt-nav" aria-label={t('promptSections')}>
      <div className="dt-nav-group">{t('promptTeamGroup')}</div>
      {view.sections.map(section => item(section, <>
        <span>{sectionLabel(t, view, section)}{config[section] !== view.defaults[section] && <span
          className="dt-changed-tag">{t('promptChanged')}</span>}{unsaved(section)}</span><small>{t(`promptPartHint.${section}`)}</small>
      </>))}
      <div className="dt-nav-group">{t('promptBuiltInGroup')}</div>
      {view.parts.map(entry => item(`part/${entry.key}`, <span>{sectionLabel(t, view, `part/${entry.key}`)}
        {config.overrides?.[entry.key] && <span className="dt-changed-tag">{t('promptChanged')}</span>}
        {updated(config, entry) && <span className="dt-changed-tag dt-updated-tag">{t('promptDefaultUpdated')}</span>}
        {unsaved(`part/${entry.key}`)}</span>))}
      <div className="dt-nav-group">{t('promptSkillsGroup')}</div>
      {Object.keys(config.skills).map(skill => item(`skill/${skill}`, <span>{sectionLabel(t, view, `skill/${skill}`)}{unsaved(
        `skill/${skill}`)}</span>))}
      <form className="dt-add-skill" onSubmit={add}>
        <Input value={name} placeholder={t('promptSkillName')} aria-label={t('promptAddSkill')} spellCheck={false}
          onChange={event => { setName(event.target.value); setInvalid(false) }} />
        {invalid && <p className="dt-error" role="alert">{t('promptSkillNameInvalid')}</p>}
        <Button variant="ghost" size="sm" type="submit" icon={<Icon name="plus" />}>{t('promptAddSkillAction')}</Button>
      </form>
    </nav>
    {part ? <BuiltInEditor config={config} view={view} part={part} onEdit={onEdit} />
      : <TeamEditor config={config} view={view} selected={selected} onSelect={onSelect} onEdit={onEdit} />}
  </div>
}
/** Whether an override was edited from a built-in text that has changed since. */
const updated = (config: PromptConfig, part: BuiltInPart): boolean => {
  const override = config.overrides?.[part.key]
  return !!override?.base && override.base !== part.base
}
function TeamEditor({ config, view, selected, onSelect, onEdit }: {
  config: PromptConfig; view: PromptsView; selected: string; onSelect: (name: string) => void; onEdit: (next: PromptConfig, note?: PromptNote) => void
}) {
  const { t } = usePanel()
  const text = sectionText(config, selected) ?? ''
  const fallback = sectionText(view.defaults, selected)
  return <div className="dt-prompt-main">
    <div className="dt-subhead"><h3 className="dt-section-title">{sectionLabel(t, view, selected)}</h3>
      <span className="dt-actions">{isSkill(selected)
        ? <Button variant="outline" size="sm" icon={<Icon name="trash" />} onClick={() => { onEdit(withoutSkill(config, selected),
          { selection: 'communication' }); onSelect('communication') }}>{t('remove')}</Button>
        : <Button variant="outline" size="sm" icon={<Icon name="refresh" />} disabled={fallback === text}
          onClick={() => onEdit(withSection(config, selected, fallback ?? ''), { from: { reset: selected } })}>
          {t('promptResetSection')}
        </Button>}
    </span></div>
    <Hint>{t(isSkill(selected) ? 'promptReadBy.skill' : 'promptReadBy.both')}</Hint>
    <textarea className="dt-textarea dt-mono dt-editor" spellCheck={false} aria-label={t('promptBody')} value={text}
      onChange={event => onEdit(withSection(config, selected, event.target.value))} />
  </div>
}
/**
 * A built-in part: its text, the team's override or the built-in one, with a reset; a template says which placeholders it
 * keeps; an override whose built-in text changed since shows the change and offers to keep the team's text or take the new one.
 */
function BuiltInEditor({ config, view, part, onEdit }: {
  config: PromptConfig; view: PromptsView; part: BuiltInPart; onEdit: (next: PromptConfig, note?: PromptNote) => void
}) {
  const { t } = usePanel()
  const name = `part/${part.key}`
  const reset = () => onEdit(withOverride(config, part, undefined), { from: { reset: name } })
  // The built-in text the override was edited from, when this installation kept that one.
  const base = config.overrides?.[part.key]?.base
  const previous = view.defaultChanged.find(item => item.part === part.key && item.base === base)?.previous
  const readBy = part.key.startsWith('skill/') ? 'promptReadBy.skill' : part.roles.length > 1 ? 'promptReadBy.both'
    : `promptReadBy.${part.roles[0]!}` as const
  return <div className="dt-prompt-main">
    <div className="dt-subhead"><h3 className="dt-section-title">{sectionLabel(t, view, name)}</h3>
      <span className="dt-actions"><Button variant="outline" size="sm" icon={<Icon name="refresh" />} disabled={!config.overrides?.[part.key]}
        onClick={reset}>{t('promptResetSection')}</Button></span></div>
    <Hint>{t(readBy)}</Hint>
    {part.placeholders && <Hint>{t('promptTemplateHint', { placeholders: part.placeholders.join(t('listSeparator')) })}</Hint>}
    {updated(config, part) && <section className="dt-default-updated" aria-label={t('promptDefaultUpdated')}>
      <b>{t('promptDefaultUpdated')}</b>
      <Hint>{t('promptDefaultUpdatedHint')}</Hint>
      {previous !== undefined ? <><Hint>{t('promptDefaultUpdatedKnown')}</Hint><Diff lines={lineDiff(previous, part.text)} /></>
        : <><Hint>{t('promptDefaultUpdatedUnknown')}</Hint><Diff lines={lineDiff(partText(config, part), part.text)} /></>}
      <span className="dt-actions">
        <Button variant="outline" size="sm" onClick={() => onEdit(withOverride(config, part, partText(config, part), true))}>
          {t('promptKeepMine')}</Button>
        <Button variant="outline" size="sm" onClick={reset}>{t('promptTakeDefault')}</Button>
      </span>
    </section>}
    <textarea className="dt-textarea dt-mono dt-editor" spellCheck={false} aria-label={t('promptBody')} value={partText(config, part)}
      onChange={event => onEdit(withOverride(config, part, event.target.value))} />
  </div>
}

type Preview = ApiResponse<'POST prompts/preview'>
type Target = 'orchestrator' | 'worker' | `skill/${string}`
const KIND_LABEL = { team: 'promptPartTeam', fixed: 'promptPartFixed', generated: 'promptPartGenerated' } as const
const channels = { internal_delegation: '上级交办', github: 'GitHub', feishu: '飞书', standalone: '独立任务' }
const permissions = { none: '不使用仓库', 'read-verify': '只读检查', 'branch-write': '在任务分支开发', 'release-merge': '合并与发布' }
type Scenario = Required<Pick<PromptContext, 'channelProfile' | 'repoRole'>>
const sourceNames: Record<PromptLayer, string> = {
  base: '基本规则', channelProfile: '消息来源', repoRole: '仓库权限', roleContext: '部门与岗位', projectProfile: '项目信息', userOverride: '自定义内容',
}
function PromptLayers({ preview, scenario, onChange, target }: {
  preview: Preview; scenario?: Scenario; onChange: (next?: Scenario) => void; target: Target
}) {
  if (!preview.layers || !preview.layerSources) return null
  const sources = isSkill(target) ? [preview.layerSources.skills[target.slice(6)]] : Object.values(preview.layerSources[target])
  const label = (name: PromptLayer, value: string) => name === 'channelProfile' ? channels[value as keyof typeof channels]
    : name === 'repoRole' ? permissions[value as keyof typeof permissions] : value
  return <section aria-label="提示词的组成">
    <div className="dt-actions">
      <label>消息来源 <select className="dt-select dt-inline-select" aria-label="预览消息来源" value={scenario?.channelProfile ?? ''}
        onChange={event => onChange(event.target.value ? { channelProfile: event.target.value as Scenario['channelProfile'],
          repoRole: scenario?.repoRole ?? 'none' } : undefined)}>
        <option value="">当前设置</option>
        {Object.entries(channels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select></label>
      <label>仓库权限 <select className="dt-select dt-inline-select" aria-label="预览仓库权限" value={scenario?.repoRole ?? ''}
        onChange={event => onChange(event.target.value ? { channelProfile: scenario?.channelProfile ?? 'standalone',
          repoRole: event.target.value as Scenario['repoRole'] } : undefined)}>
        <option value="">当前设置</option>
        {Object.entries(permissions).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select></label>
      {scenario && <Button size="sm" variant="outline" onClick={() => onChange()}>返回当前设置</Button>}
    </div>
    <Hint>切换场景只影响预览，不会保存选择或更改权限。这里没有指定任务时，部门和项目说明可能为空。</Hint>
    <div className="dt-actions">{preview.layers.map(({ name, value }) => {
      const count = sources.filter(source => source === name).length
      return <span key={name} data-layer={name}>{sourceNames[name]} · {value ? label(name, value) : count ? `${count} 段` : '本次未使用'}</span>
    })}</div>
  </section>
}

function FullPrompt({ config, view, dirty, revision, onEdit }: {
  config: PromptConfig; view: PromptsView; dirty: boolean; revision: number; onEdit: (name: string) => void
}) {
  const { t, call, notify } = usePanel()
  const [target, setTarget] = useState<Target>('orchestrator')
  const [scenario, setScenario] = useState<Scenario>()
  const [compare, setCompare] = useState<'saved' | 'default'>(dirty ? 'saved' : 'default')
  // Keep the preview paired with the config it was composed from so diffs stay consistent until the next preview arrives.
  const [preview, setPreview] = useState<{ config: PromptConfig; value: Preview; baseline?: Preview }>()
  const [error, setError] = useState<Error>()
  const shown = dirty ? compare : 'default'
  const reference = shown === 'saved' ? view.current.config : view.defaults
  useEffect(() => {
    let active = true
    const render = (draft: PromptConfig) => {
      const body = scenario ? { ...draft, previewContext: scenario } : draft
      return call('POST prompts/preview', { body })
    }
    // A role-specific instruction must not look like an edit to the original prompt.
    Promise.all([render(config), scenario && render(reference)]).then(([value, baseline]) => { if (active) {
      setPreview({ config, value, baseline })
      setTarget(previous => isSkill(previous) && !Object.hasOwn(value.skills, previous.slice(6)) ? 'worker' : previous)
      setError(undefined)
    } },
      (failure: Error) => { if (active) setError(failure) })
    return () => { active = false }
  }, [call, config, scenario, reference])
  if (!preview || error) return <>{scenario && <Button onClick={() => { setError(undefined); setScenario(undefined) }}>返回当前设置</Button>}
    <LoadState loading error={error} /></>
  // A built-in skill is a built-in part, by its key.
  const team = isSkill(target) && Object.hasOwn(preview.config.skills, target.slice(6))
  const parts: { name: string; kind: 'team' | 'fixed' | 'generated'; key?: string; heading?: string; text: string }[] = isSkill(target)
    ? [{ name: target, kind: team ? 'team' : 'fixed', ...team ? {} : { key: target }, text: preview.value.skills[target.slice(6)] ?? '' }]
    : preview.value.parts[target]
  const builtIn = (key: string) => view.parts.find(part => part.key === key)
  const source = (name: string) => isSkill(target) ? preview.value.layerSources?.skills[target.slice(6)]
    : preview.value.layerSources?.[target][name]
  return <>
    <PromptLayers preview={preview.value} target={target} scenario={scenario}
      onChange={next => { setPreview(undefined); setScenario(next) }} />
    <div className="dt-subhead">
      <select className="dt-select dt-inline-select" aria-label={t('promptPreviewTarget')} value={target}
        onChange={event => setTarget(event.target.value as Target)}>
        <option value="orchestrator">{valueLabel(t, 'promptRole', 'orchestrator')}</option>
        <option value="worker">{valueLabel(t, 'promptRole', 'worker')}</option>
        {Object.keys(preview.value.skills).map(name => <option key={name} value={`skill/${name}`}>{name}</option>)}
      </select>
      <Hint>{t('promptFullState', { count: parts.length, chars: parts.reduce((sum, part) => sum + part.text.length, 0),
        state: dirty ? t('promptPreviewDraft') : t('promptPreviewSaved', { revision }) })}</Hint>
      <SegmentedControl className="dt-segmented dt-compare" label={t('promptCompare')} value={shown} options={[...dirty
        ? [{ value: 'saved' as const, label: t('promptCompareSaved') }] : [], { value: 'default' as const,
          label: t('promptCompareDefault') }]} onChange={setCompare} />
      <Button variant="outline" size="sm" icon={<Icon name="copy" />} onClick={() => {
        void navigator.clipboard.writeText(parts.map(part => part.text).join('\n\n')).then(() => notify(t('copied')))
      }}>{t('promptCopyAll')}</Button>
    </div>
    {parts.map(part => {
      const { kind } = part
      const layer = source(part.name)
      const dynamic = part.name.startsWith('context/')
      const text = sectionText(preview.config, part.name) ?? ''
      const entry = part.key === undefined ? undefined : builtIn(part.key)
      // The text a part is compared with: a team section's, or a built-in part's, override or built-in text, in the saved
      // version or the defaults; a generated part holds data and is not compared.
      const from = (config: PromptConfig) => kind === 'team' ? partWith(part, sectionText(config, part.name) ?? '')
        : kind === 'fixed' && entry ? partText(config, entry) : undefined
      const base = !preview.baseline ? from(reference) : kind === 'generated' ? undefined
        : isSkill(target) ? preview.baseline.skills[target.slice(6)] ?? ''
        : preview.baseline.parts[target].find(source => source.name === part.name)?.text ?? ''
      const edited = kind === 'team' ? !isSkill(part.name) && text !== sectionText(view.defaults, part.name)
        : !!entry && !!preview.config.overrides?.[entry.key]
      // A generated part's template the draft changed shows filled, as it is not compared.
      const template = kind === 'generated' && !!entry
        && preview.config.overrides?.[entry.key]?.text !== view.current.config.overrides?.[entry.key]?.text
      return <section key={part.name} className="dt-preview-part" data-editable={kind === 'team' || entry !== undefined || undefined}>
        <div className="dt-preview-head"><b>{dynamic && layer ? layer === 'base' ? '决策记录示例' : sourceNames[layer]
          : isSkill(part.name) && !entry ? part.name.slice(6) : sectionLabel(t, view, entry ? `part/${entry.key}` : part.name)}</b>
          <span>{t(KIND_LABEL[kind])}</span>
          {layer && !dynamic && <span>{sourceNames[layer]}</span>}
          {edited && <span className="dt-changed-tag">{t('promptChanged')}</span>}
          {(kind === 'team' || entry) && <button type="button" className="dt-textlink"
            onClick={() => onEdit(entry ? `part/${entry.key}` : part.name)}>{t('promptEditSource')}</button>}
        </div>
        {/* When comparing against saved, show only changes from this draft and fold the parts it leaves as they were. */}
        {base !== undefined && base !== part.text ? <Diff lines={lineDiff(base, part.text)} />
          : shown === 'saved' && !template && !dynamic ? <Hint>{t(kind === 'generated' ? 'promptBuiltInFolded' : 'promptSameAsSaved')}</Hint>
          : <pre className="dt-pre">{part.text}</pre>}
      </section>
    })}
  </>
}
function Diff({ lines }: { lines: DiffLine[] }) {
  const { t } = usePanel()
  return <pre className="dt-pre">{lines.map((line, index) => <Fragment key={index}>{line.kind === 'fold'
    ? <><span className="dt-diff-fold">{t('promptSameLines', { count: line.count })}</span>{'\n'}</>
    : line.kind === 'ins' ? <ins>{`${line.text}\n`}</ins> : line.kind === 'del' ? <del>{`${line.text}\n`}</del>
    : `${line.text}\n`}</Fragment>)}</pre>
}

function PromptHistory({ view, from, onLoad }: {
  view: PromptsView; from: Origin | undefined; onLoad: (config: PromptConfig, from: Origin) => void
}) {
  const { t, call } = usePanel()
  const [older, setOlder] = useState<Pick<PromptsView, 'revisions' | 'next_offset'>>()
  const next = older ? older.next_offset : view.next_offset
  const more = useAction(async (offset: number) => {
    const page = await call('GET prompts', { query: { offset } })
    setOlder({ revisions: [...older?.revisions ?? [], ...page.revisions], next_offset: page.next_offset })
  })
  const load = useAction(async (revision: number) => {
    onLoad((await call('GET prompts', { query: { revision } })).current.config, { revision })
  })
  return <div className="dt-form">
    <Hint>{t('promptHistoryHint')}</Hint>
    <Hint>{t('lang') === 'en'
      ? 'Saving a historical version also restores its project settings and runbooks. Runbooks added later will no longer apply.'
      : '保存历史版本时，项目设置和操作手册也会恢复到当时的状态。后来添加的手册将不再生效。'}</Hint>
    <ul className="dt-list">{[...view.revisions, ...older?.revisions ?? []].map(version => <li key={version.revision} className="dt-row">
      <div className="dt-row-main">
        <div className="dt-row-title">{t('promptHistoryItem', { revision: version.revision, time: version.savedAt
          ? when(version.savedAt, t('lang')) : t('promptHistoryInitial'),
          source: version.source === 'copy' && version.copyOrigin?.sourceName
            ? t('historySourceCopyFrom', { name: version.copyOrigin.sourceName })
            : valueLabel(t, 'historySource', version.source) })}</div>
        <div className="dt-row-meta">{version.changed.length ? t('promptHistoryChanged', { parts: version.changed.map(name =>
          sectionLabel(t, view, name)).join(t('listSeparator')) }) : t('promptHistoryNone')}</div>
      </div>
      <div className="dt-row-actions"><Button variant="outline" size="sm" icon={<Icon name="history" />}
        disabled={load.busy || (typeof from === 'object' && 'revision' in from && from.revision === version.revision)}
        onClick={() => { void load.run(version.revision) }}>{t('promptRestore')}</Button></div>
    </li>)}</ul>
    <div className="dt-actions">
      {next !== null && <Button variant="outline" size="sm" icon={<Icon name="chevron-down" />} disabled={more.busy}
        onClick={() => { void more.run(next) }}>{t('promptOlder')}</Button>}
      <Button variant="outline" size="sm" icon={<Icon name="refresh" />}
        onClick={() => onLoad(view.defaults, 'defaults')}>{t('promptDefaults')}</Button>
    </div>
    <div className="dt-field"><span>{t('promptSessions')}</span>
      {view.sessions.length ? <ul className="dt-changes dt-mono">{view.sessions.map(item => <li
        key={item.sessionId}>{t('promptSessionItem', { session: item.sessionId, revision: item.revision })}</li>)}</ul>
        : <Hint>{t('promptNoSessions')}</Hint>}
    </div>
  </div>
}
