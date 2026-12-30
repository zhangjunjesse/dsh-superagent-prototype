/** Host-owned access to committed TaskFiles snapshots. Tool arguments never supply paths, lineage or policy. */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, fchmodSync, fstatSync, fsyncSync, ftruncateSync,
  lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { z } from 'zod';
import { key as evidenceKey } from '../../lib/index.js';
import { ArtifactReferenceSchema, ArtifactWireTransferSchema } from '../../lib/process-runtime.js';
import { withFileLock } from './platform-ops.mjs';

const schema = `
  PRAGMA busy_timeout=5000;
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  PRAGMA recursive_triggers=ON;
  CREATE TABLE IF NOT EXISTS artifact_versions (
    id TEXT PRIMARY KEY, instanceId TEXT NOT NULL, ticketId TEXT NOT NULL, assignmentId TEXT NOT NULL,
    bundle TEXT NOT NULL, path TEXT NOT NULL, artifact TEXT NOT NULL, immutablePath TEXT NOT NULL,
    stamp TEXT NOT NULL, projectKey TEXT NOT NULL, matterId TEXT NOT NULL, workRef TEXT NOT NULL,
    visibility TEXT NOT NULL CHECK(visibility IN ('matter_lineage','project_shared','restricted_ops')),
    finalizedAt INTEGER NOT NULL, UNIQUE(instanceId,ticketId,assignmentId,bundle,path)
  );
  CREATE TRIGGER IF NOT EXISTS immutable_artifact BEFORE UPDATE ON artifact_versions
    BEGIN SELECT RAISE(ABORT,'已定版的成果不能修改'); END;
  CREATE TRIGGER IF NOT EXISTS keep_artifact BEFORE DELETE ON artifact_versions
    BEGIN SELECT RAISE(ABORT,'已定版的成果不能删除'); END;
  CREATE TRIGGER IF NOT EXISTS no_artifact_replacement BEFORE INSERT ON artifact_versions
    WHEN EXISTS(SELECT 1 FROM artifact_versions WHERE id=NEW.id OR (instanceId=NEW.instanceId
      AND ticketId=NEW.ticketId AND assignmentId=NEW.assignmentId AND bundle=NEW.bundle AND path=NEW.path))
    BEGIN SELECT RAISE(ABORT,'已定版的成果不能替换'); END;
  CREATE TABLE IF NOT EXISTS material_grants (
    grantId TEXT PRIMARY KEY, versionId TEXT NOT NULL REFERENCES artifact_versions(id),
    consumer TEXT NOT NULL, authority TEXT NOT NULL, writable INTEGER NOT NULL CHECK(writable IN (0,1)),
    issuedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, revokedAt INTEGER
  );
  CREATE INDEX IF NOT EXISTS material_authority ON material_grants(consumer,versionId,revokedAt);
  CREATE TRIGGER IF NOT EXISTS revoke_only BEFORE UPDATE ON material_grants
    WHEN OLD.revokedAt IS NOT NULL OR NEW.revokedAt IS NULL OR NEW.grantId<>OLD.grantId OR NEW.versionId<>OLD.versionId
      OR NEW.consumer<>OLD.consumer OR NEW.authority<>OLD.authority OR NEW.writable<>OLD.writable
      OR NEW.issuedAt<>OLD.issuedAt OR NEW.expiresAt<>OLD.expiresAt
    BEGIN SELECT RAISE(ABORT,'材料授权只能撤销'); END;
  CREATE TABLE IF NOT EXISTS material_copy_checkpoints (
    batch TEXT NOT NULL, versionId TEXT NOT NULL, identity TEXT NOT NULL, offset INTEGER NOT NULL,
    digest TEXT NOT NULL, PRIMARY KEY(batch,versionId)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS material_constraint_bindings (
    consumer TEXT PRIMARY KEY, signature TEXT NOT NULL, grants TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS material_project_versions ON artifact_versions(projectKey,visibility,workRef);
  CREATE INDEX IF NOT EXISTS material_grants_by_version ON material_grants(versionId,consumer,authority);
`;

const sha = input => createHash('sha256').update(input).digest('hex');
const identity = z.string().min(1).max(200).refine(s => s === s.trim() && !s.includes('\0') && s.isWellFormed());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const producer = z.object({ instanceId: identity, ticketId: identity, assignmentId: identity });
const consumer = z.object({ receiver: identity, ticketId: identity, assignmentId: identity });
const scope = z.object({ projectKey: identity, matterId: identity, workRef: identity });
const visibility = z.enum(['matter_lineage', 'project_shared', 'restricted_ops']);
const denied = () => Object.assign(new Error('没有这份材料的有效授权，请核对当前任务和可见范围。'), { code: 'MATERIAL_DENIED' });
const changed = () => new Error('材料的路径、内容或来源已改变，请重新核实。');
const blocked = () => Object.assign(new Error('无法确认使用了指定原件，工作已暂停。请核对原件、来源和复用要求。'),
  { code: 'MUST_REUSE', status: 'blocked', needsUser: true });

// A more specific setting may narrow a project limit, never widen it. Missing
// metadata inherits the enclosing policy. Unrecognized values are not defaults.
export function intersectMaterialVisibility(...values) {
  const tiers = values.filter(value => value !== undefined);
  if (!tiers.every(tier => visibility.options.includes(tier))) throw denied();
  if (tiers.includes('restricted_ops')) return 'restricted_ops';
  if (tiers.includes('matter_lineage')) return 'matter_lineage';
  if (tiers.length) return 'project_shared';
}

function reportVisibility(source, ticket, assignmentId) {
  const owner = ticket.assignments.find(item => item.id === assignmentId);
  const report = owner.report;
  const worker = report.state === 'waiting' ? owner.execution?.lastWorkerReport : undefined;
  return intersectMaterialVisibility(source.visibility, source.materialVisibility,
    ticket.projectProfile?.materialVisibility, report.materialVisibility, report.metadata?.materialVisibility,
    worker?.materialVisibility, worker?.metadata?.materialVisibility) ?? 'matter_lineage';
}

function protectedPath(path) {
  if (typeof path !== 'string') throw blocked();
  const name = path.normalize('NFKC').replace(/\/$/, '').toLowerCase();
  if (/[\\:\x00]/.test(name) || name.split('/').some(part => !part || part === '.' || part === '..')) throw blocked();
  return name;
}

