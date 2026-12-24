/** Per-async-operation subprocess environments; the host's process.env is never changed. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';
import { symbols } from '@deepseek-ai/cordis';

const contexts = new WeakMap();
const storage = new AsyncLocalStorage();
// This inner scope exists only inside the admitted shell executor. Executable
// probes and unrelated subprocesses must never see an injected environment.
const finalSpawns = new AsyncLocalStorage();
function localSpawn(provider) {
  // A linked plugin resolves from its own real directory, outside the CLI's
  // node_modules. Use DSH's active profile installation, including when the
  // plugin has a different local copy of the dependency.
  let anchor;
  try {
    anchor = provider.ctx?.get?.('profileContext')?.installAnchor;
    const { LocalSubprocessRuntime } = createRequire(anchor ?? import.meta.url)('@deepseek-ai/dsh-subprocess-local');
    if (Object.getPrototypeOf(provider) === LocalSubprocessRuntime.prototype &&
        provider.spawn === LocalSubprocessRuntime.prototype.spawn) return true;
  } catch { /* A missing local provider must not enable permission reuse. */ }
  if (anchor) provider.ctx.logger?.warn?.('无法从当前 DSH 安装目录核实本地进程提供方，Worker Shell 将逐次核验权限。');
  return false;
}
export function encodeEnvironment(value = {}) {
  return Object.fromEntries(Object.entries(value).map(([name, content]) => {
    if (!name || name.includes('=') || name.includes('\0') || content !== undefined && typeof content !== 'string') throw new Error('Invalid organization environment');
    return [name, content === undefined ? null : content];
  }));
}
export function decodeEnvironment(value = {}) {
  return Object.fromEntries(Object.entries(value).map(([name, content]) => {
    if (!name || name.includes('=') || name.includes('\0') || content !== null && typeof content !== 'string') throw new Error('Invalid organization environment');
    return [name, content === null ? undefined : content];
  }));
}

export function scopedSubprocessEnvironment(subprocess) {
  // Cordis returns a new proxy for each scope. Wrap a shared provider only once.
  const provider = subprocess[symbols.original] ?? subprocess;
  let state = contexts.get(provider);
  if (!state) {
    const synchronousSpawn = localSpawn(provider);
    for (const name of ['spawn', 'spawnTerminal']) if (typeof subprocess[name] === 'function') {
      const original = subprocess[name].bind(subprocess);
      subprocess[name] = spec => {
        const context = storage.getStore();
        const final = finalSpawns.getStore();
        if (final && (final.provider !== provider || name !== 'spawn')) throw new Error('Unexpected credential launch provider');
        if (context?.provider !== provider && context?.launch) throw new Error('Subprocess provider changed during native shell admission');
        if (context?.provider !== provider && !final) return original(spec);
        const input = context?.provider === provider ? { ...spec, env: { ...spec.env, ...context.environment } } : spec;
        // Keep the final admission synchronous with provider invocation. Never
        // embed a launch callback or operation identity in the subprocess spec.
        const start = () => final ? final.launch(input, original) : original(input);
        return context?.launch ? context.launch(start, name) : start();
      };
    }
    if (typeof subprocess.resolveExecutable === 'function') {
      const original = subprocess.resolveExecutable.bind(subprocess);
      subprocess.resolveExecutable = (name, env, signal) => {
        const context = storage.getStore();
        return original(name, { ...env, ...(context?.provider === provider && context.environment) }, signal);
      };
    }
    state = {
      synchronousSpawn,
      run: (environment, operation, launch) => storage.run({ provider, environment, launch }, operation),
      withFinalSpawn: (launch, operation) => finalSpawns.run({ provider, launch }, operation),
    };
    contexts.set(provider, state);
  }
  return state;
}
