import { open, readFile, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep, basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { UserError } from '../config.mjs';

const within = (root, path) => { const part = relative(root, path); return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`); };
const types = { '.html':'text/html; charset=utf-8', '.htm':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8',
  '.js':'text/javascript; charset=utf-8', '.json':'application/json; charset=utf-8', '.txt':'text/plain; charset=utf-8', '.md':'text/plain; charset=utf-8',
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif', '.webp':'image/webp', '.svg':'image/svg+xml', '.pdf':'application/pdf' };
const recordedDirectory = path => realpath(path).catch(error => { if (error.code === 'ENOENT') return resolve(path); throw error; });

function ticketRecord(stateDir, ticketId) {
  const db = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'), { readOnly: true });
  try {
    const value = db.prepare('SELECT value FROM ticket WHERE id=?').get(ticketId)?.value;
    return value ? JSON.parse(value) : undefined;
  } finally { db.close(); }
}

/** The caller has already passed the system API login check. Resolve the
 * exact conversation or a server-side principal, never the URL's producer. */
export function authenticatedMaterialConsumer(system, req, artifact) {
  const grants = system.materialGrants ?? system.manager?.materialGrants;
  if (typeof grants?.authenticatedConsumer !== 'function')
    throw new UserError('无法核对当前任务的文件读取权限。', 403);
  return grants.authenticatedConsumer(req, artifact);
}

/** Only explicitly registered, existing task files are served, behind the system API's authentication. */
export async function handleArtifactRequest({ path, req, res, system }) {
  const match = /^\/api\/system\/([a-z][a-z0-9-]{0,47})\/artifacts\/([^/]+)\/(.+)$/.exec(path);
  if (!match) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new UserError('成果仅支持查看和下载', 405);
  let ticketId, fileName;
  try { ticketId = decodeURIComponent(match[2]); fileName = decodeURIComponent(match[3]); }
  catch { throw new UserError('成果地址无效', 400); }
  if (!fileName || fileName.includes('\0') || fileName.includes('\\') || fileName.includes(':') || isAbsolute(fileName)) throw new UserError('成果地址无效', 400);
  const version = /^@version\/([^/]+)\/([a-f0-9]{64})\/(.+)$/.exec(fileName);
  // Resolve the authenticated principal in the host, never from an URL parameter. Once enabled,
  // neither a historical link nor a missing grant can fall through to the old workspace index.
  const owner = () => system.materialGrants === undefined ? system.manager?.materialGrants : system.materialGrants;
  const grants = owner(), consumer = system.materialConsumer;
  if (grants !== undefined || consumer !== undefined) {
    let handle;
    try {
      const artifact = grants.resolveArtifactVersion({ instanceId: match[1], ticketId,
        assignmentId: version?.[1], bundle: version?.[2], path: version?.[3] ?? fileName });
      const viewer = () => consumer === undefined
        ? authenticatedMaterialConsumer(system, req, artifact) : consumer.call(system, req, artifact);
      const { receiver, ticketId: consumerTicket, assignmentId, grantId } = await viewer();
      const request = { receiver, ticketId: consumerTicket, assignmentId, artifact, grantId };
      const grant = grants.authorizeMaterialGrant(request);
      handle = await open(grant.readOnlyPath, 'r');
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== artifact.version.size) throw new UserError('成果版本核验失败', 409);
      const check = async () => {
        const active = await viewer();
        if (owner() !== grants || system.materialConsumer !== consumer || active.receiver !== receiver ||
            active.ticketId !== consumerTicket || active.assignmentId !== assignmentId || active.grantId !== grantId)
          throw new UserError('查看权限已改变，请重新打开。', 403);
        const current = grants.authorizeMaterialGrant({ ...request, grantId: grant.grantId, fd: handle.fd });
        if (!grant.grantId || current?.grantId !== grant.grantId || current.readOnlyPath !== grant.readOnlyPath)
          throw new UserError('查看权限已改变，请重新打开。', 403);
      };
      await check();
      return await sendArtifact(req, res, handle, grant.readOnlyPath, stat.size, undefined, check);
    } catch (error) {
      if (res.headersSent || error instanceof UserError) throw error;
      throw new UserError('无法查看这份成果，请核对当前任务和读取权限。', 403);
    } finally { await handle?.close(); }
  }
  let item, index;
  try {
    item = system.manager.instance(match[1]);
    index = JSON.parse(await readFile(join(item.config.stateDir, 'task-files.json'), 'utf8'));
  } catch { throw new UserError('未找到此任务成果', 404); }
  const task = index.version === 1 && Object.hasOwn(index.tasks ?? {}, ticketId) ? index.tasks[ticketId] : undefined;
  // Even a legacy unversioned link must never expose an unreported edit to a versioned draft.
  const current = task?.currentBundle;
  const registered = version ? task?.versions?.find(artifact => artifact.assignmentId === version[1]
    && (artifact.version?.bundle ?? artifact.version?.sha256) === version[2] && artifact.version?.path === version[3] && artifact.path === version[3])
    : task?.versions?.findLast(artifact => artifact.path === fileName && artifact.version?.path === fileName
      && (!current || artifact.assignmentId === current.assignmentId && artifact.version.bundle === current.bundle));
  if (version ? !registered : !task?.artifacts?.some(artifact => artifact.path === fileName) || current && !registered)
    throw new UserError('未找到已登记的任务成果', 404);
  let handle;
  try {
    const root = await realpath(item.config.workspace), workspace = await (registered ? recordedDirectory(task.workspace) : realpath(task.workspace));
    let file, immutable;
    if (registered) {
      if (!/^[a-f0-9]{64}$/.test(registered.version.sha256) || !Number.isSafeInteger(registered.version.size) || registered.version.size < 0
        || registered.path.split('/').some(part => !part || part === '.' || part === '..')) throw new UserError('成果版本记录无效', 409);
      const ticket = ticketRecord(item.config.stateDir, ticketId);
      if (!ticket?.assignments?.some(assignment => assignment.id === registered.assignmentId)
        || !ticket.execution?.directory || relative(await recordedDirectory(ticket.execution.directory), workspace) !== '') throw new UserError('成果没有匹配的原工单执行记录', 409);
      const managedRoot = join(await realpath(item.config.stateDir), 'task-artifact-versions');
      const versionRoot = resolve(managedRoot, createHash('sha256').update(ticketId).digest('hex'),
        createHash('sha256').update(registered.assignmentId).digest('hex'), registered.version.sha256);
      const expected = resolve(versionRoot, registered.path);
      file = await realpath(expected);
      if (!within(versionRoot, file) || relative(expected, file) !== '') throw new UserError('成果版本路径已改变', 409);
      immutable = await readFile(file);
      if (immutable.length !== registered.version.size || createHash('sha256').update(immutable).digest('hex') !== registered.version.sha256) throw new UserError('成果版本核验失败', 409);
    } else file = await realpath(resolve(workspace, fileName));
    // Preserve user-configured original executor directories, including migrated worktrees.
    // Only the owning Core ticket can authorize such a directory; changing the artifact index cannot.
    let allowed = within(root, workspace);
    if (!allowed) {
      const execution = ticketRecord(item.config.stateDir, ticketId)?.execution?.directory;
      allowed = typeof execution === 'string' && isAbsolute(execution) && relative(await (registered ? recordedDirectory(execution) : realpath(execution)), workspace) === '';
    }
    if (!allowed || !registered && !within(workspace, file)) throw new UserError('成果路径已改变，请重新生成', 409);
    handle = await open(file, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) throw new UserError('成果不是可下载的文件', 404);
    return await sendArtifact(req, res, handle, file, stat.size, immutable);
  } catch (error) {
    if (error instanceof UserError || res.headersSent) throw error;
    throw new UserError('成果文件已不存在或暂时无法读取', 404);
  } finally { await handle?.close(); }
}

async function sendArtifact(req, res, handle, file, size, immutable, check) {
  const download = new URL(req.url, 'http://localhost').searchParams.get('download') === '1';
  res.writeHead(200, {
    'Content-Type': download ? 'application/octet-stream' : (types[extname(file).toLowerCase()] ?? 'application/octet-stream'),
    'Content-Length': immutable ? immutable.length : size, 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(basename(file))}`,
    // Generated HTML must never gain this application's origin or access its authenticated APIs.
    'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; connect-src 'none'; form-action 'none'; frame-ancestors 'self'",
  });
  if (req.method === 'HEAD') res.end();
  else if (immutable) res.end(immutable);
  else await pipeline(handle.createReadStream({ autoClose: false }), async function* (chunks) {
    for await (const chunk of chunks) {
      if (check) await check();
      yield chunk;
    }
  }, res);
  return true;
}