function reference(input) {
  const artifact = ArtifactReferenceSchema.parse(input);
  ArtifactWireTransferSchema.parse({ ticketId: artifact.ticketId, assignmentId: artifact.assignmentId, artifact });
  for (const name of artifact.version.path.split('/')) {
    const part = name.normalize('NFKC');
    if (!name.isWellFormed() || /[. ]$|[<>:"/\\|?*\x00-\x1f]|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
      || /^(?:\.git|node_modules|\.venv|venv|__pycache__)$/i.test(part)) throw changed();
  }
  return artifact;
}
const versionId = artifact => sha(JSON.stringify(reference(artifact)));
const statOf = file => lstatSync(file, { bigint: true, throwIfNoEntry: false });
const inode = stat => [stat.dev, stat.ino, stat.birthtimeNs].join(':');
const stamp = stat => [inode(stat), stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(':');
function directory(path, create = false) {
  if (create && !statOf(path)) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (!isAbsolute(path) || !statOf(path)?.isDirectory() || relative(path, realpathSync.native(path))) throw changed();
  return path;
}
function fileState(path, fd, budget) {
  budget?.check?.();
  const stat = statOf(path);
  if (!stat?.isFile() || stat.nlink !== 1n || relative(path, realpathSync.native(path))
      || fd !== undefined && stamp(stat) !== stamp(fstatSync(fd, { bigint: true }))) throw changed();
  budget?.check?.();
  return stat;
}
function hashPrefix(fd, length, budget, classify = false) {
  const hash = createHash('sha256'), buffer = budget?.buffer ?? Buffer.allocUnsafe(Math.min(length, 65536));
  const chunkSize = Math.min(buffer.length, 65536);
  if (length && (!Buffer.isBuffer(buffer) || !chunkSize)) throw changed();
  // Only cold reads consume the shared inspection allowance. Reject oversized
  // files before the first read, including when onLimit only records the event.
  const charge = typeof budget?.bytes === 'number';
  if (charge && !(length <= budget.bytes)) {
    budget.onLimit?.();
    throw Object.assign(new Error('这次成果核对超出限制，请缩小文件或分批交付。'), { status: 409 });
  }
  // Classify immutable snapshots in the checksum pass. A checkpoint
  // prefix may end mid-character and is never a complete text sample.
  const decoder = classify ? new TextDecoder('utf-8', { fatal: true }) : undefined;
  let binary = false;
  function inspect(chunk) {
    if (!decoder || binary) return;
    if (chunk?.includes(0)) { binary = true; return; }
    try {
      if (chunk) decoder.decode(chunk, { stream: true });
      else decoder.decode();
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      binary = true;
    }
  }
  for (let offset = 0; offset < length;) {
    budget?.check?.();
    const n = readSync(fd, buffer, 0, Math.min(chunkSize, length - offset), offset);
    if (!n) throw changed();
    if (charge) budget.bytes -= n;
    const chunk = buffer.subarray(0, n);
    hash.update(chunk);
    inspect(chunk);
    offset += n;
  }
  inspect(); // Reject a truncated final UTF-8 sequence.
  return { hash, binary: classify ? binary : undefined };
}
function verifyFile(path, version, readOnly = false, budget) {
  const state = fileState(path, undefined, budget);
  if (state.size !== BigInt(version.size) || readOnly && (state.mode & 0o222n)) throw changed();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (stamp(fileState(path, fd, budget)) !== stamp(state)) throw changed();
    const { hash, binary } = hashPrefix(fd, version.size, budget, readOnly);
    const sha256 = hash.digest('hex');
    if (sha256 !== version.sha256 || stamp(fileState(path, fd, budget)) !== stamp(state)) throw changed();
    return { state: stamp(state), sha256, size: version.size, binary };
  } finally { closeSync(fd); }
}

function readProducer(stateDir, ticketId) {
  const owner = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'), { readOnly: true });
  try {
    // After a crash the SQLite owner may have committed a newer report than the HTTP index.
    // TaskFiles reconciles it on reopening. Until then publishing the old index is unsafe.
    const row = owner.prepare('SELECT value FROM ticket WHERE id=? AND NOT EXISTS(SELECT 1 FROM kv WHERE key=?)')
      .get(ticketId, 'process-task-files:publish:' + ticketId);
    if (!row) throw changed();
    const index = JSON.parse(readFileSync(join(stateDir, 'task-files.json'), 'utf8'));
    if (index.version !== 1 || !Object.hasOwn(index.tasks, ticketId)) throw changed();
    return { ticket: JSON.parse(row.value), task: index.tasks[ticketId] };
  } finally { owner.close(); }
}

// Engine.report keeps a reviewed local result in "waiting" until its owner
// accepts it. The reviewer needs the committed immutable bundle to decide.
// Ordinary waits, relay projections and previous reports cannot publish one.
function readyReport(ticket, assignmentId) {
  const assignment = ticket.assignments?.find(item => item.id === assignmentId);
  if (assignment?.report?.state === 'ready') return true;
  const report = assignment?.report, worker = assignment?.execution?.lastWorkerReport;
  const review = assignment?.resultReviews?.at(-1);
  return assignment?.state === 'running' && assignment === ticket.assignments.at(-1)
    && (!assignment.executionTarget || assignment.executionTarget === 'local') && !assignment.executionTargets?.length
    && report?.state === 'waiting' && worker?.state === 'ready' && worker.at === report.at
    && review && !review.decision && review.summary === report.summary && review.at >= report.at
    && review.evidenceRef === evidenceKey('local-result', assignmentId, 'ready', report.summary, '');
}

// A signed instruction is distinct from host observation of the derived output.
const mandate = scope.extend({
  requirementsRevision: z.union([z.number().int().positive().safe(), digest]), policy: z.literal('must_reuse'),
  forbidScratchRewrite: z.literal(true), assets: z.array(ArtifactReferenceSchema).min(1),
}).strict();
const proof = producer.extend({
  signature: digest, action: z.literal('reuse'), outputs: z.array(ArtifactReferenceSchema).min(1),
}).strict();
function sign(key, domain, data) {
  if (!(key instanceof Uint8Array) || key.byteLength < 32) throw blocked();
  return createHmac('sha256', key).update(domain).update('\0').update(JSON.stringify(data)).digest('hex');
}
function checkSignature(key, domain, data, signature) {
  if (!digest.safeParse(signature).success ||
    !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(key, domain, data), 'hex'))) throw blocked();
}
export function signHostAttestedConstraints(key, input) {
  const constraints = mandate.parse(input);
  if (new Set(constraints.assets.map(versionId)).size !== constraints.assets.length) throw blocked();
  return { constraints, signature: sign(key, 'material.constraints.v1', constraints) };
}
export function signReuseProof(key, observation) {
  const evidence = proof.parse(observation);
  return { evidence, signature: sign(key, 'material.reuse.v1', evidence) };
}
// The same assignment can abandon one staged report and publish another.
// Version IDs include the producer, path, size, sha256 and bundle. Match the
// whole set regardless of file order, never just a shared file in a draft.
const outputKey = outputs => JSON.stringify(outputs.map(versionId).sort());
export function enforceReuseProof(key, signed, { binding, signature, outputs }) {
  const parsed = proof.safeParse(signed?.evidence);
  if (!parsed.success || !Array.isArray(outputs) || !outputs.length) throw blocked();
  const data = parsed.data;
  checkSignature(key, 'material.reuse.v1', data, signed.signature);
  if (signature !== data.signature || JSON.stringify(producer.parse(data)) !== JSON.stringify(producer.parse(binding))
    || data.outputs.some(item => item.instanceId !== binding.instanceId || item.ticketId !== binding.ticketId
      || item.assignmentId !== binding.assignmentId)
    || outputKey(data.outputs) !== outputKey(outputs)) throw blocked();
  return true;
}
export function verifyHostAttestedConstraints(key, signed, context) {
  const parsed = mandate.safeParse(signed?.constraints);
  if (!parsed.success || !['dispatch', 'tool', 'registration', 'verification'].includes(context.stage)) throw blocked();
  const rule = parsed.data;
  checkSignature(key, 'material.constraints.v1', rule, signed.signature);
  if (rule.requirementsRevision !== context.requirementsRevision || rule.projectKey !== context.projectKey
      || rule.matterId !== context.matterId || rule.workRef !== context.workRef
      || !['inspect', 'reuse'].includes(context.action) || context.scratchRewrite === true) throw blocked();
  for (const artifact of rule.assets) {
    if (context.verifyAsset(artifact) !== true) throw blocked();
  }
  if (context.stage === 'registration' || context.stage === 'verification') {
    if (context.action !== 'reuse') throw blocked();
    enforceReuseProof(key, context.reuseProof, { ...context, signature: signed.signature });
  }
  return true;
}

