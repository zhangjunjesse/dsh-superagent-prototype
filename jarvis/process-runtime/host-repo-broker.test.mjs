import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { tracingChannel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { duplexPair } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { HostRepoBroker, createWorkerRepoShims, productionDeploymentObserver, productionDeploymentOptions, readProductionDeployment,
  registerDeploymentPermit } from './host-repo-broker.mjs';
import { GatewayLedger, GatewayService } from '../../lib/jarvis-gateway.js';
import { JarvisRuntime, resolveChatDeliveryAuthority } from '../dsh/runtime.mjs';
import { LaunchLock } from './operation-changes.mjs';
import { OperationPermits } from './operation-permits.mjs';
import { ExternalOperationLedger, GithubCollectorStore, RepoRegistry, ensureRepoRegistrySchema,
  evaluateRepoPermission } from '../workspace-hub/repo-registry.mjs';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const sentinel = 'ghp_TEST_ONLY_' + randomBytes(16).toString('hex');
const tree = [{ id: 'root' }, { id: 'lead', parent: 'root' }, { id: 'dev', parent: 'lead' }];
const binding = { orgId: 'dev', workRef: 'work-1', assignmentId: 'assignment-1', runId: 'run-1', fence: 7 };
const revisions = { executionEpoch: 8, topologyRevision: 4, capabilityRevision: 12, repoGrantRevision: 9 };
const policy = { projectId: 'media', orgId: 'lead', repoAccessRole: 'release-merge', protectedBranches: ['stable/*'] };
const primary = { repoId: 'code', alias: 'code', slug: 'example/code', projectId: 'media', credentialId: 'acct' };
const taskBranch = 'sj/work-1/fix';
const gitError = /(?:403|forbidden)/i;
const ghError = /权限|不允许|授权|合并或发布前/;
const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';

// ProcessManager also uses this file as a test-only business child entry.
if (process.send && process.connected && process.argv[1] === fileURLToPath(import.meta.url)) await policyOwner();

function releaseProofs(fields = {}) {
  const candidate = { repoId: primary.repoId, workRef: binding.workRef, action: 'merge', targetRef: '12',
    headSha: 'b'.repeat(40), baseRef: 'main', baseSha: 'a'.repeat(40),
    candidateTreeSha: 'c'.repeat(40), acceptanceSpecDigest: 'd'.repeat(64), ...fields };
  return { verifiedGateReceipt: { ...candidate, verified: true },
    humanReleaseGrant: { ...candidate, userId: 'release-owner', authorized: true } };
}

test('R5-02 counts PR entries before expanding renames and rejects missing, extra or ambiguous paths', async () => {
  const { pullChangedEntries, changedPathsForPull, checkStageFiles } = await import('./manager.mjs');
  const rename = { filename: 'src/basket.ts', previous_filename: 'src/cart.ts', status: 'renamed' };
  const files = [rename, { filename: 'tests/cart.spec.ts', status: 'modified' }, { filename: 'src/shop.css', status: 'added' }];
  const entries = pullChangedEntries(files, 3);
  assert.deepEqual(entries, files);
  const expanded = changedPathsForPull(files, 3);
  assert.deepEqual(expanded, ['src/cart.ts', 'src/basket.ts', 'tests/cart.spec.ts', 'src/shop.css']);
  const check = (paths, extra = {}) => checkStageFiles({ candidates: [{ changedFilePaths: paths,
    pull: { changedFiles: 3, renamedFiles: 1, ...extra } }] }, true);
  check(entries, { changedFilePaths: ['tests/cart.spec.ts', 'src/shop.css', { oldPath: 'src/cart.ts', newPath: 'src/basket.ts' }] });
  for (const paths of [expanded, expanded.slice(0, 3), entries.slice(1), [rename, entries[1], entries[1]],
    [{ oldPath: 'a', newPath: 'a' }, ...entries.slice(1)], [{ oldPath: 'a' }, ...entries.slice(1)],
    [{ ...rename, previous_filename: '../cart.ts' }, ...entries.slice(1)]])
    assert.throws(() => check(paths), /改动清单/);
  assert.throws(() => check(expanded, { renamedFiles: undefined }), /改动清单/);
  assert.throws(() => check(entries, { renamedFiles: 0 }), /改动清单/);
  check(entries, { changedFilePaths: expanded.slice(1) });
  check(entries, { renamedFiles: undefined, changedFilePaths: expanded.slice(1) });
  assert.throws(() => check([rename, ...expanded.slice(2)],
    { renamedFiles: undefined, changedFilePaths: expanded.slice(1) }), /改动清单/);
  assert.throws(() => check(entries, { renamedFiles: undefined, changedFilePaths: expanded.slice(0, 3) }), /改动清单/);
  for (const previous_filename of [undefined, rename.filename, '/root', 'bad\\file', '..'])
    assert.throws(() => pullChangedEntries([{ ...rename, previous_filename }], 1), /改动清单/);
  assert.throws(() => pullChangedEntries(files, 2), /改动清单/);
  assert.throws(() => pullChangedEntries([rename, { ...rename, filename: 'other' }], 2), /改动清单/);
});

test('R5-02 an expanded path list must exactly match the structured PR entries on either side', async () => {
  const { checkStageFiles } = await import('./manager.mjs');
  const rows = [{ filename: 'docs/a', previous_filename: 'public/a.css' }, { filename: 'b', status: 'added' }];
  const expanded = ['public/a.css', 'docs/a', 'b'];
  const check = (paths, companion, renamedFiles) => checkStageFiles({ candidates: [{ changedFilePaths: paths,
    pull: { changedFiles: 2, changedFilePaths: companion, renamedFiles } }] }, true);
  check(expanded, rows);
  check(rows, expanded.toReversed(), 1);
  check(['b', 'docs/a'], rows);
  for (const invalid of [expanded.slice(0, 2), ['unrelated', 'b'], ['other.css', 'docs/a', 'b'],
    [...expanded, 'b'], [...expanded, '../other'], ['public/a.css', { filename: 'docs/a' }, 'b']])
    assert.throws(() => check(invalid, rows), /改动清单/);
  assert.throws(() => check(expanded), /改动清单/);
  assert.throws(() => check(expanded, expanded.toReversed()), /改动清单/);
  assert.throws(() => check(expanded, rows, 0), /改动清单/);
});

test('R5-02 flat-truncated and flat-after cannot substitute a rename source for a missing stylesheet', async () => {
  const { checkStageFiles } = await import('./manager.mjs');
  const { fingerprint } = await import('../../lib/jarvis-gateway.js');
  const pull = { repoId: 'code', prNumber: 42, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    candidateTreeSha: 'c'.repeat(40), changedFiles: 3 };
  const expanded = ['src/cart.ts', 'src/basket.ts', 'tests/cart.spec.ts', 'src/shop.css'];
  const rows = [{ oldPath: expanded[0], newPath: expanded[1] },
    ...expanded.slice(2).map(filename => ({ filename, status: 'modified' }))];
  const truncated = expanded.slice(0, 3);
  const check = (paths, ticket, extra) => checkStageFiles({ candidates: [{ changedFilePaths: paths,
    pull: { ...pull, ...extra } }] }, true, ticket);
  const history = review => ({ assignments: [{ resultReviews: [review] }] });
  const prior = (paths, sibling) => history({ verification: { observation: { candidates: [
    { changedFilePaths: paths, pull: { ...pull, changedFilePaths: sibling } },
  ] } } });
  assert.throws(() => check(truncated, undefined, { renamedFiles: 1 }), /改动清单/);
  assert.throws(() => check(truncated, undefined, { changedFilePaths: rows }), /改动清单/);
  assert.throws(() => check(expanded, prior(expanded)), /改动清单/);
  const id = JSON.stringify([pull.repoId, pull.prNumber, pull.baseSha, pull.headSha, pull.candidateTreeSha]);
  const digest = fingerprint(expanded.toSorted());
  const proof = { changedFiles: 3, digest, destinations: fingerprint(expanded.slice(1).sort()),
    renames: [[expanded[1], expanded[0]]] };
  assert.throws(() => check(expanded, history({ candidateDiffs: { [id]: digest } })), /改动清单/);
  const inconsistent = prior(expanded);
  inconsistent.assignments[0].resultReviews[0].verification.observation.candidates[0].pull.renamedFiles = 2;
  assert.throws(() => check(rows, inconsistent), /改动清单/);
  for (const invalid of [null, { ...proof, destinations: digest }, { ...proof, renames: [[expanded[0], expanded[0]]] }])
    assert.throws(() => check(expanded, history({ candidateDiffs: { [id]: invalid } })), /改动清单/);
  for (const ticket of [prior(rows), prior(expanded, rows), history({ candidateDiffs: { [id]: proof } })]) {
    check(expanded.toReversed(), ticket, { renamedFiles: 1 });
    assert.throws(() => check(truncated, ticket), /改动清单/);
    assert.throws(() => check([...truncated, 'src/other.css'], ticket), /改动清单/);
    assert.throws(() => check(expanded, ticket, { renamedFiles: 2 }), /改动清单/);
    for (const key of ['repoId', 'prNumber', 'baseSha', 'headSha', 'candidateTreeSha'])
      assert.throws(() => check(expanded, ticket, { [key]: key === 'prNumber' ? 43 : 'd'.repeat(40) }), /改动清单/);
  }
});

test('R5-02 checks every prior review of the same candidate and accepts unchanged legacy history only', async () => {
  const { checkStageFiles } = await import('./manager.mjs');
  const { fingerprint } = await import('../../lib/jarvis-gateway.js');
  const pull = { repoId: 'code', prNumber: 42, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    candidateTreeSha: 'c'.repeat(40), changedFiles: 3 };
  const expanded = ['src/cart.ts', 'src/basket.ts', 'tests/cart.spec.ts', 'src/shop.css'];
  const entries = [{ oldPath: expanded[0], newPath: expanded[1] },
    ...expanded.slice(2).map(filename => ({ filename, status: 'modified' }))];
  const observation = (changedFilePaths, changes) => ({ candidates: [{ pull: { ...pull, changedFilePaths, ...changes } }] });
  const review = observation => ({ verification: { observation } });
  const truncated = observation(expanded.slice(0, 3));
  const id = JSON.stringify([pull.repoId, pull.prNumber, pull.baseSha, pull.headSha, pull.candidateTreeSha]);
  const digest = { candidateDiffs: { [id]: fingerprint(expanded.toSorted()) } };
  const retained = { assignments: [{ resultReviews: [digest] }] };
  checkStageFiles(observation(entries), true, retained);
  assert.throws(() => checkStageFiles(truncated, true, retained), /改动清单/);
  const disguised = structuredClone(truncated);
  disguised.candidates[0].target = { repoId: pull.repoId, prNumber: pull.prNumber, headSha: 'd'.repeat(40) };
  assert.throws(() => checkStageFiles(disguised, true, retained), /改动清单/);
  disguised.candidates[0].target.prNumber++;
  assert.throws(() => checkStageFiles(disguised, true, retained), /改动清单/);
  for (const saved of [observation(expanded, { renamedFiles: 0 }), observation(entries, { renamedFiles: 1 })]) {
    const ticket = { assignments: [{ resultReviews: [review(saved), review(observation(['a', 'b', 'c'], { prNumber: 99 }))] },
      { resultReviews: [review(observation(undefined))] }] };
    checkStageFiles(observation(entries.toReversed()), true, ticket);
    assert.throws(() => checkStageFiles(truncated, true, ticket), /改动清单/);
    assert.throws(() => checkStageFiles(observation([entries[0], entries[1], 'src/other.ts']), false, ticket), /改动清单/);
    assert.throws(() => checkStageFiles(observation(undefined, { changedFiles: 0 }), true, ticket), /改动清单/);
    for (const key of ['repoId', 'prNumber', 'baseSha', 'headSha', 'candidateTreeSha']) {
      const changes = { [key]: key === 'prNumber' ? 43 : 'd'.repeat(40) };
      assert.throws(() => checkStageFiles(observation(expanded.slice(0, 3), changes), true, ticket), /改动清单/);
      checkStageFiles(observation(expanded.slice(0, 3), { ...changes, renamedFiles: 0 }), true, ticket);
    }
  }
});

test('R6-02 initial strings cannot count both sides of a rename in place of a missing stylesheet', async () => {
  const { checkStageFiles } = await import('./manager.mjs');
  const { fingerprint } = await import('../../lib/jarvis-gateway.js');
  const pull = { repoId: 'code', prNumber: 42, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    candidateTreeSha: 'c'.repeat(40), changedFiles: 3 };
  const flat = ['src/cart.ts', 'src/basket.ts', 'tests/cart.spec.ts'];
  const row = (paths, changes) => ({ pull: { ...pull, changedFilePaths: paths, ...changes } });
  const ticket = (prior, candidateDiffs) => ({ assignments: [{ resultReviews: [{ candidateDiffs,
    verification: { observation: { candidates: prior ? [prior] : [] } } }] }] });
  const inspect = (candidate, owner, live = true) => checkStageFiles({ candidates: [candidate] }, live, owner);
  const initial = row(flat);
  for (const live of [true, false]) {
    assert.throws(() => inspect(initial, undefined, live), /改动清单/);
    assert.throws(() => inspect({ ...initial, changedFilePaths: flat.toReversed() }, undefined, live), /改动清单/);
    assert.throws(() => inspect(initial, ticket(initial), live), /改动清单/);
  }
  assert.throws(() => inspect(row(undefined, { changedFiles: 0 })), /改动清单/);
  assert.throws(() => inspect(row(flat, { changedFiles: 3.5 })), /改动清单/);
  const confirmed = row(flat, { renamedFiles: 0 });
  inspect(confirmed);
  inspect(row(['a'.repeat(1000), ...flat.slice(1)], { renamedFiles: 0 }));
  assert.throws(() => inspect(row(['a'.repeat(1001), ...flat.slice(1)], { renamedFiles: 0 })), /改动清单/);
  assert.throws(() => inspect(row([{ filename: flat[0] }, ...flat.slice(1)])), /改动清单/);
  inspect(row([{ filename: flat[0] }, ...flat.slice(1)], { renamedFiles: 0 }));
  inspect(initial, ticket(confirmed));
  const id = JSON.stringify([pull.repoId, pull.prNumber, pull.baseSha, pull.headSha, pull.candidateTreeSha]);
  const digest = fingerprint(flat.toSorted());
  inspect(initial, ticket(null, { [id]: { changedFiles: 3, digest, destinations: digest, renames: [] } }));
  assert.throws(() => inspect(initial, ticket(null, { [id]: digest })), /改动清单/);
  assert.throws(() => inspect(initial, ticket(row(flat, { renamedFiles: 0, headSha: 'd'.repeat(40) }))), /改动清单/);
  assert.throws(() => inspect(initial, ticket(row([flat[1], flat[2], 'src/shop.css'], { renamedFiles: 0 }))), /改动清单/);
  // The expanded set can equal the destinations when a source is itself a destination.
  const renaming = row([{ oldPath: flat[1], newPath: flat[0] }, ...flat.slice(1)], { renamedFiles: 1 });
  assert.throws(() => inspect(initial, ticket(renaming)), /改动清单/);
});

test('R6-06 destination and rename lists are interchangeable without allowing incomplete or conflicting pairs', async () => {
  const { checkStageFiles } = await import('./manager.mjs');
  const rename = { filename: 'src/basket.ts', previous_filename: 'src/cart.ts', status: 'renamed' };
  const names = [rename.filename, 'tests/cart.spec.ts', 'src/shop.css'];
  const rows = [rename, ...names.slice(1).map(filename => ({ filename, status: 'modified' }))];
  const expanded = [rename.previous_filename, ...names];
  const check = (a, b, renamedFiles) => checkStageFiles({ candidates: [{ changedFilePaths: a,
    pull: { changedFiles: 3, changedFilePaths: b, renamedFiles } }] }, true);
  for (const renamedFiles of [undefined, 1]) {
    for (const companion of [names.toReversed(), expanded.toReversed()]) {
      check(rows, companion, renamedFiles);
      check(companion, rows, renamedFiles);
    }
    for (const bad of [expanded.slice(0, 3), [names[0], names[0], names[2]],
      [{ ...rename, previous_filename: 'another' }, ...names.slice(1)],
      [{ ...rename, oldPath: 'another' }, ...names.slice(1)],
      [{ ...rename, previous_filename: undefined }, ...names.slice(1)],
      [names[0], { oldPath: rename.previous_filename, newPath: names[1] }, names[2]]]) {
      assert.throws(() => check(rows, bad, renamedFiles), /改动清单/);
      assert.throws(() => check(bad, rows, renamedFiles), /改动清单/);
    }
  }
  const css = { oldPath: 'src/cart.css', newPath: names[2] };
  const partial = [names[0], names[1], css];
  const complete = [rename, rows[1], css];
  check(complete, partial);
  check(partial, complete);
  assert.throws(() => check(rows, partial), /改动清单/);
  assert.throws(() => check(partial, rows), /改动清单/);
  check([rename, names[1], css], names, 2);
  for (const count of [1, 2]) {
    const firstOnly = [rename, names[1], names[2]];
    assert.throws(() => check(firstOnly, partial, count), /改动清单/);
    assert.throws(() => check(partial, firstOnly, count), /改动清单/);
  }
});

test('R7-02 one complete PR list must establish provenance when no rename count or prior proof exists', async () => {
  const { checkStageFiles } = await import('./manager.mjs');
  const names = ['src/cart.ts', 'src/basket.ts', 'tests/cart.spec.ts'];
  const check = (paths, sibling, renamedFiles) => checkStageFiles({ candidates: [{ changedFilePaths: paths,
    pull: { changedFiles: names.length, changedFilePaths: sibling, renamedFiles } }] }, true);
  const rows = names.map(filename => ({ filename, status: 'modified' }));
  const partial = [rows[0], ...names.slice(1)], other = [names[0], ...rows.slice(1)];
  for (const incomplete of [names, names.map(filename => ({ filename })), partial, other,
    [rows[0], rows[1], { filename: names[2], status: 'pending' }]]) {
    assert.throws(() => check(incomplete), /改动清单/);
    assert.throws(() => check(incomplete, incomplete.toReversed()), /改动清单/);
  }
  assert.throws(() => check(partial, other), /改动清单/);
  assert.throws(() => check(other, partial), /改动清单/);
  check(partial, other, 0);
  for (const status of ['added', 'modified', 'removed', 'changed', 'copied', 'unchanged']) {
    const full = [rows[0], rows[1], { filename: names[2], status }];
    check(full, names);
    check(names, full.toReversed());
  }
  const rename = { oldPath: names[0], newPath: names[1] };
  const complete = [rename, rows[2], { filename: 'src/shop.css', status: 'removed' }];
  const expanded = [...names, 'src/shop.css'];
  check(complete, expanded);
  check(expanded, complete);
  assert.throws(() => check([rename, names[2], 'src/shop.css'], expanded), /改动清单/);
  assert.throws(() => check([rename, rows[2], { filename: 'src/shop.css' }], expanded), /改动清单/);
});

test('R7-04 legacy paths constrain the current version but cannot prove a second unauthenticated list', async () => {
  const { checkStageFiles } = await import('./manager.mjs');
  const { fingerprint } = await import('../../lib/jarvis-gateway.js');
  const pull = { repoId: 'code', prNumber: 42, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    candidateTreeSha: 'c'.repeat(40), changedFiles: 2 };
  const row = (changedFilePaths, extra) => ({ pull: { ...pull, changedFilePaths, ...extra } });
  const check = (candidate, ...earlier) => checkStageFiles({ candidates: [candidate] }, true, {
    assignments: [{ resultReviews: earlier.map(item => ({ verification: { observation: { candidates: [item] } } })) }],
  });
  const names = ['src/shop.css', 'tests/cart.spec.ts'];
  const legacy = row(names), current = row(names.toReversed(), { renamedFiles: 0 });
  const full = row(names.map(filename => ({ filename, status: 'added' })));
  const id = JSON.stringify([pull.repoId, pull.prNumber, pull.baseSha, pull.headSha, pull.candidateTreeSha]);
  const archived = (candidate, saved) => checkStageFiles({ candidates: [candidate] }, true, {
    assignments: [{ resultReviews: [{ candidateDiffs: { [id]: saved } }] }],
  });
  const saved = { changedFiles: 2, legacyDigest: fingerprint(names.toSorted()) };
  for (const trusted of [current, full]) {
    archived(trusted, saved);
    assert.throws(() => archived(trusted, { ...saved, changedFiles: 3 }), /改动清单/);
    assert.throws(() => archived(trusted, { ...saved, legacyDigest: fingerprint(['other']) }), /改动清单/);
    check(trusted, legacy);
    check(legacy, trusted);
    check(trusted, legacy, structuredClone(legacy));
    assert.throws(() => check(trusted, row(['src/other.css', names[1]])), /改动清单/);
  }
  assert.throws(() => archived(legacy, saved), /改动清单/);
  assert.throws(() => check(legacy, structuredClone(legacy)), /改动清单/);
  assert.throws(() => check(legacy, row(names, { renamedFiles: 0, prNumber: 43 })), /改动清单/);
  const paths = [{ oldPath: 'old.css', newPath: names[0] }, names[1]];
  const prior = row(paths, { renamedFiles: 1 });
  check(prior, row(['old.css', ...names]));
  check(row(paths), prior);
  assert.throws(() => check(row(paths), row(paths)), /改动清单/);
  const reversed = [{ oldPath: names[0], newPath: 'old.css' }, names[1]];
  // An incomplete old list can constrain only the expanded set. Once
  // verified, the direction is fixed for both complete and partial replays.
  check(prior, row(reversed));
  assert.throws(() => check(row(reversed), prior), /改动清单/);
  const verifiedReverse = row(reversed, { renamedFiles: 1 });
  assert.throws(() => check(prior, verifiedReverse), /改动清单/);
  assert.throws(() => check(verifiedReverse, prior), /改动清单/);
});

test('R7-05 both rename formats accept an optional renamed status and reject conflicting fields', async () => {
  const { checkStageFiles, pullChangedEntries } = await import('./manager.mjs');
  const pair = { oldPath: 'a.css', newPath: 'b.css' };
  const github = { previous_filename: pair.oldPath, filename: pair.newPath };
  const check = entry => checkStageFiles({ candidates: [{ pull: { changedFiles: 1, changedFilePaths: [entry] } }] }, true);
  for (const format of [pair, github]) {
    check(format);
    check({ ...format, status: 'renamed' });
    for (const status of ['modified', 'added', 'copied', '', false, null]) {
      const contradictory = { ...format, status };
      assert.throws(() => check(contradictory), /改动清单/);
      assert.throws(() => pullChangedEntries([contradictory], 1), /改动清单/);
    }
  }
  for (const invalid of [{ ...pair, ...github }, { ...pair, filename: undefined }, { ...github, newPath: 'b.css' },
    { filename: 'b.css', status: 'renamed' }, { oldPath: 'a.css', status: 'renamed' }])
    assert.throws(() => check(invalid), /改动清单/);
});

test('R8-01 every remote PR record needs a known status before it can establish a rename count', async () => {
  const { pullChangedEntries, changedPathsForPull, checkStageFiles } = await import('./manager.mjs');
  const statuses = ['added', 'modified', 'removed', 'changed', 'copied', 'unchanged'];
  const ordinary = statuses.map((status, index) => ({ filename: 'src/file-' + index, status, additions: 2 }));
  const rename = { filename: 'src/basket.ts', previous_filename: 'src/cart.ts', status: 'renamed' };
  const files = [...ordinary, rename];
  const expected = [...ordinary.map(({ filename, status }) => ({ filename, status: status === 'changed' ? 'modified' : status })), rename];
  const changedFilePaths = pullChangedEntries(files, files.length);
  assert.deepEqual(changedFilePaths, expected);
  assert.deepEqual(changedPathsForPull(files, files.length), [...ordinary.map(file => file.filename), 'src/cart.ts', 'src/basket.ts']);
  checkStageFiles({ candidates: [{ pull: { changedFiles: files.length, changedFilePaths, renamedFiles: 1 } }] }, true);
  const filename = 'src/shop.css';
  for (const invalid of [null, [], 'src/shop.css', {}, { filename }, { ...rename, status: undefined },
    { status: 'modified' }, { filename: '../shop.css', status: 'added' },
    { filename, status: 'renamed' }, { ...rename, previous_filename: rename.filename },
    { ...rename, previous_filename: '../cart.ts' }, { oldPath: 'a', newPath: 'b', status: 'renamed' },
    ...[undefined, null, 1, '', ' ', 'unknown', 'pending', 'queued', ' modified ', 'deleted', 'DELETED', 'ReNaMeD',
      'renamed '].map(status => ({ filename, status })),
    { ...rename, status: 'ReNaMeD ' },
    ...statuses.map(status => ({ ...rename, status }))]) {
    assert.throws(() => pullChangedEntries([ordinary[0], invalid], 2),
      { message: '合并请求的改动清单不完整，请重新读取。' });
  }
  const seen = { names: new Set(), sources: new Set() };
  pullChangedEntries([rename], 1, seen);
  assert.throws(() => pullChangedEntries([{ ...rename, filename: 'different.ts' }], 1, seen), /改动清单/);
  assert.throws(() => pullChangedEntries([{ filename: rename.filename, status: 'modified' }], 1, seen), /改动清单/);
});

test('R8-04 a trusted current diff can confirm exact legacy flat paths from zero through all files renamed', async () => {
  const { checkStageFiles, pullChangedEntries, changedPathsForPull } = await import('./manager.mjs');
  const { fingerprint } = await import('../../lib/jarvis-gateway.js');
  const target = { repoId: 'code', prNumber: 42 };
  const pull = { ...target, changedFiles: 2, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), candidateTreeSha: 'c'.repeat(40) };
  const id = JSON.stringify([target.repoId, target.prNumber, pull.baseSha, pull.headSha, pull.candidateTreeSha]);
  for (const renamedFiles of [0, 1, 2]) {
    const files = ['src/basket.ts', 'src/shop.css'].map((filename, index) => index < renamedFiles
      ? { filename, previous_filename: 'previous/' + filename, status: 'renamed' } : { filename, status: 'modified' });
    const paths = changedPathsForPull(files, 2).reverse();
    assert.equal(paths.length, pull.changedFiles + renamedFiles);
    const entries = pullChangedEntries(files, 2);
    const check = (historyPaths, current, extra = {}, history = {}, candidateDiffs) => {
      const earlier = { target, pull: { ...pull, changedFilePaths: historyPaths, ...history } };
      const ticket = { assignments: [{ resultReviews: [{ candidateDiffs, verification: { observation: { candidates: [earlier] } } }] }] };
      checkStageFiles({ candidates: [{ target, pull: { ...pull, changedFilePaths: current, ...extra } }] }, true, ticket);
    };
    check(paths, entries);
    check(paths, entries, { renamedFiles });
    check(paths, entries, {}, { renamedFiles });
    const digest = fingerprint(paths.toSorted());
    check(paths, entries, {}, {}, { [id]: digest });
    check(paths, entries, {}, {}, { [id]: { changedFiles: 2, legacyDigest: digest } });
    if (renamedFiles) {
      // A legacy expanded review constrains the path set, even when the old
      // reader used zero for unknown. It cannot justify a new flat list.
      check(paths, entries, {}, { renamedFiles: 0 }, { [id]: digest });
      assert.throws(() => check(paths, paths, { renamedFiles }, { renamedFiles: 0 }, { [id]: digest }), /改动清单/);
      assert.throws(() => check(paths, entries, { renamedFiles: 0 }), /改动清单/);
    }
    assert.throws(() => check(paths, [...paths]), /改动清单/);
    assert.throws(() => check(['missing.css', ...paths.slice(1)], entries), /改动清单/);
    assert.throws(() => check([...paths, paths[0]], entries), /改动清单/);
    assert.throws(() => check(paths.slice(1), entries), /改动清单/);
    assert.throws(() => check([...paths, 'extra.a', 'extra.b', 'extra.c'], entries), /改动清单/);
  }
});

test('R8-05 both readers must agree on explicit statuses while a destination alone makes no status claim', async () => {
  const { checkStageFiles } = await import('./manager.mjs');
  const filename = 'src/basket.ts', previous_filename = 'src/cart.ts';
  const row = status => ({ filename, status });
  const testFile = { filename: 'tests/cart.spec.ts', status: 'changed' };
  const bothOrders = (left, right, renamedFiles, valid) => {
    for (const [a, b] of [[left, right], [right, left]]) {
      for (const count of [renamedFiles, undefined]) {
        const check = () => checkStageFiles({ candidates: [{ changedFilePaths: [a, testFile],
          pull: { changedFiles: 2, renamedFiles: count, changedFilePaths: [{ ...testFile, status: 'modified' }, b] } }] }, true);
        if (valid) check();
        else assert.throws(check, /改动清单/);
      }
    }
  };
  for (const rename of [{ filename, previous_filename }, { ...row('renamed'), previous_filename },
    { oldPath: previous_filename, newPath: filename }]) {
    for (const status of ['modified', 'changed', 'added', 'removed', 'deleted', 'copied', 'unchanged'])
      bothOrders(rename, row(status), 1, false);
    bothOrders(rename, filename, 1, true);
    bothOrders(rename, { filename }, 1, true);
  }
  bothOrders(row('changed'), row('modified'), 0, true);
  bothOrders(row('removed'), row('removed'), 0, true);
  bothOrders(row('changed'), row('MODIFIED'), 0, true);
  bothOrders(row('CHANGED'), row('modified'), 0, true);
  bothOrders(row('DELETED'), row('removed'), 0, false);
  bothOrders(row('modified'), row('added'), 0, false);
  bothOrders(row('removed'), row('added'), 0, false);
  bothOrders(row('changed'), row('deleted'), 0, false);
  bothOrders(row('RENAMED'), filename, 0, false);
  bothOrders(row('ReNaMeD'), { filename, previous_filename }, 1, false);
});

