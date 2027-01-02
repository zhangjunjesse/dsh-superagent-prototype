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
  const recoveryLabels = new Map([['recovered', '已自动恢复'], ['superseded', '已被新进展覆盖'],
    ['awaiting_human', '等你处理'], ['unresolved', '待排查异常']]);
  const recoveryLabel = error => recoveryLabels.get(error.recoveryState) || (error.recovered ? '已自动恢复' : '未恢复');
  const allocationLabels = new Map([['exclusive', '单张工单独占'], ['shared', '多张工单共用'],
    ['unattributed', '未绑定具体事项的公共调用'], ['unverified', '用量缺失或待核实']]);
  const sourceLabels = { ready: '已接入', partial: '部分记录', unavailable: '暂不可用' };
  const filters = { organization: '', role: '', level: '', q: '', trace: '', mode: 'key' };
  const usageMode = () => filters.mode === 'usage';
  const timelineMode = () => filters.mode === 'timeline';
  const timeline = byId('logs-timeline'), board = byId('logs-tl-board'), inspector = byId('logs-tl-inspector');
  let timelineData = null, selectedLane = null, selectedSegment = null, zoom = 1;
  const usageForm = byId('logs-usage-filters');
  const groupBy = byId('logs-usage-group-by'), sort = byId('logs-usage-sort');
  const stage = byId('logs-usage-stage'), threshold = byId('logs-usage-min-tokens');
  const stageLabels = new Map([...stage.options].filter(option => option.value).map(option => [option.value, option.textContent]));
  let usageSummary = null, statsVersion = null, drill = null, minTokens = '', thresholdTimer;
  let ready = false, supported = false, active = false, automatic = true, timer, searchTimer;
  let items = [], nextCursor = null, total = 0, rawTotal = 0, foldedCount = 0;
  let supportsModes = false, traces = [], pipeline = [], pipelineTrace = '';
  let traceFilterTab = 'all', sidebarCollapsed = false;
  let loaded = false, historyLoaded = false, loading = false, loadingMore = false, listError = '';
  let listRequest = 0, selectedId = null, selectedDetail = null, selectedPairedCall = null, detailRequest = 0, detailLoading = false, detailError = '';
  let selectedRow = null, detailRefreshRequest = null, pendingUsageDetailRefresh = false;
  let renderedList = '', renderedCoverage = '', renderedTraces = '', renderedPipeline = '';
  let selectedTrace = '', resumeDetailId = null;
  const visible = () => active && !page.hidden && !frame?.hidden && document.visibilityState !== 'hidden';
  const node = (tag, className, value) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (value !== undefined) element.textContent = String(value ?? '');
    return element;
  };
  const allocation = node('select');
  allocation.id = 'logs-usage-allocation';
  allocation.name = 'allocation';
  allocation.append(new Option('全部用量', ''));
  for (const [value, label] of allocationLabels) allocation.append(new Option(label, value));
  const allocationFilter = node('label', '', '用量归属');
  allocationFilter.append(allocation);
  stage.parentNode.after(allocationFilter);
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
  const numberFormat = new Intl.NumberFormat('zh-CN');
  const isCount = value => Number.isSafeInteger(value) && value >= 0;
  const fmt = value => isCount(value) ? numberFormat.format(value) : '—';
  function verifiedTokens({ usage, usageStatus }) {
    if (!['verified', 'partial', 'zero'].includes(usageStatus) || !isCount(usage?.totalTokens)) return null;
    if (usageStatus === 'zero' && usage.totalTokens !== 0) return null;
    return usage.totalTokens;
  }
  function usageLabel(record) {
    if (record.usageStatus === 'missing') return '未提供用量';
    if (record.usageStatus === 'shared_only') return '多张工单共用，未计入单张工单';
    const tokens = verifiedTokens(record);
    if (tokens === null) return '用量待核实';
    const label = `已核实 ${fmt(tokens)} Token`;
    if (record.usageStatus !== 'partial') return label;
    const missing = record.missingRequests > 0, unverified = record.unverifiedRequests > 0;
    if (missing && !unverified) return label + ' · 部分请求未提供用量';
    if (unverified && !missing) return label + ' · 部分请求用量待核实';
    return label + ' · 部分请求缺失或待核实';
  }
  function sharedLabel(count, summary = false) {
    const label = `含 ${fmt(count)} 次多单共用请求`;
    if (groupBy.value === 'work') return label + '，未计入单张工单';
    if (summary && drill?.groupBy === 'work') return label + '，请求合计可能高于工单汇总';
    return label;
  }
  const breakdown = (input, cache, output) => `输入 ${fmt(input)} · 缓存命中 ${fmt(cache)} · 输出 ${fmt(output)}`;
  function appendDuration(container, ms) {
    const duration = durationLabel(ms);
    if (duration) container.append(node('span', 'logs-dur', '耗时 ' + duration));
  }
  function appendModelUsage(container, record) {
    if (!record) return;
    const pill = node('span', 'logs-usage-pill', usageLabel(record));
    pill.classList.toggle('is-verified', verifiedTokens(record) !== null);
    container.append(pill);
    appendDuration(container, record.durationMs);
  }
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

  const pairedCallId = item => item.pairedCall?.id ?? item.pairedCallId;
  function computeVisibleItems() {
    if (!supportsModes || filters.mode !== 'key' || filters.q) return items;
    const pairedIds = new Set(items.filter(item => item.event === 'tool/result' && pairedCallId(item)).map(pairedCallId));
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
  function readThreshold() {
    const value = threshold.value;
    const valid = !threshold.validity.badInput && (value === '' || /^\d+$/.test(value) && isCount(Number(value)));
    byId('logs-usage-validation').hidden = valid;
    threshold.setAttribute('aria-invalid', String(!valid));
    const normalized = valid ? value.replace(/^0+(?=\d)/, '') : null;
    for (const chip of usageForm.querySelectorAll('[data-min-tokens]')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.minTokens === normalized));
    }
    return normalized;
  }
  function setThreshold(value) {
    clearTimeout(thresholdTimer);
    threshold.value = value;
    minTokens = readThreshold();
  }
  function leaveDrill() {
    if (!drill) return;
    groupBy.value = drill.groupBy;
    stage.value = drill.stage;
    setThreshold(drill.minTokens);
    drill = null;
    const label = byId('logs-usage-scope');
    label.textContent = label.title = '';
  }
  function syncQuickChips() {
    page.classList.toggle('is-timeline-mode', timelineMode());
    byId('logs-filters').hidden = timelineMode();
    byId('logs-quick-filters').hidden = timelineMode();
    usageForm.hidden = !usageMode();
    byId('logs-usage-drill').hidden = !usageMode() || !drill;
    stage.disabled = Boolean(drill?.scope.stage);
    const container = byId('logs-quick-filters');
    if (container) {
      const activeAny = Boolean(filters.q || filters.organization || filters.role || filters.level || filters.trace ||
        usageMode() && (stage.value || allocation.value || minTokens || drill));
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
      for (const btn of modeSwitch.querySelectorAll('button')) {
        btn.setAttribute('aria-pressed', String((btn.dataset.mode || btn.dataset.logMode) === filters.mode));
      }
    }
  }
  function clearAllFilters() {
    clearTimeout(searchTimer);
    if (usageMode()) {
      leaveDrill();
      stage.value = '';
      allocation.value = '';
      setThreshold('');
    }
    if (routeTrace(location.hash)) history.replaceState(null, '', '#logs');
    filters.trace = '';
    byId('logs-query').value = '';
    for (const id of ['logs-organization-filter', 'logs-role', 'logs-level']) setSelectValue(id, '');
    applyFilters();
  }
  function renderRefreshState() {
    byId('logs-toggle-refresh').disabled = !supported;
    byId('logs-toggle-refresh').textContent = automatic ? '暂停更新' : '恢复更新';
    byId('logs-toggle-refresh').setAttribute('aria-pressed', String(automatic));
    byId('logs-refresh-status').textContent = !supported ? '' : historyLoaded ? '正在查看历史' : automatic ? '自动刷新中' : '已暂停更新';
  }
  function renderControls() {
    const visibleCount = computeVisibleItems().length;
    syncQuickChips();
    if (!timelineMode()) {
      byId('logs-count').textContent = !supported && ready ? '运行日志不可用' : loading && !loaded ? '正在读取运行日志…' : loaded ? `匹配 ${total} 条 · 已显示 ${visibleCount} 条` : '准备读取运行日志';
      byId('logs-refresh').disabled = !supported || loading;
      byId('logs-refresh').textContent = historyLoaded ? '返回最新' : '刷新';
      renderRefreshState();
    }
    timeline.hidden = !timelineMode();
    timeline.setAttribute('aria-busy', String(loading && timelineMode()));
    byId('logs-list').hidden = timelineMode();
    byId('logs-open-timeline').hidden = !supportsModes || !filters.trace || !['key', 'all'].includes(filters.mode);
    byId('logs-more').hidden = !supported || !loaded || nextCursor === null;
    byId('logs-more').disabled = loading;
    byId('logs-more').textContent = loading && loadingMore ? '正在加载…' : '加载更多';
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
      renderTraceContext(timelineMode() ? null : activeTrace);
      headingTitle.textContent = timelineMode() ? (timelineData?.title || activeTrace?.title || '任务执行图') :
        activeTrace ? (activeTrace.title ? `${activeTrace.title} (${activeTrace.workRef})` : activeTrace.workRef) : (filters.trace || '最新记录');
      const modeNames = { key: visibleCount < items.length ? '关键步骤 · 已合并同类工具记录' : '关键步骤', milestones: '部门交接与结果', all: '全部明细',
        timeline: '执行图', usage: groupBy.selectedOptions[0].textContent + ' · ' + sort.selectedOptions[0].textContent };
      if (usageMode() && !filters.trace) headingTitle.textContent = groupBy.value === 'request' ? '请求用量' : 'Token 用量汇总';
      headingSub.textContent = supportsModes ? (modeNames[filters.mode] || '按时间顺序') : '按时间顺序';
    }

    byId('logs-empty').hidden = timelineMode() || !supported || !loaded || loading && !usageMode() || !!listError || items.length > 0;
    byId('logs-empty').textContent = usageMode() ? '没有符合筛选条件的用量记录。' :
      Object.entries(filters).some(([k, v]) => k !== 'mode' && Boolean(v)) ? '没有符合筛选条件的记录。' : '当前还没有运行记录。';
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
      btn.disabled = !validTraceId(tr.traceId);
      if (btn.disabled) btn.title = '这条任务的流程编号无效，请选择其他任务。';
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
    const active = !timelineMode() && supportsModes && Boolean(filters.trace) && Array.isArray(pipeline) && pipeline.length > 0;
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
  function validUsageId(id) {
    return typeof id === 'string' && id.trim() !== '' && id.length <= 500 &&
      !/[\u0000-\u001f\u007f]/.test(id) && !id.includes('[REDACTED');
  }
  function usageScope(item) {
    const { organizationId: organization, workOrganizationId, workRef, sessionId, historyId, ticketId, turn, step } = item;
    switch (groupBy.value) {
      case 'work': {
        if (!validUsageId(workRef) || !validUsageId(workOrganizationId) || workOrganizationId.includes(':')) return;
        // Keep an active ticket or turn filter and narrow it to this work's owner.
        if (filters.trace) return { workRef, workOrganizationId };
        const trace = `work:${workOrganizationId}:${workRef}`;
        if (validUsageId(trace)) return { workRef, trace };
        return;
      }
      case 'session':
      case 'step':
        if (![organization, sessionId, historyId].every(validUsageId)) return;
        if (groupBy.value === 'session') return { organization, sessionId, historyId };
        if (isCount(turn) && isCount(step)) return { organization, sessionId, historyId, turn, step };
        return;
      case 'ticket':
        if (validUsageId(organization) && validUsageId(ticketId)) return { organization, ticketId };
        return;
      case 'stage': return stageLabels.has(item.stage) && { stage: item.stage };
    }
  }
  function usageScopeNotice(item) {
    if (['session', 'step'].includes(groupBy.value) && !validUsageId(item.historyId)) {
      return '缺少会话历史标识，无法单独展开请求';
    }
    const name = { work: '工单', ticket: '任务', session: '会话', step: '步骤', stage: '环节' }[groupBy.value];
    return `${name}信息不完整，无法单独展开请求`;
  }
  function usageTitle(item) {
    const step = [isCount(item.turn) && `第 ${item.turn} 轮`, isCount(item.step) && `第 ${item.step} 步`].filter(Boolean).join(' · ');
    const labels = {
      work: item.workRef && '工单 ' + item.workRef,
      session: (item.sessionId || item.historyId) && '会话 ' + (item.sessionId || item.historyId),
      ticket: item.ticketId && '任务 ' + item.ticketId,
      step, stage: stageLabels.get(item.stage),
    };
    let title = item.title || labels[groupBy.value] || '模型请求';
    if (groupBy.value === 'stage' && labels.stage) title = labels.stage;
    if (groupBy.value === 'work' && title === '任务 ' + item.workRef) title = labels.work;
    if (groupBy.value === 'ticket' && title === '工单 ' + item.ticketId) title = labels.ticket;
    const details = [labels.work, labels.ticket, labels.session, step];
    if (groupBy.value === 'work' && validUsageId(item.workOrganizationId)) {
      const owner = [...byId('logs-organization-filter').options].find(option => option.value === item.workOrganizationId);
      details.unshift('所属组织 ' + (owner?.textContent || item.workOrganizationId));
    }
    if (groupBy.value === 'session' && validUsageId(item.historyId)) {
      const history = item.historyId;
      details.push('历史 ' + (/^[0-9a-f]{64}$/.test(history) ? history.slice(0, 12) : history));
    }
    const context = details.filter(label => label && label !== title).join(' · ');
    return { title, context };
  }
  function summaryRow(summary) {
    const row = node('li', 'logs-usage-summary');
    row.id = 'logs-usage-summary';
    if (summary.verifiedTotalTokens === null) row.append(node('strong', '', '用量超出上限'));
    else row.append(node('strong', '', `已核实 ${fmt(summary.verifiedTotalTokens)} Token`),
      node('span', '', breakdown(summary.verifiedInputTokens, summary.verifiedCacheReadTokens, summary.verifiedOutputTokens)));
    row.append(node('span', '', `已计入 ${fmt(summary.countedRequests)} 次请求`));
    const notes = [];
    if (summary.missingRequests > 0) notes.push(`${fmt(summary.missingRequests)} 次请求未提供用量`);
    if (summary.unverifiedRequests > 0) notes.push(`${fmt(summary.unverifiedRequests)} 次请求用量待核实`);
    if (summary.sharedRequests > 0) notes.push(sharedLabel(summary.sharedRequests, true));
    if (notes.length) row.append(node('span', 'logs-usage-notice', notes.join(' · ')));
    if (summary.allocations) {
      const groups = node('div', 'logs-allocation-totals');
      if (groupBy.value !== 'request') {
        const scope = minTokens ? '按请求去重，未按高耗阈值筛选' : '按请求去重';
        groups.append(node('span', '', scope + '，含未归入分组的请求'));
      }
      for (const [kind, label] of allocationLabels) {
        const usage = summary.allocations[kind];
        if (!usage || !isCount(usage.requests)) continue;
        const amount = isCount(usage.totalTokens) && kind !== 'unverified' ? ' · ' + fmt(usage.totalTokens) + ' Token' : '';
        groups.append(node('span', '', label + ' ' + fmt(usage.requests) + ' 次' + amount));
      }
      row.append(groups);
    }
    return row;
  }
  function usageRow(item, maximum) {
    const row = node('li'), button = node('button', 'logs-event logs-usage-row');
    button.type = 'button';
    button.dataset.usageKey = item.key;
    if (item.id != null) {
      button.dataset.logId = item.id;
      if (selectedId === item.id) button.setAttribute('aria-current', 'true');
    } else if (!item.scope) button.disabled = true;

    const { title, context } = usageTitle(item);
    const heading = node('span', 'logs-usage-line');
    const action = item.scope ? '查看请求' : button.disabled ? '暂无原始记录' : '查看原始记录';
    heading.append(node('strong', 'logs-event-title', title), node('span', 'logs-usage-action', action));
    const meta = node('span', 'logs-event-meta');
    // The unverified bucket includes missing receipts. Each row already has its precise usage status.
    const allocationLabel = item.allocation === 'unverified' ? null : allocationLabels.get(item.allocation);
    for (const label of [item.organizationName, stageLabels.get(item.stage), item.model, allocationLabel]) {
      if (label && label !== title) meta.append(node('span', '', label));
    }
    if (item.latestAt) {
      const time = node('time', '', dateText(item.latestAt));
      time.dateTime = item.latestAt;
      meta.append(time);
    }
    appendDuration(meta, item.durationMs);
    if (groupBy.value !== 'request' && isCount(item.countedRequests)) {
      meta.append(node('span', '', `计入 ${fmt(item.countedRequests)} 次请求`));
      if (item.missingRequests > 0) meta.append(node('span', '', `${fmt(item.missingRequests)} 次未提供用量`));
      if (item.unverifiedRequests > 0) meta.append(node('span', '', `${fmt(item.unverifiedRequests)} 次待核实`));
    }
    if (item.duplicateRequests > 0) meta.append(node('span', '', `重复 ${fmt(item.duplicateRequests)} 次，未重复计入`));
    button.append(heading, meta);
    if (context) button.append(node('span', 'logs-usage-context', context));
    if (!item.scope && groupBy.value !== 'request') button.append(node('span', 'logs-usage-notice', usageScopeNotice(item)));

    const tokens = verifiedTokens(item), amounts = node('span', 'logs-usage-line logs-usage-amounts');
    amounts.append(node('strong', tokens === null ? 'logs-usage-notice' : '', usageLabel(item)));
    if (tokens !== null) {
      const { inputTokens, cacheReadTokens, outputTokens } = item.usage;
      amounts.append(node('span', '', breakdown(inputTokens, cacheReadTokens, outputTokens)));
    }
    button.append(amounts);
    if (item.sharedRequests > 0 && item.usageStatus !== 'shared_only') {
      button.append(node('span', 'logs-usage-notice', sharedLabel(item.sharedRequests)));
    }
    if (tokens !== null) {
      const bar = node('span', 'logs-usage-bar'), fill = node('span');
      bar.setAttribute('aria-hidden', 'true');
      fill.style.width = (maximum ? tokens / maximum * 100 : 0) + '%';
      bar.append(fill);
      button.append(bar);
    }
    row.append(button);
    return row;
  }
  function renderUsageList() {
    const surface = JSON.stringify(['usage', groupBy.value, selectedId, usageSummary, items]);
    if (renderedList === surface) return;
    renderedList = surface;
    const list = byId('logs-list');
    const focusKey = document.activeElement?.closest('[data-usage-key]')?.dataset.usageKey;
    // Only scale the bars locally. The server owns all amounts, even on later pages.
    let maximum = 0;
    for (const item of items) {
      const tokens = verifiedTokens(item);
      if (tokens !== null) maximum = Math.max(maximum, tokens);
    }
    const rows = items.map(item => usageRow(item, maximum));
    if (usageSummary) rows.unshift(summaryRow(usageSummary));
    list.replaceChildren(...rows);
    if (focusKey) [...list.querySelectorAll('[data-usage-key]')].find(button => button.dataset.usageKey === focusKey)?.focus({ preventScroll: true });
  }
  function renderList() {
    if (usageMode()) { renderUsageList(); renderControls(); return; }
    const visibleItems = computeVisibleItems();
    const surface = JSON.stringify([selectedId, supportsModes, filters.mode, Boolean(filters.q), visibleItems.map(item => [item.id, item.at, item.organizationName, item.organizationId, item.role, item.level, item.event, item.title, item.summary, item.commandPreview, pairedCallId(item), item.pairedCall?.preview, item.pairedCall?.durationMs, item.modelUsage, historyLabel(item), item.recoveryState, item.refs?.attribution])]);
    if (surface === renderedList) { renderControls(); return; }
    renderedList = surface;
    const focusedId = document.activeElement?.closest('[data-log-id]')?.dataset.logId;
    const rows = visibleItems.map(item => {
      const row = node('li'), button = node('button', 'logs-event');
      button.type = 'button'; button.dataset.logId = item.id;
      if (pairedCallId(item)) button.dataset.pairedCallId = pairedCallId(item);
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
      if (recoveryLabels.has(item.recoveryState)) {
        const state = node('span', 'logs-recovery', recoveryLabel(item));
        state.dataset.recovery = item.recoveryState;
        meta.append(state);
      }
      if (item.refs?.attribution?.workRef) meta.append(node('span', '', '工单 ' + item.refs.attribution.workRef));
      else if (item.attributionBucket === 'unattributed') meta.append(node('span', '', allocationLabels.get(item.attributionBucket)));
      appendModelUsage(meta, item.modelUsage);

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
  function usagePageData(value) {
    const counts = ['countedRequests', 'missingRequests', 'unverifiedRequests', 'sharedRequests'];
    const breakdownFields = ['verifiedInputTokens', 'verifiedCacheReadTokens', 'verifiedOutputTokens'];
    const summary = value?.summary;
    // The server clears all four amounts together when their sum exceeds the safe integer range.
    const overflow = summary?.usageStatus === 'unverified' && summary.verifiedTotalTokens === null &&
      breakdownFields.every(key => summary[key] === null);
    if (!value || value.groupBy !== groupBy.value || value.sort !== sort.value || !isCount(value.total) ||
        !summary || (!overflow && !isCount(summary.verifiedTotalTokens)) || !counts.every(key => isCount(summary[key])) ||
        !breakdownFields.every(key => summary[key] === null || isCount(summary[key])) ||
        !Array.isArray(value.items) || value.items.some(item => !item ||
          !(typeof item.key === 'string' && item.key || isCount(item.key)) ||
          !(isCount(item.latestId) && item.latestId > 0 || item.latestId == null && value.groupBy !== 'request' && !usageScope(item))) ||
        !(value.nextCursor === null || typeof value.nextCursor === 'string' && value.nextCursor || isCount(value.nextCursor))) {
      throw new Error('用量数据不完整，请重试。');
    }
    return value;
  }
  function usageQuery(cursor) {
    const { organization, role, level, q, trace } = filters;
    const query = new URLSearchParams({ groupBy: groupBy.value, sort: sort.value, limit: '50' });
    const params = { organization, role, level, q, trace, minTokens, stage: stage.value, allocation: allocation.value, ...drill?.scope, cursor };
    for (const [key, value] of Object.entries(params)) {
      if (value !== '' && value != null) query.set(key, String(value));
    }
    return query;
  }
  async function refreshUsageTrace(request) {
    // The trace owns department order and status. It supplies no usage figures.
    const query = new URLSearchParams({ trace: filters.trace, mode: 'key', limit: '1' });
    const metadata = await client().api('/api/logs?' + query);
    if (request !== listRequest || !visible()) return;
    pipelineTrace = filters.trace;
    pipeline = Array.isArray(metadata.pipeline) ? metadata.pipeline : [];
    if (Array.isArray(metadata.traces)) traces = metadata.traces;
    renderTraces(); renderHandoffRail();
  }
  async function loadUsage(request, cursor) {
    const response = await client().api('/api/logs/usage?' + usageQuery(cursor));
    if (request !== listRequest || !visible()) return;
    const value = usagePageData(response);
    if (cursor !== null && statsVersion !== value.statsVersion) {
      nextCursor = null;
      return loadList();
    }
    // Incomplete groups can open their latest event, never a broader request query.
    const rows = value.items.map(item => {
      const scope = usageScope(item);
      return { ...item, scope, allocation: item.allocation ?? value.allocationByEntry?.[item.latestId],
        id: scope ? undefined : item.latestId ?? undefined };
    });
    const combined = cursor !== null ? [...items, ...rows] : rows;
    items = [...new Map(combined.map(item => [item.key, item])).values()];
    usageSummary = { ...value.summary, allocations: value.allocations };
    statsVersion = value.statsVersion;
    nextCursor = value.nextCursor;
    total = value.total;
    const refreshTrace = filters.trace && (loaded || filters.trace !== pipelineTrace);
    loaded = true;
    historyLoaded = cursor !== null;
    if (value.coverage) renderCoverage(value.coverage);
    reconcileDetail();
    renderList();
    if (cursor === null) {
      await Promise.all([refreshTrace && refreshUsageTrace(request), refreshLinkedDetail(request)]);
    }
  }
  // The server owns all durations and usage. Timestamps only locate marks on the axis.
  function timelineDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '耗时未知';
    if (ms < 1000) return durationLabel(ms);
    if (ms < 60000) return (ms / 1000).toFixed(1) + 's';
    return Math.floor(ms / 60000) + '分' + Math.floor(ms % 60000 / 1000) + '秒';
  }
  function timelineTokens(record, { segment = false } = {}) {
    const tokens = record?.verifiedTotalTokens, requests = record?.verifiedRequests;
    // Only overflow produces null. A single oversized request may leave the verified count at zero.
    if (tokens === null) return '用量超出上限';
    // Older segments omitted request counts. Only a positive total proves usage in that case.
    const verified = segment && requests == null ? tokens > 0 : isCount(requests) && requests > 0;
    return verified && isCount(tokens) ? `已核实 ${fmt(tokens)} Token` : '未提供用量';
  }
  const clockLabels = new Map([['modelMs', '模型思考'], ['toolMs', '工具执行'], ['handoffWaitMs', '交接等待'],
    ['slotWaitMs', '等工作目录'], ['waitingMaterialsMs', '等资料'], ['waitingChildrenMs', '等待下级'],
    ['waitingHumanMs', '等你回复或确认'], ['intakeMs', '接单理解'], ['routingMs', '分派决策'],
    ['reviewMs', '结果审核'], ['executingMs', '其他执行时间'], ['idleMs', '空闲'], ['unclassifiedMs', '时间记录不全']]);
  const legend = timeline.querySelector('.logs-tl-legend');
  const stages = [['intake','接单理解'], ['route','分派决策'], ['review','结果审核'], ['work','动手执行'],
    ['wait_children','等待下级'], ['waiting_slot_or_material','等工作目录或资料'], ['waiting_human','等你回复或确认'], ['idle','空闲']];
  if (legend) {
    const extras = [...legend.children].filter(item => item.querySelector('[data-swatch="error"], [data-swatch="artifact"]'));
    legend.replaceChildren(...stages.map(([kind,label]) => {
      const item = node('li'), swatch = node('i', 'logs-tl-swatch');
      swatch.dataset.swatch = kind;
      swatch.setAttribute('aria-hidden', 'true');
      item.append(swatch, label);
      return item;
    }), ...extras);
  }
  function working(segment) {
    return segment.isWorking ?? ['intake','route','review','work','routing','executing'].includes(segment.kind);
  }
  function laneActiveDuration(lane) {
    let active = 0, waiting = 0;
    if (lane.wallClock?.states) {
      const { intake, routing, review, executing } = lane.wallClock.states;
      active = intake + routing + review + executing;
      return { active, waiting: lane.durationMs - active };
    }
    for (const s of lane.segments || []) {
      const ms = Number.isFinite(s.durationMs) && s.durationMs > 0 ? s.durationMs : 0;
      if (working(s)) active += ms;
      else waiting += ms;
    }
    return { active, waiting };
  }
  function durationShares(buckets, totalDurationMs) {
    let cursor = 0, previous = 0;
    const parts = [];
    for (const [kind,label] of clockLabels) {
      if (!isCount(buckets[kind]) || !buckets[kind]) continue;
      cursor += buckets[kind];
      const end = Math.round(cursor / totalDurationMs * 100);
      parts.push(label + ' ' + (end - previous) + '%');
      previous = end;
    }
    return cursor === totalDurationMs ? parts.join(' · ') : '';
  }
  function renderDiagnosis({ health, breakdown: usage, totalDurationMs, lanes, wallClock }) {
    const card = byId('logs-tl-health');
    const diagnosis = node('div', 'logs-tl-diagnosis');
    const badge = node('strong', 'logs-tl-badge', health.label);
    badge.dataset.health = health.code;
    const rawReason = health.reason;
    const displayReason = rawReason === health.label && ['已完成', '执行失败', '已停止'].includes(rawReason) && Array.isArray(lanes) && lanes.length
      ? `共 ${fmt(lanes.length)} 个部门参与` : rawReason;
    diagnosis.append(badge, node('span', 'logs-tl-reason', displayReason));
    if (Array.isArray(lanes) && lanes.length > 1) {
      const ranked = lanes
        .map(lane => ({ name: lane.organizationName, ms: laneActiveDuration(lane).active }))
        .filter(item => item.ms >= 1000)
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 3);
      if (ranked.length) {
        const bottleneck = node('span', 'logs-tl-bottleneck',
          '耗时大头：' + ranked.map(item => `${item.name} ${timelineDuration(item.ms)}`).join(' · '));
        diagnosis.append(bottleneck);
      }
    }
    card.replaceChildren(diagnosis);
    const command = health.openCommand;
    if (command) {
      const elapsed = command.elapsedMs;
      const time = !Number.isFinite(elapsed) || elapsed < 0 ? '' :
        '（已持续 ' + (elapsed < 1000 ? durationLabel(elapsed) :
          (elapsed >= 60000 ? Math.floor(elapsed / 60000) + ' 分 ' : '') + Math.floor(elapsed % 60000 / 1000) + ' 秒') + '）';
      card.append(node('p', 'logs-tl-command', `正在执行：${command.organizationName} · ${command.summary}${time}`));
    }
    const metrics = node('dl', 'logs-tl-metrics');
    function metric(label, text) {
      const cell = node('div');
      cell.append(node('dt', '', label), node('dd', '', text));
      metrics.append(cell);
    }
    metric('总耗时', timelineDuration(totalDurationMs));
    if (isCount(health.parallelPeak)) metric('并行峰值', `同时 ${fmt(health.parallelPeak)} 个部门`);
    if (wallClock?.buckets && totalDurationMs > 0) {
      const shares = wallClock.percentages && wallClock.totalDurationMs === totalDurationMs ?
        [...clockLabels].filter(([key]) => wallClock.buckets[key] > 0)
          .map(([key, label]) => label + ' ' + fmt(wallClock.percentages[key]) + '%').join(' · ') :
        durationShares(wallClock.buckets, totalDurationMs);
      if (shares) metric('耗时构成', shares);
    } else if (usage && [usage.modelMs, usage.toolMs, usage.handoffMs].every(isCount)) {
      const measured = usage.modelMs + usage.toolMs + usage.handoffMs;
      if (measured > 0 && measured <= totalDurationMs) {
        const old = { modelMs: usage.modelMs, toolMs: usage.toolMs, handoffWaitMs: usage.handoffMs };
        metric('耗时构成', durationShares({ ...old, unclassifiedMs: totalDurationMs - measured }, totalDurationMs));
        if (measured < totalDurationMs) {
          const legacy = node('details', 'logs-tl-legacy');
          legacy.append(node('summary', '', '查看旧版记录中已计时的 ' + timelineDuration(measured)),
            node('span', '', durationShares(old, measured)));
          card.append(legacy);
        }
      }
    }
    const hasUsage = usage?.verifiedRequests > 0 || usage?.verifiedTotalTokens === null;
    metric('核实 Token', timelineTokens(usage) + (hasUsage && usage.missingUsageRequests > 0
      ? ` · ${fmt(usage.missingUsageRequests)} 次请求未提供用量` : ''));
    const errors = [];
    if (health.errorStates) {
      for (const [state, label] of recoveryLabels) {
        if (health.errorStates[state] > 0) errors.push(fmt(health.errorStates[state]) + ' 处' + label);
      }
    } else {
      if (health.recoveredErrorCount > 0) errors.push(fmt(health.recoveredErrorCount) + ' 处已恢复');
      if (health.unresolvedErrorCount > 0) errors.push(fmt(health.unresolvedErrorCount) + ' 处未恢复');
    }
    if (isCount(health.errorCount)) metric('报错情况', errors.join(' · ') || fmt(health.errorCount) + ' 报错');
    card.append(metrics);
    card.hidden = false;
  }

  function syncSegmentLabelVisibility() {
    for (const bar of board.querySelectorAll('.logs-tl-segment')) {
      const pct = Number(bar.dataset.widthPct) || 0;
      const effective = pct * zoom;
      const isWait = bar.dataset.working === 'false';
      bar.classList.toggle('is-narrow', effective < (isWait ? 10 : 5.8));
      bar.classList.toggle('is-wide', !isWait && effective >= 12);
    }
  }
  function updateZoom(value) {
    zoom = Math.min(4, Math.max(1, value));
    board.style.setProperty('--tl-zoom', zoom);
    byId('logs-tl-scale').textContent = zoom * 100 + '%';
    timeline.querySelector('[data-zoom="out"]').disabled = zoom === 1;
    timeline.querySelector('[data-zoom="in"]').disabled = zoom === 4;
    if (zoom === 1) byId('logs-tl-scroll').scrollLeft = 0;
    syncSegmentLabelVisibility();
    layoutArtifactTrays();
  }
  byId('logs-tl-toolbar').addEventListener('click', event => {
    const action = event.target.closest('[data-zoom]')?.dataset.zoom;
    if (action) updateZoom(action === 'fit' ? 1 : zoom + (action === 'in' ? 0.5 : -0.5));
  });

  function timelineRuler({ status, totalDurationMs: ms }) {
    const row = node('div', 'logs-tl-ruler'), axis = node('div', 'logs-tl-axis');
    row.append(node('span', 'logs-tl-label', '部门 / 耗时'), axis);
    if (ms > 0) {
      axis.append(node('span', '', '0s'));
      const base = 10 ** Math.floor(Math.log10(ms / 4));
      const step = [1, 2, 5, 10].map(n => n * base).find(n => n >= ms / 4);
      for (let at = step; at < ms * 0.79; at += step) {
        const tick = node('span', '', timelineDuration(at));
        tick.style.left = at / ms * 100 + '%';
        axis.append(tick);
      }
    }
    axis.append(node('span', '', status === 'running' ? '现在' : ms === 0 ? '0s' : timelineDuration(ms)));
    return row;
  }

  function svgElement(tag, attributes = {}) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
    return element;
  }
  function handoffArrows(handoffs, centers, position) {
    const svg = svgElement('svg', { class: 'logs-tl-arrows', 'aria-label': '部门交接' });
    const defs = svgElement('defs');
    svg.append(defs);
    for (const [kind, color] of [['dispatch', '#4f46e5'], ['return', '#059669']]) {
      const marker = svgElement('marker', { id: 'logs-tl-' + kind, markerWidth: 7, markerHeight: 7,
        refX: 6, refY: 3.5, orient: 'auto', markerUnits: 'userSpaceOnUse' });
      marker.append(svgElement('polygon', { points: '0,0 7,3.5 0,7', fill: color }));
      defs.append(marker);
    }
    for (const handoff of handoffs) {
      const from = centers.get(handoff.fromLaneId), to = centers.get(handoff.toLaneId);
      const x = position(handoff.at);
      if (from == null || to == null || from === to || x == null || !['dispatch', 'return'].includes(handoff.kind)) continue;
      const direction = Math.sign(to - from), offset = 15, distance = to - from - direction * (offset * 2);
      // Percentage anchor with a pixel-sized curve keeps the arrowhead sharp at every zoom.
      const anchor = svgElement('svg', { x: x + '%', y: from + direction * offset, width: 1, height: 1, overflow: 'visible' });
      const returning = handoff.kind === 'return', bend = (x > 94 || x > 6 && returning ? -1 : 1) * 14;
      const label = handoff.label || (returning ? '交回结果' : '派发任务');
      const path = svgElement('path', { 'data-kind': handoff.kind, 'aria-label': label,
        d: `M0 0 C0 ${distance / 3} ${bend} ${distance / 3} ${bend} ${distance / 2} S0 ${distance * 2 / 3} 0 ${distance}`,
        'marker-end': 'url(#logs-tl-' + handoff.kind + ')' });
      const title = svgElement('title');
      title.textContent = label;
      path.append(title);
      anchor.append(path);
      svg.append(anchor);
    }
    return svg;
  }

  const VALID_ARTIFACT_URL = /^\/jarvis\/api\/system\/([a-z][a-z0-9-]{0,47})\/artifacts\/([^/?#]+)\/([^?#]+)$/;
  function validArtifact(item, organizationId) {
    const match = typeof item?.url === 'string' && VALID_ARTIFACT_URL.exec(item.url);
    if (!match || match[1] !== organizationId || item.organizationId !== organizationId) return null;
    let parts;
    try { parts = [match[2], ...match[3].split('/')].map(decodeURIComponent); }
    catch { return null; }
    if (parts.some(part => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f-\u009f\u2028\u2029/\\:]/u.test(part))) return null;
    if (item.ticketId !== parts[0]) return null;
    const versioned = parts[1] === '@version' && parts.length >= 5 && /^[a-f0-9]{64}$/.test(parts[3]);
    if (versioned !== match[3].startsWith('@version/') ||
        versioned && item.assignmentId != null && item.assignmentId !== parts[2]) return null;
    const name = parts.at(-1), dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    const clean = typeof item.title === 'string' ? item.title.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim() : '';
    // Match artifactTitle on the server without dropping ordinary prose slashes.
    const hasPath = /\\|[a-z]:\/|^\/|[^\p{L}\p{N}<]\/\S|\/(?:Users|home|var|tmp|private|etc|opt|Volumes|srv|mnt|root|usr|Library|System|Applications)\//iu.test(clean)
      || /\/[^\s/()（）【】[\]，。；：]+\.[a-z]{2,6}(?=$|[\s)）\]】>，。；：])/iu.test(clean);
    const title = (hasPath || !clean ? name : clean).slice(0, 240);
    const kind = ['doc', 'image', 'data', 'code', 'log'].includes(item.kind) ? item.kind : 'file';
    return { name, title, kind, ext, organizationId, ticketId: parts[0], assignmentId: item.assignmentId,
      url: item.url, downloadUrl: item.url + '?download=1', size: item.size };
  }

  // Accept lane-only and segment-only responses, showing each URL in one tray.
  function collectLaneArtifacts(lane) {
    const items = new Map(), bound = new Set();
    function collect(list, segment) {
      const result = [];
      for (const item of Array.isArray(list) ? list : []) {
        const file = validArtifact(item, lane.organizationId);
        if (!file || bound.has(file.url)) continue;
        if (!items.has(file.url)) {
          if (items.size >= 100) continue;
          items.set(file.url, file);
        }
        if (segment) {
          bound.add(file.url);
          result.push(items.get(file.url));
        }
      }
      return result;
    }
    collect(lane.artifacts);
    for (const segment of lane.segments) segment.artifacts = collect(segment.artifacts, true);
    lane.artifacts = [...items.values()];
  }

  const artifactPaths = {
    doc: 'M14 2H5v20h14V7z M14 2v5h5 M8 12h8 M8 16h6',
    image: 'M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3z M3 17l5-5 4 4 4-5 5 6 M9 8a1.3 1.3 0 1 1-2.6 0A1.3 1.3 0 1 1 9 8z',
    data: 'M9 3H7q-2 0-2 3v3q0 3-3 3 3 0 3 3v3q0 3 2 3h2 M15 3h2q2 0 2 3v3q0 3 3 3-3 0-3 3v3q0 3-2 3h-2',
    code: 'M7 6l-5 6 5 6 M17 6l5 6-5 6 M14 3l-4 18',
    log: 'M4 5l7 7-7 7 M13 19h7',
    file: 'M20 11l-9 9a5.7 5.7 0 0 1-8-8l9-9a4 4 0 0 1 6 6l-9 9a2.1 2.1 0 0 1-3-3l8-8',
    download: 'M12 3v12 M7 10l5 5 5-5 M4 15v5h16v-5',
  };
  function artifactIcon(kind, size = 13) {
    const svg = svgElement('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
      'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    svg.append(svgElement('path', { d: artifactPaths[kind] }));
    return svg;
  }
  function artifactBadge(kind) {
    const badge = node('span', 'logs-artifact-badge');
    badge.dataset.kind = kind;
    badge.append(artifactIcon(kind, 16));
    return badge;
  }
  function artifactSize(bytes) {
    if (!isCount(bytes)) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
    return Number(bytes.toFixed(1)) + ' ' + units[i];
  }
  function artifactButton(className, text, label, action) {
    const button = node('button', className, text);
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.addEventListener('click', event => { event.stopPropagation(); action(button); });
    return button;
  }
  function artifactLinks(file) {
    const open = node('a', '', '新窗口打开'), download = node('a', '', '下载');
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    setArtifactLinks(open, download, file);
    return [open, download];
  }
  function setArtifactLinks(open, download, file) {
    open.href = file.url;
    download.href = file.downloadUrl;
    download.download = file.name;
  }
  const overflowGroups = new WeakMap();
  function artifactButtons(lane, segment, files, strip = false) {
    const group = node('div', strip ? 'logs-tl-inspector-artifacts' : 'logs-tl-artifacts');
    group.dataset.artifactGroup = JSON.stringify([strip, lane.id, null, segment?.id]);
    const limit = strip || files.length <= 4 ? 4 : 3;
    if (strip) group.append(node('span', '', '输出物 (' + files.length + ')'));
    // URLs are unique per lane even when two neighboring trays have to merge.
    const key = file => JSON.stringify([strip, lane.id, file.url]);
    files.slice(0, limit).forEach((file, index) => {
      const button = artifactButton(strip ? 'logs-tl-artifact-chip' : 'logs-tl-artifact-btn', '', '查看输出物：' + file.title,
        trigger => openArtifactPreview(lane, files, index, trigger));
      button.dataset.artifactKey = key(file);
      button.dataset.kind = file.kind;
      button.title = file.title + (file.name !== file.title ? ' (' + file.name + ')' : '');
      button.append(artifactIcon(file.kind));
      if (strip) button.append(node('span', '', file.title));
      group.append(button);
    });
    if (files.length > limit) {
      const label = '查看全部 ' + files.length + ' 项输出物';
      const more = artifactButton(strip ? 'logs-tl-inspector-more' : 'logs-tl-artifact-more',
        '+' + (files.length - limit) + (strip ? ' 查看全部' : ''), label, toggleArtifactPopover);
      more.title = label;
      more.dataset.artifactKey = group.dataset.artifactGroup;
      overflowGroups.set(more, { lane, files, hidden: files.slice(limit).map(key) });
      more.setAttribute('aria-expanded', 'false');
      group.append(more);
    }
    return group;
  }
  const artifactTracks = [];
  function trayGroup(segment, files, start, width) {
    // Include padding and borders (10px), 20px buttons and 3px gaps. Reserve
    // the full CSS max-width when the last control is a variable-width count.
    const pixels = files.length > 4 ? 112 : 10 + files.length * 20 + (files.length - 1) * 3;
    return { segment, files, start, end: Math.min(100, start + width), pixels };
  }
  function layoutArtifactTrays() {
    if (!artifactTracks.length) return;
    // All tracks share one ruler. Measure it once per resize, including zoom transitions.
    const width = artifactTracks[0].track.getBoundingClientRect().width || 320 * zoom;
    const gap = 4, focused = document.activeElement;
    for (const row of artifactTracks) {
      const { lane, track, groups } = row;
      const needed = groups.reduce((sum, group) => sum + group.pixels + gap, -gap);
      const dense = needed > width;
      if (row.dense !== dense) {
        for (const group of row.visible ?? []) group.tray.remove();
        // When separate trays cannot fit even edge to edge, the single lane
        // collection still exposes every file. The inspector stays stage-specific.
        row.visible = dense ? [trayGroup(null, lane.artifacts, groups[0].start, groups.at(-1).end - groups[0].start)] : groups;
        for (const group of row.visible) {
          group.tray = artifactButtons(lane, group.segment, group.files);
          track.append(group.tray);
        }
        row.dense = dense;
      }
      // Nudge right only as needed, reserving space for the remaining trays.
      let left = 0, remaining = dense ? row.visible[0].pixels : needed;
      for (const { tray, start, end, pixels } of row.visible) {
        const alignEnd = end > 28;
        const offset = alignEnd ? pixels : 0;
        const desired = (alignEnd ? end : start) * width / 100 - offset;
        const x = Math.max(left, Math.min(desired, width - remaining));
        tray.dataset.align = alignEnd ? 'end' : 'start';
        tray.style.left = Math.min(100, (x + offset) * 100 / width) + '%';
        left = x + pixels + gap;
        remaining -= pixels + gap;
      }
    }
    if (focused?.dataset.artifactKey != null && !focused.isConnected) restoreArtifactFocus(focused);
  }
  if (typeof ResizeObserver === 'function') new ResizeObserver(layoutArtifactTrays).observe(board);

  // These surfaces live outside the board. Polling can update the rows without
  // replacing a focused list item, changing the preview collection or refetching a file.
  let artifactPopover = null, artifactPreview = null, resumeArtifactFocus = null;
  function artifactTrigger(trigger) {
    if (trigger.isConnected) return trigger;
    const buttons = [...timeline.querySelectorAll('[data-artifact-key]')];
    const key = trigger.dataset.artifactKey;
    return buttons.find(button => button.dataset.artifactKey === key) ||
      buttons.find(button => overflowGroups.get(button)?.hidden.includes(key)) ||
      buttons.find(button => overflowGroups.get(trigger)?.hidden.includes(button.dataset.artifactKey)) ||
      buttons.find(button => button.parentElement.dataset.artifactGroup === key);
  }
  function restoreArtifactFocus(trigger) {
    // A refresh can replace a whole stage while its department still has files.
    const laneId = overflowGroups.get(trigger)?.lane.id;
    const track = laneId && artifactTracks.find(row => row.lane.id === laneId)?.track;
    (artifactTrigger(trigger) || track?.querySelector('.logs-tl-artifact-btn') ||
      board.querySelector('.logs-tl-lane-header.is-selected') || byId('logs-tl-scroll'))
      .focus({ preventScroll: true });
  }
  function closeArtifactPopover(restore = true) {
    if (!artifactPopover) return;
    const { card, trigger } = artifactPopover;
    artifactPopover = null;
    card.remove();
    const anchor = artifactTrigger(trigger);
    if (overflowGroups.has(anchor)) anchor.setAttribute('aria-expanded', 'false');
    if (restore) restoreArtifactFocus(trigger);
  }
  function syncArtifactPopover() {
    const { card, list, department, count, files: previous } = artifactPopover;
    const trigger = artifactTrigger(artifactPopover.trigger);
    const group = overflowGroups.get(trigger);
    if (!group) return closeArtifactPopover();
    const { lane, files } = group;
    artifactPopover.trigger = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    // Keep focused rows and the scroll position intact on an unchanged poll.
    if (lane.organizationName !== department.textContent || files.length !== previous.length ||
        files.some(({ url, title, size, kind }, i) => url !== previous[i].url || title !== previous[i].title ||
          size !== previous[i].size || kind !== previous[i].kind)) {
      card.setAttribute('aria-label', lane.organizationName + '的输出物');
      department.textContent = lane.organizationName;
      count.textContent = '共 ' + files.length + ' 项输出物';
      renderArtifactList(list, lane, files, trigger, previous);
      artifactPopover.files = files;
    }
    const rect = trigger.getBoundingClientRect();
    const { width, height } = card.getBoundingClientRect();
    const left = Math.min(rect.left, window.innerWidth - width - 12);
    const top = rect.bottom + 6 + height <= window.innerHeight - 12 ? rect.bottom + 6 : rect.top - height - 6;
    card.style.left = Math.max(12, left) + 'px';
    card.style.top = Math.max(12, Math.min(top, window.innerHeight - height - 12)) + 'px';
  }
  function renderArtifactList(list, lane, files, trigger, previous) {
    const focused = document.activeElement;
    const indexBefore = [...list.children].findIndex(row => row.contains(focused));
    list.replaceChildren();
    files.forEach((file, index) => {
      const row = node('li'), info = node('span', 'logs-tl-pop-info');
      const button = artifactButton('logs-tl-pop-item', '', '查看输出物：' + file.title, () => {
        closeArtifactPopover(false);
        openArtifactPreview(lane, files, index, trigger);
      });
      info.append(node('strong', '', file.title), node('small', '', [file.name, artifactSize(file.size)].filter(Boolean).join(' · ')));
      button.append(artifactBadge(file.kind), info);
      button.title = file.title;
      const download = node('a', 'logs-tl-pop-dl');
      download.href = file.downloadUrl;
      download.download = file.name;
      download.title = '下载 ' + file.name;
      download.setAttribute('aria-label', download.title);
      download.append(artifactIcon('download', 15));
      row.append(button, download);
      list.append(row);
    });
    if (indexBefore >= 0) {
      const index = files.findIndex(file => file.url === previous[indexBefore].url);
      const row = list.children[index < 0 ? Math.min(indexBefore, files.length - 1) : index];
      row.querySelector(focused.matches('a') ? 'a' : 'button').focus({ preventScroll: true });
    }
  }
  function toggleArtifactPopover(trigger) {
    const same = artifactPopover && artifactTrigger(artifactPopover.trigger) === trigger;
    closeArtifactPopover(false);
    if (same) return;
    const card = node('section', 'logs-tl-artifact-popover');
    const header = node('header'), list = node('ul'), department = node('strong'), count = node('span');
    header.append(department, count, artifactButton('logs-tl-pop-close', '×', '关闭输出物列表', () => closeArtifactPopover()));
    card.append(header, list);
    page.append(card);
    artifactPopover = { card, trigger, list, department, count, files: [] };
    syncArtifactPopover();
    list.querySelector('button').focus({ preventScroll: true });
  }
  document.addEventListener('click', event => {
    if (artifactPopover && !artifactPopover.card.contains(event.target) &&
        !artifactTrigger(artifactPopover.trigger)?.contains(event.target)) closeArtifactPopover(false);
  }, true);
  window.addEventListener('scroll', event => {
    if (artifactPopover && !artifactPopover.card.contains(event.target instanceof Node ? event.target : null)) closeArtifactPopover();
  }, true);
  window.addEventListener('resize', () => { closeArtifactPopover(); layoutArtifactTrays(); });

  // Only create known text elements. In particular, document markup never supplies
  // attributes, links, or an HTML fragment to the application document.
  function markdownInline(parent, text) {
    let offset = 0;
    for (const match of text.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)) {
      parent.append(text.slice(offset, match.index), node(match[1] ? 'code' : 'strong', '', match[1] || match[2]));
      offset = match.index + match[0].length;
    }
    parent.append(text.slice(offset));
    return parent;
  }
  function renderArtifactMarkdown(text) {
    const article = node('article', 'logs-artifact-markdown');
    const lines = text.split(/\r?\n/);
    const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
    const isTable = i => lines[i].includes('|') && lines[i + 1]?.includes('|') &&
      cells(lines[i + 1]).every(cell => /^:?-{3,}:?$/.test(cell));
    const list = /^\s*([-*+]|\d+\.)\s+(.+)$/;
    let paragraph = [];
    function flush() {
      if (paragraph.length) article.append(markdownInline(node('p'), paragraph.join('\n')));
      paragraph = [];
    }
    for (let i = 0; i < lines.length;) {
      const line = lines[i], heading = /^(#{1,4})\s+(.+)$/.exec(line), item = list.exec(line);
      if (!line.trim()) { flush(); i++; continue; }
      if (/^\s*`{3}/.test(line)) {
        flush();
        const start = ++i;
        while (i < lines.length && !/^\s*`{3}\s*$/.test(lines[i])) i++;
        const pre = node('pre');
        pre.append(node('code', '', lines.slice(start, i++).join('\n')));
        article.append(pre);
      } else if (heading) {
        flush();
        article.append(markdownInline(node('h' + heading[1].length), heading[2]));
        i++;
      } else if (item) {
        flush();
        const ordered = item[1].endsWith('.'), items = node(ordered ? 'ol' : 'ul');
        let next = item;
        while (next && next[1].endsWith('.') === ordered) {
          items.append(markdownInline(node('li'), next[2]));
          next = list.exec(lines[++i]);
        }
        article.append(items);
      } else if (/^>\s?/.test(line)) {
        flush();
        const quote = [];
        while (lines[i]?.startsWith('>')) quote.push(lines[i++].replace(/^>\s?/, ''));
        article.append(markdownInline(node('blockquote'), quote.join('\n')));
      } else if (isTable(i)) {
        flush();
        const table = node('table'), head = node('thead'), body = node('tbody');
        function row(tag, line) {
          const tr = node('tr');
          for (const cell of cells(line)) tr.append(markdownInline(node(tag), cell));
          return tr;
        }
        head.append(row('th', line));
        i += 2;
        while (lines[i]?.includes('|')) body.append(row('td', lines[i++]));
        table.append(head, body);
        article.append(table);
      } else {
        paragraph.push(line);
        i++;
      }
    }
    flush();
    return article;
  }

  const previewByteLimit = 512 * 1024, diffLineLimit = 3000;
  // Limit the read as well as the display. A cut through a multibyte character
  // leaves its incomplete prefix in the decoder, out of the preview.
  async function previewText(response, signal) {
    const limit = previewByteLimit;
    const reader = response.body?.getReader();
    let bytes, truncated = false;
    if (reader) {
      bytes = new Uint8Array(limit);
      let used = 0;
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          const size = Math.min(value.length, limit - used);
          bytes.set(value.subarray(0, size), used);
          used += size;
          if (size < value.length) {
            truncated = true;
            await reader.cancel();
            break;
          }
        }
      } finally { reader.releaseLock(); }
      bytes = bytes.subarray(0, used);
    } else {
      const blob = new Blob([await response.text()]);
      truncated = blob.size > limit;
      bytes = await blob.slice(0, limit).arrayBuffer();
    }
    return { text: new TextDecoder().decode(bytes, { stream: truncated }), truncated };
  }
  function showMarkdown(body, text) {
    const bar = node('div', 'logs-artifact-views'), content = node('div');
    const rendered = renderArtifactMarkdown(text), raw = node('pre', 'logs-artifact-code', text);
    function show(view) {
      for (const button of bar.children) button.setAttribute('aria-pressed', String(button.dataset.artifactView === view));
      content.replaceChildren(view === 'raw' ? raw : rendered);
    }
    for (const [view, label] of [['rendered', '排版'], ['raw', '原文']]) {
      const button = artifactButton('', label, label, () => show(view));
      button.dataset.artifactView = view;
      bar.append(button);
    }
    body.append(bar, content);
    show('rendered');
  }
  function needsExactJson(text) {
    // Ignore quoted strings, including escaped quotes, when inspecting numeric literals.
    const tokens = text.replace(/\\./g, '').replace(/"[^"]*"/g, '');
    if (/\d{16}|\d[eE][+-]?\d/.test(tokens)) return true;
    for (const [decimal] of tokens.matchAll(/\b\d+\.\d+/g)) {
      if (decimal.replace('.', '').replace(/^0+/, '').length >= 15) return true;
    }
    return false;
  }
  function showArtifactText(body, file, { text, truncated }) {
    const { ext } = file;
    const diff = ext === 'diff' || ext === 'patch';
    const lines = diff && text.split(/\r\n?|\n/, diffLineLimit + 1);
    const limitedLines = diff && lines.length > diffLineLimit;
    body.replaceChildren();
    if (truncated || limitedLines) {
      const limits = [truncated && '512 KB', limitedLines && diffLineLimit + ' 行'].filter(Boolean);
      const note = node('p', 'logs-artifact-note', '预览最多显示 ' + limits.join('、') + '。');
      const download = node('a', '', '下载完整文件');
      download.href = file.downloadUrl;
      download.download = file.name;
      note.append(download);
      body.append(note);
    }
    if (ext === 'md') return showMarkdown(body, text);
    const pre = node('pre', 'logs-artifact-code');
    if (diff) {
      pre.classList.add('logs-artifact-diff');
      for (const [index, line] of lines.slice(0, diffLineLimit).entries()) {
        const span = node('span', '', line);
        if (line.startsWith('@@')) span.dataset.line = 'hunk';
        else if (line.startsWith('+')) span.dataset.line = 'add';
        else if (line.startsWith('-')) span.dataset.line = 'del';
        if (index) pre.append('\n');
        pre.append(span);
      }
    } else {
      // Keep exact source digits for large identifiers and raw text whenever
      // indentation itself would push a complete file over the preview budget.
      if (ext === 'json' && !truncated && !needsExactJson(text)) {
        try {
          const pretty = JSON.stringify(JSON.parse(text), null, 2);
          if (new Blob([pretty]).size <= previewByteLimit) text = pretty;
        }
        catch { /* Keep incomplete JSON readable. */ }
      }
      pre.textContent = text;
    }
    body.append(pre);
  }

  const imageExtensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);
  const textExtensions = new Set(['md', 'json', 'diff', 'patch', 'txt', 'log', 'js', 'cjs', 'mjs', 'ts', 'tsx',
    'jsx', 'py', 'css', 'sh', 'csv', 'yaml', 'yml', 'xml']);
  async function previewContent(body, file, signal) {
    const message = node('p', 'logs-artifact-message', '正在加载输出物…');
    message.setAttribute('role', 'status');
    body.replaceChildren(message);
    body.scrollTop = 0;
    function failed() {
      if (signal.aborted) return;
      message.textContent = '暂时无法加载该输出物，可尝试下载查看';
      body.replaceChildren(message);
    }
    if (imageExtensions.has(file.ext) || file.ext === 'html' || file.ext === 'htm') {
      const image = imageExtensions.has(file.ext);
      const media = image ? node('img', 'logs-artifact-img') : node('iframe', 'logs-artifact-frame');
      if (image) media.alt = file.title;
      else {
        media.setAttribute('sandbox', 'allow-scripts');
        media.title = file.title;
      }
      media.addEventListener('error', failed, { once: true });
      media.addEventListener('load', async () => {
        if (signal.aborted) return;
        // A sandboxed frame also fires load for an HTTP error page. Check the
        // status at the authenticated route without inspecting frame contents.
        if (!image) {
          try {
            const status = await fetch(file.url, { method: 'HEAD', signal, redirect: 'error', mode: 'same-origin' });
            if (!status.ok) return failed();
          } catch { return failed(); }
        }
        message.remove();
      }, { once: true });
      signal.addEventListener('abort', () => { media.remove(); media.removeAttribute('src'); }, { once: true });
      media.src = file.url;
      const container = node('div', 'logs-artifact-media');
      container.append(message, media);
      body.replaceChildren(container);
      return;
    }
    if (!textExtensions.has(file.ext)) {
      const info = node('div', 'logs-artifact-file'), actions = node('div', 'logs-artifact-actions');
      actions.append(...artifactLinks(file));
      info.append(artifactBadge(file.kind), node('strong', '', file.name), node('p', '', '暂不支持页内直接预览此格式'), actions);
      body.replaceChildren(info);
      return;
    }
    try {
      const response = await fetch(file.url, { signal, redirect: 'error', mode: 'same-origin' });
      if (signal.aborted) return;
      if (!response.ok) return failed();
      const result = await previewText(response, signal);
      if (!signal.aborted) showArtifactText(body, file, result);
    } catch { failed(); }
  }

  function closeArtifactPreview(restore = true) {
    if (!artifactPreview) return;
    const { modal, controller, trigger } = artifactPreview;
    artifactPreview = null;
    controller.abort();
    modal.close?.();
    modal.remove();
    if (restore) restoreArtifactFocus(trigger);
  }
  function openArtifactPreview(lane, files, index, trigger) {
    const initial = validArtifact(files[index], lane.organizationId);
    if (!initial) return;
    closeArtifactPopover(false);
    closeArtifactPreview(false);
    const modal = node('dialog', 'logs-artifact-modal'), card = node('div', 'logs-artifact-card');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'logs-artifact-modal-title');
    const header = node('header', 'logs-artifact-header'), info = node('div', 'logs-artifact-info');
    const actions = node('div', 'logs-artifact-actions'), counter = node('span');
    const close = artifactButton('logs-artifact-close', '×', '关闭预览', () => closeArtifactPreview());
    const body = node('div', 'logs-artifact-body');
    if (files.length > 1) {
      const stepper = node('div', 'logs-artifact-stepper');
      const prev = artifactButton('', '‹', '上一项', () => step(-1));
      const next = artifactButton('', '›', '下一项', () => step(1));
      prev.dataset.artifactNav = 'prev';
      next.dataset.artifactNav = 'next';
      counter.setAttribute('aria-live', 'polite');
      stepper.append(prev, counter, next);
      actions.append(stepper);
    }
    const [open, download] = artifactLinks(initial);
    actions.append(open, download, close);
    header.append(info, actions);
    card.append(header, body);
    modal.append(card);
    modal.addEventListener('click', event => { if (event.target === modal) closeArtifactPreview(); });
    modal.addEventListener('cancel', event => { event.preventDefault(); closeArtifactPreview(); });
    function step(delta) {
      if (delta && files.length === 1) return;
      index = (index + delta + files.length) % files.length;
      const file = delta ? validArtifact(files[index], lane.organizationId) : initial;
      if (!file) return;
      // Links and navigation buttons keep their DOM identity. Controls in the
      // outgoing file (such as the Markdown toggle) need a new focus target.
      if (delta && !actions.contains(document.activeElement)) {
        actions.querySelector(delta < 0 ? '[data-artifact-nav="prev"]' : '[data-artifact-nav="next"]').focus({ preventScroll: true });
      }
      artifactPreview?.controller.abort();
      const controller = new AbortController();
      artifactPreview = { modal, trigger, controller, step };
      const title = node('h2', '', file.title), caption = node('div');
      title.id = 'logs-artifact-modal-title';
      title.title = file.title;
      caption.append(title, node('p', '', [lane.organizationName, file.name, artifactSize(file.size)].filter(Boolean).join(' · ')));
      info.replaceChildren(artifactBadge(file.kind), caption);
      counter.textContent = (index + 1) + ' / ' + files.length;
      if (delta) setArtifactLinks(open, download, file);
      previewContent(body, file, controller.signal);
    }
    page.append(modal);
    step(0);
    if (modal.showModal) modal.showModal();
    else modal.open = true;
    close.focus({ preventScroll: true });
  }

  const laneStatuses = new Map([['running', '执行中'], ['waiting', '等待中'], ['completed', '已完成'], ['failed', '执行失败'], ['stopped', '已停止']]);
  function laneHeader(lane) {
    const header = node('button', 'logs-tl-label logs-tl-lane-header');
    header.type = 'button';
    header.dataset.laneId = lane.id;
    header.dataset.status = lane.status;
    const depth = isCount(lane.depth) ? Math.min(5, lane.depth) : 0;
    header.style.setProperty('--depth', depth);
    if (depth > 0) header.dataset.child = 'true';
    const title = node('strong', '', lane.organizationName);
    const status = laneStatuses.get(lane.status) || '状态未知';
    const { active, waiting } = laneActiveDuration(lane);
    const activeNote = waiting > 0 && waiting > active && active > 0 ? ` · 实干 ${timelineDuration(active)}` : '';
    header.title = lane.organizationName + ' · ' + status + ' · ' + timelineDuration(lane.durationMs) + activeNote;
    const stats = node('span', 'logs-tl-lane-stats');
    stats.append(node('span', 'logs-tl-dur', timelineDuration(lane.durationMs)));
    if (waiting > 0 && waiting > active && active > 0) {
      stats.append(node('span', 'logs-tl-active-dur', '实干 ' + timelineDuration(active)));
    }
    if (lane.errorCount > 0) {
      const recovered = lane.recoveredErrorCount === lane.errorCount;
      const states = [...recoveryLabels.keys()].filter(state => lane.errorStates?.[state]);
      const item = node('span', recovered ? 'logs-tl-recovered' : 'logs-tl-unresolved',
        fmt(lane.errorCount) + (states.length === 1 ? ' ' + recoveryLabels.get(states[0]) : recovered ? ' 已恢复' : ' 待关注'));
      if (states.length === 1) item.dataset.recovery = states[0];
      stats.append(item);
    }
    header.append(title, node('span', 'sr-only', status), stats, node('span', 'logs-tl-tokens', timelineTokens(lane)));
    header.addEventListener('click', () => inspectStage(lane, preferredSegment(lane.segments)));
    return header;
  }
  const LANE_HEIGHT = 64;
  const LANE_HEIGHT_ARTIFACTS = 78;
  function timelineLane(lane, position, totalMs) {
    const row = node('div', 'logs-tl-lane'), track = node('div', 'logs-tl-track');
    collectLaneArtifacts(lane);
    const remaining = new Set(lane.artifacts), groups = [];
    const hasArtifacts = remaining.size > 0;
    const height = hasArtifacts ? LANE_HEIGHT_ARTIFACTS : LANE_HEIGHT;
    const barCenterY = hasArtifacts ? 26 : LANE_HEIGHT / 2;
    row.classList.toggle('has-artifacts', hasArtifacts);
    row.append(laneHeader(lane), track);
    // Keep every department on one compact horizontal row; never stack sequential micro-stages vertically.
    const minimum = 10 / 320 * 100;
    for (const segment of lane.segments) {
      const start = position(segment.startedAt);
      if (start == null || !Number.isFinite(segment.durationMs) || segment.durationMs < 0) continue;
      const width = totalMs > 0 ? Math.min(100 - start, segment.durationMs / totalMs * 100) : 0;
      const bar = node('button', 'logs-tl-segment');
      bar.type = 'button';
      bar.dataset.segmentId = segment.id;
      bar.dataset.laneId = lane.id;
      bar.dataset.kind = segment.kind;
      bar.dataset.state = segment.state || segment.kind;
      bar.dataset.working = String(working(segment));
      bar.dataset.widthPct = width.toFixed(3);
      bar.classList.toggle('is-active', segment.active === true);
      bar.style.left = start + '%';
      if (start > 100 - minimum) bar.style.setProperty('--remaining', 100 - start + '%');
      bar.style.width = width + '%';
      const durText = timelineDuration(segment.durationMs);
      bar.title = [lane.organizationName, segment.label, durText, segment.interrupted && '已中断',
        segment.active && (working(segment) ? '进行中' : '当前状态')].filter(Boolean).join(' · ');
      bar.setAttribute('aria-label', bar.title);
      bar.setAttribute('aria-controls', inspector.id);
      const text = node('span', 'logs-tl-seg-label', segment.label);
      const dur = node('span', 'logs-tl-seg-dur', durText);
      bar.append(text, dur);
      bar.addEventListener('click', () => inspectStage(lane, segment));
      track.append(bar);
      if (segment.artifacts.length) {
        groups.push(trayGroup(segment, segment.artifacts, start, width));
        for (const file of segment.artifacts) remaining.delete(file);
      }
      for (const error of segment.errors || []) {
        const at = position(error.at);
        if (at == null) continue;
        const dot = node('span', 'logs-tl-error-dot');
        dot.dataset.recovered = String(error.recovered);
        if (error.recoveryState) dot.dataset.recovery = error.recoveryState;
        dot.style.left = at + '%';
        dot.title = [shortClock(error.at), error.summary, recoveryLabel(error)].join(' · ');
        dot.addEventListener('click', () => bar.click());
        track.append(dot);
      }
    }
    // Measured activities have their own track. They may cross phase boundaries,
    // and an error at the same instant must not erase either interval.
    for (const interval of lane.wallClock?.intervals || []) {
      if (!['modelMs','toolMs','slotWaitMs','handoffWaitMs','waitingMaterialsMs'].includes(interval.activity)) continue;
      const duration = interval.to - interval.from;
      if (totalMs <= 0 || !isCount(duration) || !duration) continue;
      const activity = node('span', 'logs-tl-activity');
      activity.dataset.activity = interval.activity;
      activity.title = clockLabels.get(interval.activity) + ' · ' + timelineDuration(duration);
      activity.style.left = position(interval.from) + '%';
      activity.style.width = duration / totalMs * 100 + '%';
      track.append(activity);
    }
    if (remaining.size) {
      const start = position(lane.startedAt) ?? 0;
      const width = totalMs > 0 && isCount(lane.durationMs) ? lane.durationMs / totalMs * 100 : 0;
      groups.push(trayGroup(null, [...remaining], start, width));
    }
    if (groups.length) artifactTracks.push({ lane, track, groups: groups.sort((a, b) => a.start - b.start) });
    row.style.height = height + 'px';
    return { row, height, barCenterY };
  }

  function preferredSegment(segments) {
    return segments.find(segment => segment.active && working(segment)) ||
      segments.find(segment => segment.active) ||
      segments.reduce((best, segment) => !best || segment.durationMs > best.durationMs ? segment : best, null);
  }
  function stageEvents(events, errors) {
    const section = node('section'), list = node('ul');
    section.append(node('h3', '', errors ? '报错记录' : '关键进展'), list);
    for (const item of events) {
      const row = node('li'), button = node('button', 'logs-tl-event');
      button.type = 'button';
      button.append(node('time', '', shortClock(item.at)), node('span', '', errors ? item.summary : item.label));
      if (errors) {
        const tag = node('span', item.recovered ? 'logs-tl-recovered' : 'logs-tl-unresolved', recoveryLabel(item));
        if (item.recoveryState) tag.dataset.recovery = item.recoveryState;
        button.append(tag);
      }
      if (isCount(item.id) && item.id > 0) {
        button.dataset.logId = item.id;
        button.dataset.eventList = errors ? 'errors' : 'milestones';
        button.setAttribute('aria-controls', 'logs-detail');
        button.addEventListener('click', () => selectDetail(item.id));
      } else button.disabled = true;
      row.append(button);
      list.append(row);
    }
    return section;
  }
  function inspectStage(lane, segment) {
    selectedLane = lane.id;
    selectedSegment = segment?.id;
    for (const button of board.querySelectorAll('button[data-lane-id]')) {
      const selected = button.dataset.laneId === lane.id &&
        (!button.hasAttribute('data-segment-id') || button.dataset.segmentId === selectedSegment);
      button.classList.toggle('is-selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    const heading = node('div', 'logs-tl-stage-heading');
    heading.append(node('h3', '', [lane.organizationName, segment?.label].filter(Boolean).join(' · ')));
    const status = segment ? (segment.interrupted ? '已中断' : segment.active ?
      (working(segment) ? '进行中' : segment.state === 'idle' ? '空闲' : '等待中') :
      segment.endedAt ? '已结束' : '状态未知') : laneStatuses.get(lane.status);
    heading.append(node('span', '', timelineDuration((segment || lane).durationMs)), node('span', '', status));
    inspector.replaceChildren(heading);
    if (lane.segments.length > 1) {
      const strip = node('div', 'logs-tl-stage-strip');
      strip.setAttribute('role', 'group');
      strip.setAttribute('aria-label', '切换该部门阶段');
      for (const item of lane.segments) {
        const pill = node('button', 'logs-tl-stage-pill');
        pill.type = 'button';
        pill.dataset.stagePick = item.id;
        pill.dataset.stageKind = item.kind;
        const activePill = item.id === segment?.id;
        pill.classList.toggle('is-selected', activePill);
        pill.setAttribute('aria-pressed', String(activePill));
        pill.textContent = `${item.label} ${timelineDuration(item.durationMs)}`;
        pill.addEventListener('click', () => {
          inspectStage(lane, item);
          [...inspector.querySelectorAll('[data-stage-pick]')].find(btn => btn.dataset.stagePick === item.id)?.focus?.({ preventScroll: true });
        });
        strip.append(pill);
      }
      inspector.append(strip);
    }
    if (segment) {
      const details = [];
      if (isCount(segment.stepCount)) details.push(fmt(segment.stepCount) + ' 步');
      if (isCount(segment.toolCallCount)) details.push('调用工具 ' + fmt(segment.toolCallCount) + ' 次');
      for (const [label, ms] of [['模型思考', segment.modelMs], ['工具执行', segment.toolMs]]) {
        if (Number.isFinite(ms) && ms >= 0) details.push(label + ' ' + timelineDuration(ms));
      }
      if (segment.inferredEnd) details.push('缺少结束记录，按最近能确认的时间计算');
      for (const key of ['slotWaitMs','handoffWaitMs','waitingMaterialsMs']) {
        const start = Date.parse(segment.startedAt), end = Date.parse(segment.endedAt);
        const ms = lane.wallClock?.intervals?.reduce((sum, interval) =>
          interval.activity === key ? sum + Math.max(0, Math.min(end, interval.to) - Math.max(start, interval.from)) : sum, 0);
        if (ms) details.push(clockLabels.get(key) + ' ' + timelineDuration(ms));
      }
      details.push(timelineTokens(segment, { segment: true }));
      if (segment.missingUsageRequests > 0) details.push(fmt(segment.missingUsageRequests) + ' 次请求未提供用量');
      inspector.append(node('p', 'logs-tl-facts', details.join(' · ')));
      if (lane.organizationId) {
        const jump = node('button', 'logs-trace-link', '查看该环节详细日志 →');
        jump.type = 'button';
        jump.dataset.stageLogs = segment.id;
        jump.addEventListener('click', () => {
          const role = working(segment) && ['jarvis', 'router', 'worker'].includes(segment.role) ? segment.role : '';
          setSelectValue('logs-organization-filter', lane.organizationId);
          setSelectValue('logs-role', role);
          filters.organization = lane.organizationId;
          filters.role = role;
          changeMode('key');
          byId('logs-open-timeline').focus();
        });
        heading.append(jump);
      }
    }
    const summary = segment?.summary || lane.currentAction;
    if (summary) inspector.append(node('p', 'logs-tl-summary', summary));
    const files = segment && lane.segments.length ? segment.artifacts : lane.artifacts;
    if (files.length) inspector.append(artifactButtons(lane, segment, files, true));
    const records = node('div', 'logs-tl-records');
    if (segment?.milestones?.length) records.append(stageEvents(segment.milestones, false));
    if (segment?.errors?.length) records.append(stageEvents(segment.errors, true));
    if (records.childElementCount) inspector.append(records);
    inspector.hidden = false;
    reconcileDetail();
  }

  function resetTimeline() {
    resumeArtifactFocus = null;
    artifactTracks.length = 0;
    closeArtifactPopover(false);
    closeArtifactPreview(false);
    timelineData = selectedLane = selectedSegment = null;
    for (const element of [board, inspector, byId('logs-tl-health')]) element.replaceChildren();
    for (const id of ['logs-tl-health', 'logs-tl-toolbar', 'logs-tl-scroll', 'logs-tl-message', 'logs-tl-inspector']) byId(id).hidden = true;
    updateZoom(1);
  }
  function renderTimeline(data) {
    const { lanes, handoffs, totalDurationMs: ms } = data;
    const start = Date.parse(data.startedAt);
    const position = at => {
      const offset = (typeof at === 'number' ? at : Date.parse(at)) - start;
      if (!Number.isFinite(offset)) return null;
      return ms > 0 ? Math.max(0, Math.min(100, offset / ms * 100)) : 0;
    };
    const scroller = byId('logs-tl-scroll'), scrollLeft = scroller.scrollLeft;
    const focused = document.activeElement;
    const rows = node('div', 'logs-tl-rows'), centers = new Map();
    artifactTracks.length = 0;
    let y = 0;
    for (const lane of lanes) {
      const { row, height, barCenterY } = timelineLane(lane, position, ms);
      centers.set(lane.id, y + barCenterY);
      y += height;
      rows.append(row);
    }
    rows.append(handoffArrows(handoffs, centers, position));
    renderDiagnosis(data);
    board.replaceChildren(timelineRuler(data), rows);
    syncSegmentLabelVisibility();
    byId('logs-tl-toolbar').hidden = scroller.hidden = !lanes.length;
    layoutArtifactTrays();
    const message = byId('logs-tl-message');
    message.hidden = Boolean(lanes.length);
    message.textContent = '这条任务还没有部门执行记录。';
    inspector.hidden = true;
    if (lanes.length) {
      let lane = lanes.find(item => item.id === selectedLane);
      let segment;
      if (lane) {
        segment = lane.segments.find(item => item.id === selectedSegment) || preferredSegment(lane.segments);
      } else {
        segment = preferredSegment(lanes.flatMap(item => item.segments));
        lane = lanes.find(item => item.segments.includes(segment)) || lanes[0];
      }
      inspectStage(lane, segment);
    } else {
      inspector.replaceChildren();
      if (selectedId !== null) clearDetail();
    }
    if (focused?.dataset.artifactKey != null) {
      restoreArtifactFocus(focused);
    } else if (focused && !focused.isConnected) {
      const { laneId, segmentId, logId, eventList, stageLogs, stagePick } = focused.dataset;
      const restored = [...timeline.querySelectorAll('button')].find(({ dataset }) => {
        if (laneId != null) return dataset.laneId === laneId && dataset.segmentId === segmentId;
        if (stagePick != null) return dataset.stagePick === stagePick;
        if (logId != null) return dataset.logId === logId && dataset.eventList === eventList;
        return stageLogs != null && dataset.stageLogs === stageLogs;
      });
      restored?.focus({ preventScroll: true });
    }
    scroller.scrollLeft = scrollLeft;
    if (artifactPopover) syncArtifactPopover();
    timelineData = data;
  }

  function validTraceId(trace) {
    return typeof trace === 'string' && trace.length > 0 && trace.length <= 500 &&
      !/[\s\u0000-\u001f\u007f\ufffd]/u.test(trace);
  }
  function recentTrace() {
    const candidates = traces.filter(trace => validTraceId(trace.traceId));
    const running = candidates.filter(trace => trace.status === 'running');
    const latest = trace => Date.parse(trace.latestAt || trace.updatedAt || trace.startedAt) || 0;
    return (running.length ? running : candidates).reduce((best, trace) =>
      !best || latest(trace) > latest(best) ? trace : best, null)?.traceId || '';
  }
  async function loadTimeline(request) {
    // Reuse the list request sequence so a later trace, mode change or page exit wins.
    const current = () => request === listRequest && visible() && timelineMode();
    if (loaded) {
      // Keep the task picker live, including when the first task appears on an empty page.
      const metadata = await client().api('/api/logs?mode=key&limit=1');
      if (!current()) return;
      if (Array.isArray(metadata.traces)) traces = metadata.traces;
      if (!filters.trace) filters.trace = recentTrace();
      renderTraces();
    }
    const message = byId('logs-tl-message');
    if (!validTraceId(filters.trace)) {
      message.textContent = '选一条任务，就能看到各部门的并行时间轴和哪里受阻了。';
      message.hidden = false;
      loaded = true;
      return;
    }
    if (!timelineData) {
      message.textContent = '正在读取执行图…';
      message.hidden = false;
    }
    const data = await client().api('/api/logs/timeline?trace=' + encodeURIComponent(filters.trace));
    if (!current()) return;
    if (!data || data.traceId !== filters.trace || !data.health || !Array.isArray(data.lanes) ||
        !Array.isArray(data.handoffs) || !isCount(data.totalDurationMs) || !Number.isFinite(Date.parse(data.startedAt)) ||
        data.lanes.some(lane => !lane?.id || !Array.isArray(lane.segments))) {
      throw new Error('执行图记录不完整，请重试。');
    }
    renderTimeline(data);
    renderCoverage(data.coverage);
    loaded = true;
  }

  async function loadList({ older = false, restoreId = null } = {}) {
    if (!ready || !supported || !visible() || older && (loading || nextCursor === null)) return;
    clearTimeout(timer);
    const before = older ? nextCursor : null;
    const detailAtStart = detailRequest;
    // Appending a usage page keeps the current query and its in-flight detail refresh.
    const request = usageMode() && before !== null ? listRequest : ++listRequest;
    loading = true; loadingMore = older; listError = ''; renderControls();
    try {
      if (timelineMode()) {
        await loadTimeline(request);
        return;
      }
      if (usageMode()) {
        await loadUsage(request, before);
        return;
      }
      const query = new URLSearchParams({ limit: '50' });
      if (before !== null) query.set('before', String(before));
      for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
      const value = pageData(await client().api('/api/logs?' + query));
      if (request !== listRequest || !visible()) return;
      items = [...new Map((older ? [...items, ...value.items] : value.items).map(item => [item.id, item])).values()];
      nextCursor = value.nextCursor; total = value.total;
      rawTotal = Number.isSafeInteger(value.rawTotal) ? value.rawTotal : total;
      foldedCount = Number.isSafeInteger(value.foldedCount) ? value.foldedCount : 0;
      supportsModes = Boolean(value.supportsModes);
      if (Array.isArray(value.traces)) traces = value.traces;
      pipeline = Array.isArray(value.pipeline) ? value.pipeline : [];
      pipelineTrace = filters.trace;
      loaded = true; historyLoaded = older;
      for (const item of value.items) {
        if (item.role && !roles.has(item.role)) roles.set(item.role, item.role);
        if (item.level && !levels.has(item.level)) levels.set(item.level, item.level);
      }
      options(byId('logs-role'), roles, '全部角色'); options(byId('logs-level'), levels, '全部级别');
      const organizations = new Map((Array.isArray(value.organizations) ? value.organizations : []).map(item => [item.id, item.name]));
      options(byId('logs-organization-filter'), organizations, '全部组织');
      reconcileDetail();
      renderCoverage(value.coverage); renderTraces(); renderHandoffRail(); renderList();
    } catch (error) {
      if (request !== listRequest || !visible()) return;
      if (usageMode() && before !== null && error.status === 409) {
        nextCursor = null;
        return loadList();
      }
      if (timelineMode()) {
        byId('logs-tl-message').hidden = true;
        listError = timelineData ? '执行图更新失败，当前显示上次读取的记录。' : '暂时无法读取执行图，请重试。';
      } else listError = error.message || '暂时无法读取运行日志，请重试。';
    } finally {
      if (request === listRequest) {
        loading = false;
        if (!listError && detailAtStart === detailRequest) restoreDetail(restoreId);
        renderControls(); schedule();
      }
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
  function relatedWorkTraces(record) {
    const works = typeof record.organizationId === 'string' && Array.isArray(record.refs?.relatedWorkRefs)
      ? record.refs.relatedWorkRefs.filter(work => typeof work === 'string' && work) : [];
    const related = Array.isArray(record.relatedTraces) ? record.relatedTraces : [];
    return [...new Set([...works.map(work => `work:${record.organizationId}:${work}`), ...related])];
  }
  function renderReadable() {
    const sections = [], detail = selectedDetail?.detail;
    const add = (title, value, format = readableValue) => {
      if (!hasReadableValue(value)) return;
      const section = node('section', 'logs-readable-section'); section.append(node('h3', '', title), format(value)); sections.push(section);
    };
    const usage = selectedDetail?.modelUsage;
    if (usage) {
      const meta = node('div', 'logs-event-meta');
      appendModelUsage(meta, usage);
      const source = [stageLabels.get(usage.stage), usage.model].filter(Boolean).join(' · ');
      if (source) meta.append(node('span', '', source));
      sections.push(meta);
    }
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
      else if (type === 'assistant/message') {
        add('输出', data.message?.content, messageContent);
        if (!usage || verifiedTokens(usage) !== null) add('用量', data.usage);
      } else if (type === 'tool/call') {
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
    const related = selectedDetail ? relatedWorkTraces(selectedDetail) : [];
    byId('logs-related-work').hidden = !related.length;
    byId('logs-related-work').replaceChildren(...(related.length ? [node('h3', '', '关联任务'), ...related.map(trace => {
      const work = trace.split(':').at(-1);
      const button = node('button', 'action secondary', `查看任务流程 · ${work}`); button.type = 'button';
      button.dataset.workRef = work; button.dataset.workTrace = trace; return button;
    })] : []));
  }
  function detailItems() {
    if (timelineMode()) {
      const ids = new Set([...inspector.querySelectorAll('[data-log-id]')].map(button => Number(button.dataset.logId)));
      return [...ids].map(id => ({ id }));
    }
    return usageMode() ? items.filter(item => item.id != null) : computeVisibleItems();
  }
  function hasProjectedToolName(record) {
    // Only the list derives the tool name and title from the current pairing.
    return record && selectedRow?.event === 'tool/result' && selectedRow.refs?.sessionId && selectedRow.refs?.callId &&
      selectedRow.refs.toolName !== record.refs?.toolName;
  }
  function detailTitle(record) {
    return hasProjectedToolName(record) ? selectedRow.title : record?.title;
  }
  function refsKey(refs) {
    return JSON.stringify(refs ?? {}, (_, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
  }
  function matchesMetadata(row, record) {
    // Only the event list is guaranteed to include the paired call. Keep the
    // pairing used for this read separate from the original JSON we export.
    const refs = hasProjectedToolName(record) ? { ...record.refs, toolName: selectedRow.refs.toolName } : record.refs;
    return row.level === record.level && row.traceId === record.traceId && row.recoveryState === record.recoveryState &&
      row.title === detailTitle(record) && row.summary === record.summary &&
      pairedCallId(row) === (pairedCallId(record) ?? pairedCallId(selectedRow)) && refsKey(row.refs) === refsKey(refs);
  }
  const detailTrace = () => drill?.scope.trace ?? filters.trace;
  const traceWorkRef = trace => /^work:[^:]+:(.+)$/.exec(trace)?.[1];
  function matchesDrillWork(record, workRef) {
    // Relinking changes the trace but can leave the original references intact.
    const linked = traceWorkRef(record.traceId);
    if (linked) return linked === workRef;
    return record.refs?.workRef === workRef || relatedWorkTraces(record).some(trace => traceWorkRef(trace) === workRef);
  }
  function matchesSelection(record) {
    const trace = detailTrace();
    if (!record || selectedId === null || record.id !== selectedId || selectedTrace !== trace) return false;
    const row = detailItems().find(item => item.id === selectedId);
    if (!row || row.traceId && row.traceId !== record.traceId) return false;
    // An indexed shared request may have a different primary trace. Check the
    // current owner-qualified memberships again on export, including revocation.
    const works = usageMode() && Array.isArray(record.usageWorkTraces) ? record.usageWorkTraces : null;
    if (drill?.scope.workRef) {
      const { workRef, workOrganizationId } = drill.scope;
      const workTrace = drill.scope.trace ?? `work:${workOrganizationId}:${workRef}`;
      if (works ? !works.includes(workTrace) : !matchesDrillWork(record, workRef)) return false;
    }
    if (works && trace.startsWith('work:')) return works.includes(trace);
    if (!trace || record.traceId === trace) return true;
    // A linked turn or ticket can belong to this trace. Another work trace
    // cannot be verified by an old timeline button or usage row.
    if ((timelineMode() || usageMode()) && trace.startsWith('work:')) {
      if (!validTraceId(record.traceId) || record.traceId.startsWith('work:')) return false;
      if (timelineMode()) return Array.isArray(record.relatedTraces) && record.relatedTraces.includes(trace);
    }
    return relatedWorkTraces(record).includes(trace) ||
      Boolean(record.organizationId && record.refs?.ticketId &&
        trace === `ticket:${record.organizationId}:${record.refs.ticketId}`);
  }
  const pendingQuery = () => byId('logs-query').value.trim() !== filters.q;
  function canExportDetail() {
    return visible() && !detailLoading && detailRefreshRequest !== detailRequest && !detailError &&
      !pendingQuery() && matchesSelection(selectedDetail) &&
      (timelineMode() || usageMode() || matchesMetadata(selectedRow, selectedDetail));
  }
  function rejectDetail() {
    selectedDetail = selectedPairedCall = null;
    detailError = drill?.scope.workRef ? '这条记录不再属于当前工单，请刷新用量。' : '这条记录与当前流程不符，请刷新日志。';
    if (!detailLoading) renderDetail();
  }
  function restoreDetail(id) {
    // selectDetail checks membership in the current view before reading the event again.
    if (id !== null && selectedId === null) selectDetail(id, { focusDetail: false });
  }
  function reconcileDetail() {
    if (selectedId === null) return;
    const row = detailItems().find(item => item.id === selectedId);
    if (!row) return clearDetail();
    if (!timelineMode() && !usageMode() && !matchesMetadata(row, selectedDetail || selectedRow)) {
      // Supersede an in-flight read too, even if the event ID stayed the same.
      return selectDetail(selectedId, { focusDetail: false });
    }
    if (selectedDetail && !matchesSelection(selectedDetail)) return rejectDetail();
    syncDetailNavigation();
  }
  function syncDetailNavigation() {
    const visibleItems = detailItems();
    const prevBtn = byId('logs-prev-detail'), nextBtn = byId('logs-next-detail');
    const idx = visibleItems.findIndex(item => item.id === selectedId);
    if (prevBtn && nextBtn) {
      prevBtn.hidden = selectedId === null;
      nextBtn.hidden = selectedId === null;
      prevBtn.disabled = idx <= 0;
      nextBtn.disabled = idx < 0 || idx >= visibleItems.length - 1;
    }
  }
  function renderDetail() {
    const selected = selectedDetail || (detailError ? null : selectedRow);
    byId('logs-body')?.classList.toggle('has-detail', selectedId !== null);
    byId('logs-detail-title').textContent = displayTitle(selected, detailTitle(selected)) || '事件详情';
    byId('logs-close-detail').hidden = selectedId === null;
    syncDetailNavigation();
    byId('logs-detail-status').hidden = !!selectedDetail && !selectedDetail.detail?.omitted && !detailLoading && !detailError;
    byId('logs-detail-status').textContent = detailLoading ? '正在读取记录详情…' : detailError || (selectedDetail?.detail?.omitted ? '这条记录的详情未完整保存，原因如下。' : '选择一条事件，查看记录详情。');
    byId('logs-detail-status').classList.toggle('error', !!detailError);
    byId('logs-detail-summary').hidden = !selectedDetail;
    byId('logs-detail-summary').textContent = displaySummary(selectedDetail) || '';
    byId('logs-detail-meta').hidden = !selectedDetail;
    byId('logs-detail-actions').hidden = selectedId === null;
    byId('logs-show-trace').hidden = !selectedDetail?.traceId;
    byId('logs-detail-retry').hidden = !detailError;
    byId('logs-export').disabled = !canExportDetail();
    byId('logs-detail-raw').hidden = !selectedDetail;
    byId('logs-detail-data').textContent = selectedDetail ? JSON.stringify(selectedDetail, null, 2) : '';
    const fields = selectedDetail ? [['时间', dateText(selectedDetail.at)], ['组织', selectedDetail.organizationName || selectedDetail.organizationId || '系统'],
      ['角色', roles.get(selectedDetail.role) || selectedDetail.role], ['级别', levels.get(selectedDetail.level) || selectedDetail.level]] : [];
    if (recoveryLabels.has(selectedDetail?.recoveryState)) fields.push(['处理情况', recoveryLabel(selectedDetail)]);
    const attribution = selectedDetail?.refs?.attribution;
    if (selectedDetail?.attributionBucket === 'unattributed') fields.push(['归属', allocationLabels.get('unattributed')]);
    if (attribution) {
      for (const [label, value] of [['工单', attribution.workRef], ['任务', attribution.ticketId], ['分工', attribution.assignmentId]]) {
        if (value) fields.push([label, value]);
      }
    }
    byId('logs-detail-meta').replaceChildren(...fields.flatMap(([name, value]) => [node('dt', '', name), node('dd', '', value)]));
    const note = selectedDetail ? [historyLabel(selectedDetail), selectedDetail.detail?.timeBasis === 'observed-fallback' ? '来源未提供发生时间，按采集时间显示' : ''].filter(Boolean).join(' · ') : '';
    byId('logs-record-note').hidden = !note; byId('logs-record-note').textContent = note;
    renderReadable();
  }
  async function readDetail(id) {
    const value = await client().api('/api/logs/' + id);
    if (!value || value.id !== id || !Object.hasOwn(value, 'detail')) throw new Error('日志详情暂不可用，请重试。');
    return value;
  }
  async function refreshLinkedDetail(request) {
    const id = selectedId;
    if (id === null || !detailItems().some(item => item.id === id)) return;
    if (detailLoading) {
      pendingUsageDetailRefresh = true;
      return;
    }
    // A queued read and a newer list refresh can overlap for the same record.
    const read = ++detailRequest;
    const current = () => request === listRequest && read === detailRequest && id === selectedId && visible();
    detailRefreshRequest = read;
    byId('logs-export').disabled = true;
    try {
      const value = await readDetail(id);
      if (!current()) return;
      if (!matchesSelection(value)) return rejectDetail();
      if (!detailError && JSON.stringify(value) === JSON.stringify(selectedDetail)) return selectedDetail;
      selectedDetail = value;
      detailError = '';
    } catch (error) {
      if (!current()) return;
      detailError = selectedDetail ? '详情更新失败，当前显示上次读取的记录。' : error.message || '暂时无法读取事件详情，请重试。';
    } finally {
      if (detailRefreshRequest === read) {
        detailRefreshRequest = null;
        byId('logs-export').disabled = !canExportDetail();
      }
    }
    renderDetail();
    if (!detailError) return selectedDetail;
  }
  async function selectDetail(id, { focusDetail = true } = {}) {
    if (!supported || !visible()) return;
    const listItem = detailItems().find(item => item.id === id);
    if (!listItem) return;
    const request = ++detailRequest;
    const current = () => request === detailRequest && selectedId === id && selectedTrace === detailTrace() && visible();
    pendingUsageDetailRefresh = false;
    const pairedId = pairedCallId(listItem);
    if (id !== selectedId) byId('logs-detail-raw').open = false;
    selectedRow = listItem;
    selectedTrace = detailTrace();
    selectedId = id; selectedDetail = null; selectedPairedCall = null; detailLoading = true; detailError = '';
    renderList(); renderDetail();
    if (focusDetail && window.matchMedia?.('(max-width:720px)').matches) {
      byId('logs-detail-title').focus({ preventScroll: true });
      byId('logs-detail').scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion:reduce)').matches ? 'auto' : 'smooth' });
    }
    try {
      const [value, pairedValue] = await Promise.all([
        readDetail(id),
        pairedId ? client().api('/api/logs/' + pairedId).catch(() => null) : Promise.resolve(null),
      ]);
      if (!current()) return;
      if (!matchesSelection(value)) return rejectDetail();
      if (!timelineMode() && !usageMode() && !matchesMetadata(listItem, value)) {
        throw new Error('这条记录与列表不一致，请刷新日志。');
      }
      selectedDetail = value;
      selectedPairedCall = pairedValue && pairedValue.id === pairedId && Object.hasOwn(pairedValue, 'detail') ? pairedValue : null;
    } catch (error) {
      if (current()) detailError = error.message || '暂时无法读取事件详情，请重试。';
    } finally {
      if (current()) {
        detailLoading = false;
        renderDetail();
        if (pendingUsageDetailRefresh) {
          pendingUsageDetailRefresh = false;
          if (usageMode() && visible()) await refreshLinkedDetail(listRequest);
        }
      }
    }
  }
  function clearDetail() {
    detailRequest++; selectedId = null; selectedDetail = null; selectedPairedCall = null; detailLoading = false; detailError = '';
    selectedRow = null;
    selectedTrace = '';
    pendingUsageDetailRefresh = false;
    renderDetail();
  }
  function closeDetailDrawer() {
    const previous = selectedId;
    clearDetail();
    renderList();
    const owner = timelineMode() ? inspector : byId('logs-list');
    [...owner.querySelectorAll('[data-log-id]')].find(button => button.dataset.logId === String(previous))?.focus();
  }
  function stepDetail(delta) {
    const visibleItems = detailItems();
    if (!visibleItems.length) return;
    const idx = visibleItems.findIndex(item => item.id === selectedId);
    if (usageMode() && idx < 0) return;
    const targetIdx = idx < 0 ? 0 : Math.min(Math.max(idx + delta, 0), visibleItems.length - 1);
    const target = visibleItems[targetIdx];
    if (target && target.id !== selectedId) {
      selectDetail(target.id, { focusDetail: false });
      (timelineMode() ? inspector : byId('logs-list')).querySelector(`[data-log-id="${target.id}"]`)?.scrollIntoView?.({ block: 'nearest' });
    }
  }
  function resetFilterPage({ restoreId = null } = {}) {
    if (timelineMode()) resetTimeline();
    if (selectedId !== null) clearDetail();
    historyLoaded = false; items = []; total = 0; rawTotal = 0; foldedCount = 0; loaded = false; nextCursor = null;
    usageSummary = null; statsVersion = null;
    if (filters.trace !== pipelineTrace) { pipeline = []; pipelineTrace = ''; }
    renderTraces(); renderHandoffRail(); renderList(); loadList({ restoreId });
  }
  function openRequests(item) {
    const { scope } = item;
    if (!scope) return;
    const { title, context } = usageTitle(item);
    drill = { scope, groupBy: groupBy.value, stage: stage.value, minTokens,
      sort: sort.value, allocation: allocation.value, q: filters.q, role: filters.role, level: filters.level };
    const scopeLabel = byId('logs-usage-scope');
    scopeLabel.textContent = [title, context].filter(Boolean).join(' · ');
    scopeLabel.title = scopeLabel.textContent;
    groupBy.value = 'request';
    if (scope.stage) stage.value = scope.stage;
    // A group's threshold must not exclude its smaller individual requests.
    setThreshold('');
    resetFilterPage();
    byId('logs-usage-back').focus();
  }
  function showTrace(trace, { enteringTimeline = false, restoreId = null } = {}) {
    if (trace !== '' && !validTraceId(trace)) {
      listError = '这条任务的流程编号无效，请选择其他任务。';
      renderControls();
      return;
    }
    clearTimeout(searchTimer);
    leaveDrill();
    if (trace !== filters.trace) clearDetail();
    if (timelineMode() && !trace && !enteringTimeline) {
      resetTimeline();
      filters.mode = 'key';
    }
    if (routeTrace(location.hash) && routeTrace(location.hash) !== trace) {
      history.replaceState(null, '', trace ? '#logs?trace=' + encodeURIComponent(trace) : '#logs');
    }
    filters.trace = trace;
    for (const key of ['q', 'organization', 'role', 'level']) filters[key] = '';
    for (const id of ['logs-query', 'logs-organization-filter', 'logs-role', 'logs-level']) byId(id).value = '';
    syncQuickChips();
    resetFilterPage({ restoreId });
  }
  function routeTrace(hash) {
    if (!hash.startsWith('#logs?')) return '';
    const params = new URLSearchParams(hash.slice(6)), value = params.get('trace');
    return params.size === 1 && validTraceId(value) ? value : '';
  }
  function applyFilters() {
    clearTimeout(searchTimer);
    const organization = byId('logs-organization-filter').value;
    if (organization !== filters.organization) leaveDrill();
    if (usageMode()) {
      clearTimeout(thresholdTimer);
      const value = readThreshold();
      if (value !== null) minTokens = value;
    }
    filters.q = byId('logs-query').value.trim();
    filters.organization = organization;
    filters.role = byId('logs-role').value; filters.level = byId('logs-level').value;
    syncQuickChips();
    resetFilterPage({ restoreId: !usageMode() && selectedTrace === filters.trace ? selectedDetail?.id : null });
  }
  function suspendReads() {
    if (!active) resumeArtifactFocus = null;
    else if (timelineMode()) {
      const focused = document.activeElement;
      resumeArtifactFocus ??= artifactPreview?.trigger ?? artifactPopover?.trigger ??
        (focused?.dataset.artifactKey != null ? focused : null);
    }
    closeArtifactPopover(false);
    closeArtifactPreview(false);
    clearTimeout(timer);
    clearTimeout(searchTimer);
    clearTimeout(thresholdTimer);
    listRequest++;
    loading = loadingMore = false;
    if (detailLoading || !active && selectedId !== null) {
      clearDetail();
      renderList();
    } else {
      detailRequest++;
      byId('logs-export').disabled = true;
    }
  }
  function updateVisibility({ refresh = true, restoreId = null } = {}) {
    clearTimeout(timer);
    if (!visible()) { suspendReads(); return; }
    if (resumeArtifactFocus) {
      restoreArtifactFocus(resumeArtifactFocus);
      resumeArtifactFocus = null;
    }
    const limit = usageMode() ? readThreshold() : null;
    if (pendingQuery() || limit !== null && limit !== minTokens) {
      applyFilters();
      return;
    }
    byId('logs-export').disabled = !canExportDetail();
    if (ready && supported && !loading && (!loaded || refresh && automatic && !historyLoaded)) loadList({ restoreId });
    else { restoreDetail(restoreId); schedule(); }
  }

  byId('logs-filters').addEventListener('submit', event => { event.preventDefault(); applyFilters(); });
  groupBy.addEventListener('change', () => {
    const nextGroup = groupBy.value;
    leaveDrill();
    groupBy.value = nextGroup;
    applyFilters();
  });
  for (const select of [sort, stage]) select.addEventListener('change', applyFilters);
  allocation.addEventListener('change', () => {
    if (!drill && allocation.value) groupBy.value = 'request';
    applyFilters();
  });
  function applyThreshold() {
    clearTimeout(thresholdTimer);
    const value = readThreshold();
    if (value !== null && value !== minTokens && usageMode()) applyFilters();
  }
  // Number inputs can silently strip letters from pasted text before `input`.
  // Reject that edit as a whole. Let the native field keep signs and decimal
  // points while typing so readThreshold can reject the full invalid number.
  threshold.addEventListener('beforeinput', event => {
    if (!event.data || !event.cancelable || !/[^0-9.eE+-]/.test(event.data)) return;
    event.preventDefault();
    clearTimeout(thresholdTimer);
    byId('logs-usage-validation').hidden = false;
    threshold.setAttribute('aria-invalid', 'true');
  });
  threshold.addEventListener('input', () => {
    clearTimeout(thresholdTimer);
    if (readThreshold() !== null) thresholdTimer = setTimeout(applyThreshold, 250);
  });
  threshold.addEventListener('change', applyThreshold);
  usageForm.addEventListener('submit', event => { event.preventDefault(); applyThreshold(); });
  usageForm.addEventListener('click', event => {
    const preset = event.target.closest('[data-min-tokens]');
    if (!preset) return;
    threshold.value = preset.dataset.minTokens;
    applyThreshold();
  });
  byId('logs-usage-back').addEventListener('click', () => {
    if (!drill) return;
    sort.value = drill.sort;
    allocation.value = drill.allocation;
    byId('logs-query').value = drill.q;
    setSelectValue('logs-role', drill.role);
    setSelectValue('logs-level', drill.level);
    leaveDrill();
    applyFilters();
    groupBy.focus({ preventScroll: true });
  });
  for (const id of ['logs-organization-filter', 'logs-role', 'logs-level']) byId(id).addEventListener('change', applyFilters);
  byId('logs-query').addEventListener('search', () => { if (pendingQuery()) applyFilters(); });
  byId('logs-query').addEventListener('input', () => {
    clearTimeout(searchTimer);
    byId('logs-export').disabled = !canExportDetail();
    if (pendingQuery()) searchTimer = setTimeout(() => { if (visible()) applyFilters(); }, 250);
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
    if (timelineMode()) {
      clearDetail();
      resetTimeline();
    }
    if (usageMode() || mode === 'usage') {
      if (selectedId !== null) clearDetail();
      clearTimeout(thresholdTimer);
      leaveDrill();
    }
    filters.mode = mode;
    if (timelineMode()) {
      if (historyLoaded || loading) {
        historyLoaded = loading = false;
        byId('logs-refresh').disabled = false;
        byId('logs-refresh').textContent = '刷新';
        renderRefreshState();
      }
      if (!filters.trace) traceFilterTab = 'all';
      showTrace(filters.trace || recentTrace(), { enteringTimeline: true });
      return;
    }
    syncQuickChips();
    resetFilterPage({ restoreId: selectedDetail?.id });
  }
  byId('logs-mode-switch')?.addEventListener('click', event => {
    const button = event.target.closest('button');
    changeMode(button?.dataset.mode || button?.dataset.logMode);
  });
  byId('logs-open-timeline').addEventListener('click', () => {
    changeMode('timeline');
    byId('logs-mode-switch').querySelector('[data-mode="timeline"]').focus({ preventScroll: true });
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
    showTrace(nextTrace);
  });
  byId('logs-handoff-rail')?.addEventListener('click', event => {
    const pill = event.target.closest('[data-pipeline-org]');
    if (!pill) return;
    const targetOrg = pill.dataset.pipelineOrg || '';
    const nextOrg = filters.organization === targetOrg ? '' : targetOrg;
    if (!nextOrg) leaveDrill();
    setSelectValue('logs-organization-filter', nextOrg);
    applyFilters();
  });
  byId('logs-toggle-sidebar')?.addEventListener('click', () => {
    sidebarCollapsed = !sidebarCollapsed;
    renderControls();
  });
  byId('logs-refresh').addEventListener('click', () => {
    if (pendingQuery()) return applyFilters();
    historyLoaded = false;
    loadList();
  });
  byId('logs-retry').addEventListener('click', () => loadList());
  byId('logs-more').addEventListener('click', () => loadList({ older: true }));
  byId('logs-toggle-refresh').addEventListener('click', () => { automatic = !automatic; renderRefreshState(); schedule(); });
  byId('logs-list').addEventListener('click', event => {
    const button = event.target.closest('[data-log-id]');
    if (button) { selectDetail(Number(button.dataset.logId)); return; }
    if (usageMode() && groupBy.value !== 'request') {
      const key = event.target.closest('[data-usage-key]')?.dataset.usageKey;
      const item = items.find(row => String(row.key) === key);
      if (item) openRequests(item);
    }
  });
  byId('logs-detail-retry').addEventListener('click', () => { if (selectedId !== null) selectDetail(selectedId); });
  byId('logs-close-detail').addEventListener('click', closeDetailDrawer);
  byId('logs-prev-detail')?.addEventListener('click', () => stepDetail(-1));
  byId('logs-next-detail')?.addEventListener('click', () => stepDetail(1));
  byId('logs-show-trace').addEventListener('click', () => {
    if (!selectedDetail?.traceId) return;
    const ownTrace = !filters.trace || filters.trace === selectedDetail.traceId;
    showTrace(selectedDetail.traceId, { restoreId: ownTrace ? selectedId : null });
  });
  byId('logs-related-work').addEventListener('click', event => {
    const trace = event.target.closest('[data-work-ref]')?.dataset.workTrace;
    if (trace) showTrace(trace);
  });
  function clearTrace() {
    if (routeTrace(location.hash)) history.replaceState(null, '', '#logs');
    leaveDrill();
    if (timelineMode()) { showTrace(''); return; }
    filters.trace = '';
    applyFilters();
  }
  byId('logs-clear-trace').addEventListener('click', clearTrace);
  byId('logs-export').addEventListener('click', async () => {
    if (selectedDetail && !matchesSelection(selectedDetail)) return rejectDetail();
    if (!canExportDetail()) return;
    if ((detailTrace() || drill?.scope.workRef) && (timelineMode() || usageMode())) {
      // The event can move to a different task while its detail is open.
      const verified = await refreshLinkedDetail(listRequest);
      if (verified !== selectedDetail || !canExportDetail()) return;
    }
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
    if (artifactPreview || artifactPopover) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (artifactPreview) closeArtifactPreview();
        else closeArtifactPopover();
      } else if (artifactPreview && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault();
        artifactPreview.step(event.key === 'ArrowLeft' ? -1 : 1);
      }
      return;
    }
    const tag = document.activeElement?.tagName;
    const inField = tag && ['INPUT', 'SELECT', 'TEXTAREA'].includes(tag);
    if (event.key === '/' && !timelineMode() && !inField && !event.metaKey && !event.ctrlKey) {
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
  document.addEventListener('visibilitychange', () => updateVisibility());
  const visibilityObserver = new MutationObserver(() => updateVisibility({ refresh: false }));
  visibilityObserver.observe(page, { attributes: true, attributeFilter: ['hidden'] });
  if (frame) visibilityObserver.observe(frame, { attributes: true, attributeFilter: ['hidden'] });

  // The settings router is the sole owner of accepted navigation and draft guards.
  window.operationLogsUI = {
    isRoute: hash => hash === '#logs' || Boolean(routeTrace(hash)),
    enter(returnRoute) {
      // The sidebar selects a trace without changing the URL. Coming back
      // through the navigation rail should not silently expand that scope.
      const resumeUsage = !active && usageMode() && location.hash === '#logs';
      active = true;
      const restoreId = resumeDetailId;
      resumeDetailId = null;
      const logsOrg = byId('logs-organization');
      if (logsOrg) logsOrg.href = typeof returnRoute === 'string' && returnRoute.startsWith('#settings') ? returnRoute : '#settings/organization';
      const trace = resumeUsage ? filters.trace : routeTrace(location.hash);
      if (trace !== filters.trace) {
        if (trace) showTrace(trace);
        else clearTrace();
        return;
      }
      updateVisibility({ restoreId }); renderControls();
    },
    leave() {
      if (active) resumeDetailId = selectedDetail?.id ?? null;
      active = false;
      suspendReads();
    },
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
