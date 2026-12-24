
const assistantIdentity = { name: '贾维斯' };
function applyAssistantName(name) {
  assistantIdentity.name = name;
  document.querySelectorAll('[data-assistant-name]').forEach(node => { node.textContent = name; node.title = name; });
  document.querySelectorAll('[data-assistant-initial]').forEach(node => { node.textContent = Array.from(name)[0]; });
  document.getElementById('input').placeholder = '给' + name + '发消息';
  document.getElementById('composer-label').textContent = '给' + name + '发消息';
  document.title = (location.hash.startsWith('#settings/organization') ? '组织架构管理 · ' : location.hash === '#settings/model' ? '贾维斯模型 · ' : location.hash === '#settings' ? '基本设置 · ' : '') + name;
}

const jarvis = {
  state: null,
  url(path) { return (location.pathname.startsWith('/jarvis/') ? '/jarvis' : '') + path; },
  async api(path, method = 'GET', body, signal, onExecution) {
    const streaming = path === '/api/system' && method === 'GET' && typeof onExecution === 'function';
    const response = await fetch(jarvis.url(path), { method, signal, headers: { ...(streaming ? { Accept: 'application/x-ndjson' } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(method === 'GET' ? {} : { 'X-Jarvis-CSRF': jarvis.state.csrf }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (streaming && response.ok && response.headers?.get?.('content-type')?.startsWith('application/x-ndjson')) {
      return readOrganizationSettings(response, onExecution);
    }
    const value = await response.json();
    if (!response.ok) {
      const error = new Error(value.error || '请求失败，请重试');
      error.status = response.status;
      if (typeof value?.code === 'string') error.code = value.code;
      if (Array.isArray(value?.blockers)) error.blockers = value.blockers;
      throw error;
    }
    return value;
  },
  async refresh() {
    jarvis.state = await jarvis.api('/api/state');
    return jarvis.state;
  },
};
jarvis.ready = jarvis.refresh();
jarvis.ready.catch(() => {
  document.getElementById('chat-feedback').textContent = '无法加载工作区，请刷新页面重试';
  document.getElementById('send-message').disabled = true;
});


// Only the final, complete snapshot permits editing. Partial rows are display-only.
async function readOrganizationSettings(response, onExecution) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '', snapshot;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        const frame = JSON.parse(line);
        if (snapshot || !frame.value) throw new Error('组织设置响应无效，请重试。');
        if (frame.type === 'execution') onExecution(frame.value);
        else if (frame.type === 'snapshot') snapshot = frame.value;
        else throw new Error('组织设置响应无效，请重试。');
      }
      if (done) break;
    }
    if (pending || !snapshot || snapshot.view === 'topology') throw new Error('组织设置读取中断，请重试。');
    return snapshot;
  } finally {
    reader.releaseLock();
  }
}
