import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Script } from 'node:vm';

const root = process.argv[2];
assert(isAbsolute(root), 'Expected an absolute package directory');
const dsh = join(root, 'jarvis/dsh');
const { createJarvisHandler } = await import(pathToFileURL(join(dsh, 'index.mjs')));

for (const folder of ['desktop-entry', 'panel']) {
  const dir = join(dsh, folder);
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  assert.equal(manifest.exports['.'], './index.mjs');
  assert.equal(manifest.exports['./client'], './client.js');
  const host = await import(pathToFileURL(join(dir, 'index.mjs')));
  assert.equal(typeof host.apply, 'function', folder);
  const client = await readFile(join(dir, 'client.js'), 'utf8');
  const registrations = [];
  new Script(client, { filename: folder + '/client.js' }).runInNewContext({
    window: { __ModuleLoader__: { load: entry => registrations.push(entry) } },
  }, { timeout: 1000 });
  assert.equal(registrations.length, 1, folder);
  assert.equal(registrations[0].id, manifest.name, folder);
  assert.equal(typeof registrations[0].factory, 'function', folder);
}

const webServer = { port: 0 };
const server = createServer(createJarvisHandler({ webServer }, {}, { csrf: 'package-health' }));
const files = [];
const digest = createHash('sha256');

async function get(path, type) {
  const response = await fetch('http://127.0.0.1:' + webServer.port + path, {
    redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200, path);
  assert.equal(response.headers.get('content-type')?.split(';')[0], type, path);
  const bytes = Buffer.from(await response.arrayBuffer());
  const content = bytes.toString('utf8');
  assert(content.trim(), path);
  files.push(path);
  digest.update(JSON.stringify([path, bytes.length])).update(bytes);
  return content;
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  webServer.port = server.address().port;
  const html = await get('/jarvis/', 'text/html');
  assert.match(html, /id="conversation-page"/);
  const assets = new Set(['/jarvis/organization.js']);
  for (const [, ref] of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi)) {
    const url = new URL(ref, 'http://127.0.0.1/jarvis/');
    assert.equal(url.origin, 'http://127.0.0.1');
    assert.match(url.pathname, /^\/jarvis\/[\w.-]+\.(css|js)$/);
    assets.add(url.pathname + url.search);
  }
  for (const file of ['ui.css', 'chat.js', 'dsh-tools.js']) assert(assets.has('/jarvis/' + file), file);
  for (const path of [...assets].sort()) {
    const css = path.split('?')[0].endsWith('.css');
    const content = await get(path, css ? 'text/css' : 'text/javascript');
    if (css) assert.match(content, /\{[^{}]*:[^{}]*\}/, path);
    else if (path === '/jarvis/organization.js') assert.match(content, /export\s*\{[^}]*\bmountSuperagentSettings\b/);
    else new Script(content, { filename: path });
  }
} finally {
  server.closeAllConnections();
  await server[Symbol.asyncDispose]();
}
console.log(JSON.stringify({ files, digest: digest.digest('hex') }));