const invalidFileStatuses = ['pending', 'unknown', '', ' ', 'queued', 'renamed ', 'deleted', 'DELETED', ' modified ',
  'ReNaMeD ', ' changed', 'modified\n', 'removed ', undefined, null, false, 1, ['modified']];

test('R9-01 a count, companion or prior review cannot vouch for an invalid file status', async () => {
  const { checkStageFiles } = await import('./manager.mjs');
  const target = { repoId: 'code', prNumber: 42 };
  const pull = { ...target, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), candidateTreeSha: 'c'.repeat(40) };
  const filename = 'src/shop.css';
  const rename = { filename: 'src/cart.ts', previous_filename: 'src/basket.ts', status: 'renamed' };
  const check = (paths, sibling, renamedFiles, ticket) => checkStageFiles({ candidates: [
    { target, changedFilePaths: paths, pull: { ...pull, changedFiles: paths.length, changedFilePaths: sibling, renamedFiles } },
  ] }, true, ticket);
  const earlier = { target, pull: { ...pull, changedFiles: 1, renamedFiles: 0, changedFilePaths: [filename] } };
  const ticket = { assignments: [{ resultReviews: [{ verification: { observation: { candidates: [earlier] } } }] }] };
  check([{ filename }], undefined, undefined, ticket);
  check([{ filename, status: 'removed' }], [filename], 0);
  check([rename, { filename, status: 'changed' }], [rename.filename, filename], 1);
  const full = [{ ...rename, status: 'ReNaMeD' }, { filename, status: 'MODIFIED' },
    { filename: 'tests/cart.spec.ts', status: 'ADDED' }];
  const names = full.map(file => file.filename).reverse();
  check(full, names);
  check(names, full);
  check([{ oldPath: 'old.css', newPath: filename, status: 'ReNaMeD' }], [filename], 1);
  for (const status of invalidFileStatuses) {
    const row = { filename, status };
    for (const count of [0, undefined, null, 1]) {
      const prefix = count === 1 ? [rename] : [];
      const paths = [...prefix, row], sibling = [...prefix, filename];
      assert.throws(() => check(paths, undefined, count), /改动清单/);
      assert.throws(() => check(paths, sibling, count), /改动清单/);
      assert.throws(() => check(sibling, paths, count), /改动清单/);
    }
    assert.throws(() => check([row], undefined, undefined, ticket), /改动清单/);
    assert.throws(() => check([{ ...rename, status }], undefined, 1), /改动清单/);
    assert.throws(() => check([{ oldPath: 'old.css', newPath: filename, status }], undefined, 1), /改动清单/);
  }
  for (const row of [{ filename }, { filename, previous_filename: filename }, { newPath: filename },
    { oldPath: filename, newPath: filename }])
    assert.throws(() => check([{ ...row, status: 'renamed' }], undefined, 1), /改动清单/);
});

test('R9-02 GitHub file statuses allow case variants of exactly seven names without surrounding whitespace', async () => {
  const { changedPathsForPull, pullChangedEntries } = await import('./manager.mjs');
  const filename = 'src/cart.ts', previous_filename = 'src/basket.ts';
  for (const status of ['added', 'modified', 'removed', 'renamed', 'copied', 'changed', 'unchanged']) {
    const file = status === 'renamed' ? { filename, previous_filename, status } : { filename, status };
    const mixed = status === 'renamed' ? 'ReNaMeD' : status[0].toUpperCase() + status.slice(1);
    const expected = { ...file, status: status === 'changed' ? 'modified' : status };
    for (const raw of [status, status.toUpperCase(), mixed])
      assert.deepEqual(pullChangedEntries([{ ...file, status: raw }], 1), [expected]);
    for (const invalid of [' ' + status, status + ' '])
      assert.throws(() => pullChangedEntries([{ ...file, status: invalid }], 1), /改动清单/);
  }
  assert.throws(() => pullChangedEntries([{ filename, previous_filename: filename, status: 'ReNaMeD' }], 1), /改动清单/);
  for (const status of invalidFileStatuses) {
    assert.throws(() => pullChangedEntries([{ filename, status }], 1), /改动清单/);
    assert.throws(() => changedPathsForPull([{ filename, status }], 1), /改动清单/);
  }
});

test('R6-04 the runtime verifies both layers before projecting a deployment snapshot for recovery', async () => {
  const target = { repoId: primary.repoId, slug: primary.slug, environment: 'production' };
  const expectedBefore = { ...target, revision: 'a'.repeat(40) };
  const expectedAfter = { ...target, revision: 'b'.repeat(40) };
  const op = { ...binding, ...target, operationId: 'deploy-1', kind: 'prod_deploy', expectedBefore, expectedAfter };
  const inspect = live => productionDeploymentObserver(() => ({ operationId: op.operationId, ...live }))(op, {});
  assert.equal(await inspect({ snapshot: expectedBefore }), undefined);
  for (const [snapshot, status, state] of [[expectedBefore, 'not_applied', 'not_deployed'],
    [expectedAfter, 'observed', 'success']]) {
    const live = { status, snapshot: { ...snapshot, deploymentId: 17, state } };
    assert.equal(await inspect({ ...live, deploymentId: 18 }), undefined);
    assert.equal(await inspect({ ...live, state: 'failed' }), undefined);
    assert.deepEqual(await inspect(live), { operationId: op.operationId, deploymentId: 17, status, state, snapshot });
  }
});

test('R6-05 production asset checks bind to the recovered ID in both current and historical operation results', async () => {
  const { deploymentIdForReview, candidateAssets } = await import('./manager.mjs');
  const expected = { operationId: 'interrupted', repoId: 'code', repository: 'example/code',
    revision: 'b'.repeat(40), headSha: 'c'.repeat(40), baseSha: 'a'.repeat(40) };
  const build = { projectId: 'p', repoId: 'code', headSha: expected.headSha, baseSha: expected.baseSha,
    environment: 'production', files: [] };
  const live = { ...expected, environment: 'production', deploymentId: 17, assetManifest: { deployed: build } };
  for (const result of [{ deploymentId: 17 }, { observedDeploymentId: 17 },
    { snapshot: { deploymentId: 17 } }, { evidence: { deploymentId: 17 } }]) {
    const deploymentId = deploymentIdForReview(expected, result);
    assert.equal(deploymentId, 17);
    const verify = observed => candidateAssets({ build }, undefined, observed, { ...expected, deploymentId });
    assert.deepEqual(verify(live), { build, deployed: build });
    for (const other of [undefined, 18, '17']) assert.throws(() => verify({ ...live, deploymentId: other }));
    assert.throws(() => deploymentIdForReview({ deploymentId: 18 }, result));
  }
  assert.equal(deploymentIdForReview({ deploymentId: 'release-1' }, null), 'release-1');
  assert.throws(() => deploymentIdForReview({}, { deploymentId: 17, snapshot: { deploymentId: 18 } }));
  assert.throws(() => deploymentIdForReview({}, { observedDeploymentId: 0 }));
});

test('R5-05 and R5-06 production asset evidence accepts SHA or version and rejects stale or contradictory snapshots', async () => {
  const { candidateAssets } = await import('./manager.mjs');
  const submittedAt = Date.parse('2026-12-29T12:00:00.300Z');
  const identity = { repoId: 'code', repository: 'example/code', deploymentId: 17, credentialId: 'release',
    accountId: 2, repositoryId: 3, operationId: 'op-production', headSha: 'a'.repeat(40) };
  const revision = 'b'.repeat(40), baseSha = 'd'.repeat(40);
  const expected = { ...identity, revision, baseSha, submittedAt };
  const build = { projectId: 'project', environment: 'production', repoId: identity.repoId, baseSha,
    headSha: identity.headSha, files: [{ path: 'app.css', sha256: 'a'.repeat(64) }] };
  const deployed = { ...build, commitSha: revision, operationId: identity.operationId };
  const snapshot = { ...identity, environment: 'production', state: 'success', created_at: '2026-12-29T12:00:00Z',
    assetManifest: { deployed } };
  const verify = live => candidateAssets({ build }, undefined, live, expected);
  for (const key of ['sha', 'version', 'observedRevision', 'revision']) {
    const live = { ...snapshot, [key]: revision };
    assert.deepEqual(verify(live), { build, deployed });
    assert.deepEqual(verify({ snapshot: live, status: 'observed' }), { build, deployed });
  }
  const good = { ...snapshot, revision };
  for (const change of [{ stable: false }, { unavailable: true }, { inFlight: true }, { status: 'not_deployed' },
    { state: 'failed' }, { sha: 'c'.repeat(40) }, { commitSha: 'c'.repeat(40) }, { version: 'v0' },
    { environment: 'preview' }, { deploymentId: 18 }, { operationId: 'another' }, { slug: 'other/code' },
    { created_at: new Date(submittedAt - 1).toISOString() }, { createdAt: 'invalid' }]) {
    assert.throws(() => verify({ ...good, ...change }));
    assert.throws(() => verify({ ...change, snapshot: good }));
    assert.throws(() => verify({ ...good, snapshot: { ...good, ...change } }));
  }
  assert.throws(() => verify({ snapshot: good, assetManifest: { deployed: { ...deployed, files: [] } } }));
  for (const key of Object.keys(identity).filter(key => key !== 'headSha'))
    assert.throws(() => verify({ ...good, [key]: undefined }));
});

// Inspect Node's actual spawn arguments without replacing the child process.
// A leaked value must fail the test without copying it into the test report.
function watchChildCredentials(t, secret) {
  const envKeys = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
    'GH_CUSTOM_TOKEN_FILE', 'GITHUB_TEST_TOKEN_VALUE'];
  const previous = new Map(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) process.env[key] = sentinel;
  const values = [sentinel, secret, Buffer.from('x-access-token:' + secret).toString('base64')];
  const channel = tracingChannel('child_process.spawn').start, children = [];
  const record = ({ options: { args, envPairs } }) => {
    const carriesToken = envPairs.some(pair => /^(?:GH|GITHUB)_[^=]*TOKEN[^=]*=/i.test(pair));
    const carriesValue = [...args, ...envPairs].some(item => values.some(value => item.includes(value)));
    children.push({ carriesToken, carriesValue, git: /(?:^|[\\/])git(?:\.exe)?$/i.test(args[0]) });
  };
  channel.subscribe(record);
  t.after(() => {
    channel.unsubscribe(record);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.ok(children.length > 0);
    assert.ok(children.every(child => !child.carriesToken && !child.carriesValue), 'credential in subprocess env or argv');
  });
  return children;
}

// No user git configuration, actual credentials, proxy settings or live account.
function isolatedEnv(root) {
  const env = { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, GIT_CONFIG_GLOBAL: nullDevice,
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  for (const key of ['PATH', 'WINDIR', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

// Async subprocesses leave the event loop free to service the real HTTP requests.
function run(file, args, cwd, env, input) {
  return new Promise((accept, reject) => {
    const child = execFile(file, args, { cwd, env, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else accept(stdout.trim());
      });
    child.stdin.on('error', () => {}); // execFile reports the exit code.
    child.stdin.end(input);
  });
}

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'repo broker-'));
  const dbPath = join(root, 'hub.sqlite'), db = new DatabaseSync(dbPath), env = isolatedEnv(root);
  const registry = new RepoRegistry({ store: { db } }), ledger = new ExternalOperationLedger(db);
  const bare = join(root, 'upstream.git'), seed = join(root, 'seed'), clone = join(root, 'worker');
  const calls = [], delivered = new Set();
  // GitHub is the offline boundary. The actual CLI shim, auth, broker, policy,
  // ledger and independent post-send observation all run in the test.
  const broker = new HostRepoBroker({ registry, ledger, orgTreeNodes: tree, localUpstream: bare,
    ghExecutor: async ({ args, kind, repo, operation }) => {
      calls.push({ args, kind, repoId: repo.repoId, operation });
      if (operation) {
        assert.equal(ledger.getOperation(operation.operationId).state, 'submitted');
        delivered.add(operation.operationId);
      }
      return { code: 0, stdout: args[0] + ' ' + args[1], number: kind === 'gh_pr_create' ? 17 : undefined };
    },
    observeGh: (op, response) => delivered.has(op.operationId)
      ? { snapshot: op.expectedAfter, evidence: { number: response.number ?? null } } : undefined,
    ...options });
  t.after(async () => {
    try { await broker.close(); }
    finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  });
  registry.upsertCredentialProfile({ id: 'acct', kind: 'gh-cli', accountLogin: 'bot', label: 'Account',
    verifiedPull: true, verifiedPush: true, verifiedAdmin: false, checkedAt: Date.now() });
  registry.upsertProjectRepository(primary);
  registry.setOrgRepoPolicy(policy);
  const git = (cwd, ...args) => run('git', args, cwd, env);
  const ref = name => git(bare, 'rev-parse', '--verify', name);
  const refs = () => git(bare, 'for-each-ref', '--format=%(refname) %(objectname)');
  const rows = () => db.prepare('SELECT * FROM external_operations ORDER BY rowid').all();
  const issue = (role, changes) => broker.issueLease({ ...binding, ...revisions, taskBranch,
    userOriginGrant: role, birthRepoGrant: role, allowedRepoIds: ['code'],
    expiresAt: Date.now() + 180_000, checkPermit: () => ({ ...revisions, notPausedOrStopped: true }), ...changes });
  let serial = 0;
  function worker(token, url = broker.url) {
    const shims = createWorkerRepoShims(join(root, 'worker tools ' + ++serial), url, token);
    const child = { ...env, GH_TOKEN: sentinel, GITHUB_TOKEN: sentinel, GH_ENTERPRISE_TOKEN: sentinel,
      GITHUB_ENTERPRISE_TOKEN: sentinel, GIT_CONFIG_PARAMETERS: sentinel, ...shims.env };
    const command = (cwd, ...args) => run('git', args, cwd, child);
    const gh = (...args) => process.platform === 'win32'
      ? run(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'gh.cmd', ...args], root, child)
      : run('gh', args, root, child);
    return { env: child, shims, gh, git: (...args) => command(clone, ...args),
      clone: () => command(root, 'clone', broker.gitUrl('code'), clone),
      fill: location => run('git', ['credential', 'fill'], root, child, 'url=' + location + '\n\n') };
  }
  return { root, env, dbPath, db, registry, ledger, broker, issue, worker, calls, git, ref, refs, rows, bare, seed, clone };
}

async function seedRepo(f) {
  await f.git(f.root, 'init', '--bare', '--initial-branch=main', f.bare);
  await f.git(f.root, 'init', '--initial-branch=main', f.seed);
  writeFileSync(join(f.seed, 'sample.txt'), 'original\n');
  await f.git(f.seed, 'add', 'sample.txt');
  await f.git(f.seed, 'commit', '-m', 'initial');
  await f.git(f.seed, 'push', f.bare, 'HEAD:main');
  return f.ref('refs/heads/main');
}

async function start(f) {
  const url = await f.broker.start();
  assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  return url;
}

test('real Git credential helper provides only a scoped loopback lease, with no host secrets in child env or scripts', async t => {
  const f = fixture(t);
  watchChildCredentials(t, sentinel);
  const token = f.issue('read-verify'), url = 'http://127.0.0.1:43210';
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.notEqual(token, f.issue('read-verify'));
  const w = f.worker(token, url);
  const overlay = { GH_CUSTOM_TOKEN_FILE: sentinel, GITHUB_TEST_TOKEN_VALUE: sentinel, ...w.env };
  const childEnv = JSON.parse(await run(process.execPath, ['-e', 'console.log(JSON.stringify(process.env))'], f.root, overlay));
  assert.ok(!Object.keys(childEnv).some(key => /^(?:GH|GITHUB)_.*TOKEN/i.test(key)));
  assert.equal(JSON.stringify(childEnv).includes(sentinel), false);
  for (const file of ['gh', 'gh.cmd', 'repo-client.cjs']) {
    const script = readFileSync(join(w.shims.dir, file), 'utf8');
    assert.equal(script.includes(sentinel) || script.includes(token), false);
  }
  const filled = await w.fill(url + '/git/code.git');
  assert.ok(filled.split(/\r?\n/).includes('password=' + token));
  assert.equal(filled.includes(sentinel), false);
  const postBuffer = origin => run('git', ['-c', 'http.postBuffer=65536', 'config', '--get-urlmatch',
    'http.postBuffer', origin + '/git/code.git'], f.root, w.env);
  assert.equal(await postBuffer('http://127.0.0.1:43211'), '65536');
  const gitVersion = await f.git(f.root, '--version');
  if (process.platform === 'darwin' && /Apple Git-/.test(gitVersion) && Number(gitVersion.split('.')[1]) < 45 &&
      /libcurl\/8\.7\.[01]\b/.test(await run('/usr/bin/curl', ['-q', '--version'], f.root, f.env))) {
    assert.ok(Number(await postBuffer(url)) >= 512 * 1024 * 1024 + 65520);
  } else assert.equal(await postBuffer(url), '65536');
  for (const wrong of ['https://github.com/example/code.git', 'http://127.0.0.1:43211/git/code.git', url + '/other']) {
    await assert.rejects(w.fill(wrong), error => {
      assert.match(error.stderr, /could not read|terminal prompts disabled/i);
      assert.equal((error.stdout + error.stderr).includes(token), false);
      assert.equal((error.stdout + error.stderr).includes(sentinel), false);
      return true;
    });
  }
});

test('registry preserves metadata, one default, inherited constraints and the original ticket grant', t => {
  const { registry, db } = fixture(t);
  assert.equal(ensureRepoRegistrySchema(db), db);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.throws(() => registry.upsertCredentialProfile({ ...registry.getCredentialProfile('acct'), token: sentinel }),
    { code: 'PRIVATE_DATA' });
  assert.throws(() => registry.upsertProjectRepository({ ...primary, remoteUrl: 'https://' + sentinel + '@github.com/example/code.git' }));
  assert.equal(registry.getCredentialProfile('acct').verifiedAdmin, false);
  assert.throws(() => registry.upsertProjectRepository({ ...primary, repoId: 'other' }), { code: 'ALIAS_IN_USE' });
  registry.upsertProjectRepository({ ...primary, repoId: 'skills', slug: 'example/skills', alias: 'skills', isDefault: true });
  const effective = () => registry.resolveEffectiveOrgRepos('dev', tree);
  assert.deepEqual(effective().map(r => [r.repoId, r.isDefault]), [['skills', true], ['code', false]]);
  registry.setOrgRepoPolicy({ ...policy, boundRepoIds: ['code'], repoAccessRole: 'read-verify' });
  registry.setOrgRepoPolicy({ orgId: 'dev', projectId: 'media', repoAccessRole: 'release-merge', boundRepoIds: ['skills', 'code'] });
  assert.deepEqual(effective().map(r => [r.repoId, r.repoAccessRole]), [['code', 'read-verify']]);
  const [repo] = effective();
  const request = { ...binding, repoId: repo.repoId, projectId: repo.projectId, userOriginGrant: 'release-merge',
    workBirthGrant: 'branch-write', parentChainGrant: repo.parentChainGrant, orgRepoPolicy: repo,
    current: revisions, activeOperationPermit: { ...revisions, notPausedOrStopped: true }, kind: 'git_fetch' };
  assert.equal(evaluateRepoPermission(request).allowed, true);
  assert.deepEqual(evaluateRepoPermission({ ...request, workBirthGrant: undefined }),
    { allowed: true, effectiveRole: 'read-verify' });
  for (const limit of [{ workBirthGrant: 'none' }, { birthRepoGrant: 'none' },
    { userOriginGrant: 'none' }, { parentChainGrant: ['branch-write', 'none'] },
    { kind: 'git_push', targetRef: 'refs/heads/feat/work' }, { activeOperationPermit: null }])
    assert.equal(evaluateRepoPermission({ ...request, ...limit }).allowed, false);
  registry.setOrgRepoPolicy({ ...policy, repoAccessRole: 'branch-write' });
  assert.deepEqual(effective().map(r => r.repoId), ['code']);
  assert.equal(evaluateRepoPermission({ ...request, orgRepoPolicy: effective()[0], parentChainGrant: 'branch-write',
    kind: 'git_push', targetRef: 'refs/heads/stable/v1' }).code, 'PROTECTED_BRANCH');
  registry.setOrgRepoPolicy({ ...policy, repoAccessRole: 'none' });
  assert.deepEqual(effective(), []);
  assert.throws(() => registry.resolveEffectiveOrgRepos('dev', [{ id: 'dev', parent: 'dev' }]), { code: 'INVALID_TREE' });
});

function pushIntent(name, before, after) {
  return { ...binding, kind: 'git_push', repoId: 'code', targetRef: 'refs/heads/' + name,
    idempotencyKey: 'push-' + name, authorityRevision: 12, executionEpoch: 8,
    expectedBefore: { headSha: before, baseSha: before }, expectedAfter: { headSha: after, baseSha: before } };
}

test('SQLite WAL survives an interrupted sender and reconciles against real bare Git refs before any retry', async t => {
  const f = fixture(t), original = await seedRepo(f);
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'candidate');
  const candidate = await f.git(f.seed, 'rev-parse', 'HEAD');
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'another update');
  const diverged = await f.git(f.seed, 'rev-parse', 'HEAD');
  const attempts = ['advanced', 'unchanged', 'diverged'].map(name => pushIntent(name, original, candidate));
  for (const op of attempts) await f.git(f.seed, 'push', f.bare, original + ':' + op.targetRef);
  // The sender terminates without closing its SQLite connection or recording
  // an acknowledgement. One push reached the server and two did not.
  const sender = `
    import { DatabaseSync } from 'node:sqlite';
    import { execFileSync } from 'node:child_process';
    const { ExternalOperationLedger } = await import(process.argv[1]);
    const ledger = new ExternalOperationLedger(new DatabaseSync(process.argv[2]));
    const attempts = JSON.parse(process.argv[3]);
    for (const op of attempts) ledger.markSubmitted(ledger.prepareOperation(op).operationId);
    const [first] = attempts;
    execFileSync('git', ['push', process.argv[4], first.expectedAfter.headSha + ':' + first.targetRef]);
    process.exit(73);
  `;
  const module = new URL('../workspace-hub/repo-registry.mjs', import.meta.url).href;
  await assert.rejects(run(process.execPath, ['--input-type=module', '-e', sender, module, f.dbPath, JSON.stringify(attempts), f.bare],
    f.seed, f.env), { code: 73 });
  await f.git(f.seed, 'push', f.bare, diverged + ':' + attempts[2].targetRef);
  const db = new DatabaseSync(f.dbPath);
  try {
    const recovery = new ExternalOperationLedger({ db });
    const active = recovery.getActiveSubmittedOperations({ orgId: 'dev', workRef: 'work-1' });
    assert.equal(active.length, 3);
    assert.equal(recovery.getActiveSubmittedOperations({ orgId: 'other' }).length, 0);
    assert.equal(recovery.getActiveSubmittedOperations({ workRef: 'other' }).length, 0);
    for (const op of attempts) {
      assert.throws(() => recovery.prepareOperation({ ...op, targetRef: 'another' }), { code: 'RECONCILE_REQUIRED' });
      assert.throws(() => recovery.prepareOperation({ ...op, idempotencyKey: 'new-key' }), { code: 'RECONCILE_REQUIRED' });
      assert.throws(() => f.ledger.prepareOperation({ ...op, kind: 'gh_pr_create', workRef: 'another',
        idempotencyKey: 'new-key' }), { code: 'RECONCILE_REQUIRED' });
    }
    const [advanced, unchanged, different] = attempts.map(op => active.find(row => row.targetRef === op.targetRef).operationId);
    const remote = async op => ({ headSha: await f.ref(op.targetRef), baseSha: await f.ref('refs/heads/main') });
    const unknown = await recovery.reconcileOperation(advanced, () => { throw Error(sentinel); });
    assert.equal(unknown.state, 'unknown');
    assert.equal(JSON.stringify(unknown).includes(sentinel), false);
    assert.throws(() => recovery.prepareOperation(attempts[0]), { code: 'RECONCILE_REQUIRED' });
    assert.equal((await recovery.reconcileOperation(advanced, remote)).state, 'observed');
    assert.throws(() => recovery.markSubmitted(advanced), { code: 'ALREADY_SETTLED' });
    assert.equal((await recovery.reconcileOperation(unchanged, remote)).state, 'not_applied');
    const retry = recovery.prepareOperation(attempts[1]);
    assert.notEqual(retry.operationId, unchanged);
    recovery.markSubmitted(retry.operationId);
    await f.git(f.seed, 'push', f.bare, candidate + ':' + retry.targetRef);
    recovery.clearSending(retry.operationId);
    assert.equal((await recovery.reconcileOperation(retry.operationId, remote)).state, 'observed');
    assert.equal((await recovery.reconcileOperation(different, remote)).state, 'conflict');
    assert.throws(() => recovery.prepareOperation(attempts[2]), { code: 'CONFLICT' });
    assert.deepEqual(f.ledger.getActiveSubmittedOperations(), []);
    assert.equal(f.ledger.getUnresolvedOperations().length, 1);
    assert.equal(await f.ref(attempts[2].targetRef), diverged);
  } finally { db.close(); }
});

test('a late observation cannot clear a reported PR or a concurrently paused operation', async t => {
  const { ledger } = fixture(t);
  const input = { ...pushIntent(taskBranch, 'old', 'candidate'), kind: 'gh_pr_create',
    expectedBefore: { pr: null }, expectedAfter: { headSha: 'candidate', baseSha: 'old', author: 42, marker: 'unique' } };
  const { operationId } = ledger.prepareOperation(input);
  ledger.markSubmitted(operationId);
  ledger.clearSending(operationId);
  const delayed = Promise.withResolvers();
  const pending = ledger.reconcileOperation(operationId, () => delayed.promise);
  ledger.recordReportedPull(operationId, 17);
  delayed.resolve(input.expectedBefore);
  assert.equal((await pending).state, 'submitted');
  const attempt = await ledger.reconcileOperation(operationId, () => ({ snapshot: input.expectedBefore, evidence: { number: 17 } }));
  assert.equal(attempt.state, 'unknown');
  assert.throws(() => ledger.prepareOperation(input), { code: 'RECONCILE_REQUIRED' });
  const done = await ledger.reconcileOperation(operationId, () => ({ snapshot: input.expectedAfter, evidence: { number: 17 } }));
  assert.equal(done.state, 'observed');
  const op = ledger.prepareOperation(pushIntent('feat/another', 'old', 'next'));
  ledger.markSubmitted(op.operationId);
  ledger.clearSending(op.operationId);
  const observing = ledger.reconcileOperation(op.operationId, async () => op.expectedBefore);
  ledger.markUnknown(op.operationId);
  assert.equal((await observing).state, 'unknown');
});

test('multiple ref submissions commit together and recheck the live permit inside the write transaction', t => {
  const { db, ledger } = fixture(t);
  const ids = ['one', 'two'].map(name => ledger.prepareOperation(pushIntent(name, 'old', 'after')).operationId);
  assert.throws(() => ledger.markSubmittedBatch(ids, op => db.isTransaction && op.operationId === ids[0]), { code: 'PERMIT_INVALID' });
  assert.deepEqual(ids.map(id => ledger.getOperation(id).state), ['prepared', 'prepared']);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => ledger.markSubmitted(ids[0]), { code: 'COMMIT_REQUIRED' });
  db.exec('ROLLBACK');
  ledger.markSubmittedBatch(ids, () => db.isTransaction);
  assert.equal(ledger.getActiveSubmittedOperations().length, 2);
});

test('an authorized task may return to an earlier commit only from a distinct tip, without transferring ownership', async t => {
  const { ledger } = fixture(t);
  const input = pushIntent(taskBranch, null, 'first');
  const send = async intent => {
    const { operationId } = ledger.prepareOperation(intent);
    ledger.markSubmitted(operationId);
    ledger.clearSending(operationId);
    return ledger.reconcileOperation(operationId, () => intent.expectedAfter);
  };
  await send(input);
  assert.throws(() => ledger.prepareOperation({ ...input, idempotencyKey: 'duplicate' }), { code: 'ALREADY_SETTLED' });
  const next = { ...input, idempotencyKey: 'advance', expectedBefore: input.expectedAfter,
    expectedAfter: { headSha: 'second', baseSha: null } };
  await send(next);
  const back = { ...input, idempotencyKey: 'restore', expectedBefore: next.expectedAfter };
  assert.throws(() => ledger.prepareOperation({ ...back, workRef: 'other' }), { code: 'CANDIDATE_CLAIMED' });
  assert.equal((await send(back)).state, 'observed');
  assert.throws(() => ledger.prepareOperation({ ...back, idempotencyKey: 'retry' }), { code: 'ALREADY_SETTLED' });
});

