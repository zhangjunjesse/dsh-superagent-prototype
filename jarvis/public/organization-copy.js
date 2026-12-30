(() => {
  'use strict';
  const helpers = () => window.jarvisCompositionHelpers;
  const page = document.getElementById('composition-page');
  if (!page) return;

  const modalHost = document.createElement('div');
  modalHost.className = 'org-modal-host';
  modalHost.id = 'org-copy-modal-host';
  modalHost.hidden = true;
  page.append(modalHost);

  const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
  const newRequestId = () => `copy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  function githubSourceBlock(settings) {
    if (!Array.isArray(settings?.sources)) return null;
    return settings.sources.find(source => source?.id === 'github') || null;
  }

  function normalizeRepositoryInput(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    const pair = /^https?:\/\//i.test(text)
      ? /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+?)(?:\.git)?\/?$/i.exec(text)?.slice(1)
      : /^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(text)?.slice(1);
    const [owner = '', repo = ''] = pair || [];
    if (!owner || !repo || repo === '.' || repo === '..') return null;
    const normalized = `${owner}/${repo}`;
    return REPO_PATTERN.test(normalized) ? normalized : null;
  }

  function validateRepoInput(raw) {
    const normalized = normalizeRepositoryInput(raw);
    if (normalized === '') return '请填写目标 GitHub 仓库（支持 owner/repo 或 GitHub 链接）';
    if (normalized === null) return '仓库格式无效，请填写 owner/repo 或 https://github.com/owner/repo';
    return '';
  }

  let copyDialog = null;
  let batchBindContext = null;
  // The current job and its polling timer outlive the dialog, never its credentials.
  const githubJobs = new Map();
  let statusEpoch = 0;

  // Take the shared lock before the first read, including preview refreshes
  // needed for a commit. A batch holds it across all of its child requests.
  async function runCopyMutation(operation, ...args) {
    const h = helpers();
    if (!h) return;
    if (h.isBusy()) return;
    const release = h.acquireServiceBusy();
    try {
      await operation(...args);
    } finally {
      release();
    }
  }

  function githubSetupNote(instanceId) {
    const status = githubJobs.get(instanceId)?.status;
    if (status === 'saving') return '正在保存 GitHub 设置，请稍后启动';
    if (status === 'checking') return '正在检查 GitHub 连接，请稍后启动';
    return status === 'loading' ? '正在读取 GitHub 设置，请稍后启动' : '';
  }

  function closeCopyDialog() {
    if (copyDialog?.busy || copyDialog?.phase === 'step3') return;
    const dialog = copyDialog;
    copyDialog = null;
    renderCopyDialog();
    dialog?.returnToProject?.(dialog.phase === 'step4');
  }

  function renderTeamProvisionProgress(progress) {
    const row = modalHost.querySelector('[data-team-provision]');
    if (!row || !progress) return;
    const message = {
      'rolling-back': '创建未完成，正在撤回已做的更改',
      'rolled-back': '本次更改已撤回，可以重新创建',
      'rollback-failed': '有些更改还没有撤回，请先核对项目和部门',
      interrupted: '创建已中断，请核对后继续',
      complete: progress.projectId ? '项目和团队已保存' : '新团队已保存',
    }[progress.state] || progress.label || '正在核对结果';
    row.textContent = message + ' · 已完成 ' + progress.completed + ' / ' + progress.total + ' 步';
    document.dispatchEvent(new CustomEvent('jarvis:team-progress', { detail: progress }));
  }

  function pollTeamProvision(dialog) {
    if (!Array.isArray(helpers().getSnapshot()?.teamProvisions)) return () => {};
    let timer, stopped = false;
    async function poll() {
      if (stopped || copyDialog !== dialog || dialog.phase !== 'step3') return;
      try {
        const snapshot = await helpers().apiClient().api('/api/system?view=topology');
        if (stopped || copyDialog !== dialog) return;
        const progress = snapshot.teamProvisions?.find(item => item.requestId === dialog.requestId);
        if (progress) renderTeamProvisionProgress(progress);
      } catch {
        if (!stopped && copyDialog === dialog) {
          const row = modalHost.querySelector('[data-team-provision]');
          if (row) row.textContent = '暂时读不到准备进度，正在重新连接…';
        }
      }
      if (!stopped) timer = setTimeout(poll, 1000);
    }
    timer = setTimeout(poll, 350);
    return () => { stopped = true; clearTimeout(timer); };
  }

  function buildSuggestedNames(units, existingNodes, prefix = '') {
    const taken = new Set(existingNodes.filter(n => n.kind !== 'worker').map(n => helpers().normalizeOrgName(n.name)));
    const result = {};
    const trimmedPrefix = String(prefix || '').trim();
    const pickUnique = rawCandidate => {
      let candidate = String(rawCandidate || '').trim().slice(0, 40) || '新复制的组织';
      if (!taken.has(helpers().normalizeOrgName(candidate))) {
        taken.add(helpers().normalizeOrgName(candidate));
        return candidate;
      }
      for (let i = 2; i < 200; i++) {
        const suffix = `-${i}`;
        const numbered = candidate.slice(0, Math.max(1, 40 - suffix.length)) + suffix;
        if (!taken.has(helpers().normalizeOrgName(numbered))) {
          taken.add(helpers().normalizeOrgName(numbered));
          return numbered;
        }
      }
      return candidate;
    };

    const rootName = units[0]?.name || '';
    const sharedPrefix = /^([A-Za-z0-9\u4e00-\u9fff]+)[-_]/.exec(rootName)?.[1] || '';

    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      let base;
      if (trimmedPrefix) {
        if (i === 0) {
          if (sharedPrefix && unit.name.toLowerCase().startsWith(sharedPrefix.toLowerCase())) {
            base = `${trimmedPrefix}${unit.name.slice(sharedPrefix.length)}`;
          } else {
            base = `${trimmedPrefix}-${unit.name}`;
          }
        } else if (unit.name.startsWith(`${trimmedPrefix}-`)) {
          base = unit.name;
        } else {
          base = `${trimmedPrefix}-${unit.name}`;
        }
      } else {
        base = `${unit.name}-副本`;
      }
      result[unit.sourceId] = pickUnique(base);
    }
    return result;
  }

  function visibleUnits(dialog) {
    const units = dialog?.context?.units || [];
    if (!units.length) return [];
    return dialog.includeDescendants ? units : [units[0]];
  }

  function validateUnitNames(dialog) {
    const h = helpers();
    const errors = new Map();
    const existingByNorm = new Map(
      h.getNodes()
        .filter(n => n.kind !== 'worker')
        .map(n => [h.normalizeOrgName(n.name), n]),
    );
    const planned = new Map();
    for (const unit of visibleUnits(dialog)) {
      const raw = String(dialog.names[unit.sourceId] ?? '');
      const trimmed = raw.trim();
      if (!trimmed) {
        errors.set(unit.sourceId, '请填写组织名称');
        continue;
      }
      if (trimmed.length > 40) {
        errors.set(unit.sourceId, '组织名称最多 40 个字符');
        continue;
      }
      const norm = h.normalizeOrgName(trimmed);
      const existing = existingByNorm.get(norm);
      if (existing) {
        errors.set(unit.sourceId, `已被「${h.organizationPath(existing.id)}」使用`);
        continue;
      }
      if (planned.has(norm)) {
        errors.set(unit.sourceId, `与本次复制中的「${planned.get(norm)}」重复`);
        continue;
      }
      planned.set(norm, trimmed);
    }
    return { errors, valid: errors.size === 0 };
  }

  function activeRepositories(dialog) {
    const units = visibleUnits(dialog);
    if (!units.length) return [];
    const seen = new Set();
    const result = [];
    for (const unit of units) {
      const repo = unit.repository?.trim();
      if (repo && !seen.has(repo)) {
        seen.add(repo);
        result.push(repo);
      }
    }
    return result;
  }

  function validateStep1Inputs(dialog) {
    const { errors, valid } = validateUnitNames(dialog);
    if (!valid) return [...errors.values()][0];
    if (!dialog.parentId) return '请选择目标上级组织';
    for (const srcRepo of activeRepositories(dialog)) {
      const repoErr = validateRepoInput(dialog.repositories?.[srcRepo]);
      if (repoErr) return `源仓库「${srcRepo}」${repoErr}`;
    }
    for (const row of dialog.replacements || []) {
      const from = String(row.from || '');
      const to = String(row.to || '');
      if ((from === '' && to !== '') || from.length > 500 || to.length > 500) {
        return '文本替换规则的原文不能为空，且长度不超过 500 字符';
      }
    }
    return '';
  }

  function buildCopyRequestPayload(dialog) {
    const units = visibleUnits(dialog);
    const names = {};
    for (const unit of units) {
      names[unit.sourceId] = String(dialog.names[unit.sourceId] ?? '').trim();
    }
    const activeRepos = new Set(activeRepositories(dialog));
    const repositories = {};
    for (const srcRepo of activeRepos) {
      const normalized = normalizeRepositoryInput(dialog.repositories?.[srcRepo]);
      if (normalized) repositories[srcRepo] = normalized;
    }
    const replacements = (dialog.replacements || [])
      .filter(row => row.from !== '')
      .map(row => ({ from: row.from, to: row.to ?? '' }));
    return {
      requestId: dialog.requestId,
      source: dialog.sourceId,
      parent: dialog.parentId,
      includeDescendants: dialog.includeDescendants,
      names,
      repositories,
      replacements,
      excludedHits: [...(dialog.excludedHits || [])],
    };
  }

  async function openCopyDialog(sourceId, { teamProject, returnToProject } = {}) {
    const h = helpers();
    if (!h || !h.connected() || h.settingsPending() || h.isBusy()) return;
    if (h.isEditorDirty()) {
      h.announce('请先保存或取消当前编辑草稿，再复制组织。');
      return;
    }
    const src = h.node(sourceId);
    if (!src || src.kind !== 'instance') return;

    const dialog = {
      phase: 'loading',
      teamProject,
      returnToProject,
      sourceId,
      includeDescendants: true,
      revision: h.getSnapshot()?.revision ?? 0,
      context: null,
      parentId: src.parent || h.rootId(),
      treeSearch: '',
      prefixInput: teamProject?.name.slice(0, 20) || '',
      names: {},
      repositories: {},
      replacements: [],
      excludedHits: [],
      plan: null,
      planEpoch: 0,
      planLoading: false,
      planStale: false,
      busy: false,
      error: '',
      notice: '',
      requestId: newRequestId(),
      savedUnits: [],
      followUps: [],
      followUpStates: new Map(),
      startStates: new Map(),
    };
    copyDialog = dialog;
    renderCopyDialog();

    try {
      const ctx = await h.apiClient().api(`/api/system/${encodeURIComponent(sourceId)}/copy-context?includeDescendants=true`);
      if (copyDialog !== dialog) return;
      dialog.context = ctx;
      dialog.revision = ctx.revision;
      dialog.parentId = ctx.defaultParent || src.parent || h.rootId();
      dialog.names = buildSuggestedNames(ctx.units, h.getNodes(), dialog.prefixInput);
      dialog.repositories = Object.fromEntries((ctx.repositories || []).map(repo => [repo, '']));
      dialog.phase = 'step1';
      dialog.error = '';
    } catch (error) {
      if (copyDialog !== dialog) return;
      dialog.phase = 'error';
      dialog.error = error.message || '暂时无法读取源组织复制信息，请重试。';
    }
    renderCopyDialog();
    return true;
  }

  async function refreshCopyPlan(dialog, moveToStep2 = false) {
    const h = helpers();
    const err = validateStep1Inputs(dialog);
    if (err) {
      dialog.error = err;
      if (dialog.phase === 'step3') dialog.phase = 'step2';
      renderCopyDialog();
      return;
    }
    const epoch = (dialog.planEpoch = (dialog.planEpoch || 0) + 1);
    dialog.planLoading = true;
    dialog.error = '';
    renderCopyDialog();
    try {
      const payload = buildCopyRequestPayload(dialog);
      const plan = await h.apiClient().api('/api/system/copy-plan', 'POST', payload);
      if (copyDialog !== dialog || epoch !== dialog.planEpoch) return;
      dialog.plan = plan;
      dialog.planStale = false;
      const validHitIds = new Set((plan.hits || []).map(hit => hit.id));
      dialog.excludedHits = dialog.excludedHits.filter(id => validHitIds.has(id));
      if (moveToStep2) dialog.phase = 'step2';
    } catch (error) {
      if (copyDialog !== dialog || epoch !== dialog.planEpoch) return;
      if (dialog.phase === 'step3') dialog.phase = 'step2';
      dialog.error = error.message || '生成复制预览失败，请检查输入后重试。';
    } finally {
      if (copyDialog === dialog && epoch === dialog.planEpoch) dialog.planLoading = false;
      renderCopyDialog();
    }
  }

  async function submitCopyPlan(dialog) {
    const h = helpers();
    if (!dialog.plan || dialog.busy || dialog.planLoading) return;
    const validation = validateUnitNames(dialog);
    if (dialog.phase !== 'uncertain' && !validation.valid) {
      dialog.error = [...validation.errors.values()][0];
      renderCopyDialog();
      return;
    }
    if (dialog.planStale) {
      await refreshCopyPlan(dialog, false);
      if (copyDialog !== dialog || dialog.phase !== 'step2' || !dialog.plan || dialog.planStale || dialog.error) return;
    }

    const attemptRequestId = dialog.requestId;
    let stopPolling;
    try {
      dialog.phase = 'step3';
      dialog.busy = true;
      dialog.error = '';
      dialog.notice = '';
      renderCopyDialog();
      const payload = buildCopyRequestPayload(dialog);
      stopPolling = pollTeamProvision(dialog);
      const res = await h.apiClient().api('/api/system', 'PUT', {
        revision: dialog.revision,
        copy: { ...payload, planDigest: dialog.plan.digest },
        ...(dialog.teamProject && { teamProject: dialog.teamProject }),
      });
      if (copyDialog !== dialog) return;
      if (dialog.teamProject && (res.saved?.projectId !== dialog.teamProject.id ||
          res.saved?.teamProvision?.state !== 'complete')) {
        throw new Error('还无法确认项目和团队是否已保存，请先核对进度。');
      }
      renderTeamProvisionProgress(res.saved?.teamProvision);
      h.installSnapshot(res, true);
      if (dialog.teamProject) {
        dialog.notice = '已创建项目「' + dialog.teamProject.name + '」并关联负责部门。' +
          (res.saved.warmup?.offline ? '部分仓库使用了本机版本，请确认是否最新。' : '');
        document.dispatchEvent(new Event('jarvis:business-updated'));
      }
      enterStep4(dialog, res.saved?.units || [], res.saved?.followUps || []);
      h.announce(`已复制 ${dialog.savedUnits.length} 个组织。`);
    } catch (error) {
      if (copyDialog !== dialog) return;
      if (dialog.teamProject || Array.isArray(h.getSnapshot()?.teamProvisions)) {
        // A committed subtree does not establish that project and repository
        // preparation succeeded. Only the journal can confirm the whole request.
        let snapshot;
        try { snapshot = await h.apiClient().api('/api/system?view=topology'); } catch {}
        if (copyDialog !== dialog) return;
        const progress = snapshot?.teamProvisions?.find(item => item.requestId === attemptRequestId);
        renderTeamProvisionProgress(progress);
        dialog.error = error.message || '还无法确认保存结果，请核实后继续。';
        if ((progress && progress.state !== 'rolled-back') || !snapshot) {
          dialog.phase = 'uncertain';
          dialog.error += ' 继续时会先核实已完成的步骤。';
        } else {
          dialog.phase = 'step2';
          dialog.requestId = newRequestId();
          dialog.revision = snapshot.revision;
          dialog.planStale = true;
          if (progress?.state === 'rolled-back') dialog.error += ' 本次更改已撤回。';
        }
        return;
      } else if (error.status === 409) {
        dialog.requestId = newRequestId();
        dialog.phase = 'step2';
        try {
          const ctx = await h.apiClient().api(`/api/system/${encodeURIComponent(dialog.sourceId)}/copy-context?includeDescendants=true`);
          if (copyDialog !== dialog) return;
          dialog.context = ctx;
          dialog.revision = ctx.revision;
          dialog.notice = error.message || '组织配置已在其他位置更新，已重新读取最新版本，请核对预览后再次提交。';
          await refreshCopyPlan(dialog, true);
          return;
        } catch (refreshError) {
          dialog.phase = 'step2';
          dialog.error = refreshError.message || error.message || '系统配置冲突，请刷新后重试。';
        }
      } else if (!error.status || error.status >= 500) {
        try {
          const topology = await h.apiClient().api('/api/system?view=topology');
          if (copyDialog !== dialog) return;
          const createdNodes = (topology?.nodes || []).filter(n => n.origin?.requestId === attemptRequestId);
          if (createdNodes.length) {
            h.installSnapshot(topology, true);
            const sourceToNew = new Map(createdNodes.map(n => [n.origin.sourceId, n.id]));
            const savedUnits = createdNodes.map(n => ({ sourceId: n.origin.sourceId, newId: n.id, name: n.name }));
            const followUps = (dialog.plan?.followUps || []).map(item => {
              const instanceId = sourceToNew.get(item.sourceId);
              if (item.kind === 'select-parent-repository') {
                const parentId = item.parentRef.kind === 'external' ? item.parentRef.id : sourceToNew.get(item.parentRef.sourceId);
                return { kind: item.kind, instanceId, name: item.name, parentId, repository: item.repository };
              }
              return { kind: item.kind, instanceId, name: item.name, repository: item.repository };
            });
            dialog.notice = '已确认新复制的组织创建成功。提交时连接中断，现已自动继续。';
            enterStep4(dialog, savedUnits, followUps);
            h.announce(`已复制 ${savedUnits.length} 个组织。`);
            return;
          }
        } catch {}
        dialog.phase = 'step2';
        dialog.error = error.message || '提交响应未确认，请重新核对预览后再试。';
      } else {
        dialog.phase = 'step2';
        dialog.error = error.message || '复制创建失败，请检查输入后重试。';
      }
    } finally {
      stopPolling?.();
      if (copyDialog === dialog) dialog.busy = false;
      renderCopyDialog();
    }
  }

  function enterStep4(dialog, savedUnits, followUps) {
    dialog.phase = 'step4';
    dialog.busy = false;
    dialog.savedUnits = savedUnits;
    dialog.followUps = followUps;
    dialog.followUpStates = new Map();
    dialog.startRevision = helpers().getSnapshot()?.revision ?? dialog.revision;
    dialog.startStates = new Map(savedUnits.map(u => [u.newId, { status: 'idle', message: '' }]));
    for (const item of followUps) {
      const key = followUpKey(item);
      dialog.followUpStates.set(key, {
        key,
        item,
        status: item.kind === 'connect-github' ? 'loading' : 'pending',
        method: 'existing',
        cli: '',
        token: '',
        repository: item.repository || '',
        connectionView: null,
        settingsRevision: null,
        githubConfig: null,
        parentRevision: null,
        error: '',
      });
    }
    void hydrateAllFollowUps(dialog);
  }

  const followUpKey = item => `${item.kind}:${item.instanceId}`;

  function isFollowUpDone(dialog, kind, instanceId) {
    const state = dialog.followUpStates.get(`${kind}:${instanceId}`);
    return !state || state.status === 'done';
  }

  async function hydrateFollowUp(dialog, key) {
    const h = helpers();
    const state = dialog.followUpStates.get(key);
    if (!state || copyDialog !== dialog) return;
    const { item } = state;
    try {
      if (item.kind === 'connect-github') {
        // Keep the initial check in force even if the dialog closes before the reply.
        if (!githubJobs.has(item.instanceId)) githubJobs.set(item.instanceId, { status:'loading' });
        const [settings, conn] = await Promise.all([
          h.apiClient().api(`/api/system/instances/${encodeURIComponent(item.instanceId)}/superagent/settings`).catch(() => null),
          requestGithubConnection(item.instanceId),
        ]);
        const ghBlock = githubSourceBlock(settings);
        state.settingsRevision = ghBlock?.revision ?? null;
        state.githubConfig = ghBlock?.value ?? null;
        if (!state.cli && conn?.cli) state.cli = conn.cli;
        applyGithubConnection(item.instanceId, conn);
      } else if (item.kind === 'enable-github') {
        const settings = await h.apiClient().api(`/api/system/instances/${encodeURIComponent(item.instanceId)}/superagent/settings`);
        if (copyDialog !== dialog) return;
        const ghBlock = githubSourceBlock(settings);
        state.settingsRevision = ghBlock?.revision ?? null;
        state.githubConfig = ghBlock?.value ?? null;
        if (ghBlock?.value?.enabled === true) state.status = 'done';
      } else if (item.kind === 'select-parent-repository') {
        const view = await h.apiClient().api(`/api/system/instances/${encodeURIComponent(item.instanceId)}/superagent/parent-repository`);
        if (copyDialog !== dialog) return;
        state.parentRevision = view?.revision ?? 0;
        if (view?.selected && view.selected.parentId === item.parentId && view.selected.repository === item.repository) {
          state.status = 'done';
        }
      }
    } catch {
      if (item.kind === 'connect-github') applyGithubConnection(item.instanceId, null);
    }
    renderCopyDialog();
  }

  async function hydrateAllFollowUps(dialog) {
    await Promise.all([...dialog.followUpStates.keys()].map(key => hydrateFollowUp(dialog, key)));
  }

  const githubSetupActive = status => status === 'checking' || status === 'saving';
  const githubSetupFinished = status => ['connected', 'done', 'failed', 'cancelled', 'interrupted'].includes(status);

  async function requestGithubConnection(instanceId, operation = 'read', body) {
    const path = `/api/system/instances/${encodeURIComponent(instanceId)}/superagent/github/connection`;
    try {
      return await helpers().apiClient().api(operation === 'cancel' ? path + '/cancel' : path,
        operation === 'read' ? 'GET' : 'POST', body);
    } catch {
      // A lost reply says nothing about whether a connection job started or finished.
      return null;
    }
  }

  function observeGithubSetup(instanceId, view) {
    if (!githubJobs.has(instanceId) && githubSetupActive(view?.job?.status)) applyGithubConnection(instanceId, view);
    return githubSetupNote(instanceId);
  }

  function applyGithubConnection(instanceId, view, operation = 'read') {
    const previous = githubJobs.get(instanceId);
    if (previous) clearTimeout(previous.timer);
    const state = copyDialog?.followUpStates.get('connect-github:' + instanceId);
    const status = view?.job?.status;
    const active = githubSetupActive(status);
    // An explicit null job can end a known check. After a lost submission, wait
    // for the job or a complete idle read before permitting another operation.
    const hasConnection = typeof view?.connection?.configured === 'boolean';
    const cancelled = view?.available === true && view.cancelled === true && view.job === null;
    const idle = operation === 'read' && view?.job === null && (
      (view.available === true && (!previous?.awaitingJob || hasConnection)) ||
      (previous?.status === 'loading' && hasConnection)
    );
    const finished = githubSetupFinished(status) && !(operation === 'cancel' && view.cancelled === false);
    const pending = view?.available === false || !(idle || cancelled || finished);
    if (pending) {
      const job = {
        status: active ? status : previous?.status === 'saving' ? 'saving' : 'checking',
        jobId: active ? view.job.id : previous?.jobId,
        awaitingJob: !active && (operation === 'submit' || !!previous?.awaitingJob),
      };
      githubJobs.set(instanceId, job);
      job.timer = setTimeout(() => pollConnectGithub(instanceId, job), active ? 800 : 3000);
    } else {
      githubJobs.delete(instanceId);
    }
    if (state) {
      if (!pending || active) state.connectionView = view;
      else if (operation === 'submit') state.connectionView = null;
      state.error = '';
      if (pending) {
        state.status = 'running';
        if (operation === 'cancel') state.error = '尚未确认取消结果，将继续检查 GitHub 设置。';
        else if (!active) state.error = '暂时无法确认 GitHub 设置进度，稍后会自动重试。';
      } else if (status === 'failed' || status === 'interrupted') {
        state.status = 'failed';
        state.error = view.job.message || 'GitHub 连接失败，请检查配置后重试。';
      } else if (cancelled || status === 'cancelled') {
        state.status = 'pending';
        state.error = '已取消连接检查。';
      } else {
        state.status = status === 'connected' || status === 'done' || view?.connection?.configured ? 'done' : 'pending';
      }
    }
    if (previous?.status !== githubJobs.get(instanceId)?.status) {
      document.dispatchEvent(new Event('jarvis:github-setup-updated'));
    }
    return state;
  }

  async function pollConnectGithub(instanceId, job) {
    if (githubJobs.get(instanceId) !== job) return;
    const conn = await requestGithubConnection(instanceId);
    if (githubJobs.get(instanceId) !== job) return;
    const state = applyGithubConnection(instanceId, conn);
    if (!state) {
      const banner = document.getElementById('org-copy-status-banner');
      if (!githubJobs.has(instanceId) && banner?.dataset.copyStatusOrg === instanceId) void syncOrgStatus(instanceId);
      return;
    }
    if (state.status === 'done') await hydrateFollowUp(copyDialog, `enable-github:${instanceId}`);
    renderCopyDialog();
  }

  async function executeConnectGithub(dialog, key) {
    const h = helpers();
    const state = dialog.followUpStates.get(key);
    if (!state || state.status === 'running' || state.status === 'loading') return;
    const { item } = state;
    const repository = normalizeRepositoryInput(state.repository || item.repository);
    if (!repository) {
      state.error = '请输入有效的 owner/repo 或 GitHub 仓库链接。';
      renderCopyDialog();
      return;
    }
    state.status = 'running';
    state.error = '';
    renderCopyDialog();
    try {
      const settings = await h.apiClient().api(`/api/system/instances/${encodeURIComponent(item.instanceId)}/superagent/settings`);
      const ghBlock = githubSourceBlock(settings);
      if (!ghBlock) throw new Error('目标组织的 GitHub 来源设置不可用。');
      const body = {
        revision: ghBlock.revision,
        repository,
        method: state.method,
        ...(state.method === 'token' ? { token: state.token } : {}),
        ...(state.method === 'existing' && state.cli.trim() ? { cli: state.cli.trim() } : {}),
      };
      const view = await requestGithubConnection(item.instanceId, 'submit', body);
      state.token = '';
      applyGithubConnection(item.instanceId, view, 'submit');
      if (copyDialog !== dialog) return;
      if (state.status === 'done') await hydrateFollowUp(dialog, `enable-github:${item.instanceId}`);
    } catch (error) {
      if (copyDialog !== dialog) return;
      state.status = 'failed';
      state.error = error.message || '发起 GitHub 连接失败。';
    }
    renderCopyDialog();
  }

  async function cancelConnectGithub(dialog, key) {
    const instanceId = dialog.followUpStates.get(key)?.item.instanceId;
    const jobId = githubJobs.get(instanceId)?.jobId;
    if (!jobId) return;
    const view = await requestGithubConnection(instanceId, 'cancel', { id:jobId });
    if (githubJobs.get(instanceId)?.jobId !== jobId) return;
    applyGithubConnection(instanceId, view, 'cancel');
    renderCopyDialog();
  }

  async function executeEnableGithub(dialog, key) {
    const h = helpers();
    const state = dialog.followUpStates.get(key);
    if (!state || !isFollowUpDone(dialog, 'connect-github', state.item.instanceId)) return;
    state.status = 'running';
    state.error = '';
    renderCopyDialog();
    try {
      const settings = await h.apiClient().api(`/api/system/instances/${encodeURIComponent(state.item.instanceId)}/superagent/settings`);
      const ghBlock = githubSourceBlock(settings);
      if (!ghBlock) throw new Error('目标组织的 GitHub 来源设置不可用。');
      const nextValue = {
        ...ghBlock.value,
        enabled: true,
        config: {
          ...(ghBlock.value?.config || {}),
          ...(ghBlock.value?.config?.repository ? {} : { repository: state.item.repository }),
        },
      };
      await h.apiClient().api(`/api/system/instances/${encodeURIComponent(state.item.instanceId)}/superagent/settings/source:github`, 'PUT', {
        revision: ghBlock.revision,
        value: nextValue,
      });
      if (copyDialog !== dialog) return;
      state.status = 'done';
    } catch (error) {
      if (copyDialog !== dialog) return;
      state.status = 'failed';
      state.error = error.message || '开启 GitHub 来源失败。';
    }
    renderCopyDialog();
  }

  async function parentGithubReady(dialog, parentId) {
    const h = helpers();
    const isCopiedParent = dialog.savedUnits.some(u => u.newId === parentId);
    if (isCopiedParent) {
      return isFollowUpDone(dialog, 'connect-github', parentId) && isFollowUpDone(dialog, 'enable-github', parentId);
    }
    try {
      const [settings, conn] = await Promise.all([
        h.apiClient().api(`/api/system/instances/${encodeURIComponent(parentId)}/superagent/settings`),
        h.apiClient().api(`/api/system/instances/${encodeURIComponent(parentId)}/superagent/github/connection`),
      ]);
      return Boolean(!observeGithubSetup(parentId, conn) && githubSourceBlock(settings)?.value?.enabled && conn?.connection?.configured);
    } catch {
      return false;
    }
  }

  async function executeSelectParentRepository(dialog, key) {
    const h = helpers();
    const state = dialog.followUpStates.get(key);
    if (!state) return;
    const { item } = state;
    if (!(await parentGithubReady(dialog, item.parentId))) {
      state.error = '请先完成直属上级组织的 GitHub 连接并开启来源，再绑定上级仓库。';
      renderCopyDialog();
      return;
    }
    state.status = 'running';
    state.error = '';
    renderCopyDialog();
    try {
      const current = await h.apiClient().api(`/api/system/instances/${encodeURIComponent(item.instanceId)}/superagent/parent-repository`);
      await h.apiClient().api(`/api/system/instances/${encodeURIComponent(item.instanceId)}/superagent/parent-repository`, 'PUT', {
        revision: current.revision,
        parentId: item.parentId,
        repository: item.repository,
      });
      if (copyDialog !== dialog) return;
      state.status = 'done';
    } catch (error) {
      if (copyDialog !== dialog) return;
      state.status = 'failed';
      state.error = error.message || '绑定上级仓库失败。';
    }
    renderCopyDialog();
  }

  async function executeAllParentRepositories(dialog) {
    if (!dialog || dialog.batchParentBusy) return;
    try {
      dialog.batchParentBusy = true;
      renderCopyDialog();
      const items = dialog.followUps.filter(item => item.kind === 'select-parent-repository');
      for (const item of items) {
        if (copyDialog !== dialog) return;
        const key = followUpKey(item);
        const state = dialog.followUpStates.get(key);
        if (!state || state.status === 'done') continue;
        if (!(await parentGithubReady(dialog, item.parentId))) continue;
        await executeSelectParentRepository(dialog, key);
      }
    } finally {
      if (copyDialog === dialog) {
        dialog.batchParentBusy = false;
        renderCopyDialog();
      }
    }
  }

  function canStartCopy(entry) {
    return entry.status === 'idle' || entry.status === 'failed';
  }

  async function startCopiedBatch(dialog) {
    const h = helpers();
    if (!dialog || dialog.busy || !dialog.savedUnits.length) return;
    try {
      dialog.busy = true;
      dialog.error = '';
      renderCopyDialog();
      const startOutcome = runtime => runtime?.startup?.state === 'pending' ? 'starting' : h.startOutcome(runtime);
      const eligible = (runtime, id) => runtime?.startup?.state !== 'pending' && h.canBatchStart(runtime, id);
      const refreshTopology = async () => {
        try { return await h.apiClient().api('/api/system?view=topology'); }
        catch { return null; }
      };
      // A cached runtime can prevent a duplicate start, but cannot authorize a new one.
      const knownProgress = id => {
        const snapshot = h.getSnapshot();
        if (snapshot?.available === false || (snapshot?.revision ?? 0) < dialog.startRevision) return;
        const runtime = h.runtimeOf(id);
        if (runtime && !eligible(runtime, id)) return runtime;
      };
      const runtimeFrom = (snapshot, id) => {
        const revision = snapshot?.revision ?? 0;
        const previous = Math.max(dialog.startRevision, h.getSnapshot()?.revision ?? 0);
        const instances = snapshot?.runtime?.instances ?? snapshot?.runtimes;
        if (snapshot?.available === false || !Number.isSafeInteger(revision) ||
            revision < previous || !Array.isArray(instances)) return knownProgress(id);
        const runtime = instances.find(item => item?.instanceId === id);
        if (!runtime) return knownProgress(id);
        dialog.startRevision = revision;
        return runtime;
      };
      let topology = await refreshTopology();
      const orderedIds = dialog.savedUnits.map(u => u.newId);
      for (const id of orderedIds) {
        if (copyDialog !== dialog) return;
        if (githubSetupNote(id)) continue;
        const entry = dialog.startStates.get(id) || { status: 'idle', message: '' };
        const current = runtimeFrom(topology, id);
        if (!current) {
          if (canStartCopy(entry)) entry.status = 'unknown';
          continue;
        }
        const startable = eligible(current, id);
        if (!startable || !canStartCopy(entry)) {
          // Refresh pending requests without submitting them a second time.
          entry.status = startable && current.phase === 'stopped' ? 'idle' : startOutcome(current);
          if (entry.status === 'failed') entry.message = '请查看运行状态';
          continue;
        }
        entry.status = 'starting';
        entry.message = '';
        dialog.startStates.set(id, entry);
        renderCopyDialog();
        let failure;
        try {
          topology = await h.apiClient().api(`/api/system/${encodeURIComponent(id)}/start`, 'POST', { revision:dialog.startRevision, view:'topology' });
        } catch (error) {
          failure = error.message || '启动失败';
          topology = await refreshTopology();
        }
        const latest = runtimeFrom(topology, id);
        entry.status = startOutcome(latest);
        if (failure && latest?.phase === 'stopped' && entry.status === 'unconfirmed') entry.status = 'failed';
        if (entry.status === 'failed') entry.message = failure || '请查看运行状态';
        renderCopyDialog();
      }
      await h.refreshService();
      for (const [id, entry] of dialog.startStates) {
        if (!['unknown','unconfirmed'].includes(entry.status)) continue;
        const runtime = knownProgress(id);
        if (runtime) entry.status = startOutcome(runtime);
      }
    } catch (error) {
      dialog.error = error.message || '暂时无法读取组织状态，请稍后重试。';
    } finally {
      if (copyDialog === dialog) dialog.busy = false;
      renderCopyDialog();
    }
  }

  function step1BodyHtml(dialog) {
    const h = helpers();
    const esc = h.escape;
    const units = visibleUnits(dialog);
    const { errors } = validateUnitNames(dialog);
    const descCount = Math.max(0, (dialog.context?.units?.length || 1) - 1);
    const repos = activeRepositories(dialog);

    const unitRows = units.map(unit => {
      const err = errors.get(unit.sourceId);
      const val = dialog.names[unit.sourceId] ?? '';
      return `<div class="org-copy-unit-row">
        <div class="org-copy-unit-src"><strong>${esc(unit.name)}</strong><small>${esc(unit.sourceId)}</small></div>
        <div class="org-copy-unit-dst">
          <input type="text" maxlength="40" data-copy-name="${esc(unit.sourceId)}" value="${esc(val)}" aria-label="${esc(unit.name)} 新名称" placeholder="输入全局唯一名称（最多 40 字）">
          ${err ? `<p class="field-error">${esc(err)}</p>` : ''}
        </div>
      </div>`;
    }).join('');

    const repoRows = repos.length
      ? repos.map(srcRepo => {
          const rawVal = dialog.repositories[srcRepo] ?? '';
          const repoErr = validateRepoInput(rawVal);
          return `<div class="org-copy-map-row" data-copy-repo-row="${esc(srcRepo)}"><span>源仓库 <code>${esc(srcRepo)}</code></span><div class="org-copy-unit-dst"><input type="text" data-copy-repo="${esc(srcRepo)}" value="${esc(rawVal)}" placeholder="必填，如 owner/repo 或 GitHub 链接" autocomplete="off">${repoErr ? `<p class="field-error">${esc(repoErr)}</p>` : ''}</div></div>`;
        }).join('')
      : '<p class="muted">此复制范围未配置 GitHub 仓库。</p>';

    const repRows = dialog.replacements.map((row, idx) => `<div class="org-copy-replace-row" data-replace-index="${idx}">
      <input type="text" data-copy-replace-from="${idx}" value="${esc(row.from)}" placeholder="原文本（精确区分大小写）" maxlength="500">
      <span aria-hidden="true">→</span>
      <input type="text" data-copy-replace-to="${idx}" value="${esc(row.to)}" placeholder="替换为" maxlength="500">
      <button type="button" class="btn quiet" data-action="copy-remove-replace" data-index="${idx}">删除</button>
    </div>`).join('');

    return `
      <div class="org-copy-section">
        <label class="org-copy-checkbox"><input type="checkbox" id="org-copy-include-desc"${dialog.includeDescendants ? ' checked' : ''}${descCount === 0 ? ' disabled' : ''}><span>同时复制 ${descCount} 个下级组织（含设置、提示词与技能文件）</span></label>
      </div>
      <div class="org-copy-section">
        <h3>目标上级组织</h3>
        ${h.renderOrgTreeSelector({ nodes: h.getNodes(), selectedId: dialog.parentId, searchQuery: dialog.treeSearch, action: 'copy-select-parent', inputId: 'org-copy-tree-search' })}
      </div>
      <div class="org-copy-section">
        <div class="org-copy-section-head">
          <h3>新组织名称（全局唯一）</h3>
          <div class="org-copy-prefix-bar">
            <input type="text" id="org-copy-prefix" value="${esc(dialog.prefixInput)}" placeholder="批量前缀（如 TTJF）" maxlength="20">
            <button type="button" class="btn secondary" data-action="copy-apply-prefix">按前缀生成</button>
          </div>
        </div>
        <div class="org-copy-unit-table">${unitRows}</div>
      </div>
      <div class="org-copy-section">
        <h3>目标 GitHub 仓库（不复制认证凭据）</h3>
        <div class="org-copy-repo-list">${repoRows}</div>
      </div>
      <div class="org-copy-section">
        <div class="org-copy-section-head">
          <h3>名称与提示词文本替换（仅作用于组织设置与提示词）</h3>
          <button type="button" class="btn secondary" data-action="copy-add-replace">添加替换规则</button>
        </div>
        <div class="org-copy-replace-list">${repRows || '<p class="muted">暂无额外文本替换规则。目标仓库变更也会自动加入替换规则。</p>'}</div>
      </div>`;
  }

  function step2BodyHtml(dialog) {
    const h = helpers();
    const esc = h.escape;
    const plan = dialog.plan;
    const unitBySource = new Map(visibleUnits(dialog).map(u => [u.sourceId, u]));
    const { errors } = validateUnitNames(dialog);

    const unitsHtml = (plan?.units || []).map(unit => {
      const err = errors.get(unit.sourceId);
      const val = dialog.names[unit.sourceId] ?? unit.node.name;
      const srcName = unitBySource.get(unit.sourceId)?.name || unit.sourceId;
      return `<tr>
        <td>${esc(srcName)}</td>
        <td><input type="text" maxlength="40" data-copy-plan-name="${esc(unit.sourceId)}" value="${esc(val)}">${err ? `<p class="field-error">${esc(err)}</p>` : ''}</td>
        <td>${unit.seed ? '含原组织配置与提示词' : '默认配置'} · ${Number(unit.skillFileCount) || 0} 个技能文件</td>
      </tr>`;
    }).join('');

    const hits = plan?.hits || [];
    const hitsHtml = hits.length
      ? `<ul class="org-copy-hit-list">${hits.map(hit => {
          const srcName = dialog.names[hit.sourceId] || hit.sourceId;
          const checked = hit.included !== false && !dialog.excludedHits.includes(hit.id);
          return `<li class="org-copy-hit-item"><label><input type="checkbox" data-copy-hit="${esc(hit.id)}"${checked ? ' checked' : ''}><span><strong>[${esc(srcName)}] ${esc(hit.fieldLabel || hit.field)}</strong>：<code>${esc(hit.contextBefore)}</code><mark>${esc(hit.from)} → ${esc(hit.to)}</mark><code>${esc(hit.contextAfter)}</code></span></label></li>`;
        }).join('')}</ul>`
      : '<p class="muted">当前规则下没有文本替换命中项。</p>';

    const untouched = plan?.untouched || [];
    const untouchedHtml = untouched.length
      ? `<div class="org-copy-untouched"><p>以下技能文件将按原样复制。创建后可按需修改其中保留的原词。</p><ul>${untouched.map(item => `<li><code>${esc(item.location)}</code>（含「${esc(item.from)}」${Number(item.count) || 0} 处）</li>`).join('')}</ul></div>`
      : '';

    const warnings = plan?.warnings || [];
    const warningsHtml = warnings.length
      ? `<div class="org-copy-warnings" role="status">${warnings.map(w => `<p>${esc(w.message)}</p>`).join('')}</div>`
      : '';

    const followUps = Array.isArray(plan?.followUps) ? plan.followUps : [];
    const followUpPreview = followUps.length
      ? `<p class="muted">创建后将引导完成 ${followUps.length} 项仓库与来源接入步骤（GitHub 连接、开启来源、绑定上级仓库）。</p>`
      : '';

    return `
      ${dialog.notice ? `<div class="org-copy-notice" role="status">${esc(dialog.notice)}</div>` : ''}
      <div class="org-copy-section">
        <h3>即将创建的组织（${plan?.units?.length || 0} 个 · 默认停止状态）</h3>
        <table class="org-copy-preview-table"><thead><tr><th>源组织</th><th>新组织名称</th><th>将复制内容</th></tr></thead><tbody>${unitsHtml}</tbody></table>
      </div>
      <div class="org-copy-section">
        <h3>文本替换命中项（默认全选，取消勾选则保留原文）</h3>
        ${hitsHtml}
        ${untouchedHtml}
      </div>
      ${warningsHtml}
      ${followUpPreview}`;
  }

  function step4BodyHtml(dialog) {
    const h = helpers();
    const esc = h.escape;

    const unitsHtml = dialog.savedUnits.map(unit => {
      const startState = dialog.startStates.get(unit.newId) || { status: 'idle', message: '' };
      const label = githubSetupNote(unit.newId) || {
        started:'已启动', starting:'启动中', blocked:'等待设置，暂不能启动', unconfirmed:'已发起启动，状态待确认', unknown:'运行状态待确认',
        stopping:'停止中，请稍后启动', cleanup:'等待清理，暂不能启动',
        failed:`启动受阻：${startState.message}`, idle:'已创建（未启动）',
      }[startState.status];
      return `<li class="org-copy-created-item"><span><strong>${esc(unit.name)}</strong> <small>${esc(unit.newId)}</small></span><span class="muted">${esc(label)}</span></li>`;
    }).join('');

    const fuHtml = dialog.followUps.length
      ? dialog.followUps.map(item => {
          const key = followUpKey(item);
          const state = dialog.followUpStates.get(key);
          const done = state?.status === 'done';
          const running = state?.status === 'running' || state?.status === 'loading';
          let actionHtml = '';
          if (item.kind === 'connect-github') {
            const tokenSupported = !!state?.connectionView?.tokenSupported;
            actionHtml = done
              ? '<span class="status-pill" data-runtime-state="running"><i></i>已连接</span>'
              : `<div class="org-copy-fu-form">
                  <div class="org-copy-fu-fields">
                    <label>仓库 <input type="text" data-fu-repo="${esc(key)}" value="${esc(state?.repository || item.repository)}" placeholder="owner/repo"></label>
                    <label>方式 <select data-fu-method="${esc(key)}"><option value="existing"${state?.method !== 'token' ? ' selected' : ''}>本机 GitHub CLI</option>${tokenSupported ? `<option value="token"${state?.method === 'token' ? ' selected' : ''}>Token（安全存储）</option>` : ''}</select></label>
                    ${state?.method === 'token'
                      ? `<label>Token <input type="password" data-fu-token="${esc(key)}" value="${esc(state?.token || '')}" autocomplete="off"></label>`
                      : `<label>CLI <input type="text" data-fu-cli="${esc(key)}" value="${esc(state?.cli || '')}" placeholder="自动发现或填写路径"></label>`}
                  </div>
                  <div class="org-copy-fu-btns">
                    <button type="button" class="btn secondary" data-action="copy-fu-connect" data-key="${esc(key)}"${running ? ' disabled' : ''}>${running ? '正在连接检查…' : '验证并连接 GitHub'}</button>
                    ${running && githubJobs.get(item.instanceId)?.jobId ? `<button type="button" class="btn quiet" data-action="copy-fu-cancel" data-key="${esc(key)}">取消检查</button>` : ''}
                  </div>
                </div>`;
          } else if (item.kind === 'enable-github') {
            const waitingConnect = !isFollowUpDone(dialog, 'connect-github', item.instanceId);
            actionHtml = done
              ? '<span class="status-pill" data-runtime-state="running"><i></i>已开启</span>'
              : `<button type="button" class="btn secondary" data-action="copy-fu-enable" data-key="${esc(key)}"${running || waitingConnect ? ' disabled' : ''}>${running ? '正在开启…' : waitingConnect ? '等待连接完成后开启' : '开启 GitHub 来源'}</button>`;
          } else if (item.kind === 'select-parent-repository') {
            const isCopiedParent = dialog.savedUnits.some(u => u.newId === item.parentId);
            const waitingParent = isCopiedParent && (!isFollowUpDone(dialog, 'connect-github', item.parentId) || !isFollowUpDone(dialog, 'enable-github', item.parentId));
            actionHtml = done
              ? '<span class="status-pill" data-runtime-state="running"><i></i>已绑定上级仓库</span>'
              : `<button type="button" class="btn secondary" data-action="copy-fu-parent-repo" data-key="${esc(key)}"${running || waitingParent ? ' disabled' : ''}>${running ? '正在获取并校验（大仓库首次可能需要数分钟）…' : waitingParent ? '等待上级 GitHub 就绪' : `绑定上级仓库（${esc(item.repository)}）`}</button>`;
          }
          const titleText = item.kind === 'connect-github' ? `连接 GitHub（${item.repository}）`
            : item.kind === 'enable-github' ? `开启 GitHub 来源（${item.repository}）`
            : `选择上级仓库（${item.repository}）`;
          return `<li class="org-copy-fu-item" data-follow-up="${esc(key)}"><div class="org-copy-fu-head"><div><strong>${esc(item.name)}</strong><span> · ${esc(titleText)}</span></div>${actionHtml}</div>${state?.error ? `<p class="field-error" role="alert">${esc(state.error)}</p>` : ''}</li>`;
        }).join('')
      : '<p class="muted">没有需要额外执行的 GitHub 或上级仓库衔接步骤，可直接按需启动新建组织。</p>';

    const readyParentFollowUps = dialog.followUps.filter(item => {
      if (item.kind !== 'select-parent-repository') return false;
      const state = dialog.followUpStates.get(followUpKey(item));
      if (!state || state.status === 'done') return false;
      const isCopiedParent = dialog.savedUnits.some(u => u.newId === item.parentId);
      return !isCopiedParent || (isFollowUpDone(dialog, 'connect-github', item.parentId) && isFollowUpDone(dialog, 'enable-github', item.parentId));
    });
    const batchParentRunning = readyParentFollowUps.some(item => dialog.followUpStates.get(followUpKey(item))?.status === 'running');
    const batchParentHtml = readyParentFollowUps.length >= 2
      ? `<div class="org-copy-fu-batch">
          <button type="button" class="btn primary" data-action="copy-fu-parent-repo-all"${batchParentRunning || dialog.batchParentBusy ? ' disabled' : ''}>${batchParentRunning || dialog.batchParentBusy ? '正在批量获取并绑定上级仓库（大仓库首次可能需要数分钟）…' : `一键绑定全部下级仓库（${readyParentFollowUps.length} 个）`}</button>
          <span class="muted">首次拉取大仓库可能需要数分钟，后续部门将自动复用本地校验快照，几秒即可完成。</span>
        </div>`
      : '';

    return `
      ${dialog.notice ? `<div class="org-copy-notice" role="status">${esc(dialog.notice)}</div>` : ''}
      <div class="org-copy-section">
        <h3>已创建组织</h3>
        <ul class="org-copy-created-list">${unitsHtml}</ul>
      </div>
      <div class="org-copy-section">
        <h3>后续配置步骤（按依赖顺序）</h3>
        ${batchParentHtml}
        <ul class="org-copy-fu-list">${fuHtml}</ul>
      </div>`;
  }

  function renderCopyDialog() {
    const h = helpers();
    if (!copyDialog || !h || !h.connected()) {
      modalHost.hidden = true;
      modalHost.replaceChildren();
      return;
    }
    const esc = h.escape;
    const dialog = copyDialog;
    const srcName = h.node(dialog.sourceId)?.name || dialog.sourceId;
    modalHost.hidden = false;

    const stepNum = dialog.phase === 'step2' ? 2 : ['step3', 'uncertain'].includes(dialog.phase) ? 3 : dialog.phase === 'step4' ? 4 : 1;
    let body = '';
    let footLeft = '<span class="muted">新建组织默认保持停止，不自动开启未验证来源或凭据。</span>';
    let footActions = '';

    if (dialog.phase === 'loading') {
      body = '<p role="status">正在读取源组织与子部门配置…</p>';
      footActions = `<button type="button" class="btn secondary" data-action="copy-dialog-close">取消</button>`;
    } else if (dialog.phase === 'error') {
      body = `<p class="field-error" role="alert">${esc(dialog.error)}</p>`;
      footActions = `<button type="button" class="btn secondary" data-action="copy-dialog-close">关闭</button>`;
    } else if (dialog.phase === 'step1') {
      body = step1BodyHtml(dialog);
      const localErr = validateStep1Inputs(dialog);
      footLeft = `<span id="org-copy-step1-hint" class="${localErr ? 'field-error' : 'muted'}">${esc(localErr || '新建组织默认保持停止，不自动开启未验证来源或凭据。')}</span>`;
      footActions = `<button type="button" class="btn secondary" data-action="copy-dialog-close">取消</button><button type="button" class="btn primary" data-action="copy-to-preview"${dialog.planLoading || localErr ? ' disabled' : ''}>${dialog.planLoading ? '正在生成预览…' : '下一步：预览变更'}</button>`;
    } else if (dialog.phase === 'step2') {
      body = step2BodyHtml(dialog);
      const { valid } = validateUnitNames(dialog);
      footLeft = dialog.planStale ? '<span class="muted">名称已调整，提交前将重新生成摘要确认。</span>' : footLeft;
      footActions = `<button type="button" class="btn secondary" data-action="copy-back-step1"${dialog.planLoading || dialog.busy ? ' disabled' : ''}>上一步</button>${dialog.planStale ? `<button type="button" class="btn secondary" data-action="copy-refresh-plan"${dialog.planLoading || !valid ? ' disabled' : ''}>刷新预览</button>` : ''}<button type="button" class="btn primary" data-action="copy-commit"${dialog.planLoading || dialog.busy || !valid ? ' disabled' : ''}>${dialog.planLoading ? '正在刷新…' : '确认复制并创建'}</button>`;
    } else if (dialog.phase === 'uncertain') {
      body = '<p role="status">还没有确认所有步骤的结果。请勿重新创建同一个团队。</p>';
      footActions = '<button type="button" class="btn primary" data-action="copy-commit">核实并继续</button>';
    } else if (dialog.phase === 'step3') {
      body = '<p role="status" data-team-provision>' + (dialog.teamProject
        ? '正在提交项目和团队设置，等待确认…' : '正在创建新组织并复制配置、权限和技能…') + '</p>';
      footActions = `<button type="button" class="btn primary" disabled>正在创建…</button>`;
    } else if (dialog.phase === 'step4') {
      body = step4BodyHtml(dialog);
      const starts = [...dialog.startStates].filter(([,entry]) => entry.status !== 'started');
      const allStarted = dialog.startStates.size > 0 && !starts.length;
      const available = starts.filter(([id]) => !githubSetupNote(id));
      const waiting = !allStarted && !available.length;
      const startLabel = waiting ? '等待 GitHub 设置完成' : available.some(([,entry]) => canStartCopy(entry)) ? '一键启动新建组织' : '刷新启动状态';
      footLeft = '<span class="muted">也可以关闭此窗口，在组织列表中查看运行状态。</span>';
      footActions = `<button type="button" class="btn secondary" data-action="copy-start-batch"${dialog.busy || allStarted || waiting ? ' disabled' : ''}>${dialog.busy ? '正在处理…' : allStarted ? '已全部启动' : startLabel}</button><button type="button" class="btn primary" data-action="copy-dialog-close"${dialog.busy ? ' disabled' : ''}>完成</button>`;
    }

    if (dialog.teamProject && ['step1', 'step2'].includes(dialog.phase)) {
      body = '<p class="org-copy-notice">将新建项目「' + esc(dialog.teamProject.name) +
        '」，由新团队负责。下面填写的目标仓库也会加入项目。原团队的登录信息不会复制。</p>' + body;
    }
    modalHost.innerHTML = `<div class="org-modal-backdrop" role="presentation"><div class="org-modal is-wide" id="org-copy-modal" role="dialog" aria-modal="true" aria-labelledby="org-copy-title"><div class="org-modal-head"><div><h2 id="org-copy-title">复制组织 · ${esc(srcName)}</h2><p class="org-modal-sub">步骤 ${stepNum} / 4 · ${['配置范围与替换', '核对变更预览', '提交创建', '后续接入与启动'][stepNum - 1]}</p></div><button type="button" class="btn quiet" data-action="copy-dialog-close"${dialog.busy || dialog.phase === 'step3' ? ' disabled' : ''}>关闭</button></div><div class="org-modal-body">${body}<p class="field-error" id="org-copy-error" role="alert"${dialog.error && dialog.phase !== 'error' ? '' : ' hidden'}>${esc(dialog.error)}</p></div><div class="org-modal-foot">${footLeft}<div class="org-modal-actions">${footActions}</div></div></div></div>`;
  }

  function updateValidationRows(selector, inputAttr, rowParentSelector, submitAction, isDisabled) {
    if (!copyDialog) return;
    const { errors, valid } = validateUnitNames(copyDialog);
    for (const row of modalHost.querySelectorAll(selector)) {
      const input = row.querySelector(`[${inputAttr}]`);
      const srcId = input?.getAttribute(inputAttr);
      if (!srcId) continue;
      let errEl = row.querySelector('.field-error');
      const err = errors.get(srcId);
      if (err) {
        if (!errEl) {
          errEl = document.createElement('p');
          errEl.className = 'field-error';
          row.querySelector(rowParentSelector)?.append(errEl);
        }
        errEl.textContent = err;
      } else {
        errEl?.remove();
      }
    }
    const nextBtn = modalHost.querySelector(`[data-action="${submitAction}"]`);
    if (nextBtn) nextBtn.disabled = isDisabled(valid);
  }
  const updateStep1ValidationOnly = () => {
    updateValidationRows(
      '.org-copy-unit-row', 'data-copy-name', '.org-copy-unit-dst', 'copy-to-preview',
      () => copyDialog.planLoading || Boolean(validateStep1Inputs(copyDialog)),
    );
    for (const row of modalHost.querySelectorAll('[data-copy-repo-row]')) {
      const srcRepo = row.getAttribute('data-copy-repo-row');
      const err = validateRepoInput(copyDialog.repositories?.[srcRepo]);
      let errEl = row.querySelector('.field-error');
      if (err) {
        if (!errEl) {
          errEl = document.createElement('p');
          errEl.className = 'field-error';
          row.querySelector('.org-copy-unit-dst')?.append(errEl);
        }
        errEl.textContent = err;
      } else {
        errEl?.remove();
      }
    }
    const hint = modalHost.querySelector('#org-copy-step1-hint');
    if (hint) {
      const localErr = validateStep1Inputs(copyDialog);
      hint.className = localErr ? 'field-error' : 'muted';
      hint.textContent = localErr || '新建组织默认保持停止，不自动开启未验证来源或凭据。';
    }
  };
  const updateStep2ValidationOnly = () => updateValidationRows(
    '.org-copy-preview-table tbody tr', 'data-copy-plan-name', 'td:nth-child(2)', 'copy-commit',
    valid => copyDialog.planLoading || copyDialog.busy || !valid,
  );

  function updateCopyTreeOptions() {
    const h = helpers();
    if (!copyDialog || !h) return;
    const optionsEl = modalHost.querySelector('.org-tree-options');
    if (!optionsEl) return;
    optionsEl.innerHTML = h.treeSelectorRowsHtml({
      nodes: h.getNodes(),
      selectedId: copyDialog.parentId,
      searchQuery: copyDialog.treeSearch,
      action: 'copy-select-parent',
    });
  }

  async function syncOrgStatus(instanceId) {
    const h = helpers();
    const host = document.getElementById('org-copy-status-banner');
    if (!host || !h || !h.connected()) return;
    const node = h.node(instanceId);
    if (!node?.origin) {
      host.hidden = true;
      host.replaceChildren();
      return;
    }
    const epoch = ++statusEpoch;
    try {
      const seedStatus = await h.apiClient().api(`/api/system/instances/${encodeURIComponent(instanceId)}/superagent/copy-seed/status`);
      if (epoch !== statusEpoch || !host.isConnected) return;

      const items = [];
      if (seedStatus?.state === 'failed') {
        const reason = seedStatus.reason || seedStatus.failed?.reason || '初始配置未能成功写入数据库，当前组织禁止启动，请重新应用或放弃。';
        host.hidden = false;
        host.innerHTML = `<div class="org-copy-failed-banner" id="org-copy-failed-banner" role="alert">
          <div>
            <strong>复制后的初始配置尚未生效，启动已被阻止</strong>
            <p>${h.escape(reason)}</p>
          </div>
          <div class="org-copy-failed-actions">
            <button type="button" class="btn primary" data-action="copy-seed-reapply" data-id="${h.escape(instanceId)}">重新应用初始配置</button>
            <button type="button" class="btn danger" data-action="copy-seed-discard" data-id="${h.escape(instanceId)}">放弃并按默认配置启动</button>
          </div>
        </div>`;
        return;
      }

      if (seedStatus?.state === 'pending') {
        items.push('初始配置将在首次启动本组织时自动应用');
      }

      const [settings, conn, parentRepo] = await Promise.all([
        h.apiClient().api(`/api/system/instances/${encodeURIComponent(instanceId)}/superagent/settings`).catch(() => null),
        h.apiClient().api(`/api/system/instances/${encodeURIComponent(instanceId)}/superagent/github/connection`).catch(() => null),
        h.apiClient().api(`/api/system/instances/${encodeURIComponent(instanceId)}/superagent/parent-repository`).catch(() => null),
      ]);
      if (epoch !== statusEpoch || !host.isConnected) return;
      const ghBlock = githubSourceBlock(settings)?.value;
      const hasRepoConfig = Boolean(ghBlock?.config?.repository);
      const setup = observeGithubSetup(instanceId, conn);
      if (setup) {
        items.push(setup);
      } else if (conn?.available && hasRepoConfig && !conn.connection?.configured) {
        items.push(`尚未连接 GitHub 仓库（${ghBlock.config.repository}），请前往「任务引擎 → 来源」完成连接`);
      } else if (conn?.connection?.configured && !ghBlock?.enabled) {
        items.push(`GitHub 来源已连接（${ghBlock.config.repository}）但尚未开启`);
      }
      if (parentRepo?.selected && parentRepo.selected.parentId !== node.parent) {
        items.push('当前直属上级已变化，建议重新核对上级仓库绑定');
      }

      let batchChildren = [];
      let batchRepository = '';
      if (!setup && ghBlock?.enabled && ghBlock?.config?.repository && conn?.connection?.configured) {
        const directChildren = (h.getNodes() || []).filter(child => child.parent === instanceId && child.kind !== 'worker');
        if (directChildren.length) {
          const childStates = await Promise.all(directChildren.map(async child => {
            const pr = await h.apiClient().api(`/api/system/instances/${encodeURIComponent(child.id)}/superagent/parent-repository`).catch(() => null);
            return { child, pr };
          }));
          if (epoch !== statusEpoch || !host.isConnected) return;
          batchRepository = ghBlock.config.repository;
          batchChildren = childStates
            .filter(({ pr }) => !(pr?.selected && pr.selected.parentId === instanceId && pr.selected.repository === batchRepository))
            .map(({ child }) => ({ id: child.id, name: child.name }));
          if (batchChildren.length) {
            items.push(`尚有 ${batchChildren.length} 个直属下级部门未绑定上级仓库（${batchRepository}）`);
          }
        }
      }

      if (!items.length) {
        batchBindContext = null;
        host.hidden = true;
        host.replaceChildren();
        return;
      }
      batchBindContext = batchChildren.length ? { instanceId, repository: batchRepository, children: batchChildren } : null;
      const originName = node.origin.sourceName || h.node(node.origin.sourceId)?.name || node.origin.sourceId || '原组织';
      const batchBindHtml = batchBindContext
        ? `<div class="org-copy-batch-bind">
            <p class="muted">首次拉取大仓库可能需要数分钟，后续部门将自动复用本地校验快照，几秒即可完成。</p>
            <div class="org-copy-banner-actions">
              <button type="button" class="btn primary" data-action="copy-sync-children-parent-repo">${h.escape(`一键为 ${batchChildren.length} 个下级部门绑定上级仓库`)}</button>
            </div>
            <ul id="org-copy-batch-bind-list" class="org-copy-batch-bind-list">
              ${batchChildren.map(child => `<li data-child-id="${h.escape(child.id)}"><strong>${h.escape(child.name)}</strong><span class="muted" data-bind-status>等待中</span></li>`).join('')}
            </ul>
          </div>`
        : '';
      host.hidden = false;
      host.innerHTML = `<div class="org-copy-followup-banner" role="status">
        <strong>复制后续待办（复制自 ${h.escape(originName)}）</strong>
        <ul>${items.map(text => `<li>${h.escape(text)}</li>`).join('')}</ul>
        ${batchBindHtml}
        <a class="org-blocker-link" href="${h.escape(`${h.organizationBase}/${encodeURIComponent(instanceId)}/connections`)}">前往来源与仓库设置</a>
      </div>`;
    } catch (error) {
      if (epoch === statusEpoch && host.isConnected) {
        batchBindContext = null;
        if (error?.status && error.status >= 400) {
          host.hidden = false;
          host.innerHTML = `<div class="org-copy-failed-banner" role="alert"><div><strong>暂时无法读取复制配置状态</strong><p>${h.escape(error.message || '请前往部署与运行检查组织状态后重试。')}</p></div></div>`;
        } else {
          host.hidden = true;
          host.replaceChildren();
        }
      }
    }
  }

  async function handleBatchBindChildren() {
    const h = helpers();
    const ctx = batchBindContext;
    const host = document.getElementById('org-copy-status-banner');
    if (!h || !ctx || !ctx.children.length || !host) return;
    const epochSnapshot = statusEpoch;
    const btn = host.querySelector('[data-action="copy-sync-children-parent-repo"]');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在获取并绑定上级仓库…';
    }
    const remaining = [];
    for (const child of ctx.children) {
      if (statusEpoch !== epochSnapshot || !host.isConnected) return;
      const row = [...host.querySelectorAll('#org-copy-batch-bind-list [data-child-id]')].find(el => el.dataset.childId === child.id);
      const statusEl = row?.querySelector('[data-bind-status]');
      if (statusEl) {
        statusEl.className = 'muted';
        statusEl.textContent = '正在获取并校验（大仓库首次可能需要数分钟）…';
      }
      try {
        const current = await h.apiClient().api(`/api/system/instances/${encodeURIComponent(child.id)}/superagent/parent-repository`);
        await h.apiClient().api(`/api/system/instances/${encodeURIComponent(child.id)}/superagent/parent-repository`, 'PUT', {
          revision: current.revision,
          parentId: ctx.instanceId,
          repository: ctx.repository,
        });
        if (statusEpoch === epochSnapshot && statusEl) {
          statusEl.className = 'status-pill';
          statusEl.dataset.runtimeState = 'running';
          statusEl.textContent = '已绑定';
        }
      } catch (error) {
        remaining.push(child);
        if (statusEpoch === epochSnapshot && statusEl) {
          statusEl.className = 'field-error';
          statusEl.textContent = `失败：${error.message || '绑定失败'}`;
        }
      }
    }
    if (statusEpoch !== epochSnapshot || !host.isConnected) return;
    ctx.children = remaining;
    if (!remaining.length) {
      h.announce('已为全部直属下级部门绑定上级仓库。');
      await syncOrgStatus(ctx.instanceId);
      return;
    }
    if (btn && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = `重试失败的 ${remaining.length} 个下级部门`;
    }
    h.announce(`有 ${remaining.length} 个下级部门绑定失败，请查看详情后重试。`);
  }

  async function handleSeedRecovery(instanceId, kind) {
    const h = helpers();
    const banner = document.getElementById('org-copy-failed-banner');
    if (!banner || !h) return;
    for (const btn of banner.querySelectorAll('button')) btn.disabled = true;
    try {
      await h.apiClient().api(`/api/system/instances/${encodeURIComponent(instanceId)}/superagent/copy-seed/${kind}`, 'POST', {});
      h.announce(kind === 'reapply' ? '已重新应用复制的初始配置，现在可以启动组织。' : '已清除未生效的复制配置，可按默认配置启动。');
      await syncOrgStatus(instanceId);
      await h.refreshService();
    } catch (error) {
      for (const btn of banner.querySelectorAll('button')) btn.disabled = false;
      h.announce(error.message || '处理复制配置失败，请重试。');
    }
  }

  page.addEventListener('click', event => {
    const target = event.target.closest('[data-action]');
    if (!target || target.disabled) return;
    const { action, id, key, index } = target.dataset;
    if (action === 'copy-org-open') { void openCopyDialog(id); return; }
    if (action === 'copy-seed-reapply') { void runCopyMutation(handleSeedRecovery, id, 'reapply'); return; }
    if (action === 'copy-seed-discard') { void runCopyMutation(handleSeedRecovery, id, 'discard'); return; }
    if (action === 'copy-sync-children-parent-repo') { void runCopyMutation(handleBatchBindChildren); return; }
    if (!copyDialog) return;

    if (action === 'copy-dialog-close') { closeCopyDialog(); return; }
    if (action === 'copy-select-parent' && id) { copyDialog.parentId = id; renderCopyDialog(); return; }
    if (action === 'copy-apply-prefix') {
      const h = helpers();
      copyDialog.names = buildSuggestedNames(visibleUnits(copyDialog), h.getNodes(), copyDialog.prefixInput);
      renderCopyDialog();
      return;
    }
    if (action === 'copy-add-replace') {
      copyDialog.replacements.push({ from: '', to: '' });
      renderCopyDialog();
      return;
    }
    if (action === 'copy-remove-replace') {
      const idx = Number(index);
      if (Number.isInteger(idx) && idx >= 0) copyDialog.replacements.splice(idx, 1);
      renderCopyDialog();
      return;
    }
    if (action === 'copy-to-preview') { void refreshCopyPlan(copyDialog, true); return; }
    if (action === 'copy-back-step1') {
      copyDialog.phase = 'step1';
      copyDialog.error = '';
      renderCopyDialog();
      return;
    }
    if (action === 'copy-refresh-plan') { void refreshCopyPlan(copyDialog, false); return; }
    if (action === 'copy-commit') { void runCopyMutation(submitCopyPlan, copyDialog); return; }
    if (action === 'copy-fu-connect' && key) { void runCopyMutation(executeConnectGithub, copyDialog, key); return; }
    if (action === 'copy-fu-cancel' && key) { void runCopyMutation(cancelConnectGithub, copyDialog, key); return; }
    if (action === 'copy-fu-enable' && key) { void runCopyMutation(executeEnableGithub, copyDialog, key); return; }
    if (action === 'copy-fu-parent-repo' && key) { void runCopyMutation(executeSelectParentRepository, copyDialog, key); return; }
    if (action === 'copy-fu-parent-repo-all') { void runCopyMutation(executeAllParentRepositories, copyDialog); return; }
    if (action === 'copy-start-batch') { void runCopyMutation(startCopiedBatch, copyDialog); return; }
  });

  page.addEventListener('input', event => {
    if (!copyDialog) return;
    const t = event.target;
    if (t.id === 'org-copy-tree-search') {
      copyDialog.treeSearch = t.value;
      updateCopyTreeOptions();
      return;
    }
    if (t.id === 'org-copy-prefix') {
      copyDialog.prefixInput = t.value;
      return;
    }
    if (t.dataset.copyName) {
      copyDialog.names[t.dataset.copyName] = t.value;
      updateStep1ValidationOnly();
      return;
    }
    if (t.dataset.copyRepo) {
      copyDialog.repositories[t.dataset.copyRepo] = t.value;
      updateStep1ValidationOnly();
      return;
    }
    if (t.dataset.copyReplaceFrom !== undefined) {
      const idx = Number(t.dataset.copyReplaceFrom);
      if (copyDialog.replacements[idx]) copyDialog.replacements[idx].from = t.value;
      updateStep1ValidationOnly();
      return;
    }
    if (t.dataset.copyReplaceTo !== undefined) {
      const idx = Number(t.dataset.copyReplaceTo);
      if (copyDialog.replacements[idx]) copyDialog.replacements[idx].to = t.value;
      updateStep1ValidationOnly();
      return;
    }
    if (t.dataset.copyPlanName) {
      copyDialog.names[t.dataset.copyPlanName] = t.value;
      copyDialog.planStale = true;
      updateStep2ValidationOnly();
      return;
    }
    if (t.dataset.fuRepo) {
      const s = copyDialog.followUpStates.get(t.dataset.fuRepo);
      if (s) s.repository = t.value;
      return;
    }
    if (t.dataset.fuToken) {
      const s = copyDialog.followUpStates.get(t.dataset.fuToken);
      if (s) s.token = t.value;
      return;
    }
    if (t.dataset.fuCli) {
      const s = copyDialog.followUpStates.get(t.dataset.fuCli);
      if (s) s.cli = t.value;
    }
  });

  page.addEventListener('change', event => {
    if (!copyDialog) return;
    const t = event.target;
    if (t.id === 'org-copy-include-desc') {
      copyDialog.includeDescendants = t.checked;
      renderCopyDialog();
      return;
    }
    if (t.dataset.copyPlanName) {
      copyDialog.names[t.dataset.copyPlanName] = t.value;
      void refreshCopyPlan(copyDialog, false);
      return;
    }
    if (t.dataset.copyHit) {
      const hitId = t.dataset.copyHit;
      if (t.checked) copyDialog.excludedHits = copyDialog.excludedHits.filter(id => id !== hitId);
      else if (!copyDialog.excludedHits.includes(hitId)) copyDialog.excludedHits.push(hitId);
      void refreshCopyPlan(copyDialog, false);
      return;
    }
    if (t.dataset.fuMethod) {
      const s = copyDialog.followUpStates.get(t.dataset.fuMethod);
      if (s) {
        s.method = t.value;
        renderCopyDialog();
      }
    }
  });

  modalHost.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeCopyDialog();
  });

  document.addEventListener('jarvis:composition-discard', () => {
    copyDialog = null;
    batchBindContext = null;
    statusEpoch++;
    modalHost.hidden = true;
    modalHost.replaceChildren();
  });

  window.jarvisCopyUI = {
    githubSetupNote,
    openCopyDialog,
    syncOrgStatus,
    closeCopyDialog,
  };
})();
