// Default adapter for web applications exposing a Node server factory.
// Installed in the reviewed application image as /opt/verification/start.mjs.
// Projects with different entry points supply their adapter at image-build time.
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

export async function start({ id, root }) {
  const { createServer } = await import(pathToFileURL(join(root, 'server.mjs')).href);
  const server = await createServer({
    acceptanceId: id, model: process.env.MODEL_TEST_MODEL, baseURL: process.env.MODEL_TEST_BASE_URL,
    origin: process.env.MODEL_TEST_ORIGIN, dataDirectory: '/tmp',
  });
  const listening = once(server, 'listening');
  server.listen(3030, '127.0.0.1');
  await listening;
}