test('collector account/repo leases fence late owners and independent subscriber cursors reject stale acknowledgements', t => {
  const { db } = fixture(t);
  let now = 10;
  const store = new GithubCollectorStore({ db, now: () => now });
  const key = { accountLogin: 'Alice', repoSlug: 'Example/Code', ownerId: 'first', leaseMs: 10 };
  const one = store.acquireLease(key);
  assert.equal(store.acquireLease({ ...key, accountLogin: 'alice', repoSlug: 'example/code', ownerId: 'late' }), null);
  const two = store.acquireLease({ ...key, accountLogin: 'Bob' });
  const three = store.acquireLease({ ...key, repoSlug: 'example/other' });
  const subscriber = { subscriberOrgId: 'dev', streamKind: 'issues' };
  const streams = [{ ...one, ...subscriber }, { ...one, ...subscriber, subscriberOrgId: 'qa' },
    { ...one, ...subscriber, streamKind: 'pulls' }, { ...two, ...subscriber }, { ...three, ...subscriber }];
  streams.forEach((stream, index) => store.saveCursor({ ...stream, cursor: 'page-' + index }));
  now = 15;
  store.renewLease(two, 100);
  now = 21;
  const next = store.acquireLease({ ...key, ownerId: 'second' });
  assert.ok(next.fence > one.fence);
  assert.throws(() => store.releaseLease(one), { code: 'STALE_LEASE' });
  assert.throws(() => store.renewLease(one), { code: 'STALE_LEASE' });
  assert.throws(() => store.saveCursor({ ...streams[0], cursor: 'late', expectedRevision: 1 }), { code: 'STALE_LEASE' });
  store.saveCursor({ ...next, ...subscriber, cursor: 'new', expectedRevision: 1 });
  assert.throws(() => store.saveCursor({ ...next, ...subscriber, cursor: 'older', expectedRevision: 1 }), { code: 'CURSOR_CHANGED' });
  store.saveCursor({ ...two, ...subscriber, cursor: 'bob', expectedRevision: 1 });
  assert.deepEqual(streams.map(stream => store.getCursor(stream).cursor), ['new', 'page-1', 'page-2', 'bob', 'page-4']);
  assert.equal(store.listCursors(next).length, 3);
  store.releaseLease(next);
  assert.ok(store.acquireLease(key).fence > next.fence);
});

test('GitHub connection and deployment require write by default and verified pull in explicit internal read-only mode', async t => {
  const f = fixture(t);
  // Import the current TS sources, never a stale lib build. The GitHub API
  // boundary supplies identity and scope responses without a live account.
  const script = `
    import assert from 'node:assert/strict';
    import { GithubConnection } from './src/app/github-connection.ts';
    import { resolveDeployment } from './src/deployment.ts';
    const stateDir = process.argv[1], user = { login: 'bot', id: 42 };
    let revision = 0, value = { enabled: false, config: {} }, permissions = { pull: true, push: false };
    const settings = {
      block: () => ({ revision, value }),
      save: async (_, next, expected) => {
        assert.equal(expected, revision++);
        value = next;
        return { restarting: false };
      },
    };
    const runner = async (_, [, path]) => {
      if (path === 'user') return JSON.stringify(user);
      if (path === 'notifications?per_page=1') return '[]';
      assert.equal(path, 'repos/example/code');
      return JSON.stringify({ full_name: 'example/code', permissions });
    };
    const service = new GithubConnection({ stateDir, settings, lifetime: new AbortController().signal, runner,
      discover: async () => process.execPath });
    const connect = async accessMode => {
      await service.start({ revision, repository: 'example/code', method: 'existing', accessMode });
      await service.drain();
      return (await service.read()).job;
    };
    const probe = async argv => JSON.stringify(argv[2] === 'user' ? user : { name: 'example/code', ...permissions });
    assert.equal((await connect()).errorCode, 'push-required');
    assert.equal((await connect('write')).errorCode, 'push-required');
    assert.equal(revision, 0);
    assert.equal((await connect('read-only')).status, 'connected');
    assert.equal(value.config.accessMode, 'read-only');
    const deploy = local => resolveDeployment({ stateDir }, value.config, probe, '', local);
    assert.equal((await deploy(true)).github.login, 'bot');
    await assert.rejects(deploy(false), { code: 'repositoryReadOnly' });
    const config = { ...value.config };
    delete config.accessMode;
    await assert.rejects(resolveDeployment({ stateDir }, config, probe), { code: 'repositoryReadOnly' });
    await resolveDeployment({ stateDir }, config, probe, '', false, 'read-only');
    permissions = { pull: false, push: true };
    assert.equal((await connect('read-only')).errorCode, 'repository');
    await assert.rejects(deploy(true), { code: 'repositoryUnreadable' });
    assert.equal((await connect()).status, 'connected');
    assert.equal('accessMode' in value.config, false);
    await deploy(false);
  `;
  await run(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, f.root], projectRoot, f.env);
});

// Send a real JSON RPC over an HTTP/1.1 connection without opening a TCP port.
async function brokerRpc(f, token, path, body) {
  const [client, socket] = duplexPair();
  const port = 43211;
  Object.assign(socket, { localAddress: '127.0.0.1', localPort: port });
  f.broker.createHttpServer().emit('connection', socket);
  try {
    const req = request({ hostname: '127.0.0.1', port, path, method: 'POST',
      createConnection: () => client, headers: { Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json', Connection: 'close' } });
    const reply = once(req, 'response');
    req.end(JSON.stringify(body));
    const [res] = await reply;
    assert.equal(res.headers['content-type'], 'application/json');
    return { ...JSON.parse((await buffer(res)).toString()), status: res.statusCode };
  } finally { client.destroy(); socket.destroy(); }
}

const ghRpc = (f, token, args, repoId) => brokerRpc(f, token, '/rpc/gh', { args, repoId });

test('authorization denial diagnostics preserve the decision code and reason without request secrets', async t => {
  const denials = [];
  const f = fixture(t, { onDenied: event => denials.push(event) });
  const ticketId = 'diagnostic-ticket';
  const token = f.issue('release-merge', { ticketId, allowedActions: ['gh_pr_create'], parentChainGrant: 'release-merge' });
  const permit = registerDeploymentPermit({ instanceId: binding.orgId, ticketId, assignmentId: binding.assignmentId,
    leaseToken: token, repoId: primary.repoId, prNumber: 17, revision: 'a'.repeat(40), launch: callback => callback() });
  t.after(() => permit.finish());
  const reply = await brokerRpc(f, token, '/rpc/prod-deploy', { deployPermit: permit.id,
    args: ['--repo-id', primary.repoId, '--pr', '17', '--revision', 'a'.repeat(40)] });
  assert.equal(reply.status, 403);
  assert.equal(reply.stderr, '这项任务没有获准发布到生产环境。\n');
  assert.deepEqual(denials, [{ orgId: binding.orgId, workRef: binding.workRef, repoId: primary.repoId,
    kind: 'prod_deploy', targetRef: '17', code: 'ACTION_DENIED', effectiveRole: 'none' }]);
  assert.equal(JSON.stringify(denials).includes(token), false);
  assert.deepEqual(Object.keys(denials[0]).sort(),
    ['code', 'effectiveRole', 'kind', 'orgId', 'repoId', 'targetRef', 'workRef']);
});

test('gh RPC requires two complete proofs and a fresh successful release check before a merge', async t => {
  const requests = [];
  let allowed = false;
  const f = fixture(t, { beforeRelease(query) {
    requests.push(query);
    return allowed;
  } });
  const proofs = releaseProofs();
  const invoke = grants => ghRpc(f, f.issue('release-merge', grants), ['pr', 'merge', '12', '--squash']);
  assert.equal((await invoke(proofs)).status, 403);
  allowed = true;
  for (const name of ['verifiedGateReceipt', 'humanReleaseGrant']) {
    assert.equal((await invoke({ [name]: proofs[name] })).status, 403);
    for (const field of ['baseRef', 'baseSha', 'headSha', 'candidateTreeSha', 'acceptanceSpecDigest']) {
      for (const value of [undefined, field === 'baseRef' ? 'other' : 'e'.repeat(proofs[name][field].length)]) {
        const result = await invoke({ ...proofs, [name]: { ...proofs[name], [field]: value } });
        assert.equal(result.status, 403, name + '/' + field);
      }
    }
  }
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.calls, []);
  assert.equal((await invoke(proofs)).status, 200);
  assert.equal(requests.at(-1).action, 'merge');
  assert.equal(requests.at(-1).prNumber, 12);
  assert.equal(requests.at(-1).acceptanceSpecDigest, proofs.verifiedGateReceipt.acceptanceSpecDigest);
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].state, 'observed');
  assert.equal(JSON.parse(f.rows()[0].expectedAfterJson).candidateTreeSha, proofs.verifiedGateReceipt.candidateTreeSha);
});

test('production RPC under a live one-shot permit records the send, fences repeats and reconciles a paused deployment read-only', async t => {
  const revision = 'f'.repeat(40), prior = 'e'.repeat(40);
  const ready = Promise.withResolvers(), result = Promise.withResolvers();
  const scope = { instanceId: binding.orgId, ticketId: 'ticket-1' };
  let observed = prior, sends = 0, approval = false, operationId, deploymentId;
  const f = fixture(t, {
    beforeRelease(query) {
      assert.equal(query.prNumber, 12);
      assert.equal(query.action, 'deploy');
      const proofs = releaseProofs({ action: query.action, revision: query.revision });
      return { allowed: true, verifiedGateReceipt: proofs.verifiedGateReceipt,
        humanReleaseGrant: approval ? proofs.humanReleaseGrant : undefined };
    },
    inspectDeployedRelease: () => ({ revision: observed, operationId, deploymentId, repoId: primary.repoId,
      credentialId: primary.credentialId, environment: 'production', repository: primary.slug }),
    deployProduction(input) {
      ++sends;
      ready.resolve({ input, locked: lock.db.isTransaction, op: f.ledger.getOperation(input.operationId) });
      return result.promise;
    },
  });
  const lock = new LaunchLock(f.root);
  t.after(() => lock.close());
  const item = { phase: 'running', operationProtocol: 2, pullProtocol: 1, generation: 1, stopEpoch: 0, peer: {},
    config: { stateDir: f.root, instanceId: scope.instanceId, workerTools: ['bash'], allowedParents: [] } };
  const manager = { instances: new Map([[scope.instanceId, item]]), topologyTransitions: new Set(),
    capabilityTransitions: new Set(), capabilityHolds: new Map(), launchLock: lock };
  const permits = new OperationPermits(manager);
  const token = f.issue('release-merge', { ticketId: scope.ticketId, allowedActions: ['prod_deploy'] });
  const claim = () => {
    const permit = permits.gate(item, 1).open({ ticketId: scope.ticketId, assignmentId: binding.assignmentId,
      sessionId: 'worker', tool: 'bash', deployment: true });
    permit.accept({ id: permit.id });
    const entry = registerDeploymentPermit({ ...scope, leaseToken: token, assignmentId: binding.assignmentId,
      repoId: primary.repoId, prNumber: 12, revision, signal: permit.deploymentSignal,
      launch: start => permit.consumePermit(start) });
    t.after(() => { entry.finish(); permit.finish(); });
    return entry.id;
  };
  const call = deployPermit => brokerRpc(f, token, '/rpc/prod-deploy', { deployPermit,
    args: ['--repo-id', primary.repoId, '--pr', '12', '--revision', revision] });
  assert.equal((await call(undefined)).status, 403);
  assert.equal((await call(claim())).status, 403);
  assert.deepEqual(f.rows(), []);
  approval = true;
  const permit = claim();
  const pending = call(permit);
  const { input, locked, op } = await Promise.race([ready.promise, pending.then(value => { throw Error(value.stderr); })]);
  assert.equal(locked, true);
  assert.equal(op.state, 'submitted');
  assert.equal(op.kind, 'prod_deploy');
  assert.equal(op.environment, 'production');
  assert.equal(op.expectedBefore.revision, prior);
  assert.equal(op.expectedAfter.revision, revision);
  assert.equal(op.expectedAfter.repoId, primary.repoId);
  assert.equal(op.expectedAfter.prNumber, 12);
  assert.equal(op.expectedAfter.acceptanceSpecDigest, releaseProofs().verifiedGateReceipt.acceptanceSpecDigest);
  assert.equal((await call(permit)).status, 403);
  assert.equal((await call(claim())).status, 409);
  lock.pause(scope);
  permits.revoke(item, scope.ticketId);
  assert.equal(input.signal.aborted, true);
  assert.equal(f.ledger.getOperation(op.operationId).state, 'unknown');
  assert.equal(f.ledger.getOperation(op.operationId).result.status, 'unknown_external');
  result.resolve({ operationId: input.operationId, deploymentId: 456 });
  assert.notEqual((await pending).status, 200);
  lock.resume(scope);
  assert.equal(f.ledger.getOperation(op.operationId).state, 'unknown');
  assert.equal(f.ledger.getOperation(op.operationId).expectedAfter.deploymentId, 456);
  observed = revision;
  deploymentId = 456;
  for (const other of [undefined, 'op-different']) {
    operationId = other;
    await f.broker.reconcilePendingOperations();
    assert.equal(f.ledger.getOperation(op.operationId).state, 'unknown');
  }
  operationId = input.operationId;
  deploymentId = 457;
  await f.broker.reconcilePendingOperations();
  assert.equal(f.ledger.getOperation(op.operationId).state, 'unknown');
  deploymentId = 456;
  await f.broker.reconcilePendingOperations();
  assert.equal(f.ledger.getOperation(op.operationId).state, 'observed');
  assert.equal(f.ledger.getOperation(op.operationId).result.observedRevision, revision);
  assert.equal(sends, 1);
});

test('production grants survive the work and ticket snapshots without expanding a bare role or a narrower ceiling', async t => {
  const { SharedTaskStore, remoteGrantScope, restrictRemoteGrant } = await import('../workspace-hub/shared-task-store.mjs');
  const f = fixture(t);
  const allowedActions = ['prod_deploy'], role = 'release-merge';
  const grant = { role, allowedActions };
  assert.equal(remoteGrantScope(role).allowedActions.includes('prod_deploy'), false);
  assert.deepEqual(remoteGrantScope(grant).allowedActions, allowedActions);
  assert.deepEqual(restrictRemoteGrant(grant, role, { repoAccessRole: role }).allowedActions, allowedActions);
  assert.deepEqual(restrictRemoteGrant(grant, { role, allowedActions: [] }).allowedActions, []);
  assert.deepEqual(restrictRemoteGrant(grant, 'branch-write').allowedActions, []);
  assert.deepEqual(remoteGrantScope({ ...grant, draftOnly: true, baseBranch: 'main', headBranch: 'fix' }).allowedActions, []);
  const options = { dataRoot: join(f.root, 'workspace'), tmutil: false };
  const ticket = { instanceId: 'dev', ticketId: 'T', repoId: 'code', workRef: 'work-1', originId: 'command-1',
    userOriginGrant: role, birthRepoGrant: role };
  let hub = new SharedTaskStore(options);
  try {
    assert.deepEqual(hub.snapshotRepoGrants({ ...ticket, remoteGrant: grant }).remoteGrant.allowedActions, allowedActions);
    hub.close();
    hub = new SharedTaskStore(options);
    assert.deepEqual(hub.workRepoGrant('work-1', 'code', 'command-1').allowedActions, allowedActions);
    assert.deepEqual(hub.snapshotRepoGrants(ticket).remoteGrant.allowedActions, allowedActions);
    assert.deepEqual(hub.snapshotRepoGrants({ ...ticket, remoteGrant: 'read-verify' }).remoteGrant.allowedActions, []);
    const other = { ...ticket, ticketId: 'other', birthRepoGrant: { role, allowedActions: [] } };
    assert.deepEqual(hub.snapshotRepoGrants(other).remoteGrant.allowedActions, []);
    assert.deepEqual(hub.snapshotRepoGrants({ ...ticket, ticketId: 'other', remoteGrant: grant }).remoteGrant.allowedActions, []);
  } finally { hub.close(); }
});

test('production inspection requires a stable active success, never a queued request or a changed status', async () => {
  const snapshot = { id: 12, sha: 'd'.repeat(40), environment: 'production', production_environment: true };
  const assetManifest = { deployed: { files: [{ path: 'style.css', sha256: 'c'.repeat(64) }] } };
  const success = { id: 13, state: 'success', environment: 'production', assetManifest };
  const inspect = (deployment, status, last = status) => {
    const reads = [[deployment], [status], [deployment], [last]];
    return readProductionDeployment(async () => reads.shift());
  };
  await assert.rejects(inspect({ ...snapshot, transient_environment: true }, success));
  await assert.rejects(inspect(snapshot, { ...success, state: 'in_progress' }));
  await assert.rejects(inspect(snapshot, success, { ...success, id: 14 }));
  assert.deepEqual((await inspect(snapshot, success)).assetManifest, assetManifest);
});

test('production observations bind the requested operation and never inherit preview files from the deployment request', async () => {
  const revision = 'd'.repeat(40), environment = 'production', operationId = 'op-requested';
  const expected = { operationId, environment, revision, repoId: primary.repoId, repository: primary.slug,
    accountId: 100, repositoryId: 200, credentialId: primary.credentialId };
  const preview = { deployed: { environment: 'preview', files: [{ path: 'preview.css' }] } };
  const snapshot = { id: 12, sha: revision, environment, production_environment: true,
    creator: { id: 100 }, payload: { operationId, assetManifest: preview } };
  const inspect = (deployment, status = {}) => readProductionDeployment(async path => path.includes('/statuses?')
    ? [{ id: 13, state: 'success', environment, ...status }] : [deployment], expected);
  const plain = await inspect(snapshot);
  assert.equal(plain.operationId, operationId);
  assert.equal(plain.environment, environment);
  assert.equal(plain.repoId, primary.repoId);
  assert.equal(plain.revision, revision);
  assert.equal(plain.assetManifest, undefined);
  const actual = { deployed: { environment, repoId: primary.repoId, headSha: revision, files: [{ path: 'live.css' }] } };
  assert.deepEqual((await inspect(snapshot, { assetManifest: actual })).assetManifest, actual);
  for (const changes of [{ payload: {} }, { payload: { operationId: 'op-different' } }, { sha: 'e'.repeat(40) },
    { environment: 'preview' }, { creator: { id: 999 } }, { payload: { operationId, repoId: 'elsewhere' } },
    { payload: { operationId, credentialId: 'other' } }]) {
    await assert.rejects(inspect({ ...snapshot, ...changes }));
  }
  await assert.rejects(inspect(snapshot, { operationId: 'op-different' }));
});

test('production deployment accepts GitHub second precision only for a matching operation', async () => {
  const operationId = 'same-second', environment = 'production', revision = 'e'.repeat(40);
  const submittedAt = Date.parse('2026-12-29T12:00:00.300Z');
  const deployment = { id: 31, sha: revision, environment, production_environment: true,
    payload: { operationId }, created_at: '2026-12-29T12:00:00Z' };
  const inspect = changes => readProductionDeployment(async path => path.includes('/statuses?')
    ? [{ id: 42, state: 'success', environment }] : [{ ...deployment, ...changes }],
    { operationId, revision, environment, submittedAt });
  assert.equal((await inspect({})).deploymentId, 31);
  for (const changes of [{ payload: {} }, { payload: { operationId: 'other' } },
    { created_at: '2026-12-29T11:59:59Z' }, { created_at: '2026-12-29T12:00:00.299Z' }])
    await assert.rejects(inspect(changes));
});

test('a deployment-only mounted lease launches the default host runner once and checks the actual production revision', async t => {
  const { WorkspaceAllocator } = await import('./slot-workspace-mount.mjs');
  const { workerShellAccess } = await import('./worker-execution.mjs');
  const { SharedTaskStore, ensureBareHub, syncLocalRepo } = await import('../workspace-hub/index.mjs');
  const revision = 'f'.repeat(40), prior = 'e'.repeat(40), environment = 'production';
  const submittedAt = Date.parse('2026-12-29T12:00:00.300Z');
  let deployed = { id: 11, sha: prior, environment, production_environment: true }, sends = 0, reports = 0;
  let candidateTree = 'e'.repeat(40);
  const proofs = releaseProofs({ action: 'deploy', revision });
  const f = fixture(t, {
    ...productionDeploymentOptions(),
    beforeRelease: () => ({ allowed: true, ...proofs }),
    resolveToken: () => sentinel,
    async fetch(url, init) {
      assert.equal(init.headers.Authorization === 'Bearer ' + sentinel, true);
      assert.equal(init.redirect, 'error');
      assert.equal(new URL(url).origin, 'https://api.github.com');
      if (url === 'https://api.github.com/user') return Response.json({ login: 'bot', id: 100 });
      const path = url.slice('https://api.github.com/repos/example/code'.length);
      if (init.method === 'POST') {
        assert.equal(path, '/deployments');
        assert.equal(lock.db.isTransaction, true);
        const body = JSON.parse(init.body);
        const op = f.ledger.getOperation(body.payload.operationId);
        assert.equal(op.state, 'submitted');
        assert.equal(op.submittedAt, submittedAt);
        assert.equal(op.expectedBefore.revision, prior);
        assert.equal(op.expectedAfter.revision, revision);
        assert.equal(op.expectedAfter.accountId, 100);
        assert.equal(op.expectedAfter.repositoryId, 200);
        assert.equal(body.auto_merge, false);
        assert.equal(body.ref, revision);
        assert.equal(body.environment, environment);
        assert.equal(body.production_environment, true);
        assert.equal(body.transient_environment, false);
        assert.equal(body.payload.candidateTreeSha, candidateTree);
        assert.equal(body.payload.previousRevision, prior);
        ++sends;
        deployed = { ...deployed, id: 12, sha: revision, payload: body.payload, created_at: '2026-12-29T12:00:00Z' };
        return Response.json(deployed, { status: 201 });
      }
      assert.equal(init.method, 'GET');
      if (!path) return Response.json({ full_name: primary.slug, id: 200, permissions: { push: true } });
      if (path === '/pulls/12') return Response.json({ number: 12, state: 'closed', merged: true, merge_commit_sha: revision,
        base: { repo: { id: 200 }, ref: 'main' }, head: { sha: proofs.verifiedGateReceipt.headSha } });
      if (path === '/git/commits/' + revision) return Response.json({ sha: revision, tree: { sha: candidateTree } });
      if (path === '/deployments?environment=production&per_page=1') return Response.json([deployed]);
      assert.equal(path, '/deployments/' + deployed.id + '/statuses?per_page=1');
      if (deployed.sha === revision) {
        ++reports;
        // The ID is durable before even the first status poll.
        assert.equal(f.ledger.getOperation(deployed.payload.operationId).expectedAfter.deploymentId, deployed.id);
      }
      return Response.json([{ id: 100 + deployed.id, state: 'success', environment }]);
    },
  });
  f.ledger.now = () => submittedAt;
  f.registry.setOrgRepoPolicy({ ...policy, orgId: 'dev' });
  await seedRepo(f);
  const lock = new LaunchLock(f.root);
  const hub = new SharedTaskStore({ dataRoot: join(f.root, 'workspace'), tmutil: false });
  const allocator = new WorkspaceAllocator({ store: hub, broker: f.broker, maxSlots: 1 });
  const identity = { instanceId: 'dev', ticketId: 'T', assignmentId: binding.assignmentId };
  const ticketDir = join(f.root, 'ticket');
  const role = 'release-merge', grant = { role, allowedActions: ['prod_deploy'] };
  let access;
  try {
    const hubDir = await ensureBareHub(hub.dataRoot, primary.repoId);
    const { headSha } = await syncLocalRepo(hubDir, f.seed);
    // Use an in-process HTTP/1.1 connection below, with the exact token the
    // mounted Worker's native shell would pass to the deployment shim.
    f.broker.url = 'http://127.0.0.1:43211';
    await allocator.mountTicketSlots({ ...identity, ...revisions, ticketDir, workRef: binding.workRef,
      userOriginGrant: role, birthRepoGrant: role, skipInstall: true,
      repositories: [{ ...primary, commitSha: headSha, userLocalPath: f.seed, hubDir, remoteGrant: grant,
        repoAccessRole: role, writable: true }] });
    access = workerShellAccess({ ...identity, workspace: ticketDir, args: {} });
    const token = access.env.SJ_REPO_LEASE;
    const attempt = async leaseToken => {
      const permit = registerDeploymentPermit({ ...identity, leaseToken, repoId: primary.repoId, prNumber: 12,
        revision, launch: start => lock.run(start) });
      try {
        return await brokerRpc(f, leaseToken, '/rpc/prod-deploy', { deployPermit: permit.id,
          args: ['--repo-id', primary.repoId, '--pr', '12', '--revision', revision] });
      } finally { permit.finish(); }
    };
    assert.equal((await attempt(f.issue(role, { ticketId: 'T' }))).status, 403);
    assert.equal((await attempt(token)).status, 403);
    assert.deepEqual(f.rows(), []);
    candidateTree = proofs.verifiedGateReceipt.candidateTreeSha;
    const result = await attempt(token);
    assert.equal(result.status, 200, result.stderr);
    assert.equal(f.rows()[0].state, 'observed');
    assert.equal(JSON.parse(f.rows()[0].expectedAfterJson).deploymentId, 12);
    assert.equal(f.ledger.getOperation(f.rows()[0].operationId).result.status, 'deployed');
    assert.equal(f.ledger.getOperation(f.rows()[0].operationId).result.observedRevision, revision);
    assert.ok(reports >= 3);
    assert.equal((await attempt(token)).status, 409);
    assert.equal(sends, 1);
    assert.equal(JSON.stringify(f.rows()).includes(sentinel), false);
  } finally {
    access?.finish();
    try { await allocator.close(); }
    finally { hub.close(); lock.close(); }
  }
});

const repoGrants = role => ({ repoAccessRole: role, userOriginGrant: role, birthRepoGrant: role });

test('default deployment recovery rechecks the original account and exact operation without sending again', async t => {
  const revision = 'b'.repeat(40);
  let accountId = 3, marker = 'earlier', requests = 0, createdAt;
  const f = fixture(t, {
    resolveToken: () => sentinel,
    async fetch(url, init) {
      requests++;
      assert.equal(init.method, 'GET');
      assert.equal(init.body, undefined);
      const path = new URL(url).pathname;
      if (path === '/user') return Response.json({ login: 'bot', id: accountId });
      if (path === '/repos/example/code') return Response.json({ full_name: primary.slug, id: 2 });
      if (path === '/repos/example/code/deployments') return Response.json([{ id: 7, production_environment: true,
        sha: revision, environment: 'production', created_at: createdAt, payload: { operationId: marker } }]);
      assert.equal(path, '/repos/example/code/deployments/7/statuses');
      return Response.json([{ id: 8, state: 'success', environment: 'production' }]);
    },
  });
  const identity = { repositoryId: 2, accountId: 1, credentialId: primary.credentialId,
    slug: primary.slug, environment: 'production' };
  const operation = f.ledger.prepareOperation({ ...binding, executionEpoch: 1, authorityRevision: 2,
    kind: 'prod_deploy', environment: 'production', repoId: primary.repoId, targetRef: 'production',
    expectedBefore: { ...identity, revision: 'a'.repeat(40) }, expectedAfter: { ...identity, revision },
    idempotencyKey: 'interrupted-production' });
  const { operationId } = operation;
  createdAt = new Date(f.ledger.markSubmitted(operationId, () => true).submittedAt).toISOString();
  f.ledger.markUnknown(operationId, { requireRemoteInspection: true });
  f.ledger.clearSending(operationId);
  const inspect = async () => {
    await f.broker.reconcilePendingOperations();
    return f.ledger.getOperation(operationId).state;
  };
  assert.equal(await inspect(), 'unknown');
  assert.equal(f.ledger.getOperation(operationId).result.observedRevision, null);
  accountId = 1;
  assert.equal(await inspect(), 'unknown');
  const pending = f.ledger.getOperation(operationId);
  assert.equal(pending.result.status, 'unknown_external');
  assert.equal(pending.result.observedRevision, revision);
  assert.equal(pending.result.observedOperationId, marker);
  assert.equal(pending.observedAt, null);
  marker = operationId;
  assert.equal(await inspect(), 'observed');
  assert.equal(requests, 14);
});

test('default deployment recovery records a stable different revision even without the requested operation marker', async t => {
  const prior = 'a'.repeat(40), target = 'b'.repeat(40);
  let deploymentId = 7;
  const f = fixture(t, {
    resolveToken: () => sentinel,
    async fetch(url, init) {
      assert.equal(init.method, 'GET');
      const path = new URL(url).pathname;
      if (path === '/user') return Response.json({ login: 'bot', id: 1 });
      if (path === '/repos/example/code') return Response.json({ full_name: primary.slug, id: 2 });
      if (path === '/repos/example/code/deployments') return Response.json([{ id: deploymentId, production_environment: true,
        environment: 'production', sha: prior, created_at: '2020-07-01T00:00:00Z', payload: { operationId: 'op-different' } }]);
      assert.equal(path, '/repos/example/code/deployments/' + deploymentId + '/statuses');
      return Response.json([{ id: 8, state: 'success', environment: 'production' }]);
    },
  });
  const identity = { repositoryId: 2, accountId: 1, credentialId: primary.credentialId,
    slug: primary.slug, environment: 'production' };
  const { operationId } = f.ledger.prepareOperation({ ...binding, executionEpoch: 1, authorityRevision: 2,
    kind: 'prod_deploy', environment: 'production', repoId: primary.repoId, targetRef: 'production',
    expectedBefore: { ...identity, revision: prior }, expectedAfter: { ...identity, revision: target, deploymentId: 9 },
    idempotencyKey: 'deployment-conflict' });
  f.ledger.markSubmitted(operationId);
  f.ledger.markUnknown(operationId, { requireRemoteInspection: true });
  f.ledger.clearSending(operationId);
  await f.broker.reconcilePendingOperations();
  assert.equal(f.ledger.getOperation(operationId).state, 'unknown');
  assert.equal(f.ledger.getOperation(operationId).result.status, 'unknown_external');
  deploymentId = 9;
  await f.broker.reconcilePendingOperations();
  const settled = f.ledger.getOperation(operationId);
  assert.equal(settled.state, 'conflict');
  assert.equal(settled.result.status, 'conflict');
  assert.equal(settled.result.targetRevision, target);
  assert.equal(settled.result.observedRevision, prior);
  assert.equal(settled.result.observedOperationId, 'op-different');
  assert.equal(settled.result.operationId, operationId);
});

