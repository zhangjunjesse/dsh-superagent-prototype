import { existsSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The manager calls this reader inside the same exclusive queue as a write,
// after authentication and the organization revision guard. Never derive a
// directory, an owner or an execution hold from the HTTP request.
const snapshots = new WeakMap();
const bundledChild = fileURLToPath(new URL('../process-runtime/child.mjs', import.meta.url));
const unavailable = () => ({ status: 503, body: { error: '暂时无法核实这个部门保存的内容，请稍后刷新。' } });

export function isDormant(manager, item) {
  const id = item?.config?.instanceId;
  return Boolean(id && manager?.instances?.get(id) === item && manager.entry === bundledChild &&
    !manager.closing && !manager.executionHeld && !manager.reconfiguring &&
    item.phase === 'stopped' && !item.executionHeld && !item.cleanupPending && !item.pendingManagementCleanup &&
    !item.child && !item.peer && !item.native && !item.bridge && !item.management && !item.verification &&
    !item.error && !item.managementError && !manager.capabilityHolds.has(id) &&
    !manager.capabilityTransitions.has(id) && !manager.topologyTransitions.has(id));
}

function readOnly(file) {
  // A read-only connection can create missing WAL sidecars. Only use immutable
  // when neither is present, and only after inspectStopped verified the store.
  const wal = existsSync(file + '-wal');
  if (wal !== existsSync(file + '-shm') || existsSync(file + '-journal')) throw Error('Unsettled database');
  const db = new DatabaseSync(pathToFileURL(file).href + (wal ? '?mode=ro' : '?mode=ro&immutable=1'), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN');
    return db;
  } catch (error) { db.close(); throw error; }
}

function activeWork(db, gateway) {
  if (db.prepare('SELECT 1 FROM ticket WHERE open=1 OR active=1 LIMIT 1').get() ||
      db.prepare('SELECT 1 FROM thread WHERE active=1 LIMIT 1').get() ||
      db.prepare("SELECT 1 FROM effect WHERE kind != 'notice' LIMIT 1").get() ||
      gateway.prepare("SELECT 1 FROM commands WHERE consumption IS NULL AND transport != 'rejected' LIMIT 1").get()) return true;
  // Queued/preparing submissions and unfinished child work can outlive a
  // business process. A routed command without its disposition is still live.
  return Boolean(db.prepare(`SELECT 1 FROM kv
    WHERE key GLOB 'process-delegation:out:*' AND json_extract(value,'$.finished') IS NOT 1
       OR key GLOB 'process-delegation:in:*' AND (
         json_extract(value,'$.phase') IN ('queued','preparing') OR
         (json_extract(value,'$.phase')='routed' AND EXISTS (
           SELECT 1 FROM json_each(kv.value, '$.commands') command
           JOIN trigger t ON t.id=json_extract(command.value,'$.trigger.id')
           LEFT JOIN disposition d ON d.id=t.id
           WHERE json_extract(d.value,'$.consumption') IS NULL)))
    LIMIT 1`).get());
}

// Use the original API, prompt defaults, history, ticket projections and source
// registry. The normal Store constructor would migrate tables and change modes.
// The app sources use TS parameter properties. Transform only our own modules,
// synchronously, and remove the hook before yielding to any concurrent request.
let application;
function originalViews() {
  if (application) return application;
  const require = createRequire(import.meta.url);
  const src = new URL('../../src/', import.meta.url);
  const module = name => require(fileURLToPath(new URL(name + '.ts', src)));
  const hooks = registerHooks({ load(url, context, next) {
    if (!url.startsWith(src.href) || !url.endsWith('.ts')) return next(url, context);
    return { format: 'module', shortCircuit: true,
      source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform', sourceUrl: url }) };
  } });
  try {
    application = {
      ...module('app/http'), ...module('app/prompts'), ...module('app/store'), ...module('app/store-read'),
      ...module('app/versions'), ...module('app/effects'), ...module('app/sessions'), ...module('kv'),
      ...module('sources/registry'), ...module('sources/github'), ...module('sources/feishu'),
      ...module('jarvis-gateway/source'), ...module('jarvis-gateway/ledger'), ...module('app/execution-environment'),
    };
    return application;
  } finally { hooks.deregister(); }
}

function originalReader(db, gateway, item, manager) {
  const { Store, Versions, storeReads, KV, Prompts, Sessions, Effects, SourceRegistry, GatewayLedger,
    jarvisKind, githubKind, feishuKind, managementApi, ticketEnvironment } = originalViews();
  const { stateDir, instanceId } = item.config;
  const store = Object.create(Store.prototype, { db: { value: db } });
  store.settingsVersions = new Versions(store, KV.settings.revision, KV.settings.version);
  store.read = storeReads(db);
  const lookup = (table, field = 'id') => {
    const statement = db.prepare('SELECT value FROM ' + table + ' WHERE ' + field + '=?');
    return key => {
      const row = statement.get(key);
      return row && JSON.parse(row.value);
    };
  };
  store.tickets = { get: lookup('ticket'), list: () => store.values('SELECT value FROM ticket ORDER BY rowid DESC'),
    open: () => store.values('SELECT value FROM ticket WHERE open=1 ORDER BY rowid DESC') };
  store.threads = { get: lookup('thread', 'key') };
  store.decisions = { get: lookup('decision') };
  store.triggers = { get: lookup('trigger'), disposition: lookup('disposition') };
  const settings = store.settings(), identity = settings.sources.jarvis?.config;
  if (identity?.deploymentId !== instanceId || identity?.principalId !== 'local-user' ||
      gateway.prepare("SELECT value FROM metadata WHERE key='identity'").get()?.value !== JSON.stringify(identity))
    throw Error('Organization changed during inspection');
  const ledger = Object.create(GatewayLedger.prototype, { db: { value: gateway }, identity: { value: identity } });
  const sources = new SourceRegistry(() => settings);
  sources.register(jarvisKind(ledger, identity));
  sources.register(githubKind);
  sources.register(feishuKind);
  const prompts = new Prompts(store, undefined, undefined, undefined);
  const effects = Object.create(Effects.prototype, { store: { value: store } });
  const sessions = { status: () => Sessions.prototype.status.call({
    host: { store, prompts, effects, native: { current: id => manager.ctx.agents?.get(id) } },
  }) };
  // A dormant external connection cannot attest to live CLI state. As in the
  // original waiting-for-setup view, only render confirmed environment values.
  const local = !settings.sources.github?.enabled && !settings.sources.feishu?.enabled;
  return managementApi({ store, sources, prompts, sessions, machine: { stateDir }, masterId: store.get(KV.runtime.masterId),
    health: {}, configured: () => local, links: () => channel => sources.link(channel, {}),
    ticketEnvironment: ticket => ticketEnvironment({ sources, settings, ticket }) });
}

/** Returns undefined only when the original lifecycle owner is needed. No cached
 * response crosses an intervening write, config revision, stop or host job. */
export async function cachedManagementSnapshot(manager, item, request, {
  signal, guard, inspection = true, revision = manager.configurationRevision, purpose = 'settings',
} = {}) {
  if (request?.method !== 'GET' || request.body !== undefined || typeof request.path !== 'string' ||
      !/^(?:settings|prompts|tickets(?:\/[^/?#]+)?)(?:\?[^#]*)?$/.test(request.path) ||
      request.path.includes('://') || request.inspection === false ||
      // ProcessManager computes inspection only for GET settings; it is
      // always false for the other routes, including ordinary prompt reads.
      (!inspection && request.path === 'settings' && purpose !== 'settings-with-revision')) return;
  signal?.throwIfAborted();
  guard?.();
  if (!isDormant(manager, item)) return;
  const signature = manager.stoppedSettingsSignature(item);
  if (!signature) return;
  const key = JSON.stringify([revision, purpose, request.revisionScope, request.path]);
  let cache = snapshots.get(item);
  if (!cache || cache.signature !== signature) {
    cache = { signature, responses: new Map(), bytes: 0 };
    snapshots.set(item, cache);
  }
  if (cache.responses.has(key)) return structuredClone(cache.responses.get(key));
  // Existing evidence checks include original ownership, store schema, prompt
  // pointers, pending copy and recovery journals, and live host session state.
  if (!manager.inspectStopped(item, { signature })) return;
  const { stateDir } = item.config;
  let db, gateway, response;
  try {
    db = readOnly(join(stateDir, 'orchestrator.sqlite'));
    gateway = readOnly(join(stateDir, 'jarvis-gateway.sqlite'));
    if (activeWork(db, gateway)) return;
    const read = originalReader(db, gateway, item, manager);
    response = await read({ method: 'GET', path: request.path, revisionScope: request.revisionScope, signal });
  } catch {
    signal?.throwIfAborted();
    return unavailable();
  } finally { gateway?.close(); db?.close(); }
  signal?.throwIfAborted();
  guard?.();
  if (!isDormant(manager, item) || signature !== manager.stoppedSettingsSignature(item)) return unavailable();
  // Match the original JSON transport and keep caller-owned objects mutable.
  const serialized = JSON.stringify(response);
  response = JSON.parse(serialized);
  const bytes = Buffer.byteLength(serialized) + Buffer.byteLength(key);
  if (response.status === 200 && cache.responses.size < 12 && cache.bytes + bytes <= 4 * 1024 * 1024) {
    cache.responses.set(key, structuredClone(response));
    cache.bytes += bytes;
  }
  return response;
}

/** Keep the original DSH panel on the adopted root's one complete application and Store. */
const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
};
const reject = (status, message) => Object.assign(new Error(message), { status });
const DEFAULT_BYTES = 128 * 1024;

async function bodyLimit(system, path) {
  if (path === 'prompts' || path === 'prompts/preview') {
    const response = await system.management('root', { method: 'GET', path: 'deployment' });
    const limit = response.body?.effective?.promptMaxChars;
    if (response.status !== 200 || !Number.isSafeInteger(limit) || limit < 1000 || limit > 1_000_000) {
      throw reject(503, 'Original prompt request limit is temporarily unavailable');
    }
    return 4 * limit + 4096;
  }
  return path === 'github/connection' ? 20 * 1024 : path === 'github/connection/cancel' ? 1024 : DEFAULT_BYTES;
}
async function readBody(req, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > limit) throw reject(400, `Request exceeds ${limit} bytes`);
    chunks.push(bytes);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw reject(400, 'The request body is not JSON'); }
}

export function createOriginalManagementHandler(ctx, { system, systemError } = {}) {
  return async (req, res) => {
    try {
      const host = req.headers.host;
      if (![ `127.0.0.1:${ctx.webServer.port}`, `localhost:${ctx.webServer.port}` ].includes(host)
        || req.headers['x-orchestrator-request'] !== '1'
        || (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)
        || req.headers['sec-fetch-site'] === 'cross-site') throw reject(403, 'Same-origin management request required');
      if (typeof ctx.connection?.requestRejection !== 'function') throw reject(503, 'DSH management authentication is unavailable');
      const rejection = ctx.connection.requestRejection(req);
      if (rejection !== undefined) throw reject(rejection, rejection === 401 ? 'DSH login has expired' : 'Management access denied');
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (!url.pathname.startsWith('/orchestrator/api/')) throw reject(404, 'Unknown operation');
      if (!system) throw reject(503, systemError || 'The adopted root management service is unavailable');
      if (system.closing) throw reject(503, 'The adopted root management service is stopping');
      const path = url.pathname.slice('/orchestrator/api/'.length), method = req.method ?? 'GET';
      const input = { method, path: path + url.search };
      if (['POST', 'PUT'].includes(method)) input.body = await readBody(req, await bodyLimit(system, path));
      if (system.closing) throw reject(503, 'The adopted root management service is stopping');
      const response = await system.management('root', input);
      return json(res, response.status, response.body);
    } catch (error) {
      const known = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600;
      json(res, known ? error.status : 500, { error: known ? error.message : 'The management request could not be completed' });
    }
  };
}

/** No route is registered for a standalone installation: its original Runtime still owns this path. */
export function registerOriginalManagement(ctx, { adoption, system, systemError } = {}) {
  if (!adoption) return () => {};
  return ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler: createOriginalManagementHandler(ctx, { system, systemError }) });
}
