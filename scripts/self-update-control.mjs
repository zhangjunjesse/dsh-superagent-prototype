#!/usr/bin/env node
import { realpathSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { defaultIsPidAlive, inspectState, latestLaunchUrl, redactTokens } from '../jarvis/dsh/macos-control.mjs';

// Node 22 warns on the first synchronous load of node:sqlite. Reserve stderr
// for the JSON error response without suppressing other warnings or errors.
function loadSqliteForJson() {
  const emit = process.emitWarning;
  try {
    process.emitWarning = (message, type, ...args) => {
      if (type === 'ExperimentalWarning' && /^SQLite is an experimental feature\b/.test(message)) return;
      return emit.call(process, message, type, ...args);
    };
    process.getBuiltinModule('node:sqlite');
  } finally { process.emitWarning = emit; }
}

let updater;

const usage = `用法  node scripts/self-update-control.mjs <命令> --home <工作区目录> [选项]
  status                                      查看版本和更新进度
  apply --release <版本编号>                  切换到已检查的版本
  rollback [--release <版本编号>]             回到上一版本，默认保留当前数据
  recover                                     检查并恢复上次中断的更新

  --mode drain|immediate  默认等任务结束。immediate 会立即开始安全停机
  --restore-backup        仅限 rollback。恢复上一版本的备份，会覆盖备份之后的数据
  --keep-current-data     仅限 recover。当因备份后有新记录而暂停且未覆盖恢复时，保留当前数据，默认切回原版本
  --repair-release <版本编号>  仅限 recover。配合 --keep-current-data，先备份当前数据，再切换到已检查的修复版本
  --wait                  等待更新结束，直接退出命令不会中止后台更新
  --json                  输出 JSON`;

const labels = {
  queued: '已提交，等待开始', draining: '正在等待任务结束', stopping: '正在停止服务',
  backing_up: '正在备份数据', switching: '正在切换版本', starting: '正在启动服务',
  verifying: '正在检查新版本', releasing: '正在恢复数据访问', rolling_back: '正在恢复原版本', completed: '更新完成',
  rolled_back: '更新失败，已恢复原版本', cancelled: '更新已取消', failed: '更新失败', recovered: '恢复完成',
};

function parse(argv) {
  const { values, positionals, tokens } = parseArgs({ args: argv, allowPositionals: true, tokens: true, options: {
    home: { type: 'string' }, release: { type: 'string' }, mode: { type: 'string' },
    'restore-backup': { type: 'boolean' }, 'keep-current-data': { type: 'boolean' }, 'repair-release': { type: 'string' },
    wait: { type: 'boolean' }, json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return { help: true };
  const [action] = positionals;
  if (positionals.length !== 1 || !['status', 'apply', 'rollback', 'recover'].includes(action)) throw new Error(usage);
  const allowed = new Set(['home', 'json']);
  if (['apply', 'rollback'].includes(action)) for (const key of ['mode', 'release', 'wait']) allowed.add(key);
  if (action === 'rollback') allowed.add('restore-backup');
  if (action === 'recover') allowed.add('keep-current-data').add('repair-release');
  for (const { kind, name } of tokens) {
    if (kind === 'option' && !allowed.delete(name)) throw new Error(`请检查选项 --${name} 是否重复或不适用于 ${action}。`);
  }
  if (!values.home) throw new Error('请用 --home 指定工作区目录。');
  if (values['repair-release'] !== undefined && values['keep-current-data'] !== true) {
    throw new Error('使用 --repair-release 时请同时指定 --keep-current-data，保留当前数据。');
  }
  if (action === 'apply' && !values.release) throw new Error('请用 --release 指定要使用的版本编号。');
  if (values.mode !== undefined && !['drain', 'immediate'].includes(values.mode)) throw new Error('--mode 只能是 drain 或 immediate。');
  return { action, ...values, home: realpathSync(values.home) };
}

// Only the running service can stop accepting new work and sample real activity.
// The authenticated status endpoint asks it to pick up the transaction created by this CLI.
async function requestDrain(home, tx) {
  const owner = await inspectState(home);
  if (owner.status === 'stopped' && !defaultIsPidAlive(owner.stalePid)) return;
  if (owner.status !== 'running') throw new Error('无法确认当前服务的运行状态，请检查服务后重试。');
  const incompatible = () => new Error('当前版本无法确认任务是否已结束。请先核实任务情况，再用 --mode immediate 立即开始安全停机。');
  const launch = await latestLaunchUrl(home, owner.port);
  if (!launch) throw incompatible();
  const login = await fetch(launch, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  await login.body?.cancel();
  const cookie = login.headers.getSetCookie().find(row => /^dsh-auth-[\w-]+=.+/.test(row))?.split(';')[0];
  if (login.status !== 303 || !cookie) throw new Error('无法登录当前工作区，请检查启动记录。');
  const response = await fetch(owner.jarvisUrl + 'api/self-update', {
    headers: { cookie }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw incompatible();
  }
  const status = await response.json();
  if (!status.available || status.transaction?.id !== tx.id || status.current?.releaseId !== tx.fromReleaseId) throw incompatible();
  const { drainProbeFile } = updater.resolveSelfUpdatePaths(home);
  const deadline = Date.now() + 10_000;
  do {
    const probe = updater.readJson(drainProbeFile);
    const now = Date.now(), modified = statSync(drainProbeFile, { throwIfNoEntry: false })?.mtimeMs;
    const fresh = [Date.parse(probe?.updatedAt), modified].every(time =>
      time >= Date.parse(tx.createdAt) && time <= now + 1000 && time >= now - 4_000);
    if (probe?.txId === tx.id && probe.pid === owner.pid && probe.startedAt === owner.startedAt &&
        fresh) return;
    await delay(150);
  } while (Date.now() < deadline);
  throw incompatible();
}

async function waitForResult(home, txId) {
  for (;;) {
    const { transaction, lastResult, history } = updater.readSelfUpdateState(home);
    const result = transaction?.id === txId ? transaction.result :
      lastResult?.txId === txId ? lastResult : history.find(item => item.txId === txId);
    if (result) return { ...result, phase: result.status };
    if (transaction?.id !== txId) throw new Error('当前更新已改变，无法确认本次结果。请用 status 查看记录。');
    await delay(500);
  }
}

async function run({ home, action, mode = 'drain', release, wait, 'restore-backup': restoreBackup = false,
  'keep-current-data': keepCurrentData = false, 'repair-release': repairReleaseId }) {
  if (action === 'status') return updater.readSelfUpdateState(home);
  if (action === 'recover') return updater.recoverInterruptedUpdate(home, { keepCurrentData, repairReleaseId });
  const tx = updater.createTransaction(home, { action, targetReleaseId: release, mode, restoreBackup });
  let worker;
  try {
    if (mode === 'drain') await requestDrain(home, tx);
    worker = updater.spawnUpdateWorker(home, tx.id);
  } catch (error) {
    // A failed spawn already records its error. Never overwrite a terminal result or cancel a newer transaction.
    const current = updater.readSelfUpdateState(home).transaction;
    if (current?.id === tx.id && current.phase === 'queued' && !current.workerPid) {
      updater.finishTransaction(home, tx.id, { status: 'failed', error: redactTokens(error.message) });
    }
    throw error;
  }
  if (wait) return waitForResult(home, tx.id);
  return { action, mode, status: tx.phase, phase: tx.phase, txId: tx.id, workerPid: worker.pid, targetReleaseId: tx.targetReleaseId };
}

function describe(result) {
  const warning = result.needsRecovery && '上次更新尚未确认恢复。请核对服务状态和备份，再用 recover 恢复。';
  if (result.status) return [
    labels[result.status] ?? result.status,
    result.txId && '更新编号  ' + result.txId,
    result.targetReleaseId && '目标版本  ' + result.targetReleaseId,
    result.activeReleaseId && '当前版本  ' + result.activeReleaseId,
    result.keptCurrentData && '已保留备份后写入的当前数据，未从备份覆盖恢复',
    result.error, warning,
  ].filter(Boolean).join('\n');
  const release = item => item && [item.releaseId, item.title].filter(Boolean).join('  ');
  const tx = result.transaction;
  const recovered = !result.needsRecovery && result.lastResult?.status === 'recovered';
  const active = tx && !['completed', 'rolled_back', 'failed', 'cancelled'].includes(tx.phase);
  return [
    warning,
    (warning ? '待核对的版本  ' : '当前版本  ') + (release(result.current) || '未找到'),
    '上一版本  ' + (release(result.previous) || '无'),
    `待更新版本  ${result.staged.length} 个`, ...result.staged.map(item => '  ' + release(item)),
    recovered && `上次恢复完成  ${result.lastResult.activeReleaseId}`,
    tx && (!recovered || active) && `更新进度  ${labels[tx.phase] ?? tx.phase}  ${tx.id}`,
    result.lastResult?.error,
  ].filter(Boolean).join('\n');
}

try {
  const args = parse(process.argv.slice(2));
  if (args.help) console.log(usage);
  else {
    if (args.json && process.versions.node.startsWith('22.')) loadSqliteForJson();
    updater = await import('../jarvis/dsh/self-update.mjs');
    const result = await run(args);
    console.log(redactTokens(args.json ? JSON.stringify(result, null, 2) : describe(result)));
    if (args.wait && result.status !== 'completed') process.exitCode = 1;
  }
} catch (error) {
  const message = redactTokens(error.message);
  if (process.argv.includes('--json')) console.error(JSON.stringify({ error: message, code: error.code, status: error.status }));
  else console.error(message);
  process.exitCode = 1;
}
