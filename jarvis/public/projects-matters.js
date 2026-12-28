(() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MILESTONES = ['方案设计', '交互 Demo', '提交待审 PR', '合并 main', '更新生产'];
  const PAUSABLE_STATUSES = ['attention', 'active', 'blocked', 'plan'];
  const ENDED_STATUSES = ['done', 'cancelled'];
  const LIVE_TASK_STATUSES = new Set(['queued', 'routing', 'running', 'waiting']);
  const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'stopped', 'rejected']);
  const LIVE_BATCH_SIZE = 20;
  const LIVE_POLL_MS = 4000;
  const VALID_ARTIFACT_URL = /^\/jarvis\/api\/system\/[a-z][a-z0-9-]{0,47}\/artifacts\/[^?#]+\/[^?#]+$/;

  const byId = id => document.getElementById(id);
  const el = (tag, className, textValue) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (textValue !== undefined && textValue !== null) node.textContent = String(textValue);
    return node;
  };
  const svgEl = (tag, attrs) => {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    }
    return node;
  };
  function svgIcon(name, size = 14) {
    const svg = svgEl('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.9',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    });
    if (name === 'attention' || name === 'blocked') {
      svg.append(svgEl('circle', { cx: 12, cy: 12, r: 9 }), svgEl('circle', { cx: 12, cy: 12, r: 3.5, fill: 'currentColor', stroke: 'none' }));
    } else if (name === 'active') {
      svg.append(svgEl('circle', { cx: 12, cy: 12, r: 9, opacity: '0.28' }), svgEl('path', { d: 'M12 3a9 9 0 0 1 9 9' }), svgEl('circle', { cx: 12, cy: 12, r: 2.5, fill: 'currentColor', stroke: 'none' }));
    } else if (name === 'paused') {
      svg.append(svgEl('circle', { cx: 12, cy: 12, r: 9 }), svgEl('line', { x1: 10, y1: 9, x2: 10, y2: 15 }), svgEl('line', { x1: 14, y1: 9, x2: 14, y2: 15 }));
    } else if (name === 'done') {
      svg.append(svgEl('circle', { cx: 12, cy: 12, r: 9 }), svgEl('path', { d: 'M8.5 12.2l2.4 2.4 4.8-5' }));
    } else if (name === 'cancelled') {
      svg.append(svgEl('circle', { cx: 12, cy: 12, r: 9 }), svgEl('line', { x1: 9, y1: 9, x2: 15, y2: 15 }));
    } else if (name === 'trash') {
      svg.append(svgEl('path', { d: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7' }));
    } else if (name === 'pin') {
      svg.append(svgEl('path', { d: 'M12 17v5' }), svgEl('path', { d: 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z' }));
    } else if (name === 'chat') {
      svg.append(svgEl('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }));
    } else if (name === 'edit') {
      svg.append(svgEl('path', { d: 'M12 20h9' }), svgEl('path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' }));
    } else if (name === 'more') {
      svg.append(svgEl('circle', { cx: 5, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }), svgEl('circle', { cx: 12, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }), svgEl('circle', { cx: 19, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }));
    } else if (name === 'plus') {
      svg.append(svgEl('line', { x1: 12, y1: 5, x2: 12, y2: 19 }), svgEl('line', { x1: 5, y1: 12, x2: 19, y2: 12 }));
    } else if (name === 'refresh') {
      svg.append(svgEl('path', { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }), svgEl('path', { d: 'M3 3v5h5' }), svgEl('path', { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' }), svgEl('path', { d: 'M16 16h5v5' }));
    } else if (name === 'chevron') {
      svg.append(svgEl('polyline', { points: '9 18 15 12 9 6' }));
    } else if (name === 'arrowUp') {
      svg.append(svgEl('line', { x1: 12, y1: 19, x2: 12, y2: 5 }), svgEl('polyline', { points: '5 12 12 5 19 12' }));
    } else {
      svg.append(svgEl('circle', { cx: 12, cy: 12, r: 8 }));
    }
    return svg;
  }

  function formatClock(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    if (sameDay) return `${hh}:${mm}`;
    return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
  }

  const state = {
    revision: null,
    projects: [],
    matters: [],
    trash: [],
    organizations: [],
    organizationsAvailable: false,
    loaded: false,
    loading: false,
    error: '',
    layer1: 'projects',
    onlyAttention: false,
    activeProjectTab: 'all',
    showCreateProject: false,
    showProjectSettings: false,
    activeMatterId: null,
    selectedOptionId: null,
    selectedOptionSignature: null,
    stageEditing: false,
    stageInlineMode: null, // 'pause' | 'cancel' | 'closeEarly' | 'delete' | 'assign' | null
    pausedExpanded: false,
    endedExpanded: false,
    openMenuScope: null, // { zone: 'row' | 'stage', matterId } | null
    saving: false,
    auditOpen: false,
    editDraft: null, // { matterId, title, scope, acceptanceCriteria }
    newProjDraft: null, // { name, defaultOrgId, guardrails }
    editProjDraft: null, // { projectId, name, defaultOrgId, guardrails }
    auditCache: new Map(), // matterId -> { loading, error, data }
  };

  let toastTimer = null;
  let refreshTimer = null;
  let loadPromise = null, loadScope = '', loadEpoch = 0;
  let bindingEpoch = 0;
  let refreshSeq = 0, requestOrder = 0, appliedOrder = 0;
  let auditEpoch = 0;
  let openMatterSeq = 0, renderedMatter = null;
  let pendingNavOpenMatterId = null;
  let deferredRefresh = false, refreshAfterLoad = false, deferredRender = false, refreshOnVisible = false;

  const sidebar = byId('context-sidebar');
  const toggleBtn = byId('context-toggle');
  const conversationEl = document.querySelector('section.conversation');
  if (!sidebar || !conversationEl) return;
  let workspace = null;
  function syncWorkspace() {
    const enabled = jarvis.state?.workspaceHub === true && Boolean(window.jarvisWorkspaceHub);
    if (enabled === Boolean(workspace)) return;
    workspace?.dispose();
    for (const draft of [state.newProjDraft, state.editProjDraft]) {
      if (!draft?.editor) continue;
      draft.editor.card.remove();
      delete draft.editor;
    }
    workspace = enabled ? window.jarvisWorkspaceHub.create({
      client: jarvis, el, getMatter, getProject,
      getOrganizations: () => state.organizations,
      isSaving: () => state.saving,
      scope: () => bindingEpoch + liveBindingKey(jarvis.state?.binding),
    }) : null;
    if (live.scopeChanged()) live.reset();
    if (state.loaded) renderAll();
    window.projectHubUI?.syncWorkspace?.();
  }
  document.addEventListener('jarvis:workspace-hub-changed', syncWorkspace);

  function available(node) {
    if (!node?.isConnected || node.matches(':disabled, input[type="hidden"]') ||
        node.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    const closed = node.closest('details:not([open])');
    return !closed || node === closed.querySelector('summary');
  }

  function focusControl(node) {
    if (!available(node)) return false;
    node.focus({ preventScroll: true });
    return document.activeElement === node;
  }

  function matterRow(id) {
    return [...sidebar.querySelectorAll('.pm-matter-row')].find(row => row.dataset.matterId === id);
  }

  function focusMatterList() {
    return focusControl(sidebar.querySelector('.pm-side-scroll')) || focusControl(toggleBtn);
  }

  // Keep the exact control even when a new snapshot changes the row's group or order.
  function sidebarTarget(node) {
    const row = node.closest('.pm-matter-row');
    if (row) {
      const id = row.dataset.matterId;
      if (node.matches('.pm-row-accept')) {
        return () => matterRow(id)?.querySelector('.pm-row-accept') || matterRow(id)?.querySelector('.pm-row-main');
      }
      const selector = node.closest('.pm-row-right') ? '.pm-row-more-btn' : '.pm-row-main';
      return () => matterRow(id)?.querySelector(selector);
    }
    if (node.hasAttribute('data-project-tab')) {
      const key = node.dataset.projectTab;
      return () => [...sidebar.querySelectorAll('[data-project-tab]')].find(tab => tab.dataset.projectTab === key);
    }
    if (node.matches('.pm-collapsed-summary')) {
      const section = node.parentElement.dataset.section;
      return () => sidebar.querySelector(`[data-section="${section}"] > .pm-collapsed-summary`);
    }
    const id = node.id;
    return () => id ? byId(id) : null;
  }

  function captureSidebarFocus() {
    const menuFocus = captureMenuFocus(sidebar, 'row');
    if (menuFocus) return () => {
      if (state.openMenuScope?.zone === 'row') menuFocus();
      else focusMatterList();
    };
    const active = document.activeElement;
    if (!sidebar.contains(active)) return;
    const resolve = sidebarTarget(active);
    return () => {
      const target = resolve();
      const group = target?.closest('details:not([open])');
      if (group && target.matches('.pm-row-main, .pm-row-more-btn')) group.open = true;
      if (focusControl(target)) return;
      if (active.closest('.pm-project-tabs-bar') && focusControl(sidebar.querySelector('.pm-proj-tab.active'))) return;
      focusMatterList();
    };
  }

  const live = setupLiveProgress();

  const toastNode = el('div', 'pm-toast');
  toastNode.id = 'pm-toast';
  toastNode.setAttribute('role', 'status');
  toastNode.hidden = true;
  conversationEl.append(toastNode);

  const sheetOverlay = el('div', 'pm-sheet-overlay');
  sheetOverlay.id = 'pm-sheet-overlay';
  sheetOverlay.hidden = true;
  sheetOverlay.addEventListener('click', event => {
    if (event.target === sheetOverlay) closeSheet();
  });
  conversationEl.append(sheetOverlay);

  // Chat opens a matter from the whole bar. Pointer activation need not focus
  // a button, and more than one message may link to the same matter.
  conversationEl.addEventListener('click', event => {
    const bar = event.target.closest?.('.matter-anchor-bar');
    if (!bar || event.target.closest('.matter-anchor-ref')) return;
    focusControl(event.target.closest('button') || bar.querySelector('.anchor-cta'));
  }, { capture: true });

  let sheetOrigin = null;

  function syncSidebarSelection() {
    if (sidebar.querySelector('.pm-menu')) return renderSidebar();
    for (const row of sidebar.querySelectorAll('.pm-matter-row')) {
      row.classList.toggle('selected', row.dataset.matterId === state.activeMatterId);
    }
  }

  function rememberSheetOrigin(trigger, matterId) {
    const resolve = sidebar.contains(trigger) ? sidebarTarget(trigger) : null;
    return () => {
      if (trigger !== document.body && getMatter(matterId) && (focusControl(trigger) || focusControl(resolve?.()))) return;
      focusMatterList();
    };
  }

  let toggleBadge = toggleBtn?.querySelector('.pm-toggle-badge');
  if (toggleBtn && !toggleBadge) {
    toggleBadge = el('span', 'pm-toggle-badge');
    toggleBadge.hidden = true;
    toggleBtn.append(toggleBadge);
  }

  function showToast(message, { warning = false } = {}) {
    if (!message) return;
    if (window.projectHubUI?.isActive?.() && window.projectHubUI.isRoute?.(location.hash) && window.projectHubUI.showToast) {
      window.projectHubUI.showToast(message);
      return;
    }
    toastNode.textContent = message;
    toastNode.classList.toggle('warning', warning);
    toastNode.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastNode.hidden = true; }, warning ? 4500 : 2600);
  }

  function getProject(projectId) {
    return state.projects.find(p => p.id === projectId) || null;
  }

  function getMatter(matterId) {
    return state.matters.find(m => m.id === matterId) || null;
  }

  function sortedMatters(list) {
    return [...list].sort((a, b) => {
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
  }

  function isRadarProject(p) {
    return Boolean(p && p.mode !== 'external');
  }

  function isRadarMatter(m) {
    if (!m || ['plan', 'idea'].includes(m.status)) return false;
    if (m.kind === 'inquiry') return true;
    if (Array.isArray(m.workRefs) && m.workRefs.length > 0) return true;
    if (!m.projectId) return true;
    const proj = getProject(m.projectId);
    return !proj || proj.mode !== 'external';
  }

  function mattersForTab(tabKey) {
    const radar = state.matters.filter(isRadarMatter);
    if (tabKey === 'all') return radar;
    if (tabKey === 'unassigned') return radar.filter(m => !m.projectId);
    return radar.filter(m => m.projectId === tabKey);
  }

  function countAttention(list) {
    return list.filter(m => m.status === 'attention').length;
  }

  // One classification for chat, the sidebar and the project hub. A dispatch
  // reference alone is not evidence of delivery.
  const manualCue = '系统暂未生成自动实测记录，请亲自核对实际效果后再确认验收。';
  // Keep in sync with isManualAcceptance on the server.
  const futureReview = /(?:等待|(?<!等)待|等(?!待))(?!(?:你|您|用户)?验收(?:[，,。；;！!\s]|$))[^。\n]{0,16}(?:完成|交付|上线|部署|修复|测试|开发|验收)|(?:计划|下周|明天|后天|稍后|后续)[^。\n]{0,16}(?:提交|交付|进行|完成|上线|部署|验收)|(?:完成|修复|部署|上线|测试)时[^。\n]{0,10}(?:提交|交付|再|才)?验收/u;
  const adverseReview = /不要|请勿|暂不|暂停|未通过|不通过|不能|不可|无法|暂缓|尚未|未提交|未交付|(?:不|勿)验收|缺少|缺失|补齐|标准|条件|流程|要求|规则|修复后|是否|能否|可否|[？?吗呢]|先修复|失败|受阻|退回|返工|待(?:测试|修复)|明天|任务完成时|未达标|已接单|先[^再\n]*再[^\n]*验收|未(?:实测|验证|完成|测|能|修复|解决|就绪|实现|部署|上线)|(?:^|[，。；！,;!\s]|请|先|暂时|千万)别|无需|不必|暂时不|没有|还没|尚需|尚待|不得|不(?:应|建议|成功|确认|提交|可以)|禁止|未处理|(?:交付|完成)后(?:再|才|请|就|[，,])|计划在|预计|如果|假如|将(?:在|要)/u;
  const reviewRequest = /(?:(?:等待|待|供)(?:你|您|用户)?验收|可以验收|请(?:你|您|用户)?(?:亲自)?验收|请(?:你|您)?核对[^。\n]*验收|请[^。\n]*确认验收|提交验收|交付验收)(?!报告|通知|说明|截图|记录|时间|结果|列表|名单|原因|材料|方案)/u;
  function attentionKind(m) {
    if (m?.status !== 'attention') return null;
    const hasOptions = Array.isArray(m.options) && m.options.length > 0;
    if (m.activeQuestionId) return hasOptions && m.actionType !== 'clarify' ? 'decide' : 'clarify';
    // The server excludes scoped test limitations only for classification.
    // Render shortSub and needAction verbatim in the list and details.
    const text = m.reviewText ?? `${m.shortSub || ''}\n${m.needAction || ''}`;
    const blocked = futureReview.test(text) || adverseReview.test(text) || m.pendingVerificationWorkRefs?.includes(m.activeWorkRef);
    if (m.actionType === 'accept') return !m.verification && blocked ? 'clarify' : 'accept';
    if (m.actionType === 'clarify') return 'clarify';
    if (m.actionType === 'decide' || hasOptions) return 'decide';
    if (blocked || m.kind === 'inquiry' || !m.activeWorkRef || !Array.isArray(m.workRefs) || !m.workRefs.includes(m.activeWorkRef)) return 'confirm';
    return m.manualAcceptanceWorkRef === m.activeWorkRef || reviewRequest.test(text) ? 'manual_accept' : 'confirm';
  }

  function attentionPresentation(m) {
    const kind = attentionKind(m);
    if (!kind) return null;
    if (kind === 'accept' || kind === 'manual_accept') {
      return { acceptance: true, pill: '待验收', rowCta: '验收 ›', title: `团队报告「${m.targetMilestone || '当前阶段'}」· 待你验收`,
        manualCue: kind === 'manual_accept' || !m.verification ? manualCue : undefined };
    }
    if (kind === 'clarify') return { pill: '待澄清', rowCta: '澄清 ›', title: '需要你澄清或回复' };
    if (kind === 'decide') return { pill: '待你决定', rowCta: '去决定 ›', title: '需要你决定' };
    return { pill: '待确认', rowCta: '去确认 ›', title: '待你确认' };
  }

  function findNextAttentionMatter(excludeId) {
    const scopeList = sortedMatters(mattersForTab(state.activeProjectTab)).filter(m => m.status === 'attention' && m.id !== excludeId);
    if (scopeList.length) return scopeList[0];
    const globalList = sortedMatters(state.matters.filter(isRadarMatter)).filter(m => m.status === 'attention' && m.id !== excludeId);
    return globalList[0] || null;
  }

  function isServerSnapshot(data) {
    return Number.isSafeInteger(data?.revision) && Array.isArray(data.projects) && Array.isArray(data.matters);
  }

  function applyServerSnapshot(data, order) {
    if (!isServerSnapshot(data)) return false;
    // Work projections can change independently of the document revision.
    if (data.revision < state.revision || (data.revision === state.revision && order < appliedOrder)) return false;
    appliedOrder = order;
    state.revision = data.revision;
    state.projects = data.projects;
    state.matters = data.matters;
    state.trash = Array.isArray(data.trash) ? data.trash : [];
    state.organizations = Array.isArray(data.organizations) ? data.organizations : [];
    state.organizationsAvailable = Boolean(data.organizationsAvailable);
    state.loaded = true;
    state.error = '';

    if (state.activeProjectTab !== 'all' && state.activeProjectTab !== 'unassigned') {
      const activeP = getProject(state.activeProjectTab);
      if (!activeP || !isRadarProject(activeP)) {
        state.activeProjectTab = 'all';
        jarvis.contextTags?.setProjectContext?.(null);
      }
    }
    if (state.activeProjectTab === 'unassigned' && !mattersForTab('unassigned').length) {
      state.activeProjectTab = 'all';
    }
    if (state.activeMatterId && !getMatter(state.activeMatterId)) {
      closeSheet({ silent: true });
    }
    return true;
  }

  function emitUpdated() {
    // A concurrent GET can finish during a save. The mutation always notifies
    // listeners again after releasing the controls.
    if (state.saving) return;
    renderTopbarBadge();
    document.dispatchEvent(new Event('jarvis:matters-updated'));
    // Chat may have replaced the contents of the existing anchors.
    live.sync();
  }

  async function refresh({ force = false } = {}) {
    syncWorkspace();
    if (live.scopeChanged()) live.reset();
    if (!jarvis.state?.projectsMatters) return { ok: false };
    const reqConversationId = jarvis.state.binding?.conversationId;
    const reqScope = liveBindingKey(jarvis.state.binding);
    const reqEpoch = bindingEpoch;
    if (loadPromise && !force && reqEpoch === loadEpoch && reqScope === loadScope) return loadPromise;
    // Starting a new request covers earlier invalidations, including an explicit
    // refresh while the previous read is in flight. Later changes need one more read.
    clearTimeout(refreshTimer);
    deferredRefresh = refreshAfterLoad = false;
    const seq = ++refreshSeq, order = ++requestOrder;
    const showLoading = !state.loaded || Boolean(state.error);
    state.loading = true;
    state.error = '';
    if (showLoading && !isInlineFormFocused()) renderSidebar();
    document.dispatchEvent(new Event('jarvis:matters-sync'));
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 30000);
    const promise = (async () => {
      try {
        const data = await jarvis.api('/api/projects-matters', 'GET', undefined, controller.signal);
        if (typeof document === 'undefined' || !document.defaultView || !sidebar?.isConnected) return { ok: false, stale: true };
        if (reqEpoch !== bindingEpoch || reqScope !== liveBindingKey(jarvis.state?.binding)) return { ok: false, stale: true };
        if (!applyServerSnapshot(data, order)) {
          if (!state.loaded) throw new Error('项目与事项数据不完整');
          return { ok: false, stale: true };
        }
        live.acceptSnapshot(reqConversationId, reqScope);
        if (isInlineFormFocused()) deferredRender = true;
        else renderAll();
        emitUpdated();
        return { ok: true, data };
      } catch (error) {
        if (typeof document === 'undefined' || !document.defaultView || !sidebar?.isConnected) return { ok: false, stale: true };
        if (seq !== refreshSeq || order < appliedOrder || reqEpoch !== bindingEpoch ||
            reqScope !== liveBindingKey(jarvis.state?.binding)) return { ok: false, stale: true };
        state.error = controller.signal.aborted ? '读取项目与事项超时' : error.message || '读取项目与事项失败';
        return { ok: false, error: state.error };
      } finally {
        clearTimeout(deadline);
        if (seq === refreshSeq) state.loading = false;
        if (loadPromise === promise) {
          loadPromise = null;
          if (typeof document !== 'undefined' && document.defaultView && sidebar?.isConnected) {
            if (state.error) {
              if (isInlineFormFocused()) deferredRender = true;
              else renderSidebar();
              document.dispatchEvent(new Event('jarvis:matters-sync'));
            }
            if (refreshAfterLoad) refreshAutomatically();
          }
        }
      }
    })();
    loadScope = reqScope;
    loadEpoch = reqEpoch;
    loadPromise = promise;
    return promise;
  }

  // A decision can depend on fields absent from its PUT (options, grant,
  // work reference, acceptance evidence). Compare the whole rendered record.
  // Other records may have advanced the document revision independently.
  function checkCurrentCard(original, project = false) {
    const current = project ? getProject(original.id) : getMatter(original.id);
    if (current && (current === original || JSON.stringify(current) === JSON.stringify(original))) return true;
    showToast('内容已在别处更新，操作未执行，草稿已保留。请核对最新内容后再操作');
    return false;
  }

  async function sendMutation(endpoint, payload, original) {
    if (state.saving) return { ok: false };
    if (!Number.isSafeInteger(state.revision)) {
      await refresh({ force: true });
      if (!Number.isSafeInteger(state.revision)) {
        showToast('还没读到最新内容，无法保存。请刷新后重试', { warning: true });
        return { ok: false };
      }
      if (state.saving) return { ok: false };
    }
    if (original && (original.id !== payload.id || !checkCurrentCard(original, endpoint.endsWith('/projects')))) {
      return { ok: false, conflict: true };
    }
    state.saving = true;
    const order = ++requestOrder;
    const reqScope = liveBindingKey(jarvis.state?.binding);
    const reqEpoch = bindingEpoch;
    renderAll();
    let conflict = false;
    try {
      const next = await jarvis.api(endpoint, 'PUT', { revision: state.revision, ...payload });
      const scopeChanged = reqEpoch !== bindingEpoch || reqScope !== liveBindingKey(jarvis.state?.binding);
      if (scopeChanged || !applyServerSnapshot(next, order)) {
        // A newer GET may already show this write. Keep ok=false for callers
        // that must not chain a decision or dispatch from a superseded snapshot.
        showToast('事项已有更新，请核对最新状态后再继续');
        return { ok: false, committed: isServerSnapshot(next), stale: true, scopeChanged, data: next };
      }
      return { ok: true, committed: true, data: next };
    } catch (error) {
      if (typeof document === 'undefined' || !document.defaultView || !sidebar?.isConnected) return { ok: false, error };
      conflict = error.status === 409 && (error.code === 'CAS_CONFLICT' || String(error.message || '').includes('其他窗口更新'));
      if (conflict) return { ok: false, conflict: true, error };
      showToast(error.message || '保存失败，请重试');
      return { ok: false, error };
    } finally {
      state.saving = false;
      const refreshed = conflict && await refresh({ force: true });
      if (conflict && sidebar?.isConnected) {
        showToast(refreshed.ok ? '状态已在别处更新，已同步最新版本，请核对后再试'
          : '状态已在别处更新，未能读取最新内容。请刷新后再试', { warning: true });
      }
      if (!refreshed?.ok && typeof document !== 'undefined' && document.defaultView && sidebar?.isConnected) {
        renderAll();
        // A view rebuilt during the request reads isSaving() and disables
        // actions. Restore them even when the server rejected the change.
        emitUpdated();
      }
    }
  }

  async function loadAuditForMatter(matterId, { force = false } = {}) {
    if (!matterId) return;
    const cached = state.auditCache.get(matterId);
    if (cached && !force && (cached.loading || cached.data || cached.error)) return;
    const epoch = auditEpoch;
    state.auditCache.set(matterId, { loading: true, error: '', data: null });
    renderSheet();
    try {
      const data = await jarvis.api(`/api/projects-matters/matters/${encodeURIComponent(matterId)}/audit`);
      if (epoch !== auditEpoch) return;
      state.auditCache.set(matterId, { loading: false, error: '', data });
    } catch (error) {
      if (epoch !== auditEpoch) return;
      state.auditCache.set(matterId, { loading: false, error: error.message || '读取关联任务与文件失败', data: null });
    }
    if (epoch === auditEpoch && state.activeMatterId === matterId) renderSheet();
  }

  function closeSheet({ silent = false } = {}) {
    openMatterSeq++;
    if (!state.activeMatterId) return;
    const restore = (!silent || sheetOverlay.contains(document.activeElement)) ? sheetOrigin : null;
    sheetOrigin = null;
    state.activeMatterId = null;
    workspace?.delivery('sheet', null);
    rememberOption(null);
    renderedMatter = null;
    state.stageEditing = false;
    state.editDraft = null;
    state.stageInlineMode = null;
    state.openMenuScope = null;
    state.auditOpen = false;
    conversationEl.classList.remove('pm-in-matter');
    sheetOverlay.hidden = true;
    sheetOverlay.replaceChildren();
    if (!silent) syncSidebarSelection();
    restore?.();
  }

  function openMatter(matterId, initialInlineMode = null, trigger = document.activeElement) {
    const seq = ++openMatterSeq;
    const m = getMatter(matterId);
    if (!m) {
      refresh({ force: true }).then(() => {
        if (seq !== openMatterSeq) return;
        if (window.projectHubUI?.isActive?.() || !conversationEl?.isConnected || conversationEl.hidden) return;
        if (getMatter(matterId)) openMatter(matterId, initialInlineMode, trigger);
      });
      return;
    }
    if (!sheetOrigin || (trigger !== document.body && !sheetOverlay.contains(trigger))) {
      sheetOrigin = rememberSheetOrigin(trigger, m.id);
    }
    state.activeMatterId = m.id;
    state.stageEditing = false;
    state.editDraft = null;
    state.stageInlineMode = initialInlineMode;
    state.openMenuScope = null;
    state.auditOpen = false;
    conversationEl.classList.add('pm-in-matter');
    syncSidebarSelection();
    renderSheet();
    focusControl(byId('pm-inline-close-btn') || byId('pm-sheet-back-btn'));
  }

  function liveWorkRef(matter) {
    const ref = matter?.activeWorkRef;
    if (!ref || matter?.activeWorkCanSubmit === false) return null;
    if (typeof jarvis.isWorkTerminal === 'function' && jarvis.isWorkTerminal(ref)) return null;
    return ref;
  }

  function sharesWorkOrder(ref, matterId, matters = state.matters) {
    return Boolean(ref && matters.some(other =>
      other.id !== matterId && !ENDED_STATUSES.includes(other.status) &&
      (other.activeWorkRef === ref || other.workRefs?.includes(ref))));
  }

  function stopNoticeFor(m) {
    const ref = liveWorkRef(m);
    if (!ref) return { ref: null, hint: '不会向主对话发送消息。' };
    if (sharesWorkOrder(ref, m.id)) {
      return { ref: null, shared: true, hint: '其他未完成的事项仍在使用这项共享任务，不会停止该任务。' };
    }
    return { ref, hint: '将通知团队停止当前任务。' };
  }

  function openInMainChatWithTag(matter, prefillText = '', { bindWork = false } = {}) {
    if (!matter) return;
    const proj = getProject(matter.projectId);
    closeSheet({ silent: true });
    jarvis.contextTags?.setMatterContext?.(matter, proj);
    // Keep the predecessor even when it no longer accepts answers. An unrelated
    // selection or implicit reply must never be reused for this matter.
    jarvis.selectWork?.(bindWork && matter.activeWorkRef ? {
      workRef: matter.activeWorkRef,
      ...(matter.activeQuestionId && liveWorkRef(matter) ? { questionId: matter.activeQuestionId } : {}),
    } : null);
    const input = byId('input');
    if (input) {
      if (prefillText) {
        input.value = prefillText;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      input.focus();
      if (prefillText) input.setSelectionRange?.(prefillText.length, prefillText.length);
    }
    renderSidebar();
  }

  function selectProjectTab(tabKey, { moveFocus = true } = {}) {
    state.activeProjectTab = tabKey;
    state.showProjectSettings = false;
    state.editProjDraft = null;
    state.openMenuScope = null;
    const proj = tabKey === 'all' || tabKey === 'unassigned' ? null : getProject(tabKey);
    jarvis.contextTags?.setProjectContext?.(proj);
    renderAll();
    const tab = sidebar.querySelector('.pm-proj-tab.active');
    if (moveFocus) focusControl(tab);
    if (tab) revealProjectTab(tab);
  }

  async function submitMatterChatNotice(payload, baseToast, { stopWork = false } = {}) {
    // Chat resolves matterId as a context tag. After a successful move to trash
    // that tag is invalid, but the original work order can still receive a stop request.
    const notice = payload.workRef && !getMatter(payload.matterId)
      ? { workRef: payload.workRef, text: payload.text }
      : payload;
    try {
      const chatRes = await jarvis.submitFromMatter?.(notice);
      const admitted = chatRes?.admitted == null || (await chatRes.admitted)?.ok === true;
      if (!chatRes?.submitted) {
        const request = stopWork ? '通知团队停止任务' : '通知团队';
        return showToast(`主对话当前忙碌或未就绪，未自动${request}。${baseToast}`, { warning: true });
      }
      if (admitted) return showToast(baseToast);
    } catch {
      // Submission or admission can reject after the local change was saved.
    }
    showToast(`${stopWork ? '停止任务的' : ''}通知未确认，请在主对话中核对。${baseToast}`, { warning: true });
  }

  async function confirmOptionOnMatter(m, idx) {
    const options = m.options || [];
    const opt = options[idx];
    if (attentionPresentation(m)?.acceptance || (!opt && (options.length || m.activeQuestionId || m.actionType === 'clarify'))) return;
    const replyText = opt?.replyText || (opt ? `确认按方案「${opt.title}」推进` : '确认继续推进');
    const res = await sendMutation('/api/projects-matters/matters', {
      action: 'record_decision',
      id: m.id,
      ...(opt ? { optionId: opt.id } : { reason: replyText }),
    }, m);
    if (!res.ok) return;
    await submitMatterChatNotice({
      matterId: m.id,
      text: replyText,
      workRef: m.activeWorkRef,
      ...(m.activeQuestionId && liveWorkRef(m) ? { questionId: m.activeQuestionId } : {}),
    }, `已决定：${opt?.title || '继续推进'}`);
    return res;
  }

  async function acceptDoneOnMatter(m) {
    if (m.activeQuestionId) return { ok: false };
    const res = await sendMutation('/api/projects-matters/matters', { action: 'accept_done', id: m.id }, m);
    if (!res.ok) return res;
    if (getMatter(m.id)?.status !== 'done') {
      showToast('还不能确认事项已完成，请刷新后核对验收结果', { warning: true });
      return { ...res, ok: false };
    }
    showToast(`「${m.title}」验收通过，事项已完成`);
    return res;
  }

  async function acceptAdvanceOnMatter(m, nextMilestone) {
    if (m.activeQuestionId) return { ok: false };
    const res = await sendMutation('/api/projects-matters/matters', {
      action: 'accept_advance',
      id: m.id,
      nextMilestone,
    }, m);
    if (!res.ok) return;
    const prev = m.targetMilestone || '当前阶段';
    await submitMatterChatNotice({
      matterId: m.id,
      text: `已验收「${m.title}」的「${prev}」，请继续推进至「${nextMilestone}」。`,
      workRef: m.activeWorkRef,
    }, `已验收当前阶段，继续推进至「${nextMilestone}」`);
    return res;
  }

  function deletedWorkStillLive(id, ref, savedTrash, latestTrash) {
    const matches = entry => entry.kind === 'matter' && entry.matter?.id === id;
    const deleted = savedTrash?.find(matches);
    const latest = latestTrash?.find(matches);
    if (!latest || (deleted && deleted.id !== latest.id)) return false;
    return latest.matter.activeWorkCanSubmit === true && liveWorkRef(latest.matter) === ref;
  }

  async function finishMatter(m, action, outcome, stopText) {
    const sheetSeq = openMatterSeq;
    const confirmedMode = state.stageInlineMode;
    const { ref, shared } = stopNoticeFor(m);
    const res = await sendMutation('/api/projects-matters/matters', { action, id: m.id }, m);
    if (!res.committed) return;

    // Recheck for restored peers and stopped work. Close/cancel PUTs can also
    // omit work hints for other cards, even when this one needs no stop notice.
    const refreshPeers = action !== 'delete' && state.matters.some(other => other.id !== m.id && other.activeWorkRef);
    const check = ref || refreshPeers ? await refresh({ force: true }) : null;
    const current = getMatter(m.id);
    const expectedStatus = action === 'cancel' ? 'cancelled' : 'done';
    const stillApplied = action === 'delete' ? !current : current?.status === expectedStatus;
    if (!stillApplied) {
      // A restore or reopen superseded this confirmation. Leave any newly opened sheet alone.
      if (sheetSeq === openMatterSeq && state.stageInlineMode === confirmedMode) closeInlineAction();
      return;
    }
    if (action === 'delete' && state.activeMatterId === m.id) {
      closeSheet({ silent: true });
      renderSidebar();
    }
    if (ref && (!check?.ok || check.error)) {
      const shortOutcome = action === 'delete' ? '已移入回收站' : outcome;
      return showToast(`无法核实关联任务的最新状态，未自动通知停止任务（${shortOutcome}），请按需在对话中确认`, { warning: true });
    }
    if (shared || sharesWorkOrder(ref, m.id)) return showToast(`${outcome}，未请求停止共享任务`);
    if (!ref) return showToast(outcome);
    const stillLive = action === 'delete'
      ? deletedWorkStillLive(m.id, ref, res.data.trash, state.trash)
      : liveWorkRef(current) === ref;
    if (!stillLive) return showToast(outcome);
    await submitMatterChatNotice({ matterId: m.id, workRef: ref, text: stopText(ref) }, outcome, { stopWork: true });
  }

  function closeEarlyOnMatter(m) {
    return finishMatter(m, 'close_early', '已提前完成',
      ref => `请停止事项「${m.title}」当前工单（${ref}）的后续执行，我已提前完成。`);
  }

  function cancelOnMatter(m) {
    return finishMatter(m, 'cancel', '已取消该事项',
      ref => `请取消并停止事项「${m.title}」当前工单（${ref}）的后续执行。`);
  }

  function deleteOnMatter(m) {
    return finishMatter(m, 'delete', '已移入回收站（可在项目管理回收站还原）',
      ref => `事项「${m.title}」已移入回收站，请停止当前工单（${ref}）的后续执行。`);
  }

  function showMatterAction(m, mode) {
    if (state.activeMatterId !== m.id) return openMatter(m.id, mode);
    state.openMenuScope = null;
    state.stageInlineMode = mode;
    renderAll();
    byId('pm-inline-close-btn')?.focus({ preventScroll: true });
  }

  function closeInlineAction() {
    state.stageInlineMode = null;
    renderSheet();
    byId('pm-sheet-more-btn')?.focus({ preventScroll: true });
  }

  function closeEditStrip() {
    state.stageEditing = false;
    state.editDraft = null;
    renderSheet();
    focusControl(byId('pm-sheet-edit-btn'));
  }

  function setMatterMenu(scope) {
    state.openMenuScope = scope;
    renderAll();
  }

  function dismissMatterMenu(scope) {
    setMatterMenu(null);
    if (scope.zone === 'stage') return byId('pm-sheet-more-btn')?.focus({ preventScroll: true });
    const row = matterRow(scope.matterId);
    // A changed status can move the trigger into a collapsed group.
    const group = row?.closest('details:not([open])');
    if (group) group.open = true;
    if (!focusControl(row?.querySelector('.pm-row-more-btn'))) focusMatterList();
  }

  document.addEventListener('click', event => {
    if (state.openMenuScope && !event.target.closest?.('.pm-menu, .pm-row-more-btn, #pm-sheet-more-btn')) {
      setMatterMenu(null);
    }
  });

  function captureMenuFocus(container, zone) {
    const scope = state.openMenuScope;
    const item = document.activeElement;
    if (scope?.zone !== zone || !container.contains(item) || !item?.matches('.pm-menu-item')) return;
    const menu = item.closest('.pm-menu');
    if (menu?.dataset.matterId !== scope.matterId) return;
    const action = item.dataset.menuAction;
    const scrollTop = menu.scrollTop;
    return () => {
      if (state.openMenuScope !== scope) return;
      const replacement = container.querySelector('.pm-menu');
      const target = replacement?.querySelector(`[data-menu-action="${action}"]`);
      if (!target) return dismissMatterMenu(scope);
      const group = replacement.closest('details:not([open])');
      if (group) {
        group.open = true;
        positionRowMenu();
      }
      replacement.scrollTop = scrollTop;
      focusControl(target);
    };
  }

  function buildMatterMenu(m, zone) {
    const menu = el('div', 'pm-menu');
    menu.dataset.matterId = m.id;
    menu.setAttribute('role', 'menu');
    menu.addEventListener('click', ev => ev.stopPropagation());
    menu.addEventListener('keydown', event => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const items = [...menu.querySelectorAll('.pm-menu-item:not(:disabled)')];
      const index = items.indexOf(document.activeElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (index + step + items.length) % items.length;
      items[next]?.focus();
    });

    const addItem = (action, label, iconName, danger, onClick) => {
      const btn = el('button', `pm-menu-item${danger ? ' danger' : ''}`);
      btn.type = 'button';
      btn.dataset.menuAction = action;
      btn.setAttribute('role', 'menuitem');
      btn.append(svgIcon(iconName, 13), el('span', '', label));
      btn.addEventListener('click', () => {
        setMatterMenu(null);
        onClick();
      });
      menu.append(btn);
    };

    if (zone === 'row') {
      addItem('open', '查看详情', m.status === 'attention' ? 'attention' : 'active', false, () => openMatter(m.id));
      addItem('chat', '在对话中聊', 'chat', false, () => openInMainChatWithTag(m));
    } else {
      addItem('edit', '修改标题与标准', 'edit', false, () => {
        state.stageEditing = true;
        state.editDraft = {
          original: m, matterId: m.id,
          title: m.title,
          scope: m.scope || '',
          acceptanceCriteria: m.acceptanceCriteria || '',
        };
        renderSheet();
      });
    }

    if (m.status === 'attention' || m.status === 'active') {
      addItem('pin', m.pinned ? '取消置顶' : '置顶优先', 'pin', false, async () => {
        const res = await sendMutation('/api/projects-matters/matters', { action: 'update', id: m.id, pinned: !m.pinned }, m);
        if (res.ok) showToast(!m.pinned ? '已置顶' : '已取消置顶');
      });
      addItem('promote', '上移优先级', 'arrowUp', false, async () => {
        const res = await sendMutation('/api/projects-matters/matters', { action: 'promote', id: m.id }, m);
        if (res.ok) showToast('已上移优先级');
      });
    }

    addItem('assign', m.projectId ? '调整所属项目…' : '归入项目…', 'plus', false, () => showMatterAction(m, 'assign'));

    if (PAUSABLE_STATUSES.includes(m.status)) {
      addItem('pause', '暂停…', 'paused', false, () => showMatterAction(m, 'pause'));
    } else if (m.status === 'paused') {
      addItem('resume', '恢复推进', 'active', false, async () => {
        const res = await sendMutation('/api/projects-matters/matters', { action: 'resume', id: m.id }, m);
        if (res.ok) showToast('已恢复推进');
      });
    }

    menu.append(el('div', 'pm-menu-divider'));
    if (!ENDED_STATUSES.includes(m.status)) {
      addItem('closeEarly', '提前完成…', 'done', false, () => showMatterAction(m, 'closeEarly'));
      addItem('cancel', '取消事项…', 'cancelled', true, () => showMatterAction(m, 'cancel'));
    } else {
      addItem('reopen', '重新打开', 'active', false, async () => {
        const res = await sendMutation('/api/projects-matters/matters', { action: 'reopen', id: m.id }, m);
        if (res.ok) showToast('已重新打开');
      });
    }
    addItem('delete', '移入回收站…', 'trash', true, () => showMatterAction(m, 'delete'));

    return menu;
  }

  function buildAuditDetailsNode(m) {
    const drawer = document.createElement('details');
    drawer.className = 'pm-audit-drawer';
    drawer.open = state.auditOpen;

    const sum = document.createElement('summary');
    sum.className = 'pm-audit-summary';
    sum.id = 'pm-audit-summary';
    sum.append(
      el('span', '', '关联任务与文件'),
      el('span', 'pm-audit-counts', `${m.ticketCount ?? (m.workRefs?.length || 0)} 个任务 · ${m.fileCount ?? 0} 个文件`),
    );
    drawer.append(sum);

    const body = el('div', 'pm-audit-body');
    const cached = state.auditCache.get(m.id);
    if (!m.workRefs?.length) {
      body.append(el('div', 'pm-audit-note', '当前事项尚未关联任务。'));
    } else if (!cached || cached.loading) {
      body.append(el('div', 'pm-audit-note', '正在读取关联任务与文件…'));
    } else if (cached.error) {
      const errWrap = el('div', 'pm-audit-note');
      errWrap.append(document.createTextNode(cached.error + ' '));
      const retryBtn = el('button', 'pm-text-btn', '重试读取');
      retryBtn.type = 'button';
      retryBtn.id = 'pm-audit-retry-btn';
      retryBtn.addEventListener('click', () => loadAuditForMatter(m.id, { force: true }));
      errWrap.append(retryBtn);
      body.append(errWrap);
    } else {
      const tickets = cached.data?.tickets || [];
      const files = cached.data?.files || [];
      for (const tk of tickets) {
        const row = el('div', 'pm-ticket-row');
        const head = el('div', 'pm-ticket-head');
        head.append(el('span', 'pm-ticket-id', `${tk.workRef}${tk.organizationName ? ` · ${tk.organizationName}` : ''}`));
        if (tk.traceId) {
          const logLink = el('a', 'pm-audit-link', '查看日志 →');
          logLink.href = `#logs?trace=${encodeURIComponent(tk.traceId)}`;
          head.append(logLink);
        }
        row.append(head);
        if (tk.status || tk.summary) {
          row.append(el('span', 'pm-audit-note', [tk.status, tk.summary].filter(Boolean).join(' · ')));
        }
        body.append(row);
      }
      if (files.length) {
        for (const file of files) {
          if (!file?.url || !VALID_ARTIFACT_URL.test(file.url)) continue;
          const dlUrl = typeof file.downloadUrl === 'string' && file.downloadUrl === `${file.url}?download=1`
            ? file.downloadUrl
            : `${file.url}?download=1`;
          const fRow = el('div', 'pm-file-row');
          fRow.append(el('span', 'pm-file-title', file.title || '交付文件'));
          const acts = el('span', 'pm-file-actions');
          const openLink = el('a', 'pm-audit-link', '打开');
          openLink.href = file.url;
          openLink.target = '_blank';
          openLink.rel = 'noopener noreferrer';
          const dlLink = el('a', 'pm-audit-link', '下载');
          dlLink.href = dlUrl;
          dlLink.target = '_blank';
          dlLink.rel = 'noopener noreferrer';
          acts.append(openLink, dlLink);
          fRow.append(acts);
          body.append(fRow);
        }
      } else {
        body.append(el('div', 'pm-audit-note', '暂无交付文件。'));
      }
    }

    drawer.addEventListener('toggle', () => {
      if (drawer.open === state.auditOpen) return;
      state.auditOpen = drawer.open;
      if (drawer.open) loadAuditForMatter(m.id);
    });
    drawer.append(body);
    return drawer;
  }

  function buildProgressBlock(m) {
    if (m.kind === 'inquiry') {
      const note = {
        cancelled: '仅查询 · 已取消',
        done: '仅查询 · 已结束',
      }[m.status] || '仅查询 · 查完自动结束';
      return el('div', 'pm-meta-block pm-inquiry-note', note);
    }

    const msBlock = el('div', 'pm-meta-block');
    msBlock.append(el('div', 'pm-meta-label', '做到哪一步'));
    const msTrack = el('div', 'pm-milestones-track');
    const targetIdx = MILESTONES.indexOf(m.targetMilestone || '');
    MILESTONES.forEach((step, idx) => {
      if (idx > 0) msTrack.append(el('span', 'pm-ms-sep', '→'));
      const isTarget = step === m.targetMilestone;
      const isPassed = targetIdx > idx;
      const pill = el('button', `pm-ms-pill${isTarget ? ' is-target' : ''}${isPassed ? ' is-passed' : ''}`, step);
      pill.type = 'button';
      pill.setAttribute('data-milestone', step);
      pill.disabled = state.saving;
      pill.addEventListener('click', async () => {
        if (step === m.targetMilestone) return;
        const res = await sendMutation('/api/projects-matters/matters', { action: 'update', id: m.id, targetMilestone: step }, m);
        if (res.ok) showToast(`目标阶段已调至「${step}」`);
      });
      msTrack.append(pill);
    });
    msBlock.append(msTrack);
    return msBlock;
  }

  function rememberOption(option) {
    state.selectedOptionId = option?.id ?? null;
    state.selectedOptionSignature = option ? {
      title: option.title, replyText: option.replyText ?? '', desc: option.desc ?? '',
    } : null;
  }

  function matchingOption(options) {
    const { selectedOptionId: id, selectedOptionSignature: previous } = state;
    if (!previous) return;
    const sameDecision = opt => opt.title === previous.title && (opt.replyText ?? '') === previous.replyText;
    const sameContent = opt => sameDecision(opt) && (opt.desc ?? '') === previous.desc;
    const byId = options.find(opt => opt.id === id);
    if (byId && sameContent(byId)) return byId;
    // Generated IDs follow list positions. Even an explicit ID can be reused
    // for another decision, so look for the original content first.
    const moved = options.find(sameContent);
    if (moved) return moved;
    // A stable ID may keep the same decision with an edited description.
    if (byId && !/^opt-\d+$/.test(id) && sameDecision(byId)) return byId;
  }

  function selectedOptionButton() {
    const button = sheetOverlay.querySelector('.pm-option-row.is-selected .pm-opt-confirm-btn');
    return available(button) && button.dataset.optionId === state.selectedOptionId ? button : null;
  }

  function captureSheetFocus() {
    const menuFocus = captureMenuFocus(sheetOverlay, 'stage');
    if (menuFocus) return menuFocus;
    const active = document.activeElement;
    if (!sheetOverlay.contains(active)) return;
    const selectedId = state.selectedOptionId;
    const key = ['id', 'data-milestone', 'data-involvement', 'data-option-id', 'data-assign-project', 'href']
      .find(attr => active.hasAttribute(attr));
    return function restoreSheetFocus() {
      const target = key && [...sheetOverlay.querySelectorAll(`[${key}]`)]
        .find(node => node.getAttribute(key) === active.getAttribute(key));
      if (key === 'data-option-id' && (!target || selectedId !== state.selectedOptionId) &&
          focusControl(selectedOptionButton())) return;
      if (focusControl(target)) return;
      if (active.closest('.pm-menu')) return focusControl(byId('pm-sheet-more-btn'));
      focusControl(byId('pm-inline-close-btn') || byId('pm-sheet-back-btn'));
    };
  }

  function selectMatterOption(m, idx) {
    const row = sheetOverlay.querySelector(`.pm-option-row[data-option-idx="${idx}"]`);
    const button = row?.querySelector('.pm-opt-confirm-btn');
    if (!available(button) || button.dataset.optionId !== m.options[idx]?.id || !checkCurrentCard(m)) return;
    rememberOption(m.options[idx]);
    sheetOverlay.querySelector('.pm-option-row.is-selected')?.classList.remove('is-selected');
    row.classList.add('is-selected');
    // Plain Enter activates the focused button, including after a digit shortcut.
    button.focus();
  }

  function quickAction(m) {
    if (m?.status !== 'attention' || state.saving || state.stageEditing || state.stageInlineMode || state.openMenuScope) return;
    if (attentionPresentation(m).acceptance) return 'accept';
    if (m.options?.length) return 'choose';
  }

  function shortcutHint(action) {
    const mac = /Mac|iPhone|iPad|iPod/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent);
    const key = mac ? '⌘+Enter' : 'Ctrl+Enter';
    return el('span', 'pm-kbd-guide', action === 'choose' ? `按数字键选择，按 ${key} 确认` : `按 ${key} 验收通过并完成事项`);
  }

  function renderSheet() {
    if (typeof document === 'undefined' || !document.defaultView || !sidebar?.isConnected) return;
    const m = state.activeMatterId ? getMatter(state.activeMatterId) : null;
    const sameMatter = m && renderedMatter?.id === m.id;
    renderedMatter = m;
    if (!m) {
      sheetOverlay.hidden = true;
      sheetOverlay.replaceChildren();
      conversationEl.classList.remove('pm-in-matter');
      return;
    }

    const restoreFocus = sameMatter ? captureSheetFocus() : null;
    const options = m.options || [];
    const selectedOption = sameMatter && matchingOption(options);
    rememberOption(selectedOption || options.find(opt => opt.recommended) || options[0]);
    const scrollTop = sameMatter ? sheetOverlay.querySelector('.pm-sheet-body')?.scrollTop || 0 : 0;
    sheetOverlay.hidden = false;
    conversationEl.classList.add('pm-in-matter');
    sheetOverlay.replaceChildren();

    const proj = getProject(m.projectId);
    const isInquiry = m.kind === 'inquiry';
    const nextAttn = findNextAttentionMatter(m.id);
    const isMenuOpen = state.openMenuScope?.zone === 'stage' && state.openMenuScope.matterId === m.id;
    const statusLabels = { attention: '需要我', active: '推进中', blocked: '阻塞与待处理', plan: '计划中', idea: '备忘', paused: '已暂停', done: '已完成', cancelled: '已取消' };

    const sheet = el('div', 'pm-matter-sheet');
    sheet.tabIndex = -1;
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', m.title);

    // Header
    const head = el('div', 'pm-sheet-head');
    const hLeft = el('div', 'pm-sheet-head-left');
    const backBtn = el('button', 'pm-back-btn');
    backBtn.type = 'button';
    backBtn.id = 'pm-sheet-back-btn';
    backBtn.append(document.createTextNode('‹ 返回 '), el('span', 'pm-kbd', 'Esc'));
    backBtn.addEventListener('click', () => closeSheet());

    const titleEl = el('h3', 'pm-sheet-title', m.title);
    const projBtn = el('button', 'pm-proj-chip-btn', `${proj ? proj.name : '待归类'} ▾`);
    projBtn.type = 'button';
    projBtn.id = 'pm-sheet-proj-btn';
    projBtn.addEventListener('click', () => {
      state.stageInlineMode = state.stageInlineMode === 'assign' ? null : 'assign';
      renderSheet();
    });

    const chip = el('span', `pm-status-chip ${m.status}`);
    chip.append(svgIcon(m.status, 11), el('span', '', statusLabels[m.status] || m.status));
    hLeft.append(backBtn, titleEl, projBtn, chip);
    if (isInquiry) hLeft.append(el('span', 'pm-mini-badge inquiry', '仅查询'));

    const hRight = el('div', 'pm-sheet-head-right');
    if (window.projectHubUI) {
      const hubBtn = el('button', 'pm-tool-btn', '在项目管理打开 ↗');
      hubBtn.type = 'button';
      hubBtn.id = 'pm-sheet-open-hub-btn';
      hubBtn.addEventListener('click', () => {
        closeSheet({ silent: true });
        renderSidebar();
        location.hash = `#projects/item/${encodeURIComponent(m.id)}`;
      });
      hRight.append(hubBtn);
    }
    if (m.status === 'attention' || m.status === 'active') {
      const pinBtn = el('button', `pm-tool-btn${m.pinned ? ' active' : ''}`);
      pinBtn.type = 'button';
      pinBtn.id = 'pm-sheet-pin-btn';
      pinBtn.append(svgIcon('pin', 12), el('span', '', m.pinned ? '已置顶' : '置顶'));
      pinBtn.addEventListener('click', async () => {
        const res = await sendMutation('/api/projects-matters/matters', { action: 'update', id: m.id, pinned: !m.pinned }, m);
        if (res.ok) showToast(!m.pinned ? '已置顶' : '已取消置顶');
      });
      hRight.append(pinBtn);
    }

    const editBtn = el('button', `pm-tool-btn${state.stageEditing ? ' active' : ''}`);
    editBtn.type = 'button';
    editBtn.id = 'pm-sheet-edit-btn';
    editBtn.append(svgIcon('edit', 12), el('span', '', '修改'));
    editBtn.addEventListener('click', () => {
      state.stageEditing = !state.stageEditing;
      state.editDraft = state.stageEditing
        ? { original: m, matterId: m.id, title: m.title, scope: m.scope || '', acceptanceCriteria: m.acceptanceCriteria || '' }
        : null;
      renderSheet();
    });
    hRight.append(editBtn);

    if (PAUSABLE_STATUSES.includes(m.status)) {
      const pauseBtn = el('button', 'pm-tool-btn', '暂停');
      pauseBtn.type = 'button';
      pauseBtn.id = 'pm-sheet-pause-btn';
      pauseBtn.addEventListener('click', () => {
        state.stageInlineMode = state.stageInlineMode === 'pause' ? null : 'pause';
        renderSheet();
      });
      hRight.append(pauseBtn);
    } else if (m.status === 'paused') {
      const resumeBtn = el('button', 'pm-btn-solid', '恢复推进');
      resumeBtn.type = 'button';
      resumeBtn.id = 'pm-sheet-resume-btn';
      resumeBtn.disabled = state.saving;
      resumeBtn.addEventListener('click', async () => {
        const res = await sendMutation('/api/projects-matters/matters', { action: 'resume', id: m.id }, m);
        if (res.ok) showToast('已恢复推进');
      });
      hRight.append(resumeBtn);
    } else if (ENDED_STATUSES.includes(m.status)) {
      const reopenBtn = el('button', 'pm-tool-btn', '重新打开');
      reopenBtn.type = 'button';
      reopenBtn.id = 'pm-sheet-reopen-btn';
      reopenBtn.disabled = state.saving;
      reopenBtn.addEventListener('click', async () => {
        const res = await sendMutation('/api/projects-matters/matters', { action: 'reopen', id: m.id }, m);
        if (res.ok) showToast('已重新打开');
      });
      hRight.append(reopenBtn);
    }

    const moreBtn = el('button', 'pm-icon-btn');
    moreBtn.type = 'button';
    moreBtn.id = 'pm-sheet-more-btn';
    moreBtn.title = '更多操作';
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', String(isMenuOpen));
    moreBtn.append(svgIcon('more', 14));
    moreBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      setMatterMenu(isMenuOpen ? null : { zone: 'stage', matterId: m.id });
      if (!isMenuOpen) sheetOverlay.querySelector('.pm-menu-item')?.focus();
    });
    hRight.append(moreBtn);

    if (nextAttn) {
      const nextBtn = el('button', 'pm-next-attn-btn', '下一条待处理 →');
      nextBtn.type = 'button';
      nextBtn.id = 'pm-sheet-next-btn';
      nextBtn.title = `下一条：${nextAttn.title}`;
      nextBtn.addEventListener('click', () => openMatter(nextAttn.id));
      hRight.append(nextBtn);
    }
    const closeBtn = el('button', 'pm-icon-btn pm-sheet-close-btn', '×');
    closeBtn.type = 'button';
    closeBtn.id = 'pm-sheet-close-btn';
    closeBtn.setAttribute('aria-label', '关闭事项详情');
    closeBtn.title = '关闭事项详情';
    closeBtn.addEventListener('click', () => closeSheet());
    hRight.append(closeBtn);
    if (isMenuOpen) hRight.append(buildMatterMenu(m, 'stage'));

    head.append(hLeft, hRight);
    sheet.append(head);

    // Inline Edit Strip
    if (state.stageEditing) {
      if (!state.editDraft || state.editDraft.matterId !== m.id) {
        state.editDraft = { original: m, matterId: m.id, title: m.title, scope: m.scope || '', acceptanceCriteria: m.acceptanceCriteria || '' };
      }
      const draft = state.editDraft;
      const editStrip = el('div', 'pm-edit-strip');
      const grid = el('div', 'pm-edit-grid');

      const eTitle = document.createElement('input');
      eTitle.id = 'pm-edit-title';
      eTitle.className = 'pm-input';
      eTitle.value = draft.title;
      eTitle.placeholder = '事项标题';
      eTitle.addEventListener('input', () => { draft.title = eTitle.value; });

      const eCrit = document.createElement('textarea');
      eCrit.id = 'pm-edit-criteria';
      eCrit.className = 'pm-textarea';
      eCrit.value = draft.acceptanceCriteria;
      eCrit.placeholder = '验收标准（例如：提交待审 PR，不合并 main）';
      eCrit.addEventListener('input', () => { draft.acceptanceCriteria = eCrit.value; });

      const eScope = document.createElement('textarea');
      eScope.id = 'pm-edit-scope';
      eScope.className = 'pm-textarea full';
      eScope.value = draft.scope;
      eScope.placeholder = '目标和范围说明';
      eScope.addEventListener('input', () => { draft.scope = eScope.value; });

      grid.append(eTitle, eCrit, eScope);
      editStrip.append(grid);

      const eActs = el('div', 'pm-form-actions');
      const cancelEditBtn = el('button', 'pm-btn-ghost', '取消');
      cancelEditBtn.type = 'button';
      cancelEditBtn.id = 'pm-cancel-edit-btn';
      cancelEditBtn.addEventListener('click', closeEditStrip);

      const saveEditBtn = el('button', 'pm-btn-solid', '保存修改');
      saveEditBtn.type = 'button';
      saveEditBtn.id = 'pm-save-edit-btn';
      saveEditBtn.disabled = state.saving;
      saveEditBtn.addEventListener('click', async () => {
        const nt = eTitle.value.trim();
        if (!nt) { showToast('事项标题不能为空'); eTitle.focus(); return; }
        const res = await sendMutation('/api/projects-matters/matters', {
          action: 'update',
          id: m.id,
          title: nt,
          ...(eScope.value !== (draft.original.scope || '').replace(/\r\n?/g, '\n') && { scope: eScope.value.trim() }),
          ...(eCrit.value !== (draft.original.acceptanceCriteria || '').replace(/\r\n?/g, '\n') && { acceptanceCriteria: eCrit.value.trim() }),
        }, draft.original);
        if (res.ok) {
          state.stageEditing = false;
          state.editDraft = null;
          showToast('已保存修改');
          renderAll();
        }
      });
      eActs.append(cancelEditBtn, saveEditBtn);
      editStrip.append(eActs);
      sheet.append(editStrip);
    }

    // Inline Confirm Strip
    if ((state.stageInlineMode === 'pause' && !PAUSABLE_STATUSES.includes(m.status)) ||
        (['closeEarly', 'cancel'].includes(state.stageInlineMode) && ENDED_STATUSES.includes(m.status))) {
      state.stageInlineMode = null;
    }
    if (state.stageInlineMode) {
      const danger = ['cancel', 'delete'].includes(state.stageInlineMode);
      const strip = el('div', `pm-inline-strip${danger ? ' danger' : ''}`);
      const inner = el('div', 'pm-inline-inner');
      const btns = el('div', 'pm-inline-btns');

      if (state.stageInlineMode === 'assign') {
        inner.append(el('span', 'pm-inline-label', '归入项目：'));
        for (const p of state.projects) {
          if (isInquiry && p.mode === 'external' && p.id !== m.projectId) continue;
          const pBtn = el('button', p.id === m.projectId ? 'pm-btn-solid' : 'pm-btn-ghost', p.name);
          pBtn.type = 'button';
          pBtn.dataset.assignProject = p.id;
          pBtn.disabled = state.saving;
          pBtn.addEventListener('click', async () => {
            if (isInquiry && p.id !== m.projectId && getProject(p.id)?.mode === 'external') {
              showToast('这个项目已改为手动跟进。仅查询的事项需要 AI 协作，请选择其他项目。');
              if (state.activeMatterId === m.id && state.stageInlineMode === 'assign') renderSheet();
              return;
            }
            const res = await sendMutation('/api/projects-matters/matters', { action: 'update', id: m.id, projectId: p.id }, m);
            if (res.ok) {
              state.stageInlineMode = null;
              showToast(`已归入「${p.name}」`);
            }
          });
          btns.append(pBtn);
        }
        const unBtn = el('button', !m.projectId ? 'pm-btn-solid' : 'pm-btn-ghost', '待归类');
        unBtn.type = 'button';
        unBtn.dataset.assignProject = '';
        unBtn.disabled = state.saving;
        unBtn.addEventListener('click', async () => {
          const res = await sendMutation('/api/projects-matters/matters', { action: 'update', id: m.id, projectId: null }, m);
          if (res.ok) {
            state.stageInlineMode = null;
            showToast('已移入「待归类」');
          }
        });
        btns.append(unBtn);
      } else if (state.stageInlineMode === 'pause') {
        inner.append(el('span', 'pm-inline-label', '暂时停一下这件事，随时可以恢复。'));
        const okPause = el('button', 'pm-btn-solid', '确认暂停');
        okPause.type = 'button';
        okPause.id = 'pm-confirm-pause-btn';
        okPause.disabled = state.saving;
        okPause.addEventListener('click', async () => {
          const res = await sendMutation('/api/projects-matters/matters', { action: 'pause', id: m.id }, m);
          if (res.ok) showToast('已暂停该事项');
        });
        btns.append(okPause);
      } else if (state.stageInlineMode === 'closeEarly') {
        const { ref, hint } = stopNoticeFor(m);
        inner.append(el('span', 'pm-inline-label', `确认提前完成？已有成果将保留。${hint}`));
        const okEarly = el('button', 'pm-btn-solid', ref ? '提前完成并请求停止任务' : '确认提前完成');
        okEarly.type = 'button';
        okEarly.id = 'pm-confirm-close-early-btn';
        okEarly.disabled = state.saving;
        okEarly.addEventListener('click', () => closeEarlyOnMatter(m));
        btns.append(okEarly);
      } else if (state.stageInlineMode === 'cancel') {
        inner.append(el('span', 'pm-inline-label', `确认取消该事项？事项将转入「已结束」。${stopNoticeFor(m).hint}`));
        const okCancel = el('button', 'pm-btn-solid danger', '确认取消');
        okCancel.type = 'button';
        okCancel.id = 'pm-confirm-cancel-btn';
        okCancel.disabled = state.saving;
        okCancel.addEventListener('click', () => cancelOnMatter(m));
        btns.append(okCancel);
      } else if (state.stageInlineMode === 'delete') {
        inner.append(el('span', 'pm-inline-label', `该事项将直接移入回收站。${stopNoticeFor(m).hint}可在「项目管理」的回收站还原。`));
        const okDelete = el('button', 'pm-btn-solid danger', '移入回收站');
        okDelete.type = 'button';
        okDelete.id = 'pm-confirm-delete-btn';
        okDelete.disabled = state.saving;
        okDelete.addEventListener('click', () => deleteOnMatter(m));
        btns.append(okDelete);
      }

      const closeStrip = el('button', 'pm-btn-ghost', '关闭');
      closeStrip.type = 'button';
      closeStrip.id = 'pm-inline-close-btn';
      closeStrip.addEventListener('click', closeInlineAction);
      btns.append(closeStrip);
      inner.append(btns);
      strip.append(inner);
      sheet.append(strip);
    }

    // Two-column Body
    const body = el('div', 'pm-sheet-body');
    const actionCol = el('div', 'pm-sheet-action-col');
    const shortcut = quickAction(m);
    const attention = attentionPresentation(m);

    if (attention?.acceptance) {
      const hero = el('div', 'pm-accept-hero');
      const aLabel = el('div', 'pm-accept-label');
      aLabel.append(svgIcon('attention', 14), el('span', '', attention.title));
      hero.append(aLabel);
      if (m.needAction) hero.append(el('p', 'pm-decision-prompt', m.needAction));

      const checks = acceptanceReport(m);
      const ul = el('ul', 'pm-accept-checks');
      for (const item of checks) {
        const li = el('li', 'pm-accept-check-item');
        li.append(el('span', 'pm-accept-check-icon', '•'), el('span', '', item));
        ul.append(li);
      }
      hero.append(ul);

      const foot = el('div', 'pm-action-footer');
      const doneBtn = el('button', 'pm-btn-solid emerald', '验收通过，事项完成');
      doneBtn.type = 'button';
      doneBtn.id = 'pm-accept-done-btn';
      doneBtn.disabled = state.saving;
      doneBtn.addEventListener('click', () => acceptDoneOnMatter(m));
      foot.append(doneBtn);

      const curIdx = MILESTONES.indexOf(m.targetMilestone || '方案设计');
      const nextMs = curIdx >= 0 && curIdx < MILESTONES.length - 1 ? MILESTONES[curIdx + 1] : null;
      if (!isInquiry && nextMs) {
        const nextBtn = el('button', 'pm-btn-ghost primary-tint', `通过，进入「${nextMs}」`);
        nextBtn.type = 'button';
        nextBtn.id = 'pm-accept-next-btn';
        nextBtn.disabled = state.saving;
        nextBtn.addEventListener('click', () => acceptAdvanceOnMatter(m, nextMs));
        foot.append(nextBtn);
      }

      const rejectBtn = el('button', 'pm-btn-ghost', '退回修改');
      rejectBtn.type = 'button';
      rejectBtn.id = 'pm-reject-btn';
      rejectBtn.addEventListener('click', () => openInMainChatWithTag(m, '退回修改：', { bindWork: Boolean(m.activeWorkRef) }));
      foot.append(rejectBtn);

      hero.append(foot);
      if (shortcut) hero.append(shortcutHint(shortcut));
      actionCol.append(hero);
    } else if (attention) {
      const hRow = el('div', 'pm-hero-head-row');
      const dLabel = el('div', 'pm-decision-label');
      dLabel.append(svgIcon('attention', 14), el('span', '', attention.title));
      hRow.append(dLabel);
      if (shortcut) hRow.append(shortcutHint(shortcut));
      actionCol.append(hRow);

      if (m.needAction) actionCol.append(el('p', 'pm-decision-prompt', m.needAction));

      if (options.length > 0) {
        const list = el('div', 'pm-options-list');
        options.forEach((opt, idx) => {
          const selected = state.selectedOptionId === opt.id;
          const row = el('div', `pm-option-row${selected ? ' is-selected' : ''}`);
          row.setAttribute('data-option-idx', String(idx));
          row.addEventListener('click', () => selectMatterOption(m, idx));

          const left = el('div', 'pm-opt-left');
          left.append(el('span', 'pm-opt-num', String(idx + 1)));
          const txt = el('div', 'pm-opt-text');
          const tLine = el('div', 'pm-opt-title', opt.title);
          if (opt.recommended) tLine.append(el('span', 'pm-rec-badge', '推荐'));
          txt.append(tLine);
          if (opt.desc) txt.append(el('div', 'pm-opt-desc', opt.desc));
          left.append(txt);

          const quickBtn = el('button', 'pm-opt-confirm-btn', '选这个方案');
          quickBtn.type = 'button';
          quickBtn.disabled = state.saving;
          quickBtn.dataset.optionId = opt.id;
          quickBtn.setAttribute('data-quick-confirm-idx', String(idx));
          quickBtn.addEventListener('click', ev => {
            ev.stopPropagation();
            confirmOptionOnMatter(m, idx);
          });

          row.append(left, quickBtn);
          list.append(row);
        });
        actionCol.append(list);

        const foot = el('div', 'pm-action-footer');
        const discussBtn = el('button', 'pm-btn-ghost', '在对话中聊');
        discussBtn.type = 'button';
        discussBtn.id = 'pm-discuss-btn';
        discussBtn.addEventListener('click', () => openInMainChatWithTag(m));
        foot.append(discussBtn);

        const recIdx = options.findIndex(opt => opt.recommended === true);
        if (m.involvement === 'auto' && recIdx >= 0) {
          const autoBtn = el('button', 'pm-btn-ghost primary-tint', '采用推荐方案');
          autoBtn.type = 'button';
          autoBtn.id = 'pm-auto-resolve-btn';
          autoBtn.disabled = state.saving;
          autoBtn.addEventListener('click', () => confirmOptionOnMatter(m, recIdx));
          foot.append(autoBtn);
        }
        actionCol.append(foot);
      } else {
        const foot = el('div', 'pm-action-footer');
        const replyBtn = el('button', 'pm-btn-solid', '去对话回复 →');
        replyBtn.type = 'button';
        replyBtn.id = 'pm-reply-in-chat-btn';
        replyBtn.addEventListener('click', () => openInMainChatWithTag(m, '', { bindWork: true }));
        foot.append(replyBtn);

        if (!m.activeQuestionId && m.actionType !== 'clarify') {
          const resolvedBtn = el('button', 'pm-btn-ghost', '转入推进中');
          resolvedBtn.type = 'button';
          resolvedBtn.id = 'pm-mark-resolved-btn';
          resolvedBtn.disabled = state.saving;
          resolvedBtn.addEventListener('click', () => confirmOptionOnMatter(m, 0));
          foot.append(resolvedBtn);
        }
        actionCol.append(foot);
      }
    } else {
      const hero = el('div', 'pm-status-hero');
      const work = m.status === 'active' && liveWorkRef(m);
      const heroTitle = {
        active: !work || !m.workRefs?.includes(work) ? '等待安排处理'
          : isInquiry ? '团队正在核实，查完会把答复发给你，这件事会自动结束。'
            : '团队正在处理，有重要进展或结果会告诉你。',
        blocked: '这件事受阻了，解决问题后才能继续。',
        paused: '这件事已暂停',
        done: '该事项已完成并归档',
        cancelled: '该事项已取消',
      }[m.status] || statusLabels[m.status] || m.status;
      hero.append(el('div', 'pm-status-hero-title', heroTitle));
      if (m.shortSub) hero.append(el('p', 'pm-status-hero-sub', m.shortSub));
      const foot = el('div', 'pm-action-footer');
      const discussBtn = el('button', 'pm-btn-ghost', '在对话中聊');
      discussBtn.type = 'button';
      discussBtn.id = 'pm-discuss-btn';
      discussBtn.addEventListener('click', () => openInMainChatWithTag(m));
      foot.append(discussBtn);
      const canCancelHere = m.status === 'blocked' || m.status === 'paused';
      if (canCancelHere) {
        const cancelBtn = el('button', 'pm-btn-ghost', '取消事项');
        cancelBtn.type = 'button';
        cancelBtn.id = 'pm-cancel-btn';
        cancelBtn.disabled = state.saving;
        cancelBtn.addEventListener('click', () => showMatterAction(m, 'cancel'));
        foot.append(cancelBtn);
      }
      if (canCancelHere || ENDED_STATUSES.includes(m.status)) {
        const deleteBtn = el('button', 'pm-btn-ghost danger', '移入回收站');
        deleteBtn.type = 'button';
        deleteBtn.id = 'pm-delete-btn';
        deleteBtn.disabled = state.saving;
        deleteBtn.addEventListener('click', () => showMatterAction(m, 'delete'));
        foot.append(deleteBtn);
      }
      hero.append(foot);
      actionCol.append(hero);
    }

    if (m.modelTestResume === true && liveWorkRef(m) && !m.activeQuestionId && proj?.mode === 'sj') {
      const row = el('div', 'pm-action-footer');
      const resume = el('button', 'pm-btn-ghost primary-tint', '请团队继续验证原任务');
      resume.type = 'button';
      resume.id = 'pm-sheet-model-resume';
      resume.addEventListener('click', async () => {
        resume.disabled = true;
        const refreshed = await refresh({ force: true });
        const current = getMatter(m.id);
        if (!refreshed.ok || !current?.modelTestResume || current.projectId !== m.projectId ||
            liveWorkRef(current) !== m.activeWorkRef || current.activeQuestionId || state.activeMatterId !== m.id) {
          showToast('原任务或验证状态已变化，请重新核对');
          return;
        }
        const sent = await jarvis.submitFromMatter?.({ matterId: m.id, workRef: m.activeWorkRef,
          text: '项目测试连接已配置。请在原工单核对当前授权，只继续尚未发送的模型验证，结果未知的请求不要重发。' });
        const admitted = sent?.submitted && await sent.admitted;
        if (!admitted?.ok) return showToast('通知未确认，请查看原对话');
        showToast('已通知贾维斯核对原任务，尚未确认执行');
        closeSheet({ silent: true });
      });
      row.append(el('span', '', '测试连接已设置，正在等待团队核对原任务。'), resume);
      actionCol.prepend(row);
    }
    if (window.projectHubUI?.hasProjectVerification?.(proj?.id) && m.modelTestRequired === true && proj && proj.mode !== 'external' && window.projectHubUI?.openModelTest) {
      const callout = el('div', 'pm-action-footer');
      callout.append(el('span', '', '真实模型验证需要配置测试环境。'));
      const configure = el('button', 'pm-btn-ghost primary-tint', '去配置');
      configure.type = 'button';
      configure.id = 'pm-sheet-model-test';
      configure.addEventListener('click', () => window.projectHubUI.openModelTest(proj.id));
      callout.append(configure);
      actionCol.prepend(callout);
    }

    const delivery = workspace?.delivery('sheet', m);
    if (delivery) actionCol.append(delivery);

    // Right Column: Single-Source Metadata & Collapsed Audit
    const metaCol = el('div', 'pm-sheet-meta-col');
    metaCol.append(buildProgressBlock(m));

    const invBlock = el('div', 'pm-meta-block');
    const invRow = el('div', 'pm-meta-label-row');
    invRow.append(el('span', 'pm-meta-label', '协作方式'));
    const invSeg = el('div', 'pm-seg-toggle');
    for (const [key, baseLabel] of [['deep', '重要节点问我'], ['auto', '自动推进']]) {
      const needsReconfirm = key === 'auto' && m.involvement === 'auto' && m.autonomyGranted === false;
      const isActive = m.involvement === key && !needsReconfirm;
      const label = needsReconfirm ? '确认自动推进' : baseLabel;
      const btn = el('button', `pm-seg-btn${isActive ? ' active' : ''}`, label);
      btn.type = 'button';
      btn.setAttribute('data-involvement', key);
      btn.setAttribute('aria-pressed', String(isActive));
      if (needsReconfirm) btn.title = '请重新确认是否允许贾维斯在当前范围内自动推进';
      btn.disabled = state.saving;
      btn.addEventListener('click', async () => {
        if (m.involvement === key && !needsReconfirm) return;
        const res = await sendMutation('/api/projects-matters/matters', { action: 'update', id: m.id, involvement: key }, m);
        if (res.ok) showToast(key === 'auto' ? '已确认自动推进，原有安全限制仍然有效' : '已切回「重要节点问我」');
      });
      invSeg.append(btn);
    }
    invRow.append(invSeg);
    invBlock.append(invRow);
    metaCol.append(invBlock);

    const critBlock = el('div', 'pm-meta-block');
    critBlock.append(el('div', 'pm-meta-label', '验收标准'));
    critBlock.append(el('div', 'pm-contract-value', m.acceptanceCriteria || '还没设置验收标准，完成后请对照目标核对'));
    metaCol.append(critBlock);

    if (m.scope || proj?.guardrails) {
      const scopeBlock = el('div', 'pm-meta-block');
      scopeBlock.append(el('div', 'pm-meta-label', '目标和范围'));
      if (m.scope) scopeBlock.append(el('div', 'pm-scope-text', m.scope));
      if (proj?.defaultOrgId || proj?.guardrails) {
        const orgNote = proj.defaultOrgId ? `默认负责部门：${proj.defaultOrgId}` : '';
        scopeBlock.append(el('div', 'pm-audit-note', [orgNote, proj.guardrails].filter(Boolean).join(' · ')));
      }
      metaCol.append(scopeBlock);
    }

    if (Array.isArray(m.decisions) && m.decisions.length > 0) {
      const decBlock = el('div', 'pm-meta-block');
      decBlock.append(el('div', 'pm-meta-label', `关键决定记录（${m.decisions.length} 条）`));
      const decList = el('div', 'pm-decision-list');
      for (const dec of m.decisions.slice(0, 8)) {
        const card = el('div', 'pm-decision-item');
        const head = el('div', 'pm-dec-head');
        const roleTone = dec.actorRole === 'user' ? 'user' : dec.actorRole === 'root' ? 'root' : 'dept';
        head.append(
          el('span', `pm-dec-badge tone-${roleTone}`, dec.actorName || (dec.actorRole === 'root' ? '集团贾维斯' : dec.actorRole === 'user' ? '用户' : '负责部门')),
          el('span', 'pm-dec-title', dec.title || dec.chosen || '决定记录'),
          el('span', 'pm-dec-time', formatClock(dec.at)),
        );
        card.append(head);
        if (dec.situation) card.append(el('div', 'pm-dec-line', `情况：${dec.situation}`));
        if (Array.isArray(dec.options) && dec.options.length) {
          card.append(el('div', 'pm-dec-line muted', `备选：${dec.options.join(' / ')}`));
        }
        if (dec.chosen) card.append(el('div', 'pm-dec-chosen', `结论：${dec.chosen}`));
        if (dec.rationale) card.append(el('div', 'pm-dec-line muted', `依据：${dec.rationale}`));
        decList.append(card);
      }
      decBlock.append(decList);
      metaCol.append(decBlock);
    }

    const tlBlock = el('div', 'pm-meta-block');
    tlBlock.append(el('div', 'pm-meta-label', '进展时间线'));
    const tlList = el('div', 'pm-timeline');
    for (const item of (m.timeline || []).slice(0, 8)) {
      const row = el('div', 'pm-tl-row');
      row.append(
        el('span', `pm-tl-dot${item.wait ? ' wait' : m.status === 'active' ? ' active' : ''}`),
        el('span', 'pm-tl-time', formatClock(item.at)),
        el('span', '', item.text),
      );
      tlList.append(row);
    }
    if (!m.timeline?.length) tlList.append(el('div', 'pm-audit-note', '暂无时间线记录'));
    tlBlock.append(tlList);
    metaCol.append(tlBlock);

    metaCol.append(buildAuditDetailsNode(m));

    body.append(actionCol, metaCol);
    sheet.append(body);
    sheetOverlay.append(sheet);
    body.scrollTop = scrollTop;
    restoreFocus?.();
  }

  function positionRowMenu() {
    if (state.openMenuScope?.zone !== 'row') return;
    const menu = sidebar.querySelector('.pm-row-right .pm-menu');
    if (!menu) return;
    const bounds = menu.closest('.pm-side-scroll').getBoundingClientRect();
    if (bounds.bottom <= bounds.top) return;
    const anchor = menu.parentElement.getBoundingClientRect();
    // Leave a gap at the trigger and the scroll edge. The menu itself scrolls
    // when neither side can fit all of the actions.
    const above = anchor.top - bounds.top - 8;
    const below = bounds.bottom - anchor.bottom - 8;
    const dropUp = below < menu.scrollHeight + 2 && above > below;
    menu.classList.toggle('drop-up', dropUp);
    menu.style.maxHeight = `${Math.max(0, Math.floor(dropUp ? above : below))}px`;
  }

  window.addEventListener('resize', positionRowMenu);

  function buildMatterRow(m, showProjTag) {
    const isSelected = state.activeMatterId === m.id;
    const isMenuOpen = state.openMenuScope?.zone === 'row' && state.openMenuScope.matterId === m.id;
    const row = el('div', `pm-matter-row status-${m.status}${isSelected ? ' selected' : ''}${isMenuOpen ? ' menu-open' : ''}`);
    row.setAttribute('data-matter-id', m.id);

    const iconWrap = el('div', `pm-row-icon tone-${m.status}`);
    iconWrap.append(svgIcon(m.status, 14));

    const main = el('button', 'pm-row-main');
    main.type = 'button';
    main.setAttribute('aria-haspopup', 'dialog');
    row.addEventListener('click', () => openMatter(m.id, null, main));
    const top = el('span', 'pm-row-top');
    top.append(el('span', 'pm-row-title', m.title));
    if (showProjTag) {
      const proj = getProject(m.projectId);
      if (proj) top.append(el('span', 'pm-mini-badge', proj.name));
    }
    if (m.kind === 'inquiry') top.append(el('span', 'pm-mini-badge inquiry', '仅查询'));
    if (m.pinned) top.append(el('span', 'pm-mini-badge pin', '置顶'));
    if (m.status === 'blocked') top.append(el('span', 'pm-mini-badge warn', '受阻'));
    main.append(top);
    if (m.shortSub) main.append(el('span', 'pm-row-sub', m.shortSub));

    const right = el('div', 'pm-row-right');
    const attention = attentionPresentation(m);
    if (attention) {
      right.append(el('span', 'pm-row-cta', attention.rowCta));
      if (attention.acceptance) {
        const accept = el('button', 'pm-row-accept pm-btn-solid emerald', '验收通过');
        accept.type = 'button';
        if (attention.manualCue) {
          top.append(el('span', 'pm-mini-badge warn', '核对后验收'));
          accept.title = attention.manualCue;
        }
        accept.setAttribute('aria-label', `${attention.manualCue || ''}验收通过，完成「${m.title}」`);
        accept.disabled = state.saving;
        accept.addEventListener('click', async event => {
          event.stopPropagation();
          if (!accept.isConnected || state.saving) return;
          const hadFocus = document.activeElement === accept;
          const res = await acceptDoneOnMatter(m);
          // Saving rebuilds the list with disabled controls. Restore the retry
          // target only if focus stayed on that list, never over a new selection.
          if (!res.ok && hadFocus && document.activeElement === sidebar.querySelector('.pm-side-scroll')) {
            focusControl(matterRow(m.id)?.querySelector('.pm-row-accept'));
          }
        });
        right.append(accept);
      }
    } else if (m.updatedAt) {
      right.append(el('span', 'pm-row-time', formatClock(m.updatedAt)));
    }

    const moreBtn = el('button', 'pm-row-more-btn');
    moreBtn.type = 'button';
    moreBtn.setAttribute('aria-label', `更多操作：${m.title}`);
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', String(isMenuOpen));
    moreBtn.append(svgIcon('more', 13));
    moreBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      setMatterMenu(isMenuOpen ? null : { zone: 'row', matterId: m.id });
      if (!isMenuOpen) {
        const menu = sidebar.querySelector('.pm-menu');
        menu?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        menu?.querySelector('.pm-menu-item')?.focus({ preventScroll: true });
      }
    });
    right.append(moreBtn);

    row.append(iconWrap, main, right);
    if (isMenuOpen) right.append(buildMatterMenu(m, 'row'));
    return row;
  }

  function renderTopbarBadge() {
    if (typeof document === 'undefined' || !document.defaultView || !sidebar?.isConnected) return;
    const radarAttn = countAttention(state.matters.filter(isRadarMatter));
    if (toggleBadge) {
      toggleBadge.hidden = radarAttn <= 0;
      if (radarAttn > 0) toggleBadge.textContent = String(radarAttn);
    }
    // Existing project dependencies may still point to an inquiry.
    const matterById = new Map(state.matters.map(m => [m.id, m]));
    const upstreamBlockedProjects = state.projects.filter(p => (
      Array.isArray(p.upstreamDeps)
      && p.upstreamDeps.some(depId => {
        const dep = matterById.get(depId);
        return dep && dep.status !== 'done';
      })
    )).length;
    const hubAttn = state.matters.filter(m =>
      m.kind !== 'inquiry' && (m.status === 'attention' || m.status === 'blocked')
    ).length + upstreamBlockedProjects;
    for (const badge of document.querySelectorAll('#nav-projects-badge, [data-projects-nav-badge]')) {
      badge.hidden = hubAttn <= 0;
      badge.textContent = String(hubAttn);
    }
  }

  function captureListPosition() {
    const list = sidebar.querySelector('.pm-side-scroll');
    if (!list || sidebar.querySelector('.pm-proj-tab.active')?.dataset.projectTab !== state.activeProjectTab ||
        sidebar.querySelector('.pm-only-attn-btn')?.classList.contains('active') !== state.onlyAttention) return;

    const top = list.scrollTop;
    const bounds = list.getBoundingClientRect();
    const visible = [];
    const active = document.activeElement;
    const inSheet = sheetOverlay.contains(active);
    let focusedIndex = 0;
    if (bounds.bottom > bounds.top) {
      for (const row of list.querySelectorAll('.pm-matter-row')) {
        if (row.closest('details:not([open])')) continue;
        const rect = row.getBoundingClientRect();
        if (rect.top >= bounds.bottom) break;
        if (rect.bottom <= bounds.top || rect.bottom <= rect.top) continue;
        if (row.contains(active) || (inSheet && row.classList.contains('selected'))) focusedIndex = visible.length;
        visible.push({ id: row.dataset.matterId, offset: rect.top - bounds.top });
      }
    }
    // Prefer the focused row, then those following it, then the closest preceding row.
    const anchors = visible.slice(focusedIndex).concat(visible.slice(0, focusedIndex).reverse());
    return next => {
      next.scrollTop = top;
      if (!anchors.length) return;
      const rows = new Map([...next.querySelectorAll('.pm-matter-row')].map(row => [row.dataset.matterId, row]));
      for (const { id, offset } of anchors) {
        const row = rows.get(id);
        if (!row || row.closest('details:not([open])')) continue;
        const delta = row.getBoundingClientRect().top - next.getBoundingClientRect().top - offset;
        if (delta) next.scrollTop = Math.max(0, next.scrollTop + delta);
        break;
      }
    };
  }

  function updateProjectArrows(strip) {
    const prev = strip.previousElementSibling, next = strip.nextElementSibling;
    prev.setAttribute('aria-disabled', String(strip.scrollLeft <= 0));
    next.setAttribute('aria-disabled', String(strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 0.5));
  }

  function measureProjectTabs() {
    const strip = sidebar.querySelector('.pm-project-tabs-scroll');
    if (!strip) return;
    const prev = strip.previousElementSibling, next = strip.nextElementSibling;
    // Measure against the space without arrows, so they can disappear on resize.
    const arrows = prev.hidden ? 0 : prev.offsetWidth + next.offsetWidth + 2 * (parseFloat(getComputedStyle(strip.parentElement).columnGap) || 0);
    const overflow = strip.clientWidth > 0 && strip.scrollWidth > strip.clientWidth + arrows;
    if (!overflow && [prev, next].includes(document.activeElement)) focusControl(strip.querySelector('.active'));
    prev.hidden = next.hidden = !overflow;
    updateProjectArrows(strip);
  }

  const tabsObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(measureProjectTabs) : null;
  window.addEventListener('resize', measureProjectTabs);

  function revealProjectTab(tab) {
    const strip = tab.parentElement;
    const bounds = strip.getBoundingClientRect(), rect = tab.getBoundingClientRect();
    const left = rect.left - bounds.left, right = rect.right - bounds.right;
    if (left < 0 && right < 0) strip.scrollLeft += Math.max(left, right);
    if (left > 0 && right > 0) strip.scrollLeft += Math.min(left, right);
    updateProjectArrows(strip);
  }

  function projectArrow(strip, direction, label) {
    const button = el('button', 'pm-icon-btn pm-tabs-scroll-btn');
    button.type = 'button';
    button.hidden = true;
    button.id = direction < 0 ? 'pm-project-prev-btn' : 'pm-project-next-btn';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-controls', strip.id);
    button.append(svgIcon('chevron'));
    button.addEventListener('click', () => {
      const target = strip.scrollLeft + direction * strip.clientWidth * 0.8;
      strip.scrollLeft = Math.max(0, Math.min(strip.scrollWidth - strip.clientWidth, target));
      updateProjectArrows(strip);
    });
    return button;
  }

  function navigateProjectTabs(event) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229 ||
        !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...event.currentTarget.querySelectorAll('[data-project-tab]')];
    const index = tabs.indexOf(event.target.closest('[data-project-tab]'));
    if (index < 0) return;
    event.preventDefault();
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
      (index + step + tabs.length) % tabs.length;
    selectProjectTab(tabs[next].dataset.projectTab);
  }

  function renderSidebar() {
    if (typeof document === 'undefined' || !document.defaultView || !sidebar?.isConnected) return;
    if (!jarvis.state?.projectsMatters) return;

    const restoreFocus = captureSidebarFocus();
    const restoreList = captureListPosition();
    const scrollLeft = sidebar.querySelector('.pm-project-tabs-scroll')?.scrollLeft || 0;
    tabsObserver?.disconnect();
    const root = el('div', 'pm-sidebar-root');

    // Layer 1 Bar
    const l1 = el('div', 'pm-layer1');
    const l1Tabs = el('div', 'pm-layer1-tabs');
    for (const [key, label] of [['projects', '跟进'], ['ops', '运营']]) {
      const btn = el('button', `pm-layer1-btn${state.layer1 === key ? ' active' : ''}`, label);
      btn.type = 'button';
      btn.id = `pm-tab-${key}`;
      btn.addEventListener('click', () => {
        state.layer1 = key;
        setMatterMenu(null);
      });
      l1Tabs.append(btn);
    }

    const l1Acts = el('div', 'pm-layer1-actions');
    const radarMattersAll = state.matters.filter(isRadarMatter);
    const attnTotal = countAttention(radarMattersAll);
    if (state.layer1 === 'projects') {
      const onlyBtn = el('button', `pm-only-attn-btn${state.onlyAttention ? ' active' : ''}`);
      onlyBtn.type = 'button';
      onlyBtn.id = 'pm-only-attention-btn';
      onlyBtn.setAttribute('aria-pressed', String(state.onlyAttention));
      if (attnTotal > 0) onlyBtn.append(el('span', 'pm-attn-dot'));
      onlyBtn.append(el('span', '', state.onlyAttention ? '只看需要我 ✓' : (attnTotal > 0 ? `待我处理 ${attnTotal}` : '待我处理')));
      onlyBtn.addEventListener('click', () => {
        state.onlyAttention = !state.onlyAttention;
        renderSidebar();
      });
      l1Acts.append(onlyBtn);
    }

    const refBtn = el('button', 'pm-icon-btn');
    refBtn.type = 'button';
    refBtn.id = 'pm-refresh-btn';
    refBtn.title = '刷新跟进与事项';
    refBtn.setAttribute('aria-label', '刷新跟进与事项');
    refBtn.append(svgIcon('refresh', 13));
    refBtn.addEventListener('click', () => refresh({ force: true }));

    const closeBtn = el('button', 'pm-icon-btn');
    closeBtn.type = 'button';
    closeBtn.id = 'context-close';
    closeBtn.setAttribute('aria-label', '收起右侧跟进栏');
    closeBtn.textContent = '×';
    closeBtn.style.fontSize = '19px';
    closeBtn.addEventListener('click', () => window.jarvisLayout?.setOverview?.(false));

    l1Acts.append(refBtn, closeBtn);
    l1.append(l1Tabs, l1Acts);
    root.append(l1);

    if (state.layer1 === 'ops') {
      const scroller = el('div', 'pm-side-scroll');
      scroller.tabIndex = -1;
      const box = el('div', 'pm-empty-box');
      box.append(el('div', 'pm-empty-title', '运营板块暂未开放'));
      box.append(el('div', 'pm-empty-desc', '请先到「跟进」查看事项进度和需要你决定的事。'));
      scroller.append(box);
      root.append(scroller);
      sidebar.replaceChildren(root);
      sidebar.removeAttribute('aria-labelledby');
      sidebar.setAttribute('aria-label', '跟进与事项');
      restoreFocus?.();
      return;
    }

    // Layer 2: Project Tabs (SJ / dispatched projects only; external/plan items live in 项目管理)
    const tabsBar = el('div', 'pm-project-tabs-bar');
    const tabsScroll = el('div', 'pm-project-tabs-scroll');
    tabsScroll.id = 'pm-project-tabs-scroll';
    tabsScroll.setAttribute('role', 'tablist');
    tabsScroll.setAttribute('aria-label', '切换项目');
    tabsScroll.addEventListener('keydown', navigateProjectTabs);
    tabsScroll.addEventListener('scroll', () => updateProjectArrows(tabsScroll), { passive: true });
    const radarProjects = state.projects.filter(isRadarProject);
    const unassignedCount = mattersForTab('unassigned').length;
    const tabItems = [
      { key: 'all', name: '全部', attn: countAttention(radarMattersAll) },
      ...radarProjects.map(p => ({ key: p.id, name: p.name, attn: countAttention(mattersForTab(p.id)) })),
      ...((unassignedCount > 0 || state.activeProjectTab === 'unassigned') ? [{ key: 'unassigned', name: '待归类', attn: countAttention(mattersForTab('unassigned')) }] : []),
    ];
    for (const tab of tabItems) {
      const tBtn = el('button', `pm-proj-tab${state.activeProjectTab === tab.key ? ' active' : ''}`);
      tBtn.type = 'button';
      tBtn.setAttribute('data-project-tab', tab.key);
      tBtn.id = `pm-project-tab-${tab.key}`;
      tBtn.setAttribute('role', 'tab');
      tBtn.setAttribute('aria-controls', 'pm-project-matters-list');
      tBtn.setAttribute('aria-selected', String(state.activeProjectTab === tab.key));
      tBtn.tabIndex = state.activeProjectTab === tab.key ? 0 : -1;
      tBtn.append(el('span', '', tab.name));
      if (tab.attn > 0) tBtn.append(el('span', 'pm-tab-badge has-attention', String(tab.attn)));
      tBtn.addEventListener('click', () => selectProjectTab(tab.key));
      tabsScroll.append(tBtn);
    }

    const addBtn = el('button', `pm-proj-add-btn${state.showCreateProject ? ' active' : ''}`);
    addBtn.type = 'button';
    addBtn.id = 'pm-add-project-btn';
    addBtn.title = '新建项目';
    addBtn.setAttribute('aria-label', '新建项目');
    addBtn.append(svgIcon('plus', 13));
    addBtn.addEventListener('click', () => {
      state.showCreateProject = !state.showCreateProject;
      state.showProjectSettings = false;
      state.editProjDraft = null;
      state.newProjDraft = state.showCreateProject ? { name: '', defaultOrgId: '', guardrails: '' } : null;
      renderSidebar();
    });
    tabsBar.append(projectArrow(tabsScroll, -1, '查看前面的项目'), tabsScroll,
      projectArrow(tabsScroll, 1, '查看后面的项目'), addBtn);
    root.append(tabsBar);

    // Inline Create Project Drawer
    if (state.showCreateProject) {
      if (!state.newProjDraft) state.newProjDraft = { name: '', defaultOrgId: '', guardrails: '' };
      const npDraft = state.newProjDraft;
      const form = el('form', 'pm-inline-drawer');
      form.id = 'pm-create-project-form';
      form.append(el('span', 'pm-form-label', '新建项目'));

      const nameInput = document.createElement('input');
      nameInput.id = 'pm-new-proj-name';
      nameInput.className = 'pm-input';
      nameInput.placeholder = '项目名称（例如春季计划）';
      nameInput.maxLength = 32;
      nameInput.value = npDraft.name;
      nameInput.addEventListener('input', () => { npDraft.name = nameInput.value; });

      const orgSelect = document.createElement('select');
      orgSelect.id = 'pm-new-proj-org';
      orgSelect.className = 'pm-select';
      orgSelect.append(el('option', '', '不指定默认部门'));
      orgSelect.firstChild.value = '';
      for (const org of state.organizations) {
        const opt = el('option', '', org.name);
        opt.value = org.id;
        orgSelect.append(opt);
      }
      orgSelect.value = npDraft.defaultOrgId;
      orgSelect.addEventListener('change', () => { npDraft.defaultOrgId = orgSelect.value; });

      const guardInput = document.createElement('textarea');
      guardInput.id = 'pm-new-proj-guard';
      guardInput.className = 'pm-textarea';
      guardInput.placeholder = '长期注意事项（可选，如：不合并 main、不发布）';
      guardInput.value = npDraft.guardrails;
      guardInput.addEventListener('input', () => { npDraft.guardrails = guardInput.value; });

      const acts = el('div', 'pm-form-actions');
      const cancelBtn = el('button', 'pm-btn-ghost', '取消');
      cancelBtn.type = 'button';
      cancelBtn.id = 'pm-cancel-new-proj-btn';
      cancelBtn.addEventListener('click', () => { state.showCreateProject = false; state.newProjDraft = null; renderSidebar(); });
      const submitBtn = el('button', 'pm-btn-solid', '创建项目');
      submitBtn.type = 'submit';
      submitBtn.id = 'pm-submit-new-proj-btn';
      submitBtn.disabled = state.saving;
      acts.append(cancelBtn, submitBtn);

      form.append(nameInput, orgSelect, guardInput);
      const editor = npDraft.editor ??= workspace?.projectEditor();
      if (editor) { editor.sync(); form.append(editor.card); }
      form.append(acts);
      form.addEventListener('submit', async ev => {
        ev.preventDefault();
        const name = nameInput.value.trim();
        if (!name) { showToast('项目名称不能为空'); nameInput.focus(); return; }
        if (editor && !editor.valid()) return;
        const clientId = `proj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const res = await sendMutation('/api/projects-matters/projects', {
          action: 'create',
          id: clientId,
          name,
          defaultOrgId: orgSelect.value || null,
          guardrails: guardInput.value.trim(),
          ...editor?.payload(),
        });
        if (res.ok) {
          const created = res.data?.projects?.find(p => p.id === clientId);
          state.showCreateProject = false;
          state.newProjDraft = null;
          if (created) selectProjectTab(created.id, { moveFocus: sidebar.contains(document.activeElement) });
          showToast(`已创建项目「${name}」`);
        }
      });
      root.append(form);
    }

    // Active Project Meta Strip + Settings Drawer
    const activeProj = getProject(state.activeProjectTab);
    if (activeProj) {
      const strip = el('div', 'pm-proj-strip');
      const orgObj = activeProj.defaultOrgId ? state.organizations.find(o => o.id === activeProj.defaultOrgId) : null;
      const summary = [
        orgObj ? `默认负责部门：${orgObj.name}` : (activeProj.defaultOrgId ? `默认负责部门：${activeProj.defaultOrgId}` : ''),
        activeProj.guardrails || '',
      ].filter(Boolean).join(' · ') || '可在设置里选择默认负责部门、填写长期注意事项';
      strip.append(el('span', 'pm-proj-strip-meta', summary));
      const setBtn = el('button', 'pm-text-btn', state.showProjectSettings ? '收起设置' : '设置');
      setBtn.type = 'button';
      setBtn.id = 'pm-proj-settings-btn';
      setBtn.addEventListener('click', () => {
        state.showProjectSettings = !state.showProjectSettings;
        state.showCreateProject = false;
        state.newProjDraft = null;
        state.editProjDraft = state.showProjectSettings
          ? { original: activeProj, projectId: activeProj.id, name: activeProj.name, defaultOrgId: activeProj.defaultOrgId || '', guardrails: activeProj.guardrails || '' }
          : null;
        renderSidebar();
      });
      strip.append(setBtn);
      root.append(strip);

      if (state.showProjectSettings) {
        if (!state.editProjDraft || state.editProjDraft.projectId !== activeProj.id) {
          state.editProjDraft = { original: activeProj, projectId: activeProj.id, name: activeProj.name, defaultOrgId: activeProj.defaultOrgId || '', guardrails: activeProj.guardrails || '' };
        }
        const epDraft = state.editProjDraft;
        const sForm = el('form', 'pm-inline-drawer');
        sForm.id = 'pm-edit-project-form';
        sForm.append(el('span', 'pm-form-label', `设置项目「${activeProj.name}」`));
        if (window.projectHubUI?.hasProjectVerification?.(activeProj.id) && activeProj.mode !== 'external' && window.projectHubUI?.openModelTest) {
          const configure = el('button', 'pm-btn-ghost primary-tint', '测试环境 · 真实模型验证');
          configure.type = 'button';
          configure.id = 'pm-project-model-test';
          configure.addEventListener('click', () => window.projectHubUI.openModelTest(activeProj.id));
          sForm.append(configure);
        }

        const pName = document.createElement('input');
        pName.id = 'pm-edit-proj-name';
        pName.className = 'pm-input';
        pName.value = epDraft.name;
        pName.addEventListener('input', () => { epDraft.name = pName.value; });

        const pOrg = document.createElement('select');
        pOrg.id = 'pm-edit-proj-org';
        pOrg.className = 'pm-select';
        pOrg.append(el('option', '', '不指定默认部门'));
        pOrg.firstChild.value = '';
        for (const org of state.organizations) {
          const opt = el('option', '', org.name);
          opt.value = org.id;
          pOrg.append(opt);
        }
        pOrg.value = epDraft.defaultOrgId;
        pOrg.addEventListener('change', () => { epDraft.defaultOrgId = pOrg.value; });

        const pGuard = document.createElement('textarea');
        pGuard.id = 'pm-edit-proj-guard';
        pGuard.className = 'pm-textarea';
        pGuard.value = epDraft.guardrails;
        pGuard.placeholder = '长期注意事项';
        pGuard.addEventListener('input', () => { epDraft.guardrails = pGuard.value; });

        const acts = el('div', 'pm-form-actions');
        const delBtn = el('button', 'pm-text-btn danger', '删除项目');
        delBtn.type = 'button';
        delBtn.id = 'pm-delete-proj-btn';
        delBtn.disabled = state.saving;
        delBtn.addEventListener('click', async () => {
          const res = await sendMutation('/api/projects-matters/projects', { action: 'delete', id: activeProj.id }, epDraft.original);
          if (res.ok) {
            state.showProjectSettings = false;
            state.editProjDraft = null;
            showToast(`已删除项目「${activeProj.name}」，相关事项已移到「待归类」`);
          }
        });
        const saveBtn = el('button', 'pm-btn-solid', '保存');
        saveBtn.type = 'submit';
        saveBtn.id = 'pm-save-proj-btn';
        saveBtn.disabled = state.saving;
        acts.append(delBtn, saveBtn);
        sForm.append(pName, pOrg, pGuard);
        const editor = epDraft.editor ??= workspace?.projectEditor(epDraft.original);
        if (editor) { editor.sync(); sForm.append(editor.card); }
        sForm.append(acts);
        sForm.addEventListener('submit', async ev => {
          ev.preventDefault();
          const nm = pName.value.trim();
          if (!nm) { showToast('项目名称不能为空'); pName.focus(); return; }
          if (editor && !editor.valid()) return;
          const res = await sendMutation('/api/projects-matters/projects', {
            action: 'update',
            id: activeProj.id,
            name: nm,
            defaultOrgId: pOrg.value || null,
            guardrails: pGuard.value.trim(),
            ...editor?.payload(),
          }, epDraft.original);
          if (res.ok) {
            state.showProjectSettings = false;
            state.editProjDraft = null;
            const updatedProj = getProject(activeProj.id);
            if (updatedProj) jarvis.contextTags?.setProjectContext?.(updatedProj);
            renderSidebar();
            showToast('已更新项目设置');
          }
        });
        root.append(sForm);
      }
    }

    if (state.error) {
      const errNode = el('p', 'pm-radar-status', state.error);
      root.append(errNode);
    }

    const scroller = el('div', 'pm-side-scroll');
    scroller.id = 'pm-project-matters-list';
    scroller.tabIndex = -1;
    scroller.setAttribute('role', 'tabpanel');
    scroller.setAttribute('aria-labelledby', `pm-project-tab-${state.activeProjectTab}`);
    const filtered = sortedMatters(mattersForTab(state.activeProjectTab));
    const attnMatters = filtered.filter(m => m.status === 'attention');
    const activeMatters = filtered.filter(m => m.status === 'active' || m.status === 'blocked');
    const pausedMatters = filtered.filter(m => m.status === 'paused');
    const endedMatters = filtered.filter(m => ENDED_STATUSES.includes(m.status));
    const showProjTag = state.activeProjectTab === 'all';

    if (!state.loaded && state.loading) {
      const empty = el('div', 'pm-empty-box');
      empty.append(el('div', 'pm-empty-title', '正在读取项目与事项…'));
      scroller.append(empty);
    } else if (!filtered.length) {
      const empty = el('div', 'pm-empty-box');
      empty.append(el('div', 'pm-empty-title', '当前暂无事项'));
      empty.append(el('div', 'pm-empty-desc', '在对话中交给贾维斯的事项会自动同步到这里。也可以点右上角的「+」新建项目。'));
      scroller.append(empty);
    } else {
      if (attnMatters.length) {
        const sec = document.createElement('section');
        sec.setAttribute('data-section', 'attention');
        const headRow = el('div', 'pm-section-head');
        const t = el('div', 'pm-section-title');
        t.append(el('span', 'pm-dot attention'), el('span', '', `需要我 · ${attnMatters.length}`));
        headRow.append(t);
        sec.append(headRow);
        const list = el('div', 'pm-matter-group');
        for (const m of attnMatters) list.append(buildMatterRow(m, showProjTag));
        sec.append(list);
        scroller.append(sec);
      }

      if (!state.onlyAttention && activeMatters.length) {
        const sec = document.createElement('section');
        sec.setAttribute('data-section', 'active');
        const headRow = el('div', 'pm-section-head');
        const t = el('div', 'pm-section-title');
        t.append(el('span', 'pm-dot active'), el('span', '', `推进中 · ${activeMatters.length}`));
        headRow.append(t);
        sec.append(headRow);
        const list = el('div', 'pm-matter-group');
        for (const m of activeMatters) list.append(buildMatterRow(m, showProjTag));
        sec.append(list);
        scroller.append(sec);
      }

      if (state.onlyAttention && !attnMatters.length) {
        const empty = el('div', 'pm-empty-box');
        empty.append(el('div', 'pm-empty-title', '暂无需要你处理的事项'));
        empty.append(el('div', 'pm-empty-desc', '关闭「只看需要我」即可查看进行中的事项。'));
        scroller.append(empty);
      }

      if (!state.onlyAttention && pausedMatters.length) {
        const det = document.createElement('details');
        det.className = 'pm-collapsed-group';
        det.setAttribute('data-section', 'paused');
        det.open = state.pausedExpanded;
        det.addEventListener('toggle', () => { state.pausedExpanded = det.open; });
        const sum = document.createElement('summary');
        sum.className = 'pm-collapsed-summary';
        const chev = el('span', 'pm-chevron');
        chev.append(svgIcon('chevron', 12));
        sum.append(chev, document.createTextNode(`已暂停 · ${pausedMatters.length}`));
        const body = el('div', 'pm-collapsed-body');
        for (const m of pausedMatters) body.append(buildMatterRow(m, showProjTag));
        det.append(sum, body);
        scroller.append(det);
      }

      if (!state.onlyAttention && endedMatters.length) {
        const det = document.createElement('details');
        det.className = 'pm-collapsed-group';
        det.setAttribute('data-section', 'ended');
        det.open = state.endedExpanded;
        det.addEventListener('toggle', () => { state.endedExpanded = det.open; });
        const sum = document.createElement('summary');
        sum.className = 'pm-collapsed-summary';
        const chev = el('span', 'pm-chevron');
        chev.append(svgIcon('chevron', 12));
        sum.append(chev, document.createTextNode(`已结束 · ${endedMatters.length}`));
        const body = el('div', 'pm-collapsed-body');
        for (const m of endedMatters) body.append(buildMatterRow(m, showProjTag));
        det.append(sum, body);
        scroller.append(det);
      }
    }

    root.append(scroller);
    if (workspace) root.append(workspace.cleanup);
    sidebar.replaceChildren(root);
    measureProjectTabs();
    tabsScroll.scrollLeft = scrollLeft;
    updateProjectArrows(tabsScroll);
    tabsObserver?.observe(tabsScroll);
    restoreList?.(scroller);
    if (state.openMenuScope?.zone === 'row') {
      if (scroller.querySelector('.pm-menu')) {
        positionRowMenu();
        scroller.addEventListener('scroll', positionRowMenu, { passive: true });
      } else {
        state.openMenuScope = null;
      }
    }
    sidebar.removeAttribute('aria-labelledby');
    sidebar.setAttribute('aria-label', '跟进与事项');
    restoreFocus?.();
  }

  function renderAll() {
    renderSidebar();
    renderSheet();
  }

  function mattersForWorkRefs(refs) {
    if (!refs.size) return [];
    return state.matters.filter(m => refs.has(m.activeWorkRef) || m.workRefs?.some(ref => refs.has(ref)));
  }

  function isSharedWorkRef(ref) {
    return Boolean(ref) && mattersForWorkRefs(new Set([ref])).filter(m => !ENDED_STATUSES.includes(m.status)).length > 1;
  }

  function hasInheritedBatchLink(turn, work) {
    if (!turn.matterId && !turn.matterSummary?.id) return false;
    // Older continuations retained the per-matter scopes but not the selected tags.
    if (work.some(r => Array.isArray(r?.requirementScopes) && r.requirementScopes.length > 1)) return true;
    const receipts = work.filter(r => r?.operation === 'new' && r.workRef);
    if (!receipts.length) return false;
    const tagged = new Set((turn.contextTagIds || []).filter(id => typeof id === 'string' && id.startsWith('matter:'))
      .map(id => id.slice('matter:'.length)));
    for (const tag of turn.contextTags || []) if (tag?.kind === 'matter' && tag.matterId) tagged.add(tag.matterId);
    return tagged.size > 1 && receipts.some(r =>
      mattersForWorkRefs(new Set([r.workRef])).filter(m => tagged.has(m.id)).length > 1);
  }

  function findMatterForTurn(turn) {
    if (!turn) return null;
    // Older batch turns inherited the first selected matter's ID and summary.
    // Resolve those turns by their actual work references instead.
    const work = [turn.work, turn.workRefs, turn.gatewayReceipts].flat().filter(Boolean);
    const batch = hasInheritedBatchLink(turn, work);
    if (!batch && typeof turn.matterId === 'string' && turn.matterId) return getMatter(turn.matterId);
    const refs = new Set([
      turn.workRef,
      ...work.map(r => (typeof r === 'string' ? r : r?.workRef)),
    ].filter(Boolean));
    const matches = mattersForWorkRefs(refs);
    const open = matches.filter(m => !ENDED_STATUSES.includes(m.status));
    // Chat uses the returned record for one-click acceptance. A summary of
    // the first item in a batch cannot resolve multiple open owners.
    if (open.length > 1) return null;
    const summary = !batch && turn.matterSummary?.id && getMatter(turn.matterSummary.id);
    return summary || open[0] || matches[0] || null;
  }

  function anotherDialogOpen() {
    return window.projectHubUI?.isActive?.() || document.querySelector('#context-tags-modal:not([hidden]), dialog[open]');
  }

  function tabInSheet(event) {
    const sheet = sheetOverlay.querySelector('.pm-matter-sheet');
    if (!sheet) return;
    event.preventDefault();
    const controls = [...sheet.querySelectorAll('button, a[href], summary, input, select, textarea, [tabindex], [contenteditable]')]
      .filter(node => {
        if (!available(node) || (node.tabIndex < 0 && !(node.isContentEditable && !node.hasAttribute('tabindex')))) return false;
        if (node.checkVisibility) return node.checkVisibility({ visibilityProperty: true });
        if (getComputedStyle(node).visibility === 'hidden') return false;
        for (let parent = node; parent !== sheet; parent = parent.parentElement) {
          if (getComputedStyle(parent).display === 'none') return false;
        }
        return true;
      });
    const index = controls.indexOf(document.activeElement);
    const next = event.shiftKey ? (index <= 0 ? controls.length - 1 : index - 1)
      : (index + 1) % controls.length;
    (controls[next] || sheet).focus();
  }

  // The chat can finish a reply and try to focus its input while details are open.
  conversationEl.addEventListener('focusin', event => {
    if (sheetOverlay.hidden || sheetOverlay.contains(event.target) || anotherDialogOpen()) return;
    if (sheetOverlay.contains(event.relatedTarget) && focusControl(event.relatedTarget)) return;
    focusControl(byId('pm-inline-close-btn') || byId('pm-sheet-back-btn'));
  });

  // layout.js handles the sheet and sidebar on bubbling. Consume only the
  // uppermost open layer here, including when the user is editing a title.
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || !['Tab', 'Escape'].includes(event.key) || anotherDialogOpen()) return;
    if (event.key === 'Tab') {
      if (!sheetOverlay.hidden && !event.altKey && !event.ctrlKey && !event.metaKey) tabInSheet(event);
      return;
    }
    if (event.isComposing || event.keyCode === 229 || byId('conversation-menu')?.open ||
        (!state.openMenuScope && !state.stageInlineMode && !state.stageEditing)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (state.openMenuScope) dismissMatterMenu(state.openMenuScope);
    else if (state.stageInlineMode) closeInlineAction();
    else closeEditStrip();
  }, { capture: true });

  function editingText(node) {
    return node?.isContentEditable || node?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
  }

  document.addEventListener('keydown', event => {
    const confirm = event.key === 'Enter' && (event.metaKey || event.ctrlKey);
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.shiftKey ||
        (!confirm && !/^[1-5]$/.test(event.key)) || anotherDialogOpen()) return;
    if (state.openMenuScope || state.stageInlineMode || state.stageEditing || byId('conversation-menu')?.open ||
        sheetOverlay.querySelector('.pm-menu') || sidebar.querySelector('.pm-menu')) {
      if (confirm) event.preventDefault();
      return;
    }
    const m = renderedMatter;
    const action = quickAction(m);
    if (!action || !sheetOverlay.contains(document.activeElement) || editingText(document.activeElement) || editingText(event.target)) return;
    if (confirm) {
      event.preventDefault();
      if (event.repeat) return;
      if (action === 'accept') acceptDoneOnMatter(m);
      else selectedOptionButton()?.click();
    } else if (action === 'choose' && !event.metaKey && !event.ctrlKey) {
      const idx = Number(event.key) - 1;
      if (idx < m.options.length) {
        event.preventDefault();
        selectMatterOption(m, idx);
      }
    }
  });

  function liveBindingKey(binding) {
    return binding?.conversationId
      ? JSON.stringify([binding.conversationId, binding.generation, binding.dshSessionId]) : '';
  }

  function liveLine(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  }

  function liveExcerpt(text) {
    const chars = Array.from(text);
    return chars.length > 48 ? chars.slice(0, 47).join('').trimEnd() + '…' : text;
  }

  // Match the next backtick run of exactly the same length, as chat does.
  // Preserve offsets and line breaks in the copy used for structural checks.
  function maskLiveInlineCode(source) {
    if (!source.includes('`') || !source.includes('<')) return source;
    const runs = [...source.matchAll(/`+/g)];
    const next = new Map(), closes = new Map();
    for (let i = runs.length - 1; i >= 0; i--) {
      const { index, 0: run } = runs[i];
      if (next.has(run.length)) closes.set(index, next.get(run.length));
      next.set(run.length, index + run.length);
    }
    // A tick in a link or bold text cannot open a span in the text after it.
    const inline = /`+|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^\s)]+\)/g;
    let syntax = '', offset = 0, match;
    while ((match = inline.exec(source))) {
      const end = closes.get(match.index);
      if (!end && !match[0].startsWith('**')) continue;
      syntax += source.slice(offset, match.index);
      if (end) {
        syntax += source.slice(match.index, end).replace(/[^\n]/g, 'x');
        inline.lastIndex = end;
      } else {
        syntax += '**' + maskLiveInlineCode(match[0].slice(2, -2)) + '**';
      }
      offset = inline.lastIndex;
    }
    return syntax + source.slice(offset);
  }

  function visibleLiveSummary(summary) {
    const possibleDirective = /(?:`{3}|~{3})[^\S\r\n\u2028\u2029]*j/i;
    if (!possibleDirective.test(summary)) return summary;
    // Use the chat parser for nested Markdown, including literal examples.
    if (jarvis.taskReportView) {
      const { preview, body } = jarvis.taskReportView(summary);
      const text = [preview, ...Array.from(body.children, node => node.textContent)].join('\n');
      // A details opener following prose can be literal in a report. Recheck
      // the original boundaries if it left a directive in the progress text.
      if (!possibleDirective.test(text) || !/<\/?(?:details(?:\s+open)?|summary)>/i.test(text)) return text;
    }

    // Progress can arrive before chat loads. Match fence lengths and quote
    // depth before flattening lines, and withhold unfinished private blocks.
    const lines = summary.split(/\r\n?|[\n\u2028\u2029]/), visible = [];
    const prefix = /[\p{Zs}\t\uFEFF]*(?:(>)|(?:[-*+]|\d+[.)])[\p{Zs}\t\uFEFF]+)/uy;
    const names = ['jarvis-actions', 'jarvis-matter'];
    function skipPrefix(line, start, quotesOnly = false) {
      let depth = 0, offset = start, part;
      prefix.lastIndex = start;
      while ((part = prefix.exec(line))) {
        if (part[1]) depth++;
        else if (quotesOnly) break;
        offset = prefix.lastIndex;
      }
      return { depth, offset };
    }
    function fenceMarker(line, start, opening = true) {
      const nested = opening ? skipPrefix(line, start) : { offset: start, depth: 0 };
      const match = /^[\p{Zs}\t\uFEFF]*(`{3,}|~{3,})(.*)$/u.exec(line.slice(nested.offset));
      if (!match || (match[1][0] === '`' && match[2].includes('`'))) return null;
      return { run: match[1], info: match[2].trim().toLowerCase(), nestedQuotes: nested.depth };
    }
    // Inline code may span lines in a paragraph. A new block or quote depth
    // must not pair unrelated runs on either side of a real fence.
    const tagLines = lines.slice();
    if (summary.includes('<') && summary.includes('`')) {
      let start = 0, depth = 0;
      function finishParagraph(end) {
        if (start === end) return;
        const paragraph = lines.slice(start, end).join('\n');
        const syntax = maskLiveInlineCode(paragraph);
        if (syntax !== paragraph) {
          syntax.split('\n').forEach((line, index) => { tagLines[start + index] = line; });
        }
        start = end;
      }
      for (const [index, line] of lines.entries()) {
        const quote = skipPrefix(line, 0, true);
        const body = line.slice(quote.offset);
        const isolated = /^\s*(?:$|#{1,6}\s|[-*+]\s|\d+[.)]\s|:::|(?:-{3,}|\*{3,})\s*$)/.test(body) ||
          fenceMarker(line, quote.offset);
        if (isolated || quote.depth !== depth) finishParagraph(index);
        if (isolated) finishParagraph(index + 1);
        depth = quote.depth;
      }
      finishParagraph(lines.length);
    }
    const details = [];
    let block = null, inlineRun = '';
    for (const [index, line] of lines.entries()) {
      const quote = skipPrefix(line, 0, true);
      if (block && !block.hidden && quote.depth < block.outerDepth) block = null;
      if (block) {
        if (!block.hidden) visible.push(line);
        const end = fenceMarker(line, quote.offset, false);
        if (quote.depth <= block.depth && end?.run.startsWith(block.run) && !end.info) block = null;
        continue;
      }
      while (details.at(-1) > quote.depth) details.pop();
      let marker = fenceMarker(line, quote.offset);
      let keep = 0, boundary = false, outerDepth = quote.depth;
      if (!marker && line.includes('<')) {
        // A details body can start with a code block or a quote on the same line.
        const first = line.length - line.slice(quote.offset).trimStart().length;
        for (const tag of tagLines[index].matchAll(/<details(?:\s+open)?>|<\/details>|<\/?summary>/gi)) {
          const token = tag[0].toLowerCase();
          if (token.startsWith('<details')) {
            boundary = tag.index === first || details.at(-1) === quote.depth || (boundary && tag.index === keep);
            if (boundary) details.push(quote.depth);
          } else {
            boundary = token !== '<summary>' && details.at(-1) === quote.depth;
            if (boundary && token === '</details>') details.pop();
          }
          keep = tag.index + tag[0].length;
        }
        if (keep) {
          const body = skipPrefix(line, keep, true);
          outerDepth += body.depth;
          marker = fenceMarker(line, body.offset);
        }
      }
      if (marker) {
        const { info, run, nestedQuotes } = marker;
        const hidden = names.some(name => name === info || (index === lines.length - 1 && info && name.startsWith(info)));
        // A paired inline span after a tag can itself start with three ticks.
        // Always check private markers against the original text first.
        if (!hidden && keep && tagLines[index] !== line && !fenceMarker(tagLines[index], keep)) {
          visible.push(line);
          continue;
        }
        // A tag in prose does not start a literal block. Pair its bare closer
        // without allowing the intervening lines to conceal private records.
        const inlineEnd = inlineRun && !info && run.startsWith(inlineRun);
        inlineRun = '';
        if (keep && !boundary && !hidden) inlineRun = run;
        else if (!inlineEnd) block = { run, outerDepth, depth: outerDepth + nestedQuotes, hidden };
        if (hidden && keep) visible.push(line.slice(0, keep));
      }
      if (!block?.hidden) visible.push(line);
    }
    return visible.join('\n');
  }

  function liveStep(summary) {
    if (typeof summary !== 'string') return '';
    function stripDirectives(text) {
      let fence;
      return text.split(/\r\n?|[\n\u2028\u2029]/).filter(line => {
        if (!fence) fence = /^\s*(?:>\s*)*(`{3,}|~{3,})\s*(?:jarvis-actions|jarvis-matter)\b/i.exec(line)?.[1];
        else if (/^\s*(?:>\s*)*(`{3,}|~{3,})\s*$/.exec(line)?.[1].startsWith(fence)) { fence = null; return false; }
        return !fence;
      }).join('\n');
    }
    return liveLine(stripDirectives(visibleLiveSummary(stripDirectives(summary))
      .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
      .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1'))
      .replace(/[\x60*]|~~|__/g, '')
      .replace(/(^|\s)_([^_\n]+)_(?=\s|$)/g, '$1$2'));
  }

  function safeLogsUrl(url) {
    const controls = /[\u0000-\u001f\u007f-\u009f]/;
    if (typeof url !== 'string' || controls.test(url) || !/^(?:\/jarvis\/)?#logs(?:\?[^\s#<>"'\x60\\]*)?$/.test(url)) return null;
    try {
      // Check both literal and percent-encoded controls, but keep the original trace encoding.
      if (controls.test(decodeURIComponent(url))) return null;
    } catch {
      return null;
    }
    return url.slice(url.indexOf('#'));
  }

  function normalizeLiveTask(task, summary) {
    const { workRef, status, execution } = task;
    const names = new Set();
    for (const admission of Array.isArray(task.admissions) ? task.admissions : []) {
      const name = liveLine(admission?.name);
      if (name && LIVE_TASK_STATUSES.has(admission.status)) names.add(name);
    }
    const department = [...names].join(' · ') || liveLine(execution?.name)
      || (status === 'queued' || status === 'routing' ? '等待分配部门' : '集团中枢');
    const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
    const startedAt = [execution?.assignment?.startedAt, task.receivedAt, task.updatedAt].find(validTime) || null;
    return Object.freeze({
      workRef, status, statusLabel: liveLine(task.statusLabel), department, stepText: liveExcerpt(summary),
      startedAt, updatedAt: validTime(task.updatedAt) ? task.updatedAt : null,
      active: LIVE_TASK_STATUSES.has(status), logsUrl: safeLogsUrl(task.logs?.url),
    });
  }

  function liveElapsed(startedAt, prefix = '已用 ') {
    if (!startedAt) return '';
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000));
    const minutes = Math.floor(seconds / 60);
    return prefix + (minutes ? minutes + '分' + String(seconds % 60).padStart(2, '0') : seconds) + '秒';
  }

  function setupLiveProgress() {
    const composer = byId('composer'), thread = byId('thread');
    const strip = el('div', 'pm-live-strip');
    strip.id = 'pm-live-progress-strip';
    strip.hidden = true;
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-label', '当前任务进度');
    const dot = el('span', 'pm-live-dot');
    dot.setAttribute('aria-hidden', 'true');
    const department = el('span', 'pm-live-department');
    const title = el('span', 'pm-live-title');
    const step = el('span', 'pm-live-step');
    const elapsed = el('span', 'pm-live-elapsed');
    const elapsedPrefix = el('span', 'pm-live-long', '已用 ');
    const elapsedValue = document.createTextNode('');
    const more = el('button', 'pm-live-more');
    const count = el('span');
    more.append(count, el('span', 'pm-live-long', ' 项也在进行'));
    const details = el('button', 'pm-live-action');
    const logs = el('button', 'pm-live-action');
    const description = el('span', 'sr-only pm-live-description');
    description.id = 'pm-live-description';
    description.setAttribute('aria-live', 'polite');
    description.setAttribute('aria-atomic', 'true');
    for (const node of [strip, more, details, logs]) node.setAttribute('aria-describedby', description.id);
    for (const [button, label] of [[details, '事项'], [logs, '日志']]) {
      button.append(el('span', 'pm-live-long', '查看'), document.createTextNode(label));
    }
    more.type = details.type = logs.type = 'button';
    more.title = '切换到下一项';
    details.setAttribute('aria-haspopup', 'dialog');
    strip.append(dot, department, title, step, elapsed, description, details);
    if (composer?.parentElement === conversationEl) composer.parentElement.insertBefore(strip, composer);

    const progress = new Map(), livePollFailures = new Map();
    let scope = '', mattersConversationId = null, matters = new Map(), refs = new Set();
    let livePollTimer = null, livePollInFlight = null, livePollSeq = 0, elapsedTimer = null;
    let selectedRef = null, visible = [];
    const bindingKey = () => liveBindingKey(jarvis.state?.binding);
    const currentSnapshot = () => scope && scope === bindingKey() && mattersConversationId === jarvis.state?.binding?.conversationId;
    const canShow = () => strip.isConnected && sidebar.isConnected && document.visibilityState !== 'hidden'
      && !conversationEl.closest('[hidden]') && currentSnapshot();
    const confirmed = ref => livePollFailures.get(ref) >= 2 ? null : progress.get(ref)?.item;
    const get = ref => currentSnapshot() ? confirmed(ref) || null : null;

    more.addEventListener('click', () => {
      if (!canShow() || visible.length < 2) return;
      selectedRef = visible[(visible.findIndex(item => item.ref === strip.dataset.workRef) + 1) % visible.length].ref;
      render();
    });
    details.addEventListener('click', () => {
      if (canShow() && !strip.hidden) openMatter(strip.dataset.matterId, null, details);
    });
    logs.addEventListener('click', () => {
      const url = get(strip.dataset.workRef)?.logsUrl;
      if (canShow() && !strip.hidden && url) location.hash = url;
    });

    const anchorSelector = '.matter-anchor-bar[data-matter-id], .matter-anchor-bar[data-open-matter-id]';
    function updateAnchor(anchor) {
      const matter = matters.get(anchor.dataset.matterId || anchor.dataset.openMatterId);
      const item = get(matter?.activeWorkRef);
      let pill = anchor.querySelector('.matter-anchor-live');
      if (!item?.active || strip.hidden) {
        pill?.remove();
        return;
      }
      if (!pill) {
        pill = el('span', 'matter-anchor-live');
        anchor.insertBefore(pill, anchor.querySelector(':scope > .anchor-right'));
      }
      const text = [item.department, item.statusLabel, liveElapsed(item.startedAt)].filter(Boolean).join(' · ');
      if (pill.textContent !== text) pill.textContent = text;
      pill.title = text;
    }

    // Streaming and history renders can recreate cards between task reads. Watch only while live.
    const anchors = new MutationObserver(records => {
      for (const record of records) {
        if (record.target.matches(anchorSelector)) updateAnchor(record.target);
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches(anchorSelector)) updateAnchor(node);
          else node.querySelectorAll(anchorSelector).forEach(updateAnchor);
        }
      }
    });

    function showElapsed(startedAt) {
      elapsedValue.data = liveElapsed(startedAt, '');
      elapsed.hidden = !startedAt;
      if (startedAt && !elapsed.firstChild) elapsed.append(elapsedPrefix, elapsedValue);
      if (!startedAt) elapsed.replaceChildren();
      elapsed.title = elapsed.textContent;
    }

    function tick() {
      if (!currentSnapshot()) return reset();
      if (!canShow() || strip.hidden) return pause();
      showElapsed(confirmed(strip.dataset.workRef)?.startedAt);
      thread?.querySelectorAll('.matter-anchor-live').forEach(pill => updateAnchor(pill.parentElement));
    }

    function hide() {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
      anchors.disconnect();
      if (strip.hidden) return;
      const hadFocus = strip.contains(document.activeElement);
      strip.hidden = true;
      delete strip.dataset.workRef;
      delete strip.dataset.matterId;
      department.textContent = title.textContent = step.textContent = description.textContent = '';
      department.title = title.title = step.title = '';
      showElapsed(null);
      more.remove();
      logs.remove();
      thread?.querySelectorAll('.matter-anchor-live').forEach(pill => pill.remove());
      if (hadFocus && !focusControl(toggleBtn)) focusControl(byId('input'));
    }

    function render() {
      const latest = new Map();
      for (const matter of matters.values()) {
        const ref = matter.activeWorkRef, item = confirmed(ref);
        if (!item?.active) continue;
        const previous = latest.get(ref);
        if (!previous || (matter.updatedAt || '') > (previous.matter.updatedAt || '')) latest.set(ref, { ref, matter, item });
      }
      const time = ({ item, matter }) => Date.parse(item.updatedAt || item.startedAt || matter.updatedAt) || 0;
      visible = [...latest.values()].sort((a, b) => time(b) - time(a));
      if (!visible.some(entry => entry.ref === selectedRef)) selectedRef = null;
      if (!visible.length || !canShow()) return hide();
      const focused = document.activeElement;
      const index = Math.max(0, visible.findIndex(entry => entry.ref === selectedRef));
      const { ref, matter, item } = visible[index];
      strip.dataset.workRef = ref;
      strip.dataset.matterId = matter.id;
      department.textContent = department.title = item.department;
      title.textContent = title.title = liveLine(matter.title);
      step.title = [item.statusLabel, progress.get(ref).summary].filter(Boolean).join(' · ');
      const excerpt = liveExcerpt(step.title);
      const prefix = item.statusLabel + ' · ';
      if (item.stepText && item.statusLabel && excerpt.startsWith(prefix)) {
        step.replaceChildren(el('span', 'pm-live-long', prefix), excerpt.slice(prefix.length));
      } else step.textContent = excerpt;
      showElapsed(item.startedAt);
      const position = visible.length > 1 ? `当前第 ${index + 1} 项，共 ${visible.length} 项` : '';
      const text = [position, title.title, step.title, item.department].filter(Boolean).join('，');
      if (description.textContent !== text) description.textContent = text;
      if (visible.length > 1) {
        count.textContent = '+' + (visible.length - 1);
        more.title = `切换到下一项，${position}`;
        more.setAttribute('aria-label', more.title);
        if (!more.isConnected) strip.insertBefore(more, details);
      } else more.remove();
      if (!item.logsUrl) logs.remove();
      else if (!logs.isConnected) strip.append(logs);
      strip.hidden = false;
      if ((focused === more || focused === logs) && !focused.isConnected) focusControl(details);
      thread?.querySelectorAll(anchorSelector).forEach(updateAnchor);
      if (thread) anchors.observe(thread, { childList: true, subtree: true });
      if (!visible.some(entry => entry.item.startedAt)) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      } else if (elapsedTimer === null) elapsedTimer = setInterval(tick, 1000);
    }

    function stopPolling() {
      livePollSeq++;
      clearTimeout(livePollTimer);
      livePollTimer = null;
      livePollInFlight?.abort();
      livePollInFlight = null;
    }

    function pause() {
      stopPolling();
      hide();
    }

    function clearWork() {
      pause();
      pageVisibility.disconnect();
      selectedRef = null;
      visible = [];
      matters.clear();
      refs.clear();
      progress.clear();
      livePollFailures.clear();
    }

    function reset() {
      // Remember each switch even when the previous visit still has a read in flight.
      bindingEpoch++;
      scope = bindingKey();
      mattersConversationId = null;
      clearWork();
    }

    // Only a successful read for this binding can make the matter list eligible for polling.
    function acceptSnapshot(conversationId, reqScope) {
      if (scope !== reqScope) reset();
      mattersConversationId = conversationId;
      scope = reqScope;
    }

    async function readChunk(query, cycleSignal) {
      const chunkController = new AbortController();
      // Move on at the deadline even if the transport is slow to acknowledge cancellation.
      let abort;
      const cancelled = new Promise(resolve => {
        abort = () => {
          chunkController.abort();
          resolve(null);
        };
      });
      const deadline = setTimeout(abort, 30000);
      cycleSignal.addEventListener('abort', abort, { once: true });
      try {
        return await Promise.race([jarvis.api('/api/tasks?' + query, 'GET', undefined, chunkController.signal), cancelled]);
      } catch {
        return null;
      } finally {
        clearTimeout(deadline);
        cycleSignal.removeEventListener('abort', abort);
      }
    }

    async function poll() {
      livePollTimer = null;
      if (livePollInFlight) return;
      if (!currentSnapshot()) return reset();
      if (!canShow()) return pause();
      const pending = [...refs].filter(ref => !TERMINAL_TASK_STATUSES.has(progress.get(ref)?.item.status));
      if (!pending.length) return;
      const seq = ++livePollSeq;
      const cycleController = new AbortController();
      livePollInFlight = cycleController;
      const { conversationId } = jarvis.state.binding;
      let refreshRequested = false, retry = false;
      for (let i = 0; i < pending.length; i += LIVE_BATCH_SIZE) {
        const batch = pending.slice(i, i + LIVE_BATCH_SIZE);
        const query = new URLSearchParams({ conversationId });
        for (const ref of batch) query.append('workRef', ref);
        query.set('limit', String(LIVE_BATCH_SIZE));
        const data = await readChunk(query, cycleController.signal);
        if (seq !== livePollSeq) return;
        if (!currentSnapshot()) return reset();
        if (!canShow()) return pause();
        const validBatch = Array.isArray(data?.items)
          && (data.conversationId === undefined || data.conversationId === conversationId)
          && (data.binding === undefined || liveBindingKey(data.binding) === scope);
        let finished = false;
        for (const ref of batch) {
          const task = validBatch && data.items.find(row => row?.workRef === ref);
          if (!validBatch || (task && task.conversationId !== undefined && task.conversationId !== conversationId)
            || (!task && data.available === false)) {
            // A healthy batch cannot confirm the clocks of a different, failed batch.
            livePollFailures.set(ref, (livePollFailures.get(ref) || 0) + 1);
            retry = true;
            continue;
          }
          livePollFailures.delete(ref);
          if (!task) {
            progress.delete(ref);
            continue;
          }
          // Keep the full step for assistive technology without changing the public excerpt.
          const summary = liveStep(task.progress?.summary);
          const item = normalizeLiveTask(task, summary);
          if (progress.get(ref)?.item.active && TERMINAL_TASK_STATUSES.has(item.status)) finished = true;
          progress.set(ref, { item, summary });
        }
        render();
        if (finished && !refreshRequested) {
          refreshRequested = true;
          if (loadPromise) refreshAfterLoad = true;
          else refresh({ force: false });
        }
      }
      livePollInFlight = null;
      if (retry || visible.length) livePollTimer = setTimeout(poll, LIVE_POLL_MS);
    }

    const pageVisibility = new MutationObserver(sync);
    function sync() {
      if (scope !== bindingKey()) return reset();
      if (!currentSnapshot() || !jarvis.state?.projectsMatters || jarvis.state.tasksAvailable === false) return clearWork();
      const next = new Map(), nextRefs = new Set();
      for (const matter of state.matters) {
        if (!matter.activeWorkRef || !['active', 'attention'].includes(matter.status)
          || (matter.conversationId && matter.conversationId !== jarvis.state.binding.conversationId)) continue;
        next.set(matter.id, matter);
        nextRefs.add(matter.activeWorkRef);
      }
      if (!nextRefs.size) return clearWork();
      if (!refs.size) {
        for (const node of [conversationEl, byId('conversation-page')]) {
          if (node) pageVisibility.observe(node, { attributeFilter: ['hidden'] });
        }
      }
      const changed = nextRefs.size !== refs.size || [...refs].some(ref => !nextRefs.has(ref));
      matters = next;
      refs = nextRefs;
      for (const ref of progress.keys()) if (!refs.has(ref)) progress.delete(ref);
      for (const ref of livePollFailures.keys()) if (!refs.has(ref)) livePollFailures.delete(ref);
      if (!canShow()) return pause();
      if (changed) stopPolling();
      render();
      if (!livePollInFlight && livePollTimer === null) poll();
    }

    return { sync, get, pause, reset, acceptSnapshot, scopeChanged: () => scope !== bindingKey() };
  }

  function isInlineFormFocused() {
    const activeEl = document.activeElement;
    if (activeEl?.tagName === 'BUTTON') {
      return Boolean(activeEl.closest('#pm-create-project-form, #pm-edit-project-form, .pm-wh-cleanup'));
    }
    if (!activeEl || !['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName)) return false;
    return Boolean(activeEl.closest('#pm-create-project-form, #pm-edit-project-form, .pm-edit-strip'));
  }

  function refreshAutomatically() {
    if (isInlineFormFocused()) deferredRefresh = true;
    else if (loadPromise && loadEpoch === bindingEpoch && loadScope === liveBindingKey(jarvis.state?.binding)) refreshAfterLoad = true;
    else refresh();
  }

  function refreshWhenVisible() {
    if (typeof document === 'undefined' || !document.defaultView || !sidebar?.isConnected) return;
    if (document.visibilityState === 'hidden') refreshOnVisible = true;
    else {
      refreshOnVisible = false;
      refreshAutomatically();
    }
  }

  function scheduleRefresh() {
    if (live.scopeChanged()) live.reset();
    clearTimeout(refreshTimer);
    if (document.visibilityState === 'hidden') refreshOnVisible = true;
    else refreshTimer = setTimeout(refreshWhenVisible, 200);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') live.pause();
    else live.sync();
    if (refreshOnVisible && document.visibilityState !== 'hidden') refreshWhenVisible();
  });
  window.addEventListener('pagehide', live.reset);
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });

  document.addEventListener('focusout', () => {
    if (!deferredRefresh && !deferredRender) return;
    setTimeout(() => {
      if (typeof document === 'undefined' || !document.defaultView || !sidebar?.isConnected || isInlineFormFocused()) return;
      if (deferredRender) {
        deferredRender = false;
        renderAll();
      }
      if (deferredRefresh) {
        deferredRefresh = false;
        refreshAutomatically();
      }
    }, 0);
  });

  window.addEventListener('hashchange', () => {
    if (!pendingNavOpenMatterId) return;
    const targetId = pendingNavOpenMatterId;
    pendingNavOpenMatterId = null;
    if (!location.hash || location.hash === '#') {
      setTimeout(() => {
        if (typeof document === 'undefined' || !document.defaultView || !sidebar?.isConnected) return;
        window.jarvisLayout?.setOverview?.(true, false);
        openMatter(targetId);
      }, 0);
    }
  });

  document.addEventListener('jarvis:sidebar-toggled', ev => {
    if (ev.detail?.open && !state.loading) refresh({ force: !state.loaded });
  });
  document.addEventListener('jarvis:turn-completed', () => {
    if (live.scopeChanged()) live.reset();
    auditEpoch++;
    state.auditCache.clear();
    refreshAutomatically();
  });
  for (const eventName of ['jarvis:business-updated', 'jarvis:instance-updated']) {
    document.addEventListener(eventName, scheduleRefresh);
  }

  function acceptanceReport(matter) {
    const checks = [...(matter.acceptanceChecks || [])];
    if (attentionKind(matter) === 'manual_accept' || !matter.verification) {
      checks.unshift(manualCue);
    } else if (!checks.length) {
      checks.push('团队未提供验证说明，请对照验收标准核对');
    }
    if (matter.targetMilestone !== '更新生产') return checks;
    const record = matter.productionCheck;
    if (!record || !record.workRef || record.workRef !== matter.activeWorkRef)
      return ['本次报告未附可追溯的生产实测记录，请先核对用户操作和结果。', ...checks];
    return [
      `验证记录摘录 · 任务 ${record.workRef} · 版本 ${record.version}`,
      `${record.role} · ${record.entry} → ${record.action}`,
      `实际结果 · ${record.observed}`,
      `证据位置 · ${record.evidence}`,
      ...checks,
    ];
  }

  window.jarvisProjectsMatters = {
    attentionKind,
    attentionPresentation,
    acceptanceReport,
    refresh,
    openMatter,
    openMatterAfterNav: id => { pendingNavOpenMatterId = id || null; },
    closeSheet,
    isSheetOpen: () => Boolean(state.activeMatterId),
    getMatter,
    getProject,
    getLiveProgress: live.get,
    findMatterForTurn,
    isSharedWorkRef,
    getWorkspace: () => jarvis.state?.workspaceHub === true ? workspace : null,
    sendMutation,
    checkCurrentCard,
    confirmOptionOnMatter,
    acceptDoneOnMatter,
    acceptAdvanceOnMatter,
    openInMainChatWithTag,
    showToast,
    isSaving: () => state.saving,
    getOrganizations: () => state.organizations.slice(),
    getState: () => ({
      loaded: state.loaded,
      loading: state.loading,
      error: state.error,
      revision: state.revision,
      projects: state.projects.slice(),
      matters: state.matters.slice(),
      trash: state.trash.slice(),
      organizations: state.organizations.slice(),
      organizationsAvailable: state.organizationsAvailable,
    }),
  };

  window.projectsMattersUI = window.jarvisProjectsMatters;

  Promise.resolve(jarvis.ready).then(() => {
    if (jarvis.state?.projectsMatters) refresh();
  }, () => {});
})();
