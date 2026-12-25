/* Read-only operational evidence shares the persistent Jarvis document and authenticated API. */
(() => {
  'use strict';
  const page = document.getElementById('operation-logs-page');
  if (!page) return;
  const byId = id => page.querySelector('#' + id);
  const client = () => window.jarvis || (typeof jarvis === 'undefined' ? null : jarvis);
  const frame = window.frameElement;
  const roles = new Map([['jarvis', '贾维斯'], ['router', '任务分派'], ['worker', '执行助手'], ['gateway', '任务转发'], ['runtime', '运行服务'], ['system', '系统']]);
  const levels = new Map([['info', '信息'], ['warn', '警告'], ['error', '错误'], ['debug', '调试']]);
  const sourceLabels = { ready: '已接入', partial: '部分记录', unavailable: '暂不可用' };
  const filters = { organization: '', role: '', level: '', q: '', trace: '', mode: 'key' };
  let ready = false, supported = false, active = false, automatic = true, timer, searchTimer;
  let items = [], nextCursor = null, total = 0, rawTotal = 0, foldedCount = 0;
  let supportsModes = false, traces = [], pipeline = [];
  let traceFilterTab = 'all', sidebarCollapsed = false;
  let loaded = false, historyLoaded = false, loading = false, listError = '';
  let listRequest = 0, selectedId = null, selectedDetail = null, selectedPairedCall = null, detailRequest = 0, detailLoading = false, detailError = '';
  let renderedList = '', renderedCoverage = '', renderedTraces = '', renderedPipeline = '';
  let linkedTrace = '';
  const visible = () => active && !page.hidden && !frame?.hidden && document.visibilityState !== 'hidden';
  const node = (tag, className, value) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined) element.textContent = String(value ?? '');
    return element;
  };
  const dateText = value => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value || '时间未提供') : date.toLocaleString('zh-CN', { hour12: false });
  };
  const shortClock = value => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value || '');
    const now = new Date();
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    return sameDay ? `${hh}:${mm}:${ss}` : `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
  };
  const durationLabel = ms => {
    if (!Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
  };
  const deliveryResult = 'core/outbox/snapshot';
  const snapshotTitles = new Map([
    ['core/trigger/snapshot', '已收到新请求'], ['core/disposition/snapshot', '请求去向'],
    ['core/ticket/snapshot', '任务'], ['core/decision/snapshot', '任务分派'], ['core/effect/snapshot', '待执行操作'],
    ['instance/process-delegation/in/snapshot', '已收到上级安排'], ['instance/process-delegation/out/snapshot', '安排下级处理'],
    ['instance/process-delegation/route/snapshot', '任务分派'], ['instance/process-delegation/help/snapshot', '部门求助'],
    ['instance/process-runtime/material-pull/snapshot', '领取资料'], ['instance/process-runtime/turn/snapshot', '用户消息'],
    ['instance/process-runtime/request/snapshot', '执行请求'], ['instance/request/snapshot', '会话请求'],
    ['gateway/command/snapshot', '任务安排'], ['gateway/deliveries/snapshot', '通知发送情况'],
    ['gateway/work_links/snapshot', '任务关联'], ['gateway/events/snapshot', '后台反馈'],
    ['jarvis/session-switch/snapshot', '会话切换'], ['instance/native-delivery/snapshot', '运行记录'],
  ]);
  function isSnapshot(record) {
    // Older lists encode the kind in the last segment of the event code.
    const kind = record.kind ?? record.detail?.provenance ?? String(record.event).split(/[./]/).at(-1);
    return kind === 'snapshot';
  }
  const historyLabel = item => isSnapshot(item) ? '当时状态' : item.historical ? '历史记录' : '';
  function displayTitle(record, title = record?.title, summary = record?.summary) {
    if (filters.mode === 'all' || !record || !isSnapshot(record)) return title;
    const { event } = record;
    // Feedback can carry a user-supplied title even on a snapshot.
    if (event === 'gateway/events/snapshot' && title !== '后台反馈状态快照') return title;
    if (event === deliveryResult) {
      if (summary === 'failed') return '结果发送失败';
      if (summary === 'pending' || summary === 'queued') return '结果等待发送';
      return summary === 'sent' ? '结果已发送' : '结果发送情况';
    }
    return snapshotTitles.get(event) ?? title;
  }
  const internalLabels = new Map([
    ['trigger', '触发执行'], ['disposition', '处理方式'],
    ['pending', '等待处理'], ['queued', '已排队'], ['running', '正在处理'], ['waiting', '等待中'],
    ['completed', '已完成'], ['failed', '处理失败'], ['stopped', '已停止'], ['recorded', '已记录'],
    ['decision', '分派决定'], ['outbox', '发送结果'], ['ticket', '任务'], ['effect', '待执行操作'],
    ['process-delegation/in', '已收到上级安排'], ['process-delegation/out', '安排下级处理'],
  ]);
  function internalText(value, event) {
    if (filters.mode === 'all') return value;
    if (event === deliveryResult && value === 'sent') return '已发送给上级';
    return internalLabels.get(value) ?? value;
  }
  function displaySummary(item) {
    if (!item) return '';
    return isSnapshot(item) ? internalText(item.summary, item.event) : item.summary;
  }
  const matterLabel = trace => trace.matter ? '事项 · ' + trace.matter.title : '暂无关联事项';
  const workState = trace => [trace.statusLabel, trace.endedAt && shortClock(trace.endedAt)].filter(Boolean).join(' · ');
  const workLinks = trace => [
    ...(trace.predecessorWorkRef ? [['前序工单', trace.predecessorWorkRef]] : []),
    ...(trace.successorWorkRefs || []).map(ref => ['续办工单', ref]),
  ];
  const context = node('div', 'logs-trace-context');
  byId('logs-list-heading-title')?.parentElement?.after(context);
  let lastContext;
  function renderTraceContext(trace) {
    const signature = trace && JSON.stringify([trace.traceId, trace.matter, workState(trace), workLinks(trace)]);
    context.hidden = !trace;
    if (lastContext === signature) return;
    lastContext = signature;
    context.replaceChildren();
    if (!trace) return;
    context.append(node('span', 'logs-work-state ' + trace.status, workState(trace)));
    const matter = node('span', '', matterLabel(trace));
    if (trace.matter?.id) matter.title = trace.matter.id;
    context.append(matter);
    for (const [label, ref] of workLinks(trace)) {
      const button = node('button', 'logs-trace-link', label + ' · ' + ref);
      button.type = 'button';
      button.addEventListener('click', () => {
        if (selectedId !== null) closeDetailDrawer();
        traceFilterTab = 'all';
        showTrace(trace.traceId.slice(0, trace.traceId.lastIndexOf(':') + 1) + ref);
      });
      context.append(button);
    }
  }

  function computeVisibleItems() {
    if (!supportsModes || filters.mode !== 'key' || filters.q) return items;
    const pairedIds = new Set(items.filter(item => item.event === 'tool/result' && item.pairedCall?.id).map(item => item.pairedCall.id));
    if (!pairedIds.size) return items;
    return items.filter(item => !(item.event === 'tool/call' && pairedIds.has(item.id)));
  }

  function options(select, entries, emptyLabel) {
    const selected = select.value;
    const choices = [['', emptyLabel], ...entries];
    if (selected && !choices.some(([id]) => id === selected)) choices.push([selected, selected]);
    if (JSON.stringify([...select.options].map(option => [option.value, option.textContent])) === JSON.stringify(choices)) return;
    select.replaceChildren(...choices.map(([id, name]) => new Option(name, id)));
    select.value = selected;
  }
  options(byId('logs-role'), roles, '全部角色');
  options(byId('logs-level'), levels, '全部级别');

  function schedule() {
    clearTimeout(timer);
    if (ready && supported && visible() && automatic && !historyLoaded && !loading) {
      timer = setTimeout(() => loadList(), 5000);
    }
  }
  function setSelectValue(id, value) {
    const select = byId(id);
    if (!select) return;
    if (value && ![...select.options].some(option => option.value === value)) select.append(new Option(value, value));
    select.value = value;
  }
  function syncQuickChips() {
    const container = byId('logs-quick-filters');
    if (container) {
      const activeAny = Boolean(filters.q || filters.organization || filters.role || filters.level || filters.trace);
      for (const chip of container.querySelectorAll('[data-quick-filter]')) {
        const spec = chip.dataset.quickFilter;
        let pressed = false;
        if (spec === 'all') pressed = !activeAny;
        else if (spec.startsWith('level:')) pressed = filters.level === spec.slice(6);
        else if (spec.startsWith('role:')) pressed = filters.role === spec.slice(5);
        chip.setAttribute('aria-pressed', String(pressed));
      }
      const reset = byId('logs-reset-filters');
      if (reset) reset.hidden = !activeAny;
    }
    const modeSwitch = byId('logs-mode-switch');
    if (modeSwitch) {
      modeSwitch.hidden = !supportsModes;
      for (const btn of modeSwitch.querySelectorAll('[data-log-mode]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.logMode === filters.mode));
      }
    }
  }
  function clearAllFilters() {
    clearTimeout(searchTimer);
    if (routeTrace(location.hash)) history.replaceState(null, '', '#logs');
    linkedTrace = '';
    filters.trace = '';
    byId('logs-query').value = '';
    for (const id of ['logs-organization-filter', 'logs-role', 'logs-level']) setSelectValue(id, '');
    applyFilters();
  }
  function renderControls() {
    const visibleCount = computeVisibleItems().length;
    byId('logs-count').textContent = !supported && ready ? '运行日志不可用' : loading && !loaded ? '正在读取运行日志…' : loaded ? `匹配 ${total} 条 · 已显示 ${visibleCount} 条` : '准备读取运行日志';
    syncQuickChips();
    byId('logs-refresh').disabled = !supported || loading;
    byId('logs-refresh').textContent = historyLoaded ? '返回最新' : '刷新';
    byId('logs-toggle-refresh').disabled = !supported;
    byId('logs-toggle-refresh').textContent = automatic ? '暂停更新' : '恢复更新';
    byId('logs-toggle-refresh').setAttribute('aria-pressed', String(automatic));
    byId('logs-refresh-status').textContent = !supported ? '' : historyLoaded ? '正在查看历史' : automatic ? '自动刷新中' : '已暂停更新';
    byId('logs-more').hidden = !supported || !loaded || nextCursor === null;
    byId('logs-more').disabled = loading;
    byId('logs-more').textContent = loading ? '正在加载…' : '加载更多';
    byId('logs-list').setAttribute('aria-busy', String(loading));
    byId('logs-error').hidden = !listError;
    byId('logs-error-message').textContent = listError;
    byId('logs-retry').hidden = !supported;
    byId('logs-trace-filter').hidden = !filters.trace;
    byId('logs-trace-label').textContent = filters.trace ? `流程：${filters.trace}` : '';

    const hasTracePanel = supported && supportsModes && Array.isArray(traces);
    const traceSidebar = byId('logs-trace-sidebar');
    if (traceSidebar) {
      traceSidebar.hidden = !hasTracePanel;
      traceSidebar.classList.toggle('is-collapsed', sidebarCollapsed);
    }
    const toggleSidebarBtn = byId('logs-toggle-sidebar');
    if (toggleSidebarBtn) {
      toggleSidebarBtn.hidden = !hasTracePanel;
      toggleSidebarBtn.setAttribute('aria-expanded', String(!sidebarCollapsed));
    }

    const noiseFold = byId('logs-noise-fold');
    if (noiseFold) {
      const showFold = Boolean(supported && supportsModes && loaded && !loading && !listError && foldedCount > 0 && filters.mode !== 'all');
      noiseFold.hidden = !showFold;
      if (showFold) {
        byId('logs-noise-fold-text').textContent = filters.mode === 'key'
          ? `已隐藏 ${foldedCount} 条系统内部过程记录`
          : `只显示部门交接与结果，已隐藏 ${foldedCount} 条过程记录`;
      }
    }

    const headingTitle = byId('logs-list-heading-title');
    const headingSub = byId('logs-list-heading-sub');
    if (headingTitle && headingSub) {
      const activeTrace = traces.find(t => t.traceId === filters.trace);
      renderTraceContext(activeTrace);
      headingTitle.textContent = activeTrace ? (activeTrace.title ? `${activeTrace.title} (${activeTrace.workRef})` : activeTrace.workRef) : (filters.trace || '最新记录');
      const modeNames = { key: visibleCount < items.length ? '关键步骤 · 已合并同类工具记录' : '关键步骤', milestones: '部门交接与结果', all: '全部明细' };
      headingSub.textContent = supportsModes ? (modeNames[filters.mode] || '按时间顺序') : '按时间顺序';
    }

    byId('logs-empty').hidden = !supported || !loaded || loading || !!listError || items.length > 0;
    byId('logs-empty').textContent = Object.entries(filters).some(([k, v]) => k !== 'mode' && Boolean(v)) ? '没有符合筛选条件的记录。' : '当前还没有运行记录。';
  }
  function renderTraces() {
    const sidebar = byId('logs-trace-sidebar'), list = byId('logs-trace-list');
    if (!sidebar || !list) return;
    if (!supportsModes || !Array.isArray(traces)) {
      renderedTraces = '';
      list.replaceChildren();
      return;
    }
    for (const tab of page.querySelectorAll('[data-trace-tab]')) {
      tab.setAttribute('aria-pressed', String(tab.dataset.traceTab === traceFilterTab));
    }
    const matching = traces.filter(t => {
      if (traceFilterTab === 'running') return t.status === 'running';
      if (traceFilterTab === 'error') return t.status === 'error' || t.errorCount > 0;
      return true;
    });
    byId('logs-trace-total').textContent = `${matching.length} 条`;
    // Trace summaries omit event codes. Only interpret headings backed by the same archived event.
    const latestTitles = new Map(matching.map(trace => {
      const row = items.find(item => item.id === trace.latestId && item.title === trace.latestTitle);
      return [trace, displayTitle(row, trace.latestTitle, trace.latestSummary)];
    }));
    const surface = JSON.stringify([filters.trace, traceFilterTab, matching.map(t => [t.traceId, t.title, t.matter,
      t.status, workState(t), workLinks(t), t.rawCount, t.keyCount, t.errorCount, t.latestAt, t.latestOrgName, latestTitles.get(t)])]);
    if (surface === renderedTraces) return;
    renderedTraces = surface;

    const nodes = [];
    const allCard = node('button', 'logs-trace-card');
    allCard.type = 'button';
    allCard.dataset.pickTrace = '';
    if (!filters.trace) allCard.setAttribute('aria-current', 'true');
    const allTop = node('div', 'logs-tc-top');
    allTop.append(node('span', 'logs-tc-dot'), node('span', 'logs-tc-title', '全部动态'));
    allCard.append(allTop, node('div', 'logs-tc-sub', '包含所有部门和系统记录'));
    nodes.push(allCard, node('div', 'logs-ts-sep'));

    for (const tr of matching) {
      const btn = node('button', 'logs-trace-card');
      btn.type = 'button';
      btn.dataset.pickTrace = tr.traceId;
      if (tr.traceId === filters.trace) btn.setAttribute('aria-current', 'true');
      const top = node('div', 'logs-tc-top');
      const clock = node('span', 'logs-tc-time', shortClock(tr.latestAt));
      clock.title = '最近日志 · ' + dateText(tr.latestAt);
      const title = node('span', 'logs-tc-title', tr.title || tr.workRef);
      title.title = title.textContent;
      top.append(node('span', `logs-tc-dot ${tr.status || 'done'}`), title, clock);
      const meta = node('div', 'logs-tc-meta');
      meta.append(node('span', 'logs-tc-ref', tr.workRef));
      if (Number.isSafeInteger(tr.keyCount) && Number.isSafeInteger(tr.rawCount)) {
        meta.append(node('span', '', `${tr.keyCount} 条关键（共 ${tr.rawCount} 条）`));
      }
      if (tr.errorCount > 0) meta.append(node('span', 'logs-tc-err', `${tr.errorCount} 报错`));
      const subText = [tr.latestOrgName, latestTitles.get(tr)].filter(Boolean).join(' · ') || `${tr.orgCount || 1} 个部门参与`;
      const matter = node('div', 'logs-tc-sub', matterLabel(tr));
      matter.title = [tr.matter?.title, tr.matter?.id].filter(Boolean).join(' · ');
      btn.append(top, meta);
      if (tr.statusLabel) btn.append(node('div', 'logs-work-state ' + tr.status, workState(tr)));
      btn.append(matter);
      for (const [label, ref] of workLinks(tr)) btn.append(node('div', 'logs-tc-sub', label + ' · ' + ref));
      const sub = node('div', 'logs-tc-sub', subText);
      sub.title = subText;
      btn.append(sub);
      nodes.push(btn);
    }
    list.replaceChildren(...nodes);
  }
  function renderHandoffRail() {
    const rail = byId('logs-handoff-rail');
    if (!rail) return;
    const active = supportsModes && Boolean(filters.trace) && Array.isArray(pipeline) && pipeline.length > 0;
    rail.hidden = !active;
    if (!active) {
      renderedPipeline = '';
      rail.replaceChildren();
      return;
    }
    const lastTitles = pipeline.map(step => {
      const row = items.find(item => item.traceId === filters.trace && item.organizationId === step.id && item.title === step.lastTitle);
      return displayTitle(row, step.lastTitle, null);
    });
    const surface = JSON.stringify([filters.trace, filters.organization, pipeline, lastTitles]);
    if (surface === renderedPipeline) return;
    renderedPipeline = surface;

    const children = [node('span', 'logs-rail-label', '部门流转')];
    const allPill = node('button', 'logs-dept-pill');
    allPill.type = 'button';
    allPill.dataset.pipelineOrg = '';
    allPill.setAttribute('aria-pressed', String(!filters.organization));
    allPill.append(node('span', '', '全部部门'), node('span', 'logs-dp-sub', `${pipeline.length} 个环节`));
    children.push(allPill);

    const icons = { done: '✓', running: '●', waiting: '◷', error: '✕', historical: '○' };
    pipeline.forEach((step, index) => {
      children.push(node('span', 'logs-rail-arrow', '→'));
      const pill = node('button', 'logs-dept-pill');
      pill.type = 'button';
      pill.dataset.pipelineOrg = step.id;
      pill.setAttribute('aria-pressed', String(filters.organization === step.id));
      const state = step.historical === true ? 'historical' : step.state;
      const label = step.statusLabel || (step.historical === true ? '已结束' : '');
      if (step.lastTitle) pill.title = [step.name, label, lastTitles[index]].filter(Boolean).join(' · ');
      pill.append(
        node('span', `logs-dp-icon ${state || ''}`, icons[state] || '○'),
        node('span', '', step.name),
        node('span', 'logs-dp-sub', `${step.keyCount || step.rawCount}`),
      );
      if (label) pill.append(node('span', '', label));
      if (step.errorCount > 0) pill.append(node('span', 'logs-dp-sub', `累计 ${step.errorCount} 条报错`));
      children.push(pill);
    });
    rail.replaceChildren(...children);
  }
  function renderList() {
    const visibleItems = computeVisibleItems();
    const surface = JSON.stringify([selectedId, supportsModes, filters.mode, Boolean(filters.q), visibleItems.map(item => [item.id, item.at, item.organizationName, item.organizationId, item.role, item.level, item.event, item.title, item.summary, item.commandPreview, item.pairedCall?.id, item.pairedCall?.preview, item.pairedCall?.durationMs, historyLabel(item)])]);
    if (surface === renderedList) { renderControls(); return; }
    renderedList = surface;
    const focusedId = document.activeElement?.closest('[data-log-id]')?.dataset.logId;
    const rows = visibleItems.map(item => {
      const row = node('li'), button = node('button', 'logs-event');
      button.type = 'button'; button.dataset.logId = item.id;
      if (item.pairedCall?.id) button.dataset.pairedCallId = item.pairedCall.id;
      button.dataset.level = item.level || 'info';
      if (item.id === selectedId) button.setAttribute('aria-current', 'true');
      const meta = node('span', 'logs-event-meta'), time = node('time', '', dateText(item.at));
      time.dateTime = item.at;
      meta.append(time, node('span', '', item.organizationName || item.organizationId || '系统'), node('span', '', roles.get(item.role) || item.role),
        node('span', 'logs-level' + (item.level === 'warn' ? ' logs-level-warn' : item.level === 'error' ? ' logs-level-error' : ''), levels.get(item.level) || item.level));
      if (item.pairedCall && durationLabel(item.pairedCall.durationMs)) {
        meta.append(node('span', 'logs-dur', durationLabel(item.pairedCall.durationMs)));
      }
      if (historyLabel(item)) meta.append(node('span', 'logs-history', historyLabel(item)));

      const mainLine = node('span', 'logs-event-main');
      const title = displayTitle(item);
      const paired = filters.mode !== 'all' && item.pairedCall;
      mainLine.append(node('strong', 'logs-event-title', paired?.toolName || title));
      const cmdPreview = item.pairedCall?.preview || item.commandPreview;
      if (cmdPreview && supportsModes) {
        mainLine.append(node('span', 'logs-event-cmd', cmdPreview));
      }
      const summary = displaySummary(item);
      const summaryText = paired && title ? [title, summary].filter(Boolean).join(' · ') : summary;
      button.append(meta, mainLine, node('span', 'logs-event-summary', summaryText));
      row.append(button); return row;
    });
    byId('logs-list').replaceChildren(...rows);
    if (focusedId) [...byId('logs-list').querySelectorAll('[data-log-id]')].find(button => button.dataset.logId === focusedId)?.focus({ preventScroll: true });
    renderControls();
  }
  function coverageNote(source) {
    if (source.id !== 'gateway' || typeof source.detail !== 'string') return source.detail;
    // A source can report multiple notes. Keep any additional diagnostics intact.
    return source.detail
      .replace(/读取已登记命令、[^、。；;]+、任务映射与通知批次/g, '可查看任务安排、接收情况、关联任务和通知批次')
      .replace(/这些记录有当前状态更新，不代表每次[^。；;]+尝试的历史/g, '这里只显示当前状态，可能缺少部分发送记录')
      .replace(/等待当前[^。；;：:]+数据库事务结束后再采集/g, '任务保存后会自动更新记录')
      .replace(/部分[^。；;：:]+记录读取失败(?=[：:])/g, '部分任务转发记录读取失败')
      .replace(/(^|[。；;])(\s*)[^。；;：:]+账本尚未连接/g, '$1$2尚未连接任务转发记录');
  }
  function renderCoverage(coverage) {
    const surface = JSON.stringify(coverage);
    if (surface === renderedCoverage) return;
    renderedCoverage = surface;
    byId('logs-coverage').hidden = !coverage;
    if (!coverage) return;
    const sources = Array.isArray(coverage.sources) ? coverage.sources : [];
    const incomplete = sources.filter(source => source.status !== 'ready').length;
    byId('logs-coverage-summary').textContent = `记录范围 · ${sources.length} 项来源${incomplete ? ` · ${incomplete} 项记录不完整` : ''}`;
    byId('logs-coverage-since').textContent = `记录开始时间：${dateText(coverage.since)}。每个流程只显示已保存的记录。`;
    byId('logs-coverage-sources').replaceChildren(...sources.map(source => {
      const row = node('li'); row.append(node('strong', '', source.id === 'gateway' ? roles.get('gateway') : source.label || source.id));
      const status = ['ready', 'partial', 'unavailable'].includes(source.status) ? source.status : 'partial';
      row.append(node('span', `source-status source-${status}`, sourceLabels[status]));
      if (source.detail) row.append(node('span', '', ` · ${coverageNote(source)}`));
      return row;
    }));
  }
  function pageData(value) {
    if (!value || !Array.isArray(value.items) || value.items.some(item => !item || !Number.isSafeInteger(item.id) || item.id < 1 || typeof item.title !== 'string') ||
      !(value.nextCursor === null || Number.isSafeInteger(value.nextCursor) && value.nextCursor > 0) || !Number.isSafeInteger(value.total) || value.total < 0) {
      throw new Error('日志数据格式无效，请重试。');
    }
    return value;
  }
  async function loadList({ older = false } = {}) {
    if (!ready || !supported || !visible() || older && (loading || nextCursor === null)) return;
    clearTimeout(timer);
    const request = ++listRequest, before = older ? nextCursor : null;
    loading = true; listError = ''; renderControls();
    const query = new URLSearchParams({ limit: '50' });
    if (before !== null) query.set('before', String(before));
    for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
    try {
      const value = pageData(await client().api('/api/logs?' + query));
      if (request !== listRequest || !visible()) return;
      items = [...new Map((older ? [...items, ...value.items] : value.items).map(item => [item.id, item])).values()];
      nextCursor = value.nextCursor; total = value.total;
      rawTotal = Number.isSafeInteger(value.rawTotal) ? value.rawTotal : total;
      foldedCount = Number.isSafeInteger(value.foldedCount) ? value.foldedCount : 0;
      supportsModes = Boolean(value.supportsModes);
      if (Array.isArray(value.traces)) traces = value.traces;
      pipeline = Array.isArray(value.pipeline) ? value.pipeline : [];
      loaded = true; historyLoaded = older;
      for (const item of value.items) {
        if (item.role && !roles.has(item.role)) roles.set(item.role, item.role);
        if (item.level && !levels.has(item.level)) levels.set(item.level, item.level);
      }
      options(byId('logs-role'), roles, '全部角色'); options(byId('logs-level'), levels, '全部级别');
      const organizations = new Map((Array.isArray(value.organizations) ? value.organizations : []).map(item => [item.id, item.name]));
      options(byId('logs-organization-filter'), organizations, '全部组织');
      renderCoverage(value.coverage); renderTraces(); renderHandoffRail(); renderList();
    } catch (error) {
      if (request !== listRequest || !visible()) return;
      listError = error.message || '暂时无法读取运行日志，请重试。';
    } finally {
      if (request === listRequest) { loading = false; renderControls(); schedule(); }
    }
  }
  const hasReadableValue = value => value !== undefined && value !== null && value !== '' && (typeof value !== 'object' || Object.keys(value).length > 0);
  const stateFields = new Map([['status', '状态'], ['state', '状态'], ['transport', '发送情况'], ['phase', '阶段'], ['summary', '摘要'], ['kind', '类型']]);
  function readableValue(value, depth = 0, snapshot = null) {
    if (value === null || typeof value !== 'object') return node('p', 'logs-record-text', value === null ? 'null' : snapshot ? internalText(value, snapshot.event) : value);
    if (depth >= 2) return node('pre', '', JSON.stringify(value, null, 2));
    if (Array.isArray(value)) {
      const list = node('ul', 'logs-readable-list');
      for (const item of value) { const row = node('li'); row.append(readableValue(item, depth + 1)); list.append(row); }
      return list;
    }
    const fields = node('dl', 'logs-readable-fields');
    for (const [key, item] of Object.entries(value)) {
      if (!hasReadableValue(item)) continue;
      const label = snapshot && filters.mode !== 'all' && stateFields.get(key);
      const content = node('dd');
      content.append(readableValue(item, depth + 1, label ? snapshot : null));
      fields.append(node('dt', '', label || key), content);
    }
    return fields;
  }
  function messageContent(content) {
    if (!Array.isArray(content)) return readableValue(content);
    const body = node('div', 'logs-readable-section');
    for (const block of content) {
      if (block?.type === 'text') body.append(node('p', '', block.text));
      else if (block?.type === 'reasoning') {
        const disclosure = node('details'); disclosure.append(node('summary', '', '思考过程'), node('p', '', block.text)); body.append(disclosure);
      } else body.append(readableValue(block));
    }
    return body;
  }
  function renderReadable() {
    const sections = [], detail = selectedDetail?.detail;
    const add = (title, value, format = readableValue) => {
      if (!hasReadableValue(value)) return;
      const section = node('section', 'logs-readable-section'); section.append(node('h3', '', title), format(value)); sections.push(section);
    };
    const callData = selectedPairedCall?.detail?.sessionEvent?.type === 'tool/call' ? selectedPairedCall.detail.sessionEvent.data : null;
    if (callData) {
      add('调用的工具', { 工具名称: callData.name, 调用标识: callData.callId });
      let callArgs = callData.arguments;
      try { callArgs = JSON.parse(callArgs); } catch { /* Preserve non-JSON arguments verbatim. */ }
      add('执行参数', callArgs);
    }
    if (detail?.omitted) {
      add('详情未完整保存', detail.reason);
      add('原始数据标识', { 字节数: detail.originalBytes, SHA256: detail.sha256 });
    } else if (detail?.sessionEvent) {
      const { type } = detail.sessionEvent, data = detail.sessionEvent.data ?? {};
      if (type === 'user/message') add('输入', data.content, messageContent);
      else if (type === 'assistant/message') { add('输出', data.message?.content, messageContent); add('用量', data.usage); }
      else if (type === 'tool/call') {
        add('工具', { 工具名称: data.name, 调用标识: data.callId });
        let args = data.arguments; try { args = JSON.parse(args); } catch { /* Preserve invalid or non-JSON arguments verbatim. */ }
        add('输入', args);
      } else if (type === 'tool/result') {
        add('工具', { 调用标识: data.message?.callId ?? data.message?.toolCallId, 结果: data.message?.isError ? '执行失败' : '已返回' });
        add('输出', data.message?.content, messageContent); add('错误', data.error); add('工具补充信息', data.meta);
      } else if (type === 'request/header') {
        add('模型', data.header?.config); add('可用工具', data.header?.tools); add('请求原因', data.reason);
      } else add('事件数据', data);
    } else if (detail?.record !== undefined && isSnapshot(selectedDetail)) add('状态详情', detail.record, value => readableValue(value, 0, selectedDetail));
    else if (detail?.record !== undefined) add('运行记录', detail.record);
    else add('事件数据', detail);
    byId('logs-readable').hidden = !sections.length;
    byId('logs-readable').replaceChildren(...sections);
    const works = typeof selectedDetail?.organizationId === 'string' && Array.isArray(selectedDetail?.refs?.relatedWorkRefs)
      ? [...new Set(selectedDetail.refs.relatedWorkRefs.filter(work => typeof work === 'string' && work))] : [];
    const related = [...new Set([...works.map(work => `work:${selectedDetail.organizationId}:${work}`), ...(selectedDetail?.relatedTraces || [])])];
    byId('logs-related-work').hidden = !related.length;
    byId('logs-related-work').replaceChildren(...(related.length ? [node('h3', '', '关联任务'), ...related.map(trace => {
      const work = trace.split(':').at(-1);
      const button = node('button', 'action secondary', `查看任务流程 · ${work}`); button.type = 'button';
      button.dataset.workRef = work; button.dataset.workTrace = trace; return button;
    })] : []));
  }
  function renderDetail() {
    const visibleItems = computeVisibleItems();
    const selected = selectedDetail || items.find(item => item.id === selectedId);
    byId('logs-body')?.classList.toggle('has-detail', selectedId !== null);
    byId('logs-detail-title').textContent = displayTitle(selected) || '事件详情';
    byId('logs-close-detail').hidden = selectedId === null;
    const prevBtn = byId('logs-prev-detail'), nextBtn = byId('logs-next-detail');
    const idx = visibleItems.findIndex(item => item.id === selectedId);
    if (prevBtn && nextBtn) {
      prevBtn.hidden = selectedId === null;
      nextBtn.hidden = selectedId === null;
      prevBtn.disabled = idx <= 0;
      nextBtn.disabled = idx < 0 || idx >= visibleItems.length - 1;
    }
    byId('logs-detail-status').hidden = !!selectedDetail && !selectedDetail.detail?.omitted && !detailLoading && !detailError;
    byId('logs-detail-status').textContent = detailLoading ? '正在读取记录详情…' : detailError || (selectedDetail?.detail?.omitted ? '这条记录的详情未完整保存，原因如下。' : '选择一条事件，查看记录详情。');
    byId('logs-detail-status').classList.toggle('error', !!detailError);
    byId('logs-detail-summary').hidden = !selectedDetail;
    byId('logs-detail-summary').textContent = displaySummary(selectedDetail) || '';
    byId('logs-detail-meta').hidden = !selectedDetail;
    byId('logs-detail-actions').hidden = selectedId === null;
    byId('logs-show-trace').hidden = !selectedDetail?.traceId;
    byId('logs-detail-retry').hidden = !detailError;
    byId('logs-export').disabled = !selectedDetail || detailLoading;
    byId('logs-detail-raw').hidden = !selectedDetail;
    byId('logs-detail-data').textContent = selectedDetail ? JSON.stringify(selectedDetail, null, 2) : '';
    const fields = selectedDetail ? [['时间', dateText(selectedDetail.at)], ['组织', selectedDetail.organizationName || selectedDetail.organizationId || '系统'],
      ['角色', roles.get(selectedDetail.role) || selectedDetail.role], ['级别', levels.get(selectedDetail.level) || selectedDetail.level]] : [];
    byId('logs-detail-meta').replaceChildren(...fields.flatMap(([name, value]) => [node('dt', '', name), node('dd', '', value)]));
    const note = selectedDetail ? [historyLabel(selectedDetail), selectedDetail.detail?.timeBasis === 'observed-fallback' ? '来源未提供发生时间，按采集时间显示' : ''].filter(Boolean).join(' · ') : '';
    byId('logs-record-note').hidden = !note; byId('logs-record-note').textContent = note;
    renderReadable();
  }
  async function selectDetail(id, { focusDetail = true } = {}) {
    if (!supported || !visible()) return;
    const request = ++detailRequest;
    const listItem = items.find(item => item.id === id);
    const pairedId = listItem?.pairedCall?.id;
    selectedId = id; selectedDetail = null; selectedPairedCall = null; detailLoading = true; detailError = '';
    byId('logs-detail-raw').open = false;
    renderList(); renderDetail();
    if (focusDetail && window.matchMedia?.('(max-width:720px)').matches) {
      byId('logs-detail-title').focus({ preventScroll: true });
      byId('logs-detail').scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion:reduce)').matches ? 'auto' : 'smooth' });
    }
    try {
      const [value, pairedValue] = await Promise.all([
        client().api('/api/logs/' + id),
        pairedId ? client().api('/api/logs/' + pairedId).catch(() => null) : Promise.resolve(null),
      ]);
      if (request !== detailRequest) return;
      if (!value || value.id !== id || !Object.hasOwn(value, 'detail')) throw new Error('日志详情暂不可用，请重试。');
      selectedDetail = value;
      selectedPairedCall = pairedValue && pairedValue.id === pairedId && Object.hasOwn(pairedValue, 'detail') ? pairedValue : null;
    } catch (error) {
      if (request === detailRequest) detailError = error.message || '暂时无法读取事件详情，请重试。';
    } finally {
      if (request === detailRequest) { detailLoading = false; renderDetail(); }
    }
  }
  function closeDetailDrawer() {
    const previous = selectedId;
    detailRequest++; selectedId = null; selectedDetail = null; selectedPairedCall = null; detailLoading = false; detailError = '';
    renderDetail(); renderList();
    [...byId('logs-list').querySelectorAll('[data-log-id]')].find(button => button.dataset.logId === String(previous))?.focus();
  }
  function stepDetail(delta) {
    const visibleItems = computeVisibleItems();
    if (!visibleItems.length) return;
    const idx = visibleItems.findIndex(item => item.id === selectedId);
    const targetIdx = idx < 0 ? 0 : Math.min(Math.max(idx + delta, 0), visibleItems.length - 1);
    const target = visibleItems[targetIdx];
    if (target && target.id !== selectedId) {
      selectDetail(target.id, { focusDetail: false });
      byId('logs-list').querySelector(`[data-log-id="${target.id}"]`)?.scrollIntoView?.({ block: 'nearest' });
    }
  }
  function resetFilterPage() {
    historyLoaded = false; items = []; total = 0; rawTotal = 0; foldedCount = 0; loaded = false; nextCursor = null;
    renderTraces(); renderHandoffRail(); renderList(); loadList();
  }
  function showTrace(trace) {
    clearTimeout(searchTimer);
    if (routeTrace(location.hash) && routeTrace(location.hash) !== trace) {
      history.replaceState(null, '', '#logs?trace=' + encodeURIComponent(trace));
      linkedTrace = trace;
    }
    filters.trace = trace;
    for (const key of ['q', 'organization', 'role', 'level']) filters[key] = '';
    for (const id of ['logs-query', 'logs-organization-filter', 'logs-role', 'logs-level']) byId(id).value = '';
    syncQuickChips();
    resetFilterPage();
  }
  function routeTrace(hash) {
    if (!hash.startsWith('#logs?')) return '';
    const params = new URLSearchParams(hash.slice(6)), value = params.get('trace');
    return params.size === 1 && value && value.length <= 500 && !/[\u0000-\u001f]/.test(value) ? value : '';
  }
  function applyFilters() {
    clearTimeout(searchTimer);
    filters.q = byId('logs-query').value.trim();
    filters.organization = byId('logs-organization-filter').value;
    filters.role = byId('logs-role').value; filters.level = byId('logs-level').value;
    syncQuickChips();
    resetFilterPage();
  }
  function updateVisibility() {
    clearTimeout(timer);
    if (!visible()) { listRequest++; loading = false; return; }
    if (ready && supported && (!loaded || automatic && !historyLoaded)) loadList();
    else schedule();
  }

  byId('logs-filters').addEventListener('submit', event => { event.preventDefault(); applyFilters(); });
  for (const id of ['logs-organization-filter', 'logs-role', 'logs-level']) byId(id).addEventListener('change', applyFilters);
  byId('logs-query').addEventListener('search', () => { clearTimeout(searchTimer); if (!byId('logs-query').value) applyFilters(); });
  byId('logs-query').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { if (active && visible()) applyFilters(); }, 250);
  });
  byId('logs-quick-filters')?.addEventListener('click', event => {
    if (event.target.closest('#logs-reset-filters')) { clearAllFilters(); return; }
    const chip = event.target.closest('[data-quick-filter]');
    if (!chip) return;
    const spec = chip.dataset.quickFilter;
    if (spec === 'all') { clearAllFilters(); return; }
    if (spec.startsWith('level:')) {
      const target = spec.slice(6);
      setSelectValue('logs-level', filters.level === target ? '' : target);
      applyFilters();
    } else if (spec.startsWith('role:')) {
      const target = spec.slice(5);
      setSelectValue('logs-role', filters.role === target ? '' : target);
      applyFilters();
    }
  });
  function changeMode(mode) {
    if (!mode || filters.mode === mode) return;
    filters.mode = mode;
    if (selectedId !== null) renderDetail();
    syncQuickChips();
    resetFilterPage();
  }
  byId('logs-mode-switch')?.addEventListener('click', event => {
    changeMode(event.target.closest('[data-log-mode]')?.dataset.logMode);
  });
  byId('logs-noise-fold')?.addEventListener('click', () => changeMode('all'));
  byId('logs-trace-tabs')?.addEventListener('click', event => {
    const tab = event.target.closest('[data-trace-tab]');
    if (!tab || traceFilterTab === tab.dataset.traceTab) return;
    traceFilterTab = tab.dataset.traceTab;
    renderTraces();
  });
  byId('logs-trace-list')?.addEventListener('click', event => {
    const card = event.target.closest('[data-pick-trace]');
    if (!card) return;
    const nextTrace = card.dataset.pickTrace || '';
    if (nextTrace === filters.trace) return;
    if (selectedId !== null && selectedDetail?.traceId !== nextTrace) {
      detailRequest++; selectedId = null; selectedDetail = null; selectedPairedCall = null; detailLoading = false; detailError = ''; renderDetail();
    }
    if (!nextTrace) {
      if (routeTrace(location.hash)) history.replaceState(null, '', '#logs');
      linkedTrace = '';
    }
    showTrace(nextTrace);
  });
  byId('logs-handoff-rail')?.addEventListener('click', event => {
    const pill = event.target.closest('[data-pipeline-org]');
    if (!pill) return;
    const targetOrg = pill.dataset.pipelineOrg || '';
    const nextOrg = filters.organization === targetOrg ? '' : targetOrg;
    setSelectValue('logs-organization-filter', nextOrg);
    applyFilters();
  });
  byId('logs-toggle-sidebar')?.addEventListener('click', () => {
    sidebarCollapsed = !sidebarCollapsed;
    renderControls();
  });
  byId('logs-refresh').addEventListener('click', () => { historyLoaded = false; loadList(); });
  byId('logs-retry').addEventListener('click', () => loadList());
  byId('logs-more').addEventListener('click', () => loadList({ older: true }));
  byId('logs-toggle-refresh').addEventListener('click', () => { automatic = !automatic; renderControls(); schedule(); });
  byId('logs-list').addEventListener('click', event => {
    const button = event.target.closest('[data-log-id]');
    if (button) selectDetail(Number(button.dataset.logId));
  });
  byId('logs-detail-retry').addEventListener('click', () => { if (selectedId !== null) selectDetail(selectedId); });
  byId('logs-close-detail').addEventListener('click', closeDetailDrawer);
  byId('logs-prev-detail')?.addEventListener('click', () => stepDetail(-1));
  byId('logs-next-detail')?.addEventListener('click', () => stepDetail(1));
  byId('logs-show-trace').addEventListener('click', () => {
    if (!selectedDetail?.traceId) return;
    showTrace(selectedDetail.traceId);
  });
  byId('logs-related-work').addEventListener('click', event => {
    const trace = event.target.closest('[data-work-ref]')?.dataset.workTrace;
    if (trace) showTrace(trace);
  });
  byId('logs-clear-trace').addEventListener('click', () => {
    if (routeTrace(location.hash)) history.replaceState(null, '', '#logs');
    linkedTrace = '';
    filters.trace = ''; resetFilterPage();
  });
  byId('logs-export').addEventListener('click', () => {
    if (!selectedDetail) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(selectedDetail, null, 2) + '\n'], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = `operation-event-${selectedDetail.id}.json`;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  });
  document.addEventListener('click', event => {
    const cov = byId('logs-coverage');
    if (cov?.open && !cov.contains(event.target)) cov.open = false;
  });
  document.addEventListener('keydown', event => {
    if (!visible()) return;
    const tag = document.activeElement?.tagName;
    const inField = tag && ['INPUT', 'SELECT', 'TEXTAREA'].includes(tag);
    if (event.key === '/' && !inField && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      byId('logs-query')?.focus();
      return;
    }
    if (event.key === 'Escape') {
      const cov = byId('logs-coverage');
      if (cov?.open) { cov.open = false; return; }
      if (selectedId !== null) closeDetailDrawer();
      return;
    }
    if (!inField && selectedId !== null) {
      if (event.key === 'ArrowUp') { event.preventDefault(); stepDetail(-1); }
      else if (event.key === 'ArrowDown') { event.preventDefault(); stepDetail(1); }
    }
  });
  document.addEventListener('visibilitychange', updateVisibility);
  const visibilityObserver = new MutationObserver(() => { if (!visible()) { clearTimeout(timer); listRequest++; loading = false; } else schedule(); });
  visibilityObserver.observe(page, { attributes: true, attributeFilter: ['hidden'] });
  if (frame) visibilityObserver.observe(frame, { attributes: true, attributeFilter: ['hidden'] });

  // The settings router is the sole owner of accepted navigation and draft guards.
  window.operationLogsUI = {
    isRoute: hash => hash === '#logs' || Boolean(routeTrace(hash)),
    enter(returnRoute) {
      active = true;
      byId('logs-organization').href = typeof returnRoute === 'string' && returnRoute.startsWith('#settings') ? returnRoute : '#settings/organization';
      const trace = routeTrace(location.hash);
      const clearPreviousLink = !trace && linkedTrace && filters.trace === linkedTrace;
      linkedTrace = trace;
      if (clearPreviousLink || trace && trace !== filters.trace) {
        detailRequest++; selectedId = null; selectedDetail = null; selectedPairedCall = null; detailLoading = false; detailError = ''; renderDetail();
        showTrace(trace); return;
      }
      updateVisibility(); renderControls();
    },
    leave() { active = false; clearTimeout(timer); clearTimeout(searchTimer); listRequest++; loading = false; },
  };
  Promise.resolve(client()?.ready).then(() => {
    ready = true; supported = client()?.state?.runtime === 'dsh';
    document.querySelectorAll('[data-operation-logs-link]').forEach(link => { link.hidden = !supported; });
    const topbarLogs = document.getElementById('topbar-logs-link');
    if (topbarLogs) topbarLogs.hidden = !supported;
    if (!supported) listError = '当前运行环境暂不支持运行日志。';
    renderControls(); if (visible()) updateVisibility();
  }).catch(() => {
    ready = true; listError = '无法连接工作区，请刷新页面重试。'; renderControls();
  });
})();
