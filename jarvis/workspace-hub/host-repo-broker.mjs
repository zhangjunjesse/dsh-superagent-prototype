// Host-only observations for interrupted writes. The existing process broker
// owns the organization-scoped registry. A stopped task needs neither a new
// checkout nor a Worker write permit to ask what the remote actually did.
import { isDeepStrictEqual } from 'node:util';
import { resolveCredentialToken } from './credential-resolver.mjs';

const positive = id => Number.isSafeInteger(id) && id > 0;
const commit = value => typeof value === 'string' && /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
const unavailable = () => { throw new Error('暂时无法核实远端状态。'); };
const origin = 'https://api.github.com';
const marker = value => typeof value === 'string' && value.trim().length > 0 && !/[\0\r\n]/.test(value);

function revision(snapshot) {
  const value = typeof snapshot === 'string' ? snapshot : snapshot?.revision ?? snapshot?.sha ??
    snapshot?.headSha ?? snapshot?.candidateSha ?? snapshot?.version;
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(value) ? value : null;
}

function unknown(op) {
  return { status: 'unknown_external', targetRevision: revision(op.expectedAfter), observedRevision: null };
}

// Different providers call a release a version, revision or SHA. Never
// resolve contradictory fields by picking whichever one was checked first.
export function productionRevisionOf(snapshot) {
  const value = revision(typeof snapshot === 'string' ? snapshot :
    snapshot?.observedRevision ?? snapshot?.revision ?? snapshot?.sha ?? snapshot?.version);
  if (!value || /^0+$/.test(value) || ['observedRevision', 'revision', 'version', 'sha'].some(key =>
    snapshot?.[key] !== undefined && snapshot[key] !== value)) return;
  return value;
}

function freshDeployment(createdAt, submittedAt) {
  if (submittedAt == null) return true;
  // GitHub reports whole seconds. Keep finer precision for providers that
  // supply it, including evidence from just before the current submission.
  if (typeof createdAt !== 'string') return false;
  const floor = /T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(createdAt)
    ? Math.floor(submittedAt / 1000) * 1000 : submittedAt;
  return Date.parse(createdAt) >= floor;
}

const POSITIVE = new Set(['success', 'observed', 'deployed', 'reconciled_applied']);
const NEGATIVE = new Set(['not_deployed', 'not_applied', 'reconciled_not_applied']);

// A provider may issue a numeric ID or an opaque string. Never coerce one
// into the other or let an outer ID hide a conflicting nested one.
export function deploymentIdsAgree(...ids) {
  const present = ids.filter(id => id != null);
  return present.every(id => positive(id) || marker(id) && !/[\x00-\x1f\x7f]/.test(id)) &&
    new Set(present).size <= 1;
}

// A provider may report status on the envelope, the snapshot, or both.
// Neither one can override a contradictory report from the other.
export function productionStatusMatches(live, applied) {
  const accepted = applied ? POSITIVE : NEGATIVE;
  const states = [live?.status, live?.state, live?.snapshot?.status, live?.snapshot?.state]
    .filter(value => value !== undefined);
  // Seeing the old revision alone cannot establish that sending again is safe.
  return (applied || states.length > 0) && states.every(value => accepted.has(value));
}

export function verifyLiveProductionObservation(live, expected) {
  if (!live || !expected?.operationId || !expected.repoId || !expected.repository || !expected.revision ||
      !productionStatusMatches(live, true)) unavailable();
  const snapshot = live.snapshot ?? live;
  const observed = productionRevisionOf(snapshot);
  if (!observed || observed !== expected.revision ||
      !deploymentIdsAgree(live.deploymentId, snapshot.deploymentId, expected.deploymentId) ||
      expected.deploymentId != null && (live.deploymentId ?? snapshot.deploymentId) !== expected.deploymentId ||
      (snapshot.environment ?? live.environment) !== 'production' ||
      (live.operationId ?? snapshot.operationId) !== expected.operationId ||
      (snapshot.repository ?? snapshot.slug ?? live.repository ?? live.slug) !== expected.repository) unavailable();
  for (const row of [live, snapshot]) {
    if (row.inFlight || row.unavailable || row.stable === false ||
        row.environment !== undefined && row.environment !== 'production' ||
        row.operationId !== undefined && row.operationId !== expected.operationId ||
        row.headSha !== undefined && row.headSha !== expected.headSha ||
        ['observedRevision', 'revision', 'sha', 'version', 'commitSha'].some(key =>
          row[key] !== undefined && row[key] !== observed) ||
        [row.repository, row.slug].some(name => name !== undefined && name !== expected.repository) ||
        [row.created_at, row.createdAt].some(date => date !== undefined && !freshDeployment(date, expected.submittedAt)))
      unavailable();
  }
  for (const key of ['repoId', 'credentialId', 'accountId', 'repositoryId']) {
    const identity = expected[key] ?? snapshot[key] ?? live[key];
    if (expected[key] != null && (snapshot[key] ?? live[key]) !== expected[key] ||
        [snapshot, live].some(row => row[key] !== undefined && row[key] !== identity)) unavailable();
  }
  return snapshot;
}

