import { ProcessPeer } from './ipc.mjs';

// The real business child runs unchanged. The test can expire its exact private RPC timer
// after the host has durably settled the turn and intentionally discarded the response.
const expirations = new Map(), call = ProcessPeer.prototype.call;
ProcessPeer.prototype.call = function (method, input, timeoutMs) {
  if (method !== 'session.run') return call.call(this, method, input, timeoutMs);
  const schedule = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const timer = schedule(fn, ms, ...args);
    expirations.set(input.requestId, () => { clearTimeout(timer); fn(...args); });
    return timer;
  };
  try { return call.call(this, method, input, timeoutMs).finally(() => expirations.delete(input.requestId)); }
  finally { globalThis.setTimeout = schedule; }
};
process.on('message', message => {
  if (message?.type === 'expire-dropped-preparation-response') expirations.get(message.requestId)?.();
});
await import('./child.mjs');
