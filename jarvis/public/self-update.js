(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const entry = byId('self-update-open');
  if (!entry) return;
  const menu = byId('conversation-menu'), banner = byId('self-update-banner');
  const badge = byId('self-update-menu-badge'), dot = byId('self-update-rail-dot');
  const composer = byId('input'), draftKey = 'superjarvis:self-update-draft';
  const steps = [
    ['draining', '等待任务完成', '当前任务结束后，服务会自动重启。'],
    ['stopping', '停止当前服务', '正在停止当前服务，请稍候。'],
    ['backing_up', '备份数据', '正在备份对话和任务记录。'],
    ['switching', '切换版本', '正在切换版本，请稍候。'],
    ['starting', '启动新版本', '正在启动服务。'],
    ['verifying', '检查健康状态', '正在检查服务能否正常使用。'],
    ['rolling_back', '恢复上一版本', '新版本启动检查未通过，正在恢复上一版本。'],
  ];
  // Both verification and releasing the running services belong to the
  // same visible health check. Keep the actual phase in the summary.
  function stepIndex(phase) {
    const step = phase === 'releasing' ? 'verifying' : phase === 'queued' ? 'draining' : phase;
    return steps.findIndex(([name]) => name === step);
  }
  const waiting = phase => phase === 'draining' || phase === 'queued';
  const restarting = phase => stepIndex(phase) > 0;
  const active = phase => waiting(phase) || restarting(phase);
  const txId = tx => tx?.transactionId ?? tx?.id ?? tx?.txId;
  const resultId = result => result?.resultId ?? result?.id;
  const rolledBack = '新版本启动检查未通过，已自动恢复到上一版本';
  const rollbackRestored = '退回上一版本未通过启动检查，已自动恢复原版本';
  const refreshMessage = '服务已切换到新版本，刷新页面即可使用最新界面';
  const rollbackRefresh = '服务已切换版本，刷新页面即可使用对应界面';
  const legacyStabilityMs = 15_000;
  const receivedEvents = new Set();
  let summary = {}, view, dialog, scroll, viewer, backTo, refreshButton, closeButton;
  let channel, lastSync = 0, muted, notice, problem, confirmRelease, restoreBackup = false;
  let busyChanged = false, sessionNotice;
  let request, pollTimer, deadlineTimer, reloadTimer, reconnectAt = null, watching;
  const phase = () => summary.activePhase;
  const result = () => {
    const value = summary.lastResult;
    if (value && !value.dismissed && !value.dismissedAt) return value;
  };
  const mismatch = () => jarvis.initialReleaseId && summary.currentReleaseId &&
    summary.currentReleaseId !== jarvis.initialReleaseId;
  const legacyPage = () => notice === 'legacy' || notice === 'unconfirmed';
  const needsRecovery = () => summary.needsRecovery === true || view?.needsRecovery === true ||
    summary.lastResult?.needsRecovery === true || view?.lastResult?.needsRecovery === true;
  const canChangeVersion = () => !watching && !active(phase()) && !mismatch() && !problem && !notice && !needsRecovery();

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }
  function group(className, ...children) {
    const el = node('div', className);
    el.append(...children);
    return el;
  }
  function button(text, click, className) {
    const el = node('button', className, text);
    el.type = 'button';
    el.addEventListener('click', click);
    return el;
  }
  function actions(...buttons) { return group('su-actions', ...buttons); }
  function details(label, text) {
    const el = node('details');
    el.append(node('summary', '', label), node('pre', '', text));
    return el;
  }
  function parseTime(value) {
    if (typeof value === 'string' ? !value.trim() : !Number.isFinite(value)) return null;
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
  }
  function parseReleaseTime(entry) {
    return parseTime(entry.createdAt) ?? parseTime(entry.stagedAt);
  }
  function date(value) {
    if (value == null) return '';
    const time = new Date(value);
    return Number.isFinite(time.getTime()) ? time.toLocaleString('zh-CN', { hour12: false }) : '';
  }
  function metadata(release, current) {
    const commit = release.commit ?? release.commitHash;
    const time = date(current ? parseTime(release.appliedAt) : parseReleaseTime(release));
    return node('div', 'su-meta', [
      release.title && release.releaseId, commit && '提交 ' + String(commit).slice(0, 8),
      time && (current ? '启用于 ' : '创建于 ') + time,
    ].filter(Boolean).join(' · '));
  }

  // Store only the composer. Settings and credential values must never be copied.
  function saveDraft() {
    const text = composer.value;
    try {
      if (text) sessionStorage.setItem(draftKey, text);
      else sessionStorage.removeItem(draftKey);
      return true;
    } catch { return !text; }
  }
  function forgetDraft() {
    try { sessionStorage.removeItem(draftKey); } catch { /* Storage is optional. */ }
  }
  function restoreDraft() {
    try {
      const text = sessionStorage.getItem(draftKey);
      if (text && !composer.value) {
        composer.value = text;
        composer.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (text) forgetDraft();
    } catch { /* Storage can be unavailable in a private window. */ }
  }
  // The sidebar removes its form when switching tabs. Project Hub tracks its
  // own drafts, including selections that have been changed back to defaults.
  let sidebarDraft = false;
  function watchDrafts() {
    document.addEventListener('click', ({ target }) => {
      const id = target.closest?.('button')?.id;
      if (id === 'pm-tab-ops') sidebarDraft ||= !!(byId('pm-create-project-form') || byId('pm-edit-project-form'));
      if (id === 'pm-tab-projects') sidebarDraft = false;
    }, true);
  }
  function hasEdits() {
    const pm = window.jarvisProjectsMatters;
    if (jarvis.hasReplyEdits?.() || pm?.isSheetOpen?.() || pm?.isSaving?.() || sidebarDraft) return true;
    if (window.projectHubUI?.isActive?.() !== false &&
        ['ph-inline-title', 'ph-inbox-inline-title', 'ph-inbox-inline-next'].some(id => byId(id)?.value.trim())) return true;
    // A collapsed tag picker can still carry a selection that the text draft cannot restore.
    if (jarvis.contextTags?.getSelectedIds?.()?.length) return true;
    if (document.querySelector([
      '#settings-unsaved:not([hidden])', '#basic-save:enabled', '#settings-save:enabled', '#cap-save:enabled',
      'dialog[open]:not(#self-update-dialog) form:not([hidden])',
      '#pm-sheet-overlay:not([hidden])', '#pm-sheet:not([hidden])', '#pm-create-project-form',
      '#pm-edit-project-form', '.pm-edit-strip',
      '#context-tags-modal:not([hidden])', '#context-tags-library:not([hidden])',
      '#context-tags-attached:not([hidden]) .ct-chip',
      '#composer-context-strip:not([hidden]) :is(.pm-ctx-pill, .composer-ctx-pill, .context-tag-chip)',
      '.reply-context:not([hidden])', '#reply-context:not([hidden])',
    ].join(','))) return true;
    return [window.compositionUI, window.jarvisPromptsUI, window.projectHubUI,
      typeof capabilitiesUI === 'undefined' ? null : capabilitiesUI]
      .some(editor => editor?.isDirty?.() || editor?.isBusy?.());
  }
  function protect() {
    const saved = saveDraft();
    if (hasEdits()) return 'edits';
    if (!saved) return 'draft';
  }
  function reload(login = false) {
    clearTimeout(reloadTimer);
    const reason = protect();
    // A version without the update UI may not know how to read our saved draft.
    if (legacyPage() && (reason || composer.value)) {
      render();
      return;
    }
    if (reason) {
      if (login) {
        problem.text = '当前编辑已保留。请在新标签页登录，再回到这里重新检查。';
        window.open('/', '_blank', 'noopener');
      } else if (problem) {
        problem.text = reason === 'edits' ? '已保留当前编辑。请先保存，再刷新页面。你也可以重新检查权限。' :
          '无法保存消息草稿，请先复制草稿并清空输入框，再刷新页面。';
      } else {
        notice = reason;
      }
      render();
      return;
    }
    if (login) location.assign('/');
    else location.reload();
  }

  function showShot(thumbnail) {
    backTo = thumbnail;
    const back = button('返回版本详情', hideShot, 'su-link');
    viewer.replaceChildren(back, thumbnail.querySelector('img').cloneNode());
    viewer.hidden = false;
    scroll.hidden = refreshButton.hidden = true;
    back.focus();
  }
  function hideShot() {
    viewer.hidden = true;
    viewer.replaceChildren();
    scroll.hidden = refreshButton.hidden = false;
    (backTo?.isConnected ? backTo : closeButton).focus();
    backTo = null;
  }
  function resetConfirm() {
    confirmRelease = undefined;
    restoreBackup = false;
  }
  function leaveConfirm() {
    resetConfirm();
    render();
    scroll?.querySelector('.su-rollback')?.focus();
  }
  function currentSection() {
    const section = node('section'), current = view.current;
    const row = group('su-row', node('h3', '', '当前版本'));
    section.append(row, node('strong', '', current?.title || current?.releaseId || summary.currentReleaseId || '版本信息暂时不可用'));
    if (current) section.append(metadata(current, true));
    const previous = view.previous;
    if (!previous?.releaseId || !canChangeVersion()) return section;
    if (confirmRelease !== previous.releaseId) {
      row.append(button('退回上一版本', () => {
        confirmRelease = previous.releaseId;
        render();
        scroll.querySelector('.su-confirm input').focus();
      }, 'su-rollback'));
      return section;
    }
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.checked = restoreBackup;
    checkbox.addEventListener('change', () => { restoreBackup = checkbox.checked; });
    const label = node('label');
    label.append(checkbox, '同时恢复升级前的数据备份（会覆盖升级后的改动）');
    const wait = view.busy.hasBlockingWork;
    const confirm = button('确认退回', () => submit('rollback', {
      releaseId: previous.releaseId, restoreBackup: checkbox.checked,
      ...(wait ? { mode: 'drain' } : { mode: 'immediate', confirmBusy: false }),
    }), 'su-primary');
    section.append(group('su-confirm', node('strong', '', '退回到 ' + (previous.title || previous.releaseId) + '？'),
      node('p', '', '默认保留升级后的对话和任务记录，只切回上一版本代码。' +
        (wait ? '当前任务完成后再退回并重启。' : '确认后会重启服务。')),
      label, actions(confirm, button('取消', leaveConfirm))));
    return section;
  }

  function busySection() {
    const busy = view.busy, section = node('section');
    section.append(group('su-row', node('h3', '', '当前运行情况'),
      node('span', 'su-meta', busy.checkedAt ? '检查时间 ' + date(busy.checkedAt) : '')));
    if (!busy.hasBlockingWork) {
      const ready = canChangeVersion() && visibleStaged(view.staged, view.current)
        .some(release => canApplyReleaseFromWeb(release, view.current));
      section.append(node('span', 'su-pill su-good', ready ?
        '当前没有正在执行的任务，可以直接升级' : '当前没有正在执行的任务'));
    } else {
      const box = group('su-note su-warn', node('strong', '', busy.chatActive ? '贾维斯正在回复消息' : '当前没有正在回复的消息'));
      if (busy.summary) box.append(node('p', '', busy.summary));
      const list = node('ul');
      for (const org of busy.organizations ?? []) {
        if (!org.blocking && !org.activeWorkers && !org.activeShells) continue;
        const line = node('li');
        line.append(node('strong', '', org.name), ' · ' + (org.summary || '正在执行任务'));
        list.append(line);
      }
      if (list.childElementCount) box.append(list);
      if (busy.activeShellCount > 0) box.append(node('p', 'su-alert',
        '有命令正在执行，如果立即升级可能会中断当前步骤，重启后需要你确认才能继续'));
      section.append(box);
    }
    if (busy.waitingHumanCount > 0) section.append(node('div', 'su-meta',
      '另有 ' + busy.waitingHumanCount + ' 项等待你回复的任务，升级重启后会自动保留'));
    return section;
  }
  const requiredChecks = {
    typecheck: '类型检查', build: '构建编译', plainLanguage: '文案规范', smoke: '隔离启动检查',
  };
  function checkResult(key, check) {
    const status = check?.passed ?? check?.ok ?? check?.status ?? check;
    if (status === true || status === 'passed') return { passed: true, text: '通过' };
    if (status === false || status === 'failed') return { blocked: true, text: '未通过' };
    const required = Object.hasOwn(requiredChecks, key);
    if (status === 'skipped' || status === 'unavailable') return { blocked: required, text: '未执行' };
    return { blocked: required && status === 'pending', text: '待确认' };
  }
  function checkPills(checks) {
    const pills = group('su-checks');
    for (const [key, label] of Object.entries(requiredChecks)) {
      const { passed, blocked, text } = checkResult(key, checks?.[key]);
      pills.append(node('span', 'su-pill' + (passed ? ' su-good' : blocked ? ' su-bad' : ''), label + text));
    }
    return pills;
  }
  function hasStagedBaseline(entry) {
    return typeof entry.stagedFromReleaseId === 'string' && entry.stagedFromReleaseId.trim() !== '';
  }
  function visibleStaged(staged, current) {
    return staged.filter(entry => {
      if (!entry?.releaseId || entry.releaseId === current?.releaseId) return false;
      return !current?.releaseId || !hasStagedBaseline(entry) || entry.stagedFromReleaseId === current.releaseId;
    });
  }
  function webApplyProblem(release, current) {
    // Older services may still send expired packages without their original baseline.
    const appliedTime = parseTime(current?.appliedAt), stagedTime = parseReleaseTime(release);
    if (!hasStagedBaseline(release) && stagedTime !== null && appliedTime !== null && stagedTime <= appliedTime) {
      return '这个版本可能已经过期，请重新检查可用版本。';
    }
    if (release.requiresUpdaterBootstrap) {
      return '这个版本无法从网页切换，点升级会在启动这一步失败。请在终端用新版的升级命令完成这次切换。';
    }
    if (Object.entries(release.checks ?? {}).some(([key, check]) => checkResult(key, check).blocked)) {
      return '请等研发部门完成并通过所有检查后再升级。';
    }
  }
  function canApplyReleaseFromWeb(release, current) {
    return !webApplyProblem(release, current);
  }
  function releaseCard(release, latest) {
    const stagedTime = parseReleaseTime(release), appliedTime = parseTime(view.current?.appliedAt);
    const showLatest = latest && (appliedTime === null || (stagedTime !== null && stagedTime > appliedTime));
    const card = node('article', 'su-release' + (showLatest ? ' su-latest' : ''));
    const title = group('su-row', node('h4', '', release.title || release.releaseId));
    if (showLatest) title.append(node('span', 'su-pill', '最新版本'));
    card.append(title, node('p', '', release.summary), metadata(release, false));
    const files = release.changedFiles ?? [];
    const count = '改动了 ' + (release.changedFileCount ?? files.length) + ' 个文件';
    card.append(files.length ? details(count, files.map(item => item.path ?? item).join('\n')) : node('div', 'su-meta', count));
    card.append(checkPills(release.checks));
    const shots = group('su-shots');
    for (const shot of release.screenshots ?? []) {
      const file = typeof shot === 'string' ? shot : shot.file ?? shot.filename;
      if (!file) continue;
      const image = node('img');
      image.src = jarvis.url('/api/self-update/assets/' + encodeURIComponent(release.releaseId) + '/' + encodeURIComponent(file));
      image.alt = shot.caption || shot.title || '版本截图 ' + (shots.childElementCount + 1);
      const thumb = button('', () => showShot(thumb));
      thumb.setAttribute('aria-label', '放大查看' + image.alt);
      thumb.append(image);
      shots.append(thumb);
    }
    if (shots.childElementCount) card.append(shots);
    if (!confirmRelease && canChangeVersion()) {
      const apply = options => submit('apply', { releaseId: release.releaseId, ...options });
      const reason = webApplyProblem(release, view.current);
      if (reason) card.append(node('p', 'su-alert', reason));
      else card.append(view.busy.hasBlockingWork ? actions(
        button('等当前任务完成后自动升级', () => apply({ mode: 'drain' }), 'su-primary'),
        button('立即暂停并升级', () => apply({ mode: 'immediate', confirmBusy: true }))) :
        actions(button('立即升级并重启', () => apply({ mode: 'immediate', confirmBusy: false }), 'su-primary')));
    }
    return card;
  }
  function stagedSection() {
    const section = node('section');
    section.append(node('h3', '', '待确认的新版本'));
    const releases = visibleStaged(view.staged, view.current);
    // New services return the last registered package first, even after a clock change.
    if (view.stagedOrder !== 'registration') {
      releases.sort((a, b) => (parseReleaseTime(b) ?? -Infinity) - (parseReleaseTime(a) ?? -Infinity));
    }
    if (!releases.length) section.append(node('p', 'su-meta', '目前没有待确认的新版本。当研发部门完成代码修改并通过打包检查后，新版本会出现在这里。'));
    releases.forEach((release, i) => section.append(releaseCard(release, i === 0)));
    return section;
  }

  function stepName(phase, rollback) {
    if (phase === 'recovering') return '恢复检查';
    if (rollback && phase === 'starting') return '启动上一版本';
    if (rollback && phase === 'rolling_back') return '恢复原版本';
    return steps[stepIndex(phase)]?.[1];
  }
  function progressSection() {
    const section = node('section'), list = node('ol', 'su-steps');
    const rollback = watching?.action === 'rollback';
    const checkingRollback = rollback && waiting(phase()) && reconnectAt !== null;
    const index = stepIndex(checkingRollback ? 'verifying' : phase());
    section.append(node('h3', '', rollback ? '正在退回上一版本' : '正在升级'));
    for (const [i, [name]] of steps.entries()) {
      if (name === 'rolling_back' && phase() !== name) continue;
      const done = i < index && phase() !== 'rolling_back' && !checkingRollback;
      const step = node('li', done ? 'su-done' : '', stepName(name, rollback));
      if (i === index) step.setAttribute('aria-current', 'step');
      list.append(step);
    }
    const immediate = waiting(phase()) && view?.transaction?.mode === 'immediate';
    const detail = checkingRollback ? '正在检查先前版本能否持续响应。' :
      rollback && phase() === 'rolling_back' ? '退回过程检查未通过，正在恢复原版本。' :
      !watching?.action && phase() === 'rolling_back' ? '正在恢复原来运行的版本。' :
      phase() === 'releasing' ? '正在恢复数据访问和各部门的工作，请稍候。' :
      immediate ? '已选择立即重启，正在准备停止服务。' : view?.transaction?.detail || steps[index]?.[2];
    section.append(list, node('p', 'su-meta', detail));
    if (watching?.protection === 'edits') section.append(node('p', 'su-meta', '你还有未保存的修改，重启后会先保留这个页面。'));
    if (watching?.protection === 'draft') section.append(node('p', 'su-alert', '暂时无法保存消息草稿，请先复制草稿再刷新。'));
    if (waiting(phase()) && !problem && reconnectAt === null && summary.activeTxId) {
      const transactionId = summary.activeTxId;
      const controls = actions(button(rollback ? '取消退回' : '取消升级', () => submit('cancel', { transactionId })));
      if (!immediate) controls.append(button(rollback ? '不等了，立即退回' : '不等了，立即升级',
        () => submit('switch-mode', { transactionId, mode: 'immediate', confirmBusy: true }), 'su-primary'));
      section.append(controls);
    }
    return section;
  }

  function status() {
    if (problem) return problem;
    if (request?.syncing) return { key: 'connecting', text: '服务已重新启动，正在重新连接…' };
    if (reconnectAt !== null) {
      const seconds = Math.floor((Date.now() - reconnectAt) / 1000);
      return { key: 'restart', text: '正在重启服务，请稍候…（已等待 ' + seconds + ' 秒）' };
    }
    if (waiting(phase()) && view?.transaction?.mode === 'immediate') return { key: 'immediate', text: '正在准备重启服务，请稍候。' };
    if (waiting(phase())) return { key: 'waiting', text: view?.transaction?.action === 'rollback' ?
      '正在等待当前任务完成，随后会自动退回上一版本。' : '正在等待当前任务完成，随后会自动升级。' };
    const last = result();
    const done = last?.status === 'completed';
    const action = last?.action === 'rollback' ? '退回' : '升级';
    if (needsRecovery()) return { key: 'recovery', warn: true, retry: true,
      text: '上次更新中断，还无法确认版本和数据是否已恢复。请先检查服务、日志和备份，完成恢复后再重新检查。' };
    if (notice === 'edits') return { key: notice, text: (done ? action + '已完成，' : '') + '保存完当前内容后点击刷新即可加载新界面', refresh: true };
    if (notice === 'draft') return { key: notice, text: '无法保存消息草稿，请先复制草稿并清空输入框，再刷新页面。', refresh: true, warn: true };
    if (notice === 'auto') return { key: notice, text: action + '已完成，即将刷新页面。', refresh: true, good: true };
    if (legacyPage()) {
      const message = notice === 'legacy' ? '先前版本已恢复响应，刷新页面即可重新打开；如后台仍在收尾，请稍候片刻' :
        '服务已重新启动，暂时无法确认当前版本。请刷新页面查看工作台';
      const reminder = composer.value ? '。旧版可能无法恢复消息草稿，请先复制草稿并清空输入框。' :
        hasEdits() ? '。请先保存当前内容再刷新。' : '';
      return { key: notice, text: message + reminder, refresh: true };
    }
    if (last?.status === 'rolled_back' || notice === 'rolled_back' || notice === 'rollbackRestored') {
      const restored = last?.action === 'rollback' || notice === 'rollbackRestored';
      return { key: 'rolled_back', text: restored ? rollbackRestored : rolledBack, warn: true, refresh: true };
    }
    if (sessionNotice && !mismatch() && (!last || last.status === 'failed')) return sessionNotice;
    if (last?.status === 'failed') return { key: 'failed', warn: true, text: action + '未完成，请查看原因。' };
    if (last?.status === 'recovered') return { key: 'recovered', good: true,
      text: '已完成异常恢复检查，服务已恢复正常', refresh: mismatch() };
    if (mismatch() || notice === 'refresh' || notice === 'rollbackRefresh') {
      const rollback = notice === 'rollbackRefresh' || last?.action === 'rollback';
      return { key: 'refresh', text: rollback ? rollbackRefresh : refreshMessage, refresh: true };
    }
    if (done) return { key: 'completed', text: last.action === 'rollback' ? '已退回上一版本' : '已升级到新版本', good: true };
    if (last?.status === 'cancelled') return { key: 'cancelled', text: '已取消' + action };
  }

  function statusControls(info, inDialog) {
    const controls = actions();
    if (info.login) controls.append(button('重新打开工作台', () => reload(true), 'su-primary'));
    if (info.refresh) controls.append(button(info.key === 'auto' ? '立即刷新' : '刷新页面', () => reload(), 'su-primary'));
    if (info.login || info.retry) controls.append(button('重新检查', retry));
    const last = !watching && result();
    if (!inDialog && (!info.refresh || last) && !info.login) controls.append(button('查看详情', open));
    if (last && resultId(last) && !problem && info.key !== 'auto') {
      controls.append(button('知道了', () => submit('dismiss-result', { resultId: resultId(last) }), 'su-link'));
    } else if (!inDialog && info.key !== 'auto') {
      const hide = button('×', () => { muted = banner.dataset.key; banner.hidden = true; });
      hide.setAttribute('aria-label', '关闭提示');
      controls.append(hide);
    }
    return controls;
  }
  function statusBox(info) {
    const box = group('su-note ' + tone(info), node('strong', '', info.text));
    box.setAttribute('role', 'status');
    const last = !watching && result();
    if (last) {
      if (last.status === 'failed' || last.status === 'rolled_back' || last.needsRecovery) {
        const tx = view?.transaction;
        const related = tx && txId(tx) === (last.txId ?? resultId(last)) ? tx : null;
        const rollback = last.action === 'rollback';
        const failed = [last.failedPhase, last.failurePhase, last.interruptedPhase, last.phase,
          related?.failedPhase, related?.interruptedPhase].map(name => stepName(name, rollback)).find(Boolean);
        const observed = stepName(last.observedStep, rollback);
        if (failed) box.append(node('p', '', '在「' + failed + '」这一步出了问题。'));
        else if (observed) box.append(node('p', '', '出错前最后看到的步骤是「' + observed + '」。'));
        else box.append(node('p', '', '服务没有记录具体在哪一步出错。'));
        if (last.restoredReleaseId) box.append(node('p', '', (needsRecovery() ?
          '恢复记录中的版本为 ' : '已恢复到版本 ') + last.restoredReleaseId));
      }
      const text = [last.error, last.logTail, last.logs, last.details].flat().filter(Boolean).join('\n');
      if (text) box.append(details('查看原因和日志', text));
    }
    const controls = statusControls(info, true);
    if (controls.childElementCount) box.append(controls);
    return box;
  }
  function tone(info) { return info.warn ? 'su-warn' : info.good ? 'su-good' : ''; }
  function renderRail(info) {
    entry.hidden = summary.available !== true;
    if (!entry.hidden) menu.hidden = false;
    const count = summary.pendingCount;
    badge.textContent = active(phase()) ? '进行中' : count > 0 ? String(count) : result() ? '有新消息' : '';
    dot.hidden = badge.hidden = entry.hidden || !badge.textContent;
    const key = info && [info.key, summary.activeTxId, summary.currentReleaseId, resultId(result())].join('/');
    banner.hidden = entry.hidden || !info || key === muted || !!problem?.local;
    if (banner.hidden) return;
    if (banner.dataset.key !== key) {
      banner.dataset.key = key;
      banner.className = tone(info);
      banner.replaceChildren(node('span', '', info.text), statusControls(info, false));
    } else if (banner.firstChild.textContent !== info.text) banner.firstChild.textContent = info.text;
  }
  function render() {
    const info = status();
    renderRail(info);
    if (dialog) {
      const focus = scroll.contains(document.activeElement) ? document.activeElement : null;
      const children = [];
      if (busyChanged && view?.busy.hasBlockingWork && canChangeVersion()) {
        const warning = node('p', 'su-note su-warn', '刚刚有部门开始处理任务，请重新确认是等任务完成还是立即暂停升级。');
        warning.setAttribute('role', 'status');
        children.push(warning);
      }
      if (info) children.push(statusBox(info));
      if (active(phase())) children.push(progressSection());
      if (view && !problem) {
        children.push(currentSection());
        if (reconnectAt === null && !restarting(phase())) children.push(busySection());
        if (!watching && !active(phase())) children.push(stagedSection());
      } else if (!info) children.push(node('p', 'su-meta', '正在检查版本和任务…'));
      scroll.replaceChildren(...children);
      if (focus && !scroll.hidden) {
        const target = [...scroll.querySelectorAll('button')].find(btn => btn.textContent === focus.textContent);
        (target || closeButton).focus({ preventScroll: true });
      }
      refreshButton.disabled = !!request || reconnectAt !== null;
      refreshButton.hidden = !viewer.hidden || legacyPage();
    }
    if (request?.write || request?.syncing) setWriting(true);
  }
  function setWriting(value) {
    for (const el of document.querySelectorAll('#self-update-banner button, #self-update-dialog button:not(.su-close), #self-update-dialog input')) {
      el.disabled = value;
    }
  }

  // Reads may be replaced by a newer read or a user action. Never replay a write
  // after a dropped connection: the server may already have accepted it.
  function stopRequest() {
    if (!request) return;
    if (request.write || request.syncing) setWriting(false);
    clearTimeout(request.timeout);
    request.controller.abort();
    request = undefined;
  }
  function begin(write) {
    stopRequest();
    clearTimeout(pollTimer);
    const controller = new AbortController();
    request = { write, controller, timeout: setTimeout(() => controller.abort(), 15000) };
    if (write) setWriting(true);
    if (dialog) refreshButton.disabled = true;
    return request;
  }
  function finish(op) {
    if (op !== request) return;
    clearTimeout(op.timeout);
    request = undefined;
    if (op.write || op.syncing) setWriting(false);
    render();
    if (watching && !problem) schedule();
  }
  function schedule(delay = 1200) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => read(reconnectAt === null ? 'detail' : 'health'), delay);
  }
  function stopReconnect() {
    clearTimeout(deadlineTimer);
    if (watching) watching.legacyProbe = undefined;
    reconnectAt = null;
  }
  function legacyStable(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === watching.beforePid) {
      watching.legacyProbe = undefined;
      return false;
    }
    const now = Date.now();
    if (watching.legacyProbe?.pid !== pid) {
      watching.legacyProbe = { pid, since: now, checks: 0 };
    }
    const probe = watching.legacyProbe;
    probe.checks++;
    return probe.checks >= 3 && now - probe.since >= legacyStabilityMs;
  }
  function reconnect() {
    if (reconnectAt !== null) return;
    reconnectAt = Date.now();
    saveDraft();
    deadlineTimer = setTimeout(() => {
      stopRequest();
      clearTimeout(pollTimer);
      stopReconnect();
      problem = { key: 'timeout', text: '已等待 90 秒，暂时还无法确认服务是否恢复。请稍后重新检查。', retry: true, warn: true };
      render();
    }, 90000);
  }
  function monitor(transaction, submission) {
    const id = txId(transaction);
    summary.activeTxId = id;
    summary.activePhase = transaction.phase;
    if (!watching || (watching.id && watching.id !== id)) watching = { previous: resultId(result()) };
    watching.id = id;
    if (submission) Object.assign(watching, submission);
    watching.beforePid = transaction.creatorPid ?? watching.beforePid ?? jarvis.state?.pid;
    watching.action = transaction.action ?? watching.action;
    watching.fromReleaseId = transaction.fromReleaseId ?? watching.fromReleaseId ?? summary.currentReleaseId;
    watching.target = transaction.targetReleaseId ?? watching.target;
    if (transaction.phase !== 'rolling_back') watching.lastStep = transaction.phase;
    clearTimeout(reloadTimer);
    notice = undefined;
    sessionNotice = undefined;
    resetConfirm();
    if (restarting(phase())) reconnect();
    else stopReconnect();
  }
  function clearWatch() {
    stopReconnect();
    clearTimeout(pollTimer);
    watching = undefined;
    summary.activePhase = summary.activeTxId = null;
  }
  function setSummary(value) {
    summary = { ...value };
    const detailPhase = active(view?.transaction?.phase) ? view.transaction.phase : null;
    const sameList = view && view.current?.releaseId === summary.currentReleaseId &&
      detailPhase === (summary.activePhase ?? null) && view.staged.length === summary.pendingCount;
    if (sameList) summary.pendingCount = visibleStaged(view.staged, view.current).length;
    const recoveryEnded = (view?.needsRecovery || view?.lastResult?.needsRecovery) &&
      (summary.needsRecovery === false || summary.lastResult?.status === 'recovered');
    if (!dialog && !sameList) view = undefined;
    else if (!dialog && recoveryEnded) view = { ...view, needsRecovery: false, lastResult: summary.lastResult };
    if (summary.lastResult?.status === 'recovered' || needsRecovery()) {
      clearTimeout(reloadTimer);
      notice = undefined;
    }
    lastSync = Date.now();
    if (summary.available !== true) {
      clearWatch();
      clearTimeout(reloadTimer);
      close();
      view = undefined;
      return;
    }
    if (active(phase())) {
      monitor({ id: summary.activeTxId, phase: phase() });
      schedule(waiting(phase()) ? 0 : 1200);
    }
  }
  function authError() {
    clearWatch();
    clearTimeout(reloadTimer);
    problem = { key: 'login', text: '登录已过期，请重新打开工作台。', login: true, warn: true };
  }
  function onError(error, action, submission) {
    if (error.status === 401) return authError();
    if (error.status === 403) {
      stopReconnect();
      problem = { key: 'forbidden', text: '当前页面无法执行此操作。请刷新页面，并确认你有系统升级权限。', warn: true, refresh: true, retry: true };
      return;
    }
    if (action === 'dismiss-result') {
      problem = { key: 'dismiss', text: '暂时无法关闭升级提示，请重新检查后再试。', retry: true, warn: true };
      return;
    }
    if ((watching || submission) && (!error.status || error.status === 503)) {
      watching ??= { previous: resultId(result()), ...submission };
      reconnect();
      return;
    }
    if (submission && !watching) forgetDraft();
    stopReconnect();
    problem = { key: 'error', retry: true, warn: true, local: !watching && !action,
      text: error.status === 409 && error.code === 'SELF_UPDATE_NEEDS_BOOTSTRAP'
        ? '这个版本无法从网页切换，点升级会在启动这一步失败。请在终端用新版的升级命令完成这次切换。' :
        action === 'apply' && error.status === 404 ? '找不到这个待更新版本，升级未开始。请重新检查可用版本。' :
        error.status === 409 ? '升级状态已改变，请重新检查后再操作。' :
        action ? '还无法确认操作是否成功，请重新检查。' : '暂时无法读取升级信息，请稍后重试。' };
  }

  // A restarted server issues a new CSRF token. Preserve the rest of the working
  // state, in particular the user's settings and the live conversation.
  async function syncSession(signal) {
    const state = await jarvis.api('/api/state', 'GET', undefined, signal);
    if (!signal.aborted) {
      if (state?.csrf) {
        // Invalidate chat reads that started before or during this refresh.
        jarvis.sessionEpoch = (jarvis.sessionEpoch || 0) + 1;
        jarvis.state.csrf = state.csrf;
      }
      if (typeof state?.selfUpdate?.needsRecovery === 'boolean') summary.needsRecovery = state.selfUpdate.needsRecovery;
    }
    return state?.selfUpdate;
  }
  function broadcast(event) {
    if (!channel || receivedEvents.has(event.eventId)) return;
    receivedEvents.add(event.eventId);
    try { channel.postMessage(event); } catch { /* Other tabs can still refresh on visibility change. */ }
  }
  function broadcastRestart(last, health) {
    const before = watching.beforePid ?? view.transaction?.creatorPid ?? watching.firstPid;
    const after = health?.pid;
    const changed = Number.isSafeInteger(before) && before > 0 && Number.isSafeInteger(after) && after > 0 && before !== after;
    if (!watching.local || (!last.restoredReleaseId && !changed)) return;
    broadcast({
      type: 'session-rotated', eventId: 'session-rotated:' + (last.txId ?? watching.id ?? resultId(last) ?? crypto.randomUUID()),
      restoredReleaseId: last.restoredReleaseId ?? last.activeReleaseId ?? health?.releaseId ?? null,
      action: last.action ?? watching.action,
    });
  }
  function versionNotice(status, action, legacy) {
    if (legacy) return status === 'completed' ? 'legacy' : 'unconfirmed';
    if (status === 'rolled_back') return action === 'rollback' ? 'rollbackRestored' : 'rolled_back';
    return action === 'rollback' ? 'rollbackRefresh' : 'refresh';
  }
  function recovered(releaseId, last, legacy = false) {
    const { local, id, fromReleaseId } = watching;
    const action = last.action ?? watching.action;
    clearWatch();
    summary.currentReleaseId = releaseId;
    const status = last.status;
    if (local || (legacy && action === 'rollback')) {
      const transactionId = last.txId ?? id ?? resultId(last);
      const eventId = transactionId ?? crypto.randomUUID();
      broadcast({ type: 'version-changed', eventId, txId: transactionId ?? null,
        fromReleaseId: last.fromReleaseId ?? fromReleaseId, toReleaseId: releaseId, releaseId, status, action, legacy });
    }
    notice = versionNotice(status, action, legacy);
    if (legacy) {
      view = undefined;
      summary.lastResult = null;
      summary.pendingCount = 0;
    } else if (status === 'completed' && summary.needsRecovery !== true) {
      notice = protect() || (local ? 'auto' : notice);
      if (notice === 'auto') reloadTimer = setTimeout(() => reload(), 1200);
    }
  }
  async function acceptDetail(data, op, health) {
    if (data?.available === false) return setSummary(data);
    if (!Array.isArray(data?.staged) || typeof data.busy?.hasBlockingWork !== 'boolean') {
      problem = { key: 'invalid', text: '暂时无法确认任务状态，请重新检查。', retry: true, warn: true };
      return;
    }
    lastSync = Date.now();
    if (confirmRelease !== data.previous?.releaseId) resetConfirm();
    view = data;
    const tx = data.transaction;
    const releaseId = health?.releaseId ?? data.current?.releaseId ?? summary.currentReleaseId;
    summary.currentReleaseId = releaseId;
    summary.pendingCount = visibleStaged(data.staged, data.current).length;
    if (active(tx?.phase)) {
      monitor(tx);
      return;
    }
    const last = data.lastResult;
    // A detail response can omit the summary's independent recovery flag.
    const recoveryCheck = summary.needsRecovery === true || data.needsRecovery === true ||
      last?.needsRecovery === true || last?.status === 'recovered';
    if (recoveryCheck) {
      clearTimeout(reloadTimer);
      notice = undefined;
    }
    if (last && !last.action && tx?.action && (last.txId ?? resultId(last)) === txId(tx)) last.action = tx.action;
    if (watching) {
      const belongs = last && (last.txId && watching.id ? last.txId === watching.id :
        resultId(last) !== watching.previous || resultId(last) === watching.id);
      if (!belongs && !recoveryCheck) {
        if (!watching.id && health) {
          clearWatch();
          problem = { key: 'unknown', text: '没有查到这次操作的结果，请重新检查后再试。', retry: true };
        } else reconnect();
        return;
      }
      if (belongs && (last.status === 'failed' || last.status === 'rolled_back')) {
        last.observedStep = watching.lastStep;
        last.action ??= watching.action;
      }
      if (!recoveryCheck && (last.status === 'completed' || last.status === 'rolled_back')) {
        // The old process can still report ready while the new one is starting.
        if (!health || (health.releaseId && data.current?.releaseId && health.releaseId !== data.current.releaseId) ||
            (last.status === 'completed' && watching.target && releaseId !== watching.target) ||
            (last.activeReleaseId && last.activeReleaseId !== releaseId)) {
          reconnect();
          return;
        }
        await syncSession(op.controller.signal);
        if (op !== request) return;
        recovered(releaseId, last);
      } else {
        // A failed update can restart the same release with a new session.
        // A drain poll can even see the final result without seeing a PID.
        if (recoveryCheck || last.status === 'failed') {
          await syncSession(op.controller.signal);
          if (op !== request) return;
          if (belongs && last.status === 'failed') broadcastRestart(last, health);
        }
        clearWatch();
        forgetDraft();
      }
    } else if (!op.syncing && (mismatch() || last?.status === 'rolled_back' || last?.restoredReleaseId || last?.status === 'recovered')) {
      await syncSession(op.controller.signal);
      if (op !== request) return;
    }
    summary.lastResult = last;
  }

  async function read(kind, { renewSession = false, rotation } = {}) {
    if (!summary.available || request?.write || (request?.syncing && !rotation)) return;
    const op = begin(false), signal = op.controller.signal;
    try {
      if (rotation) {
        // Peers fetch their own token. Keep the old page and all its drafts.
        op.syncing = true;
        render();
        const value = await syncSession(signal);
        if (op !== request) return;
        if (value) setSummary(value);
        if (!summary.available || watching) return;
        const action = rotation.action === 'rollback' ? '退回' : '升级';
        sessionNotice = { key: 'session', text: action + '未完成，服务已重新启动。当前页面已重新连接。' };
        if (!dialog) return;
      }
      if (kind === 'summary') {
        lastSync = Date.now();
        const value = await syncSession(signal);
        if (op === request) setSummary(value);
        return;
      }
      if (renewSession || (!rotation && kind === 'detail' && summary.needsRecovery === true)) {
        await syncSession(signal);
        if (op !== request) return;
      }
      let health;
      if (kind === 'health') {
        const response = await fetch(jarvis.url('/api/health'), { method: 'GET', cache: 'no-store', signal });
        if (response.status === 200) health = await response.json();
        if (op !== request || !watching) return;
        if (health?.ready !== true || health.shutdown) {
          watching.legacyProbe = undefined;
          return;
        }
        if (Number.isSafeInteger(health.pid) && health.pid > 0) watching.firstPid ??= health.pid;
      }
      let data;
      try {
        data = await jarvis.api('/api/self-update', 'GET', undefined, signal);
      } catch (error) {
        // Older releases have health and state, but no upgrade endpoint.
        if (op !== request || !watching || error.status !== 404) throw error;
        const rollback = watching.action === 'rollback';
        if (!health && !rollback) throw error;
        problem = undefined;
        // A sleeping tab can miss every restart phase. The 404 itself is
        // not a health sample, so start the same probe loop from scratch.
        if (!health) return reconnect();
        // Some older health responses omit the version. Never claim a successful
        // rollback if the server reports a different version or we were upgrading.
        const matches = !health.releaseId || !watching.target || health.releaseId === watching.target;
        const releaseId = health.releaseId || (rollback && watching.target) || watching.fromReleaseId;
        // A candidate can answer a few requests and then exit before its
        // startup checks finish. Only count consecutive healthy legacy probes.
        if ((!health.releaseId || (rollback && matches)) && !legacyStable(health.pid)) return;
        recovered(releaseId, { status: rollback && matches ? 'completed' : 'unknown' }, true);
        render();
        await syncSession(signal).catch(() => {});
        return;
      }
      if (op !== request) return;
      if (watching) watching.legacyProbe = undefined;
      problem = undefined;
      await acceptDetail(data, op, health);
    } catch (error) {
      if (op === request && watching) watching.legacyProbe = undefined;
      if (op === request && (kind !== 'summary' || error.status === 401)) {
        if (rotation && !sessionNotice && error.status !== 401 && error.status !== 403) {
          problem = { key: 'session', retry: true, text: '服务已重新启动，暂时无法连接。请稍后重新检查。' };
        } else onError(error);
      }
    } finally { finish(op); }
  }

  async function submit(action, body) {
    if (request?.write || request?.syncing || !summary.available || problem) return;
    sessionNotice = undefined;
    busyChanged = false;
    const dismiss = action === 'dismiss-result';
    let cancelled = false;
    const op = begin(true);
    const submission = !dismiss && action !== 'cancel' ?
      { local: true, action: action === 'switch-mode' ? watching?.action : action,
        beforePid: watching?.beforePid ?? jarvis.state?.pid,
        fromReleaseId: watching?.fromReleaseId ?? summary.currentReleaseId,
        target: body.releaseId ?? watching?.target, protection: protect() } : null;
    try {
      const response = await jarvis.api('/api/self-update/' + action, 'POST', body, op.controller.signal);
      if (op !== request) return;
      if (!response?.ok) throw new Error();
      if (dismiss) {
        if (resultId(result()) === body.resultId) summary.lastResult = null;
        if (notice === 'rolled_back' || notice === 'rollbackRestored') notice = undefined;
        return;
      }
      const tx = response.transaction;
      if (view) view.transaction = tx;
      if (tx.phase === 'cancelled') {
        cancelled = true;
        clearWatch();
        forgetDraft();
        summary.lastResult = tx.result;
        view = undefined;
      } else if (active(tx.phase)) {
        monitor(tx, submission);
        if (scroll) scroll.scrollTop = 0;
      } else {
        watching = { id: txId(tx), previous: resultId(result()), ...submission,
          beforePid: tx.creatorPid ?? submission?.beforePid };
        reconnect();
      }
    } catch (error) {
      if (op !== request) return;
      if (error.status === 409 && error.code === 'SELF_UPDATE_BUSY_CHANGED') {
        resetConfirm();
        if (!watching) forgetDraft();
        if (scroll) scroll.scrollTop = 0;
        if (view && typeof error.busy?.hasBlockingWork === 'boolean') {
          view.busy = error.busy;
        } else {
          try {
            const data = await jarvis.api('/api/self-update', 'GET', undefined, op.controller.signal);
            if (op !== request) return;
            await acceptDetail(data, op);
          } catch (readError) {
            if (op === request) onError(readError);
            return;
          }
        }
        if (op === request) busyChanged = true;
      } else onError(error, action, submission);
    } finally { finish(op); }
    if (cancelled && dialog) await read('detail');
  }

  function retry() {
    if (request?.write) return;
    busyChanged = false;
    const renewSession = problem?.login || problem?.key === 'forbidden' || problem?.key === 'session';
    const probe = watching && (problem || reconnectAt !== null);
    problem = undefined;
    if (probe) reconnect();
    if (!watching) view = undefined;
    render();
    return read(probe ? 'health' : 'detail', { renewSession });
  }
  function refreshSummary() {
    if (!summary.available || request || problem?.login || problem?.key === 'timeout' || legacyPage()) return;
    return read(reconnectAt !== null ? 'health' : dialog || watching ? 'detail' : 'summary');
  }
  function close() {
    if (!dialog) return;
    if (dialog.open && typeof dialog.close === 'function') dialog.close();
    dialog.remove();
    busyChanged = false;
    dialog = scroll = viewer = backTo = refreshButton = closeButton = undefined;
    resetConfirm();
    menu.querySelector('summary').focus({ preventScroll: true });
  }
  function escape() {
    if (!viewer.hidden) hideShot();
    else if (confirmRelease && !request?.write) leaveConfirm();
    else close();
  }
  async function open() {
    if (!summary.available || dialog) return;
    menu.open = false;
    dialog = node('dialog');
    dialog.id = 'self-update-dialog';
    dialog.setAttribute('aria-labelledby', 'self-update-title');
    const header = node('header'), title = node('h2', '', '系统升级');
    title.id = 'self-update-title';
    refreshButton = button('刷新状态', retry, 'su-link');
    closeButton = button('×', close, 'su-close');
    closeButton.setAttribute('aria-label', '关闭系统升级');
    header.append(title, actions(refreshButton, closeButton));
    scroll = group('su-scroll');
    viewer = group('su-viewer');
    viewer.hidden = true;
    dialog.append(header, scroll, viewer);
    dialog.addEventListener('cancel', event => { event.preventDefault(); escape(); });
    dialog.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      escape();
    });
    document.body.append(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    closeButton.focus();
    if (!watching && !request?.write) view = undefined;
    render();
    if (!legacyPage() && !request?.write && !problem?.login && reconnectAt === null && problem?.key !== 'timeout') await read('detail');
  }

  function connectChannel() {
    if (!window.BroadcastChannel || channel) return;
    try {
      channel = new BroadcastChannel('superjarvis-self-update');
      channel.onmessage = ({ data }) => {
        const rotation = data?.type === 'session-rotated';
        if ((!rotation && data?.type !== 'version-changed') || !summary.available || watching?.local || request?.write) return;
        const eventId = data.eventId ?? data.txId;
        const releaseId = data.toReleaseId ?? data.releaseId;
        if (rotation ? !eventId || watching : typeof releaseId !== 'string' || !releaseId) return;
        if (eventId) {
          if (receivedEvents.has(eventId)) return;
          receivedEvents.add(eventId);
        } else if (releaseId === summary.currentReleaseId && data.status !== 'rolled_back') return;
        clearTimeout(reloadTimer);
        stopRequest();
        clearWatch();
        resetConfirm();
        muted = undefined;
        busyChanged = false;
        problem = undefined;
        sessionNotice = undefined;
        view = undefined;
        summary.lastResult = null;
        if (rotation) {
          notice = undefined;
          return read('detail', { rotation: data });
        }
        summary.currentReleaseId = releaseId;
        notice = versionNotice(data.status, data.action, data.legacy);
        if (data.legacy) summary.pendingCount = 0;
        render();
        const op = begin(false);
        syncSession(op.controller.signal).then(value => {
          if (op !== request || data.legacy) return;
          if (value?.currentReleaseId === releaseId && !value.activePhase) setSummary(value);
          if (dialog) return read('detail');
        }).catch(error => {
          if (op === request && (error.status === 401 || error.status === 403)) onError(error);
        }).finally(() => finish(op));
      };
    } catch { /* Visibility updates also work in browsers without BroadcastChannel. */ }
  }

  entry.addEventListener('click', open);
  window.jarvisSelfUpdate = Object.freeze({
    open, close, refreshSummary,
    get state() { return Object.freeze({ ...summary, reconnecting: reconnectAt !== null }); },
  });
  jarvis.ready.then(state => {
    if (state?.selfUpdate?.available !== true) return;
    watchDrafts();
    restoreDraft();
    setSummary(state.selfUpdate);
    render();
    connectChannel();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !watching && Date.now() - lastSync >= 15000) refreshSummary();
    });
    window.addEventListener('pagehide', () => {
      if (watching || notice || mismatch()) saveDraft();
      stopRequest();
      stopReconnect();
      clearTimeout(pollTimer);
      clearTimeout(reloadTimer);
      channel?.close();
      channel = null;
    });
    window.addEventListener('pageshow', event => {
      if (!event.persisted) return;
      connectChannel();
      if (watching) retry();
      else refreshSummary();
    });
  }, () => {});
})();