// No URLs, request options or credentials come from a ticket. In particular,
// statuses_url, deployment_url and Link are never followed. Keep one verified
// account and one deadline across every GET in the observation.
async function repositoryReader(op, { broker, secretResolver, signal }) {
  const registry = broker?.registry;
  const repo = registry?.getProjectRepository(op.repoId);
  const facts = op.expectedAfter;
  if (repo?.provider !== 'github' || repo.repoId !== op.repoId || !repo.credentialId || !positive(facts.repositoryId) ||
      !positive(facts.accountId) || facts.credentialId !== repo.credentialId ||
      facts.slug?.toLowerCase() !== repo.slug.toLowerCase() ||
      !/^[\w.-]+\/[\w.-]+$/.test(repo.slug) || repo.slug.split('/').some(part => /^\.\.?$/.test(part))) unavailable();
  for (const key of ['credentialId', 'accountId', 'repositoryId', 'slug']) {
    if (op.expectedBefore[key] !== undefined && op.expectedBefore[key] !== facts[key]) unavailable();
  }
  const profile = registry.getCredentialProfile(repo.credentialId);
  if (!profile || profile.id !== repo.credentialId || profile.host && profile.host !== 'github.com') unavailable();
  const check = () => {
    signal.throwIfAborted();
    if (broker.registry !== registry || !isDeepStrictEqual(registry.getProjectRepository(op.repoId), repo) ||
        !isDeepStrictEqual(registry.getCredentialProfile(repo.credentialId), profile)) unavailable();
  };
  const { token } = await resolveCredentialToken(profile, {
    host: 'github.com', secretResolver, signal, timeoutMs: 10_000, maxBuffer: 1_048_576,
    onVerifiedAccount: account => { if (account.id !== facts.accountId) unavailable(); },
  });
  const get = async suffix => {
    check();
    const response = await fetch(origin + '/repos/' + repo.slug + suffix, {
      method: 'GET', signal, redirect: 'error', cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'SuperJarvis' },
    });
    if (response.status !== 200 || response.redirected || !response.body) {
      await response.body?.cancel?.();
      unavailable();
    }
    const chunks = [];
    let remaining = 4 * 1024 * 1024;
    for await (const chunk of response.body) {
      if ((remaining -= chunk.byteLength) < 0) unavailable();
      chunks.push(chunk);
    }
    check();
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  const remote = await get('');
  if (remote?.id !== facts.repositoryId || remote.full_name?.toLowerCase() !== repo.slug.toLowerCase()) unavailable();
  return get;
}

// These fields are checked separately across the envelope and the snapshot.
// The provider ID may first become available during recovery. All other
// facts, including the release artifact digest, must match exactly.
function deploymentFacts({ deploymentId, state, status, operationId, ...facts }) {
  return facts;
}