export class MaterialGrantStore {
  #key;
  #store;
  #ownsDb;
  #readConstraints;
  #verified = new Map();
  constructor({ dataRoot, db, store, resolveProducer, resolveConsumer, hostKey, resolveConstraints, resolveScope, resolveBrowser,
    resolveVisibility, checkWorkProfile }) {
    if (hostKey !== undefined && (!(hostKey instanceof Uint8Array) || hostKey.byteLength !== 32)) throw blocked();
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    this.dataRoot = realpathSync.native(dataRoot);
    this.#ownsDb = !db;
    this.db = db ?? new DatabaseSync(join(this.dataRoot, 'hub.sqlite'));
    try { this.db.exec(schema); }
    catch (error) { this.close(); throw error; }
    this.#store = store;
    this.resolveProducer = resolveProducer;
    this.resolveConsumer = resolveConsumer;
    this.resolveScope = resolveScope;
    this.resolveBrowser = resolveBrowser;
    this.resolveVisibility = resolveVisibility;
    this.checkWorkProfile = checkWorkProfile;
    this.#readConstraints = resolveConstraints;
    // The trusted Store validates the original conversation record. Do not accept
    // constraints, digests, policy flags or output proofs from a child IPC payload.
    this.resolveConstraints = query => this.#policy(query);
    if (hostKey) this.#key = Buffer.from(hostKey);
  }
  close() {
    this.#key?.fill(0);
    if (this.#ownsDb) this.db.close();
  }
  discardReuseProof({ instanceId, ticketId, assignmentId, bundle }) {
    return this.#store?.discardReuseProofs?.({ instanceId, ticketId, assignmentId, bundle });
  }
  // Before a Gateway receipt exists, a pre-dispatch signed record may be
  // the only source for a no-checkout ticket's matter. Resolve by work only
  // to avoid re-entering the assignment scope lookup.
  attestedWorkScope(workRef) {
    if (!this.#key) return;
    const result = this.#readConstraints?.({ workRef });
    if (result?.then) { void Promise.resolve(result).catch(() => {}); throw blocked(); }
    if (result?.status !== 'ok') return;
    if (!Array.isArray(result.constraints) || !result.constraints.length) throw blocked();
    const owner = scope.parse(result.constraints[0]);
    for (const { signature, ...rule } of result.constraints) {
      checkSignature(this.#key, 'material.rule.v1', rule, signature);
      if (rule.workRef !== workRef || rule.matterId !== owner.matterId || rule.projectKey !== owner.projectKey)
        throw blocked();
    }
    return owner;
  }
  #policy(input) {
    try {
      const binding = producer.parse(input), { stage, tool, sessionId } = input;
      const owner = this.resolveScope?.(binding);
      // A candidate is only a lookup key. The host must still independently
      // observe the transformation and sign the exact output versions.
      let candidate;
      if ((stage === 'registration' || stage === 'verification') && input.outputs !== undefined) {
        if (!Array.isArray(input.outputs)) throw blocked();
        const outputs = input.outputs.map(reference);
        const bundle = outputs[0]?.version.bundle;
        if (outputs.some(file => file.instanceId !== binding.instanceId || file.ticketId !== binding.ticketId ||
            file.assignmentId !== binding.assignmentId || file.version.bundle !== bundle)) throw blocked();
        if (outputs.length) candidate = { outputs, bundle,
          outputSha256: outputs.length === 1 ? outputs[0].version.sha256 : bundle };
      }
      const raw = this.#readConstraints?.({ ...binding, ...owner, stage, tool, sessionId, ...candidate,
        ...(input.constraintsRequired === true && { constraintsRequired: true }) });
      if (raw?.then) { void Promise.resolve(raw).catch(() => {}); throw blocked(); }
      if (raw === null) return null;
      if (!raw || typeof raw !== 'object') throw blocked();
      if (raw.status === 'none') {
        if (raw.attestation || raw.signature || raw.constraints !== undefined && (!Array.isArray(raw.constraints) || raw.constraints.length))
          throw blocked();
        return null;
      }
      // Preserve the host's request to choose an original for ParentHelp.
      // A missing binding blocks all four checks until the host can attest it.
      if (raw.status === 'unreadable' && raw.code === 'ASSET_CLARIFICATION_REQUIRED')
        return { required: true, missingMaterial: { materialId: sha(JSON.stringify([binding, raw.code])),
          policy: 'must_reuse', critical: true } };
      if (raw.status !== undefined && raw.status !== 'ok') throw blocked();
      if (raw.attestation && raw.status === undefined) return raw;
      if (raw.signature && raw.constraints && raw.status === undefined) return { attestation: raw, action: 'reuse',
        requirementsRevision: raw.constraints.requirementsRevision, reuseProof: raw.reuseProof };
      const rules = raw.status === 'ok' ? raw.constraints : raw;
      if (!rules || typeof rules !== 'object') throw blocked();
      const rows = Array.isArray(rules) ? rules : [rules];
      if (!rows.length) {
        if (raw.status === 'ok') throw blocked();
        return null;
      }
      if (rows.length === 1 && rows[0]?.attestation && raw.status === undefined) return rows[0];
      const mustNotTouch = [], assets = new Map();
      let missingMaterial = null;
      for (const rule of rows) {
        if (raw.status === 'ok' || rule?.signature !== undefined) {
          const { signature, ...record } = rule;
          checkSignature(this.#key, 'material.rule.v1', record, signature);
          if (raw.status === 'ok' && (!scope.safeParse(record).success || record.requirementsRevision === undefined))
            throw blocked();
        }
        const kind = rule?.kind ?? rule?.policy;
        if (kind === 'must_not_touch') {
          const paths = rule.paths ?? [rule.path ?? rule.value];
          if (!Array.isArray(paths) || !paths.length) throw blocked();
          for (const path of paths) mustNotTouch.push(protectedPath(path));
          continue;
        }
        if (!['must_reuse', 'required', 'optional', 'draft'].includes(kind)) throw blocked();
        if (kind === 'must_reuse' && rule.forbidScratchRewrite === false) throw blocked();
        // A later verified version may supply the asset for an earlier copy of
        // the same original requirement. Never borrow a neighboring rule's file.
        const versions = rule.assets ?? (rule.userMessageId && rule.value && rule.sourceMatterId
          ? rows.filter(other => other?.kind === kind && other.userMessageId === rule.userMessageId &&
            other.value === rule.value && other.sourceMatterId === rule.sourceMatterId).flatMap(other => other.assets ?? []) : []);
        if (!Array.isArray(versions)) throw blocked();
        if (!versions.length) {
          const { critical, originalText, headSha, justification } = rule;
          const missing = { materialId: identity.parse(rule.materialId ?? rule.digest ?? sha(JSON.stringify(rule))),
            policy: kind, critical, originalText, headSha, justification };
          if (!missingMaterial || kind === 'must_reuse' || kind === 'required' && missingMaterial.policy !== 'must_reuse')
            missingMaterial = missing;
        } else if (kind === 'must_reuse') for (const version of versions) {
          const artifact = reference(version);
          assets.set(versionId(artifact), artifact);
        }
      }
      const required = missingMaterial?.policy === 'must_reuse' || missingMaterial?.policy === 'required';
      if (!assets.size && !mustNotTouch.length && !required) return missingMaterial ? { missingMaterial } : null;
      const live = scope.parse(owner ?? this.#context({ ...binding, receiver: binding.instanceId }));
      for (const rule of [raw, ...rows]) for (const name of ['projectKey', 'matterId', 'workRef'])
        if (rule[name] !== undefined && rule[name] !== live[name]) throw blocked();
      const requirementsRevision = raw.requirementsRevision ?? rows[0].requirementsRevision ?? sha(JSON.stringify(rows));
      if (rows.some(row => row.requirementsRevision !== undefined && row.requirementsRevision !== requirementsRevision))
        throw blocked();
      const attestation = assets.size ? signHostAttestedConstraints(this.#key, { ...live, requirementsRevision,
        policy: 'must_reuse', forbidScratchRewrite: true, assets: [...assets.values()] }) : undefined;
      return { attestation, requirementsRevision, action: raw.action ?? rows[0].action ?? 'reuse',
        scratchRewrite: raw.scratchRewrite === true || rows.some(row => row.scratchRewrite === true),
        reuseProof: raw.reuseProof ?? rows[0].reuseProof, missingMaterial, required, mustNotTouch,
        signedRules: raw.status === 'ok',
        protectedSignature: mustNotTouch.length || raw.status === 'ok' ? sign(this.#key, 'material.protected.v1',
          [live, requirementsRevision, mustNotTouch, attestation?.signature, rows.map(row => row.signature)]) : undefined };
    } catch { throw blocked(); }
  }
  materialPolicy(input) {
    const binding = producer.parse(input), policy = this.resolveConstraints?.({ ...binding, stage: 'dispatch' });
    if (policy === undefined) throw blocked();
    const pin = this.db.prepare('SELECT signature FROM material_constraint_bindings WHERE consumer=?').get(JSON.stringify(binding));
    if (pin && pin.signature !== (policy?.protectedSignature ?? policy?.attestation?.signature)) throw blocked();
    let missingMaterial = policy?.missingMaterial ?? null;
    if (policy?.attestation) {
      const constraints = mandate.parse(policy.attestation.constraints);
      checkSignature(this.#key, 'material.constraints.v1', constraints, policy.attestation.signature);
      for (const artifact of constraints.assets) {
        try { this.authorizeMaterialGrant({ ...binding, receiver: binding.instanceId, artifact }); }
        catch {
          missingMaterial = { materialId: versionId(artifact), policy: 'must_reuse', critical: true };
          break;
        }
      }
    }
    return { constraintsRequired: !!policy?.attestation || policy?.required === true,
      mustNotTouch: policy?.mustNotTouch ?? [], missingMaterial };
  }
  #atomic(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      if (value?.then) throw new TypeError('保存材料授权时不能等待异步操作。');
      this.db.exec('COMMIT');
      return value;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  // Only the current, committed report can finalize a bundle. Subsequent reads are independent
  // of the producer's mutable status, workspace, current bundle and process.
  finalizeArtifacts(input) {
    const binding = producer.parse(input), { instanceId, ticketId, assignmentId } = binding;
    const source = this.resolveProducer(binding);
    const { projectKey, matterId, workRef } = scope.parse(source);
    const required = source.constraintsRequired === true;
    const stateDir = realpathSync.native(source.stateDir);
    const { ticket, task } = readProducer(stateDir, ticketId);
    if (ticket?.id !== ticketId || ticket.cancellation || ticket.ended?.outcome === 'stopped'
      || !readyReport(ticket, assignmentId)
      || !ticket.execution?.directory || !isAbsolute(ticket.execution.directory) || !isAbsolute(task?.workspace ?? '')
      || relative(resolve(ticket.execution.directory), resolve(task.workspace))
      || task.currentBundle?.assignmentId !== assignmentId) throw changed();
    const tier = reportVisibility(source, ticket, assignmentId);
    const bundle = digest.parse(task.currentBundle.bundle);
    const rows = task.versions.filter(v => v.assignmentId === assignmentId && v.version?.bundle === bundle);
    const artifacts = rows.map(item => {
      if (item.externalSourceExport || item.path !== item.version.path) throw changed();
      return reference({ ...binding, version: item.version });
    });
    const paths = new Set(artifacts.map(item => item.version.path));
    const versions = artifacts.map(({ version: { path, sha256, size } }) => ({ path, sha256, size }));
    if (!rows.length || paths.size !== rows.length || task.artifacts.length !== rows.length ||
        new Set(task.artifacts.map(item => item.path)).size !== paths.size ||
        !task.artifacts.every(item => paths.has(item.path)) ||
        sha(JSON.stringify(versions.sort((a,b) => a.path.localeCompare(b.path)))) !== bundle) throw changed();
    const prepared = artifacts.map(artifact => {
      const { version } = artifact;
      const file = join(stateDir, 'task-artifact-versions', sha(ticketId), sha(assignmentId), version.sha256, version.path);
      return { artifact, file, snapshot: verifyFile(file, version, true), id: versionId(artifact) };
    });
    return this.#atomic(() => {
      this.verifyHostAttestedConstraints({ ...binding, stage: 'registration', outputs: artifacts,
        constraintsRequired: required || input.constraintsRequired === true,
        producerScope: { projectKey, matterId, workRef } });
      // A cancellation or a new report during the checksum pass must not finalize a stale draft.
      const latest = this.resolveProducer(binding);
      if ((latest.constraintsRequired === true) !== required) throw blocked();
      if (reportVisibility(latest, ticket, assignmentId) !== tier || latest.projectKey !== projectKey || latest.workRef !== workRef ||
          latest.matterId !== matterId || realpathSync.native(latest.stateDir) !== stateDir ||
          JSON.stringify(readProducer(stateDir, ticketId)) !== JSON.stringify({ ticket, task })) throw changed();
      const insert = this.db.prepare(`INSERT INTO artifact_versions
        (id,instanceId,ticketId,assignmentId,bundle,path,artifact,immutablePath,stamp,projectKey,matterId,workRef,visibility,finalizedAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const { artifact, file, snapshot, id } of prepared) {
        const { state } = snapshot;
        if (stamp(fileState(file)) !== state) throw changed();
        const prior = this.db.prepare('SELECT * FROM artifact_versions WHERE id=?').get(id);
        if (prior) {
          if (prior.stamp !== state || prior.immutablePath !== file || prior.projectKey !== projectKey ||
              prior.matterId !== matterId || prior.workRef !== workRef || prior.visibility !== tier) throw changed();
        } else insert.run(id, instanceId, ticketId, assignmentId, bundle, artifact.version.path,
          JSON.stringify(artifact), file, state, projectKey, matterId, workRef, tier, Date.now());
        this.#verified.set(id, snapshot);
      }
      return artifacts;
    });
  }
  resolveArtifactVersion({ instanceId, ticketId, assignmentId, bundle, path }) {
    if ((assignmentId === undefined) !== (bundle === undefined)) throw denied();
    const row = this.db.prepare(`SELECT artifact FROM artifact_versions WHERE instanceId=? AND ticketId=? AND path=?
      AND (? IS NULL OR (assignmentId=? AND bundle=?)) ORDER BY rowid DESC LIMIT 1`)
      .get(instanceId, ticketId, path, assignmentId ?? null, assignmentId ?? null, bundle ?? null);
    if (!row) throw denied();
    return reference(JSON.parse(row.artifact));
  }
  resolveFinalizedArtifact(input) {
    const artifact = this.resolveArtifactVersion(input);
    const row = this.db.prepare('SELECT workRef FROM artifact_versions WHERE id=?').get(versionId(artifact));
    if (!row?.workRef) throw denied();
    return { ...artifact, originWorkRef: row.workRef, producerTicketId: artifact.ticketId,
      producerAssignmentId: artifact.assignmentId };
  }
  verificationOutputs(input) {
    const { instanceId, ticketId, assignmentId } = producer.parse(input);
    const rows = this.db.prepare(`SELECT * FROM artifact_versions WHERE instanceId=$instanceId AND ticketId=$ticketId AND assignmentId=$assignmentId
      AND bundle=(SELECT bundle FROM artifact_versions WHERE instanceId=$instanceId AND ticketId=$ticketId AND assignmentId=$assignmentId
        ORDER BY rowid DESC LIMIT 1) ORDER BY rowid`).all({ instanceId, ticketId, assignmentId });
    return rows.map(row => {
      this.#snapshot(row);
      return reference(JSON.parse(row.artifact));
    });
  }
  authenticatedConsumer(req, artifact) {
    // These are private host properties. Neither URL, headers nor cookies can
    // supply a Worker identity. The browser owner uses a separate read-only grant.
    const principal = req?.materialConsumer ?? req?.auth?.materialConsumer ?? this.resolveBrowser?.(artifact);
    if (!principal) throw denied();
    return { ...consumer.parse(principal), ...(principal.grantId !== undefined && { grantId: identity.parse(principal.grantId) }) };
  }
  #context(input, evidenceOnly = false) {
    const binding = consumer.parse(input);
    const live = this.resolveConsumer(Object.freeze(evidenceOnly ? { ...binding, evidenceOnly } : binding));
    if (live?.canRead !== true || !Number.isSafeInteger(live.authorityRevision) || live.authorityRevision < 0) throw denied();
    return { ...scope.parse(live), binding: JSON.stringify(binding), live };
  }
  #authority(row, context) {
    const { live, workRef, projectKey, matterId } = context;
    if (!row || row.projectKey !== projectKey) throw denied();
    // The workspace DB may serve more than one local profile whose public
    // project names are identical. Neither side can cross that boundary.
    try { this.checkWorkProfile?.(row.workRef); this.checkWorkProfile?.(workRef); }
    catch { throw denied(); }
    // Keep the immutable publication ceiling even if the project later opens
    // sharing. Conversely a newly restricted project must fence existing grants.
    const tier = intersectMaterialVisibility(row.visibility, this.resolveVisibility?.(row.workRef));
    if (tier !== 'project_shared') {
      if (row.matterId !== matterId || row.workRef !== workRef &&
        !(Array.isArray(live.lineage) && live.lineage.includes(row.workRef))) throw denied();
    }
    const restricted = tier === 'restricted_ops';
    if (restricted && (live.restrictedOps !== true || !identity.safeParse(live.operationId).success)) throw denied();
    return JSON.stringify([projectKey, matterId, workRef, live.authorityRevision, restricted ? live.operationId : null]);
  }
  issueMaterialGrant({ artifact, writable = false, expiresAt, ...binding }) {
    const id = versionId(artifact);
    return this.#atomic(() => {
      const context = this.#context(binding);
      const row = this.db.prepare('SELECT * FROM artifact_versions WHERE id=?').get(id);
      const authority = this.#authority(row, context), now = Date.now();
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || typeof writable !== 'boolean' ||
        writable && context.live.canCopy !== true) throw denied();
      const grantId = randomUUID();
      this.db.prepare(`INSERT INTO material_grants(grantId,versionId,consumer,authority,writable,issuedAt,expiresAt)
        VALUES(?,?,?,?,?,?,?)`).run(grantId, id, context.binding, authority, +writable, now, expiresAt);
      return grantId;
    });
  }
  /** Called only after host binding/dispatch or finalized publication. Ordinary
   * reads never grant access. Replayed notifications cannot resurrect revocations. */
  issueBoundMaterialGrants(binding, { artifacts, writable = false, expiresAt = Number.MAX_SAFE_INTEGER, workRef } = {}) {
    return this.#atomic(() => {
      const context = this.#context(binding), now = Date.now();
      if (workRef !== undefined && context.workRef !== workRef) throw denied();
      if (typeof writable !== 'boolean' || writable && context.live.canCopy !== true ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw denied();
      const rowById = this.db.prepare('SELECT * FROM artifact_versions WHERE id=?');
      const rows = artifacts === undefined
        ? this.db.prepare(`SELECT id,visibility,projectKey,workRef,matterId FROM artifact_versions
          WHERE projectKey=? AND (visibility='project_shared' OR (matterId=? AND (workRef=? OR
            workRef IN (SELECT value FROM json_each(?)))) )`)
          .all(context.projectKey, context.matterId, context.workRef,
            JSON.stringify(Array.isArray(context.live.lineage) ? context.live.lineage : []))
        : artifacts.map(artifact => rowById.get(versionId(artifact)));
      const previous = this.db.prepare(`SELECT * FROM material_grants WHERE versionId=? AND consumer=?
        AND (authority=? OR revokedAt IS NOT NULL) ORDER BY revokedAt IS NOT NULL DESC,writable DESC,rowid DESC`);
      const insert = this.db.prepare(`INSERT INTO material_grants(grantId,versionId,consumer,authority,writable,issuedAt,expiresAt)
        VALUES(?,?,?,?,?,?,?)`);
      const grants = [];
      for (const row of rows) {
        let authority;
        try { authority = this.#authority(row, context); }
        catch (error) { if (error.code === 'MATERIAL_DENIED') continue; throw error; }
        const prior = previous.get(row.id, context.binding, authority);
        if (prior?.revokedAt != null) continue;
        if (prior && prior.issuedAt <= now && prior.expiresAt > now && prior.writable >= +writable) {
          grants.push(prior.grantId);
          continue;
        }
        if (prior && prior.expiresAt <= now) continue;
        const grantId = randomUUID();
        insert.run(grantId, row.id, context.binding, authority, +writable, now, expiresAt);
        grants.push(grantId);
      }
      return grants;
    });
  }
  revokeMaterialGrant(grantId) {
    return this.db.prepare('UPDATE material_grants SET revokedAt=? WHERE grantId=? AND revokedAt IS NULL')
      .run(Date.now(), grantId).changes === 1;
  }
  #grant(context, id, grantId, writable) {
    const now = Date.now();
    const row = this.db.prepare('SELECT * FROM artifact_versions WHERE id=?').get(id);
    const authority = this.#authority(row, context);
    const grant = this.db.prepare(`SELECT grantId FROM material_grants WHERE versionId=? AND consumer=? AND authority=?
      AND revokedAt IS NULL AND issuedAt<=? AND expiresAt>? AND writable>=? AND (? IS NULL OR grantId=?)
      ORDER BY rowid DESC LIMIT 1`).get(id, context.binding, authority, now, now, +writable, grantId ?? null, grantId ?? null);
    if (!grant || writable && context.live.canCopy !== true) throw denied();
    return { ...row, grantId: grant.grantId };
  }
  #snapshot(row, fd, budget) {
    const state = stamp(fileState(row.immutablePath, fd, budget));
    if (state !== row.stamp) throw changed();
    // A cold owner checks bytes once. Any path, mode, link, inode or timestamp change fails closed.
    const cached = this.#verified.get(row.id);
    if (cached?.state === state) return cached;
    const snapshot = verifyFile(row.immutablePath, JSON.parse(row.artifact).version, true, budget);
    if (snapshot.state !== state) throw changed();
    this.#verified.set(row.id, snapshot);
    return snapshot;
  }
  authorizeMaterialGrant({ artifact, grantId, writable = false, fd, budget, ...binding }) {
    if (typeof writable !== 'boolean' || grantId !== undefined && !identity.safeParse(grantId).success) throw denied();
    const id = versionId(artifact);
    const row = this.#grant(this.#context(binding), id, grantId, writable);
    const { sha256: verifiedSha256, size: verifiedSize, binary: verifiedBinary } = this.#snapshot(row, fd, budget);
    this.#grant(this.#context(binding), id, row.grantId, writable);
    return { grantId: row.grantId, readOnlyPath: row.immutablePath, immutablePath: row.immutablePath,
      verifiedSha256, verifiedSize, verifiedBinary, copyMs: 0, copiedBytes: 0 };
  }
  listFinalizedArtifacts(binding) {
    const context = this.#context(binding);
    const rows = this.db.prepare(`SELECT DISTINCT v.artifact FROM artifact_versions v JOIN material_grants g
      ON g.versionId=v.id WHERE g.consumer=? AND g.revokedAt IS NULL ORDER BY v.id`).all(context.binding);
    return rows.flatMap(row => {
      const artifact = reference(JSON.parse(row.artifact));
      try { this.#grant(context, versionId(artifact), undefined, false); return [artifact]; }
      catch (error) { if (error.code === 'MATERIAL_DENIED') return []; throw error; }
    });
  }

  /** Only the independent host resolver can say a ticket has no constraints (explicit null or none).
   * Pin dispatch to the signed instruction and exact grants. Dropping the instruction after
   * dispatch, even across process restarts, cannot turn a constrained job into a normal one. */
  verifyHostAttestedConstraints(input) {
    const binding = producer.parse(input), key = JSON.stringify(binding);
    const pin = this.db.prepare('SELECT signature,grants FROM material_constraint_bindings WHERE consumer=?').get(key);
    const { stage, tool, sessionId, outputs } = input;
    if (!['dispatch', 'tool', 'registration', 'verification'].includes(stage)) throw blocked();
    const policy = this.resolveConstraints?.({ ...binding, stage, tool, sessionId, outputs,
      ...(input.constraintsRequired === true && { constraintsRequired: true }) });
    if (policy === undefined || policy?.required) throw blocked();
    const signature = policy?.protectedSignature ?? policy?.attestation?.signature;
    if (!signature) {
      if (!pin && !input.constraintsRequired && (policy === null || policy?.missingMaterial)) return true;
      throw blocked();
    }
    if (stage !== 'dispatch' && !pin || pin && pin.signature !== signature ||
      input.constraintsRequired && !policy.attestation) throw blocked();
    const receiver = { ...binding, receiver: binding.instanceId };
    const ids = [], prior = pin && JSON.parse(pin.grants);
    try {
      const evidenceOnly = stage === 'registration' || stage === 'verification';
      const context = this.#context(receiver, evidenceOnly);
      if (evidenceOnly && (!Array.isArray(outputs) || outputs.some(file => file.instanceId !== binding.instanceId ||
          file.ticketId !== binding.ticketId || file.assignmentId !== binding.assignmentId))) throw blocked();
      if (input.producerScope && JSON.stringify(scope.parse(context)) !== JSON.stringify(input.producerScope)) throw blocked();
      if (policy.mustNotTouch?.length) {
        const check = raw => {
          const path = protectedPath(raw);
          // Single-repository and multi-repository slots expose a ticket path.
          // A rule naming a project-relative subtree protects it in both layouts.
          const local = path.replace(/^(?:repo|repos\/[^/]+)\//, '');
          for (const name of new Set([path, local])) {
            if (policy.mustNotTouch.some(item => item === name || name.startsWith(item + '/') || item.startsWith(name + '/')))
              throw blocked();
          }
        };
        if (evidenceOnly) {
          if (!Array.isArray(outputs)) throw blocked();
          for (const artifact of outputs) check(reference(artifact).version.path);
        } else if (stage === 'tool') {
          if (tool === 'bash' || tool === 'pwsh') throw blocked();
          if (tool === 'write' || tool === 'edit') check(input.path);
        }
      }
      // For a byte-preserving handoff the registered output digest itself
      // proves reuse. Only the host can attest this exact one-for-one match.
      // Modified derivatives still require independent signed evidence.
      let reuseProof = policy.reuseProof;
      if (policy.signedRules && evidenceOnly && policy.attestation && !reuseProof && Array.isArray(outputs)) {
        const content = items => JSON.stringify(items.map(item => {
          const { size, sha256 } = reference(item).version;
          return [sha256, size];
        }).sort());
        if (content(policy.attestation.constraints.assets) === content(outputs))
          reuseProof = signReuseProof(this.#key, { ...binding, signature: policy.attestation.signature, action: 'reuse', outputs });
      }
      if (policy.attestation) verifyHostAttestedConstraints(this.#key, policy.attestation, {
        ...policy, ...scope.parse(context), binding, stage, outputs, reuseProof,
        verifyAsset: artifact => {
          const id = versionId(artifact);
          const row = this.#grant(context, id, prior?.[ids.length], false);
          this.#snapshot(row);
          this.#grant(this.#context(receiver, evidenceOnly), id, row.grantId, false);
          ids.push(row.grantId);
          return true;
        },
      });
      if (stage === 'verification') {
        const registered = this.verificationOutputs(binding);
        if (outputKey(registered) !== outputKey(outputs)) throw blocked();
        for (const artifact of outputs) {
          const row = this.db.prepare('SELECT * FROM artifact_versions WHERE id=?').get(versionId(artifact));
          if (!row || row.workRef !== context.workRef || row.projectKey !== context.projectKey || row.matterId !== context.matterId)
            throw blocked();
        }
      }
      if (pin && pin.grants !== JSON.stringify(ids)) throw blocked();
      if (!pin) this.db.prepare('INSERT INTO material_constraint_bindings(consumer,signature,grants) VALUES(?,?,?)')
        .run(key, signature, JSON.stringify(ids));
      return true;
    } catch { throw blocked(); }
  }

  /** The directory containing the entire verified batch is the only publication point. */
  async resumeCopy({ artifacts, signal, check, onProgress, deadline = Date.now() + 590000, ...input }) {
    // Timers cannot interrupt synchronous reads, fsync or verification. Check
    // elapsed time again before publication, even when an abort is still queued.
    const start = Date.now(), origin = performance.now(), budget = Math.min(590000, deadline - start);
    let checkpoint = 0, idle = 240000;
    const checkTime = () => {
      signal?.throwIfAborted();
      const wall = Date.now() - start, elapsed = Math.max(wall, performance.now() - origin);
      if (!Number.isSafeInteger(deadline) || wall < 0 || elapsed >= budget)
        throw new Error('本次文件交接已超时，请重新核实权限后继续。');
      if (elapsed - checkpoint >= idle) throw new Error('文件交接长时间没有进展，请检查磁盘后继续。');
      return elapsed;
    };
    const progress = async info => {
      // Only #copyFile can advance this clock, after a durable chunk or a
      // verified clone. Leave the larger verification allowance between files.
      checkpoint = checkTime();
      idle = info.offset < info.size ? 30000 : 240000;
      const observed = onProgress?.(info);
      if (typeof observed?.then !== 'function') return;
      // An async progress listener must not keep the batch lock indefinitely.
      let timer, cancel;
      const limit = new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        if (signal?.aborted) return cancel();
        signal?.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => reject(new Error('等待文件交接进度超时。')),
          Math.ceil(Math.min(budget, checkpoint + idle) - checkTime()));
      });
      try { await Promise.race([observed, limit]); }
      finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      }
    };
    checkTime();
    const binding = consumer.parse(input);
    const { live } = this.#context(binding);
    if (!live.canCopy || !artifacts.length || typeof check !== 'function') throw denied();
    const workspace = directory(live.workspace), workspaceId = inode(statOf(workspace));
    const entries = artifacts.map(raw => {
      const artifact = reference(raw), id = versionId(artifact);
      const { grantId, immutablePath } = this.authorizeMaterialGrant({ ...binding, artifact, writable: true });
      const group = sha(JSON.stringify([artifact.instanceId, artifact.ticketId, artifact.assignmentId, artifact.version.bundle ?? id]));
      return { id, artifact, grantId, immutablePath, name: group + '/' + artifact.version.path };
    });
    if (new Set(entries.map(e => e.name.normalize('NFC').toLowerCase())).size !== entries.length) throw changed();
    const batch = sha(JSON.stringify([binding, workspace, workspaceId, entries.map(e => [e.id, e.grantId])]));
    const confirm = (items = entries) => {
      checkTime();
      const currentGrant = check();
      if (currentGrant === false) throw denied();
      if (typeof currentGrant?.then === 'function') {
        void Promise.resolve(currentGrant).catch(() => {});
        throw denied();
      }
      signal?.throwIfAborted();
      const current = this.#context(binding).live;
      if (current.workspace !== workspace || inode(statOf(directory(workspace))) !== workspaceId) throw denied();
      for (const { artifact, grantId } of items)
        this.authorizeMaterialGrant({ ...binding, artifact, grantId, writable: true });
      checkTime();
    };
    confirm();
    const locks = directory(join(this.dataRoot, 'material-copy-locks'), true);
    return withFileLock(join(locks, batch), async () => {
      confirm();
      const target = join(workspace, '.handoff', batch);
      const complete = () => entries.map(({ artifact, name }) => ({ ...artifact, path: '.handoff/' + batch + '/' + name }));
      if (statOf(target)) {
        const verify = verifyManifestDigest(target, entries);
        confirm();
        verify();
        checkTime();
        this.db.prepare('DELETE FROM material_copy_checkpoints WHERE batch=?').run(batch);
        return complete();
      }
      // Stage on the receiver volume outside the accessible workspace, never on the producer volume.
      const staging = directory(live.stagingRoot ?? join(dirname(workspace), '.material-staging'), true);
      const rel = relative(workspace, staging);
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) || statOf(staging).dev !== statOf(workspace).dev)
        throw changed();
      const tree = directory(join(staging, batch + '.part'), true);
      const treeId = inode(statOf(tree));
      for (const entry of entries) {
        const checkFile = () => {
          confirm([entry]);
          if (inode(statOf(directory(tree))) !== treeId) throw changed();
        };
        checkFile();
        await this.#copyFile(batch, tree, entry, checkFile, progress);
        checkpoint = checkTime();
      }
      confirm();
      const handoff = directory(dirname(target), true);
      const verify = verifyManifestDigest(tree, entries);
      return this.#atomic(() => {
        confirm();
        verify();
        directory(handoff);
        if (statOf(target) || inode(statOf(directory(tree))) !== treeId) throw changed();
        checkTime();
        renameSync(tree, target);
        this.db.prepare('DELETE FROM material_copy_checkpoints WHERE batch=?').run(batch);
        return complete();
      });
    }, { directoryOnly: true, timeoutMs: Math.min(30000, budget - checkTime()) });
  }

  async #copyFile(batch, tree, { id, name, immutablePath, artifact }, check, onProgress) {
    const { version } = artifact;
    const target = join(tree, name), part = join(dirname(tree), sha(batch + id) + '.part');
    const makeParents = () => {
      let parent = directory(tree);
      for (const segment of name.split('/').slice(0, -1)) parent = directory(join(parent, segment), true);
    };
    makeParents();
    if (statOf(target)) { verifyFile(target, version); return; }
    const prior = this.db.prepare('SELECT * FROM material_copy_checkpoints WHERE batch=? AND versionId=?').get(batch, id);
    const report = async (method, offset, resumedAt) => {
      await onProgress?.({ batch, versionId: id, method, offset, resumedAt, size: version.size });
      await yieldToLoop();
      check();
    };
    // A crash can leave a complete, read-only clone before its permission change.
    // Never truncate that file merely because the process did not record an offset.
    const partial = statOf(part);
    const recovered = !prior && partial?.size === BigInt(version.size);
    if (recovered || !partial && !prior && tryClone(immutablePath, part)) {
      const { state } = verifyFile(part, version);
      const fd = openSync(part, 'r');
      try {
        if (stamp(fileState(part, fd)) !== state) throw changed();
        fchmodSync(fd, 0o600);
      } finally { closeSync(fd); }
      const writable = openSync(part, 'r+');
      try { fileState(part, writable); fsyncSync(writable); } finally { closeSync(writable); }
      await report('clone', version.size, recovered ? version.size : 0);
    } else {
      const existing = statOf(part);
      if (existing) fileState(part);
      if (prior && (!existing || inode(existing) !== prior.identity || prior.offset < 0 || prior.offset > version.size ||
        BigInt(prior.offset) > existing.size)) throw changed();
      const out = openSync(part, (existing ? constants.O_RDWR : constants.O_RDWR | constants.O_CREAT | constants.O_EXCL)
        | (constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        const initial = fileState(part, out), resumedAt = prior?.offset ?? 0;
        if (existing && inode(initial) !== inode(existing)) throw changed();
        const { hash } = hashPrefix(out, resumedAt);
        if (prior && hash.copy().digest('hex') !== prior.digest) throw changed();
        // A process may have stopped after writing a chunk but before committing its digest.
        if (initial.size !== BigInt(resumedAt)) ftruncateSync(out, resumedAt);
        const source = openSync(immutablePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const buffer = Buffer.allocUnsafe(Math.min(version.size, 1024 * 1024));
          const copyCheckpoint = this.db.prepare(`INSERT INTO material_copy_checkpoints VALUES(?,?,?,?,?)
            ON CONFLICT(batch,versionId) DO UPDATE SET offset=excluded.offset,digest=excluded.digest`);
          for (let offset = resumedAt; offset < version.size;) {
            check();
            fileState(immutablePath, source);
            const count = readSync(source, buffer, 0, Math.min(buffer.length, version.size - offset), offset);
            if (!count) throw changed();
            for (let done = 0; done < count;) {
              const written = writeSync(out, buffer, done, count - done, offset + done);
              if (!written) throw changed();
              done += written;
            }
            offset += count;
            hash.update(buffer.subarray(0, count));
            fsyncSync(out);
            if (inode(fileState(part, out)) !== inode(initial)) throw changed();
            copyCheckpoint.run(batch, id, inode(initial), offset, hash.copy().digest('hex'));
            await report('chunk', offset, resumedAt);
          }
          if (hash.digest('hex') !== version.sha256) throw changed();
        } finally { closeSync(source); }
      } finally { closeSync(out); }
    }
    check();
    makeParents();
    verifyFile(part, version);
    if (statOf(target)) throw changed();
    renameSync(part, target);
  }
}

function tryClone(source, destination) {
  // FICLONE alone may silently do an uninterruptible conventional copy. Require a real clone or
  // use the checkpoint loop, including when the filesystems differ or libuv cannot clone.
  if (!constants.COPYFILE_FICLONE || !constants.COPYFILE_FICLONE_FORCE ||
    statOf(source).dev !== statOf(dirname(destination)).dev) return false;
  try {
    copyFileSync(source, destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch (error) {
    if (['EXDEV', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP', 'ENOTTY', 'EINVAL'].includes(error.code)) return false;
    throw error;
  }
}

function verifyManifestDigest(root, entries) {
  const expected = new Map(entries.map(entry => [entry.name, entry.artifact.version]));
  const directories = new Set(['']);
  for (const name of expected.keys()) {
    const parts = name.split('/');
    while (parts.pop() && parts.length) directories.add(parts.join('/'));
  }
  const inspect = verify => {
    const found = new Map();
    for (const folder of directories) {
      const path = directory(join(root, folder));
      for (const child of readdirSync(path)) {
        const name = folder ? folder + '/' + child : child;
        if (directories.has(name)) continue;
        const version = expected.get(name);
        if (!version) throw changed();
        const file = join(root, name);
        found.set(name, verify ? verifyFile(file, version).state : stamp(fileState(file)));
      }
    }
    if (found.size !== expected.size) throw changed();
    return found;
  };
  const verified = inspect(true);
  return () => {
    for (const [name, state] of inspect(false)) if (verified.get(name) !== state) throw changed();
  };
}
