import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { transferDraftPack } from './github-draft-pack.mjs';

test('transfers only the attested object pack and can retry after a partial or revoked transfer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sj-draft-pack-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'management'), destination = join(root, 'development');
  const incoming = join(source, 'github-draft-packs'), outgoing = join(destination, 'github-draft-packs');
  await mkdir(incoming, { recursive: true }); await mkdir(outgoing, { recursive: true });
  const contents = Buffer.from('ticket-specific Git objects'), sha256 = createHash('sha256').update(contents).digest('hex');
  const pack = { sha256, bytes: contents.length }, file = sha256 + '.pack';
  await writeFile(join(incoming, file), Buffer.alloc(pack.bytes));
  await assert.rejects(transferDraftPack(source, destination, pack, async () => {}), /digest/i);
  assert.deepEqual(await readdir(outgoing), []);
  await writeFile(join(incoming, file), contents);
  let calls = 0;
  await assert.rejects(transferDraftPack(source, destination, pack, async () => { if (++calls > 1) throw Error('order revoked'); }), /revoked/);
  assert.deepEqual(await readdir(outgoing), []);
  await transferDraftPack(source, destination, pack, async () => {});
  await transferDraftPack(source, destination, pack, async () => {});
  assert.deepEqual(await readdir(outgoing), [file]);
  assert.deepEqual(await readFile(join(outgoing, file)), contents);
  await assert.rejects(transferDraftPack(source, destination, { ...pack, sha256: '../outside' }, async () => {}), /descriptor/i);
});
