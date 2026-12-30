import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { deploymentIdsAgree, inspectDeployedRelease, inspectPullState, productionStatusMatches } from './host-repo-broker.mjs';

const roles = ['none', 'read-verify', 'branch-write', 'release-merge'];
const protectedDefaults = ['main', 'master', 'release/*'];
const operationKinds = ['git_push', 'gh_pr_create', 'gh_pr_edit', 'gh_pr_merge', 'gh_release', 'prod_deploy'];
const retryableStatesSql = "('not_applied','aborted_before_submit','failed')";
const rejectionMessage = '远端拒绝了这次推送，请检查分支规则后重试。';
const processStartToken = Math.trunc(performance.timeOrigin);
const defaultSendWindowMs = 300_000;
const branchSourceColumn = "TEXT NOT NULL DEFAULT 'guessed' CHECK(defaultBranchSource IN ('explicit','remote','guessed'))";
const policyConstraintColumn = "TEXT CHECK(constraintsJson IS NULL OR json_type(constraintsJson)='object')";
const constraintKeys = ['allowPush', 'allowedActions', 'headBranch', 'taskBranch', 'boundPrBranch', 'baseBranch', 'draftOnly'];

const operationTable = `
  CREATE TABLE IF NOT EXISTS external_operations (
    operationId TEXT PRIMARY KEY, idempotencyKey TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('git_push','gh_pr_create','gh_pr_edit','gh_pr_merge','gh_release','prod_deploy')),
    orgId TEXT NOT NULL, workRef TEXT NOT NULL, runId TEXT NOT NULL, assignmentId TEXT NOT NULL,
    repoId TEXT NOT NULL, targetRef TEXT NOT NULL, environment TEXT,
    expectedBeforeJson TEXT NOT NULL CHECK(json_valid(expectedBeforeJson)),
    expectedAfterJson TEXT NOT NULL CHECK(json_valid(expectedAfterJson)),
    authorityRevision ANY NOT NULL, executionEpoch INTEGER NOT NULL CHECK(executionEpoch>=0),
    state TEXT NOT NULL CHECK(state IN ('prepared','submitted','observed','conflict','unknown','not_applied','aborted_before_submit','failed')),
    errorText TEXT, resultJson TEXT CHECK(resultJson IS NULL OR json_valid(resultJson)),
    issuedAt INTEGER NOT NULL, submittedAt INTEGER, observedAt INTEGER,
    leaseId TEXT, batchId TEXT, sendingPid INTEGER, sendingStartedAt INTEGER, sendingUntil INTEGER,
    refOutcome TEXT CHECK(refOutcome IS NULL OR (kind='git_push' AND refOutcome IN ('succeeded','failed'))),
    refDetailsJson TEXT CHECK(refDetailsJson IS NULL OR json_valid(refDetailsJson)),
    resolutionJson TEXT CHECK(resolutionJson IS NULL OR json_valid(resolutionJson)),
    CHECK((state IN ('prepared','aborted_before_submit'))=(submittedAt IS NULL)),
    CHECK((state IN ('observed','conflict','not_applied','aborted_before_submit','failed'))=(observedAt IS NOT NULL))
  ) STRICT;`;

const schema = `
  CREATE TABLE IF NOT EXISTS credential_profiles (
    id TEXT PRIMARY KEY, label TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('gh-cli','keychain-token','dpapi-token')),
    cliPath TEXT, accountLogin TEXT NOT NULL, credentialRef TEXT, host TEXT,
    verifiedPull INTEGER NOT NULL CHECK(verifiedPull IN (0,1)),
    verifiedPush INTEGER NOT NULL CHECK(verifiedPush IN (0,1)),
    verifiedAdmin INTEGER NOT NULL CHECK(verifiedAdmin IN (0,1)),
    checkedAt INTEGER, updatedAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS project_repositories (
    repoId TEXT PRIMARY KEY, projectId TEXT NOT NULL, alias TEXT NOT NULL COLLATE NOCASE,
    isDefault INTEGER NOT NULL CHECK(isDefault IN (0,1)), provider TEXT NOT NULL CHECK(provider='github'),
    slug TEXT NOT NULL, remoteUrl TEXT NOT NULL, defaultBranch TEXT NOT NULL,
    defaultBranchSource ${branchSourceColumn},
    credentialId TEXT REFERENCES credential_profiles(id), localCheckoutPath TEXT, bareHubPath TEXT,
    dependencyCachePolicy TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    UNIQUE(projectId,alias)
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS project_default_repo ON project_repositories(projectId) WHERE isDefault=1;
  CREATE TABLE IF NOT EXISTS org_repo_policies (
    orgId TEXT NOT NULL, projectId TEXT NOT NULL,
    repoAccessRole TEXT NOT NULL CHECK(repoAccessRole IN ('none','read-verify','branch-write','release-merge')),
    boundRepoIdsJson TEXT CHECK(boundRepoIdsJson IS NULL OR json_type(boundRepoIdsJson)='array'),
    protectedBranchesJson TEXT NOT NULL CHECK(json_type(protectedBranchesJson)='array'),
    constraintsJson ${policyConstraintColumn},
    updatedAt INTEGER NOT NULL, PRIMARY KEY(orgId,projectId)
  ) STRICT;
  ${operationTable}
  CREATE UNIQUE INDEX IF NOT EXISTS external_key ON external_operations(idempotencyKey)
    WHERE state NOT IN ${retryableStatesSql};
  CREATE UNIQUE INDEX IF NOT EXISTS external_pending_target ON external_operations(workRef,kind,repoId,targetRef)
    WHERE state IN ('submitted','unknown','conflict');
  CREATE INDEX IF NOT EXISTS external_active ON external_operations(state,orgId,workRef);
  CREATE INDEX IF NOT EXISTS external_resource ON external_operations(repoId,targetRef,kind);
  CREATE TABLE IF NOT EXISTS github_collectors (
    accountLogin TEXT NOT NULL COLLATE NOCASE, repoSlug TEXT NOT NULL COLLATE NOCASE,
    ownerId TEXT NOT NULL, fence INTEGER NOT NULL CHECK(fence>0), expiresAt INTEGER NOT NULL,
    PRIMARY KEY(accountLogin,repoSlug)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS github_subscription_cursors (
    accountLogin TEXT NOT NULL COLLATE NOCASE, repoSlug TEXT NOT NULL COLLATE NOCASE,
    subscriberOrgId TEXT NOT NULL, streamKind TEXT NOT NULL, cursorJson TEXT NOT NULL CHECK(json_valid(cursorJson)),
    revision INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    PRIMARY KEY(accountLogin,repoSlug,subscriberOrgId,streamKind),
    FOREIGN KEY(accountLogin,repoSlug) REFERENCES github_collectors(accountLogin,repoSlug)
  ) STRICT;
`;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

// Share the host connection. A caller's transaction owns the final commit, except
// at the send boundary, where an uncommitted 'submitted' would be unsafe.
function atomic(db, fn) {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT repo_registry' : 'BEGIN IMMEDIATE');
  try {
    const value = fn();
    if (value?.then) throw new TypeError('保存时不能等待网络操作。');
    db.exec(nested ? 'RELEASE repo_registry' : 'COMMIT');
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? 'ROLLBACK TO repo_registry; RELEASE repo_registry' : 'ROLLBACK');
    throw error;
  }
}

export function needsOperationTableRebuild(sql) {
  return !sql.includes("'aborted_before_submit'") || !/CHECK\s*\(state IN \([^)]*'failed'/i.test(sql);
}

// Only for the legacy table rebuild and its pre-migration history comparison.
// A divergent snapshot could also record a failed ref, so require the provider's ng report.
export function normalizeLegacyPushRejection(row) {
  if (row.kind !== 'git_push' || row.state !== 'conflict' || row.refOutcome !== 'failed') return row;
  const details = JSON.parse(row.refDetailsJson ?? 'null');
  return (details?.status ?? details?.report) === 'ng'
    ? { ...row, state: 'failed', errorText: rejectionMessage } : row;
}

function migrateOperations(db) {
  const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='external_operations'").get();
  if (!table) return;
  const columns = new Set(db.prepare('PRAGMA table_info(external_operations)').all().map(row => row.name));
  // SQLite cannot widen either old CHECK constraint with ADD COLUMN. Rebuild
  // in the same transaction as the indexes, preserving every attempt and rowid.
  if (needsOperationTableRebuild(table.sql)) {
    db.exec(operationTable.replace('IF NOT EXISTS external_operations', 'external_operations_migration'));
    const names = db.prepare('PRAGMA table_info(external_operations_migration)').all().map(row => row.name);
    const source = names.map(name => columns.has(name) ? name :
      name === 'leaseId' && columns.has('lease_id') ? 'lease_id' : 'NULL');
    db.exec(`INSERT INTO external_operations_migration(rowid,${names.join(',')})
      SELECT rowid,${source.join(',')} FROM external_operations;
      DROP TABLE external_operations;
      ALTER TABLE external_operations_migration RENAME TO external_operations;`);
    const conflicts = db.prepare(`SELECT operationId, kind, state, refOutcome, refDetailsJson
      FROM external_operations WHERE kind='git_push' AND state='conflict' AND refOutcome='failed'`).all();
    const update = db.prepare('UPDATE external_operations SET state=?,errorText=? WHERE operationId=?');
    for (const row of conflicts) {
      const normalized = normalizeLegacyPushRejection(row);
      if (normalized.state === 'failed') update.run(normalized.state, normalized.errorText, row.operationId);
    }
    return;
  }
  for (const field of ['leaseId', 'batchId', 'refOutcome', 'refDetailsJson', 'resolutionJson']) {
    if (!columns.has(field)) db.exec('ALTER TABLE external_operations ADD COLUMN ' + field + ' TEXT');
  }
  for (const field of ['sendingPid', 'sendingStartedAt', 'sendingUntil']) {
    if (!columns.has(field)) db.exec('ALTER TABLE external_operations ADD COLUMN ' + field + ' INTEGER');
  }
  if (!columns.has('leaseId') && columns.has('lease_id')) db.exec('UPDATE external_operations SET leaseId=lease_id');
  const index = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='external_key'").get();
  if (index && !index.sql.includes(retryableStatesSql)) db.exec('DROP INDEX external_key');
}

export function ensureRepoRegistrySchema(source) {
  const db = source?.store?.db ?? source?.db ?? source;
  if (!db?.prepare || !db.exec) throw new TypeError('无法打开项目仓库记录。');
  if (!db.isTransaction) {
    if (!db.prepare('PRAGMA busy_timeout').get().timeout) db.exec('PRAGMA busy_timeout=5000');
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
  }
  atomic(db, () => {
    migrateOperations(db);
    db.exec(schema);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('project_repositories') WHERE name='defaultBranchSource'").get()) {
      db.exec('ALTER TABLE project_repositories ADD COLUMN defaultBranchSource ' + branchSourceColumn);
      // With no provenance we cannot safely replace any configured name,
      // including main, with a different remote default.
      db.exec("UPDATE project_repositories SET defaultBranchSource='explicit'");
    }
    // Older registrations used HEAD before discovering the remote's default branch.
    db.exec(`UPDATE project_repositories SET defaultBranch='main', defaultBranchSource='guessed'
      WHERE defaultBranch COLLATE NOCASE IN ('HEAD','refs/heads/HEAD')`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('org_repo_policies') WHERE name='constraintsJson'").get())
      db.exec('ALTER TABLE org_repo_policies ADD COLUMN constraintsJson ' + policyConstraintColumn);
    migrateNotifications(db);
    const columns = db.prepare('PRAGMA table_info(credential_profiles)').all();
    for (const field of ['credentialRef', 'host']) {
      if (!columns.some(row => row.name === field)) db.exec('ALTER TABLE credential_profiles ADD COLUMN ' + field + ' TEXT');
    }
  });
  return db;
}

// Only persist public metadata and normalized remote facts. Never persist raw
// command output, request headers, credential objects or observer exceptions.
const secretText = /gh[pousr]_[\w-]+|github_pat_[\w-]+|(?:authorization|(?:gh|github)_token)\s*[:=]|(?:bearer|basic)\s+\S+|https?:\/\/[^/\s]+@/i;
function text(value) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value) || secretText.test(value))
    fail('INVALID_METADATA', '请检查填写的内容，不要在这里填写密码或令牌。');
  return value;
}

