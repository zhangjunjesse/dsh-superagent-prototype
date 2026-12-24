import { AsyncLocalStorage } from 'node:async_hooks';
import { symbols } from '@deepseek-ai/cordis';
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope';
import { scopedSubprocessEnvironment } from './native-environment.mjs';

const shells = new WeakMap();
const calls = new AsyncLocalStorage();
const failure = () => new Error('凭据命令执行失败，已隐藏原始输出。请核对凭据名称、程序和任务状态。');
const format = () => new Error('请在命令首行写 # @credentials API_KEY=MY_KEY，换行运行程序。仅填写变量名。');
const reserved = /^(?:DSH_.*|SSH_.*|GIT_(?:SSH.*|CONFIG.*|ASKPASS)|LD_.*|DYLD_.*|BASH_.*|BASHOPTS|SHELLOPTS|PROMPT_COMMAND|PS[0-4]|ENV|IFS|PATH|PATHEXT|CDPATH|HOME|PWD|OLDPWD|SHELL|COMSPEC|SYSTEMROOT|TEMP|TMP|TMPDIR|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|RUBYOPT|PERL5OPT|ZDOTDIR|__PROTO__|CONSTRUCTOR|PROTOTYPE)$/i;

export function credentialReferences(command) {
  if (typeof command !== 'string' || !/^[ \t]*#[ \t]*@credentials\b/im.test(command)) return;
  const first = /^[ \t]*#[ \t]*@credentials[ \t]+([^\r\n]+)\r?\n/.exec(command);
  if (!first || !command.slice(first[0].length).trim() || /^[ \t]*#[ \t]*@credentials\b/im.test(command.slice(first[0].length))) throw format();
  const seen = new Set();
  return first[1].trim().split(/[ \t]+/).map(item => {
    if (!/^[A-Za-z_]\w{0,127}(?:=[A-Za-z_]\w{0,127})?$/.test(item)) throw format();
    const [target, name = target] = item.split('=');
    const key = target.toUpperCase();
    if (reserved.test(key) || seen.has(key)) throw new Error('不能覆盖运行环境或重复设置变量，请使用其他目标变量名。');
    seen.add(key);
    return { target, name };
  });
}

// DSH's jobs registry starts pumping the non-consuming readers *before*
// tools/result. Never let it see the underlying streams or a provider error.
// The real executor retains its own collectors for sandbox classification.
function protectedProcess(proc) {
  const empty = { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) };
  const done = proc.done.catch(() => { throw failure(); });
  return {
    get status() { return proc.status; }, get exitCode() { return proc.exitCode; },
    get signal() { return proc.signal; }, get sandbox() { return proc.sandbox; },
    done, kill: () => proc.kill(),
    observed: { stdout: empty, stderr: empty },
    readOutput: () => ({ delta: '', lossy: false }),
    async result() {
      try {
        const { exitCode, signal, timedOut, aborted, timeoutMs, sandbox } = await proc.result();
        return { exitCode, signal, timedOut, aborted, timeoutMs, sandbox,
          stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false } };
      } catch { throw failure(); }
    },
  };
}

function wrapShell(shell) {
  const provider = shell[symbols.original] ?? shell;
  if (!shells.has(provider)) {
    const execute = provider.execute;
    if (typeof execute !== 'function') throw failure();
    const wrapped = function(spec) {
      const call = calls.getStore();
      if (!call) return execute.call(this, spec);
      if (!call.shells.has(provider) || call.claimed || spec.command !== call.command) throw failure();
      call.claimed = true;
      return call.run(() => execute.call(this, spec));
    };
    provider.execute = wrapped;
    shells.set(provider, wrapped);
  }
  if (provider.execute !== shells.get(provider)) throw failure();
  return provider;
}

// A preset may isolate its own shell. The DSH tool captures that provider
// at registration, while the agent's outer context may see another one.
function commandShells(scope, subprocess, agent) {
  const found = new Set(), chain = new Set(scopeChainOf(agent));
  const outer = scope.get('shell');
  if (outer) found.add(wrapShell(outer));
  for (const runtime of scope.registry.values()) for (const fiber of runtime.fibers) {
    if (!fiber.store?.shell || !chain.has(scopeOf(fiber.ctx))) continue;
    const shell = fiber.ctx.get('shell'), process = fiber.ctx.get('subprocess');
    if (shell && process && (process[symbols.original] ?? process) === (subprocess[symbols.original] ?? subprocess))
      found.add(wrapShell(shell));
  }
  if (!found.size) throw failure();
  return found;
}

async function withCredentials(scope, credentials, execution, refs, next, check, refused) {
  if (!credentials) throw new Error('当前宿主未提供全局凭据。');
  const subprocess = scope.get('subprocess');
  if (!subprocess) throw failure();
  const environment = scopedSubprocessEnvironment(subprocess);
  if (!environment.synchronousSpawn) throw new Error('凭据仅能用于当前宿主的本地命令。');
  const providers = commandShells(scope, subprocess, execution.agent);
  const command = execution.arguments.command;
  const selected = await credentials.prepare(refs);
  let consumed = false, started = false;
  const launch = (spec, start) => {
    if (consumed) throw failure();
    consumed = true;
    check();
    const last = spec.argv.at(-1);
    const exact = execution.name === 'bash' ? last === command : typeof last === 'string' && last.endsWith(command);
    if (!exact || spec.signal?.aborted || !spec.stdio?.stdout?.maxBytes || !spec.stdio.stderr?.maxBytes) throw failure();
    if (process.platform === 'linux' && subprocess.selectContainmentMode('ordinary') === 'linux-scope') throw failure();
    const managed = new Set(Object.keys(spec.env ?? {}).map(name => name.toUpperCase()));
    if (refs.some(ref => managed.has(ref.target.toUpperCase()))) throw failure();
    const env = { ...spec.env, ...selected.inject() };
    const stdio = { ...spec.stdio, stdout: { maxBytes: spec.stdio.stdout.maxBytes }, stderr: { maxBytes: spec.stdio.stderr.maxBytes } };
    started = true;
    return start({ ...spec, env, stdio });
  };
  const call = { shells: providers, command, claimed: false, run: async execute => {
    try {
      const proc = await environment.withFinalSpawn(launch, execute);
      if (!consumed) { proc.kill(); await proc.done; throw failure(); }
      return protectedProcess(proc);
    } catch { throw failure(); }
    finally {
      selected.dispose();
      if (!started) refused?.();
    }
  } };
  try {
    check();
    const rejectUnknown = () => { if (!started) refused?.(); throw failure(); };
    // An unexpected or replaced provider must not silently run an unbound command.
    const result = await environment.withFinalSpawn(rejectUnknown, () => calls.run(call, next));
    if (!call.claimed && !result?.isError) throw failure();
    return result;
  } finally { if (!call.claimed) selected.dispose(); }
}

export async function executeWithCredentials(scope, credentials, execution, next, check, refused) {
  const refs = ['bash', 'pwsh'].includes(execution.name) && credentialReferences(execution.arguments?.command);
  return refs ? withCredentials(scope, credentials, execution, refs, next, check, refused) : next();
}