// A host with an independent health probe may supply the original frozen
// before/after snapshot. No result flag, raw provider output or exception is
// sufficient proof. Do not fall through to a different account on failure.
async function hostSnapshot(op, probe, signal) {
  const remote = await probe(structuredClone(op), { signal });
  if (signal.aborted || remote?.unavailable || remote?.inFlight) unavailable();
  if (op.kind === 'prod_deploy') {
    const snapshot = remote?.snapshot ?? remote;
    if (!deploymentIdsAgree(remote?.deploymentId, snapshot?.deploymentId, op.deploymentId, op.expectedAfter.deploymentId))
      unavailable();
    const observed = productionRevisionOf(snapshot);
    if (!observed || snapshot.inFlight || snapshot.unavailable || snapshot.stable === false || remote.stable === false ||
        snapshot.commitSha !== undefined && snapshot.commitSha !== observed ||
        ['observedRevision', 'revision', 'version', 'sha', 'commitSha'].some(key => remote[key] !== undefined && remote[key] !== observed))
      unavailable();
    const identity = { ...op.expectedAfter, repoId: op.repoId, environment: op.environment };
    const repository = identity.slug ?? identity.repository;
    for (const row of [snapshot, remote]) {
      if (['repoId', 'credentialId', 'repositoryId', 'accountId', 'environment'].some(key =>
        row[key] !== undefined && row[key] !== identity[key]) ||
        [row.repository, row.slug].some(name => name !== undefined && name !== repository)) unavailable();
    }
    const before = productionRevisionOf(op.expectedBefore), after = productionRevisionOf(op.expectedAfter);
    if (before && after && observed !== before && observed !== after) {
      // A stable different release can prove a conflict without a marker
      // for this send, provided the provider identities do not contradict it.
      if ([remote, snapshot].some(row => [row.status, row.state].some(value =>
          ![undefined, 'observed', 'deployed', 'success', 'conflict'].includes(value))) ||
          ['environment', 'repoId', 'credentialId', 'repositoryId', 'accountId'].some(key =>
            identity[key] != null && (snapshot[key] ?? remote[key]) !== identity[key]) ||
          repository != null && (snapshot.slug ?? snapshot.repository ?? remote.slug ?? remote.repository) !== repository)
        unavailable();
      const reported = snapshot.operationId ?? remote.operationId;
      return { status: 'conflict', observedRevision: observed, observedOperationId: marker(reported) ? reported : null };
    }
    const applied = observed === after;
    const expectedDeploymentId = op.deploymentId ?? identity.deploymentId;
    const deploymentId = remote.deploymentId ?? snapshot.deploymentId;
    if (!before || !after || before === after || remote.operationId !== op.operationId ||
        snapshot.operationId !== undefined && snapshot.operationId !== op.operationId ||
        !productionStatusMatches(remote, applied) ||
        !isDeepStrictEqual(deploymentFacts(snapshot), deploymentFacts(applied ? op.expectedAfter : op.expectedBefore)) ||
        expectedDeploymentId != null && deploymentId !== expectedDeploymentId ||
        applied && [remote, snapshot].some(row =>
          [row.created_at, row.createdAt].some(date => date !== undefined && !freshDeployment(date, op.submittedAt))))
      unavailable();
    return { applied, deploymentId };
  }
  if (isDeepStrictEqual(remote, op.expectedAfter)) return true;
  if (isDeepStrictEqual(remote, op.expectedBefore)) return false;
  if (isDeepStrictEqual(remote?.snapshot, op.expectedAfter) &&
      [undefined, 'observed', 'reconciled_applied'].includes(remote.status)) return true;
  if (isDeepStrictEqual(remote?.snapshot, op.expectedBefore) &&
      [undefined, 'not_applied', 'reconciled_not_applied'].includes(remote.status)) return false;
  unavailable();
}

