import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { UserError } from '../config.mjs';

const run = promisify(execFile);
const metrics = fileURLToPath(new URL('../../scripts/rsi-metrics.mjs', import.meta.url));

export async function compareMetricLedgers(input) {
  const { before, after } = input;
  if (Object.keys(input).length !== 2 || typeof before !== 'string' || typeof after !== 'string'
    || !before.isWellFormed() || !after.isWellFormed()) throw new UserError('请提交 before 和 after 两份指标账本的 JSON 原文');

  // The installed CLI validates decimal tokens from the original text. Re-serializing
  // parsed objects here would round measurements before that validation takes place.
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-rsi-compare-'));
  try {
    const first = join(dir, 'before.json'), second = join(dir, 'after.json');
    await writeFile(first, before, { flag: 'wx', mode: 0o600 });
    await writeFile(second, after, { flag: 'wx', mode: 0o600 });
    const { stdout } = await run(process.execPath, [metrics, first, second], {
      cwd: dir, env: {}, timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8',
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.code === 1 && /(?:AssertionError \[ERR_ASSERTION\]|SyntaxError:|TypeError:)/.test(error.stderr)) {
      throw new UserError('指标账本格式、字段或数值精度不符合要求');
    }
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