function json(value) {
  // Reject lossy comparisons (e.g. an undefined ref silently disappearing).
  const serialized = JSON.stringify(value, (name, item) => {
    if (/^(?:.*token|authorization|password|secret|privateKey|headers)$/i.test(name) ||
        typeof item === 'string' && secretText.test(item))
      fail('PRIVATE_DATA', '请移除记录中的密码或令牌。');
    return item;
  });
  if (serialized === undefined || !isDeepStrictEqual(value, JSON.parse(serialized)))
    fail('INVALID_EVIDENCE', '记录不完整，无法核实结果。');
  return serialized;
}

function flag(value) {
  if (![false, true, 0, 1].includes(value)) fail('INVALID_FLAG', '请选择是否启用。');
  return Number(value);
}

function login(value) {
  if (!/^[A-Za-z0-9-]{1,100}$/.test(text(value))) fail('INVALID_LOGIN', '请检查 GitHub 账号。');
  return value;
}

// Match CodeCoordinateSchema before a repository can be used in a handoff.
function repositoryName(value, isAlias = false) {
  if (typeof value !== 'string' || !value.isWellFormed() || !value.length || value.length > 200 ||
      value !== value.trim() || /[\\/:*?"<>|\x00-\x1f\x7f]|[.]$/.test(value))
    fail(isAlias ? 'INVALID_ALIAS' : 'INVALID_REPO_ID', (isAlias ? '仓库别名' : '仓库编号') +
      '应为 1 至 200 个字符，不能含有路径分隔符、首尾空格或结尾的点。');
  return text(value);
}

function slug(value) {
  if (typeof value !== 'string' || value.length > 300 || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(value) ||
      value.split('/').some(part => part === '.' || part === '..'))
    fail('INVALID_REPOSITORY', '请按“所有者/仓库名”填写 GitHub 仓库，长度不能超过 300 个字符。');
  return text(value);
}

function branchName(ref) {
  if (typeof ref !== 'string' || ref.startsWith('refs/') && !ref.startsWith('refs/heads/')) return null;
  const branch = ref.replace(/^refs\/heads\//, '');
  if (!branch || branch === '@' || /^-|[.\x2f]$|[\\ ~^:?*\[\x00-\x1f\x7f]|\.\.|@\{|\/\/|(?:^|\/)\.|\.lock(?:\/|$)/.test(branch) ||
      branch.startsWith('/') || branch.startsWith('refs/')) return null;
  return branch;
}

function stringList(value) {
  if (!Array.isArray(value)) fail('INVALID_LIST', '请检查仓库或分支列表。');
  return [...new Set(Array.from(value, text))];
}

function profile(row) {
  if (!row) return null;
  const { credentialRef, host, ...fields } = row;
  if (credentialRef !== null) fields.credentialRef = credentialRef;
  if (host !== null) fields.host = host;
  return { ...fields, verifiedPull: !!row.verifiedPull, verifiedPush: !!row.verifiedPush, verifiedAdmin: !!row.verifiedAdmin };
}

function credentialReference(kind, ref) {
  if (ref == null) return null;
  if (kind === 'keychain-token' && (typeof ref === 'object' || typeof ref === 'string' && ref.trim().startsWith('{'))) {
    if (typeof ref === 'string') {
      try { ref = JSON.parse(ref); } catch { fail('INVALID_CREDENTIAL', '请检查钥匙串中的服务名和账号。'); }
    }
    if (!ref || Object.keys(ref).some(key => !['service', 'account'].includes(key)))
      fail('INVALID_CREDENTIAL', '请只填写钥匙串中的服务名和账号。');
    return json({ service: text(ref.service), account: text(ref.account) });
  }
  return text(ref);
}

function repository(row) {
  if (!row) return row;
  const short = branchName(row.defaultBranch) || row.defaultBranch;
  const isHead = short.toUpperCase() === 'HEAD';
  return { ...row, defaultBranch: isHead ? 'main' : short, defaultBranchSource: isHead ? 'guessed' : row.defaultBranchSource,
    isDefault: !!row.isDefault, dependencyCachePolicy: JSON.parse(row.dependencyCachePolicy) };
}

function policy({ boundRepoIdsJson, protectedBranchesJson, constraintsJson, ...row }) {
  return { ...JSON.parse(constraintsJson), ...row, boundRepoIds: JSON.parse(boundRepoIdsJson),
    protectedBranches: JSON.parse(protectedBranchesJson) };
}

export class RepoRegistry {
  constructor(source) { this.db = ensureRepoRegistrySchema(source); }

  upsertCredentialProfile(input) {
    const { id = randomUUID(), label, kind = input.authKind, cliPath = null, accountLogin, verifiedPull = false,
      verifiedPush = false, verifiedAdmin = false, checkedAt = null } = input;
    if (!['gh-cli', 'keychain-token', 'dpapi-token'].includes(kind) || input.authKind != null && input.authKind !== kind)
      fail('INVALID_CREDENTIAL', '请选择 GitHub 登录方式。');
    if (Object.keys(input).some(key => /token|password|secret|authorization/i.test(key)))
      fail('PRIVATE_DATA', '这里只能保存账号信息，请不要填写密码或令牌。');
    return atomic(this.db, () => {
      const prior = this.getCredentialProfile(id);
      const sameAccount = prior?.kind === kind && prior.accountLogin.toLowerCase() === login(accountLogin).toLowerCase();
      const host = input.host === undefined && sameAccount ? prior.host : input.host;
      if (host != null && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(text(host)))
        fail('INVALID_CREDENTIAL', '请检查 GitHub 服务器名称。');
      const ref = input.credentialRef === undefined && sameAccount && host === prior.host ? prior.credentialRef : input.credentialRef;
      this.db.prepare(`INSERT INTO credential_profiles
        (id,label,kind,cliPath,accountLogin,verifiedPull,verifiedPush,verifiedAdmin,checkedAt,updatedAt,credentialRef,host)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,kind=excluded.kind,
        credentialRef=excluded.credentialRef,host=excluded.host,
        cliPath=excluded.cliPath,accountLogin=excluded.accountLogin,verifiedPull=excluded.verifiedPull,
        verifiedPush=excluded.verifiedPush,verifiedAdmin=excluded.verifiedAdmin,checkedAt=excluded.checkedAt,updatedAt=excluded.updatedAt`)
        .run(text(id), text(label), kind, cliPath === null ? null : text(cliPath), login(accountLogin),
          flag(verifiedPull), flag(verifiedPush), flag(verifiedAdmin), checkedAt, Math.max(Date.now(), (prior?.updatedAt ?? 0) + 1),
          credentialReference(kind, ref), host ?? null);
      return this.getCredentialProfile(id);
    });
  }

  getCredentialProfile(id) {
    return profile(this.db.prepare('SELECT * FROM credential_profiles WHERE id=?').get(text(id))) ?? null;
  }

  listCredentialProfiles() {
    return this.db.prepare('SELECT * FROM credential_profiles ORDER BY label,id').all().map(profile);
  }

  upsertProjectRepository(input) {
    return atomic(this.db, () => {
      const repoId = repositoryName(input.repoId === undefined ? randomUUID() : input.repoId);
      const prior = this.getProjectRepository(repoId);
      const { projectId, alias, provider = 'github', credentialId = null,
        localCheckoutPath = null, bareHubPath = null, dependencyCachePolicy = null } = { ...prior, ...input };
      if (input.defaultBranchSource != null && !['explicit', 'remote', 'guessed'].includes(input.defaultBranchSource))
        fail('INVALID_BRANCH_SOURCE', '请确认默认分支是手动填写的，还是从远端仓库读取的。');
      repositoryName(alias, true);
      const supplied = input.defaultBranch !== undefined;
      const defaultBranchSource = supplied ? input.defaultBranchSource ?? 'explicit'
        : prior?.defaultBranchSource ?? 'guessed';
      let defaultBranch = branchName(supplied ? input.defaultBranch : prior?.defaultBranch ?? 'main');
      if (!defaultBranch || defaultBranch.length > 255 || !defaultBranch.isWellFormed())
        fail('INVALID_BRANCH', '请填写有效的 Git 默认分支名称，长度应为 1 至 255 个字符。');
      if (defaultBranch.toUpperCase() === 'HEAD') {
        if (defaultBranchSource !== 'guessed')
          fail('INVALID_BRANCH', '默认分支不能填写 HEAD，请填写具体的 Git 分支名称。');
        defaultBranch = 'main';
      }
      const name = slug(input.slug === undefined ? prior?.slug : input.slug);
      const remoteUrl = text(input.remoteUrl ?? prior?.remoteUrl ?? 'https://github.com/' + name + '.git');
      const remote = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+)\/?$/i.exec(remoteUrl);
      if (provider !== 'github' || remote?.[1].replace(/\.git$/i, '').toLowerCase() !== name.toLowerCase())
        fail('REMOTE_MISMATCH', '仓库地址和名称不一致，请核对 GitHub 地址。');
      if (prior && (prior.projectId !== projectId || prior.slug.toLowerCase() !== name.toLowerCase()))
        fail('REPO_ID_MISMATCH', '这个编号已用于其他项目或仓库，请使用新的编号。');
      const current = this.db.prepare('SELECT repoId FROM project_repositories WHERE projectId=? AND isDefault=1').get(text(projectId));
      const isDefault = flag(input.isDefault ?? (!current || current.repoId === repoId));
      if (!isDefault && (!current || current.repoId === repoId))
        fail('DEFAULT_REQUIRED', '请先为项目指定一个默认仓库。');
      if (this.db.prepare('SELECT 1 FROM project_repositories WHERE projectId=? AND alias=? AND repoId<>?').get(projectId, alias, repoId))
        fail('ALIAS_IN_USE', '项目中已有同名仓库，请换个简称。');
      if (credentialId !== null && !this.getCredentialProfile(credentialId))
        fail('CREDENTIAL_NOT_FOUND', '找不到这个 GitHub 账号，请重新选择。');
      const now = Date.now();
      if (isDefault && current && current.repoId !== repoId)
        this.db.prepare('UPDATE project_repositories SET isDefault=0,updatedAt=? WHERE repoId=?').run(now, current.repoId);
      this.db.prepare(`INSERT INTO project_repositories
        (repoId,projectId,alias,isDefault,provider,slug,remoteUrl,defaultBranch,defaultBranchSource,credentialId,localCheckoutPath,
        bareHubPath,dependencyCachePolicy,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(repoId) DO UPDATE SET alias=excluded.alias,isDefault=excluded.isDefault,slug=excluded.slug,
        remoteUrl=excluded.remoteUrl,defaultBranch=excluded.defaultBranch,defaultBranchSource=excluded.defaultBranchSource,
        credentialId=excluded.credentialId,
        localCheckoutPath=excluded.localCheckoutPath,bareHubPath=excluded.bareHubPath,
        dependencyCachePolicy=excluded.dependencyCachePolicy,updatedAt=excluded.updatedAt`)
        .run(repoId, projectId, alias, isDefault, provider, name, remoteUrl, text(defaultBranch), defaultBranchSource, credentialId,
          localCheckoutPath === null ? null : text(localCheckoutPath), bareHubPath === null ? null : text(bareHubPath),
          dependencyCachePolicy === null ? null : json(dependencyCachePolicy), now, now);
      return this.getProjectRepository(repoId);
    });
  }

  getProjectRepository(repoId) {
    return repository(this.db.prepare('SELECT * FROM project_repositories WHERE repoId=?').get(text(repoId))) ?? null;
  }

  listProjectRepositories(projectId) {
    return this.db.prepare('SELECT * FROM project_repositories WHERE projectId=? ORDER BY isDefault DESC,alias')
      .all(text(projectId)).map(repository);
  }

  // NULL inherits all eligible repositories. An explicit empty list grants none.
  setOrgRepoPolicy({ orgId, projectId, ...changes }) {
    return atomic(this.db, () => {
      const prior = this.getOrgRepoPolicy(orgId, projectId);
      const { repoAccessRole = changes.role ?? prior?.repoAccessRole, boundRepoIds = prior?.boundRepoIds ?? null,
        protectedBranches = prior?.protectedBranches ?? [] } = changes;
      if (!roles.includes(repoAccessRole) || changes.role !== undefined && changes.role !== repoAccessRole)
        fail('INVALID_ROLE', '请选择这个部门可以对仓库做哪些操作。');
      // A role-only settings update must not erase previously saved limits.
      const constraints = {};
      for (const name of constraintKeys) {
        const value = changes[name] === undefined ? prior?.[name] : changes[name];
        if (value !== undefined) constraints[name] = value;
      }
      if (intersectConstraints([constraints]) === null)
        fail('INVALID_GRANT_CONSTRAINTS', '请核对这个部门允许修改的分支和操作。');
      const ids = boundRepoIds === null ? null : stringList(boundRepoIds);
      if (ids?.some(id => this.getProjectRepository(id)?.projectId !== projectId))
        fail('REPO_NOT_IN_PROJECT', '所选仓库不属于这个项目，请重新选择。');
      this.db.prepare(`INSERT INTO org_repo_policies
        (orgId,projectId,repoAccessRole,boundRepoIdsJson,protectedBranchesJson,constraintsJson,updatedAt) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(orgId,projectId) DO UPDATE SET repoAccessRole=excluded.repoAccessRole,
        boundRepoIdsJson=excluded.boundRepoIdsJson,protectedBranchesJson=excluded.protectedBranchesJson,
        constraintsJson=excluded.constraintsJson,updatedAt=excluded.updatedAt`).run(text(orgId), text(projectId), repoAccessRole,
          ids && json(ids), json(stringList(protectedBranches)), Object.keys(constraints).length ? json(constraints) : null, Date.now());
      return this.getOrgRepoPolicy(orgId, projectId);
    });
  }

  getOrgRepoPolicy(orgId, projectId) {
    const row = this.db.prepare('SELECT * FROM org_repo_policies WHERE orgId=? AND projectId=?').get(text(orgId), text(projectId));
    return row ? policy(row) : null;
  }

  resolveEffectiveOrgRepos(orgId, orgTreeNodes) {
    return atomic(this.db, () => {
      const policies = this.db.prepare('SELECT * FROM org_repo_policies WHERE orgId=?');
      const nodes = parentChain(orgId, orgTreeNodes).map(node => ({ ...node,
        policies: policies.all(node.id).map(policy) }));
      return inheritedRepos(nodes, id => this.listProjectRepositories(id));
    });
  }
}

function parentChain(orgId, nodes) {
  const tree = new Map();
  for (const node of nodes) {
    const id = text(node.id ?? node.orgId);
    if (tree.has(id)) fail('INVALID_TREE', '部门编号重复，无法确认仓库权限。');
    tree.set(id, { ...node, id });
  }
  const path = [], seen = new Set();
  for (let id = text(orgId); id != null;) {
    const node = tree.get(id);
    if (!node || seen.has(id)) fail('INVALID_TREE', '无法确认部门的上下级关系，请检查组织设置。');
    seen.add(id);
    path.push(node);
    id = node.parent ?? node.parentId;
  }
  return path.reverse();
}

function ceiling(left, right) {
  return roles[Math.min(roles.indexOf(left), roles.indexOf(right))] ?? 'none';
}

// Resolve the complete ancestry, even above the first project binding. A
// descendant may narrow a project, branch rule or ceiling, never reset it.
function inheritedRepos(nodes, repositoriesFor) {
  const coordinator = nodes.find(node => node.policies.length);
  const projects = new Set(coordinator?.policies.map(p => p.projectId));
  const resolved = [];
  for (const projectId of projects) {
    let role = 'release-merge', parentChainGrant, ids = null;
    const branches = new Set(protectedDefaults), layers = new Set();
    for (const node of nodes) {
      parentChainGrant = role;
      if (node.projectId != null && node.projectId !== projectId) role = 'none';
      const rules = node.policies.filter(p => p.projectId === projectId);
      // A partial or ambiguous snapshot must not become an implicit release grant.
      if (rules.length > 1 || rules.some(rule => !roles.includes(rule.repoAccessRole))) role = 'none';
      for (const rule of [node, ...rules]) {
        if (rule.repoAccessRole !== undefined) {
          role = ceiling(role, rule.repoAccessRole);
          layers.add(rule);
        }
        if (rule.boundRepoIds != null) {
          const allowed = stringList(rule.boundRepoIds);
          ids = ids === null ? allowed : ids.filter(id => allowed.includes(id));
        }
        for (const pattern of stringList(rule.protectedBranches ?? [])) branches.add(pattern);
      }
    }
    const constraints = intersectConstraints(layers);
    if (role === 'none' || constraints === null) continue;
    for (const repo of repositoriesFor(projectId)) {
      if (ids && !ids.includes(repo.repoId)) continue;
      resolved.push({ ...repo, ...constraints, orgId: nodes.at(-1).id, repoAccessRole: role, parentChainGrant,
        protectedBranches: [...branches] });
    }
  }
  return resolved;
}

/** Pure snapshot variant. Nodes carry the registry's policies and repositories.
 * For live decisions use registry.resolveEffectiveOrgRepos to read one SQL snapshot. */
export function resolveEffectiveOrgRepos(orgId, orgTreeNodes, registry) {
  if (registry) return registry.resolveEffectiveOrgRepos(orgId, orgTreeNodes);
  const nodes = parentChain(orgId, orgTreeNodes).map(node => ({ ...node,
    policies: node.policies ?? (node.projectId && node.repoAccessRole ? [node] : []) }));
  const repos = new Map();
  for (const node of nodes) {
    for (const repo of node.repositories ?? []) repos.set(repo.repoId, repo);
  }
  return inheritedRepos(nodes, id => [...repos.values()].filter(repo => repo.projectId === id));
}

function grantRole(grant, request, layers, path = new Set()) {
  if (typeof grant === 'string') return roles.includes(grant) ? grant : 'none';
  if (!grant || typeof grant !== 'object' || Array.isArray(grant) || path.has(grant)) return 'none';
  if (grant.projectId != null && grant.projectId !== request.projectId ||
      grant.repoId != null && grant.repoId !== request.repoId ||
      grant.workRef != null && grant.workRef !== request.workRef) return 'none';
  for (const ids of [grant.boundRepoIds, grant.repoIds, grant.allowedRepoIds]) {
    if (ids != null && (!Array.isArray(ids) || !request.repoId || !ids.includes(request.repoId))) return 'none';
  }
  // A per-repository role may itself carry snapshots of the two original
  // grants. Keep all their constraints, even if an outer layer also names
  // the same role. An embedded snapshot can never replace a missing grant.
  const values = ['repoAccessRole', 'role'].filter(key => Object.hasOwn(grant, key) && grant[key] !== undefined);
  if (!values.length && (!Object.hasOwn(grant, 'birthRepoGrant') || grant.birthRepoGrant === undefined)) return 'none';
  let role = values.reduce((max, key) => ceiling(max, grant[key]), 'release-merge');
  path.add(grant);
  layers.add(grant);
  for (const nested of [grant.userOriginGrant, grant.workBirthGrant, grant.birthRepoGrant]) {
    if (nested !== undefined) role = ceiling(role, grantRole(nested, request, layers, path));
  }
  path.delete(grant);
  return role;
}

function revision(value) {
  return Number.isSafeInteger(value) && value >= 0 ||
    typeof value === 'string' && value.trim() !== '' && !secretText.test(value);
}

function currentPermit(request) {
  const permit = request.activeOperationPermit;
  if (permit?.notPausedOrStopped !== true) return false;
  // The broker supplies live values independently of the permit snapshot.
  const live = request.current ?? request;
  if (live.notPausedOrStopped === false || request.notPausedOrStopped === false) return false;
  for (const key of ['executionEpoch', 'topologyRevision', 'capabilityRevision', 'repoGrantRevision']) {
    if (key === 'repoGrantRevision' && permit[key] === undefined && live[key] === undefined) continue;
    if (!revision(live[key]) || permit[key] !== live[key] || request[key] !== undefined && request[key] !== live[key]) return false;
  }
  return ['orgId', 'workRef', 'assignmentId', 'repoId', 'runId', 'fence'].every(key =>
    permit[key] === undefined || permit[key] === request[key]);
}

const operations = new Map([
  ...roles.slice(1).map(role => [role, role]),
  ['read', 'read-verify'], ['git_fetch', 'read-verify'], ['git-upload-pack', 'read-verify'], ['gh_read', 'read-verify'],
  ['git_push', 'branch-write'], ['git-receive-pack', 'branch-write'], ['git-receive-advertise', 'branch-write'],
  ['git_tag', 'release-merge'],
  ['gh_pr_create', 'branch-write'], ['gh_pr_edit', 'branch-write'],
  ['gh_pr_comment', 'branch-write'], ['gh_pr_ready', 'branch-write'], ['gh_pr_close', 'branch-write'],
  ['gh_pr_merge', 'release-merge'], ['gh_release', 'release-merge'], ['prod_deploy', 'release-merge'],
]);

function requestedAction({ kind, action }) {
  if (kind === undefined || action === undefined || kind === action) return kind ?? action;
  if (typeof action !== 'string') return;
  // The ledger groups comment/ready/close under gh_pr_edit. Authorization
  // must still distinguish the actual mutation, especially for draft PRs.
  const specific = action.startsWith('gh_pr_') ? action : 'gh_pr_' + action;
  if (specific === kind) return kind;
  if (kind === 'gh_pr_edit' && ['gh_pr_comment', 'gh_pr_ready', 'gh_pr_close'].includes(specific)) return specific;
}

function intersectConstraints(layers) {
  const result = { allowPush: true, draftOnly: false };
  let constrained = false;
  for (const grant of layers) {
    if (grant.allowPush !== undefined) {
      if (typeof grant.allowPush !== 'boolean') return null;
      result.allowPush &&= grant.allowPush;
      constrained = true;
    }
    if (grant.draftOnly !== undefined) {
      if (typeof grant.draftOnly !== 'boolean') return null;
      result.draftOnly ||= grant.draftOnly;
      constrained = true;
    }
    if (grant.allowedActions !== undefined) {
      if (!Array.isArray(grant.allowedActions) ||
          grant.allowedActions.some(item => typeof item !== 'string' || !item.trim())) return null;
      const actions = new Set(grant.allowedActions.map(item => item === 'git-receive-pack' ? 'git_push' : item));
      result.allowedActions = result.allowedActions?.filter(item => actions.has(item)) ?? [...actions];
      constrained = true;
    }
    // A mounted PR uses its bound branch in place of the generated task
    // name. An explicit head restriction on this or any other layer still
    // applies. Normalize only the refs/heads/ prefix, never the case.
    for (const key of ['baseBranch', 'headBranch', 'taskBranch', 'boundPrBranch']) {
      if (grant[key] === undefined) continue;
      const branch = branchName(grant[key]);
      if (!branch) return null;
      if (key === 'taskBranch' && grant.boundPrBranch !== undefined) continue;
      const field = key === 'baseBranch' ? key : 'headBranch';
      if (result[field] !== undefined && result[field] !== branch) return null;
      result[field] = result[key] = branch;
      constrained = true;
    }
  }
  return constrained ? result : undefined;
}

function checkConstraints(request, action, push, constraints, deny) {
  const advertise = action === 'git-receive-advertise';
  if (!constraints.allowPush && (push || advertise || action === 'git_tag'))
    return deny('PUSH_DENIED', '这项任务没有推送权限。');
  const actions = constraints.allowedActions;
  if (actions && !actions.includes(push ? 'git_push' : action) &&
      !(advertise && (actions.includes('git_push') || actions.includes('git_tag'))))
    return deny('ACTION_DENIED', '这项任务没有获准执行这个仓库操作。');
  const pr = action.startsWith('gh_pr_');
  const draft = (request.draft ?? request.isDraft) === true &&
    (request.isDraft === undefined || request.isDraft === true);
  if (pr && constraints.draftOnly && (action === 'gh_pr_ready' || action === 'gh_pr_merge' || !draft))
    return deny('DRAFT_REQUIRED', '这项任务只能处理草稿合并请求。');

  if (!push && !pr) return;
  const heads = [request.headBranch, request.headRef, request.head?.ref ?? request.head];
  if (push || action === 'gh_pr_create') heads.push(request.targetRef ?? request.branch);
  else if (typeof request.targetRef === 'string' && !/^#?\d+$|^https:\/\//i.test(request.targetRef))
    heads.push(request.targetRef);
  const bases = [request.baseBranch, request.baseRef, request.base?.ref ?? request.base];
  const mismatch = (branch, values) => branch && values.some(value => value !== undefined && branchName(value) !== branch);
  if (mismatch(constraints.headBranch, heads))
    return deny('HEAD_BRANCH_DENIED', '这项任务只能修改获准的来源分支。');
  if (mismatch(constraints.baseBranch, bases))
    return deny('BASE_BRANCH_DENIED', '这项任务不能向这个目标分支提交更改。');
}

/** Pure decision. The host supplies the original ticket grant and live revisions,
 * never a role reconstructed from today's project configuration. */
export function evaluateRepoPermission(request) {
  const deny = (code, reason) => ({ allowed: false, effectiveRole: 'none', code, reason });
  const action = requestedAction(request);
  const required = operations.get(action);
  if (!required)
    return deny('UNKNOWN_OPERATION', '没有授权执行这个仓库操作。');
  if (request.orgRepoPolicy?.orgId != null && request.orgRepoPolicy.orgId !== request.orgId ||
      [request.userOriginGrant, request.workBirthGrant, request.birthRepoGrant].some(grant =>
        grant?.workRef != null && grant.workRef !== request.workRef))
    return deny('GRANT_MISMATCH', '仓库权限与当前部门或任务不符。');
  // A missing write authorization can never raise the read ceiling. The two
  // historical names describe the same birth grant. If both exist, enforce both.
  const read = required === 'read-verify';
  const layers = new Set();
  const roleOf = grant => grantRole(grant, request, layers);
  const origin = read && request.userOriginGrant === undefined
    ? 'read-verify'
    : grantRole(request.userOriginGrant, request, layers);
  if (origin === 'none') return deny('USER_GRANT_REQUIRED', '你还没有允许这项任务使用该仓库。');
  const hasBirthGrant = request.workBirthGrant !== undefined || request.birthRepoGrant !== undefined;
  const birth = !hasBirthGrant
    ? (read ? 'read-verify' : 'none')
    : ceiling(
      request.workBirthGrant !== undefined ? grantRole(request.workBirthGrant, request, layers) : 'release-merge',
      request.birthRepoGrant !== undefined ? grantRole(request.birthRepoGrant, request, layers) : 'release-merge',
    );
  if (birth === 'none')
    return deny('BIRTH_GRANT_REQUIRED', '创建任务时未授权使用这个仓库，请重新交办并指定仓库。');
  const chain = request.parentChainGrant;
  const parents = Array.isArray(chain) ? chain : [chain];
  let effectiveRole = parents.length ? ceiling(origin, birth) : 'none';
  for (const parent of parents) effectiveRole = ceiling(effectiveRole, roleOf(parent));
  effectiveRole = ceiling(effectiveRole, roleOf(request.orgRepoPolicy));
  if (request.repoGrant !== undefined) effectiveRole = ceiling(effectiveRole, roleOf(request.repoGrant));
  // Per-repository bounds from a multi-repository lease can only narrow
  // existing grants. An omitted repository in a supplied map has no access.
  if (request.repoRoles !== undefined) {
    const scoped = request.repoRoles;
    if (!scoped || typeof scoped !== 'object' || Array.isArray(scoped) ||
        !request.repoId || !Object.hasOwn(scoped, request.repoId)) effectiveRole = 'none';
    else effectiveRole = ceiling(effectiveRole, roleOf(scoped[request.repoId]));
  }
  if (roles.indexOf(effectiveRole) < roles.indexOf(required))
    return deny('ROLE_DENIED', '这项任务或部门的权限不允许这次仓库操作。');
  const constraints = intersectConstraints(layers);
  if (constraints === null)
    return deny('INVALID_GRANT_CONSTRAINTS', '仓库授权信息不完整或互相冲突，请核对操作和分支范围。');
  // A release role alone permits merges, but deployment needs its own grant.
  if (action === 'prod_deploy') {
    if (!constraints?.allowedActions?.includes(action))
      return deny('ACTION_DENIED', '这项任务没有获准发布到生产环境。');
    if (constraints.draftOnly)
      return deny('DRAFT_REQUIRED', '这项任务只能处理草稿合并请求。');
  }
  const push = action === 'git_push' || action === 'git-receive-pack' ||
    action === 'branch-write' && (request.branch !== undefined || request.targetRef !== undefined);
  if (!read && constraints) {
    const rejection = checkConstraints(request, action, push, constraints, deny);
    if (rejection) return rejection;
  }
  if (push) {
    const branch = branchName(request.targetRef ?? request.branch);
    if (!branch || request.branch !== undefined && branchName(request.branch) !== branch)
      return deny('INVALID_BRANCH', '无法确认要推送到哪个分支。');
    const patterns = new Set(protectedDefaults);
    for (const rule of [request, ...layers]) {
      const list = rule?.protectedBranches;
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.some(item => typeof item !== 'string' || !item.trim()))
        return deny('INVALID_BRANCH_POLICY', '无法核实分支保护规则，请检查仓库设置。');
      for (const pattern of list) patterns.add(pattern.replace(/^refs\/heads\//, ''));
    }
    if (effectiveRole !== 'release-merge' && (branch.startsWith('release/') ||
        [...patterns].some(pattern => posix.matchesGlob(branch, pattern))))
      return deny('PROTECTED_BRANCH', '这个分支受保护，请推送到任务分支后提交合并请求。');
    const bound = constraints?.boundPrBranch ?? branchName(request.taskBranch);
    if (request.force && !branch.startsWith('sj/') && bound !== branch)
      return deny('FORCE_PUSH_DENIED', '只能对本次任务的分支强制推送。');
  }
  if (action === 'git_tag' && (typeof request.targetRef !== 'string' ||
      !request.targetRef.startsWith('refs/tags/') || !branchName(request.targetRef.slice('refs/tags/'.length))))
    return deny('INVALID_TAG', '无法确认要发布的标签。');
  if (!currentPermit(request)) return deny('PERMIT_INVALID', '任务已暂停、已停止或权限已变化，请重新确认后再试。');
  return constraints ? { allowed: true, effectiveRole, constraints } : { allowed: true, effectiveRole };
}

function operation(row) {
  if (!row) return null;
  const { expectedBeforeJson, expectedAfterJson, resultJson, refDetailsJson, resolutionJson, ...fields } = row;
  const expectedAfter = JSON.parse(expectedAfterJson);
  // The only replay data stored for a create is the normalized set of
  // extras. Never retain the PR title, body, or full CLI invocation.
  if (fields.kind === 'gh_pr_create' && expectedAfter.requestPayload)
    fields.requestPayload = expectedAfter.requestPayload;
  return { ...fields, expectedBefore: JSON.parse(expectedBeforeJson), expectedAfter,
    result: JSON.parse(resultJson), refDetails: JSON.parse(refDetailsJson ?? null), resolution: JSON.parse(resolutionJson ?? null) };
}

function pending(op) {
  if (op.state === 'conflict') fail('CONFLICT', '远端记录与预期不符，请先人工核对。');
  if (op.state === 'submitted' || op.state === 'unknown')
    fail('RECONCILE_REQUIRED', '这次操作可能已发出，请先核实远端结果，不要重复提交。');
}

function evidence(value) {
  return typeof value === 'string' && value.trim() !== '' ||
    value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
}

function expected(input, name) {
  if (Object.hasOwn(input, name)) return input[name];
  try { return JSON.parse(input[name + 'Json']); }
  catch { fail('INVALID_EVIDENCE', '请提供操作前后的完整仓库状态。'); }
}

function intent(input) {
  const { kind, executionEpoch, authorityRevision } = input;
  const leaseId = input.leaseId ?? input.lease_id;
  if (!operationKinds.includes(kind) || !Number.isSafeInteger(executionEpoch) || executionEpoch < 0 || !revision(authorityRevision))
    fail('INVALID_OPERATION', '无法确认操作类型或任务权限，请重新检查。');
  const before = expected(input, 'expectedBefore'), after = expected(input, 'expectedAfter');
  if (!evidence(before) || !evidence(after) || isDeepStrictEqual(before, after))
    fail('INVALID_EVIDENCE', '请提供可以区分操作前后的完整仓库状态。');
  return {
    idempotencyKey: text(input.idempotencyKey), kind, orgId: text(input.orgId), workRef: text(input.workRef),
    runId: text(input.runId), assignmentId: text(input.assignmentId), repoId: text(input.repoId),
    targetRef: text(input.targetRef), environment: input.environment == null ? null : text(input.environment),
    expectedBeforeJson: json(before), expectedAfterJson: json(after), authorityRevision, executionEpoch,
    leaseId: leaseId == null ? null : text(leaseId),
  };
}

function sameIntent(row, fields) {
  return Object.keys(fields).every(key => {
    if (!key.endsWith('Json')) return row[key] === fields[key];
    const saved = JSON.parse(row[key]), requested = JSON.parse(fields[key]);
    // The provider assigns this ID after the original request. A replay
    // may omit it, but cannot change it or any other part of the request.
    if (key === 'expectedAfterJson' && row.kind === 'prod_deploy' && row.state === 'observed' &&
        saved.deploymentId != null && requested.deploymentId == null && JSON.parse(row.resultJson)?.deploymentId === saved.deploymentId) {
      delete saved.deploymentId;
      delete requested.deploymentId;
    }
    return isDeepStrictEqual(saved, requested);
  });
}

const isPullWrite = op => op.kind.startsWith('gh_pr_');
const isBranchWrite = op => op.kind === 'git_push' || isPullWrite(op);

function pullNumber(op) {
  if (!isPullWrite(op)) return;
  const number = op.result?.number ?? op.result?.evidence?.number ?? op.expectedAfter?.number ??
    op.expectedAfter?.prNumber ?? op.expectedBefore?.number ?? op.prNumber ??
    (op.kind !== 'gh_pr_create' ? op.targetRef : undefined);
  const digits = /^#?(\d+)$/.exec(number)?.[1];
  if (digits && Number.isSafeInteger(Number(digits)) && Number(digits) > 0) return Number(digits);
}

function sourceRef(op) {
  if (op.kind === 'git_push') return op.targetRef.replace(/^refs\/heads\//, '');
  if (!isPullWrite(op)) return;
  for (const facts of [op.expectedAfter, op.expectedBefore, op]) {
    const head = facts?.headRef ?? facts?.headRefName ?? facts?.head?.ref ?? facts?.head ?? facts?.sourceRef;
    if (typeof head === 'string' && head) return head.replace(/^refs\/heads\//, '');
  }
  // A numeric PR selector is not a branch. A create always targets the head.
  if (op.kind === 'gh_pr_create' || !/^#?\d+$/.test(op.targetRef))
    return op.targetRef.replace(/^refs\/heads\//, '');
}

function sameResource(a, b) {
  // A create targets a branch, which may itself be named "7". It must not
  // collide with an unrelated edit or merge of pull #7.
  if (a.kind === b.kind && a.targetRef === b.targetRef) return true;
  if (!isBranchWrite(a) || !isBranchWrite(b)) return false;
  const head = sourceRef(a), number = pullNumber(a);
  return head != null && head === sourceRef(b) || number != null && number === pullNumber(b);
}

// Retain every attempt for audit, but only the most recent outstanding set
// of extras can be retried or decided by an operator.
const incompletePullSql = `kind='gh_pr_create' AND state='failed' AND resolutionJson IS NULL
  AND json_extract(resultJson,'$.errorCode')='PR_EXTRAS_FAILED'
  AND NOT EXISTS (SELECT 1 FROM external_operations newer
    WHERE newer.repoId=external_operations.repoId AND newer.targetRef=external_operations.targetRef
    AND newer.kind='gh_pr_create' AND newer.orgId=external_operations.orgId AND newer.workRef=external_operations.workRef
    AND newer.rowid>external_operations.rowid AND (newer.state NOT IN ('aborted_before_submit','not_applied')
      OR newer.resolutionJson IS NOT NULL))`;

function candidate(op) {
  const after = op.expectedAfter;
  return after.candidateSha ?? after.headSha ?? (op.kind === 'git_push' ? after.sha ?? (typeof after === 'string' ? after : null) : null);
}

function requireCommittedBoundary(db) {
  if (db.isTransaction) fail('COMMIT_REQUIRED', '上一步还没有保存，暂时不能执行外部操作。');
}

function pidAlive(pid, startedAt) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  // The PID can already have been reused after a restart. For other
  // processes, signal 0 checks existence without delivering a signal.
  if (pid === process.pid) return startedAt === processStartToken;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

/** Local sends stay protected even if the cross-process deadline expires.
 * A slot lease, in contrast, may outlive many completed network requests. */
export function isOperationInFlight(row, { now = Date.now, inFlightOpIds, isPidAlive = pidAlive } = {}) {
  if (inFlightOpIds?.has(row.operationId)) return true;
  const time = typeof now === 'function' ? now() : now;
  return row.sendingPid != null && row.sendingUntil > time && isPidAlive(row.sendingPid, row.sendingStartedAt);
}

function inFlightError() {
  fail('OPERATION_IN_FLIGHT', '另一个部门正在向同一分支提交操作，请稍后重试。');
}

const observations = new Map([
  ['reconciled_applied', 'observed'], ['observed', 'observed'],
  ['reconciled_not_applied', 'not_applied'], ['not_applied', 'not_applied'],
  ['conflict', 'conflict'], ['unknown', 'unknown'],
]);

// Only the trusted host probe can attest an outcome. Keep actual snapshots
// intact, including projections whose business data itself contains "status".
function observation(op, remote) {
  const uncertain = { state: 'unknown', result: op.result };
  if (!evidence(remote)) return uncertain;
  const facts = JSON.parse(json(remote));
  if (op.kind === 'gh_pr_create' && facts.status === 'pr_extras_missing') {
    const number = facts.evidence?.number;
    if (!Number.isSafeInteger(number) || number <= 0 || !op.requestPayload ||
        op.result?.number != null && op.result.number !== number) return uncertain;
    return { state: 'failed', result: { number, errorCode: 'PR_EXTRAS_FAILED' } };
  }
  const raw = isDeepStrictEqual(facts, op.expectedAfter) || isDeepStrictEqual(facts, op.expectedBefore);
  const status = !raw && observations.get(facts.status);
  if (status === 'unknown') return uncertain;
  const wrapped = !raw && Object.hasOwn(facts, 'snapshot') && (status || Object.hasOwn(facts, 'evidence'));
  const snapshot = wrapped ? facts.snapshot : facts;
  let state = status;
  if (!status || wrapped) {
    if (!evidence(snapshot)) return uncertain;
    const actual = isDeepStrictEqual(snapshot, op.expectedAfter) ? 'observed'
      : isDeepStrictEqual(snapshot, op.expectedBefore) ? 'not_applied' : 'conflict';
    state = status && status !== actual ? 'conflict' : actual;
  }
  const reported = op.kind === 'gh_pr_create' && op.result?.number;
  if (reported) {
    const number = facts.evidence?.number ?? facts.number ?? facts.result?.number;
    if (number != null && number !== reported) return { state: 'conflict', result: op.result };
    if (state !== 'conflict' && (number !== reported || state === 'not_applied')) return uncertain;
  }
  if (state === 'not_applied' && op.refOutcome === 'succeeded') return uncertain;
  return { state, result: facts };
}

/**
 * A prepared attempt has never been sent. Only the caller that successfully
 * commits markSubmitted may send, and only once. Reconciliation is read-only on
 * the remote and can run after the assignment has lost its permission to write.
 */
export class ExternalOperationLedger {
  constructor(source, options = {}) {
    this.db = ensureRepoRegistrySchema(source);
    this.now = options.now ?? source.now ?? Date.now;
    this.sendWindowMs = options.sendWindowMs ?? source.sendWindowMs ?? defaultSendWindowMs;
    this.isPidAlive = options.isPidAlive ?? source.isPidAlive ?? pidAlive;
    this.inFlightOpIds = options.inFlightOpIds ?? source.inFlightOpIds ?? new Set();
  }

  isOperationInFlight(row, options = {}) {
    return this.inFlightOpIds.has(row.operationId) || isOperationInFlight(row, {
      now: options.now ?? this.now, isPidAlive: options.isPidAlive ?? this.isPidAlive,
      inFlightOpIds: options.inFlightOpIds,
    });
  }

  getOperation(operationId) {
    return operation(this.db.prepare('SELECT * FROM external_operations WHERE operationId=?').get(text(operationId)));
  }

  getOperationByKey(idempotencyKey) {
    return operation(this.db.prepare(`SELECT * FROM external_operations WHERE idempotencyKey=?
      AND state NOT IN ${retryableStatesSql}`).get(text(idempotencyKey)));
  }

  getIncompletePull({ orgId, workRef, repoId, targetRef }) {
    // A failed extra permits a new attempt, but never a second create.
    // Scope the continuation to the original ticket, repository and head.
    return operation(this.db.prepare(`SELECT * FROM external_operations
      WHERE repoId=? AND targetRef=? AND orgId=? AND workRef=? AND ${incompletePullSql}`)
      .get(text(repoId), text(targetRef), text(orgId), text(workRef)));
  }

  #require(operationId) {
    const op = this.getOperation(operationId);
    if (!op) fail('OPERATION_NOT_FOUND', '找不到这次操作的记录。');
    return op;
  }

  // Recovery and both transaction-time checks use one repository and resource
  // predicate. A different ticket, alias, or PR verb cannot bypass a claim.
  #matchingOperations(input, includeHistory = false) {
    const op = { ...input };
    for (const field of ['expectedBefore', 'expectedAfter']) {
      if (Object.hasOwn(input, field + 'Json')) op[field] = expected(input, field);
    }
    const keys = [op.idempotencyKey, ...(op.previousKeys ?? [])].filter(key => key != null).map(text);
    const repoId = text(op.repoId);
    // An organization can have a separate registry connection. In that case
    // use the repository name saved with the write, even for a retired alias.
    const name = op.expectedAfter?.slug ?? op.expectedBefore?.slug ?? op.slug ?? null;
    const rows = this.db.prepare(`WITH requested(slug) AS (
        SELECT coalesce((SELECT slug FROM project_repositories WHERE repoId=?), ?)
      )
      SELECT * FROM external_operations
      WHERE (state IN ('submitted','unknown','conflict') OR
        (? AND state='observed' AND kind IN ('git_push','gh_pr_create','gh_pr_edit')))
      AND (idempotencyKey IN (${keys.map(() => '?').join(',') || 'NULL'}) OR repoId=? OR
        repoId IN (SELECT repoId FROM project_repositories WHERE slug=(SELECT slug FROM requested) COLLATE NOCASE) OR
        coalesce(json_extract(expectedAfterJson,'$.slug'),json_extract(expectedBeforeJson,'$.slug')) =
          (SELECT slug FROM requested) COLLATE NOCASE)
      ORDER BY submittedAt,rowid`).all(repoId, name, Number(includeHistory), ...keys, repoId)
      .map(operation).filter(prior => keys.includes(prior.idempotencyKey) || sameResource(op, prior));
    // Never probe any part of a request that overlaps a live send.
    if (rows.some(prior => ['submitted', 'unknown'].includes(prior.state) && this.isOperationInFlight(prior)))
      inFlightError();
    return rows;
  }

  assertNoInFlight(op) { this.#matchingOperations(op); }

  getConflictingUnresolvedOperations(candidateOp) {
    return this.#matchingOperations(candidateOp).filter(op => op.state === 'submitted' || op.state === 'unknown');
  }

  #checkResource(op) {
    const rows = this.#matchingOperations(op, true);
    for (const prior of rows) pending(prior);
    // Completed merges do not reserve a head forever. The existing ownership
    // and candidate checks apply to successful pushes, creates and edits.
    if (!isBranchWrite(op) || op.kind === 'gh_pr_merge') return;
    for (const prior of rows) {
      if (op.kind === 'gh_pr_edit' && (prior.orgId !== op.orgId || prior.workRef !== op.workRef))
        fail('CANDIDATE_CLAIMED', '这个合并请求属于其他任务，请核对任务和分支。');
      // Edits and comments can legitimately share the same head commit.
      // Their canonical request keys distinguish different changes.
      if (op.kind === 'gh_pr_edit' || prior.kind === 'gh_pr_edit') continue;
      if (candidate(op) && candidate(prior) === candidate(op) && prior.idempotencyKey !== op.idempotencyKey) {
        if (prior.workRef !== op.workRef || prior.orgId !== op.orgId)
          fail('CANDIDATE_CLAIMED', '这个分支上的候选版本已由其他任务登记。');
        // Returning a task branch to an earlier commit is a distinct update
        // only when the broker verified a different old tip for this push.
        const changedTip = op.kind === 'git_push' && typeof op.expectedBefore.headSha === 'string' &&
          Object.hasOwn(prior.expectedBefore, 'headSha') && prior.expectedBefore.headSha !== op.expectedBefore.headSha;
        if (prior.kind === op.kind && !changedTip) fail('ALREADY_SETTLED', '这个候选版本已经提交过，请核对原记录。');
      }
    }
  }

  prepareOperation(input) {
    const fields = intent(input), id = text(input.operationId ?? randomUUID());
    return atomic(this.db, () => {
      this.#checkResource(operation({ ...fields, resultJson: null }));
      const existing = this.db.prepare(`SELECT * FROM external_operations WHERE idempotencyKey=?
        AND state NOT IN ${retryableStatesSql}`)
        .get(fields.idempotencyKey);
      if (existing) {
        if (!sameIntent(existing, fields) || input.operationId !== undefined && existing.operationId !== id)
          fail('IDEMPOTENCY_MISMATCH', '这个操作编号已用于其他请求，请核对原任务和目标版本。');
        return operation(existing);
      }
      if (this.getOperation(id)) fail('OPERATION_EXISTS', '这个操作编号已使用，请核对原记录。');
      this.db.prepare(`INSERT INTO external_operations
        (operationId,idempotencyKey,kind,orgId,workRef,runId,assignmentId,repoId,targetRef,environment,
        expectedBeforeJson,expectedAfterJson,authorityRevision,executionEpoch,leaseId,state,issuedAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?)`).run(id, ...Object.values(fields), Date.now());
      return this.getOperation(id);
    });
  }

  markSubmitted(operationId, verifyPermit, options) {
    return this.markSubmittedBatch([operationId], verifyPermit, options)[0];
  }

  // A receive-pack request can carry several refs. Publish all pending claims
  // together, or leave all of them prepared if any ref fails its final check.
  markSubmittedBatch(operationIds, verifyPermit, { sendWindowMs = this.sendWindowMs } = {}) {
    requireCommittedBoundary(this.db);
    if (!Array.isArray(operationIds) || !operationIds.length)
      fail('INVALID_OPERATION', '请指定要提交的操作。');
    const ids = Array.from(operationIds, text);
    if (new Set(ids).size !== ids.length) fail('INVALID_OPERATION', '请不要重复提交同一个操作。');
    const batchId = ids.length > 1 ? randomUUID() : null;
    const submitted = atomic(this.db, () => {
      const now = this.now();
      if (!Number.isSafeInteger(sendWindowMs) || sendWindowMs <= 0 || !Number.isSafeInteger(now + sendWindowMs))
        fail('INVALID_SEND_WINDOW', '请检查这次提交的最长等待时间。');
      const stamp = this.db.prepare(`UPDATE external_operations SET state='submitted',submittedAt=?,batchId=?,
        sendingPid=?,sendingStartedAt=?,sendingUntil=? WHERE operationId=? AND state='prepared'`);
      return ids.map(operationId => {
        const op = this.#require(operationId);
        pending(op);
        if (op.state !== 'prepared') fail('ALREADY_SETTLED', '这次操作已有结果，不能再次提交。');
        this.#checkResource(op);
        if (verifyPermit && verifyPermit(structuredClone(op)) !== true)
          fail('PERMIT_INVALID', '本次操作没有获得许可，请重新核对任务权限。');
        const result = stamp.run(now, batchId, process.pid, processStartToken, now + sendWindowMs, operationId);
        if (result.changes !== 1) fail('OPERATION_CHANGED', '操作状态已变化，请重新核对。');
        return this.getOperation(operationId);
      });
    });
    // Publish local ownership only after every member of the batch commits.
    for (const id of ids) this.inFlightOpIds.add(id);
    return submitted;
  }

  // The sender calls this in finally, before any read-only reconciliation.
  // Clearing a send does not constitute evidence of a remote success.
  clearSending(opIds) {
    requireCommittedBoundary(this.db);
    const ids = typeof opIds === 'string' ? [text(opIds)] : Array.from(opIds, text);
    try {
      return atomic(this.db, () => {
        const clear = this.db.prepare(`UPDATE external_operations
          SET sendingPid=NULL,sendingStartedAt=NULL,sendingUntil=NULL
          WHERE operationId=? AND sendingPid=? AND sendingStartedAt=?`);
        let count = 0;
        for (const id of ids) count += clear.run(id, process.pid, processStartToken).changes;
        return count;
      });
    } finally {
      for (const id of ids) this.inFlightOpIds.delete(id);
    }
  }

  // A provider ID narrows the evidence recovery may accept. Save it before
  // polling starts, even if pause has already marked this send unknown.
  recordDeploymentId(operationId, deploymentId) {
    requireCommittedBoundary(this.db);
    if (deploymentId == null || !deploymentIdsAgree(deploymentId))
      fail('INVALID_DEPLOYMENT', '请核对这次上线的记录编号。');
    return atomic(this.db, () => {
      const op = this.#require(operationId);
      if (op.kind !== 'prod_deploy' || op.environment !== 'production' || !['submitted', 'unknown'].includes(op.state) ||
          !this.inFlightOpIds.has(operationId) || op.sendingPid !== process.pid || op.sendingStartedAt !== processStartToken ||
          typeof op.expectedAfter !== 'object' || Array.isArray(op.expectedAfter) ||
          op.expectedAfter.deploymentId != null && op.expectedAfter.deploymentId !== deploymentId)
        fail('OPERATION_CHANGED', '无法确认这条上线记录属于本次操作。');
      this.db.prepare('UPDATE external_operations SET expectedAfterJson=? WHERE operationId=?')
        .run(json({ ...op.expectedAfter, deploymentId }), operationId);
      return this.#require(operationId);
    });
  }

  // Store provider acknowledgments separately from remote observations. A
  // successful receive-pack report alone cannot settle an uncertain write.
  recordRefOutcomes(outcomes) {
    requireCommittedBoundary(this.db);
    if (!Array.isArray(outcomes) || !outcomes.length) fail('INVALID_OPERATION', '请指定要核对的分支。');
    return atomic(this.db, () => {
      const seen = new Set();
      let batch;
      return outcomes.map(({ operationId, targetRef, outcome, details = null }) => {
        const op = this.#require(operationId);
        const report = details?.status ?? details?.report;
        if (op.kind !== 'git_push' || !['submitted', 'unknown'].includes(op.state) ||
            op.refOutcome !== null || seen.has(operationId) || op.targetRef !== targetRef ||
            report != null && report !== (outcome === 'failed' ? 'ng' : 'ok') ||
            !['succeeded', 'failed'].includes(outcome) || seen.size && (!batch || op.batchId !== batch))
          fail('INVALID_REF_OUTCOME', '分支结果与原来的推送记录不符，请重新核对。');
        seen.add(operationId);
        batch = op.batchId;
        this.db.prepare('UPDATE external_operations SET refOutcome=?,refDetailsJson=? WHERE operationId=?')
          .run(outcome, details === null ? null : json(details), operationId);
        // Rejection cannot be reclassified as success by a later matching tip.
        return outcome === 'failed' ? this.#finish(op, 'failed', op.result) : this.#require(operationId);
      });
    });
  }

  // A response number helps recovery find the original PR. It does not prove
  // creation, ownership, or the current state of either ref.
  recordReportedPull(operationId, number) {
    if (!Number.isSafeInteger(number) || number <= 0) fail('INVALID_PULL', '请核对合并请求编号。');
    return atomic(this.db, () => {
      const op = this.#require(operationId);
      if (op.kind !== 'gh_pr_create' || !['submitted', 'unknown'].includes(op.state) || op.result && op.result.number !== number)
        fail('OPERATION_CHANGED', '无法确认这个合并请求属于本次操作。');
      this.db.prepare('UPDATE external_operations SET resultJson=? WHERE operationId=?').run(json({ number }), operationId);
      return this.getOperation(operationId);
    });
  }

  recordPullExtrasFailure(operationId, { number, status, failedStep, errorText }) {
    requireCommittedBoundary(this.db);
    return atomic(this.db, () => {
      const op = this.#require(operationId);
      if (op.kind !== 'gh_pr_create' || !['submitted', 'unknown'].includes(op.state) ||
          !Number.isSafeInteger(number) || number <= 0 || op.result?.number !== number)
        fail('OPERATION_CHANGED', '无法确认这个合并请求属于本次操作。');
      const result = { number, errorCode: 'PR_EXTRAS_FAILED' };
      if (Number.isInteger(status)) result.status = status;
      if (failedStep) result.failedStep = text(failedStep);
      return this.#finish(op, 'failed', result, text(errorText.trim()));
    });
  }

  markUnknown(operationId, { requireRemoteInspection = false } = {}) {
    return atomic(this.db, () => {
      const op = this.#require(operationId);
      if (!['submitted', 'unknown'].includes(op.state)) fail('NOT_SUBMITTED', '只有已提交且等待确认的操作可以标为结果未知。');
      // Commit the inspection requirement before interrupting the local sender.
      // A concurrent general retry must not settle this operation in its place.
      const inspect = requireRemoteInspection && ['gh_pr_merge', 'prod_deploy'].includes(op.kind);
      if (op.state === 'unknown' && (!inspect || op.result?.status === 'unknown_external')) return op;
      return this.#finish(op, 'unknown', inspect ? { status: 'unknown_external' } : op.result);
    });
  }

  // Reserved for a trusted observer that verified divergent remote state.
  markConflict(operationId) {
    return atomic(this.db, () => {
      const op = this.#require(operationId);
      if (!['submitted', 'unknown'].includes(op.state)) fail('NOT_SUBMITTED', '这次操作没有待确认的结果。');
      return this.#finish(op, 'conflict', op.result);
    });
  }

  // A human decision is separate from the probe's original result and time.
  // Keep both, including any provider report that preceded the conflict.
  resolveConflict(operationId, { status, note, resolvedBy, evidence } = {}) {
    requireCommittedBoundary(this.db);
    return atomic(this.db, () => {
      const op = this.#require(operationId);
      const incomplete = op.state === 'failed' && op.result?.errorCode === 'PR_EXTRAS_FAILED' &&
        this.getIncompletePull(op)?.operationId === operationId;
      if (op.state !== 'conflict' && !incomplete) fail('NOT_CONFLICT', '这次操作没有需要人工核对的冲突。');
      if (this.isOperationInFlight(op)) inFlightError();
      const state = status === 'applied' ? 'observed' :
        status === 'failed' || incomplete && status === 'dismissed' ? 'failed' : observations.get(status);
      if (!['observed', 'not_applied', 'failed'].includes(state))
        fail('INVALID_RESOLUTION', '请确认远端是否已完成这次操作。');
      const resolution = { status, note: text(note), resolvedBy: text(resolvedBy), resolvedAt: Date.now(),
        ...(evidence !== undefined && evidence !== null ? { evidence } : {}),
        priorErrorText: op.errorText, priorRefOutcome: op.refOutcome };
      const outcome = op.kind !== 'git_push' ? null : state === 'observed' ? 'succeeded' : 'failed';
      this.db.prepare(`UPDATE external_operations SET state=?,resolutionJson=?,errorText=NULL,refOutcome=?
        WHERE operationId=? AND state=? AND resolutionJson IS NULL`).run(state, json(resolution), outcome, operationId, op.state);
      return this.getOperation(operationId);
    });
  }

  #finish(op, state, result, failureMessage) {
    // A crash can precede the sender's recordDeploymentId call. Pin the
    // verified provider ID in the same write that makes recovery visible.
    const after = op.kind === 'prod_deploy' && state === 'observed' && result?.deploymentId != null
      ? json({ ...op.expectedAfter, deploymentId: result.deploymentId }) : null;
    const error = state === 'unknown' ? '暂时无法确认操作结果，请稍后重新核实。'
      : state === 'failed' ? failureMessage ?? (op.kind === 'gh_pr_create'
        ? '合并请求已创建，但附加信息尚未全部保存，请重试。' : rejectionMessage)
      : state === 'conflict' ? '远端状态与预期不符，请人工核对后再继续。' : null;
    const outcome = op.kind !== 'git_push' ? null : state === 'observed' ? 'succeeded'
      : ['failed', 'not_applied'].includes(state) ? 'failed' : null;
    this.db.prepare(`UPDATE external_operations SET state=?,errorText=?,resultJson=?,expectedAfterJson=coalesce(?,expectedAfterJson),
      observedAt=?,refOutcome=coalesce(refOutcome,?)
      WHERE operationId=? AND state=?`)
      .run(state, error, result === null ? null : json(result), after,
        state === 'unknown' ? null : Date.now(), outcome, op.operationId, op.state);
    return this.getOperation(op.operationId);
  }

  // Preserve exact evidence without teaching the general snapshot parser
  // that an arbitrary business object bearing a status is a trusted result.
  async reconcilePullOperation(operationId, options = {}) {
    if (this.#require(operationId).kind !== 'gh_pr_merge') fail('INVALID_OPERATION', '请核对合并请求编号。');
    return this.#reconcile(operationId, options, async op => {
      const result = await inspectPullState(op, options);
      const state = result.status === 'merged' ? 'observed'
        : ['open', 'closed_unmerged', 'not_merged'].includes(result.status) ? 'not_applied'
        : result.status === 'conflict' ? 'conflict' : 'unknown';
      return { state, result };
    });
  }

  async reconcileDeployOperation(operationId, options = {}) {
    if (this.#require(operationId).kind !== 'prod_deploy') fail('INVALID_OPERATION', '请核对这次部署的记录。');
    return this.#reconcile(operationId, options, op => this.#observeDeployment(op, options));
  }

  async #observeDeployment(op, options) {
    const deploymentId = op.deploymentId ?? op.expectedAfter.deploymentId;
    const observation = await inspectDeployedRelease({ ...op, deploymentId }, options);
    // The same revision can be deployed more than once. A different attempt
    // proves neither success nor that this request is safe to retry.
    const applied = observation.status === 'deployed';
    const observedDeploymentId = observation.deploymentId ?? observation.snapshot?.deploymentId;
    if (observation.operationId !== op.operationId ||
        !deploymentIdsAgree(op.deploymentId, op.expectedAfter.deploymentId,
          observation.deploymentId, observation.snapshot?.deploymentId) ||
        (applied || observation.status === 'not_deployed') && (
          !productionStatusMatches(observation, applied) ||
          observation.observedOperationId !== op.operationId ||
          deploymentId != null && observedDeploymentId == null)) {
      return { state: 'unknown', result: {
        status: 'unknown_external', targetRevision: observation.targetRevision,
        // A stable GitHub read can still identify the live revision. Do not
        // retain a mismatched deployment ID as evidence for this operation.
        observedRevision: observation.operationId === op.operationId && observation.status === 'unknown_external'
          ? observation.observedRevision : null,
      } };
    }
    const state = observation.status === 'deployed' ? 'observed' : observation.status === 'not_deployed' ? 'not_applied'
      : observation.status === 'conflict' ? 'conflict' : 'unknown';
    return { state, result: observedDeploymentId == null ? observation : { ...observation, deploymentId: observedDeploymentId } };
  }

  /**
   * The trusted observer must verify the original account/repository and return
   * a fresh complete projection matching the frozen before/after shape (including
   * both refs, verified base, author and unique marker for draft delivery).
   * Return undefined on incomplete reads, { inFlight: true } for a live sender. A missing PR
   * in a list is not proof of absence. Extra facts such as a newly assigned PR
   * number may be returned separately as { snapshot, evidence }.
   */
  async reconcileOperation(operationId, remoteObserverFn, options = {}) {
    return this.#reconcile(operationId, options, async op => {
      // A less specific retry must never turn a failed deployment check
      // into an authorization to repeat the original request.
      if (op.result?.status === 'unknown_external' && ['gh_pr_merge', 'prod_deploy'].includes(op.kind)) return;
      if (op.kind === 'prod_deploy') {
        return this.#observeDeployment(op, { observers: { inspectProductionDeployment: remoteObserverFn } });
      }
      const remote = await remoteObserverFn(structuredClone(op));
      if (remote?.inFlight === true || remote?.unavailable === true) return;
      return observation(op, remote);
    });
  }

  async #reconcile(operationId, options, observe) {
    requireCommittedBoundary(this.db);
    const op = this.#require(operationId);
    if (op.state === 'prepared') fail('NOT_SUBMITTED', '这次操作尚未提交。');
    if (op.state !== 'submitted' && op.state !== 'unknown') return op;
    if (this.isOperationInFlight(op, options)) return op;
    let state = 'unknown', result = op.result;
    try {
      const observed = await observe(op);
      if (!observed) return this.#require(operationId);
      ({ state, result } = observed);
    } catch { /* Provider errors may contain secrets. Keep the attempt fenced. */ }
    requireCommittedBoundary(this.db);
    return atomic(this.db, () => {
      // A pause, a late PR number or a concurrent observer may have won while
      // the remote read was outstanding. Never settle a different attempt.
      const current = this.#require(operationId);
      if (!isDeepStrictEqual(op, current) || this.isOperationInFlight(current, options)) return current;
      // A dead or timed-out process cannot clear its own durable claim.
      if (current.sendingPid != null) this.db.prepare(`UPDATE external_operations
        SET sendingPid=NULL,sendingStartedAt=NULL,sendingUntil=NULL WHERE operationId=?`).run(operationId);
      return this.#finish(op, state, result);
    });
  }

  // Recover a fixed snapshot. Retire unsent attempts before the first await
  // so a concurrent markSubmitted can never slip between inspection and abort.
  // Slot ownership matters only before submission. Once submitted, only
  // the actual network send can delay observation, even on the same lease.
  async reconcilePendingOperations({ probeOperation, activeLeaseIds = new Set(), workRef, orgId, retry,
    broker, observers, secretResolver, now, inFlightOpIds, isPidAlive } = {}) {
    requireCommittedBoundary(this.db);
    if (!(activeLeaseIds instanceof Set || Array.isArray(activeLeaseIds)) ||
        probeOperation !== undefined && typeof probeOperation !== 'function')
      fail('INVALID_RECOVERY', '无法核实正在执行的任务，请检查恢复设置。');
    for (const id of activeLeaseIds) text(id);
    const active = activeLeaseIds instanceof Set ? activeLeaseIds : new Set(activeLeaseIds);
    const liveness = { now, inFlightOpIds, isPidAlive };
    const results = [], pending = [];
    atomic(this.db, () => {
      for (const op of this.#list(['prepared', 'submitted', 'unknown'], { workRef, orgId, retry })) {
        if (op.state === 'prepared') {
          if (retry?.orgId != null && op.orgId !== retry.orgId) continue;
          const sameRetry = retry?.leaseId === op.leaseId && retry?.idempotencyKey === op.idempotencyKey;
          if (!op.leaseId || !active.has(op.leaseId) || sameRetry)
            results.push(this.#finish(op, 'aborted_before_submit', null));
        } else if ((probeOperation || (broker || observers) && ['gh_pr_merge', 'prod_deploy'].includes(op.kind))
            && !this.isOperationInFlight(op, liveness)) pending.push(op);
      }
    });
    for (const op of pending) {
      if (this.isOperationInFlight(op, liveness)) continue;
      const options = { ...liveness, broker, observers, secretResolver };
      if ((broker || observers) && op.kind === 'gh_pr_merge')
        results.push(await this.reconcilePullOperation(op.operationId, options));
      else if ((broker || observers) && op.kind === 'prod_deploy')
        results.push(await this.reconcileDeployOperation(op.operationId, options));
      else results.push(await this.reconcileOperation(op.operationId, probeOperation, liveness));
    }
    return results;
  }

  #list(states, { workRef, orgId, retry, includeIncompletePulls } = {}) {
    const clauses = ['state IN (' + states.map(() => '?').join(',') + ')'];
    if (includeIncompletePulls === true && states.includes('conflict'))
      clauses[0] = '(' + clauses[0] + ' OR (' + incompletePullSql + '))';
    const params = [...states];
    if (workRef !== undefined) { clauses.push('workRef=?'); params.push(text(workRef)); }
    if (orgId !== undefined) { clauses.push('orgId=?'); params.push(text(orgId)); }
    // On a retry, only the identical unsent intent can block the key. Once
    // submitted, a prior write can also hold the target under a different key.
    if (retry) {
      const keys = [retry.idempotencyKey, ...retry.previousKeys ?? []].map(text);
      const keyMatch = `idempotencyKey IN (${keys.map(() => '?').join(',')})`;
      params.push(...keys);
      if (retry.repoId == null && retry.kind == null && retry.targetRef == null) clauses.push(keyMatch);
      else {
        clauses.push(`(${keyMatch} OR (state<>'prepared' AND repoId=? AND kind=? AND targetRef=?))`);
        params.push(text(retry.repoId), text(retry.kind), text(retry.targetRef));
      }
    }
    return this.db.prepare('SELECT * FROM external_operations WHERE ' + clauses.join(' AND ') + ' ORDER BY submittedAt,operationId')
      .all(...params).map(operation);
  }

  getActiveSubmittedOperations(filter) { return this.#list(['submitted'], filter); }
  getUnresolvedOperations(filter) {
    const states = ['submitted', 'unknown', 'conflict'];
    if (filter?.includePrepared === true) states.push('prepared');
    return this.#list(states, filter);
  }
}

function collectorKey({ accountLogin, repoSlug }) {
  return [login(accountLogin).toLowerCase(), slug(repoSlug).toLowerCase()];
}

// The runtime inserts inbox rows for offline subscribers too. Keep its
// event FK and key intact. Non-runtime streams have opaque, account-scoped
// cursors and must never create synthetic events in the GitHub poll history.
function migrateNotifications(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS github_notification_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, accountLogin TEXT NOT NULL, repoSlug TEXT NOT NULL,
    notificationId TEXT NOT NULL, updatedAt INTEGER NOT NULL, subjectType TEXT NOT NULL, subjectNumber INTEGER,
    UNIQUE(accountLogin,repoSlug,notificationId,updatedAt)
  )`);
  const inbox = `CREATE TABLE IF NOT EXISTS github_org_notifications (
    subscriberOrgId TEXT NOT NULL, streamKind TEXT NOT NULL, seq INTEGER REFERENCES github_notification_events(seq),
    receivedAt INTEGER NOT NULL, deliveredAt INTEGER, scopedCursor TEXT,
    PRIMARY KEY(subscriberOrgId,streamKind,seq), CHECK((seq IS NULL) <> (scopedCursor IS NULL))
  )`;
  db.exec(inbox);
  const columns = new Map(db.prepare('PRAGMA table_info(github_org_notifications)').all().map(c => [c.name, c]));
  // SQLite cannot remove NOT NULL on the legacy seq with ADD COLUMN.
  const rebuild = columns.get('seq').notnull;
  if (rebuild) {
    db.exec('ALTER TABLE github_org_notifications RENAME TO github_org_notifications_old');
    db.exec(inbox);
  }
  for (const [name, definition] of Object.entries({
    deliveredAt: 'INTEGER', scopedCursor: 'TEXT', attempts: 'INTEGER NOT NULL DEFAULT 0',
    lastError: 'TEXT', nextRetryAt: 'INTEGER', lastStatusCode: 'INTEGER',
    status: "TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','quarantined'))",
  })) {
    if (rebuild ? !['deliveredAt', 'scopedCursor'].includes(name) : !columns.has(name))
      db.exec(`ALTER TABLE github_org_notifications ADD COLUMN ${name} ${definition}`);
  }
  if (rebuild) {
    const fields = db.prepare('PRAGMA table_info(github_org_notifications)').all()
      .map(c => c.name).filter(name => columns.has(name)).join(',');
    db.exec(`INSERT INTO github_org_notifications(${fields}) SELECT ${fields} FROM github_org_notifications_old;
      DROP TABLE github_org_notifications_old`);
  }
  if (rebuild || !columns.has('status'))
    db.exec("UPDATE github_org_notifications SET status='delivered' WHERE deliveredAt IS NOT NULL");
  if (!columns.has('lastStatusCode')) {
    // The old policy stopped retrying after five failures, or almost any
    // 4xx. Its only durable evidence of a permanent error was the code in
    // the fixed, sanitized error text. Reopen everything else exactly once.
    db.exec(`UPDATE github_org_notifications SET lastStatusCode=CASE lastError
        WHEN '通知发送失败，错误代码为 404。' THEN 404
        WHEN '通知发送失败，错误代码为 410。' THEN 410 END
      WHERE status='quarantined'`);
    // Opaque cursors cannot be sorted. Replay the affected subscriptions
    // from their start, skipping acknowledgments that are already durable.
    db.prepare(`UPDATE github_subscription_cursors AS c SET cursorJson='null',revision=revision+1,updatedAt=?
      WHERE EXISTS (SELECT 1 FROM github_org_notifications n
        WHERE n.subscriberOrgId=c.subscriberOrgId AND n.streamKind=c.streamKind
          AND n.status='quarantined' AND n.lastStatusCode IS NULL AND n.scopedCursor IS NOT NULL
          AND c.accountLogin=json_extract(n.scopedCursor,'$[0]') AND c.repoSlug=json_extract(n.scopedCursor,'$[1]'))`)
      .run(Date.now());
    db.exec(`UPDATE github_org_notifications SET status='pending',nextRetryAt=NULL
      WHERE status='quarantined' AND lastStatusCode IS NULL`);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS github_scoped_cursor
      ON github_org_notifications(subscriberOrgId,streamKind,scopedCursor) WHERE scopedCursor IS NOT NULL;
    CREATE INDEX IF NOT EXISTS github_due_notifications
      ON github_org_notifications(subscriberOrgId,streamKind,seq,nextRetryAt) WHERE status='pending';
    CREATE INDEX IF NOT EXISTS github_native_pending
      ON github_org_notifications(subscriberOrgId,streamKind,seq) WHERE seq IS NOT NULL AND deliveredAt IS NULL;
    CREATE TRIGGER IF NOT EXISTS github_notification_ack AFTER UPDATE OF deliveredAt ON github_org_notifications
      WHEN NEW.deliveredAt IS NOT NULL AND NEW.status<>'delivered'
      BEGIN UPDATE github_org_notifications SET status='delivered',nextRetryAt=NULL,lastError=NULL
        WHERE rowid=NEW.rowid; END`);

  // Older collectors advanced on insertion. Put missed rows back in the
  // normal ordered batch so they get independent retry handling. Retain the
  // cursor row even at the start: join() needs it to recover the oldest
  // subscription time. A JSON null starts before the first event, whereas
  // a made-up sequence could be absent from another subscriber's batch.
  db.prepare(`WITH gaps AS MATERIALIZED (
      SELECT c.accountLogin,c.repoSlug,c.subscriberOrgId,c.streamKind,min(n.seq) AS firstMissed
      FROM github_subscription_cursors c
      JOIN github_org_notifications n USING(subscriberOrgId,streamKind)
      JOIN github_notification_events e ON e.seq=n.seq AND c.accountLogin=e.accountLogin AND c.repoSlug=e.repoSlug
      WHERE c.streamKind='notifications' AND json_type(c.cursorJson)='integer'
        AND n.status='pending' AND n.seq<=json_extract(c.cursorJson,'$')
      GROUP BY c.accountLogin,c.repoSlug,c.subscriberOrgId,c.streamKind
    )
    UPDATE github_subscription_cursors AS c SET revision=revision+1,updatedAt=?,
      cursorJson=coalesce((SELECT CAST(max(n.seq) AS TEXT)
        FROM github_org_notifications n JOIN github_notification_events e USING(seq)
        WHERE n.subscriberOrgId=g.subscriberOrgId AND n.streamKind=g.streamKind
          AND g.accountLogin=e.accountLogin AND g.repoSlug=e.repoSlug
          AND n.seq<g.firstMissed AND n.status IN ('delivered','quarantined')), 'null')
      FROM gaps g WHERE c.accountLogin=g.accountLogin AND c.repoSlug=g.repoSlug
        AND c.subscriberOrgId=g.subscriberOrgId AND c.streamKind=g.streamKind`).run(Date.now());
}

function subscriptionKey(input) {
  return [...collectorKey(input), text(input.subscriberOrgId), text(input.streamKind)];
}

function deadline(now, leaseMs) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0 || !Number.isSafeInteger(now + leaseMs))
    fail('INVALID_LEASE', '请检查读取通知的有效时间。');
  return now + leaseMs;
}

