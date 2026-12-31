import { createServer, request as httpRequest } from 'node:http';
import { duplexPair, Readable } from 'node:stream';
import { join } from 'node:path';
import { createApp } from './server.mjs';
import { readProjectsMattersView } from './projects-matters.mjs';
import { ExternalOperationLedger } from './workspace-hub/repo-registry.mjs';

function matterRuntime(store, options) {
  const service = {
    work: () => store.sessionBinding(),
    query: ({ workRef }) => options.inspectWork?.(workRef),
  };
  return {
    store, projectsMatters: () => readProjectsMattersView(store, options),
    gateway: { service: () => service }, allowed: () => Boolean(options.inspectWork),
    externalOperationLedger: new ExternalOperationLedger(store.db),
  };
}

// Keep unbound settings tests independent of the conversation until a control
// actually needs one. Once bound, use the same persistent command handler as DSH.
export function createMatterControlFixture(store, options = {}) {
  let control;
  return async (path, body) => {
    control ??= import('./dsh/matter-control.mjs').then(({ registerMatterControl }) => {
      store.initializeSessionBinding();
      return registerMatterControl(matterRuntime(store, options), {});
    });
    return (await control)(path, body, () => {});
  };
}

// The standalone chat server does not serve DSH matter commands. Mount just
// that route on a paired HTTP connection with the same origin, CSRF and store.
export async function createMatterControlTransport({ app, origin, request }) {
  const { createJarvisHandler } = await import('./dsh/index.mjs');
  const { csrf } = await (await request(new URL('/api/state', origin))).json();
  const browserPeer = { principal: { kind: 'owner' } };
  const handler = createJarvisHandler({
    webServer: { port: Number(new URL(origin).port) },
    connection: { browserPeer, admit: () => ({ peer: browserPeer }), requestRejection: () => undefined },
  }, matterRuntime(app.store, {}), { csrf });
  const send = pairedFetch(createServer(handler));
  return (url, options) => send(new URL('/jarvis' + url.pathname, url), options);
}

// Keep the real HTTP parsers and handlers even when loopback sockets are unavailable.
function pairedFetch(server) {
  return (url, { method, headers, body, signal } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method, headers, signal,
      createConnection() {
        const [client, peer] = duplexPair();
        server.emit('connection', peer);
        return client;
      },
    }, res => resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers })));
    req.on('error', reject);
    req.end(body);
  });
}

export async function openMatterServers(t, dir, upstream, vault = { seal: v => v, open: v => v }) {
  let paired = false;
  try {
    await new Promise((resolve, reject) => upstream.once('error', reject).listen(0, '127.0.0.1', resolve));
  } catch (error) {
    if (error.code !== 'EPERM' || error.syscall !== 'listen') throw error;
    t.diagnostic('Loopback listen denied. Running HTTP over paired streams.');
    paired = true;
  }
  const endpoint = `http://127.0.0.1:${paired ? 4201 : upstream.address().port}`;
  const reopen = async () => {
    const app = createApp({
      dataFile: join(dir, 'state.sqlite'), vault,
      fetcher: paired ? pairedFetch(upstream) : fetch,
    });
    if (paired) {
      // Run listen() initialization for origin, host and CSRF checks.
      t.mock.method(app.server, 'listen', (_port, _host, ready) => ready());
      t.mock.method(app.server, 'address', () => ({ port: 4200 }));
    }
    const origin = await app.listen();
    return { app, origin, request: paired ? pairedFetch(app.server) : fetch };
  };
  return { ...await reopen(), endpoint, reopen };
}
