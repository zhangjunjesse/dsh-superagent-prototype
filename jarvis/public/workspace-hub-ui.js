(() => {
  'use strict';

  const base = '/api/workspace-hub/';
  const list = value => Array.isArray(value) ? value : [];
  const nameOf = file => typeof file === 'string' ? file : file?.path || file?.name;
  const readOnly = source => source?.writePolicy === 'readonly-link';
  const sourceType = kind => kind === 'git' || kind === 'git-tree' ? 'git'
    : ['folder', 'directory', 'file'].includes(kind) ? 'folder' : null;

  function size(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '大小未知';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let index = 0;
    while (bytes >= 1024 && index < units.length - 1) {
      bytes /= 1024;
      index++;
    }
    return Number(bytes.toFixed(2)) + ' ' + units[index];
  }

  // Server explanations are displayable, raw tool output and internal labels aren't.
  function explanation(value) {
    if (typeof value !== 'string' || !/\p{Script=Han}/u.test(value) ||
        /[\r\n<>]|\b(?:\w*Error|fatal|undefined|null|ENOENT|EACCES|EPERM|ENOSPC|SQLITE_\w+)\b|[a-z]+\s+[a-z]+\s+[a-z]+/i.test(value)) return '';
    const text = value.replace(/[\s-]/g, '');
    if (/DSH宿主|dshsuperagent|主Session|执行器Session|扇出|研判|准入|拍板|定夺|下发|承接|收口|归口|护栏|卡点|搁置|结项|打回|浮层|底层工单|回执|暂存池|附着|速选区|标色/i.test(text) ||
        /收拢|原子写入|配置种子|复制种子|回读|去噪视图|步骤心跳|底层协议|接力链路|统一事件流|收录|版次|进程代次|介入程度|托管少打扰|虚拟入口|上游前置依赖|只读询问|解绑/.test(text) ||
        /项目视图|总览视图|推进与计划|计划分类|随手记|普通Worker|DSHAgent|下级实例|实例配置|进入实例|推理等级/i.test(text)) return '';
    return value.trim();
  }

  function failure(error, fallback) {
    const known = error.status >= 400 && error.status < 500 || error.status === 503;
    return (known && explanation(error.message)) || fallback;
  }

  function needsReview(item) {
    return item?.interrupted === true || item?.recoveryRequired === true ||
      item?.status === 'interrupted' || item?.status === 'recovery-required';
  }

  function receiptIdOf(receipt) {
    return [receipt?.receiptId, receipt?.id].find(id => typeof id === 'string' && id.trim());
  }

  function canUndo(receipt) {
    if (!receiptIdOf(receipt) || receipt.undone || receipt.undoneAt) return false;
    if (typeof receipt.canUndo === 'boolean') return receipt.canUndo;
    return receipt.ok !== false || (receipt.refUpdated === true && receipt.afterHead !== receipt.beforeHead);
  }

  function operationFailure(error, git, undo, conflicts, review) {
    const fallback = review || !list(conflicts).length ? '无法确认操作结果。'
      : undo ? '文件有变化，未能撤销。' : '文件有冲突。';
    const reason = review ? explanation(error.message) || fallback : failure(error, fallback);
    const warning = explanation(error.warning);
    // A conflict list alone says nothing about how far a write got. Only
    // the explicit Git check before writing guarantees no files changed.
    if (!review && !warning && git && !undo && error.status === 409 &&
        /^(本机|工作区)还有未提交的?改动，请先处理。?$/.test(reason)) {
      return reason + ' 原目录没有改动。';
    }
    const details = [reason, warning].filter(text => text && !(review && text.includes('原目录没有改动')));
    const text = [...new Set(details)].join(' ') || fallback;
    return text.includes('请先核对目录文件') ? text : text + ' 请先核对目录文件。';
  }

  function create({ client, el, getProject, getMatter, getOrganizations, scope, isSaving }) {
    let disposed = false;
    const enabled = () => !disposed && client.state?.workspaceHub === true;
    const get = path => client.api(base + path, 'GET');
    const post = (path, body) => client.api(base + path, 'POST', body);

    function button(label, click, style = 'pm-btn-ghost') {
      const node = el('button', style, label);
      node.type = 'button';
      node.addEventListener('click', click);
      return node;
    }

    function notice() {
      const node = el('div', 'pm-wh-notice');
      node.setAttribute('role', 'status');
      return node;
    }

    function say(node, text, tone = '') {
      node.className = ('pm-wh-notice ' + tone).trim();
      node.textContent = text;
    }

    function projectEditor(project) {
      const original = project?.assets;
      const sources = [...list(original?.sources)];
      // Detection also returns display-only fields that the project API rejects.
      const details = new Map();
      const hasPrimary = () => sources.some(source => !readOnly(source));
      const card = el('fieldset', 'pm-wh pm-wh-assets');
      const title = el('legend', 'pm-wh-title', '项目目录与素材');
      const rows = el('ul', 'pm-wh-list');
      const entry = el('div', 'pm-wh-entry');
      const input = el('input', 'pm-input');
      input.placeholder = '粘贴本机目录路径或 Git 仓库地址';
      input.setAttribute('aria-label', input.placeholder);
      input.autocomplete = 'off';
      input.spellcheck = false;
      const detect = button('自动识别', identify, 'pm-btn-ghost primary-tint');
      const actions = el('div', 'pm-wh-row');
      const hint = el('span', 'pm-wh-meta');
      const message = notice();
      let extra = false, busy = false;
      const add = button('添加附加目录', () => {
        extra = !extra;
        if (!extra) input.value = '';
        say(message, '');
        render();
        (entry.hidden ? add : input).focus();
      }, 'pm-text-btn');
      const check = button('检查目录', preflight, 'pm-text-btn');
      entry.append(input, detect);
      actions.append(add, check);
      card.append(title, rows, hint, entry, actions, message);
      input.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        identify();
      });
      input.addEventListener('input', () => say(message, ''));

      function render() {
        rows.replaceChildren();
        sources.forEach((source, index) => {
          const row = el('li', 'pm-wh-row');
          const main = el('div', 'pm-wh-main');
          const line = el('div', 'pm-wh-row');
          const kind = sourceType(source.kind);
          line.append(el('strong', '', kind === 'git' ? 'Git 仓库' : kind === 'folder' ? '普通文件夹' : '其他来源'));
          if (readOnly(source)) line.append(el('span', 'pm-wh-badge', '只读'));
          const remove = button('移除', () => {
            sources.splice(index, 1);
            extra = false;
            render();
            say(message, '保存后会从项目中移除，原文件会保留。');
            (entry.hidden ? add : input).focus();
          }, 'pm-text-btn danger');
          remove.setAttribute('aria-label', '移除 ' + source.alias);
          const info = details.get(source) || source;
          const labels = [
            source.defaultBranch && '默认分支 ' + source.defaultBranch,
            info.packageManager, ...list(info.envFiles).map(nameOf),
            info.hasSubmodules && '包含子模块',
            Number.isFinite(info.estimatedBytes) && size(info.estimatedBytes),
          ].filter(Boolean);
          main.append(line, el('div', 'pm-wh-path', source.localPath || source.remoteUrl || source.alias));
          if (labels.length) main.append(el('div', 'pm-wh-meta', labels.join(' · ')));
          row.append(main, remove);
          rows.append(row);
        });
        rows.hidden = !sources.length;
        entry.hidden = hasPrimary() && !extra;
        hint.hidden = entry.hidden;
        add.setAttribute('aria-expanded', String(extra));
        add.textContent = extra ? '取消添加' : '添加附加目录';
        check.hidden = !sources.length;
        hint.textContent = extra ? '粘贴附加目录或仓库地址，添加后只供查看。'
          : '可选。也可以稍后再添加。';
      }

      function setBusy(value) {
        busy = value;
        card.disabled = value || isSaving();
        card.setAttribute('aria-busy', String(value));
      }

      function valid() {
        if (!enabled() || busy) return false;
        if (!input.value.trim()) return true;
        say(message, '请先点「自动识别」，或清空地址后保存。', 'pm-wh-warning');
        input.focus();
        return false;
      }

      async function identify() {
        if (!enabled() || !card.isConnected || busy || isSaving() || entry.hidden) return;
        const value = input.value.trim();
        if (!value) {
          say(message, '请先粘贴目录路径或仓库地址。', 'pm-wh-warning');
          input.focus();
          return;
        }
        setBusy(true);
        say(message, '正在识别…');
        try {
          const { detected } = await post('detect', { input: value });
          if (!enabled()) return;
          if (!['git', 'folder'].includes(detected?.kind) || !detected.alias ||
              !(detected.localPath || detected.remoteUrl)) throw new Error();
          if (sources.some(item => detected.localPath ? item.localPath === detected.localPath
            : item.remoteUrl === detected.remoteUrl)) {
            say(message, '项目中已经有这个目录或仓库了。', 'pm-wh-warning');
            input.value = '';
            return;
          }
          const { kind, localPath, remoteUrl, defaultBranch, recommendedWritePolicy } = detected;
          const alias = detected.alias.normalize('NFC').trim();
          const source = { alias, kind, writePolicy: extra || hasPrimary() ? 'readonly-link' : recommendedWritePolicy };
          if (localPath) source.localPath = localPath;
          if (remoteUrl) source.remoteUrl = remoteUrl;
          if (defaultBranch) source.defaultBranch = defaultBranch;
          let suffix = 2;
          while (sources.some(item => item.alias.normalize('NFC').toLowerCase() === source.alias.toLowerCase())) {
            source.alias = alias + '-' + suffix++;
          }
          details.set(source, detected);
          sources.push(source);
          input.value = '';
          extra = false;
          render();
          const warning = explanation(detected.warning);
          say(message, '已添加，保存项目后生效。' + warning, warning ? 'pm-wh-warning' : 'pm-wh-success');
        } catch (error) {
          say(message, failure(error, '没能识别这个地址。请检查路径和访问权限后重试。'), 'pm-wh-warning');
        } finally {
          setBusy(false);
        }
      }

      function changed() {
        return JSON.stringify(sources) !== JSON.stringify(list(original?.sources));
      }

      async function preflight() {
        if (!card.isConnected || !valid() || !sources.length) return;
        setBusy(true);
        say(message, '正在检查目录和磁盘空间…');
        try {
          const body = project && !changed() ? { projectIds: [project.id] }
            : { scopes: [{ ...(project && { projectId: project.id }), sources }] };
          const result = await post('preflight', body);
          if (!enabled()) return;
          const notes = [...list(result.checks).filter(item => item?.ok === false), ...list(result.warnings)]
            .map(item => explanation(typeof item === 'string' ? item : item?.message)).filter(Boolean);
          const free = Number.isFinite(result.diskFreeBytes) && '磁盘剩余 ' + size(result.diskFreeBytes);
          say(message, [result.ok ? '目录可用' : '请检查目录和访问权限', free, ...notes].filter(Boolean).join(' · '),
            !result.ok || notes.length ? 'pm-wh-warning' : 'pm-wh-success');
        } catch (error) {
          say(message, failure(error, '暂时无法检查目录，请稍后重试。'), 'pm-wh-warning');
        } finally {
          setBusy(false);
        }
      }

      render();
      return {
        card, valid,
        dirty: () => changed() || Boolean(input.value.trim()),
        sync(saving = isSaving()) { card.disabled = busy || saving; },
        payload() {
          if (!enabled() || !changed()) return {};
          return { assets: {
            ...original, sources: [...sources],
            dependencyCache: { strategy: 'auto', ...original?.dependencyCache },
            env: { inheritHost: true, ...original?.env },
          } };
        },
      };
    }

    // Keep one card per open view and one in-flight write per task across
    // background refreshes, closing a sheet and switching between views.
    const views = new Map();
    const writes = new Set();
    // History can omit the interrupted operation. Block writes for that revision
    // until the server confirms the undo of the exact receipt.
    const pendingUndos = new Map();
    let undoScope;
    const workOf = matter => matter?.activeWorkRef || matter?.workRef || matter?.workRefs?.[0];

    function delivery(slot, matter) {
      const identity = scope();
      if (identity !== undoScope) {
        pendingUndos.clear();
        undoScope = identity;
      }
      const workRef = workOf(matter);
      if (!workRef || !enabled()) {
        views.delete(slot);
        return null;
      }
      const sources = list(getProject(matter.projectId)?.assets?.sources);
      const undoKey = (revName, kind) => JSON.stringify([workRef, revName, kind]);
      const key = JSON.stringify([identity, matter.id, matter.projectId, workRef]);
      const sourceKey = JSON.stringify(sources);
      const previous = views.get(slot);
      const stamp = [matter.updatedAt, matter.status, matter.fileCount].join('|');
      if (previous?.key === key && previous.sourceKey === sourceKey) {
        if (previous.stamp !== stamp) {
          previous.stamp = stamp;
          previous.load();
        }
        return previous.card;
      }

      const card = el('section', 'pm-wh pm-wh-delivery');
      card.hidden = true;
      card.setAttribute('aria-label', '代码与文件交付');
      const peer = [...views.values()].find(other => other.key === key && other.recovery);
      const view = {
        key, sourceKey, stamp, card, workRef, load, applyResult, refreshPending: false,
        recovery: peer?.recovery,
        preferredRev: previous?.key === key ? previous.preferredRev : undefined,
      };
      views.set(slot, view);
      const current = () => enabled() && views.get(slot) === view && scope() === identity &&
        workOf(getMatter(matter.id)) === workRef && getMatter(matter.id)?.projectId === matter.projectId;
      let loading, data, selected;
      let receipts = new Map();
      const pendingResults = new Map();
      const reviews = new Map();
      const readHistory = () => get('revisions/' + encodeURIComponent(workRef));

      function applyResult(revName, receipt, recovery) {
        if (!current()) return;
        if (recovery) {
          view.recovery = recovery;
          if (receipt.receiptId) reviews.delete(revName);
          pendingResults.delete(revName);
          view.refreshPending = true;
          renderRecovery(receipt);
          return;
        }
        reviews.delete(revName);
        receipts.set(revName, receipt);
        // An earlier read cannot tell us whether this write succeeded.
        if (loading) view.refreshPending = true;
        if (view.refreshPending) pendingResults.set(revName, receipt);
        if (selected?.revName === revName && !card.hidden) render(receipt === null);
      }

      function renderRecovery(receipt, failed = false) {
        card.hidden = false;
        card.replaceChildren(el('strong', 'pm-wh-title', '代码与文件交付'),
          el('div', 'pm-wh-warning', receipt.warning));
        showConflicts(card, receipt.conflicts);
        if (failed) {
          card.append(el('div', 'pm-wh-warning', '暂时无法核对最新记录，请稍后重试。'),
            button('重试', event => { if (card.contains(event.currentTarget)) load(); }));
        }
      }

      async function load() {
        if (!current()) return;
        const recovery = view.recovery;
        if (writes.has(workRef) || (loading && !recovery)) {
          view.refreshPending = true;
          return;
        }
        if (recovery?.request && loading === recovery.request) return;
        // Supersede any read started before the interruption. Both views also
        // share the same request when either one retries after a failed read.
        const startRecovery = recovery && !recovery.request;
        const request = recovery ? (recovery.request ??= readHistory()) : readHistory();
        loading = request;
        view.refreshPending = false;
        try {
          if (recovery) {
            renderRecovery(recovery.receipt);
            if (startRecovery) {
              for (const other of views.values()) {
                if (other !== view && other.recovery === recovery) other.load();
              }
            }
          }
          const result = await request;
          if (loading !== request || !current() || view.refreshPending) return;
          const revisions = result?.workRef !== workRef ? [] : list(result.revisions).filter(item => item?.revName && (!item.workRef || item.workRef === workRef)
            && (!item.projectId || item.projectId === matter.projectId));
          if (!revisions.length) {
            if (recovery || reviews.has(selected?.revName)) throw new Error();
            card.hidden = true;
            card.replaceChildren();
            return;
          }
          data = { ...result, revisions };
          const latest = result.currentRev?.revName || result.currentRev;
          const preferred = revisions.find(item => item.revName === view.preferredRev);
          if (!preferred) view.preferredRev = undefined;
          selected = preferred || revisions.find(item => item.revName === latest) || revisions.at(-1);
          // A read queued before the write may still see the old history.
          receipts = new Map(pendingResults);
          pendingResults.clear();
          if (recovery && !recovery.receipt.receiptId) reviews.set(recovery.revName, recovery.receipt);
          for (const [key, pending] of pendingUndos) {
            if (pending.workRef !== workRef) continue;
            const confirmed = historyEntries(pending.kind).some(item => item?.revName === pending.revName &&
              (!item.workRef || item.workRef === workRef) && receiptIdOf(item) === pending.receiptId &&
              (item.undone === true || item.undoneAt));
            if (confirmed) pendingUndos.delete(key);
          }
          view.recovery = undefined;
          render();
        } catch (error) {
          if (loading !== request || !current() || view.refreshPending) return;
          const pending = recovery?.receipt || reviews.get(selected?.revName);
          if (pending) {
            if (recovery) recovery.request = undefined;
            renderRecovery(pending, true);
            return;
          }
          card.hidden = error.status === 404;
          card.replaceChildren();
          if (!card.hidden) {
            card.append(el('strong', 'pm-wh-title', '代码与文件交付'),
              el('div', 'pm-wh-warning', failure(error, '暂时无法查看交付版本。')), button('重试', load));
          }
        } finally {
          if (loading === request) {
            loading = undefined;
            if (view.refreshPending) load();
          }
        }
      }

      function historyEntries(kind) {
        const latest = kind === 'git' ? data.latestLandings : data.latestWritebacks;
        return Array.isArray(latest) ? latest : Object.values(latest || {});
      }

      function history(kind, alias) {
        return historyEntries(kind).find(item => item && item.revName === selected.revName &&
          (!item.workRef || item.workRef === workRef) && (!item.alias || !alias || item.alias === alias) &&
          !item.undone && !item.undoneAt && (needsReview(item) || item.ok !== false || canUndo(item)));
      }

      function render(undone = false) {
        if (view.recovery) return;
        card.hidden = false;
        const header = el('div', 'pm-wh-row');
        header.append(el('strong', 'pm-wh-title pm-wh-main', '代码与文件交付'));
        if (data.revisions.length > 1) {
          const pick = el('select', 'pm-select');
          pick.setAttribute('aria-label', '选择交付版本');
          for (const rev of data.revisions) pick.append(new Option(rev.revName, rev.revName));
          pick.value = selected.revName;
          pick.addEventListener('change', () => {
            selected = data.revisions[pick.selectedIndex];
            view.preferredRev = selected.revName;
            render();
            card.querySelector('select')?.focus();
          });
          header.append(pick);
        } else header.append(el('span', 'pm-wh-badge', selected.revName));
        card.replaceChildren(header);

        const { revName } = selected;
        const kind = sourceType(selected.kind);
        const candidates = sources.filter(item => item.kind === kind);
        const writable = candidates.filter(item => !readOnly(item));
        const source = selected.alias ? sources.find(item => item.alias === selected.alias)
          : writable.length === 1 ? writable[0] : candidates.length === 1 ? candidates[0] : null;
        const alias = selected.alias || source?.alias;
        const git = kind === 'git';
        const pendingKey = undoKey(revName, kind);
        const pendingUndo = pendingUndos.get(pendingKey);
        const latest = receipts.has(revName) ? receipts.get(revName) : history(kind, alias);
        const receipt = !pendingUndo || receiptIdOf(latest) === pendingUndo.receiptId ? latest : null;
        const receiptId = pendingUndo?.receiptId || receiptIdOf(receipt);
        const pending = pendingUndo || reviews.get(revName);
        const interruptions = list(data.interrupted).filter(item => item && (
          (item.revName && item.revName === revName) ||
          (item.receiptId && receiptId && item.receiptId === receiptId) ||
          (!item.revName && !item.receiptId)));
        const taskInterrupted = interruptions.length > 0;
        const undoAllowed = !pendingUndo && !taskInterrupted && canUndo(receipt);
        const review = taskInterrupted || needsReview(pending) || needsReview(receipt) || receipt?.ok === false;
        const changed = selected.changedFiles ?? selected.changes ?? selected.files ?? receipt?.changedFiles
          ?? receipt?.operations?.filter(item => item.action !== 'skipped');
        const files = (Array.isArray(changed) ? changed : [...list(selected.docs), ...list(selected.media)]).map(nameOf).filter(Boolean);
        const count = selected.changedFileCount ?? selected.fileCount ?? (Array.isArray(changed) ? changed.length : undefined);
        const summary = [Number.isInteger(count) ? '改动了 ' + count + ' 个文件' : '已生成交付版本', selected.summary,
          files.slice(0, 3).join('、') + (files.length > 3 ? ' 等' : '')].filter(Boolean);
        card.append(el('div', 'pm-wh-path', summary.join(' · ')));
        const actions = el('div', 'pm-wh-row');
        const message = notice();
        const result = el('div');
        card.append(result, actions, message);
        const patch = receipt?.mode === 'patch';
        const branch = receipt?.targetBranch;
        if (review) {
          const warnings = [pending?.warning, receipt?.warning, ...list(receipt?.warnings), ...interruptions.map(item => item.warning)]
            .map(item => explanation(typeof item === 'string' ? item : item?.message)).filter(Boolean);
          if (!pendingUndo && ((!taskInterrupted && needsReview(receipt)) || (pending && undoAllowed))) {
            warnings.unshift('上次操作中途中断，请先核对目录文件，再决定是否撤销。');
          } else if (receipt || !warnings.length) {
            warnings.unshift('这个版本有操作中断，结果还未确认。请先核对目录文件。');
          }
          for (const warning of new Set(warnings)) result.append(el('div', 'pm-wh-warning', warning));
          if (pending) showConflicts(result, pending.conflicts);
        } else if (undone) {
          say(message, git ? '已撤销这次操作。' : '已撤销这次写回。', 'pm-wh-success');
        }
        if (pendingUndo || taskInterrupted) {
          actions.append(button('重新检查', () => {
            if (!current() || !card.contains(actions) || loading || writes.has(workRef)) return;
            if (pendingUndo) updateViews(pendingUndo, { revName, receipt: pendingUndo });
            load();
          }));
          if (!receipt) return;
        }
        if (selected.kind === 'file') {
          result.append(el('div', 'pm-wh-meta', '文件保留在交付区。'));
        } else if (receipt) {
          if (!review) {
            const outcome = !git ? '已写回原目录' : patch ? '改动已应用到工作区，尚未提交。' :
              receipt.mode === 'branch' ? '已创建分支' : '已合并到分支';
            result.append(el('div', 'pm-wh-success', outcome + (git && !patch && branch ? ' ' + branch : '')));
          }
          if (patch && receipt.patchPath) result.append(el('div', 'pm-wh-path', receipt.patchPath));
          if (receipt.backupDir) result.append(el('div', 'pm-wh-path', '备份保存在 ' + receipt.backupDir));
          if ((review || !git) && list(receipt.conflicts).length) {
            result.append(el('div', 'pm-wh-warning', review ? '以下文件有冲突，请逐一核对。' : '以下文件有冲突，保留了原文件。'));
            showConflicts(result, receipt.conflicts);
          }
          if (undoAllowed) {
            const label = !git ? '撤销这次写回' : patch ? (review ? '撤销这次应用' : '撤销这次改动') :
              receipt.mode === 'branch' ? '撤销新建分支' : '撤销这次合并';
            actions.append(button(label, () => submit('undo')));
          }
        } else if (readOnly(source)) {
          result.append(el('div', 'pm-wh-meta', '这个目录只供查看，改动保留在交付区。'));
        } else if (git && source?.remoteUrl && !source.localPath) {
          result.append(el('div', 'pm-wh-meta', '这个仓库只有远程地址。合并或应用改动需要本机仓库。'));
        } else if (!kind || (source && source.kind !== kind) || (!alias && (!git || candidates.length > 1))) {
          result.append(el('div', 'pm-wh-warning', '无法确定原目录，请核对项目设置。'));
        } else {
          if (source?.localPath) result.append(el('div', 'pm-wh-path', source.localPath));
          if (git) {
            result.append(el('div', 'pm-wh-meta', '合并会更新本机当前分支。也可以只修改工作区里的文件，稍后自己提交。'));
            actions.append(button('合并到分支', () => submit('merge'), 'pm-btn-solid'),
              button('应用改动到工作区（不提交）', () => submit('patch')));
          } else {
            if (!review) result.append(el('div', 'pm-wh-meta', '文件还在交付区，点击写回后才会修改原目录。'));
            actions.append(button('写回原目录', () => submit('writeback'), 'pm-btn-solid'));
          }
        }

        function updateViews(record, recovery) {
          // The initiating view might have closed during the request.
          for (const other of views.values()) {
            if (other !== view && other.workRef === workRef) other.applyResult(revName, record, recovery);
          }
          if (current() && card.contains(actions)) applyResult(revName, record, recovery);
        }

        async function submit(action) {
          if (view.recovery || loading || !actions.isConnected || !current() || writes.has(workRef)) return;
          if (taskInterrupted || pendingUndos.has(pendingKey)) return;
          const undo = action === 'undo';
          const path = undo ? 'undo' : git ? 'land' : 'writeback';
          const body = undo ? { kind, workRef, receiptId }
            : { workRef, revName, ...(alias && { alias }), ...(git && { mode: action }) };
          const controls = card.querySelectorAll('button, select');
          controls.forEach(node => { node.disabled = true; });
          say(message, undo ? '正在撤销…' : git ? '正在处理代码…' : '正在写回…');
          writes.add(workRef);
          try {
            const reply = await post(path, body);
            if (!enabled() || scope() !== identity) return;
            const record = undo ? reply.result : reply.receipt;
            const ok = undo ? reply.undone : git ? reply.landed : reply.written;
            const interrupted = needsReview(record) || needsReview(reply) || needsReview(reply.error);
            if (!record || record.workRef && record.workRef !== workRef ||
                record.revName && record.revName !== revName || record.alias && alias && record.alias !== alias ||
                (!interrupted && (ok !== true || record.ok === false)) ||
                (undo && (interrupted || record.conflicts?.length))) {
              throw Object.assign(new Error(record?.warning || reply.warning || reply.error), {
                interrupted, conflicts: record?.conflicts || reply.conflicts,
              });
            }
            const next = undo ? null : { ...record, mode: record.mode || action };
            if (interrupted) {
              next.interrupted = true;
              next.warning ??= reply.warning || reply.error;
              next.conflicts ??= reply.conflicts;
              next.backupDir ??= reply.backupDir;
            }
            updateViews(next);
          } catch (error) {
            if (!enabled() || scope() !== identity) return;
            const conflicts = error.conflicts || error.blockers;
            const interrupted = needsReview(error) || needsReview(error.receipt) ||
              /^(?:interrupted|recovery[-_]required)$/i.test(error.code);
            const reason = operationFailure(error, git, undo, conflicts, interrupted);
            if (interrupted) {
              const receipt = { kind, workRef, revName, receiptId: undo ? receiptId : undefined,
                interrupted: true, recoveryRequired: true, canUndo: false,
                warning: reason, conflicts };
              if (undo && receiptId) pendingUndos.set(pendingKey, receipt);
              updateViews(receipt, { revName, receipt });
              return;
            }
            if (!current() || !card.contains(actions)) return;
            say(message, reason, 'pm-wh-warning');
            showConflicts(message, conflicts);
          } finally {
            writes.delete(workRef);
            if (current() && card.contains(actions)) controls.forEach(node => { node.disabled = false; });
            for (const other of views.values()) {
              if (other.workRef === workRef && other.refreshPending) other.load();
            }
          }
        }
      }
      load();
      return card;
    }

    function showConflicts(parent, conflicts) {
      if (!list(conflicts).length) return;
      const files = el('ul', 'pm-wh-list');
      for (const conflict of conflicts) {
        const saved = conflict?.savedAs;
        const file = (nameOf(conflict) || '') + (saved ? '，另存为 ' + saved : '');
        const line = [file, explanation(conflict?.reason)].filter(Boolean).join(' · ');
        if (line) files.append(el('li', 'pm-wh-path', line));
      }
      parent.append(files);
    }

    const panels = [];
    const pendingSlots = new Set();
    let cleaning = false;
    function cleanup(id) {
      const root = el('div', 'pm-wh-cleanup');
      const panel = el('div', 'pm-wh pm-wh-space');
      panel.id = id + '-panel';
      panel.hidden = true;
      const toggle = button('空间清理', () => {
        if (!enabled()) return;
        panel.hidden = !panel.hidden;
        toggle.setAttribute('aria-expanded', String(!panel.hidden));
        if (!panel.hidden && !cleaning) {
          say(message, '');
          refresh();
        }
      }, 'pm-text-btn');
      toggle.id = id;
      toggle.setAttribute('aria-controls', panel.id);
      toggle.setAttribute('aria-expanded', 'false');
      const message = notice();
      const content = el('div');
      const slotControls = new Map();
      panel.append(message, content);
      root.append(toggle, panel);
      let sequence = 0;

      async function refresh() {
        if (!enabled()) return;
        const request = ++sequence;
        slotControls.clear();
        content.replaceChildren(el('div', 'pm-wh-meta', '正在统计旧工作区…'));
        const [data, statusData] = await Promise.all([
          get('legacy-workspaces').catch(error => ({ error })),
          get('status').catch(() => null),
        ]);
        if (!enabled() || request !== sequence) return;
        if (!Number.isFinite(data?.totalBytes) || !Array.isArray(data.organizations)) {
          content.replaceChildren(el('div', 'pm-wh-warning', failure(data?.error || {}, '暂时无法统计空间。')), button('重试', refresh));
        } else {
          const available = data.reclaimableBytes ?? data.totalBytes;
          const names = new Map(getOrganizations().map(org => [org.id, org.name]));
          const rows = el('ul', 'pm-wh-list');
          for (const org of data.organizations) {
            const row = el('li', 'pm-wh-row');
            const key = org.id || org.organizationId;
            const count = org.count ?? list(org.directories).filter(item => !item.active).length;
            if (!(count > 0)) continue;
            row.append(el('span', 'pm-wh-main', (org.name || names.get(key) || key) + ' · ' + count + ' 个'),
              el('span', '', size(org.reclaimableBytes ?? org.bytes)));
            rows.append(row);
          }
          content.replaceChildren(el('strong', 'pm-wh-title', '旧工作区可释放约 ' + size(available)), rows);
          if (available || rows.childElementCount) {
            const actions = el('div', 'pm-wh-row');
            const start = button('清理旧工作区', () => {
              const confirm = button('确认清理', clean, 'pm-btn-solid danger');
              actions.replaceChildren(el('span', 'pm-wh-main', '删除这些旧工作区？'),
                button('取消', () => { actions.replaceChildren(start); start.focus(); }), confirm);
              actions.querySelector('button').focus();
            });
            actions.append(start);
            content.append(el('p', 'pm-wh-meta', '只清理旧任务的工作区，不会影响正在运行的任务和代码仓库。每次最多清理 10 个目录，保留 24 小时后再删除。'), actions);
          }
        }
        showRecoverySlots(list(statusData?.recoverySlots));
      }

      function showRecoverySlots(slots) {
        if (!slots.length) return;
        const rows = el('ul', 'pm-wh-list');
        for (const slot of slots) {
          const slotId = slot?.slotId;
          if (typeof slotId !== 'string' || !slotId.trim() || slotControls.has(slotId)) continue;
          const row = el('li', 'pm-wh-row');
          const info = el('div', 'pm-wh-main');
          const reason = explanation(slot.recoveryReason);
          const readable = reason && !/\b(?:slot|worktree|recovery[-_]?required|dirty[-_]\w+)\b/i.test(reason);
          info.append(el('strong', '', slot.workRef || slot.projectKey || '工作目录'),
            el('div', 'pm-wh-meta', readable ? reason : '请先检查目录，保存或移走需要保留的文件。'));
          const action = button('已核对，重新启用', () => acknowledge(slotId, action));
          const feedback = notice();
          action.disabled = pendingSlots.has(slotId);
          slotControls.set(slotId, { action, feedback });
          row.append(info, action, feedback);
          rows.append(row);
        }
        if (rows.childElementCount) content.append(el('strong', 'pm-wh-title', '待核对工作目录'), rows);
      }

      async function acknowledge(slotId, action) {
        if (!enabled() || cleaning || pendingSlots.has(slotId) || panel.hidden ||
            !root.isConnected || !content.contains(action)) return;
        pendingSlots.add(slotId);
        for (const item of panels) item.syncSlot(slotId);
        let warning = '';
        try {
          const result = await post('slots/acknowledge', { slotId });
          if (result?.acknowledged !== true || result.slotId !== slotId) throw new Error();
        } catch (error) {
          warning = failure(error, error.status === 409 ? '目录里可能还有未处理的文件。' : '无法确认目录是否已重新启用，请刷新后再试。');
          if (error.status === 409 && !/保存|移走/.test(warning)) warning += ' 请先保存或移走需要保留的文件，再试一次。';
        } finally {
          pendingSlots.delete(slotId);
        }
        if (!enabled() || cleaning) return;
        for (const item of panels) {
          if (warning) item.syncSlot(slotId, warning);
          else item.finish('工作目录已重新启用。', 'pm-wh-success');
        }
      }

      async function clean(event) {
        if (!enabled() || cleaning || panel.hidden || !root.isConnected || !content.contains(event.currentTarget)) return;
        cleaning = true;
        for (const item of panels) item.start();
        let text, tone;
        try {
          const result = await post('cleanup-legacy', { dryRun: false });
          if (result.cleaned !== true || result.dryRun || !Number.isFinite(result.reclaimedBytes)) throw new Error();
          const skipped = Array.isArray(result.skippedDirs) ? result.skippedDirs.length : result.skippedDirs;
          text = '本次清理了 ' + size(result.reclaimedBytes) + (skipped ? '，跳过了 ' + skipped + ' 个目录。' : '。');
          if (result.reclaimedBytes) text += '保留 24 小时，删除后才会释放磁盘空间。';
          tone = 'pm-wh-success';
        } catch (error) {
          text = failure(error, '未能确认清理结果，请核对剩余空间。');
          tone = 'pm-wh-warning';
        } finally {
          cleaning = false;
          if (enabled()) for (const item of panels) item.finish(text, tone);
        }
      }

      panels.push({
        syncSlot(slotId, warning) {
          const controls = slotControls.get(slotId);
          if (!controls) return;
          if (!warning) say(message, '');
          controls.action.disabled = pendingSlots.has(slotId);
          say(controls.feedback, warning || '正在重新启用…', warning ? 'pm-wh-warning' : '');
        },
        start() {
          sequence++;
          slotControls.clear();
          say(message, '正在清理旧工作区…');
          content.replaceChildren();
        },
        finish(text, tone) {
          say(message, text, tone);
          if (!panel.hidden) refresh();
        },
      });
      return root;
    }

    const sidebarCleanup = cleanup('pm-wh-cleanup');
    const projectCleanup = cleanup('ph-wh-cleanup');
    return {
      projectEditor, delivery, cleanup: sidebarCleanup, projectCleanup,
      dispose() {
        disposed = true;
        for (const view of views.values()) view.card.remove();
        views.clear();
        pendingUndos.clear();
        sidebarCleanup.remove();
        projectCleanup.remove();
      },
    };
  }

  window.jarvisWorkspaceHub = { create };
})();
