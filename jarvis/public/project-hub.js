(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MILESTONES = ['方案设计', '交互 Demo', '提交待审 PR', '合并 main', '更新生产'];
  const MAX_BATCH_DISPATCH = 8;
  const VALID_ARTIFACT_URL = /^\/jarvis\/api\/system\/[a-z][a-z0-9-]{0,47}\/artifacts\/[^?#]+\/[^?#]+$/;
  const UI_STORAGE_KEY = 'jarvis.projectHub.ui';
  const STATUS_LABELS = Object.freeze({
    attention: '待我处理',
    active: '推进中',
    blocked: '阻塞与待处理',
    plan: '计划与需求',
    idea: '备忘与想法',
    paused: '已暂停',
    done: '已完成',
    cancelled: '已取消',
  });

  const pageEl = document.getElementById('projects-page');
  const rootEl = document.getElementById('ph-root');
  if (!pageEl || !rootEl) return;

  const pmBridge = () => window.jarvisProjectsMatters;
  const getWorkspace = () => pmBridge()?.getWorkspace?.();
  const client = () => window.jarvis || (typeof jarvis === 'undefined' ? null : jarvis);

  function el(tag, className, textValue) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (textValue !== undefined && textValue !== null) node.textContent = String(textValue);
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    }
    return node;
  }

  function svgIcon(kind, size = 14) {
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
    if (kind === 'plus') {
      svg.append(svgEl('line', { x1: 12, y1: 5, x2: 12, y2: 19 }), svgEl('line', { x1: 5, y1: 12, x2: 19, y2: 12 }));
    } else if (kind === 'bolt') {
      svg.append(svgEl('polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' }));
    } else {
      svg.append(svgEl('polyline', { points: '9 18 15 12 9 6' }));
    }
    return svg;
  }

  function loadUiPrefs() {
    try {
      const raw = localStorage.getItem(UI_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            activeSubTab: parsed.activeSubTab === 'overview' ? 'overview' : 'projects',
            activeProjectId: typeof parsed.activeProjectId === 'string' ? parsed.activeProjectId : '',
            expandedGroups: parsed.expandedGroups && typeof parsed.expandedGroups === 'object' ? parsed.expandedGroups : {},
          };
        }
      }
    } catch { /* Ignore unavailable localStorage */ }
    return { activeSubTab: 'projects', activeProjectId: '', expandedGroups: {} };
  }

  const savedPrefs = loadUiPrefs();
  function saveUiPrefs() {
    try {
      localStorage.setItem(UI_STORAGE_KEY, JSON.stringify({
        activeSubTab: uiState.activeSubTab,
        activeProjectId: uiState.activeProjectId,
        expandedGroups: uiState.expandedGroups,
      }));
    } catch { /* Ignore unavailable localStorage */ }
  }

  function newMatterDraft({ projectId, group } = {}) {
    const init = { projectId, status: 'plan', group };
    return { title: '', nextAction: '', ...init, _init: init };
  }

  const uiState = {
    active: false,
    activeSubTab: savedPrefs.activeSubTab,
    activeProjectId: savedPrefs.activeProjectId,
    innerTab: 'work',
    inlineCaptureOpen: false,
    inlineDraft: newMatterDraft(),
    inboxDraft: { title: '', nextAction: '' },
    projLogDraft: '',
    selectedIds: [],
    inboxTargets: {},
    expandedGroups: savedPrefs.expandedGroups,
    drawerItemId: null,
    drawerDraft: null,
    captureModal: null,
    projectModal: null,
    unsavedModal: null,
    trashModalOpen: false,
    pendingRouteItemId: null,
    auditCache: new Map(),
    deferredRender: false,
    submitting: false,
  };

  function makeClientId(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  function safeDecode(value) {
    try { return decodeURIComponent(value); } catch { return value; }
  }

  function formatClock(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    const now = new Date();
    const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    if (sameDay) return `今天 ${hh}:${mm}`;
    return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
  }

  // Scaffold persistent layers inside #projects-page so background refreshes don't clobber modals/drawers
  const subtabHost = el('div', 'ph-subtab-bar');
  const mainBodyHost = el('div', 'ph-main-body');
  rootEl.replaceChildren(subtabHost, mainBodyHost);
  const teamStatus = el('div', 'ph-section-sub');
  teamStatus.setAttribute('role', 'status');
  let teamProgress, teamTimer, suspendedProject;

  function renderTeamProvisionProgress(progress) {
    teamProgress = progress;
    clearTimeout(teamTimer);
    teamStatus.remove();
    if (!uiState.active || !progress?.projectId) return;
    const label = {
      complete: '项目和团队已保存',
      'rolling-back': '正在撤回本次创建',
      'rolled-back': '创建未完成，本次更改已撤回',
      'rollback-failed': '还有更改未撤回，请先核对项目和部门',
      interrupted: '创建中断，请核实进度后再继续',
    }[progress.state] || progress.label || '正在核对项目和团队';
    teamStatus.textContent = (progress.projectName ? '「' + progress.projectName + '」' : '') +
      label + ' · 已完成 ' + progress.completed + ' / ' + progress.total + ' 步';
    subtabHost.after(teamStatus);
    if (['interrupted', 'rollback-failed'].includes(progress.state)) {
      const undo = el('button', 'ph-btn ph-btn-xs', '撤回未完成的创建');
      undo.type = 'button';
      undo.addEventListener('click', async () => {
        if (!window.confirm('要撤回这次创建吗？新建的项目会移入回收站，尚未使用的新部门将从组织列表中移除。')) return;
        undo.disabled = true;
        try {
          const result = await client().api('/api/system', 'PUT', { rollbackTeam: progress.requestId });
          if (result?.state !== 'rolled-back') throw new Error('还未确认撤回结果，请刷新后再次核实。');
          if (teamProgress === progress) renderTeamProvisionProgress(result);
          void pmBridge().refresh({ force: true });
        } catch (error) {
          showToast(error.message || '未能撤回，请检查项目和部门的最新状态。');
        } finally { undo.disabled = false; }
      });
      teamStatus.append(' ', undo);
    }
    if (['complete', 'rolled-back'].includes(progress.state)) {
      teamTimer = setTimeout(() => renderTeamProvisionProgress(null), 5000);
    } else if (['running', 'rolling-back'].includes(progress.state)) {
      teamTimer = setTimeout(async () => {
        let snapshot;
        try { snapshot = await client().api('/api/system?view=topology'); } catch {}
        if (!uiState.active || teamProgress !== progress) return;
        const current = snapshot?.teamProvisions?.find(p => p.requestId === progress.requestId);
        renderTeamProvisionProgress(current || progress);
        if (!current) teamStatus.textContent = '暂时无法核对团队创建进度，正在重新连接…';
        if (current?.state === 'complete') void pmBridge()?.refresh({ force: true });
      }, 1200);
    }
  }
  document.addEventListener('jarvis:team-progress', event => {
    if (event.detail?.projectId) renderTeamProvisionProgress(event.detail);
  });

  async function loadTeamProvisionProgress() {
    if (teamProgress) return renderTeamProvisionProgress(teamProgress);
    if (!window.jarvisCopyUI || !getWorkspace()) return;
    let view;
    try { view = await client().api('/api/system?view=topology'); }
    catch { return; }
    if (!teamProgress && uiState.active) {
      renderTeamProvisionProgress(view?.teamProvisions?.find(p =>
        p.projectId && !['complete', 'rolled-back'].includes(p.state)));
    }
  }

  const batchBarEl = el('div', 'ph-batch-bar');
  batchBarEl.id = 'ph-batch-bar';
  batchBarEl.hidden = true;
  pageEl.append(batchBarEl);

  const drawerBackdropEl = el('div', 'ph-drawer-backdrop');
  drawerBackdropEl.id = 'ph-detail-backdrop';
  drawerBackdropEl.hidden = true;
  drawerBackdropEl.addEventListener('click', ev => {
    if (ev.target === drawerBackdropEl) closeDrawer();
  });
  pageEl.append(drawerBackdropEl);

  const captureBackdropEl = el('div', 'ph-modal-backdrop');
  captureBackdropEl.id = 'ph-capture-backdrop';
  captureBackdropEl.hidden = true;
  captureBackdropEl.addEventListener('click', ev => {
    if (ev.target === captureBackdropEl) {
      uiState.captureModal = null;
      renderCaptureModal();
    }
  });
  pageEl.append(captureBackdropEl);

  const projectBackdropEl = el('div', 'ph-modal-backdrop');
  projectBackdropEl.id = 'ph-project-backdrop';
  projectBackdropEl.hidden = true;
  projectBackdropEl.addEventListener('click', ev => {
    if (ev.target === projectBackdropEl) {
      uiState.projectModal = null;
      renderProjectModal();
    }
  });
  pageEl.append(projectBackdropEl);

  const unsavedBackdropEl = el('div', 'ph-modal-backdrop');
  unsavedBackdropEl.id = 'ph-unsaved-backdrop';
  unsavedBackdropEl.hidden = true;
  unsavedBackdropEl.addEventListener('click', ev => {
    if (ev.target === unsavedBackdropEl) {
      uiState.unsavedModal = null;
      renderUnsavedModal();
    }
  });
  pageEl.append(unsavedBackdropEl);

  const trashBackdropEl = el('div', 'ph-modal-backdrop');
  trashBackdropEl.id = 'ph-trash-backdrop';
  trashBackdropEl.hidden = true;
  trashBackdropEl.addEventListener('click', ev => {
    if (ev.target === trashBackdropEl) {
      uiState.trashModalOpen = false;
      renderTrashModal();
    }
  });
  pageEl.append(trashBackdropEl);

  const toastHostEl = el('div', 'ph-toast-host');
  toastHostEl.id = 'ph-toast-host';
  toastHostEl.setAttribute('aria-live', 'polite');
  pageEl.append(toastHostEl);
  let toastTimer = null;

  function showToast(msg) {
    if (!msg) return;
    if (typeof document === 'undefined' || !document.defaultView || !rootEl?.isConnected) return;
    if (!uiState.active) {
      pmBridge()?.showToast?.(msg);
      return;
    }
    clearTimeout(toastTimer);
    const toast = el('div', 'ph-toast', msg);
    toastHostEl.replaceChildren(toast);
    toastTimer = setTimeout(() => {
      if (toastHostEl.isConnected && toastHostEl.contains(toast)) toast.remove();
    }, 2800);
  }

  function snapshot() {
    const pm = pmBridge();
    if (!pm?.getState) {
      return { loaded: false, loading: false, error: '', revision: null, projects: [], matters: [], trash: [], organizations: [] };
    }
    return pm.getState();
  }

  // Keep matters intact for ID lookups, including previously bound inquiry dependencies.
  function roadmapSnapshot() {
    const state = snapshot();
    const roadmapMatters = state.matters.filter(m => m.kind !== 'inquiry');
    return {
      ...state,
      roadmapMatters,
      inboxItems: roadmapMatters.filter(m => !m.projectId && !['done', 'cancelled'].includes(m.status)),
      attentionItems: roadmapMatters.filter(m => m.status === 'attention' || m.status === 'blocked'),
    };
  }

  function getProject(projectId, stateSnap = snapshot()) {
    return stateSnap.projects.find(p => p.id === projectId) || null;
  }

  function getMatter(matterId, stateSnap = snapshot()) {
    return stateSnap.matters.find(m => m.id === matterId) || null;
  }

  function isBusy() {
    return uiState.submitting || Boolean(pmBridge()?.isSaving?.());
  }

  function getUnmetDeps(ids, stateSnap) {
    if (!Array.isArray(ids)) return [];
    return ids
      .map(id => getMatter(id, stateSnap))
      .filter(dep => dep && dep.status !== 'done');
  }

  // The limit applies to new choices. Always show saved dependencies so they can be removed.
  function buildDependencyList(stateSnap, selectedIds, eligible, limit) {
    const selected = new Set(selectedIds);
    const bound = selectedIds.map(id => getMatter(id, stateSnap)).filter(Boolean);
    const choices = stateSnap.matters.filter(m =>
      !selected.has(m.id) && m.kind !== 'inquiry' && m.status !== 'cancelled' && eligible(m)
    ).slice(0, limit);
    if (!bound.length && !choices.length) return null;

    const list = el('div', 'ph-dep-list');
    for (const matter of [...bound, ...choices]) {
      const label = el('label', 'ph-dep-opt');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selected.has(matter.id);
      checkbox.addEventListener('change', () => {
        const index = selectedIds.indexOf(matter.id);
        if (checkbox.checked && index < 0) selectedIds.push(matter.id);
        if (!checkbox.checked && index >= 0) selectedIds.splice(index, 1);
      });
      const project = getProject(matter.projectId, stateSnap);
      label.append(checkbox, el('span', '', matter.title));
      if (matter.kind === 'inquiry') label.append(el('span', 'pm-mini-badge inquiry', '仅查询'));
      label.append(el('span', 'ph-dep-opt-proj', project?.name || '待归类'));
      list.append(label);
    }
    return list;
  }

  function getProjectStats(project, stateSnap) {
    const list = stateSnap.roadmapMatters.filter(m => m.projectId === project.id);
    const decisions = list.filter(m => m.status === 'attention');
    const active = list.filter(m => m.status === 'active');
    const blocked = list.filter(m => m.status === 'blocked');
    const paused = list.filter(m => m.status === 'paused');
    const plan = list.filter(m => m.status === 'plan');
    const idea = list.filter(m => m.status === 'idea');
    const done = list.filter(m => m.status === 'done' || m.status === 'cancelled');
    const upstreamBlocked = getUnmetDeps(project.upstreamDeps, stateSnap);
    return {
      totalOpen: decisions.length + active.length + blocked.length + paused.length + plan.length + idea.length,
      decisions,
      active,
      blocked,
      paused,
      plan,
      idea,
      done,
      upstreamBlocked,
    };
  }

  function countRoadmapAttention(stateSnap) {
    const upstreamProjects = stateSnap.projects.filter(p => getUnmetDeps(p.upstreamDeps, stateSnap).length > 0);
    return stateSnap.attentionItems.length + upstreamProjects.length;
  }

  function getPlanBuckets(project, stats) {
    const groups = Array.isArray(project.groups) ? project.groups : [];
    const buckets = [];
    const consumedIds = new Set();

    for (const grp of groups) {
      const itemsInGrp = stats.plan.filter(m => m.group === grp);
      if (itemsInGrp.length > 0) {
        itemsInGrp.forEach(m => consumedIds.add(m.id));
        buckets.push({ key: grp, name: grp, kind: 'plan', items: itemsInGrp });
      }
    }

    const remaining = stats.plan.filter(m => !consumedIds.has(m.id));
    if (remaining.length > 0) {
      const byExtra = new Map();
      for (const m of remaining) {
        const k = m.group || '常规计划';
        if (!byExtra.has(k)) byExtra.set(k, []);
        byExtra.get(k).push(m);
      }
      for (const [k, arr] of byExtra.entries()) {
        buckets.push({ key: k, name: k, kind: 'plan', items: arr });
      }
    }

    if (stats.idea.length > 0) {
      buckets.push({ key: '__ideas__', name: '备忘与想法', kind: 'idea', items: stats.idea });
    }
    return buckets;
  }

  function isGroupExpanded(project, groupKey, defaultExpandAll) {
    const mapKey = `${project.id}::${groupKey}`;
    if (typeof uiState.expandedGroups[mapKey] === 'boolean') return uiState.expandedGroups[mapKey];
    return defaultExpandAll;
  }

  function setGroupExpanded(projectId, groupKey, expanded) {
    uiState.expandedGroups[`${projectId}::${groupKey}`] = Boolean(expanded);
    saveUiPrefs();
  }

  function ensureValidActiveProject(stateSnap = snapshot()) {
    if (uiState.activeProjectId === '__inbox__') return;
    if (getProject(uiState.activeProjectId, stateSnap)) return;
    if (stateSnap.projects.length > 0) {
      uiState.activeProjectId = stateSnap.projects[0].id;
    } else {
      uiState.activeProjectId = '';
    }
  }

  function orgLabel(orgId, stateSnap = snapshot()) {
    if (!orgId) return '自动分配';
    const found = stateSnap.organizations.find(o => o.id === orgId);
    return found ? found.name : orgId;
  }

  async function runMutation(endpoint, payload, successToast, original) {
    const pm = pmBridge();
    if (!pm?.sendMutation || isBusy()) return { ok: false };
    uiState.submitting = true;
    renderMain();
    try {
      const res = await pm.sendMutation(endpoint, payload, original);
      if (res.ok && successToast) showToast(successToast);
      return res;
    } finally {
      uiState.submitting = false;
      renderMain();
      refreshDrawer();
    }
  }

  async function dispatchItemsToJarvis(rawItems, project) {
    const pm = pmBridge();
    const cl = client();
    const list = Array.isArray(rawItems) ? rawItems : [];
    const items = list.slice(0, MAX_BATCH_DISPATCH);
    if (!pm || !project || project.mode === 'external' || !items.length) {
      showToast('请先将事项移入 AI 协作项目，再交给贾维斯');
      return;
    }
    if (!pm.checkCurrentCard(project, true) || !items.every(item => pm.checkCurrentCard(item))) return;
    if (list.length > MAX_BATCH_DISPATCH) {
      showToast(`每次最多交给贾维斯 ${MAX_BATCH_DISPATCH} 项，这次先交前 ${MAX_BATCH_DISPATCH} 项`);
    }

    const text = items.length === 1
      ? [
        `请帮我处理项目「${project.name}」的以下事项：`,
        `标题：${items[0].title}`,
        items[0].group ? `所属分组：${items[0].group}` : '',
        items[0].nextAction ? `下一步要求：${items[0].nextAction}` : '',
        items[0].scope ? `目标和范围：${items[0].scope}` : '',
        items[0].acceptanceCriteria ? `验收标准：${items[0].acceptanceCriteria}` : '',
        items[0].note ? `特别注意：${items[0].note}` : '',
      ].filter(Boolean).join('\n')
      : [
        `请帮我评估并处理项目「${project.name}」的以下 ${items.length} 项待办：`,
        ...items.map((it, idx) => `${idx + 1}. ${it.title}${it.nextAction ? `（要求：${it.nextAction}）` : ''}${it.note ? `［注意：${it.note}］` : ''}`),
      ].join('\n');

    const extraTagIds = [`proj:${project.id}`];
    if (project.defaultOrgId && cl?.contextTags?.resolveSnapshotForIds?.([`org:${project.defaultOrgId}`])?.length) {
      extraTagIds.push(`org:${project.defaultOrgId}`);
    }

    if (!cl?.canSubmitFromMatter?.()) {
      uiState.selectedIds = [];
      closeDrawer();
      location.hash = '';
      if (items.length === 1) {
        pm.openInMainChatWithTag?.(items[0], text);
      } else {
        cl?.contextTags?.setBatchMatterContext?.(items, project);
        const inp = document.getElementById('input');
        if (inp) {
          const prevVal = inp.value.trim();
          inp.value = prevVal ? `${prevVal}\n\n${text}` : text;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      setTimeout(() => document.getElementById('input')?.focus(), 0);
      pm.showToast?.('暂时无法提交，已把内容放进对话输入框，请稍后发送');
      return;
    }

    const prevItems = items.map(it => ({
      id: it.id,
      status: it.status,
      workRefs: [...(it.workRefs || [])],
      activeWorkRef: it.activeWorkRef,
      shortSub: it.shortSub,
      needAction: it.needAction,
      involvement: it.involvement,
      autonomyGranted: it.autonomyGranted,
      grantId: it.autonomyGrant?.id,
      autoContinueCount: it.autoContinueCount,
    }));
    const res = await runMutation('/api/projects-matters/matters', {
      action: 'batch_dispatch',
      ids: items.map(it => it.id),
    });
    if (!res.ok) return;

    uiState.selectedIds = uiState.selectedIds.filter(id => !items.some(it => it.id === id));
    if (uiState.drawerItemId && items.some(it => it.id === uiState.drawerItemId)) {
      uiState.drawerDraft = null;
    }

    const submitTagIds = [...extraTagIds];
    for (const it of items) {
      if (submitTagIds.length >= 10) break;
      const tid = `matter:${it.id}`;
      if (!submitTagIds.includes(tid)) submitTagIds.push(tid);
    }

    let rolledBack = false;
    const rollbackItems = async reason => {
      if (rolledBack) return;
      rolledBack = true;
      if (typeof document === 'undefined' || !document.defaultView || !rootEl?.isConnected) return;
      // Never send a grant back from the browser. Only undo the status change
      // while the work, summary, pending request and authorization still match.
      const sameDetails = (current, prev) => current && current.activeWorkRef === prev.activeWorkRef
        && JSON.stringify(current.workRefs || []) === JSON.stringify(prev.workRefs)
        && current.shortSub === prev.shortSub && current.needAction === prev.needAction
        && current.involvement === prev.involvement
        && current.autonomyGranted === prev.autonomyGranted && current.autonomyGrant?.id === prev.grantId
        && current.autoContinueCount === prev.autoContinueCount;
      for (const prev of prevItems) {
        // Recheck the work binding after a conflict. A newer task must never be undone.
        for (let attempt = 0; attempt < 2; attempt++) {
          const current = getMatter(prev.id);
          if (!sameDetails(current, prev) || current.status !== 'active' || current.status === prev.status) break;
          const result = await pm.sendMutation('/api/projects-matters/matters', {
            action: 'update', id: prev.id, status: prev.status,
          }, current).catch(() => null);
          if (!result?.conflict) break;
        }
      }
      const failedCount = prevItems.filter(prev => {
        const current = getMatter(prev.id);
        return !sameDetails(current, prev) || current.status !== prev.status;
      }).length;
      const result = failedCount === 0 ? '已恢复事项原状态'
        : failedCount === prevItems.length ? '事项未能恢复，请刷新核对' : '部分事项未能恢复，请刷新核对';
      showToast(`未能交给贾维斯（${reason || '对话未启动'}），${result}`);
      renderMain();
      if (uiState.drawerItemId) renderDrawer();
    };

    const chatRes = await cl.submitFromMatter({
      ...(items.length === 1 ? { matterId: items[0].id } : {}),
      contextTagIds: submitTagIds,
      text,
    });

    const admission = chatRes?.admitted
      ? await chatRes.admitted
      : { ok: chatRes?.submitted !== false, error: '对话正忙' };
    if (!admission?.ok) {
      await rollbackItems(admission?.error || '对话未启动');
      return;
    }

    showToast('已发给贾维斯，等待确认安排');
    if (uiState.drawerItemId) renderDrawer();
    chatRes?.settled?.then?.(outcome => {
      if (outcome && outcome.ok === false && !outcome.hasWork) {
        return rollbackItems(outcome.error || '对话失败');
      }
    })?.catch?.(() => {});
  }

  /* ======================== RENDER SUBTAB HEADER ======================== */
  function renderSubtabHeader(stateSnap) {
    const attnCount = countRoadmapAttention(stateSnap);
    const inner = el('div', 'ph-subtab-inner');
    const list = el('div', 'ph-subtab-list');
    list.setAttribute('role', 'tablist');
    list.setAttribute('aria-label', '项目管理查看方式');

    const projTab = el('button', 'ph-subtab-btn', '按项目');
    projTab.type = 'button';
    projTab.id = 'ph-subtab-projects';
    projTab.setAttribute('role', 'tab');
    projTab.setAttribute('aria-selected', String(uiState.activeSubTab === 'projects'));
    projTab.addEventListener('click', () => {
      uiState.activeSubTab = 'projects';
      saveUiPrefs();
      renderMain();
    });

    const ovTab = el('button', 'ph-subtab-btn');
    ovTab.type = 'button';
    ovTab.id = 'ph-subtab-overview';
    ovTab.setAttribute('role', 'tab');
    ovTab.setAttribute('aria-selected', String(uiState.activeSubTab === 'overview'));
    ovTab.append(el('span', '', '全部总览'));
    if (attnCount > 0) {
      const badge = el('span', 'nav-badge', String(attnCount));
      badge.id = 'ph-overview-badge';
      ovTab.append(badge);
    }
    ovTab.addEventListener('click', () => {
      uiState.activeSubTab = 'overview';
      uiState.selectedIds = [];
      saveUiPrefs();
      renderMain();
    });

    list.append(projTab, ovTab);

    const acts = el('div', 'ph-subtab-actions');
    const capBtn = el('button', 'ph-btn ph-btn-xs ph-btn-primary');
    capBtn.type = 'button';
    capBtn.id = 'ph-global-capture';
    capBtn.append(el('span', '', '+ 新建待办'), el('span', 'ph-kbd-hint', '⌘K'));
    capBtn.addEventListener('click', () => openCaptureModal());

    const newProjBtn = el('button', 'ph-btn ph-btn-xs', '+ 新建项目');
    newProjBtn.type = 'button';
    newProjBtn.id = 'ph-new-project-btn';
    newProjBtn.addEventListener('click', () => openProjectModal(null));

    const trashLen = Array.isArray(stateSnap.trash) ? stateSnap.trash.length : 0;
    const trashBtn = el('button', 'ph-btn ph-btn-xs', trashLen > 0 ? `回收站 · ${trashLen}` : '回收站');
    trashBtn.type = 'button';
    trashBtn.id = 'ph-trash-btn';
    trashBtn.addEventListener('click', () => {
      uiState.trashModalOpen = true;
      workspaceTrash = [];
      renderTrashModal();
      void refreshWorkspaceTrash();
    });

    acts.append(capBtn, newProjBtn, trashBtn);
    inner.append(list, acts);
    subtabHost.replaceChildren(inner);
  }

  /* ======================== RENDER PROJECT VIEW ======================== */
  function buildProjectTabsBar(stateSnap) {
    const wrap = el('div', 'ph-project-tabs-wrap');
    const inner = el('div', 'ph-project-tabs-inner');
    inner.id = 'ph-project-tabs';
    inner.setAttribute('role', 'tablist');
    inner.setAttribute('aria-label', '项目标签');

    for (const proj of stateSnap.projects) {
      const stats = getProjectStats(proj, stateSnap);
      const isSelected = uiState.activeProjectId === proj.id;
      const hasWarn = stats.decisions.length > 0 || stats.blocked.length > 0 || stats.upstreamBlocked.length > 0;
      const dotClass = proj.mode !== 'external'
        ? 'ph-dot-blue'
        : (hasWarn ? 'ph-dot-amber' : 'ph-dot-muted');

      const btn = el('button', 'ph-proj-tab');
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('data-ph-project-tab', proj.id);
      btn.setAttribute('aria-selected', String(isSelected));
      const dot = el('span', `ph-dot ${dotClass}`);
      dot.setAttribute('aria-hidden', 'true');
      btn.append(dot, el('span', '', proj.name));
      if (hasWarn && proj.mode !== 'external') {
        const warn = el('span', 'ph-proj-tab-warn');
        warn.title = '有待处理事项';
        btn.append(warn);
      }
      btn.append(el('span', 'ph-proj-tab-count', String(stats.totalOpen)));
      btn.addEventListener('click', () => {
        uiState.activeProjectId = proj.id;
        uiState.innerTab = 'work';
        uiState.inlineCaptureOpen = false;
        uiState.selectedIds = [];
        uiState.projLogDraft = '';
        saveUiPrefs();
        renderMain();
      });
      inner.append(btn);
    }

    const inboxCount = stateSnap.inboxItems.length;
    const inboxSelected = uiState.activeProjectId === '__inbox__';
    const inboxBtn = el('button', 'ph-proj-tab');
    inboxBtn.type = 'button';
    inboxBtn.setAttribute('role', 'tab');
    inboxBtn.setAttribute('data-ph-project-tab', '__inbox__');
    inboxBtn.setAttribute('aria-selected', String(inboxSelected));
    const inboxDot = el('span', 'ph-dot ph-dot-muted');
    inboxDot.setAttribute('aria-hidden', 'true');
    inboxBtn.append(inboxDot, el('span', '', '待归类'), el('span', 'ph-proj-tab-count', String(inboxCount)));
    inboxBtn.addEventListener('click', () => {
      uiState.activeProjectId = '__inbox__';
      uiState.inlineCaptureOpen = false;
      uiState.selectedIds = [];
      saveUiPrefs();
      renderMain();
    });
    inner.append(inboxBtn);

    wrap.append(inner);
    return wrap;
  }

  function openSheetAction(id, mode) {
    pmBridge()?.openMatterAfterNav?.(id, mode);
    if (location.hash) location.hash = '';
  }

  function buildFocusRow(item, project, stateSnap) {
    const isSj = Boolean(project && project.mode !== 'external');
    const unmet = getUnmetDeps(item.depIds, stateSnap);
    const attention = pmBridge().attentionPresentation(item);
    const isBlocked = item.status === 'blocked';
    const isPaused = item.status === 'paused';

    const row = el('div', `ph-focus-row${attention ? ' is-decision' : ''}`);
    row.setAttribute('data-ph-item-id', item.id);
    row.addEventListener('click', () => openDrawer(item.id));

    const dotClass = (attention || isBlocked)
      ? 'ph-dot-amber'
      : isPaused
        ? 'ph-dot-muted'
        : (isSj ? 'ph-dot-blue' : 'ph-dot-green');
    const dot = el('span', `ph-dot ${dotClass}`);
    dot.setAttribute('aria-hidden', 'true');

    const title = el('span', 'ph-focus-title', item.title);
    const meta = el('div', 'ph-focus-meta');

    if (Array.isArray(item.workRefs) && item.workRefs.length > 0) {
      meta.append(el('span', 'ph-item-ticket', item.workRefs[0]));
    }

    let pillClass = isSj ? 'ph-pill-blue' : 'ph-pill-green';
    let pillText = '进行中';
    if (attention) {
      pillClass = 'ph-pill-amber';
      pillText = attention.pill;
    } else if (isBlocked) {
      pillClass = 'ph-pill-amber';
      pillText = '受阻';
    } else if (isPaused) {
      pillClass = 'ph-pill-neutral';
      pillText = '已暂停';
    } else if (unmet.length > 0) {
      pillClass = 'ph-pill-neutral';
      pillText = '等待前置事项';
    } else {
      const label = pmBridge()?.dispatchLabel?.(item);
      if (label) {
        pillClass = 'ph-pill-neutral';
        pillText = label;
      }
    }
    meta.append(el('span', `ph-pill ${pillClass}`, pillText));

    if (attention) {
      const btn = el('button', 'ph-btn ph-btn-xs ph-btn-soft-amber', attention.rowCta);
      btn.type = 'button';
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        openDrawer(item.id);
      });
      meta.append(btn);
    } else if (isPaused) {
      const btn = el('button', 'ph-btn ph-btn-xs ph-hover-act', '恢复推进');
      btn.type = 'button';
      btn.disabled = isBusy();
      btn.addEventListener('click', async ev => {
        ev.stopPropagation();
        if (pmBridge()?.needsResumeSelection?.(item)) return openSheetAction(item.id, 'resume');
        await runMutation('/api/projects-matters/matters', { action: 'resume', id: item.id }, '已恢复推进', item);
      });
      meta.append(btn, el('span', 'ph-chevron-hint', '›'));
    } else {
      const doneBtn = el('button', `ph-btn ph-btn-xs ph-btn-soft-green${isBlocked ? '' : ' ph-hover-act'}`, '完成 ✓');
      doneBtn.type = 'button';
      doneBtn.disabled = isBusy() || unmet.length > 0;
      if (unmet.length > 0) doneBtn.title = `需先完成前置事项「${unmet[0].title}」`;
      doneBtn.addEventListener('click', async ev => {
        ev.stopPropagation();
        await runMutation('/api/projects-matters/matters', { action: 'mark_done', id: item.id }, `已完成：${item.title}`, item);
      });
      meta.append(doneBtn, el('span', 'ph-chevron-hint', '›'));
    }

    row.append(dot, title, meta);
    return row;
  }

  function buildPlanRow(item, project, stateSnap) {
    const isSj = Boolean(project && project.mode !== 'external');
    const isPlan = item.status === 'plan';
    const isChecked = isSj && isPlan && uiState.selectedIds.includes(item.id);
    const unmet = getUnmetDeps(item.depIds, stateSnap);

    const row = el('div', `ph-plan-row${isChecked ? ' is-selected' : ''}`);
    row.setAttribute('data-ph-item-id', item.id);
    row.addEventListener('click', () => openDrawer(item.id));

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'ph-row-check';
    cb.checked = isChecked;
    if (isSj && isPlan) {
      cb.setAttribute('aria-label', `选择 ${item.title}`);
      cb.addEventListener('click', ev => ev.stopPropagation());
      cb.addEventListener('change', () => {
        if (cb.checked) {
          if (uiState.selectedIds.length >= MAX_BATCH_DISPATCH && !uiState.selectedIds.includes(item.id)) {
            cb.checked = false;
            showToast(`每次最多选 ${MAX_BATCH_DISPATCH} 项交给贾维斯`);
            return;
          }
          if (!uiState.selectedIds.includes(item.id)) uiState.selectedIds.push(item.id);
        } else {
          uiState.selectedIds = uiState.selectedIds.filter(id => id !== item.id);
        }
        renderMain();
      });
    } else {
      cb.title = unmet.length > 0 ? `需先完成前置事项「${unmet[0].title}」` : '勾选标记完成';
      cb.setAttribute('aria-label', `完成 ${item.title}`);
      cb.disabled = isBusy() || unmet.length > 0;
      cb.addEventListener('click', ev => ev.stopPropagation());
      cb.addEventListener('change', async () => {
        cb.checked = false;
        await runMutation('/api/projects-matters/matters', { action: 'mark_done', id: item.id }, `已完成：${item.title}`, item);
      });
    }

    const title = el('span', 'ph-plan-title', item.title);
    row.append(cb, title);

    if (item.note) {
      const warnLike = /不删|确认|设计方案|阻塞|先出/.test(item.note);
      row.append(el('span', `ph-row-note-quiet${warnLike ? ' is-warn' : ''}`, item.note));
    } else if (unmet.length > 0) {
      row.append(el('span', 'ph-row-note-quiet', `等待「${unmet[0].title}」`));
    }

    const acts = el('div', 'ph-plan-actions');
    if (item.status === 'idea') {
      if (isSj) {
        const btn = el('button', 'ph-btn ph-btn-xs ph-btn-soft-blue ph-hover-act', '交给贾维斯');
        btn.type = 'button';
        btn.disabled = isBusy();
        btn.addEventListener('click', ev => {
          ev.stopPropagation();
          dispatchItemsToJarvis([item], project);
        });
        acts.append(btn);
      } else {
        const btn = el('button', 'ph-btn ph-btn-xs ph-hover-act', '转为计划');
        btn.type = 'button';
        btn.disabled = isBusy();
        btn.addEventListener('click', async ev => {
          ev.stopPropagation();
          await runMutation('/api/projects-matters/matters', { action: 'update', id: item.id, status: 'plan' }, '已转为计划', item);
        });
        acts.append(btn);
      }
    } else if (isSj) {
      const btn = el('button', 'ph-btn ph-btn-xs ph-btn-soft-blue ph-hover-act', '交给贾维斯');
      btn.type = 'button';
      btn.disabled = isBusy();
      btn.addEventListener('click', ev => {
        ev.stopPropagation();
        dispatchItemsToJarvis([item], project);
      });
      acts.append(btn);
    } else {
      const btn = el('button', 'ph-btn ph-btn-xs ph-hover-act', '推进');
      btn.type = 'button';
      btn.disabled = isBusy();
      btn.addEventListener('click', async ev => {
        ev.stopPropagation();
        const warnPrefix = unmet.length > 0 ? `前置事项「${unmet[0].title}」还没完成，已开始处理：` : '已开始推进：';
        await runMutation('/api/projects-matters/matters', { action: 'update', id: item.id, status: 'active' }, `${warnPrefix}${item.title}`, item);
      });
      acts.append(btn);
    }
    acts.append(el('span', 'ph-chevron-hint', '›'));
    row.append(acts);
    return row;
  }

  function buildWorkInnerTab(project, stats, stateSnap) {
    const frag = document.createDocumentFragment();
    const isSj = project.mode !== 'external';

    if (stats.upstreamBlocked.length > 0) {
      const strip = el('div', 'ph-upstream-strip');
      strip.append(el('span', '', `需先完成前置事项：${stats.upstreamBlocked.map(d => d.title).join(' → ')}`));
      const firstDep = stats.upstreamBlocked[0];
      const goBtn = el('button', 'ph-btn ph-btn-xs ph-btn-soft-amber', '前往处理 →');
      goBtn.type = 'button';
      goBtn.addEventListener('click', () => {
        uiState.activeProjectId = firstDep.projectId || '__inbox__';
        uiState.innerTab = 'work';
        saveUiPrefs();
        renderMain();
        openDrawer(firstDep.id);
      });
      strip.append(goBtn);
      frag.append(strip);
    }

    const focusItems = [...stats.decisions, ...stats.active, ...stats.blocked, ...stats.paused];
    if (focusItems.length > 0) {
      const secBar = el('div', 'ph-sheet-sec-bar');
      secBar.append(el('span', 'ph-sheet-sec-label', `进行中与待处理 · ${focusItems.length}`));
      const groupWrap = el('div');
      for (const it of focusItems) groupWrap.append(buildFocusRow(it, project, stateSnap));
      frag.append(secBar, groupWrap);
    }

    const buckets = getPlanBuckets(project, stats);
    const totalPlanCount = stats.plan.length + stats.idea.length;
    const defaultExpandAll = totalPlanCount <= 3;

    if (buckets.length > 0) {
      const anyCollapsed = buckets.some(b => !isGroupExpanded(project, b.key, defaultExpandAll));
      const secBar = el('div', `ph-sheet-sec-bar${focusItems.length > 0 ? ' ph-sheet-sec-divider' : ''}`);
      secBar.append(el('span', 'ph-sheet-sec-label', `待办分组 · ${totalPlanCount} 项`));
      if (buckets.length > 1) {
        const toggleAllBtn = el('button', 'ph-btn ph-btn-xs ph-btn-ghost', anyCollapsed ? '全部展开' : '全部收起');
        toggleAllBtn.type = 'button';
        toggleAllBtn.addEventListener('click', () => {
          for (const b of buckets) uiState.expandedGroups[`${project.id}::${b.key}`] = anyCollapsed;
          saveUiPrefs();
          renderMain();
        });
        secBar.append(toggleAllBtn);
      }
      frag.append(secBar);

      const listContainer = el('div');
      for (const b of buckets) {
        const expanded = isGroupExpanded(project, b.key, defaultExpandAll);
        const previewText = b.items.map(x => x.title).join(' · ');

        const block = el('div', 'ph-module-block');
        const head = el('div', 'ph-module-head');
        head.setAttribute('role', 'button');
        head.tabIndex = 0;
        head.setAttribute('aria-expanded', String(expanded));
        head.setAttribute('data-ph-group-key', b.key);
        head.addEventListener('click', () => {
          setGroupExpanded(project.id, b.key, !expanded);
          renderMain();
        });
        head.addEventListener('keydown', ev => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            head.click();
          }
        });

        const left = el('div', 'ph-module-left');
        left.append(
          el('span', 'ph-module-caret', expanded ? '▾' : '▸'),
          el('span', 'ph-module-name', b.name),
          el('span', 'ph-module-count', `${b.items.length} 项`),
        );
        head.append(left);

        if (!expanded) {
          head.append(el('div', 'ph-module-preview', previewText));
        } else {
          const spacer = el('div');
          spacer.style.flex = '1';
          head.append(spacer);
        }

        const right = el('div', 'ph-module-right');
        if (expanded && isSj && b.kind === 'plan') {
          const batch = b.items.slice(0, MAX_BATCH_DISPATCH);
          const dispLabel = b.items.length > MAX_BATCH_DISPATCH
            ? `先交前 ${MAX_BATCH_DISPATCH} 项给贾维斯`
            : `整组交给贾维斯 (${b.items.length})`;
          const dispGroupBtn = el('button', 'ph-btn ph-btn-xs ph-btn-soft-blue', dispLabel);
          dispGroupBtn.type = 'button';
          dispGroupBtn.disabled = isBusy();
          dispGroupBtn.addEventListener('click', ev => {
            ev.stopPropagation();
            dispatchItemsToJarvis(batch, project);
          });
          right.append(dispGroupBtn);
        }
        head.append(right);
        block.append(head);

        if (expanded) {
          const modList = el('div', 'ph-module-list');
          for (const it of b.items) modList.append(buildPlanRow(it, project, stateSnap));
          block.append(modList);
        }
        listContainer.append(block);
      }
      frag.append(listContainer);
    }

    if (focusItems.length === 0 && buckets.length === 0) {
      frag.append(el('div', 'ph-empty-state', '当前项目暂无待办事项，点击右上角「+ 新增一条」添加新计划。'));
    }

    return frag;
  }

  function buildLogsInnerTab(project) {
    const frag = document.createDocumentFragment();
    const form = el('form', 'ph-log-compose');
    form.id = 'ph-proj-log-form';

    const inp = document.createElement('input');
    inp.className = 'ph-input';
    inp.id = 'ph-proj-log-input';
    inp.maxLength = 360;
    inp.required = true;
    inp.style.flex = '1';
    inp.style.background = 'var(--panel)';
    inp.placeholder = `+ 新增一条「${project.name}」的最新进展、会议结论或外部反馈…`;
    inp.value = uiState.projLogDraft;
    inp.addEventListener('input', () => { uiState.projLogDraft = inp.value; });

    const submitBtn = el('button', 'ph-btn ph-btn-sm', '记入进展');
    submitBtn.type = 'submit';
    submitBtn.disabled = isBusy();

    form.append(inp, submitBtn);
    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      const logText = inp.value.trim();
      if (!logText) return;
      const res = await runMutation('/api/projects-matters/projects', { action: 'add_log', id: project.id, logText }, '已记录项目进展', project);
      if (res.ok) {
        uiState.projLogDraft = '';
        renderMain();
      }
    });
    frag.append(form);

    const logs = Array.isArray(project.logs) ? project.logs : [];
    const list = el('div');
    if (logs.length === 0) {
      list.append(el('div', 'ph-empty-state', '暂无项目进展记录。'));
    } else {
      for (const lg of logs) {
        const row = el('div', 'ph-log-row');
        row.append(el('span', 'ph-log-time', formatClock(lg.at)), el('span', 'ph-log-text', lg.text));
        list.append(row);
      }
    }
    frag.append(list);
    return frag;
  }

  // Only the original dedicated verification system has project-level grants.
  const hasProjectVerification = projectId => {
    const state = client()?.state;
    return state?.globalCredentials !== true || state.verificationProjects?.includes(projectId) === true;
  };
  function modelTestButton(projectId, label = '测试环境') {
    const button = el('button', 'ph-btn ph-btn-sm', label);
    button.type = 'button';
    button.setAttribute('data-model-test', projectId);
    button.addEventListener('click', () => openModelTest(projectId));
    return button;
  }

  // Only project-scoped references and limits belong to this editor. Credentials
  // are entered in the native window, never in project drafts or web requests.
  function openModelTest(projectId) {
    const project = getProject(projectId);
    if (!hasProjectVerification(projectId) || !project || project.mode === 'external' || document.getElementById('ph-model-test')) return;
    const path = '/api/projects-matters/projects/' + encodeURIComponent(projectId) + '/model-test';
    const safe = text => typeof text === 'string' && text.trim() && text.length <= 240
      && !/[\u0000-\u001f<>]|(?:^|[^a-z0-9])sk-|bearer\s|api[_-]?key\s*[:=]|gh[pousr]_|github_pat_/i.test(text);
    const validId = id => safe(id) && /^[a-z0-9_:.+-]+$/i.test(id);
    const amount = n => Number.isFinite(n) && n >= 0;
    const money = n => n > 0 && n < 1 ? '不足 ¥0.01' : '¥' + (n / 100).toFixed(2);
    const dialog = el('dialog', 'ph-modal ph-model-test');
    dialog.id = 'ph-model-test';
    dialog.setAttribute('aria-labelledby', 'ph-model-title');
    const header = el('div', 'ph-modal-head');
    const heading = el('div');
    const title = el('h3', 'ph-modal-title', '真实模型验证');
    title.id = 'ph-model-title';
    heading.append(title, el('div', 'ph-section-sub', (safe(project.name) ? project.name : '当前项目') + ' · 测试环境'));
    const body = el('div', 'ph-modal-body');
    const notice = el('div', 'ph-model-notice');
    notice.setAttribute('role', 'status');
    const footer = el('div', 'ph-modal-foot');
    const form = el('form', 'ph-model-form');
    form.autocomplete = 'off';
    form.append(body, notice, footer);
    let busy = false, dirty = false, blocked = false, request, view, readBinding;
    function button(label, action, style = '', click) {
      const btn = el('button', 'ph-btn ' + style, label);
      btn.type = 'button';
      btn.dataset.modelAction = action;
      btn.addEventListener('click', click);
      return btn;
    }
    function close(force = false) {
      if (!force && busy && view) {
        if (!window.confirm('操作正在进行。关闭窗口无法撤回请求，请稍后刷新核对。确定关闭？')) return;
      } else if (!force && dirty && !window.confirm('放弃尚未保存的测试环境设置？')) return;
      request?.abort();
      window.removeEventListener('hashchange', leave);
      dialog.close?.();
      dialog.remove();
    }
    const leave = () => close(true);
    const closeButton = button('关闭', 'close', 'ph-btn-sm ph-btn-ghost', () => close());
    const reload = button('刷新', 'reload', 'ph-btn-sm', () => {
      if (!dirty || window.confirm('刷新会丢弃尚未保存的测试环境设置，继续吗？')) load();
    });
    // Revocation stays reachable while the credential window or a save owns the form.
    const disable = button('停用', 'disable', 'ph-btn-sm ph-btn-danger-ghost', () => {
      if (window.confirm('停用后将阻止新的真实请求，已发出的费用仍需结算。确定停用？')) load({ action: 'disable' });
    });
    header.append(heading, reload, closeButton);
    dialog.append(header, form);
    dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
    dialog.addEventListener('keydown', event => event.stopPropagation());
    window.addEventListener('hashchange', leave);
    document.body.append(dialog);
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute('open', '');
    form.addEventListener('input', () => { dirty = true; });
    form.addEventListener('change', () => { dirty = true; });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (busy || blocked || !view?.available || !readBinding) return;
      const binding = readBinding();
      if (binding) load({ action: 'bind', binding });
    });
    function feedback(text, error = false) {
      notice.textContent = text;
      notice.classList.toggle('is-error', error);
      notice.hidden = !text;
    }
    function validView(data) {
      if (Array.isArray(data?.departments)) {
        data.departments = data.departments.map(item => validId(item?.id) && !safe(item.name)
          ? { id: item.id, name: '部门 ' + item.id } : item);
      }
      const list = items => Array.isArray(items) && items.every(item => validId(item?.id) && safe(item.name))
        && new Set(items.map(item => item.id)).size === items.length;
      const b = data?.binding;
      return data?.projectId === projectId && Number.isSafeInteger(data.revision) && data.revision >= 0
        && typeof data.available === 'boolean' && list(data.departments) && list(data.connections)
        && Array.isArray(data.models) && data.models.every(validId) && new Set(data.models).size === data.models.length
        && (b === null || b && validId(b.connectionId) && typeof b.enabled === 'boolean' && validId(b.model)
          && Number.isSafeInteger(b.budgetFen) && Number.isSafeInteger(b.maxRequests) && Array.isArray(b.grants)
          && b.grants.every(g => validId(g.instanceId) && ['acceptance', 'development'].includes(g.purpose))
          && new Set(b.grants.map(g => g.instanceId)).size === b.grants.length)
        && amount(data.usage?.spentFen) && amount(data.usage.heldFen) && amount(data.usage.requests)
        && Number.isSafeInteger(data.pending) && data.pending >= 0 && Array.isArray(data.history);
    }
    async function load(change) {
      const stopping = change?.action === 'disable';
      if (!dialog.isConnected || (stopping ? !view?.binding?.enabled || disable.disabled : busy || (change && (blocked || !view)))) return;
      const current = getProject(projectId);
      if (!current || current.mode === 'external' || current.name !== project.name) {
        feedback('项目已变更，请关闭并重新打开测试环境。', true);
        return;
      }
      const native = ['create', 'rotate'].includes(change?.action);
      // A cancelled transport can still finish on the server. Only the latest
      // request may update the editor, including its error and busy state.
      const pending = new AbortController();
      const previous = request;
      request = pending;
      previous?.abort();
      const timeout = setTimeout(() => pending.abort(), native ? 180000 : 30000);
      busy = true;
      disable.disabled = stopping;
      reload.disabled = true;
      form.inert = true;
      form.setAttribute('aria-busy', 'true');
      feedback(stopping ? '正在停用真实模型验证…' : native ? '请切换到凭据服务账户，在本机凭据窗口中完成操作。' : change ? '正在保存…' : '正在读取测试环境…');
      try {
        const result = await client().api(path, change ? 'PUT' : 'GET', change && { revision: view.revision, ...change }, pending.signal);
        if (!dialog.isConnected || pending !== request) return;
        pending.signal.throwIfAborted();
        if (!validView(result) || stopping && (result.binding?.enabled !== false || result.revision <= view.revision)) throw new Error();
        view = result;
        blocked = false;
        dirty = false;
        render();
        const messages = {
          create: '连接已添加。请选择可使用的部门并设置额度。',
          rotate: '已更换密钥。', remove: result.available ? '已移除连接。' : '已解除连接，凭据服务恢复后清理密钥。', disable: '已停用真实模型验证。',
          bind: '已保存测试授权。实际调用和业务验证结果请查看原事项。',
        };
        feedback(messages[change?.action] || '');
        if (change) void pmBridge()?.refresh?.({ force: true });
      } catch (error) {
        if (!dialog.isConnected || pending !== request) return;
        // Unknown outcomes, stale versions and access failures never get replayed automatically.
        blocked = true;
        for (const control of form.querySelectorAll('button,input,select')) control.disabled = true;
        const text = error.status === 409 ? '设置已在别处更新，请刷新后核对。'
          : [401, 403].includes(error.status) ? '没有管理此项目测试环境的权限。'
          : error.status === 400 ? '设置未被接受，请刷新后核对连接、部门和额度。'
          : change ? '操作结果未确认，请刷新核对后再继续。' : '无法读取测试环境，请刷新重试。';
        feedback(stopping ? '尚未确认停用。' + text : text, true);
      } finally {
        clearTimeout(timeout);
        if (pending === request) {
          request = undefined;
          busy = false;
          form.inert = false;
          form.setAttribute('aria-busy', 'false');
          reload.disabled = false;
          disable.disabled = false;
        }
      }
    }
    function render() {
      const { binding, available, usage, pending, connections, departments, models } = view;
      body.replaceChildren();
      footer.replaceChildren();
      readBinding = null;
      const running = binding?.enabled;
      const strip = el('div', 'ph-model-strip');
      const summary = el('div', 'ph-model-row');
      const state = !available ? '服务不可用' : !binding ? '未绑定' : running ? view.ready === false ? '已授权，环境未就绪' : '已启用' : '已停用';
      summary.append(el('strong', '', binding ? 'DeepSeek · ' + binding.model : 'DeepSeek'),
        el('span', 'ph-pill ' + (available && running && view.ready !== false ? 'ph-pill-green' : 'ph-pill-amber'), state));
      strip.append(summary);
      if (safe(view.reason)) strip.append(el('div', 'ph-model-warning', view.reason));
      else if (!available) strip.append(el('div', 'ph-model-warning', '请先检查本机凭据服务和测试环境，再刷新。'));
      if (pending) strip.append(el('div', 'ph-model-warning', '有 ' + pending + ' 项验证等待处理。'));
      if (binding || usage.requests) {
        const stats = el('div', 'ph-model-stats');
        const remaining = binding ? Math.max(0, binding.budgetFen - usage.spentFen - usage.heldFen) : null;
        for (const [label, value] of [
          ['剩余额度', remaining === null ? '—' : money(remaining)], ['已用额度', money(usage.spentFen)],
          ['待结算', money(usage.heldFen)], ['请求次数', usage.requests + (binding ? ' / ' + binding.maxRequests : '')],
        ]) {
          const item = el('div');
          item.append(el('div', 'ph-field-label', label), el('strong', '', value));
          stats.append(item);
        }
        strip.append(stats);
        if (running && (!remaining || usage.requests >= binding.maxRequests)) {
          strip.append(el('div', 'ph-model-warning', '额度已用完，新的付费请求已暂停。'));
        }
      }
      body.append(strip);
      const field = (label, control) => {
        const wrap = el('label', 'ph-field');
        wrap.append(el('span', 'ph-field-label', label), control);
        return wrap;
      };
      const connection = el('select', 'ph-select');
      connection.id = 'ph-model-connection';
      connection.required = true;
      connection.append(new Option(connections.length ? '选择测试连接' : '尚无测试连接', ''));
      for (const entry of connections) connection.append(new Option(entry.name, entry.id));
      const bound = connections.find(row => row.id === binding?.connectionId);
      if (bound) connection.value = bound.id;
      else if (binding) body.append(el('div', 'ph-model-warning', '原连接不可用，请重新选择。'));
      connection.disabled = !connections.length;
      const model = el('select', 'ph-select');
      model.id = 'ph-model-choice';
      model.required = true;
      model.append(new Option(models.length ? '选择模型' : '暂无可用模型', ''));
      for (const name of models) model.append(new Option(name, name));
      if (binding && models.includes(binding.model)) model.value = binding.model;
      else if (binding) body.append(el('div', 'ph-model-warning', '原模型不可用，请重新选择。'));
      else if (models.length === 1) model.value = models[0];
      model.disabled = !available || !models.length;
      const controls = el('div', 'ph-model-row ph-model-selects');
      controls.append(field('测试连接', connection), field('调用模型', model));
      const create = button('添加连接', 'create', 'ph-btn-sm', () => {
        if (!dirty || window.confirm('添加连接后需重新填写未保存的设置，继续吗？')) load({ action: 'create' });
      });
      create.disabled = !available;
      controls.append(create);
      body.append(controls);
      const actions = el('div', 'ph-model-row');
      actions.append(el('span', 'ph-section-sub', '请切换到本机独立服务账户，在凭据窗口填写密钥。'));
      for (const [key, label] of [['rotate', '更换密钥'], ['remove', '移除连接']]) {
        const btn = button(label, key, 'ph-btn-xs ' + (key === 'remove' ? 'ph-btn-danger-ghost' : 'ph-btn-ghost'), () => {
          const selected = connections.find(row => row.id === connection.value);
          if (selected && window.confirm('确认对「' + selected.name + '」执行“' + label + '”？原授权可能中断，未保存的修改会被丢弃。')) {
            load({ action: key, connectionId: selected.id });
          }
        });
        const update = () => { btn.hidden = !connection.value; btn.disabled = key !== 'remove' && !available; };
        connection.addEventListener('change', update);
        update();
        actions.append(btn);
      }
      body.append(actions);
      if (connections.length || binding) {
        const grants = el('fieldset', 'ph-model-grants');
        grants.append(el('legend', 'ph-field-label', '部门与用途'));
        const rows = [...departments];
        for (const saved of binding?.grants || []) {
          if (!rows.some(entry => entry.id === saved.instanceId)) rows.push({ id: saved.instanceId, name: '原部门不可用', missing: true });
        }
        if (!rows.length) grants.append(el('div', 'ph-model-warning', '暂无可授权的部门。'));
        const purposes = rows.map(row => {
          const select = el('select', 'ph-select');
          select.disabled = !available;
          select.append(new Option('不授权', ''), new Option('独立验收', 'acceptance'), new Option('研发自测', 'development'));
          select.value = binding?.grants.find(grant => grant.instanceId === row.id)?.purpose || '';
          grants.append(field(row.name, select));
          return select;
        });
        body.append(grants);
        const caps = el('div', 'ph-field-grid-2');
        const cap = (id, label, step, max, value) => {
          const input = el('input', 'ph-input');
          input.type = 'number';
          input.step = step;
          input.min = step;
          input.max = max;
          input.required = true;
          input.id = 'ph-model-' + id;
          input.value = value;
          input.disabled = !available;
          caps.append(field(label, input));
          return input;
        };
        const budget = cap('budget', '费用上限（元）', '0.01', '10000', binding ? (binding.budgetFen / 100).toFixed(2) : '');
        const requests = cap('requests', '请求次数上限', '1', '100000', binding?.maxRequests ?? '');
        body.append(caps, el('div', 'ph-section-sub', '本项目中获得授权的部门共用额度。保存后，后续任务可发起付费请求。每次发送前会按模型能接收的最大内容量和本次输出上限预扣费用，余额不足时停止发送。页面金额为本地估算，实际费用以服务商账单为准。'));
        readBinding = () => {
          const selected = rows.flatMap((row, i) => purposes[i].value ? [{ instanceId: row.id, purpose: purposes[i].value }] : []);
          if (!connections.some(row => row.id === connection.value)) return feedback('请先选择测试连接。', true);
          if (!models.includes(model.value)) return feedback('请先选择调用模型。', true);
          if (!selected.length) return feedback('请至少选择一个部门，并指定使用用途。', true);
          if (selected.some(g => !departments.some(row => row.id === g.instanceId))) return feedback('请先取消对已失效部门的授权。', true);
          const budgetFen = Math.round(budget.valueAsNumber * 100);
          const maxRequests = requests.valueAsNumber;
          if (!Number.isSafeInteger(budgetFen) || budgetFen < 1 || budgetFen > 1000000 || !Number.isSafeInteger(maxRequests)
            || maxRequests < 1 || maxRequests > 100000) return feedback('请填写有效的费用和请求次数上限。', true);
          return { enabled: true, model: model.value, connectionId: connection.value, grants: selected, budgetFen, maxRequests };
        };
      }
      if (view.history.length) {
        const log = el('details', 'ph-model-history');
        log.append(el('summary', '', '最近使用记录'));
        for (const row of view.history) {
          const date = new Date(row?.time);
          if (!Number.isFinite(date.getTime()) || !safe(row.department) || !safe(row.status) || !amount(row.costFen) || !amount(row.requests)) continue;
          const item = el('div', 'ph-model-row');
          item.append(el('time', '', formatClock(date)), el('span', '', row.department), el('span', '', row.status),
            el('span', '', row.requests + ' 次 · ' + money(row.costFen)));
          log.append(item);
        }
        body.append(log);
      }
      if (running) header.insertBefore(disable, reload);
      else disable.remove();
      const save = el('button', 'ph-btn ph-btn-primary', running ? '保存授权' : '保存并启用');
      save.dataset.modelAction = 'bind';
      save.type = 'submit';
      save.disabled = !available || !models.length || !connections.length || !departments.length;
      footer.append(save);
    }
    load();
  }

  function buildAboutInnerTab(project, stateSnap) {
    const grid = el('div', 'ph-about-grid');

    const modeRow = el('div', 'ph-about-row');
    modeRow.append(el('div', 'ph-about-key', '跟进方式'));
    const modeVal = el('div', 'ph-about-val');
    if (project.mode !== 'external') {
      const p = el('span', 'ph-pill ph-pill-blue', `AI 协作 · ${orgLabel(project.defaultOrgId, stateSnap)}`);
      modeVal.append(p, document.createTextNode('（在「待办清单」里可将单项、整组或多项待办交给贾维斯）'));
    } else {
      const p = el('span', 'ph-pill ph-pill-neutral', '手动跟进');
      modeVal.append(p, document.createTextNode('（可随时在项目设置中切换为 AI 协作）'));
    }
    modeRow.append(modeVal);
    grid.append(modeRow);

    const goalRow = el('div', 'ph-about-row');
    goalRow.append(el('div', 'ph-about-key', '项目目标'));
    goalRow.append(el('div', 'ph-about-val', project.goal || '暂未填写'));
    grid.append(goalRow);

    const guardRow = el('div', 'ph-about-row');
    guardRow.append(el('div', 'ph-about-key', '项目规则与注意事项'));
    const guardVal = el('div', 'ph-about-val');
    if (project.guardrails) guardVal.append(el('div', 'ph-about-guardrail', project.guardrails));
    else guardVal.append(el('span', 'ph-section-sub', '暂无注意事项'));
    guardRow.append(guardVal);
    grid.append(guardRow);

    const grpRow = el('div', 'ph-about-row');
    grpRow.append(el('div', 'ph-about-key', '所属分组'));
    const grpVal = el('div', 'ph-about-val');
    const groups = Array.isArray(project.groups) ? project.groups : [];
    if (groups.length > 0) {
      for (const g of groups) {
        const pill = el('span', 'ph-pill ph-pill-neutral', g);
        pill.style.marginRight = '6px';
        grpVal.append(pill);
      }
    } else {
      grpVal.append(el('span', 'ph-section-sub', '还没有分组'));
    }
    grpRow.append(grpVal);
    grid.append(grpRow);

    if (Array.isArray(project.upstreamDeps) && project.upstreamDeps.length > 0) {
      const depRow = el('div', 'ph-about-row');
      depRow.append(el('div', 'ph-about-key', '前置事项'));
      const depVal = el('div', 'ph-about-val');
      for (const depId of project.upstreamDeps) {
        const depItem = getMatter(depId, stateSnap);
        if (!depItem) continue;
        const btn = el('button', `ph-btn ph-btn-xs ${depItem.status === 'done' ? 'ph-btn-soft-green' : 'ph-btn-soft-amber'}`, `${depItem.title}${depItem.status === 'done' ? ' ✓' : ''}`);
        btn.type = 'button';
        btn.style.marginRight = '6px';
        btn.addEventListener('click', () => {
          uiState.activeProjectId = depItem.projectId || '__inbox__';
          uiState.innerTab = 'work';
          renderMain();
          openDrawer(depItem.id);
        });
        depVal.append(btn);
      }
      depRow.append(depVal);
      grid.append(depRow);
    }

    const editActs = el('div');
    const editBtn = el('button', 'ph-btn ph-btn-sm', '编辑项目设置和负责部门');
    editBtn.type = 'button';
    editBtn.id = 'ph-edit-project-btn';
    editBtn.addEventListener('click', () => openProjectModal(project.id));
    editActs.append(editBtn);
    grid.append(editActs);

    return grid;
  }

  function buildDoneInnerTab(stats) {
    if (stats.done.length === 0) {
      return el('div', 'ph-empty-state', '本项目暂无已完成或已取消记录。');
    }
    const wrap = el('div');
    for (const it of stats.done) {
      const row = el('div', 'ph-done-row');
      row.setAttribute('data-ph-item-id', it.id);
      row.addEventListener('click', () => openDrawer(it.id));

      const dot = el('span', `ph-dot ${it.status === 'cancelled' ? 'ph-dot-muted' : 'ph-dot-green'}`);
      const title = el('span', 'ph-done-title', it.title);
      const timeSpan = el('span', 'ph-section-sub', it.doneAt ? formatClock(it.doneAt) : formatClock(it.updatedAt));
      const restoreBtn = el('button', 'ph-btn ph-btn-xs ph-hover-act', '恢复到计划');
      restoreBtn.type = 'button';
      restoreBtn.disabled = isBusy();
      restoreBtn.addEventListener('click', async ev => {
        ev.stopPropagation();
        await runMutation('/api/projects-matters/matters', { action: 'restore_plan', id: it.id }, '已恢复到计划', it);
      });
      row.append(dot, title, timeSpan, restoreBtn, el('span', 'ph-chevron-hint', '›'));
      wrap.append(row);
    }
    return wrap;
  }

  function buildInboxSheet(stateSnap) {
    const { inboxItems } = stateSnap;
    const sheet = el('div', 'ph-project-sheet');

    const head = el('div', 'ph-sheet-head');
    head.style.paddingBottom = '14px';
    const top = el('div', 'ph-sheet-head-top');
    const titleWrap = el('div', 'ph-sheet-title-wrap');
    titleWrap.append(
      el('h2', 'ph-sheet-title', '待归类'),
      el('span', 'ph-pill ph-pill-neutral', `${inboxItems.length} 条待整理`),
    );
    const toggleCap = el('button', `ph-btn ph-btn-sm ${uiState.inlineCaptureOpen ? '' : 'ph-btn-soft-blue'}`, uiState.inlineCaptureOpen ? '收起输入框' : '+ 新增一条');
    toggleCap.type = 'button';
    toggleCap.addEventListener('click', () => {
      uiState.inlineCaptureOpen = !uiState.inlineCaptureOpen;
      renderMain();
      if (uiState.inlineCaptureOpen) setTimeout(() => document.getElementById('ph-inbox-inline-title')?.focus(), 10);
    });
    top.append(titleWrap, toggleCap);
    head.append(top);
    sheet.append(head);

    if (uiState.inlineCaptureOpen) {
      const capWrap = el('div', 'ph-inline-capture-wrap');
      const form = el('form', 'ph-inline-capture-row');
      form.id = 'ph-inbox-inline-form';

      const titleInp = document.createElement('input');
      titleInp.className = 'ph-input ph-inline-capture-input';
      titleInp.id = 'ph-inbox-inline-title';
      titleInp.maxLength = 80;
      titleInp.required = true;
      titleInp.placeholder = '写下待办或想法，回车暂存到这里…';
      titleInp.value = uiState.inboxDraft.title;
      titleInp.addEventListener('input', () => { uiState.inboxDraft.title = titleInp.value; });

      const nextInp = document.createElement('input');
      nextInp.className = 'ph-input';
      nextInp.id = 'ph-inbox-inline-next';
      nextInp.maxLength = 1000;
      nextInp.style.width = '220px';
      nextInp.style.background = 'var(--panel)';
      nextInp.placeholder = '可选：补充说明';
      nextInp.value = uiState.inboxDraft.nextAction;
      nextInp.addEventListener('input', () => { uiState.inboxDraft.nextAction = nextInp.value; });

      const saveBtn = el('button', 'ph-btn ph-btn-primary ph-btn-sm', '保存');
      saveBtn.type = 'submit';
      saveBtn.disabled = isBusy();

      form.append(titleInp, nextInp, saveBtn);
      form.addEventListener('submit', async ev => {
        ev.preventDefault();
        const title = titleInp.value.trim();
        if (!title) return;
        const res = await runMutation('/api/projects-matters/matters', {
          action: 'create',
          projectId: null,
          status: 'idea',
          title,
          nextAction: nextInp.value.trim(),
          note: '',
        }, '已存入「待归类」');
        if (res.ok) {
          uiState.inboxDraft = { title: '', nextAction: '' };
          uiState.inlineCaptureOpen = false;
          renderMain();
        }
      });
      capWrap.append(form);
      sheet.append(capWrap);
    }

    const list = el('div');
    if (inboxItems.length === 0) {
      list.append(el('div', 'ph-empty-state', '这里暂时没有待归类的事项。'));
    } else {
      for (const it of inboxItems) {
        const row = el('div', 'ph-inbox-row');
        row.setAttribute('data-ph-item-id', it.id);
        const dot = el('span', 'ph-dot ph-dot-muted');
        const main = el('div', 'ph-inbox-main');
        main.append(el('div', 'ph-inbox-title', it.title));
        main.addEventListener('click', () => openDrawer(it.id));

        const acts = el('div', 'ph-inbox-actions');
        const attention = pmBridge().attentionPresentation(it);
        if (attention) {
          main.append(el('span', 'ph-pill ph-pill-amber', attention.pill));
          const review = el('button', 'ph-btn ph-btn-xs ph-btn-soft-amber', attention.rowCta);
          review.type = 'button';
          review.addEventListener('click', () => openDrawer(it.id));
          acts.append(review);
        }
        if (stateSnap.projects.length > 0) {
          const defaultTargetId = (uiState.inboxTargets[it.id] && getProject(uiState.inboxTargets[it.id], stateSnap))
            ? uiState.inboxTargets[it.id]
            : stateSnap.projects[0].id;
          uiState.inboxTargets[it.id] = defaultTargetId;

          const sel = document.createElement('select');
          sel.className = 'ph-select';
          sel.style.height = '28px';
          sel.style.fontSize = '12px';
          sel.setAttribute('aria-label', '选择目标项目');
          for (const p of stateSnap.projects) {
            const suffix = p.mode !== 'external' ? ` · ⚡ ${orgLabel(p.defaultOrgId, stateSnap)}` : ' · 手动';
            sel.append(new Option(`${p.name}${suffix}`, p.id, false, p.id === defaultTargetId));
          }
          sel.value = defaultTargetId;
          sel.addEventListener('change', () => {
            uiState.inboxTargets[it.id] = sel.value;
            renderMain();
          });

          const targetProj = getProject(defaultTargetId, stateSnap);
          const isTargetSj = Boolean(targetProj && targetProj.mode !== 'external');

          const assignBtn = el('button', 'ph-btn ph-btn-xs', '移入');
          assignBtn.type = 'button';
          assignBtn.disabled = isBusy();
          assignBtn.addEventListener('click', async ev => {
            ev.stopPropagation();
            if (!targetProj || !pmBridge().checkCurrentCard(targetProj, true)) return;
            const grp = Array.isArray(targetProj.groups) && targetProj.groups.length > 0 ? targetProj.groups[0] : '';
            if (it.status === 'idea') setGroupExpanded(targetProj.id, '__ideas__', true);
            else if (it.status === 'plan') setGroupExpanded(targetProj.id, grp || '常规计划', true);
            await runMutation('/api/projects-matters/matters', {
              action: 'assign',
              id: it.id,
              targetProjectId: targetProj.id,
              targetGroup: grp,
            }, `已移入「${targetProj.name}」`, it);
          });

          acts.append(sel, assignBtn);
          if (isTargetSj && it.status !== 'attention') {
            const dispBtn = el('button', 'ph-btn ph-btn-xs ph-btn-soft-blue', '移入并交给贾维斯');
            dispBtn.type = 'button';
            dispBtn.disabled = isBusy();
            dispBtn.addEventListener('click', async ev => {
              ev.stopPropagation();
              if (!pmBridge().checkCurrentCard(targetProj, true)) return;
              const grp = Array.isArray(targetProj.groups) && targetProj.groups.length > 0 ? targetProj.groups[0] : '';
              if (grp) setGroupExpanded(targetProj.id, grp, true);
              const assignRes = await runMutation('/api/projects-matters/matters', {
                action: 'assign',
                id: it.id,
                targetProjectId: targetProj.id,
                targetGroup: grp,
                targetStatus: 'plan',
              }, null, it);
              if (!assignRes.ok) return;
              const fresh = getMatter(it.id);
              if (fresh) await dispatchItemsToJarvis([fresh], targetProj);
            });
            acts.append(dispBtn);
          }
        } else {
          const hint = el('span', 'ph-section-sub', '新建项目后就可以移入');
          acts.append(hint);
        }

        row.append(dot, main, acts);
        list.append(row);
      }
    }
    sheet.append(list);
    return sheet;
  }

  function buildProjectBody(stateSnap) {
    const body = el('div', 'ph-project-body');
    body.id = 'ph-project-body';

    ensureValidActiveProject(stateSnap);

    if (uiState.activeProjectId === '__inbox__') {
      body.append(buildInboxSheet(stateSnap));
      return body;
    }

    const project = getProject(uiState.activeProjectId, stateSnap);
    if (!project) {
      const emptyCard = el('div', 'ph-empty-card');
      emptyCard.append(
        el('h2', 'ph-empty-card-title', '还没有建立项目'),
        el('p', 'ph-empty-card-desc', '可以请贾维斯一起处理，也可以自己跟进。还没想好放在哪个项目的待办，先放到「待归类」。'),
      );
      const actRow = el('div');
      actRow.style.display = 'flex';
      actRow.style.gap = '8px';
      const addProj = el('button', 'ph-btn ph-btn-primary ph-btn-sm', '+ 新建第一个项目');
      addProj.type = 'button';
      addProj.addEventListener('click', () => openProjectModal(null));
      const capBtn = el('button', 'ph-btn ph-btn-sm', '+ 新建待办');
      capBtn.type = 'button';
      capBtn.addEventListener('click', () => openCaptureModal());
      actRow.append(addProj, capBtn);
      emptyCard.append(actRow);
      body.append(emptyCard);
      return body;
    }

    const stats = getProjectStats(project, stateSnap);
    const isSj = project.mode !== 'external';
    const groups = Array.isArray(project.groups) ? project.groups : [];
    const activeInner = uiState.innerTab || 'work';

    const sheet = el('div', 'ph-project-sheet');
    const head = el('div', 'ph-sheet-head');
    const headTop = el('div', 'ph-sheet-head-top');
    const titleWrap = el('div', 'ph-sheet-title-wrap');
    titleWrap.append(el('h2', 'ph-sheet-title', project.name));
    if (isSj) {
      titleWrap.append(el('span', 'ph-pill ph-pill-blue', `⚡ ${orgLabel(project.defaultOrgId, stateSnap)}`));
    } else {
      titleWrap.append(el('span', 'ph-pill ph-pill-neutral', '手动跟进'));
    }

    const toggleCapBtn = el('button', `ph-btn ph-btn-sm ${uiState.inlineCaptureOpen ? '' : 'ph-btn-soft-blue'}`, uiState.inlineCaptureOpen ? '收起' : '+ 新增一条');
    toggleCapBtn.type = 'button';
    toggleCapBtn.id = 'ph-toggle-inline-capture';
    toggleCapBtn.addEventListener('click', () => {
      uiState.inlineCaptureOpen = !uiState.inlineCaptureOpen;
      renderMain();
      if (uiState.inlineCaptureOpen) setTimeout(() => document.getElementById('ph-inline-title')?.focus(), 10);
    });
    const actions = el('div', 'ph-model-row');
    if (isSj && hasProjectVerification(project.id)) actions.append(modelTestButton(project.id));
    actions.append(toggleCapBtn);
    headTop.append(titleWrap, actions);
    head.append(headTop);

    const innerTabsEl = el('div', 'ph-inner-tabs');
    innerTabsEl.setAttribute('role', 'tablist');
    innerTabsEl.setAttribute('aria-label', '项目内容分类');
    const tabDefs = [
      { id: 'work', label: '待办清单', count: stats.totalOpen },
      { id: 'logs', label: '进展记录', count: (project.logs || []).length },
      { id: 'about', label: '项目说明', count: null },
      { id: 'done', label: '已完成', count: stats.done.length },
    ];
    for (const t of tabDefs) {
      const btn = el('button', 'ph-inner-tab');
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('data-ph-inner-tab', t.id);
      btn.setAttribute('aria-selected', String(activeInner === t.id));
      btn.append(el('span', '', t.label));
      if (t.count !== null) btn.append(el('span', 'ph-inner-tab-cnt', String(t.count)));
      btn.addEventListener('click', () => {
        uiState.innerTab = t.id;
        uiState.selectedIds = [];
        renderMain();
      });
      innerTabsEl.append(btn);
    }
    head.append(innerTabsEl);
    sheet.append(head);

    if (uiState.inlineCaptureOpen) {
      const capWrap = el('div', 'ph-inline-capture-wrap');
      const form = el('form', 'ph-inline-capture-row');
      form.id = 'ph-inline-form';

      const inp = document.createElement('input');
      inp.className = 'ph-input ph-inline-capture-input';
      inp.id = 'ph-inline-title';
      inp.maxLength = 80;
      inp.required = true;
      inp.placeholder = `为「${project.name}」新增待办，回车保存…`;
      inp.value = uiState.inlineDraft.title;
      inp.addEventListener('input', () => { uiState.inlineDraft.title = inp.value; });

      const statusSel = document.createElement('select');
      statusSel.className = 'ph-select';
      statusSel.id = 'ph-inline-status';
      statusSel.setAttribute('aria-label', '分类');
      for (const [val, label] of [['plan', '计划'], ['active', '推进中'], ['blocked', '受阻'], ['idea', '想法']]) {
        statusSel.append(new Option(label, val));
      }
      statusSel.value = uiState.inlineDraft.status || 'plan';
      statusSel.addEventListener('change', () => { uiState.inlineDraft.status = statusSel.value; });

      const groupSel = document.createElement('select');
      groupSel.className = 'ph-select';
      groupSel.id = 'ph-inline-group';
      groupSel.setAttribute('aria-label', '所属分组');
      for (const g of groups) groupSel.append(new Option(g, g));
      groupSel.append(new Option('不分组', ''));
      // An empty string is an explicit choice of no group. Only initialize
      // when the draft is new or its previous group is no longer available.
      const draft = uiState.inlineDraft;
      if (draft.group === undefined || (draft.group && !groups.includes(draft.group))) {
        draft.group = groups[0];
        draft._init.group = draft.group;
      }
      groupSel.value = draft.group ?? '';
      groupSel.addEventListener('change', () => { uiState.inlineDraft.group = groupSel.value; });

      const saveBtn = el('button', 'ph-btn ph-btn-sm', '保存');
      saveBtn.type = 'submit';
      saveBtn.disabled = isBusy();

      form.append(inp, statusSel, groupSel, saveBtn);

      const handleInlineCreate = async andDispatch => {
        const title = inp.value.trim();
        if (!title) { showToast('请先输入需求或计划内容'); inp.focus(); return; }
        const stVal = andDispatch ? 'plan' : statusSel.value;
        const grpVal = groupSel.value;
        const newId = makeClientId('m');
        if (stVal === 'plan') setGroupExpanded(project.id, grpVal || '常规计划', true);
        else if (stVal === 'idea') setGroupExpanded(project.id, '__ideas__', true);

        const res = await runMutation('/api/projects-matters/matters', {
          action: 'create',
          id: newId,
          projectId: project.id,
          status: stVal,
          group: grpVal,
          title,
        }, andDispatch ? null : `已记入「${STATUS_LABELS[stVal] || stVal}」`);
        if (!res.ok) return;

        uiState.inlineDraft = newMatterDraft({ group: groups.length ? grpVal : undefined });
        uiState.inlineCaptureOpen = false;
        uiState.innerTab = 'work';

        if (andDispatch && isSj) {
          const created = getMatter(newId);
          if (created) await dispatchItemsToJarvis([created], project);
        } else {
          renderMain();
        }
      };

      form.addEventListener('submit', ev => {
        ev.preventDefault();
        handleInlineCreate(false);
      });

      if (isSj) {
        const dispBtn = el('button', 'ph-btn ph-btn-sm ph-btn-primary', '保存并交给贾维斯');
        dispBtn.type = 'button';
        dispBtn.id = 'ph-inline-save-dispatch';
        dispBtn.disabled = isBusy();
        dispBtn.addEventListener('click', () => handleInlineCreate(true));
        form.append(dispBtn);
      }

      capWrap.append(form);
      sheet.append(capWrap);
    }

    const contentWrap = el('div');
    if (activeInner === 'work') contentWrap.append(buildWorkInnerTab(project, stats, stateSnap));
    else if (activeInner === 'logs') contentWrap.append(buildLogsInnerTab(project));
    else if (activeInner === 'about') contentWrap.append(buildAboutInnerTab(project, stateSnap));
    else if (activeInner === 'done') contentWrap.append(buildDoneInnerTab(stats));
    sheet.append(contentWrap);

    body.append(sheet);
    return body;
  }

  /* ======================== RENDER SIMPLIFIED OVERVIEW VIEW ======================== */
  function buildOverviewView(stateSnap) {
    const body = el('div', 'ph-overview-body');
    body.id = 'ph-overview-body';

    const attentionRows = [];
    for (const m of stateSnap.attentionItems) {
      const proj = getProject(m.projectId, stateSnap);
      const attention = pmBridge().attentionPresentation(m);
      const row = el('div', 'ph-ov-list-row is-warn');
      row.setAttribute('data-ph-ov-item', m.id);
      row.addEventListener('click', () => {
        uiState.activeSubTab = 'projects';
        uiState.activeProjectId = m.projectId || '__inbox__';
        uiState.innerTab = 'work';
        saveUiPrefs();
        renderMain();
        openDrawer(m.id);
      });

      const dot = el('span', 'ph-dot ph-dot-amber');
      dot.setAttribute('aria-hidden', 'true');
      const main = el('div', 'ph-ov-main');
      const pCol = el('div', 'ph-ov-proj-col');
      pCol.append(
        el('span', 'ph-ov-proj-name', proj ? proj.name : '待归类'),
        el('span', `ph-ov-type-tag ${attention ? 'is-sj' : 'is-warn'}`, attention?.manualCue ? '核对后验收' : attention?.pill || '阻塞中'),
      );
      const stCol = el('span', 'ph-ov-status-col is-strong', m.title);
      main.append(pCol, stCol);
      row.append(dot, main);

      if (attention?.acceptance) {
        const accept = el('button', 'ph-btn ph-btn-xs pm-btn-solid emerald', '验收通过');
        accept.type = 'button';
        if (attention.manualCue) accept.title = attention.manualCue;
        accept.setAttribute('aria-label', `${attention.manualCue || ''}验收通过并完成「${m.title}」`);
        accept.disabled = isBusy();
        accept.addEventListener('click', async ev => {
          ev.stopPropagation();
          if (accept.disabled || isBusy()) return;
          accept.disabled = true;
          try {
            await pmBridge().acceptDoneOnMatter(m);
          } finally {
            accept.disabled = isBusy();
          }
        });
        row.append(accept);
      } else if (attention && Array.isArray(m.options) && m.options.length > 0) {
        const recIdx = Math.max(0, m.options.findIndex(o => o.recommended));
        const opt = m.options[recIdx];
        const actBtn = el('button', 'ph-btn ph-btn-xs ph-btn-primary', opt.title);
        actBtn.type = 'button';
        actBtn.disabled = isBusy();
        actBtn.addEventListener('click', ev => {
          ev.stopPropagation();
          pmBridge()?.confirmOptionOnMatter?.(m, recIdx);
        });
        row.append(actBtn);
      } else if (attention) {
        const review = el('button', 'ph-btn ph-btn-xs ph-btn-soft-amber', attention.rowCta);
        review.type = 'button';
        row.append(review);
      } else if (m.status === 'blocked') {
        const unmet = getUnmetDeps(m.depIds, stateSnap);
        const doneBtn = el('button', 'ph-btn ph-btn-xs ph-btn-soft-green', '标为完成 ✓');
        doneBtn.type = 'button';
        doneBtn.disabled = isBusy() || unmet.length > 0;
        if (unmet.length > 0) doneBtn.title = `需先完成前置事项「${unmet[0].title}」`;
        doneBtn.addEventListener('click', async ev => {
          ev.stopPropagation();
          await runMutation('/api/projects-matters/matters', { action: 'mark_done', id: m.id }, `已完成：${m.title}`, m);
        });
        row.append(doneBtn);
      }
      if (!attention || attention.acceptance || m.options?.length) row.append(el('span', 'ph-chevron-hint', '›'));
      attentionRows.push(row);
    }

    for (const proj of stateSnap.projects) {
      const stats = getProjectStats(proj, stateSnap);
      if (stats.upstreamBlocked.length === 0) continue;
      const row = el('div', 'ph-ov-list-row is-warn');
      row.addEventListener('click', () => {
        uiState.activeSubTab = 'projects';
        uiState.activeProjectId = proj.id;
        uiState.innerTab = 'work';
        saveUiPrefs();
        renderMain();
      });
      const dot = el('span', 'ph-dot ph-dot-amber');
      const main = el('div', 'ph-ov-main');
      const pCol = el('div', 'ph-ov-proj-col');
      pCol.append(el('span', 'ph-ov-proj-name', proj.name), el('span', 'ph-ov-type-tag is-warn', '等待前置事项'));
      main.append(pCol, el('span', 'ph-ov-status-col is-strong', `需先完成：${stats.upstreamBlocked.map(d => d.title).join(' → ')}`));
      row.append(dot, main, el('span', 'ph-chevron-hint', '›'));
      attentionRows.push(row);
    }

    const attnCard = el('section', `ph-section-card${attentionRows.length > 0 ? ' section-amber' : ''}`);
    const attnHead = el('div', 'ph-section-head');
    const attnTitleWrap = el('div', 'ph-section-title-wrap');
    attnTitleWrap.append(
      el('span', `ph-dot ${attentionRows.length > 0 ? 'ph-dot-amber' : 'ph-dot-green'}`),
      el('h2', 'ph-section-title', '当前需关注'),
      el('span', 'ph-section-sub', `${attentionRows.length} 项`),
    );
    attnHead.append(attnTitleWrap);
    attnCard.append(attnHead);
    const attnList = el('div');
    if (attentionRows.length === 0) {
      const emp = el('div', 'ph-empty-state', '目前没有受阻或需要你处理的事项 ✓');
      emp.style.padding = '20px';
      attnList.append(emp);
    } else {
      for (const r of attentionRows) attnList.append(r);
    }
    attnCard.append(attnList);
    body.append(attnCard);

    const projCard = el('section', 'ph-section-card');
    const projHead = el('div', 'ph-section-head');
    const projTitleWrap = el('div', 'ph-section-title-wrap');
    projTitleWrap.append(
      el('span', 'ph-dot ph-dot-blue'),
      el('h2', 'ph-section-title', '全部项目'),
      el('span', 'ph-section-sub', `${stateSnap.projects.length} 个项目`),
    );
    projHead.append(projTitleWrap);
    projCard.append(projHead);

    const projList = el('div');
    for (const proj of stateSnap.projects) {
      const stats = getProjectStats(proj, stateSnap);
      const hasWarn = stats.decisions.length > 0 || stats.blocked.length > 0 || stats.upstreamBlocked.length > 0;
      const dotClass = proj.mode !== 'external'
        ? (stats.decisions.length > 0 ? 'ph-dot-amber' : 'ph-dot-blue')
        : (hasWarn ? 'ph-dot-amber' : 'ph-dot-muted');

      let summary = '暂无待办';
      if (stats.decisions.length > 0) summary = `等你处理：${stats.decisions[0].title}`;
      else if (stats.active.length > 0) summary = `推进中：${stats.active[0].title}`;
      else if (stats.blocked.length > 0) summary = `受阻：${stats.blocked[0].title}`;
      else if (stats.upstreamBlocked.length > 0) summary = `等待前置事项：${stats.upstreamBlocked.map(d => d.title).join(' → ')}`;
      else if (stats.plan.length > 0) summary = `计划：${stats.plan[0].title}${stats.plan.length > 1 ? ` 等 ${stats.plan.length} 项` : ''}`;

      const row = el('div', 'ph-ov-list-row');
      row.setAttribute('data-ph-ov-proj', proj.id);
      row.addEventListener('click', () => {
        uiState.activeSubTab = 'projects';
        uiState.activeProjectId = proj.id;
        uiState.innerTab = 'work';
        saveUiPrefs();
        renderMain();
      });
      const main = el('div', 'ph-ov-main');
      const pCol = el('div', 'ph-ov-proj-col');
      pCol.append(
        el('span', 'ph-ov-proj-name', proj.name),
        el('span', `ph-ov-type-tag ${proj.mode !== 'external' ? 'is-sj' : ''}`, proj.mode !== 'external' ? 'AI' : '手动'),
      );
      main.append(pCol, el('span', 'ph-ov-status-col', summary));
      row.append(el('span', `ph-dot ${dotClass}`), main, el('span', 'ph-ov-count-col', `${stats.totalOpen} 项`), el('span', 'ph-chevron-hint', '›'));
      projList.append(row);
    }

    const inboxCount = stateSnap.inboxItems.length;
    const inboxRow = el('div', 'ph-ov-list-row ph-ov-foot-row');
    inboxRow.setAttribute('data-ph-ov-proj', '__inbox__');
    inboxRow.addEventListener('click', () => {
      uiState.activeSubTab = 'projects';
      uiState.activeProjectId = '__inbox__';
      saveUiPrefs();
      renderMain();
    });
    const iMain = el('div', 'ph-ov-main');
    const iCol = el('div', 'ph-ov-proj-col');
    iCol.append(el('span', 'ph-ov-proj-name', '待归类'));
    iMain.append(iCol, el('span', 'ph-ov-status-col', '暂存未归属项目的灵感与待办'));
    inboxRow.append(el('span', 'ph-dot ph-dot-muted'), iMain, el('span', 'ph-ov-count-col', `${inboxCount} 条`), el('span', 'ph-chevron-hint', '›'));
    projList.append(inboxRow);

    projCard.append(projList);
    body.append(projCard);
    return body;
  }

  function renderBatchBar(stateSnap) {
    uiState.selectedIds = uiState.selectedIds.filter(id => {
      const m = getMatter(id, stateSnap);
      return m && m.kind !== 'inquiry' && m.projectId === uiState.activeProjectId && m.status === 'plan';
    });

    const count = uiState.selectedIds.length;
    if (!uiState.active || uiState.activeSubTab !== 'projects' || uiState.innerTab !== 'work' || count === 0) {
      batchBarEl.hidden = true;
      batchBarEl.replaceChildren();
      return;
    }

    const proj = getProject(uiState.activeProjectId, stateSnap);
    if (!proj || proj.mode === 'external') {
      batchBarEl.hidden = true;
      batchBarEl.replaceChildren();
      return;
    }

    batchBarEl.hidden = false;
    const label = el('span', 'ph-batch-bar-label', `已选 ${count} 项`);
    const dispBtn = el('button', 'ph-batch-btn-primary', `交给 ${proj.defaultOrgId ? orgLabel(proj.defaultOrgId, stateSnap) : '贾维斯'} 处理`);
    dispBtn.type = 'button';
    dispBtn.id = 'ph-batch-dispatch';
    dispBtn.disabled = isBusy();
    dispBtn.addEventListener('click', () => {
      const list = uiState.selectedIds.map(id => getMatter(id, stateSnap)).filter(Boolean);
      if (list.length) dispatchItemsToJarvis(list, proj);
    });

    const chatBtn = el('button', 'ph-batch-btn-light', '在对话中讨论');
    chatBtn.type = 'button';
    chatBtn.id = 'ph-batch-chat';
    chatBtn.addEventListener('click', () => {
      const list = uiState.selectedIds.map(id => getMatter(id, stateSnap)).filter(Boolean);
      if (!list.length) return;
      uiState.selectedIds = [];
      if (list.length === 1) {
        location.hash = '';
        pmBridge()?.openInMainChatWithTag?.(list[0]);
      } else {
        const text = `请帮我梳理并评估项目「${proj.name}」的以下 ${list.length} 项计划：\n${list.map((x, i) => `${i + 1}. ${x.title}`).join('\n')}`;
        client()?.contextTags?.setBatchMatterContext?.(list, proj);
        location.hash = '';
        const inp = document.getElementById('input');
        if (inp) {
          const prevVal = inp.value.trim();
          inp.value = prevVal ? `${prevVal}\n\n${text}` : text;
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
      setTimeout(() => document.getElementById('input')?.focus(), 0);
    });

    const clearBtn = el('button', 'ph-batch-btn-light', '取消选择');
    clearBtn.type = 'button';
    clearBtn.id = 'ph-batch-clear';
    clearBtn.addEventListener('click', () => {
      uiState.selectedIds = [];
      renderMain();
    });

    batchBarEl.replaceChildren(label, dispBtn, chatBtn, clearBtn);
  }

  /* ======================== L3 RIGHT DETAIL DRAWER ======================== */
  function drawerFields(item) {
    return {
      title: item.title || '',
      projectId: item.projectId || '',
      status: item.status || 'plan',
      group: item.group || '',
      nextAction: item.nextAction || '',
      note: item.note || '',
      depIds: Array.isArray(item.depIds) ? [...item.depIds] : [],
      scope: item.scope || '',
      acceptanceCriteria: item.acceptanceCriteria || '',
      targetMilestone: item.kind === 'inquiry' ? '' : item.targetMilestone || '方案设计',
      involvement: item.involvement || 'deep',
    };
  }

  function changedDrawerFields(draft) {
    const base = drawerFields(draft.original);
    return Object.keys(base).filter(key => key === 'depIds'
      ? JSON.stringify(draft.depIds) !== JSON.stringify(base.depIds)
      : draft[key] !== base[key]);
  }

  function drawerHasEdits(d) {
    return Boolean(d?.original && (d.logInput.trim() || d.reconfirmAutonomy || changedDrawerFields(d).length));
  }

  function openDrawer(itemId) {
    uiState.drawerItemId = itemId;
    uiState.drawerDraft = null;
    renderDrawer();
  }

  function closeDrawer() {
    getWorkspace()?.delivery('drawer', null);
    uiState.drawerItemId = null;
    uiState.drawerDraft = null;
    drawerBackdropEl.hidden = true;
    drawerBackdropEl.replaceChildren();
  }

  function refreshDrawer() {
    if (!uiState.drawerItemId || uiState.submitting) return;
    const field = document.activeElement;
    const editing = drawerBackdropEl.contains(field) && field.matches('input, textarea, select');
    // Keep an active editor intact unless a render during saving left
    // its controls disabled. Preserve the draft and restore focus below.
    if (editing && drawerHasEdits(uiState.drawerDraft) &&
        !drawerBackdropEl.querySelector('.ph-detail-drawer[aria-busy="true"]')) return;
    renderDrawer();
    if (editing && field.id) {
      const next = document.getElementById(field.id);
      next?.focus({ preventScroll: true });
      if (field.selectionStart != null) next?.setSelectionRange(field.selectionStart, field.selectionEnd);
    }
  }

  function renderDrawer() {
    if (typeof document === 'undefined' || !document.defaultView || !rootEl?.isConnected) return;
    if (!uiState.active || !uiState.drawerItemId) {
      drawerBackdropEl.hidden = true;
      drawerBackdropEl.replaceChildren();
      return;
    }
    const stateSnap = snapshot();
    const item = getMatter(uiState.drawerItemId, stateSnap);
    if (!item) {
      closeDrawer();
      return;
    }

    const previousBody = drawerBackdropEl.querySelector('.ph-drawer-body');
    const scrollTop = previousBody?.dataset.matterId === item.id ? previousBody.scrollTop : 0;
    const isInquiry = item.kind === 'inquiry';
    // Refresh the displayed record and its comparison base together after a
    // conflict. A draft with local edits must keep its original comparison base.
    const previous = uiState.drawerDraft;
    if (!previous || previous.itemId !== item.id ||
        (previous.original !== item && !drawerHasEdits(previous))) {
      uiState.drawerDraft = {
        original: item, itemId: item.id,
        ...drawerFields(item),
        reconfirmAutonomy: false,
        logInput: '',
      };
    }
    const draft = uiState.drawerDraft;
    async function commitDrawerAction(action) {
      if (!pmBridge().checkCurrentCard(draft.original)) {
        refreshDrawer();
        return;
      }
      const result = await action();
      if (uiState.drawerDraft !== draft || result?.scopeChanged || (!result?.ok && !result?.committed)) return;
      const latest = getMatter(item.id);
      if (latest && drawerHasEdits(draft)) {
        // A GET can apply the committed change before its PUT reply arrives.
        // Keep only edits made locally, including those made during the request.
        const fields = drawerFields(latest);
        for (const key of changedDrawerFields(draft)) fields[key] = draft[key];
        Object.assign(draft, fields, { original: latest });
        showToast(`${toastHostEl.textContent || '事项已更新'}。未保存的修改已保留，请核对后再保存。`);
      } else {
        uiState.drawerDraft = null;
      }
      renderDrawer();
    }
    const proj = draft.projectId ? getProject(draft.projectId, stateSnap) : null;
    const involvementVisible = proj?.mode !== 'external';
    const needsReconfirmation = item.involvement === 'auto' && item.autonomyGranted === false;
    const groups = proj && Array.isArray(proj.groups) ? proj.groups : [];
    const unmet = getUnmetDeps(item.depIds, stateSnap);

    drawerBackdropEl.hidden = false;
    const drawer = el('aside', 'ph-detail-drawer');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-busy', String(isBusy()));
    drawer.setAttribute('aria-label', '事项详情');

    const head = el('div', 'ph-drawer-head');
    const headTitle = el('h2', 'ph-drawer-head-title', `${proj ? proj.name : '待归类'} · 事项详情`);
    headTitle.id = 'ph-drawer-head-title';
    if (isInquiry) headTitle.append(' ', el('span', 'pm-mini-badge inquiry', '仅查询'));
    const closeBtn = el('button', 'ph-btn ph-btn-sm ph-btn-ghost', '关闭 Esc');
    closeBtn.type = 'button';
    closeBtn.id = 'ph-close-drawer';
    closeBtn.addEventListener('click', closeDrawer);
    head.append(headTitle, closeBtn);

    const body = el('div', 'ph-drawer-body');
    body.id = 'ph-drawer-body';
    body.dataset.matterId = item.id;
    if (hasProjectVerification(proj?.id) && proj && proj.mode !== 'external' && item.modelTestRequired === true) {
      const callout = el('div', 'ph-model-row ph-model-warning');
      callout.append(el('span', '', '真实模型验证需要配置测试环境。'), modelTestButton(proj.id, '去配置'));
      body.append(callout);
    }

    const attention = pmBridge().attentionPresentation(item);
    if (attention) {
      const box = el('div', 'ph-decision-box');
      box.append(el('div', 'ph-decision-title', attention.title));
      const options = Array.isArray(item.options) ? item.options : [];
      if (attention.followup && options.length === 0) {
        const sub = typeof item.shortSub === 'string' ? item.shortSub.trim() : '';
        const copy = pmBridge()?.followupCopy?.(item) || {
          prompt: sub
            ? `${sub}。当前没有需要你回答的问题，你可以在对话里让团队重新处理，或者直接暂停、取消这件事。`
            : '上次任务已结束，当前没有需要你回答的问题。你可以在对话里让团队重新处理，或者直接暂停、取消这件事。',
          note: '',
        };
        box.append(el('div', 'ph-decision-prompt', copy.prompt));
        if (copy.note) box.append(el('div', 'pm-audit-note', copy.note));
        const acts = el('div', 'ph-decision-actions');
        const chatBtn = el('button', 'ph-btn ph-btn-sm ph-btn-ghost', '去对话继续安排 →');
        chatBtn.type = 'button';
        chatBtn.addEventListener('click', () => {
          closeDrawer();
          location.hash = '';
          pmBridge()?.openInMainChatWithTag?.(item);
        });
        acts.append(chatBtn);
        if (!['done', 'cancelled'].includes(item.status)) {
          const cancelBtn = el('button', 'ph-btn ph-btn-sm ph-btn-ghost', '取消事项');
          cancelBtn.type = 'button';
          cancelBtn.disabled = isBusy();
          cancelBtn.addEventListener('click', async () => {
            if (window.confirm(`确定取消事项「${item.title}」吗？已有成果和历史记录会保留。`) !== true) return;
            await commitDrawerAction(async () => {
              const res = await runMutation('/api/projects-matters/matters', { action: 'cancel', id: item.id }, '', item);
              if (!res.ok) return res;
              if (pmBridge()?.getMatter?.(item.id)?.status !== 'cancelled') {
                showToast('还没有确认取消结果，请核对最新状态。');
                return { ...res, ok: false };
              }
              showToast('已取消该事项');
              return res;
            });
          });
          acts.append(cancelBtn);
        }
        box.append(acts);
      } else {
        if (item.needAction) box.append(el('div', 'ph-decision-prompt', item.needAction));
        if (attention.acceptance) {
          const checks = pmBridge().acceptanceReport(item);
          const ul = el('ul', 'ph-accept-checks');
          for (const c of checks) ul.append(el('li', '', c));
          box.append(ul);
          const acts = el('div', 'ph-decision-actions');
          const passBtn = el('button', 'ph-btn ph-btn-sm pm-btn-solid emerald', '验收通过，事项完成');
          passBtn.id = 'pm-accept-done-btn';
          passBtn.type = 'button';
          passBtn.disabled = isBusy();
          passBtn.addEventListener('click', async () => {
            passBtn.disabled = true;
            try {
              await commitDrawerAction(() => pmBridge().acceptDoneOnMatter(item));
            } finally {
              passBtn.disabled = isBusy();
            }
          });
          acts.append(passBtn);
          const advance = pmBridge().nextAdvanceMilestone(item);
          if (advance?.nextMs) {
            const advBtn = el('button', 'ph-btn ph-btn-sm ph-btn-soft-blue', advance.label);
            advBtn.type = 'button';
            advBtn.disabled = isBusy();
            advBtn.addEventListener('click', async () => {
              await commitDrawerAction(() => pmBridge().acceptAdvanceOnMatter(item, advance.nextMs));
            });
            acts.append(advBtn);
          }
          const rejBtn = el('button', 'ph-btn ph-btn-sm ph-btn-ghost', '退回修改');
          rejBtn.type = 'button';
          const openRework = () => openSheetAction(item.id, 'rework');
          rejBtn.addEventListener('click', () => {
            if (isDirty()) {
              uiState.unsavedModal = { afterDiscard: openRework };
              renderUnsavedModal();
              return;
            }
            closeDrawer();
            openRework();
          });
          acts.append(rejBtn);
          box.append(acts);
        } else {
          const acts = el('div', 'ph-decision-actions');
          options.forEach((opt, idx) => {
            const btn = el('button', `ph-btn ph-btn-sm ${opt.recommended ? 'ph-btn-primary' : 'ph-btn-soft-amber'}`, opt.title);
            btn.type = 'button';
            btn.disabled = isBusy();
            btn.addEventListener('click', async () => {
              await commitDrawerAction(() => pmBridge()?.confirmOptionOnMatter?.(item, idx));
            });
            acts.append(btn);
          });
          const chatBtn = el('button', 'ph-btn ph-btn-sm ph-btn-ghost', '去对话讨论');
          chatBtn.type = 'button';
          chatBtn.addEventListener('click', () => {
            closeDrawer();
            location.hash = '';
            pmBridge()?.openInMainChatWithTag?.(item);
          });
          acts.append(chatBtn);
          box.append(acts);
        }
      }
      body.append(box);
    }

    const delivery = getWorkspace()?.delivery('drawer', item);
    if (delivery) body.append(delivery);

    if (Array.isArray(item.workRefs) && item.workRefs.length > 0) {
      const refRow = el('div');
      refRow.style.display = 'flex';
      refRow.style.alignItems = 'center';
      refRow.style.gap = '6px';
      refRow.style.flexWrap = 'wrap';
      for (const ref of item.workRefs) refRow.append(el('span', 'ph-item-ticket', ref));
      const openChatBtn = el('button', 'ph-btn ph-btn-xs ph-btn-ghost', '在对话中查看 ↗');
      openChatBtn.type = 'button';
      openChatBtn.id = 'ph-dr-open-chat';
      openChatBtn.addEventListener('click', () => {
        closeDrawer();
        pmBridge()?.openMatterAfterNav?.(item.id);
        location.hash = '';
      });
      refRow.append(openChatBtn);
      body.append(refRow);

      const auditDet = el('details', 'ph-audit-details');
      auditDet.id = 'ph-dr-audit-details';
      const auditSum = el('summary', '', `关联任务与文件 · ${item.ticketCount ?? item.workRefs.length} 个任务 · ${item.fileCount ?? 0} 个文件`);
      const auditBody = el('div', 'ph-audit-body');
      const readAudit = async entry => {
        try {
          entry.data = await client().api(`/api/projects-matters/matters/${encodeURIComponent(item.id)}/audit`);
        } catch (err) {
          entry.error = err?.message || '读取明细失败';
        }
      };
      const renderAuditContent = (cached = uiState.auditCache.get(item.id)) => {
        if (!cached || cached.loading) {
          auditBody.replaceChildren(el('div', 'ph-section-sub', '正在读取关联任务与文件…'));
        } else if (cached.error) {
          auditBody.replaceChildren(el('div', 'ph-section-sub', cached.error));
        } else {
          const frag = document.createDocumentFragment();
          for (const tk of (cached.data?.tickets || [])) {
            const r = el('div', 'ph-audit-row');
            r.append(el('span', 'ph-item-ticket', tk.workRef));
            r.append(el('span', 'ph-section-sub', [tk.organizationName, tk.status].filter(Boolean).join(' · ')));
            if (tk.traceId) {
              const l = el('a', 'ph-btn ph-btn-xs ph-btn-ghost', '日志 →');
              l.href = `#logs?trace=${encodeURIComponent(tk.traceId)}`;
              l.addEventListener('click', () => closeDrawer());
              r.append(l);
            }
            frag.append(r);
          }
          for (const f of (cached.data?.files || [])) {
            if (!f?.url || !VALID_ARTIFACT_URL.test(f.url)) continue;
            const r = el('div', 'ph-audit-row');
            r.append(el('span', '', f.title || '交付文件'));
            const acts = el('span');
            acts.style.display = 'inline-flex';
            acts.style.gap = '6px';
            const openL = el('a', 'ph-btn ph-btn-xs ph-btn-ghost', '打开');
            openL.href = f.url;
            openL.target = '_blank';
            openL.rel = 'noopener noreferrer';
            const dlL = el('a', 'ph-btn ph-btn-xs ph-btn-ghost', '下载');
            dlL.href = typeof f.downloadUrl === 'string' && f.downloadUrl === `${f.url}?download=1` ? f.downloadUrl : `${f.url}?download=1`;
            dlL.target = '_blank';
            dlL.rel = 'noopener noreferrer';
            acts.append(openL, dlL);
            r.append(acts);
            frag.append(r);
          }
          if (!frag.childNodes.length) frag.append(el('div', 'ph-section-sub', '暂无关联任务与文件。'));
          auditBody.replaceChildren(frag);
        }
      };
      renderAuditContent();
      auditDet.addEventListener('toggle', async () => {
        if (!auditDet.open) return;
        // A rebuilt drawer must render the cached result or join the same
        // request. A late response cannot repopulate a cleared cache.
        let cached = uiState.auditCache.get(item.id);
        if (!cached?.data && !cached?.loading) {
          cached = { data: null, error: '', binding: client()?.state?.binding };
          uiState.auditCache.set(item.id, cached);
          cached.loading = readAudit(cached).finally(() => { cached.loading = null; });
        }
        renderAuditContent(cached);
        if (cached.loading) {
          await cached.loading;
          if (!auditDet.isConnected) return;
          const current = uiState.auditCache.get(item.id);
          if (current) renderAuditContent(current);
          else auditBody.replaceChildren(el('div', 'ph-section-sub', '事项已更新，请收起后重新展开查看。'));
        }
      });
      auditDet.append(auditSum, auditBody);
      body.append(auditDet);
    }

    if (unmet.length > 0) {
      const strip = el('div', 'ph-upstream-strip');
      strip.style.borderRadius = '8px';
      strip.style.border = '1px solid var(--ph-amber-line)';
      strip.append(el('span', '', `需先完成前置事项：${unmet.map(d => `「${d.title}」`).join('、')}`));
      body.append(strip);
    }

    // Fields
    const mkField = (labelText, control) => {
      const f = el('div', 'ph-field');
      const lbl = el('label', 'ph-field-label', labelText);
      if (control.id) lbl.setAttribute('for', control.id);
      f.append(lbl, control);
      return f;
    };

    const titleInp = document.createElement('input');
    titleInp.className = 'ph-input';
    titleInp.id = 'ph-dr-title';
    titleInp.maxLength = 80;
    titleInp.value = draft.title;
    titleInp.addEventListener('input', () => { draft.title = titleInp.value; });
    body.append(mkField('事项名称', titleInp));

    const grid1 = el('div', 'ph-field-grid-2');
    const projSel = document.createElement('select');
    projSel.className = 'ph-select';
    projSel.id = 'ph-dr-project';
    projSel.append(new Option('待归类', ''));
    for (const p of stateSnap.projects) {
      if (isInquiry && p.mode === 'external' && p.id !== item.projectId) continue;
      projSel.append(new Option(p.name, p.id));
    }
    projSel.value = draft.projectId;
    projSel.addEventListener('change', () => {
      draft.projectId = projSel.value;
      const nextP = getProject(draft.projectId, stateSnap);
      draft.reconfirmAutonomy = false;
      if (nextP?.mode === 'external') draft.involvement = item.involvement || 'deep';
      if (!nextP || !(nextP.groups || []).includes(draft.group)) draft.group = '';
      renderDrawer();
    });

    const statusSel = document.createElement('select');
    statusSel.className = 'ph-select';
    statusSel.id = 'ph-dr-status';
    if (item.status === 'attention') statusSel.append(new Option('待我处理', 'attention'));
    for (const [val, label] of [['active', '推进中'], ['blocked', '阻塞与待处理'], ['plan', '计划与需求'], ['idea', '备忘与想法'], ['paused', '已暂停'], ['done', '已完成'], ['cancelled', '已取消']]) {
      if (isInquiry && val !== item.status && (val === 'plan' || val === 'idea')) continue;
      statusSel.append(new Option(label, val));
    }
    statusSel.value = draft.status;
    statusSel.addEventListener('change', () => {
      draft.status = statusSel.value;
      renderDrawer();
    });

    grid1.append(mkField('归属项目', projSel), mkField('事项状态', statusSel));
    body.append(grid1);

    const groupSel = document.createElement('select');
    groupSel.className = 'ph-select';
    groupSel.id = 'ph-dr-group';
    groupSel.append(new Option('不分组', ''));
    for (const g of groups) groupSel.append(new Option(g, g));
    if (draft.group && !groups.includes(draft.group)) groupSel.append(new Option(draft.group, draft.group));
    groupSel.value = draft.group;
    groupSel.disabled = !draft.projectId;
    groupSel.addEventListener('change', () => { draft.group = groupSel.value; });
    body.append(mkField('所属分组', groupSel));

    if (involvementVisible) {
      const grid2 = el('div', 'ph-field-grid-2');
      if (!isInquiry) {
        const msSel = document.createElement('select');
        msSel.className = 'ph-select';
        msSel.id = 'ph-dr-milestone';
        for (const ms of MILESTONES) msSel.append(new Option(ms, ms));
        msSel.value = draft.targetMilestone;
        msSel.addEventListener('change', () => { draft.targetMilestone = msSel.value; });
        grid2.append(mkField('目标阶段', msSel));
      }

      const invSel = document.createElement('select');
      invSel.className = 'ph-select';
      invSel.id = 'ph-dr-involvement';
      invSel.append(new Option('重要节点问我', 'deep'), new Option(needsReconfirmation ? '自动推进待确认' : '自动推进', 'auto'));
      invSel.value = draft.involvement || 'deep';
      invSel.addEventListener('change', () => {
        draft.involvement = invSel.value;
        draft.reconfirmAutonomy = false;
        if (needsReconfirmation) renderDrawer();
      });
      const involvementField = mkField('协作方式', invSel);
      if (needsReconfirmation && draft.involvement === 'auto') {
        const label = el('label', 'ph-model-row ph-field-label');
        const confirm = document.createElement('input');
        confirm.type = 'checkbox';
        confirm.id = 'ph-dr-reconfirm-autonomy';
        confirm.checked = draft.reconfirmAutonomy;
        confirm.addEventListener('change', () => { draft.reconfirmAutonomy = confirm.checked; });
        label.append(confirm, '重新确认自动推进');
        involvementField.append(label);
      }
      grid2.append(involvementField);
      body.append(grid2);
    }

    const nextInp = document.createElement('textarea');
    nextInp.className = 'ph-textarea';
    nextInp.id = 'ph-dr-next';
    nextInp.maxLength = 1000;
    nextInp.value = draft.nextAction;
    nextInp.placeholder = '写下接下来要做什么，有哪些要求或背景信息…';
    nextInp.addEventListener('input', () => { draft.nextAction = nextInp.value; });
    body.append(mkField('下一步和具体要求', nextInp));

    const noteInp = document.createElement('input');
    noteInp.className = 'ph-input';
    noteInp.id = 'ph-dr-note';
    noteInp.maxLength = 64;
    noteInp.value = draft.note;
    noteInp.placeholder = '例如：保留所有记录，修改前先问我';
    noteInp.addEventListener('input', () => { draft.note = noteInp.value; });
    body.append(mkField('备注（显示在清单中，可选）', noteInp));

    const scopeInp = document.createElement('input');
    scopeInp.className = 'ph-input';
    scopeInp.id = 'ph-dr-scope';
    scopeInp.maxLength = 1000;
    scopeInp.value = draft.scope;
    scopeInp.placeholder = '可选：说明要做什么、哪些内容不能改';
    scopeInp.addEventListener('input', () => { draft.scope = scopeInp.value; });
    body.append(mkField('目标和范围（可选）', scopeInp));

    const criteriaInp = document.createElement('textarea');
    criteriaInp.className = 'ph-textarea';
    criteriaInp.id = 'ph-dr-criteria';
    criteriaInp.maxLength = 500;
    criteriaInp.value = draft.acceptanceCriteria;
    criteriaInp.placeholder = '可选：完成验收须满足的具体标准';
    criteriaInp.addEventListener('input', () => { draft.acceptanceCriteria = criteriaInp.value; });
    body.append(mkField('验收标准（可选）', criteriaInp));

    // Predecessor dependency selector
    const depBox = buildDependencyList(stateSnap, draft.depIds, m => m.id !== item.id, 40);
    if (depBox) {
      const depField = el('div', 'ph-field');
      depField.append(el('span', 'ph-field-label', '前置事项'), depBox);
      body.append(depField);
    }

    // Timeline logs append & view
    const logField = el('div', 'ph-field');
    const logLabel = el('label', 'ph-field-label', '进展记录');
    logLabel.setAttribute('for', 'ph-dr-log-input');
    const logRow = el('div');
    logRow.style.display = 'flex';
    logRow.style.gap = '6px';
    const logInp = document.createElement('input');
    logInp.className = 'ph-input';
    logInp.id = 'ph-dr-log-input';
    logInp.maxLength = 360;
    logInp.style.flex = '1';
    logInp.placeholder = '追加一条本次进展或外部回复…';
    logInp.value = draft.logInput;
    logInp.addEventListener('input', () => { draft.logInput = logInp.value; });
    const addLogBtn = el('button', 'ph-btn ph-btn-sm', '追加');
    addLogBtn.type = 'button';
    addLogBtn.id = 'ph-dr-add-log';
    addLogBtn.disabled = isBusy();
    addLogBtn.addEventListener('click', async () => {
      const text = logInp.value.trim();
      if (!text) return;
      const res = await runMutation('/api/projects-matters/matters', { action: 'add_log', id: item.id, logText: text }, '已追加进展记录', draft.original);
      if (res.ok) {
        draft.original = res.data.matters.find(m => m.id === item.id) ?? draft.original;
        draft.logInput = '';
        renderDrawer();
      }
    });
    logRow.append(logInp, addLogBtn);
    logField.append(logLabel, logRow);

    if (Array.isArray(item.timeline) && item.timeline.length > 0) {
      const tlWrap = el('div');
      tlWrap.style.marginTop = '6px';
      tlWrap.style.border = '1px solid var(--ph-line-soft)';
      tlWrap.style.borderRadius = '8px';
      tlWrap.style.overflow = 'hidden';
      for (const entry of item.timeline) {
        const lRow = el('div', 'ph-log-row');
        lRow.style.padding = '8px 10px';
        lRow.style.fontSize = '12.5px';
        lRow.append(el('span', 'ph-log-time', formatClock(entry.at)), el('span', 'ph-log-text', entry.text));
        tlWrap.append(lRow);
      }
      logField.append(tlWrap);
    }
    if (Array.isArray(item.decisions) && item.decisions.length > 0) {
      const decField = el('div', 'ph-field');
      const decLabel = el('label', 'ph-field-label', `关键决定记录（${item.decisions.length} 条）`);
      const decWrap = el('div', 'ph-decision-list');
      for (const dec of item.decisions) {
        const card = el('div', 'ph-decision-card');
        const head = el('div', 'ph-dec-head');
        const roleTone = dec.actorRole === 'user' ? 'user' : dec.actorRole === 'root' ? 'root' : 'dept';
        head.append(
          el('span', `ph-dec-badge tone-${roleTone}`, dec.actorName || (dec.actorRole === 'root' ? '集团贾维斯' : dec.actorRole === 'user' ? '用户' : '负责部门')),
          el('span', 'ph-dec-title', dec.title || dec.chosen || '决定记录'),
          el('span', 'ph-dec-time', formatClock(dec.at)),
        );
        card.append(head);
        if (dec.situation) card.append(el('div', 'ph-dec-row', `背景：${dec.situation}`));
        if (Array.isArray(dec.options) && dec.options.length) {
          card.append(el('div', 'ph-dec-row muted', `备选：${dec.options.join(' / ')}`));
        }
        if (dec.chosen) card.append(el('div', 'ph-dec-chosen', `采用：${dec.chosen}`));
        if (dec.rationale) card.append(el('div', 'ph-dec-row muted', `依据：${dec.rationale}`));
        if (dec.evidence) card.append(el('div', 'ph-dec-row muted', `证据：${dec.evidence}`));
        decWrap.append(card);
      }
      decField.append(decLabel, decWrap);
      body.append(decField);
    }

    body.append(logField);

    const applySave = async andDispatch => {
      const titleVal = draft.title.trim();
      if (!titleVal) {
        showToast('事项名称不能为空');
        titleInp.focus();
        return;
      }
      const targetProj = getProject(draft.projectId);
      if (isInquiry && draft.projectId && draft.projectId !== item.projectId && targetProj?.mode === 'external') {
        showToast('这个项目已改为手动跟进。仅查询的事项需要 AI 协作，请选择其他项目。');
        return;
      }
      // Sending 'auto' grants autonomy. Recheck the destination in case its mode changed.
      const saveInvolvement = involvementVisible && targetProj?.mode !== 'external'
        && (draft.involvement !== item.involvement || (needsReconfirmation && draft.reconfirmAutonomy === true));
      const res = await runMutation('/api/projects-matters/matters', {
        action: 'update',
        id: item.id,
        title: titleVal,
        projectId: draft.projectId || null,
        status: draft.status,
        group: draft.projectId ? draft.group : '',
        nextAction: draft.nextAction.trim(),
        note: draft.note.trim(),
        depIds: draft.depIds,
        scope: draft.scope.trim(),
        acceptanceCriteria: draft.acceptanceCriteria.trim(),
        ...(!isInquiry && { targetMilestone: draft.targetMilestone }),
        ...(saveInvolvement && { involvement: draft.involvement }),
      }, andDispatch ? null : '已保存修改', draft.original);
      if (!res.ok) return;
      uiState.drawerDraft = null;
      if (andDispatch && targetProj && targetProj.mode !== 'external') {
        const fresh = getMatter(item.id);
        if (fresh) await dispatchItemsToJarvis([fresh], targetProj);
      } else {
        renderDrawer();
      }
    };

    const foot = el('div', 'ph-drawer-foot');
    foot.id = 'ph-drawer-foot';
    const leftActs = el('div');
    leftActs.style.display = 'flex';
    leftActs.style.alignItems = 'center';
    leftActs.style.gap = '6px';
    leftActs.style.flexWrap = 'wrap';

    const delBtn = el('button', 'ph-btn ph-btn-sm ph-btn-danger-ghost', '删除');
    delBtn.type = 'button';
    delBtn.id = 'ph-dr-delete';
    delBtn.disabled = isBusy();
    delBtn.addEventListener('click', async () => {
      const res = await runMutation('/api/projects-matters/matters', { action: 'delete', id: item.id }, `已移入回收站：${item.title}（可在回收站随时还原）`, draft.original);
      if (res.ok) closeDrawer();
    });

    const chatBtn = el('button', 'ph-btn ph-btn-sm', '带到对话中');
    chatBtn.type = 'button';
    chatBtn.id = 'ph-dr-chat';
    chatBtn.addEventListener('click', () => {
      closeDrawer();
      location.hash = '';
      pmBridge()?.openInMainChatWithTag?.(item);
      setTimeout(() => document.getElementById('input')?.focus(), 0);
    });
    leftActs.append(delBtn, chatBtn);

    if (!['done', 'cancelled'].includes(item.status)) {
      const doneBtn = el('button', 'ph-btn ph-btn-sm ph-btn-soft-green', '标为完成 ✓');
      doneBtn.type = 'button';
      doneBtn.id = 'ph-dr-done';
      doneBtn.disabled = isBusy() || unmet.length > 0;
      if (unmet.length > 0) doneBtn.title = `需先完成前置事项「${unmet[0].title}」`;
      doneBtn.addEventListener('click', async () => {
        await commitDrawerAction(() => runMutation('/api/projects-matters/matters', { action: 'mark_done', id: item.id }, `已完成：${item.title}`, item));
      });
      leftActs.append(doneBtn);
    }

    const rightActs = el('div');
    rightActs.style.display = 'flex';
    rightActs.style.alignItems = 'center';
    rightActs.style.gap = '6px';
    const canDispatch = !isInquiry && Boolean(proj && proj.mode !== 'external' && !['done', 'cancelled', 'active', 'attention'].includes(draft.status));
    if (canDispatch) {
      const sdBtn = el('button', 'ph-btn ph-btn-sm ph-btn-soft-blue', '保存并交给贾维斯');
      sdBtn.type = 'button';
      sdBtn.id = 'ph-dr-save-dispatch';
      sdBtn.disabled = isBusy();
      sdBtn.addEventListener('click', () => applySave(true));
      rightActs.append(sdBtn);
    } else if (pmBridge()?.isWaitingForDispatch?.(item)) {
      const dispatchBtn = el('button', 'ph-btn ph-btn-sm ph-btn-soft-blue', '交给贾维斯安排');
      dispatchBtn.type = 'button';
      dispatchBtn.id = 'ph-dr-dispatch';
      dispatchBtn.disabled = isBusy();
      dispatchBtn.addEventListener('click', () => {
        if (drawerHasEdits(draft)) {
          showToast('请先保存修改，再交给贾维斯安排。');
          return;
        }
        pmBridge().dispatchMatter(item);
      });
      rightActs.append(dispatchBtn);
    }
    const saveBtn = el('button', 'ph-btn ph-btn-sm ph-btn-primary', '保存修改');
    saveBtn.type = 'button';
    saveBtn.id = 'ph-dr-save';
    saveBtn.disabled = isBusy();
    saveBtn.addEventListener('click', () => applySave(false));
    rightActs.append(saveBtn);

    foot.append(leftActs, rightActs);
    drawer.append(head, body, foot);
    drawerBackdropEl.replaceChildren(drawer);
    body.scrollTop = scrollTop;
  }

  /* ======================== MODALS: CAPTURE & PROJECT ======================== */
  function openCaptureModal() {
    const stateSnap = snapshot();
    const projId = (uiState.activeProjectId && uiState.activeProjectId !== '__inbox__' && getProject(uiState.activeProjectId, stateSnap))
      ? uiState.activeProjectId
      : '';
    const proj = projId ? getProject(projId, stateSnap) : null;
    const defaultGroup = proj && Array.isArray(proj.groups) && proj.groups.length ? proj.groups[0] : '';
    uiState.captureModal = newMatterDraft({ projectId: projId, group: defaultGroup });
    renderCaptureModal();
    setTimeout(() => document.getElementById('ph-cap-title')?.focus(), 15);
  }

  function renderCaptureModal() {
    if (typeof document === 'undefined' || !document.defaultView || !rootEl?.isConnected) return;
    if (!uiState.active || !uiState.captureModal) {
      captureBackdropEl.hidden = true;
      captureBackdropEl.replaceChildren();
      return;
    }
    const stateSnap = snapshot();
    const draft = uiState.captureModal;
    captureBackdropEl.hidden = false;

    const modal = el('div', 'ph-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-label', '新建待办');

    const head = el('div', 'ph-modal-head');
    head.append(el('h3', 'ph-modal-title', '+ 新建待办'));
    const closeBtn = el('button', 'ph-btn ph-btn-sm ph-btn-ghost', '关闭');
    closeBtn.type = 'button';
    closeBtn.id = 'ph-cap-close';
    closeBtn.addEventListener('click', () => { uiState.captureModal = null; renderCaptureModal(); });
    head.append(closeBtn);

    const form = document.createElement('form');
    form.id = 'ph-capture-form';
    const body = el('div', 'ph-modal-body');

    const mkField = (id, label, control) => {
      const f = el('div', 'ph-field');
      const l = el('label', 'ph-field-label', label);
      l.setAttribute('for', id);
      f.append(l, control);
      return f;
    };

    const titleInp = document.createElement('input');
    titleInp.className = 'ph-input';
    titleInp.id = 'ph-cap-title';
    titleInp.maxLength = 80;
    titleInp.required = true;
    titleInp.placeholder = '例如：孩子端加分完成后加个短音效和鼓励动效';
    titleInp.value = draft.title;
    titleInp.addEventListener('input', () => { draft.title = titleInp.value; });
    body.append(mkField('ph-cap-title', '事项或想法内容 *', titleInp));

    const nextInp = document.createElement('input');
    nextInp.className = 'ph-input';
    nextInp.id = 'ph-cap-next';
    nextInp.maxLength = 1000;
    nextInp.placeholder = '例如：确认只保留 0.5 秒轻提示音，别打扰家长端';
    nextInp.value = draft.nextAction;
    nextInp.addEventListener('input', () => { draft.nextAction = nextInp.value; });
    body.append(mkField('ph-cap-next', '下一步或补充说明（可选）', nextInp));

    const grid = el('div', 'ph-field-grid-2');
    const projSel = document.createElement('select');
    projSel.className = 'ph-select';
    projSel.id = 'ph-cap-project';
    projSel.append(new Option('待归类', ''));
    for (const p of stateSnap.projects) {
      const suffix = p.mode !== 'external' ? ` · ⚡ ${orgLabel(p.defaultOrgId, stateSnap)}` : ' · 手动';
      projSel.append(new Option(`${p.name}${suffix}`, p.id));
    }
    projSel.value = draft.projectId;
    projSel.addEventListener('change', () => {
      draft.projectId = projSel.value;
      const p = draft.projectId ? getProject(draft.projectId, stateSnap) : null;
      draft.group = p && Array.isArray(p.groups) && p.groups.length ? p.groups[0] : '';
      renderCaptureModal();
    });

    const statusSel = document.createElement('select');
    statusSel.className = 'ph-select';
    statusSel.id = 'ph-cap-status';
    for (const [val, label] of [['plan', '计划与需求'], ['active', '推进中'], ['blocked', '阻塞与待处理'], ['idea', '备忘与想法']]) {
      statusSel.append(new Option(label, val));
    }
    statusSel.value = draft.status;
    statusSel.addEventListener('change', () => { draft.status = statusSel.value; });

    grid.append(mkField('ph-cap-project', '归属项目', projSel), mkField('ph-cap-status', '事项状态', statusSel));
    body.append(grid);

    const selProj = draft.projectId ? getProject(draft.projectId, stateSnap) : null;
    const selGroups = selProj && Array.isArray(selProj.groups) ? selProj.groups : [];
    if (selProj && selGroups.length > 0) {
      const groupSel = document.createElement('select');
      groupSel.className = 'ph-select';
      groupSel.id = 'ph-cap-group';
      for (const g of selGroups) groupSel.append(new Option(g, g));
      groupSel.append(new Option('不分组', ''));
      groupSel.value = selGroups.includes(draft.group) ? draft.group : '';
      groupSel.addEventListener('change', () => { draft.group = groupSel.value; });
      body.append(mkField('ph-cap-group', '所属分组（可选）', groupSel));
    }

    const foot = el('div', 'ph-modal-foot');
    if (draft.editingId) {
      const existingProj = getProject(draft.editingId, stateSnap);
      const delProjBtn = el('button', 'ph-btn ph-btn-danger-ghost', '删除项目');
      delProjBtn.type = 'button';
      delProjBtn.id = 'ph-pm-delete';
      delProjBtn.style.marginRight = 'auto';
      delProjBtn.disabled = isBusy();
      delProjBtn.addEventListener('click', async () => {
        const projName = existingProj?.name || draft.name || draft.editingId;
        const res = await runMutation(
          '/api/projects-matters/projects',
          { action: 'delete', id: draft.editingId },
          `已移入回收站：${projName}（可在回收站随时还原）`,
        );
        if (!res.ok) return;
        if (uiState.activeProjectId === draft.editingId) {
          const remaining = res.data?.projects || snapshot().projects;
          uiState.activeProjectId = remaining[0]?.id || '__inbox__';
          saveUiPrefs();
        }
        uiState.projectModal = null;
        renderProjectModal();
        renderMain();
      });
      foot.append(delProjBtn);
    }
    const cancelBtn = el('button', 'ph-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.id = 'ph-cap-cancel';
    cancelBtn.addEventListener('click', () => { uiState.captureModal = null; renderCaptureModal(); });

    const saveBtn = el('button', `ph-btn${selProj && selProj.mode !== 'external' ? '' : ' ph-btn-primary'}`, '保存');
    saveBtn.type = 'submit';
    saveBtn.id = 'ph-cap-save';
    saveBtn.disabled = isBusy();

    foot.append(cancelBtn, saveBtn);

    const submitCap = async andDispatch => {
      const title = titleInp.value.trim();
      if (!title) { showToast('请填写事项内容'); titleInp.focus(); return; }
      const projectId = draft.projectId || null;
      const status = andDispatch ? 'plan' : draft.status;
      const group = projectId ? (draft.group || '') : '';
      const newId = makeClientId('m');
      if (projectId && status === 'plan') setGroupExpanded(projectId, group || '常规计划', true);
      else if (projectId && status === 'idea') setGroupExpanded(projectId, '__ideas__', true);

      const res = await runMutation('/api/projects-matters/matters', {
        action: 'create',
        id: newId,
        projectId,
        status,
        group,
        title,
        nextAction: nextInp.value.trim(),
        ...(projectId ? {} : { note: '' }),
      }, andDispatch ? null : (projectId ? `已记入「${selProj?.name || ''}」` : '已记入「待归类」'));
      if (!res.ok) return;

      uiState.captureModal = null;
      renderCaptureModal();
      uiState.activeSubTab = 'projects';
      uiState.activeProjectId = projectId || '__inbox__';
      uiState.innerTab = 'work';
      saveUiPrefs();
      renderMain();

      if (andDispatch && selProj && selProj.mode !== 'external') {
        const created = getMatter(newId);
        if (created) await dispatchItemsToJarvis([created], selProj);
      }
    };

    if (selProj && selProj.mode !== 'external') {
      const dispBtn = el('button', 'ph-btn ph-btn-primary', '保存并交给贾维斯');
      dispBtn.type = 'button';
      dispBtn.id = 'ph-cap-save-dispatch';
      dispBtn.disabled = isBusy();
      dispBtn.addEventListener('click', () => submitCap(true));
      foot.append(dispBtn);
    }

    form.append(body, foot);
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      submitCap(false);
    });
    modal.append(head, form);
    captureBackdropEl.replaceChildren(modal);
  }

  function openProjectModal(projectId) {
    const stateSnap = snapshot();
    if (projectId) {
      const proj = getProject(projectId, stateSnap);
      if (!proj) return;
      const init = {
        name: proj.name || '',
        mode: proj.mode === 'external' ? 'external' : 'sj',
        defaultOrgId: proj.defaultOrgId || '',
        goal: proj.goal || '',
        groupsText: (proj.groups || []).join(', '),
        guardrails: proj.guardrails || '',
        upstreamDeps: Array.isArray(proj.upstreamDeps) ? [...proj.upstreamDeps] : [],
      };
      uiState.projectModal = { original: proj, editingId: proj.id, ...init, upstreamDeps: [...init.upstreamDeps], _init: init };
    } else {
      const init = { name: '', mode: 'sj', defaultOrgId: '', goal: '', groupsText: '', guardrails: '', upstreamDeps: [] };
      uiState.projectModal = { editingId: null, ...init, upstreamDeps: [], _init: init };
    }
    renderProjectModal();
    setTimeout(() => document.getElementById('ph-pm-name')?.focus(), 15);
  }

  // The copy dialog needs the authorized unit list and repository follow-ups
  // for its last step. Join its existing topology polls for this draft only.
  // Keep these details out of the progress data visible on ordinary reads.
  function teamDialogClient(helpers, project) {
    const original = helpers.apiClient;
    let pending;
    function detach() {
      if (helpers.apiClient === forDialog) helpers.apiClient = original;
      document.removeEventListener('jarvis:composition-discard', detach);
      pending?.finish(false);
    }
    function forDialog() {
      const transport = original.call(helpers);
      if (!transport) return transport;
      return Object.assign(Object.create(transport), {
        async api(...args) {
          const [path, method, body] = args;
          const result = await transport.api(...args);
          if (helpers.apiClient !== forDialog) return result;
          if (pending && path === '/api/system?view=topology') {
            const row = result?.teamProvisions?.find(p => p.provisionId === pending.id && p.projectId === project.id);
            if (row?.status === 'ready' || row?.status === 'failed') pending.finish(row.status === 'ready');
          }
          if (path !== '/api/system' || method !== 'PUT' || body?.teamProject !== project ||
              result?.status !== 'warming_up' || result.provisionId !== body.copy?.requestId) return result;
          await new Promise((resolve, reject) => {
            const finish = ready => {
              clearTimeout(timer);
              pending = null;
              if (ready) resolve();
              else reject(new Error('项目和团队还没有准备好，请核对进度。'));
            };
            const timer = setTimeout(() => finish(false), 180_000);
            pending = { id: result.provisionId, finish };
          });
          if (helpers.apiClient !== forDialog) throw new Error('请重新打开页面核对团队创建进度。');
          // Same preview and request ID retrieve the completed, verified
          // result. Never repeat an interrupted or unconfirmed request.
          return transport.api(...args);
        },
      });
    }
    helpers.apiClient = forDialog;
    document.addEventListener('jarvis:composition-discard', detach);
    return detach;
  }

  // Preserve the entire project draft in memory while the existing copy
  // dialog reviews every name, repository, replacement and permission.
  async function openTeamSetup(draft, payload) {
    const helpers = window.jarvisCompositionHelpers;
    const copy = window.jarvisCopyUI;
    if (!helpers || !copy || helpers.isEditorDirty() || helpers.isBusy()) {
      showToast('请先保存组织设置，等当前操作结束后再试。');
      return;
    }
    await helpers.refreshService();
    if (!uiState.active || uiState.projectModal !== draft) return;
    if (!helpers.connected() || helpers.settingsPending() || !Array.isArray(helpers.getSnapshot()?.teamProvisions)) {
      showToast('还不能同时创建项目和团队，请检查服务连接和版本。');
      return;
    }
    const route = location.hash;
    const sourceId = draft.teamSource;
    uiState.projectModal = null;
    if (isDirty()) {
      uiState.projectModal = draft;
      showToast('请先保存其他未完成的编辑，再创建团队。');
      return;
    }
    suspendedProject = draft;
    renderProjectModal();
    let detach;
    const returnToProject = saved => {
      detach?.();
      if (saved) {
        suspendedProject = null;
        void pmBridge().refresh({ force: true });
      }
      location.hash = saved ? '#projects/p/' + encodeURIComponent(payload.id) : route;
    };
    window.addEventListener('hashchange', async () => {
      if (location.hash !== helpers.organizationBase || helpers.page.hidden) {
        if (uiState.active) {
          uiState.projectModal = suspendedProject;
          suspendedProject = null;
          renderProjectModal();
        }
        return;
      }
      detach = teamDialogClient(helpers, payload);
      let opened;
      try { opened = await copy.openCopyDialog(sourceId, { teamProject: payload, returnToProject }); }
      finally { if (!opened) returnToProject(false); }
    }, { once: true });
    location.hash = helpers.organizationBase;
  }

  function renderProjectModal() {
    if (typeof document === 'undefined' || !document.defaultView || !rootEl?.isConnected) return;
    if (!uiState.active || !uiState.projectModal) {
      projectBackdropEl.hidden = true;
      projectBackdropEl.replaceChildren();
      return;
    }
    const stateSnap = snapshot();
    const draft = uiState.projectModal;
    projectBackdropEl.hidden = false;

    const modal = el('div', 'ph-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-label', '项目设置');

    const head = el('div', 'ph-modal-head');
    const titleEl = el('h3', 'ph-modal-title', draft.editingId ? `编辑项目 · ${draft.name}` : '新建项目');
    titleEl.id = 'ph-proj-modal-title';
    const closeBtn = el('button', 'ph-btn ph-btn-sm ph-btn-ghost', '关闭');
    closeBtn.type = 'button';
    closeBtn.id = 'ph-pm-close';
    closeBtn.addEventListener('click', () => { uiState.projectModal = null; renderProjectModal(); });
    head.append(titleEl, closeBtn);

    const form = document.createElement('form');
    form.id = 'ph-project-form';
    form.dataset.projectId = draft.editingId || '';
    const body = el('div', 'ph-modal-body');

    const mkField = (id, label, control) => {
      const f = el('div', 'ph-field');
      if (id) {
        const l = el('label', 'ph-field-label', label);
        l.setAttribute('for', id);
        f.append(l, control);
      } else {
        f.append(el('span', 'ph-field-label', label), control);
      }
      return f;
    };

    const nameInp = document.createElement('input');
    nameInp.className = 'ph-input';
    nameInp.id = 'ph-pm-name';
    nameInp.required = true;
    nameInp.maxLength = 32;
    nameInp.placeholder = '例如：天天积分 APP';
    nameInp.value = draft.name;
    nameInp.addEventListener('input', () => { draft.name = nameInp.value; });
    body.append(mkField('ph-pm-name', '项目名称 *', nameInp));

    const grid = el('div', 'ph-field-grid-2');
    const modeSel = document.createElement('select');
    modeSel.className = 'ph-select';
    modeSel.id = 'ph-pm-mode';
    modeSel.append(new Option('AI 协作', 'sj'), new Option('手动跟进', 'external'));
    modeSel.value = draft.mode;
    modeSel.addEventListener('change', () => {
      draft.mode = modeSel.value;
      if (draft.mode === 'external') { draft.defaultOrgId = ''; draft.teamSource = ''; }
      renderProjectModal();
    });

    const orgSel = document.createElement('select');
    orgSel.className = 'ph-select';
    orgSel.id = 'ph-pm-org';
    orgSel.append(new Option('不指定（由贾维斯自动分配）', ''));
    for (const org of stateSnap.organizations) orgSel.append(new Option(org.name, org.id));
    if (!draft.editingId && getWorkspace() && window.jarvisCopyUI) {
      const group = el('optgroup');
      group.label = '复制已有团队，作为新项目的负责部门';
      for (const org of stateSnap.organizations) {
        if (org.id !== 'root') group.append(new Option('复制「' + org.name + '」', 'copy:' + org.id));
      }
      if (group.childElementCount) orgSel.append(group);
    }
    if (draft.defaultOrgId && !stateSnap.organizations.some(o => o.id === draft.defaultOrgId)) {
      orgSel.append(new Option(draft.defaultOrgId, draft.defaultOrgId));
    }
    orgSel.value = draft.teamSource ? 'copy:' + draft.teamSource : draft.defaultOrgId;
    orgSel.addEventListener('change', () => {
      draft.teamSource = orgSel.value.startsWith('copy:') ? orgSel.value.slice(5) : '';
      draft.defaultOrgId = draft.teamSource ? '' : orgSel.value;
      saveBtn.textContent = draft.teamSource ? '下一步，核对新团队' : '保存项目';
    });

    grid.append(mkField('ph-pm-mode', '跟进方式', modeSel));
    if (draft.mode === 'sj') grid.append(mkField('ph-pm-org', '默认负责部门', orgSel));
    body.append(grid);
    if (hasProjectVerification(draft.editingId) && draft.editingId && draft.mode === 'sj' && draft.original?.mode !== 'external') {
      body.append(mkField('', '测试环境', modelTestButton(draft.editingId, '配置真实模型验证')));
    }

    const goalInp = document.createElement('input');
    goalInp.className = 'ph-input';
    goalInp.id = 'ph-pm-goal';
    goalInp.maxLength = 500;
    goalInp.placeholder = '例如：家长与孩子共同使用的积分习惯管理应用';
    goalInp.value = draft.goal;
    goalInp.addEventListener('input', () => { draft.goal = goalInp.value; });
    body.append(mkField('ph-pm-goal', '项目一句话目标', goalInp));

    const groupsInp = document.createElement('input');
    groupsInp.className = 'ph-input';
    groupsInp.id = 'ph-pm-groups';
    groupsInp.placeholder = '例如：日历, 提醒, 加分, 报表';
    groupsInp.value = draft.groupsText;
    groupsInp.addEventListener('input', () => { draft.groupsText = groupsInp.value; });
    body.append(mkField('ph-pm-groups', '所属分组（逗号分隔，可选）', groupsInp));

    const guardInp = document.createElement('input');
    guardInp.className = 'ph-input';
    guardInp.id = 'ph-pm-guardrail';
    guardInp.maxLength = 1000;
    guardInp.placeholder = '例如：提醒取消只改状态不删数据';
    guardInp.value = draft.guardrails;
    guardInp.addEventListener('input', () => { draft.guardrails = guardInp.value; });
    body.append(mkField('ph-pm-guardrail', '项目规则与注意事项（可选）', guardInp));

    const upBox = buildDependencyList(stateSnap, draft.upstreamDeps, m => m.projectId !== draft.editingId, 30);
    if (upBox) {
      body.append(mkField(null, '前置事项（可选）', upBox));
    }

    const editor = draft.editor ??= getWorkspace()?.projectEditor(draft.original);
    if (editor) {
      editor.sync(isBusy());
      body.append(editor.card);
    }

    const foot = el('div', 'ph-modal-foot');
    if (draft.editingId) {
      const existingProj = getProject(draft.editingId, stateSnap);
      const delProjBtn = el('button', 'ph-btn ph-btn-danger-ghost', '删除项目');
      delProjBtn.type = 'button';
      delProjBtn.id = 'ph-pm-delete';
      delProjBtn.style.marginRight = 'auto';
      delProjBtn.disabled = isBusy();
      delProjBtn.addEventListener('click', async () => {
        const projName = existingProj?.name || draft.name || draft.editingId;
        const res = await runMutation(
          '/api/projects-matters/projects',
          { action: 'delete', id: draft.editingId },
          `已移入回收站：${projName}（可在回收站随时还原）`, draft.original,
        );
        if (!res.ok) return;
        if (uiState.activeProjectId === draft.editingId) {
          const remaining = res.data?.projects || snapshot().projects;
          uiState.activeProjectId = remaining[0]?.id || '__inbox__';
          saveUiPrefs();
        }
        uiState.projectModal = null;
        renderProjectModal();
        renderMain();
      });
      foot.append(delProjBtn);
    }
    const cancelBtn = el('button', 'ph-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.id = 'ph-pm-cancel';
    cancelBtn.addEventListener('click', () => { uiState.projectModal = null; renderProjectModal(); });
    const saveBtn = el('button', 'ph-btn ph-btn-primary', draft.teamSource ? '下一步，核对新团队' : '保存项目');
    saveBtn.type = 'submit';
    saveBtn.id = 'ph-pm-save';
    saveBtn.disabled = isBusy();
    foot.append(cancelBtn, saveBtn);

    form.append(body, foot);
    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      const name = nameInp.value.trim();
      if (!name) { showToast('项目名称不能为空'); nameInp.focus(); return; }
      if (editor && !editor.valid()) return;
      const groups = draft.groupsText.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      const newId = draft.editingId ? draft.editingId : makeClientId('proj');
      const payload = {
        action: draft.editingId ? 'update' : 'create',
        id: newId,
        name,
        mode: draft.mode,
        defaultOrgId: draft.mode === 'sj' ? (draft.defaultOrgId || null) : null,
        goal: draft.goal.trim(),
        groups,
        guardrails: draft.guardrails.trim(),
        upstreamDeps: draft.upstreamDeps,
        ...editor?.payload(),
      };
      if (draft.teamSource && !draft.editingId) {
        if (saveBtn.disabled) return;
        saveBtn.disabled = true;
        try { await openTeamSetup(draft, { ...payload, revision: snapshot().revision }); }
        catch { showToast('未能打开团队设置，请检查连接后再试。'); }
        finally { saveBtn.disabled = false; }
        return;
      }
      const res = await runMutation('/api/projects-matters/projects', payload, draft.editingId ? `已更新项目：${name}` : `已新建项目：${name}`, draft.original);
      if (!res.ok) return;
      if (!draft.editingId) {
        uiState.activeProjectId = newId;
        uiState.activeSubTab = 'projects';
        uiState.innerTab = 'work';
        saveUiPrefs();
      }
      uiState.projectModal = null;
      renderProjectModal();
      renderMain();
    });

    modal.append(head, form);
    projectBackdropEl.replaceChildren(modal);
  }

  /* ======================== TOP-LEVEL RENDER & NAVIGATION ======================== */
  // Keep sync feedback separate from editable panels. A failed background
  // refresh must leave the last usable list and any focused fields intact.
  function renderSyncStatus(stateSnap) {
    rootEl.querySelector('#ph-sync-status')?.remove();
    if (!stateSnap.error && (stateSnap.loaded || !stateSnap.loading)) return;
    const status = el('div', 'ph-empty-card');
    status.id = 'ph-sync-status';
    status.setAttribute('role', stateSnap.error ? 'alert' : 'status');
    if (stateSnap.error) {
      const retry = el('button', 'ph-btn ph-btn-primary', '重新加载');
      retry.type = 'button';
      retry.addEventListener('click', () => pmBridge()?.refresh());
      status.append(el('p', 'ph-empty-card-title', stateSnap.loaded ? '更新失败，仍显示上次的数据' : '项目与事项加载失败'),
        el('p', 'ph-empty-card-desc', stateSnap.error), retry);
    } else status.textContent = '正在同步项目与事项数据…';
    mainBodyHost.before(status);
  }

  function renderMain() {
    if (typeof document === 'undefined' || !document.defaultView || !rootEl?.isConnected) return;
    if (!uiState.active) return;
    const cleanup = getWorkspace()?.projectCleanup;
    if (cleanup && !rootEl.contains(cleanup)) rootEl.append(cleanup);
    uiState.projectModal?.editor?.sync(isBusy());
    const stateSnap = roadmapSnapshot();
    renderSubtabHeader(stateSnap);
    renderSyncStatus(stateSnap);
    if (!stateSnap.loaded && (stateSnap.loading || stateSnap.error)) {
      mainBodyHost.replaceChildren();
      return;
    }

    if (uiState.activeSubTab === 'overview') {
      mainBodyHost.replaceChildren(buildOverviewView(stateSnap));
    } else {
      const wrap = document.createDocumentFragment();
      wrap.append(buildProjectTabsBar(stateSnap), buildProjectBody(stateSnap));
      mainBodyHost.replaceChildren(wrap);
    }
    renderBatchBar(stateSnap);
  }

  function applyPendingItemRoute(stateSnap) {
    if (!uiState.pendingRouteItemId) return;
    const item = getMatter(uiState.pendingRouteItemId, stateSnap);
    if (!item) {
      if (stateSnap.loaded) {
        uiState.pendingRouteItemId = null;
        renderMain();
      }
      return;
    }
    uiState.pendingRouteItemId = null;
    uiState.activeSubTab = 'projects';
    uiState.activeProjectId = item.projectId || '__inbox__';
    uiState.innerTab = (item.status === 'done' || item.status === 'cancelled') ? 'done' : 'work';
    saveUiPrefs();
    renderMain();
    openDrawer(item.id);
  }

  function isHubInlineInputFocused() {
    const activeEl = document.activeElement;
    if (!activeEl || !mainBodyHost.contains(activeEl)) return false;
    return ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName);
  }

  pageEl.addEventListener('focusout', () => {
    if (uiState.deferredRender) {
      setTimeout(() => {
        if (typeof document !== 'undefined' && document.defaultView && rootEl?.isConnected && uiState.deferredRender && uiState.active && !isHubInlineInputFocused()) {
          uiState.deferredRender = false;
          renderMain();
        }
      }, 80);
    }
  });

  function matterDraftHasEdits(draft) {
    if (!draft) return false;
    const init = draft._init;
    return !!(draft.title.trim() || draft.nextAction.trim()) || draft.projectId !== init.projectId ||
      draft.status !== init.status || (draft.group ?? '') !== (init.group ?? '');
  }

  function isDirty() {
    if (!uiState.active) return false;
    if (matterDraftHasEdits(uiState.captureModal) || matterDraftHasEdits(uiState.inlineDraft)) return true;
    if (uiState.projectModal?._init) {
      const pm = uiState.projectModal;
      const i = pm._init;
      if (pm.teamSource || pm.editor?.dirty() || pm.name !== i.name || pm.mode !== i.mode || pm.defaultOrgId !== i.defaultOrgId
        || pm.goal !== i.goal || pm.groupsText !== i.groupsText || pm.guardrails !== i.guardrails
        || JSON.stringify(pm.upstreamDeps) !== JSON.stringify(i.upstreamDeps)) {
        return true;
      }
    }
    if (drawerHasEdits(uiState.drawerDraft)) return true;
    if (uiState.inboxDraft.title.trim() || uiState.inboxDraft.nextAction.trim()) return true;
    if (uiState.projLogDraft.trim()) return true;
    return false;
  }

  function discard() {
    uiState.captureModal = null;
    uiState.projectModal = null;
    uiState.unsavedModal = null;
    uiState.inlineCaptureOpen = false;
    uiState.inlineDraft = newMatterDraft();
    uiState.inboxDraft = { title: '', nextAction: '' };
    uiState.projLogDraft = '';
    uiState.deferredRender = false;
    renderCaptureModal();
    renderProjectModal();
    renderUnsavedModal();
    closeDrawer();
  }

  function renderUnsavedModal() {
    if (typeof document === 'undefined' || !document.defaultView || !rootEl?.isConnected) return;
    if (!uiState.active || !uiState.unsavedModal) {
      unsavedBackdropEl.hidden = true;
      unsavedBackdropEl.replaceChildren();
      return;
    }
    const { targetHash, afterDiscard } = uiState.unsavedModal;
    unsavedBackdropEl.hidden = false;
    const modal = el('div', 'ph-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-label', '未保存修改确认');
    modal.style.width = '420px';

    const head = el('div', 'ph-modal-head');
    head.append(el('h3', 'ph-modal-title', '离开项目管理前确认'));
    const body = el('div', 'ph-modal-body');
    body.append(el('p', 'ph-section-sub', '还有内容没保存，离开后会丢失这些草稿。'));
    const foot = el('div', 'ph-modal-foot');
    const stayBtn = el('button', 'ph-btn', '继续编辑');
    stayBtn.type = 'button';
    stayBtn.id = 'ph-unsaved-stay';
    stayBtn.addEventListener('click', () => {
      uiState.unsavedModal = null;
      renderUnsavedModal();
    });
    const discardBtn = el('button', 'ph-btn ph-btn-primary', '放弃修改并离开');
    discardBtn.type = 'button';
    discardBtn.id = 'ph-unsaved-discard';
    discardBtn.addEventListener('click', () => {
      discard();
      if (afterDiscard) afterDiscard();
      else location.hash = targetHash || '';
    });
    foot.append(stayBtn, discardBtn);
    modal.append(head, body, foot);
    unsavedBackdropEl.replaceChildren(modal);
    setTimeout(() => stayBtn.focus(), 10);
  }

  let workspaceTrash = [], trashRequest = 0, purgingWorkspaces = false, trashExpiryTimer;
  const restoringWorkspaces = new Set();
  async function refreshWorkspaceTrash() {
    const request = ++trashRequest;
    if (!getWorkspace() || !client()?.api) return;
    try {
      const snapshot = await client().api('/api/system?view=topology');
      if (request !== trashRequest || !uiState.trashModalOpen || !Array.isArray(snapshot?.workspaceTrash)) return;
      workspaceTrash = snapshot.workspaceTrash;
      renderTrashModal();
    } catch {
      if (request === trashRequest && uiState.trashModalOpen) showToast('工作目录暂时无法查看，请稍后重新打开回收站。');
    }
  }

  async function purgeExpiredWorkspaceTrash() {
    if (purgingWorkspaces || restoringWorkspaces.size || !uiState.trashModalOpen) return;
    if (!window.confirm('要永久删除所有已过保护期的旧目录和压缩包吗？删除后无法还原。保护期内的文件会保留。')) return;
    purgingWorkspaces = true;
    renderTrashModal();
    try {
      const result = await client().api('/api/system', 'PUT', { purgeExpiredWorkspaceTrash: true, confirmedPurge: true });
      if (!Array.isArray(result?.deleted) || !Array.isArray(result.skipped)) throw new Error();
      const removed = new Set(result.deleted);
      workspaceTrash = workspaceTrash.filter(item => !removed.has(item.id));
      showToast('已清理 ' + removed.size + ' 项。' +
        (result.skipped.length ? '还有 ' + result.skipped.length + ' 项未清理，请检查文件是否有改动或仍在使用。' : ''));
    } catch {
      showToast('未能确认清理结果，请重新打开回收站查看。');
    } finally {
      purgingWorkspaces = false;
      if (uiState.trashModalOpen) {
        renderTrashModal();
        await refreshWorkspaceTrash();
      }
    }
  }

  function workspaceTrashRow(entry, now) {
    const row = el('div', 'ph-trash-row');
    const info = el('div', 'ph-trash-info');
    const label = entry.kind === 'legacy-archive' ? '旧仓库压缩包' : '仓库副本';
    info.append(el('span', 'ph-trash-title', label + ' · ' + entry.workRef),
      el('div', 'ph-trash-meta', entry.expiresAt <= now
        ? '已过保护期，清理后无法还原。' : '已移到回收站，尚未释放空间。' + formatClock(entry.expiresAt) + ' 后可确认清理。'));
    const restore = el('button', 'ph-btn ph-btn-xs ph-btn-primary', '还原工作目录');
    restore.type = 'button';
    restore.dataset.restoreWorkspace = entry.id;
    restore.disabled = purgingWorkspaces || restoringWorkspaces.has(entry.id);
    restore.addEventListener('click', async () => {
      if (purgingWorkspaces || restoringWorkspaces.has(entry.id)) return;
      restoringWorkspaces.add(entry.id);
      renderTrashModal();
      try {
        const result = await client().api('/api/system', 'PUT', { restoreWorkspace: entry.id });
        if (result?.restoredWorkspace !== entry.id) throw new Error();
        workspaceTrash = workspaceTrash.filter(item => item.id !== entry.id);
        showToast(label + '已还原到原位置。');
      } catch {
        showToast('未能确认还原结果，请检查原位置是否已有文件，再重新打开回收站。');
      } finally {
        restoringWorkspaces.delete(entry.id);
        if (uiState.trashModalOpen) renderTrashModal();
      }
    });
    row.append(info, restore);
    return row;
  }

  function renderTrashModal() {
    clearTimeout(trashExpiryTimer);
    if (typeof document === 'undefined' || !document.defaultView || !rootEl?.isConnected) return;
    if (!uiState.trashModalOpen) {
      trashBackdropEl.hidden = true;
      trashBackdropEl.replaceChildren();
      return;
    }
    trashBackdropEl.hidden = false;
    const stateSnap = snapshot();
    const trash = Array.isArray(stateSnap.trash) ? stateSnap.trash : [];

    const modal = el('div', 'ph-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'ph-trash-title');

    const head = el('div', 'ph-modal-head');
    const title = el('h3', 'ph-modal-title', workspaceTrash.length ? '回收站' : '回收站 · 可随时还原已删除项');
    title.id = 'ph-trash-title';
    const closeBtn = el('button', 'ph-btn ph-btn-sm', '关闭');
    closeBtn.type = 'button';
    closeBtn.id = 'ph-trash-close';
    closeBtn.addEventListener('click', () => {
      uiState.trashModalOpen = false;
      renderTrashModal();
    });
    head.append(title, closeBtn);

    const body = el('div', 'ph-modal-body');
    if (workspaceTrash.length) {
      const now = Date.now();
      const list = el('div', 'ph-trash-list');
      list.append(...workspaceTrash.map(entry => workspaceTrashRow(entry, now)));
      body.append(list);
      if (workspaceTrash.some(entry => entry.expiresAt <= now)) {
        const purge = el('button', 'ph-btn ph-btn-danger-ghost',
          purgingWorkspaces ? '正在清理旧目录…' : '清理已过保护期的旧目录');
        purge.type = 'button';
        purge.id = 'ph-purge-expired-workspace-trash';
        purge.disabled = purgingWorkspaces || restoringWorkspaces.size > 0;
        purge.addEventListener('click', purgeExpiredWorkspaceTrash);
        body.append(purge);
      }
      const next = workspaceTrash.reduce((min, item) =>
        item.expiresAt > now ? Math.min(min, item.expiresAt) : min, Infinity);
      if (Number.isFinite(next)) trashExpiryTimer = setTimeout(renderTrashModal, Math.min(next - now, 2_147_483_647));
    }
    if (!trash.length && !workspaceTrash.length) {
      const empty = el('div', 'ph-empty-state', '回收站为空。被删除的项目或事项会先暂存于此，需要时可一键还原。');
      empty.id = 'ph-trash-empty-state';
      body.append(empty);
    } else {
      const list = el('div', 'ph-trash-list');
      list.id = 'ph-trash-list';
      for (const entry of trash) {
        const isProj = entry.kind === 'project';
        const label = isProj ? entry.project?.name : entry.matter?.title;
        const row = el('div', 'ph-trash-row');
        row.setAttribute('data-ph-trash-id', entry.id);

        const info = el('div', 'ph-trash-info');
        const headRow = el('div', 'ph-trash-head');
        const badge = !isProj && entry.matter?.kind === 'inquiry'
          ? el('span', 'pm-mini-badge inquiry', '仅查询')
          : el('span', `ph-pill ${isProj ? 'ph-pill-blue' : 'ph-pill-neutral'}`, isProj ? '项目' : '事项');
        const nameEl = el('span', 'ph-trash-title', label || entry.id);
        headRow.append(badge, nameEl);

        const metaParts = [
          formatClock(entry.deletedAt),
          entry.deletedBy === 'jarvis' ? '由贾维斯删除' : '手动删除',
        ].filter(Boolean);
        if (isProj && entry.detachedMatters?.length) {
          metaParts.push(`移出 ${entry.detachedMatters.length} 项事项（已转入待归类）`);
        }
        if (entry.reason) metaParts.push(`原因：${entry.reason}`);
        const metaEl = el('div', 'ph-trash-meta', metaParts.join(' · '));
        info.append(headRow, metaEl);

        const acts = el('div', 'ph-trash-acts');
        const restoreBtn = el('button', 'ph-btn ph-btn-xs ph-btn-primary', '还原');
        restoreBtn.type = 'button';
        restoreBtn.setAttribute('data-ph-trash-restore', entry.id);
        restoreBtn.disabled = isBusy();
        restoreBtn.addEventListener('click', async () => {
          const res = await runMutation('/api/projects-matters/trash', { action: 'restore', trashId: entry.id }, `已还原：${label || entry.id}`);
          if (!res.ok) return;
          renderTrashModal();
          renderMain();
        });

        const purgeBtn = el('button', 'ph-btn ph-btn-xs ph-btn-danger-ghost', '彻底清除');
        purgeBtn.type = 'button';
        purgeBtn.setAttribute('data-ph-trash-purge', entry.id);
        purgeBtn.disabled = isBusy();
        purgeBtn.addEventListener('click', async () => {
          const res = await runMutation('/api/projects-matters/trash', { action: 'purge', trashId: entry.id }, `已彻底清除：${label || entry.id}`);
          if (!res.ok) return;
          renderTrashModal();
          renderMain();
        });
        acts.append(restoreBtn, purgeBtn);

        row.append(info, acts);
        list.append(row);
      }
      body.append(list);
    }

    const foot = el('div', 'ph-modal-foot');
    if (trash.length) {
      const emptyBtn = el('button', 'ph-btn ph-btn-danger-ghost', workspaceTrash.length ? '清除已删除的项目和事项' : '清空回收站');
      emptyBtn.type = 'button';
      emptyBtn.id = 'ph-trash-empty';
      emptyBtn.style.marginRight = 'auto';
      emptyBtn.disabled = isBusy();
      emptyBtn.addEventListener('click', async () => {
        const res = await runMutation('/api/projects-matters/trash', { action: 'empty' }, '已清空回收站');
        if (!res.ok) return;
        renderTrashModal();
        renderMain();
      });
      foot.append(emptyBtn);
    }
    const doneBtn = el('button', 'ph-btn', '关闭');
    doneBtn.type = 'button';
    doneBtn.id = 'ph-trash-done';
    doneBtn.addEventListener('click', () => {
      uiState.trashModalOpen = false;
      renderTrashModal();
    });
    foot.append(doneBtn);

    modal.append(head, body, foot);
    trashBackdropEl.replaceChildren(modal);
  }

  document.addEventListener('jarvis:matters-sync', () => {
    if (uiState.active) renderSyncStatus(snapshot());
  });
  document.addEventListener('jarvis:matters-updated', () => {
    const pending = uiState.auditCache.get(uiState.drawerItemId);
    uiState.auditCache.clear();
    if (!uiState.active) return;
    const stateSnap = snapshot();
    // Keep a pending request only for the same open, unchanged matter.
    if (pending?.loading && pending.binding === client()?.state?.binding &&
        JSON.stringify(uiState.drawerDraft?.original) === JSON.stringify(getMatter(uiState.drawerItemId, stateSnap))) {
      uiState.auditCache.set(uiState.drawerItemId, pending);
    }
    if (uiState.pendingRouteItemId) applyPendingItemRoute(stateSnap);
    else if (!uiState.submitting && isHubInlineInputFocused()) uiState.deferredRender = true;
    else renderMain();

    refreshDrawer();
    if (uiState.trashModalOpen) renderTrashModal();
  });

  document.addEventListener('keydown', ev => {
    if (!uiState.active) return;
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      if (!uiState.captureModal && !uiState.projectModal && !uiState.unsavedModal && !uiState.trashModalOpen) {
        ev.preventDefault();
        openCaptureModal();
      }
      return;
    }
    if (ev.key === 'Escape') {
      if (uiState.unsavedModal) {
        ev.preventDefault();
        uiState.unsavedModal = null;
        renderUnsavedModal();
        return;
      }
      if (uiState.trashModalOpen) {
        ev.preventDefault();
        uiState.trashModalOpen = false;
        renderTrashModal();
        return;
      }
      if (uiState.captureModal) {
        ev.preventDefault();
        uiState.captureModal = null;
        renderCaptureModal();
        return;
      }
      if (uiState.projectModal) {
        ev.preventDefault();
        uiState.projectModal = null;
        renderProjectModal();
        return;
      }
      if (uiState.drawerItemId) {
        ev.preventDefault();
        closeDrawer();
      }
    }
  });

  window.projectHubUI = {
    syncWorkspace() {
      if (!uiState.active) return;
      if (uiState.projectModal) {
        delete uiState.projectModal.editor;
        renderProjectModal();
      }
      renderMain();
      if (uiState.drawerItemId) renderDrawer();
    },
    hasProjectVerification, openModelTest,
    isRoute: hash => typeof hash === 'string' && (hash === '#projects' || hash.startsWith('#projects/')),
    isActive: () => uiState.active,
    isDirty,
    discard,
    promptUnsavedLeave: targetHash => {
      uiState.unsavedModal = { targetHash: typeof targetHash === 'string' ? targetHash : '' };
      renderUnsavedModal();
    },
    showToast,
    enter(route, returnOrgRoute) {
      uiState.active = true;
      if (suspendedProject) {
        uiState.projectModal = suspendedProject;
        suspendedProject = null;
        renderProjectModal();
      }
      void loadTeamProvisionProgress();
      uiState.unsavedModal = null;
      renderUnsavedModal();
      const orgLink = document.getElementById('projects-organization');
      if (orgLink && orgLink.getAttribute('href') !== '#settings') {
        orgLink.href = typeof returnOrgRoute === 'string' && returnOrgRoute.startsWith('#settings') ? returnOrgRoute : '#settings/organization';
      }
      const r = typeof route === 'string' ? route : '#projects';
      if (r === '#projects/overview') {
        uiState.pendingRouteItemId = null;
        if (uiState.drawerItemId) closeDrawer();
        uiState.activeSubTab = 'overview';
        saveUiPrefs();
      } else if (r.startsWith('#projects/p/')) {
        uiState.pendingRouteItemId = null;
        if (uiState.drawerItemId) closeDrawer();
        uiState.activeSubTab = 'projects';
        uiState.activeProjectId = safeDecode(r.slice('#projects/p/'.length));
        uiState.innerTab = 'work';
        saveUiPrefs();
      } else if (r.startsWith('#projects/item/')) {
        const itemId = safeDecode(r.slice('#projects/item/'.length));
        uiState.activeSubTab = 'projects';
        const stateSnap = snapshot();
        const found = getMatter(itemId, stateSnap);
        if (found) {
          uiState.pendingRouteItemId = null;
          uiState.activeProjectId = found.projectId || '__inbox__';
          uiState.innerTab = (found.status === 'done' || found.status === 'cancelled') ? 'done' : 'work';
          saveUiPrefs();
          openDrawer(found.id);
        } else {
          uiState.pendingRouteItemId = itemId;
        }
      } else {
        uiState.pendingRouteItemId = null;
        if (uiState.drawerItemId) closeDrawer();
      }

      const pm = pmBridge();
      const snap = snapshot();
      if (pm && !snap.loaded && !snap.loading) {
        pm.refresh();
      }
      renderMain();
    },
    leave() {
      uiState.active = false;
      clearTimeout(teamTimer);
      uiState.captureModal = null;
      uiState.projectModal = null;
      uiState.unsavedModal = null;
      uiState.trashModalOpen = false;
      uiState.selectedIds = [];
      uiState.pendingRouteItemId = null;
      uiState.deferredRender = false;
      uiState.inlineCaptureOpen = false;
      uiState.inlineDraft = newMatterDraft();
      uiState.inboxDraft = { title: '', nextAction: '' };
      uiState.projLogDraft = '';
      renderCaptureModal();
      renderProjectModal();
      renderUnsavedModal();
      renderTrashModal();
      closeDrawer();
      batchBarEl.hidden = true;
      batchBarEl.replaceChildren();
    },
    openProject(projectId) {
      location.hash = `#projects/p/${encodeURIComponent(projectId)}`;
    },
    openItem(itemId) {
      location.hash = `#projects/item/${encodeURIComponent(itemId)}`;
    },
    openCapture() {
      openCaptureModal();
    },
  };
})();
