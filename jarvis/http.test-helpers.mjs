import { request as httpRequest } from 'node:http';
import { duplexPair } from 'node:stream';

export async function listen(t, server) {
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    return { port: server.address().port, fetch: globalThis.fetch };
  } catch (error) {
    if (error.code !== 'EPERM' || error.syscall !== 'listen') throw error;
    // As in the log API suite, keep both HTTP parsers and the real handler.
    t.diagnostic('Loopback listen denied. Running HTTP over paired streams.');
    const createConnection = () => {
      const [client, peer] = duplexPair();
      server.emit('connection', peer);
      return client;
    };
    const fetch = (url, { method, headers, body } = {}) => new Promise((resolve, reject) => {
      const req = httpRequest(url, { method, headers, createConnection }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null,
          { status: res.statusCode, headers: res.headers })));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
    return { port: 4200, createConnection, fetch };
  }
}
