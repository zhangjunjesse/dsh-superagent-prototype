import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';

async function packDirectory(state, create) {
  const root = await realpath(state), directory = join(root, 'github-draft-packs');
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory() || relative(directory, await realpath(directory)) !== '')
    throw Error('The managed Git object directory was redirected');
  return directory;
}

/** Both directories come from live organization records. The sender can identify immutable bytes only by size and digest. */
export async function transferDraftPack(fromState, toState, descriptor, authorize) {
  if (!descriptor || typeof descriptor.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(descriptor.sha256) ||
      !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes <= 0) throw Error('Invalid Git object pack descriptor');
  await authorize();
  const source = await packDirectory(fromState, false), target = await packDirectory(toState, true);
  const file = descriptor.sha256 + '.pack', from = join(source, file), to = join(target, file);
  const info = await lstat(from, { bigint: true });
  if (!info.isFile() || relative(from, await realpath(from)) !== '' || info.size !== BigInt(descriptor.bytes))
    throw Error('The source Git object pack does not match the expected file and size');
  const existing = await lstat(to).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (existing && !existing.isFile()) throw Error('The destination Git object pack was redirected');
  const input = await open(from, 'r'), temporary = join(target, '.transfer-' + randomUUID());
  let output;
  try {
    const actual = await input.stat({ bigint: true });
    if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size !== info.size)
      throw Error('The source Git object pack changed before transfer');
    output = await open(temporary, 'wx', 0o600);
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(256 * 1024);
    let offset = 0, checkedAt = Date.now();
    while (offset < descriptor.bytes) {
      if (Date.now() - checkedAt > 3000) { await authorize(); checkedAt = Date.now(); }
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, descriptor.bytes - offset), offset);
      if (!bytesRead) throw Error('The source Git object pack ended early');
      hash.update(buffer.subarray(0, bytesRead));
      for (let copied = 0; copied < bytesRead;) {
        const { bytesWritten } = await output.write(buffer, copied, bytesRead - copied, offset + copied);
        if (!bytesWritten) throw Error('The destination could not write the full Git object pack');
        copied += bytesWritten;
      }
      offset += bytesRead;
    }
    if (hash.digest('hex') !== descriptor.sha256) throw Error('The Git object pack digest changed');
    await output.sync();
    await output.close(); output = undefined;
    await authorize();
    await rename(temporary, to);
  } finally {
    try { await output?.close(); } finally {
      try { await input.close(); } finally { await rm(temporary, { force: true }); }
    }
  }
}
