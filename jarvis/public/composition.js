/* System configuration and process controls share the existing Jarvis settings workspace. */
(() => {
  'use strict';
  const STORAGE = 'superjarvis.composition.draft.v1';
  const UI_STORAGE = 'superjarvis.composition.ui.v1';
  function readDirectoryPreferences() {
    try {
      const saved = JSON.parse(localStorage.getItem(UI_STORAGE));
      return {
        railCollapsed: saved?.railCollapsed === true,
        foldedIds: new Set(Array.isArray(saved?.foldedIds) ? saved.foldedIds.filter(id => typeof id === 'string' && id) : []),
        listFoldedIds: new Set(Array.isArray(saved?.listFoldedIds) ? saved.listFoldedIds.filter(id => typeof id === 'string' && id) : []),
      };
    } catch { return { railCollapsed: false, foldedIds: new Set(), listFoldedIds: new Set() }; }
  }
  function saveDirectoryPreferences() {
    try {
      localStorage.setItem(UI_STORAGE, JSON.stringify({ railCollapsed, foldedIds: [...foldedIds],
        ...(listFoldedIds.size ? { listFoldedIds: [...listFoldedIds] } : {}) }));
    } catch { /* Keep this window usable when browser storage is unavailable. */ }
  }
  const symbols = {
    network: '<rect x="8" y="3" width="8" height="6" rx="1.5"/><rect x="2" y="16" width="7" height="5" rx="1.5"/><rect x="15" y="16" width="7" height="5" rx="1.5"/><path d="M12 9v4M5.5 16v-3h13v3"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
    activity: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
    brain: '<path d="M12 6a3 3 0 0 0-5.8-1 4 4 0 0 0-2.4 6.8A4 4 0 0 0 6 19a3 3 0 0 0 6 0V6Zm0 0a3 3 0 0 1 5.8-1 4 4 0 0 1 2.4 6.8A4 4 0 0 1 18 19a3 3 0 0 1-6 0"/><path d="M8 8a3 3 0 0 0 4 3m4-3a3 3 0 0 1-4 3M7 15a3 3 0 0 1 5 2m5-2a3 3 0 0 0-5 2"/>',
    bot: '<rect x="5" y="7" width="14" height="13" rx="4"/><path d="M12 3v4M2 12v4m20-4v4M9 16h6"/><circle cx="9" cy="12" r=".8"/><circle cx="15" cy="12" r=".8"/><circle cx="12" cy="3" r="1"/>',
    bots: '<path d="M8 3h9a4 4 0 0 1 4 4v9M9 6V3"/><rect x="3" y="8" width="14" height="13" rx="4"/><path d="M10 5v3M7 17h6"/><circle cx="7" cy="13" r=".8"/><circle cx="13" cy="13" r=".8"/>',
    portal: '<path d="M10 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h4M14 3h4a2 2 0 0 1 2 2v2m0 10v2a2 2 0 0 1-2 2h-4M9 12h12m-4-4 4 4-4 4"/>',
    message: '<path d="M20 14a4 4 0 0 1-4 4H9l-5 3V7a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4Z"/>',
    'arrow-up-right': '<path d="M6 18 18 6M6 6h12v12"/>',
    arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
    back: '<path d="M19 12H5m5-5-5 5 5 5"/>',
    chevron: '<path d="m9 5 7 7-7 7"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
    code: '<path d="m8 6-6 6 6 6m8-12 6 6-6 6m-3-14-2 16"/>',
    shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z"/><path d="m8 12 3 3 5-6"/>',
    box: '<path d="m12 3 9 5v9l-9 5-9-5V8l9-5ZM3 8l9 5 9-5M12 13v9M7.5 5.5l9 5"/>',
    settings: '<path d="M3 7h6m4 0h8M3 17h10m4 0h4"/><circle cx="11" cy="7" r="2"/><circle cx="15" cy="17" r="2"/>',
    monitor: '<rect x="3" y="3" width="18" height="13" rx="2"/><path d="M8 21h8m-4-5v5"/>',
    link: '<path d="m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0m0 12a4 4 0 0 0 6 0l5-5a4 4 0 0 0-6-6l-1 1" transform="translate(1 0) scale(.9)"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5M5.5 7a8 8 0 0 1 13-2L20 8M4 16l1.5 3a8 8 0 0 0 13-2"/>',
    folder: '<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11H3V7Z"/>',
    play: '<path d="M7 5.5v13l11-6.5-11-6.5Z"/>',
    stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="1.8"/>',
    spinner: '<path d="M21 12a9 9 0 1 1-6.22-8.56"/>',
    list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5m0 3.5h.01"/>',
    fit: '<path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5"/><rect x="8" y="9" width="8" height="6" rx="1"/>',
    center: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',
    move: '<path d="M16 3h5v5m-5-5-6 6M8 21H3v-5m5 5 6-6"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  };
  const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${symbols[name] || symbols.box}</svg>`;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const emptyDraft = () => ({ version: 1, nodes: [
    { id: 'root', parent: null, kind: 'root', name: 'SuperJarvis', description: '', capabilities: '', mode: 'local', concurrency: 3, model: 'follow', workspace: '', endpoint: '', credential: '', scope: '', recovery: false, autostart: false },
  ] });
  function hasParentCycle(nodes) {
    const parents = new Map(nodes.map(n => [n?.id, n?.parent]));
    for (const id of parents.keys()) {
      const visited = new Set([id]);
      let parent = parents.get(id);
      while (parent) {
        if (visited.has(parent)) return true;
        visited.add(parent);
        parent = parents.get(parent);
      }
    }
    return false;
  }
  function load() {
    try {
      const value = JSON.parse(sessionStorage.getItem(STORAGE));
      if (value?.version !== 1 || !Array.isArray(value.nodes) || !value.nodes.some(n => n.id === 'root')) return emptyDraft();
      if (value.nodes.some(n => !n || typeof n.id !== 'string' || !['root', 'instance', 'worker'].includes(n.kind) || typeof n.name !== 'string')) return emptyDraft();
      if (value.nodes.filter(n => n.kind !== 'worker').length > 60 || value.nodes.filter(n => n.kind === 'worker').length > 59) return emptyDraft();
      const ids = new Set(value.nodes.map(n => n.id));
      if (ids.size !== value.nodes.length || value.nodes.some(n => n.id !== 'root' && !ids.has(n.parent))) return emptyDraft();
      if (hasParentCycle(value.nodes)) return emptyDraft();
      return value;
    } catch { return emptyDraft(); }
  }
  let state = load(), currentInstanceId = 'root', currentView = 'overview', search = '';
  const expandedInstances = new Set();
  const expandedPools = new Set();
  const MIN_TOPOLOGY_ZOOM = 0.25, MAX_TOPOLOGY_ZOOM = 2;
  let topologyZoom = 1, topologyView = null;
  let topologySpacePressed = false;
  let topologyObserver = null;
  let topologyLinkFrame = null;
  let lastTopologyTasksAt = 0;
  let lastTopologyTasksRevision = null;
  const taskPages = new Map();
  const taskRequests = new Map();
  let editor = null, editorTab = 'basic', engineTab = 'source', editorReturn = 'overview', pendingDestination = null, toastTimer;
  let engineMount = null, engineMountEpoch = 0, engineQuery = {}, engineSettingsTouched = null;
  let routerModelMount = null, routerModelMountEpoch = 0, routerModelTouched = null;
  const projectionSeq = new Map();
  const modelPickers = new Map();
  let overviewMode = 'topology', railSearch = '', railFilter = 'all', pendingBatchAction = null, batchProgress = null, pendingControl = null;
  let { railCollapsed, foldedIds, listFoldedIds } = readDirectoryPreferences();
  const listSelectedIds = new Set();
  let discarded = false;
  let listFilter = 'all', listBatchConfirm = null, batchDialog = null, batchModelPicker = null;
  let deleteConfirmOpen = false, deleteConfirmText = '', deleteError = '';
  let moveDialog = null, formBlockers = [];
  let savedWindowDraft; try { savedWindowDraft=sessionStorage.getItem(STORAGE); } catch { /* unavailable browser storage remains a recoverable save error */ }
  const busyTokens = new Set();
  const legacyBusyToken = Symbol('setServiceBusy');
  let legacyBusyDepth = 0;
  const service = { phase:'idle', snapshot:null, error:'',
    get busy() { return busyTokens.size > 0; },
    details:new Map(), pollTimer:null, request:null, conflict:null, epoch:0, draftRevision:null,
    clientReady:false, readiness:null, readinessError:'' };
  const page = document.getElementById('composition-page');
  const main = document.getElementById('composition-main');
  if (!page || !main) return;
  const rail = document.createElement('aside');
  rail.className = 'org-directory-rail';
  rail.id = 'org-directory-rail';
  rail.setAttribute('aria-label', '组织目录');
  rail.hidden = true;
  page.prepend(rail);
  const moveModalHost = document.createElement('div');
  moveModalHost.className = 'org-modal-host';
  moveModalHost.id = 'org-move-modal-host';
  moveModalHost.hidden = true;
  page.append(moveModalHost);
  const batchModalHost = document.createElement('div');
  batchModalHost.className = 'org-modal-host';
  batchModalHost.id = 'org-batch-modal-host';
  batchModalHost.hidden = true;
  page.append(batchModalHost);
  const containingFrame=window.frameElement;
  const byId = id => page.querySelector('#' + id);
  const node = id => state.nodes.find(n => n.id === id);
  const children = id => state.nodes.filter(n => n.parent === id);
  const nameOf = id => node(id)?.name || '集团中枢';
  const brainNameOf = n => n.kind === 'root' && apiClient()?.state?.basic?.value?.assistantName
    ? apiClient().state.basic.value.assistantName : typeof n.brainName === 'string' && n.brainName.trim()
    ? n.brainName : n.kind === 'root' ? document.querySelector('[data-assistant-name]')?.textContent?.trim() || '贾维斯' : '贾维斯';
  const symbolOf = n => n.kind === 'root' ? 'layers' : n.id === 'quality' ? 'shield' : 'box';
  const tile = n => `<span class="icon-tile ${n.kind === 'root' ? 'root' : n.kind === 'worker' ? 'worker' : 'instance'}">${icon(symbolOf(n))}</span>`;
  const apiClient = () => window.jarvis || (typeof jarvis === 'undefined' ? null : jarvis);
  const connected = () => !!service.snapshot;
  const settingsPending = () => connected() && (!service.clientReady || service.snapshot.view === 'topology');
  const organizationMode = () => apiClient()?.state?.runtime === 'dsh' || (apiClient()?.state === null && location.pathname.startsWith('/jarvis/'));
  const organizationBase = '#settings/organization';
  const savedConfigurationText = () => organizationMode()?'组织配置已保存':'系统配置已保存';
  const rolePaths = { basic:'organization', brain:'jarvis', router:'engine/eval', access:'engine/execution', workspace:'engine/execution', prompts:'engine/prompts', connections:'engine/source', runtime:'runtime' };
  const routerModelRoute = id => editorRoute(id,'basic')+'?focus=router';
  const engineGroups = new Set(['source','eval','execution','prompts','deployment']);
  const engineAliases = {sources:'source',routing:'eval',worker:'execution',workspace:'execution'};
  let requestedEditorRoute = null, lastRequestedRoute = null;
  const editorRoute = (id, tab) => `${organizationBase}/${encodeURIComponent(id)}/${tab==='engine'?'engine/'+engineTab:rolePaths[tab] || tab}${id===rootId() && tab==='brain'?'/model':''}`;
  function selectEditorTab(tab, section = 'source') {
    const legacy = {router:'eval',access:'execution',workspace:'execution',prompts:'prompts',connections:'source'};
    if (organizationMode() && legacy[tab]) {
      editorTab='engine'; engineTab=legacy[tab];
      if (tab==='connections' && !engineQuery.source) engineQuery={...engineQuery,source:'github'};
    }
    else { editorTab=tab; if (tab==='engine') engineTab=engineAliases[section] || (engineGroups.has(section)?section:'source'); }
  }
  function requestEditor(id, tab = 'basic') {
    if (organizationMode()) location.hash = editorRoute(id,tab);
    else openTopologyEditor(id,tab);
  }
  const rootId = () => service.snapshot?.rootId || 'root';
  const visible = () => !page.hidden && !document.getElementById('settings-page')?.hidden && !containingFrame?.hidden && document.visibilityState !== 'hidden';
  const runtimeOf = id => service.snapshot?.runtime?.instances?.find(item => item.instanceId === id);
  const phaseName = phase => ({ ready:'运行中', running:'运行中', starting:'启动中', stopping:'停止中', stopped:'已停止', failed:'启动失败', exited:'已退出', created:'未启动' }[phase] || phase || '未启动');
  const sleepName = '空闲休眠', sleepHint = '可按需唤醒';
  const idleSleeping = runtime => runtime?.phase === 'stopped' && runtime.sleepReason === 'idle' &&
    !runtime.explicitlyStopped && !runtime.cleanupPending && !runtime.error && runtime.startup?.state !== 'starting';
  function runtimeLabel(id) {
    if (!connected()) return '运行状态未同步';
    if (service.error) return '状态未同步';
    if (!service.snapshot.configured) return '尚未注册';
    const runtime=runtimeOf(id);
    if (pendingControl?.id === id && !['starting', 'stopping'].includes(runtime?.phase) && runtime?.startup?.state !== 'starting') {
      return { start: '启动中', stop: '停止中', restart: '重启中' }[pendingControl.action] || '处理中';
    }
    if (canRetryRecovery(runtime)) return '恢复未完成';
    if (runtime?.cleanupPending && !['starting','stopping'].includes(runtime.phase)) return '停止未完成';
    if (runtime?.phase==='running' && runtime.startup?.state==='starting') return '启动中';
    if (runtime?.phase==='running' && runtime.startup?.state==='blocked') return '等待设置';
    if (idleSleeping(runtime)) return sleepName + ' · ' + sleepHint;
    if (runtime?.phase === 'stopped' && runtime.explicitlyStopped) return '已手动停止';
    return phaseName(runtime?.phase);
  }
  function compactRuntimeLabel(id) {
    if (runtimeStateAttr(id) === 'sleeping') return sleepName;
    return runtimeLabel(id);
  }
  function runtimeStateAttr(id) {
    if (!connected() || service.error || !service.snapshot.configured) return 'stopped';
    const runtime = runtimeOf(id);
    if (pendingControl?.id === id && !['starting', 'stopping'].includes(runtime?.phase) && runtime?.startup?.state !== 'starting') return 'starting';
    if (!runtime) return 'stopped';
    if (runtime.cleanupPending && !['starting', 'stopping'].includes(runtime.phase)) return 'failed';
    if (runtime.phase === 'failed' || runtime.error) return 'failed';
    if (['starting', 'stopping'].includes(runtime.phase) || runtime.startup?.state === 'starting') return 'starting';
    if (runtime.phase === 'running' && runtime.startup?.state === 'blocked') return 'blocked';
    if (['ready', 'running'].includes(runtime.phase)) return 'running';
    if (idleSleeping(runtime)) return 'sleeping';
    return 'stopped';
  }
  function blockedGuide(id, runtime = runtimeOf(id)) {
    if (!connected() || !organizationMode() || service.error || runtime?.phase !== 'running' || runtime?.startup?.state !== 'blocked') return null;
    const stage = runtime.startup.stage;
    const isRoot = id === rootId();
    if (stage === 'github') {
      return {
        stage,
        shortTag: '缺 GitHub CLI',
        shortReason: isRoot ? 'GitHub 连接未完成（日常对话正常可用）' : 'GitHub 连接未完成（暂无法同步外部仓库）',
        detail: isRoot
          ? 'GitHub 连接检查等待设置：进程已启动，日常对话正常可用；仅 GitHub 仓库来源因本机 CLI 未就绪暂停。如需接入 GitHub 请配置本机 gh，如暂不需要可去来源设置清空仓库切回本地模式。'
          : 'GitHub 连接检查等待设置：进程已启动，但 GitHub 仓库来源因本机 CLI 未就绪暂停。如需接入 GitHub 请配置本机 gh，如暂不需要可去来源设置清空仓库切回本地模式。',
        actionLabel: '去配置 GitHub 来源',
        href: `${organizationBase}/${encodeURIComponent(id)}/engine/source?source=github`,
        secondaryLabel: '查看部署检查',
        secondaryHref: `${organizationBase}/${encodeURIComponent(id)}/engine/deployment`,
      };
    }
    const label = startupStages[stage] || stage || '运行配置';
    return {
      stage,
      shortTag: label,
      shortReason: `${label}尚未通过检查`,
      detail: `${label}等待设置：进程已运行，但该项部署检查未通过，请查看部署检查明细并修正。`,
      actionLabel: '查看部署检查',
      href: `${organizationBase}/${encodeURIComponent(id)}/engine/deployment`,
    };
  }
  const orgBlockedCalloutHtml = guide => `<div><strong>待完成配置</strong><span>${escape(guide.shortReason)}</span></div><a class="org-blocked-cta" href="${escape(guide.href)}">${escape(guide.actionLabel)}</a>`;
  function runtimeCategory(id) {
    const attr = runtimeStateAttr(id);
    // Sleep changes the indicator, not the process state used by the directory filter.
    if (attr === 'sleeping') return 'stopped';
    return attr === 'blocked' || attr === 'failed' ? 'issue' : attr;
  }
  function flattenHierarchy(parentId = rootId(), depth = 0) {
    const list = [];
    const walk = (id, level) => {
      const current = node(id);
      if (!current || current.kind === 'worker') return;
      list.push({ node: current, depth: level });
      for (const child of children(current.id).filter(item => item.kind !== 'worker')) walk(child.id, level + 1);
    };
    walk(parentId, depth);
    return list;
  }
  function effectiveBrainModel(item) {
    if (!item) return null;
    const rootModel = apiClient()?.state?.model?.value;
    return item.kind === 'root' && rootModel?.model ? { provider: rootModel.endpoint, model: rootModel.model, reasoningEffort: rootModel.reasoning } : item.model;
  }
  // roleModels only seeds a new settings store. An empty or unavailable engine value
  // must never be replaced by the original seed or the Jarvis chat model.
  function executionModel(item, role, field) {
    if (!item || item.executionError || !Object.hasOwn(item, 'execution')) return undefined;
    if (item.execution === null) return item.roleModels?.[role] ?? null;
    return item.execution?.[field];
  }
  const effectiveEvalModel = item => executionModel(item, 'router', 'evalModel');
  const effectiveWorkerModel = item => organizationMode() ? executionModel(item, 'worker', 'workerModel')
    : item?.execution?.workerModel ?? item?.roleModels?.worker ?? item?.model;
  function roleSummary(item, model, reasoning = false) {
    if (organizationMode()) {
      if (service.error || service.readinessError || item?.executionError) return '未同步';
      if (model === undefined) return settingsPending() && item && !Object.hasOwn(item, 'execution') ? '读取中…' : '未同步';
    }
    return [organizationMode() && item?.execution === null ? '初始配置' : '', modelSummaryText(model),
      reasoning ? model?.reasoningEffort : ''].filter(Boolean).join(' · ');
  }
  const routerModelSummary = item => roleSummary(item, effectiveEvalModel(item), true);
  const workerModelSummary = item => roleSummary(item, effectiveWorkerModel(item));
  function modelSummaryText(model) {
    if (!model?.model) return '未配置';
    const groups = apiClient()?.state?.models?.groups ?? [];
    const providerName = window.jarvisModels?.providerName?.({ groups }, model.provider) || model.provider || '';
    const descriptor = window.jarvisModels?.find?.({ groups }, { provider: model.provider, model: model.model });
    return [providerName, descriptor?.name || model.model].filter(Boolean).join(' · ');
  }
  function canRetryRecovery(runtime) {
    return runtime?.phase === 'failed' && runtime.cleanupPending && runtime.canRetryRecovery === true &&
      typeof runtime.recoveryId === 'string' && !!runtime.recoveryId &&
      !runtime.pid && !runtime.explicitlyStopped && !runtime.capabilityHold && !runtime.capabilityTransitioning;
  }
  function runtimeRequest(action, id) {
    const runtime = runtimeOf(id);
    const recovery = action === 'start' && canRetryRecovery(runtime) ? { recoveryId: runtime.recoveryId } : {};
    return { revision: service.snapshot.revision, view: 'topology', ...recovery };
  }
  const githubSetupNote = id => window.jarvisCopyUI?.githubSetupNote?.(id) || '';
  function canBatchStart(runtime, id = runtime?.instanceId) {
    return !githubSetupNote(id) && !['ready', 'running', 'starting', 'stopping'].includes(runtime?.phase)
      && !runtime?.cleanupPending && !['starting', 'blocked'].includes(runtime?.startup?.state);
  }
  function canBatchStop(runtime) {
    return ['ready', 'running'].includes(runtime?.phase) || Boolean(runtime?.cleanupPending);
  }
  function startOutcome(runtime) {
    if (runtime?.phase === 'stopping') return 'stopping';
    if (runtime?.cleanupPending) return 'cleanup';
    if (runtime?.startup?.state === 'blocked') return 'blocked';
    if (runtime?.phase === 'failed' || runtime?.startup?.state === 'failed') return 'failed';
    if (runtime?.phase === 'starting' || runtime?.startup?.state === 'starting') return 'starting';
    if (['ready', 'running'].includes(runtime?.phase) && (!runtime.startup || runtime.startup.state === 'ready')) return 'started';
    return 'unconfirmed';
  }
  function stopOutcome(runtime) {
    if (runtime?.phase === 'stopping') return 'stopping';
    if (runtime?.cleanupPending) return 'cleanup';
    if (runtime?.phase === 'stopped') return 'stopped';
    return runtime?.phase === 'failed' ? 'failed' : 'unconfirmed';
  }
  function subtreeControlCounts(scopeId) {
    const entries = scopeId ? flattenHierarchy(scopeId, 0) : flattenHierarchy();
    let startable = 0, stoppable = 0;
    for (const { node: item } of entries) {
      const rt = runtimeOf(item.id);
      if (canBatchStart(rt, item.id)) startable++;
      if (canBatchStop(rt)) stoppable++;
    }
    return { total: entries.length, startable, stoppable };
  }
  function branchControlButtonsHtml(id, { compact = false } = {}) {
    if (!connected() || !service.snapshot?.configured || !id || id === rootId()) return '';
    const { total, startable, stoppable } = subtreeControlCounts(id);
    if (total <= 1) return '';
    const configured = !service.error && !settingsPending() && !service.busy;
    const parts = [];
    if (compact || startable > 0) {
      parts.push(`<button type="button" class="btn secondary${compact ? ' is-compact' : ''}" data-action="branch-batch-request" data-batch-action="start" data-id="${escape(id)}"${!configured || startable === 0 ? ' disabled' : ''}>${icon('play')}<span>启动本分支 (${startable})</span></button>`);
    }
    if (compact || stoppable > 0) {
      parts.push(`<button type="button" class="btn secondary${compact ? ' is-compact' : ''}" data-action="branch-batch-request" data-batch-action="stop" data-id="${escape(id)}"${!configured || stoppable === 0 ? ' disabled' : ''}>${icon('stop')}<span>停止本分支 (${stoppable})</span></button>`);
    }
    return parts.join('');
  }
  function inlineControlState(id) {
    const runtime = runtimeOf(id);
    const phase = runtime?.phase;
    const isPending = pendingControl?.id === id;
    const transitional = ['starting', 'stopping'].includes(phase) || runtime?.startup?.state === 'starting';
    const loading = isPending || transitional;
    const pendingAction = isPending ? pendingControl.action : phase === 'stopping' ? 'stop' : 'start';
    const retry = canRetryRecovery(runtime);
    const active = !retry && Boolean(runtime?.pid || runtime?.cleanupPending || ['ready', 'running'].includes(phase));
    const action = active ? 'rail-stop' : 'rail-start';
    const setup = active ? '' : githubSetupNote(id);
    const label = loading ? ({ start: '启动中…', stop: '停止中…', restart: '重启中…' }[pendingAction] || '处理中…') : setup || (retry ? '重试恢复' : active ? '停止' : '启动');
    const disabled = service.busy || settingsPending() || !!service.error || loading || !!setup || (active ? !runtime?.pid && !runtime?.cleanupPending : !!runtime?.cleanupPending && !retry);
    const glyph = loading ? 'spinner' : active ? 'stop' : 'play';
    return { active, action, label, disabled, loading, glyph };
  }
  function inlineActionButton(id, compact = false) {
    if (!connected() || !service.snapshot?.configured) return '';
    const { active, action, label, disabled, loading, glyph } = inlineControlState(id);
    return `<button type="button" class="org-inline-ctrl ${active ? 'stop' : 'start'}${compact ? ' is-compact' : ''}${loading ? ' is-loading' : ''}" data-action="${action}" data-id="${escape(id)}" data-compact="${compact ? '1' : '0'}" aria-label="${escape(label + ' ' + nameOf(id))}"${loading ? ' aria-busy="true"' : ''} title="${escape(label)}"${disabled ? ' disabled' : ''}>${icon(glyph)}${compact ? '' : `<span>${label}</span>`}</button>`;
  }
  function workerStatus(id) {
    if (!connected()) return '运行状态未同步';
    const detail=service.details.get(id), count=detail?.counts?.workersRunning;
    const live=service.snapshot.configured && ['ready','running'].includes(runtimeOf(id)?.phase) && detail?.stateAvailable && !service.error;
    return runtimeLabel(id)+(live && Number.isInteger(count)?` · ${count} 个执行助手正在工作`:' · 未获取执行助手数量');
  }
  function maxWorkersOf(n) {
    if (!n) return undefined;
    if (!organizationMode()) return n.concurrency;
    const value=service.snapshot?.nodes.find(item=>item.id===n.id)?.execution?.maxWorkers;
    return !service.error && Number.isInteger(value) && value>=1 && value<=16?value:undefined;
  }
  const workerCapacity = n => maxWorkersOf(n)===undefined?'可同时执行的任务数未同步':`最多同时执行 ${maxWorkersOf(n)} 个任务`;
  const workerCapacityDetail = n => maxWorkersOf(n)===undefined?'可同时执行的任务数未同步':`按任务自动分配 · 最多同时执行 ${maxWorkersOf(n)} 个任务`;
  const configurationNode = value => { const {execution,executionError,...saved}=value; return saved; };
  const organizationFields = ['name','brainName','description','capabilities','model','parent'];
  const sameField = (key, left, right) => key==='model'
    ? ['provider','model','reasoningEffort'].every(part=>left?.[part]===right?.[part]) : left===right;
  const organizationChanges = (value, original) => Object.fromEntries(organizationFields
    .map(key=>[key,typeof value[key]==='string'?value[key].trim():value[key]])
    .filter(([key,next])=>!sameField(key,next,original[key])));
  const compactRuntimeHtml = id => {
    if (runtimeStateAttr(id) === 'sleeping') {
      return `${sleepName}<span class="sr-only"> · ${sleepHint}</span>`;
    }
    return escape(runtimeLabel(id));
  };
  const pill = (n, compact = false) => {
    const full = connected() ? runtimeLabel(n.id) : n.kind === 'root' ? '状态未同步' : '待连接';
    const inner = compact && connected() ? compactRuntimeHtml(n.id) : escape(full);
    return `<span class="status-pill ${connected()?'neutral':'pending'}" data-runtime-state="${runtimeStateAttr(n.id)}" data-runtime-label="${escape(n.id)}"${compact?' data-compact-runtime="1"':''} title="${escape(full)}"><i aria-hidden="true"></i><span>${inner}</span></span>`;
  };
  const button = (label, action, id = '', style = 'secondary', glyph = '') => `<button type="button" class="btn ${style}" data-action="${action}"${id ? ` data-id="${escape(id)}"` : ''}>${glyph ? icon(glyph) : ''}<span>${label}</span></button>`;
  function announce(message) {
    const toast = byId('composition-toast');
    if (!toast) return;
    clearTimeout(toastTimer); toast.textContent = message; toast.hidden = false;
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3500);
  }
  function persist() {
    try { const value=JSON.stringify(state); sessionStorage.setItem(STORAGE,value); savedWindowDraft=value; return true; }
    catch { announce('草稿保存失败，请重试。更改仍保留在编辑区。'); return false; }
  }
  function serviceNotice() {
    if (!connected()) return `<div class="system-service-note" role="status"><span>运行服务不可用 · 当前为此窗口的配置草稿</span>${apiClient()?button('重新连接','system-retry','','quiet'):''}</div>`;
    const status = serviceMessage(), issue=service.error || service.readinessError;
    return `<div class="system-service-note${issue?' error':''}" role="status"><span data-system-service-message>${escape(status)}</span><div>${savedWindowDraft?button('查看此窗口草稿','draft-review','','quiet'):''}${issue?button('重新连接','system-retry','','quiet'):''}</div></div>`;
  }
  function serviceMessage() {
    return service.readinessError || (service.error ? '运行服务连接中断 · 已保留最近一次配置'
      : !service.clientReady ? '组织配置已读取 · 工作区正在连接，暂不能修改。' : settingsPending() ? '组织配置已读取 · 正在读取执行设置…'
      : service.snapshot.configured ? savedConfigurationText() : '尚未注册组织 · 保存配置后可启动');
  }
  function installSnapshot(snapshot, updateConfiguration = true) {
    if (!snapshot?.available || !Array.isArray(snapshot.nodes) || !Number.isInteger(snapshot.revision) || !snapshot.nodes.some(item => item.id === snapshot.rootId)) throw new Error('系统配置响应无效，请重试。');
    if (snapshot.view==='configuration' && service.snapshot) {
      const catalogs={};
      snapshot={...snapshot,nodes:snapshot.nodes.map(value=>{
        const previous=service.snapshot.nodes.find(item=>item.id===value.id);
        // A scoped save/readback does not refresh original execution settings. Retain only unchanged organizations' read-only projections.
        if (!previous || ['workspace','roleModels','concurrency','engine','workerTools','workerSkills'].some(key=>JSON.stringify(previous[key])!==JSON.stringify(value[key]))) return value;
        if (service.snapshot.catalogs?.[value.id]) catalogs[value.id]=service.snapshot.catalogs[value.id];
        return {...value,...Object.fromEntries(['execution','executionError'].filter(key=>Object.hasOwn(previous,key)).map(key=>[key,previous[key]]))};
      }),catalogs};
    }
    service.snapshot = snapshot; service.phase = 'connected'; service.error = '';
    if (updateConfiguration) {
      state = {version:1,nodes:structuredClone(snapshot.nodes)};
      if (!node(currentInstanceId)) currentInstanceId = snapshot.rootId;
    }
    pruneListSelection(snapshot.nodes);
    document.dispatchEvent(new Event('jarvis:organization-updated'));
  }
  function schedulePoll() {
    clearTimeout(service.pollTimer);
    if (discarded || !visible() || document.visibilityState === 'hidden' || !connected() || service.busy) return;
    service.pollTimer = setTimeout(() => refreshService(), 5000);
  }
  function addBusyToken(token) {
    if (!service.busy) {
      clearTimeout(service.pollTimer);
      service.epoch++;
    }
    busyTokens.add(token);
  }
  function releaseBusyToken(token) {
    // Remove ownership before any redraw, even when the view was torn down.
    if (!busyTokens.delete(token) || service.busy) return;
    try { updateRuntimeStatus(); }
    finally { schedulePoll(); }
  }
  function acquireServiceBusy() {
    const token = Symbol('organization mutation');
    addBusyToken(token);
    return () => releaseBusyToken(token);
  }
  // Preserve nested legacy calls without granting access to any other token.
  function setServiceBusy(busy) {
    if (busy) {
      if (!legacyBusyDepth) addBusyToken(legacyBusyToken);
      legacyBusyDepth++;
    } else if (legacyBusyDepth && --legacyBusyDepth === 0) releaseBusyToken(legacyBusyToken);
  }
  function clientReadiness(client) {
    if (!service.readiness) service.readiness = Promise.resolve(client.ready).then(() => {
      service.clientReady=true; return true;
    }, () => {
      service.readinessError='组织配置仍可查看 · 工作区加载失败，刷新页面后才能修改。';
      return false;
    });
    return service.readiness;
  }
  async function readFullSettings(client, epoch) {
    const topology = service.snapshot;
    if (!organizationMode() || topology?.view !== 'topology') return client.api('/api/system');
    if (service.error) {
      // A retry must not present any row from the interrupted response as current.
      for (const item of [...topology.nodes, ...state.nodes]) {
        delete item.execution;
        delete item.executionError;
      }
      service.error = '';
      updateRuntimeStatus();
    }
    let active = true;
    try {
      return await client.api('/api/system', 'GET', undefined, undefined, row => {
        if (!active || epoch !== service.epoch || topology !== service.snapshot || topology.revision !== row?.revision) return;
        const target = topology.nodes.find(item => item.id === row.instanceId);
        if (!target || !Object.hasOwn(row, 'execution')) return;
        // Do not advance the snapshot version, enable controls, or replace a form.
        for (const item of [target, node(target.id)]) {
          if (!item) continue;
          item.execution = structuredClone(row.execution);
          if (row.executionError) item.executionError = row.executionError;
          else delete item.executionError;
        }
        updateExecutionLabels(target.id);
      });
    } finally { active = false; }
  }
  async function refreshService(initial = false) {
    if (service.request) return service.request;
    const client = apiClient(); if (!client) { service.phase='unavailable'; return; }
    const readiness=clientReadiness(client);
    const epoch=service.epoch;
    const request = (async () => {
      try {
        if (!organizationMode() && !await readiness) return;
        const steadyPoll = organizationMode() && !initial && service.clientReady && connected() && !settingsPending() && !service.error && !service.retrySettings;
        let snapshot = organizationMode() && (initial || !service.clientReady || steadyPoll)
          ? await client.api('/api/system?view=topology') : await readFullSettings(client, epoch);
        if (epoch!==service.epoch) return;
        if (steadyPoll) {
          if (snapshot?.view === 'topology') {
            if (snapshot.revision === service.snapshot?.revision) {
              service.snapshot = { ...service.snapshot, runtime: snapshot.runtime };
              service.error = '';
              updateRuntimeStatus();
              await refreshDetail();
              if (currentView === 'overview') await refreshTopologyTasks(true);
              return;
            }
            snapshot = await client.api('/api/system');
          }
        } else if (snapshot?.view === 'topology' || !service.clientReady) {
          installSnapshot(snapshot, !editor);
          if (!editor) render(); else updateRuntimeStatus();
          if (!await readiness || epoch!==service.epoch) { updateRuntimeStatus(); return; }
          // Older hosts return the full response for the query; only new topology snapshots need hydration.
          if (snapshot.view === 'topology') snapshot = await readFullSettings(client, epoch);
        }
        if (epoch!==service.epoch) return;
        const hydrated = settingsPending();
        const changed = snapshot.revision !== service.snapshot?.revision;
        const focusedField = main.contains(document.activeElement) && document.activeElement.matches('input,textarea,select')
          && !document.activeElement.closest('#org-list-view');
        installSnapshot(snapshot, !editor && !focusedField);
        service.retrySettings = false;
        if ((initial || hydrated) && !editor) render();
        else if (changed && !editor && !focusedField && currentView !== 'draft-review' && visible()) render();
        else updateRuntimeStatus();
        await refreshDetail();
        if (currentView === 'overview') await refreshTopologyTasks(steadyPoll);
      } catch (error) {
        if (epoch!==service.epoch) return;
        service.error = error.message || '无法连接运行服务。';
        if (!connected()) service.phase='unavailable';
        if (initial && !editor) render(); else updateRuntimeStatus();
      }
    })().finally(() => {
      if (service.request !== request) return;
      service.request = null;
      schedulePoll();
    });
    service.request = request;
    return request;
  }
  function mergeNodeProjection(detail) {
    if (!detail?.available || !detail.instanceId || !service.snapshot) return;
    const id = detail.instanceId;
    // Parent links and the rest of the tree must be from the same configuration.
    if ((detail.node && detail.node.id !== id) || (Number.isSafeInteger(detail.revision) && detail.revision !== service.snapshot.revision)) return;
    service.details.set(id, detail);
    const incoming = detail.node;
    if (incoming && typeof incoming === 'object') {
      const applyFields = target => {
        const merged = { ...target, ...structuredClone(incoming) };
        if (!Object.hasOwn(incoming, 'execution')) delete merged.execution;
        if (!Object.hasOwn(incoming, 'executionError')) delete merged.executionError;
        if (!Object.hasOwn(incoming, 'workerSkills')) delete merged.workerSkills;
        return merged;
      };
      const snapIdx = service.snapshot.nodes.findIndex(item => item.id === id);
      if (snapIdx >= 0) service.snapshot.nodes[snapIdx] = applyFields(service.snapshot.nodes[snapIdx]);
      const stateIdx = state.nodes.findIndex(item => item.id === id);
      if (stateIdx >= 0) state.nodes[stateIdx] = applyFields(state.nodes[stateIdx]);
      if (editor && !editor.isNew && editor.value?.id === id) {
        for (const target of [editor.value, editor.original]) {
          if (!target) continue;
          if (Object.hasOwn(incoming, 'execution')) target.execution = structuredClone(incoming.execution);
          else delete target.execution;
          if (Object.hasOwn(incoming, 'executionError')) target.executionError = incoming.executionError;
          else delete target.executionError;
          if (!editor.dirty || target === editor.original) {
            if (Array.isArray(incoming.workerTools)) target.workerTools = structuredClone(incoming.workerTools);
            if (Array.isArray(incoming.workerSkills)) target.workerSkills = structuredClone(incoming.workerSkills);
            else if (target === editor.original || !editor.dirty) delete target.workerSkills;
          }
        }
      }
    }
    if (detail.runtime && Array.isArray(service.snapshot.runtime?.instances)) {
      const rtIdx = service.snapshot.runtime.instances.findIndex(item => item.instanceId === id);
      if (rtIdx >= 0) service.snapshot.runtime.instances[rtIdx] = structuredClone(detail.runtime);
      else service.snapshot.runtime.instances.push(structuredClone(detail.runtime));
    }
    // The form still displays the original metadata even when the user has not typed yet.
    // Advance its scoped save version only if every editable field still matches that form.
    if (organizationMode() && editor && !editor.dirty && !editor.isNew && editor.original?.id === id
      && incoming?.id === id && incoming.kind === editor.original.kind && Number.isSafeInteger(detail.revision) && detail.revision > editor.revision
      && organizationFields.every(key => sameField(key, editor.original[key], key === 'brainName' ? brainNameOf(incoming) : incoming[key]))) {
      editor.revision = detail.revision;
    }
    document.dispatchEvent(new Event('jarvis:organization-updated'));
  }
  async function refreshOrganizationProjection(id) {
    if (discarded || !connected() || !id) return null;
    const client = apiClient();
    if (!client) return null;
    const seq = (projectionSeq.get(id) ?? 0) + 1;
    projectionSeq.set(id, seq);
    const epoch = service.epoch;
    try {
      const detail = await client.api('/api/system/' + encodeURIComponent(id));
      if (epoch !== service.epoch || projectionSeq.get(id) !== seq) return null;
      if (!detail?.available || detail.instanceId !== id || (detail.node && detail.node.id !== id)) return null;
      // Never merge a newer parent link into the old tree, even temporarily.
      const changed = Number.isSafeInteger(detail.revision) && detail.revision > service.snapshot.revision;
      if (changed) {
        const topology = await client.api('/api/system?view=topology');
        if (epoch !== service.epoch || projectionSeq.get(id) !== seq || !topology?.available ||
          topology.revision < detail.revision || topology.revision < service.snapshot.revision) return null;
        installSnapshot({ ...topology, view: service.snapshot?.view || 'configuration' }, !editor);
      }
      const stale = Number.isSafeInteger(detail.revision) && detail.revision < service.snapshot.revision;
      if (!stale) mergeNodeProjection(detail);
      if (changed && !editor && currentView === 'overview' && overviewMode === 'list') render();
      else updateRuntimeStatus();
      if (stale) return null;
      return detail;
    } catch {
      return null;
    }
  }
  async function refreshDetail() {
    if (!visible() || !connected() || settingsPending() || !service.snapshot.configured || !['runtime','workers'].includes(currentView)) return;
    const id = currentInstanceId;
    const epoch=service.epoch;
    try {
      const detail = await apiClient().api('/api/system/' + encodeURIComponent(id));
      if (epoch!==service.epoch) return;
      if (detail.instanceId === id) mergeNodeProjection(detail);
      if (currentInstanceId === id) updateRuntimeStatus();
    } catch (error) {
      if (epoch!==service.epoch) return;
      service.details.set(id,{instanceId:id,queryError:error.message});
      if (currentInstanceId === id) updateRuntimeStatus();
    }
  }
  function ensureService() {
    if (service.phase !== 'idle') return false;
    if (!apiClient()) { service.phase='unavailable'; return false; }
    service.phase='loading'; refreshService(true); return true;
  }
  function viewNavigation() {
    const active = currentView === 'editor' ? '' : currentView;
    const entries = [['overview','概览'],['children','下级组织',directInstances().length],['workers','本组织执行团队'],['runtime','运行状态']];
    return `<nav class="composition-views" aria-label="当前组织管理">${entries.map(([view,label,count]) => `<button type="button" data-view="${view}"${view === active ? ' aria-current="page"' : ''}>${label}${count === undefined ? '' : `<span class="nav-count">${count}</span>`}</button>`).join('')}<span class="draft-label">${connected()?'系统配置':'配置草稿'}</span></nav>`;
  }
  function breadcrumb() {
    const n = node(currentInstanceId);
    const breadcrumbs = ancestry(n.id).map((item,i,items) => `<button type="button" data-action="enter-instance" data-id="${escape(item.id)}"${i === items.length-1 ? ' aria-current="location"' : ''}>${escape(item.name)}</button>`).join(`<span class="breadcrumb-divider">${icon('chevron')}</span>`);
    return `<nav class="instance-breadcrumb" aria-label="组织层级"><span>SuperJarvis</span><span class="breadcrumb-divider">${icon('chevron')}</span>${breadcrumbs}</nav>`;
  }
  function heading() {
    const n = node(currentInstanceId);
    return `${breadcrumb()}<div class="page-heading" data-current-instance="${escape(n.id)}"><div class="title-block"><h1 id="composition-title" tabindex="-1">${escape(n.name)}</h1><p>${escape(n.description)}</p></div><div class="heading-actions">${pill(n)}${button('组织设置','edit',n.id,'secondary','settings')}</div></div>${viewNavigation()}`;
  }
  const normalizeOrgName = value => String(value ?? '').trim().normalize('NFKC').toLowerCase();
  function ancestry(id, nodes = state.nodes) {
    const result = []; let current = nodes.find(item => item.id === id);
    while (current) { result.unshift(current); current = nodes.find(item => item.id === current.parent); }
    return result;
  }
  const batchPath = id => JSON.stringify(ancestry(id, service.snapshot.nodes).map(item => item.id));
  const organizationPath = id => ancestry(id).map(item => item.name).join(' / ');
  function collectSubtreeIds(rootTargetId) {
    const ids = new Set([rootTargetId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const item of state.nodes) {
        if (item.kind !== 'worker' && item.parent && ids.has(item.parent) && !ids.has(item.id)) {
          ids.add(item.id);
          changed = true;
        }
      }
    }
    return ids;
  }
  function blockerStatusLabel(status) {
    return ({ awaiting_input: '等待人工', blocked: '等待处理', stopping: '取消收尾中', running: '执行中', queued: '排队中', preparing: '交接中', paused: '已暂停', unknown: '待收尾' })[status] || status || '待收尾';
  }
  function renderBlockersPanel(blockers) {
    if (!Array.isArray(blockers) || !blockers.length) return '';
    const groups = new Map();
    for (const blocker of blockers) {
      const id = typeof blocker?.instanceId === 'string' && blocker.instanceId ? blocker.instanceId : '';
      const orgName = node(id)?.name || blocker?.organization || id || '相关组织';
      const key = `${id}::${orgName}`;
      if (!groups.has(key)) groups.set(key, { instanceId: id, organization: orgName, items: [] });
      groups.get(key).items.push(blocker);
    }
    const groupsHtml = [...groups.values()].map(group => {
      const orgHref = group.instanceId ? `${organizationBase}/${encodeURIComponent(group.instanceId)}/organization` : '';
      const rows = group.items.map(item => {
        const title = item?.title || item?.kind || '未结束工作';
        const statusText = blockerStatusLabel(item?.status);
        const ticketId = typeof item?.ticketId === 'string' && item.ticketId ? item.ticketId : '';
        const traceQuery = ticketId ? (group.instanceId ? `ticket:${group.instanceId}:${ticketId}` : ticketId) : '';
        const ticketLink = ticketId ? `<a class="org-blocker-link" href="#logs?trace=${encodeURIComponent(traceQuery)}" data-action="blocker-navigate">查看工单 ${escape(ticketId)}</a>` : '';
        return `<li class="org-blocker-item"><span class="org-blocker-main"><strong>${escape(title)}</strong><span class="status-pill pending">${escape(statusText)}</span></span>${ticketLink ? `<span class="org-blocker-links">${ticketLink}</span>` : ''}</li>`;
      }).join('');
      const headLink = orgHref ? `<a class="org-blocker-link" href="${escape(orgHref)}" data-action="blocker-navigate">打开组织</a>` : '';
      return `<section class="org-blocker-group"><header class="org-blocker-group-head"><strong>${escape(group.organization)}（${group.items.length}）</strong>${headLink}</header><ul class="org-blocker-list">${rows}</ul></section>`;
    }).join('');
    return `<div class="org-blockers-panel" data-move-blockers role="region" aria-label="阻塞移动的进行中工作"><p class="org-blockers-summary">以下 ${blockers.length} 项进行中工作需收尾后才能移动：</p>${groupsHtml}</div>`;
  }
  function treeSelectorRowsHtml({ nodes = state.nodes, selectedId = '', currentParentId = '', disabledReasons = new Map(), searchQuery = '', action = 'move-select-parent' } = {}) {
    const byParent = new Map();
    for (const item of nodes) {
      if (item.kind === 'worker') continue;
      const key = item.parent || '__root__';
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(item);
    }
    const all = [];
    const pathNames = (id) => {
      const res = [];
      let cur = nodes.find(n => n.id === id);
      while (cur) { res.unshift(cur.name); cur = cur.parent ? nodes.find(n => n.id === cur.parent) : null; }
      return res.join(' / ');
    };
    const walk = (item, depth) => {
      all.push({ node: item, depth, path: pathNames(item.id) });
      for (const child of byParent.get(item.id) || []) walk(child, depth + 1);
    };
    const rootNode = nodes.find(n => n.id === rootId()) || nodes[0];
    if (rootNode) walk(rootNode, 0);
    const q = String(searchQuery || '').trim().toLowerCase();
    let visibleEntries = all;
    if (q) {
      const keepIds = new Set();
      for (const entry of all) {
        const hay = `${entry.node.name} ${entry.node.description || ''} ${entry.path}`.toLowerCase();
        if (hay.includes(q)) {
          let cur = entry.node;
          while (cur) {
            keepIds.add(cur.id);
            cur = cur.parent ? nodes.find(n => n.id === cur.parent) : null;
          }
        }
      }
      visibleEntries = all.filter(entry => keepIds.has(entry.node.id));
    }
    if (!visibleEntries.length) return '<p class="org-tree-empty">没有匹配的可选上级组织</p>';
    return visibleEntries.map(({ node: org, depth, path }) => {
      const reason = disabledReasons instanceof Map ? (disabledReasons.get(org.id) || '') : (typeof disabledReasons === 'function' ? (disabledReasons(org) || '') : '');
      const selected = org.id === selectedId;
      const isCurrent = currentParentId && org.id === currentParentId;
      const statusText = connected() ? runtimeLabel(org.id) : '';
      const meta = [isCurrent ? '当前上级' : '', statusText, reason].filter(Boolean).join(' · ');
      return `<button type="button" class="org-tree-option${selected ? ' is-selected' : ''}${reason ? ' is-disabled' : ''}" data-action="${escape(action)}" data-id="${escape(org.id)}" style="--org-depth:${Math.min(depth, 5)}" title="${escape(path)}" aria-selected="${selected}"${reason ? ' disabled' : ''}>${icon(org.kind === 'root' ? 'layers' : 'box')}<span class="org-tree-option-name">${escape(org.name)}</span>${meta ? `<span class="org-tree-option-meta">${escape(meta)}</span>` : ''}</button>`;
    }).join('');
  }
  function renderOrgTreeSelector(opts = {}) {
    const inputId = opts.inputId || 'org-tree-selector-search';
    return `<div class="org-tree-selector" data-org-tree-selector><label class="org-tree-search">${icon('search')}<input id="${escape(inputId)}" type="search" value="${escape(opts.searchQuery || '')}" placeholder="筛选目标上级组织" autocomplete="off"></label><div class="org-tree-options" role="listbox" aria-label="目标上级组织">${treeSelectorRowsHtml(opts)}</div></div>`;
  }
  function moveDisabledReasons(targetId) {
    const reasons = new Map();
    for (const id of collectSubtreeIds(targetId)) {
      reasons.set(id, id === targetId ? '当前组织' : '当前下级，不可选');
    }
    return reasons;
  }
  function updateMoveTreeOptions() {
    if (!moveDialog) return;
    const optionsEl = moveModalHost.querySelector('.org-tree-options');
    const n = node(moveDialog.targetId);
    if (!optionsEl || !n) return;
    optionsEl.innerHTML = treeSelectorRowsHtml({
      nodes: state.nodes,
      selectedId: moveDialog.selectedParentId,
      currentParentId: n.parent,
      disabledReasons: moveDisabledReasons(n.id),
      searchQuery: moveDialog.search,
      action: 'move-select-parent',
    });
  }
  function closeMoveDialog() {
    if (moveDialog?.busy) return;
    moveDialog = null;
    renderMoveDialog();
  }
  function openMoveDialog(id) {
    if (!connected() || !service.clientReady || service.busy) return;
    if (editor && (editor.dirty || engineDirty() || routerModelDirty())) {
      announce('请先保存或取消当前编辑草稿，再移动组织。');
      return;
    }
    const target = node(id);
    if (!target || target.kind !== 'instance') return;
    moveDialog = {
      targetId: id,
      selectedParentId: target.parent || rootId(),
      search: '',
      busy: false,
      error: '',
      blockers: [],
      conflict: false,
    };
    renderMoveDialog();
    moveModalHost.querySelector('#org-move-tree-search')?.focus();
  }
  function renderMoveDialog() {
    if (!moveDialog || !connected()) {
      moveModalHost.hidden = true;
      moveModalHost.replaceChildren();
      return;
    }
    const n = node(moveDialog.targetId);
    moveModalHost.hidden = false;
    if (!n) {
      moveModalHost.innerHTML = `<div class="org-modal-backdrop" role="presentation"><div class="org-modal" role="dialog" aria-modal="true" aria-labelledby="org-move-title"><div class="org-modal-head"><h2 id="org-move-title">移动组织</h2>${button('关闭', 'move-dialog-close', '', 'quiet')}</div><p class="field-error" role="alert">此组织已不存在或已在其他位置移除，请刷新后重试。</p><div class="org-modal-foot">${button('关闭', 'move-dialog-close', '', 'secondary')}</div></div></div>`;
      return;
    }
    const disabledReasons = moveDisabledReasons(n.id);
    const oldPath = organizationPath(n.id);
    const targetParent = node(moveDialog.selectedParentId);
    const newPath = targetParent ? `${organizationPath(targetParent.id)} / ${n.name}` : n.name;
    const descCount = Math.max(0, collectSubtreeIds(n.id).size - 1);
    const unchanged = !moveDialog.selectedParentId || moveDialog.selectedParentId === n.parent || disabledReasons.has(moveDialog.selectedParentId);
    const confirmLabel = moveDialog.blockers.length || moveDialog.conflict ? '重试移动' : '确认移动';
    moveModalHost.innerHTML = `<div class="org-modal-backdrop" role="presentation"><div class="org-modal" id="org-move-modal" role="dialog" aria-modal="true" aria-labelledby="org-move-title"><div class="org-modal-head"><div><h2 id="org-move-title">移动组织 · ${escape(n.name)}</h2><p class="org-modal-sub">${descCount > 0 ? `将连同 ${descCount} 个下级组织一起迁移归属` : '仅移动当前组织归属'}</p></div><button type="button" class="btn quiet" data-action="move-dialog-close"${moveDialog.busy ? ' disabled' : ''}>关闭</button></div><div class="org-modal-body"><dl class="org-move-preview"><div><dt>原路径</dt><dd>${escape(oldPath)}</dd></div><div><dt>新路径</dt><dd>${escape(newPath)}</dd></div></dl>${renderOrgTreeSelector({ nodes: state.nodes, selectedId: moveDialog.selectedParentId, currentParentId: n.parent, disabledReasons, searchQuery: moveDialog.search, action: 'move-select-parent', inputId: 'org-move-tree-search' })}<p class="field-error" id="org-move-error" role="alert"${moveDialog.error ? '' : ' hidden'}>${escape(moveDialog.error)}</p><div id="org-move-blockers"${moveDialog.blockers.length ? '' : ' hidden'}>${renderBlockersPanel(moveDialog.blockers)}</div></div><div class="org-modal-foot"><span class="muted">旧工单与工作区保持不变；新派工按新上级校验</span><div class="org-modal-actions"><button type="button" class="btn secondary" data-action="move-dialog-close"${moveDialog.busy ? ' disabled' : ''}>取消</button><button type="button" class="btn primary" data-action="move-dialog-confirm"${moveDialog.busy || unchanged ? ' disabled' : ''}>${moveDialog.busy ? '正在移动…' : confirmLabel}</button></div></div></div></div>`;
  }
  async function confirmMoveDialog() {
    if (!moveDialog || moveDialog.busy || service.busy || !connected() || !service.snapshot) return;
    const n = node(moveDialog.targetId);
    const nextParent = moveDialog.selectedParentId;
    if (!n || !nextParent || nextParent === n.parent || moveDisabledReasons(n.id).has(nextParent)) return;
    const dialog = moveDialog, revision = service.snapshot.revision;
    const release = acquireServiceBusy();
    try {
      dialog.busy = true; dialog.error = ''; dialog.conflict = false;
      renderMoveDialog();
      let snapshot = await apiClient().api('/api/system', 'PUT', { revision, update: { id: n.id, changes: { parent: nextParent } } });
      const matches = actual => actual?.available && Number.isSafeInteger(actual.revision) && actual.revision >= revision + 1
        && actual.nodes?.some(item => item.id === n.id && item.parent === nextParent);
      if (!matches(snapshot)) throw new Error('暂时无法确认组织移动结果，请重新读取后核对。');
      snapshot = await apiClient().api('/api/system?view=topology');
      if (!matches(snapshot)) throw new Error('移动后的组织配置已有变化，请重新读取后核对。');
      snapshot = { ...snapshot, view: service.snapshot?.view || 'configuration' };
      installSnapshot(snapshot, true);
      if (editor && editor.value?.id === n.id && !editor.isNew) {
        editor.revision = snapshot.revision;
        if (editor.original) editor.original.parent = nextParent;
        if (!editor.dirty) editor.value.parent = nextParent;
      }
      if (moveDialog === dialog) {
        moveDialog = null;
        renderMoveDialog();
      }
      render();
      announce(`已将「${n.name}」移动到「${nameOf(nextParent)}」下，新派工按新归属处理。`);
    } catch (error) {
      if (moveDialog === dialog) {
        dialog.error = error.message || '移动组织失败，请重试。';
        dialog.blockers = Array.isArray(error.blockers) ? error.blockers : [];
        if (error.status === 409 && !dialog.blockers.length) {
          dialog.conflict = true;
          try {
            const latest = await apiClient().api('/api/system?view=topology');
            if (latest?.available) installSnapshot(latest, true);
          } catch {}
        }
      }
    } finally {
      if (moveDialog === dialog) dialog.busy = false;
      release();
      renderMoveDialog();
    }
  }
  function render() {
    if (batchDialog && (currentView !== 'overview' || requestedEditorRoute || overviewMode !== 'list' || batchDialog.scope !== currentInstanceId)) closeBatchDialog(false);
    if (currentView !== 'overview' || requestedEditorRoute || overviewMode !== 'list') listBatchConfirm = null;
    if (currentView !== 'overview' || requestedEditorRoute) detachTopologyCanvas();
    if (currentView!=='editor') { unmountEngine(); unmountRouterModel(); }
    ensureService();
    if (service.phase === 'loading') { rail.hidden=true; page.classList.remove('has-directory-rail','rail-collapsed'); page.classList.remove('topology-mode'); main.innerHTML=`<div class="empty-state" role="status"><h1 id="composition-title" tabindex="-1">${organizationMode()?'组织架构管理':'系统管理'}</h1><p>正在读取系统配置…</p></div>`; return; }
    if (organizationMode() && !connected()) { rail.hidden=true; page.classList.remove('has-directory-rail','rail-collapsed'); page.classList.remove('topology-mode'); main.innerHTML=`<div class="empty-state" role="status"><h1 id="composition-title" tabindex="-1">暂时无法读取组织配置</h1><p>${escape(service.error || '请重新连接后再试。')}</p>${button('重新连接','system-retry','','secondary')}</div>`; return; }
    if (connected() && !editor) { state={version:1,nodes:structuredClone(service.snapshot.nodes)}; if (!node(currentInstanceId)) currentInstanceId=rootId(); }
    if (requestedEditorRoute && settingsPending()) {
      page.classList.remove('topology-mode'); syncDirectoryRail();
      const issue=service.error || service.readinessError;
      main.innerHTML=`<div class="empty-state" role="status"><h1 id="composition-title" tabindex="-1">组织架构管理</h1><p>${escape(issue || (!service.clientReady?'工作区正在连接，暂不能修改。':'正在读取执行设置…'))}</p>${issue?button('重新连接','system-retry','','secondary'):''}</div>`;
      return;
    }
    if (requestedEditorRoute && connected()) {
      const {id,tab,section}=requestedEditorRoute; requestedEditorRoute=null;
      if (node(id) && node(id).kind!=='worker') {
        if (editor?.value.id===id) selectEditorTab(tab,section);
        else { currentInstanceId=id; openEditor(id,false,tab,section); return; }
      } else { syncDirectoryRail(); main.innerHTML=`<div class="empty-state"><h1 id="composition-title" tabindex="-1">找不到此组织</h1><p>此组织可能已被移除。</p><a href="${organizationBase}">返回组织架构</a></div>`; return; }
    }
    page.classList.toggle('topology-mode', currentView === 'overview');
    if (currentView === 'draft-review') renderDraftReview();
    else if (currentView === 'editor') renderEditor();
    else if (currentView === 'overview') renderOverview();
    else if (currentView === 'children') renderChildren();
    else if (currentView === 'workers') renderWorkers();
    else renderRuntime();
    main.querySelector('.system-service-note')?.remove();
    main.insertAdjacentHTML('afterbegin',serviceNotice());
    syncDirectoryRail(); updateRuntimeStatus(); schedulePoll();
    if (currentView === 'runtime' || currentView === 'workers') refreshDetail();
  }
  const directInstances = () => children(currentInstanceId).filter(n => n.kind === 'instance');
  const matchesSearch = n => `${n.name} ${n.description} ${n.capabilities}`.toLowerCase().includes(search.toLowerCase());
  function childCards(items) {
    if (!items.length) return `<div class="empty-state">${icon(search ? 'search' : 'layers')}<h2>${search ? '本层没有匹配的组织' : '这里还没有下级组织'}</h2><p>${search ? '试试其他名称或能力。' : '可以为当前组织添加直属下级。'}</p></div>`;
    return `<div class="child-list">${items.map(n => `<article class="child-row" data-instance-id="${escape(n.id)}">${tile(n)}<div class="row-main"><h3>${escape(n.name)}</h3><p>${escape(n.description)}</p></div><span class="child-count">${children(n.id).filter(child => child.kind === 'instance').length} 个下级组织</span>${pill(n)}${button('进入组织','enter-instance',n.id,'quiet','arrow')}</article>`).join('')}</div>`;
  }
  function childrenSection() {
    return `<section class="children-section" aria-label="下级组织"><div class="section-title"><div><h2>下级组织 <span class="section-count">${directInstances().length}</span></h2><p>直属于 ${escape(nameOf(currentInstanceId))}</p></div>${button('添加下级组织','add-instance','','secondary','plus')}</div><div id="instance-list">${childCards(directInstances())}</div></section>`;
  }
  function cancelTopologyLinks() {
    if (topologyLinkFrame !== null && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(topologyLinkFrame);
    topologyLinkFrame = null;
  }
  function scheduleTopologyLinks() {
    if (topologyLinkFrame !== null || !topologyView) return;
    if (typeof window.requestAnimationFrame !== 'function') { refreshTopologyLayout(); return; }
    topologyLinkFrame = window.requestAnimationFrame(refreshTopologyLayout);
  }
  function refreshTopologyLayout() {
    topologyLinkFrame = null;
    if (!topologyView?.canvas.isConnected) return;
    sizeTopologyCanvas(topologyView);
    drawTopologyLinks();
  }
  function ensureDirectoryRailShell() {
    if (rail.firstElementChild) return;
    rail.innerHTML = `<div class="org-rail-header">
      <div class="org-rail-title-row"><h2>组织目录</h2>
        <div class="org-rail-head-actions">
          <button type="button" class="org-rail-add" data-action="rail-add" title="添加下级组织">${icon('plus')}<span>添加组织</span></button>
          <button type="button" class="org-rail-collapse" data-action="toggle-org-rail" aria-controls="org-rail-controls org-rail-list">${icon('chevron')}<span></span></button>
        </div>
      </div>
      <div class="org-rail-overview"><p class="org-rail-summary" data-rail-summary></p><button type="button" data-action="toggle-all-rail-branches" aria-controls="org-rail-list"></button></div>
    </div>
    <div class="org-rail-controls" id="org-rail-controls">
      <label class="org-rail-search">${icon('search')}<input id="org-rail-search" type="search" aria-label="筛选组织名称或职责" placeholder="筛选组织名称或职责" autocomplete="off"></label>
      <div class="org-rail-filters" role="group" aria-label="运行状态筛选">
        <button type="button" data-action="rail-filter" data-id="all" aria-pressed="true">全部</button>
        <button type="button" data-action="rail-filter" data-id="running" aria-pressed="false">运行中</button>
        <button type="button" data-action="rail-filter" data-id="stopped" aria-pressed="false">已停止</button>
        <button type="button" data-action="rail-filter" data-id="issue" aria-pressed="false">异常</button>
      </div>
      <div class="org-rail-batch">
        <button type="button" class="btn secondary" data-action="batch-request" data-id="start">${icon('play')}<span>全部启动</span></button>
        <button type="button" class="btn secondary" data-action="batch-request" data-id="stop">${icon('stop')}<span>全部停止</span></button>
      </div>
      <div class="org-rail-branch-batch" id="org-rail-branch-batch" hidden></div>
      <div class="org-batch-confirm" id="org-batch-confirm" role="status" hidden></div>
    </div><div class="org-rail-list" id="org-rail-list"></div>`;
  }
  function directoryChildCounts(entries) {
    const counts = new Map();
    for (const { node: org } of entries) {
      if (org.parent) counts.set(org.parent, (counts.get(org.parent) || 0) + 1);
    }
    return counts;
  }
  function toggleDirectory(action, id) {
    if (action === 'toggle-org-rail') railCollapsed = !railCollapsed;
    else {
      // Filtered results always show all matches. Leave the saved tree untouched.
      if (railSearch.trim() || railFilter !== 'all') return;
      const parents = directoryChildCounts(flattenHierarchy());
      if (action === 'toggle-rail-branch') {
        if (!parents.has(id)) return;
        if (foldedIds.has(id)) foldedIds.delete(id); else foldedIds.add(id);
      } else {
        const expand = [...parents.keys()].some(parent => foldedIds.has(parent));
        foldedIds = expand ? new Set() : new Set(parents.keys());
      }
    }
    saveDirectoryPreferences();
    syncDirectoryRail();
  }
  function syncDirectoryRail() {
    if (!organizationMode() || !connected()) {
      rail.hidden = true;
      page.classList.remove('has-directory-rail', 'rail-collapsed');
      return;
    }
    rail.hidden = false;
    page.classList.add('has-directory-rail');
    page.classList.toggle('rail-collapsed', railCollapsed);
    ensureDirectoryRailShell();
    const toggleBtn = rail.querySelector('[data-action="toggle-org-rail"]');
    const toggleText = railCollapsed ? '展开目录' : '收起目录';
    if (toggleBtn.title !== toggleText) {
      toggleBtn.title = toggleText;
      toggleBtn.setAttribute('aria-label', toggleText);
      toggleBtn.setAttribute('aria-expanded', String(!railCollapsed));
      toggleBtn.querySelector('span').textContent = toggleText;
    }
    const searchInput = byId('org-rail-search');
    if (searchInput.value !== railSearch) searchInput.value = railSearch;
    const addBtn = rail.querySelector('[data-action="rail-add"]');
    if (addBtn) addBtn.disabled = service.busy || settingsPending();
    const allOrgs = flattenHierarchy();
    let runningCount = 0, stoppedCount = 0, issueCount = 0, startableCount = 0, stoppableCount = 0;
    for (const { node: org } of allOrgs) {
      const cat = runtimeCategory(org.id);
      if (cat === 'running') runningCount++;
      else if (cat === 'issue') issueCount++;
      else if (cat === 'stopped') stoppedCount++;
      const rt = runtimeOf(org.id);
      if (canBatchStart(rt, org.id)) startableCount++;
      if (canBatchStop(rt)) stoppableCount++;
    }
    const summaryText = `${allOrgs.length} 组织 · ${runningCount} 运行 · ${stoppedCount} 停止${issueCount ? ` · ${issueCount} 异常` : ''}`;
    const summaryEl = rail.querySelector('[data-rail-summary]');
    if (summaryEl && summaryEl.textContent !== summaryText) summaryEl.textContent = summaryText;
    for (const btn of rail.querySelectorAll('[data-action="rail-filter"]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.id === railFilter));
    }
    const configured = !!service.snapshot?.configured && !service.error && !settingsPending() && !service.busy;
    const batchStartBtn = rail.querySelector('[data-action="batch-request"][data-id="start"]');
    const batchStopBtn = rail.querySelector('[data-action="batch-request"][data-id="stop"]');
    if (batchStartBtn) batchStartBtn.disabled = !configured || startableCount === 0;
    if (batchStopBtn) batchStopBtn.disabled = !configured || stoppableCount === 0;
    const activeOrgId = editor && editor.value?.id ? editor.value.id : currentInstanceId;
    const branchBox = byId('org-rail-branch-batch');
    if (branchBox) {
      const showBranch = activeOrgId && activeOrgId !== rootId() && subtreeControlCounts(activeOrgId).total > 1;
      const branchHtml = showBranch
        ? `<p class="org-rail-branch-title">当前分支 · ${escape(nameOf(activeOrgId))}</p><div class="org-rail-branch-btns">${branchControlButtonsHtml(activeOrgId, { compact: true })}</div>`
        : '';
      if (branchBox._rendered !== branchHtml) {
        branchBox._rendered = branchHtml;
        branchBox.innerHTML = branchHtml;
      }
      branchBox.hidden = !branchHtml;
    }
    const batchBox = byId('org-batch-confirm');
    if (batchBox) {
      let batchHtml = '';
      if (batchProgress) {
        const label = batchProgress.action === 'start' ? '启动' : '停止';
        const scopePart = batchProgress.scopeName ? `批量${label}「${escape(batchProgress.scopeName)}」分支` : `批量${label}`;
        batchHtml = `<p>正在${scopePart}（${batchProgress.done}/${batchProgress.total}）${batchProgress.currentName ? ` · ${escape(batchProgress.currentName)}` : ''}</p>`;
      } else if (pendingBatchAction) {
        const counts = subtreeControlCounts(pendingBatchAction.scopeId);
        const count = pendingBatchAction.action === 'start' ? counts.startable : counts.stoppable;
        if (count === 0) {
          pendingBatchAction = null;
        } else {
          const scopeLabel = pendingBatchAction.scopeId ? nameOf(pendingBatchAction.scopeId) : '';
          const msg = pendingBatchAction.action === 'start'
            ? (scopeLabel ? `依次启动「${scopeLabel}」及下级共 ${count} 个未运行组织（自上而下）？` : `依次启动 ${count} 个未运行的组织（自上而下）？`)
            : (scopeLabel ? `依次停止「${scopeLabel}」及下级共 ${count} 个运行中组织（自下而上）？` : `依次停止 ${count} 个运行中的组织（自下而上）？`);
          batchHtml = `<p>${escape(msg)}</p><div class="org-batch-actions">${button('确认执行', 'batch-confirm', '', 'primary')}${button('取消', 'batch-cancel', '', 'secondary')}</div>`;
        }
      }
      if (batchBox._rendered !== batchHtml) {
        batchBox._rendered = batchHtml;
        batchBox.innerHTML = batchHtml;
      }
      batchBox.hidden = !batchHtml;
    }
    const listEl = byId('org-rail-list');
    if (!listEl) return;
    const q = railSearch.trim().toLowerCase();
    const childCounts = directoryChildCounts(allOrgs);
    const filtering = !!q || railFilter !== 'all';
    const foldAll = rail.querySelector('[data-action="toggle-all-rail-branches"]');
    foldAll.hidden = filtering || !childCounts.size;
    const foldLabel = [...childCounts.keys()].some(id => foldedIds.has(id)) ? '全部展开' : '全部收起';
    if (foldAll.textContent !== foldLabel) foldAll.textContent = foldLabel;

    // Filter the preorder rows only. Counts, blockers, copy and batch control use the full hierarchy.
    let foldedDepth = Infinity;
    const filtered = allOrgs.filter(({ node: org, depth }) => {
      if (filtering) {
        if (railFilter !== 'all' && runtimeCategory(org.id) !== railFilter) return false;
        return !q || `${org.name} ${org.description || ''} ${org.capabilities || ''} ${org.id}`.toLowerCase().includes(q);
      }
      if (depth > foldedDepth) return false;
      foldedDepth = foldedIds.has(org.id) ? depth : Infinity;
      return true;
    });
    const rowsHtml = filtered.length ? filtered.map(({ node: org, depth }) => {
      const stateAttr = runtimeStateAttr(org.id);
      const selected = org.id === activeOrgId;
      const guide = blockedGuide(org.id, runtimeOf(org.id));
      const statusText = guide ? `等待设置 · ${guide.shortTag}` : runtimeLabel(org.id);
      const titleText = guide ? `${org.name} · ${guide.shortReason}` : `${org.name} · ${statusText}`;
      const id = escape(org.id), name = escape(org.name), count = childCounts.get(org.id);
      const folded = !filtering && foldedIds.has(org.id);
      const branchLabel = filtering ? '筛选时显示所有匹配组织' : `${folded ? '展开' : '收起'} ${name} 的 ${count} 个直属下级`;
      const disclosure = count
        ? `<button type="button" class="org-rail-disclosure" data-action="toggle-rail-branch" data-id="${id}" data-instance-id="${id}" aria-expanded="${!folded}" aria-label="${branchLabel}" title="${branchLabel}"${filtering ? ' disabled' : ''}>${folded ? '▸' : '▾'}</button>`
        : '<span class="org-rail-indent" aria-hidden="true"></span>';
      return `<div class="org-rail-item${selected ? ' is-active is-selected' : ''}" data-rail-org="${id}" data-runtime-state="${stateAttr}" style="--org-depth:${Math.min(depth, 4)}">
        ${disclosure}
        <button type="button" class="org-rail-select" data-action="rail-select" data-id="${id}" title="${escape(titleText)}"${selected ? ' aria-current="true"' : ''}>
          <i class="org-dot" aria-hidden="true"></i>
          <span class="org-rail-name">${name}${count && folded ? `<span class="org-rail-child-count" aria-hidden="true">+${count}</span>` : ''}</span>
          <span class="org-rail-state" data-rail-status="${id}">${stateAttr === 'sleeping' ? sleepName + '<span class="sr-only"> · ' + sleepHint + '</span>' : escape(statusText)}</span>
        </button>
        <div class="org-rail-item-actions">
          ${inlineActionButton(org.id, true)}
          <div class="org-rail-secondary">
            ${org.kind === 'instance' ? `<button type="button" class="org-rail-copy" data-action="copy-org-open" data-id="${id}" aria-label="复制 ${name}" title="复制…"${settingsPending() ? ' disabled' : ''}>${icon('copy')}</button>
              <button type="button" class="org-rail-move" data-action="move-org-open" data-id="${id}" aria-label="移动 ${name}" title="移动到…"${!service.clientReady ? ' disabled' : ''}>${icon('move')}</button>` : ''}
            <button type="button" class="org-rail-cfg" data-action="rail-config" data-id="${id}" aria-label="设置 ${name}" title="组织设置"${settingsPending() ? ' disabled' : ''}>${icon('settings')}</button>
          </div>
        </div>
      </div>`;
    }).join('') : `<p class="org-rail-empty">${allOrgs.length ? '没有匹配的组织' : '暂无组织'}</p>`;
    if (listEl._rendered !== rowsHtml) {
      const focus = listEl.contains(document.activeElement) ? document.activeElement.dataset : null;
      listEl._rendered = rowsHtml;
      listEl.innerHTML = rowsHtml;
      if (focus) [...listEl.querySelectorAll('[data-action]')].find(el =>
        el.dataset.action === focus.action && el.dataset.id === focus.id)?.focus({ preventScroll: true });
    }
  }
  function pruneListSelection(nodes) {
    const orgs = nodes.filter(n => n.kind !== 'worker');
    const parents = new Set(orgs.map(n => n.parent));
    const before = listFoldedIds.size;
    for (const id of listFoldedIds) if (!parents.has(id)) listFoldedIds.delete(id);
    if (before !== listFoldedIds.size) saveDirectoryPreferences();
    for (const id of listSelectedIds) if (!orgs.some(n => n.id === id)) listSelectedIds.delete(id);
    if (listBatchConfirm?.ids.some(id => !listSelectedIds.has(id))) listBatchConfirm = null;
  }
  function listEntries() {
    const all = flattenHierarchy(currentInstanceId, 0);
    const descCounts = new Map();
    // In reverse traversal each child's total is known before its parent.
    for (let i = all.length - 1; i > 0; i--) {
      const { id, parent } = all[i].node;
      descCounts.set(parent, (descCounts.get(parent) || 0) + 1 + (descCounts.get(id) || 0));
    }
    const branches = all.map(entry => entry.node.id).filter(id => descCounts.has(id));
    const anyFolded = branches.some(id => listFoldedIds.has(id));
    const counts = { all: all.length, running: 0, stopped: 0, sleeping: 0 };
    const listStatus = id => !service.error && service.snapshot?.configured && runtimeOf(id) ? runtimeStateAttr(id) : null;
    for (const { node: item } of all) {
      const s = listStatus(item.id);
      if (s === 'running' || s === 'sleeping' || s === 'stopped') counts[s]++;
    }
    let visible;
    if (listFilter !== 'all') {
      visible = all.filter(entry => listStatus(entry.node.id) === listFilter);
    } else {
      visible = [];
      let hiddenBelow = Infinity;
      for (const entry of all) {
        if (entry.depth > hiddenBelow) continue;
        hiddenBelow = Infinity;
        visible.push(entry);
        if (descCounts.has(entry.node.id) && listFoldedIds.has(entry.node.id)) hiddenBelow = entry.depth;
      }
    }
    return { all, visible, descCounts, counts, branches, anyFolded };
  }
  function eligibleForBatch(id, action, selected) {
    const rt = runtimeOf(id);
    if (selected && !rt?.phase) return false;
    return action === 'start' ? canBatchStart(rt, id) : canBatchStop(rt) || (selected && idleSleeping(rt));
  }
  function selectedTargets(action) {
    return [...listSelectedIds].filter(id => eligibleForBatch(id, action, true));
  }
  function sameBatchTargets({ ids, action, revision }) {
    const current = selectedTargets(action);
    return !service.error && revision === service.snapshot?.revision && current.length === ids.length && current.every((id, i) => id === ids[i]);
  }
  function batchResultsHtml(results) {
    return `<ul>${results.map(r => `<li class="is-${escape(r.status)}"><strong>${escape(r.name)}</strong><span>${escape(r.detail)}</span></li>`).join('')}</ul>`;
  }
  function renderListBatchBarHtml(visibleEntries) {
    const ids = [...listSelectedIds];
    const startable = selectedTargets('start').length, stoppable = selectedTargets('stop').length;
    const activeBatch = batchProgress?.selected;
    if (!ids.length && !activeBatch) return '';
    const busy = service.busy || service.error || settingsPending() || !connected() || !service.snapshot?.configured;
    if (activeBatch) {
      const verb = batchProgress.action === 'start' ? '启动' : '停止';
      return `<div class="org-list-batch-bar is-running" id="org-list-batch-bar" role="status">
        <div class="org-list-batch-left"><strong>正在批量${verb}（${batchProgress.done}/${batchProgress.total}）</strong><span>${escape(batchProgress.currentName ? `当前：${batchProgress.currentName}` : '处理中…')}</span></div>
        ${batchProgress.rows.length ? `<div class="org-batch-results">${batchResultsHtml(batchProgress.rows)}</div>` : ''}
      </div>`;
    }
    const visibleIds = visibleEntries.map(e => e.node.id);
    const allVisibleSelected = visibleIds.length > 0 && visibleIds.every(id => listSelectedIds.has(id));
    let confirmHtml = '';
    if (listBatchConfirm) {
      const verb = listBatchConfirm.action === 'start' ? '启动' : '停止';
      const targetCount = listBatchConfirm.action === 'start' ? startable : stoppable;
      const rootWarn = listBatchConfirm.action === 'stop' && listBatchConfirm.ids.includes(rootId())
        ? '（包含集团中枢，停止后当前日常对话也会中断）' : '';
      confirmHtml = `<div class="org-list-batch-confirm" id="org-list-batch-confirm" role="status">
        <span>确认批量${verb}所选的 ${targetCount} 个组织${escape(rootWarn)}？</span>
        <div class="org-list-batch-confirm-btns">
          <button type="button" class="btn ${listBatchConfirm.action === 'stop' ? 'danger' : 'primary'}" data-action="list-batch-confirm-go"${busy || !targetCount ? ' disabled' : ''}>确认${verb}</button>
          <button type="button" class="btn secondary" data-action="list-batch-confirm-cancel">取消</button>
        </div>
      </div>`;
    }
    return `<div class="org-list-batch-bar" id="org-list-batch-bar">
      <div class="org-list-batch-row">
        <div class="org-list-batch-left">
          <strong data-list-selected-count>已选 ${ids.length} 个组织</strong>
          ${!allVisibleSelected && visibleIds.length > 1 ? '<button type="button" class="btn quiet" data-action="list-select-visible">全选当前</button>' : ''}
          <button type="button" class="btn quiet" data-action="list-clear-selection">清空</button>
        </div>
        <div class="org-list-batch-actions">
          <button type="button" class="btn secondary" data-action="list-batch-start"${busy || !startable ? ' disabled' : ''}>${icon('play')}<span>批量启动 (${startable})</span></button>
          <button type="button" class="btn secondary" data-action="list-batch-stop"${busy || !stoppable ? ' disabled' : ''}>${icon('stop')}<span>批量停止 (${stoppable})</span></button>
          <button type="button" class="btn secondary" data-action="list-batch-model-open"${busy ? ' disabled' : ''}>${icon('settings')}<span>批量换模型…</span></button>
          <button type="button" class="btn secondary" data-action="list-batch-cap-open"${busy ? ' disabled' : ''}>${icon('bots')}<span>批量调并发…</span></button>
        </div>
      </div>
      ${confirmHtml}
    </div>`;
  }
  function rememberListFocus() {
    const view = byId('org-list-view');
    const active = document.activeElement;
    if (!view) return () => {};
    const focused = view.contains(active);
    const { scrollTop, scrollLeft } = view;
    const rowId = active.closest?.('[data-list-org]')?.dataset.listOrg;
    return () => {
      const next = byId('org-list-view');
      if (!next) return;
      if (next !== view) { next.scrollTop = scrollTop; next.scrollLeft = scrollLeft; }
      if (!focused || active.isConnected) return;
      const target = [...next.querySelectorAll('button, input, summary, a')].find(el =>
        el.tagName === active.tagName && el.id === active.id && el.dataset.action === active.dataset.action &&
        el.dataset.id === active.dataset.id && el.getAttribute('href') === active.getAttribute('href') &&
        el.closest('[data-list-org]')?.dataset.listOrg === rowId);
      (target || byId('org-list-select-all'))?.focus({ preventScroll: true });
    };
  }
  function syncListSelectionUi() {
    if (overviewMode !== 'list') return;
    let view = byId('org-list-view');
    if (!view) return;
    const restore = rememberListFocus();
    const entries = listEntries();
    const visibleIds = entries.visible.map(e => e.node.id);
    const cards = [...view.querySelectorAll('[data-list-org]')];
    // A poll can swap two matching rows without changing the filter count.
    if (cards.length !== visibleIds.length || cards.some((card, i) => card.dataset.listOrg !== visibleIds[i])) {
      view.outerHTML = renderOverviewList(entries);
      view = byId('org-list-view');
      if (!view) return;
    }
    if (listBatchConfirm && !sameBatchTargets(listBatchConfirm)) listBatchConfirm = null;
    const checkedCount = visibleIds.filter(id => listSelectedIds.has(id)).length;
    const master = byId('org-list-select-all');
    master.disabled = !visibleIds.length || service.busy;
    master.checked = visibleIds.length > 0 && checkedCount === visibleIds.length;
    master.indeterminate = checkedCount > 0 && checkedCount < visibleIds.length;
    for (const cb of view.querySelectorAll('.org-list-cb')) {
      const selected = listSelectedIds.has(cb.dataset.id);
      cb.closest('.org-list-card').classList.toggle('is-selected', selected);
      if (cb.checked !== selected) cb.checked = selected;
      cb.disabled = service.busy;
    }
    for (const [id, html] of [
      ['org-list-toolbar', renderListToolbar(entries)],
      ['org-list-batch-slot', renderListBatchBarHtml(entries.visible)],
    ]) {
      const slot = byId(id);
      if (slot._rendered !== html) { slot._rendered = html; slot.innerHTML = html; }
    }
    restore();
  }
  function renderListToolbar({ all, visible, counts, branches, anyFolded }) {
    const foldBtnText = anyFolded ? '全部展开' : '收起下级';
    const filterItems = [
      ['all', `全部 ${counts.all}`],
      ['running', `运行中 ${counts.running}`],
      ['stopped', `已停止 ${counts.stopped}`],
      ...(counts.sleeping || listFilter === 'sleeping' ? [['sleeping', `休眠 ${counts.sleeping}`]] : []),
    ];
    return `<div class="org-list-toolbar-left">
        ${branches.length ? `<button type="button" class="btn secondary org-list-fold-all" data-action="toggle-all-list-branches"${listFilter !== 'all' ? ' disabled title="清除状态筛选后可折叠层级"' : ''}>${icon('layers')}<span>${foldBtnText}</span></button>` : ''}
        <div class="org-list-filters" role="group" aria-label="按运行状态筛选">
          ${filterItems.map(([key, label]) => `<button type="button" class="org-list-filter-pill${listFilter === key ? ' active' : ''}" data-action="list-filter" data-id="${key}" aria-pressed="${listFilter === key}">${label}</button>`).join('')}
        </div>
      </div>
      <div class="org-list-toolbar-right">
        <span class="org-list-count-note">显示 ${visible.length} / ${all.length} 个组织${!listSelectedIds.size && connected() ? ' · 勾选可批量操作' : ''}</span>
      </div>
    `;
  }
  function renderOverviewList({ all, visible, descCounts } = listEntries()) {
    const scope = new Set(all.map(entry => entry.node.id));
    for (const id of listSelectedIds) if (!scope.has(id)) listSelectedIds.delete(id);
    if (!all.length) return '<div class="empty-state"><p>这里还没有下级组织。</p></div>';
    const toolbarHtml = '<div class="org-list-toolbar" id="org-list-toolbar"></div><div id="org-list-batch-slot"></div>';
    const headHtml = `<div class="org-list-head">
      <label class="org-list-cb-wrap" title="全选当前显示组织"><input type="checkbox" id="org-list-select-all" aria-label="全选当前显示组织"></label>
      <span>组织与职责</span><span>状态</span><span>模型配置</span><span>并发容量</span><span class="org-list-head-ops">操作</span>
    </div>`;
    const rowsHtml = visible.length ? visible.map(({ node: item, depth }) => {
      const brainModel = effectiveBrainModel(item);
      const brainHref = item.kind === 'root' ? '#settings/model' : editorRoute(item.id, 'brain');
      const workerHref = editorRoute(item.id, 'access');
      const descText = item.description || item.capabilities || '未填写职责';
      const routerFact = organizationMode() ? `<div class="org-fact-row"><dt>分派</dt><dd><span class="org-model-val" data-org-eval-model="${escape(item.id)}" title="${escape(routerModelSummary(item))}">${escape(routerModelSummary(item))}</span><a class="org-model-edit" href="${escape(routerModelRoute(item.id))}" aria-label="更换 ${escape(item.name)} 任务分派模型">更换</a></dd></div>` : '';
      const stateAttr = runtimeStateAttr(item.id);
      const guide = blockedGuide(item.id, runtimeOf(item.id));
      const copySource = item.origin ? (item.origin.sourceName || (item.origin.sourceId ? node(item.origin.sourceId)?.name || item.origin.sourceId : '')) : '';
      const originBadge = copySource ? `<span class="org-origin-badge" title="复制自 ${escape(copySource)}">复制自 ${escape(copySource)}</span>` : '';
      const branchButtons = branchControlButtonsHtml(item.id);
      const descCount = descCounts.get(item.id) || 0;
      const isFolded = listFilter === 'all' && descCount > 0 && listFoldedIds.has(item.id);
      const toggleBtn = descCount > 0 && listFilter === 'all'
        ? `<button type="button" class="org-list-disclosure${isFolded ? ' is-folded' : ''}" data-action="toggle-list-branch" data-id="${escape(item.id)}" aria-label="${isFolded ? '展开' : '收起'} ${escape(item.name)} 的 ${descCount} 个下级" aria-expanded="${!isFolded}" title="${isFolded ? '展开下级' : '收起下级'}">${icon('chevron')}</button>`
        : '<span class="org-list-disclosure-spacer" aria-hidden="true"></span>';
      const foldedBadge = isFolded ? `<span class="proxy-child-count">+${descCount}</span>` : '';
      const selected = listSelectedIds.has(item.id);
      const selectBranchBtn = descCount > 0
        ? `<button type="button" class="btn secondary" data-action="list-select-branch" data-id="${escape(item.id)}">${icon('check')}<span>选中本分支 (${descCount + 1})</span></button>`
        : '';
      const secondaryControls = item.kind === 'instance' && connected()
        ? `${button('复制…', 'copy-org-open', item.id, 'secondary', 'copy')}${button('移动到…', 'move-org-open', item.id, 'secondary', 'move')}`
        : '';
      return `<article class="org-list-card${selected ? ' is-selected' : ''}" data-list-org="${escape(item.id)}" data-runtime-state="${stateAttr}" data-depth="${Math.min(depth, 4)}" style="--org-depth:${Math.min(depth, 4)}">
        <label class="org-list-cb-wrap"><input type="checkbox" class="org-list-cb" data-action="list-select-row" data-id="${escape(item.id)}" aria-label="选中 ${escape(item.name)}"${selected ? ' checked' : ''}></label>
        <div class="org-list-col-org">
          ${toggleBtn}
          ${tile(item)}
          <div class="org-list-name-copy">
            <div class="org-list-name-line"><h3 title="${escape(item.name)}">${escape(item.name)}</h3>${foldedBadge}${originBadge}</div>
            <p class="org-list-desc" title="${escape(descText)}">${escape(descText)}</p>
          </div>
        </div>
        <div class="org-list-col-status">${pill(item, true)}</div>
        <dl class="org-list-facts">
          <div class="org-fact-row"><dt>大脑</dt><dd><span class="org-model-val" data-brain-model="${escape(item.id)}" title="${escape(modelSummaryText(brainModel))}">${escape(modelSummaryText(brainModel))}</span><a class="org-model-edit" href="${escape(brainHref)}" aria-label="更换 ${escape(item.name)} 大脑模型">更换</a></dd></div>
          ${routerFact}
          <div class="org-fact-row"><dt>执行</dt><dd><span class="org-model-val" data-worker-model="${escape(item.id)}" title="${escape(workerModelSummary(item))}">${escape(workerModelSummary(item))}</span><a class="org-model-edit" href="${escape(workerHref)}" aria-label="更换 ${escape(item.name)} 任务执行模型">更换</a></dd></div>
        </dl>
        <div class="org-list-col-cap" data-worker-capacity="${escape(item.id)}">${escape(workerCapacity(item))}</div>
        <div class="org-list-actions">
          ${inlineActionButton(item.id)}
          ${button('配置', 'rail-config', item.id, 'secondary', 'settings')}
          <details class="org-row-more">
            <summary class="org-row-more-btn" aria-label="更多操作：${escape(item.name)}" title="更多操作">⋯</summary>
            <div class="org-row-more-menu">
              ${selectBranchBtn}
              <button type="button" class="btn secondary" data-view="runtime" data-instance-id="${escape(item.id)}">${icon('activity')}<span>运行状态</span></button>
              <span class="org-branch-actions" data-branch-actions="${escape(item.id)}">${branchButtons}</span>
              ${secondaryControls}
            </div>
          </details>
        </div>
        <div class="org-blocked-callout" data-org-blocked-guide="${escape(item.id)}"${guide ? '' : ' hidden'}>${guide ? orgBlockedCalloutHtml(guide) : ''}</div>
      </article>`;
    }).join('') : '<div class="org-list-empty">当前筛选条件下没有匹配的组织。</div>';
    return `<div class="org-list-workspace" id="org-list-view" data-revision="${escape(service.snapshot?.revision)}"><div class="org-list-shell">${toolbarHtml}<div class="org-list-cards">${headHtml}${rowsHtml}</div></div></div>`;
  }
  function renderOverview() {
    const restore = rememberListFocus();
    const previous = topologyView?.id === currentInstanceId ? {
      fit: topologyView.fit, selectedId: topologyView.selectedId,
      left: topologyView.canvas.scrollLeft, top: topologyView.canvas.scrollTop,
      width: topologyView.width, gutterX: topologyView.gutterX, gutterY: topologyView.gutterY,
    } : null;
    detachTopologyCanvas();
    lastTopologyTasksAt = 0;
    const n = node(currentInstanceId);
    const modeSwitch = `<div class="overview-mode-switch" role="group" aria-label="组织视图切换"><button type="button" class="mode-btn${overviewMode === 'topology' ? ' active' : ''}" data-action="overview-mode" data-id="topology" aria-pressed="${overviewMode === 'topology'}">${icon('network')}<span>拓扑图</span></button><button type="button" class="mode-btn${overviewMode === 'list' ? ' active' : ''}" data-action="overview-mode" data-id="list" aria-pressed="${overviewMode === 'list'}">${icon('list')}<span>列表视图</span></button></div>`;
    const bodyHtml = overviewMode === 'list'
      ? renderOverviewList()
      : `<div class="topology-blocked-bar" data-topology-blocked-bar role="status" hidden></div>
        <div class="topology-canvas" id="topology-canvas" role="region" aria-label="执行拓扑画布" aria-describedby="topology-help" tabindex="0">
          <div class="topology-plane"><div class="topology-tree" id="topology-tree"><svg class="topology-links" aria-hidden="true"></svg>${topologyBranch(n)}</div></div>
        </div>
        <p class="sr-only" id="topology-help">拖动画布空白处平移，也可按住空格或鼠标中键拖动。按住 Ctrl 或 Command 滚动可缩放。点击组织名称可居中。</p>
        <div class="topology-legend"><span class="legend-brain">${icon('brain')}大脑</span><span class="legend-agent">${icon('bots')}本组织执行团队</span><span class="legend-instance">${icon('portal')}下级组织入口</span></div>
        <div class="topology-controls" role="group" aria-label="拓扑图操作">
          ${button('全部展开','topology-expand-all','','quiet')}${button('收起下级','topology-collapse-all','','quiet')}
          <button type="button" class="btn quiet" data-action="topology-zoom-out" aria-label="缩小拓扑">−</button>
          <output id="topology-zoom" aria-label="拓扑缩放比例">${Math.round(topologyZoom*100)}%</output>
          <button type="button" class="btn quiet" data-action="topology-zoom-in" aria-label="放大拓扑">+</button>
          ${button('100%','topology-zoom-reset','','quiet')}${button('适应画布','topology-fit','','quiet','fit')}${button('居中','topology-center','','quiet','center')}
        </div>`;
    main.innerHTML = `<section class="topology-workspace" aria-label="组织与执行团队拓扑"><header class="topology-commandbar" data-current-instance="${escape(n.id)}"><div class="topology-context">${breadcrumb()}<h1 id="composition-title" class="sr-only" tabindex="-1">${escape(n.name)}</h1></div>${viewNavigation()}<div class="topology-command-actions">${modeSwitch}<span class="org-branch-actions" data-branch-actions="${escape(n.id)}">${branchControlButtonsHtml(n.id)}</span>${button('组织设置','edit',n.id,'quiet','settings')}${button('添加组织','add-instance','','secondary','plus')}</div></header>${bodyHtml}</section>`;
    if (overviewMode === 'topology') {
      if (organizationMode() && service.snapshot?.configured) {
        for (const brain of main.querySelectorAll('[data-brain-id]')) {
          const id = brain.dataset.brainId;
          const tasks = document.createElement('details');
          tasks.className = 'org-tasks';
          tasks.dataset.taskOrganization = id;
          tasks.open = taskPages.get(id)?.open === true;
          tasks.innerHTML = '<summary><strong>任务动态</strong><span></span></summary><div class="org-task-page"></div>';
          brain.parentElement.append(tasks);
          tasks.addEventListener('toggle', () => {
            if (!tasks.isConnected) return;
            taskPage(id).open = tasks.open;
            if (tasks.open) {
              lastTopologyTasksAt = 0;
              if (!taskPage(id).data) void refreshTopologyTasks();
            }
            scheduleTopologyLinks();
          });
          paintTaskPage(tasks);
        }
        void refreshTopologyTasks();
      }
      mountTopologyCanvas(n.id, previous);
    } else {
      syncListSelectionUi();
      restore();
    }
  }
  function taskPage(id) {
    if (!taskPages.has(id)) taskPages.set(id, { cursor: 0, open: false, data: null, error: false });
    return taskPages.get(id);
  }
  function paintTaskPage(element) {
    const id = element.dataset.taskOrganization, page = taskPage(id), rows = page.data?.items;
    const failed = page.error || service.error || page.data?.availability === 'unavailable';
    const first = rows?.[0];
    const compact = element.querySelector('summary > span');
    const historical = page.data?.availability === 'stored' || first?.availability === 'stored';
    const target = first?.execution?.kind === 'delegated' ? first.execution.name || first.execution.instanceId : '';
    compact.textContent = failed ? '状态未同步' : first ? [historical ? '上次记录' : '', first.statusLabel, target ? '→ ' + target : '', first.title].filter(Boolean).join(' · ')
      : rows ? (page.data?.fromLogs ? '本页暂无工单快照' : '暂无任务记录') : page.onDemand ? '展开查看工单记录' : '正在读取…';
    compact.dataset.status = failed || historical ? '' : first?.status || '';
    compact.title = compact.textContent;
    const panel = element.querySelector('.org-task-page');
    const content = [];
    if (failed) content.push('<p>任务状态暂时无法读取。</p>');
    else if (historical) content.push('<p>' + (page.data?.fromLogs ? '以下工单记录来自运行日志。' : '以下为该组织上次保存的记录。') + '</p>');
    if (rows?.length) {
      content.push('<ul>');
      for (const row of rows) {
        const executor = row.execution || {};
        const route = row.progress?.source === 'router' ? '任务分派 · ' + (executor.name || executor.instanceId || id)
          : executor.kind === 'delegated' ? '委派给 ' + (executor.name || executor.instanceId)
          : executor.kind === 'local' ? '本级执行' : executor.kind === 'unassigned' ? '尚未分派' : '执行方待确认';
        const trace = row.logs?.traceId;
        const time = row.updatedAt && new Date(row.updatedAt);
        content.push('<li><strong>' + escape(row.title) + '</strong><span>' + escape([row.statusLabel,route].join(' · ')) + '</span>'
          + (row.workRef ? '<code>' + escape(row.workRef) + '</code>' : '')
          + (row.matter?.title ? '<span>事项 · ' + escape(row.matter.title) + '</span>' : '<span class="muted">未关联事项</span>')
          + (row.predecessorWorkRef ? '<span>前序工单 · ' + escape(row.predecessorWorkRef) + '</span>' : '')
          + (executor.workerId ? '<span>' + (executor.kind==='delegated'?'下级执行助手':'执行助手') + ' · ' + escape(executor.workerId) + '</span>' : '')
          + (row.progress?.summary ? '<p>' + (row.progress.state==='blocked'?'受阻原因 · ':'') + escape(row.progress.summary) + '</p>' : '')
          + '<footer>' + (time && Number.isFinite(time.getTime()) ? '<time datetime="' + escape(row.updatedAt) + '">' + escape(time.toLocaleString('zh-CN',{hour12:false})) + '</time>' : '')
          + (trace ? '<a href="#logs?trace=' + escape(encodeURIComponent(trace)) + '">运行日志</a>' : '') + '</footer></li>');
      }
      content.push('</ul>');
    }
    if (page.cursor || Number.isInteger(page.data?.nextCursor)) {
      content.push('<nav aria-label="任务记录分页">');
      if (page.cursor) content.push(button('返回最新','org-tasks-first',id,'quiet'));
      if (Number.isInteger(page.data?.nextCursor)) content.push(button('下一页','org-tasks-next',id,'quiet'));
      content.push('</nav>');
    }
    const html = content.join('');
    if (panel._renderedTasks !== html) { panel.innerHTML = html; panel._renderedTasks = html; }
  }
  // Older running hosts already publish authenticated, immutable log snapshots.
  // Display those as recorded evidence while their original tasks remain active.
  async function recordedOrgTasks(id, before) {
    const client = apiClient(), params = new URLSearchParams({ organization:id, role:'worker', q:'任务状态快照', limit:'12' });
    if (before) params.set('before',String(before));
    const list = await client.api('/api/logs?' + params);
    if (!Array.isArray(list?.items)) throw new Error('无法读取工单快照');
    const entries = [], seen = new Set();
    for (const entry of list.items) {
      if (entry.organizationId !== id || entry.event !== 'core/ticket/snapshot' || !entry.refs?.ticketId || seen.has(entry.refs.ticketId)) continue;
      seen.add(entry.refs.ticketId); entries.push(entry);
    }
    const items = [];
    for (const entry of entries) {
      const detail = await client.api('/api/logs/' + entry.id), ticket = detail.detail?.record;
      if (detail.organizationId !== id || detail.event !== entry.event) continue;
      if (ticket?.id !== entry.refs.ticketId) {
        items.push({title:entry.summary,statusLabel:'状态待核实',updatedAt:entry.at,logs:{traceId:entry.traceId}});
        continue;
      }
      const assignment = ticket.assignments?.at(-1), report = assignment?.report, trace = entry.traceId;
      const statusLabel = ticket.ended ? ({completed:'已完成',stopped:'已停止'}[ticket.ended.outcome] || '已结束')
        : ({blocked:'执行受阻',failed:'执行失败',waiting:'等待后续事件',progress:'执行中',ready:'已回报'}[report?.state]
          || (assignment?.startedAt ? '已接单' : '等待执行'));
      const execution = { kind: 'unknown' };
      if (ticket.mandate?.basis?.via === 'delegation') {
        execution.kind='local';
        if (assignment?.startedAt) execution.workerId='worker-'+ticket.id;
      } else if (trace && assignment?.id && service.snapshot.nodes.some(n=>n.parent===id)) {
        const query = new URLSearchParams({organization:id, role:'runtime', trace, q:'向下级交办状态快照', limit:'5'});
        const delegates = await client.api('/api/logs?' + query).catch(()=>null);
        const row = delegates?.items?.find(r=>r.organizationId===id && r.traceId===trace && r.event==='instance/process-delegation/out/snapshot'
          && r.refs?.ticketId===ticket.id && r.refs?.assignmentId===assignment.id);
        if (row) {
          const out = (await client.api('/api/logs/'+row.id).catch(()=>null))?.detail?.record?.request;
          if (out?.parentTicketId===ticket.id && out.parentAssignmentId===assignment.id && out.targetInstanceId) {
            execution.kind='delegated'; execution.instanceId=out.targetInstanceId; execution.name=node(out.targetInstanceId)?.name;
          }
        }
      }
      const work = /^work:[^:]+:(JW-[\w-]+)$/.exec(trace || '');
      items.push({title:ticket.title,workRef:work?.[1],updatedAt:ticket.updatedAt || entry.at,statusLabel,
        status:report?.state,execution,progress:report,logs:{traceId:trace}});
    }
    return {instanceId:id,items,nextCursor:list.nextCursor,availability:'stored',fromLogs:true};
  }
  async function refreshTopologyTasks(fromPoll = false) {
    if (!visible() || currentView !== 'overview' || !organizationMode() || !service.clientReady || !service.snapshot?.configured) return;
    const revision = service.snapshot.revision;
    if (fromPoll && !main.querySelector('[data-task-organization][open]') && lastTopologyTasksRevision === revision && Date.now() - lastTopologyTasksAt < 15000) return;
    const groups = new Map();
    const elements = [...main.querySelectorAll('[data-task-organization]')];
    const fromLogs = apiClient().state?.tasksAvailable !== true;
    for (const el of elements) {
      const id = el.dataset.taskOrganization, cursor = taskPage(id).cursor;
      if (fromLogs) {
        const p=taskPage(id); p.onDemand=elements.length>4 && !el.open;
        if (p.onDemand || (p.data && p.expires>Date.now())) { paintTaskPage(el); continue; }
      }
      if (!groups.has(cursor)) groups.set(cursor, []);
      groups.get(cursor).push(id);
    }
    if (!groups.size) return;
    lastTopologyTasksAt = Date.now();
    lastTopologyTasksRevision = revision;
    await Promise.all([...groups].map(async ([cursor, ids]) => {
      const query = new URLSearchParams({ limit:'5', cursor:String(cursor) });
      for (const id of ids) query.append('organizationId',id);
      const key = revision + ':' + query;
      if (taskRequests.has(key)) return taskRequests.get(key);
      const request = (async () => {
        let organizations;
        try {
          if (fromLogs) {
            organizations = await Promise.all(ids.map(id=>recordedOrgTasks(id,cursor).catch(()=>({instanceId:id}))));
          } else {
            const result = await apiClient().api('/api/tasks?' + query);
            organizations = Array.isArray(result?.organizations) ? result.organizations : [];
          }
        } catch { organizations = []; }
        if (!visible() || currentView !== 'overview' || service.snapshot?.revision !== revision) return;
        for (const el of main.querySelectorAll('[data-task-organization]')) {
          const id = el.dataset.taskOrganization, page = taskPage(id);
          if (!ids.includes(id) || page.cursor !== cursor) continue;
          const data = organizations.find(org => org.instanceId === id);
          page.error = !Array.isArray(data?.items);
          if (!page.error) { page.data = data; page.expires = Date.now()+30000; }
          paintTaskPage(el);
        }
        scheduleTopologyLinks();
      })();
      taskRequests.set(key,request);
      try { await request; } finally { taskRequests.delete(key); }
    }));
  }
  const proxyTooltip = (w, fullState) => [w.name, fullState, w.description || w.capabilities || '未填写职责'].filter(Boolean).join(' · ');
  // Child instances expose a virtual Worker in their parent. Derive this view from
  // the existing relation instead of duplicating persisted configuration records.
  function topologyWorker(w) {
    const expanded = expandedInstances.has(w.id);
    const subCount = Math.max(0, flattenHierarchy(w.id, 0).length - 1);
    const stateAttr = runtimeStateAttr(w.id);
    const countBadge = subCount > 0 ? `<span class="proxy-child-count">+${subCount}</span>` : '';
    const fullState = connected() ? runtimeLabel(w.id) : '';
    const shortState = connected() ? compactRuntimeLabel(w.id) : '';
    const stateText = connected() ? `<span class="proxy-runtime" data-proxy-runtime="${escape(w.id)}" title="${escape(fullState)}"> · ${escape(shortState)}</span>` : '';
    const tooltip = proxyTooltip(w, fullState);
    return `<div class="topology-worker proxy-worker" data-proxy-target="${escape(w.id)}" data-worker-type="superjarvis" data-runtime-state="${stateAttr}"><button type="button" class="topology-worker-main" data-action="topology-toggle" data-id="${escape(w.id)}" aria-label="${escape(`${expanded?'收起':'展开'} ${w.name}`)}" title="${escape(tooltip)}" aria-expanded="${expanded}"><span class="topology-role-icon proxy" aria-hidden="true">${icon('portal')}</span><span class="worker-copy"><strong><span class="proxy-name">${escape(w.name)}</span>${countBadge}</strong><small><span class="execution-type superjarvis">下级组织入口</span>${stateText}</small></span><span class="worker-purpose sr-only">${escape(w.description || w.capabilities || '未填写职责')}</span><span class="proxy-disclosure"><span class="sr-only">${expanded?'收起':'展开'}</span>${icon('chevron')}</span></button><button type="button" class="topology-proxy-config" data-action="topology-config" data-id="${escape(w.id)}" aria-label="设置下级组织：${escape(w.name)}" title="设置下级组织">${icon('settings')}</button></div>`;
  }
  // Ordinary Workers are allocated by task; old group records remain only for draft compatibility.
  function topologyWorkerPool(n) {
    const expanded = expandedPools.has(n.id), name = escape(n.name), id = escape(n.id);
    const workerModelText = workerModelSummary(n);
    return `<div class="topology-worker agent-worker worker-pool${expanded?' is-expanded':''}" data-worker-id="workers:${id}" data-worker-owner="${id}" data-worker-type="agent"><button type="button" class="topology-worker-main" data-action="topology-pool-toggle" data-id="${id}" aria-label="${expanded?'收起':'展开'}本组织执行团队：${name}" aria-expanded="${expanded}"${expanded?` aria-controls="pool-${id}"`:''} title="${name} · 按任务自动分配执行助手"><span class="topology-role-icon agent" aria-hidden="true">${icon('bots')}</span><span class="worker-copy"><strong>本组织执行团队</strong><small><span class="execution-type agent">本地执行助手</span> · <span data-worker-capacity="${id}">${escape(workerCapacity(n))}</span></small><small class="worker-model-line" data-worker-model="${id}">${escape(workerModelText)}</small></span><span class="worker-purpose sr-only">按任务自动分配执行助手，共用本组织的执行配置。</span><span class="pool-disclosure">${icon('chevron')}</span></button><button type="button" class="topology-pool-config" data-action="topology-worker-config" data-id="${id}" aria-label="执行设置：${name}" title="更换任务执行模型、工具与技能">${icon('settings')}</button>${expanded?`<div class="worker-pool-detail" id="pool-${id}" role="region" aria-label="${name}的执行团队工作情况"><div class="pool-state">${icon('activity')}<span data-worker-status="${id}">${escape(workerStatus(n.id))}</span></div><small data-worker-capacity-detail="${id}">${escape(workerCapacityDetail(n))}</small></div>`:''}</div>`;
  }
  function topologyBranch(n) {
    const delegated = children(n.id).filter(item => item.kind === 'instance');
    const workerBranches = [topologyWorkerPool(n), ...delegated.map(topologyWorker)]
      .map(card => `<div class="topology-worker-branch">${card}</div>`).join('');
    const descendants = delegated.filter(child => expandedInstances.has(child.id));
    const childRow = descendants.length
      ? `<div class="topology-descendants">${descendants.map(topologyBranch).join('')}</div>` : '';
    const brainName = brainNameOf(n);
    const stateAttr = runtimeStateAttr(n.id);
    const inlineCtrl = organizationMode() ? inlineActionButton(n.id, true) : '';
    return `<section class="topology-instance" data-topology-instance="${escape(n.id)}" aria-label="${escape(n.name)} · SuperJarvis"><div class="topology-brain-node"><button type="button" class="topology-brain" data-brain-id="${escape(n.id)}" data-runtime-state="${stateAttr}" data-action="topology-config" data-id="${escape(n.id)}" aria-label="配置大脑：${escape(brainName)} · ${escape(n.name)}" title="${escape(n.name)} · ${escape(brainName)}"><span class="brain-orb" aria-hidden="true">${icon('brain')}</span><span class="brain-copy"><small>${escape(n.name)}</small><strong>${escape(brainName)}</strong><span${connected()?` data-brain-runtime="${escape(n.id)}"`:''}>大脑${connected()?' · '+escape(runtimeLabel(n.id)):''}</span></span></button><div class="topology-node-actions">${inlineCtrl}${n.id!==currentInstanceId?`<button type="button" data-action="enter-instance" data-id="${escape(n.id)}" aria-label="进入组织 ${escape(n.name)}" title="进入组织">${icon('arrow')}</button>`:''}</div></div><div class="topology-worker-grid" aria-label="${escape(n.name)} 的执行团队和下级组织入口">${workerBranches}</div>${childRow}</section>`;
  }
  function drawTopologyLinks() {
    const tree = byId('topology-tree');
    if (!tree || currentView !== 'overview') return;
    // The entire descendant row follows the tallest direct member in normal flow.
    // Collect all boxes before writing the frames and orthogonal links.
    const bounds = tree.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    // Avoid rebuilding focused labels for fractional rounding during zoom.
    const unscale = pixels => Math.round(pixels / topologyZoom * 100) / 100;
    const position = element => {
      const r = element.getBoundingClientRect();
      return {x:unscale(r.left-bounds.left), y:unscale(r.top-bounds.top), w:unscale(r.width), h:unscale(r.height)};
    };
    const paths = [], groups = [];
    const brains = new Map([...tree.querySelectorAll('[data-brain-id]')].map(el => [el.dataset.brainId,el]));
    const brainEntries = [];
    for (const [id,brain] of brains) {
      const b = position(brain.parentElement.querySelector('.org-tasks') ? brain.parentElement : brain), instance = brain.closest('.topology-instance');
      const workers = [...instance.querySelectorAll(':scope > .topology-worker-grid > .topology-worker-branch > .topology-worker')];
      const workerPositions = workers.map(worker => [worker, position(worker)]);
      brainEntries.push({ id, b, workerPositions });
    }
    const brainPositions = new Map(brainEntries.map(entry => [entry.id, entry.b]));
    for (const { id, b, workerPositions } of brainEntries) {
      const members = [b, ...workerPositions.map(([, w]) => w)];
      const bottom = Math.max(...members.map(r => r.y + r.h)) + 12;
      groups.push(topologyGroupFrame(node(id), members, bottom));
      const siblingCount = workerPositions.filter(([worker]) => brainPositions.has(worker.dataset.proxyTarget)).length;
      let siblingIndex = 0;
      for (const [worker, w] of workerPositions) {
        const bus = (b.y+b.h+w.y)/2;
        const workerId = worker.dataset.workerId || `proxy:${worker.dataset.proxyTarget}`;
        paths.push(`<path class="brain-worker-link" data-edge-from="${escape(id)}" data-edge-to="${escape(workerId)}" d="M${b.x+b.w/2},${b.y+b.h} V${bus} H${w.x+w.w/2} V${w.y}" marker-end="url(#worker-arrow)"/>`);
        const t = brainPositions.get(worker.dataset.proxyTarget);
        if (!t) continue;
        const targetTop = t.y - 32;
        // Only visible children need a route. Compress the spacing for wide
        // families so even the outermost turns stay 8px clear of both frames.
        const baseGutter = (bottom + targetTop) / 2;
        const spacing = Math.min(6, Math.max(0, targetTop - bottom - 16) / Math.max(1, siblingCount - 1));
        const gutter = baseGutter + (siblingIndex++ - (siblingCount - 1) / 2) * spacing;
        paths.push(`<path class="proxy-brain-link" data-edge-from="${escape(workerId)}" data-edge-to="${escape(worker.dataset.proxyTarget)}" d="M${w.x+w.w/2},${w.y+w.h} V${gutter} H${t.x+t.w/2} V${targetTop}" marker-end="url(#proxy-arrow)"/>`);
      }
    }
    // Update only changed layers. The group labels are also keyboard-accessible locations.
    const svg = tree.querySelector('.topology-links');
    let groupLayer = tree.querySelector('.topology-groups');
    if (!groupLayer) {
      groupLayer = document.createElement('div');
      groupLayer.className = 'topology-groups';
      tree.prepend(groupLayer);
    }
    const groupsHtml = groups.join('');
    if (groupLayer._rendered !== groupsHtml) {
      const focused = groupLayer.contains(document.activeElement) && document.activeElement.dataset.id;
      groupLayer.innerHTML = groupsHtml;
      groupLayer._rendered = groupsHtml;
      for (const group of groupLayer.children) {
        group.classList.toggle('is-centered', group.dataset.groupId === topologyView?.selectedId);
      }
      if (focused) [...groupLayer.querySelectorAll('button')].find(btn => btn.dataset.id === focused)?.focus({ preventScroll:true });
    }
    const viewBox = `0 0 ${unscale(bounds.width)} ${unscale(bounds.height)}`;
    if (svg._renderedViewBox !== viewBox) { svg.setAttribute('viewBox', viewBox); svg._renderedViewBox = viewBox; }
    const svgHtml = `<defs><marker id="worker-arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M1 1L5 3L1 5" fill="none" stroke="#9aa0aa" stroke-width="1.2"/></marker><marker id="proxy-arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M1 1L5 3L1 5" fill="none" stroke="#7c8490" stroke-width="1.2"/></marker></defs>${paths.join('')}`;
    if (svg._rendered !== svgHtml) { svg.innerHTML = svgHtml; svg._rendered = svgHtml; }
  }
  function topologyGroupFrame(instance, members, bottom) {
    const x = Math.min(...members.map(r => r.x)) - 12;
    const y = Math.min(...members.map(r => r.y)) - 32;
    const right = Math.max(...members.map(r => r.x + r.w)) + 12;
    const name = escape(instance.name), id = escape(instance.id);
    return `<div class="topology-group-frame" data-group-id="${id}" style="left:${x}px;top:${y}px;width:${right-x}px;height:${bottom-y}px">
      <button type="button" class="topology-group-label" data-action="topology-center" data-id="${id}" aria-label="居中 ${name}" title="居中 ${name}">${icon('layers')}<strong>${name}</strong></button>
    </div>`;
  }
  const clampZoom = zoom => Math.min(MAX_TOPOLOGY_ZOOM, Math.max(MIN_TOPOLOGY_ZOOM, zoom));
  const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  function cancelTopologyZoom(view) {
    if (view.animation != null) window.cancelAnimationFrame(view.animation);
    view.animation = null;
    view.targetZoom = null;
  }
  function detachTopologyCanvas() {
    topologyObserver?.disconnect();
    topologyObserver = null;
    cancelTopologyLinks();
    topologyView?.endPan?.();
    if (topologyView) cancelTopologyZoom(topologyView);
    topologyView = null;
    topologySpacePressed = false;
  }
  function paintTopologyScale(view, zoom) {
    topologyZoom = zoom;
    // Reserve room to center even an outermost node. The gutters are in tree
    // coordinates so native scrolling and every zoom anchor share one origin.
    const { tree, plane, width, height, gutterX, gutterY } = view;
    plane.style.width = ((width + 2 * gutterX) * zoom) + 'px';
    plane.style.height = ((height + 2 * gutterY) * zoom) + 'px';
    tree.style.transform = `scale(${zoom}) translate(${gutterX}px, ${gutterY}px)`;
    byId('topology-zoom').textContent = `${Math.round(zoom * 100)}%`;
  }
  function sizeTopologyCanvas(view, force = false) {
    const { tree, canvas } = view;
    const availW = canvas.clientWidth, availH = canvas.clientHeight;
    // offsetWidth/Height are independent of the paint-only transform.
    const contentW = tree.offsetWidth || tree.scrollWidth;
    const contentH = tree.offsetHeight || tree.scrollHeight;
    if (!force && view.availW === availW && view.availH === availH &&
        view.width === contentW && view.height === contentH) return;
    const oldX = view.gutterX, oldY = view.gutterY;
    const left = canvas.scrollLeft, top = canvas.scrollTop;
    view.width = contentW;
    view.height = contentH;
    view.availW = availW;
    view.availH = availH;
    view.gutterX = availW / (2 * MIN_TOPOLOGY_ZOOM);
    view.gutterY = availH / (2 * MIN_TOPOLOGY_ZOOM);
    if (view.fit && availW && availH && contentW && contentH) {
      const zoom = Math.min(1, Math.max(0.25, Math.min((availW - 48) / contentW, (availH - 48) / contentH)));
      paintTopologyScale(view, zoom);
      canvas.scrollLeft = (view.gutterX + contentW / 2) * zoom - availW / 2;
      canvas.scrollTop = (view.gutterY + contentH / 2) * zoom - availH / 2;
    } else {
      paintTopologyScale(view, topologyZoom);
      canvas.scrollLeft = left + (view.gutterX - oldX) * topologyZoom;
      canvas.scrollTop = top + (view.gutterY - oldY) * topologyZoom;
    }
  }
  function zoomTopologyAt(view, zoom, x, y) {
    const { canvas } = view;
    const worldX = (canvas.scrollLeft + x) / topologyZoom;
    const worldY = (canvas.scrollTop + y) / topologyZoom;
    view.fit = false;
    paintTopologyScale(view, clampZoom(zoom));
    const maxLeft = Math.max(0, canvas.scrollWidth - canvas.clientWidth);
    const maxTop = Math.max(0, canvas.scrollHeight - canvas.clientHeight);
    canvas.scrollLeft = Math.min(maxLeft, Math.max(0, worldX * topologyZoom - x));
    canvas.scrollTop = Math.min(maxTop, Math.max(0, worldY * topologyZoom - y));
    scheduleTopologyLinks();
  }
  function zoomTopologyFromToolbar(view, action) {
    const start = topologyZoom;
    const step = action === 'topology-zoom-in' ? 0.1 : action === 'topology-zoom-out' ? -0.1 : 0;
    const target = step ? clampZoom((view.targetZoom ?? start) + step) : 1;
    cancelTopologyZoom(view);
    const x = view.canvas.clientWidth / 2, y = view.canvas.clientHeight / 2;
    if (!x || !y || reducedMotion() || !window.requestAnimationFrame) {
      zoomTopologyAt(view, target, x, y);
      return;
    }
    view.fit = false;
    view.targetZoom = target;
    const started = performance.now();
    const tick = now => {
      if (topologyView !== view) return;
      const t = Math.max(0, Math.min(1, (now - started) / 160));
      zoomTopologyAt(view, t === 1 ? target : start + (target - start) * (1 - (1 - t) ** 3), x, y);
      if (t < 1) view.animation = window.requestAnimationFrame(tick);
      else { view.animation = null; view.targetZoom = null; }
    };
    view.animation = window.requestAnimationFrame(tick);
  }
  function centerTopologyNode(id) {
    const view = topologyView;
    if (!view) return;
    const { canvas, tree } = view;
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    const frame = [...tree.querySelectorAll('[data-group-id]')].find(el => el.dataset.groupId === id);
    const target = frame || [...tree.querySelectorAll('[data-brain-id]')].find(el => el.dataset.brainId === id);
    if (!target) return;
    cancelTopologyZoom(view);
    view.fit = false;
    view.selectedId = id;
    for (const group of tree.querySelectorAll('[data-group-id]')) group.classList.toggle('is-centered', group === frame);
    const rect = target.getBoundingClientRect(), area = canvas.getBoundingClientRect();
    const left = canvas.scrollLeft + rect.left - area.left - canvas.clientLeft + (rect.width - canvas.clientWidth) / 2;
    const top = canvas.scrollTop + rect.top - area.top - canvas.clientTop + (rect.height - canvas.clientHeight) / 2;
    if (canvas.scrollTo) canvas.scrollTo({ left, top, behavior: reducedMotion() ? 'instant' : 'smooth' });
    else { canvas.scrollLeft = left; canvas.scrollTop = top; }
  }
  function setTopologySpace(pressed) {
    topologySpacePressed = pressed;
    topologyView?.canvas.classList.toggle('is-pan-ready', pressed);
  }
  const isTopologyEditable = target => target.isContentEditable ||
    target.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])');
  window.addEventListener('keydown', event => {
    const canvas = topologyView?.canvas;
    if (!canvas || !visible() || (event.code !== 'Space' && event.key !== ' ') ||
        event.altKey || event.metaKey || event.ctrlKey || isTopologyEditable(event.target)) return;
    if (event.target === window || canvas.contains(event.target) || canvas.matches(':hover') || event.target === document.body || event.target === document) {
      setTopologySpace(true);
      if (!event.target.closest?.('button,a,summary,[data-action]')) event.preventDefault();
    }
  });
  window.addEventListener('keyup', event => {
    if (event.code === 'Space' || event.key === ' ') setTopologySpace(false);
  });
  const interruptTopologyPan = () => topologyView?.endPan?.();
  window.addEventListener('blur', interruptTopologyPan);
  document.addEventListener('visibilitychange', interruptTopologyPan);
  function installTopologyGestures(view) {
    const { canvas } = view;
    canvas.addEventListener('wheel', event => {
      cancelTopologyZoom(view);
      view.fit = false;
      if (!event.ctrlKey && !event.metaKey) return; // Keep native two-axis scrolling and inertia.
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
      zoomTopologyAt(view, topologyZoom * Math.exp(-event.deltaY * unit * 0.002),
        event.clientX - rect.left - canvas.clientLeft, event.clientY - rect.top - canvas.clientTop);
    }, { passive:false });

    let pan = null, draggedControl = null;
    const controls = 'button,a,summary,[data-action],.topology-node-action,.topology-node-actions,.org-task-page';
    canvas.addEventListener('pointerdown', event => {
      if (pan || isTopologyEditable(event.target) || (event.pointerType === 'touch' && !event.isPrimary) || (event.button !== 0 && event.button !== 1)) return;
      draggedControl = null;
      const interactive = event.target.closest(controls);
      if (interactive && event.button !== 1 && !topologySpacePressed) return;
      pan = { id:event.pointerId, x:event.clientX, y:event.clientY, left:canvas.scrollLeft, top:canvas.scrollTop, interactive, dragging:false };
      // Defer capture over controls so a short press still targets the original button.
      if (!interactive) canvas.setPointerCapture?.(event.pointerId);
      if (event.button === 1) event.preventDefault();
    });
    canvas.addEventListener('pointermove', event => {
      if (!pan || pan.id !== event.pointerId) return;
      const dx = event.clientX - pan.x, dy = event.clientY - pan.y;
      if (!pan.dragging) {
        if (Math.hypot(dx, dy) < 4) return;
        if (!canvas.hasPointerCapture?.(event.pointerId)) canvas.setPointerCapture?.(event.pointerId);
        cancelTopologyZoom(view);
        view.fit = false;
        pan.dragging = true;
        canvas.classList.add('is-panning');
      }
      event.preventDefault();
      canvas.scrollLeft = pan.left - dx;
      canvas.scrollTop = pan.top - dy;
    });
    const endPan = event => {
      if (event && (!pan || pan.id !== event.pointerId)) return;
      const active = pan;
      pan = null;
      draggedControl = active?.dragging && event?.type === 'pointerup' ? active.interactive : null;
      canvas.classList.remove('is-panning');
      setTopologySpace(false);
      if (active && canvas.hasPointerCapture?.(active.id)) canvas.releasePointerCapture(active.id);
    };
    view.endPan = endPan;
    for (const type of ['pointerup','pointercancel','lostpointercapture']) canvas.addEventListener(type, endPan);
    canvas.addEventListener('pointerleave', event => {
      if (pan && !pan.dragging && !canvas.hasPointerCapture?.(event.pointerId)) endPan(event);
    });
    canvas.addEventListener('click', event => {
      // Ignore only the pointer click produced by dragging this control.
      // Keyboard activation and the next gesture must remain independent.
      const control = draggedControl;
      draggedControl = null;
      if (!event.detail || !control?.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
    }, true);
  }
  function mountTopologyCanvas(id, previous) {
    const canvas = byId('topology-canvas'), tree = byId('topology-tree');
    const view = topologyView = {
      id, canvas, tree, plane: tree.parentElement, fit: previous?.fit ?? true,
      selectedId: previous && [...tree.querySelectorAll('[data-brain-id]')].some(el => el.dataset.brainId === previous.selectedId)
        ? previous.selectedId : null,
      gutterX: 0, gutterY: 0,
    };
    if (!previous) topologyZoom = 1;
    sizeTopologyCanvas(view, true);
    if (previous && !view.fit) {
      canvas.scrollLeft = previous.left + (view.gutterX - previous.gutterX + (view.width - previous.width) / 2) * topologyZoom;
      canvas.scrollTop = previous.top + (view.gutterY - previous.gutterY) * topologyZoom;
    }
    installTopologyGestures(view);
    drawTopologyLinks();
    scheduleTopologyLinks();
    if (window.ResizeObserver) {
      topologyObserver = new ResizeObserver(scheduleTopologyLinks);
      topologyObserver.observe(tree);
      topologyObserver.observe(canvas);
    }
  }
  function updateTopology(action, id) {
    const view = topologyView;
    if (currentView !== 'overview' || !view) return;
    if (action === 'topology-toggle') {
      if (expandedInstances.has(id)) expandedInstances.delete(id); else expandedInstances.add(id);
      if (view) view.fit = true;
    } else if (action === 'topology-pool-toggle') {
      if (expandedPools.has(id)) expandedPools.delete(id); else expandedPools.add(id);
    } else if (action === 'topology-expand' || action === 'topology-expand-all') {
      for (const { node: item } of flattenHierarchy(currentInstanceId, 0)) {
        if (item.id !== currentInstanceId && item.kind === 'instance') expandedInstances.add(item.id);
      }
      if (view) view.fit = true;
    } else if (action === 'topology-collapse' || action === 'topology-collapse-all') {
      for (const { node: item } of flattenHierarchy(currentInstanceId, 0)) {
        if (item.id !== currentInstanceId) expandedInstances.delete(item.id);
      }
      if (view) view.fit = true;
    }
    else if (action === 'topology-fit') {
      cancelTopologyZoom(view);
      view.fit = true;
      sizeTopologyCanvas(view, true);
      scheduleTopologyLinks();
      return;
    } else if (action === 'topology-center') {
      centerTopologyNode(id || view.selectedId || view.id);
      return;
    } else {
      zoomTopologyFromToolbar(view, action);
      return;
    }
    renderOverview();
    main.insertAdjacentHTML('afterbegin',serviceNotice()); updateRuntimeStatus();
    const control = [...main.querySelectorAll('[data-action]')].find(el => el.dataset.action === action && (id === undefined || el.dataset.id === id));
    control?.focus({preventScroll:true});
  }
  function openTopologyEditor(id, tab = 'basic') {
    const target = node(id); if (!target || target.kind === 'worker') return;
    if (currentInstanceId !== target.id) {
      goTo({view:'overview',instanceId:target.id});
      if (editor?.dirty) return;
    }
    openEditor(id,false,tab);
  }
  function renderChildren() {
    main.innerHTML = `${heading()}<div class="list-toolbar"><label class="search-field">${icon('search')}<input id="node-search" aria-label="搜索本层组织" placeholder="搜索本层名称或能力" value="${escape(search)}"></label></div><div class="page-content">${childrenSection()}</div>`;
    renderRows();
  }
  function renderRows() {
    const list = byId('instance-list');
    if (list) list.innerHTML = childCards(directInstances().filter(matchesSearch));
  }
  function renderWorkers() {
    const n = node(currentInstanceId);
    main.innerHTML = `${heading()}<div class="page-content"><div class="section-title local-heading"><div><h2>本组织执行团队</h2><p>${escape(n.name)} 会按任务自动分配执行助手，无需手动添加。</p></div></div><section class="worker-list" aria-label="本组织执行团队"><article class="worker-row" data-worker-id="workers:${escape(n.id)}" data-worker-owner="${escape(n.id)}"><span class="icon-tile">${icon('bots')}</span><div class="row-main"><h3>本地执行助手</h3><p data-worker-status="${escape(n.id)}">${escape(workerStatus(n.id))}</p></div><span class="worker-limit"><span data-worker-capacity="${escape(n.id)}">${escape(workerCapacity(n))}</span></span>${button('执行设置','topology-worker-config',n.id,'secondary','settings')}</article></section></div>`;
  }
  function renderRuntime() {
    const n = node(currentInstanceId);
    if (connected()) { renderConnectedRuntime(n); return; }
    main.innerHTML = `${heading()}<div class="page-content runtime-layout" data-runtime-instance="${escape(n.id)}"><section class="runtime-panel"><div class="section-title"><div><h2>${escape(n.name)} · 运行状态</h2><p>运行数据尚未获取</p></div>${button('运行配置','runtime-config',n.id,'secondary','settings')}</div><dl class="runtime-facts"><div><dt>健康状态</dt><dd><span class="status-pill neutral">未获取</span></dd></div><div><dt>运行版本</dt><dd>—</dd></div><div><dt>任务执行中</dt><dd>—</dd></div><div><dt>维护方</dt><dd>${n.mode === 'connect' ? '外部组织维护方' : '当前计算机'}</dd></div></dl><div class="maintenance-actions"><button class="btn secondary" type="button" disabled>暂停接单</button><button class="btn secondary" type="button" disabled>重启组织</button><button class="btn danger" type="button" disabled>停止组织</button><span>运行管理尚未接入，暂不可操作</span></div></section><section class="runtime-records" id="runtime-records"><div class="section-title"><h2>维护记录</h2><span class="muted">${escape(n.name)}</span></div><div class="empty-state compact">${icon('clock')}<p>暂无运行维护记录</p></div></section></div>`;
  }
  function renderConnectedRuntime(n) {
    main.innerHTML = `${heading()}<div class="page-content runtime-layout" data-runtime-instance="${escape(n.id)}"><section class="runtime-panel"><div class="section-title"><div><h2>${escape(n.name)} · 运行状态</h2><p data-runtime-summary></p></div>${button('运行配置','runtime-config',n.id,'secondary','settings')}</div><dl class="runtime-facts"><div><dt>组织状态</dt><dd data-runtime-phase></dd></div><div><dt>正在工作的执行助手</dt><dd data-runtime-workers>—</dd></div><div><dt>未结束任务</dt><dd data-runtime-tickets>—</dd></div></dl><details class="runtime-tech-details"><summary>进程技术信息</summary><dl class="runtime-facts runtime-facts-tech"><div><dt>组织进程号</dt><dd data-runtime-pid></dd></div><div><dt title="从主服务本次运行开始统计，包含未成功的启动尝试，不含首次启动">重启次数</dt><dd><span data-runtime-restarts></span><small>（共尝试启动 <span data-runtime-generation></span> 次）</small></dd></div><div><dt>主服务进程号</dt><dd data-runtime-host></dd></div></dl></details><section class="runtime-readiness" data-runtime-readiness hidden></section><p class="runtime-error field-error" data-runtime-error role="alert" hidden></p><p class="runtime-query-note" data-runtime-query hidden></p><section data-runtime-startup role="status" aria-live="polite" hidden></section><div class="maintenance-actions">${button('启动组织','runtime-start',n.id,'primary')}${button('重启组织','runtime-restart',n.id,'secondary','refresh')}${button('停止组织','runtime-stop',n.id,'danger')}<span data-runtime-action-note></span></div><p class="runtime-operation-note">启停会同时影响本组织的贾维斯对话、任务分派和执行团队。历史记录与设置仍可查看。停止时，相关下级组织只会收到对应任务的停止请求。要停止下级组织，请前往它的运行状态页。重新启动不会重复执行结果不明的任务。</p></section><section class="runtime-records" id="runtime-records"><div class="section-title"><h2>维护记录</h2><span class="muted">${escape(n.name)}</span></div><div data-runtime-lifecycle></div></section></div>`;
  }
  function evaluateReadiness(n, runtime) {
    const items = [];
    if (!n || !connected() || !service.snapshot?.configured) return items;
    const groups = apiClient()?.state?.models?.groups ?? [];
    const hasCatalog = Array.isArray(groups) && groups.length > 0;
    const brainModel = n.kind === 'root' && apiClient()?.state?.model?.value
      ? { provider: apiClient().state.model.value.endpoint, model: apiClient().state.model.value.model }
      : n.model;
    const brainRoute = n.kind === 'root' ? '#settings/model' : editorRoute(n.id, 'brain');
    if (!brainModel?.provider || !brainModel?.model) {
      items.push({ level: 'error', text: '贾维斯对话模型尚未配置。', href: brainRoute, linkLabel: '设置模型' });
    } else if (hasCatalog && window.jarvisModels?.find && !window.jarvisModels.find({ groups }, brainModel)) {
      items.push({ level: 'error', text: `贾维斯模型在当前模型目录中不可用：${brainModel.provider}/${brainModel.model}`, href: brainRoute, linkLabel: '更换模型' });
    }
    const routerModel = effectiveEvalModel(n);
    if (organizationMode() && routerModel !== undefined && !n.executionError) {
      if (!routerModel?.provider || !routerModel?.model) {
        items.push({ level: 'warn', text: '任务分派模型尚未指定。', href: routerModelRoute(n.id), linkLabel: '设置任务分派模型' });
      } else if (hasCatalog && window.jarvisModels?.find && !window.jarvisModels.find({ groups }, routerModel)) {
        items.push({ level: 'warn', text: `当前模型目录未列出任务分派模型 ${routerModel.provider}/${routerModel.model}，请核对可用性。`, href: routerModelRoute(n.id), linkLabel: '检查任务分派模型' });
      }
    }
    const workerModel = effectiveWorkerModel(n);
    if (workerModel !== undefined) {
      if (!workerModel?.provider || !workerModel?.model) {
        items.push({ level: 'error', text: '任务执行模型尚未配置。', href: editorRoute(n.id, 'access'), linkLabel: '设置任务执行模型' });
      } else if (hasCatalog && window.jarvisModels?.find && !window.jarvisModels.find({ groups }, workerModel)) {
        items.push({ level: 'error', text: `任务执行模型在当前模型目录中不可用：${workerModel.provider}/${workerModel.model}`, href: editorRoute(n.id, 'access'), linkLabel: '更换模型' });
      }
    }
    const catalogObj = service.snapshot.catalogs?.[n.id] ?? service.snapshot.catalogs?.[rootId()];
    const toolsCatalog = catalogObj?.tools;
    if (Array.isArray(toolsCatalog) && Array.isArray(n.workerTools) && n.workerTools.length) {
      const toolMap = new Map(toolsCatalog.map(item => [item.name, item]));
      const unavailable = n.workerTools.filter(name => {
        const entry = toolMap.get(name);
        return entry ? entry.available === false : catalogObj?.complete === true;
      });
      if (unavailable.length) {
        items.push({ level: 'warn', text: `执行团队已启用但当前不可用的工具：${unavailable.join('、')}`, href: editorRoute(n.id, 'access'), linkLabel: '调整工具' });
      }
    }
    if (n.executionError) {
      items.push({ level: 'error', text: `任务引擎配置异常：${n.executionError}`, href: `${organizationBase}/${encodeURIComponent(n.id)}/engine/execution`, linkLabel: '检查任务引擎' });
    }
    if (runtime?.startup?.state === 'blocked') {
      const stage = runtime.startup.stage;
      const guide = blockedGuide(n.id, runtime);
      const text = guide ? guide.detail : stage === 'github'
        ? 'GitHub 连接检查等待设置（不影响日常对话，如需外部仓库来源请检查来源配置）。'
        : `${startupStages[stage] || stage || '启动阶段'}等待设置。`;
      items.push({
        level: 'warn',
        text,
        href: guide?.href || `${organizationBase}/${encodeURIComponent(n.id)}/engine/source`,
        linkLabel: guide?.actionLabel || '查看来源配置',
        secondaryHref: guide?.secondaryHref,
        secondaryLabel: guide?.secondaryLabel,
      });
    }
    return items;
  }
  function paintReadiness(panel, n, runtime) {
    const el = panel.querySelector('[data-runtime-readiness]');
    if (!el) return;
    if (!organizationMode() || !connected() || !service.snapshot?.configured || service.error) {
      if (el._rendered !== '') { el._rendered = ''; el.innerHTML = ''; }
      el.hidden = true;
      return;
    }
    const items = evaluateReadiness(n, runtime);
    const hasError = items.some(item => item.level === 'error');
    const summaryLabel = !items.length ? '就绪检查通过 · 模型与工具配置有效' : `启动前自检 · ${items.length} 项需要注意`;
    const markup = !items.length
      ? `<div class="readiness-banner is-ok">${icon('check')}<span>${escape(summaryLabel)}</span></div>`
      : `<div class="readiness-banner ${hasError ? 'is-error' : 'is-warn'}">${icon('alert')}<strong>${escape(summaryLabel)}</strong></div><ul class="readiness-list">${items.map(item => `<li class="readiness-item is-${escape(item.level)}"><span>${escape(item.text)}</span><div class="readiness-actions"><a class="readiness-link" href="${escape(item.href)}">${escape(item.linkLabel)}</a>${item.secondaryHref ? `<a class="readiness-link secondary" href="${escape(item.secondaryHref)}">${escape(item.secondaryLabel)}</a>` : ''}</div></li>`).join('')}</ul>`;
    el.hidden = false;
    if (el._rendered !== markup) {
      el._rendered = markup;
      el.innerHTML = markup;
    }
  }
  const startupStages = {process:'启动进程',github:'GitHub 连接检查',sources:'其他来源检查',environment:'准备执行环境',sessions:'初始化会话',finalizing:'确认就绪'};
  const startupStates = {starting:'启动中',ready:'已就绪',blocked:'等待设置',failed:'启动失败',cancelling:'正在取消启动',cancelled:'启动已取消',interrupted:'启动已中断'};
  const startupStageStates = {running:'进行中',complete:'已完成',skipped:'无需检查',blocked:'等待设置',failed:'检查失败',cancelling:'正在取消',cancelled:'已取消',interrupted:'已中断'};
  const seconds = ms => Number.isFinite(ms) && ms>=0 ? (ms/1000).toFixed(1)+' 秒' : '—';
  function paintStartup(panel,runtime) {
    const element=panel.querySelector('[data-runtime-startup]'), startup=runtime?.startup;
    if (!element) return;
    const request=runtimeControlPoll;
    if (request && request.id===panel.dataset.runtimeInstance && ['start','restart'].includes(request.action)
      && (!startup || startup.id===request.previousAttempt)) {
      element.hidden=false;
      element.textContent='已请求启动，等待确认 · 已等待 '+seconds(Date.now()-request.requestedAt);
      return;
    }
    element.hidden=!startup;
    if (!startup) { element.textContent=''; return; }
    const previous=['stopped','failed'].includes(runtime.phase) && startup.state==='ready'?'上次启动 · ':'';
    const markup=`<p><strong>${escape(previous+(startupStates[startup.state]||'启动状态未同步'))}</strong> · ${escape(seconds(startup.elapsedMs))}</p><ol class="runtime-event-list">${Object.entries(startupStages).map(([stage,label])=>{
      const row=startup.stages?.find(item=>item.stage===stage);
      return `<li data-startup-stage="${stage}"><span>${escape(label)} · ${escape(row?startupStageStates[row.status]||'状态未同步':'等待')}</span><small>${row?escape(seconds(row.durationMs)):'—'}</small></li>`;
    }).join('')}</ol>`;
    if (element.innerHTML!==markup) element.innerHTML=markup;
  }
  let runtimeControlPoll=null;
  function scheduleRuntimeControlPoll(poll) {
    clearTimeout(poll.timer);
    if (runtimeControlPoll!==poll) return;
    poll.timer=setTimeout(async()=>{
      try {
        if (!visible()) return;
        // Topology is the existing read-only status path: it never opens a
        // management owner or waits behind the initialize POST for settings.
        const snapshot=await apiClient().api('/api/system?view=topology');
        if (runtimeControlPoll!==poll) return;
        if (!snapshot?.available || !Array.isArray(snapshot.runtime?.instances)) throw new Error('运行状态响应无效，请重试。');
        service.snapshot.runtime=snapshot.runtime; poll.error=''; updateRuntimeStatus();
      } catch (error) {
        if (runtimeControlPoll!==poll) return;
        poll.error=error.message||'暂时无法读取启动进度。'; updateRuntimeStatus();
      } finally { scheduleRuntimeControlPoll(poll); }
    },visible()?500:5000);
  }
  function syncInlineCtrl(ctrl) {
    const id = ctrl.dataset.id, compact = ctrl.dataset.compact === '1';
    const { active, action: nextAction, label: nextLabel, disabled: nextDisabled, loading, glyph } = inlineControlState(id);
    if (ctrl.dataset.action !== nextAction) ctrl.dataset.action = nextAction;
    const nextClass = `org-inline-ctrl ${active ? 'stop' : 'start'}${compact ? ' is-compact' : ''}${loading ? ' is-loading' : ''}`;
    if (ctrl.className !== nextClass) ctrl.className = nextClass;
    if (ctrl.disabled !== nextDisabled) ctrl.disabled = nextDisabled;
    if (loading) ctrl.setAttribute('aria-busy', 'true'); else ctrl.removeAttribute('aria-busy');
    const aria = `${nextLabel} ${nameOf(id)}`;
    if (ctrl.getAttribute('aria-label') !== aria) ctrl.setAttribute('aria-label', aria);
    if (ctrl.title !== nextLabel) ctrl.title = nextLabel;
    const nextKey = `${active ? '1' : '0'}:${compact ? '1' : '0'}:${nextLabel}`;
    if (ctrl.dataset.ctrlKey !== nextKey) {
      ctrl.dataset.ctrlKey = nextKey;
      ctrl.innerHTML = `${icon(glyph)}${compact ? '' : `<span>${nextLabel}</span>`}`;
    }
  }
  function updateExecutionLabels(id) {
    for (const [attr, read] of [
      ['data-worker-capacity', workerCapacity], ['data-worker-model', workerModelSummary],
      ['data-org-eval-model', routerModelSummary], ['data-org-worker-model', workerModelSummary],
    ]) {
      for (const label of main.querySelectorAll('[' + attr + ']')) {
        const owner = label.getAttribute(attr);
        if (id && owner !== id) continue;
        const value = read(node(owner));
        if (label.textContent !== value) label.textContent = value;
        if (label.classList.contains('org-model-val') && label.title !== value) label.title = value;
      }
    }
  }
  function updateRuntimeStatus() {
    if (!connected() || discarded) return;
    // An inline action or a poll finishing in a hidden tab can replace the tree
    // without changing visible IDs. Refresh names, hierarchy and the breadcrumb too.
    const list = byId('org-list-view');
    if (list && !editor && currentView === 'overview' && list.dataset.revision !== String(service.snapshot.revision)) {
      renderOverview();
      main.insertAdjacentHTML('afterbegin', serviceNotice());
    }
    syncDirectoryRail();
    syncListSelectionUi();
    syncBatchDialog();
    for (const tasks of main.querySelectorAll('[data-task-organization]')) paintTaskPage(tasks);
    const notice=main.querySelector('.system-service-note'), message=notice?.querySelector('[data-system-service-message]');
    if (message) {
      const issue=service.error || service.readinessError;
      message.textContent=serviceMessage();
      notice.classList.toggle('error',!!issue);
      const retry=notice.querySelector('[data-action="system-retry"]');
      if (issue && !retry) notice.querySelector('div').insertAdjacentHTML('beforeend',button('重新连接','system-retry','','quiet'));
      else if (!issue) retry?.remove();
    }
    for (const brain of main.querySelectorAll('[data-brain-id]')) { const s = runtimeStateAttr(brain.dataset.brainId); if (brain.dataset.runtimeState !== s) brain.dataset.runtimeState = s; }
    for (const proxy of main.querySelectorAll('[data-proxy-target]')) { const s = runtimeStateAttr(proxy.dataset.proxyTarget); if (proxy.dataset.runtimeState !== s) proxy.dataset.runtimeState = s; }
    for (const card of main.querySelectorAll('[data-list-org]')) { const s = runtimeStateAttr(card.dataset.listOrg); if (card.dataset.runtimeState !== s) card.dataset.runtimeState = s; }
    for (const ctrl of main.querySelectorAll('.org-inline-ctrl[data-id]')) syncInlineCtrl(ctrl);
    for (const el of main.querySelectorAll('[data-branch-actions]')) {
      const html = branchControlButtonsHtml(el.dataset.branchActions);
      if (el._rendered !== html) { el._rendered = html; el.innerHTML = html; }
    }
    for (const label of main.querySelectorAll('[data-brain-runtime]')) { const t = '大脑 · '+runtimeLabel(label.dataset.brainRuntime); if (label.textContent !== t) label.textContent = t; }
    for (const label of main.querySelectorAll('[data-proxy-runtime]')) {
      const pid = label.dataset.proxyRuntime;
      const t = ' · ' + compactRuntimeLabel(pid);
      const full = runtimeLabel(pid);
      if (label.textContent !== t) label.textContent = t;
      if (label.title !== full) label.title = full;
      const toggle = label.closest('[data-action="topology-toggle"]'), target = node(pid);
      if (toggle && target) {
        const tooltip = proxyTooltip(target, full);
        if (toggle.title !== tooltip) toggle.title = tooltip;
      }
    }
    for (const label of main.querySelectorAll('[data-worker-status]')) { const t = workerStatus(label.dataset.workerStatus); if (label.textContent !== t) label.textContent = t; }
    updateExecutionLabels();
    for (const label of main.querySelectorAll('[data-brain-model]')) { const t = modelSummaryText(effectiveBrainModel(node(label.dataset.brainModel))); if (label.textContent !== t) label.textContent = t; if (label.classList.contains('org-model-val') && label.title !== t) label.title = t; }
    for (const label of main.querySelectorAll('[data-org-brain-model]')) { const t = modelSummaryText(effectiveBrainModel(node(label.dataset.orgBrainModel))); if (label.textContent !== t) label.textContent = t; }
    const rootBrainFact = main.querySelector('[data-config="root-brain-model"] p');
    if (rootBrainFact) {
      const m = apiClient()?.state?.model?.value ?? {}, groups = apiClient()?.state?.models?.groups ?? [];
      const provider = window.jarvisModels?.providerName?.({ groups }, m.endpoint) || m.endpoint;
      const descriptor = window.jarvisModels?.find?.({ groups }, { provider: m.endpoint, model: m.model });
      const t = m.model ? [provider, descriptor?.name || m.model, m.reasoning && m.reasoning !== 'default' ? m.reasoning : null].filter(Boolean).join(' · ') : '尚未配置';
      if (rootBrainFact.textContent !== t) rootBrainFact.textContent = t;
    }
    for (const label of main.querySelectorAll('[data-worker-capacity-detail]')) { const t = workerCapacityDetail(node(label.dataset.workerCapacityDetail)); if (label.textContent !== t) label.textContent = t; }
    for (const label of main.querySelectorAll('[data-runtime-label]')) {
      const lid = label.dataset.runtimeLabel;
      const full = runtimeLabel(lid);
      const s = runtimeStateAttr(lid);
      if (label.dataset.runtimeState !== s) label.dataset.runtimeState = s;
      if (label.title !== full) label.title = full;
      const caption = label.querySelector('span');
      if (!caption) continue;
      if (label.dataset.compactRuntime === '1') {
        const html = compactRuntimeHtml(lid);
        if (caption._rendered !== html) { caption._rendered = html; caption.innerHTML = html; }
      } else if (caption.textContent !== full) {
        caption.textContent = full;
      }
    }
    for (const el of main.querySelectorAll('[data-org-blocked-guide]')) {
      const guide = blockedGuide(el.dataset.orgBlockedGuide);
      el.hidden = !guide;
      const html = guide ? orgBlockedCalloutHtml(guide) : '';
      if (el._rendered !== html) { el._rendered = html; el.innerHTML = html; }
    }
    const topoBlocked = main.querySelector('[data-topology-blocked-bar]');
    if (topoBlocked) {
      const directGuide = blockedGuide(currentInstanceId);
      const blockedEntry = directGuide ? { node: node(currentInstanceId), guide: directGuide }
        : flattenHierarchy(currentInstanceId, 0).map(e => ({ node: e.node, guide: blockedGuide(e.node.id) })).find(e => e.guide);
      topoBlocked.hidden = !blockedEntry;
      const html = blockedEntry
        ? `<div><strong>${escape(blockedEntry.node.name)} · 等待设置</strong><span>${escape(blockedEntry.guide.shortReason)}</span></div><div class="topology-blocked-actions"><a class="org-blocked-cta" href="${escape(blockedEntry.guide.href)}">${escape(blockedEntry.guide.actionLabel)}</a><button type="button" class="btn secondary" data-view="runtime" data-instance-id="${escape(blockedEntry.node.id)}">查看运行状态</button></div>`
        : '';
      if (topoBlocked._rendered !== html) { topoBlocked._rendered = html; topoBlocked.innerHTML = html; }
    }
    for (const control of main.querySelectorAll('[data-action="add-instance"], [data-action="edit"], [data-action="topology-config"], [data-action="topology-worker-config"], [data-action="runtime-config"], [data-action="rail-config"]')) control.disabled=settingsPending();
    const panel = main.querySelector('[data-runtime-instance]');
    const deleteZone = main.querySelector('[data-org-delete-zone]');
    if (deleteZone && editor && !editor.isNew && document.activeElement?.id !== 'org-delete-confirm-input') {
      const next = deleteOrganizationInnerHtml(editor.value);
      if (deleteZone._rendered !== next) { deleteZone._rendered = next; deleteZone.innerHTML = next; }
    }
    if (!panel) return;
    const id = panel.dataset.runtimeInstance, runtime = runtimeOf(id), detail = service.details.get(id);
    paintStartup(panel,runtime);
    paintReadiness(panel,node(id),runtime);
    const set = (key,value) => { const element=panel.querySelector('[data-runtime-'+key+']'); if (element && element.textContent!==String(value)) element.textContent=value; };
    const unavailable = !!service.error;
    const runtimeBlockedGuide = blockedGuide(id, runtime);
    set('summary',!service.snapshot.configured?'尚未注册组织，先保存配置。':unavailable?'暂时无法读取运行服务。':runtimeBlockedGuide?'进程已运行（日常对话可用），但外部来源尚未配置完成，请按下方引导处理。':'启停会同时影响贾维斯对话、任务分派和执行团队。');
    set('phase',runtimeLabel(id)); set('pid',unavailable?'—':runtime?.pid??'—');
    const attempts = !unavailable && Number.isSafeInteger(runtime?.generation) ? runtime.generation : null;
    set('restarts', attempts === null ? '—' : Math.max(0, attempts - 1));
    set('generation',attempts ?? '—'); set('host',unavailable?'—':service.snapshot.runtime?.hostPid??'—');
    const liveCounts=!unavailable && ['ready','running'].includes(runtime?.phase) && detail?.stateAvailable;
    set('workers',liveCounts?detail.counts?.workersRunning??'—':'—');
    set('tickets',liveCounts?detail.counts?.openTickets??'—':'—');
    const error = panel.querySelector('[data-runtime-error]');
    error.textContent = service.controlError || (!unavailable && runtime?.error) || ''; error.hidden=!error.textContent;
    const query=panel.querySelector('[data-runtime-query]');
    query.textContent=unavailable?service.error:runtimeControlPoll?.error||detail?.queryError||''; query.hidden=!query.textContent;
    const phase=runtime?.phase, transitional=['starting','stopping'].includes(phase)||runtime?.startup?.state==='starting';
    const running=['ready','running'].includes(phase), blocked=service.busy || transitional || unavailable || settingsPending() || !service.snapshot.configured;
    const retry = canRetryRecovery(runtime);
    for (const control of panel.querySelectorAll('[data-action^="runtime-"]')) {
      const action=control.dataset.action; if (action==='runtime-config') continue;
      const verb=action.slice(8);
      const isLoading=(pendingControl?.id===id && pendingControl?.action===verb)
        || (verb==='start' && (phase==='starting' || runtime?.startup?.state==='starting'))
        || (verb==='stop' && phase==='stopping');
      const setup = verb === 'stop' ? '' : githubSetupNote(id);
      if (setup) control.title = setup;
      else control.removeAttribute('title');
      control.disabled=blocked || !!setup || (action==='runtime-start'?(running||(runtime?.cleanupPending&&!retry)):action==='runtime-stop'?!runtime?.pid&&!runtime?.cleanupPending:!runtime?.pid);
      control.classList.toggle('is-loading', isLoading);
      if (isLoading) control.setAttribute('aria-busy', 'true'); else control.removeAttribute('aria-busy');
      const loadKey = isLoading ? verb : retry && verb === 'start' ? 'retry' : '';
      if (control.dataset.loadingKey !== loadKey) {
        control.dataset.loadingKey = loadKey;
        const defaults = { start: [retry ? '重试恢复' : '启动组织', ''], restart: ['重启组织', 'refresh'], stop: ['停止组织', ''] }[verb];
        if (isLoading) {
          control.innerHTML = `${icon('spinner')}<span>${{ start: '正在启动…', restart: '正在重启…', stop: '正在停止…' }[verb]}</span>`;
        } else if (defaults) {
          control.innerHTML = `${defaults[1] ? icon(defaults[1]) : ''}<span>${defaults[0]}</span>`;
        }
      }
    }
    set('action-note',runtime?.startup?.state==='starting'?startupStages[runtime.startup.stage]||'正在启动…':service.busy?'正在处理…':transitional?'进程正在切换状态。':retry?'重试恢复会先清理旧会话，再启动组织。停止组织会终止进行中的委派任务。':runtime?.cleanupPending?'会话清理未完成，可重试停止组织。':'');
    const lifecycle=panel.querySelector('[data-runtime-lifecycle]');
    const events=detail?.lifecycle||[];
    const eventName = item => item.event==='startup-progress'?`${startupStages[item.stage]||'启动阶段'} · ${startupStageStates[item.status]||'状态已更新'}`:item.event.startsWith('startup-')?startupStates[item.event.slice(8)]||'启动状态已更新':({'idle-sleep':'空闲休眠',start:'开始启动',starting:'开始启动',started:'已启动',ready:'已就绪',stop:'停止',stopping:'开始停止',stopped:'已停止',exit:'进程退出',failed:'启动失败','initialization-failed':'初始化失败',restart:'重启'}[item.event]||item.event);
    const markup=events.length?`<ol class="runtime-event-list">${events.slice(-20).reverse().map(item=>`<li><span>${escape(eventName(item))}</span><small>${escape(item.at)} · 第 ${escape(item.generation)} 次启动${item.pid?` · 进程号 ${escape(item.pid)}`:''}${item.elapsedMs!==undefined?` · 累计 ${escape(seconds(item.elapsedMs))}`:''}${item.code!==undefined?` · 退出码 ${escape(item.code)}`:''}${item.signal?` · ${escape(item.signal)}`:''}</small></li>`).join('')}</ol>`:`<div class="empty-state compact">${icon('clock')}<p>${detail?.queryError?'维护记录暂不可用':'暂无运行维护记录'}</p></div>`;
    if (lifecycle.innerHTML!==markup) lifecycle.innerHTML=markup;
  }
  async function controlRuntime(action,id) {
    if (!connected() || settingsPending() || service.busy || id!==currentInstanceId || !service.snapshot.configured) return;
    if (action !== 'stop' && githubSetupNote(id)) return announce(githubSetupNote(id));
    const payload = runtimeRequest(action, id);
    const poll = {id,action,previousAttempt:runtimeOf(id)?.startup?.id,requestedAt:Date.now(),error:'',timer:null};
    const release = acquireServiceBusy();
    try {
      service.controlError=''; pendingControl={id,action,startedAt:Date.now()};
      runtimeControlPoll = poll;
      announce({start:'正在启动',stop:'正在停止',restart:'正在重启'}[action]+` ${nameOf(id)}…`);
      updateRuntimeStatus(); scheduleRuntimeControlPoll(poll);
      let snapshot=await apiClient().api('/api/system/'+encodeURIComponent(id)+'/'+action,'POST',payload);
      runtimeControlPoll=null; pendingControl=null; clearTimeout(poll.timer); service.epoch++;
      if (snapshot.view==='topology') {
        snapshot=snapshot.revision===service.snapshot.revision ? {...service.snapshot,runtime:snapshot.runtime} : await apiClient().api('/api/system');
      }
      installSnapshot(snapshot); service.details.delete(id);
      if (action !== 'stop' && !['runtime', 'workers'].includes(currentView)) void refreshOrganizationProjection(id);
      await refreshDetail();
      const runtime=runtimeOf(id);
      const complete=action==='stop'?stopOutcome(runtime)==='stopped':startOutcome(runtime)==='started';
      const guide=!complete ? blockedGuide(id, runtime) : null;
      announce(complete?{start:'组织已启动',stop:'组织已停止',restart:'组织已重启'}[action]:guide?`组织状态：等待设置 · ${guide.shortReason}（点「${guide.actionLabel}」处理）`:'组织状态：'+runtimeLabel(id));
    } catch (error) {
      service.controlError=error.message||'操作失败，请重试。';
      if (service.request) await service.request;
      await refreshService();
    } finally {
      runtimeControlPoll = null;
      pendingControl = null;
      release();
      clearTimeout(poll.timer);
      document.dispatchEvent(new Event('jarvis:instance-updated'));
    }
  }
  async function controlInstance(action, id) {
    if (!connected() || settingsPending() || service.busy || !service.snapshot.configured || !node(id)) return;
    if (action === 'start' && githubSetupNote(id)) return announce(githubSetupNote(id));
    if (id === currentInstanceId && currentView === 'runtime') { return controlRuntime(action, id); }
    const payload = runtimeRequest(action, id);
    const poll = action === 'start' ? { id, action, previousAttempt: runtimeOf(id)?.startup?.id, requestedAt: Date.now(), error: '', timer: null } : null;
    const release = acquireServiceBusy();
    try {
      service.controlError = ''; pendingControl = { id, action, startedAt: Date.now() };
      runtimeControlPoll = poll;
      announce(`${action === 'start' ? '正在启动' : '正在停止'} ${nameOf(id)}…`);
      updateRuntimeStatus();
      if (poll) scheduleRuntimeControlPoll(poll);
      let snapshot = await apiClient().api('/api/system/' + encodeURIComponent(id) + '/' + action, 'POST', payload);
      runtimeControlPoll = null; pendingControl = null; if (poll) clearTimeout(poll.timer); service.epoch++;
      if (snapshot.view === 'topology') {
        snapshot = snapshot.revision === service.snapshot.revision ? { ...service.snapshot, runtime: snapshot.runtime } : await apiClient().api('/api/system');
      }
      installSnapshot(snapshot); service.details.delete(id);
      if (action !== 'stop') void refreshOrganizationProjection(id);
      const rt = runtimeOf(id), label = nameOf(id);
      const complete = action === 'stop' ? stopOutcome(rt) === 'stopped' : startOutcome(rt) === 'started';
      const guide = !complete ? blockedGuide(id, rt) : null;
      announce(complete ? `${label} ${action === 'start' ? '已启动' : '已停止'}` : guide ? `${label}：等待设置 · ${guide.shortReason}，点「${guide.actionLabel}」处理` : `${label}：${runtimeLabel(id)}`);
    } catch (error) {
      announce(error.message || '操作失败，请重试。');
      if (service.request) await service.request;
      await refreshService();
    } finally {
      runtimeControlPoll = null;
      pendingControl = null;
      release();
      if (poll) clearTimeout(poll.timer);
      document.dispatchEvent(new Event('jarvis:instance-updated'));
    }
  }
  function installBatchSnapshot(snapshot) {
    if (!snapshot?.available || !Array.isArray(snapshot.runtime?.instances) || snapshot.revision < service.snapshot.revision) {
      throw new Error('组织状态未同步，请刷新后核对。');
    }
    const changed = snapshot.revision !== service.snapshot.revision;
    if (!changed && snapshot.view === 'topology') {
      service.snapshot = { ...service.snapshot, runtime: snapshot.runtime };
    } else {
      installSnapshot(snapshot.view === 'topology' ? { ...snapshot, view: 'configuration' } : snapshot, !editor);
      if (changed && !editor && currentView === 'overview') render();
    }
  }
  async function runBatchControl(action, scopeId = null, selectedIds = null) {
    if (!connected() || settingsPending() || service.error || service.busy || !service.snapshot.configured) return;
    const selectedSet = Array.isArray(selectedIds) ? new Set(selectedIds) : null;
    const eligible = id => eligibleForBatch(id, action, !!selectedSet);
    const list = flattenHierarchy(scopeId || rootId()).map(entry => entry.node)
      .filter(n => (!selectedSet || selectedSet.has(n.id)) && eligible(n.id));
    if (action === 'stop') list.reverse();
    const scopeName = scopeId ? nameOf(scopeId) : '';
    pendingBatchAction = null;
    listBatchConfirm = null;
    if (!list.length) { syncDirectoryRail(); syncListSelectionUi(); return; }
    const results = [];
    let skipped = 0;
    const release = acquireServiceBusy();
    const states = action === 'start'
      ? [['started', '已启动'], ['starting', '启动中'], ['blocked', '等待设置'], ['stopping', '停止中'], ['cleanup', '等待清理'], ['failed', '启动失败'], ['unconfirmed', '状态待确认']]
      : [['stopped', '已停止'], ['stopping', '停止中'], ['cleanup', '等待清理'], ['failed', '停止失败'], ['unconfirmed', '状态待确认']];
    const labels = new Map(states);
    const progress = { action, scopeName, selected: !!selectedSet, done: 0, total: list.length, currentName: '', errors: [], rows: [] };
    const started = [];
    const paths = new Map(list.map(item => [item.id, batchPath(item.id)]));
    try {
      batchProgress = progress;
      for (const item of list) {
        if (batchProgress !== progress) return;
        // Never expand the confirmed set or follow a moved target into a different branch.
        const current = service.snapshot.nodes.find(n => n.id === item.id);
        if (!current || current.kind === 'worker' || batchPath(item.id) !== paths.get(item.id) || !eligible(item.id)) {
          skipped++;
          progress.rows.push({ name: item.name, detail: '状态或层级已变化，已跳过', status: 'skipped' });
          progress.done++;
          continue;
        }
        pendingControl = { id: item.id, action, startedAt: Date.now() };
        progress.currentName = current.name;
        updateRuntimeStatus();
        try {
          const snapshot = await apiClient().api('/api/system/' + encodeURIComponent(item.id) + '/' + action, 'POST', { revision: service.snapshot.revision, view: 'topology' });
          if (batchProgress !== progress) return;
          installBatchSnapshot(snapshot);
          service.details.delete(item.id);
          const runtime = runtimeOf(item.id);
          const outcome = action === 'start' ? startOutcome(runtime) : stopOutcome(runtime);
          results.push(outcome);
          const status = ['started', 'stopped'].includes(outcome) ? 'ok' : outcome === 'failed' ? 'error' : 'pending';
          progress.rows.push({ name: current.name, detail: labels.get(outcome), status });
          if (action === 'start') started.push(item.id);
        } catch (error) {
          if (batchProgress !== progress) return;
          const detail = error?.message || '请求失败，请核对运行状态。';
          progress.errors.push(`${current.name}：${detail}`);
          progress.rows.push({ name: current.name, detail, status: 'error' });
          if (error?.status === 409) {
            try {
              const latest = await apiClient().api('/api/system?view=topology');
              if (batchProgress !== progress) return;
              installBatchSnapshot(latest);
            } catch {
              if (batchProgress !== progress) return;
              service.error = '无法刷新组织配置，请重新连接后核对。';
              skipped += list.length - progress.done - 1;
              break;
            }
          }
        } finally {
          pendingControl = null;
        }
        progress.done++;
        updateRuntimeStatus();
      }
      // Earlier detail reads must not race the next control response.
      for (const id of started) if (node(id)) void refreshOrganizationProjection(id);
      const label = action === 'start' ? '启动' : '停止';
      const complete = action === 'start' ? 'started' : 'stopped';
      if (skipped || results.some(result => result !== complete)) {
        const counts = states.map(([state, label]) => [results.filter(result => result === state).length, label])
          .filter(([count]) => count).map(([count, label]) => `${count} 个${label}`);
        const scope = scopeName ? `「${scopeName}」分支` : '';
        const errors = batchProgress.errors;
        if (skipped) counts.push(`已跳过 ${skipped} 个组织（状态已变化）`);
        if (errors.length) counts.push(`另有 ${errors.length} 个请求失败（${errors[0]}）`);
        const summary = results.length ? `已发起${label} ${results.length} 个组织` : `未能${label}组织`;
        announce(`${scope}${summary}，${counts.join('，')}`);
      } else if (batchProgress.errors.length) {
        announce(scopeName
          ? `「${scopeName}」分支批量${label}完成（${batchProgress.total - batchProgress.errors.length}/${batchProgress.total} 成功）：${batchProgress.errors[0]}`
          : `批量${label}完成（${batchProgress.total - batchProgress.errors.length}/${batchProgress.total} 成功）：${batchProgress.errors[0]}`);
      } else {
        announce(scopeName
          ? `已${label}「${scopeName}」分支共 ${batchProgress.total} 个组织`
          : `已批量${label} ${batchProgress.total} 个组织`);
      }
    } finally {
      pendingControl = null;
      batchProgress = null;
      release();
      if (!discarded) document.dispatchEvent(new Event('jarvis:instance-updated'));
    }
  }
  function destroyBatchModelPicker() {
    batchModelPicker?.destroy?.();
    batchModelPicker = null;
  }
  function closeBatchDialog(restoreFocus = true) {
    if (!batchDialog || batchDialog.busy) return;
    const { opener } = batchDialog;
    destroyBatchModelPicker();
    batchDialog = null;
    batchModalHost.hidden = true;
    batchModalHost.replaceChildren();
    if (restoreFocus) {
      // settings.js releases inert after observing the hidden host.
      const focus = () => {
        if (!batchDialog && !discarded && visible()) {
          (main.querySelector(`[data-action="${opener}"]`) || byId('org-list-select-all'))?.focus({ preventScroll: true });
        }
      };
      if (main.inert) queueMicrotask(focus);
      else focus();
    }
  }
  function childBrainUnavailable(id) {
    if (id === rootId()) return false;
    const rt = runtimeOf(id);
    return !rt || rt.phase !== 'stopped' || rt.pid != null || !!rt.cleanupPending || rt.startup?.state === 'starting';
  }
  function batchDialogContext(d) {
    return JSON.stringify([service.error, settingsPending(), service.snapshot?.configured,
      d.ids.map(id => [id, nameOf(id), childBrainUnavailable(id)])]);
  }
  function syncBatchDialog() {
    if (!batchDialog || batchDialog.busy) return;
    const d = batchDialog;
    d.ids = d.ids.filter(id => listSelectedIds.has(id));
    if (!d.ids.length) { closeBatchDialog(); return; }
    if (d.context !== batchDialogContext(d)) renderBatchDialog();
  }
  function openBatchDialog(kind) {
    if (batchDialog || !connected() || service.error || settingsPending() || service.busy || !service.snapshot?.configured) return;
    const ids = [...listSelectedIds].filter(id => node(id) && node(id).kind !== 'worker');
    if (!ids.length) return;
    const firstNode = node(ids[0]);
    const defaultModel = effectiveWorkerModel(firstNode) || effectiveBrainModel(firstNode) || service.snapshot.defaults?.model || {};
    const anyRunningChild = ids.some(childBrainUnavailable);
    batchDialog = {
      kind, ids, scope: currentInstanceId,
      opener: kind === 'model' ? 'list-batch-model-open' : 'list-batch-cap-open',
      roles: kind === 'model'
        ? { brain: !anyRunningChild, router: organizationMode() && anyRunningChild, worker: true }
        : { brain: false, router: false, worker: false },
      model: {
        provider: defaultModel?.provider || '',
        model: defaultModel?.model || '',
        ...(defaultModel?.reasoningEffort && defaultModel.reasoningEffort !== 'default' ? { reasoningEffort: defaultModel.reasoningEffort } : {}),
      },
      skipRunningBrain: true,
      capacity: Number.isInteger(firstNode?.execution?.maxWorkers) ? firstNode.execution.maxWorkers : (firstNode?.concurrency || 2),
      busy: false,
      finished: false,
      done: 0,
      total: 0,
      currentName: '',
      results: [],
      error: '',
    };
    listBatchConfirm = null;
    syncListSelectionUi();
    renderBatchDialog();
  }
  function batchSelectedSummary(ids) {
    const names = ids.slice(0, 4).map(id => nameOf(id));
    return ids.length > 4 ? `${names.join('、')} 等 ${ids.length} 个组织` : `${names.join('、')}（共 ${ids.length} 个）`;
  }
  function renderBatchDialog() {
    const d = batchDialog;
    if (!d) return;
    const active = document.activeElement;
    const scrollTop = batchModalHost.querySelector('.org-modal-body')?.scrollTop || 0;
    const restorePicker = batchModelPicker?.panel?.contains(active);
    destroyBatchModelPicker();
    batchModalHost.hidden = false;
    d.context = batchDialogContext(d);
    const isModel = d.kind === 'model';
    const title = isModel ? `批量更换模型（${d.ids.length} 个组织）` : `批量调整并发容量（${d.ids.length} 个组织）`;
    const runningChildren = d.ids.filter(childBrainUnavailable);
    const anyRole = d.roles.brain || d.roles.router || d.roles.worker;
    const canSubmit = !d.busy && !service.error && !settingsPending() && service.snapshot?.configured && (isModel
      ? (anyRole && Boolean(d.model?.provider && d.model?.model))
      : (Number.isInteger(d.capacity) && d.capacity >= 1 && d.capacity <= 16));
    let formHtml = '';
    if (isModel) {
      const runningNotice = d.roles.brain && runningChildren.length
        ? `<div class="org-batch-notice" role="status"><p>所选组织中有 ${runningChildren.length} 个部门还未确认停机（${runningChildren.slice(0, 3).map(id => escape(nameOf(id))).join('、')}${runningChildren.length > 3 ? ' 等' : ''}），更换大脑模型需先停机。</p><label class="org-batch-check-inline"><input type="checkbox" id="org-batch-skip-running"${d.skipRunningBrain ? ' checked' : ''}${d.busy ? ' disabled' : ''}><span>自动跳过运行中部门的大脑模型，其余照常更新</span></label></div>`
        : '';
      formHtml = `<div class="org-batch-section">
        <span class="org-batch-label">1. 选择要批量修改的角色（可多选）</span>
        <div class="org-batch-roles">
          <label class="org-batch-role-card${d.roles.brain ? ' is-on' : ''}"><input type="checkbox" data-batch-role="brain"${d.roles.brain ? ' checked' : ''}${d.busy ? ' disabled' : ''}><span><strong>大脑模型（贾维斯）</strong><small>子部门需已停止，下次启动生效；集团同步日常对话模型</small></span></label>
          ${organizationMode() ? `<label class="org-batch-role-card${d.roles.router ? ' is-on' : ''}"><input type="checkbox" data-batch-role="router"${d.roles.router ? ' checked' : ''}${d.busy ? ' disabled' : ''}><span><strong>任务分派模型</strong><small>可热更新，下次任务分派即生效（无需停机）</small></span></label>` : ''}
          <label class="org-batch-role-card${d.roles.worker ? ' is-on' : ''}"><input type="checkbox" data-batch-role="worker"${d.roles.worker ? ' checked' : ''}${d.busy ? ' disabled' : ''}><span><strong>任务执行模型</strong><small>写入任务引擎执行配置，保存后生效</small></span></label>
        </div>
      </div>
      <div class="org-batch-section">
        <span class="org-batch-label">2. 选择目标模型与思考强度</span>
        <div id="org-batch-model-picker" class="instance-model-catalog"></div>
      </div>
      ${runningNotice}`;
    } else {
      const presets = [2, 4, 8, 16];
      formHtml = `<div class="org-batch-section">
        <label class="org-batch-label" for="org-batch-capacity-input">同时执行的任务数（1–16）</label>
        <div class="org-batch-cap-row">
          <input id="org-batch-capacity-input" type="number" min="1" max="16" value="${Number.isFinite(d.capacity) ? d.capacity : ''}"${d.busy ? ' disabled' : ''}>
          <div class="org-batch-presets">${presets.map(v => `<button type="button" class="btn secondary${d.capacity === v ? ' is-active' : ''}" data-action="batch-cap-preset" data-id="${v}"${d.busy ? ' disabled' : ''}>${v} 个</button>`).join('')}</div>
        </div>
        <p class="org-batch-help">将统一写入所选各组织的执行配置，达到上限后其余任务自动排队。</p>
      </div>`;
    }
    const progressHtml = d.busy
      ? `<div class="org-batch-progress" role="status"><strong>正在批量保存（${d.done}/${d.total}）</strong><span>${escape(d.currentName ? `当前：${d.currentName}` : '处理中…')}</span></div>`
      : '';
    const resultsHtml = d.results.length
      ? `<div class="org-batch-results" id="org-batch-results">${batchResultsHtml(d.results)}</div>`
      : '';
    const okCount = d.results.filter(r => r.status === 'ok').length;
    const skipCount = d.results.filter(r => r.status === 'skipped').length;
    const failCount = d.results.filter(r => r.status === 'error').length;
    const footHint = d.finished
      ? `已完成：${okCount} 个成功${skipCount ? `，${skipCount} 个跳过` : ''}${failCount ? `，${failCount} 个失败` : ''}`
      : batchSelectedSummary(d.ids);
    batchModalHost.innerHTML = `<div class="org-modal-backdrop" role="presentation"><div class="org-modal" id="org-batch-modal" tabindex="-1" role="dialog" aria-modal="true" aria-labelledby="org-batch-title">
      <div class="org-modal-head">
        <div><h2 id="org-batch-title">${escape(title)}</h2><p class="org-modal-sub">${escape(batchSelectedSummary(d.ids))}</p></div>
        <button type="button" class="btn quiet" data-action="batch-dialog-close"${d.busy ? ' disabled' : ''}>关闭</button>
      </div>
      <div class="org-modal-body">
        ${formHtml}
        <p class="field-error" id="org-batch-error" role="alert"${d.error ? '' : ' hidden'}>${escape(d.error)}</p>
        ${progressHtml}
        ${resultsHtml}
      </div>
      <div class="org-modal-foot">
        <span class="muted">${escape(footHint)}</span>
        <div class="org-modal-actions">
          <button type="button" class="btn secondary" data-action="batch-dialog-close"${d.busy ? ' disabled' : ''}>${d.finished ? '完成' : '取消'}</button>
          <button type="button" class="btn primary" data-action="batch-dialog-submit"${!canSubmit ? ' disabled' : ''}>${d.busy ? '正在应用…' : (d.finished ? '再次应用' : '开始批量应用')}</button>
        </div>
      </div>
    </div></div>`;
    if (isModel && window.jarvisModels?.mount) {
      const target = batchModalHost.querySelector('#org-batch-model-picker');
      if (target) {
        batchModelPicker = window.jarvisModels.mount(target, {
          id: 'org-batch-model',
          label: '目标模型',
          onSelect(next, descriptor) {
            if (batchDialog !== d || d.busy) return;
            d.model = { provider: next.provider, model: next.model,
              ...(descriptor?.reasoning?.efforts?.some(item => item.id === d.model.reasoningEffort)
                ? { reasoningEffort: d.model.reasoningEffort } : {}) };
            batchModelPicker.update(apiClient()?.state?.models, d.model);
            const btn = batchModalHost.querySelector('[data-action="batch-dialog-submit"]');
            btn.disabled = !anyRole || !d.model.provider || !d.model.model || !!service.error || settingsPending();
          },
          onEffort(value) {
            if (batchDialog !== d || d.busy) return;
            if (value === 'default' || !value) delete d.model.reasoningEffort;
            else d.model.reasoningEffort = value;
            batchModelPicker.update(apiClient()?.state?.models, d.model);
          },
          async onRefresh() {
            const picker = batchModelPicker;
            const models = await apiClient().api('/api/models/refresh', 'POST', { force: true });
            if (batchDialog !== d || picker !== batchModelPicker || d.busy) return;
            apiClient().state.models = models;
            document.dispatchEvent(new Event('jarvis:catalog-updated'));
          },
        });
        batchModelPicker.update(apiClient()?.state?.models, d.model);
        batchModelPicker.setDisabled?.(d.busy);
      }
    }
    const modal = byId('org-batch-modal');
    const controls = [...modal.querySelectorAll('input, button')];
    const matching = controls.find(el => el.id === active.id && el.dataset.action === active.dataset.action &&
      el.dataset.id === active.dataset.id && el.dataset.batchRole === active.dataset.batchRole && el.tagName === active.tagName);
    const focus = d.busy ? modal : restorePicker ? batchModelPicker?.trigger : matching ||
      (d.finished ? modal.querySelector('.org-modal-foot [data-action="batch-dialog-close"]') : modal.querySelector('input'));
    (focus || modal).focus({ preventScroll: true });
    modal.querySelector('.org-modal-body').scrollTop = scrollTop;
  }
  function paintBatchDialogProgress() {
    if (!batchDialog) return;
    const body = batchModalHost.querySelector('.org-modal-body');
    if (!body) return;
    const progressEl = body.querySelector('.org-batch-progress');
    if (progressEl) {
      progressEl.innerHTML = `<strong>正在批量保存（${batchDialog.done}/${batchDialog.total}）</strong><span>${escape(batchDialog.currentName ? `当前：${batchDialog.currentName}` : '处理中…')}</span>`;
    }
    let resultsEl = body.querySelector('#org-batch-results');
    if (!resultsEl && batchDialog.results.length) {
      resultsEl = document.createElement('div');
      resultsEl.className = 'org-batch-results';
      resultsEl.id = 'org-batch-results';
      body.append(resultsEl);
    }
    if (resultsEl) {
      resultsEl.innerHTML = batchResultsHtml(batchDialog.results);
    }
  }
  async function refreshBatchConfiguration(d) {
    const snapshot = await apiClient().api('/api/system?view=topology');
    if (batchDialog === d) installBatchSnapshot(snapshot);
  }
  async function saveBatchBrain(d, target) {
    const { id } = target;
    const client = apiClient();
    const model = d.model;
    if (id === rootId()) {
      const current = client.state.model;
      if (!current?.value || !Number.isSafeInteger(current.revision)) throw new Error('请先刷新日常对话模型设置。');
      const value = { ...current.value, endpoint: model.provider, model: model.model, reasoning: model.reasoningEffort || 'default' };
      let saved;
      try {
        saved = await client.api('/api/model', 'PUT', { revision: current.revision, value });
        if (batchDialog !== d) return;
        if (saved?.revision !== current.revision + 1 || saved.value?.endpoint !== value.endpoint ||
          saved.value?.model !== value.model || saved.value?.reasoning !== value.reasoning) throw new Error('未能确认日常对话模型，请刷新后核对。');
      } catch (error) {
        if (batchDialog === d && (error?.status === 409 || !error?.status || error.status >= 500)) {
          const latest = await client.api('/api/state').catch(() => null);
          if (batchDialog === d && latest?.model?.value && Number.isSafeInteger(latest.model.revision) &&
            latest.model.revision > client.state.model.revision) {
            client.state.model = latest.model;
            document.dispatchEvent(new Event('jarvis:model-updated'));
          }
        }
        throw error;
      }
      if (client.state.model.revision > saved.revision) throw new Error('模型已被修改，请核对后重试。');
      client.state.model = saved;
      document.dispatchEvent(new Event('jarvis:model-updated'));
      // syncRootModel may advance the organization version independently, or do nothing.
      try { await refreshBatchConfiguration(d); }
      catch { throw new Error('日常对话模型已保存，未能确认集团模型，请刷新后核对。'); }
      if (organizationMode() && !sameField('model', node(id)?.model, model)) {
        throw new Error('日常对话模型已保存，集团模型尚未同步。');
      }
      return;
    }
    if (!sameField('model', node(id)?.model, target.model)) throw new Error('模型已被修改，请核对后重试。');
    const revision = service.snapshot.revision;
    const snapshot = await client.api('/api/system', 'PUT', { revision, update: { id, changes: { model } } });
    if (batchDialog !== d) return;
    const saved = snapshot?.saved;
    const actual = snapshot?.nodes?.find(item => item.id === id);
    if (snapshot?.revision !== revision + 1 || !sameField('model', actual?.model, model) ||
      saved?.instanceId !== id || saved.effect !== 'next-start' || !Array.isArray(saved.fields) ||
      saved.fields.some(key => key !== 'model') || (!saved.fields.length && !sameField('model', target.model, model))) {
      throw new Error('未能确认组织模型，请刷新后核对。');
    }
    installBatchSnapshot(snapshot);
  }
  async function saveBatchSettings(d, id, report) {
    const capacity = d.kind === 'capacity';
    const workerChange = capacity ? { maxWorkers: d.capacity } : { model: d.model };
    const workerLabel = capacity ? '并发' : '执行';
    const workerSuccess = capacity ? `并发已设为 ${d.capacity}` : '执行已更新';
    if (!organizationMode()) {
      // Legacy system management accepts these fields only on the full nodes route.
      const revision = service.snapshot.revision;
      const nodes = service.snapshot.nodes.map(configurationNode);
      const org = nodes.find(item => item.id === id);
      if (capacity) org.concurrency = d.capacity;
      else org.roleModels = { ...org.roleModels, worker: d.model };
      const snapshot = await apiClient().api('/api/system', 'PUT', { revision, nodes });
      if (batchDialog !== d) return;
      const actual = snapshot?.nodes?.find(item => item.id === id);
      if (snapshot?.revision !== revision + 1 || (capacity ? actual?.concurrency !== d.capacity :
        !sameField('model', actual?.roleModels?.worker, d.model))) throw new Error('未能确认组织设置，请刷新后核对。');
      installBatchSnapshot(snapshot);
      report(workerSuccess);
      return;
    }
    const path = `/api/system/instances/${encodeURIComponent(id)}/superagent/settings`;
    const settings = await apiClient().api(path);
    const changes = [];
    if (d.roles.router) changes.push(['eval', '分派', { model: d.model }, '分派已更新']);
    if (d.roles.worker || capacity) changes.push(['executor', workerLabel, workerChange, workerSuccess]);
    let attempted = false;
    for (const [key, label, patch, success] of changes) {
      if (batchDialog !== d) return;
      const block = settings?.blocks?.[key];
      // A block PUT replaces the entire value. Missing fields would be reset to defaults.
      const fields = key === 'eval' ? ['model', 'mode', 'timeoutSeconds'] : ['model', 'maxWorkers', 'directory', 'prepare', 'blockedCommands'];
      if (!Number.isSafeInteger(block?.revision) || block.revision < 0 || !block.value ||
        !fields.every(field => Object.hasOwn(block.value, field))) {
        report(`无法读取${label}设置，请刷新后重试。`, 'error');
        continue;
      }
      try {
        attempted = true;
        const saved = await apiClient().api(path + '/' + key, 'PUT', {
          revision: block.revision, value: { ...block.value, ...patch },
        });
        if (saved?.saved === false || !Number.isSafeInteger(saved?.revision) || saved.revision < block.revision) {
          throw new Error('未能确认保存结果，请刷新后核对。');
        }
        report(success);
      } catch (error) {
        report(`${label}保存失败：${error?.message || '请核对后重试。'}`, 'error');
      }
    }
    // Even a partial write or a dropped response can change the effective settings.
    if (attempted && batchDialog === d) {
      const detail = await refreshOrganizationProjection(id);
      if (batchDialog === d && (!detail?.node?.execution || detail.node.executionError)) {
        for (const org of [node(id), service.snapshot.nodes.find(item => item.id === id)]) {
          if (org) { delete org.execution; org.executionError = '执行设置尚未同步'; }
        }
        service.retrySettings = true;
        report('未能刷新执行设置，将自动重试读取。', 'notice');
      }
    }
  }
  async function applyBatchTarget(d, target) {
    const { id, name, path } = target;
    const valid = () => listSelectedIds.has(id) && batchPath(id) === path && node(id)?.kind !== 'worker';
    if (!valid()) return { id, name, status: 'skipped', detail: '组织已移除或层级已变化' };
    const notes = [];
    let status = 'skipped';
    function report(note, result = 'ok') {
      notes.push(note);
      if (result === 'error' || result === 'ok' && status !== 'error') status = result;
    }
    if (d.roles.brain) {
      if (childBrainUnavailable(id)) {
        if (d.skipRunningBrain) report('大脑已跳过（请先确认部门已停止）', 'skipped');
        else report('大脑保存失败：请先停止部门并等待清理完成。', 'error');
      } else {
        try {
          await saveBatchBrain(d, target);
          report('大脑已更新');
        } catch (error) {
          report(`大脑保存失败：${error?.message || '请核对后重试。'}`, 'error');
          // Do not retry this write with another client's revision. Reconcile for later targets.
          if (batchDialog === d && (error?.status === 409 || !error?.status || error.status >= 500)) {
            try { await refreshBatchConfiguration(d); }
            catch { report('无法刷新组织配置，请重新读取。', 'error'); }
          }
        }
      }
    }
    if (batchDialog === d && (d.kind === 'capacity' || d.roles.router || d.roles.worker)) {
      if (!valid()) report('组织已移除或层级已变化，未修改执行设置。', 'error');
      else {
        try { await saveBatchSettings(d, id, report); }
        catch (error) { report(`设置读写失败：${error?.message || '请核对后重试。'}`, 'error'); }
      }
    }
    return { id, name, status, detail: notes.join(' · ') };
  }
  async function executeBatchDialog() {
    const d = batchDialog;
    if (!d || d.busy || service.error || settingsPending() || service.busy || !service.snapshot?.configured) return;
    d.error = '';
    if (d.kind === 'model') {
      if (!d.roles.brain && !d.roles.router && !d.roles.worker) d.error = '请至少选择一个角色。';
      else if (!d.model?.provider || !d.model?.model) d.error = '请先选择目标模型。';
    } else if (!Number.isInteger(d.capacity) || d.capacity < 1 || d.capacity > 16) {
      d.error = '同时执行的任务数须为 1–16 的整数。';
    }
    if (d.error) { renderBatchDialog(); return; }
    const targets = d.ids.filter(id => listSelectedIds.has(id) && node(id)).map(id =>
      ({ id, name: nameOf(id), path: batchPath(id), model: node(id).model }));
    if (!targets.length) { closeBatchDialog(); return; }
    const release = acquireServiceBusy();
    try {
      Object.assign(d, { busy: true, finished: false, done: 0, total: targets.length, results: [], currentName: '' });
      renderBatchDialog();
      updateRuntimeStatus();
      for (const target of targets) {
        if (batchDialog !== d) return;
        d.currentName = target.name;
        paintBatchDialogProgress();
        const result = await applyBatchTarget(d, target);
        if (batchDialog !== d) return;
        d.results.push(result);
        d.done++;
        paintBatchDialogProgress();
      }
      const ok = d.results.filter(r => r.status === 'ok').length;
      const failed = d.results.filter(r => r.status === 'error').length;
      const skipped = d.done - ok - failed;
      announce(`批量${d.kind === 'model' ? '换模型' : '调并发'}完成：${ok} 个成功${skipped ? `，${skipped} 个跳过` : ''}${failed ? `，${failed} 个失败` : ''}`);
    } finally {
      release();
      d.busy = false;
      d.finished = true;
      d.currentName = '';
      if (batchDialog === d) {
        d.ids = d.ids.filter(id => listSelectedIds.has(id));
        renderBatchDialog();
      }
    }
  }
  function draftProblems(draft) {
    if (!draft || !Array.isArray(draft.nodes)) return ['此窗口草稿无法读取，原内容已保留。'];
    const allowed=new Set(['id','parent','kind','name','brainName','description','capabilities','concurrency','workerTools','workerSkills','roleModels','workspace','redelegate','model','engine','origin']);
    const problems=[];
    if (draft.version!==1) problems.push('此窗口草稿版本暂不支持，原内容已保留。');
    const unknown=Object.keys(draft).filter(key=>!['version','nodes'].includes(key));
    if (unknown.length) problems.push(`草稿包含尚不支持的字段 ${unknown.join('、')}。`);
    for (const n of draft.nodes) {
      const label=n?.name||n?.id||'未命名节点';
      if (!n || !['root','instance'].includes(n.kind)) { problems.push(`${label}：不支持旧版执行组或未知节点类型。`); continue; }
      const unknown=Object.keys(n).filter(key=>!allowed.has(key));
      if (unknown.length) problems.push(`${label}：包含尚不支持的配置 ${unknown.join('、')}。`);
      if (n.kind==='instance' && !draft.nodes.some(parent => parent?.id === n.parent && ['root','instance'].includes(parent.kind))) problems.push(`${label}：上级组织不存在。`);
      if (!Number.isInteger(n.concurrency)||n.concurrency<1||n.concurrency>16) problems.push(`${label}：同时执行的任务数须为 1–16。`);
      if (!n.model || typeof n.model!=='object' || !n.model.provider || !n.model.model) problems.push(`${label}：需要明确的模型服务和模型。`);
      if (!Array.isArray(n.workerTools)||n.workerTools.some(tool=>!['read','glob','grep','read_image','write','edit','bash','pwsh','web_search','web_fetch','run_model_verification'].includes(tool))) problems.push(`${label}：需要有效的执行工具设置。`);
    }
    if (!draft.nodes.some(n=>n?.id===rootId()&&n.kind==='root'&&n.parent===null)) problems.push('草稿缺少有效的根组织。');
    if (hasParentCycle(draft.nodes)) problems.push('组织的上级关系形成循环。');
    return problems;
  }
  function renderDraftReview() {
    let draft; try { draft=JSON.parse(savedWindowDraft); } catch { /* keep unreadable contents untouched */ }
    const problems=draftProblems(draft);
    main.innerHTML=`${heading()}<div class="page-content"><section class="window-draft-review"><div class="section-title"><div><h2>核对此窗口草稿</h2><p>保存将替换系统的组织设置。原草稿仍保留在此窗口。</p></div>${button('返回系统配置','draft-close','','secondary')}</div>${problems.length?`<div class="field-error" role="alert">${problems.map(message=>`<p>${escape(message)}</p>`).join('')}<p>尚不支持的内容不会被自动删除或应用。</p></div>`:''}<div class="draft-node-list">${(Array.isArray(draft?.nodes)?draft.nodes:[]).map(n=>`<article><strong>${escape(n?.name)} · ${escape(n?.id)}</strong><pre>${escape(JSON.stringify(n,null,2))}</pre></article>`).join('')}</div><p id="draft-import-error" class="field-error" role="alert" hidden></p><button class="btn primary" type="button" data-action="draft-save"${problems.length||settingsPending()?' disabled':''}>保存草稿到系统</button></section></div>`;
  }
  async function saveWindowDraft() {
    if (!connected() || settingsPending() || service.busy) return;
    let draft; try { draft=JSON.parse(savedWindowDraft); } catch { return; }
    if (draftProblems(draft).length) return;
    const release = acquireServiceBusy();
    try {
      const snapshot=await apiClient().api('/api/system','PUT',{revision:service.draftRevision,nodes:draft.nodes});
      installSnapshot(snapshot); currentView='overview'; render(); announce(savedConfigurationText());
    } catch (error) { const message=byId('draft-import-error'); if (message) { message.textContent=error.message; message.hidden=false; } else announce(error.message); }
    finally { release(); }
  }
  function draftFor(parent) {
    if (connected()) return {id:`unit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,7)}`,parent,kind:'instance',name:'',brainName:'贾维斯',description:'',capabilities:'',concurrency:2,workspace:'',workerTools:structuredClone(service.snapshot.defaults.workerTools),model:structuredClone(service.snapshot.defaults.model),...(service.snapshot.defaults.engine?{engine:structuredClone(service.snapshot.defaults.engine)}:{})};
    return { id: `unit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,7)}`, parent, kind: 'instance', name: '', brainName:'贾维斯', description: '', capabilities: '', mode: 'local', concurrency: 2, model: 'follow', workspace: '', endpoint: '', credential: '', scope: '', recovery: true, autostart: false };
  }
  function openEditor(id, isNew = false, tab = 'basic', section = 'source') {
    if (service.busy || engineBusy() || routerModelBusy() || settingsPending()) return;
    if (editor?.dirty || engineDirty() || routerModelDirty()) {
      captureForm(); showLeaveRequest({ view: 'editor', id, isNew, tab }); return;
    }
    if (connected()) state={version:1,nodes:structuredClone(service.snapshot.nodes)};
    if (!node(id) || node(id).kind === 'worker') return;
    editorReturn = currentView === 'editor' ? editorReturn : currentView;
    deleteConfirmOpen = false; deleteConfirmText = ''; deleteError = ''; formBlockers = [];
    editor = { isNew, value: structuredClone(isNew ? draftFor(id) : node(id)), dirty: false, revision:service.snapshot?.revision };
    if (!editor.value) return;
    editor.value.brainName = brainNameOf(editor.value);
    if (connected()) {
      // Old server snapshots have implicit roles; snapshot their effective values before editing any role.
      editor.value.roleModels ??= {};
      for (const role of ['router','worker']) editor.value.roleModels[role] ??= structuredClone(editor.value.model ?? {});
      if (!editor.value.engine && service.snapshot.defaults.engine) editor.value.engine=structuredClone(service.snapshot.defaults.engine);
    }
    editor.original=structuredClone(editor.value);
    selectEditorTab(tab,section); navigate('editor');
  }
  const field = (label, name, value, options = {}) => `<div class="field${options.wide?' full-width':''}"><label for="field-${name}">${label}${options.required?' <span class="required-dot">*</span>':''}</label>${options.multiline ? `<textarea id="field-${name}" name="${name}" rows="3" maxlength="${options.max||500}" placeholder="${escape(options.placeholder||'')}">${escape(value)}</textarea>` : `<input id="field-${name}" name="${name}" type="${options.type||'text'}" value="${escape(value)}" ${options.required?'required':''} ${options.readonly?'readonly':''} ${options.disabled?'disabled':''} ${options.list?`list="${escape(options.list)}"`:''} ${options.type==='number'?`min="${options.min??1}" max="${options.max??20}"`:`maxlength="${options.max||160}"`} placeholder="${escape(options.placeholder||'')}" autocomplete="off">`}${options.help?`<small>${options.help}</small>`:''}</div>`;
  const selectField = (label, name, value, values, help = '') => `<div class="field"><label for="field-${name}">${label}</label><select id="field-${name}" name="${name}">${values.map(([v,l])=>`<option value="${escape(v)}"${v===String(value)?' selected':''}>${escape(l)}</option>`).join('')}</select>${help?`<small>${help}</small>`:''}</div>`;
  const switchRow = (title, name, value, description) => `<label class="switch-row"><span><strong>${title}</strong><small>${description}</small></span><input type="checkbox" name="${name}" role="switch" aria-label="${title}"${value?' checked':''}></label>`;
  const section = (title, description, content) => `<section class="form-section">${title?`<div class="section-title"><div><h2>${title}</h2>${description?`<p>${description}</p>`:''}</div></div>`:''}${content}</section>`;
  const configFact = (label, value, help = '', key = '') => `<div class="config-fact"${key?` data-config="${key}"`:''}><div><strong>${label}</strong><p>${escape(value)}</p>${help?`<small>${help}</small>`:''}</div></div>`;
  function editorTabs() {
    if (organizationMode()) return [['basic','组织信息'],['brain','贾维斯'],['engine','任务引擎'],['runtime','部署与运行']];
    return [['basic','组织与大脑'],['access','执行设置'],['runtime','部署与运行']];
  }
  function unmountEngine() {
    const touchedId = engineSettingsTouched;
    engineSettingsTouched = null;
    for (const picker of modelPickers.values()) picker.destroy();
    modelPickers.clear();
    engineMountEpoch++;
    engineMount?.controller?.unmount(); engineMount=null;
    if (touchedId && connected()) void refreshOrganizationProjection(touchedId);
  }
  function unmountRouterModel() {
    const touchedId = routerModelTouched;
    routerModelTouched = null;
    routerModelMountEpoch++;
    routerModelMount?.controller?.unmount(); routerModelMount = null;
    if (touchedId && connected()) void refreshOrganizationProjection(touchedId);
  }
  const engineDirty = () => !!engineMount?.controller?.isDirty();
  const engineBusy = () => !!engineMount?.controller?.isBusy();
  const routerModelDirty = () => !!routerModelMount?.controller?.isDirty();
  const routerModelBusy = () => !!routerModelMount?.controller?.isBusy();
  const engineLocation = () => ({group:engineTab,...engineQuery});
  function openEngineSession(sessionId) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(sessionId)) return Promise.reject(new Error('原生会话标识无效。'));
    const standalone=window.parent===window, requestId=standalone?'deep-link':'session-'+crypto.randomUUID();
    let destination=standalone?null:window.parent;
    return new Promise((resolve,reject)=>{
      const finish=error=>{clearTimeout(timer);window.removeEventListener('message',receive);error?reject(new Error(error)):resolve();};
      const receive=event=>{
        const value=event.data;
        if (event.origin!==location.origin || event.source!==destination || value?.type!=='jarvis:session:opened'
          || value.version!==1 || value.requestId!==requestId || value.sessionId!==sessionId || typeof value.ok!=='boolean') return;
        finish(value.ok?null:typeof value.error==='string'?value.error:'打开原生会话失败，请重试。');
      };
      const timer=setTimeout(()=>finish('未能确认会话是否已打开，请重试。'),15000);
      window.addEventListener('message',receive);
      if(standalone){
        const url=new URL('/',location.origin);url.searchParams.set('jarvis-session',sessionId);
        destination=window.open(url.href,'_blank');
        if(!destination)finish('浏览器未允许打开原生会话窗口，请允许弹出窗口后重试。');
      } else destination.postMessage({type:'jarvis:session:open',version:1,requestId,sessionId},location.origin);
    });
  }
  function mountEngine(n, target) {
    const epoch=++engineMountEpoch, identity=n.id;
    engineMount={id:identity,target,controller:null};
    const load=window.superagentSettings?.mountSuperagentSettings
      ? Promise.resolve(window.superagentSettings) : import(apiClient().url('/organization.js'));
    load.then(module=>{
      if (epoch!==engineMountEpoch || !target.isConnected || editor?.value.id!==identity || editorTab!=='engine') return;
      engineMount.controller=module.mountSuperagentSettings(target,{instanceId:identity,csrf:apiClient().state.csrf,mountModelPicker:jarvisModels.mount,
        location:engineLocation(),openSession:openEngineSession,
        onSettingsChanged:change=>{
          if (epoch!==engineMountEpoch || editor?.value.id!==identity) return;
          engineSettingsTouched=identity;
          void refreshOrganizationProjection(identity);
          if (change?.kind==='parent-repository' || change?.kind==='github-connection' || change?.block==='source:github') {
            window.jarvisCopyUI?.syncOrgStatus(identity);
          }
        },
        onNavigate:location=>{
          if (epoch!==engineMountEpoch || engineBusy() || editor?.value.id!==identity) return;
          const query=new URLSearchParams();
          for (const key of ['source','version']) if (location[key]!==undefined) query.set(key,location[key]);
          const nextGroup=location.group==='resources'?'source':location.group;
          if (location.group==='resources' && !query.has('source')) query.set('source','github');
          const path=`engine/${nextGroup}`;
          window.location.hash=`${organizationBase}/${encodeURIComponent(identity)}/${path}${query.size?'?'+query:''}`;
        }});
    }).catch(error=>{
      if (epoch!==engineMountEpoch || !target.isConnected) return;
      target.innerHTML=`<div class="engine-load-failure" role="alert"><p>${escape(error.message || '完整任务引擎设置暂时无法读取。')}</p>${button('重新读取','engine-retry','','secondary')}</div>`;
    });
  }
  function mountRouterModel(n, target) {
    const epoch=++routerModelMountEpoch, identity=n.id;
    routerModelMount={id:identity,target,controller:null};
    const load=window.superagentSettings?.mountSuperagentRouterModel
      ? Promise.resolve(window.superagentSettings) : import(apiClient().url('/organization.js'));
    load.then(module=>{
      if (epoch!==routerModelMountEpoch || !target.isConnected || editor?.value.id!==identity || editorTab!=='basic') return;
      if (typeof module.mountSuperagentRouterModel !== 'function') throw new Error('当前设置组件不支持任务分派模型配置，请刷新页面。');
      routerModelMount.controller=module.mountSuperagentRouterModel(target,{instanceId:identity,csrf:apiClient().state.csrf,mountModelPicker:jarvisModels.mount,
        onSettingsChanged:()=>{
          if (epoch!==routerModelMountEpoch || editor?.value.id!==identity) return;
          routerModelTouched=identity;
          void refreshOrganizationProjection(identity);
        },
        onDraftStateChange:({dirty,busy})=>{
          if (epoch!==routerModelMountEpoch || editor?.value.id!==identity) return;
          const submit=byId('unit-form')?.querySelector('.form-footer [type="submit"]');
          if (submit) submit.disabled=dirty || busy;
          const indicator=byId('draft-indicator');
          if (indicator) indicator.textContent=busy?'正在保存任务分派模型…':dirty?'请先在上方保存或放弃任务分派模型更改':editor.dirty?'有未保存的更改':'保存当前组织设置';
        },
      });
    }).catch(error=>{
      if (epoch!==routerModelMountEpoch || !target.isConnected) return;
      target.innerHTML=`<div class="engine-load-failure" role="alert"><p>${escape(error.message || '任务分派模型暂时无法读取。')}</p>${button('重新读取','router-model-retry','','secondary')}</div>`;
    });
  }
  function renderEditor() {
    if (!editor) { navigate('overview'); return; }
    const n = editor.value, tabs = editorTabs(n); if (!tabs.some(([id])=>id===editorTab)) editorTab = 'basic';
    const title = editor.isNew ? '添加下级组织' : organizationMode() ? n.name+' · 设置' : '组织设置';
    const embedded=organizationMode() && editorTab==='engine' && !editor.isNew;
    const saveNote=!connected()?'尚未应用到运行环境':editor.isNew?'可在集团运行时添加下级，当前对话和任务继续运行。保存后下级尚未启动，请进入下级的运行状态，启动后即可接单。':organizationMode()?'组织信息可在运行时保存，页面名称立即更新；大脑名称和路由说明在下次启动后生效。修改贾维斯模型须先停止当前组织，保存后下次启动生效。任务分派模型单独保存，下次请求生效。更换上级须等相关旧工单与会话收尾，新关系保存后立即生效。':'修改运行中的组织前，请先停止该组织';
    if (embedded && engineMount?.id===n.id && engineMount.target.isConnected) {
      for (const tab of main.querySelectorAll('[data-action="editor-tab"]')) {
        const active=tab.dataset.id===editorTab;
        tab.classList.toggle('active',active);
        if (active) tab.setAttribute('aria-current','page'); else tab.removeAttribute('aria-current');
      }
      engineMount.controller?.update(engineLocation()); return;
    }
    // Preserve the React root (including pending drafts) through same-page hash changes,
    // metadata validation errors and duplicate render events.
    const retainedRouter = editorTab==='basic' && routerModelMount?.id===n.id && routerModelMount.target.isConnected
      ? routerModelMount.target : null;
    unmountEngine();
    if (!retainedRouter) unmountRouterModel();
    const blockersHtml = renderBlockersPanel(formBlockers);
    const content=embedded?`<div class="editor-content superagent-engine-host" id="superagent-engine-host"><p role="status">正在读取完整任务引擎设置…</p></div>`:`<form class="editor-content" id="unit-form" novalidate><div class="editor-form-body">${editorFields(n)}<p class="field-error" id="form-error" role="alert" hidden></p><div class="form-blockers" id="form-blockers"${blockersHtml ? '' : ' hidden'}>${blockersHtml}</div><div id="system-conflict-review" hidden></div></div><div class="form-footer"><div class="save-scope"><span id="draft-indicator">${editor.dirty?'有未保存的更改':connected()?(organizationMode()?'保存当前组织设置':'保存到系统'):'保存到此窗口'}</span><small>${saveNote}</small></div><div>${button('取消','cancel-edit','','secondary')}<button class="btn primary" type="submit">${icon('check')}<span>${editor.isNew?'保存并添加':'保存配置'}</span></button></div></div></form>`;
    const branchCtrl = connected() && !editor.isNew ? `<span class="org-branch-actions" data-branch-actions="${escape(n.id)}">${branchControlButtonsHtml(n.id)}</span>` : '';
    const moveBtn = connected() && !editor.isNew && n.kind === 'instance'
      ? `${button('复制…', 'copy-org-open', n.id, 'secondary', 'copy')}${button('移动到…', 'move-org-open', n.id, 'secondary', 'move')}`
      : '';
    const copySource = !editor.isNew && n.origin ? (n.origin.sourceName || (n.origin.sourceId ? node(n.origin.sourceId)?.name || n.origin.sourceId : '')) : '';
    const originBadge = copySource ? `<span class="org-origin-badge" title="复制自 ${escape(copySource)}">复制自 ${escape(copySource)}</span>` : '';
    const copyBanner = connected() && !editor.isNew && n.origin ? `<div id="org-copy-status-banner" data-copy-status-org="${escape(n.id)}" hidden></div>` : '';
    main.innerHTML = `<div class="editor-header" data-current-instance="${escape(currentInstanceId)}"><div class="editor-context">${breadcrumb()}<div class="editor-title-row"><h1 id="composition-title" tabindex="-1">${escape(title)}</h1>${originBadge}</div></div><div class="editor-header-actions">${branchCtrl}${moveBtn}<button class="back-link" type="button" data-action="cancel-edit">${icon('back')}<span>返回${{overview:'概览',children:'下级组织',workers:'本组织执行团队',runtime:'运行状态'}[editorReturn]}</span></button></div></div>${copyBanner}<div class="editor-layout"><nav class="editor-nav" aria-label="配置分区">${tabs.map(([id,label])=>`<button type="button" class="${editorTab===id?'active':''}" data-action="editor-tab" data-id="${id}"${editorTab===id?' aria-current="page"':''}>${label}</button>`).join('')}</nav>${content}</div>`;
    if (embedded) mountEngine(n,byId('superagent-engine-host'));
    else if (organizationMode() && editorTab==='basic' && !editor.isNew) {
      const host=byId('superagent-router-model-host');
      if (retainedRouter) {
        host.replaceWith(retainedRouter);
        byId('unit-form').querySelector('.form-footer [type="submit"]').disabled=routerModelBusy() || routerModelDirty();
      } else mountRouterModel(n,host);
      if (location.hash===routerModelRoute(n.id)) focusRouterModel();
    }
    mountModelPickers();
    if (service.conflict) showConflictReview(service.conflict);
    if (connected() && !editor.isNew && n.origin) window.jarvisCopyUI?.syncOrgStatus(n.id);
  }
  function focusRouterModel() {
    const host=byId('superagent-router-model-host');
    host?.closest('section')?.scrollIntoView?.({block:'center'});
    host?.focus({preventScroll:true});
  }
  function deleteBlockers(n) {
    const directChildren = children(n.id).filter(item => item.kind !== 'worker');
    const parentNode = n.parent ? node(n.parent) : null;
    const affected = [n, ...(parentNode && parentNode.kind !== 'worker' ? [parentNode] : [])];
    const activeInstances = affected.filter(item => {
      const rt = runtimeOf(item.id);
      return rt && (rt.phase !== 'stopped' || rt.cleanupPending || rt.pid !== null);
    });
    return { directChildren, activeInstances };
  }
  function deleteOrganizationInnerHtml(n) {
    const { directChildren, activeInstances } = deleteBlockers(n);
    const targetName = (editor?.original?.name ?? n.name).trim();
    let body = '';
    if (directChildren.length) {
      body = `<div class="danger-zone-blocker" role="status"><p>此部门下仍有 ${directChildren.length} 个下级部门（${directChildren.map(item => escape(item.name)).join('、')}），请先移动或移除所有下级部门。</p></div><button type="button" class="btn danger" data-action="delete-org-open" data-id="${escape(n.id)}" disabled>移除子部门…</button>`;
    } else if (activeInstances.length) {
      body = `<div class="danger-zone-blocker" role="status"><p>请先停止以下组织，再移除部门：${activeInstances.map(item => escape(item.name)).join('、')}</p><div class="danger-zone-stops">${activeInstances.map(item => `<div class="danger-stop-row"><span>${escape(item.name)}（${escape(runtimeLabel(item.id))}）</span>${inlineActionButton(item.id)}</div>`).join('')}</div></div><button type="button" class="btn danger" data-action="delete-org-open" data-id="${escape(n.id)}" disabled>移除子部门…</button>`;
    } else if (!deleteConfirmOpen) {
      body = `<button type="button" class="btn danger" data-action="delete-org-open" data-id="${escape(n.id)}">移除子部门…</button>`;
    } else {
      const matched = deleteConfirmText.trim() === targetName;
      body = `<div class="org-delete-confirm" id="org-delete-confirm"><label class="danger-confirm-label" for="org-delete-confirm-input">请输入部门名称「${escape(targetName)}」以确认移除：</label><input id="org-delete-confirm-input" type="text" value="${escape(deleteConfirmText)}" placeholder="${escape(targetName)}" autocomplete="off"><p class="field-error" id="org-delete-error" role="alert"${deleteError ? '' : ' hidden'}>${escape(deleteError)}</p><div class="danger-zone-actions"><button type="button" class="btn secondary" data-action="delete-org-cancel">取消</button><button type="button" class="btn danger" data-action="delete-org-confirm" data-id="${escape(n.id)}"${!matched || service.busy ? ' disabled' : ''}>确认移除</button></div></div>`;
    }
    return `<div class="section-title"><div><h2>移除子部门</h2><p>从组织架构中移除此部门。磁盘上的历史状态、工作区文件和原上级记录会保留，不会删除业务文件；若日后恢复同一组织标识，须先恢复到原上级。</p></div></div>${body}`;
  }
  function deleteOrganizationSection(n) {
    if (!connected() || !editor || editor.isNew || n.kind === 'root') return '';
    return `<section class="form-section danger-zone" data-org-delete-zone data-org-delete-id="${escape(n.id)}">${deleteOrganizationInnerHtml(n)}</section>`;
  }
  async function deleteOrganization(id) {
    if (!connected() || settingsPending() || service.busy || !editor || editor.isNew || id === rootId()) return;
    const expectedName = (editor.original?.name ?? editor.value.name).trim();
    if (deleteConfirmText.trim() !== expectedName) return;
    const removedName = expectedName;
    const parentId = editor.original?.parent || rootId();
    const nodes = structuredClone(service.snapshot.nodes).filter(item => item.id !== id).map(configurationNode);
    const form = byId('unit-form'), editing = editor;
    const release = acquireServiceBusy();
    try {
      if (form) form.inert = true;
      deleteError = '';
      updateRuntimeStatus();
      const snapshot = await apiClient().api('/api/system', 'PUT', { revision: editing.revision, nodes });
      installSnapshot(snapshot);
      service.conflict = null;
      if (editor === editing) {
        editor = null;
        deleteConfirmOpen = false; deleteConfirmText = ''; deleteError = ''; formBlockers = [];
        currentInstanceId = node(parentId) ? parentId : rootId();
        navigate('overview');
      }
      announce(`已移除部门「${removedName}」（工作区与历史记录已保留）`);
    } catch (error) {
      deleteError = error.message || '移除失败，请重试。';
      if (error.status === 409) {
        try {
          const latest = await apiClient().api('/api/system');
          installSnapshot(latest, false);
          const stillExists = latest.nodes?.some(item => item.id === id);
          if (editor === editing && stillExists) editing.revision = latest.revision;
          else if (editor === editing && !stillExists) deleteError = '此部门已在其他位置移除，请返回组织架构查看最新列表。';
        } catch { /* keep deleteError */ }
      }
      const zone = main.querySelector('[data-org-delete-zone]');
      if (zone && editor === editing) {
        const next = deleteOrganizationInnerHtml(editing.value);
        if (zone._rendered !== next) { zone._rendered = next; zone.innerHTML = next; }
      }
    } finally {
      try { release(); }
      finally { if (form) form.inert = false; }
    }
  }
  function orgModelShortcuts(n) {
    if (!connected() || !organizationMode() || !editor || editor.isNew) return '';
    const liveNode = node(n.id) || n;
    const rows = [
      ['大脑模型（贾维斯）', modelSummaryText(effectiveBrainModel(liveNode)), n.kind === 'root' ? '#settings/model' : editorRoute(n.id, 'brain'), '更换', `data-org-brain-model="${escape(n.id)}"`],
      ['任务分派模型', routerModelSummary(liveNode), routerModelRoute(n.id), '在组织信息更换', `data-org-eval-model="${escape(n.id)}"`],
      ['任务执行模型', workerModelSummary(liveNode), editorRoute(n.id, 'access'), '在执行设置更换', `data-org-worker-model="${escape(n.id)}"`],
    ];
    return `<section class="form-section org-model-shortcuts" data-org-model-shortcuts><div class="section-title"><div><h2>模型分工与快捷入口</h2><p>贾维斯负责接单，任务分派模型选择执行方，执行团队完成任务。各角色的模型分别保存。</p></div></div><dl class="org-model-shortcut-list">${rows.map(([label, value, href, cta, attr]) => `<div><dt>${label}</dt><dd><span ${attr}>${escape(value)}</span><a class="org-model-edit" href="${escape(href)}">${cta}</a></dd></div>`).join('')}</dl></section>`;
  }
  function editorFields(n) {
    if (editorTab === 'basic') {
      const candidates = state.nodes.filter(item=>item.kind!=='worker' && item.id!==n.id && !ancestry(item.id).some(a=>a.id===n.id));
      const routerPanel = organizationMode() && connected() && !editor.isNew
        ? section('任务分派模型','负责判断和分派任务。此处单独保存，下次请求生效，保留当前评估策略和超时。','<div id="superagent-router-model-host" data-router-model-host tabindex="-1"><p class="dt-hint">正在读取任务分派模型…</p></div>') : '';
      return section('','',`<div class="field-grid">${field('组织名称','name',n.name,{required:true,max:40,placeholder:'例如：研发',help:'例如研发中心，用于拓扑分组和组织层级。'})}${organizationMode()?'':field('大脑名称','brainName',n.brainName,{required:true,max:40,placeholder:'贾维斯',help:'组织内负责协调工作的助手，与组织名称独立。'})}${n.kind!=='root'&&(!connected()||!editor.isNew)?selectField('直属上级','parent',n.parent,candidates.map(item=>[item.id,ancestry(item.id).map(a=>a.name).join(' / ')]),'旧工单与会话结束后才能移动。工作区、权限身份、历史工单和成果保持；新派工按新归属校验。'):''}${field('职责','description',n.description,{wide:true,max:180,placeholder:'这个组织负责什么？'})}${field('能力标签','capabilities',n.capabilities,{wide:true,placeholder:'开发、测试、代码审查',help:n.kind==='root'?'描述本组织能力；标签不会自动启用工具或技能。':'供上级判断是否将任务交给本组织；标签不会自动启用工具或技能。'})}</div><details class="identity-details"><summary>组织标识</summary><div class="field-grid">${field('组织编号','instance-display',n.id,{readonly:true,help:'系统标识固定，修改名称不影响关联。'})}</div></details>`)+routerPanel+(connected()&&!organizationMode()?brainModelFields(n)+section('任务分派模型','负责任务判断与分派，选择本组织执行团队或下级组织。',modelFields(n,'router')):'')+orgModelShortcuts(n)+deleteOrganizationSection(n);
    }
    if (editorTab === 'brain') return section('贾维斯','负责接收上级交办，理解任务要求。',field('助手名称','brainName',n.brainName,{required:true,max:40}))+brainModelFields(n)+orgModelShortcuts(n);
    if (editorTab === 'engine') return engineFields(n);
    if (editorTab === 'router') return section('任务分派模型','判断任务如何执行，根据职责与能力选择本组织执行团队或已配置的直属下级。',modelFields(n,'router'));
    if (editorTab === 'access') return executionFields(n);
    return deploymentFields(n);
  }
  function engineFields() {
    return section('完整任务引擎设置','', '<p>保存组织信息后，可以管理本组织的完整来源、评估、执行、提示词和部署配置。</p>');
  }
  function executionFields(n) {
    if (connected()) return section('任务执行模型','负责调用工具和技能完成任务；本组织执行团队共用此模型。',modelFields(n,'worker'))+workerCapabilityFields(n)+section('同时执行的任务数','',`<div class="field-grid">${field('同时执行的任务数','concurrency',n.concurrency,{type:'number',max:16,help:'达到上限后，其余任务排队等待。'})}</div>`);
    return section('','',`<div class="field-grid">${field('最多同时执行的任务数','concurrency',n.concurrency,{type:'number',max:20,help:'本组织执行团队可以同时处理的任务数，其余任务排队等待。'})}${configFact('模型来源','使用本组织的模型配置','模型参数在该组织的模型配置中管理。','model')}${field('资源范围说明','scope',n.scope,{wide:true,multiline:true,placeholder:'例如：只处理指定仓库，不修改部署环境',help:'记录工作边界；此说明不授予访问权限，实际权限仍由工具与运行环境控制。'})}</div>`);
  }
  function modelFields(n,role='brain') {
    const model=(role==='brain'?n.model:n.roleModels?.[role]??n.model)||{};
    const inputs=[['ModelProvider',model.provider],['ModelId',model.model],['ReasoningEffort',model.reasoningEffort]];
    return `<div class="instance-model-fields" data-model-role="${role}">${inputs.map(([suffix,value])=>`<input type="hidden" name="${role+suffix}" id="field-${role+suffix}" value="${escape(value||'')}">`).join('')}<div class="instance-model-catalog" id="${role}-model-catalog"></div></div>`;
  }
  function mountModelPickers() {
    if (!connected() || !editor) return;
    for (const role of ['brain','router','worker']) {
      const target=byId(role+'-model-catalog');if(!target)continue;
      const picker=jarvisModels.mount(target, {id:role+'-model',label:({brain:'贾维斯',router:'任务分派',worker:'任务执行'})[role]+'模型',
        onSelect(next,descriptor) {
          const provider=byId('field-'+role+'ModelProvider'), model=byId('field-'+role+'ModelId'), effort=byId('field-'+role+'ReasoningEffort');
          provider.value=next.provider;model.value=next.model;
          if (!descriptor.reasoning?.efforts?.some(item=>item.id===effort.value)) effort.value='';
          model.dispatchEvent(new Event('change',{bubbles:true}));
        },
        onEffort(value) {
          const effort=byId('field-'+role+'ReasoningEffort');
          effort.value=value==='default'?'':value;
          effort.dispatchEvent(new Event('change',{bubbles:true}));
        },
        async onRefresh() {
          apiClient().state.models=await apiClient().api('/api/models/refresh','POST',{force:true});
          document.dispatchEvent(new Event('jarvis:catalog-updated'));
        },
      });
      const model=role==='brain'?editor.value.model:editor.value.roleModels?.[role];
      picker.update(apiClient().state.models,model);modelPickers.set(role,picker);
    }
  }
  function brainModelFields(n) {
    if (n.kind!=='root') return section('贾维斯模型','负责接收上级交办，理解任务要求。',modelFields(n));
    const model=apiClient()?.state?.model?.value??{}, groups=apiClient()?.state?.models?.groups??[];
    const provider=jarvisModels.providerName({groups},model.endpoint), descriptor=jarvisModels.find({groups},{provider:model.endpoint,model:model.model});
    const selected=model.model?[provider,descriptor?.name||model.model,model.reasoning&&model.reasoning!=='default'?model.reasoning:null].filter(Boolean).join(' · '):'尚未配置';
    return section('贾维斯模型','负责与你对话、理解目标和反馈进展。',configFact('当前模型',selected,'','root-brain-model')+
      '<a class="btn secondary" href="#settings/model">设置贾维斯模型</a>');
  }
  function workerCapabilityFields(n) {
    const catalog=service.snapshot.catalogs?.[n.id]??service.snapshot.catalogs?.[rootId()];
    const toolRows=(catalog?.tools??[]).filter(tool=>tool.available||n.workerTools?.includes(tool.name));
    for(const name of n.workerTools??[])if(!toolRows.some(t=>t.name===name))toolRows.push({name,label:name,group:'已保存',available:false});
    const groups=[...new Set(toolRows.map(t=>t.group))];
    const options=groups.map(group=>`<fieldset class="worker-tool-options"><legend>${escape(group)}</legend>${toolRows.filter(t=>t.group===group).map(t=>`<label><input type="checkbox" name="workerTool" value="${escape(t.name)}"${n.workerTools?.includes(t.name)?' checked':''}><span>${escape(t.label)} <small>${escape(t.name)}${t.available?'':' · 已选工具当前不可用，可取消选择'}</small></span></label>`).join('')}</fieldset>`).join('');
    const skills=[...(catalog?.skills??[])];
    for(const name of n.workerSkills??[])if(!skills.some(s=>s.name===name))skills.push({name,description:'当前目录不可用；取消选择后可重新保存。'});
    const skillOptions=skills.length?`<div class="worker-skill-options">${skills.map(s=>`<label><input type="checkbox" name="workerSkill" value="${escape(s.name)}"${n.workerSkills?.includes(s.name)?' checked':''}><span><strong>${escape(s.name)}</strong><small>${escape(s.description)}</small></span></label>`).join('')}</div>`:`<p class="worker-setting-note">${catalog?.complete?'此工作目录没有可用技能。':'技能列表暂时无法读取，请重新连接后再试。'}</p>`;
    const emptyTools=!options?`<p class="worker-setting-note">${Array.isArray(catalog?.tools)&&!catalog.error?'当前没有可用工具。':'工具列表暂时无法读取，请重新连接后再试。'}</p>`:'';
    const commandNote=toolRows.some(tool=>tool.available&&['bash','pwsh'].includes(tool.name))?'<p class="worker-setting-note">命令以当前系统账户权限运行，单次最多运行 30 秒。勾选工具不等于授权任意操作。</p>':'';
    return section('可用工具','只启用任务需要的操作；下级执行时还受上级允许范围限制。',options+emptyTools+commandNote+(catalog?.error&&options?'<p role="status">工具列表暂时无法读取，请重新连接后再试。</p>':''))+section('启用技能','执行助手会在开始任务前加载所选技能；技能不会自动开启工具。更改工作目录后，保存时会重新核对可用性。',skillOptions);
  }
  function syncModelChoices() {
    if (!connected() || !editor) return;
    captureForm();
    for(const [role,picker] of modelPickers)
      picker.update(apiClient().state.models,role==='brain'?editor.value.model:editor.value.roleModels?.[role]);
  }
  function deploymentFields(n) {
    if (connected() && organizationMode()) return section('部署与运行','启停操作和运行记录在当前组织的运行状态中管理。',configFact('组织状态',runtimeLabel(n.id))+(editor.isNew?'<p>保存组织后，可以管理任务引擎部署参数及工作空间。</p>':`<div class="runtime-link-row"><a class="btn secondary" href="${organizationBase}/${encodeURIComponent(n.id)}/engine/deployment">任务引擎部署参数</a><a class="btn secondary" href="${editorRoute(n.id,'workspace')}">工作空间与交付</a><button class="btn secondary" type="button" data-view="runtime" data-instance-id="${escape(n.id)}">${icon('activity')}<span>查看运行状态</span></button></div>`));
    if (connected()) return section('运行设置','',`<div class="config-facts">${configFact('组织状态',runtimeLabel(n.id))}</div><div class="field-grid">${field('工作目录（可选）','workspace',n.workspace,{wide:true,max:1024,placeholder:'无需填写，系统自动分配',help:'本组织执行任务时读取资料、生成文件的默认位置。无需手动设置，留空时由系统自动分配。<br>自定义目录须位于系统数据目录内；已有运行记录后不可更换。'})}</div>`)+(editor.isNew?'':`<div class="runtime-link-row"><span>启动、停止和重启在当前组织的运行状态中管理。</span><button class="btn secondary" type="button" data-view="runtime" data-instance-id="${escape(n.id)}">${icon('activity')}<span>查看运行状态</span></button></div>`);
    const modes = n.kind==='root' ? '' : section('部署方式','',`<div class="choice-grid">${[['local','monitor','创建本机组织','由当前计算机承载。'],['connect','link','连接已有组织','接入另一套 SuperJarvis。']].map(([mode,symbol,title,desc])=>`<button type="button" class="choice-card ${n.mode===mode?'selected':''}" data-action="mode" data-id="${mode}" aria-pressed="${n.mode===mode}">${icon(symbol)}<strong>${title}</strong><span>${desc}</span>${n.mode===mode?`<i>${icon('check')}</i>`:''}</button>`).join('')}</div>`);
    const runtimeLink = editor.isNew ? '' : `<div class="runtime-link-row"><span>维护操作与运行记录在运行状态中查看。</span><button class="btn secondary" type="button" data-view="runtime" data-instance-id="${escape(n.id)}">${icon('activity')}<span>查看运行状态</span></button></div>`;
    if (n.mode==='connect') return modes+section('连接信息','',`<div class="field-grid">${field('组织地址','endpoint',n.endpoint,{wide:true,placeholder:'https://superjarvis.example.com'})}${field('凭据引用','credential',n.credential,{wide:true,placeholder:'填写已保存的凭据名称',help:'仅填写凭据名称，不输入 Token 或密钥。'})}</div><div class="config-facts">${configFact('运行维护','由对方维护','版本、启动与恢复策略在目标组织中管理。')}${configFact('连接状态','尚未验证','保存地址不会立即建立连接。')}</div>`)+runtimeLink;
    return modes+section('运行位置','',`<div class="config-facts">${configFact('承载环境',n.kind==='root'?'原生工作区':'当前计算机')}${configFact('运行版本','尚未获取')}</div><div class="field-grid">${field('数据目录','workspace',n.workspace,{wide:true,placeholder:'组织的独立数据目录',help:'用于保存此组织的会话、任务与配置；保存路径不会创建或搬迁文件。'})}</div>`)+section('启动与恢复策略','运行环境接入后才能应用。',`${switchRow('随系统启动','autostart',n.autostart,'计算机启动后自动启动此组织。')}${switchRow('异常退出后自动恢复','recovery',n.recovery,'人工停止后不拉起；恢复进程不等于重新执行任务。')}`)+runtimeLink;
  }
  function captureForm() {
    const form = byId('unit-form'); if (!editor || !form) return;
    if (connected()) {
      for (const role of ['brain','router','worker']) {
        // Each role retains its own model, including across editor sections.
        for (const [suffix,key] of [['ModelProvider','provider'],['ModelId','model'],['ReasoningEffort','reasoningEffort']]) {
          const input=form.elements.namedItem(role+suffix);if(!input)continue;
          const model=role==='brain'?(editor.value.model??={}):editor.value.roleModels[role];
          model[key]=input.value.trim();if(key==='reasoningEffort'&&!input.value)delete model[key];
        }
      }
      // The route can change before this form is replaced; capture only controls actually rendered here.
      if (form.querySelector('[name="workerTool"],[name="workerSkill"]')) {
        editor.value.workerTools=[...form.querySelectorAll('[name="workerTool"]:checked')].map(input=>input.value);
        editor.value.workerSkills=[...form.querySelectorAll('[name="workerSkill"]:checked')].map(input=>input.value);
      }
    }
    for (const input of form.elements) {
      if (!Object.hasOwn(editor.value,input.name) || ['id','kind'].includes(input.name)) continue;
      editor.value[input.name] = input.type === 'checkbox' ? input.checked : input.type === 'number' ? (input.value===''?NaN:Number(input.value)) : input.value;
    }
  }
  function validate(n) {
    if (!n.name.trim()) return ['basic','请填写组织名称。','name'];
    if (n.name.trim().length>40) return ['basic','名称请控制在 40 个字符以内。','name'];
    if (!n.brainName.trim() || n.brainName.trim().length>40 || /[\u0000-\u001f\u007f]/.test(n.brainName)) return ['basic','请输入 1–40 个字符的大脑名称。','brainName'];
    if (n.kind!=='root' && (!node(n.parent) || node(n.parent).kind==='worker' || ancestry(n.parent).some(item=>item.id===n.id))) return ['basic','请选择有效的上级，不能形成循环委派。','parent'];
    const normalizedName = normalizeOrgName(n.name);
    const previousOrg = editor?.original && editor.original.id === n.id ? editor.original : node(n.id);
    const nameChanged = editor?.isNew || !previousOrg || normalizeOrgName(previousOrg.name) !== normalizedName;
    const nameConflict = nameChanged && state.nodes.find(item => item.kind !== 'worker' && item.id !== n.id && normalizeOrgName(item.name) === normalizedName);
    if (nameConflict) return ['basic', `组织名称「${n.name.trim()}」已被「${ancestry(nameConflict.id).map(a => a.name).join(' / ')}」使用，请使用不同名称。`, 'name'];
    if (connected()) {
      if (!Number.isInteger(n.concurrency)||n.concurrency<1||n.concurrency>16) return ['access','最多同时执行的任务数应为 1–16 的整数。','concurrency'];
      for(const role of ['brain','router','worker']) {
        const model=role==='brain'?n.model:n.roleModels?.[role];if(role!=='brain'&&!model)continue;
        const tab=role==='worker'?'access':organizationMode()?(role==='router'?'router':'brain'):'basic';
        if(!model?.provider?.trim())return [tab,'请选择模型服务。',role+'ModelProvider'];
        if(!model?.model?.trim())return [tab,'请填写模型。',role+'ModelId'];
      }
      if (n.workspace?.trim() && !/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+[\\/][^\\]+|\/)/.test(n.workspace.trim())) return [organizationMode()?'workspace':'runtime','工作目录须使用绝对路径，也可留空使用系统默认目录。','workspace'];
      return null;
    }
    if (!Number.isInteger(n.concurrency) || n.concurrency<1 || n.concurrency>20) return ['access','最多同时执行的任务数应为 1–20 的整数。','concurrency'];
    if (n.mode==='connect' && n.endpoint) {
      try { const url = new URL(n.endpoint); if (!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash) throw 0; }
      catch { return ['runtime','请填写不含账号、密钥或查询参数的 HTTP(S) 组织地址。','endpoint']; }
    }
    if (/^(sk-|gh[pousr]_|github_pat_|Bearer\s)/i.test((n.credential || '').trim())) return ['runtime','这里填写凭据名称，请勿输入密钥。','credential'];
    return null;
  }
  function focusInvalidField(name) {
    const role=/^(brain|router|worker)(?:ModelProvider|ModelId)$/.exec(name)?.[1];
    const control=role ? modelPickers.get(role)?.trigger : byId('field-'+name);
    control?.setAttribute('aria-invalid','true'); control?.focus();
  }
  function saveEditor(event) {
    event.preventDefault();
    if (!editor || service.busy || settingsPending() || routerModelBusy()) return;
    if (routerModelDirty()) { focusRouterModel(); announce('请先保存或放弃任务分派模型更改。'); return; }
    captureForm(); const value=structuredClone(editor.value);
    // Organization relationships define routing; obsolete draft controls are no longer saved.
    delete value.redelegate; delete value.depth;
    if (connected()) { saveConnectedEditor(value); return; }
    if (value.mode!=='connect') { value.endpoint=''; value.credential=''; }
    value.endpoint=value.endpoint.trim(); value.credential=value.credential.trim();
    const error=validate(value);
    if (error) { selectEditorTab(error[0]); renderEditor(); const el=byId('form-error'); el.hidden=false; el.textContent=error[1]; focusInvalidField(error[2]); return; }
    value.name=value.name.trim(); const existing=state.nodes.findIndex(n=>n.id===value.id);
    value.brainName=value.brainName.trim();
    const previousNodes=state.nodes; state.nodes=[...state.nodes];
    if (existing<0) state.nodes.push(value); else state.nodes[existing]=value;
    if(!persist()) { state.nodes=previousNodes; editor.dirty=true; setDraftIndicator('草稿尚未保存，请重试'); return; }
    editor=null; navigate(editorReturn); announce('配置草稿已保存');
  }
  function setDraftIndicator(message) {
    const indicator = byId('draft-indicator');
    if (indicator) indicator.textContent = message;
  }
  function showEditorError(message) {
    const error=byId('form-error'); if (!error) return;
    error.textContent=message; error.hidden=false;
  }
  function showConflictReview(snapshot) {
    service.conflict=snapshot;
    const area=byId('system-conflict-review'); if (!area || !editor) return;
    const latest=snapshot.nodes.find(n=>n.id===editor.value.id), removed=!latest&&!editor.isNew;
    if (removed) showEditorError('此组织已在其他位置移除。当前草稿已保留，请返回组织架构核对。');
    area.hidden=false;
    area.innerHTML=`<div class="system-conflict-panel"><h2>配置已在其他位置更新</h2><p>当前编辑内容已保留。核对后采用最新系统版本，再保存当前组织；其他组织使用最新配置。</p><div class="configuration-comparison"><section><h3>系统中的当前配置</h3><pre>${escape(latest?JSON.stringify(latest,null,2):removed?'此组织已被移除，请返回系统重新选择。':'尚未添加此组织')}</pre></section><section><h3>当前编辑内容</h3><pre>${escape(JSON.stringify(editor.value,null,2))}</pre></section></div><button type="button" class="btn secondary" data-action="accept-latest"${removed?' disabled':''}>保留更改并采用最新版本</button></div>`;
  }
  async function saveConnectedEditor(value) {
    if (settingsPending()) return;
    const scoped=organizationMode() && !editor.isNew;
    const changes=scoped?organizationChanges(value,editor.original):null;
    if (scoped) {
      // The original settings APIs own executor, eval, prompts and Worker authorization. A metadata edit must not resave their stale mirrors.
      const base=state.nodes.find(item=>item.id===value.id);
      if (base) value={...structuredClone(base),...changes};
      delete value.redelegate; delete value.depth;
    }
    value=configurationNode(value);
    const error=validate(value);
    if (error) { selectEditorTab(error[0]); renderEditor(); showEditorError(error[1]); focusInvalidField(error[2]); return; }
    value.name=value.name.trim(); value.brainName=value.brainName.trim(); value.workspace=value.workspace.trim();
    const nodes=structuredClone(state.nodes).map(configurationNode), index=nodes.findIndex(n=>n.id===value.id);
    if (index<0) nodes.push(value); else nodes[index]=value;
    const form=byId('unit-form'), editing=editor; let committed=false;
    formBlockers = [];
    const formBlockersEl = byId('form-blockers');
    if (formBlockersEl) { formBlockersEl.hidden = true; formBlockersEl.replaceChildren(); }
    if (!form) return;
    const release = acquireServiceBusy();
    try {
      form.inert=true;
      setDraftIndicator('正在保存…');
      const input=scoped?{revision:editing.revision,update:{id:value.id,changes}}:{revision:editing.revision,nodes};
      let snapshot=await apiClient().api('/api/system','PUT',input);
      if (scoped) {
        const matches=actual=>actual?.available && Number.isSafeInteger(actual.revision) && actual.revision>=editing.revision+1
          && actual.nodes?.some(item=>item.id===value.id && Object.entries(changes).every(([key,next])=>sameField(key,item[key],next)));
        if (snapshot.revision!==editing.revision+1 || snapshot.saved?.instanceId!==value.id || snapshot.saved?.effect!==(Object.hasOwn(changes,'parent')?'immediate':'next-start')
          || !Array.isArray(snapshot.saved.fields) || JSON.stringify([...snapshot.saved.fields].sort())!==JSON.stringify(Object.keys(changes).sort())
          || !matches(snapshot)) throw new Error('暂时无法确认保存结果，请重新读取后核对。');
        committed=true;
        if (editor === editing) setDraftIndicator('已保存，刷新确认中');
        snapshot=await apiClient().api('/api/system?view=topology');
        if (!matches(snapshot)) throw new Error('保存后的组织配置已有变化，请重新读取后核对。');
        snapshot={...snapshot,view:'configuration'};
      }
      installSnapshot(snapshot); service.conflict=null; formBlockers = [];
      if (editor===editing) { editor=null; navigate(editorReturn); }
      announce(editing.isNew?'下级组织已添加，尚未启动。进入下级组织的运行状态，启动后即可接单。':scoped
        ?Object.hasOwn(changes,'parent')?'组织上级已更新，新派工按新归属处理；原工作区、权限身份和历史保留。':Object.hasOwn(changes,'model')?'组织模型已保存，下次启动后生效。':'组织信息已保存，页面已更新；运行中的大脑与路由信息下次启动后生效。':savedConfigurationText());
    } catch (error) {
      if (editor!==editing) { announce(error.message||'配置保存失败，请重试。'); return; }
      const uncertain=scoped && (!error.status || error.status>=500);
      editor.dirty=true; setDraftIndicator(committed?'已保存，但未能刷新确认':uncertain?'保存结果待核对':'更改尚未保存');
      showEditorError(committed?'组织配置已保存，但未能刷新确认。更改仍保留，请重新读取后核对。':error.message||'配置保存失败，请重试。');
      formBlockers = Array.isArray(error.blockers) ? error.blockers : [];
      const blockersBox = byId('form-blockers');
      if (blockersBox) {
        const html = renderBlockersPanel(formBlockers);
        blockersBox.innerHTML = html;
        blockersBox.hidden = !html;
      }
      if (!committed && error.status===409) {
        try {
          const latest=await apiClient().api(scoped?'/api/system?view=topology':'/api/system');
          if (scoped) latest.view='configuration';
          if (latest.revision!==editing.revision) showConflictReview(latest);
          else { installSnapshot(latest,false); service.conflict=null; byId('system-conflict-review').hidden=true; updateRuntimeStatus(); }
        }
        catch { showEditorError('配置版本已变化，更改已保留。暂时无法读取最新配置，请稍后重试。'); }
      }
    } finally {
      try { release(); }
      finally { form.inert=false; }
    }
  }
  function navigate(view) {
    pendingBatchAction = null;
    deleteConfirmOpen = false; deleteConfirmText = ''; deleteError = ''; formBlockers = [];
    if (organizationMode() && view!=='editor' && location.hash.startsWith(organizationBase)) {
      history.replaceState(null,'',organizationBase); lastRequestedRoute=organizationBase;
      document.dispatchEvent(new Event('jarvis:organization-navigation'));
    }
    currentView=view; render();
    byId('composition-title')?.focus();
  }
  function goTo(destination) {
    if (service.busy || engineBusy() || routerModelBusy()) return;
    if (editor) {
      captureForm();
      if (editor.dirty || engineDirty() || routerModelDirty()) { showLeaveRequest(destination); return; }
      editor=null; service.conflict=null;
    }
    if (destination.instanceId) {
      const next=node(destination.instanceId);
      if (!next || next.kind === 'worker') return;
      currentInstanceId=next.id;
    }
    search=''; navigate(destination.view);
    if (destination.view === 'overview' && destination.instanceId) centerTopologyNode(destination.instanceId);
  }
  const topologyViewActions = new Set([
    'topology-zoom-in', 'topology-zoom-out', 'topology-zoom-reset', 'topology-reset',
    'topology-fit', 'topology-center', 'topology-toggle', 'topology-pool-toggle',
    'topology-expand', 'topology-collapse', 'topology-expand-all', 'topology-collapse-all',
  ]);
  function closeRowMenus(except = null) {
    for (const menu of main.querySelectorAll('.org-row-more[open]')) {
      if (menu !== except) menu.open = false;
    }
  }
  page.addEventListener('toggle', event => {
    const details = event.target;
    if (details?.classList?.contains('org-row-more') && details.open) closeRowMenus(details);
  }, true);
  document.addEventListener('click', event => {
    if (!visible()) return;
    const inside = event.target?.closest?.('.org-row-more');
    // Close earlier menus before their queued toggle events can close the new one.
    closeRowMenus(inside);
  });
  document.addEventListener('keydown', event => {
    if (!visible() || event.isComposing) return;
    if (batchDialog) {
      if (batchModelPicker?.isOpen) return; // The model menu owns its own Escape and Tab.
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopImmediatePropagation(); closeBatchDialog();
      } else if (event.key === 'Tab') {
        const controls = [...batchModalHost.querySelectorAll(':is(button,input):enabled')];
        const edge = event.shiftKey ? controls[0] : controls.at(-1);
        if (!controls.length || document.activeElement === edge || !batchModalHost.contains(document.activeElement)) {
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
      }
      return;
    }
    if (event.key !== 'Escape') return;
    const openMenu = main.querySelector('.org-row-more[open]');
    if (!openMenu) return;
    openMenu.open = false;
    openMenu.querySelector('summary')?.focus?.({ preventScroll: true });
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  page.addEventListener('click', event => {
    if (routerModelMount && event.target.closest('a.org-model-edit')?.getAttribute('href')===routerModelRoute(routerModelMount.id)) {
      event.preventDefault(); focusRouterModel(); return;
    }
    const target=event.target.closest('[data-action], [data-view]'); if(!target) return;
    if (target.disabled) return;
    const parentMenu = target.closest('.org-row-more-menu')?.closest('.org-row-more');
    if (parentMenu) parentMenu.open = false;
    const {action,id}=target.dataset;
    // These controls only affect the current view. Editing and navigation away
    // from a pending form still go through the existing busy and dirty guards.
    if (['toggle-org-rail', 'toggle-rail-branch', 'toggle-all-rail-branches'].includes(action)) {
      toggleDirectory(action, target.dataset.instanceId);
      return;
    }
    if (action==='rail-filter') { railFilter=id||'all'; syncDirectoryRail(); return; }
    if (topologyViewActions.has(action)) { updateTopology(action,id); return; }
    if (service.busy || engineBusy() || routerModelBusy()) return;
    if(target.dataset.view) { event.preventDefault(); goTo({view:target.dataset.view,instanceId:target.dataset.instanceId}); return; }
    if (action==='blocker-navigate') {
      if (moveDialog && !moveDialog.busy) { moveDialog = null; renderMoveDialog(); }
      return;
    }
    if (action==='move-org-open') { openMoveDialog(id); return; }
    if (action==='move-dialog-close') { closeMoveDialog(); return; }
    if (action==='move-select-parent') { if (moveDialog && !moveDialog.busy && id) { moveDialog.selectedParentId = id; renderMoveDialog(); } return; }
    if (action==='move-dialog-confirm') { void confirmMoveDialog(); return; }
    if (action==='org-tasks-next' || action==='org-tasks-first') {
      const p=taskPage(id), cursor=action==='org-tasks-first'?0:p.data?.nextCursor;
      if (!Number.isInteger(cursor)) return;
      p.cursor=cursor; p.data=null; p.error=false;
      paintTaskPage(target.closest('[data-task-organization]'));
      void refreshTopologyTasks(); return;
    }
    if (action==='system-retry') {
      if (connected()) { refreshService(); return; }
      if (editor) { announce('请先保存或取消当前草稿，再重新连接。'); return; }
      service.phase='idle'; render(); return;
    }
    if (action==='draft-review') { service.draftRevision=service.snapshot?.revision; goTo({view:'draft-review'}); return; }
    if (action==='draft-close') { goTo({view:'overview'}); return; }
    if (action==='draft-save') { saveWindowDraft(); return; }
    if (action==='accept-latest') {
      if (!editor || !service.conflict) return;
      captureForm(); const latest=service.conflict, changes=organizationMode()&&!editor.isNew?organizationChanges(editor.value,editor.original):null;
      if (!editor.isNew && !latest.nodes.some(item=>item.id===editor.value.id)) { showConflictReview(latest); return; }
      installSnapshot(latest,false); state={version:1,nodes:structuredClone(latest.nodes)};
      if (changes) {
        const base=structuredClone(state.nodes.find(item=>item.id===editor.value.id)); base.brainName=brainNameOf(base);
        editor.original=structuredClone(base); editor.value={...base,...changes};
      }
      editor.revision=latest.revision; editor.promptPreview=null; service.conflict=null; renderEditor(); announce('已采用最新系统版本，请确认后保存。'); return;
    }
    if (['runtime-start','runtime-stop','runtime-restart'].includes(action)) { controlRuntime(action.slice(8),id); return; }
    if (action==='rail-select') { goTo({view:'overview',instanceId:id}); return; }
    if (action==='rail-config') { requestEditor(id); return; }
    if (action==='rail-add') { if(state.nodes.filter(n=>n.kind!=='worker').length>=60) { announce(connected()?'组织数量已达上限。':'当前配置草稿已达容量上限。'); return; } openEditor(currentInstanceId,true); return; }
    if (action==='rail-start' || action==='rail-stop') { void controlInstance(action.slice(5),id); return; }
    if (action==='batch-request') { pendingBatchAction={ action: id, scopeId: null }; syncDirectoryRail(); return; }
    if (action==='branch-batch-request') {
      const batchAction = target.dataset.batchAction;
      if (!id || !['start', 'stop'].includes(batchAction)) return;
      if (railCollapsed) toggleDirectory('toggle-org-rail');
      pendingBatchAction = { action: batchAction, scopeId: id };
      syncDirectoryRail();
      return;
    }
    if (action==='batch-cancel') { pendingBatchAction=null; syncDirectoryRail(); return; }
    if (action==='batch-confirm') { if (pendingBatchAction) void runBatchControl(pendingBatchAction.action, pendingBatchAction.scopeId); return; }
    if (action==='toggle-list-branch') {
      if (listFilter !== 'all' || !id) return;
      if (listFoldedIds.has(id)) listFoldedIds.delete(id); else listFoldedIds.add(id);
      saveDirectoryPreferences();
      render();
      return;
    }
    if (action==='toggle-all-list-branches') {
      if (listFilter !== 'all') return;
      const { branches, anyFolded } = listEntries();
      // Keep the current organization and its immediate children visible when possible.
      if (anyFolded) branches.forEach(id => listFoldedIds.delete(id));
      else for (const id of branches) if (id !== currentInstanceId || branches.length === 1) listFoldedIds.add(id);
      saveDirectoryPreferences();
      render();
      return;
    }
    if (action==='list-filter') {
      if (!['all', 'running', 'stopped', 'sleeping'].includes(id) || listFilter === id) return;
      listFilter = id;
      render();
      return;
    }
    if (action==='list-select-branch') {
      if (!id) return;
      for (const { node: item } of flattenHierarchy(id, 0)) listSelectedIds.add(item.id);
      listBatchConfirm = null;
      syncListSelectionUi();
      return;
    }
    if (action==='list-select-visible') {
      for (const { node: item } of listEntries().visible) listSelectedIds.add(item.id);
      listBatchConfirm = null;
      syncListSelectionUi();
      return;
    }
    if (action==='list-clear-selection') {
      listSelectedIds.clear();
      listBatchConfirm = null;
      syncListSelectionUi();
      return;
    }
    if (action==='list-batch-start' || action==='list-batch-stop') {
      const batchAction = action === 'list-batch-start' ? 'start' : 'stop';
      const ids = selectedTargets(batchAction);
      if (!ids.length || service.error) return;
      listBatchConfirm = { action: batchAction, ids, revision: service.snapshot.revision };
      syncListSelectionUi();
      return;
    }
    if (action==='list-batch-confirm-cancel') { listBatchConfirm = null; syncListSelectionUi(); return; }
    if (action==='list-batch-confirm-go') {
      if (!listBatchConfirm || !sameBatchTargets(listBatchConfirm)) { syncListSelectionUi(); return; }
      const { action: batchAct, ids } = listBatchConfirm;
      void runBatchControl(batchAct, null, ids);
      return;
    }
    if (action==='list-batch-model-open') { openBatchDialog('model'); return; }
    if (action==='list-batch-cap-open') { openBatchDialog('capacity'); return; }
    if (action==='batch-dialog-close') { closeBatchDialog(); return; }
    if (action==='batch-dialog-submit') { void executeBatchDialog(); return; }
    if (action==='batch-cap-preset') {
      if (batchDialog && !batchDialog.busy) {
        batchDialog.capacity = Number(id);
        batchDialog.error = '';
        renderBatchDialog();
      }
      return;
    }
    if (action==='overview-mode') { if (overviewMode===id || !['topology','list'].includes(id)) return; overviewMode=id; listBatchConfirm=null; render(); return; }
    if (action==='router-model-retry') { captureForm(); unmountRouterModel(); renderEditor(); return; }
    if (action==='engine-retry') { unmountEngine(); renderEditor(); return; }
    if (action === 'topology-config' || action === 'topology-worker-config') { requestEditor(id,action === 'topology-worker-config'?'access':organizationMode()?'brain':'basic'); return; }
    if(action==='enter-instance') goTo({view:'overview',instanceId:id});
    if(action==='edit') requestEditor(id);
    if(action==='runtime-config') requestEditor(id,'runtime');
    if(action==='add-instance') { if(state.nodes.filter(n=>n.kind!=='worker').length>=60) { announce(connected()?'组织数量已达上限。':'当前配置草稿已达容量上限。'); return; } openEditor(currentInstanceId,true); }
    if(action==='editor-tab') { if(organizationMode()&&!editor.isNew) { location.hash=editorRoute(editor.value.id,id); return; } captureForm(); selectEditorTab(id); renderEditor(); }
    if(action==='mode') { captureForm(); editor.value.mode=id; editor.dirty=true; renderEditor(); }
    if ((action==='delete-org-open' || action==='delete-org-confirm') && routerModelDirty()) {
      announce('请先保存或放弃任务分派模型更改。'); return;
    }
    if(action==='delete-org-open') {
      if (!editor || editor.isNew || !connected()) return;
      const { directChildren, activeInstances } = deleteBlockers(editor.value);
      if (directChildren.length || activeInstances.length) return;
      deleteConfirmOpen = true; deleteConfirmText = ''; deleteError = '';
      const zone = main.querySelector('[data-org-delete-zone]');
      if (zone) { const next = deleteOrganizationInnerHtml(editor.value); zone._rendered = next; zone.innerHTML = next; }
      byId('org-delete-confirm-input')?.focus();
      return;
    }
    if(action==='delete-org-cancel') {
      deleteConfirmOpen = false; deleteConfirmText = ''; deleteError = ''; formBlockers = [];
      const zone = main.querySelector('[data-org-delete-zone]');
      if (zone && editor) { const next = deleteOrganizationInnerHtml(editor.value); zone._rendered = next; zone.innerHTML = next; }
      return;
    }
    if(action==='delete-org-confirm') { void deleteOrganization(id); return; }
    if(action==='cancel-edit') { deleteConfirmOpen = false; deleteConfirmText = ''; deleteError = ''; formBlockers = []; goTo({view:editorReturn}); }
    if(action==='discard') {
      engineMount?.controller?.discard(); unmountEngine(); routerModelMount?.controller?.discard(); unmountRouterModel();
      const destination=pendingDestination || {view:editorReturn}; editor=null; pendingDestination=null; service.conflict=null; formBlockers = [];
      if(destination.view==='editor') openEditor(destination.id,destination.isNew,destination.tab); else goTo(destination);
    }
    if(action==='keep-editing') { pendingDestination=null; byId('leave-request')?.remove(); }
  });
  function showLeaveRequest(destination) {
    pendingDestination=typeof destination==='string'?{view:destination}:destination;
    byId('leave-request')?.remove();
    const strip=document.createElement('div'); strip.id='leave-request'; strip.className='review-strip'; strip.setAttribute('role','alert');
    strip.innerHTML=`<span>还有未保存的更改</span><div>${button('继续编辑','keep-editing','','secondary')}${button('放弃更改','discard','','danger')}</div>`; main.prepend(strip); strip.querySelector('button')?.focus();
  }
  page.addEventListener('input', event=> {
    if(event.target.id==='org-move-tree-search' && moveDialog) { moveDialog.search = event.target.value; updateMoveTreeOptions(); return; }
    if(event.target.id==='org-batch-capacity-input' && batchDialog && !batchDialog.busy) {
      batchDialog.capacity = event.target.value === '' ? NaN : Number(event.target.value);
      batchDialog.error = '';
      for (const preset of batchModalHost.querySelectorAll('[data-action="batch-cap-preset"]')) {
        preset.classList.toggle('is-active', Number(preset.dataset.id) === batchDialog.capacity);
      }
      const submitBtn = batchModalHost.querySelector('[data-action="batch-dialog-submit"]');
      if (submitBtn) submitBtn.disabled = !!service.error || settingsPending() || !(Number.isInteger(batchDialog.capacity) && batchDialog.capacity >= 1 && batchDialog.capacity <= 16);
      return;
    }
    if(event.target.id==='org-rail-search') { railSearch=event.target.value; syncDirectoryRail(); return; }
    if(event.target.id==='org-delete-confirm-input') {
      deleteConfirmText=event.target.value; deleteError='';
      const confirmBtn=main.querySelector('[data-action="delete-org-confirm"]');
      const expectedName=(editor?.original?.name ?? editor?.value?.name ?? '').trim();
      if(confirmBtn) confirmBtn.disabled=deleteConfirmText.trim()!==expectedName || service.busy;
      const errEl=byId('org-delete-error'); if(errEl) { errEl.textContent=''; errEl.hidden=true; }
      return;
    }
    if(event.target.closest('[data-org-delete-zone], [data-router-model-host]')) return;
    if(event.target.id==='node-search') { search=event.target.value; renderRows(); }
    if(editor && event.target.closest('#unit-form')) {
      editor.dirty=true; setDraftIndicator('有未保存的更改');
    }
  });
  page.addEventListener('search', event => {
    if (event.target.id === 'org-rail-search' && !event.target.value) { railSearch = ''; syncDirectoryRail(); }
  });
  page.addEventListener('change', event=> {
    if (event.target.closest?.('#org-list-view') && (service.busy || batchDialog)) { syncListSelectionUi(); return; }
    if (event.target.id === 'org-list-select-all') {
      const { visible } = listEntries();
      if (event.target.checked) visible.forEach(e => listSelectedIds.add(e.node.id));
      else visible.forEach(e => listSelectedIds.delete(e.node.id));
      listBatchConfirm = null;
      syncListSelectionUi();
      return;
    }
    if (event.target.matches?.('.org-list-cb[data-id]')) {
      const cid = event.target.dataset.id;
      if (event.target.checked) listSelectedIds.add(cid); else listSelectedIds.delete(cid);
      listBatchConfirm = null;
      syncListSelectionUi();
      return;
    }
    if (batchDialog && !batchDialog.busy && event.target.closest?.('#org-batch-modal-host')) {
      if (event.target.dataset.batchRole) {
        batchDialog.roles[event.target.dataset.batchRole] = event.target.checked;
        batchDialog.error = '';
        renderBatchDialog();
        return;
      }
      if (event.target.id === 'org-batch-skip-running') {
        batchDialog.skipRunningBrain = event.target.checked;
        return;
      }
    }
    if (!editor || !event.target.closest('#unit-form') || event.target.closest('[data-org-delete-zone], [data-router-model-host]')) return;
    editor.dirty=true; setDraftIndicator('有未保存的更改');
    if (connected() && /^(brain|router|worker)(ModelProvider|ModelId|ReasoningEffort)$/.test(event.target.name)) syncModelChoices();
  });
  page.addEventListener('submit', event=> { if(event.target.id==='unit-form') saveEditor(event); });
  window.addEventListener('beforeunload', event=> { if(editor?.dirty || engineDirty() || engineBusy() || routerModelDirty() || routerModelBusy()) { event.preventDefault(); event.returnValue=''; } });
  const visibilityChanged=() => { clearTimeout(service.pollTimer); if (!discarded && visible()) { if (connected() && !service.busy) refreshService(); else if (service.phase==='idle') render(); } };
  document.addEventListener('visibilitychange',visibilityChanged);
  document.addEventListener('jarvis:catalog-updated',()=>{
    syncModelChoices();
    if (batchDialog) batchModelPicker?.update(apiClient()?.state?.models, batchDialog.model);
    updateRuntimeStatus();
  });
  document.addEventListener('jarvis:github-setup-updated',()=>{ if (visible()) updateRuntimeStatus(); });
  document.addEventListener('jarvis:model-updated',()=>{ updateRuntimeStatus(); if(!discarded && connected() && !editor && !service.busy) void refreshService(); });
  window.addEventListener('hashchange',visibilityChanged);
  const visibilityObserver=new MutationObserver(visibilityChanged);
  visibilityObserver.observe(page,{attributes:true,attributeFilter:['hidden']});
  const settingsPage=document.getElementById('settings-page');
  if (settingsPage) visibilityObserver.observe(settingsPage,{attributes:true,attributeFilter:['hidden']});
  if (containingFrame) visibilityObserver.observe(containingFrame,{attributes:true,attributeFilter:['hidden']});
  moveModalHost.addEventListener('keydown', event => {
    if (event.key === 'Escape' && moveDialog && !moveDialog.busy) closeMoveDialog();
  });
  batchModalHost.addEventListener('click', event => {
    if (event.target === batchModalHost.firstElementChild) closeBatchDialog();
  });
  window.jarvisCompositionHelpers = {
    page,
    escape,
    icon,
    button,
    normalizeOrgName,
    apiClient,
    connected,
    settingsPending,
    organizationMode,
    organizationBase,
    rootId,
    getNodes: () => structuredClone(state.nodes),
    getSnapshot: () => service.snapshot,
    node,
    nameOf,
    ancestry,
    organizationPath,
    flattenHierarchy,
    runtimeOf,
    canBatchStart,
    startOutcome,
    runtimeLabel,
    runtimeStateAttr,
    renderOrgTreeSelector,
    treeSelectorRowsHtml,
    renderBlockersPanel,
    installSnapshot,
    refreshService,
    render,
    announce,
    requestEditor,
    goTo,
    isEditorDirty: () => !!(editor?.dirty || engineDirty() || routerModelDirty()),
    isBusy: () => !!(service.busy || engineBusy() || routerModelBusy() || moveDialog?.busy || batchDialog?.busy),
    acquireServiceBusy,
    setServiceBusy,
    selectInstanceAndRefresh: (snapshot, targetId) => {
      if (snapshot) installSnapshot(snapshot, true);
      if (targetId && node(targetId)) currentInstanceId = targetId;
      currentView = 'overview';
      render();
    },
  };
  // The existing settings router owns the page URL and leaving-page guard.
  window.compositionUI = {
    isRoute: hash => { const path=hash.split('?')[0]; return path === '#settings/system' || path===organizationBase || /^#settings\/organization\/[^/]+\/(organization|jarvis|router|worker|engine|connections|runtime)(?:\/.*)?$/.test(path); },
    async loadContext() { if (!connected()) await refreshService(); return this.context(); },
    context() { return {id:rootId(),name:node(rootId())?.name||'集团中枢',brainName:apiClient()?.state?.basic?.value?.assistantName||'贾维斯'}; },
    canNavigate(hash) {
      if (!editor) return true;
      const prefix=organizationBase+'/'+encodeURIComponent(editor.value.id)+'/';
      const path=hash.split('?')[0];
      if (!path.startsWith(prefix)) return false;
      const next=path.slice(prefix.length);
      if (routerModelDirty()) return next==='organization';
      return !engineDirty() || /^(?:engine(?:\/|$)|router$|worker$|connections$)/.test(next);
    },
    isBusy: () => service.busy || engineBusy() || routerModelBusy(),
    render(hash) {
      if (batchDialog?.busy && hash !== lastRequestedRoute) return;
      const reopening = discarded;
      discarded = false;
      if (reopening && connected() && !service.busy) void refreshService();
      captureForm();
      if (organizationMode() && hash===organizationBase && hash!==lastRequestedRoute) { editor=null; requestedEditorRoute=null; currentInstanceId=rootId(); currentView='overview'; }
      lastRequestedRoute=hash;
      const [path,search='']=(hash||'').split('?'), query=new URLSearchParams(search);
      engineQuery={}; for (const key of ['source','version']) if (query.has(key)) engineQuery[key]=query.get(key);
      const match=organizationMode() && /^#settings\/organization\/([^/]+)\/(organization|jarvis|router|worker|engine|connections|runtime)(?:\/(source|eval|execution|prompts|deployment|sources|routing|worker|workspace))?$/.exec(path);
      if (match) { let id;try{id=decodeURIComponent(match[1]);}catch{id='';} requestedEditorRoute={id,tab:({organization:'basic',jarvis:'brain',router:'router',worker:'access',engine:'engine',connections:'connections',runtime:'runtime'})[match[2]],section:match[3]||'source'}; }
      render();
    },
    isDirty: () => !!editor?.dirty || engineDirty() || routerModelDirty(),
    discard() {
      discarded = true;
      engineMount?.controller?.discard(); unmountEngine();
      routerModelMount?.controller?.discard(); unmountRouterModel();
      service.epoch++;
      service.request = null;
      if (service.phase === 'loading') service.phase = 'idle';
      clearTimeout(service.pollTimer); clearTimeout(runtimeControlPoll?.timer); clearTimeout(toastTimer);
      runtimeControlPoll = null; pendingControl = null;
      const toast = byId('composition-toast');
      if (toast) toast.hidden = true;
      requestedEditorRoute = null; lastRequestedRoute = null;
      detachTopologyCanvas(); lastTopologyTasksAt = 0; lastTopologyTasksRevision = null;
      editor = null; pendingDestination = null; service.conflict = null;
      deleteConfirmOpen = false; deleteConfirmText = ''; deleteError = ''; formBlockers = [];
      moveDialog = null; moveModalHost.hidden = true; moveModalHost.replaceChildren();
      destroyBatchModelPicker(); batchDialog = null; batchModalHost.hidden = true; batchModalHost.replaceChildren();
      listBatchConfirm = null; listSelectedIds.clear(); listFilter = 'all';
      pendingBatchAction = null; batchProgress = null;
      document.dispatchEvent(new Event('jarvis:composition-discard'));
      currentInstanceId = rootId(); currentView = 'overview'; overviewMode = 'topology';
      search = ''; railSearch = ''; railFilter = 'all';
      expandedInstances.clear(); expandedPools.clear(); taskPages.clear(); topologyZoom = 1;
      rail.hidden = true; rail._batchRendered = '';
      const rl = byId('org-rail-list'); if (rl) rl._rendered = '';
      page.classList.remove('has-directory-rail', 'rail-collapsed'); main.replaceChildren();
    },
  };
})();