test('cold-start recovery rejects the same production SHA without its original operation, account and repository', async t => {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const f = fixture(t);
  f.registry.upsertCredentialProfile({ id: primary.credentialId, kind: 'keychain-token', accountLogin: 'bot',
    label: 'Account', verifiedPull: true, checkedAt: Date.now() });
  const revision = 'd'.repeat(40), environment = 'production', operationId = 'op-requested';
  const identity = { accountId: 100, repositoryId: 200, credentialId: primary.credentialId,
    slug: primary.slug, environment, repoId: primary.repoId };
  f.ledger.prepareOperation({ ...binding, executionEpoch: 1, authorityRevision: 2, operationId,
    kind: 'prod_deploy', environment, repoId: primary.repoId, targetRef: environment,
    expectedBefore: { ...identity, revision: 'a'.repeat(40) }, expectedAfter: { ...identity, revision },
    idempotencyKey: 'cold-production' });
  f.ledger.markSubmitted(operationId);
  f.ledger.markUnknown(operationId, { requireRemoteInspection: true });
  f.ledger.clearSending(operationId);
  const remote = { id: 7, sha: revision, environment, production_environment: true, created_at: new Date().toISOString(),
    payload: { operationId: 'op-different' } };
  const account = { id: 100, login: 'bot' }, repository = { id: 200, full_name: primary.slug };
  const reads = [], warnings = [];
  const runtime = { externalOperationLedger: f.ledger, writeFreezeReason: () => false,
    ctx: { logger: { warn: message => warnings.push(message) } },
    config: { workspaceHub: { secretResolver: () => sentinel } } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    reads.push([options.method, options.redirect, options.headers.Authorization === 'Bearer ' + sentinel, String(url)]);
    const path = new URL(url).pathname;
    if (path === '/user') return Response.json(account);
    if (path === '/repos/example/code') return Response.json(repository);
    if (path === '/repos/example/code/deployments') return Response.json([remote]);
    assert.equal(path, '/repos/example/code/deployments/7/statuses');
    return Response.json([{ id: 8, state: 'success', environment }]);
  });
  const startup = async () => {
    await JarvisRuntime.prototype.reconcilePendingOperations.call(runtime, orgId => orgId === binding.orgId ? f.broker : undefined);
    return f.ledger.getOperation(operationId).state;
  };
  assert.equal(await startup(), 'unknown');
  assert.equal(f.ledger.getOperation(operationId).result.observedRevision, revision);
  assert.equal(f.ledger.getOperation(operationId).result.observedOperationId, 'op-different');
  delete remote.payload.operationId;
  assert.equal(await startup(), 'unknown');
  assert.equal(f.ledger.getOperation(operationId).result.observedRevision, revision);
  assert.equal(f.ledger.getOperation(operationId).result.observedOperationId, null);
  remote.payload.operationId = operationId;
  account.id = 101;
  assert.equal(await startup(), 'unknown');
  assert.equal(f.ledger.getOperation(operationId).result.observedRevision, null);
  account.id = 100;
  repository.id = 201;
  assert.equal(await startup(), 'unknown');
  repository.id = 200;
  remote.environment = 'preview';
  assert.equal(await startup(), 'unknown');
  remote.environment = environment;
  assert.equal(await startup(), 'observed');
  assert.equal(f.ledger.getOperation(operationId).result.operationId, operationId);
  assert.equal(f.ledger.getOperation(operationId).result.observedRevision, revision);
  assert.deepEqual(warnings, []);
  assert.ok(reads.length && reads.every(([method, redirect, auth, url]) =>
    method === 'GET' && redirect === 'error' && auth && new URL(url).origin === 'https://api.github.com'));
});

test('cold-start recovery before manager registration binds a custom production inspector to the original operation', async t => {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const { ledger } = fixture(t);
  const revision = 'c'.repeat(40), environment = 'production';
  const identity = { accountId: 100, repositoryId: 200, credentialId: primary.credentialId,
    slug: primary.slug, environment, repoId: primary.repoId };
  const { operationId } = ledger.prepareOperation({ ...binding, executionEpoch: 1, authorityRevision: 2,
    kind: 'prod_deploy', environment, repoId: primary.repoId, targetRef: environment,
    expectedBefore: { ...identity, revision: 'a'.repeat(40) }, expectedAfter: { ...identity, revision },
    idempotencyKey: 'custom-cold-production' });
  ledger.markSubmitted(operationId);
  ledger.clearSending(operationId);
  const expected = { ...identity, revision, operationId, repository: primary.slug };
  const queries = [], warnings = [];
  let response;
  const runtime = { externalOperationLedger: ledger, writeFreezeReason: () => false,
    ctx: { logger: { warn: message => warnings.push(message) } },
    config: { systemManagement: { inspectDeployedRelease(query) { queries.push(query); return response; } } } };
  const inspect = async changes => {
    response = { ...expected, ...changes };
    await JarvisRuntime.prototype.reconcilePendingOperations.call(runtime, () => assert.fail('unexpected provider'));
    return ledger.getOperation(operationId).state;
  };
  for (const changes of [{ operationId: undefined }, { operationId: 'op-different' }, { repoId: 'another' },
    { repository: 'other/repo' }, { environment: 'preview' }, { accountId: 101 }, { repositoryId: 201 },
    { credentialId: 'other' }, { revision: 'a'.repeat(40) }, { revision: 'b'.repeat(40), observedRevision: revision }])
    assert.equal(await inspect(changes), 'unknown');
  assert.equal(await inspect({}), 'observed');
  assert.deepEqual(warnings, []);
  assert.equal(queries.length, 11);
  assert.ok(queries.every(query => query.operationId === operationId && query.environment === environment &&
    query.accountId === identity.accountId && query.repositoryId === identity.repositoryId &&
    query.credentialId === identity.credentialId && query.revision === revision));
});

test('custom deployment recovery records conflicts on a third live revision during startup and normal operation', async t => {
  const { JarvisRuntime } = await import('../dsh/runtime.mjs');
  const environment = 'production', revision = 'b'.repeat(40), third = 'c'.repeat(40);
  const scope = { credentialId: primary.credentialId, accountId: 100, repositoryId: 200, repoId: primary.repoId, environment };
  const identity = { ...scope, slug: primary.slug };
  for (const startup of [true, false]) {
    let response;
    const management = { inspectDeployedRelease: () => response };
    const { ledger, broker } = fixture(t, management);
    const { operationId } = ledger.prepareOperation({ ...binding, executionEpoch: 1, authorityRevision: 2,
      kind: 'prod_deploy', environment, repoId: primary.repoId, targetRef: environment,
      expectedBefore: { ...identity, revision: 'a'.repeat(40) }, expectedAfter: { ...identity, revision, deploymentId: 12 },
      idempotencyKey: 'third-production' });
    ledger.markSubmitted(operationId);
    ledger.clearSending(operationId);
    const runtime = { externalOperationLedger: ledger, writeFreezeReason: () => false,
      ctx: { logger: { warn: assert.fail } }, config: { systemManagement: management } };
    const recover = async changes => {
      response = { ...scope, repository: primary.slug, sha: third, ...changes };
      if (startup) await JarvisRuntime.prototype.reconcilePendingOperations.call(runtime, () => assert.fail('unexpected provider'));
      else await broker.reconcilePendingOperations();
      return ledger.getOperation(operationId);
    };
    for (const changes of [{ deploymentId: 14 }, { accountId: 101 }, { repositoryId: 201 }, { credentialId: 'wrong' },
      { environment: 'preview' }, { repository: 'elsewhere' }, { repoId: 'elsewhere' }, { stable: false },
      { status: 'pending' }, { state: 'not_deployed' }, { observedRevision: revision }, { sha: revision, deploymentId: 12 },
      { operationId, sha: revision, deploymentId: 12, state: 'conflict' }])
      assert.equal((await recover(changes)).state, 'unknown');
    const conflict = await recover({});
    assert.equal(conflict.state, 'conflict');
    assert.equal(conflict.result.status, 'conflict');
    assert.equal(conflict.result.operationId, operationId);
    assert.equal(conflict.result.observedRevision, third);
    assert.equal(conflict.result.targetRevision, revision);
  }
});

test('production recovery rejects contradictory metadata on an otherwise matching snapshot', async () => {
  const { inspectDeployedRelease } = await import('../workspace-hub/host-repo-broker.mjs');
  const identity = { environment: 'production', accountId: 100, repositoryId: 200, credentialId: primary.credentialId,
    slug: primary.slug, repoId: primary.repoId };
  const op = { kind: 'prod_deploy', operationId: 'op-requested', environment: 'production', repoId: primary.repoId,
    expectedBefore: { ...identity, revision: 'a'.repeat(40) }, expectedAfter: { ...identity, revision: 'b'.repeat(40) } };
  const inspect = changes => inspectDeployedRelease(op, { observers: {
    inspectProductionDeployment: () => ({ operationId: op.operationId, snapshot: op.expectedAfter, ...changes }),
  } });
  for (const change of [{ operationId: undefined }, { operationId: 'op-other' }, { environment: 'preview' },
    { repoId: 'other' }, { credentialId: 'other' }, { accountId: 123 }, { repositoryId: 456 },
    { repository: 'example/other' }, { observedRevision: op.expectedBefore.revision }])
    assert.equal((await inspect(change)).status, 'unknown_external');
  assert.equal((await inspect({})).status, 'deployed');
});

function multiRepoLease(f) {
  f.registry.upsertProjectRepository({ ...primary, repoId: 'docs', slug: 'example/docs', alias: 'docs' });
  return f.issue(undefined, { allowedRepoIds: undefined, repoRoles: {
    code: repoGrants('read-verify'), docs: repoGrants('branch-write'),
  } });
}

test('gh RPC requires explicit user and birth grants on writes and respects explicit read denials', async t => {
  const f = fixture(t);
  const create = ['pr', 'create', '--title', 'Changes'];
  for (const key of ['userOriginGrant', 'birthRepoGrant']) {
    for (const grant of [undefined, 'read-verify', 'none']) {
      const lease = f.issue('branch-write', { repoAccessRole: 'branch-write', [key]: grant });
      assert.equal((await ghRpc(f, lease, ['pr', 'list'])).status, grant === 'none' ? 403 : 200);
      assert.equal((await ghRpc(f, lease, create)).status, 403);
    }
    // An object entry is an independent authorization. A global write grant
    // must not fill in a missing field for this particular repository.
    const scoped = f.issue('release-merge', { repoRoles: { code: { ...repoGrants('branch-write'), [key]: undefined } } });
    assert.equal((await ghRpc(f, scoped, ['pr', 'list'])).status, 200);
    assert.equal((await ghRpc(f, scoped, create)).status, 403);
    const receipt = { verified: true, repoId: 'code', workRef: binding.workRef, targetRef: '12', headSha: 'a'.repeat(40) };
    const limited = f.issue('release-merge', { verifiedGateReceipt: receipt, [key]: 'branch-write' });
    assert.equal((await ghRpc(f, limited, ['pr', 'merge', '12'])).status, 403);
  }
  assert.deepEqual(f.rows(), []);
  assert.ok(f.calls.every(call => call.kind === 'gh_read'));
  const allowed = f.issue('branch-write', { repoRoles: { code: 'branch-write' } });
  assert.equal((await ghRpc(f, allowed, create)).status, 200);
  assert.equal(f.rows().length, 1);
});

test('gh RPC scopes -R and each write to the selected repository on a single ticket lease', async t => {
  const f = fixture(t), token = multiRepoLease(f);
  const create = ['pr', 'create', '-t', 'Docs'];
  assert.equal((await ghRpc(f, token, ['pr', 'list'])).status, 200);
  assert.equal((await ghRpc(f, token, ['-R', 'example/code', ...create])).status, 403);
  assert.equal((await ghRpc(f, token, ['-R', 'example/docs', ...create], 'code')).status, 200);
  assert.equal((await ghRpc(f, token, ['pr', 'view', '17', '--repo=example/docs'])).status, 200);
  assert.equal((await ghRpc(f, token, ['-R=example/other', 'pr', 'list'])).status, 403);
  assert.equal((await ghRpc(f, token, ['-R', 'example/code', ...create, '--repo', 'example/docs'])).status, 403);
  assert.deepEqual(f.calls.map(call => [call.repoId, call.kind]), [
    ['code', 'gh_read'], ['docs', 'gh_pr_create'], ['docs', 'gh_read'],
  ]);
  assert.deepEqual(f.rows().map(row => [row.repoId, row.state]), [['docs', 'observed']]);
  const headSha = 'a'.repeat(40);
  const proofs = releaseProofs({ repoId: 'docs', targetRef: '17', headSha, baseSha: 'e'.repeat(40) });
  const release = f.issue(undefined, { allowedRepoIds: ['code', 'docs'], repoRoles: {
    code: repoGrants('release-merge'), docs: { ...repoGrants('release-merge'), ...proofs },
  } });
  const merge = ['pr', 'merge', '17', '--squash'];
  assert.equal((await ghRpc(f, release, ['-R', 'example/code', ...merge])).status, 403);
  assert.equal((await ghRpc(f, release, ['-R', 'example/docs', ...merge])).status, 200);
  assert.ok(f.calls.at(-1).args.includes('--match-head-commit=' + headSha));
});

test('loopback ticket-root gh shim selects another repository without changing the default grant', async t => {
  const f = fixture(t), token = multiRepoLease(f);
  await start(f);
  const worker = f.worker(token);
  worker.env.SJ_REPO_ID = 'code';
  assert.equal(await worker.gh('pr', 'list'), 'pr list');
  await assert.rejects(worker.gh('-R', 'example/code', 'pr', 'create', '-t', 'Denied'), ghError);
  assert.equal(await worker.gh('-R', 'example/docs', 'pr', 'create', '-t', 'Docs'), 'pr create');
  assert.deepEqual(f.calls.map(call => call.repoId), ['code', 'docs']);
  assert.deepEqual(f.rows().map(row => [row.repoId, row.state]), [['docs', 'observed']]);
});

test('gh RPC canonicalizes short, long and attached flags before the request digest and write key', async t => {
  const first = fixture(t), second = fixture(t);
  const a = first.issue('branch-write'), b = second.issue('branch-write');
  const pairs = [
    [['pr', 'comment', '12', '-b=Passed'], ['pr', 'comment', '12', '--body', 'Passed']],
    [['-R=example/code', 'pr', 'create', '-t=Fix', '-B', 'main', '-H', taskBranch, '-b', 'Ready'],
      ['pr', 'create', '--body=Ready', '--title', 'Fix', '--base=main', '--head=' + taskBranch, '--repo', 'example/code']],
  ];
  for (const [short, long] of pairs) {
    assert.equal((await ghRpc(first, a, short)).status, 200);
    assert.equal((await ghRpc(second, b, long)).status, 200);
    const x = first.calls.at(-1), y = second.calls.at(-1);
    assert.deepEqual(x.args, y.args);
    assert.equal(x.operation.idempotencyKey, y.operation.idempotencyKey);
    const digest = op => op.expectedAfter.digest ?? op.expectedAfter.requestDigest;
    assert.match(digest(x.operation), /^[0-9a-f]{64}$/);
    assert.equal(digest(x.operation), digest(y.operation));
    const count = first.calls.length;
    assert.equal((await ghRpc(first, a, long)).status, 409);
    assert.equal(first.calls.length, count);
    assert.equal(first.rows().length, count);
  }
  const endpoint = 'repos/example/code/pulls';
  assert.equal((await ghRpc(first, a, ['api', endpoint, '-f=state=open'])).status, 403);
  assert.equal((await ghRpc(first, a, ['api', endpoint, '-X=GET', '-f=state=open'])).status, 200);
  assert.equal((await ghRpc(second, b, ['api', endpoint, '--method', 'GET', '--raw-field', 'state=open'])).status, 200);
  assert.deepEqual(first.calls.at(-1).args, second.calls.at(-1).args);
});

async function policyOwner() {
  const { registerHooks } = await import('node:module');
  const child = new URL('./child.mjs', import.meta.url).href;
  // Expose the initialized child for probes without replacing its bindings,
  // the private policy pipe or the host's instance and generation checks.
  const hook = registerHooks({ load(url, context, next) {
    const mod = next(url, context);
    return url === child ? { ...mod, source: mod.source + '\nexport { peer, runtime };' } : mod;
  } });
  const owner = await import(child);
  hook.deregister();
  Object.assign(owner.peer.handlers, {
    'probe.record': ticket => owner.runtime.store.tickets.save(ticket),
    'probe.observe': query => owner.runtime.host.businessEvidence.observeStage(query),
    'probe.project': id => owner.runtime.host.resolveMatterProject(id),
    'probe.scope': ref => owner.runtime.host.materialScope(ref),
    'probe.discard': candidate => owner.runtime.host.discardReuseProof(candidate),
    'probe.grant': ({ bytes, ...request }) => {
      let checks = 0;
      const budget = { bytes, buffer: Buffer.alloc(65536), check() { checks++; },
        onLimit() { throw new Error('IPC limit'); } };
      // The child's scratch space must not be serialized on the policy pipe.
      budget.buffer.toJSON = () => { throw new Error('IPC buffer'); };
      const grant = owner.runtime.host.materialGrants.authorizeMaterialGrant({ ...request, budget });
      return { grant, checks, remaining: budget.bytes };
    },
  });
  // Only child.mjs handles shutdown. Do not run this file's tests in the fork.
  await new Promise(() => {});
}

test('R5-08/09/10 child policy IPC binds draft removal, budgets and pre-ticket project lookups to the owner', async t => {
  const { ProcessManager } = await import('./manager.mjs');
  const { controlledNativeFactory } = await import('./controlled-native-fixture.mjs');
  const { Store } = await import('../store.mjs');
  const { SharedTaskStore } = await import('../workspace-hub/shared-task-store.mjs');
  const { grants, artifact, reader, version, grantId, file } = await coldMaterialGrant(t);
  const rootDir = mkdtempSync(join(tmpdir(), 'policy-owner-'));
  const store = new Store(join(rootDir, 'daily.sqlite'));
  const hub = new SharedTaskStore({ dataRoot: join(rootDir, 'hub'), tmutil: false });
  const config = { instanceId: reader.receiver, stateDir: join(rootDir, 'state'), workspace: join(rootDir, 'workspace'),
    model: { provider: 'controlled', model: 'controlled' }, workerTools: ['read'] };
  const manager = new ProcessManager({}, { rootDir, instances: [config], systemManagement: { materialGrants: grants } },
    { entry: fileURLToPath(import.meta.url), policyProtocol: 1, bridgeFactory: () => ({ close() {} }),
      nativeFactory: controlledNativeFactory(() => assert.fail('Unexpected model call')).factory });
  t.after(async () => {
    try { await manager.close(); }
    finally { hub.close(); store.close(); rmSync(rootDir, { recursive: true, force: true }); }
  });
  manager.workspaceRuntime = { store };
  try { await manager.start(config.instanceId); }
  catch (error) { t.diagnostic(readFileSync(join(config.stateDir, 'stderr.log'), 'utf8').slice(-1500)); throw error; }
  const item = manager.instance(config.instanceId);
  assert.notEqual(item.child.pid, process.pid);
  const call = (op, input) => item.peer.call('probe.' + op, input, 10000);
  await t.test('R5-02 custom stage IPC compares a complete rename with the saved review before accepting production files', async () => {
    const pull = { repoId: 'code', prNumber: 42, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
      candidateTreeSha: 'c'.repeat(40), changedFiles: 2 };
    const paths = [{ filename: 'docs/a', previous_filename: 'public/a.css', status: 'renamed' }, 'b'];
    const saved = { pull: { ...pull, changedFilePaths: paths, renamedFiles: 1 } };
    const query = { phase: 'preflight', ticketId: 'preflight', decisionId: 'decision', assignmentId: 'verify',
      acceptanceSpec: { targetMilestone: 'deployed_prod' }, revision: 0 };
    await call('record', { id: query.ticketId, decisionId: query.decisionId, acceptanceSpec: query.acceptanceSpec,
      mandate: { basis: {} }, assignments: [{ id: query.assignmentId, state: 'running',
        resultReviews: [{ verification: { observation: { candidates: [saved] } } }] }] });
    const candidate = { pull }, read = () => call('observe', query);
    manager.businessEvidence = { observeStage: () => ({ observation: { candidates: [candidate] } }) };
    try {
      for (const list of [['docs/a', 'b'], ['public/a.css', 'docs/a', 'other'], ['docs/a', 'public/a.css']]) {
        candidate.changedFilePaths = list;
        await assert.rejects(read(), /改动清单/);
      }
      candidate.changedFilePaths = ['public/a.css', 'docs/a', 'b'];
      assert.deepEqual((await read()).observation.candidates, [candidate]);
      candidate.changedFilePaths = [{ oldPath: 'public/a.css', newPath: 'docs/a' }, 'b'];
      pull.changedFilePaths = paths;
      const build = { environment: 'production', files: [] };
      candidate.assetManifest = { build, deployed: { ...build, environment: 'preview' } };
      await assert.rejects(read(), /静态文件清单/);
      candidate.assetManifest.deployed = build;
      assert.deepEqual((await read()).observation.candidates, [candidate]);
    } finally { manager.businessEvidence = undefined; }
  });
  await t.test('R9-01 custom observeStage rejects invalid statuses over IPC even with zero renames', async () => {
    const query = { phase: 'preflight', ticketId: 'status-check', decisionId: 'decision', assignmentId: 'verify',
      acceptanceSpec: { targetMilestone: 'deployed_prod' }, revision: 0 };
    await call('record', { id: query.ticketId, decisionId: query.decisionId, acceptanceSpec: query.acceptanceSpec,
      mandate: { basis: {} }, assignments: [{ id: query.assignmentId, state: 'running' }] });
    const file = { filename: 'public/shop.css', status: 'removed' };
    const candidate = { pull: { repoId: 'code', prNumber: 43, changedFiles: 1, renamedFiles: 0, changedFilePaths: [file] } };
    const read = () => call('observe', query);
    manager.businessEvidence = { observeStage: () => ({ observation: { candidates: [candidate] } }) };
    try {
      assert.deepEqual((await read()).observation.candidates, [candidate]);
      for (const status of ['pending', 'unknown', '', ' ', 'queued', 'renamed ', 'deleted', 'DELETED', ' modified ']) {
        file.status = status;
        await assert.rejects(read(), /改动清单/);
      }
      file.status = 'MODIFIED';
      assert.deepEqual((await read()).observation.candidates, [candidate]);
    } finally { manager.businessEvidence = undefined; }
  });
  const request = { ...reader, artifact, grantId };
  await assert.rejects(call('grant', { ...request, bytes: version.size - 1 }), /IPC limit/);
  const { grant, remaining, checks } = await call('grant', { ...request, bytes: version.size });
  assert.equal(remaining, 0);
  assert.equal(checks, 2);
  assert.equal(grant.grantId, grantId);
  assert.equal(grant.immutablePath, file);
  assert.equal(grant.verifiedSha256, version.sha256);
  assert.equal(grant.verifiedSize, version.size);
  assert.equal(grant.verifiedBinary, false);
  assert.deepEqual((await call('grant', { ...request, bytes: 0 })).grant, grant);

  const { ticketId, assignmentId } = reader;
  const candidate = { instanceId: reader.receiver, ticketId, assignmentId, bundle: version.bundle };
  store.db.prepare(`INSERT INTO material_reuse_proofs
    (instance_id,ticket_id,assignment_id,output_sha256,bundle,work_ref,mandate,evidence) VALUES (?,?,?,?,?,?,?,?)`)
    .run(reader.receiver, ticketId, assignmentId, version.sha256, version.bundle, 'JW-ipc', 'signature', '{}');
  await assert.rejects(call('discard', { ...candidate, instanceId: 'foreign' }), /资料/);
  await assert.rejects(call('discard', { ...candidate, bundle: '' }), /资料/);
  assert.equal(await call('discard', candidate), 1);
  assert.equal(await call('discard', candidate), 0);

  const { revision, value } = store.setting('projects-matters');
  const matterId = 'design', projectId = 'studio', workRef = 'JW-ipc';
  store.save('projects-matters', revision, { ...value, matters: [
    { id: matterId, projectId, title: 'only the project ID should be returned' },
    { id: 'local', projectId: 'work:local' },
  ] });
  assert.deepEqual(await call('project', matterId), { projectId });
  for (const id of ['local', 'unknown', '', 123]) assert.equal(await call('project', id), null);
  assert.equal(await call('scope', workRef), null);
  manager.workspaceRuntime.workspaceHub = hub;
  hub.setWorkScopes(workRef, [{ matterId, projectKey: projectId }]);
  assert.deepEqual(await call('scope', workRef), { workRef, matterId, projectKey: projectId });
  for (const ref of ['', 123]) assert.equal(await call('scope', ref), null);
  manager.topologyTransitions.add(config.instanceId);
  try { await assert.rejects(call('project', matterId), /权限/); }
  finally { manager.topologyTransitions.delete(config.instanceId); }
});

// Keep GitHub state on the other side of the fetch boundary. The broker
// must resolve and re-read the remote PR before recording a successful write.
function pullProvider(t, { repo = primary, branch = taskBranch, baseBranch = 'main', created = true, draft = false,
  onExtra, brokerOptions } = {}) {
  const apiBaseUrl = 'https://api.example.invalid';
  const root = '/repos/' + repo.slug, url = 'https://github.com/' + repo.slug + '/pull/12';
  const account = { id: 31, login: 'bot' };
  // The checked project base stays pinned even if GitHub now advertises a
  // different default between configuration and creation.
  const repository = { id: 42, full_name: repo.slug, default_branch: 'new-default', permissions: { push: true, pull: true } };
  const base = { repo: repository, ref: baseBranch, sha: 'a'.repeat(40) };
  const head = { repo: repository, ref: branch, sha: 'b'.repeat(40) };
  let pull = { number: 12, node_id: 'PR12', title: 'Original', state: 'open', draft, merged: false,
    merge_commit_sha: '9'.repeat(40),
    labels: [], assignees: [], requested_reviewers: [], requested_teams: [],
    base, head, body: '', html_url: url, user: account, comments: 0, updated_at: '2026-01-01T00:00:00Z' };
  const comments = [], writes = [], searches = [], requests = [];
  const f = fixture(t, { ...brokerOptions, ghExecutor: undefined, observeGh: undefined, apiBaseUrl, secretResolver: () => sentinel,
    fetch: async (resource, { method, headers, body }) => {
      const endpoint = new URL(resource);
      const path = decodeURIComponent(endpoint.pathname);
      const auth = new Headers(headers).get('authorization');
      requests.push({ valid: auth === 'Bearer ' + sentinel && endpoint.origin === apiBaseUrl });
      if (method === 'GET' && path === '/user') return Response.json(account);
      if (method === 'GET' && path === root) return Response.json(repository);
      if (method === 'POST' && path === '/graphql') {
        const data = JSON.parse(body);
        writes.push({ method, suffix: path, data });
        if (data.variables.id !== pull.node_id || !data.query.includes('markPullRequestReadyForReview'))
          throw new Error('unexpected mutation');
        pull.draft = false;
        return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { url, isDraft: pull.draft } } } });
      }
      if (!path.startsWith(root + '/')) throw new Error('wrong repository');
      const suffix = path.slice(root.length);
      if (method === 'GET') {
        if (suffix === '/branches/' + base.ref) return Response.json({ name: base.ref, commit: { sha: base.sha } });
        if (suffix === '/branches/' + branch) return Response.json({ name: branch, commit: { sha: head.sha } });
        if (suffix === '/pulls') {
          const selector = endpoint.searchParams.get('head');
          searches.push(selector);
          return Response.json(created && selector === 'example:' + branch ? [pull] : []);
        }
        if (created && suffix === '/pulls/12') return Response.json(pull);
        if (created && suffix === '/git/commits/' + pull.merge_commit_sha)
          return Response.json({ sha: pull.merge_commit_sha, tree: { sha: 'c'.repeat(40) },
            parents: [{ sha: base.sha }, { sha: head.sha }] });
        if (suffix === '/issues/12/comments') return Response.json(comments);
        if (suffix.startsWith('/issues/comments/')) {
          const found = comments.find(comment => suffix === '/issues/comments/' + comment.id);
          if (found) return Response.json(found);
        }
      } else {
        const data = JSON.parse(body);
        writes.push({ method, suffix, data });
        if (!created && method === 'POST' && suffix === '/pulls' && data.head === branch && data.base === base.ref) {
          created = true;
          pull = { ...pull, title: data.title, body: data.body, draft: data.draft };
          return Response.json(pull, { status: 201 });
        }
        if (created && method === 'POST' &&
            ['/issues/12/labels', '/issues/12/assignees', '/pulls/12/requested_reviewers'].includes(suffix)) {
          const failure = await onExtra?.(suffix, data);
          if (failure) return failure;
          if (data.labels) pull.labels.push(...data.labels.map(name => ({ name })));
          if (data.assignees) pull.assignees.push(...data.assignees.map(login => ({ login })));
          if (data.reviewers) pull.requested_reviewers.push(...data.reviewers.map(login => ({ login })));
          if (data.team_reviewers) pull.requested_teams.push(...data.team_reviewers.map(slug => ({ slug })));
          return Response.json(data.labels ? pull.labels : pull);
        }
        if (created && method === 'PATCH' && suffix === '/pulls/12') {
          pull = { ...pull, ...data };
          return Response.json(pull);
        }
        if (created && method === 'PUT' && suffix === '/pulls/12/merge' && data.sha === head.sha) {
          pull = { ...pull, state: 'closed', merged: true, merge_commit_sha: 'c'.repeat(40) };
          return Response.json({ merged: true, sha: pull.merge_commit_sha });
        }
        if (created && method === 'POST' && suffix === '/issues/12/comments') {
          const id = 77 + comments.length;
          comments.push({ id, user: account, body: data.body, issue_url: apiBaseUrl + root + '/issues/12',
            html_url: url + '#issuecomment-' + id });
          pull.comments++;
          return Response.json(comments.at(-1), { status: 201 });
        }
      }
      throw new Error('unexpected GitHub request');
    } });
  f.registry.upsertCredentialProfile({ ...f.registry.getCredentialProfile('acct'),
    kind: 'keychain-token', credentialRef: 'test:bot' });
  if (repo.repoId !== primary.repoId) f.registry.upsertProjectRepository(repo);
  t.after(() => assert.ok(requests.length && requests.every(r => r.valid)));
  return { ...f, head, base, get pull() { return pull; }, repository, writes, searches, comments, url };
}