function subscription({ cursorJson, ...fields }) {
  return { ...fields, cursor: JSON.parse(cursorJson) };
}

/** One poller per account/repository. Each recipient acknowledges its own
 * stream after delivery. Never delete the fence when the poller exits. */
export class GithubCollectorStore {
  constructor(source) {
    this.db = ensureRepoRegistrySchema(source);
    this.now = source.now ?? Date.now;
  }

  acquireLease({ accountLogin, repoSlug, ownerId, leaseMs = 30_000 }) {
    requireCommittedBoundary(this.db);
    const key = collectorKey({ accountLogin, repoSlug });
    return atomic(this.db, () => {
      const now = this.now();
      const row = this.db.prepare(`INSERT INTO github_collectors(accountLogin,repoSlug,ownerId,fence,expiresAt)
        VALUES (?,?,?,1,?) ON CONFLICT(accountLogin,repoSlug) DO UPDATE SET
        ownerId=excluded.ownerId,fence=github_collectors.fence+1,expiresAt=excluded.expiresAt
        WHERE github_collectors.expiresAt<=? RETURNING *`).get(...key, text(ownerId), deadline(now, leaseMs), now);
      return row ? { ...row } : null;
    });
  }

  #current(lease, now) {
    const row = this.db.prepare(`SELECT * FROM github_collectors
      WHERE accountLogin=? AND repoSlug=? AND ownerId=? AND fence=? AND expiresAt>?`)
      .get(...collectorKey(lease), text(lease.ownerId), lease.fence, now);
    if (!row) fail('STALE_LEASE', '读取通知的权限已过期，请重新申请。');
    return row;
  }

  assertLease(lease) {
    requireCommittedBoundary(this.db);
    this.#current(lease, this.now());
  }

  // Both callers hold BEGIN IMMEDIATE from the fence check through commit.
  #extend(row, now, leaseMs) {
    const expiresAt = deadline(now, leaseMs);
    this.db.prepare('UPDATE github_collectors SET expiresAt=? WHERE accountLogin=? AND repoSlug=?')
      .run(expiresAt, row.accountLogin, row.repoSlug);
    return { ...row, expiresAt };
  }

  renewLease(lease, leaseMs = 30_000) {
    return atomic(this.db, () => {
      const now = this.now();
      return this.#extend(this.#current(lease, now), now, leaseMs);
    });
  }

  releaseLease(lease) {
    return atomic(this.db, () => {
      const row = this.#current(lease, this.now());
      this.db.prepare('UPDATE github_collectors SET expiresAt=0 WHERE accountLogin=? AND repoSlug=?')
        .run(row.accountLogin, row.repoSlug);
    });
  }

  getCursor(input) {
    const row = this.db.prepare(`SELECT * FROM github_subscription_cursors
      WHERE accountLogin=? AND repoSlug=? AND subscriberOrgId=? AND streamKind=?`).get(...subscriptionKey(input));
    return row ? subscription(row) : null;
  }

  listCursors(input) {
    return this.db.prepare(`SELECT * FROM github_subscription_cursors
      WHERE accountLogin=? AND repoSlug=? ORDER BY subscriberOrgId,streamKind`).all(...collectorKey(input)).map(subscription);
  }

  resetTransientRetries(orgId) {
    return atomic(this.db, () => this.db.prepare(`UPDATE github_org_notifications SET nextRetryAt=NULL
      WHERE subscriberOrgId=? AND status='pending' AND nextRetryAt IS NOT NULL`).run(text(orgId)).changes);
  }

  // Take a finite upper bound per recipient. Notifications inserted while
  // the recipient is busy are handled by the next poll, never a moving loop.
  lastNotificationSeq(input, throughSeq = Number.MAX_SAFE_INTEGER) {
    this.assertLease(input);
    return this.#lastSeq(subscriptionKey(input), throughSeq);
  }

  #lastSeq(key, throughSeq) {
    return this.db.prepare(`SELECT n.seq FROM github_org_notifications n
      JOIN github_notification_events e USING(seq)
      WHERE e.accountLogin=? AND e.repoSlug=? AND n.subscriberOrgId=? AND n.streamKind=?
        AND n.seq<=? ORDER BY n.seq DESC LIMIT 1`).get(...key, throughSeq)?.seq;
  }

  listDueNotifications(input, { afterSeq = 0, throughSeq = Number.MAX_SAFE_INTEGER, limit = 100 } = {}) {
    this.assertLease(input);
    if (!Number.isSafeInteger(limit) || limit < 1) fail('INVALID_LIMIT', '请指定每次读取的通知数量。');
    return this.db.prepare(`SELECT n.seq,n.attempts,e.notificationId,e.updatedAt,e.subjectType,e.subjectNumber
      FROM github_org_notifications n JOIN github_notification_events e USING(seq)
      WHERE e.accountLogin=? AND e.repoSlug=? AND n.subscriberOrgId=? AND n.streamKind=?
        AND n.status='pending' AND (n.nextRetryAt IS NULL OR n.nextRetryAt<=?) AND n.seq>? AND n.seq<=?
      ORDER BY n.seq ASC LIMIT ?`).all(...subscriptionKey(input), this.now(), afterSeq, throughSeq, limit);
  }

  // Sequence numbers are global. An intervening row of another account,
  // repository, or department must neither hold nor advance this cursor.
  advanceNotificationCursor(input, throughSeq) {
    return atomic(this.db, () => {
      this.#current(input, this.now());
      const prior = this.getCursor(input);
      if ((prior?.revision ?? 0) !== input.expectedRevision)
        fail('CURSOR_CHANGED', '这个部门的通知进度已变化，请重新读取。');
      const key = subscriptionKey(input), after = prior?.cursor ?? 0;
      const gap = this.db.prepare(`SELECT n.seq FROM github_org_notifications n
        JOIN github_notification_events e USING(seq)
        WHERE e.accountLogin=? AND e.repoSlug=? AND n.subscriberOrgId=? AND n.streamKind=?
          AND n.status='pending' AND n.seq>? AND n.seq<=? ORDER BY n.seq LIMIT 1`)
        .get(...key, after, throughSeq);
      const upper = gap ? gap.seq - 1 : throughSeq;
      if (upper <= after) return prior;
      const cursor = this.#lastSeq(key, upper);
      return cursor > after ? this.saveCursor({ ...input, cursor }) : prior;
    });
  }

  #notification(input) {
    const [account, repo, org, stream] = subscriptionKey(input);
    if (stream === 'notifications' && Number.isSafeInteger(input.cursor)) {
      const row = this.db.prepare(`SELECT n.* FROM github_org_notifications n
        JOIN github_notification_events e USING(seq)
        WHERE e.accountLogin=? AND e.repoSlug=? AND n.subscriberOrgId=? AND n.streamKind=? AND n.seq=?`)
        .get(account, repo, org, stream, input.cursor);
      if (row) return row;
    }
    // Keep the collector's canonical key ordering while validating the
    // original JSON fields before persisting any cursor, including failures.
    const canonical = JSON.parse(input.cursorId);
    if (!isDeepStrictEqual(canonical, input.cursor)) fail('INVALID_BATCH', '请重新读取 GitHub 通知。');
    const scopedCursor = json([account, repo, canonical]);
    return this.db.prepare(`SELECT * FROM github_org_notifications
      WHERE subscriberOrgId=? AND streamKind=? AND scopedCursor=?`).get(org, stream, scopedCursor)
      ?? { scopedCursor, seq: null, attempts: 0, status: 'pending' };
  }

  notificationState(input) {
    this.assertLease(input);
    const row = this.#notification(input);
    return { status: row.status, attempts: row.attempts, native: row.seq != null,
      due: row.status === 'pending' && (row.nextRetryAt == null || row.nextRetryAt <= this.now()) };
  }

  // A failure belongs to one inbox item. Recheck ownership and the original
  // subscriber position after awaiting the recipient, even for a failure.
  recordDelivery(input, { accepted, statusCode, permanent, attempts, contiguous, throughSeq }) {
    requireCommittedBoundary(this.db);
    return atomic(this.db, () => {
      const now = this.now();
      this.#current(input, now);
      const row = this.#notification(input);
      if (row.attempts !== attempts || (this.getCursor(input)?.revision ?? 0) !== input.expectedRevision)
        fail('CURSOR_CHANGED', '这个部门的通知进度已变化，请重新读取。');
      const delivered = accepted || row.deliveredAt != null;
      const count = attempts + 1;
      const stop = permanent === true || permanent !== false && (statusCode === 404 || statusCode === 410);
      const status = delivered ? 'delivered' : stop ? 'quarantined' : 'pending';
      const retry = status === 'pending' ? now + Math.min(300_000, 1000 * 2 ** Math.min(attempts, 8)) : null;
      const error = delivered ? null : statusCode ? '通知发送失败，错误代码为 ' + statusCode + '。' : '这个部门还没有确认收到通知。';
      if (row.seq == null) {
        this.db.prepare(`INSERT OR IGNORE INTO github_org_notifications
          (subscriberOrgId,streamKind,scopedCursor,receivedAt) VALUES (?,?,?,?)`)
          .run(input.subscriberOrgId, input.streamKind, row.scopedCursor, now);
      }
      this.db.prepare(`UPDATE github_org_notifications
        SET attempts=?,status=?,nextRetryAt=?,lastError=?,lastStatusCode=?,deliveredAt=?
        WHERE subscriberOrgId=? AND streamKind=? AND seq IS ? AND scopedCursor IS ?`)
        .run(count, status, retry, error, delivered ? null : statusCode ?? null, delivered ? row.deliveredAt ?? now : null,
          input.subscriberOrgId, input.streamKind, row.seq, row.scopedCursor);
      let cursor = null;
      if (status !== 'pending') {
        if (throughSeq != null && row.seq != null) cursor = this.advanceNotificationCursor(input, throughSeq);
        else if (contiguous) cursor = this.saveCursor(input);
      }
      return { delivered, cursor };
    });
  }

  // Cursor values may be opaque. Use a revision instead of ordering by token
  // or allowing an older parallel delivery to overwrite a newer acknowledgment.
  saveCursor(input) {
    const key = subscriptionKey(input), encoded = json(input.cursor);
    return atomic(this.db, () => {
      const now = this.now(), row = this.#current(input, now);
      const prior = this.getCursor(input), revision = prior?.revision ?? 0;
      if (revision !== (input.expectedRevision ?? 0))
        fail('CURSOR_CHANGED', '这个部门的通知进度已变化，请重新读取。');
      this.db.prepare(`INSERT INTO github_subscription_cursors
        (accountLogin,repoSlug,subscriberOrgId,streamKind,cursorJson,revision,updatedAt) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(accountLogin,repoSlug,subscriberOrgId,streamKind) DO UPDATE SET
        cursorJson=excluded.cursorJson,revision=excluded.revision,updatedAt=excluded.updatedAt`)
        .run(...key, encoded, revision + 1, now);
      // A delivery can extend its lease in the same commit as the cursor.
      // Stale acknowledgments must never keep a poller alive.
      if (input.leaseMs !== undefined) this.#extend(row, now, input.leaseMs);
      return this.getCursor(input);
    });
  }
}
