import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { launchAndConfirm, vaultClient } from './vault-client.mjs';

// A disposable Unix peer, independent of the DSH event loop. No credentials, GUI, or HTTP.
if (process.platform === 'win32') {
  test('the macOS vault cannot open a socket or incur usage on Windows', async () => {
    const client = vaultClient({ socket: 'C:/test/vault.sock', serviceUid: 123 });
    assert.equal(client.available(), false);
    let launched = false;
    await assert.rejects(client.request({ id: 'no-key', release() { launched = true; } }), /unavailable/);
    assert.equal(launched, false);
  });
} else for (const delay of [0, 400]) test('the synchronous launch boundary waits for a local dispatch ACK, delay=' + delay,
  async t => {
    const directory = mkdtempSync('/tmp/model-proof-'), path = join(directory, 'peer');
    const child = spawn(process.execPath, ['-e', `
      const net = require('node:net');
      const server = net.createServer(socket => {
        socket.on('error', () => {});
        socket.once('data', line => setTimeout(() => {
          const valid = Number(line.toString().trim()) > Date.now();
          if (valid) socket.write(Buffer.from([1]));
          console.log(valid ? 'launched' : 'expired');
          socket.end();
          server.close();
        }, Number(process.argv[2])));
      }).listen(process.argv[1], () => console.log('ready'));
    `, path, String(delay)], { env: {}, stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => { child.kill(); rmSync(directory, { recursive: true, force: true }); });
    await once(child.stdout, 'data');
    const peer = createConnection(path);
    t.after(() => peer.destroy());
    await once(peer, 'connect');
    const line = once(child.stdout, 'data');
    if (delay) assert.throws(() => launchAndConfirm(peer), /unknown/);
    else launchAndConfirm(peer);
    assert.equal((await line)[0].toString().trim(), delay ? 'expired' : 'launched');
  });
test('an ordinary process or missing socket cannot be a credential service', () => {
  assert.equal(vaultClient({ socket: '/nonexistent', serviceUid: process.getuid?.() }).available(), false);
  assert.equal(vaultClient().available(), false);
});