test('gh RPC re-reads base and candidate tree after asynchronous host verification and before the write', async t => {
  for (const scenario of ['base changed', 'different tree', 'same candidate']) {
    let calls = 0;
    const f = pullProvider(t, { brokerOptions: { beforeRelease: async query => {
      ++calls;
      assert.equal(query.prNumber, 12);
      assert.equal(query.baseSha, f.base.sha);
      assert.equal(query.headSha, f.head.sha);
      await Promise.resolve();
      if (scenario === 'base changed') f.base.sha = '7'.repeat(40);
      return { allowed: true, ...releaseProofs(scenario === 'different tree' ? { candidateTreeSha: '8'.repeat(40) } : {}) };
    } } });
    const result = await ghRpc(f, f.issue('release-merge'), ['pr', 'merge', '12', '--squash']);
    assert.equal(calls, 1);
    assert.equal(result.status, scenario === 'same candidate' ? 200 : 403, scenario);
    assert.equal(f.rows().length, scenario === 'same candidate' ? 1 : 0);
    assert.equal(f.writes.length, f.rows().length);
  }
});

test('gh RPC intersects structured grants, pins the requested base and keeps draft-only PRs in draft', async t => {
  const baseBranch = 'release/1.0', f = pullProvider(t, { created: false, baseBranch });
  const role = 'release-merge';
  const allowedActions = ['gh_pr_create', 'gh_pr_edit', 'gh_pr_comment', 'gh_pr_ready', 'gh_pr_merge'];
  const checks = [];
  const token = f.issue(role, {
    repoRoles: { code: {
      repoAccessRole: role, taskBranch, allowedActions,
      userOriginGrant: { role, headBranch: taskBranch, allowedActions: [...allowedActions, 'gh_pr_close'] },
      birthRepoGrant: { role, baseBranch, draftOnly: true },
      verifiedGateReceipt: { verified: true, workRef: binding.workRef, repoId: primary.repoId,
        targetRef: '12', headSha: f.head.sha },
    } },
    checkPermit: request => { checks.push(request.kind); return true; },
  });
  const rpc = (...args) => ghRpc(f, token, ['pr', ...args]);
  assert.equal((await rpc('create', '--title', 'Wrong base', '-B', 'main')).status, 403);
  assert.equal((await rpc('create', '--title', 'Ready', '--draft=false')).status, 403);
  assert.equal((await rpc('create', '--title', 'Wrong head', '--head', 'other')).status, 403);
  assert.deepEqual(f.writes, []);
  assert.equal((await rpc('create', '--title', 'Release fix')).status, 200);
  const [creation] = f.writes;
  assert.equal(creation.data.base, baseBranch);
  assert.equal(creation.data.head, taskBranch);
  assert.equal(creation.data.draft, true);
  assert.equal((await rpc('edit', '12', '--base=main')).status, 403);
  assert.equal((await rpc('ready', '12')).status, 403);
  assert.equal((await rpc('merge', '12', '--squash')).status, 403);
  assert.equal((await rpc('close', '12')).status, 403);
  f.base.ref = 'main';
  assert.equal((await rpc('edit', '12', '--title', 'Retargeted')).status, 403);
  assert.equal((await rpc('comment', '12', '--body', 'Retargeted')).status, 403);
  f.base.ref = baseBranch;
  f.pull.draft = false;
  assert.equal((await rpc('comment', '12', '--body', 'No longer a draft')).status, 403);
  f.pull.draft = true;
  assert.equal(f.writes.length, 1);
  assert.equal((await rpc('edit', '12', '--title', 'Still a draft')).status, 200);
  assert.equal((await rpc('comment', '12', '--body', 'Reviewed')).status, 200);
  assert.ok(checks.includes('gh_pr_comment'), 'the host permit sees the specific action');
  assert.deepEqual(f.rows().map(row => row.state), ['observed', 'observed', 'observed']);
  // Granting edits does not also grant commenting, closing or publishing.
  const editOnly = f.issue(role, { repoRoles: { code: { ...repoGrants(role), allowedActions: ['gh_pr_edit'] } } });
  for (const command of [['comment', '12', '-b', 'Denied'], ['close', '12'], ['ready', '12']]) {
    assert.equal((await ghRpc(f, editOnly, ['pr', ...command])).status, 403);
  }
  assert.equal(f.writes.length, 3);
});

test('gh RPC rejects disallowed actions before any PR lookup even when GitHub is unavailable', async t => {
  let calls = 0;
  const f = fixture(t, { ghExecutor: () => { calls++; throw Error('offline'); } });
  const lease = f.issue('release-merge', { repoRoles: { code: { ...repoGrants('release-merge'), taskBranch,
    allowedActions: ['gh_pr_create', 'gh_pr_ready', 'gh_pr_merge'], draftOnly: true } } });
  for (const selector of ['12', taskBranch]) {
    for (const action of ['comment', 'ready', 'merge']) {
      const args = ['pr', action, selector, ...action === 'comment' ? ['-b', 'Reviewed'] : []];
      assert.equal((await ghRpc(f, lease, args)).status, 403);
    }
  }
  assert.equal(calls, 0);
  assert.deepEqual(f.rows(), []);
});

test('gh RPC records the created PR before labels, preserves HTTP 422 and retries extras without a second PR', async t => {
  const sent = [];
  const f = pullProvider(t, { created: false, onExtra: (suffix, data) => {
    const [attempt] = f.ledger.getActiveSubmittedOperations();
    sent.push({ suffix, number: attempt?.result?.number, active: !!attempt && f.ledger.isOperationInFlight(attempt) });
    if (data.labels?.includes('bug')) return Response.json({ message: 'Invalid label' }, { status: 422 });
  } });
  const lease = f.issue('branch-write');
  const create = label => ghRpc(f, lease, ['pr', 'create', '-t', 'Fix', '--label', label]);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await create('bug');
    assert.equal(result.status, 200);
    assert.notEqual(result.code, 0);
    assert.equal(result.prNumber, 12);
    assert.equal(result.errorCode, 'PR_EXTRAS_FAILED');
    assert.match(result.stderr, /HTTP 422/);
    const row = f.rows().at(-1);
    assert.equal(row.state, 'failed');
    assert.equal(row.sendingPid, null);
    assert.match(row.errorText, /HTTP 422/);
    assert.equal(f.ledger.getOperation(row.operationId).result.number, 12);
    assert.equal(sent.length, attempt);
    await f.broker.reconcilePendingOperations();
    assert.ok(f.rows().every(record => record.state === 'failed'));
  }
  const fixed = await create('corrected');
  assert.equal(fixed.status, 200);
  assert.equal(fixed.code, 0);
  assert.equal(f.rows().at(-1).state, 'observed');
  assert.deepEqual(f.pull.labels, [{ name: 'corrected' }]);
  assert.deepEqual(f.writes.map(write => write.suffix),
    ['/pulls', '/issues/12/labels', '/issues/12/labels', '/issues/12/labels']);
  assert.deepEqual(sent, Array(3).fill({ suffix: '/issues/12/labels', number: 12, active: true }));
});

test('gh RPC completes only missing extras on the original pull as the base branch advances', async t => {
  let reject = true;
  const f = pullProvider(t, { created: false, onExtra: (_, data) => {
    if (data.assignees && reject) return Response.json({}, { status: 422 });
    // A busy base branch can move again while the extra requests run.
    if (data.reviewers) f.base.sha = 'e'.repeat(40);
  } });
  const lease = f.issue('branch-write');
  const create = () => ghRpc(f, lease, ['pr', 'create', '-t', 'Fix', '--label', 'bug',
    '--assignee', '@me', '--reviewer', 'alice']);
  const failure = await create();
  assert.equal(failure.errorCode, 'PR_EXTRAS_FAILED');
  assert.equal(failure.prNumber, 12);
  assert.match(failure.stderr, /HTTP 422/);
  const first = f.ledger.getOperation(f.rows()[0].operationId);
  assert.equal(first.state, 'failed');
  assert.equal(first.expectedAfter.baseSha, f.base.sha);
  assert.deepEqual(f.ledger.getUnresolvedOperations({ includeIncompletePulls: true }), [first]);
  reject = false;
  f.base.sha = 'd'.repeat(40);
  const resumed = await create();
  assert.equal(resumed.status, 200, resumed.stderr);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.deepEqual(f.writes.map(write => write.suffix), [
    '/pulls', '/issues/12/labels', '/issues/12/assignees', '/issues/12/assignees', '/pulls/12/requested_reviewers',
  ]);
  assert.deepEqual(f.pull.labels, [{ name: 'bug' }]);
  assert.deepEqual(f.pull.assignees, [{ login: 'bot' }]);
  assert.deepEqual(f.pull.requested_reviewers, [{ login: 'alice' }]);
  assert.equal(f.base.sha, 'e'.repeat(40));
  const completed = f.ledger.getOperation(f.rows().at(-1).operationId);
  assert.equal(completed.state, 'observed');
  assert.equal(completed.expectedAfter.number, first.result.number);
  assert.equal(completed.expectedAfter.marker, first.expectedAfter.marker);
  assert.deepEqual(f.ledger.getUnresolvedOperations({ includeIncompletePulls: true }), []);
  assert.equal(f.ledger.getOperation(first.operationId).result.status, 422);
});

test('recovery verifies a numbered extras retry after the base moved and the final save was interrupted', async t => {
  let rejected = true;
  const f = pullProvider(t, { created: false, onExtra: () => {
    if (rejected) return Response.json({}, { status: 422 });
  } });
  const lease = f.issue('branch-write');
  const retry = () => ghRpc(f, lease, ['pr', 'create', '-t', 'Fix', '--label', 'bug']);
  assert.equal((await retry()).errorCode, 'PR_EXTRAS_FAILED');
  rejected = false;
  f.base.sha = 'c'.repeat(40);
  f.db.exec(`CREATE TRIGGER interrupt_extras_save BEFORE UPDATE OF state ON external_operations
    WHEN OLD.state = 'submitted' BEGIN SELECT RAISE(ABORT, 'save interrupted'); END`);
  const interrupted = await retry();
  assert.ok(interrupted.status >= 400 || interrupted.code !== 0);
  f.db.exec('DROP TRIGGER interrupt_extras_save');
  const last = f.rows().at(-1);
  assert.equal(last.state, 'submitted');
  f.base.sha = 'e'.repeat(40);
  await f.broker.reconcilePendingOperations();
  assert.equal(f.ledger.getOperation(last.operationId).state, 'observed');
  assert.deepEqual(f.ledger.getUnresolvedOperations({ includeIncompletePulls: true }), []);
  assert.deepEqual(f.writes.map(write => write.suffix), ['/pulls', '/issues/12/labels', '/issues/12/labels']);
});

test('gh RPC never replays extras against a retargeted pull or a changed head', async t => {
  for (const [field, change] of [['base', { ref: 'release/other' }], ['head', { ref: 'sj/other' }],
    ['head', { sha: 'd'.repeat(40) }]]) {
    const f = pullProvider(t, { created: false, onExtra: () => Response.json({}, { status: 422 }) });
    const lease = f.issue('branch-write');
    const create = () => ghRpc(f, lease, ['pr', 'create', '-t', 'Fix', '--label', 'bug']);
    assert.equal((await create()).errorCode, 'PR_EXTRAS_FAILED');
    f.base.sha = 'c'.repeat(40);
    // Change the pull independently from the branch lookup endpoints.
    f.pull[field] = { ...f.pull[field], ...change };
    const retry = await create();
    assert.ok(retry.status >= 400 || retry.code !== 0);
    assert.deepEqual(f.writes.map(write => write.suffix), ['/pulls', '/issues/12/labels']);
    assert.ok(f.rows().every(row => row.state !== 'observed'));
  }
});

test('gh RPC keeps the send protected until all PR extras finish even after the number is recorded', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = pullProvider(t, { created: false, onExtra: async () => {
    started.resolve();
    await release.promise;
  } });
  const lease = f.issue('branch-write'), other = f.issue('branch-write', {
    orgId: 'lead', workRef: 'work-2', leaseId: 'other',
  });
  const create = token => ghRpc(f, token, ['pr', 'create', '-t', 'Fix', '--label', 'bug']);
  const pending = create(lease);
  try {
    await Promise.race([started.promise, pending.then(reply => assert.fail('create ended early: ' + reply.status))]);
    const [live] = f.rows();
    assert.equal(f.ledger.getOperation(live.operationId).result.number, 12);
    for (const token of [lease, other]) {
      const blocked = await create(token);
      assert.equal(blocked.status, 409);
      assert.equal(blocked.code, 'OPERATION_IN_FLIGHT');
    }
    assert.deepEqual(f.rows(), [live]);
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal((await pending).status, 200);
  assert.deepEqual(f.writes.map(write => write.suffix), ['/pulls', '/issues/12/labels']);
  assert.deepEqual(f.rows().map(row => [row.state, row.sendingPid]), [['observed', null]]);
});

test('gh RPC recovers a recorded PR after an interrupted result save and resumes only missing extras', async t => {
  for (const missing of ['labels', 'assignees', 'reviewers', null]) {
    let interrupt = true;
    const f = pullProvider(t, { created: false, onExtra: (_, data) => {
      if (interrupt && missing && data[missing]) return Response.json({}, { status: 500 });
    } });
    // Lose the final outcome, leaving the independently persisted PR number
    // intact. The observer must check every requested member before settling.
    f.db.exec(`CREATE TRIGGER interrupt_completion BEFORE UPDATE OF state ON external_operations
      WHEN OLD.state = 'submitted' BEGIN SELECT RAISE(ABORT, 'save interrupted'); END`);
    const lease = f.issue('branch-write');
    const create = () => ghRpc(f, lease, ['pr', 'create', '-t', 'Fix', '--label', 'bug',
      '--assignee', '@me', '--reviewer', 'alice,example/docs']);
    const interrupted = await create();
    assert.ok(interrupted.status >= 400 || interrupted.code !== 0);
    const [row] = f.rows();
    assert.equal(row.state, 'submitted');
    assert.equal(row.sendingPid, null);
    assert.equal(f.ledger.getOperation(row.operationId).result.number, 12);
    f.db.exec('DROP TRIGGER interrupt_completion');
    interrupt = false;
    const writes = f.writes.length;
    await f.broker.reconcilePendingOperations();
    assert.equal(f.writes.length, writes, 'recovery without a new permit must be read-only');
    assert.equal(f.ledger.getOperation(row.operationId).state, missing ? 'failed' : 'observed');
    const retry = await create();
    assert.equal(retry.status, missing ? 200 : 409);
    if (missing) assert.equal(retry.code, 0);
    const extras = ['/issues/12/labels', '/issues/12/assignees', '/pulls/12/requested_reviewers'];
    assert.deepEqual(f.writes.slice(writes).map(write => write.suffix),
      missing ? extras.slice(['labels', 'assignees', 'reviewers'].indexOf(missing)) : []);
    assert.equal(f.writes.filter(write => write.suffix === '/pulls').length, 1);
    assert.deepEqual(f.pull.labels, [{ name: 'bug' }]);
    assert.deepEqual(f.pull.assignees, [{ login: 'bot' }]);
    assert.deepEqual(f.pull.requested_reviewers, [{ login: 'alice' }]);
    assert.deepEqual(f.pull.requested_teams, [{ slug: 'docs' }]);
    assert.equal(f.rows().at(-1).state, 'observed');
  }
});

test('gh RPC uses the secondary task or bound branch for create, edit and comment and denies cross-repo writes', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  const repo = { ...primary, repoId: 'skills', alias: 'skills', slug: 'example/skills' };
  const branch = 'sj/work-1/skills', f = pullProvider(t, { repo, branch, created: false });
  const issue = overrides => f.issue(undefined, { allowedRepoIds: undefined, taskBranch, repoRoles: {
    code: { ...repoGrants('branch-write'), taskBranch },
    skills: { ...repoGrants('branch-write'), taskBranch: branch, ...overrides },
  } });
  const lease = issue();
  const rpc = (token, ...args) => ghRpc(f, token, ['-R', repo.slug, 'pr', ...args], 'code');
  assert.equal((await rpc(lease, 'create', '-t', 'Skills', '--head', taskBranch)).status, 403);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.writes, []);
  assert.equal((await rpc(lease, 'create', '-t', 'Skills')).status, 200);
  assert.equal(f.writes[0].data.head, branch);
  assert.equal(f.writes[0].data.base, 'main');
  assert.equal((await rpc(lease, 'edit', '-t', 'Updated')).status, 200);
  assert.equal((await rpc(lease, 'comment', '-b=Reviewed')).status, 200);
  assert.ok(f.searches.length >= 3 && f.searches.every(head => head === 'example:' + branch));
  assert.deepEqual(f.writes.map(write => [write.method, write.suffix]), [
    ['POST', '/pulls'], ['PATCH', '/pulls/12'], ['POST', '/issues/12/comments'],
  ]);
  assert.deepEqual(f.rows().map(row => [row.repoId, row.targetRef, row.state]), [
    [repo.repoId, branch, 'observed'], [repo.repoId, '12', 'observed'], [repo.repoId, '12', 'observed'],
  ]);
  const bound = issue({ taskBranch: 'sj/work-1/earlier', boundPrBranch: 'refs/heads/' + branch });
  assert.equal((await rpc(bound, 'comment', '-b', 'Bound')).status, 200);
  assert.equal((await rpc(bound, 'edit', taskBranch, '--title', 'Wrong branch')).status, 403);
  f.head.ref = taskBranch;
  assert.equal((await rpc(lease, 'comment', '#12', '-b', 'Wrong head')).status, 403);
  assert.equal((await rpc(lease, 'edit', '12', '-t', 'Wrong head')).status, 403);
  assert.equal(f.writes.length, 4);
  assert.equal(f.rows().length, 4);
});

test('gh RPC canonicalizes branch, #number and PR URL before hashing or inserting the comment marker', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  const branch = 'sj/JW-1/app';
  const identities = [];
  for (const selector of [branch, '12', '#12', 'https://github.com/example/code/pull/12']) {
    const f = pullProvider(t, { branch }), token = f.issue('branch-write', { taskBranch: branch, workRef: 'JW-1' });
    const args = selector === branch ? ['-b=Passed'] : ['--body', 'Passed'];
    const call = target => ghRpc(f, token, ['pr', 'comment', target, ...args]);
    assert.equal((await call(selector)).status, 200);
    const [row] = f.rows(), expected = JSON.parse(row.expectedAfterJson);
    assert.equal(row.targetRef, '12');
    assert.equal(expected.number, 12);
    assert.equal(row.state, 'observed');
    assert.match(expected.digest, /^[a-f0-9]{64}$/);
    assert.match(expected.marker, /^<!-- superjarvis:[a-f0-9]{64} -->$/);
    assert.equal(f.comments[0].body, 'Passed\n\n' + expected.marker);
    identities.push([row.idempotencyKey, expected.digest, expected.marker]);
    assert.equal((await call(selector === branch ? '12' : branch)).status, 409);
    assert.equal((await call('https://github.com/example/other/pull/12')).status, 403);
    assert.equal((await call('https://other.invalid/example/code/pull/12')).status, 403);
    assert.equal(f.writes.length, 1);
    assert.equal(f.rows().length, 1);
  }
  assert.deepEqual(identities, Array(4).fill(identities[0]));
});

test('gh RPC pins edit, ready, close and merge to one PR number before checking approval and writing', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  for (const [action, flags, method, path] of [
    ['edit', ['--title', 'Changed'], 'PATCH', '/pulls/12'],
    ['ready', [], 'POST', '/graphql'],
    ['close', [], 'PATCH', '/pulls/12'],
    ['merge', ['--squash'], 'PUT', '/pulls/12/merge'],
  ]) {
    const identities = [];
    for (const selector of [taskBranch, '12']) {
      const f = pullProvider(t, { draft: action === 'ready' });
      const proofs = releaseProofs({ headSha: f.head.sha, baseRef: f.base.ref, baseSha: f.base.sha });
      const grant = proofs.verifiedGateReceipt;
      const token = action === 'merge' ? f.issue('release-merge', proofs) : f.issue('branch-write');
      const call = (lease, target) => ghRpc(f, lease, ['pr', action, target, ...flags]);
      if (action === 'merge') {
        for (const change of [{ targetRef: '13' }, { headSha: 'd'.repeat(40) }, { baseRef: 'other' }, { baseSha: 'e'.repeat(40) }]) {
          const wrong = f.issue('release-merge', releaseProofs(change));
          assert.equal((await call(wrong, selector)).status, 403);
        }
      } else {
        f.head.ref = 'sj/other/branch';
        assert.equal((await call(token, selector)).status, 403);
        f.head.ref = taskBranch;
      }
      f.repository.permissions.push = false;
      assert.equal((await call(token, selector)).status, 403);
      f.repository.permissions.push = true;
      assert.deepEqual(f.writes, []);
      assert.deepEqual(f.rows(), []);
      const result = await call(token, selector);
      assert.equal(result.status, 200, action + ' ' + selector);
      const [row] = f.rows(), expected = JSON.parse(row.expectedAfterJson);
      assert.equal(row.state, 'observed');
      assert.equal(row.targetRef, '12');
      assert.equal(expected.number, 12);
      assert.deepEqual(f.writes.map(write => [write.method, write.suffix]), [[method, path]]);
      const { data } = f.writes[0];
      if (action === 'ready') assert.deepEqual(data.variables, { id: 'PR12' });
      if (action === 'close') assert.deepEqual(data, { state: 'closed' });
      if (action === 'merge') assert.deepEqual(data, { merge_method: 'squash', sha: grant.headSha });
      if (action === 'edit') assert.deepEqual(data, { title: 'Changed' });
      identities.push([row.idempotencyKey, expected.digest]);
    }
    assert.deepEqual(identities[0], identities[1]);
  }
});

test('gh RPC fences edits and merges on PR #7 in either direction until the other write is verified', async t => {
  for (const [priorKind, next] of [['gh_pr_edit', 'merge'], ['gh_pr_merge', 'edit']]) {
    let verified = false;
    const probes = [];
    const f = fixture(t, { probeOperation(op) {
      probes.push([op.operationId, f.calls.length]);
      return verified ? { status: 'reconciled_not_applied' } : undefined;
    } });
    // A legacy record knows only the PR number. It must still block a
    // different write kind on the same pull through another repository alias.
    const alias = f.registry.upsertProjectRepository({ ...primary, slug: 'EXAMPLE/Code', alias: 'app', repoId: 'mirror' });
    const prior = f.ledger.prepareOperation({ ...binding, kind: priorKind, repoId: alias.repoId, targetRef: '7',
      idempotencyKey: 'prior-' + priorKind, authorityRevision: 12, executionEpoch: 8,
      expectedBefore: { number: 7, applied: false }, expectedAfter: { number: 7, applied: true } });
    f.ledger.markSubmitted(prior.operationId);
    f.ledger.clearSending(prior.operationId);
    f.ledger.markUnknown(prior.operationId);
    const lease = f.issue('release-merge', releaseProofs({ targetRef: '7', headSha: 'a'.repeat(40), baseSha: 'e'.repeat(40) }));
    const submit = () => ghRpc(f, lease, next === 'merge'
      ? ['pr', 'merge', '#7', '--squash'] : ['pr', 'edit', '7', '--title', 'Corrected']);
    assert.equal((await submit()).status, 409);
    assert.equal(f.ledger.getOperation(prior.operationId).state, 'unknown');
    assert.deepEqual(f.calls, []);
    assert.equal(f.rows().length, 1);
    verified = true;
    const allowed = await submit();
    assert.equal(allowed.status, 200, allowed.stderr);
    assert.equal(allowed.code, 0);
    assert.deepEqual(probes, [[prior.operationId, 0], [prior.operationId, 0]]);
    assert.deepEqual(f.calls.map(call => call.kind), ['gh_pr_' + next]);
    assert.deepEqual(f.rows().map(row => row.state), ['not_applied', 'observed']);
  }
});

test('gh RPC resolves the actual head of a numeric merge before checking for unknown pushes', async t => {
  const branch = 'sj/work-1/app', f = pullProvider(t, { branch });
  f.base.sha = await seedRepo(f);
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'merge candidate');
  f.head.sha = await f.git(f.seed, 'rev-parse', 'HEAD');
  await f.git(f.seed, 'push', f.bare, 'HEAD:refs/heads/' + branch);
  // A legacy lease's CLI default head is unrelated to this approved PR.
  const claims = [branch, taskBranch].map(name => {
    const row = f.ledger.prepareOperation(pushIntent(name, f.base.sha, f.head.sha));
    f.ledger.markSubmitted(row.operationId);
    f.ledger.clearSending(row.operationId);
    return f.ledger.markUnknown(row.operationId);
  });
  // A second interrupted write knows the PR number only. Both independent
  // claims must be checked before GitHub can receive the merge request.
  const digest = title => createHash('sha256').update(JSON.stringify(title)).digest('hex');
  const pendingEdit = f.ledger.prepareOperation({ ...binding, kind: 'gh_pr_edit', repoId: primary.repoId,
    targetRef: '12', idempotencyKey: 'edit-12', authorityRevision: 12, executionEpoch: 8,
    expectedBefore: { number: 12, applied: false },
    expectedAfter: { number: 12, headSha: f.head.sha, action: 'edit',
      changes: [{ field: 'title', before: digest(f.pull.title), after: digest('Edited') }] } });
  f.ledger.markSubmitted(pendingEdit.operationId);
  f.ledger.clearSending(pendingEdit.operationId);
  const lease = f.issue('release-merge', releaseProofs({ headSha: f.head.sha, baseRef: f.base.ref, baseSha: f.base.sha }));
  const reply = await ghRpc(f, lease, ['pr', 'merge', '12', '--squash']);
  assert.equal(reply.status, 200, reply.stderr);
  assert.equal(reply.code, 0);
  assert.deepEqual(f.writes.map(write => write.suffix), ['/pulls/12/merge']);
  assert.equal(f.ledger.getOperation(claims[0].operationId).state, 'observed');
  assert.equal(f.ledger.getOperation(pendingEdit.operationId).state, 'not_applied');
  assert.deepEqual(f.ledger.getOperation(claims[1].operationId), claims[1]);
});

test('gh RPC refuses edits to a different PR branch before submitting the write', async t => {
  let headRef = 'another/work';
  const f = fixture(t, { prepareGh: () => ({ expectedBefore: { headRef, title: 'old' },
    expectedAfter: { headRef, title: 'new' } }) });
  const lease = f.issue('branch-write'), edit = ['pr', 'edit', '17', '-t', 'new'];
  assert.equal((await ghRpc(f, lease, edit)).status, 403);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(f.calls, []);
  headRef = taskBranch;
  assert.equal((await ghRpc(f, lease, edit)).status, 200);
  assert.equal(f.rows()[0].state, 'observed');
});

test('gh RPC preserves a pending checks table and exit code while hiding secrets on both channels', async t => {
  const f = fixture(t, { ghExecutor: () => ({ code: 8, stdout: 'build\tpending\n' + sentinel + '\n',
    stderr: 'Waiting for checks\nAuthorization: Bearer ' + sentinel + '\n' }) });
  const result = await ghRpc(f, f.issue('read-verify'), ['pr', 'checks', '17']);
  assert.equal(result.status, 200);
  assert.equal(result.code, 8);
  assert.match(result.stdout, /build\tpending/);
  assert.match(result.stderr, /Waiting for checks/);
  assert.equal(JSON.stringify(result).includes(sentinel), false);
  assert.deepEqual(f.rows(), []);
});

