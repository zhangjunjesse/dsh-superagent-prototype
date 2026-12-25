(() => {
  'use strict';
  const entry = document.getElementById('credentials-open');
  if (!entry) return;
  jarvis.ready.then(state => { entry.hidden = state?.globalCredentials !== true; }).catch(() => {});
  entry.addEventListener('click', open);
  function open() {
    const menu = document.getElementById('conversation-menu');
    if (menu) menu.open = false;
    if (document.getElementById('credential-dialog')) return;
    const dialog = document.createElement('dialog');
    dialog.id = 'credential-dialog';
    dialog.className = 'cred-dialog';
    dialog.setAttribute('aria-labelledby', 'cred-title');
    dialog.innerHTML = `<header><div><h2 id="cred-title">凭据管理</h2>
      <p>所有项目和部门共用。AI 可以按名称使用凭据，只能看到凭据名称和描述。</p></div>
      <button class="cred-close" type="button" aria-label="关闭凭据管理">×</button></header>
      <div class="cred-scroll">
        <div class="cred-status" role="status"></div>
        <div class="cred-list">
          <div class="cred-toolbar">
            <label><span class="sr-only">搜索凭据</span><input type="search" placeholder="搜索凭据名称或描述" autocomplete="off"></label>
            <button type="button" class="cred-primary" data-action="add">＋ 添加凭据</button>
          </div>
          <div class="cred-rows"></div>
        </div>
        <form hidden autocomplete="off" spellcheck="false">
          <label>名称（如 DEEPSEEK_API_KEY）<input name="variable" required maxlength="128" pattern="[A-Za-z_][A-Za-z0-9_]*" autocomplete="off" autocapitalize="none" placeholder="可用英文字母、数字和下划线，不能以数字开头"></label>
          <label>描述<input name="description" maxlength="500" autocomplete="off" placeholder="例如 应用测试使用的 DeepSeek 密钥"></label>
          <label>密钥内容<input name="secret" type="password" autocomplete="new-password" placeholder="输入密码、令牌或密钥"></label>
          <p class="cred-help">AI 能看到名称和描述，请勿在这两处填写密码或密钥。保存后无法查看密钥内容。</p>
          <footer><button type="button" data-action="back">取消</button><button type="submit" class="cred-primary">保存</button></footer>
        </form>
        <div class="cred-remove" hidden><h3>删除凭据</h3><p></p>
          <footer><button type="button" data-action="back">取消</button><button type="button" class="cred-danger">确认删除</button></footer>
        </div>
      </div>
      <footer class="cred-foot"><span></span><button type="button" data-action="reload">刷新</button></footer>`;
    const find = selector => dialog.querySelector(selector);
    const form = find('form'), variable = form.elements.variable, description = form.elements.description, secret = form.elements.secret;
    const list = find('.cred-list'), rows = find('.cred-rows'), removeBox = find('.cred-remove');
    const query = find('input[type=search]'), status = find('.cred-status');
    const reload = find('[data-action=reload]'), add = find('[data-action=add]');
    let view, editing, multiline, pending, saving = false, closed = false;
    const clearValue = () => { secret.value = ''; multiline = undefined; };
    const clean = () => { form.reset(); clearValue(); editing = undefined; };
    // A password input strips newlines on paste. Keep multiline tokens out of
    // the DOM and preserve their exact content until submit or cancellation.
    secret.addEventListener('paste', event => {
      const text = event.clipboardData?.getData('text/plain');
      if (!text || !/[\r\n]/.test(text)) return;
      event.preventDefault();
      multiline = text;
      secret.value = '••••••••';
      status.textContent = '已粘贴多行凭据，保存时保留换行。';
    });
    secret.addEventListener('beforeinput', () => {
      if (multiline !== undefined) { clearValue(); status.textContent = ''; }
    });
    secret.addEventListener('input', () => { multiline = undefined; });
    const leave = () => {
      if (closed || saving && !pending) return;
      pending?.abort();
      closed = true;
      clean();
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
      dialog.remove();
      window.removeEventListener('pagehide', pageHide);
      menu?.querySelector('summary')?.focus();
    };
    const pageHide = () => { saving = false; leave(); };
    const show = (panel, message = '', error = false) => {
      for (const section of [list, form, removeBox]) section.hidden = panel !== section;
      status.textContent = message;
      status.classList.toggle('cred-error', error);
      status.setAttribute('role', error ? 'alert' : 'status');
      find('.cred-foot span').textContent = view ? '共 ' + view.entries.length + ' 个凭据' : '';
      reload.hidden = panel !== list && !error;
    };
    const button = (label, name, fn) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.setAttribute('aria-label', label + ' ' + name);
      btn.addEventListener('click', fn);
      return btn;
    };
    const render = () => {
      rows.replaceChildren();
      const search = query.value.toLowerCase().trim();
      for (const item of view?.entries ?? []) {
        if (search && ![item.name, item.description].some(v => v.toLowerCase().includes(search))) continue;
        const row = document.createElement('div'), text = document.createElement('div'), name = document.createElement('code'), note = document.createElement('p');
        row.className = 'cred-row';
        name.textContent = item.name;
        note.textContent = item.description || '未填写描述';
        text.append(name, note);
        row.append(text, button('编辑', item.name, () => edit(item)), button('删除', item.name, () => {
          editing = item;
          show(removeBox);
          find('.cred-remove p').textContent = '删除 ' + item.name + ' 后，所有部门之后运行的命令都将无法使用它。正在运行的程序不受影响。';
          find('.cred-remove [data-action=back]').focus();
        }));
        rows.append(row);
      }
      if (view && !rows.childElementCount) {
        const empty = document.createElement('div');
        empty.className = 'cred-empty';
        empty.textContent = search ? '没有匹配的凭据' : '还没有凭据。添加后，各部门可以直接按名称使用。';
        rows.append(empty);
      }
    };
    function edit(item) {
      if (!view || saving) return;
      clean();
      editing = item;
      variable.value = item?.name ?? '';
      description.value = item?.description ?? '';
      secret.required = !item;
      secret.placeholder = item ? '已保存，留空则不更改' : '输入密码、令牌或密钥';
      show(form);
      variable.focus();
    }
    function back() { clean(); show(list); render(); query.focus(); }
    async function send(change) {
      if (saving || closed) return;
      const panel = !change ? list : change.action === 'remove' ? removeBox : form;
      saving = true;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);
      if (!change) pending = controller;
      const controls = dialog.querySelectorAll(change ? 'button,input' : 'button:not(.cred-close),input');
      controls.forEach(c => { c.disabled = true; });
      show(panel, change ? '正在保存…' : '正在读取凭据…');
      let succeeded = false;
      try {
        const replacing = Boolean(change && Object.hasOwn(change, 'value'));
        if (replacing) {
          secret.required = true;
          secret.placeholder = '请重新输入要保存的密钥内容';
        }
        const request = jarvis.api('/api/credentials', change ? 'PUT' : 'GET', change, controller.signal);
        // The client serializes synchronously. Don't keep a second copy in UI state.
        if (change) delete change.value;
        clearValue();
        const result = await request;
        if (closed) return;
        if (!Number.isSafeInteger(result?.revision) || !Array.isArray(result.entries) ||
            result.entries.some(row => typeof row?.name !== 'string' || typeof row?.description !== 'string' ||
              Object.keys(row).some(key => !['name','description'].includes(key)))) throw new Error();
        view = result;
        clean();
        if (change) query.value = '';
        render();
        show(list, !change ? '' : change.action === 'remove' ? '凭据已删除' : '凭据已保存');
        succeeded = true;
      } catch (error) {
        if (closed) return;
        const messages = { 403: '登录已失效，请重新打开工作台。', 409: '凭据名称重复或列表已更新，请检查名称或刷新。', 413: '密钥内容过长，请检查后重试。', 503: '无法访问本机凭据，请稍后重试。' };
        const detail = error.status === 400 ? '请检查凭据名称、描述和密钥内容。密钥内容不能超过 64 KB，名称和描述不能包含密码。' : '';
        show(panel, messages[error.status] || detail || (change ? '保存未确认，请刷新核对后再试。' : '读取失败，请重试。'), true);
      } finally {
        clearTimeout(timeout);
        pending = undefined;
        if (change) delete change.value;
        clearValue();
        saving = false;
        controls.forEach(c => { c.disabled = false; });
        add.disabled = !view;
        if (!closed && succeeded) query.focus();
      }
    }
    add.addEventListener('click', () => edit());
    query.addEventListener('input', render);
    reload.addEventListener('click', () => { clean(); send(); });
    for (const btn of dialog.querySelectorAll('[data-action=back]')) btn.addEventListener('click', back);
    find('.cred-close').addEventListener('click', leave);
    dialog.addEventListener('cancel', e => { e.preventDefault(); leave(); });
    dialog.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); leave(); }
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (saving || !view || form.hidden) return;
      send({ revision: view.revision, action: editing ? 'update' : 'create', name: variable.value.trim(),
        ...(editing ? { previousName: editing.name } : {}), description: description.value.trim(),
        ...(!editing || secret.value ? { value: multiline ?? secret.value } : {}) });
    });
    find('.cred-danger').addEventListener('click', () => {
      if (editing && !removeBox.hidden) send({ revision: view.revision, action: 'remove', name: editing.name });
    });
    window.addEventListener('pagehide', pageHide);
    document.body.append(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    send();
  }
})();
