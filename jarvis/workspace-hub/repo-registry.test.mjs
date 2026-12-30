import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { redactCredentialSecrets, resolveCredentialToken, runHostGhCommand } from './credential-resolver.mjs';
import { GithubCollector } from './github-collector.mjs';
import { verifyLiveProductionObservation } from './host-repo-broker.mjs';
import { productionDeploymentObserver } from '../process-runtime/host-repo-broker.mjs';
import { ExternalOperationLedger, GithubCollectorStore, RepoRegistry,
  ensureRepoRegistrySchema, evaluateRepoPermission, isOperationInFlight, resolveEffectiveOrgRepos } from './repo-registry.mjs';

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return db;
}

function temporaryDirectory(t) {
  const root = mkdtempSync(join(tmpdir(), 'repo-registry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const code = { repoId: 'code', projectId: 'media', alias: 'app', slug: 'studio/app' };
const art = { repoId: 'art', projectId: 'media', alias: 'art', slug: 'studio/art' };

test('credential profiles persist verified account metadata and reject secrets even inside labels and URLs', t => {
  const db = database(t);
  const registry = new RepoRegistry({ store: { db } });
  const account = { id: 'account', kind: 'keychain-token', label: 'Studio', accountLogin: 'alice',
    verifiedPull: true, verifiedPush: false, verifiedAdmin: false, checkedAt: 1234 };
  const saved = registry.upsertCredentialProfile(account);
  const secret = 'ghp_TEST_ONLY_never_store';
  assert.throws(() => registry.upsertCredentialProfile({ ...account, token: secret }), { code: 'PRIVATE_DATA' });
  assert.throws(() => registry.upsertCredentialProfile({ ...account, label: secret }), { code: 'INVALID_METADATA' });
  assert.throws(() => registry.upsertProjectRepository({ ...code, credentialId: account.id,
    remoteUrl: 'https://alice:' + secret + '@github.com/studio/app.git' }), { code: 'INVALID_METADATA' });
  assert.deepEqual(new RepoRegistry(db).listCredentialProfiles(), [{ ...account, cliPath: null, updatedAt: saved.updatedAt }]);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM credential_profiles').all()).includes(secret), false);
  assert.equal(registry.upsertProjectRepository({ ...code, credentialId: account.id }).credentialId, account.id);
});

// A real subprocess exercises argument and environment boundaries, with
// synthetic accounts only. The trace records command arguments, never tokens.
function offlineGh(t) {
  const dir = temporaryDirectory(t), cliPath = join(dir, process.platform === 'win32' ? 'gh.cmd' : 'gh');
  const script = join(dir, 'fixture.cjs'), trace = join(dir, 'calls.jsonl');
  const mode = join(dir, 'mode');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(cliPath, process.platform === 'win32'
    ? '@echo off\r\n"' + process.execPath.replaceAll('%', '%%') + '" "%~dp0fixture.cjs" %*\r\n'
    : '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(script) + ' "$@"\n', { mode: 0o700 });
  writeFileSync(script, String.raw`
    const { readFileSync, appendFileSync } = require('node:fs');
    const { join } = require('node:path');
    const assert = require('node:assert/strict');
    const mode = readFileSync(join(__dirname, 'mode'), 'utf8');
    const args = process.argv.slice(2);
    const { GH_HOST, NO_COLOR, GH_PROMPT_DISABLED } = process.env;
    assert.equal(GH_HOST, 'github.com');
    assert.equal(NO_COLOR, '1');
    assert.equal(GH_PROMPT_DISABLED, '1');
    assert.deepEqual(Object.keys(process.env).filter(key => /^(?:GH|GITHUB)_.*TOKEN/i.test(key)), []);
    assert.ok(![...process.argv, ...Object.values(process.env)].some(value => /synthetic-(?:alice|bob|parent)/.test(value)));
    assert.deepEqual(args.slice(0, 4), ['auth', 'token', '--hostname', 'github.com']);
    appendFileSync(join(__dirname, 'calls.jsonl'), JSON.stringify(args) + '\n');
    if (args.includes('--user') && mode !== 'modern') {
      console.error(mode === 'offline' ? 'unavailable synthetic-diagnostic' : 'unknown flag: --user');
      process.exitCode = 1;
    } else console.log('synthetic-' + (args[5] || (mode === 'switched' ? 'bob' : 'alice')));
  `);
  function select(value) {
    writeFileSync(mode, value);
    writeFileSync(trace, '');
  }
  select('modern');
  return { cliPath, select, calls: () => readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

test('gh receives no tokens and older CLIs require an in-process check of the actual account', async t => {
  const { cliPath, select, calls } = offlineGh(t);
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
    'GH_CUSTOM_TOKEN', 'GITHUB_EXTRA_TOKEN_VALUE', 'OTHER_PRIVATE_VALUE']) {
    const prior = process.env[key];
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
    process.env[key] = 'synthetic-parent';
  }
  const profile = { kind: 'gh-cli', accountLogin: 'bob', cliPath };
  const args = ['auth', 'token', '--hostname', 'github.com'];
  const lookups = [];
  const options = { fetch: async (url, { method, headers, redirect }) => {
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(method, 'GET');
    assert.equal(redirect, 'error');
    const bearer = new Headers(headers).get('authorization');
    assert.match(bearer, /^Bearer synthetic-(alice|bob)$/);
    const login = bearer.slice('Bearer synthetic-'.length);
    lookups.push(login);
    return Response.json({ login });
  } };
  assert.deepEqual(await resolveCredentialToken(profile, options),
    { token: 'synthetic-bob', accountLogin: 'bob', authKind: 'gh-cli', host: 'github.com' });
  const result = await runHostGhCommand(profile, ['api', 'user'], options);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), { login: 'bob' });
  assert.deepEqual(calls(), [[...args, '--user', 'bob'], [...args, '--user', 'bob']]);
  assert.deepEqual(lookups, ['bob']);
  select('offline');
  await assert.rejects(resolveCredentialToken(profile, options),
    error => error.code === 'CREDENTIAL_UNAVAILABLE' && !error.message.includes('synthetic-diagnostic'));
  assert.deepEqual(calls(), [[...args, '--user', 'bob']]);
  select('legacy');
  await assert.rejects(resolveCredentialToken(profile, options), { code: 'ACCOUNT_MISMATCH' });
  assert.deepEqual(calls(), [[...args, '--user', 'bob'], args]);
  const alice = { ...profile, accountLogin: 'alice' };
  select('legacy');
  assert.equal((await resolveCredentialToken(alice, options)).token, 'synthetic-alice');
  assert.deepEqual(calls(), [[...args, '--user', 'alice'], args]);
  select('switched');
  await assert.rejects(resolveCredentialToken(alice, options), { code: 'ACCOUNT_MISMATCH' });
  assert.deepEqual(calls(), [[...args, '--user', 'alice'], args]);
  assert.deepEqual(lookups, ['bob', 'alice', 'alice', 'bob']);
});

test('Keychain and DPAPI references use only host resolvers, with identity checks and sanitized errors', async t => {
  const registry = new RepoRegistry(database(t));
  const { cliPath, calls } = offlineGh(t);
  for (const authKind of ['keychain-token', 'dpapi-token']) {
    const ref = authKind === 'keychain-token' ? { service: 'studio', account: 'alice' } : 'C:\\profile\\credential.dpapi';
    const saved = registry.upsertCredentialProfile({ id: authKind, authKind, cliPath, label: 'studio', accountLogin: 'alice',
      credentialRef: ref, host: 'github.com' });
    assert.equal(saved.credentialRef, typeof ref === 'string' ? ref : JSON.stringify(ref));
    const handled = [];
    const options = { secretResolver: profile => {
      assert.equal(profile.credentialRef, saved.credentialRef);
      return { token: 'synthetic-alice', accountLogin: 'alice', host: 'github.com' };
    }, ghHandler: ({ args, token }) => {
      handled.push(args);
      if (args[0] === 'api') return { code: 0, stdout: JSON.stringify({ login: token.slice('synthetic-'.length) }) };
      assert.equal(token, 'synthetic-alice');
      return { code: 8, stdout: 'build pending ' + token, stderr: 'waiting ' + token };
    } };
    assert.deepEqual(await resolveCredentialToken(saved, options),
      { token: 'synthetic-alice', accountLogin: 'alice', host: 'github.com', authKind });
    const result = await runHostGhCommand(saved, ['pr', 'checks', '12'], options);
    assert.equal(result.code, 8);
    assert.match(result.stdout, /build pending/);
    assert.match(result.stderr, /waiting/);
    assert.ok(!JSON.stringify(result).includes('synthetic-alice'));
    await assert.rejects(runHostGhCommand(saved, ['pr', 'checks', '12'], { ...options, secretResolver: () => 'synthetic-bob' }),
      { code: 'ACCOUNT_MISMATCH' });
    assert.deepEqual(handled.map(args => args.slice(0, 2)), [['api', 'user'], ['pr', 'checks'], ['api', 'user']]);
    assert.deepEqual(calls(), []);
    await assert.rejects(resolveCredentialToken(saved, { secretResolver: () => { throw Error('synthetic-alice'); } }),
      error => error.code === 'CREDENTIAL_UNAVAILABLE' && !String(error).includes('synthetic-alice'));
  }
  assert.ok(!JSON.stringify(registry.listCredentialProfiles()).includes('synthetic-'));
});

test('GHES uses in-process REST and GraphQL, with same-repository notification pagination and a live write permit', async t => {
  const { cliPath, calls } = offlineGh(t);
  const profile = { kind: 'keychain-token', cliPath, accountLogin: 'alice', host: 'enterprise.example' };
  const token = 'synthetic-alice';
  const origin = 'https://' + profile.host;
  const api = origin + '/api/v3', path = '/repos/studio/app/notifications';
  const requests = [];
  let next = api + path + '?page=2';
  const options = { secretResolver: () => token, fetch: async (url, { headers, method, redirect, body }) => {
    requests.push([method, url]);
    assert.equal(new Headers(headers).get('authorization'), 'Bearer ' + token);
    assert.equal(redirect, 'error');
    assert.ok(![url, body ?? ''].some(item => item.includes(token)));
    if (url === api + '/user') return Response.json({ login: 'alice' });
    if (url === api + path) return Response.json([{ id: 1 }], { headers: { Link: '<' + next + '>; rel="next"' } });
    if (url === api + path + '?page=2') return Response.json([{ id: 2 }]);
    if (url === origin + '/api/graphql') {
      const { query, variables } = JSON.parse(body);
      assert.match(query, /statusCheckRollup/);
      assert.deepEqual(variables, { owner: 'studio', name: 'app', number: 12, after: null });
      const contexts = { pageInfo: { hasNextPage: false }, nodes: [
        { name: 'build ' + token, status: 'IN_PROGRESS', isRequired: true },
        { name: 'optional', conclusion: 'FAILURE', isRequired: false },
      ] };
      const commit = { oid: 'sha', statusCheckRollup: { contexts } };
      return Response.json({ data: { repository: { pullRequest: { commits: { nodes: [{ commit }] } } } } });
    }
    assert.fail('unexpected request');
  } };
  const args = ['api', path, '--method', 'GET', '--paginate', '--slurp'];
  const pages = await runHostGhCommand(profile, args, options);
  assert.equal(pages.code, 0);
  assert.deepEqual(JSON.parse(pages.stdout), [[{ id: 1 }], [{ id: 2 }]]);
  const checks = await runHostGhCommand(profile, ['pr', 'checks', '12', '-R', 'studio/app', '--required'], options);
  assert.equal(checks.code, 8);
  assert.match(checks.stdout, /build.*pending/);
  assert.doesNotMatch(JSON.stringify(checks), /synthetic-|optional/);
  assert.deepEqual(requests.splice(0), [['GET', api + '/user'], ['GET', api + path], ['GET', next],
    ['GET', api + '/user'], ['POST', origin + '/api/graphql']]);
  for (next of ['https://elsewhere.example' + path, api + '/repos/other/private/notifications']) {
    assert.equal((await runHostGhCommand(profile, args, options)).code, 1);
    assert.deepEqual(requests.splice(0), [['GET', api + '/user'], ['GET', api + path]]);
  }
  const expired = new Error('expired');
  await assert.rejects(runHostGhCommand(profile, ['pr', 'comment', '12', '--body', 'hello', '-R', 'studio/app'],
    { ...options, beforeExecute: () => { throw expired; } }), error => error === expired);
  assert.deepEqual(requests, [['GET', api + '/user']]);
  assert.deepEqual(calls(), []);
});

test('a reported pull resumes only missing labels, assignees and reviewer requests after independent failures', async () => {
  const user = { login: 'alice', id: 7 }, repo = { id: 42, full_name: code.slug };
  const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40);
  const profile = { kind: 'keychain-token', accountLogin: user.login };
  const args = label => ['pr', 'create', '-R', code.slug, '--title', 'Layout', '--head', 'sj/work/app',
    '--base', 'release/1.0', '--draft', '--label', label, '--assignee', '@me', '--reviewer', 'bob,studio/qa'];
  const writes = [];
  let pull, unavailable = true;
  const options = {
    secretResolver: () => 'synthetic-alice',
    onPullCreated: ({ prNumber, resumed }) => writes.push(['saved', prNumber, resumed]),
    fetch: async (url, { method, body }) => {
      const path = new URL(url).pathname.replace('/repos/studio/app/', '');
      if (method === 'GET' && path === '/user') return Response.json(user);
      if (method === 'GET' && path === 'pulls') return Response.json(pull ? [pull] : []);
      if (method === 'GET' && path === 'pulls/27') return Response.json(pull);
      const data = JSON.parse(body);
      writes.push([method, path, data]);
      if (path === 'pulls') {
        pull = { number: 27, state: 'open', user, body: data.body, draft: data.draft, head: { ref: data.head, sha: headSha, repo },
          base: { ref: data.base, sha: baseSha, repo }, labels: [], assignees: [], requested_reviewers: [{ login: 'bob' }] };
      } else if (path === 'issues/27/labels') {
        if (data.labels.includes('invalid')) return new Response(null, { status: 422 });
        pull.labels.push(...data.labels.map(name => ({ name })));
      } else if (path === 'issues/27/assignees') {
        if (unavailable) return new Response(null, { status: 500 });
        pull.assignees.push(user);
      } else if (path === 'pulls/27/requested_reviewers') pull.requested_teams = [{ slug: 'qa' }];
      else throw Error('unexpected write');
      return Response.json(pull);
    },
  };
  const invalid = await runHostGhCommand(profile, args('invalid'), options);
  assert.deepEqual([invalid.code, invalid.errorCode, invalid.status, invalid.failedStep, invalid.prNumber, invalid.resumed],
    [1, 'PR_EXTRAS_FAILED', 422, 'labels', 27, false]);
  assert.equal(invalid.htmlUrl, 'https://github.com/studio/app/pull/27');
  assert.match(invalid.stderr, /422/);
  const resume = { ...options, resumePrNumber: invalid.prNumber, expectedPull: {
    accountId: user.id, repositoryId: repo.id, head: pull.head.ref, base: pull.base.ref, headSha, baseSha,
  } };
  // Only the base commit can advance. The numbered PR, both branches and
  // the actual candidate under review must still match on every retry.
  pull.base.sha = 'c'.repeat(40);
  for (const [field, property, value] of [['head', 'ref', 'different'], ['head', 'sha', 'd'.repeat(40)], ['base', 'ref', 'main']]) {
    const prior = pull[field][property], count = writes.length;
    pull[field][property] = value;
    assert.equal((await runHostGhCommand(profile, args('bug'), resume)).code, 1);
    assert.equal(writes.length, count);
    pull[field][property] = prior;
  }
  const interrupted = await runHostGhCommand(profile, args('bug'), resume);
  assert.deepEqual([interrupted.errorCode, interrupted.status, interrupted.failedStep, interrupted.resumed],
    ['PR_EXTRAS_FAILED', 500, 'assignees', true]);
  unavailable = false;
  for (const config of [resume, options]) {
    const completed = await runHostGhCommand(profile, args('bug'), config);
    assert.deepEqual([completed.code, completed.prNumber, completed.resumed], [0, 27, true]);
  }
  assert.deepEqual(writes[0].slice(0, 2), ['POST', 'pulls']);
  assert.deepEqual(writes.slice(1), [
    ['saved', 27, false], ['POST', 'issues/27/labels', { labels: ['invalid'] }],
    ['saved', 27, true], ['POST', 'issues/27/labels', { labels: ['bug'] }],
    ['POST', 'issues/27/assignees', { assignees: ['alice'] }],
    ['saved', 27, true], ['POST', 'issues/27/assignees', { assignees: ['alice'] }],
    ['POST', 'pulls/27/requested_reviewers', { reviewers: [], team_reviewers: ['qa'] }],
    ['saved', 27, true],
  ]);
  pull.user = { login: 'bob', id: 8 };
  const count = writes.length;
  assert.equal((await runHostGhCommand(profile, args('bug'), resume)).code, 1);
  assert.equal(writes.length, count);
});

test('credential redaction covers raw, URL, JSON, Basic, bearer and prefixed GitHub tokens', () => {
  const secret = 'synthetic+value/201=';
  const variants = [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64'),
    Buffer.from('x-access-token:' + secret).toString('base64')];
  const message = [...variants, 'ghp_synthetic0', 'github_pat_synthetic1', 'GH_TOKEN=synthetic2',
    'Authorization: Bearer synthetic3', 'Basic synthetic4', 'https://bot:synthetic5@github.com/team/repo',
    '{"token":"synthetic6"}', '?access_token=synthetic7', 'GH_CUSTOM_TOKEN=synthetic8',
    'GITHUB_OTHER_TOKEN_VALUE=synthetic9', 'test passed'].join('\n');
  const safe = redactCredentialSecrets(message, [secret]);
  assert.ok(!safe.includes('synthetic'));
  for (const value of variants) assert.ok(!safe.includes(value));
  assert.match(safe, /github\.com\/team\/repo/);
  assert.match(safe, /test passed/);
});

test('project aliases and the single default are scoped to each project and survive a failed switch', t => {
  const db = database(t);
  const registry = new RepoRegistry({ db });
  assert.equal(registry.upsertProjectRepository(code).isDefault, true);
  assert.equal(registry.upsertProjectRepository(art).isDefault, false);
  assert.equal(registry.upsertProjectRepository({ ...code, projectId: 'games', repoId: 'games-app' }).isDefault, true);
  assert.throws(() => registry.upsertProjectRepository({ ...art, alias: 'APP', isDefault: true }), { code: 'ALIAS_IN_USE' });
  assert.throws(() => registry.upsertProjectRepository({ ...code, isDefault: false }), { code: 'DEFAULT_REQUIRED' });
  assert.equal(registry.getProjectRepository('code').isDefault, true);
  registry.upsertProjectRepository({ repoId: 'art', isDefault: true });
  ensureRepoRegistrySchema(db);
  assert.deepEqual(registry.listProjectRepositories('media').map(r => [r.repoId, r.isDefault]),
    [['art', true], ['code', false]]);
  assert.throws(() => db.exec("UPDATE project_repositories SET isDefault=1 WHERE repoId='code'"), /UNIQUE/);
  assert.equal(registry.getProjectRepository('games-app').isDefault, true);
});

test('repository registration accepts the coordinate limits and rejects malformed names, slugs and Git branches', t => {
  const registry = new RepoRegistry(database(t));
  const limits = {
    repoId: '仓库 '.padEnd(200, 'a'), alias: '📦 app'.padEnd(200, 'b'),
    slug: 'Studio_1.example/Lib-2'.padEnd(300, 'x'), defaultBranch: 'release/版本'.padEnd(255, 'z'),
  };
  const stored = registry.upsertProjectRepository({ projectId: code.projectId, ...limits });
  for (const [key, value] of Object.entries(limits)) assert.equal(stored[key], value);
  const invalidNames = [null, '', 'x'.repeat(201), 'x'.repeat(199) + '📦', ' leading', 'trailing ', 'bad.', 'bad\ud800', '\udc00',
    ...Array.from('/\\:*?"<>|\x00\x1f\x7f', char => 'x' + char + 'y')];
  for (const [field, expected, values] of [
    ['repoId', 'INVALID_REPO_ID', invalidNames], ['alias', 'INVALID_ALIAS', invalidNames],
    ['slug', 'INVALID_REPOSITORY', [null, '', limits.slug + 'x', 'studio', '/app', 'studio/', 'studio/app/sub',
      'org/a b', 'org/💡', 'org/a?b']],
    ['defaultBranch', 'INVALID_BRANCH', [null, '', ' ', limits.defaultBranch + 'x', 'bad\ud800', 'branch/name.', 'bad..ref', 'bad@{1}',
      'bad//ref', '-option', 'hidden/.ref', 'foo.lock/bar', 'foo.lock', 'a b', 'refs/heads/', 'a/', '/a',
      ...Array.from('\\~^:?*[\x00\x1f\x7f', char => 'x' + char + 'y')]],
  ]) {
    for (const value of values) {
      assert.throws(() => registry.upsertProjectRepository({ ...art, [field]: value }),
        error => error.code === expected && /[\u4e00-\u9fff]/.test(error.message),
        field + ' ' + JSON.stringify(value));
    }
  }
  assert.deepEqual(registry.listProjectRepositories(code.projectId), [stored]);
});

test('default branches use short names on write and when reading older fully qualified branch names', t => {
  const db = database(t), registry = new RepoRegistry(db);
  const stored = registry.upsertProjectRepository({ ...code, defaultBranch: 'refs/heads/main' });
  assert.equal(stored.defaultBranch, 'main');
  assert.equal(stored.defaultBranchSource, 'explicit');
  const raw = () => db.prepare('SELECT defaultBranch FROM project_repositories WHERE repoId=?').get(code.repoId).defaultBranch;
  assert.equal(raw(), 'main');
  db.prepare('UPDATE project_repositories SET defaultBranch=? WHERE repoId=?').run('refs/heads/release/1.0', code.repoId);
  assert.equal(registry.getProjectRepository(code.repoId).defaultBranch, 'release/1.0');
  assert.equal(registry.listProjectRepositories(code.projectId)[0].defaultBranch, 'release/1.0');
  registry.upsertProjectRepository({ repoId: code.repoId, alias: 'renamed' });
  assert.equal(raw(), 'release/1.0');
});

test('HEAD cannot be a configured default branch and legacy placeholders become guesses', t => {
  const db = database(t), registry = new RepoRegistry(db);
  const assertGuess = row => {
    assert.equal(row.defaultBranch, 'main');
    assert.equal(row.defaultBranchSource, 'guessed');
  };
  for (const defaultBranch of ['HEAD', 'refs/heads/HEAD', 'head', 'refs/heads/HeAd']) {
    assert.throws(() => registry.upsertProjectRepository({ ...code, defaultBranch }),
      { code: 'INVALID_BRANCH', message: '默认分支不能填写 HEAD，请填写具体的 Git 分支名称。' });
  }
  assert.equal(registry.getProjectRepository(code.repoId), null);
  assertGuess(registry.upsertProjectRepository(code));
  assertGuess(registry.upsertProjectRepository({ ...art, defaultBranch: undefined }));
  assertGuess(registry.upsertProjectRepository({ ...code, defaultBranch: 'HEAD', defaultBranchSource: 'guessed' }));
  assert.throws(() => registry.upsertProjectRepository({ ...code, defaultBranch: 'HEAD', defaultBranchSource: 'remote' }),
    { code: 'INVALID_BRANCH' });

  const raw = () => db.prepare('SELECT defaultBranch, defaultBranchSource FROM project_repositories WHERE repoId=?').get(code.repoId);
  assertGuess(raw());
  db.exec("UPDATE project_repositories SET defaultBranch='HEAD', defaultBranchSource='explicit' WHERE repoId='code'");
  assertGuess(registry.getProjectRepository(code.repoId));
  assertGuess(registry.listProjectRepositories(code.projectId).find(row => row.repoId === code.repoId));
  ensureRepoRegistrySchema(db);
  assertGuess(raw());

  db.exec("UPDATE project_repositories SET defaultBranch='refs/heads/HeAd' WHERE repoId='code'");
  db.exec('ALTER TABLE project_repositories DROP COLUMN defaultBranchSource');
  ensureRepoRegistrySchema(db);
  ensureRepoRegistrySchema(db);
  assertGuess(raw());
  assert.equal(registry.getProjectRepository(art.repoId).defaultBranchSource, 'explicit');
});

test('default branch provenance survives migration, partial edits and repeated schema setup', t => {
  const db = database(t);
  const registry = new RepoRegistry(db);
  const branch = input => {
    const { defaultBranch, defaultBranchSource } = registry.upsertProjectRepository(input);
    return [defaultBranch, defaultBranchSource];
  };
  assert.deepEqual(branch(code), ['main', 'guessed']);
  assert.throws(() => branch({ ...art, defaultBranch: ' ', defaultBranchSource: 'explicit' }), { code: 'INVALID_BRANCH' });
  assert.deepEqual(branch({ ...art, defaultBranch: 'release/1.0' }), ['release/1.0', 'explicit']);
  db.exec('ALTER TABLE project_repositories DROP COLUMN defaultBranchSource');
  ensureRepoRegistrySchema(db);
  const sources = () => new RepoRegistry(db).listProjectRepositories(code.projectId)
    .map(repo => [repo.defaultBranch, repo.defaultBranchSource]);
  assert.deepEqual(sources(), [['main', 'explicit'], ['release/1.0', 'explicit']]);
  assert.deepEqual(branch({ ...code, defaultBranch: 'main' }), ['main', 'explicit']);
  assert.deepEqual(branch({ ...art, defaultBranch: 'trunk', defaultBranchSource: 'remote' }), ['trunk', 'remote']);
  assert.deepEqual(branch({ repoId: art.repoId, alias: 'images' }), ['trunk', 'remote']);
  assert.throws(() => branch({ ...art, defaultBranchSource: 'invalid' }), { code: 'INVALID_BRANCH_SOURCE' });
  assert.deepEqual(sources(), [['main', 'explicit'], ['trunk', 'remote']]);
  assert.deepEqual(branch({ ...code, defaultBranch: 'main', defaultBranchSource: 'guessed' }), ['main', 'guessed']);
  assert.deepEqual(sources(), [['main', 'guessed'], ['trunk', 'remote']]);
});

const revisions = { executionEpoch: 3, topologyRevision: 7, capabilityRevision: 9 };
const push = { kind: 'git_push', orgId: 'editor', workRef: 'work', projectId: 'media', repoId: 'art',
  targetRef: 'refs/heads/feat/layout', userOriginGrant: 'release-merge', workBirthGrant: 'branch-write',
  parentChainGrant: ['release-merge', 'branch-write'], orgRepoPolicy: { repoAccessRole: 'branch-write' },
  current: revisions, activeOperationPermit: { ...revisions, notPausedOrStopped: true } };

test('child policies narrow inherited repositories and roles without changing historical work grants', t => {
  const registry = new RepoRegistry(database(t));
  const nodes = [{ id: 'editor', parent: 'design' }, { id: 'design', parent: 'studio' }, { id: 'studio' }];
  const resolve = () => registry.resolveEffectiveOrgRepos('editor', nodes);
  registry.upsertProjectRepository(code);
  registry.upsertProjectRepository(art);
  assert.deepEqual(resolve(), []);
  const historical = { ...push, kind: 'read', birthRepoGrant: 'none' };
  const studio = registry.setOrgRepoPolicy({ projectId: 'media', orgId: 'studio',
    repoAccessRole: 'branch-write', protectedBranches: ['stable/*'] });
  assert.deepEqual(resolve().map(r => r.repoId), ['code', 'art']);
  const design = registry.setOrgRepoPolicy({ projectId: 'media', orgId: 'design',
    repoAccessRole: 'read-verify', boundRepoIds: ['art'] });
  const editor = registry.setOrgRepoPolicy({ projectId: 'media', orgId: 'editor',
    repoAccessRole: 'release-merge', boundRepoIds: ['code', 'art'] });
  const inherited = resolve();
  assert.deepEqual(inherited.map(r => [r.repoId, r.repoAccessRole, r.parentChainGrant]),
    [['art', 'read-verify', 'read-verify']]);
  assert.ok(inherited[0].protectedBranches.includes('stable/*'));
  assert.deepEqual(resolveEffectiveOrgRepos('editor', [
    { ...nodes[0], policies: [editor] }, { ...nodes[1], policies: [design] },
    { ...nodes[2], policies: [studio], repositories: registry.listProjectRepositories('media') },
  ]), inherited);
  const binding = { orgRepoPolicy: inherited[0], parentChainGrant: inherited[0].parentChainGrant };
  assert.equal(evaluateRepoPermission({ ...historical, ...binding }).code, 'BIRTH_GRANT_REQUIRED');
  assert.equal(evaluateRepoPermission({ ...push, ...binding, kind: 'read' }).allowed, true);
  assert.equal(evaluateRepoPermission({ ...push, ...binding }).allowed, false);
  registry.setOrgRepoPolicy({ ...design, boundRepoIds: [] });
  assert.deepEqual(resolve(), []);
  registry.setOrgRepoPolicy({ ...design, boundRepoIds: null, repoAccessRole: 'none' });
  assert.deepEqual(resolve(), []);
  assert.throws(() => registry.resolveEffectiveOrgRepos('editor', nodes.slice(0, 2)), { code: 'INVALID_TREE' });
  assert.throws(() => registry.resolveEffectiveOrgRepos('editor', [...nodes.slice(0, 2),
    { id: 'studio', parent: 'editor' }]), { code: 'INVALID_TREE' });
});

test('each permission source independently limits an otherwise authorized push', () => {
  assert.deepEqual(evaluateRepoPermission(push), { allowed: true, effectiveRole: 'branch-write' });
  const deny = (overrides, code) => {
    const result = evaluateRepoPermission({ ...push, ...overrides });
    assert.equal(result.allowed, false, JSON.stringify(overrides));
    assert.equal(result.code, code);
  };
  deny({ userOriginGrant: { role: 'release-merge', repoIds: ['code'] } }, 'USER_GRANT_REQUIRED');
  deny({ workBirthGrant: undefined }, 'BIRTH_GRANT_REQUIRED');
  deny({ workBirthGrant: { birthRepoGrant: 'none', role: 'branch-write' } }, 'BIRTH_GRANT_REQUIRED');
  deny({ parentChainGrant: ['release-merge', 'read-verify', 'branch-write'] }, 'ROLE_DENIED');
  deny({ orgRepoPolicy: { repoAccessRole: 'read-verify' } }, 'ROLE_DENIED');
  for (const branch of ['main', 'master', 'release/v2', 'stable/v1']) {
    deny({ targetRef: 'refs/heads/' + branch, orgRepoPolicy: { ...push.orgRepoPolicy, protectedBranches: ['stable/*'] } },
      'PROTECTED_BRANCH');
  }
  deny({ activeOperationPermit: { ...push.activeOperationPermit, notPausedOrStopped: false } }, 'PERMIT_INVALID');
  for (const [key, revision] of Object.entries(revisions)) {
    deny({ current: { ...revisions, [key]: revision + 1 } }, 'PERMIT_INVALID');
  }
});

test('every grant can narrow pushes, PR actions, branches and draft access independently', () => {
  const role = 'release-merge';
  const head = 'sj/work/art', base = 'release/1.0';
  const request = { ...push, userOriginGrant: role, workBirthGrant: role, parentChainGrant: role,
    orgRepoPolicy: role, targetRef: 'refs/heads/' + head, headBranch: head, baseBranch: base, draft: true };
  const layers = ['userOriginGrant', 'workBirthGrant', 'birthRepoGrant', 'orgRepoPolicy', 'repoGrant', 'repoRoles', 'parentChainGrant'];
  for (const layer of layers) {
    const decide = (kind, limits, override) => {
      const grant = { role, ...limits };
      const value = layer === 'repoRoles' ? { art: grant } : layer === 'parentChainGrant' ? [role, grant] : grant;
      return evaluateRepoPermission({ ...request, kind, [layer]: value, ...override });
    };
    const deny = (kind, limits, code, override) => {
      const result = decide(kind, limits, override);
      assert.equal(result.allowed, false, layer + ' ' + kind);
      assert.equal(result.code, code, layer + ' ' + kind);
    };
    for (const kind of ['git_push', 'git-receive-pack', 'git-receive-advertise'])
      deny(kind, { allowPush: false }, 'PUSH_DENIED');
    deny('gh_pr_create', { allowedActions: ['gh_pr_edit'] }, 'ACTION_DENIED');
    deny('gh_pr_edit', { allowedActions: ['gh_pr_edit'] }, 'ACTION_DENIED', { action: 'comment' });
    deny('gh_pr_edit', { baseBranch: base }, 'BASE_BRANCH_DENIED', { targetRef: '17', baseBranch: 'main' });
    for (const key of ['taskBranch', 'headBranch', 'boundPrBranch'])
      deny('git_push', { [key]: 'sj/work/code' }, 'HEAD_BRANCH_DENIED');
    deny('gh_pr_create', { draftOnly: true }, 'DRAFT_REQUIRED', { draft: false });
    for (const kind of ['gh_pr_ready', 'gh_pr_merge']) deny(kind, { draftOnly: true }, 'DRAFT_REQUIRED');
    assert.equal(decide('gh_pr_create', { draftOnly: true, baseBranch: base, headBranch: head }).allowed, true);
    assert.equal(decide('gh_read', { allowedActions: [], allowPush: false, draftOnly: true }).allowed, true);
  }
});

test('saved ancestor restrictions intersect with repository grants and conflicting branches fail closed', t => {
  const db = database(t);
  const registry = new RepoRegistry(db);
  registry.upsertProjectRepository(art);
  const org = { orgId: 'studio', projectId: 'media', repoAccessRole: 'branch-write' };
  registry.setOrgRepoPolicy({ ...org, allowPush: false, draftOnly: true,
    baseBranch: 'release/1.0', allowedActions: ['gh_pr_create', 'gh_pr_edit', 'gh_pr_comment'] });
  registry.setOrgRepoPolicy({ ...org, repoAccessRole: 'release-merge' });
  registry.setOrgRepoPolicy({ ...org, orgId: 'editor', draftOnly: false, allowPush: true,
    allowedActions: ['gh_pr_create', 'gh_pr_edit', 'git_push'] });
  const [policy] = new RepoRegistry(db).resolveEffectiveOrgRepos('editor', [{ id: 'studio' }, { id: 'editor', parent: 'studio' }]);
  assert.deepEqual(policy.allowedActions, ['gh_pr_create', 'gh_pr_edit']);
  const request = { ...push, kind: 'gh_pr_create', draft: true, orgRepoPolicy: policy,
    repoGrant: { role: 'branch-write', boundPrBranch: 'feat/layout', taskBranch: 'sj/work/art' },
    repoRoles: { art: { repoAccessRole: 'branch-write', allowedActions: ['gh_pr_create'],
      userOriginGrant: { role: 'branch-write', headBranch: push.targetRef } } } };
  assert.deepEqual(evaluateRepoPermission(request).constraints, { allowPush: false, draftOnly: true,
    baseBranch: 'release/1.0', allowedActions: ['gh_pr_create'], headBranch: 'feat/layout', boundPrBranch: 'feat/layout' });
  for (const limits of [{ headBranch: 'other' }, { baseBranch: 'main' }, { allowPush: 1 }, { allowedActions: 'all' }]) {
    assert.equal(evaluateRepoPermission({ ...request, birthRepoGrant: { role: 'branch-write', ...limits } }).code,
      'INVALID_GRANT_CONSTRAINTS');
  }
});

test('production deployment needs an explicit action and a release role throughout the grant chain', t => {
  const db = database(t);
  const registry = new RepoRegistry(db);
  registry.upsertProjectRepository(art);
  const org = { orgId: 'editor', projectId: 'media', repoAccessRole: 'release-merge' };
  const decide = (overrides = {}) => evaluateRepoPermission({
    ...push, kind: 'prod_deploy', targetRef: '12', workBirthGrant: 'release-merge', parentChainGrant: 'release-merge',
    orgRepoPolicy: new RepoRegistry(db).getOrgRepoPolicy(org.orgId, org.projectId), ...overrides,
  });
  registry.setOrgRepoPolicy(org);
  assert.equal(decide().code, 'ACTION_DENIED');
  assert.equal(decide({ kind: 'gh_pr_merge' }).allowed, true);
  assert.equal(decide({ allowedActions: ['prod_deploy'] }).allowed, false, 'request fields cannot grant permission');
  const deploy = { role: 'release-merge', allowedActions: ['prod_deploy'] };
  assert.equal(decide({ userOriginGrant: deploy }).allowed, true);
  registry.setOrgRepoPolicy({ ...org, allowedActions: ['gh_pr_merge'] });
  assert.equal(decide({ userOriginGrant: deploy }).code, 'ACTION_DENIED');
  registry.setOrgRepoPolicy({ ...org, allowedActions: ['prod_deploy'] });
  assert.deepEqual(decide().constraints.allowedActions, ['prod_deploy']);
  assert.equal(decide().allowed, true);
  assert.equal(decide({ kind: 'gh_pr_merge' }).code, 'ACTION_DENIED');
  assert.equal(decide({ birthRepoGrant: { ...deploy, allowedActions: [] } }).code, 'ACTION_DENIED');
  assert.equal(decide({ repoGrant: { ...deploy, draftOnly: true } }).code, 'DRAFT_REQUIRED');
  assert.equal(decide({ activeOperationPermit: undefined }).code, 'PERMIT_INVALID');
  for (const role of ['read-verify', 'branch-write']) {
    assert.equal(decide({ userOriginGrant: { ...deploy, role } }).code, 'ROLE_DENIED');
    assert.equal(decide({ parentChainGrant: [deploy, role] }).code, 'ROLE_DENIED');
    assert.equal(decide({ repoRoles: { art: { ...deploy, role } } }).code, 'ROLE_DENIED');
    registry.setOrgRepoPolicy({ ...org, repoAccessRole: role });
    assert.equal(decide().code, 'ROLE_DENIED');
    registry.setOrgRepoPolicy(org);
  }
});

test('current repository roles cannot retroactively supply either original grant for a write', () => {
  const request = { ...push, workBirthGrant: undefined, parentChainGrant: 'release-merge',
    repoRoles: { art: 'release-merge' }, orgRepoPolicy: { repoAccessRole: 'release-merge' } };
  const grants = [undefined, 'none', 'read-verify', 'branch-write', 'release-merge'];
  for (const userOriginGrant of grants) for (const birthRepoGrant of grants) {
    const check = (kind, overrides) => evaluateRepoPermission({ ...request, kind, userOriginGrant, birthRepoGrant, ...overrides });
    const pair = [userOriginGrant, birthRepoGrant];
    const label = JSON.stringify(pair);
    assert.equal(check('git_fetch').allowed, !pair.includes('none'), label);
    if (pair.includes(undefined) && !pair.includes('none')) assert.equal(check('gh_read').effectiveRole, 'read-verify');
    const canWrite = pair.every(role => role === 'branch-write' || role === 'release-merge');
    for (const kind of ['git_push', 'git-receive-advertise', 'gh_pr_create', 'gh_pr_edit'])
      assert.equal(check(kind).allowed, canWrite, kind + ' ' + label);
    const canRelease = pair.every(role => role === 'release-merge');
    for (const kind of ['gh_pr_merge', 'gh_release'])
      assert.equal(check(kind).allowed, canRelease, kind + ' ' + label);
    assert.equal(check('prod_deploy').allowed, false, label);
    assert.equal(check('prod_deploy', { repoGrant: { role: 'release-merge', allowedActions: ['prod_deploy'] } }).allowed,
      canRelease, 'prod_deploy ' + label);
  }
  const granted = { ...request, birthRepoGrant: 'branch-write' };
  assert.equal(evaluateRepoPermission({ ...granted, workBirthGrant: 'none' }).allowed, false);
  assert.equal(evaluateRepoPermission({ ...granted, repoRoles: { art: 'read-verify' } }).allowed, false);
  assert.equal(evaluateRepoPermission({ ...granted, kind: 'read', repoRoles: { code: 'release-merge' } }).allowed, false);
});

const intent = { idempotencyKey: 'push-layout', kind: 'git_push', orgId: 'editor', workRef: 'work',
  runId: 'run', assignmentId: 'assignment', repoId: 'art', targetRef: push.targetRef,
  authorityRevision: 4, executionEpoch: 3, expectedBefore: { headSha: 'old', baseSha: 'main' },
  expectedAfter: { headSha: 'new', baseSha: 'main' } };

test('legacy SQLite constraints migrate in place and an unsent operation can be retried under a new epoch', async t => {
  const db = database(t);
  db.exec(`
    CREATE TABLE external_operations (
      operationId TEXT PRIMARY KEY, idempotencyKey TEXT NOT NULL, kind TEXT NOT NULL, orgId TEXT NOT NULL,
      workRef TEXT NOT NULL, runId TEXT NOT NULL, assignmentId TEXT NOT NULL, repoId TEXT NOT NULL,
      targetRef TEXT NOT NULL, environment TEXT, expectedBeforeJson TEXT NOT NULL, expectedAfterJson TEXT NOT NULL,
      authorityRevision ANY NOT NULL, executionEpoch INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('prepared','submitted','observed','conflict','unknown','not_applied')),
      errorText TEXT, resultJson TEXT, issuedAt INTEGER NOT NULL, submittedAt INTEGER, observedAt INTEGER,
      CHECK((state='prepared')=(submittedAt IS NULL)),
      CHECK((state IN ('observed','conflict','not_applied'))=(observedAt IS NOT NULL))
    ) STRICT;
    CREATE UNIQUE INDEX external_key ON external_operations(idempotencyKey) WHERE state<>'not_applied';
    INSERT INTO external_operations VALUES
      ('old','push-layout','git_push','editor','work','run','assignment','art','refs/heads/feat/layout',NULL,
      '{"headSha":"old","baseSha":"main"}','{"headSha":"new","baseSha":"main"}',4,3,'prepared',NULL,NULL,1000,NULL,NULL),
      ('complete','complete','git_push','editor','work','run','assignment','art','refs/heads/other',NULL,
      '{"headSha":"1"}','{"headSha":"2"}',4,3,'observed',NULL,'{"headSha":"2"}',1000,1001,1002);
  `);
  const ledger = new ExternalOperationLedger(db);
  ensureRepoRegistrySchema({ store: { db } });
  assert.equal(ledger.getOperation('old').leaseId, null);
  assert.equal(ledger.getOperation('complete').result.headSha, '2');
  assert.deepEqual(ledger.getUnresolvedOperations(), []);
  assert.deepEqual(ledger.getUnresolvedOperations({ includePrepared: true }).map(op => op.operationId), ['old']);
  const next = { ...intent, runId: 'next', executionEpoch: 4, leaseId: 'lease-2' };
  assert.throws(() => ledger.prepareOperation(next), { code: 'IDEMPOTENCY_MISMATCH' });
  await ledger.reconcilePendingOperations({ activeLeaseIds: ['lease-2'] });
  const expired = ledger.getOperation('old');
  assert.equal(expired.state, 'aborted_before_submit');
  assert.equal(expired.submittedAt, null);
  assert.throws(() => ledger.markSubmitted('old'), { code: 'ALREADY_SETTLED' });
  const retry = ledger.prepareOperation(next);
  assert.notEqual(retry.operationId, 'old');
  ledger.markSubmitted(retry.operationId);
  ledger.clearSending(retry.operationId);
  assert.equal((await ledger.reconcileOperation(retry.operationId, op => op.expectedAfter)).state, 'observed');
  ensureRepoRegistrySchema(db);
  assert.deepEqual(ledger.getOperation('old'), expired);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('upgrading a ledger unlocks only legacy conflicts with a confirmed remote ng report', t => {
  const db = database(t);
  db.exec(`
    CREATE TABLE external_operations (
      operationId TEXT PRIMARY KEY, idempotencyKey TEXT NOT NULL, kind TEXT NOT NULL, orgId TEXT NOT NULL,
      workRef TEXT NOT NULL, runId TEXT NOT NULL, assignmentId TEXT NOT NULL, repoId TEXT NOT NULL,
      targetRef TEXT NOT NULL, environment TEXT, expectedBeforeJson TEXT NOT NULL, expectedAfterJson TEXT NOT NULL,
      authorityRevision ANY NOT NULL, executionEpoch INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('prepared','submitted','observed','conflict','unknown','not_applied','aborted_before_submit')),
      errorText TEXT, resultJson TEXT, issuedAt INTEGER NOT NULL, submittedAt INTEGER, observedAt INTEGER,
      leaseId TEXT, batchId TEXT, refOutcome TEXT, refDetailsJson TEXT
    ) STRICT;
    CREATE UNIQUE INDEX external_key ON external_operations(idempotencyKey)
      WHERE state NOT IN ('aborted_before_submit','not_applied');
  `);
  for (const [name, report] of [['declined', { status: 'ng' }], ['reported', { report: 'ng' }],
    ['ambiguous', { status: 'ok', report: 'ng' }], ['diverged', null]]) {
    db.prepare(`INSERT INTO external_operations VALUES
      (?,?,'git_push','editor','work','run','assignment','art',?,NULL,?,?,4,3,'conflict',NULL,?,1000,1001,1002,
       'old-lease','old-batch','failed',?)`).run(name, name, 'refs/heads/' + name,
      JSON.stringify(intent.expectedBefore), JSON.stringify(intent.expectedAfter),
      report ? null : JSON.stringify({ headSha: 'third' }), report && JSON.stringify(report));
  }
  const ledger = new ExternalOperationLedger(db);
  ensureRepoRegistrySchema(db);
  assert.equal(ledger.getOperation('declined').state, 'failed');
  assert.deepEqual(ledger.getOperation('declined').refDetails, { status: 'ng' });
  assert.equal(ledger.getOperation('reported').state, 'failed');
  assert.equal(ledger.getOperation('reported').errorText, ledger.getOperation('declined').errorText);
  assert.equal(ledger.getOperation('ambiguous').state, 'conflict');
  assert.equal(ledger.getOperation('diverged').state, 'conflict');
  assert.deepEqual(ledger.getOperation('diverged').result, { headSha: 'third' });
  const retry = name => ledger.prepareOperation({ ...intent, workRef: 'next', idempotencyKey: name,
    targetRef: 'refs/heads/' + name, leaseId: 'new-lease' });
  assert.throws(() => retry('diverged'), { code: 'CONFLICT' });
  assert.equal(ledger.markSubmitted(retry('declined').operationId).state, 'submitted');
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('a reopened ledger immediately recovers unexpired dead leases and leaves confirmed live owners untouched', async t => {
  const file = join(temporaryDirectory(t), 'ledger.sqlite');
  const input = (name, leaseId = 'crashed') => ({ ...intent, leaseId, idempotencyKey: name, targetRef: 'refs/heads/' + name });
  const old = new DatabaseSync(file);
  try {
    const ledger = new ExternalOperationLedger(old);
    old.exec('CREATE TABLE slot_leases(leaseId TEXT PRIMARY KEY, status TEXT, expiresAt INTEGER)');
    for (const id of ['crashed', 'held'])
      old.prepare("INSERT INTO slot_leases VALUES(?,'leased',?)").run(id, Date.now() + 3_600_000);
    for (const name of ['unsent', 'applied', 'unchanged', 'uncertain', 'diverged', 'live-unsent', 'live-sent']) {
      const attempt = ledger.prepareOperation(input(name, name.startsWith('live-') ? 'held' : 'crashed'));
      if (!name.endsWith('unsent')) ledger.markSubmitted(attempt.operationId);
      if (name === 'uncertain') ledger.markUnknown(attempt.operationId);
    }
    // Model a restarted process with the same PID. The live sender retains
    // its original start token, while the dead sender's deadline is unexpired.
    old.exec("UPDATE external_operations SET sendingStartedAt=0 WHERE leaseId='crashed' AND sendingPid IS NOT NULL");
  } finally { old.close(); }
  const db = new DatabaseSync(file);
  try {
    const recovery = new ExternalOperationLedger(db);
    const attempts = new Map(recovery.getUnresolvedOperations({ includePrepared: true }).map(op => [op.idempotencyKey, op]));
    const get = name => recovery.getOperation(attempts.get(name).operationId);
    const probes = [];
    await recovery.reconcilePendingOperations({ activeLeaseIds: new Set(['held']), probeOperation: async op => {
      probes.push([op.idempotencyKey, db.isTransaction, get('unsent').state]);
      if (op.idempotencyKey === 'uncertain') throw Error('provider unavailable');
      if (op.idempotencyKey === 'diverged') return { status: 'reconciled_applied', snapshot: { headSha: 'third' } };
      return { status: op.idempotencyKey === 'applied' ? 'reconciled_applied' : 'reconciled_not_applied' };
    } });
    assert.deepEqual(probes.sort(), ['applied', 'diverged', 'uncertain', 'unchanged'].map(name => [name, false, 'aborted_before_submit']));
    assert.equal(get('applied').state, 'observed');
    assert.equal(get('applied').result.status, 'reconciled_applied');
    assert.equal(get('unchanged').state, 'not_applied');
    assert.equal(get('unchanged').result.status, 'reconciled_not_applied');
    assert.equal(get('uncertain').state, 'unknown');
    assert.equal(get('diverged').state, 'conflict');
    assert.deepEqual(get('live-unsent'), attempts.get('live-unsent'));
    assert.deepEqual(get('live-sent'), attempts.get('live-sent'));
    assert.throws(() => recovery.prepareOperation(input('uncertain')), { code: 'RECONCILE_REQUIRED' });
    // A subsequent cold start has no live owners, even though both old
    // deadlines are still in the future. Neither row should wait on a timer.
    assert.equal(db.prepare("SELECT count(*) n FROM slot_leases WHERE status='leased' AND expiresAt>?").get(Date.now()).n, 2);
    const restarted = new ExternalOperationLedger(db, { isPidAlive: () => false });
    const retried = [];
    await restarted.reconcilePendingOperations({ activeLeaseIds: new Set(), probeOperation: op => {
      retried.push(op.idempotencyKey);
      return op.expectedBefore;
    } });
    assert.deepEqual(retried.sort(), ['live-sent', 'uncertain']);
    assert.equal(get('live-sent').state, 'not_applied');
    assert.equal(get('live-unsent').state, 'aborted_before_submit');
    assert.equal(get('diverged').state, 'conflict');
    for (const name of ['unsent', 'unchanged']) {
      const retry = recovery.prepareOperation({ ...input(name, 'next'), executionEpoch: 4, runId: 'new-run' });
      assert.notEqual(retry.operationId, get(name).operationId);
      assert.equal(recovery.markSubmitted(retry.operationId).state, 'submitted');
    }
  } finally { db.close(); }
});

function submittedDeployment(t, identity = {}, deploymentId, db = database(t)) {
  const ledger = new ExternalOperationLedger(db);
  const request = { ...intent, kind: 'prod_deploy', operationId: 'op-requested', idempotencyKey: 'deploy-v2',
    targetRef: 'production', environment: 'production',
    expectedBefore: { ...identity, environment: 'production', revision: 'a'.repeat(40) },
    expectedAfter: { ...identity, environment: 'production', revision: 'b'.repeat(40) } };
  ledger.prepareOperation(request);
  ledger.markSubmitted(request.operationId);
  if (deploymentId != null) ledger.recordDeploymentId(request.operationId, deploymentId);
  ledger.clearSending(request.operationId);
  return { db, ledger, request };
}

test('R6-04 production recovery needs an explicit negative status before permitting a retry', async t => {
  const raw = submittedDeployment(t, { operationId: 'op-requested' });
  const unresolved = await raw.ledger.reconcileOperation(raw.request.operationId, () => raw.request.expectedBefore);
  assert.equal(unresolved.state, 'unknown');
  assert.equal(unresolved.result.status, 'unknown_external');
  assert.throws(() => raw.ledger.prepareOperation(raw.request), { code: 'RECONCILE_REQUIRED' });
  const identity = { slug: art.slug, repoId: art.repoId, credentialId: 'profile', accountId: 7, repositoryId: 8 };
  for (const projected of [false, true]) {
    const { ledger, request } = submittedDeployment(t, identity, 17);
    const { operationId, expectedBefore } = request;
    const inspect = live => ledger.reconcileDeployOperation(operationId, {
      observers: { inspectProductionDeployment: projected ? productionDeploymentObserver(() => live) : () => live },
    });
    for (const live of [
      { operationId, deploymentId: 17, snapshot: expectedBefore },
      { operationId, snapshot: { ...expectedBefore, deploymentId: 17 } },
      { operationId, deploymentId: 17, state: 'not_deployed', snapshot: { ...expectedBefore, status: 'success' } },
      { operationId, deploymentId: 17, status: 'not_applied', snapshot: { ...expectedBefore, deploymentId: 18 } },
    ]) {
      const pending = await inspect(live);
      assert.equal(pending.state, 'unknown');
      assert.equal(pending.result.status, 'unknown_external');
      assert.throws(() => ledger.prepareOperation(request), { code: 'RECONCILE_REQUIRED' });
    }
    const settled = await inspect({ operationId, snapshot: { ...expectedBefore, deploymentId: 17, state: 'not_deployed' } });
    assert.equal(settled.state, 'not_applied');
    assert.equal(settled.result.deploymentId, 17);
    assert.equal(ledger.prepareOperation({ ...request, operationId: 'retry' }).state, 'prepared');
  }
});

test('R6-04 invalid or conflicting outer and nested deployment IDs never prove either outcome', async t => {
  for (const projected of [false, true]) {
    const { ledger, request } = submittedDeployment(t, { repoId: art.repoId, slug: art.slug });
    const { operationId, expectedBefore, expectedAfter } = request;
    for (const [snapshot, status] of [[expectedAfter, 'deployed'], [expectedBefore, 'not_deployed']]) {
      for (const [outer, inner] of [[17, 18], ['17', 17], [0, 0], [1.5, 1.5], [-3, -3],
        [Number.MAX_SAFE_INTEGER + 1, undefined], [undefined, ' '], ['', ''], [true, true]]) {
        const read = () => ({ operationId, status, deploymentId: outer, snapshot: { ...snapshot, deploymentId: inner } });
        const pending = await ledger.reconcileDeployOperation(operationId, {
          observers: { inspectProductionDeployment: projected ? productionDeploymentObserver(read) : read },
        });
        assert.equal(pending.state, 'unknown', JSON.stringify([projected, status, outer, inner]));
        assert.equal(pending.result.status, 'unknown_external');
        assert.equal(pending.expectedAfter.deploymentId, undefined);
        assert.throws(() => ledger.prepareOperation(request), { code: 'RECONCILE_REQUIRED' });
      }
    }
  }
});

test('R6-05 recovery pins the observed deployment ID in the same SQLite update as success, including after restart', async t => {
  for (const source of ['github', 'custom', 'projected']) {
    const path = join(temporaryDirectory(t), 'operations.db');
    const db = new DatabaseSync(path);
    const { ledger, request } = submittedDeployment(t, { repoId: art.repoId, slug: art.slug }, undefined, db);
    const { operationId, expectedAfter } = request;
    const deploymentId = source === 'github' ? 17 : 'release-327';
    try {
      const { submittedAt } = ledger.markUnknown(operationId, { requireRemoteInspection: true });
      // A split write, even within a transaction, must fail this test.
      db.exec(`CREATE TEMP TRIGGER require_matching_deployment_id BEFORE UPDATE ON external_operations
        WHEN NEW.state = 'observed' AND (
          json_extract(OLD.expectedAfterJson, '$.deploymentId') IS NOT NULL OR
          json_extract(NEW.expectedAfterJson, '$.deploymentId') IS NULL OR
          json_extract(NEW.expectedAfterJson, '$.deploymentId') IS NOT json_extract(NEW.resultJson, '$.deploymentId'))
        BEGIN SELECT RAISE(ABORT, 'deployment ID missing or recorded separately'); END`);
      const read = () => ({ operationId, status: 'observed', snapshot: { ...expectedAfter, deploymentId } });
      const settled = await ledger.reconcileDeployOperation(operationId, source === 'github' ? {
        openDeploymentReader: () => async path => path.includes('/statuses?')
          ? [{ id: 59, state: 'success', environment: 'production' }]
          : [{ id: deploymentId, sha: expectedAfter.revision, environment: 'production', production_environment: true,
            payload: { operationId }, created_at: new Date(submittedAt).toISOString() }],
      } : { observers: { inspectProductionDeployment: source === 'projected' ? productionDeploymentObserver(read) : read } });
      assert.equal(settled.state, 'observed', source);
      assert.equal(settled.expectedAfter.deploymentId, deploymentId);
      assert.equal(settled.result.deploymentId, deploymentId);
    } finally { db.close(); }
    const reopened = new DatabaseSync(path);
    try {
      const recovery = new ExternalOperationLedger(reopened);
      const settled = recovery.getOperation(operationId);
      assert.deepEqual(settled.expectedAfter, { ...expectedAfter, deploymentId });
      assert.equal(settled.result.deploymentId, deploymentId);
      assert.deepEqual(recovery.prepareOperation(request), settled);
      assert.throws(() => recovery.prepareOperation({ ...request, expectedAfter: { ...expectedAfter, deploymentId: 18 } }),
        { code: 'IDEMPOTENCY_MISMATCH' });
    } finally { reopened.close(); }
  }
});

test('R6-05 a late read cannot replace an ID recorded by the sender during inspection', async t => {
  const db = database(t), sender = new ExternalOperationLedger(db);
  const { operationId, expectedAfter } = sender.prepareOperation({ ...intent, kind: 'prod_deploy', targetRef: 'production',
    environment: 'production', expectedBefore: { revision: 'a'.repeat(40) }, expectedAfter: { revision: 'b'.repeat(40) } });
  const pending = sender.markSubmitted(operationId);
  sender.markUnknown(operationId, { requireRemoteInspection: true });
  const recovery = new ExternalOperationLedger(db, { now: () => pending.sendingUntil + 1 });
  const delayed = Promise.withResolvers();
  const reading = recovery.reconcileDeployOperation(operationId, {
    observers: { inspectProductionDeployment: () => delayed.promise },
  });
  sender.recordDeploymentId(operationId, 17);
  delayed.resolve({ operationId, status: 'deployed', deploymentId: 18, snapshot: expectedAfter });
  const current = await reading;
  assert.equal(current.state, 'unknown');
  assert.equal(current.expectedAfter.deploymentId, 17);
  assert.equal(current.result.status, 'unknown_external');
  sender.clearSending(operationId);
  const inspect = deploymentId => recovery.reconcileDeployOperation(operationId, {
    observers: { inspectProductionDeployment: () => ({ operationId, deploymentId, status: 'observed', snapshot: current.expectedAfter }) },
  });
  assert.equal((await inspect(18)).state, 'unknown');
  assert.equal((await inspect(17)).state, 'observed');
});

test('R5-04 deployment recovery rejects contradictory claims and another provider ID before retry or acceptance', async t => {
  const identity = { slug: art.slug, repoId: art.repoId, credentialId: 'profile', accountId: 7, repositoryId: 8 };
  for (const projected of [false, true]) {
    const { db, ledger, request } = submittedDeployment(t, identity, 17);
    const { operationId, expectedBefore, expectedAfter } = ledger.getOperation(request.operationId);
    const before = { ...expectedBefore, operationId, deploymentId: 17, status: 'not_deployed' };
    const after = { ...expectedAfter, operationId, status: 'deployed' };
    let reads = 0;
    const observe = live => {
      const read = query => {
        assert.equal(query.operationId, operationId);
        assert.equal(query.deploymentId, 17);
        reads++;
        return live;
      };
      const inspectProductionDeployment = projected ? productionDeploymentObserver(read) : read;
      return ledger.reconcileDeployOperation(operationId, { observers: { inspectProductionDeployment } });
    };
    const negative = projected ? before : { operationId, deploymentId: 17, status: 'not_applied', snapshot: expectedBefore };
    const positive = projected ? after : { operationId, deploymentId: 17, status: 'observed', snapshot: expectedAfter };
    const invalid = [
      { ...negative, state: 'deployed' }, { ...negative, state: 'success' }, { ...negative, state: 'failed' },
      { ...negative, deploymentId: 18 }, { ...positive, deploymentId: 18 },
      { ...positive, state: 'not_deployed' }, { ...positive, state: 'failed' },
      { ...positive, status: 'not_applied' }, { ...negative, status: 'deployed' },
      { ...negative, snapshot: { ...expectedBefore, deploymentId: 18 } },
      { ...negative, snapshot: { ...expectedBefore, state: 'deployed' } },
      { ...positive, snapshot: { ...expectedAfter, status: 'not_deployed' } },
    ];
    for (const live of invalid) {
      const pending = await observe(live);
      assert.equal(pending.state, 'unknown', JSON.stringify(live));
      assert.equal(pending.result.status, 'unknown_external');
      assert.equal(pending.observedAt, null);
      assert.deepEqual(new ExternalOperationLedger(db).getOperation(operationId), pending);
      assert.throws(() => ledger.prepareOperation(request), { code: 'RECONCILE_REQUIRED' });
    }
    const settled = await observe({ ...negative, state: 'reconciled_not_applied' });
    assert.equal(settled.state, 'not_applied');
    assert.equal(settled.result.deploymentId, 17);
    assert.equal(reads, invalid.length + 1);
    assert.equal(ledger.prepareOperation({ ...request, operationId: 'next-try' }).state, 'prepared');
  }
});

test('R5-04 a persisted deployment ID fences both generic recovery and GitHub status reads', async t => {
  const { db, request } = submittedDeployment(t, {}, 17);
  const ledger = new ExternalOperationLedger(db);
  const { operationId, expectedBefore, expectedAfter } = request;
  const pending = await ledger.reconcileOperation(operationId, op => {
    assert.equal(op.deploymentId, 17);
    return { operationId, deploymentId: 18, status: 'not_applied', snapshot: expectedBefore };
  });
  assert.equal(pending.state, 'unknown');
  assert.equal(pending.result.status, 'unknown_external');
  const inspect = (id, status) => ledger.reconcileDeployOperation(operationId, {
    openDeploymentReader: () => async path => path.includes('/statuses?')
      ? [{ id: 39, state: 'success', environment: 'production', ...status }]
      : [{ id, production_environment: true, environment: 'production', sha: expectedAfter.revision,
        payload: { operationId }, created_at: new Date(pending.submittedAt).toISOString() }],
  });
  for (const [id, changes] of [[18, {}], [17, { deploymentId: 18 }], [17, { status: 'not_deployed' }]]) {
    const result = await inspect(id, changes);
    assert.equal(result.state, 'unknown');
    assert.equal(result.result.status, 'unknown_external');
    assert.equal(result.result.observedRevision, id === 18 ? expectedAfter.revision : null);
    assert.equal(result.expectedAfter.deploymentId, 17);
    assert.throws(() => ledger.prepareOperation(request), { code: 'RECONCILE_REQUIRED' });
  }
  assert.equal((await inspect(17, {})).state, 'observed');
});

test('R5-05 and R5-06 production recovery and live observations require the same fresh, consistent revision', async t => {
  const identity = { slug: art.slug, repoId: art.repoId, accountId: 7, repositoryId: 8,
    credentialId: 'profile', headSha: 'e'.repeat(40) };
  for (const field of ['sha', 'version']) {
    const { ledger, request } = submittedDeployment(t, identity, 17);
    const { operationId, expectedAfter, submittedAt } = ledger.getOperation(request.operationId);
    const { revision, ...scope } = expectedAfter;
    const expected = { ...expectedAfter, operationId, submittedAt, repository: art.slug };
    const snapshot = { ...scope, [field]: revision, state: 'success', created_at: new Date(submittedAt).toISOString() };
    const live = { operationId, status: 'deployed', snapshot };
    const inspect = reply => ledger.reconcileDeployOperation(operationId, {
      observers: { inspectProductionDeployment: productionDeploymentObserver(() => reply) },
    });
    for (const changes of [{ stable: false }, { inFlight: true }, { unavailable: true }, { environment: 'preview' },
      { revision: 'c'.repeat(40) }, { commitSha: 'c'.repeat(40) }, { state: 'failed' }, { status: 'pending' },
      { headSha: 'd'.repeat(40) }, { repoId: 'other' }, { credentialId: 'other' }, { accountId: 99 },
      { repositoryId: 99 }, { repository: 'other/name' }, { slug: 'other/name' }, { operationId: 'other' },
      { deploymentId: 99 }, { createdAt: new Date(submittedAt - 1).toISOString() }, { created_at: 'bad' }]) {
      for (const reply of [{ ...live, ...changes }, { ...live, snapshot: { ...snapshot, ...changes } }]) {
        assert.throws(() => verifyLiveProductionObservation(reply, expected));
        const pending = await inspect(reply);
        assert.equal(pending.state, 'unknown', JSON.stringify(reply));
        assert.equal(pending.result.status, 'unknown_external');
      }
    }
    assert.deepEqual(verifyLiveProductionObservation(live, expected), snapshot);
    const settled = await inspect(live);
    assert.equal(settled.state, 'observed');
    assert.equal(settled.result.observedRevision, revision);
    assert.equal(settled.result.deploymentId, 17);
  }
});

test('deployment reconciliation requires evidence for this attempt even when the deployed revision matches', async t => {
  const { db, ledger, request } = submittedDeployment(t);
  const { operationId, expectedBefore, expectedAfter } = request;
  const reconcile = remote => ledger.reconcileDeployOperation(operationId, {
    observers: { inspectProductionDeployment: async () => remote },
  });
  for (const remote of [
    { operationId: 'op-different', status: 'observed', snapshot: expectedAfter },
    { operationId: 'op-different', status: 'not_applied', snapshot: expectedBefore },
    { status: 'observed', snapshot: expectedAfter },
    { operationId, state: 'pending', snapshot: expectedAfter },
    { operationId, state: 'conflict', status: 'observed', snapshot: expectedAfter },
    { operationId, state: 'pending', snapshot: expectedBefore },
    expectedBefore,
    { operationId, status: 'observed', snapshot: expectedBefore },
  ]) {
    const pending = await reconcile(remote);
    assert.equal(pending.state, 'unknown');
    assert.equal(pending.observedAt, null);
    assert.equal(pending.result.status, 'unknown_external');
    assert.deepEqual(new ExternalOperationLedger(db).getOperation(operationId), pending);
    assert.throws(() => ledger.prepareOperation(request), { code: 'RECONCILE_REQUIRED' });
  }
  const settled = await reconcile({ operationId, status: 'observed', snapshot: expectedAfter });
  assert.equal(settled.state, 'observed');
  assert.equal(settled.result.status, 'deployed');
  assert.equal(settled.result.operationId, operationId);
  assert.equal(settled.result.observedRevision, expectedAfter.revision);
  assert.deepEqual(new ExternalOperationLedger(db).getOperation(operationId), settled);
});

test('startup recovery cannot settle a deployment using another attempt’s matching snapshot', async t => {
  const { ledger, request: { operationId, expectedBefore, expectedAfter } } = submittedDeployment(t);
  const [pending] = await ledger.reconcilePendingOperations({
    probeOperation: () => ({ operationId: 'op-different', status: 'observed', snapshot: expectedAfter }),
  });
  assert.equal(pending.state, 'unknown');
  assert.equal(pending.result.status, 'unknown_external');
  const [settled] = await ledger.reconcilePendingOperations({
    observers: { inspectProductionDeployment: () => ({ operationId, status: 'not_applied', snapshot: expectedBefore }) },
  });
  assert.equal(settled.state, 'not_applied');
  assert.equal(settled.result.status, 'not_deployed');
  assert.equal(settled.result.operationId, operationId);
  assert.equal(settled.result.observedRevision, expectedBefore.revision);
});

test('production conflict records a third version from a trusted observer without marking this attempt deployed', async t => {
  for (const field of ['observedRevision', 'version', 'revision', 'sha']) {
    const { ledger, db, request } = submittedDeployment(t);
    const remote = { environment: 'production', repoId: request.repoId, [field]: field === 'version' ? 'v3.1.0' : 'c'.repeat(40) };
    const inspect = snapshot => ledger.reconcileDeployOperation(request.operationId, {
      observers: { inspectProductionDeployment: () => ({ status: 'observed', snapshot }) },
    });
    for (const changes of [{ environment: 'preview' }, { repoId: 'other' }, { stable: false },
      { status: 'pending' }, { inFlight: true }, { [field]: 'bad version' }, { [field]: '0'.repeat(40) }]) {
      const pending = await inspect({ ...remote, ...changes });
      assert.equal(pending.state, 'unknown');
      assert.equal(pending.result.observedRevision, null);
    }
    const conflict = await inspect(remote);
    assert.equal(conflict.state, 'conflict');
    assert.equal(conflict.result.status, 'conflict');
    assert.equal(conflict.result.operationId, request.operationId);
    assert.equal(conflict.result.observedRevision, remote[field]);
    assert.equal(conflict.result.targetRevision, request.expectedAfter.revision);
    const recovery = new ExternalOperationLedger(db);
    assert.deepEqual(recovery.getOperation(request.operationId), conflict);
    assert.throws(() => recovery.prepareOperation(request), { code: 'CONFLICT' });
  }
});

test('deployment recovery persists the provider ID before polling and accepts same-second GitHub timestamps', async t => {
  const path = join(temporaryDirectory(t), 'operations.db');
  const now = Date.parse('2026-12-29T12:00:00.300Z');
  const db = new DatabaseSync(path);
  const request = { ...intent, kind: 'prod_deploy', targetRef: 'production', environment: 'production',
    expectedBefore: { environment: 'production', revision: 'a'.repeat(40) },
    expectedAfter: { environment: 'production', revision: 'b'.repeat(40) } };
  let operationId;
  try {
    const ledger = new ExternalOperationLedger(db, { now: () => now });
    operationId = ledger.prepareOperation(request).operationId;
    assert.equal(ledger.markSubmitted(operationId).submittedAt, now);
    ledger.markUnknown(operationId, { requireRemoteInspection: true });
    assert.throws(() => ledger.recordDeploymentId(operationId, 0), { code: 'INVALID_DEPLOYMENT' });
    assert.equal(ledger.recordDeploymentId(operationId, 17).state, 'unknown');
    assert.throws(() => ledger.recordDeploymentId(operationId, 18), { code: 'OPERATION_CHANGED' });
    ledger.clearSending(operationId);
  } finally { db.close(); }
  const reopened = new DatabaseSync(path);
  t.after(() => reopened.close());
  const recovery = new ExternalOperationLedger(reopened);
  assert.equal(recovery.getOperation(operationId).expectedAfter.deploymentId, 17);
  const remote = { environment: 'production', production_environment: true, id: 17,
    sha: request.expectedAfter.revision, payload: { operationId }, created_at: '2026-12-29T12:00:00Z' };
  const inspect = changes => recovery.reconcileDeployOperation(operationId, {
    openDeploymentReader: () => async path => path.includes('/statuses?')
      ? [{ id: 43, state: 'success', environment: 'production' }] : [{ ...remote, ...changes }],
  });
  for (const changes of [{ payload: {} }, { payload: { operationId: 'another' } },
    { created_at: '2026-12-29T11:59:59Z' }, { created_at: '2026-12-29T12:00:00.299Z' }])
    assert.equal((await inspect(changes)).state, 'unknown');
  const confirmed = await inspect({});
  assert.equal(confirmed.state, 'observed');
  assert.equal(confirmed.result.status, 'deployed');
  assert.equal(confirmed.result.deploymentId, 17);
  assert.deepEqual(recovery.prepareOperation(request), confirmed);
  assert.throws(() => recovery.prepareOperation({ ...request, expectedAfter: { ...request.expectedAfter, deploymentId: 18 } }),
    { code: 'IDEMPOTENCY_MISMATCH' });
  assert.throws(() => recovery.recordDeploymentId(operationId, 18), { code: 'OPERATION_CHANGED' });
});

test('ledger fences competing writers after submission and recovery until remote evidence settles the attempt', async t => {
  const db = database(t);
  const ledger = new ExternalOperationLedger(db);
  const prepared = ledger.prepareOperation(intent);
  assert.equal(prepared.state, 'prepared');
  const other = ledger.prepareOperation({ ...intent, idempotencyKey: 'competing' });
  assert.deepEqual(ledger.getActiveSubmittedOperations(), []);
  const submitted = ledger.markSubmitted(prepared.operationId);
  assert.equal(submitted.state, 'submitted');
  const recovered = new ExternalOperationLedger({ db });
  assert.deepEqual(recovered.getActiveSubmittedOperations({ orgId: 'editor', workRef: 'work' }), [submitted]);
  assert.deepEqual(recovered.getActiveSubmittedOperations({ orgId: 'editor', workRef: 'another' }), []);
  assert.deepEqual(recovered.getActiveSubmittedOperations({ orgId: 'other', workRef: 'work' }), []);
  const blocked = code => {
    assert.throws(() => recovered.prepareOperation(intent), { code });
    assert.throws(() => recovered.prepareOperation({ ...intent, idempotencyKey: 'new-key' }), { code });
    assert.throws(() => recovered.markSubmitted(other.operationId), { code });
  };
  blocked('OPERATION_IN_FLIGHT');
  ledger.clearSending(submitted.operationId);
  blocked('RECONCILE_REQUIRED');
  const uncertain = await recovered.reconcileOperation(submitted.operationId, () => { throw new Error('offline'); });
  assert.equal(uncertain.state, 'unknown');
  assert.deepEqual(recovered.getActiveSubmittedOperations(), []);
  assert.deepEqual(recovered.getUnresolvedOperations(), [uncertain]);
  blocked('RECONCILE_REQUIRED');
  const settled = await recovered.reconcileOperation(submitted.operationId, () => intent.expectedAfter);
  assert.equal(settled.state, 'observed');
  assert.deepEqual(recovered.prepareOperation(intent), settled);
  assert.throws(() => recovered.markSubmitted(settled.operationId), { code: 'ALREADY_SETTLED' });
  assert.deepEqual(recovered.getUnresolvedOperations(), []);
});

test('two WAL connections protect an active send across organizations, then recover under the same slot lease', async t => {
  const path = join(temporaryDirectory(t), 'send.sqlite');
  const db = new DatabaseSync(path), other = new DatabaseSync(path);
  try {
    const now = Date.now();
    const sender = new ExternalOperationLedger(db, { now: () => now, sendWindowMs: 250 });
    const peer = new ExternalOperationLedger(other, { now: () => now });
    const leaseId = 'held', activeLeaseIds = new Set([leaseId]);
    const retry = { ...intent, leaseId };
    const otherOrg = { ...retry, orgId: 'qa', workRef: 'other-work', idempotencyKey: 'other-key', leaseId: 'other-slot' };
    const probes = [];
    const probeOperation = op => { probes.push(op.operationId); return op.expectedBefore; };
    for (const state of ['submitted', 'unknown']) {
      const { operationId } = sender.prepareOperation(retry);
      const sent = sender.markSubmitted(operationId);
      assert.equal(sent.sendingPid, process.pid);
      assert.ok(Number.isSafeInteger(sent.sendingStartedAt));
      assert.equal(sent.sendingUntil, now + 250);
      if (state === 'unknown') sender.markUnknown(operationId);
      const current = sender.getOperation(operationId);
      assert.equal(peer.isOperationInFlight(current), true);
      assert.deepEqual(await peer.reconcilePendingOperations({ activeLeaseIds: [], probeOperation }), []);
      assert.deepEqual(await peer.reconcileOperation(operationId, probeOperation), current);
      assert.throws(() => peer.prepareOperation(otherOrg), { code: 'OPERATION_IN_FLIGHT',
        message: '另一个部门正在向同一分支提交操作，请稍后重试。' });
      assert.deepEqual(peer.getOperation(operationId), current);
      assert.deepEqual(probes, []);
      const expired = { now: sent.sendingUntil, isPidAlive: () => true };
      assert.equal(isOperationInFlight(current, expired), false);
      assert.equal(sender.isOperationInFlight(current, expired), true);
      assert.deepEqual(await sender.reconcilePendingOperations({ activeLeaseIds, probeOperation, ...expired }), []);
      assert.equal(sender.clearSending([operationId]), 1);
      const cleared = peer.getOperation(operationId);
      assert.deepEqual([cleared.sendingPid, cleared.sendingStartedAt, cleared.sendingUntil], [null, null, null]);
      assert.equal(sender.isOperationInFlight(cleared), false);
      const [result] = await sender.reconcilePendingOperations({ activeLeaseIds, retry, probeOperation });
      assert.equal(result.state, 'not_applied');
      assert.deepEqual(probes.splice(0), [operationId]);
    }
    assert.equal(peer.prepareOperation(otherOrg).state, 'prepared');
  } finally {
    other.close();
    db.close();
  }
});

test('a same-lease pre-submit retry retires only its own prepared attempt', async t => {
  const ledger = new ExternalOperationLedger(database(t));
  const request = { ...intent, leaseId: 'held' };
  const prepared = ledger.prepareOperation(request);
  const other = ledger.prepareOperation({ ...request, idempotencyKey: 'distinct' });
  const options = { activeLeaseIds: ['held'] };
  assert.deepEqual(await ledger.reconcilePendingOperations(options), []);
  assert.deepEqual(await ledger.reconcilePendingOperations({ ...options, retry: { ...request, leaseId: 'other' } }), []);
  const [retired] = await ledger.reconcilePendingOperations({ ...options, retry: request });
  assert.equal(retired.operationId, prepared.operationId);
  assert.equal(retired.state, 'aborted_before_submit');
  assert.deepEqual(ledger.getOperation(other.operationId), other);
  const retry = ledger.prepareOperation({ ...request, runId: 'another', executionEpoch: 4 });
  assert.notEqual(retry.operationId, prepared.operationId);
  assert.equal(ledger.markSubmitted(retry.operationId).state, 'submitted');
});

test('only a matching before state allows a new attempt, and a moved base requires human review', async t => {
  const ledger = new ExternalOperationLedger(database(t));
  const first = ledger.prepareOperation(intent);
  ledger.markSubmitted(first.operationId);
  ledger.clearSending(first.operationId);
  const result = await ledger.reconcileOperation(first.operationId, () => intent.expectedBefore);
  assert.equal(result.state, 'not_applied');
  const retry = ledger.prepareOperation(intent);
  assert.notEqual(retry.operationId, first.operationId);
  ledger.markSubmitted(retry.operationId);
  ledger.clearSending(retry.operationId);
  const conflict = await ledger.reconcileOperation(retry.operationId, () => ({ ...intent.expectedAfter, baseSha: 'moved' }));
  assert.equal(conflict.state, 'conflict');
  assert.throws(() => ledger.prepareOperation(intent), { code: 'CONFLICT' });
  assert.deepEqual(ledger.getOperation(first.operationId), result);
  assert.deepEqual(ledger.getUnresolvedOperations(), [conflict]);
  const decision = { status: 'reconciled_not_applied', note: 'checked both refs', resolvedBy: 'alice' };
  assert.throws(() => ledger.resolveConflict(retry.operationId, { ...decision, status: 'unknown' }),
    { code: 'INVALID_RESOLUTION' });
  assert.throws(() => ledger.resolveConflict(retry.operationId, { ...decision, resolvedBy: '' }), { code: 'INVALID_METADATA' });
  assert.deepEqual(ledger.getOperation(retry.operationId), conflict);
  const resolved = ledger.resolveConflict(retry.operationId, decision);
  assert.equal(resolved.state, 'not_applied');
  assert.deepEqual(resolved.result, conflict.result);
  assert.deepEqual(resolved.resolution, { ...decision, priorErrorText: conflict.errorText,
    priorRefOutcome: conflict.refOutcome, resolvedAt: resolved.resolution.resolvedAt });
  assert.ok(resolved.resolution.resolvedAt >= conflict.observedAt);
  assert.deepEqual(new ExternalOperationLedger(ledger.db).getOperation(retry.operationId), resolved);
  assert.throws(() => ledger.resolveConflict(retry.operationId, decision), { code: 'NOT_CONFLICT' });
  assert.deepEqual(ledger.getUnresolvedOperations(), []);
  const next = ledger.prepareOperation({ ...intent, runId: 'new-run', executionEpoch: 4 });
  assert.equal(ledger.markSubmitted(next.operationId).state, 'submitted');
});

test('multi-ref submission rolls back all claims if one permit fails and requires a committed boundary', t => {
  const db = database(t);
  const ledger = new ExternalOperationLedger(db);
  const first = ledger.prepareOperation(intent);
  const second = ledger.prepareOperation({ ...intent, idempotencyKey: 'second', targetRef: 'refs/heads/sj/fix' });
  const ids = [first.operationId, second.operationId];
  assert.throws(() => ledger.markSubmittedBatch(ids, op => op.operationId === ids[0]), { code: 'PERMIT_INVALID' });
  assert.deepEqual(ids.map(id => ledger.getOperation(id)), [first, second]);
  assert.ok([first, second].every(op => !ledger.isOperationInFlight(op)));
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => ledger.markSubmittedBatch(ids), { code: 'COMMIT_REQUIRED' });
  db.exec('ROLLBACK');
  ledger.markSubmittedBatch(ids, () => true);
  assert.deepEqual(ledger.getActiveSubmittedOperations().map(op => op.operationId).sort(), [...ids].sort());
  assert.ok([first, second].every(op => ledger.isOperationInFlight(ledger.getOperation(op.operationId))));
  assert.equal(ledger.clearSending(ids), 2);
  assert.ok([first, second].every(op => !ledger.isOperationInFlight(ledger.getOperation(op.operationId))));
});

test('mixed push results preserve per-ref details, reject mismatches atomically and never promote a rejected ref', async t => {
  const ledger = new ExternalOperationLedger(database(t));
  const first = ledger.prepareOperation(intent);
  const second = ledger.prepareOperation({ ...intent, idempotencyKey: 'task', targetRef: 'refs/heads/sj/work/fix' });
  const submitted = ledger.markSubmittedBatch([first.operationId, second.operationId]);
  assert.ok(submitted[0].batchId);
  assert.equal(submitted[0].batchId, submitted[1].batchId);
  const outcomes = submitted.map(({ operationId, targetRef }, index) => ({ operationId, targetRef,
    outcome: index === 0 ? 'succeeded' : 'failed',
    details: index === 0 ? { report: 'ok' } : { report: 'ng', reason: 'hook declined' } }));
  const read = () => submitted.map(op => ledger.getOperation(op.operationId));
  assert.throws(() => ledger.recordRefOutcomes([outcomes[0], { ...outcomes[1], targetRef: first.targetRef }]),
    { code: 'INVALID_REF_OUTCOME' });
  assert.deepEqual(read(), submitted);
  ledger.recordRefOutcomes(outcomes);
  ledger.clearSending(submitted.map(op => op.operationId));
  assert.deepEqual(read().map(op => [op.refOutcome, op.refDetails]), outcomes.map(item => [item.outcome, item.details]));
  assert.equal((await ledger.reconcileOperation(first.operationId, () => intent.expectedBefore)).state, 'unknown');
  assert.equal((await ledger.reconcileOperation(first.operationId, () => intent.expectedAfter)).state, 'observed');
  assert.equal((await ledger.reconcileOperation(second.operationId, () => intent.expectedAfter)).state, 'failed');
  assert.deepEqual(ledger.getUnresolvedOperations(), []);
  assert.deepEqual(ledger.getUnresolvedOperations({ includeIncompletePulls: true }), []);
  assert.throws(() => ledger.resolveConflict(second.operationId, { status: 'applied', note: 'landed', resolvedBy: 'alice' }),
    { code: 'NOT_CONFLICT' });
  const sameRef = { ...intent, idempotencyKey: 'task', targetRef: second.targetRef };
  const retry = ledger.prepareOperation({ ...sameRef, executionEpoch: 4, runId: 'retry' });
  assert.notEqual(retry.operationId, second.operationId);
  ledger.markSubmitted(retry.operationId);
  const [rejected] = ledger.recordRefOutcomes([{ ...outcomes[1], operationId: retry.operationId, details: { status: 'ng' } }]);
  ledger.clearSending(retry.operationId);
  assert.equal(rejected.state, 'failed');
  const next = ledger.prepareOperation({ ...sameRef, idempotencyKey: 'another', workRef: 'other' });
  ledger.markSubmitted(next.operationId);
  ledger.clearSending(next.operationId);
  assert.equal((await ledger.reconcileOperation(next.operationId, op => op.expectedAfter)).state, 'observed');
  assert.deepEqual(read().map(op => [op.refOutcome, op.refDetails]), outcomes.map(item => [item.outcome, item.details]));
});

test('PR edits respect the claimed source branch across repository aliases but allow distinct owner edits', async t => {
  const db = database(t);
  const registry = new RepoRegistry(db);
  registry.upsertProjectRepository(art);
  registry.upsertProjectRepository({ ...art, repoId: 'copy', projectId: 'other' });
  const ledger = new ExternalOperationLedger(db);
  const head = { headRef: 'feat/layout', headSha: 'new', baseSha: 'main' };
  const draft = ledger.prepareOperation({ ...intent, idempotencyKey: 'draft', kind: 'gh_pr_create',
    expectedBefore: { exists: false }, expectedAfter: { ...head, exists: true } });
  ledger.markSubmitted(draft.operationId);
  const edit = { ...intent, idempotencyKey: 'title', kind: 'gh_pr_edit', targetRef: '12',
    expectedBefore: { ...head, title: 'old' }, expectedAfter: { ...head, title: 'new' } };
  assert.throws(() => ledger.prepareOperation(edit), { code: 'OPERATION_IN_FLIGHT' });
  ledger.clearSending(draft.operationId);
  assert.throws(() => ledger.prepareOperation(edit), { code: 'RECONCILE_REQUIRED' });
  await ledger.reconcileOperation(draft.operationId, op => ({ snapshot: op.expectedAfter, evidence: { number: 12 } }));
  for (const foreign of [{ workRef: 'other' }, { orgId: 'other' }]) {
    assert.throws(() => ledger.prepareOperation({ ...edit, ...foreign, repoId: 'copy' }), { code: 'CANDIDATE_CLAIMED' });
  }
  const title = ledger.prepareOperation(edit);
  ledger.markSubmitted(title.operationId);
  ledger.clearSending(title.operationId);
  await ledger.reconcileOperation(title.operationId, op => op.expectedAfter);
  const again = ledger.prepareOperation({ ...edit, idempotencyKey: 'title-2',
    expectedBefore: edit.expectedAfter, expectedAfter: { ...head, title: 'revised' } });
  assert.equal(ledger.markSubmitted(again.operationId).state, 'submitted');
});

test('the recovery query and the write fence agree across push, PR creation, edit and merge in either direction', t => {
  const head = 'sj/JW-1/app';
  const draft = { kind: 'gh_pr_create', targetRef: head, expectedAfter: { head, exists: true } };
  const update = { kind: 'git_push', targetRef: 'refs/heads/' + head };
  const edit = { kind: 'gh_pr_edit', targetRef: '7', expectedAfter: { number: 7, headRef: head, edited: true } };
  const merge = { kind: 'gh_pr_merge', targetRef: '7', expectedAfter: { number: 7, headRef: head, merged: true } };
  const numberOnly = { ...merge, expectedAfter: { number: 7, merged: true } };
  const byHead = { ...merge, targetRef: '8', expectedAfter: { number: 8, headRef: head, merged: true } };
  for (const pair of [[update, draft], [update, merge], [edit, numberOnly], [draft, numberOnly], [edit, byHead]]) {
    for (const [prior, candidate] of [pair, pair.toReversed()]) {
      const db = database(t), registry = new RepoRegistry(db);
      registry.upsertProjectRepository(code);
      registry.upsertProjectRepository(art);
      registry.upsertProjectRepository({ ...code, repoId: 'mirror', projectId: 'other', slug: 'STUDIO/App' });
      const ledger = new ExternalOperationLedger(db);
      const first = { ...intent, ...prior, repoId: code.repoId, idempotencyKey: 'first' };
      const next = { ...intent, ...candidate, orgId: 'other', workRef: 'JW-2', repoId: 'mirror', idempotencyKey: 'second' };
      if (candidate === draft) next.expectedAfter = { ...draft.expectedAfter, number: 7 };
      const { operationId } = ledger.prepareOperation(first);
      // Two requests can prepare before either sender commits submission.
      const waiting = ledger.prepareOperation(next);
      const submit = () => ledger.markSubmitted(waiting.operationId);
      ledger.markSubmitted(operationId);
      if (prior === draft) ledger.recordReportedPull(operationId, 7);
      const get = () => ledger.getConflictingUnresolvedOperations(next);
      const prepare = () => ledger.prepareOperation(next);
      const description = prior.kind + ' then ' + candidate.kind;
      assert.throws(get, { code: 'OPERATION_IN_FLIGHT' }, description);
      assert.throws(prepare, { code: 'OPERATION_IN_FLIGHT' }, description);
      assert.throws(submit, { code: 'OPERATION_IN_FLIGHT' }, description);
      ledger.clearSending(operationId);
      for (const state of ['submitted', 'unknown']) {
        const row = state === 'submitted' ? ledger.getOperation(operationId) : ledger.markUnknown(operationId);
        assert.deepEqual(get(), [row], description);
        assert.deepEqual(ledger.getConflictingUnresolvedOperations({ ...next, repoId: art.repoId }), []);
        assert.throws(prepare, { code: 'RECONCILE_REQUIRED' }, description);
        assert.throws(submit, { code: 'RECONCILE_REQUIRED' }, description);
        assert.deepEqual(ledger.getOperation(operationId), row);
      }
      ledger.markConflict(operationId);
      assert.deepEqual(get(), [], description);
      assert.throws(prepare, { code: 'CONFLICT' }, description);
      assert.throws(submit, { code: 'CONFLICT' }, description);
      ledger.resolveConflict(operationId, { status: 'not_applied', note: 'Checked remote', resolvedBy: 'owner' });
      assert.deepEqual(prepare(), waiting, description);
      assert.equal(submit().state, 'submitted', description);
      ledger.clearSending(waiting.operationId);
    }
  }
});

test('a merge sees every matching unresolved operation by PR number or source branch and ignores unrelated work', t => {
  const ledger = new ExternalOperationLedger(database(t));
  const previous = ledger.prepareOperation({ ...intent, kind: 'gh_pr_edit', idempotencyKey: 'edit', targetRef: '7',
    expectedAfter: { number: 7, headRef: 'other/head', title: 'Edited' } });
  const pushing = ledger.prepareOperation(intent);
  const unrelated = ledger.prepareOperation({ ...intent, idempotencyKey: 'unrelated', targetRef: 'refs/heads/unrelated' });
  const ids = [previous.operationId, pushing.operationId, unrelated.operationId];
  for (const id of ids) {
    ledger.markSubmitted(id);
    ledger.clearSending(id);
  }
  ledger.markUnknown(previous.operationId);
  const merge = { ...intent, kind: 'gh_pr_merge', targetRef: '7', idempotencyKey: 'merge',
    expectedAfter: { number: 7, headRef: 'feat/layout', merged: true } };
  const matches = ledger.getConflictingUnresolvedOperations(merge);
  assert.deepEqual(matches.map(op => op.operationId).sort(), ids.slice(0, 2).sort());
  assert.throws(() => ledger.prepareOperation(merge), { code: 'RECONCILE_REQUIRED' });
  const { expectedBefore, expectedAfter, ...fields } = merge;
  const serialized = { ...fields, expectedBeforeJson: JSON.stringify(expectedBefore), expectedAfterJson: JSON.stringify(expectedAfter) };
  assert.deepEqual(ledger.getConflictingUnresolvedOperations(serialized), matches);
  assert.throws(() => ledger.prepareOperation(serialized), { code: 'RECONCILE_REQUIRED' });
});

test('a numeric branch and an unrelated PR number are different targets', t => {
  const ledger = new ExternalOperationLedger(database(t));
  const draft = ledger.prepareOperation({ ...intent, kind: 'gh_pr_create', targetRef: '7',
    expectedBefore: { exists: false }, expectedAfter: { head: '7', exists: true } });
  ledger.markSubmitted(draft.operationId);
  ledger.recordReportedPull(draft.operationId, 99);
  ledger.clearSending(draft.operationId);
  const merge = number => ({ ...intent, idempotencyKey: 'merge-' + number, kind: 'gh_pr_merge',
    targetRef: String(number), expectedAfter: { number, headRef: 'other', merged: true } });
  assert.deepEqual(ledger.getConflictingUnresolvedOperations(merge(7)), []);
  assert.equal(ledger.prepareOperation(merge(7)).state, 'prepared');
  assert.deepEqual(ledger.getConflictingUnresolvedOperations(merge(99)), [ledger.getOperation(draft.operationId)]);
  assert.throws(() => ledger.prepareOperation(merge(99)), { code: 'RECONCILE_REQUIRED' });
});

test('separate registries match historical aliases by the repository name recorded on each write', t => {
  const ledger = new ExternalOperationLedger(database(t));
  const sent = ledger.prepareOperation({ ...intent, expectedAfter: { ...intent.expectedAfter, slug: 'studio/app' } });
  ledger.markSubmitted(sent.operationId);
  ledger.clearSending(sent.operationId);
  const unknown = ledger.markUnknown(sent.operationId);
  const create = { ...intent, repoId: 'alias', orgId: 'other', workRef: 'other', idempotencyKey: 'create',
    kind: 'gh_pr_create', targetRef: 'feat/layout', expectedAfter: { head: 'feat/layout', slug: 'STUDIO/App' } };
  assert.deepEqual(ledger.getConflictingUnresolvedOperations(create), [unknown]);
  assert.throws(() => ledger.prepareOperation(create), { code: 'RECONCILE_REQUIRED' });
  assert.deepEqual(ledger.getConflictingUnresolvedOperations({ ...create,
    expectedAfter: { ...create.expectedAfter, slug: 'studio/other' } }), []);
});

test('incomplete PR extras are opt-in for review and can be explicitly settled or dismissed only once', t => {
  for (const [status, state] of [['applied', 'observed'], ['not_applied', 'not_applied'],
    ['failed', 'failed'], ['dismissed', 'failed']]) {
    const ledger = new ExternalOperationLedger(database(t));
    const create = { ...intent, kind: 'gh_pr_create', idempotencyKey: 'create-' + status, targetRef: 'sj/work/' + status,
      expectedAfter: { head: 'sj/work/' + status, exists: true, requestPayload: { labels: ['invalid'] } } };
    const rejectLabel = () => {
      const { operationId } = ledger.prepareOperation(create);
      ledger.markSubmitted(operationId);
      ledger.recordReportedPull(operationId, 7);
      ledger.recordPullExtrasFailure(operationId, { number: 7, status: 422, failedStep: 'labels', errorText: 'HTTP 422' });
      ledger.clearSending(operationId);
      return ledger.getOperation(operationId);
    };
    const prior = rejectLabel(), failure = rejectLabel(), { operationId } = failure;
    const pending = { includeIncompletePulls: true };
    assert.deepEqual(ledger.getUnresolvedOperations(), []);
    assert.deepEqual(ledger.getUnresolvedOperations({ ...pending, orgId: 'someone-else' }), []);
    assert.deepEqual(ledger.getUnresolvedOperations({ ...pending, workRef: 'different' }), []);
    assert.deepEqual(ledger.getUnresolvedOperations(pending), [failure]);
    assert.deepEqual(ledger.getIncompletePull(create), failure);
    const decision = { status, note: 'Checked PR #7', resolvedBy: 'operator', evidence: { number: 7 } };
    assert.throws(() => ledger.resolveConflict(prior.operationId, decision), { code: 'NOT_CONFLICT' });
    const resolved = ledger.resolveConflict(operationId, decision);
    assert.equal(resolved.state, state);
    assert.deepEqual(resolved.result, failure.result);
    assert.equal(resolved.resolution.priorErrorText, 'HTTP 422');
    for (const [field, value] of Object.entries(decision)) assert.deepEqual(resolved.resolution[field], value);
    assert.deepEqual(ledger.getUnresolvedOperations(pending), []);
    assert.equal(ledger.getIncompletePull(create), null);
    assert.deepEqual(ledger.getOperation(prior.operationId), prior);
    assert.throws(() => ledger.resolveConflict(operationId, decision), { code: 'NOT_CONFLICT' });
  }
});

test('a reported PR number prevents blind retries after an incomplete lookup', async t => {
  const ledger = new ExternalOperationLedger(database(t));
  const draft = { ...intent, kind: 'gh_pr_create', idempotencyKey: 'draft', expectedBefore: { exists: false },
    expectedAfter: { exists: true, headRef: 'feat/layout', headSha: 'new', baseSha: 'main' } };
  const { operationId } = ledger.prepareOperation(draft);
  ledger.markSubmitted(operationId);
  ledger.recordReportedPull(operationId, 27);
  ledger.clearSending(operationId);
  assert.equal((await ledger.reconcileOperation(operationId, () => draft.expectedBefore)).state, 'unknown');
  assert.throws(() => ledger.prepareOperation(draft), { code: 'RECONCILE_REQUIRED' });
  const verified = await ledger.reconcileOperation(operationId, () => ({ snapshot: draft.expectedAfter, evidence: { number: 27 } }));
  assert.equal(verified.state, 'observed');
});

const scope = { accountLogin: 'alice', repoSlug: 'studio/app' };
const subscription = { ...scope, subscriberOrgId: 'design', streamKind: 'pulls' };

function stream(...cursors) {
  return { streamKind: 'pulls', after: null, events: cursors.map(cursor => ({ cursor, event: { id: cursor } })) };
}

test('A-02b shares one upstream poll across three siblings and blocks a competing poller', async t => {
  const store = new GithubCollectorStore(database(t));
  const waiting = Promise.withResolvers();
  const acknowledge = Promise.withResolvers();
  const requests = [], received = [];
  function pollUpstream({ subscriptions }) {
    requests.push(subscriptions);
    return [stream('first')];
  }
  const collector = new GithubCollector({ store, ownerId: 'host', pollUpstream });
  const replica = new GithubCollector({ store, ownerId: 'other', pollUpstream });
  t.after(() => { collector.close(); replica.close(); });
  for (const subscriberOrgId of ['design', 'review', 'qa']) {
    collector.subscribe({ ...subscription, subscriberOrgId, deliver: ({ event }) => {
      received.push([subscriberOrgId, event.id]);
      event.id = 'local edit';
      if (subscriberOrgId !== 'design') return true;
      waiting.resolve();
      return acknowledge.promise;
    } });
  }
  replica.subscribe({ ...subscription, deliver: () => true });
  const pending = collector.poll(scope);
  const simultaneous = collector.poll({ accountLogin: 'ALICE', repoSlug: 'Studio/App' });
  await waiting.promise;
  assert.equal(store.getCursor(subscription), null);
  assert.equal((await replica.poll(scope)).busy, true);
  acknowledge.resolve(true);
  const results = await Promise.all([pending, simultaneous]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].length, 3);
  assert.deepEqual(results.map(r => r.delivered), [3, 3]);
  assert.deepEqual(received.sort(), [['design', 'first'], ['qa', 'first'], ['review', 'first']]);
  assert.deepEqual(store.listCursors(scope).map(c => [c.subscriberOrgId, c.cursor, c.revision]),
    [['design', 'first', 1], ['qa', 'first', 1], ['review', 'first', 1]]);
});

test('unacknowledged notifications back off independently while later successes are delivered once', async t => {
  let now = 1000;
  const db = database(t);
  const store = new GithubCollectorStore({ db, now: () => now });
  const requests = [];
  const collector = new GithubCollector({ store, pollUpstream: ({ subscriptions }) => {
    requests.push(subscriptions);
    return [stream('z', 'a', 'b')];
  } });
  t.after(() => collector.close());
  const received = { design: [], review: [], qa: [] };
  for (const [subscriberOrgId, log] of Object.entries(received)) {
    collector.subscribe({ ...subscription, subscriberOrgId, deliver: async ({ cursor }) => {
      log.push(cursor);
      if (requests.length === 1) {
        if (subscriberOrgId === 'design' && cursor === 'a') return false;
        if (subscriberOrgId === 'review') throw new Error('offline');
      }
      return true;
    } });
  }
  assert.deepEqual(await collector.poll(scope), { busy: false, delivered: 5, unacknowledged: 4 });
  assert.deepEqual(received, { design: ['z', 'a', 'b'], review: ['z', 'a', 'b'], qa: ['z', 'a', 'b'] });
  assert.deepEqual(store.listCursors(scope).map(c => [c.subscriberOrgId, c.cursor]), [['design', 'z'], ['qa', 'b']]);
  const rows = db.prepare("SELECT * FROM github_org_notifications WHERE subscriberOrgId='design' ORDER BY rowid").all();
  assert.deepEqual(rows.map(r => [r.status, r.attempts, r.nextRetryAt]),
    [['delivered', 1, null], ['pending', 1, 2000], ['delivered', 1, null]]);
  assert.ok(rows[1].lastError);
  now = 1999;
  assert.deepEqual(await collector.poll(scope), { busy: false, delivered: 0, unacknowledged: 0 });
  assert.deepEqual(Object.fromEntries(requests[1].map(s => [s.subscriberOrgId, s.cursor])),
    { design: 'z', review: null, qa: 'b' });
  now = 2000;
  assert.equal((await collector.poll(scope)).delivered, 4);
  assert.deepEqual(received, { design: ['z', 'a', 'b', 'a'], review: ['z', 'a', 'b', 'z', 'a', 'b'], qa: ['z', 'a', 'b'] });
  assert.deepEqual(store.listCursors(scope).map(c => c.revision), [3, 3, 3]);
  assert.equal(db.prepare("SELECT count(*) n FROM github_org_notifications WHERE status='delivered' AND lastError IS NULL").get().n, 9);
});

test('transient delivery failures keep retrying with bounded backoff across collector restarts', async t => {
  const db = database(t);
  let now = 1000;
  let available = false;
  const calls = [], cursors = ['busy', 'gone', 'healthy'];
  const status = () => db.prepare("SELECT * FROM github_org_notifications ORDER BY rowid").all();
  const poll = async () => {
    const store = new GithubCollectorStore({ db, now: () => now });
    const collector = new GithubCollector({ store, pollUpstream: () => [stream(...cursors)] });
    collector.subscribe({ ...subscription, deliver: (orgId, event) => {
      calls.push([orgId, event.id]);
      if (event.id === 'gone') throw Object.assign(Error('synthetic-private-details'), { response: { status: 410 } });
      if (event.id === 'busy' && !available) return { ok: false, permanent: false, statusCode: 429 };
      return true;
    } });
    try { await collector.poll(scope); } finally { collector.close(); }
    return store.getCursor(subscription)?.cursor;
  };
  for (let attempt = 1; attempt <= 12; attempt++) {
    assert.equal(await poll(), undefined);
    const [busy, gone, healthy] = status();
    const delay = Math.min(300_000, 1000 * 2 ** Math.min(attempt - 1, 8));
    assert.deepEqual([busy.status, busy.attempts, busy.nextRetryAt], ['pending', attempt, now + delay]);
    assert.match(busy.lastError, /429/);
    assert.deepEqual([gone.status, gone.attempts, gone.nextRetryAt, gone.deliveredAt], ['quarantined', 1, null, null]);
    assert.match(gone.lastError, /410/);
    assert.doesNotMatch(gone.lastError, /synthetic-private-details/);
    assert.deepEqual([healthy.status, healthy.attempts], ['delivered', 1]);
    now = busy.nextRetryAt - 1;
    assert.equal(await poll(), undefined);
    assert.equal(status()[0].attempts, attempt);
    now++;
  }
  available = true;
  assert.equal(await poll(), 'healthy');
  const [busy] = status();
  assert.deepEqual([busy.status, busy.attempts, busy.nextRetryAt, busy.deliveredAt], ['delivered', 13, null, now]);
  now += 100_000;
  cursors.push('new');
  assert.equal(await poll(), 'new');
  assert.deepEqual(calls, ['busy', 'gone', 'healthy', ...Array(12).fill('busy'), 'new'].map(id => ['design', id]));
});

test('native inbox pages remain bounded and advance across permanent errors after a scoped retry reset', async t => {
  const db = database(t);
  const pages = [], calls = [];
  class RecordingStore extends GithubCollectorStore {
    listDueNotifications(input, options) {
      const page = super.listDueNotifications(input, options);
      pages.push([options.limit, options.afterSeq, options.throughSeq, page.length]);
      return page;
    }
  }
  const store = new RecordingStore({ db, now: () => 1000 });
  const native = { ...subscription, streamKind: 'notifications' };
  const event = db.prepare('INSERT INTO github_notification_events VALUES(?,?,?,?,?,?,?)');
  const enqueue = db.prepare(`INSERT INTO github_org_notifications(subscriberOrgId,streamKind,seq,receivedAt)
    VALUES(?,'notifications',?,1000)`);
  const append = seq => {
    event.run(seq, scope.accountLogin, scope.repoSlug, String(seq), seq, 'PullRequest', seq);
    enqueue.run(native.subscriberOrgId, seq);
  };
  for (let seq = 1; seq <= 239; seq++) append(seq);
  enqueue.run('review', 101);
  db.exec("UPDATE github_org_notifications SET nextRetryAt=9000 WHERE subscriberOrgId='review'");
  const row = (seq, orgId = native.subscriberOrgId) => db.prepare(
    'SELECT * FROM github_org_notifications WHERE seq=? AND subscriberOrgId=?').get(seq, orgId);
  const collector = new GithubCollector({ store, pollUpstream: () => [{ streamKind: 'notifications', native: true }] });
  t.after(() => collector.close());
  let available = false;
  collector.subscribe({ ...native, deliver: ({ cursor }) => {
    calls.push(cursor);
    // Do not let arrivals during dispatch stretch the current page range.
    if (cursor === 1) append(240);
    if (cursor === 99) return { status: 404 };
    if (cursor === 100) return { ok: false, permanent: true };
    if (cursor === 101 && !available) throw new Error('offline');
    if (cursor === 239) return { status: 410 };
    return true;
  } });
  assert.deepEqual(await collector.poll(scope), { busy: false, delivered: 235, unacknowledged: 4 });
  assert.deepEqual(pages.splice(0), [[100, 0, 239, 100], [100, 100, 239, 100], [100, 200, 239, 39]]);
  assert.deepEqual(calls.splice(0), Array.from({ length: 239 }, (_, i) => i + 1));
  assert.equal(row(240).attempts, 0);
  for (const seq of [99, 100, 239]) {
    const { status, nextRetryAt, attempts } = row(seq);
    assert.deepEqual([status, nextRetryAt, attempts], ['quarantined', null, 1]);
  }
  assert.equal(store.getCursor(native).cursor, 100);
  assert.equal(row(101).nextRetryAt, 2000);
  assert.equal(collector.resetTransientRetries(native.subscriberOrgId), 1);
  assert.equal(store.resetTransientRetries(native.subscriberOrgId), 0);
  assert.equal(row(101, 'review').nextRetryAt, 9000);
  assert.equal(row(101).nextRetryAt, null);
  assert.equal(row(101).attempts, 1);
  available = true;
  assert.deepEqual(await collector.poll(scope), { busy: false, delivered: 2, unacknowledged: 0 });
  assert.deepEqual(pages, [[100, 100, 240, 2]]);
  assert.deepEqual(calls, [101, 240]);
  assert.equal(store.getCursor(native).cursor, 240);
  assert.equal(row(101).attempts, 2);
  assert.equal(row(101).lastError, null);
  assert.equal(row(239).status, 'quarantined');
});

test('legacy notification gaps rewind only the affected account and native retries skip acknowledged deliveries', async t => {
  const db = database(t);
  let now = 5000;
  const native = { ...subscription, streamKind: 'notifications' };
  const bob = { ...native, accountLogin: 'bob' };
  // Seed cursor state before migrating the inbox. The previous delivery
  // scheme recorded insertion positions even for rows still awaiting ack.
  const old = new GithubCollectorStore({ db, now: () => now });
  for (const [sub, cursor] of [[native, 3], [bob, 4]]) {
    const lease = old.acquireLease({ ...sub, ownerId: 'old' });
    old.saveCursor({ ...sub, ...lease, cursor });
    old.releaseLease(lease);
  }
  db.exec("DROP TABLE github_org_notifications");
  db.exec("CREATE TABLE github_org_notifications (" +
    "subscriberOrgId TEXT NOT NULL, streamKind TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES github_notification_events(seq)," +
    "receivedAt INTEGER NOT NULL, deliveredAt INTEGER, PRIMARY KEY(subscriberOrgId,streamKind,seq))");
  for (const seq of [1, 2, 3, 4, 5]) {
    db.prepare('INSERT INTO github_notification_events VALUES(?,?,?,?,?,?,?)')
      .run(seq, seq === 4 ? 'bob' : 'alice', native.repoSlug, String(seq), 1000 + seq, 'PullRequest', seq);
    db.prepare('INSERT INTO github_org_notifications VALUES(?,?,?,?,?)')
      .run('design', 'notifications', seq, 2000, seq === 2 || seq === 5 ? null : 3000);
  }
  const store = new GithubCollectorStore({ db, now: () => now });
  ensureRepoRegistrySchema(db);
  assert.equal(store.getCursor(native).cursor, 1);
  assert.equal(store.getCursor(native).revision, 2);
  assert.equal(store.getCursor(bob).cursor, 4);
  assert.equal(store.getCursor(bob).revision, 1);
  const collector = new GithubCollector({ store, pollUpstream: ({ subscriptions: [prior] }) => [{
    streamKind: 'notifications', after: prior.cursor, events: [2, 3, 5].filter(seq => seq > prior.cursor)
      .map(seq => ({ cursor: seq, event: { id: seq } })),
  }] });
  t.after(() => collector.close());
  const seen = [];
  collector.subscribe({ ...native, deliver: ({ cursor }) => {
    seen.push(cursor);
    if (cursor === 2 && now === 5000) return false;
    // The existing runtime records delivery before returning true.
    db.prepare('UPDATE github_org_notifications SET deliveredAt=? WHERE seq=?').run(now, cursor);
    return true;
  } });
  assert.deepEqual(await collector.poll(scope), { busy: false, delivered: 1, unacknowledged: 1 });
  assert.deepEqual(seen, [2, 5]);
  assert.equal(store.getCursor(native).cursor, 1);
  now = 6000;
  assert.equal((await collector.poll(scope)).delivered, 1);
  assert.deepEqual(seen, [2, 5, 2]);
  assert.equal(store.getCursor(native).cursor, 5);
  const inbox = db.prepare('SELECT * FROM github_org_notifications ORDER BY seq').all();
  assert.deepEqual(inbox.map(r => r.attempts), [0, 2, 0, 0, 1]);
  assert.ok(inbox.every(r => r.status === 'delivered' && r.deliveredAt && !r.lastError && r.nextRetryAt === null));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('R-11 keeps account visibility and stream cursors independent on the same repository and department', async t => {
  const store = new GithubCollectorStore(database(t));
  const bob = { ...scope, accountLogin: 'bob' };
  const collector = new GithubCollector({ store, pollUpstream: ({ accountLogin }) => [
    stream(accountLogin + '-private'),
    { ...stream(accountLogin + '-issue'), streamKind: 'issues' },
  ] });
  t.after(() => collector.close());
  const delivered = [];
  for (const owner of [scope, bob]) {
    for (const streamKind of ['pulls', 'issues']) {
      collector.subscribe({ ...subscription, ...owner, streamKind, deliver: ({ event }) => {
        delivered.push([owner.accountLogin, streamKind, event.id]);
        return owner === scope || streamKind === 'issues';
      } });
    }
  }
  await Promise.all([collector.poll(scope), collector.poll(bob)]);
  assert.deepEqual(delivered.sort(), [
    ['alice', 'issues', 'alice-issue'], ['alice', 'pulls', 'alice-private'],
    ['bob', 'issues', 'bob-issue'], ['bob', 'pulls', 'bob-private'],
  ]);
  assert.deepEqual(store.listCursors(scope).map(c => c.cursor), ['alice-issue', 'alice-private']);
  assert.deepEqual(store.listCursors(bob).map(c => c.cursor), ['bob-issue']);
  assert.equal(store.getCursor({ ...subscription, ...bob }), null);
});

test('R-11 rejects foreign batches and isolates a missing cursor without stalling a healthy sibling', async t => {
  let now = 1000;
  const store = new GithubCollectorStore({ db: database(t), now: () => now });
  let batch = stream('first', 'second');
  const collector = new GithubCollector({ store, pollUpstream: () => [batch] });
  t.after(() => collector.close());
  const received = [], sibling = [];
  const review = { ...subscription, subscriberOrgId: 'review' };
  collector.subscribe({ ...subscription, deliver: ({ cursor }) => {
    if (cursor === 'second' && batch.after === null) return false;
    received.push(cursor);
    return true;
  } });
  collector.subscribe({ ...review, deliver: ({ cursor }) => { sibling.push(cursor); return true; } });
  await collector.poll(scope);
  batch = { ...stream('first', 'second', 'private'), accountLogin: 'bob' };
  await assert.rejects(collector.poll(scope), { code: 'INVALID_BATCH' });
  batch = { ...stream('third'), after: 'second' };
  await assert.rejects(collector.poll(scope), { code: 'CURSOR_GAP' });
  assert.deepEqual(received, ['first']);
  assert.deepEqual(sibling, ['first', 'second', 'third']);
  assert.equal(store.getCursor(subscription).cursor, 'first');
  assert.equal(store.getCursor(review).cursor, 'third');
  batch = { ...stream('second', 'third'), after: 'first' };
  now += 1000;
  assert.equal((await collector.poll(scope)).delivered, 2);
  assert.deepEqual(received, sibling);
});

test('stopping a subscriber leaves the interrupted delivery and all unattempted messages available for the next poll', async t => {
  const db = database(t);
  const store = new GithubCollectorStore(db);
  const collector = new GithubCollector({ store, pollUpstream: () => [stream('first', 'interrupted', 'next')] });
  t.after(() => collector.close());
  const seen = [];
  const stop = collector.subscribe({ ...subscription, deliver: ({ cursor }) => {
    seen.push(cursor);
    if (cursor === 'interrupted') stop();
    return true;
  } });
  await collector.poll(scope);
  assert.deepEqual(seen, ['first', 'interrupted']);
  assert.equal(store.getCursor(subscription).cursor, 'first');
  assert.equal(db.prepare('SELECT count(*) n FROM github_org_notifications').get().n, 1);
  collector.subscribe({ ...subscription, deliver: ({ cursor }) => { seen.push(cursor); return true; } });
  assert.equal((await collector.poll(scope)).delivered, 2);
  assert.deepEqual(seen, ['first', 'interrupted', 'interrupted', 'next']);
  assert.equal(store.getCursor(subscription).cursor, 'next');
});

test('a collector that loses its lease during delivery cannot commit a late acknowledgment', async t => {
  let now = 1000;
  const store = new GithubCollectorStore({ db: database(t), now: () => now });
  const collector = new GithubCollector({ store, ownerId: 'old', leaseMs: 500, pollUpstream: () => [stream('stale')] });
  t.after(() => collector.close());
  let replacement;
  collector.subscribe({ ...subscription, deliver: async () => {
    now += 501;
    replacement = store.acquireLease({ ...scope, ownerId: 'new' });
    return true;
  } });
  await assert.rejects(collector.poll(scope), { code: 'STALE_LEASE' });
  assert.equal(store.getCursor(subscription), null);
  assert.equal(store.renewLease(replacement).ownerId, 'new');
});

test('saveCursor rejects stale lease fences and stale revisions even when owner IDs are reused', t => {
  let now = 1000;
  const store = new GithubCollectorStore({ db: database(t), now: () => now });
  const options = { ...scope, ownerId: 'host', leaseMs: 500 };
  const first = store.acquireLease(options);
  now += 400;
  const renewed = store.renewLease(first, 500);
  assert.equal(renewed.fence, first.fence);
  now += 200;
  assert.equal(store.acquireLease(options), null);
  now = renewed.expiresAt;
  const next = store.acquireLease(options);
  assert.ok(next.fence > first.fence);
  const saved = store.saveCursor({ ...subscription, ...next, cursor: 'current', expectedRevision: 0 });
  assert.throws(() => store.saveCursor({ ...subscription, ...first, cursor: 'late', expectedRevision: saved.revision }),
    { code: 'STALE_LEASE' });
  assert.throws(() => store.renewLease(first), { code: 'STALE_LEASE' });
  assert.throws(() => store.releaseLease(first), { code: 'STALE_LEASE' });
  assert.throws(() => store.saveCursor({ ...subscription, ...next, cursor: 'old', expectedRevision: 0 }),
    { code: 'CURSOR_CHANGED' });
  assert.deepEqual(store.getCursor(subscription), saved);
});

test('two WAL connections see lease renewal and the acknowledged cursor in the same commit', async t => {
  let writer, reader;
  t.after(() => { writer?.close(); reader?.close(); });
  const path = join(temporaryDirectory(t), 'hub.sqlite');
  writer = new DatabaseSync(path);
  reader = new DatabaseSync(path);
  let now = 1000;
  const store = new GithubCollectorStore({ db: writer, now: () => now });
  const other = new GithubCollectorStore({ db: reader, now: () => now });
  const seen = [];
  const collector = new GithubCollector({ store, ownerId: 'primary', leaseMs: 30_000,
    pollUpstream: () => [stream('first', 'second')] });
  t.after(() => collector.close());
  collector.subscribe({ ...subscription, deliver: ({ cursor, fencingToken }) => {
    const lease = reader.prepare('SELECT * FROM github_collectors').get();
    seen.push([cursor, fencingToken, lease.expiresAt, other.getCursor(subscription)?.cursor]);
    now += 20_000;
    return cursor === 'first';
  } });
  assert.deepEqual(await collector.poll(scope), { busy: false, delivered: 1, unacknowledged: 1 });
  assert.deepEqual(seen, [['first', 1, 31_000, undefined], ['second', 1, 51_000, 'first']]);
  const next = other.acquireLease({ ...scope, ownerId: 'next' });
  assert.equal(next.fence, 2);
  assert.equal(other.getCursor(subscription).cursor, 'first');
  const ack = { ...subscription, ...next, cursor: 'second', expectedRevision: 1 };
  assert.throws(() => other.saveCursor({ ...ack, leaseMs: -1 }), { code: 'INVALID_LEASE' });
  assert.equal(store.getCursor(subscription).cursor, 'first');
  other.saveCursor({ ...ack, leaseMs: 30_000 });
  assert.equal(store.getCursor(subscription).cursor, 'second');
});
