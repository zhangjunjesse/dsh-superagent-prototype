import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCallSites } from 'node:util';

// The launcher and the installed plugin may come from different checkouts.
// Keep the rendezvous inside their shared process, never on the HTTP surface.
const slot = Symbol.for('SuperJarvis.localProfile.shutdown');
const signals = ['SIGTERM', 'SIGINT'];

export function registerLocalShutdown(close, host = process) {
  return host[slot]?.register(close) ?? (() => {});
}

export function localShutdownState(host = process) {
  return host[slot]?.state();
}

// DSH registers its two interrupt handlers while booting the profile. A second
// library can install handlers for the same signals, so count/order is unsafe.
function fromProfile(directory) {
  for (const { scriptName } of getCallSites(12)) {
    if (!scriptName?.startsWith('file:') || scriptName === import.meta.url) continue;
    const path = fileURLToPath(scriptName);
    return dirname(path) === directory && /^profile-boot(?:-[\w-]+)?\.js$/.test(basename(path));
  }
  return false;
}

export async function runLocalProfile(runCli, packageDir, host = process, startedAt = new Date().toISOString()) {
  if (host[slot]) throw new Error('A local DSH profile is already registered');
  const directory = realpathSync(join(packageDir, 'lib'));
  const originals = new Map(), wrappers = new Map();
  let owner, shutdown, queued, booting = true;
  function observe(signal, handler) {
    if (!signals.includes(signal) || !fromProfile(directory)) return;
    if (originals.has(signal)) throw new Error('Ambiguous DSH profile interrupt handler');
    originals.set(signal, handler);
    // newListener precedes insertion. Wait for the boot module to finish
    // installing its pair, before any asynchronous plugin initialization.
    if (originals.size === signals.length) queueMicrotask(() => {
      if (booting && !wrappers.size && signals.every(s => host.rawListeners(s).includes(originals.get(s)))) attach();
    });
  }
  function attach() {
    if (wrappers.size) return;
    for (const signal of signals) {
      const handler = originals.get(signal);
      if (!handler || host.rawListeners(signal).filter(fn => fn === handler).length !== 1) {
        throw new Error('Cannot identify the local DSH profile interrupt handlers');
      }
    }
    for (const [signal, handler] of originals) {
      const interrupt = (...args) => {
        if (shutdown === 'draining') return;
        if (booting && (!owner || queued)) {
          queued ??= () => interrupt(...args);
          return;
        }
        if (!owner) return handler.apply(host, args);
        shutdown = 'draining';
        const closing = owner;
        void (async () => {
          try {
            await closing.close();
          } catch {
            shutdown = 'failed';
            console.error('SuperJarvis 尚未确认任务和会话安全停止，已保留宿主，请检查运行日志后重试。');
            return;
          }
          handler.apply(host, args);
        })();
      };
      wrappers.set(signal, interrupt);
      host.off(signal, handler);
      host.on(signal, interrupt);
    }
  }
  host[slot] = {
    state: () => owner ? { startedAt, ...(shutdown && { shutdown }) } : undefined,
    register(close) {
      if (owner || shutdown) throw new Error('Local Jarvis shutdown owner unavailable');
      attach();
      const current = owner = { close };
      // A failed/unfinished close retains ownership, even when Cordis has
      // concurrently removed the plugin from its registry.
      return () => { if (owner === current && !shutdown) owner = undefined; };
    },
  };
  host.on('newListener', observe);
  try {
    const result = await runCli();
    booting = false;
    queued?.();
    return result;
  } catch (error) {
    host.off('newListener', observe);
    for (const [signal, interrupt] of wrappers) {
      host.off(signal, interrupt);
      host.on(signal, originals.get(signal));
    }
    delete host[slot];
    throw error;
  } finally {
    booting = false;
    host.off('newListener', observe);
  }
}
