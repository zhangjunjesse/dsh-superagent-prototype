/** Child entry for the isolated permission benchmark. Capture timings, never SQL, bindings or results. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeFileSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { ProcessPeer } from './ipc.mjs';

if (!process.send || !process.connected) throw new Error('Run only as an isolated child fixture');
const current = new AsyncLocalStorage(), measurements = new Map();
const receive = ProcessPeer.prototype.receive;
ProcessPeer.prototype.receive = function (message) {
  if (message?.type === 'request') {
    const method = message.method === 'native.owner.invoke' ? message.value.method : message.method;
    if (['policy', 'authorize', 'taskMaterials.permit', 'taskMaterials.permitScope'].includes(method)) {
      const row = { method, calls: {}, elapsedMs: 0 };
      measurements.set(message.id, row);
      return current.run(row, () => receive.call(this, message));
    }
    // Save only outside the benchmark interval, on a normal state read.
    if (method === 'state') writeFileSync(new URL('./permit-sql-' + process.pid + '.json', import.meta.url),
      JSON.stringify(Object.fromEntries(measurements)));
  }
  return receive.call(this, message);
};

for (const [type, methods] of [[DatabaseSync, ['prepare', 'exec']], [StatementSync, ['get', 'all', 'run', 'iterate']]]) {
  for (const method of methods) {
    const original = type.prototype[method];
    type.prototype[method] = function (...args) {
      const row = current.getStore();
      if (!row) return original.apply(this, args);
      const before = performance.now();
      try { return original.apply(this, args); }
      finally {
        row.elapsedMs += performance.now() - before;
        row.calls[method] = (row.calls[method] ?? 0) + 1;
      }
    };
  }
}
await import('./child.mjs');
