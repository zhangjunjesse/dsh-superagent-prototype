(() => {
  const byId = id => document.getElementById(id);
  const sidebar = byId('context-sidebar');
  const page = byId('conversation-page');
  const toggle = byId('context-toggle');

  // Lightweight placeholder heading for isolated harnesses that load layout.js without projects-matters.js.
  if (sidebar && !sidebar.firstChild) {
    const head = document.createElement('div');
    head.className = 'side-heading';
    const title = document.createElement('h2');
    title.id = 'business-title';
    title.textContent = '跟进与事项';
    const closeBtn = document.createElement('button');
    closeBtn.id = 'context-close';
    closeBtn.className = 'icon-button';
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', '收起右侧跟进栏');
    closeBtn.addEventListener('click', () => setOverview(false));
    head.append(title, closeBtn);
    sidebar.append(head);
    sidebar.setAttribute('aria-labelledby', title.id);
  }

  let userCollapsed = false;

  function syncToggleVisual(open) {
    if (!toggle) return;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = open ? '收起右侧跟进栏' : '展开右侧跟进栏';
    const label = byId('context-toggle-label');
    if (label) label.textContent = open ? '收起' : '展开';
    const chevron = byId('context-toggle-chevron');
    if (chevron) chevron.setAttribute('points', open ? '9 9 12 12 9 15' : '12 9 9 12 12 15');
  }

  function setOverview(open, moveFocus = true, { fromUser = true } = {}) {
    if (!sidebar || !page || !toggle) return;
    if (fromUser) userCollapsed = !open;
    sidebar.hidden = !open;
    page.classList.toggle('overview-open', open);
    if (!open) page.classList.remove('overview-expanded');
    syncToggleVisual(open);
    if (moveFocus) {
      const target = open ? (byId('context-close') || sidebar) : toggle;
      target?.focus?.({ preventScroll: true });
    }
    document.dispatchEvent(new CustomEvent('jarvis:sidebar-toggled', { detail: { open: Boolean(open) } }));
  }

  toggle?.addEventListener('click', () => setOverview(sidebar.hidden, true, { fromUser: true }));

  // Default open on every load/refresh on desktop viewports above the overlay breakpoint (960px).
  const isDesktopViewport = () => typeof window.innerWidth !== 'number' || window.innerWidth > 960;
  setOverview(isDesktopViewport(), false, { fromUser: false });

  const narrowMedia = window.matchMedia?.('(max-width: 960px)');
  const onViewportChange = event => {
    const isWorkspace = !location.hash || location.hash === '#';
    if (!isWorkspace || page?.hidden) return;
    if (event.matches) {
      if (sidebar && !sidebar.hidden) setOverview(false, false, { fromUser: false });
    } else if (!userCollapsed && sidebar?.hidden) {
      setOverview(true, false, { fromUser: false });
    }
  };
  narrowMedia?.addEventListener?.('change', onViewportChange);

  const menu = byId('conversation-menu');
  if (menu) {
    document.addEventListener('click', event => {
      if (!menu.contains(event.target)) menu.open = false;
    });
  }
  byId('reset')?.addEventListener('click', () => {
    if (menu) menu.open = false;
  });

  window.addEventListener('hashchange', () => {
    if (menu) menu.open = false;
    const isWorkspace = !location.hash || location.hash === '#';
    if (!isWorkspace) window.jarvisProjectsMatters?.closeSheet?.();
    if (isWorkspace) {
      if (!userCollapsed && isDesktopViewport() && sidebar?.hidden) setOverview(true, false, { fromUser: false });
    } else if (sidebar && !sidebar.hidden) {
      setOverview(false, false, { fromUser: false });
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (document.querySelector('dialog[open]')) return;
    if (menu?.open) {
      event.preventDefault();
      event.stopImmediatePropagation();
      menu.open = false;
      const target = (!page?.hidden && window.jarvisProjectsMatters?.isSheetOpen?.())
        ? byId('pm-sheet-back-btn')
        : menu.querySelector('summary');
      target?.focus({ preventScroll: true });
      return;
    }
    if (page?.hidden || window.projectHubUI?.isActive?.() ||
        document.querySelector('#context-tags-modal:not([hidden]), #context-tags-library:not([hidden]), #context-tags-preview:not([hidden]), #context-tags-dock:not([hidden])')) {
      return;
    }
    if (window.jarvisProjectsMatters?.isSheetOpen?.()) {
      event.preventDefault();
      window.jarvisProjectsMatters.closeSheet();
      return;
    }
    if (sidebar && !sidebar.hidden) {
      event.preventDefault();
      setOverview(false);
    }
  });

  // Only one alert takes space above the conversation. Keep the selected
  // item and keyboard focus when the same list arrives again.
  let attentionKey = null;
  function renderMatterAttentionBar(items) {
    const thread = byId('thread');
    if (!thread) return;
    let bar = byId('matter-attention-bar');
    if (!items.length) {
      bar?.remove();
      attentionKey = null;
      return;
    }
    if (!bar) {
      bar = document.createElement('section');
      bar.className = 'chat-confirm';
      bar.id = 'matter-attention-bar';
      bar.setAttribute('aria-label', '需要你处理的事项');
      thread.before(bar);
    }
    const index = Math.max(0, items.findIndex(item => item.key === attentionKey));
    const current = items[index];
    attentionKey = current.key;
    const focusKey = bar.contains(document.activeElement) && document.activeElement.dataset.alertAction;
    const summary = document.createElement('span');
    summary.setAttribute('role', 'status');
    summary.textContent = current.message;
    bar.replaceChildren(summary);
    function addButton(label, onClick, disabled = false) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'action secondary';
      button.dataset.alertAction = label;
      button.textContent = label;
      button.disabled = disabled;
      button.addEventListener('click', onClick);
      bar.append(button);
    }
    for (const action of current.actions) addButton(action.label, action.run, action.disabled);
    if (items.length > 1) {
      addButton('下一项', () => {
        attentionKey = items[(index + 1) % items.length].key;
        renderMatterAttentionBar(items);
      });
      bar.lastChild.textContent += ` ${index + 1}/${items.length}`;
    }
    if (focusKey) [...bar.children].find(node => node.dataset.alertAction === focusKey)?.focus({ preventScroll: true });
  }

  window.jarvisLayout = Object.freeze({
    renderMatterAttentionBar,
    setOverview,
    isOpen: () => Boolean(sidebar && !sidebar.hidden),
  });
})();
