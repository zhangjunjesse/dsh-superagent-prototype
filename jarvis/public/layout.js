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
    title.textContent = '项目与事项';
    const closeBtn = document.createElement('button');
    closeBtn.id = 'context-close';
    closeBtn.className = 'icon-button';
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', '收起项目与事项');
    closeBtn.addEventListener('click', () => setOverview(false));
    head.append(title, closeBtn);
    sidebar.append(head);
    sidebar.setAttribute('aria-labelledby', title.id);
  }

  function setOverview(open, moveFocus = true) {
    if (!sidebar || !page || !toggle) return;
    sidebar.hidden = !open;
    page.classList.toggle('overview-open', open);
    if (!open) page.classList.remove('overview-expanded');
    toggle.setAttribute('aria-expanded', String(open));
    if (moveFocus) {
      const target = open ? (byId('context-close') || sidebar) : toggle;
      target?.focus?.({ preventScroll: true });
    }
    document.dispatchEvent(new CustomEvent('jarvis:sidebar-toggled', { detail: { open: Boolean(open) } }));
  }

  toggle?.addEventListener('click', () => setOverview(sidebar.hidden));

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
    window.jarvisProjectsMatters?.closeSheet?.();
    if (sidebar && !sidebar.hidden) setOverview(false, false);
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (window.projectHubUI?.isActive?.() || document.querySelector('#context-tags-modal:not([hidden]), dialog[open]')) return;
    if (menu?.open) {
      event.preventDefault();
      menu.open = false;
      const target = window.jarvisProjectsMatters?.isSheetOpen?.() ? byId('pm-sheet-back-btn') : menu.querySelector('summary');
      target?.focus({ preventScroll: true });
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

  window.jarvisLayout = Object.freeze({
    setOverview,
    isOpen: () => Boolean(sidebar && !sidebar.hidden),
  });
})();
