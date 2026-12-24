// Credential values never cross this channel. Only a dedicated, paired account
// may receive the candidate request. The caller supplies no URL or headers.
import { createConnection } from 'node:net';
import { lstatSync, realpathSync, readSync, writeSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { Block, requireThat } from './provider.mjs';

// Do not release the same lock that orders new jobs against withdrawal until
// the independent sender has started its task. Only a local single-byte ACK
// is synchronous. An expired handoff cannot launch, and is never retried.
export function launchAndConfirm(peer) {
  const fd = peer._handle?.fd;
  requireThat(Number.isInteger(fd) && fd >= 0 && !peer.writableLength && !peer.destroyed, 'unavailable');
  const deadline = Date.now() + 200;
  const bytes = Buffer.from(String(deadline) + '\n'), ack = Buffer.alloc(1);
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  const until = performance.now() + 300;
  requireThat(writeSync(fd, bytes) === bytes.length, 'unknown');
  while (performance.now() < until) {
    try {
      requireThat(readSync(fd, ack, 0, 1, null) === 1 && ack[0] === 1, 'unknown');
      return;
    } catch (err) {
      if (err.code !== 'EAGAIN' && err.code !== 'EINTR') throw err;
      Atomics.wait(sleep, 0, 0, 1);
    }
  }
  throw new Block('unknown');
}
export function vaultClient({ socket, serviceUid } = {}) {
  function available() {
    try {
      if (process.platform !== 'darwin' || !isAbsolute(socket) || !Number.isSafeInteger(serviceUid) ||
          serviceUid === process.getuid() || serviceUid <= 0 || realpathSync(socket) !== socket) return false;
      const parent = lstatSync(dirname(socket)), file = lstatSync(socket);
      return parent.isDirectory() && parent.uid === serviceUid && !(parent.mode & 0o022) &&
        file.isSocket() && file.uid === serviceUid;
    } catch { return false; }
  }
  function call(input, signal, release) {
    return new Promise((resolve, reject) => {
      requireThat(available(), 'unavailable');
      signal?.throwIfAborted();
      const peer = createConnection({ path: socket });
      let buffer = '', settled = false, released = false;
      const timer = setTimeout(() => finish(false), input.action === 'create' ? 150000 : 60000);
      function finish(ok, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        peer.destroy();
        if (ok) resolve(value);
        else reject(value instanceof Block ? value : new Block(released ? 'unknown' : 'unavailable'));
      }
      const abort = () => finish(false);
      signal?.addEventListener('abort', abort, { once: true });
      peer.setEncoding('utf8');
      peer.once('connect', () => {
        if (!available()) return finish(false);
        peer.write(JSON.stringify(input) + '\n');
      });
      peer.on('error', () => finish(false));
      peer.on('close', () => finish(false));
      peer.on('data', chunk => {
        if (settled) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer) > 1048576) return finish(false);
        if (!buffer.includes('\n')) return;
        try {
          const row = JSON.parse(buffer);
          buffer = '';
          if (row.ready === true && release && !released) {
            // The peer has the request and account ready, but may not send yet.
            release(() => {
              if (peer.destroyed || signal?.aborted) throw new Block('revoked');
              released = true;
              launchAndConfirm(peer);
            });
            if (!released) finish(false);
            return;
          }
          if (row.cancelled && !released) return finish(false, new Block('cancelled'));
          if (!row.ok || release && !released) return finish(false);
          finish(true, release || input.action === 'receipt' ? row.result : true);
        } catch (error) { finish(false, error); }
      });
    });
  }
  return {
    available,
    create: (id, project) => call({ action: 'create', id, project }),
    remove: id => call({ action: 'remove', id }),
    status: id => call({ action: 'status', id }),
    lookup: id => call({ action: 'receipt', id }),
    request: ({ id, callId, body, signal, release }) => call({ action: 'request', id, call: callId, body }, signal, release),
  };
}
