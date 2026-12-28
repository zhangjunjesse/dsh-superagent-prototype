
const assistantIdentity = { name: '贾维斯' };
function applyAssistantName(name) {
  assistantIdentity.name = name;
  document.querySelectorAll('[data-assistant-name]').forEach(node => { node.textContent = name; node.title = name; });
  document.querySelectorAll('[data-assistant-initial]').forEach(node => { node.textContent = Array.from(name)[0]; });
  document.getElementById('input').placeholder = '给' + name + '发消息';
  document.getElementById('composer-label').textContent = '给' + name + '发消息';
  document.title = (location.hash.startsWith('#settings/organization') ? '组织架构管理 · ' : location.hash === '#settings/model' ? '贾维斯模型 · ' : location.hash === '#settings' ? '基本设置 · ' : '') + name;
}

// Keep HTTP metadata with the exact response, outside the state JSON.
const stateEtags = new WeakMap();
let currentJarvisState = null;
let stateReadSequence = 0;
const jarvis = {
  get state() { return currentJarvisState; },
  set state(next) {
    const previous = currentJarvisState;
    currentJarvisState = next;
    if (previous && (previous.workspaceHub === true) !== (next?.workspaceHub === true)) {
      document.dispatchEvent(new Event('jarvis:workspace-hub-changed'));
    }
  },
  initialReleaseId: null,
  url(path) { return (location.pathname.startsWith('/jarvis/') ? '/jarvis' : '') + path; },
  stateEtag(state) { return stateEtags.get(state); },
  async api(path, method = 'GET', body, signal, onExecution, { etag, replaceState = false } = {}) {
    const streaming = path === '/api/system' && method === 'GET' && typeof onExecution === 'function';
    const readingState = path === '/api/state' && method === 'GET';
    const stateRead = readingState && ++stateReadSequence;
    const previousState = jarvis.state;
    const headers = {};
    if (streaming) headers.Accept = 'application/x-ndjson';
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET') headers['X-Jarvis-CSRF'] = jarvis.state.csrf;
    if (readingState && etag) headers['If-None-Match'] = etag;
    const response = await fetch(jarvis.url(path), {
      method, signal, headers, ...(readingState ? { cache: 'no-store' } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const responseTag = readingState ? response.headers?.get?.('ETag') : null;
    if (readingState && response.status === 304) return { notModified: true, etag: responseTag || etag };
    if (streaming && response.ok && response.headers?.get?.('content-type')?.startsWith('application/x-ndjson')) {
      return readOrganizationSettings(response, onExecution);
    }
    // During a restart an HTTP failure can have an empty or non-JSON body.
    let value;
    try { value = await response.json(); }
    catch (error) { if (response.ok) throw error; }
    if (!response.ok) {
      const error = new Error(value?.error || '请求失败，请重试');
      error.status = response.status;
      if (typeof value?.code === 'string') error.code = value.code;
      if (value?.busy && typeof value.busy === 'object') error.busy = value.busy;
      if (Array.isArray(value?.blockers)) error.blockers = value.blockers;
      if (Array.isArray(value?.conflicts)) error.conflicts = value.conflicts;
      if (value?.recoveryRequired === true) error.recoveryRequired = true;
      if (value?.interrupted === true) error.interrupted = true;
      if (typeof value?.warning === 'string') error.warning = value.warning;
      throw error;
    }
    if (response.status === 200 && responseTag) stateEtags.set(value, responseTag);
    // Chat applies only selected fields from its periodic state reads. A full
    // response can also grant or revoke workspace access. A 304 changes nothing.
    if (readingState && stateRead === stateReadSequence && !signal?.aborted && previousState === jarvis.state) {
      if (replaceState || !previousState) {
        jarvis.state = value;
      } else if ((previousState.workspaceHub === true) !== (value?.workspaceHub === true)) {
        jarvis.state = { ...previousState, workspaceHub: value?.workspaceHub === true };
      }
    }
    return value;
  },
  async refresh() {
    await jarvis.api('/api/state', 'GET', undefined, undefined, undefined, { replaceState: true });
    return jarvis.state;
  },
};
jarvis.ready = jarvis.refresh().then(state => {
  jarvis.initialReleaseId = state?.selfUpdate?.currentReleaseId ?? null;
  return state;
});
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
