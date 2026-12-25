(async () => {
  if (typeof jarvis === 'undefined' || !jarvis?.ready) return;
  try { await jarvis.ready; } catch { return; }
  if (jarvis.state?.contextTags !== true) return;

  const byId = id => document.getElementById(id);
  const composer = byId('composer');
  const box = composer?.querySelector('.composer-box');
  const input = byId('input');
  const actionsRow = composer?.querySelector('.composer-actions');
  if (!composer || !box || !input || !actionsRow) return;

  const ALLOWED_COLORS = ['blue', 'violet', 'emerald', 'cyan', 'amber', 'rose'];
  const COLOR_LABELS = {
    blue: '蓝',
    violet: '紫',
    emerald: '绿',
    cyan: '青',
    amber: '橙',
    rose: '红',
  };
  const PHASE_LABELS = {
    running: '运行中',
    starting: '启动中',
    stopping: '停止中',
    stopped: '已停止',
    failed: '运行异常',
    unknown: '状态未知',
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgEl(specs, { width = 16, height = 16, fill = 'none', stroke = 'currentColor', strokeWidth = 1.75 } = {}) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('fill', fill);
    svg.setAttribute('stroke', stroke);
    svg.setAttribute('stroke-width', String(strokeWidth));
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of specs) {
      const child = document.createElementNS(ns, tag);
      for (const [key, value] of Object.entries(attrs)) child.setAttribute(key, String(value));
      svg.append(child);
    }
    return svg;
  }

  const iconTag = () => svgEl([
    ['path', { d: 'M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z' }],
    ['line', { x1: 7, y1: 7, x2: 7.01, y2: 7 }],
  ]);
  const iconPlus = () => svgEl([['line', { x1: 12, y1: 5, x2: 12, y2: 19 }], ['line', { x1: 5, y1: 12, x2: 19, y2: 12 }]], { strokeWidth: 2 });
  const iconSearch = () => svgEl([['circle', { cx: 11, cy: 11, r: 8 }], ['line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }]]);
  const iconClose = () => svgEl([['line', { x1: 18, y1: 6, x2: 6, y2: 18 }], ['line', { x1: 6, y1: 6, x2: 18, y2: 18 }]], { strokeWidth: 2 });
  const iconCheck = () => svgEl([['polyline', { points: '20 6 9 17 4 12' }]], { strokeWidth: 2.3 });
  const iconEye = () => svgEl([['path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }], ['circle', { cx: 12, cy: 12, r: 3 }]]);
  const iconPin = () => svgEl([
    ['line', { x1: 12, y1: 17, x2: 12, y2: 22 }],
    ['path', { d: 'M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z' }],
  ]);
  const iconSliders = () => svgEl([
    ['line', { x1: 4, y1: 21, x2: 4, y2: 14 }], ['line', { x1: 4, y1: 10, x2: 4, y2: 3 }],
    ['line', { x1: 12, y1: 21, x2: 12, y2: 12 }], ['line', { x1: 12, y1: 8, x2: 12, y2: 3 }],
    ['line', { x1: 20, y1: 21, x2: 20, y2: 16 }], ['line', { x1: 20, y1: 12, x2: 20, y2: 3 }],
    ['line', { x1: 1, y1: 14, x2: 7, y2: 14 }], ['line', { x1: 9, y1: 8, x2: 15, y2: 8 }], ['line', { x1: 17, y1: 16, x2: 23, y2: 16 }],
  ]);
  const iconChevron = () => svgEl([['polyline', { points: '6 9 12 15 18 9' }]], { strokeWidth: 2 });
  const iconWarn = () => svgEl([['circle', { cx: 12, cy: 12, r: 10 }], ['line', { x1: 12, y1: 8, x2: 12, y2: 12 }], ['line', { x1: 12, y1: 16, x2: 12.01, y2: 16 }]]);
  const iconPlay = () => svgEl([['polygon', { points: '6 4 20 12 6 20 6 4' }]], { fill: 'currentColor', stroke: 'none' });

  const safeColor = color => (ALLOWED_COLORS.includes(color) ? color : 'blue');
  const phaseLabel = phase => (Object.hasOwn(PHASE_LABELS, phase) ? PHASE_LABELS[phase] : '未知');
  const catalogReady = () => catalogLoaded && Number.isSafeInteger(catalog.revision);

  let catalog = {
    revision: null,
    categories: [],
    tags: [],
    orgNotes: {},
    limits: { maxCategoryNameChars: 32, maxNameChars: 48, maxDescriptionChars: 160, maxContextChars: 4000, maxExtraNoteChars: 2000, maxAttachedPerTurn: 10 },
    organizationsAvailable: false,
  };
  let catalogLoaded = false;
  let loadError = '';
  let loadPending = null;
  let tagsOpen = false;
  let libraryOpen = false;
  let previewOpen = false;
  let keepTagsAfterSend = false;
  let dockCategory = 'pinned';
  let libraryCategory = 'all';
  let librarySearch = '';
  let selectedIds = [];
  let togglePulse = false;
  let startingOrgId = null;
  let modalState = null;
  let hoverTimer = null;
  let suppressHashInput = false;
  let activeProjectMeta = null;
  let activeMatterMeta = null;
  let autoProjectIds = [];

  const listeners = new Set();
  const expandedTurnIds = new Set();

  // DOM regions mounted cleanly around .composer-box and .composer-actions
  const previewPanel = el('div', 'ct-preview-panel');
  previewPanel.id = 'context-tags-preview';
  previewPanel.hidden = true;

  const dockPanel = el('div', 'ct-dock');
  dockPanel.id = 'context-tags-dock';
  dockPanel.hidden = true;

  composer.insertBefore(previewPanel, box);
  composer.insertBefore(dockPanel, box);

  const libraryPopover = el('div', 'ct-library-popover');
  libraryPopover.id = 'context-tags-library';
  libraryPopover.setAttribute('role', 'dialog');
  libraryPopover.setAttribute('aria-label', '上下文标签库');
  libraryPopover.hidden = true;

  const attachedStrip = el('div', 'ct-attached-strip');
  attachedStrip.id = 'context-tags-attached';
  attachedStrip.hidden = true;

  const stoppedNotice = el('div', 'ct-stopped-notice');
  stoppedNotice.id = 'context-tags-stopped';
  stoppedNotice.hidden = true;

  const contextBanner = el('div', 'pm-composer-context-bar');
  contextBanner.id = 'composer-context-strip';
  contextBanner.hidden = true;

  box.insertBefore(libraryPopover, input);
  box.insertBefore(attachedStrip, input);
  box.insertBefore(stoppedNotice, input);
  box.insertBefore(contextBanner, input);

  const toggleBtn = el('button', 'ct-toggle-btn');
  toggleBtn.type = 'button';
  toggleBtn.id = 'tags-toggle-btn';

  const footerPreviewBtn = el('button', 'ct-footer-preview-btn');
  footerPreviewBtn.type = 'button';
  footerPreviewBtn.id = 'footer-preview-btn';
  footerPreviewBtn.hidden = true;

  const hintNode = actionsRow.querySelector('.composer-hint');
  if (hintNode) {
    actionsRow.insertBefore(toggleBtn, hintNode);
    actionsRow.insertBefore(footerPreviewBtn, hintNode);
  } else {
    actionsRow.prepend(toggleBtn, footerPreviewBtn);
  }

  const hoverCard = el('div', 'ct-hover-card');
  hoverCard.id = 'context-tags-hover';
  hoverCard.hidden = true;
  document.body.append(hoverCard);

  const modalRoot = el('div', 'ct-modal-backdrop');
  modalRoot.id = 'context-tags-modal';
  modalRoot.hidden = true;
  document.body.append(modalRoot);

  function categoryById(id) {
    if (id === 'cat-project') return { id: 'cat-project', name: '当前项目', color: 'blue' };
    if (id === 'cat-matter') return { id: 'cat-matter', name: '围绕事项', color: 'amber' };
    return catalog.categories.find(cat => cat.id === id) || catalog.categories[0] || { id: 'cat-mode', name: '处理方式', color: 'violet' };
  }

  function dynamicProjectOrMatterTag(id) {
    if (typeof id !== 'string') return null;
    if (id.startsWith('proj:')) {
      const pid = id.slice(5);
      const proj = activeProjectMeta?.id === pid
        ? activeProjectMeta
        : window.jarvisProjectsMatters?.getProject?.(pid);
      if (!proj) return null;
      const parts = [`涉及项目「${proj.name}」。`];
      if (proj.mode === 'external') parts.push('跟进方式：手动跟进。');
      else if (proj.defaultOrgId) parts.push(`默认负责部门：${proj.defaultOrgId}。`);
      if (proj.goal) parts.push(`项目目标：${proj.goal}`);
      if (proj.guardrails) parts.push(`长期注意事项：${proj.guardrails}`);
      return {
        id,
        categoryId: 'cat-project',
        name: proj.name,
        kind: 'project',
        projectId: proj.id,
        ...(proj.defaultOrgId && proj.mode !== 'external' ? { orgId: proj.defaultOrgId } : {}),
        contextText: parts.join(' '),
      };
    }
    if (id.startsWith('matter:')) {
      const mid = id.slice(7);
      const matter = activeMatterMeta?.id === mid
        ? activeMatterMeta
        : window.jarvisProjectsMatters?.getMatter?.(mid);
      if (!matter) return null;
      const projName = matter.projectName
        || (matter.projectId ? window.jarvisProjectsMatters?.getProject?.(matter.projectId)?.name : '')
        || '';
      const collaboration = matter.involvement === 'auto'
        ? (matter.autonomyGranted === false ? '自动推进待确认' : '自动推进')
        : '重要节点问我';
      const parts = [
        `当前事项是「${matter.title}」（${projName ? `所属项目：${projName}` : '待归类'}，阶段：${matter.targetMilestone || '未设定'}，协作方式：${collaboration}）。`,
      ];
      if (Array.isArray(matter.workRefs) && matter.workRefs.length) parts.push(`关联任务：${matter.workRefs.join('、')}。`);
      if (matter.nextAction) parts.push(`下一步要求：${matter.nextAction}`);
      if (matter.scope) parts.push(`目标和范围：${matter.scope}`);
      return {
        id,
        categoryId: 'cat-matter',
        name: `${projName ? `${projName} · ` : ''}${matter.title}`,
        kind: 'matter',
        matterId: matter.id,
        ...(matter.projectId ? { projectId: matter.projectId } : {}),
        contextText: parts.join(' '),
      };
    }
    return null;
  }

  function tagById(id) {
    return catalog.tags.find(tag => tag.id === id) || dynamicProjectOrMatterTag(id);
  }

  function isValidSelectedId(id) {
    if (typeof id !== 'string') return false;
    return (id.startsWith('proj:') || id.startsWith('matter:'))
      ? Boolean(dynamicProjectOrMatterTag(id))
      : catalog.tags.some(tag => tag.id === id);
  }

  function selectedTags() {
    return selectedIds.map(tagById).filter(Boolean);
  }

  function notifyChange() {
    for (const listener of listeners) {
      try { listener(selectedIds.slice()); } catch { /* Listener errors must not break UI updates. */ }
    }
  }

  function hideHover() {
    clearTimeout(hoverTimer);
    hoverCard.hidden = true;
  }

  function positionHover(targetEl) {
    if (!targetEl?.isConnected) {
      hideHover();
      return;
    }
    const rect = targetEl.getBoundingClientRect();
    const width = hoverCard.offsetWidth || 340;
    const height = hoverCard.offsetHeight || 120;
    const left = Math.max(16, Math.min(window.innerWidth - width - 16, rect.left));
    let top = rect.top - height - 8;
    if (top < 64) top = rect.bottom + 8;
    hoverCard.style.left = left + 'px';
    hoverCard.style.top = top + 'px';
  }

  function showTagHover(tag, targetEl) {
    if (typeof document === 'undefined' || !document.defaultView || !composer?.isConnected) return;
    if (!targetEl?.isConnected) return;
    const cat = categoryById(tag.categoryId);
    const color = safeColor(cat.color);
    hoverCard.replaceChildren();
    hoverCard.dataset.ctColor = color;

    const top = el('div', 'ct-hover-top');
    const catWrap = el('span', 'ct-hover-cat');
    catWrap.dataset.ctColor = color;
    catWrap.append(el('span', 'ct-dot'), document.createTextNode(cat.name));
    top.append(catWrap);
    if (tag.kind === 'org') {
      const pill = el('span', `ct-state-pill ${tag.phase === 'running' ? 'running' : tag.phase === 'failed' ? 'failed' : ''}`, phaseLabel(tag.phase));
      top.append(pill);
    }

    const body = el('p', 'ct-hover-body', tag.contextText);
    const hint = el('div', 'ct-hover-hint', selectedIds.includes(tag.id) ? '已选中，点击取消选择' : '点击将这段说明带入本条消息');
    hoverCard.append(top, body, hint);
    hoverCard.hidden = false;
    positionHover(targetEl);
  }

  function showCollapsedSummaryHover(tags, targetEl) {
    if (!targetEl?.isConnected) return;
    hoverCard.replaceChildren();
    delete hoverCard.dataset.ctColor;
    const top = el('div', 'ct-hover-top', `已选中的上下文（共 ${tags.length} 段）`);
    const list = el('div', 'ct-hover-list');
    for (const tag of tags) {
      const cat = categoryById(tag.categoryId);
      const color = safeColor(cat.color);
      const item = el('div');
      const head = el('div', 'ct-hover-item-head');
      head.dataset.ctColor = color;
      head.append(el('span', 'ct-dot'), el('span', 'ct-hover-item-cat', cat.name), el('span', '', tag.name));
      item.append(head, el('div', 'ct-hover-item-line', tag.contextText));
      list.append(item);
    }
    const hint = el('div', 'ct-hover-hint', '点击「上下文标签」可修改选择，发送消息时会自动带上这些内容');
    hoverCard.append(top, list, hint);
    hoverCard.hidden = false;
    positionHover(targetEl);
  }

  function toggleTagSelection(tagId) {
    hideHover();
    const index = selectedIds.indexOf(tagId);
    if (index >= 0) {
      selectedIds.splice(index, 1);
      if (activeProjectMeta && tagId === `proj:${activeProjectMeta.id}`) {
        const autoSet = new Set(autoProjectIds);
        selectedIds = selectedIds.filter(id => !autoSet.has(id));
        autoProjectIds = [];
        activeProjectMeta = null;
      } else {
        autoProjectIds = autoProjectIds.filter(id => id !== tagId);
      }
      if (activeMatterMeta && tagId === `matter:${activeMatterMeta.id}`) {
        activeMatterMeta = null;
      }
    } else {
      const limit = catalog.limits?.maxAttachedPerTurn || 10;
      if (selectedIds.length >= limit) {
        const feedback = byId('chat-feedback');
        if (feedback) feedback.textContent = `单条消息最多附带 ${limit} 个上下文标签`;
        return;
      }
      selectedIds.push(tagId);
    }
    if (!selectedIds.length) previewOpen = false;
    notifyChange();
    render();
  }

  function toggleTagChip(tag, { removable = false, onDetach } = {}) {
    const cat = categoryById(tag.categoryId);
    const color = safeColor(cat.color);
    const chip = el('div', 'ct-chip');
    chip.dataset.ctColor = color;
    const bodyBtn = el('button', 'ct-chip-body');
    bodyBtn.type = 'button';
    bodyBtn.title = tag.kind === 'matter'
      ? '查看事项详情'
      : (tag.kind === 'project' ? (tag.contextText || '当前关联项目上下文') : '查看或编辑该标签代表的上下文');
    bodyBtn.append(el('span', 'ct-dot'), el('span', 'ct-chip-cat', cat.name), el('span', 'ct-chip-name', tag.name));
    bodyBtn.addEventListener('click', event => {
      event.stopPropagation();
      hideHover();
      if (tag.kind === 'matter') {
        window.jarvisProjectsMatters?.openMatter?.(tag.matterId);
        return;
      }
      if (tag.kind === 'project') {
        previewOpen = !previewOpen;
        render();
        return;
      }
      openModal({ mode: 'tag', editingTagId: tag.id });
    });
    chip.append(bodyBtn);
    if (removable) {
      const x = el('button', 'ct-chip-x');
      x.type = 'button';
      x.setAttribute('aria-label', `移出 ${tag.name}`);
      x.append(iconClose());
      x.addEventListener('click', event => {
        event.stopPropagation();
        onDetach?.();
      });
      chip.append(x);
    }
    return chip;
  }

  async function startOrg(orgId) {
    if (!orgId || startingOrgId) return;
    startingOrgId = orgId;
    render();
    try {
      const sys = await jarvis.api('/api/system?view=topology');
      if (!Number.isSafeInteger(sys?.revision)) throw new Error('无法读取组织配置版本');
      await jarvis.api(`/api/system/${encodeURIComponent(orgId)}/start`, 'POST', { revision: sys.revision, view: 'topology' });
      document.dispatchEvent(new Event('jarvis:instance-updated'));
      await refresh();
    } catch (error) {
      const feedback = byId('chat-feedback');
      if (feedback) feedback.textContent = error.message || '部门启动失败，请重试';
    } finally {
      startingOrgId = null;
      render();
    }
  }

  function renderPreview() {
    const tags = selectedTags();
    previewPanel.hidden = !previewOpen || !tags.length;
    if (previewPanel.hidden) {
      previewPanel.replaceChildren();
      return;
    }
    previewPanel.replaceChildren();
    const head = el('div', 'ct-preview-head');
    const title = el('div', 'ct-preview-title');
    title.append(iconEye(), el('span', '', `随本条消息发给贾维斯的上下文（共 ${tags.length} 段）`));
    const closeBtn = el('button', 'ct-strip-clear', '收起');
    closeBtn.type = 'button';
    closeBtn.id = 'ct-close-preview-btn';
    closeBtn.addEventListener('click', () => { previewOpen = false; render(); });
    head.append(title, closeBtn);

    const body = el('div', 'ct-preview-body');
    for (const tag of tags) {
      const cat = categoryById(tag.categoryId);
      const color = safeColor(cat.color);
      const block = el('div', 'ct-preview-block');
      block.dataset.ctColor = color;
      const top = el('div', 'ct-preview-block-top');
      const labelWrap = el('div', 'ct-preview-block-label');
      labelWrap.append(el('span', 'ct-dot'), el('span', '', tag.name), el('span', 'ct-preview-block-cat', cat.name));
      if (tag.kind === 'project' || tag.kind === 'matter') {
        top.append(labelWrap);
      } else {
        const editBtn = el('button', 'ct-preview-edit', '编辑此段正文');
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => openModal({ mode: 'tag', editingTagId: tag.id }));
        top.append(labelWrap, editBtn);
      }
      block.append(top, el('p', 'ct-preview-text', tag.contextText));
      body.append(block);
    }
    previewPanel.append(head, body);
  }

  function renderDock() {
    dockPanel.hidden = !tagsOpen;
    if (dockPanel.hidden) {
      dockPanel.replaceChildren();
      return;
    }
    dockPanel.replaceChildren();

    const top = el('div', 'ct-dock-top');
    const tabs = el('div', 'ct-dock-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '上下文标签分类');

    if (dockCategory !== 'pinned' && !catalog.categories.some(cat => cat.id === dockCategory)) {
      dockCategory = 'pinned';
    }

    const pinnedTab = el('button', `ct-dock-tab ${dockCategory === 'pinned' ? 'active' : ''}`, '常用');
    pinnedTab.type = 'button';
    pinnedTab.setAttribute('role', 'tab');
    pinnedTab.setAttribute('aria-selected', String(dockCategory === 'pinned'));
    pinnedTab.addEventListener('click', () => { dockCategory = 'pinned'; renderDock(); });
    tabs.append(pinnedTab);

    for (const cat of catalog.categories) {
      const color = safeColor(cat.color);
      const tab = el('button', `ct-dock-tab ${dockCategory === cat.id ? 'active' : ''}`);
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(dockCategory === cat.id));
      tab.dataset.ctColor = color;
      tab.append(el('span', 'ct-dot'), el('span', '', cat.name));
      tab.addEventListener('click', () => { dockCategory = cat.id; renderDock(); });
      tabs.append(tab);
    }

    const dockActions = el('div', 'ct-dock-actions');
    const newBtn = el('button', 'ct-dock-btn');
    newBtn.type = 'button';
    newBtn.id = 'ct-dock-create-btn';
    newBtn.append(iconPlus(), el('span', '', '新建标签'));
    newBtn.addEventListener('click', () => openModal({
      mode: 'tag',
      preselectCategoryId: dockCategory === 'pinned' ? undefined : dockCategory,
    }));

    const libBtn = el('button', 'ct-dock-btn');
    libBtn.type = 'button';
    libBtn.id = 'ct-open-library-btn';
    libBtn.append(iconSliders(), el('span', '', '标签库'));
    libBtn.addEventListener('click', () => {
      libraryOpen = !libraryOpen;
      librarySearch = '';
      render();
      if (libraryOpen) byId('ct-lib-search')?.focus();
    });

    dockActions.append(newBtn, libBtn);
    top.append(tabs, dockActions);

    const rail = el('div', 'ct-dock-rail');
    const visibleTags = dockCategory === 'pinned'
      ? catalog.tags.filter(tag => tag.pinned)
      : catalog.tags.filter(tag => tag.categoryId === dockCategory);

    if (!catalogLoaded && !catalog.tags.length) {
      rail.append(el('span', 'ct-empty-inline', loadError || '正在读取上下文标签…'));
    } else if (!visibleTags.length) {
      rail.append(el('span', 'ct-empty-inline', '当前分类暂无标签，可点击右侧「新建标签」'));
    } else {
      for (const tag of visibleTags) {
        const cat = categoryById(tag.categoryId);
        const color = safeColor(cat.color);
        const selected = selectedIds.includes(tag.id);
        const pill = el('button', `ct-pill ${selected ? 'selected' : ''}`);
        pill.type = 'button';
        pill.dataset.ctTagId = tag.id;
        pill.dataset.ctColor = color;
        pill.setAttribute('aria-pressed', String(selected));
        if (tag.kind === 'org') {
          const sDot = el('span', `ct-status-dot ${tag.phase === 'running' ? 'running' : tag.phase === 'failed' ? 'failed' : tag.phase === 'starting' ? 'starting' : ''}`);
          pill.append(sDot);
        } else {
          pill.append(el('span', 'ct-dot'));
        }
        pill.append(el('span', '', tag.name));
        pill.addEventListener('click', () => toggleTagSelection(tag.id));
        pill.addEventListener('mouseenter', () => {
          clearTimeout(hoverTimer);
          hoverTimer = setTimeout(() => showTagHover(tag, pill), 140);
        });
        pill.addEventListener('mouseleave', hideHover);
        rail.append(pill);
      }
    }

    dockPanel.append(top, rail);
  }

  function renderAttachedStrip() {
    const tags = selectedTags();
    const visible = tagsOpen && tags.length > 0;
    attachedStrip.hidden = !visible;
    if (!visible) {
      attachedStrip.replaceChildren();
      return;
    }
    attachedStrip.replaceChildren();
    const left = el('div', 'ct-attached-left');
    for (const tag of tags) {
      left.append(toggleTagChip(tag, { removable: true, onDetach: () => toggleTagSelection(tag.id) }));
    }

    const right = el('div', 'ct-attached-right');
    const previewBtn = el('button', `ct-strip-btn ${previewOpen ? 'active' : ''}`);
    previewBtn.type = 'button';
    previewBtn.id = 'ct-toggle-preview-btn';
    previewBtn.append(iconEye(), el('span', '', `预览上下文 (${tags.length})`));
    previewBtn.addEventListener('click', () => { previewOpen = !previewOpen; render(); });

    const keepBtn = el('button', `ct-strip-btn ${keepTagsAfterSend ? 'active' : ''}`);
    keepBtn.type = 'button';
    keepBtn.id = 'ct-toggle-keep-btn';
    keepBtn.title = '开启后发送消息不清空已选标签';
    keepBtn.setAttribute('aria-pressed', String(keepTagsAfterSend));
    keepBtn.append(iconPin(), el('span', '', keepTagsAfterSend ? '保持标签中' : '保持标签'));
    keepBtn.addEventListener('click', () => { keepTagsAfterSend = !keepTagsAfterSend; renderAttachedStrip(); });

    const clearBtn = el('button', 'ct-strip-clear', '清空');
    clearBtn.type = 'button';
    clearBtn.id = 'ct-clear-tags-btn';
    clearBtn.addEventListener('click', () => jarvis.contextTags.clearSelection());

    right.append(previewBtn, keepBtn, clearBtn);
    attachedStrip.append(left, right);
  }

  function renderStoppedNotice() {
    const stoppedOrg = selectedTags().find(tag => tag.kind === 'org' && tag.phase !== 'running') || null;
    stoppedNotice.hidden = !stoppedOrg;
    stoppedNotice.replaceChildren();
    if (!stoppedOrg) return;

    const left = el('div', 'ct-stopped-left');
    left.append(
      iconWarn(),
      el('span', '', `「${stoppedOrg.name}」当前${phaseLabel(stoppedOrg.phase)}。如需这个部门处理任务，请先启动。`),
    );
    stoppedNotice.append(left);
    if (jarvis.state?.runtime === 'dsh' && ['stopped', 'failed'].includes(stoppedOrg.phase)) {
      const startBtn = el('button', 'ct-start-btn');
      startBtn.type = 'button';
      startBtn.disabled = startingOrgId === stoppedOrg.orgId;
      startBtn.append(iconPlay(), el('span', '', startingOrgId === stoppedOrg.orgId ? '正在启动…' : '立即启动'));
      startBtn.addEventListener('click', () => startOrg(stoppedOrg.orgId));
      stoppedNotice.append(startBtn);
    }
  }

  function renderLibrary() {
    libraryPopover.hidden = !libraryOpen;
    if (!libraryOpen) {
      libraryPopover.replaceChildren();
      return;
    }

    const activeSearch = document.activeElement?.id === 'ct-lib-search';
    const selStart = activeSearch ? document.activeElement.selectionStart : null;
    libraryPopover.replaceChildren();

    const head = el('div', 'ct-lib-head');
    const searchWrap = el('div', 'ct-lib-search');
    const searchInput = el('input');
    searchInput.id = 'ct-lib-search';
    searchInput.type = 'search';
    searchInput.placeholder = '搜索标签名、分类或上下文正文…';
    searchInput.value = librarySearch;
    searchInput.addEventListener('input', () => {
      librarySearch = searchInput.value;
      renderLibraryBody();
    });
    searchWrap.append(iconSearch(), searchInput);

    const newTagBtn = el('button', 'ct-lib-new');
    newTagBtn.type = 'button';
    newTagBtn.id = 'ct-lib-new-tag-btn';
    newTagBtn.append(iconPlus(), el('span', '', '新建标签'));
    newTagBtn.addEventListener('click', () => openModal({
      mode: 'tag',
      preselectCategoryId: libraryCategory === 'all' ? undefined : libraryCategory,
    }));

    const closeBtn = el('button', 'ct-icon-close');
    closeBtn.type = 'button';
    closeBtn.id = 'ct-lib-close-btn';
    closeBtn.setAttribute('aria-label', '关闭标签库');
    closeBtn.append(iconClose());
    closeBtn.addEventListener('click', () => { libraryOpen = false; render(); });

    head.append(searchWrap, newTagBtn, closeBtn);

    const body = el('div', 'ct-lib-body');
    const catsCol = el('div', 'ct-lib-cats');
    catsCol.setAttribute('role', 'tablist');
    catsCol.setAttribute('aria-label', '标签分类');

    const tagsCol = el('div', 'ct-lib-tags');
    tagsCol.id = 'ct-lib-tags';

    function renderCats() {
      catsCol.replaceChildren();
      if (libraryCategory !== 'all' && !catalog.categories.some(cat => cat.id === libraryCategory)) {
        libraryCategory = 'all';
      }
      const allBtn = el('button', `ct-lib-cat ${libraryCategory === 'all' ? 'active' : ''}`);
      allBtn.type = 'button';
      allBtn.setAttribute('role', 'tab');
      allBtn.setAttribute('aria-selected', String(libraryCategory === 'all'));
      const allLeft = el('span', 'ct-lib-cat-left');
      allLeft.append(el('span', '', '全部标签'));
      allBtn.append(allLeft, el('span', 'ct-lib-cat-count', String(catalog.tags.length)));
      allBtn.addEventListener('click', () => { libraryCategory = 'all'; renderCats(); renderLibraryBody(); });
      catsCol.append(allBtn);

      for (const cat of catalog.categories) {
        const color = safeColor(cat.color);
        const count = catalog.tags.filter(tag => tag.categoryId === cat.id).length;
        const btn = el('button', `ct-lib-cat ${libraryCategory === cat.id ? 'active' : ''}`);
        btn.type = 'button';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', String(libraryCategory === cat.id));
        btn.dataset.ctColor = color;
        const left = el('span', 'ct-lib-cat-left');
        left.append(el('span', 'ct-dot'), el('span', '', cat.name));
        btn.append(left, el('span', 'ct-lib-cat-count', String(count)));
        btn.addEventListener('click', () => { libraryCategory = cat.id; renderCats(); renderLibraryBody(); });
        catsCol.append(btn);
      }

      const addCatBtn = el('button', 'ct-lib-add-cat');
      addCatBtn.type = 'button';
      addCatBtn.id = 'ct-lib-new-cat-btn';
      addCatBtn.append(iconPlus(), el('span', '', '新建分类'));
      addCatBtn.addEventListener('click', () => openModal({ mode: 'category' }));
      catsCol.append(addCatBtn);
    }

    function renderLibraryBody() {
      tagsCol.replaceChildren();
      const query = librarySearch.trim().toLowerCase();
      const visible = catalog.tags.filter(tag => {
        if (libraryCategory !== 'all' && tag.categoryId !== libraryCategory) return false;
        if (!query) return true;
        const cat = categoryById(tag.categoryId);
        return tag.name.toLowerCase().includes(query)
          || cat.name.toLowerCase().includes(query)
          || tag.contextText.toLowerCase().includes(query);
      });

      const actionableWorks = libraryCategory === 'all' ? (jarvis.actionableWorks?.() || []) : [];
      const matchingWorks = query
        ? actionableWorks.filter(work => work.workRef.toLowerCase().includes(query) || (work.title || '').toLowerCase().includes(query))
        : actionableWorks;

      if (!visible.length && !matchingWorks.length) {
        tagsCol.append(el('div', 'ct-lib-empty', loadError || '没有匹配的上下文标签，可点击右上角「新建标签」'));
        return;
      }

      for (const tag of visible) {
        const cat = categoryById(tag.categoryId);
        const color = safeColor(cat.color);
        const selected = selectedIds.includes(tag.id);
        const card = el('div', `ct-lib-card ${selected ? 'selected' : ''}`);
        card.dataset.ctColor = color;
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        card.setAttribute('aria-pressed', String(selected));
        card.addEventListener('click', () => toggleTagSelection(tag.id));
        card.addEventListener('keydown', event => {
          if (event.target !== card && event.target?.closest?.('button, a, input, select, textarea')) return;
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleTagSelection(tag.id); }
        });

        const check = el('div', 'ct-lib-check');
        if (selected) check.append(iconCheck());

        const main = el('div', 'ct-lib-main');
        const top = el('div', 'ct-lib-top');
        const titleWrap = el('div', 'ct-lib-title-wrap');
        titleWrap.append(el('span', 'ct-lib-name', tag.name));
        const catBadge = el('span', 'ct-lib-badge');
        const bDot = el('span', 'ct-dot');
        bDot.style.width = '5px';
        bDot.style.height = '5px';
        catBadge.append(bDot, document.createTextNode(cat.name));
        titleWrap.append(catBadge);
        if (tag.kind === 'org') {
          titleWrap.append(el('span', `ct-state-pill ${tag.phase === 'running' ? 'running' : tag.phase === 'failed' ? 'failed' : ''}`, phaseLabel(tag.phase)));
        }

        const tools = el('div', 'ct-lib-tools');
        if (tag.kind === 'org' && jarvis.state?.runtime === 'dsh' && ['stopped', 'failed'].includes(tag.phase)) {
          const startBtn = el('button', 'ct-lib-edit', startingOrgId === tag.orgId ? '启动中' : '启动');
          startBtn.type = 'button';
          startBtn.disabled = startingOrgId === tag.orgId;
          startBtn.addEventListener('click', event => {
            event.stopPropagation();
            startOrg(tag.orgId);
          });
          tools.append(startBtn);
        }
        const editBtn = el('button', 'ct-lib-edit', '编辑');
        editBtn.type = 'button';
        editBtn.addEventListener('click', event => {
          event.stopPropagation();
          openModal({ mode: 'tag', editingTagId: tag.id });
        });
        tools.append(editBtn);

        top.append(titleWrap, tools);
        main.append(top, el('p', 'ct-lib-snippet', tag.contextText));
        card.append(check, main);
        tagsCol.append(card);
      }

      if (matchingWorks.length) {
        tagsCol.append(el('div', 'ct-lib-section-title', '本次对话中可以继续的任务'));
        for (const work of matchingWorks.slice(0, 5)) {
          const row = el('button', 'ct-work-row');
          row.type = 'button';
          row.append(
            el('span', '', `${work.workRef}${work.title ? ' · ' + work.title : ''}`),
            el('span', '', work.questionId ? '回答待确认问题' : '继续此任务'),
          );
          row.addEventListener('click', () => {
            libraryOpen = false;
            jarvis.selectWork?.(work);
            render();
          });
          tagsCol.append(row);
        }
      }
    }

    renderCats();
    renderLibraryBody();
    body.append(catsCol, tagsCol);
    libraryPopover.append(head, body);

    if (activeSearch && selStart !== null) {
      searchInput.focus();
      try { searchInput.setSelectionRange(selStart, selStart); } catch { /* ignore */ }
    }
  }

  function renderFooterToggle() {
    const tags = selectedTags();
    const expanded = tagsOpen || libraryOpen;
    toggleBtn.className = `ct-toggle-btn${expanded ? ' is-open' : ''}${tags.length ? ' has-attached' : ''}${togglePulse ? ' pulse' : ''}`;
    togglePulse = false;
    toggleBtn.setAttribute('aria-expanded', String(expanded));
    toggleBtn.title = expanded
      ? '收起上下文标签'
      : tags.length ? '查看和管理已选中的上下文标签' : '展开上下文标签（或输入 # 打开标签库）';

    toggleBtn.replaceChildren();
    if (tags.length) {
      const dots = el('span', 'ct-dot-stack');
      for (const tag of tags.slice(0, 4)) {
        const dot = el('span', 'ct-dot');
        dot.dataset.ctColor = safeColor(categoryById(tag.categoryId).color);
        dots.append(dot);
      }
      toggleBtn.append(dots, el('span', '', '上下文标签'), el('span', 'ct-toggle-count', String(tags.length)));
    } else {
      toggleBtn.append(iconTag(), el('span', '', '上下文标签'), el('span', 'ct-kbd', '#'));
    }
    const caret = el('span', 'ct-toggle-caret');
    caret.append(iconChevron());
    toggleBtn.append(caret);

    const showQuickPreview = !tagsOpen && tags.length > 0;
    footerPreviewBtn.hidden = !showQuickPreview;
    footerPreviewBtn.className = `ct-footer-preview-btn${previewOpen ? ' active' : ''}`;
    footerPreviewBtn.replaceChildren();
    if (showQuickPreview) {
      footerPreviewBtn.append(iconEye(), el('span', '', '预览'));
    }
  }

  function renderContextBanner() {
    const matterId = activeMatterMeta?.id ? `matter:${activeMatterMeta.id}` : null;
    const hasMatter = Boolean(matterId && selectedIds.includes(matterId));
    const projId = activeProjectMeta?.id ? `proj:${activeProjectMeta.id}` : null;
    const hasProj = Boolean(projId && selectedIds.includes(projId));
    contextBanner.replaceChildren();
    if (!hasMatter && !hasProj) {
      contextBanner.hidden = true;
      return;
    }
    contextBanner.hidden = false;
    const left = el('div', 'pm-context-left');
    if (hasMatter) {
      const projLabel = activeMatterMeta.projectName ? `${activeMatterMeta.projectName} · ` : '';
      const pill = el('span', 'pm-ctx-pill is-matter');
      pill.append(el('span', 'pm-ctx-pill-text', `# ${projLabel}${activeMatterMeta.title}`));
      const xBtn = el('button', 'pm-ctx-clear', '×');
      xBtn.type = 'button';
      xBtn.id = 'pm-clear-matter-tag-btn';
      xBtn.setAttribute('aria-label', '移除事项上下文');
      xBtn.addEventListener('click', () => jarvis.contextTags.clearMatterContext());
      pill.append(xBtn);
      left.append(pill);

      const openCardBtn = el('button', 'pm-ctx-open-sheet', '查看事项详情 →');
      openCardBtn.type = 'button';
      openCardBtn.id = 'pm-open-matter-card-btn';
      openCardBtn.addEventListener('click', () => window.jarvisProjectsMatters?.openMatter?.(activeMatterMeta.id));
      contextBanner.append(left, openCardBtn);
      return;
    }

    const pill = el('span', 'pm-ctx-pill is-project');
    pill.append(el('span', 'pm-ctx-pill-text', `# ${activeProjectMeta.name}`));
    const xBtn = el('button', 'pm-ctx-clear', '×');
    xBtn.type = 'button';
    xBtn.id = 'pm-clear-project-tag-btn';
    xBtn.setAttribute('aria-label', '移除项目上下文');
    xBtn.addEventListener('click', () => jarvis.contextTags.setProjectContext(null));
    pill.append(xBtn);
    left.append(pill);
    if (activeProjectMeta.defaultOrgId || activeProjectMeta.guardrails) {
      left.append(el('span', 'pm-ctx-hint', '已自动带入默认部门和注意事项'));
    }
    contextBanner.append(left);
  }

  function render() {
    if (typeof document === 'undefined' || !document.defaultView || !composer?.isConnected) return;
    renderPreview();
    renderDock();
    renderAttachedStrip();
    renderStoppedNotice();
    renderContextBanner();
    renderLibrary();
    renderFooterToggle();
  }

  // Click single fixed-anchor toggle button to expand / collapse in place
  toggleBtn.addEventListener('click', () => {
    hideHover();
    const currentlyOpen = tagsOpen || libraryOpen;
    if (currentlyOpen) {
      tagsOpen = false;
      libraryOpen = false;
      previewOpen = false;
    } else {
      tagsOpen = true;
      if (!catalogLoaded && !loadPending) refresh();
    }
    render();
  });

  toggleBtn.addEventListener('mouseenter', () => {
    const tags = selectedTags();
    if (!tagsOpen && !libraryOpen && tags.length) {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => showCollapsedSummaryHover(tags, toggleBtn), 120);
    }
  });
  toggleBtn.addEventListener('mouseleave', hideHover);

  footerPreviewBtn.addEventListener('click', () => {
    hideHover();
    previewOpen = !previewOpen;
    render();
  });

  // Trigger categorized tag library by typing '#' at message start or after whitespace
  input.addEventListener('input', event => {
    if (suppressHashInput || event?.isComposing) return;
    if (event?.inputType === 'deleteContentBackward' || event?.inputType === 'deleteContentForward' || event?.inputType === 'deleteByCut') return;
    const val = input.value;
    const pos = typeof input.selectionStart === 'number' ? input.selectionStart : null;
    const matchAtCursor = pos !== null
      ? pos > 0 && val[pos - 1] === '#' && (pos === 1 || /\s/.test(val[pos - 2]))
      : (val === '#' || /(?:^|\s)#$/.test(val));
    if (matchAtCursor) {
      suppressHashInput = true;
      if (pos !== null) {
        input.value = val.slice(0, pos - 1) + val.slice(pos);
        try { input.setSelectionRange(pos - 1, pos - 1); } catch { /* ignore */ }
      } else {
        input.value = val.slice(0, -1);
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      suppressHashInput = false;
      libraryOpen = true;
      librarySearch = '';
      hideHover();
      if (!catalogReady() && !loadPending) refresh();
      render();
      byId('ct-lib-search')?.focus();
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    hideHover();
    if (modalState) {
      if (!modalState.saving && !modalState.reloading) closeModal();
      return;
    }
    if (libraryOpen) { libraryOpen = false; render(); return; }
    if (previewOpen) { previewOpen = false; render(); return; }
    if (tagsOpen) { tagsOpen = false; render(); }
  });

  document.addEventListener('mousedown', event => {
    hideHover();
    if (!libraryOpen || modalState) return;
    const target = event.target;
    if (libraryPopover.contains(target) || target.closest('#tags-toggle-btn') || target.closest('#ct-open-library-btn') || target.closest('#footer-preview-btn')) return;
    if (box.contains(target)) {
      const hitInput = target === input;
      libraryOpen = false;
      render();
      if (hitInput) setTimeout(() => input.focus(), 0);
    } else if (!dockPanel.contains(target) && !previewPanel.contains(target)) {
      libraryOpen = false;
      previewOpen = false;
      render();
    }
  });

  // Modal: Create & Edit Tags / Categories with real CAS persistence
  function persistedFromCatalog() {
    const customCategories = catalog.categories
      .filter(cat => !cat.system)
      .map(cat => ({ id: cat.id, name: cat.name, color: safeColor(cat.color), ...(cat.desc ? { desc: cat.desc } : {}) }));
    const customTags = catalog.tags
      .filter(tag => tag.kind !== 'org')
      .map(tag => ({ id: tag.id, categoryId: tag.categoryId, name: tag.name, contextText: tag.contextText, pinned: Boolean(tag.pinned) }));
    const orgNotes = {};
    for (const [orgId, note] of Object.entries(catalog.orgNotes || {})) {
      orgNotes[orgId] = { ...(note.extraNote ? { extraNote: note.extraNote } : {}), ...(note.pinned !== undefined ? { pinned: note.pinned } : {}) };
    }
    return { categories: customCategories, tags: customTags, orgNotes };
  }

  function closeModal() {
    modalState = null;
    modalRoot.hidden = true;
    modalRoot.replaceChildren();
  }

  function openModal(options = {}) {
    hideHover();
    if (!catalogReady() && !loadPending) refresh({ force: true });
    const editingTag = options.editingTagId ? tagById(options.editingTagId) : null;
    if (editingTag && (editingTag.kind === 'project' || editingTag.kind === 'matter')) return;
    const mode = options.mode === 'category' && !editingTag ? 'category' : 'tag';
    const userCats = catalog.categories.filter(cat => !cat.system);
    modalState = {
      mode,
      editingTagId: editingTag ? editingTag.id : null,
      originalTagSnapshot: editingTag ? {
        name: editingTag.name,
        categoryId: editingTag.categoryId,
        contextText: editingTag.contextText,
        extraNote: editingTag.extraNote || '',
        pinned: Boolean(editingTag.pinned),
      } : null,
      tagName: editingTag ? editingTag.name : '',
      tagCategoryId: editingTag ? editingTag.categoryId : (options.preselectCategoryId && userCats.some(c => c.id === options.preselectCategoryId) ? options.preselectCategoryId : (userCats[0]?.id || '')),
      tagContext: editingTag ? editingTag.contextText : '',
      tagExtraNote: editingTag?.kind === 'org' ? (editingTag.extraNote || '') : '',
      tagPinned: editingTag ? Boolean(editingTag.pinned) : true,
      attachAfterSave: !editingTag,
      catName: '',
      catColor: 'amber',
      catDesc: '',
      saving: false,
      reloading: false,
      error: '',
      conflict: false,
      remoteNotice: '',
      remoteTag: null,
    };
    renderModal();
  }

  async function saveCatalogPayload(nextPayload, { afterSuccess } = {}) {
    const current = modalState;
    if (!current || current.saving || current.reloading) return;
    if (!catalogReady()) {
      current.error = loadError || '标签还没加载完，请获取最新列表后再保存';
      current.conflict = true;
      renderModal();
      return;
    }
    current.saving = true;
    current.error = '';
    current.conflict = false;
    renderModal();
    try {
      const updated = await jarvis.api('/api/context-tags', 'PUT', {
        revision: catalog.revision,
        ...nextPayload,
      });
      catalog = updated;
      catalogLoaded = true;
      loadError = '';
      selectedIds = selectedIds.filter(isValidSelectedId);
      if (!selectedIds.length) previewOpen = false;
      notifyChange();
      if (modalState !== current) { render(); return; }
      current.saving = false;
      afterSuccess?.(updated);
      render();
    } catch (error) {
      if (modalState !== current) return;
      current.error = error.message || '保存失败，请重试';
      current.conflict = error.status === 409;
      current.saving = false;
      renderModal();
    }
  }

  function renderModal() {
    if (typeof document === 'undefined' || !document.defaultView || !composer?.isConnected) return;
    if (!modalState) {
      modalRoot.hidden = true;
      modalRoot.replaceChildren();
      return;
    }
    modalRoot.hidden = false;
    modalRoot.replaceChildren();

    const editingTag = modalState.editingTagId ? tagById(modalState.editingTagId) : null;
    const isSystemTag = editingTag?.kind === 'org';
    const isTagMode = modalState.mode === 'tag';
    const userCats = catalog.categories.filter(cat => !cat.system);

    const card = el('div', 'ct-modal-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'ct-modal-title');

    const head = el('div', 'ct-modal-head');
    const title = el('h3', '', editingTag ? `编辑标签 · ${editingTag.name}` : (isTagMode ? '新建上下文标签' : '新建标签分类'));
    title.id = 'ct-modal-title';
    head.append(title);

    if (!editingTag) {
      const tabs = el('div', 'ct-modal-tabs');
      const tabTag = el('button', `ct-modal-tab ${isTagMode ? 'active' : ''}`, '上下文标签');
      tabTag.type = 'button';
      tabTag.disabled = modalState.saving || modalState.reloading;
      tabTag.addEventListener('click', () => { modalState.mode = 'tag'; modalState.error = ''; modalState.conflict = false; renderModal(); });

      const tabCat = el('button', `ct-modal-tab ${!isTagMode ? 'active' : ''}`, '标签分类');
      tabCat.type = 'button';
      tabCat.disabled = modalState.saving || modalState.reloading;
      tabCat.addEventListener('click', () => { modalState.mode = 'category'; modalState.error = ''; modalState.conflict = false; renderModal(); });
      tabs.append(tabTag, tabCat);
      head.append(tabs);
    } else {
      const x = el('button', 'ct-icon-close');
      x.type = 'button';
      x.disabled = modalState.saving || modalState.reloading;
      x.setAttribute('aria-label', '关闭弹窗');
      x.append(iconClose());
      x.addEventListener('click', () => { if (!modalState?.saving && !modalState?.reloading) closeModal(); });
      head.append(x);
    }

    const body = el('div', 'ct-modal-body');
    const errorMessage = modalState.error || (!catalogReady() ? (loadError || '正在读取标签列表，加载完成后可保存…') : '');
    const canReload = modalState.conflict || !catalogReady();
    if (errorMessage) {
      const errBox = el('div', 'ct-modal-error');
      errBox.setAttribute('role', 'alert');
      errBox.append(el('span', '', errorMessage));
      if (canReload) {
        const reloadBtn = el('button', 'ct-link-btn', modalState.reloading ? '正在读取…' : '读取最新列表');
        reloadBtn.type = 'button';
        reloadBtn.disabled = modalState.reloading || modalState.saving;
        reloadBtn.addEventListener('click', async () => {
          const current = modalState;
          if (!current || current.reloading || current.saving) return;
          current.reloading = true;
          renderModal();
          const res = await refresh({ force: true });
          if (modalState !== current) return;
          current.reloading = false;
          if (!res?.ok) {
            current.conflict = true;
            current.error = res?.error || '读取最新列表失败，请重试';
            renderModal();
            return;
          }
          current.conflict = false;
          current.error = '';
          current.remoteNotice = '';
          current.remoteTag = null;
          const latestUserCats = catalog.categories.filter(cat => !cat.system);
          if (current.editingTagId) {
            const latest = tagById(current.editingTagId);
            if (!latest) {
              current.editingTagId = null;
              current.originalTagSnapshot = null;
              current.tagCategoryId = latestUserCats[0]?.id || '';
              current.error = '这个标签已在其他窗口被删除，或对应的部门暂时不可用。草稿已保留，可以另存为新标签，也可以取消。';
            } else {
              const prev = current.originalTagSnapshot;
              const latestExtra = latest.extraNote || '';
              const latestPinned = Boolean(latest.pinned);
              if (prev && (prev.name !== latest.name || prev.categoryId !== latest.categoryId ||
                prev.contextText !== latest.contextText || prev.extraNote !== latestExtra || prev.pinned !== latestPinned)) {
                current.remoteTag = latest;
                current.remoteNotice = '这个标签已在其他窗口更新。下方是最新内容，继续保存会用当前草稿覆盖它。点击「采用最新内容」可更新草稿。';
              }
              current.originalTagSnapshot = {
                name: latest.name,
                categoryId: latest.categoryId,
                contextText: latest.contextText,
                extraNote: latestExtra,
                pinned: latestPinned,
              };
            }
          }
          if (current.mode === 'tag' && !tagById(current.editingTagId || '')?.orgId &&
            !latestUserCats.some(c => c.id === current.tagCategoryId)) {
            current.tagCategoryId = latestUserCats[0]?.id || '';
          }
          renderModal();
        });
        errBox.append(reloadBtn);
      }
      body.append(errBox);
    }

    if (modalState.remoteNotice && modalState.remoteTag) {
      const remote = modalState.remoteTag;
      const remoteBox = el('div', 'ct-field');
      const remoteTop = el('div', 'ct-field-row');
      remoteTop.append(el('label', '', modalState.remoteNotice));
      const adoptBtn = el('button', 'ct-link-btn', '采用最新内容');
      adoptBtn.type = 'button';
      adoptBtn.id = 'ct-m-adopt-remote';
      adoptBtn.addEventListener('click', () => {
        if (!modalState) return;
        modalState.tagName = remote.name;
        modalState.tagCategoryId = remote.categoryId;
        modalState.tagContext = remote.contextText;
        modalState.tagExtraNote = remote.extraNote || '';
        modalState.tagPinned = Boolean(remote.pinned);
        modalState.remoteNotice = '';
        modalState.remoteTag = null;
        renderModal();
      });
      remoteTop.append(adoptBtn);
      const previewText = remote.kind === 'org'
        ? `${remote.name} · 补充说明：${remote.extraNote || '（无）'}`
        : `${remote.name}\n${remote.contextText}`;
      remoteBox.append(remoteTop, el('div', 'ct-readonly-box', previewText));
      body.append(remoteBox);
    }

    const foot = el('div', 'ct-modal-foot');
    const footLeft = el('div');
    const footRight = el('div', 'ct-modal-foot-right');

    const cancelBtn = el('button', 'action secondary', '取消');
    cancelBtn.type = 'button';
    cancelBtn.id = 'ct-modal-cancel';
    cancelBtn.disabled = modalState.saving || modalState.reloading;
    cancelBtn.addEventListener('click', () => { if (!modalState?.saving && !modalState?.reloading) closeModal(); });

    if (isTagMode) {
      const nameField = el('div', 'ct-field');
      const nameLabel = el('label', '', '标签名称');
      nameLabel.htmlFor = 'ct-m-tag-name';
      const nameInput = el('input', 'ct-input');
      nameInput.id = 'ct-m-tag-name';
      nameInput.type = 'text';
      nameInput.maxLength = catalog.limits?.maxNameChars || 48;
      nameInput.placeholder = '例如：先给结论再展开、孩子端二期';
      nameInput.value = modalState.tagName;
      nameInput.readOnly = Boolean(isSystemTag);
      nameInput.addEventListener('input', () => { modalState.tagName = nameInput.value; });
      nameField.append(nameLabel, nameInput);
      body.append(nameField);

      const catField = el('div', 'ct-field');
      const catRow = el('div', 'ct-field-row');
      const catLabel = el('label', '', '所属分类');
      catLabel.htmlFor = 'ct-m-tag-cat';
      catRow.append(catLabel);
      if (!isSystemTag) {
        const addCatLink = el('button', 'ct-link-btn', '+ 新建分类');
        addCatLink.type = 'button';
        addCatLink.id = 'ct-m-jump-cat';
        addCatLink.disabled = modalState.saving || modalState.reloading;
        addCatLink.addEventListener('click', () => { modalState.mode = 'category'; modalState.error = ''; modalState.conflict = false; renderModal(); });
        catRow.append(addCatLink);
      }
      const catSelect = el('select', 'ct-select');
      catSelect.id = 'ct-m-tag-cat';
      catSelect.disabled = Boolean(isSystemTag) || !userCats.length || modalState.saving || modalState.reloading;
      const catOptions = isSystemTag ? [categoryById(editingTag.categoryId)] : userCats;
      if (!isSystemTag && !catOptions.length) {
        const emptyOpt = el('option', '', '请先新建分类');
        emptyOpt.value = '';
        emptyOpt.selected = true;
        catSelect.append(emptyOpt);
        modalState.tagCategoryId = '';
      } else {
        if (!isSystemTag && !catOptions.some(c => c.id === modalState.tagCategoryId)) {
          modalState.tagCategoryId = catOptions[0].id;
        }
        for (const cat of catOptions) {
          const opt = el('option', '', cat.name);
          opt.value = cat.id;
          opt.selected = cat.id === modalState.tagCategoryId;
          catSelect.append(opt);
        }
      }
      catSelect.addEventListener('change', () => { modalState.tagCategoryId = catSelect.value; });
      catField.append(catRow, catSelect);
      body.append(catField);

      if (isSystemTag) {
        const sysField = el('div', 'ct-field');
        sysField.append(el('label', '', '系统提供的背景信息'), el('div', 'ct-readonly-box', editingTag.systemContext));
        body.append(sysField);

        const extraField = el('div', 'ct-field');
        const extraLabel = el('label', '', '补充说明（选填，放在系统说明后面）');
        extraLabel.htmlFor = 'ct-m-tag-extra';
        const extraArea = el('textarea', 'ct-textarea');
        extraArea.id = 'ct-m-tag-extra';
        extraArea.rows = 3;
        extraArea.maxLength = catalog.limits?.maxExtraNoteChars || 2000;
        extraArea.placeholder = '例如：涉及该部门的问题，请先说明具体做法，再让我决定…';
        extraArea.value = modalState.tagExtraNote;
        extraArea.addEventListener('input', () => { modalState.tagExtraNote = extraArea.value; });
        extraField.append(extraLabel, extraArea);
        body.append(extraField);
      } else {
        const ctxField = el('div', 'ct-field');
        const ctxRow = el('div', 'ct-field-row');
        const ctxLabel = el('label', '', '选中这个标签后发给贾维斯的内容');
        ctxLabel.htmlFor = 'ct-m-tag-context';
        const ctxLen = el('span', 'ct-field-helper', `${modalState.tagContext.length} 字`);
        ctxRow.append(ctxLabel, ctxLen);
        const ctxArea = el('textarea', 'ct-textarea');
        ctxArea.id = 'ct-m-tag-context';
        ctxArea.rows = 4;
        ctxArea.maxLength = catalog.limits?.maxContextChars || 4000;
        ctxArea.placeholder = '写清选中此标签时要补充给贾维斯的背景、角色、目标或约束。';
        ctxArea.value = modalState.tagContext;
        ctxArea.addEventListener('input', () => {
          modalState.tagContext = ctxArea.value;
          ctxLen.textContent = `${ctxArea.value.length} 字`;
        });
        ctxField.append(ctxRow, ctxArea);
        body.append(ctxField);
      }

      const pinRow = el('label', 'ct-check-row');
      const pinCheck = el('input');
      pinCheck.type = 'checkbox';
      pinCheck.id = 'ct-m-tag-pinned';
      pinCheck.checked = modalState.tagPinned;
      pinCheck.addEventListener('change', () => { modalState.tagPinned = pinCheck.checked; });
      pinRow.append(pinCheck, el('span', '', '固定到「常用」'));
      body.append(pinRow);

      if (!editingTag) {
        const attachRow = el('label', 'ct-check-row');
        const attachCheck = el('input');
        attachCheck.type = 'checkbox';
        attachCheck.id = 'ct-m-tag-attach';
        attachCheck.checked = modalState.attachAfterSave;
        attachCheck.addEventListener('change', () => { modalState.attachAfterSave = attachCheck.checked; });
        attachRow.append(attachCheck, el('span', '', '保存后立即选中，随本条消息发送'));
        body.append(attachRow);
      }

      if (editingTag && !isSystemTag) {
        const delBtn = el('button', 'ct-danger-btn', '删除标签');
        delBtn.type = 'button';
        delBtn.id = 'ct-m-delete-tag';
        delBtn.disabled = modalState.saving || modalState.reloading || !catalogReady();
        delBtn.addEventListener('click', () => {
          const payload = persistedFromCatalog();
          payload.tags = payload.tags.filter(t => t.id !== editingTag.id);
          saveCatalogPayload(payload, {
            afterSuccess: () => {
              selectedIds = selectedIds.filter(id => id !== editingTag.id);
              if (!selectedIds.length) previewOpen = false;
              closeModal();
            },
          });
        });
        footLeft.append(delBtn);
      }

      const saveBtn = el('button', 'action', modalState.saving ? '正在保存…' : '保存标签');
      saveBtn.type = 'button';
      saveBtn.id = 'ct-m-save-tag';
      saveBtn.disabled = modalState.saving || modalState.reloading || !catalogReady();
      saveBtn.addEventListener('click', () => {
        const payload = persistedFromCatalog();
        if (isSystemTag) {
          const extraNote = modalState.tagExtraNote.trim();
          if (extraNote || modalState.tagPinned === false) {
            payload.orgNotes[editingTag.orgId] = {
              ...(extraNote ? { extraNote } : {}),
              pinned: modalState.tagPinned,
            };
          } else {
            delete payload.orgNotes[editingTag.orgId];
          }
          saveCatalogPayload(payload, { afterSuccess: closeModal });
          return;
        }
        const name = modalState.tagName.trim();
        const contextText = modalState.tagContext.trim();
        const categoryId = modalState.tagCategoryId;
        if (!name || !contextText || !categoryId) {
          modalState.error = '请填写标签名称、所属分类与上下文正文';
          renderModal();
          return;
        }
        let createdId = null;
        if (editingTag) {
          const idx = payload.tags.findIndex(t => t.id === editingTag.id);
          if (idx >= 0) payload.tags[idx] = { id: editingTag.id, categoryId, name, contextText, pinned: modalState.tagPinned };
        } else {
          createdId = `tag_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          payload.tags.push({ id: createdId, categoryId, name, contextText, pinned: modalState.tagPinned });
        }
        saveCatalogPayload(payload, {
          afterSuccess: () => {
            if (createdId && modalState?.attachAfterSave && selectedIds.length < (catalog.limits?.maxAttachedPerTurn || 10)) {
              if (!selectedIds.includes(createdId)) selectedIds.push(createdId);
              if (!tagsOpen && !libraryOpen) togglePulse = true;
            }
            if (libraryOpen) libraryCategory = categoryId;
            closeModal();
          },
        });
      });

      footRight.append(cancelBtn, saveBtn);
    } else {
      const catNameField = el('div', 'ct-field');
      const catNameLabel = el('label', '', '分类名称');
      catNameLabel.htmlFor = 'ct-m-cat-name';
      const catNameInput = el('input', 'ct-input');
      catNameInput.id = 'ct-m-cat-name';
      catNameInput.type = 'text';
      catNameInput.maxLength = catalog.limits?.maxCategoryNameChars || 32;
      catNameInput.placeholder = '例如：汇报偏好、长期项目、客户约定';
      catNameInput.value = modalState.catName;
      catNameInput.addEventListener('input', () => { modalState.catName = catNameInput.value; });
      catNameField.append(catNameLabel, catNameInput);
      body.append(catNameField);

      const swatchField = el('div', 'ct-field');
      swatchField.append(el('label', '', '分类颜色'));
      const swatches = el('div', 'ct-swatches');
      for (const color of ALLOWED_COLORS) {
        const sw = el('button', `ct-swatch ${modalState.catColor === color ? 'selected' : ''}`);
        sw.type = 'button';
        sw.dataset.ctColor = color;
        sw.dataset.ctSwatch = color;
        sw.append(el('span', 'ct-dot'), el('span', '', COLOR_LABELS[color]));
        sw.addEventListener('click', () => { modalState.catColor = color; renderModal(); });
        swatches.append(sw);
      }
      swatchField.append(swatches);
      body.append(swatchField);

      const descField = el('div', 'ct-field');
      const descLabel = el('label', '', '分类说明（选填）');
      descLabel.htmlFor = 'ct-m-cat-desc';
      const descInput = el('input', 'ct-input');
      descInput.id = 'ct-m-cat-desc';
      descInput.type = 'text';
      descInput.maxLength = catalog.limits?.maxDescriptionChars || 160;
      descInput.placeholder = '这里用来整理哪类标签？';
      descInput.value = modalState.catDesc;
      descInput.addEventListener('input', () => { modalState.catDesc = descInput.value; });
      descField.append(descLabel, descInput);
      body.append(descField);

      const saveCatBtn = el('button', 'action', modalState.saving ? '正在创建…' : '创建分类');
      saveCatBtn.type = 'button';
      saveCatBtn.id = 'ct-m-save-cat';
      saveCatBtn.disabled = modalState.saving || modalState.reloading || !catalogReady();
      saveCatBtn.addEventListener('click', () => {
        const name = modalState.catName.trim();
        if (!name) { modalState.error = '请填写分类名称'; renderModal(); return; }
        const id = `cat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const desc = modalState.catDesc.trim();
        const payload = persistedFromCatalog();
        payload.categories.push({ id, name, color: modalState.catColor, ...(desc ? { desc } : {}) });
        saveCatalogPayload(payload, {
          afterSuccess: () => {
            if (!modalState) return;
            modalState.saving = false;
            modalState.mode = 'tag';
            modalState.tagCategoryId = id;
            modalState.catName = '';
            modalState.catDesc = '';
            if (libraryOpen) libraryCategory = id;
            renderModal();
          },
        });
      });
      footRight.append(cancelBtn, saveCatBtn);
    }

    foot.append(footLeft, footRight);
    card.append(head, body, foot);
    modalRoot.append(card);
    modalRoot.onclick = event => { if (event.target === modalRoot && !modalState?.saving && !modalState?.reloading) closeModal(); };
  }

  function renderMessageTags(bodyEl, turn) {
    const snapshots = Array.isArray(turn?.contextTags)
      ? turn.contextTags.filter(snap => snap && typeof snap === 'object' && typeof snap.name === 'string')
      : [];
    if (!bodyEl || !snapshots.length) return;

    const row = el('div', 'ct-msg-tag-row');
    for (const snap of snapshots) {
      const chip = el('span', 'ct-msg-chip');
      chip.dataset.ctColor = safeColor(snap.color);
      chip.append(el('span', 'ct-dot'), el('span', '', snap.name));
      row.append(chip);
    }

    const drawer = el('div', 'ct-msg-drawer');
    const isOpen = expandedTurnIds.has(turn.id);
    drawer.hidden = !isOpen;

    const drawerHead = el('div', 'ct-msg-drawer-head');
    drawerHead.append(el('span', '', '随本条消息发给贾维斯的上下文'), el('span', '', `共 ${snapshots.length} 段`));
    const drawerList = el('div', 'ct-msg-drawer-list');
    for (const snap of snapshots) {
      const color = safeColor(snap.color);
      const item = el('div', 'ct-msg-drawer-item');
      item.dataset.ctColor = color;
      const title = el('div', 'ct-msg-drawer-title');
      title.append(el('span', 'ct-dot'), el('span', '', snap.name), el('span', 'ct-msg-drawer-cat', snap.categoryName || ''));
      item.append(title, el('p', '', snap.contextText || ''));
      drawerList.append(item);
    }
    drawer.append(drawerHead, drawerList);

    const toggle = el('button', 'ct-msg-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(isOpen));
    toggle.append(el('span', '', `附带 ${snapshots.length} 段上下文`), iconChevron());
    toggle.addEventListener('click', () => {
      const next = !expandedTurnIds.has(turn.id);
      if (next) expandedTurnIds.add(turn.id); else expandedTurnIds.delete(turn.id);
      drawer.hidden = !next;
      toggle.setAttribute('aria-expanded', String(next));
    });

    row.append(toggle);
    const bubble = bodyEl.querySelector('.bubble');
    if (bubble) {
      bodyEl.insertBefore(row, bubble);
      bodyEl.insertBefore(drawer, bubble);
    } else {
      bodyEl.prepend(row, drawer);
    }
  }

  async function refresh({ force = false } = {}) {
    if (force && loadPending) {
      try { await loadPending; } catch { /* Start a clean reload after the older request finishes. */ }
    }
    if (loadPending) return loadPending;
    const promise = (async () => {
      try {
        const next = await jarvis.api('/api/context-tags');
        if (typeof document === 'undefined' || !document.defaultView || !composer?.isConnected) {
          return { ok: false, error: '' };
        }
        if (next && Number.isSafeInteger(next.revision) && Array.isArray(next.categories) && Array.isArray(next.tags)) {
          catalog = next;
          catalogLoaded = true;
          loadError = '';
          const beforeLen = selectedIds.length;
          selectedIds = selectedIds.filter(isValidSelectedId);
          if (!selectedIds.length) previewOpen = false;
          if (selectedIds.length !== beforeLen) notifyChange();
          render();
          if (modalState && !modalState.saving && !modalState.reloading && !modalRoot.contains(document.activeElement)) {
            renderModal();
          }
          return { ok: true };
        }
        loadError = '标签数据有误，请重新加载';
        render();
        return { ok: false, error: loadError };
      } catch (error) {
        if (typeof document === 'undefined' || !document.defaultView || !composer?.isConnected) {
          return { ok: false, error: '' };
        }
        loadError = error.message || '读取上下文标签失败';
        render();
        return { ok: false, error: loadError };
      } finally {
        if (loadPending === promise) loadPending = null;
      }
    })();
    loadPending = promise;
    return promise;
  }

  document.addEventListener('jarvis:instance-updated', () => { refresh(); });
  document.addEventListener('jarvis:matters-updated', () => {
    const pm = window.jarvisProjectsMatters;
    if (!pm) return;
    if (activeProjectMeta) {
      const liveProj = pm.getProject?.(activeProjectMeta.id);
      activeProjectMeta = liveProj ? { ...liveProj } : null;
    }
    if (activeMatterMeta) {
      const liveMatter = pm.getMatter?.(activeMatterMeta.id);
      if (liveMatter) {
        const projName = liveMatter.projectId ? pm.getProject?.(liveMatter.projectId)?.name || '' : '';
        activeMatterMeta = { ...liveMatter, projectName: projName };
      } else {
        activeMatterMeta = null;
      }
    }
    const before = JSON.stringify(selectedIds);
    selectedIds = selectedIds.filter(isValidSelectedId);
    if (!selectedIds.length) previewOpen = false;
    if (JSON.stringify(selectedIds) !== before) notifyChange();
    render();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (tagsOpen || libraryOpen)) refresh();
  });

  function snapshotForIds(ids) {
    return (Array.isArray(ids) ? ids : []).map(tagById).filter(Boolean).map(tag => {
      const cat = categoryById(tag.categoryId);
      const kind = ['org', 'project', 'matter'].includes(tag.kind) ? tag.kind : 'custom';
      return {
        id: tag.id,
        name: tag.name,
        categoryId: tag.categoryId,
        categoryName: cat.name,
        color: safeColor(cat.color),
        kind,
        ...(tag.orgId ? { orgId: tag.orgId } : {}),
        ...(tag.projectId ? { projectId: tag.projectId } : {}),
        ...(tag.matterId ? { matterId: tag.matterId } : {}),
        ...(tag.phase ? { phase: tag.phase } : {}),
        contextText: tag.contextText,
      };
    });
  }

  function applyProjectAutoTags(project) {
    const autoSet = new Set(autoProjectIds);
    selectedIds = selectedIds.filter(id => !autoSet.has(id));
    autoProjectIds = [];
    activeProjectMeta = project && project.id ? { ...project } : null;
    if (activeProjectMeta) {
      const candidates = [`proj:${activeProjectMeta.id}`];
      if (activeProjectMeta.defaultOrgId && catalog.tags.some(t => t.id === `org:${activeProjectMeta.defaultOrgId}`)) {
        candidates.push(`org:${activeProjectMeta.defaultOrgId}`);
      }
      for (const tid of activeProjectMeta.defaultTagIds || []) {
        if (catalog.tags.some(t => t.id === tid)) candidates.push(tid);
      }
      const limit = catalog.limits?.maxAttachedPerTurn || 10;
      for (const id of candidates) {
        if (!selectedIds.includes(id) && selectedIds.length < limit) {
          selectedIds.push(id);
          autoProjectIds.push(id);
        }
      }
    }
  }

  jarvis.contextTags = {
    getSelectedIds: () => selectedIds.slice(),
    getSelectedSnapshot: () => snapshotForIds(selectedIds),
    resolveSnapshotForIds: snapshotForIds,
    setProjectContext: project => {
      applyProjectAutoTags(project);
      notifyChange();
      render();
    },
    setMatterContext: (matter, project) => {
      selectedIds = selectedIds.filter(id => !id.startsWith('matter:'));
      if (matter && matter.id) {
        const resolvedProj = project || (matter.projectId ? window.jarvisProjectsMatters?.getProject?.(matter.projectId) : null);
        if (resolvedProj && activeProjectMeta?.id !== resolvedProj.id) {
          applyProjectAutoTags(resolvedProj);
        } else if (!resolvedProj && activeProjectMeta) {
          applyProjectAutoTags(null);
        }
        const projName = resolvedProj?.name || '';
        activeMatterMeta = { ...matter, projectName: projName };
        const matterTagId = `matter:${matter.id}`;
        const limit = catalog.limits?.maxAttachedPerTurn || 10;
        if (selectedIds.length >= limit) {
          const dropIdx = selectedIds.findIndex(id => autoProjectIds.includes(id));
          if (dropIdx >= 0) selectedIds.splice(dropIdx, 1);
          else selectedIds.pop();
        }
        selectedIds.unshift(matterTagId);
      } else {
        activeMatterMeta = null;
      }
      notifyChange();
      render();
    },
    setBatchMatterContext: (matters, project) => {
      selectedIds = selectedIds.filter(id => !id.startsWith('matter:'));
      const list = Array.isArray(matters) ? matters.filter(m => m && m.id) : [];
      if (!list.length) {
        activeMatterMeta = null;
        notifyChange();
        render();
        return;
      }
      const targetProj = project || (list[0].projectId ? window.jarvisProjectsMatters?.getProject?.(list[0].projectId) : null);
      applyProjectAutoTags(targetProj);
      activeMatterMeta = list.length === 1 ? { ...list[0], projectName: targetProj?.name || '' } : null;
      const limit = catalog.limits?.maxAttachedPerTurn || 10;
      const toInsert = [];
      for (const m of list) {
        const id = `matter:${m.id}`;
        if (!toInsert.includes(id) && (selectedIds.length + toInsert.length < limit)) {
          toInsert.push(id);
        }
      }
      selectedIds = [...toInsert, ...selectedIds].slice(0, limit);
      notifyChange();
      render();
    },
    clearMatterContext: () => {
      const before = selectedIds.length;
      selectedIds = selectedIds.filter(id => !id.startsWith('matter:'));
      activeMatterMeta = null;
      if (selectedIds.length !== before) notifyChange();
      render();
    },
    consumeAfterSubmit: () => {
      const hadMatter = Boolean(activeMatterMeta) || selectedIds.some(id => id.startsWith('matter:'));
      if (!selectedIds.length && !hadMatter) return;
      if (keepTagsAfterSend) {
        selectedIds = selectedIds.filter(id => !id.startsWith('matter:'));
      } else if (activeProjectMeta) {
        const autoSet = new Set(autoProjectIds);
        selectedIds = selectedIds.filter(id => autoSet.has(id));
      } else {
        selectedIds = [];
      }
      activeMatterMeta = null;
      previewOpen = false;
      notifyChange();
      render();
    },
    restoreSelection: ids => {
      if (!Array.isArray(ids) || !ids.length) return;
      selectedIds = ids.filter(isValidSelectedId);
      const pm = window.jarvisProjectsMatters;
      const restoredProjId = selectedIds.find(id => id.startsWith('proj:'))?.slice(5) || null;
      const restoredMatterId = selectedIds.find(id => id.startsWith('matter:'))?.slice(7) || null;
      activeProjectMeta = restoredProjId
        ? (pm?.getProject?.(restoredProjId) ? { ...pm.getProject(restoredProjId) } : (activeProjectMeta?.id === restoredProjId ? activeProjectMeta : null))
        : null;
      if (restoredMatterId) {
        const m = pm?.getMatter?.(restoredMatterId);
        if (m) {
          const pn = m.projectId ? pm?.getProject?.(m.projectId)?.name || '' : '';
          activeMatterMeta = { ...m, projectName: pn };
        } else if (activeMatterMeta?.id !== restoredMatterId) {
          activeMatterMeta = null;
        }
      } else {
        activeMatterMeta = null;
      }
      if (selectedIds.length && !tagsOpen && !libraryOpen) togglePulse = true;
      notifyChange();
      render();
    },
    clearSelection: () => {
      if (!selectedIds.length && !activeProjectMeta && !activeMatterMeta) return;
      selectedIds = [];
      activeProjectMeta = null;
      activeMatterMeta = null;
      autoProjectIds = [];
      previewOpen = false;
      notifyChange();
      render();
    },
    onChange: listener => {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    renderMessageTags,
    refresh,
  };

  render();
  refresh();
})();