test('gh RPC uses an in-process handler for host credentials and checks numeric PR ownership', async t => {
  const secret = 'synthetic-credential-' + randomBytes(12).toString('hex');
  const resolved = [], handlers = [];
  let pauseOnLogin = false, live = true;
  const f = fixture(t, { ghExecutor: undefined, observeGh: undefined, secretResolver: profile => {
    if (pauseOnLogin) live = false;
    resolved.push(profile.accountLogin);
    return secret;
  }, ghHandler: ({ args, token }) => {
    handlers.push({ args, valid: token === secret });
    const [cmd, action] = args;
    const repo = { id: 42, full_name: 'example/code', permissions: { push: true, pull: true } };
    const reply = value => ({ code: 0, stdout: JSON.stringify(value) });
    if (cmd === 'api' && action === 'user') return reply({ id: 31, login: 'bot' });
    if (cmd === 'api' && action === 'repos/example/code') return reply(repo);
    if (cmd === 'api' && action === 'repos/example/code/pulls/17') {
      return reply({ number: 17, state: 'open', base: { repo, ref: 'main', sha: 'a'.repeat(40) },
        head: { repo, ref: 'somebody/else', sha: 'b'.repeat(40) } });
    }
    if (cmd === 'pr' && action === 'checks') return { code: 8, stdout: 'pending checks ' + token, stderr: 'waiting ' + token };
    throw new Error('unexpected command');
  } });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  f.registry.upsertCredentialProfile({ ...f.registry.getCredentialProfile(primary.credentialId),
    kind: 'keychain-token', credentialRef: 'test:bot' });
  const token = f.issue('branch-write');
  const pending = await ghRpc(f, token, ['pr', 'checks', '17']);
  assert.equal(pending.status, 200);
  assert.equal(pending.code, 8);
  assert.match(pending.stdout, /pending checks/);
  assert.match(pending.stderr, /waiting/);
  assert.ok(!JSON.stringify(pending).includes(secret));
  assert.ok(resolved.length && resolved.every(login => login === 'bot'));
  assert.equal((await ghRpc(f, token, ['pr', 'edit', '17', '--title', 'Blocked'])).status, 403);
  assert.deepEqual(f.rows(), []);
  pauseOnLogin = true;
  const paused = f.issue('read-verify', { checkPermit: () => live });
  assert.equal((await ghRpc(f, paused, ['pr', 'checks', '17'])).status, 403);
  assert.equal(handlers.filter(item => item.args[0] === 'pr').length, 1);
  assert.ok(handlers.every(item => item.valid && !JSON.stringify(item.args).includes(secret)));
});

test('gh RPC spawns only token-free keyring reads and authenticates inside the host fetch', async t => {
  const secret = 'cli-only-' + randomBytes(12).toString('hex'), requests = [];
  const apiBaseUrl = 'https://github-api.example.invalid/api/v3';
  const f = fixture(t, { ghExecutor: undefined, observeGh: undefined, apiBaseUrl,
    fetch: async (url, { headers, method, redirect }) => {
      requests.push({ url, method, redirect, authenticated: new Headers(headers).get('authorization') === 'Bearer ' + secret });
      if (url === apiBaseUrl + '/user') return Response.json({ id: 31, login: 'bot' });
      if (url === apiBaseUrl + '/repos/example/code/pulls/17') return Response.json({ number: 17,
        title: 'Sample ' + secret, head: { ref: taskBranch }, html_url: 'https://github.com/example/code/pull/17' });
      throw new Error('unexpected request');
    } });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  const cliPath = join(f.root, process.platform === 'win32' ? 'host-gh.cmd' : 'host-gh');
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  const script = join(f.root, 'host-gh.cjs');
  writeFileSync(cliPath, process.platform === 'win32'
    ? '@echo off\r\n"' + process.execPath.replaceAll('%', '%%') + '" "%~dp0host-gh.cjs" %*\r\n'
    : '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(script) + ' "$@"\n', { mode: 0o700 });
  const secretFile = join(f.root, 'test-keyring');
  writeFileSync(secretFile, secret, { mode: 0o600 });
  writeFileSync(script, [
    "const fs = require('node:fs');",
    "const secret = fs.readFileSync(require('node:path').join(__dirname, 'test-keyring'), 'utf8');",
    "if (Object.keys(process.env).some(k => /^(GH|GITHUB)_.*TOKEN/i.test(k))) process.exit(2);",
    "if (JSON.stringify([process.env, process.argv]).includes(secret)) process.exit(3);",
    "require('node:assert/strict').deepEqual(process.argv.slice(2), ['auth','token','--hostname','github.com','--user','bot']);",
    "console.log(secret);",
  ].join('\n'));
  f.registry.upsertCredentialProfile({ ...f.registry.getCredentialProfile(primary.credentialId), cliPath });
  const children = watchChildCredentials(t, secret);
  const result = await ghRpc(f, f.issue('read-verify'), ['pr', 'view', '17', '--json', 'title']);
  assert.equal(result.status, 200);
  assert.equal(result.code, 0);
  assert.match(JSON.parse(result.stdout).title, /^Sample /);
  assert.equal(children.length, 1);
  assert.deepEqual(requests.map(r => r.url), [apiBaseUrl + '/user', apiBaseUrl + '/repos/example/code/pulls/17']);
  assert.ok(requests.every(r => r.authenticated && r.method === 'GET' && r.redirect === 'error'));
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.deepEqual(f.rows(), []);
});

function rememberUnexpiredLease(f, leaseId) {
  const expiresAt = Date.now() + 180_000;
  f.db.exec('CREATE TABLE IF NOT EXISTS slot_leases(leaseId TEXT PRIMARY KEY, status TEXT, expiresAt INTEGER)');
  f.db.prepare("INSERT INTO slot_leases VALUES(?, 'leased', ?)").run(leaseId, expiresAt);
  return expiresAt;
}

function nextLease(f) {
  const executionEpoch = revisions.executionEpoch + 1;
  return f.issue('branch-write', { runId: 'run-next', leaseId: 'next', executionEpoch,
    checkPermit: () => ({ ...revisions, executionEpoch, notPausedOrStopped: true }) });
}

test('gh RPC retries recover only the abandoned attempt, preserve live writes and never resend an applied comment', async t => {
  for (const state of ['prepared', 'submitted-unchanged', 'submitted-applied']) {
    const probes = [];
    let live = true;
    const f = fixture(t, { prepareGh: () => { live = false; }, probeOperation: op => {
      probes.push(op.operationId);
      return { status: state === 'submitted-applied' ? 'reconciled_applied' : 'reconciled_not_applied' };
    } });
    const expiresAt = rememberUnexpiredLease(f, 'past');
    const previous = f.issue('branch-write', { leaseId: 'past', expiresAt, checkPermit: () => live });
    // Pause exactly between prepare and submit so we have the broker's own
    // canonical request, marker, operation key and frozen task identity.
    assert.equal((await ghRpc(f, previous, ['pr', 'comment', '#12', '-b=Passed'])).status, 403);
    const [row] = f.rows();
    assert.equal(row.state, 'prepared');
    assert.equal(row.leaseId, 'past');
    if (state !== 'prepared') f.ledger.markSubmitted(row.operationId);
    const unrelated = f.ledger.prepareOperation({ ...pushIntent('unrelated', 'a', 'b'), leaseId: 'other' });
    f.ledger.markSubmitted(unrelated.operationId);
    const next = nextLease(f);
    const retry = () => ghRpc(f, next, ['pr', 'comment', '12', '--body', 'Passed']);
    assert.equal((await retry()).status, 409);
    assert.deepEqual(probes, []);
    assert.deepEqual(f.calls, []);
    assert.equal(f.broker.revokeLease(previous), true);
    if (state !== 'prepared') {
      // Revoking a slot cannot cancel a write already on the wire.
      assert.equal((await retry()).status, 409);
      assert.deepEqual(probes, []);
      f.ledger.clearSending(row.operationId);
    }
    assert.ok(Date.now() < expiresAt);
    const applied = state === 'submitted-applied';
    assert.equal((await retry()).status, applied ? 409 : 200);
    assert.deepEqual(probes, state === 'prepared' ? [] : [row.operationId]);
    assert.equal(f.ledger.getOperation(unrelated.operationId).state, 'submitted');
    const attempts = f.rows().filter(r => r.idempotencyKey === row.idempotencyKey);
    assert.deepEqual(attempts.map(r => r.state), applied ? ['observed'] :
      [state === 'prepared' ? 'aborted_before_submit' : 'not_applied', 'observed']);
    assert.equal(f.calls.length, applied ? 0 : 1);
    if (!applied) {
      assert.equal(attempts[1].runId, 'run-next');
      assert.equal(attempts[1].executionEpoch, revisions.executionEpoch + 1);
      assert.equal(attempts[1].leaseId, 'next');
      assert.equal(JSON.parse(attempts[1].expectedAfterJson).marker, JSON.parse(row.expectedAfterJson).marker);
    }
  }
});

test('gh RPC recognizes an applied comment keyed by a branch selector before numeric normalization', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  const f = pullProvider(t);
  rememberUnexpiredLease(f, 'past');
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  // Legacy senders changed the selector to a number after deriving this
  // digest. The persisted target was numeric but the request still named a branch.
  const digest = hash(['pr', 'comment', taskBranch, '--body=Passed', '-R', primary.slug]);
  const marker = '<!-- superjarvis:' + hash([binding.workRef, primary.repoId, digest]) + ' -->';
  const facts = { action: 'comment', slug: primary.slug, credentialId: primary.credentialId, targetRef: taskBranch,
    accountId: 31, repositoryId: f.repository.id, number: 12, headRef: taskBranch, headSha: f.head.sha,
    base: 'main', baseSha: 'a'.repeat(40), digest, marker };
  const legacy = f.ledger.prepareOperation({ ...binding, ...revisions, leaseId: 'past', repoId: primary.repoId,
    kind: 'gh_pr_edit', targetRef: '12', authorityRevision: revisions.repoGrantRevision,
    idempotencyKey: hash([binding.orgId, binding.workRef, primary.repoId, 'gh_pr_edit', '12', digest]),
    expectedBefore: { ...facts, applied: false }, expectedAfter: { ...facts, applied: true } });
  f.ledger.markSubmitted(legacy.operationId);
  f.ledger.clearSending(legacy.operationId);
  f.comments.push({ id: 67, user: { id: 31 }, issue_url: 'https://api.example.invalid/repos/example/code/issues/12',
    body: 'Passed\n\n' + marker });
  const lease = nextLease(f);
  const comment = body => ghRpc(f, lease, ['pr', 'comment', '12', '--body', body]);
  assert.equal((await comment('Passed')).status, 409);
  assert.equal(f.ledger.getOperation(legacy.operationId).state, 'observed');
  assert.equal((await comment('Passed')).status, 409);
  assert.equal(f.rows().length, 1);
  assert.deepEqual(f.writes, []);
  assert.equal((await comment('Different message')).status, 200);
  assert.equal(f.writes.length, 1);
  assert.equal(f.comments.length, 2);
});

test('gh RPC recovery verifies drafts, merges, comments and releases without replaying any write', async t => {
  const slug = primary.slug, root = 'repos/' + slug;
  const account = { id: 31, login: 'bot' }, repository = { id: 42, full_name: slug, permissions: { push: true, pull: true } };
  const marker = '<!-- superjarvis:' + '1'.repeat(64) + ' -->';
  const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40);
  const base = { ref: 'main', sha: baseSha, repo: repository };
  const head = { ref: taskBranch, sha: headSha, repo: repository };
  const draft = { number: 12, state: 'open', merged: false, merge_commit_sha: null, user: account,
    base, head, body: 'Details\n\n' + marker, draft: true, html_url: 'https://github.com/' + slug + '/pull/12' };
  const merged = { ...draft, number: 13, head: { ...head, ref: taskBranch + '-merge' }, draft: false, state: 'closed', merged: true,
    html_url: 'https://github.com/' + slug + '/pull/13', merge_commit_sha: 'c'.repeat(40) };
  const open = { ...draft, number: 14, head: { ...head, ref: taskBranch + '-open' },
    draft: false, body: '', html_url: 'https://github.com/' + slug + '/pull/14' };
  const commentMarker = marker.replaceAll('1', '2'), releaseMarker = marker.replaceAll('1', '3');
  const commented = { ...open, number: 16, head: { ...head, ref: taskBranch + '-comment' },
    html_url: 'https://github.com/' + slug + '/pull/16' };
  const comment = { id: 77, user: account, issue_url: 'https://api.github.com/' + root + '/issues/16',
    body: 'Reviewed\n' + commentMarker };
  const release = { id: 88, tag_name: 'v1', target_commitish: headSha, author: account, body: 'Ready\n' + releaseMarker };
  const replies = new Map([
    ['user', account], [root, repository], [root + '/pulls', [draft]], [root + '/pulls/12', draft],
    [root + '/pulls/13', merged], [root + '/pulls/14', open],
    [root + '/pulls/16', commented], [root + '/issues/16/comments', [comment]], [root + '/releases', [release]],
    [root + '/branches/main', { name: 'main', commit: { sha: baseSha } }],
    [root + '/branches/' + taskBranch, { name: taskBranch, commit: { sha: headSha } }],
  ]);
  const calls = [];
  const f = fixture(t, { observeGh: undefined, ghExecutor: ({ args, kind }) => {
    calls.push({ args, kind });
    const reply = replies.get(decodeURIComponent(args[1].split('?')[0]));
    if (!reply) throw Error('Unexpected GitHub read');
    return { code: 0, stdout: JSON.stringify(reply) };
  } });
  function prepare(kind, targetRef, details) {
    const facts = { slug, targetRef, credentialId: primary.credentialId, accountId: account.id,
      repositoryId: repository.id, headSha, baseSha, ...details };
    return f.ledger.prepareOperation({ ...binding, ...revisions, authorityRevision: revisions.capabilityRevision,
      repoId: primary.repoId, kind, targetRef, leaseId: 'expired',
      idempotencyKey: 'recovery-' + targetRef, expectedBefore: { ...facts, applied: false },
      expectedAfter: { ...facts, applied: true } }).operationId;
  }
  const created = prepare('gh_pr_create', taskBranch, { action: 'create', marker, head: taskBranch, base: 'main', draft: true });
  f.ledger.markSubmitted(created);
  f.ledger.recordReportedPull(created, draft.number);
  const applied = prepare('gh_pr_merge', '13', { action: 'merge', number: 13, headRef: merged.head.ref });
  const unchanged = prepare('gh_pr_merge', '14', { action: 'merge', number: 14, headRef: open.head.ref });
  const posted = prepare('gh_pr_edit', '16', { action: 'comment', number: 16, marker: commentMarker, headRef: commented.head.ref });
  const published = prepare('gh_release', 'v1', { action: 'release', tag: 'v1', marker: releaseMarker });
  const missing = taskBranch + '-missing';
  const unsent = prepare('gh_pr_create', missing, { action: 'create', marker: marker.replaceAll('1', '4'),
    head: missing, base: 'main', draft: true });
  replies.set(root + '/branches/' + missing, { name: missing, commit: { sha: headSha } });
  replies.set(root + '/commits/' + headSha + '/pulls', []);
  for (const id of [applied, unchanged, posted, published, unsent]) f.ledger.markSubmitted(id);
  f.ledger.clearSending([created, applied, unchanged, posted, published, unsent]);
  const stale = prepare('gh_pr_merge', '15', { action: 'merge', number: 15 });
  await f.broker.reconcilePendingOperations({ activeLeaseIds: [] });
  assert.deepEqual([created, applied, posted, published, unchanged, stale].map(id => f.ledger.getOperation(id).state),
    ['observed', 'observed', 'observed', 'observed', 'not_applied', 'aborted_before_submit']);
  assert.equal(f.ledger.getOperation(unsent).state, 'not_applied');
  assert.ok(calls.some(call => call.args[1].startsWith(root + '/commits/' + headSha + '/pulls?')));
  for (const path of ['pulls/13', 'pulls/14', 'issues/16/comments', 'releases']) {
    assert.ok(calls.some(call => call.args[1].split('?')[0] === root + '/' + path));
  }
  for (const { args, kind } of calls) {
    assert.equal(kind, 'gh_read');
    assert.equal(args[0], 'api');
    assert.equal(args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET', 'GET');
    assert.ok(!args.includes('15') && !args[1].endsWith('/15'));
  }
  const count = calls.length;
  await f.broker.reconcilePendingOperations({ activeLeaseIds: [] });
  assert.equal(calls.length, count);
});

// Use Node's HTTP/1.1 client and server over paired in-memory streams. This
// exercises HTTP framing without needing a listening socket or altering listen.
async function receiveRequest(server, token, bytes, compressed = false, repoId = 'code') {
  const [client, socket] = duplexPair();
  const port = 43210;
  Object.assign(socket, { localAddress: '127.0.0.1', localPort: port });
  server.emit('connection', socket);
  try {
    const req = request({ hostname: '127.0.0.1', port, method: 'POST', path: '/git/' + repoId + '.git/git-receive-pack',
      createConnection: () => client, headers: {
        Authorization: 'Basic ' + Buffer.from('worker:' + token).toString('base64'),
        'Content-Type': 'application/x-git-receive-pack-request', Connection: 'close',
        'Transfer-Encoding': 'chunked', Expect: '100-continue',
        ...(compressed ? { 'Content-Encoding': 'gzip' } : {}),
      } });
    const response = once(req, 'response');
    let continued = false;
    req.once('continue', () => {
      continued = true;
      const body = compressed ? gzipSync(bytes) : bytes;
      req.write(body.subarray(0, 2)); // split inside the pkt-line or gzip header
      for (let i = 2; i < body.length; i += 8191) req.write(body.subarray(i, i + 8191));
      req.end();
    });
    const [res] = await response;
    assert.ok(continued);
    assert.equal(res.headers['content-type'], 'application/x-git-receive-pack-result');
    return { status: res.statusCode, errorCode: res.headers['x-superjarvis-error-code'], body: await buffer(res) };
  } finally { client.destroy(); socket.destroy(); }
}

// send-pack wraps the entire HTTP request in an extra pkt-line stream for
// remote-curl. Remove only that outer framing, leaving Git's commands and pack.
async function readRpc(stream) {
  const frames = [];
  let pending = Buffer.alloc(0);
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const size = parseInt(pending.toString('ascii', 0, 4), 16);
      if (size === 0) return Buffer.concat(frames);
      assert.ok(size > 4 && size <= 65520);
      if (pending.length < size) break;
      frames.push(pending.subarray(4, size));
      pending = pending.subarray(size);
    }
  }
  assert.fail('git send-pack ended before the RPC flush');
}

test('wire: real multi-ref send-pack through chunked HTTP, gzip, policy and the write ledger', async t => {
  const f = fixture(t), base = await seedRepo(f);
  const feature = 'refs/heads/feat/test', task = 'refs/heads/' + taskBranch;
  await f.git(f.seed, 'push', f.bare, 'HEAD:' + feature);
  // A configured hook would reject every subsequent push if the broker
  // inherited upstream hooks instead of using its own empty directory.
  writeFileSync(join(f.root, 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await f.git(f.bare, 'config', 'core.hooksPath', f.root);
  const server = f.broker.createHttpServer(), token = f.issue('branch-write');
  const send = (body, gzip) => receiveRequest(server, token, body, gzip);
  let prior = base;
  for (const gzip of [false, true]) {
    writeFileSync(join(f.seed, 'payload.bin'), randomBytes(256 * 1024));
    await f.git(f.seed, 'add', 'payload.bin');
    await f.git(f.seed, 'commit', '-m', 'multi-ref ' + gzip);
    const tip = await f.git(f.seed, 'rev-parse', 'HEAD');
    const opts = { cwd: f.seed, env: f.env, windowsHide: true, timeout: 30_000 };
    const ad = execFileSync('git', ['receive-pack', '--stateless-rpc', '--advertise-refs', f.bare], opts);
    const child = spawn('git', ['send-pack', '--stateless-rpc', '--thin', ...(gzip ? ['--atomic'] : []),
      f.bare, 'HEAD:' + feature, 'HEAD:' + task], opts);
    const closed = once(child, 'close'), stderr = buffer(child.stderr);
    try {
      child.stdin.write(ad);
      const body = await readRpc(child.stdout);
      child.stdout.resume();
      const split = body.indexOf('0000PACK');
      assert.ok(split > 0 && body.length - split > 65536);
      const commands = body.subarray(0, split).toString();
      assert.ok(commands.includes(prior + ' ' + tip + ' ' + feature + '\0'));
      assert.equal(commands.split('\0').length, 2);
      assert.equal(/\batomic\b/.test(commands), gzip);
      assert.ok(commands.trimEnd().endsWith((gzip ? prior : '0'.repeat(tip.length)) + ' ' + tip + ' ' + task));
      const original = await f.refs(), count = f.rows().length;
      const probe = await send(Buffer.from('0000'));
      assert.equal(probe.status, 200);
      assert.equal(probe.body.length, 0);
      assert.equal((await send(body.subarray(0, 4))).status, 400);
      // A protected second ref must reject both commands before either is sent.
      const forbidden = Buffer.from(body);
      forbidden.write('refs/heads/release/test'.padEnd(task.length, 'x'), commands.indexOf(task));
      assert.equal((await send(forbidden, gzip)).status, 403);
      assert.equal(await f.refs(), original);
      assert.equal(f.rows().length, count);
      // Exercise the optional LF on the second command too. Keep the first
      // request byte-for-byte as emitted by send-pack.
      let upload = body;
      if (gzip && !commands.endsWith('\n')) {
        const second = parseInt(commands.slice(0, 4), 16);
        const length = (split - second + 1).toString(16).padStart(4, '0');
        upload = Buffer.concat([body.subarray(0, second), Buffer.from(length),
          body.subarray(second + 4, split), Buffer.from('\n'), body.subarray(split)]);
      }
      const result = await send(upload, gzip);
      assert.equal(result.status, 200, result.body.toString());
      child.stdin.end(result.body);
      const [code] = await closed;
      assert.equal(code, 0, (await stderr).toString());
      assert.equal(await f.ref(feature), tip);
      assert.equal(await f.ref(task), tip);
      const rows = f.rows().slice(count);
      assert.deepEqual(rows.map(row => [row.targetRef, row.state]), [[feature, 'observed'], [task, 'observed']]);
      for (const row of rows) {
        assert.equal(JSON.parse(row.expectedAfterJson).headSha, tip);
        assert.equal(row.refOutcome, 'succeeded');
        assert.equal(JSON.parse(row.refDetailsJson).atomic, gzip);
      }
      assert.deepEqual(f.ledger.getActiveSubmittedOperations(), []);
      prior = tip;
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
    }
  }
});

function pushBody(updates, pack, capabilities = 'report-status-v2') {
  const lines = updates.map(([oldOid, newOid, ref], index) => {
    const caps = !index && capabilities ? '\0 ' + capabilities : '';
    const line = oldOid + ' ' + newOid + ' ' + ref + caps + '\n';
    return (4 + Buffer.byteLength(line)).toString(16).padStart(4, '0') + line;
  });
  return Buffer.concat([Buffer.from(lines.join('') + '0000'), pack]);
}

function packObjects(f, revisions = '') {
  return execFileSync('git', ['pack-objects', '--stdout', '--thin', '--revs'], {
    cwd: f.seed, env: f.env, input: revisions, windowsHide: true, timeout: 30_000,
  });
}

test('wire: a protected branch requires both approvals for its exact old tip, new commit and actual Git tree', async t => {
  const f = fixture(t), baseSha = await seedRepo(f);
  writeFileSync(join(f.seed, 'sample.txt'), 'approved change\n');
  await f.git(f.seed, 'commit', '-am', 'candidate');
  const headSha = await f.git(f.seed, 'rev-parse', 'HEAD');
  const candidateTreeSha = await f.git(f.seed, 'rev-parse', 'HEAD^{tree}');
  const targetRef = 'refs/heads/main', server = f.broker.createHttpServer();
  const candidate = { targetRef, headSha, baseSha, candidateTreeSha };
  const proofs = releaseProofs(candidate);
  const body = pushBody([[baseSha, headSha, targetRef]], packObjects(f, 'HEAD\n^' + baseSha + '\n'));
  const send = grants => receiveRequest(server, f.issue('release-merge', grants), body);
  for (const invalid of [{ humanReleaseGrant: proofs.humanReleaseGrant }, { verifiedGateReceipt: proofs.verifiedGateReceipt },
    releaseProofs({ ...candidate, candidateTreeSha: 'b'.repeat(40) }), releaseProofs({ ...candidate, baseSha: 'e'.repeat(40) })])
    assert.equal((await send(invalid)).status, 403);
  assert.equal(await f.ref(targetRef), baseSha);
  assert.deepEqual(f.rows(), []);
  assert.equal((await send(proofs)).status, 200);
  assert.equal(await f.ref(targetRef), headSha);
  assert.equal(f.rows().at(-1).state, 'observed');
});

function statelessGit(f, service, advertise, body, allowRefused = false) {
  assert.ok(['git-upload-pack', 'git-receive-pack'].includes(service));
  const rules = allowRefused ? [] : ['-c', 'receive.hideRefs=refs/heads/refused'];
  const args = [...rules, service.slice(4), '--stateless-rpc'];
  if (advertise) args.push('--advertise-refs');
  return execFileSync('git', [...args, '.'], {
    cwd: f.bare, env: f.env, input: body, stdio: 'pipe', windowsHide: true, timeout: 30_000,
  });
}

// The transport exposes only Git protocol bytes. In particular the broker
// cannot look up missing objects directly on the provider's filesystem.
function wireProvider(t, options = {}) {
  const packets = [], reports = [];
  const f = fixture(t, { localUpstream: null, ...options, upstream({ service, advertise, body }) {
    const bytes = statelessGit(f, service, advertise, body, options.allowRefused);
    if (!advertise && service === 'git-upload-pack') packets.push(body);
    if (!advertise && service === 'git-receive-pack') {
      reports.push(bytes);
      if (options.emptyReply) return Buffer.alloc(0);
    }
    return bytes;
  } });
  const server = f.broker.createHttpServer(), token = f.issue('branch-write');
  const send = (bytes, lease = token) => receiveRequest(server, lease, bytes);
  return { ...f, send, packets, reports };
}

test('wire: Git HTTPS carries only host credentials upstream and rejects a reflected secret', async t => {
  const resolved = [], requests = [];
  const f = fixture(t, { localUpstream: null, fetch: (url, options) => upstream(url, options), secretResolver(profile) {
    resolved.push([profile.kind, profile.accountLogin]);
    return sentinel;
  } });
  const base = await seedRepo(f), ref = 'refs/heads/feat/https';
  await f.git(f.seed, 'push', f.bare, 'HEAD:' + ref);
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'fast-forward over authenticated HTTP');
  const tip = await f.git(f.seed, 'rev-parse', 'HEAD');
  f.registry.upsertCredentialProfile({ ...f.registry.getCredentialProfile('acct'), kind: 'dpapi-token',
    credentialRef: 'AQIDBA==' });
  const token = f.issue('branch-write'), server = f.broker.createHttpServer();
  const auth = 'Basic ' + Buffer.from('x-access-token:' + sentinel).toString('base64');
  let reflect = false;
  // Only the provider network call is offline. The HTTP endpoint, credential
  // lookup, real pack processing and before/after observations all run.
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  const children = watchChildCredentials(t, sentinel);
  async function upstream(url, { method, headers, body, redirect }) {
    const h = new Headers(headers), target = new URL(url);
    const advertise = method === 'GET';
    const service = advertise ? target.searchParams.get('service') : target.pathname.split('/').at(-1);
    const wireHeaders = JSON.stringify([...h]);
    requests.push({ url: String(url), method, redirect, authenticated: h.get('authorization') === auth,
      leaked: [token, Buffer.from('worker:' + token).toString('base64')].some(value => wireHeaders.includes(value)) });
    const bytes = reflect ? Buffer.from(sentinel) : statelessGit(f, service, advertise, body);
    return new Response(bytes, { headers: { 'content-type': h.get('accept') } });
  }
  const body = pushBody([[base, tip, ref]], packObjects(f, tip + '\n^' + base + '\n'));
  const result = await receiveRequest(server, token, body);
  assert.equal(result.status, 200);
  assert.ok(children.some(child => child.git), 'the broker must inspect the fast-forward with real Git');
  assert.equal(await f.ref(ref), tip);
  const root = 'https://github.com/' + primary.slug + '.git/';
  const list = root + 'info/refs?service=git-upload-pack';
  assert.deepEqual(requests.map(r => [r.method, r.url]),
    [['GET', list], ['POST', root + 'git-upload-pack'], ['POST', root + 'git-receive-pack'], ['GET', list]]);
  assert.ok(requests.every(r => r.authenticated && !r.leaked && r.redirect === 'error'));
  assert.deepEqual(resolved, [['dpapi-token', 'bot']]);
  reflect = true;
  const retry = pushBody([['0'.repeat(base.length), base, ref + '-other']], packObjects(f));
  const rejected = await receiveRequest(server, token, retry);
  assert.equal(rejected.status, 502);
  for (const secret of [sentinel, token, auth]) {
    assert.ok(!result.body.includes(secret) && !rejected.body.includes(secret));
    assert.ok(!JSON.stringify(f.rows()).includes(secret));
  }
  assert.equal(f.rows().length, 1);
});

test('wire: an unexpired dead sender is checked against Git before accepting the same push again', async t => {
  const f = fixture(t), base = await seedRepo(f);
  const target = 'refs/heads/feat/resume', server = f.broker.createHttpServer();
  const body = pushBody([['0'.repeat(base.length), base, target]], packObjects(f));
  const expiresAt = rememberUnexpiredLease(f, 'past');
  const previous = f.issue('branch-write', { leaseId: 'past', expiresAt,
    checkPermit: () => f.rows().every(r => r.state !== 'prepared') });
  assert.equal((await receiveRequest(server, previous, body)).status, 403);
  const [row] = f.rows();
  assert.equal(row.state, 'prepared');
  f.ledger.markSubmitted(row.operationId);
  f.ledger.clearSending(row.operationId);
  await assert.rejects(f.ref(target));
  f.broker.revokeLease(previous);
  assert.ok(expiresAt > Date.now());
  const result = await receiveRequest(server, nextLease(f), body);
  assert.equal(result.status, 200, result.body.toString());
  assert.equal(await f.ref(target), base);
  assert.deepEqual(f.rows().map(r => [r.idempotencyKey, r.state]), [
    [row.idempotencyKey, 'not_applied'], [row.idempotencyKey, 'observed'],
  ]);
});

test('wire: the same lease can reprepare an identical push interrupted at the final permit check', async t => {
  const f = fixture(t), base = await seedRepo(f), server = f.broker.createHttpServer();
  const target = 'refs/heads/feat/retry';
  const body = pushBody([['0'.repeat(base.length), base, target]], packObjects(f));
  let pause = true;
  const lease = f.issue('branch-write', { leaseId: 'current',
    checkPermit: () => !pause || !f.rows().some(row => row.state === 'prepared') });
  assert.equal((await receiveRequest(server, lease, body)).status, 403);
  const [prepared] = f.rows();
  assert.equal(prepared.state, 'prepared');
  assert.equal(prepared.sendingPid, null);
  pause = false;
  assert.equal((await receiveRequest(server, lease, body)).status, 200);
  assert.deepEqual(f.rows().map(op => [op.leaseId, op.idempotencyKey, op.state]), [
    ['current', prepared.idempotencyKey, 'aborted_before_submit'],
    ['current', prepared.idempotencyKey, 'observed'],
  ]);
  assert.equal(await f.ref(target), base);
});

test('wire: same-lease retry probes a finished send immediately, including a failed result save', async t => {
  for (const scenario of ['unsent', 'applied', 'lost-save']) {
    let sends = 0;
    const f = fixture(t, { localUpstream: null, upstream({ service, advertise, body }) {
      if (service === 'git-receive-pack' && !advertise && ++sends === 1) {
        if (scenario === 'applied') statelessGit(f, service, advertise, body);
        throw new Error('connection interrupted');
      }
      return statelessGit(f, service, advertise, body);
    } });
    const base = await seedRepo(f), target = 'refs/heads/feat/recover';
    const lease = f.issue('branch-write', { leaseId: 'current', expiresAt: rememberUnexpiredLease(f, 'current') });
    const body = pushBody([['0'.repeat(base.length), base, target]], packObjects(f));
    const server = f.broker.createHttpServer();
    if (scenario === 'lost-save') f.db.exec(`CREATE TRIGGER interrupt_unknown BEFORE UPDATE OF state ON external_operations
      WHEN NEW.state = 'unknown' BEGIN SELECT RAISE(ABORT, 'save interrupted'); END`);
    const interrupted = await receiveRequest(server, lease, body);
    assert.ok(interrupted.status >= 400);
    const [op] = f.rows();
    assert.equal(op.leaseId, 'current');
    assert.equal(op.state, scenario === 'lost-save' ? 'submitted' : 'unknown');
    assert.deepEqual([op.sendingPid, op.sendingStartedAt, op.sendingUntil], [null, null, null]);
    assert.equal(f.ledger.isOperationInFlight(op), false);
    if (scenario === 'lost-save') f.db.exec('DROP TRIGGER interrupt_unknown');
    const retry = await receiveRequest(server, lease, body);
    const applied = scenario === 'applied';
    assert.equal(retry.status, applied ? 409 : 200, retry.body.toString());
    assert.equal(sends, applied ? 1 : 2);
    assert.deepEqual(f.rows().map(row => row.state), applied ? ['observed'] : ['not_applied', 'observed']);
    assert.ok(f.rows().every(row => row.sendingPid === null && row.idempotencyKey === op.idempotencyKey));
    assert.equal(await f.ref(target), base);
  }
});

test('wire: an active send in another department returns 409 across independent SQLite connections without probing', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = fixture(t, { orgId: 'dev', localUpstream: null, async upstream({ service, advertise, body }) {
    if (service === 'git-receive-pack' && !advertise) {
      started.resolve();
      await release.promise;
    }
    return statelessGit(f, service, advertise, body);
  } });
  const base = await seedRepo(f), target = 'refs/heads/feat/shared';
  const body = pushBody([['0'.repeat(base.length), base, target]], packObjects(f));
  const peer = new DatabaseSync(f.dbPath), ledger = new ExternalOperationLedger(peer), probes = [];
  const other = new HostRepoBroker({ orgId: 'lead', registry: new RepoRegistry(peer), ledger,
    orgTreeNodes: tree, localUpstream: f.bare, probeOperation(op) {
      probes.push(op.operationId);
      return { status: 'conflict' };
    } });
  const lease = other.issueLease({ ...binding, ...revisions, ...repoGrants('branch-write'),
    orgId: 'lead', workRef: 'work-2', leaseId: 'other', allowedRepoIds: ['code'],
    expiresAt: Date.now() + 180_000, checkPermit: () => true });
  const first = f.issue('branch-write', { leaseId: 'sending' });
  const pending = receiveRequest(f.broker.createHttpServer(), first, body);
  try {
    await Promise.race([started.promise, pending.then(result => assert.fail('send ended early: ' + result.status))]);
    const [live] = f.rows();
    assert.equal(live.state, 'submitted');
    assert.equal(live.sendingPid, process.pid);
    assert.equal(ledger.inFlightOpIds.size, 0);
    assert.equal(ledger.isOperationInFlight(live), true);
    assert.equal(f.broker.revokeLease(first), true);
    await other.reconcilePendingOperations({ activeLeaseIds: [] });
    const result = await receiveRequest(other.createHttpServer(), lease, body);
    assert.equal(result.status, 409);
    assert.equal(result.errorCode, 'OPERATION_IN_FLIGHT');
    assert.match(result.body.toString(), /另一个部门正在向同一分支提交操作，请稍后重试。/);
    assert.deepEqual(probes, []);
    assert.deepEqual(f.rows(), [live]);
  } finally {
    release.resolve();
    await pending;
    await other.close();
    peer.close();
  }
  assert.equal((await pending).status, 200);
  assert.equal(await f.ref(target), base);
  assert.deepEqual(f.rows().map(row => [row.state, row.sendingPid]), [['observed', null]]);
});

