// Executed by the host via node --eval in the disposable application container.
// The read-only application image supplies dependencies and the approved launcher.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { files, model, id } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const root = '/tmp/app';
for (const [name, data] of files) {
  const file = root + '/' + name;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, Buffer.from(data, 'base64'), { flag: 'wx', mode: 0o600 });
}
process.chdir(root);
process.env.MODEL_TEST_BASE_URL = 'http://127.0.0.1:3031';
process.env.MODEL_TEST_MODEL = model;
process.env.MODEL_TEST_ORIGIN = 'http://127.0.0.1:3030';
const { start } = await import('file:///opt/verification/start.mjs');
await start({ id, root });
process.stdout.write('ready\n');