export async function inspectPullState(op, options = {}) {
  const result = unknown(op);
  try {
    if (op.kind !== 'gh_pr_merge' || !/^#?[1-9]\d*$/.test(op.targetRef)) return result;
    const number = Number(op.targetRef.replace(/^#/, ''));
    const facts = op.expectedAfter;
    if (!positive(number) || [facts, op.expectedBefore].some(row => row.number != null && row.number !== number)) return result;
    result.number = number;
    const signal = AbortSignal.timeout(10_000);
    if (options.observers?.inspectPull) {
      const applied = await hostSnapshot(op, options.observers.inspectPull.bind(options.observers), signal);
      return { ...result, status: applied ? 'merged' : 'not_merged',
        observedRevision: revision(applied ? facts : op.expectedBefore) };
    }
    if (!commit(facts.headSha) || !facts.base || !facts.headRef ||
        ['headSha', 'headRef', 'base', 'baseSha'].some(key => op.expectedBefore[key] != null &&
          op.expectedBefore[key] !== facts[key])) return result;
    const get = await repositoryReader(op, { ...options, signal });
    const pull = await get('/pulls/' + number);
    if (pull?.number !== number || pull.base?.repo?.id !== facts.repositoryId ||
        !commit(pull.head?.sha) || !pull.head.ref || !pull.base.ref) return result;
    if (pull.head.sha !== facts.headSha || pull.head.ref !== facts.headRef || pull.base.ref !== facts.base)
      return { ...result, status: 'conflict', observedRevision: pull.head.sha };
    if (pull.state === 'closed' && pull.merged === true && commit(pull.merge_commit_sha))
      return { ...result, status: 'merged', observedRevision: pull.merge_commit_sha };
    if (pull.merged !== false || pull.merged_at != null || !commit(pull.base.sha)) return result;
    if (pull.state === 'closed') return { ...result, status: 'closed_unmerged', observedRevision: pull.base.sha };
    if (pull.state !== 'open' || pull.auto_merge != null || !commit(facts.baseSha)) return result;
    return { ...result, status: pull.base.sha === facts.baseSha ? 'open' : 'conflict', observedRevision: pull.base.sha };
  } catch { return result; }
}

// The authenticated reader establishes which repository is being observed.
// A stable production revision is useful even when a different operation put
// it there. Only an exact match can supply acceptance or asset evidence.
async function observeProductionDeployment(read, expected) {
  const latest = async suffix => {
    const rows = await read(suffix);
    if (!Array.isArray(rows) || rows.length !== 1 || !positive(rows[0]?.id)) unavailable();
    return rows[0];
  };
  const path = '/deployments?environment=production&per_page=1';
  const deployment = await latest(path);
  if (deployment.environment !== 'production' || deployment.production_environment !== true ||
      deployment.transient_environment === true || !commit(deployment.sha)) unavailable();
  const statuses = '/deployments/' + deployment.id + '/statuses?per_page=1';
  const status = await latest(statuses);
  if (status.state !== 'success' || status.environment !== 'production' ||
      !productionStatusMatches(status, true) || !productionStatusMatches(deployment, true) ||
      !deploymentIdsAgree(deployment.id, deployment.deploymentId, deployment.payload?.deploymentId,
        status.deploymentId, status.deployment_id, status.snapshot?.deploymentId) ||
      !isDeepStrictEqual(deployment, await latest(path)) || !isDeepStrictEqual(status, await latest(statuses))) unavailable();
  const operationId = deployment.payload?.operationId;
  if (expected.environment !== undefined && expected.environment !== 'production' ||
      expected.operationId !== undefined && !marker(expected.operationId)) unavailable();
  const identity = {};
  for (const key of ['repoId', 'repository', 'credentialId', 'accountId', 'repositoryId']) {
    if (expected[key] === undefined) continue;
    if (expected.operationId !== undefined && [deployment.payload, status].some(row =>
      row?.[key] !== undefined && row[key] !== expected[key])) unavailable();
    identity[key] = expected[key];
  }
  const current = { ...identity, environment: 'production', revision: deployment.sha,
    deploymentId: deployment.id, statusId: status.id, createdAt: deployment.created_at,
    ...(marker(operationId) && { operationId }) };
  if (!deploymentIdsAgree(expected.deploymentId, deployment.id))
    return { ...current, status: 'unknown_external' };
  if (expected.revision !== undefined && deployment.sha !== expected.revision)
    return { ...current, status: 'conflict' };
  // A pinned provider ID can establish freshness if the provider omits
  // created_at. It cannot override a date preceding this submission.
  if (expected.operationId !== undefined && (operationId !== expected.operationId ||
      status.operationId !== undefined && status.operationId !== expected.operationId ||
      deployment.creator?.id !== undefined && deployment.creator.id !== expected.accountId ||
      expected.submittedAt != null && (current.createdAt === undefined
        ? current.deploymentId !== expected.deploymentId
        : !freshDeployment(current.createdAt, expected.submittedAt))))
    return { ...current, status: 'unknown_external' };
  // A request payload cannot attest to the files actually served.
  if (status.assetManifest !== undefined) current.assetManifest = status.assetManifest;
  return current;
}

// A caller checking an exact deployment must never consume a different
// attempt's snapshot. Only reconciliation may retain negative evidence.
export async function readProductionDeployment(read, expected = {}) {
  const current = await observeProductionDeployment(read, expected);
  if (current.status) unavailable();
  return current;
}

function validateDeployment(op) {
  const { environment, expectedAfter, expectedBefore, operationId, repoId } = op;
  if (op.kind !== 'prod_deploy' || !marker(operationId) || !marker(repoId) || environment !== 'production' ||
      !deploymentIdsAgree(op.deploymentId, expectedAfter.deploymentId) ||
      [expectedBefore, expectedAfter].some(facts => facts.environment != null && facts.environment !== environment ||
        facts.repoId != null && facts.repoId !== repoId || facts.operationId != null && facts.operationId !== operationId))
    unavailable();
  for (const key of ['credentialId', 'accountId', 'repositoryId', 'slug']) {
    if (expectedBefore[key] !== undefined && expectedBefore[key] !== expectedAfter[key]) unavailable();
  }
}

// Both a cold start and a later acceptance check read through the deployment
// owner's registry, even when a different department is reviewing the PR.
export async function readOperationDeployment(op, options = {}) {
  validateDeployment(op);
  const { expectedAfter, operationId, repoId, environment } = op;
  if (!commit(revision(expectedAfter))) unavailable();
  const { slug, credentialId, accountId, repositoryId } = expectedAfter;
  const signal = options.signal ?? AbortSignal.timeout(10_000);
  const get = options.openDeploymentReader ? await options.openDeploymentReader(op, { signal })
    : await repositoryReader(op, { ...options, signal });
  if (typeof get !== 'function') unavailable();
  // An acceptance lookup has no pending submission and requires a matching
  // release. Recovery also records stable observations that block the order.
  const read = op.submittedAt == null ? readProductionDeployment : observeProductionDeployment;
  const current = await read(get, {
    operationId, repoId, repository: slug, credentialId, accountId, repositoryId, environment,
    revision: revision(expectedAfter), deploymentId: op.deploymentId ?? expectedAfter.deploymentId, submittedAt: op.submittedAt,
  });
  return { ...current, observedRevision: current.revision, status: current.status ?? 'deployed' };
}

export async function inspectDeployedRelease(op, options = {}) {
  const result = unknown(op);
  try {
    const { operationId } = op;
    if (options.observers?.inspectProductionDeployment) {
      validateDeployment(op);
      const signal = AbortSignal.timeout(10_000);
      const observation = await hostSnapshot(op, options.observers.inspectProductionDeployment.bind(options.observers), signal);
      if (observation.status === 'conflict') return { ...result, operationId, ...observation };
      const { applied, deploymentId } = observation;
      const observedRevision = productionRevisionOf(applied ? op.expectedAfter : op.expectedBefore);
      if (!observedRevision || !applied && observedRevision === result.targetRevision) return result;
      return { ...result, operationId, observedOperationId: operationId,
        ...(deploymentId != null && { deploymentId }),
        status: applied ? 'deployed' : 'not_deployed', observedRevision };
    }
    const { observedRevision, deploymentId, statusId, status, operationId: observedOperationId } =
      await readOperationDeployment(op, options);
    // operationId identifies the ledger request under review. The live
    // deployment can belong to another request, or have no marker at all.
    return { ...result, operationId, observedOperationId: observedOperationId ?? null,
      observedRevision, deploymentId, statusId, status };
  } catch { return result; }
}

export function describeRemoteObservation(op) {
  if (!op) return '';
  const { result, state } = op;
  if (op.kind === 'prod_deploy') {
    const actual = revision(result?.observedRevision);
    const target = revision(result?.targetRevision ?? op.expectedAfter);
    const observed = actual ? '线上版本为 ' + actual : '线上版本待核实';
    return observed + (target ? '，目标版本为 ' + target : '，目标版本待核实') + '。' +
      (state === 'unknown' || state === 'submitted' ? '本次部署结果仍待核实。' : '');
  }
  if (op.kind !== 'gh_pr_merge') return '';
  const number = result?.number ?? Number(op.targetRef?.replace(/^#/, ''));
  const subject = '合并请求' + (positive(number) ? ' #' + number + ' ' : '');
  if (state === 'observed') return subject + '已合并。';
  if (state === 'conflict') return subject + '与提交时的版本不一致，请核对。';
  if (state !== 'not_applied') return subject + '的合并结果待核实。';
  if (result?.status === 'closed_unmerged') return subject + '已关闭，未合并。';
  if (result?.status === 'open') return subject + '仍在等待合并。';
  return subject + '尚未合并。';
}