test('cross-department recovery waits for the original credential and chooses the sending organization’s registry', async t => {
  const requests = [];
  const f = fixture(t, { orgId: 'lead', localUpstream: null, upstream(request) { requests.push(request); } });
  const intent = pushIntent('feat/other', await seedRepo(f), 'b'.repeat(40));
  await f.git(f.seed, 'push', f.bare, 'HEAD:' + intent.targetRef);
  const facts = { slug: primary.slug, credentialId: 'dev-only' };
  const { operationId } = f.ledger.prepareOperation({ ...intent, orgId: 'dev', leaseId: 'expired',
    expectedBefore: { ...intent.expectedBefore, ...facts }, expectedAfter: { ...intent.expectedAfter, ...facts } });
  f.ledger.markSubmitted(operationId);
  f.ledger.clearSending(operationId);
  await f.broker.reconcilePendingOperations({ activeLeaseIds: [] });
  await f.broker.reconcilePendingOperations({ orgId: 'dev' });
  assert.equal(f.ledger.getOperation(operationId).state, 'submitted');
  assert.deepEqual(requests, []);
  const selected = [], accounts = [];
  const db = new DatabaseSync(':memory:'), owner = new RepoRegistry(db);
  owner.upsertCredentialProfile({ ...f.registry.getCredentialProfile('acct'), id: facts.credentialId,
    accountLogin: 'original-owner' });
  owner.upsertProjectRepository({ ...primary, credentialId: facts.credentialId });
  const observer = new HostRepoBroker({ ledger: f.ledger, registry: f.registry,
    registryFor(orgId) { selected.push(orgId); return orgId === 'dev' ? owner : f.registry; },
    resolveToken(repo, profile, context) {
      accounts.push([repo.credentialId, profile.accountLogin, context.orgId]);
      return sentinel;
    },
    fetch: async (_, options) => new Response(statelessGit(f, 'git-upload-pack', true), {
      headers: { 'content-type': new Headers(options.headers).get('accept') },
    }),
  });
  try {
    await observer.reconcilePendingOperations();
    assert.deepEqual(selected, ['dev']);
    assert.deepEqual(accounts, [[facts.credentialId, 'original-owner', 'dev']]);
    assert.equal(f.ledger.getOperation(operationId).state, 'not_applied');
  } finally {
    await observer.close();
    db.close();
  }
});

test('wire: gh pr create verifies an unknown Git push to sj/JW-1/app through a different repository alias', async t => {
  const branch = 'sj/JW-1/app', ref = 'refs/heads/' + branch;
  const transport = [];
  const f = pullProvider(t, { branch, created: false, brokerOptions: {
    localUpstream: null,
    upstream({ repo, service, advertise, body }) {
      transport.push([repo.repoId, service, advertise]);
      const bytes = statelessGit(f, service, advertise, body);
      if (service === 'git-receive-pack' && !advertise) throw Error('lost push response');
      return bytes;
    },
  } });
  f.base.sha = await seedRepo(f);
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'candidate');
  f.head.sha = await f.git(f.seed, 'rev-parse', 'HEAD');
  const alias = f.registry.upsertProjectRepository({ ...primary, slug: 'EXAMPLE/Code', alias: 'app', repoId: 'mirror' });
  const lease = f.issue('branch-write', { workRef: 'JW-1', taskBranch: branch,
    allowedRepoIds: [primary.repoId, alias.repoId] });
  const body = pushBody([['0'.repeat(f.head.sha.length), f.head.sha, ref]], packObjects(f, 'HEAD\n^' + f.base.sha + '\n'));
  const lost = await receiveRequest(f.broker.createHttpServer(), lease, body, false, alias.repoId);
  assert.equal(lost.status, 502);
  assert.equal(await f.ref(ref), f.head.sha);
  const [push] = f.rows();
  assert.equal(push.state, 'unknown');
  const unrelated = f.ledger.prepareOperation(pushIntent('other', f.base.sha, f.head.sha));
  f.ledger.markSubmitted(unrelated.operationId);
  f.ledger.clearSending(unrelated.operationId);
  f.ledger.markUnknown(unrelated.operationId);
  const before = transport.length;
  const result = await ghRpc(f, lease, ['pr', 'create', '-t', 'Candidate'], primary.repoId);
  assert.equal(result.status, 200, result.stderr);
  assert.equal(result.code, 0);
  assert.deepEqual(transport.slice(before), [[alias.repoId, 'git-upload-pack', true]]);
  assert.deepEqual(f.writes.map(write => [write.suffix, write.data.head]), [['/pulls', branch]]);
  assert.deepEqual(f.rows().map(row => [row.kind, row.state]), [
    ['git_push', 'observed'], ['git_push', 'unknown'], ['gh_pr_create', 'observed'],
  ]);
});

test('wire: cross-department push probes an unknown alias using the original owner’s registry', async t => {
  const selected = [], requests = [];
  const db = new DatabaseSync(':memory:'), owner = new RepoRegistry(db);
  t.after(() => db.close());
  const f = fixture(t, { orgId: 'lead', localUpstream: null,
    resolveRegistry(orgId) {
      selected.push(orgId);
      return orgId === 'dev' ? owner : f.registry;
    },
    upstream({ repo, orgId, service, advertise, body }) {
      requests.push([orgId, repo.repoId, repo.credentialId, service, advertise]);
      return statelessGit(f, service, advertise, body);
    },
  });
  const base = await seedRepo(f);
  const alias = f.registry.upsertProjectRepository({ ...primary, repoId: 'mirror', alias: 'app', slug: 'Example/CODE' });
  owner.upsertCredentialProfile({ ...f.registry.getCredentialProfile('acct'), id: 'original', accountLogin: 'dev-only' });
  owner.upsertProjectRepository({ ...alias, credentialId: 'original', isDefault: true });
  const intent = pushIntent('sj/JW-1/app', null, base);
  const facts = { credentialId: 'original', slug: alias.slug, baseSha: base };
  const prior = f.ledger.prepareOperation({ ...intent, repoId: alias.repoId,
    expectedBefore: { ...facts, headSha: null }, expectedAfter: { ...facts, headSha: base } });
  f.ledger.markSubmitted(prior.operationId);
  f.ledger.clearSending(prior.operationId);
  f.ledger.markUnknown(prior.operationId);
  const lease = f.issue('branch-write', { orgId: 'lead', workRef: 'JW-1', taskBranch: 'sj/JW-1/app' });
  const body = pushBody([['0'.repeat(base.length), base, intent.targetRef]], packObjects(f));
  const retry = await receiveRequest(f.broker.createHttpServer(), lease, body);
  assert.equal(retry.status, 200, retry.body.toString());
  assert.deepEqual(selected, ['dev']);
  assert.deepEqual(requests[0], ['dev', 'mirror', 'original', 'git-upload-pack', true]);
  assert.deepEqual(requests.filter(([, , , service]) => service === 'git-receive-pack'),
    [['lead', 'code', 'acct', 'git-receive-pack', false]]);
  assert.deepEqual(f.rows().map(row => [row.orgId, row.state]), [['dev', 'not_applied'], ['lead', 'observed']]);
  assert.equal(await f.ref(intent.targetRef), base);
});

test('wire: a second department can verify a finished send with the same authorized account', async t => {
  const f = fixture(t, { orgId: 'lead' });
  const base = await seedRepo(f);
  const intent = pushIntent('feat/shared-account', null, base);
  const facts = { credentialId: primary.credentialId, slug: primary.slug, baseSha: base };
  const sent = f.ledger.prepareOperation({ ...intent, expectedBefore: { ...facts, headSha: null },
    expectedAfter: { ...facts, headSha: base } });
  f.ledger.markSubmitted(sent.operationId);
  f.ledger.clearSending(sent.operationId);
  f.ledger.markUnknown(sent.operationId);
  const lease = f.issue('branch-write', { orgId: 'lead', workRef: 'work-2', leaseId: 'second' });
  const body = pushBody([['0'.repeat(base.length), base, intent.targetRef]], packObjects(f));
  const result = await receiveRequest(f.broker.createHttpServer(), lease, body);
  assert.equal(result.status, 200, result.body.toString());
  assert.deepEqual(f.rows().map(row => [row.orgId, row.state]), [['dev', 'not_applied'], ['lead', 'observed']]);
});

test('wire: retry by a second department verifies a finished send with the original registry before pushing', async t => {
  const selected = [];
  const f = fixture(t, { registryFor(orgId) { selected.push(orgId); return f.registry; } });
  const base = await seedRepo(f), intent = pushIntent('feat/retry', null, base);
  const operation = f.ledger.prepareOperation({ ...intent, leaseId: 'still-held',
    expectedBefore: { headSha: null, baseSha: base }, expectedAfter: { headSha: base, baseSha: base } });
  f.ledger.markSubmitted(operation.operationId);
  f.ledger.clearSending(operation.operationId);
  const lease = f.issue('branch-write', { orgId: 'lead', workRef: 'work-2', leaseId: 'another' });
  const body = pushBody([['0'.repeat(base.length), base, intent.targetRef]], packObjects(f));
  const retry = await receiveRequest(f.broker.createHttpServer(), lease, body);
  assert.equal(retry.status, 200, retry.body.toString());
  assert.deepEqual(selected, ['dev']);
  assert.deepEqual(f.rows().map(row => [row.orgId, row.state]), [['dev', 'not_applied'], ['lead', 'observed']]);
  assert.equal(await f.ref(intent.targetRef), base);
});

test('wire: structured grants reject receive-pack before upstream contact and limit writes to the authorized head', async t => {
  const requests = [];
  const f = fixture(t, { localUpstream: null, upstream({ service, advertise, body }) {
    requests.push([service, advertise]);
    return statelessGit(f, service, advertise, body);
  } });
  const base = await seedRepo(f), server = f.broker.createHttpServer();
  const push = (lease, branch) => receiveRequest(server, lease,
    pushBody([['0'.repeat(base.length), base, 'refs/heads/' + branch]], packObjects(f)));
  const scope = overrides => f.issue('branch-write', { repoRoles: { code: { ...repoGrants('branch-write'), ...overrides } } });
  for (const grant of [{ allowPush: false }, { allowedActions: ['gh_pr_create'] },
    { userOriginGrant: { role: 'branch-write', allowPush: false }, allowPush: true },
    { birthRepoGrant: { role: 'branch-write', allowedActions: [] } }]) {
    const lease = scope(grant);
    assert.equal((await receiveRequest(server, lease, Buffer.from('0000'))).status, 403);
    assert.equal((await push(lease, taskBranch)).status, 403);
  }
  const scoped = scope({ headBranch: taskBranch, allowedActions: ['git_push'] });
  assert.equal((await push(scoped, 'feat/elsewhere')).status, 403);
  assert.deepEqual(requests, []);
  assert.deepEqual(f.rows(), []);
  assert.equal((await push(scoped, taskBranch)).status, 200);
  assert.equal(await f.ref('refs/heads/' + taskBranch), base);
});

test('wire: per-repo task and bound PR branches constrain the secondary repository', async t => {
  const f = fixture(t), base = await seedRepo(f);
  const skills = { ...primary, repoId: 'skills', alias: 'skills', slug: 'example/skills' };
  f.registry.upsertProjectRepository(skills);
  const server = f.broker.createHttpServer();
  const task = 'sj/work-1/skills', secondary = 'feat/skills', other = 'feat/code';
  const issue = overrides => f.issue(undefined, { allowedRepoIds: undefined, repoRoles: {
    code: { ...repoGrants('branch-write'), taskBranch, boundPrBranch: other },
    skills: { ...repoGrants('branch-write'), taskBranch: task, ...overrides },
  } });
  const scoped = issue();
  const push = (token, branch, old, tip) => receiveRequest(server, token,
    pushBody([[old, tip, 'refs/heads/' + branch]], packObjects(f)), false, skills.repoId);
  const zero = '0'.repeat(base.length);
  assert.equal((await push(scoped, taskBranch, zero, base)).status, 403);
  assert.equal((await push(scoped, task, zero, base)).status, 200);
  assert.equal(await f.ref('refs/heads/' + task), base);
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'second commit');
  const tip = await f.git(f.seed, 'rev-parse', 'HEAD');
  await f.git(f.seed, 'push', f.bare, 'HEAD:refs/heads/' + secondary, 'HEAD:refs/heads/' + other);
  assert.equal((await push(scoped, secondary, tip, base)).status, 403);
  const bound = issue({ boundPrBranch: 'refs/heads/' + secondary });
  assert.equal((await push(bound, other, tip, base)).status, 403);
  assert.equal((await push(bound, secondary, tip, base)).status, 200);
  assert.equal(await f.ref('refs/heads/' + other), tip);
  assert.equal(await f.ref('refs/heads/' + secondary), base);
  assert.deepEqual(f.rows().map(r => [r.repoId, r.targetRef]), [
    ['skills', 'refs/heads/' + task], ['skills', 'refs/heads/' + secondary],
  ]);
});

test('wire: bare hub verifies zero-object fast-forwards, no status and empty upstream replies', async t => {
  const options = {};
  const f = wireProvider(t, options), base = await seedRepo(f);
  const feature = 'refs/heads/feat/known', second = 'refs/heads/feat/empty-response';
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'available on another branch');
  const tip = await f.git(f.seed, 'rev-parse', 'HEAD');
  await f.git(f.seed, 'push', f.bare, base + ':' + feature, base + ':' + second, 'HEAD:refs/heads/other');
  const hub = join(f.root, 'shared cache.git');
  await f.git(f.root, 'clone', '--bare', '--no-local', f.bare, hub);
  f.registry.upsertProjectRepository({ ...primary, bareHubPath: hub });
  const empty = packObjects(f);
  assert.equal(empty.readUInt32BE(8), 0);
  const request = pushBody([[base, tip, feature]], empty, '');
  for (const absent of ['userOriginGrant', 'birthRepoGrant']) {
    const lease = f.issue('branch-write', { repoAccessRole: 'branch-write', [absent]: undefined });
    assert.equal((await f.send(request, lease)).status, 403);
  }
  assert.equal(f.reports.length, 0);
  assert.deepEqual(f.rows(), []);
  const noStatus = await f.send(request);
  assert.equal(noStatus.status, 200, noStatus.body.toString());
  assert.equal(noStatus.body.length, 0);
  assert.equal(f.reports[0].length, 0);
  assert.equal(await f.ref(feature), tip);
  options.emptyReply = true;
  const suppressed = await f.send(pushBody([[base, tip, second]], empty, 'report-status'));
  assert.equal(suppressed.status, 200, suppressed.body.toString());
  assert.ok(f.reports[1].includes('unpack ok'));
  assert.deepEqual(suppressed.body, f.reports[1]);
  assert.equal(await f.ref(second), tip);
  assert.deepEqual(f.rows().map(r => [r.targetRef, r.state, r.refOutcome]),
    [[feature, 'observed', 'succeeded'], [second, 'observed', 'succeeded']]);
  assert.equal((await f.send(pushBody([[tip, base, feature]], empty))).status, 403);
  assert.equal(await f.ref(feature), tip);
  assert.equal(f.rows().length, 2);
  assert.equal(f.reports.length, 2);
  assert.equal(f.packets.length, 0);
});

test('wire: a real thin merge pack uses the fetched old tip but keeps the new objects in quarantine', async t => {
  const hubLookups = [];
  const f = wireProvider(t, { resolveBareHubPath(repo) { hubLookups.push(repo.repoId); return hub; } });
  const base = await seedRepo(f), feature = 'refs/heads/feat/merge', hub = join(f.root, 'cold cache.git');
  await f.git(f.root, 'init', '--bare', '--initial-branch=main', hub);
  const bytes = randomBytes(128 * 1024), file = join(f.seed, 'large.bin');
  writeFileSync(file, bytes);
  await f.git(f.seed, 'add', 'large.bin');
  await f.git(f.seed, 'commit', '-m', 'delta base');
  const old = await f.git(f.seed, 'rev-parse', 'HEAD');
  const blob = await f.git(f.seed, 'rev-parse', 'HEAD:large.bin');
  await f.git(f.seed, 'push', f.bare, 'HEAD:' + feature);
  await assert.rejects(f.git(hub, 'cat-file', '-e', old));
  bytes[123] ^= 1;
  writeFileSync(file, bytes);
  await f.git(f.seed, 'add', 'large.bin');
  const tree = await f.git(f.seed, 'write-tree');
  const side = await f.git(f.seed, 'commit-tree', base + '^{tree}', '-p', base, '-m', 'side');
  // Only the second parent contains the branch being advanced.
  const merge = await f.git(f.seed, 'commit-tree', tree, '-p', side, '-p', old, '-m', 'merge');
  const thin = packObjects(f, merge + '\n^' + old + '\n');
  assert.ok(thin.length < 4096 && thin.includes(Buffer.from(blob, 'hex')), 'thin REF_DELTA must use the old blob');
  const result = await f.send(pushBody([[old, merge, feature]], thin));
  assert.equal(result.status, 200, result.body.toString());
  assert.ok(hubLookups.includes('code'));
  assert.ok(f.packets.some(body => body.includes('want ' + old)));
  assert.equal(await f.git(hub, 'cat-file', '-t', old), 'commit');
  await assert.rejects(f.git(hub, 'cat-file', '-e', merge));
  assert.equal(await f.ref(feature), merge);
  assert.equal(f.rows()[0].state, 'observed');
});

test('wire: a failed unpack with explicit ng for every ref allows a corrected pack to retry', async t => {
  const f = wireProvider(t), base = await seedRepo(f);
  const targets = ['refs/heads/unpack-a', 'refs/heads/unpack-b'];
  const updates = targets.map(ref => ['0'.repeat(base.length), base, ref]);
  const good = packObjects(f), damaged = Buffer.from(good);
  damaged[damaged.length - 1] ^= 1;
  const rejected = await f.send(pushBody(updates, damaged));
  assert.equal(f.reports.length, 1);
  assert.match(f.reports[0].toString(), /^[a-f0-9]{4}unpack (?!ok)[^\n]+\n/);
  assert.equal(rejected.status, 200, rejected.body.toString());
  assert.deepEqual(rejected.body, f.reports[0]);
  for (const target of targets) {
    assert.ok(rejected.body.includes('ng ' + target + ' '));
    await assert.rejects(f.ref(target));
  }
  assert.deepEqual(f.rows().map(row => [row.state, row.refOutcome]), [['failed', 'failed'], ['failed', 'failed']]);
  assert.deepEqual(f.ledger.getUnresolvedOperations(), []);
  const retry = await f.send(pushBody(updates, good));
  assert.equal(retry.status, 200, retry.body.toString());
  for (const target of targets) assert.equal(await f.ref(target), base);
  assert.deepEqual(f.rows().map(row => row.state), ['failed', 'failed', 'observed', 'observed']);
});

test('wire: non-atomic mixed ok/ng results preserve the provider report and both branch outcomes', async t => {
  const options = {}, f = wireProvider(t, options), base = await seedRepo(f);
  const ok = 'refs/heads/accepted', ng = 'refs/heads/refused', zero = '0'.repeat(base.length);
  const result = await f.send(pushBody([[zero, base, ok], [zero, base, ng]], packObjects(f)));
  assert.equal(result.status, 200, result.body.toString());
  assert.deepEqual(result.body, f.reports[0]);
  assert.ok(result.body.includes('unpack ok\n'));
  assert.ok(result.body.includes('ok ' + ok + '\n'));
  assert.ok(result.body.includes('ng ' + ng + ' '));
  assert.equal(await f.ref(ok), base);
  await assert.rejects(f.ref(ng));
  const rows = f.rows();
  assert.deepEqual(rows.map(r => [r.targetRef, r.refOutcome]), [[ok, 'succeeded'], [ng, 'failed']]);
  assert.ok(rows[0].batchId && rows[0].batchId === rows[1].batchId);
  const reports = rows.map(r => JSON.parse(r.refDetailsJson));
  assert.deepEqual(reports.map(r => [r.status, r.atomic]), [['ok', false], ['ng', false]]);
  assert.ok(reports[1].reason && result.body.includes('ng ' + ng + ' ' + reports[1].reason));
  assert.equal(rows[0].state, 'observed');
  assert.equal(rows[1].state, 'failed');
  assert.deepEqual(f.ledger.getActiveSubmittedOperations(), []);
  assert.deepEqual(f.ledger.getUnresolvedOperations(), []);
  // A second explicit rejection of the same request is another terminal
  // attempt. Removing the remote rule must allow a different ticket through.
  const retry = pushBody([[zero, base, ng]], packObjects(f));
  const refused = await f.send(retry);
  assert.equal(refused.status, 200);
  assert.ok(refused.body.includes('ng ' + ng + ' '));
  assert.equal(f.rows()[2].state, 'failed');
  assert.equal(f.rows()[2].idempotencyKey, rows[1].idempotencyKey);
  options.allowRefused = true;
  const accepted = await f.send(retry, f.issue('branch-write', { workRef: 'another-ticket', runId: 'another-run' }));
  assert.equal(accepted.status, 200);
  assert.ok(accepted.body.includes('ok ' + ng + '\n'));
  assert.equal(await f.ref(ng), base);
  assert.deepEqual(f.rows().filter(row => row.targetRef === ng).map(row => row.state), ['failed', 'failed', 'observed']);
});

test('broker recovery probes actual Git refs for direct, ancestor, unchanged and divergent remote tips', async t => {
  const f = fixture(t), base = await seedRepo(f);
  const expiresAt = rememberUnexpiredLease(f, 'past');
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'candidate');
  const candidate = await f.git(f.seed, 'rev-parse', 'HEAD');
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'descendant');
  const descendant = await f.git(f.seed, 'rev-parse', 'HEAD');
  const other = await f.git(f.seed, 'commit-tree', base + '^{tree}', '-p', base, '-m', 'other');
  const refs = { direct: candidate, ancestor: descendant, unchanged: base, divergent: other };
  await f.git(f.seed, 'push', f.bare, ...Object.entries(refs).map(([name, sha]) => sha + ':refs/heads/' + name));
  const original = await f.refs();
  const prepare = name => {
    const intent = pushIntent(name, base, candidate);
    const facts = { ref: intent.targetRef, slug: primary.slug, credentialId: primary.credentialId, base: 'refs/heads/main' };
    return f.ledger.prepareOperation({ ...intent, leaseId: 'past',
      expectedBefore: { ...facts, ...intent.expectedBefore }, expectedAfter: { ...facts, ...intent.expectedAfter } });
  };
  for (const name of Object.keys(refs)) {
    const op = f.ledger.markSubmitted(prepare(name).operationId);
    f.ledger.clearSending(op.operationId);
  }
  prepare('unsent');
  const live = f.ledger.prepareOperation({ ...pushIntent('live', base, candidate), leaseId: 'active' });
  await f.broker.reconcilePendingOperations({ activeLeaseIds: ['active'] });
  assert.deepEqual(Object.fromEntries(f.rows().map(r => [r.targetRef.slice('refs/heads/'.length), r.state])), {
    direct: 'observed', ancestor: 'observed', unchanged: 'not_applied', divergent: 'conflict',
    unsent: 'aborted_before_submit', live: 'prepared',
  });
  assert.equal(await f.ref('refs/heads/ancestor'), descendant);
  assert.equal(await f.refs(), original);
  assert.equal(f.ledger.getOperation(live.operationId).state, 'prepared');
  assert.ok(expiresAt > Date.now());
  const diverged = f.rows().find(row => row.targetRef === 'refs/heads/divergent');
  assert.throws(() => prepare('divergent'), { code: 'CONFLICT' });
  const resolved = f.ledger.resolveConflict(diverged.operationId, {
    status: 'not_applied', note: 'Checked the remote branch history', resolvedBy: 'reviewer',
  });
  assert.equal(resolved.state, 'not_applied');
  assert.equal(resolved.resolution.resolvedBy, 'reviewer');
  assert.notEqual(prepare('divergent').operationId, diverged.operationId);
  assert.equal(await f.refs(), original);
});

// The following tests always bind an actual loopback socket. Binding errors
// are test failures, including in a sandbox that forbids listening.
const auth = token => ({ Authorization: 'Bearer ' + token });
const discovery = (f, service = 'git-upload-pack') => f.broker.gitUrl('code') + '/info/refs?service=' + service;

test('loopback read-verify clones and fetches real changes, uses gh reads and cannot write or read credentials', async t => {
  const f = fixture(t);
  const base = await seedRepo(f);
  await start(f);
  const token = f.issue('read-verify'), w = f.worker(token);
  const challenge = await fetch(discovery(f));
  assert.equal(challenge.status, 401);
  assert.match(challenge.headers.get('www-authenticate'), /^Basic /);
  await challenge.arrayBuffer();
  const basic = 'Basic ' + Buffer.from('worker:' + token).toString('base64');
  for (const version of ['version=0', 'version=2']) {
    const info = await fetch(discovery(f), { headers: { Authorization: basic, 'Git-Protocol': version } });
    assert.equal(info.status, 200);
    assert.equal(info.headers.get('content-type'), 'application/x-git-upload-pack-advertisement');
    assert.match(await info.text(), version === 'version=2' ? /^000eversion 2\n/ : /^001e# service=git-upload-pack\n0000/);
  }
  const denied = await fetch(discovery(f, 'git-receive-pack'), { headers: auth(token) });
  assert.equal(denied.status, 403);
  assert.match(await denied.text(), /^[a-f0-9]{4}\x03.*权限/);
  await w.clone();
  assert.equal(await w.git('remote', 'get-url', 'origin'), f.broker.gitUrl('code'));
  assert.equal(await w.git('rev-parse', 'HEAD'), base);
  assert.equal(readFileSync(join(f.clone, 'sample.txt'), 'utf8'), 'original\n');
  await f.git(f.seed, 'commit', '--allow-empty', '-m', 'from outside');
  await f.git(f.seed, 'push', f.bare, 'HEAD:main');
  await w.git('fetch', 'origin');
  assert.equal(await w.git('rev-parse', 'origin/main'), await f.ref('refs/heads/main'));
  assert.notEqual(await w.git('rev-parse', 'origin/main'), base);
  await w.git('commit', '--allow-empty', '-m', 'local only');
  const initial = await f.refs();
  await assert.rejects(w.git('push', 'origin', 'HEAD:refs/heads/feat/blocked'), gitError);
  assert.equal(await f.refs(), initial);
  for (const args of [['pr', 'view', '17'], ['pr', 'diff', '17'], ['pr', 'list'], ['pr', 'checks', '17'],
    ['run', 'list'], ['run', 'view', '12'], ['api', 'repos/example/code/pulls', '--method', 'GET']]) {
    assert.equal(await w.gh(...args), args[0] + ' ' + args[1]);
    assert.equal(f.calls.at(-1).kind, 'gh_read');
  }
  const reads = f.calls.length;
  for (const args of [['pr', 'create', '--title', 'blocked'], ['pr', 'edit', '17', '-t', 'blocked'],
    ['pr', 'comment', '17', '-b', 'blocked'], ['pr', 'merge', '17'], ['auth', 'token'], ['config', 'list'],
    ['ssh-key', 'list'], ['gpg-key', 'list'], ['secret', 'list'], ['repo', 'delete', 'example/code'],
    ['pr', 'list', '--repo', 'another/project'], ['api', 'repos/other/repo/pulls'],
    ['api', 'graphql', '-f', 'query=mutation'], ['api', 'repos/example/code/issues', '-X', 'POST'],
    ['api', 'repos/example/code/issues', '--method=PATCH'], ['api', 'repos/example/code/issues', '-XDELETE']])
    await assert.rejects(w.gh(...args), ghError);
  assert.equal(f.calls.length, reads);
  assert.deepEqual(f.rows(), []);
});

test('loopback branch-write checks the whole push, ancestry, protected branches, tags, deletion and gh writes', async t => {
  const f = fixture(t);
  const base = await seedRepo(f);
  await start(f);
  const token = f.issue('branch-write'), w = f.worker(token);
  await w.clone();
  await w.git('commit', '--allow-empty', '-m', 'first change');
  const first = await w.git('rev-parse', 'HEAD');
  const feature = 'refs/heads/feat/test', task = 'refs/heads/' + taskBranch;
  await w.git('push', 'origin', 'HEAD:' + feature);
  assert.equal(await f.ref(feature), first);
  // Exercise remote-curl's large request path, including the scoped
  // compatibility setting on clients that truncate chunked uploads.
  writeFileSync(join(f.clone, 'new.bin'), randomBytes(256 * 1024));
  await w.git('add', 'new.bin');
  await w.git('commit', '-m', 'second change');
  const second = await w.git('rev-parse', 'HEAD');
  await w.git('-c', 'http.postBuffer=65536', 'push', 'origin', 'HEAD:' + feature, 'HEAD:' + task);
  assert.equal(await f.ref(feature), second);
  assert.equal(await f.ref(task), second);
  assert.equal(f.rows().length, 3);
  for (const row of f.rows()) {
    assert.equal(row.kind, 'git_push');
    assert.equal(row.state, 'observed');
    assert.equal(JSON.parse(row.expectedAfterJson).baseSha, base);
    assert.equal(JSON.parse(row.resultJson).headSha, JSON.parse(row.expectedAfterJson).headSha);
    assert.ok(row.observedAt >= row.submittedAt && row.submittedAt >= row.issuedAt);
  }
  await w.git('push', '--force', 'origin', first + ':' + task);
  assert.equal(await f.ref(task), first);
  const before = await f.refs();
  for (const specs of [[first + ':' + feature], ['HEAD:main'], ['HEAD:refs/heads/master'],
    ['HEAD:refs/heads/release/v1'], ['HEAD:refs/heads/stable/test'], ['HEAD:refs/tags/v1'],
    [':' + feature], ['HEAD:refs/heads/feat/innocent', 'HEAD:refs/heads/main']]) {
    await assert.rejects(w.git('push', '--force', 'origin', ...specs), gitError);
    assert.equal(await f.refs(), before);
  }
  assert.equal(f.rows().length, 4);
  const bound = f.worker(f.issue('branch-write', { boundPrBranch: 'feat/test' }));
  await bound.git('push', '--force', 'origin', first + ':' + feature);
  assert.equal(await f.ref(feature), first);
  assert.equal(await w.gh('pr', 'create', '--draft', '--title', 'fix', '--body', 'checked'), 'pr create');
  assert.equal(await w.gh('pr', 'edit', '17', '--title', 'updated'), 'pr edit');
  assert.equal(await w.gh('pr', 'comment', '17', '-b', 'done'), 'pr comment');
  await assert.rejects(w.gh('pr', 'merge', '17'), ghError);
  await assert.rejects(w.gh('pr', 'create', '--auto'), ghError);
  assert.deepEqual(f.calls.map(c => c.kind), ['gh_pr_create', 'gh_pr_edit', 'gh_pr_edit']);
  for (const call of f.calls) {
    assert.equal(call.operation.state, 'submitted');
    assert.equal(f.ledger.getOperation(call.operation.operationId).state, 'observed');
    assert.deepEqual(call.args.slice(-2), ['-R', primary.slug]);
  }
  assert.deepEqual(f.ledger.getActiveSubmittedOperations(), []);
});

test('a persisted matter-derived work_repo_grants scope runs branch work and gates release actions', async t => {
  const denials = [];
  const f = fixture(t, { onDenied: event => denials.push(event) });
  const runtimeRoot = mkdtempSync(join(tmpdir(), 'sj-repo-grant-vertical-slice-'));
  const runtime = new JarvisRuntime({ on: () => () => {}, get: () => undefined, sessionPersistence: { flush() {} } },
    { workspace: runtimeRoot, dataFile: join(runtimeRoot, 'daily.sqlite'),
      workspaceHub: { dataRoot: join(runtimeRoot, 'hub'), tmutil: false } });
  const config = { instanceId: 'root', stateDir: runtimeRoot };
  const identity = { deploymentId: 'repo-grant-vertical-slice', principalId: 'local-user' };
  const gatewayLedger = new GatewayLedger(join(runtimeRoot, 'jarvis-gateway.sqlite'), identity);
  const gateway = new GatewayService(gatewayLedger, { available: () => true, related: () => [] }, identity);
  t.after(async () => {
    gatewayLedger.close();
    await runtime.close();
    rmSync(runtimeRoot, { recursive: true, force: true });
  });

  const store = runtime.store, sessionBinding = store.sessionBinding();
  const projectId = primary.projectId, matterId = 'pr-write-task';
  const assets = { repositories: [{ alias: primary.alias, slug: primary.slug, accessMode: 'write' }], sources: [] };
  const project = { id: projectId, name: 'Loopback fixture', mode: 'sj', assets };
  const saved = store.setting('projects-matters');
  store.save('projects-matters', saved.revision, { ...saved.value, projects: [project], matters: [{ id: matterId,
    kind: 'task', title: '提交候选', projectId, targetMilestone: '提交待审 PR', conversationId: sessionBinding.conversationId,
    workRefs: [] }] });

  const hub = runtime.openWorkspaceHub();
  const { credentialId: _credentialId, ...repo } = primary;
  runtime.repoRegistry.upsertProjectRepository({ ...repo, defaultBranch: 'main', defaultBranchSource: 'explicit' });
  hub.saveProjectAssets({ projectKey: projectId, ...assets });
  const registeredRepo = runtime.repoRegistry.listProjectRepositories(projectId)
    .find(item => item.repoId === primary.repoId && item.slug === primary.slug);
  assert.ok(registeredRepo, 'the project_repositories row must match the loopback repo fixture');

  const text = '请为事项提交候选创建待审 PR';
  const contextTagIds = ['matter:' + matterId, 'proj:' + projectId];
  const authority = resolveChatDeliveryAuthority({}, { store, binding: sessionBinding, requestedTagIds: contextTagIds, text });
  assert.deepEqual(authority, { remoteWriteAuthorized: true });
  const at = new Date().toISOString();
  const origin = { ...sessionBinding, source: 'user', userMessageId: 'matter-pr-order-1', text, at, ...authority,
    userContext: { tags: [{ kind: 'matter', id: 'matter:' + matterId, name: '提交候选' },
      { kind: 'project', id: 'proj:' + projectId, name: project.name }] } };
  const input = { operation: 'new', request: { quote: text, summary: text } };
  const captured = runtime.captureWorkspaceOrder(config, { operation: 'submit', input, origin });
  const receipt = gateway.submit(input, captured.origin);
  assert.equal(receipt.status, 'queued', JSON.stringify(receipt));
  assert.ok(receipt.workRef && receipt.commandId, JSON.stringify(receipt));
  await runtime.recordWorkspaceOrigin(config, 'jarvis:' + receipt.commandId);

  const grantRow = hub.db.prepare(`SELECT userOriginGrant,remoteGrant FROM work_repo_grants
    WHERE workRef=? AND repoId=?`).get(receipt.workRef, registeredRepo.repoId);
  assert.ok(grantRow);
  const persisted = { role: grantRow.userOriginGrant, ...JSON.parse(grantRow.remoteGrant) };
  assert.equal(persisted.role, 'branch-write');
  assert.equal(persisted.allowPush, true);
  assert.equal(persisted.role, JSON.parse(grantRow.remoteGrant).role);

  await seedRepo(f);
  const hostPolicy = f.registry.setOrgRepoPolicy({ ...policy, orgId: 'dev', repoAccessRole: persisted.role,
    boundRepoIds: [registeredRepo.repoId] });
  await start(f);
  const taskBranchForWork = 'sj/' + receipt.workRef.toLowerCase() + '/fix';
  const scope = { ...persisted, repoAccessRole: persisted.role, userOriginGrant: persisted.role,
    birthRepoGrant: persisted.role, workBirthGrant: persisted.role, remoteGrant: persisted };
  const token = f.issue(persisted.role, { workRef: receipt.workRef, ticketId: 'ticket-' + receipt.workRef,
    taskBranch: taskBranchForWork, repoAccessRole: persisted.role, userOriginGrant: persisted.role,
    birthRepoGrant: persisted.role, remoteGrant: persisted, allowPush: persisted.allowPush,
    allowedActions: persisted.allowedActions, parentChainGrant: hostPolicy.parentChainGrant ?? persisted.role,
    repoRoles: { [registeredRepo.repoId]: scope } });
  const w = f.worker(token);
  await w.clone();
  await w.git('commit', '--allow-empty', '-m', 'authorized task change');
  const candidate = await w.git('rev-parse', 'HEAD');
  await w.git('push', 'origin', 'HEAD:refs/heads/' + taskBranchForWork);
  assert.equal(await f.ref('refs/heads/' + taskBranchForWork), candidate);

  const refsBeforeProtectedAttempt = await f.refs();
  await assert.rejects(w.git('push', 'origin', 'HEAD:refs/heads/main'), gitError);
  assert.equal(await f.refs(), refsBeforeProtectedAttempt);
  assert.equal(await w.gh('pr', 'create', '--title', 'Authorized', '--body', 'Task branch'), 'pr create');
  assert.equal(await w.gh('pr', 'edit', '17', '--title', 'Updated'), 'pr edit');
  assert.equal((await ghRpc(f, token, ['pr', 'merge', '17'])).status, 403);

  const deployRevision = 'a'.repeat(40);
  const deploymentPermit = registerDeploymentPermit({ instanceId: binding.orgId, ticketId: 'ticket-' + receipt.workRef,
    assignmentId: binding.assignmentId, leaseToken: token, repoId: registeredRepo.repoId, prNumber: 17,
    revision: deployRevision, launch: callback => callback() });
  t.after(() => deploymentPermit.finish());
  const deploy = await brokerRpc(f, token, '/rpc/prod-deploy', { deployPermit: deploymentPermit.id,
    args: ['--repo-id', registeredRepo.repoId, '--pr', '17', '--revision', deployRevision] });
  assert.equal(deploy.status, 403);
  assert.ok(denials.some(event => event.kind === 'git_push' && event.targetRef === 'refs/heads/main' &&
    event.code === 'PROTECTED_BRANCH'));
  assert.ok(denials.some(event => event.kind === 'gh_pr_merge' && event.targetRef === '17' && event.code === 'ROLE_DENIED'));
  assert.ok(denials.some(event => event.kind === 'prod_deploy' && event.targetRef === '17' && event.code === 'ROLE_DENIED'));
  assert.ok(denials.every(event => Object.keys(event).sort().join(',') ===
    'code,effectiveRole,kind,orgId,repoId,targetRef,workRef'));
  assert.equal(JSON.stringify(denials).includes(token), false);
  assert.deepEqual(f.rows().map(row => row.kind), ['git_push', 'gh_pr_create', 'gh_pr_edit']);
  assert.equal(f.broker.registry.getCredentialProfile('acct').verifiedPush, true);
});

test('loopback protocol handles compressed requests and flush probes without forwarding invalid writes', async t => {
  const f = fixture(t);
  const base = await seedRepo(f);
  await start(f);
  const token = f.issue('branch-write');
  const send = async (service, body, status) => {
    const reply = await fetch(f.broker.gitUrl('code') + '/' + service, {
      method: 'POST', headers: { ...auth(token), 'Content-Type': 'application/x-' + service + '-request',
        'Content-Encoding': 'gzip' }, body: gzipSync(body),
    });
    assert.equal(reply.status, status);
    if (status === 200) assert.equal(reply.headers.get('content-type'), 'application/x-' + service + '-result');
    return Buffer.from(await reply.arrayBuffer());
  };
  const line = data => (Buffer.byteLength(data) + 4).toString(16).padStart(4, '0') + data;
  const upload = await send('git-upload-pack', line('want ' + base + '\n') + '0000' + line('done\n'), 200);
  assert.ok(upload.includes('PACK'));
  assert.equal((await send('git-receive-pack', '0000', 200)).length, 0);
  const original = await f.refs();
  const push = ref => line('0'.repeat(40) + ' ' + base + ' ' + ref + '\0report-status\n') + '0000';
  await send('git-receive-pack', push('refs/heads/master'), 403);
  await send('git-receive-pack', '0000' + push('refs/heads/master'), 400);
  await send('git-receive-pack', 'fffeincomplete', 400);
  assert.equal(await f.refs(), original);
  assert.deepEqual(f.rows(), []);
});

test('loopback release-merge requires both host-verified receipt and explicit grant tied to this task, PR and candidate', async t => {
  const f = fixture(t);
  const headSha = await seedRepo(f);
  await start(f);
  const token = f.issue('release-merge');
  const grant = { repoId: 'code', workRef: 'work-1', targetRef: '17', headSha };
  const proofs = releaseProofs(grant);
  const forged = await fetch(f.broker.url + '/rpc/gh', {
    method: 'POST', headers: { ...auth(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ args: ['pr', 'merge', '17'], ...proofs }),
  });
  assert.equal(forged.status, 403);
  await forged.text();
  await assert.rejects(f.worker(token).gh('pr', 'merge', '17'), ghError);
  for (const change of [{ verified: false }, { workRef: 'other' }, { repoId: 'other' }, { targetRef: '22' }, { expiresAt: 1 }]) {
    const bad = f.issue('release-merge', { ...proofs, verifiedGateReceipt: { ...proofs.verifiedGateReceipt, ...change } });
    await assert.rejects(f.worker(bad).gh('pr', 'merge', '17'), ghError);
  }
  for (const field of ['verifiedGateReceipt', 'humanReleaseGrant']) {
    const single = f.issue('release-merge', { [field]: proofs[field] });
    assert.equal((await ghRpc(f, single, ['pr', 'merge', '17'])).status, 403);
    for (const key of ['baseRef', 'baseSha', 'headSha', 'candidateTreeSha', 'acceptanceSpecDigest']) {
      for (const value of [undefined, key === 'baseRef' ? 'other' : 'f'.repeat(proofs[field][key].length)]) {
        const wrong = f.issue('release-merge', { ...proofs, [field]: { ...proofs[field], [key]: value } });
        assert.equal((await ghRpc(f, wrong, ['pr', 'merge', '17'])).status, 403);
      }
    }
  }
  const approved = f.worker(f.issue('release-merge', proofs));
  await assert.rejects(approved.gh('pr', 'merge', '17', '--match-head-commit', 'b'.repeat(40)), ghError);
  assert.deepEqual(f.rows(), []);
  assert.equal(await approved.gh('pr', 'merge', '17', '--squash'), 'pr merge');
  const second = f.worker(f.issue('release-merge', releaseProofs({ ...grant, targetRef: '18' })));
  assert.equal(await second.gh('pr', 'merge', '18', '--merge'), 'pr merge');
  assert.equal(f.calls.length, 2);
  for (const call of f.calls) assert.ok(call.args.includes('--match-head-commit=' + headSha));
  assert.deepEqual(f.rows().map(r => [r.kind, r.targetRef, r.state]),
    [['gh_pr_merge', '17', 'observed'], ['gh_pr_merge', '18', 'observed']]);
  await approved.clone();
  await assert.rejects(approved.git('push', 'origin', 'HEAD:refs/tags/v1'), gitError);
  const tag = f.worker(f.issue('release-merge', { humanReleaseGrant: { ...grant, targetRef: 'refs/tags/v1', authorized: true } }));
  await tag.git('push', 'origin', 'HEAD:refs/tags/v1');
  assert.equal(await f.ref('refs/tags/v1'), headSha);
  assert.equal(f.rows().at(-1).state, 'observed');
});

test('loopback live grant checks reject stale revisions, pause, revoked tokens and retroactive project access', async t => {
  const f = fixture(t);
  await seedRepo(f);
  await start(f);
  const historical = f.issue('read-verify', { birthRepoGrant: 'none' });
  f.registry.setOrgRepoPolicy({ ...policy, repoAccessRole: 'release-merge' });
  const get = async (token, status) => {
    const response = await fetch(discovery(f), { headers: auth(token) });
    assert.equal(response.status, status);
    await response.arrayBuffer();
  };
  await get(historical, 403);
  let live = { ...revisions, notPausedOrStopped: true };
  const token = f.issue('read-verify', { checkPermit: () => live });
  await get(token, 200);
  for (const key of Object.keys(revisions)) {
    live = { ...revisions, notPausedOrStopped: true, [key]: revisions[key] + 1 };
    await get(token, 403);
  }
  live = false;
  await get(token, 403);
  await assert.rejects(f.worker(token).gh('pr', 'view', '17'), /已暂停|权限/);
  live = { ...revisions, notPausedOrStopped: true };
  await get(token, 200);
  f.registry.setOrgRepoPolicy({ ...policy, boundRepoIds: [] });
  await get(token, 403);
  f.registry.setOrgRepoPolicy({ ...policy, boundRepoIds: null });
  await get(token, 200);
  f.registry.setOrgRepoPolicy({ ...policy, repoAccessRole: 'none' });
  await get(token, 403);
  f.broker.revokeLease(token);
  await get(token, 401);
  assert.deepEqual(f.calls, []);
});

test('loopback final permit check refuses writes paused while the host prepared the request', async t => {
  let live = true;
  const f = fixture(t, { prepareGh: async () => { live = false; } });
  await start(f);
  const token = f.issue('branch-write', { checkPermit: () => live });
  await assert.rejects(f.worker(token).gh('pr', 'create', '--title', 'hold'), ghError);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.rows().map(row => row.state), ['prepared']);
  assert.deepEqual(f.ledger.getActiveSubmittedOperations(), []);
});

test('R5-08 discardReuseProof removes only the specified draft and preserves published evidence', async t => {
  const { Store } = await import('../store.mjs');
  const { MaterialGrantStore } = await import('../workspace-hub/material-grant-store.mjs');
  const dataRoot = mkdtempSync(join(tmpdir(), 'discard-proof-')), store = new Store(':memory:');
  const grants = new MaterialGrantStore({ dataRoot, store });
  t.after(() => { grants.close(); store.close(); rmSync(dataRoot, { recursive: true, force: true }); });
  const owner = { instanceId: 'developer', ticketId: 'work', assignmentId: 'edit' };
  const draft = 'a'.repeat(64), published = 'b'.repeat(64);
  const insert = store.db.prepare(`INSERT INTO material_reuse_proofs
    (instance_id,ticket_id,assignment_id,output_sha256,bundle,work_ref,mandate,evidence) VALUES (?,?,?,?,?,?,?,?)`);
  for (const [id, bundle] of [[owner.instanceId, draft], [owner.instanceId, published], ['peer', draft]])
    insert.run(id, owner.ticketId, owner.assignmentId, bundle, bundle, 'work', 'c'.repeat(64), '{}');
  store.isPublishedMaterialBundle = input => input.bundle === published;
  assert.throws(() => grants.discardReuseProof({ ...owner, bundle: published }), { status: 409 });
  assert.equal(grants.discardReuseProof({ ...owner, bundle: draft }), 1);
  assert.equal(grants.discardReuseProof({ ...owner, bundle: draft }), 0);
  assert.deepEqual(store.db.prepare('SELECT instance_id,bundle FROM material_reuse_proofs ORDER BY instance_id')
    .all().map(row => [row.instance_id, row.bundle]), [[owner.instanceId, published], ['peer', draft]]);
});

async function coldMaterialGrant(t, bytes = Buffer.concat([Buffer.alloc(65536, 1), Buffer.alloc(65536, 2), Buffer.alloc(7, 3)])) {
  const { mkdirSync, realpathSync } = await import('node:fs');
  const { Store } = await import('../../lib/process-runtime.js');
  const { MaterialGrantStore } = await import('../workspace-hub/material-grant-store.mjs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cold-grant-')));
  const owner = { instanceId: 'producer', ticketId: 'report', assignmentId: 'a' };
  const reader = { receiver: 'reader', ticketId: 'verify', assignmentId: 'b' };
  const scope = { workRef: 'work', projectKey: 'project', matterId: 'matter' };
  const open = () => new MaterialGrantStore({ dataRoot: root, resolveConstraints: () => null,
    resolveProducer: () => ({ ...scope, stateDir: root }),
    resolveConsumer: () => ({ ...scope, canRead: true, authorityRevision: 1 }) });
  let grants = open();
  t.after(() => { grants.close(); rmSync(root, { recursive: true, force: true }); });
  const core = new Store(join(root, 'orchestrator.sqlite'));
  const { ticketId, assignmentId } = owner;
  core.tickets.save({ id: ticketId, execution: { directory: root },
    assignments: [{ id: assignmentId, state: 'ended', report: { state: 'ready' } }] });
  core.close();
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const version = { path: 'result.bin', sha256: digest(bytes), size: bytes.length };
  version.bundle = digest(JSON.stringify([version]));
  const dir = join(root, 'task-artifact-versions', digest(ticketId), digest(assignmentId), version.sha256);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, version.path);
  writeFileSync(file, bytes, { mode: 0o400 });
  writeFileSync(join(root, 'task-files.json'), JSON.stringify({ version: 1, tasks: {
    [ticketId]: { workspace: root, artifacts: [{ path: version.path }],
      versions: [{ assignmentId, path: version.path, version }], currentBundle: { assignmentId, bundle: version.bundle } },
  } }));
  const [artifact] = grants.finalizeArtifacts(owner);
  const grantId = grants.issueMaterialGrant({ ...reader, artifact, expiresAt: Date.now() + 60000 });
  const authorize = (budget, fd) => grants.authorizeMaterialGrant({ ...reader, artifact, grantId, fd, budget });
  const warmGrant = authorize({ bytes: 0 });
  grants.close();
  grants = open();
  return { root, owner, reader, artifact, file, version, grantId, authorize, grants, warmGrant };
}

test('R7-06 grant hashing classifies UTF-8 and binary files in a single read pass and caches the result', async t => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const prefix = Buffer.alloc(65535, 97);
  for (const [bytes, binary] of [
    [Buffer.alloc(0), false],
    [Buffer.from('a plain text file'), false],
    [Buffer.concat([prefix, Buffer.from('中🙂')]), false],
    [Buffer.concat([prefix, Buffer.from('🙂中文')]), false],
    [Buffer.concat([prefix, Buffer.from([0xe4, 0xb8])]), true],
    [Buffer.concat([prefix, Buffer.from([0x61, 0xff])]), true],
    [Buffer.concat([prefix, Buffer.from([0x61, 0])]), true],
    [Buffer.concat([Buffer.from([0]), prefix, prefix]), true],
  ]) {
    const { authorize, version, warmGrant } = await coldMaterialGrant(t, bytes);
    assert.equal(warmGrant.verifiedBinary, binary);
    const budget = { bytes: bytes.length, buffer: Buffer.alloc(65536) };
    // Forward real disk reads and count bytes independently of budget bookkeeping.
    const read = fs.readSync;
    let consumed = 0;
    const spy = t.mock.method(fs, 'readSync', (...args) => {
      const n = read(...args);
      consumed += n;
      return n;
    });
    syncBuiltinESMExports();
    try {
      const cold = authorize(budget);
      assert.equal(cold.verifiedBinary, binary);
      assert.equal(cold.verifiedSha256, version.sha256);
      assert.equal(cold.verifiedSize, bytes.length);
      assert.equal(budget.bytes, 0);
      assert.equal(consumed, bytes.length);
      assert.deepEqual(authorize({ bytes: 0 }), cold);
      assert.equal(consumed, bytes.length);
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('R5-09 cold grants hash in 64 KiB chunks and return verified bytes without charging cached reads', async t => {
  const { openSync, closeSync } = await import('node:fs');
  const { file, version, grantId, authorize, grants } = await coldMaterialGrant(t);
  const fd = openSync(file, 'r');
  try {
    const seen = new Set(), buffer = Buffer.alloc(131072);
    const budget = { bytes: version.size, buffer, check() { seen.add(buffer[0]); } };
    const grant = authorize(budget, fd);
    assert.deepEqual([...seen], [0, 1, 2, 3]);
    assert.ok(buffer.subarray(65536).every(byte => byte === 0));
    assert.equal(budget.bytes, 0);
    assert.equal(grant.grantId, grantId);
    assert.equal(grant.immutablePath, file);
    assert.equal(grant.verifiedSize, version.size);
    assert.equal(grant.verifiedSha256, version.sha256);
    assert.deepEqual(authorize(budget, fd), grant);
    assert.equal(budget.bytes, 0);
    assert.throws(() => authorize({ check() { throw new Error('deadline'); } }, fd), /deadline/);
    grants.revokeMaterialGrant(grantId);
    assert.throws(() => authorize(budget, fd), { code: 'MATERIAL_DENIED' });
  } finally { closeSync(fd); }
});

test('R5-09 cold grant byte limits and interrupted hashing never populate the verified cache', async t => {
  const { version, authorize } = await coldMaterialGrant(t);
  let limits = 0;
  const buffer = Buffer.alloc(4096);
  const short = { buffer, bytes: version.size - 1, onLimit() { limits++; } };
  assert.throws(() => authorize(short), { status: 409 });
  assert.equal(limits, 1);
  assert.equal(short.bytes, version.size - 1);
  assert.ok(buffer.every(byte => byte === 0));
  const interrupted = { buffer, bytes: version.size, check() { if (buffer[0] === 1) throw new Error('deadline'); } };
  assert.throws(() => authorize(interrupted), /deadline/);
  assert.equal(interrupted.bytes, version.size - buffer.length);
  assert.throws(() => authorize({ bytes: 0 }), { status: 409 });
  const retry = { buffer, bytes: version.size + 4 };
  assert.equal(authorize(retry).verifiedSha256, version.sha256);
  assert.equal(retry.bytes, 4);
});
