import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  createPrecisionBackup, resolveSelfUpdatePaths, restorePrecisionBackup, switchWithBackupCheck,
  verifyPrecisionBackup, writeJsonAtomic,
} from './dsh/self-update.mjs';
import { LogStore } from './operation-logs/store.mjs';
import { mutateMatter } from './projects-matters.mjs';
import { Store } from './store.mjs';
import { MaterialGrantStore } from './workspace-hub/material-grant-store.mjs';

function database(file, action) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try { return action(db); } finally { db.close(); }
}

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rollback-history-')));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const stateDir = join(home, 'jarvis-state'), dataRoot = join(home, 'hub');
  const paths = resolveSelfUpdatePaths(home), marker = join(stateDir, 'before-restore.json');
  writeJsonAtomic(join(home, 'launch.json'), { profile: 'jarvis', port: 41827, nodePath: process.execPath,
    dshPackage: join(home, 'dsh') });
  writeJsonAtomic(join(home, 'profiles/jarvis/cordis.patch.yml'), [{ id: 'jarvis', config: { stateDir, dataRoot } }]);
  writeJsonAtomic(marker, { value: 'saved' });
  const backup = () => {
    const manifest = createPrecisionBackup(home, 'previous');
    writeJsonAtomic(marker, { value: 'live' });
    return manifest;
  };
  const restore = () => restorePrecisionBackup(home, 'previous');
  function blocked(label, action = restore) {
    assert.throws(action, error => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'SELF_UPDATE_NEWER_RECORDS');
      if (label) assert.equal(error.message, '备份后的' + label + '记录已变化，已停止恢复并保留当前数据。请先核对记录。');
      assert.match(error.message, /^备份后的[\p{Script=Han}]+记录已变化，已停止恢复并保留当前数据。请先核对记录。$/u);
      return true;
    });
    assert.equal(existsSync(paths.restoreJournalFile), false);
    assert.equal(JSON.parse(readFileSync(marker, 'utf8')).value, 'live');
  }
  return { home, stateDir, dataRoot, daily: join(stateDir, 'jarvis.sqlite'), hub: join(dataRoot, 'hub.sqlite'),
    saved: file => join(paths.backupsDir, 'previous', file), backup, restore, blocked };
}

test('R13-07 confirming an original without another turn blocks both the switch and the final restore', async t => {
  const f = fixture(t);
  const before = new Store(f.daily);
  try {
    const session = before.initializeSessionBinding();
    await mutateMatter(before, { action: 'create', id: 'page', title: '更新首页', revision: 0 });
    const { value, revision } = before.setting('projects-matters');
    value.matters[0].conversationId = session.conversationId;
    before.save('projects-matters', revision, value);
    before.addTurn({ ...session, id: 'draft', user: '这个页面必须复用原图', source: 'user', status: 'complete',
      contextTagIds: ['matter:page'], createdAt: new Date().toISOString() });
    assert.equal(before.constraintsForMatter('page').length, 1);
  } finally { before.close(); }
  f.backup();
  const file = f.saved('jarvis-state/jarvis.sqlite');
  const saved = readFileSync(file);
  const read = db => ({
    turns: db.prepare('SELECT * FROM turns').all(),
    matter: db.prepare("SELECT * FROM settings WHERE id='projects-matters'").get(),
    rules: db.prepare('SELECT count(*) AS n FROM matter_constraints').get().n,
  });
  const original = database(file, read);
  assert.equal(original.rules, 1);
  assert.equal(original.turns.length, 1);
  const store = new Store(f.daily);
  try {
    const hash = data => createHash('sha256').update(data).digest('hex');
    const version = { path: 'logo.svg', sha256: hash('<svg/>'), size: 6 };
    version.bundle = hash(JSON.stringify([version]));
    const artifact = { instanceId: 'root', ticketId: 'art', assignmentId: 'first', version };
    store.materialSources = () => [{ artifact, workRef: 'JW-art', title: '首页原图' }];
    const [rule] = store.reuseChoices('page');
    store.bindMatterConstraintAssets({ matterId: 'page', revision: original.matter.revision,
      ruleDigest: rule.ruleDigest, assetIds: [rule.choices[0].assetId] });
    assert.deepEqual(read(store.db), { ...original, rules: 2 });
    assert.deepEqual(store.constraintsForMatter('page')[1].assets, [artifact]);
  } finally { store.close(); }
  const live = readFileSync(f.daily);
  const label = '原件和修改要求';
  f.blocked(label, () => switchWithBackupCheck(f.home, 'previous', {}, () => assert.fail('release switched')));
  f.blocked(label);
  assert.deepEqual(readFileSync(f.daily), live);
  assert.deepEqual(readFileSync(file), saved);
  verifyPrecisionBackup(f.home, 'previous');
});

// Exercise each independent daily record against the real Store schema.
// A confirmation can change multiple tables, which would otherwise hide a missing guard.
for (const [table, label, sql] of [
  ['matter_constraints', '原件和修改要求',
    "INSERT INTO matter_constraints(matter_id,created_at,digest,value,signature) VALUES ('m','day','digest','{}','sig')"],
  ['material_turn_blocks', '原件和修改要求', "INSERT INTO material_turn_blocks VALUES ('c','m','day','u',1,'missing','原图',NULL,5)"],
  ['material_turn_joins', '原件和修改要求',
    "INSERT INTO material_turn_joins(conversation_id,matter_id,matter_created_at,user_message_id) VALUES ('c','m','day','u')"],
  ['material_turn_cursors', '原件和修改要求', "INSERT INTO material_turn_cursors VALUES ('c','m','day',5)"],
  ['material_dispatches', '原件和修改要求', "INSERT INTO material_dispatches VALUES ('work','c','m','day','project','[]','sig')"],
  ['matter_attestation_key', '原件和修改要求', 'UPDATE matter_attestation_key SET value=randomblob(32)'],
  ['material_reuse_proofs', '原件授权', "INSERT INTO material_reuse_proofs VALUES ('root','t','a','hash','bundle','work','sig','{}')"],
  ['work_matter_links', '项目和事项', "INSERT INTO work_matter_links VALUES ('work','c','m','day')"],
  ['work_lineage', '项目和事项', "INSERT INTO work_lineage VALUES ('work','previous','m')"],
  ['matter_decisions_projection', '事项决定', "INSERT INTO matter_decisions_projection VALUES ('work','c','m','day','root','t','a','d','{}')"],
  ['worker_decision_events', '事项决定', "INSERT INTO worker_decision_events VALUES ('work','c','d','{}')"],
  ['matter_decision_issues', '事项决定', "INSERT INTO matter_decision_issues VALUES ('id','reason','{}')"],
  ['autonomy_pending', '授权', "INSERT INTO autonomy_pending VALUES ('m','u','{}')"],
  ['settings.dsh-tools', '项目和事项等设置', `INSERT INTO settings VALUES ('dsh-tools',1,'{"shell":false}')`],
]) {
  test('R13-07 a change only in ' + table + ' prevents overwriting daily history', t => {
    const f = fixture(t);
    new Store(f.daily).close();
    f.backup();
    database(f.daily, db => db.exec(sql));
    const live = readFileSync(f.daily);
    f.blocked(label);
    assert.deepEqual(readFileSync(f.daily), live);
  });
}

test('R13-07 a revoked hub material grant stays revoked even if the backup has the same row count', t => {
  const f = fixture(t);
  const grants = new MaterialGrantStore({ dataRoot: f.dataRoot });
  try {
    grants.db.exec(`
      INSERT INTO artifact_versions VALUES ('v','root','t','a','bundle','logo.svg','{}','file','stamp','p','m','w','matter_lineage',1);
      INSERT INTO material_grants VALUES ('grant','v','consumer','authority',0,1,9007199254740993,NULL);
    `);
  } finally { grants.close(); }
  assert.equal(f.backup().workspaceHub.method, 'sqlite-backup');
  const current = new MaterialGrantStore({ dataRoot: f.dataRoot });
  try { assert.equal(current.revokeMaterialGrant('grant'), true); } finally { current.close(); }
  f.blocked('原件授权');
  const revoked = file => database(file, db => db.prepare('SELECT revokedAt FROM material_grants').get().revokedAt);
  assert.ok(revoked(f.hub) > 0);
  assert.equal(revoked(f.saved('hub/hub.sqlite')), null);
});

for (const side of ['live', 'saved']) {
  test('R13-07 refuses a populated table found only in ' + side + ' without requiring a table on the other side', t => {
    const f = fixture(t);
    const file = join(f.stateDir, 'custom.sqlite');
    const create = `CREATE TABLE material_turn_joins (id TEXT PRIMARY KEY, raw_text TEXT) WITHOUT ROWID;
      INSERT INTO material_turn_joins VALUES ('turn','保留原图');`;
    database(file, db => {
      db.exec('CREATE TABLE unrelated(id INTEGER)');
      if (side === 'saved') db.exec(create);
    });
    f.backup();
    database(file, db => db.exec(side === 'live' ? create : 'DROP TABLE material_turn_joins'));
    const live = readFileSync(file);
    f.blocked('原件和修改要求');
    assert.deepEqual(readFileSync(file), live);
  });
}

test('R13-07 a new database and a removed database cannot bypass the guard', t => {
  const f = fixture(t);
  const create = file => database(file, db => db.exec(`
    CREATE TABLE work_matter_links(work_ref TEXT, matter_id TEXT);
    INSERT INTO work_matter_links VALUES ('work','m');`));
  create(f.daily);
  f.backup();
  rmSync(f.daily);
  f.blocked('项目和事项');
  assert.equal(existsSync(f.daily), false);
  create(f.daily);
  create(f.hub);
  f.blocked('项目和事项');
  assert.ok(existsSync(f.hub));
});

test('R13-07 final restore rechecks a cursor changed only in the WAL after the release switch', t => {
  const f = fixture(t);
  new Store(f.daily).close();
  database(f.daily, db => db.exec("INSERT INTO material_turn_cursors VALUES ('c','m','day',9007199254740992)"));
  f.backup();
  const bytes = () => ['', '-wal', '-shm'].map(suffix => readFileSync(f.daily + suffix));
  const main = readFileSync(f.daily);
  const committed = switchWithBackupCheck(f.home, 'previous', {}, () => database(f.daily, db => {
    db.exec('PRAGMA wal_autocheckpoint=0; UPDATE material_turn_cursors SET last_seq=last_seq+1');
    return bytes();
  }));
  assert.deepEqual(committed[0], main);
  // Reproduce a stopped process whose final commit has not been checkpointed.
  for (const [i, suffix] of ['', '-wal', '-shm'].entries()) writeFileSync(f.daily + suffix, committed[i]);
  f.blocked('原件和修改要求');
  assert.deepEqual(bytes(), committed);
  assert.equal(database(f.daily, db => db.prepare('SELECT CAST(last_seq AS TEXT) AS seq FROM material_turn_cursors').get().seq),
    '9007199254740993');
});

test('R13-07 a removed restriction and a duplicate proof cannot disappear into a set comparison', t => {
  const f = fixture(t);
  database(f.daily, db => db.exec(`
    CREATE TABLE material_reuse_proofs(id TEXT, evidence BLOB);
    INSERT INTO material_reuse_proofs VALUES ('a',x'01'),('a',x'01'),('b',x'02');
  `));
  f.backup();
  database(f.daily, db => db.exec('DELETE FROM material_reuse_proofs WHERE rowid=1'));
  f.blocked('原件授权');
  database(f.daily, db => db.exec("INSERT INTO material_reuse_proofs VALUES ('b',x'02')"));
  f.blocked('原件授权');
});

test('R13-07 protects decisions, cancellations, permissions and recovery records in mixed tables', t => {
  const f = fixture(t);
  const records = [
    ['kv', 'key', ['worker-decisions:t', 'process-delegation:material-decision:a', 'process-runtime:operation-contract:t',
      'project-profile:p:2', 'router:decision:t', 'native-transport:delivery:id', 'settings-version:2'], '任务和授权'],
    ['metadata', 'key', ['identity', 'switch:s', 'closed-question:q'], '对话衔接'],
    ['bridge_state', 'key', ['legacy_seen'], '对话衔接'],
    ['settings', 'id', ['projects-matters', 'context-tags', 'dsh-session', 'dsh-tools', 'dsh-prompts', 'dsh-model', 'model'], '项目和事项等设置'],
    ['hub_operations', 'kind', ['land', 'writeback', 'undo'], '工作区操作'],
    ['slot_leases', 'status', ['recovery-required'], '工作目录恢复'],
  ];
  database(f.daily, db => {
    for (const [table, field] of records) db.exec(`CREATE TABLE ${table}(${field} TEXT PRIMARY KEY, value TEXT)`);
  });
  f.backup();
  for (const [table, , keys, label] of records) {
    for (const key of keys) {
      database(f.daily, db => db.prepare(`INSERT INTO ${table} VALUES (?, 'changed')`).run(key));
      f.blocked(label);
      database(f.daily, db => db.exec('DELETE FROM ' + table));
    }
  }
});

// For the remaining journals, isolate one table at a time. Change a payload
// under the same primary key, without a new chat turn or a row count change.
for (const [file, names] of [
  ['hub.sqlite', `artifact_versions material_copy_checkpoints material_constraint_bindings material_work_bindings
    material_bound_projects project_assets work_scopes revisions work_repo_grants ticket_birth_grants
    credential_profiles project_repositories org_repo_policies external_operations workspace_registry_defaults
    workspace_owners workspace_slot_owners workspace_sources workspace_changes workspace_operations workspace_recovery
    workspace_order_attestations interrupted_operations workspace_code_handoffs workspace_finalizations
    candidate_publication ticket_workspaces ticket_slot_links ticket_suspend_journal slot_checkpoints
    slot_checkpoint_intents slot_file_baselines workspace_reclaims trash_queue trash_frozen_modes trash_sink_entries
    github_notification_subscribers github_subscription_cursors github_notification_events github_org_notifications`],
  ['jarvis-dsh.sqlite', `global_credentials model_test_revocations session_binding session_switches turns
    release_approvals work_control_outbox matter_authorizations autonomy_grants autonomy_charges`],
  ['organization-gateway.sqlite', `operations retired_matter_controls root_project_delegations research_requests
    research_sources works targets offline_source_exports conversations pending_work_refs questions artifacts
    artifact_snapshots predecessors`],
  ['jarvis-gateway.sqlite', `cancelled_autonomy commands worker_stop_intents work_links targets events
    event_delivery_state held_failures source_messages deliveries github_draft_reads`],
  ['orchestrator.sqlite', 'trigger trigger_thread disposition thread ticket decision outbox effect'],
  ['native-host.sqlite', 'sessions deliveries events shell_attempts_v1'],
  ['operation-launch.sqlite', 'launch_revisions supply_attempts'],
  ['operation-stops.sqlite', 'stops'],
  ['github-draft-attempts.sqlite', 'attempts_v1'],
  ['team-provision/steps.sqlite', 'team_provisions'],
  ['project-model-tests.sqlite', 'projects connections cleanup jobs calls grant_history audit'],
]) {
  test('R13-07 rejects a changed record in each protected journal in ' + file, t => {
    const f = fixture(t);
    const path = file === 'hub.sqlite' ? f.hub : join(f.stateDir, file);
    const tables = names.split(/\s+/);
    database(path, db => {
      for (const table of tables) db.exec(`CREATE TABLE "${table}"(id TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
        INSERT INTO "${table}" VALUES ('same',x'0102')`);
    });
    f.backup();
    for (const table of tables) {
      const update = value => database(path, db => db.prepare(`UPDATE "${table}" SET value=?`).run(Buffer.from(value)));
      update([1, 3]);
      try { f.blocked(); } catch (error) { throw new Error('Failed to protect ' + table, { cause: error }); }
      update([1, 2]);
    }
    // Detect false positives from any other table in the same database.
    f.restore();
  });
}

test('R13-07 diagnostics, process bookkeeping and empty new tables do not block a safe restore', t => {
  const f = fixture(t), logFile = join(f.stateDir, 'operation-logs.sqlite');
  new LogStore(logFile).close();
  database(f.daily, db => db.exec(`
    CREATE TABLE material_turn_cursors (id TEXT PRIMARY KEY, last_seq INTEGER);
    INSERT INTO material_turn_cursors VALUES ('c',4);
    CREATE TABLE material_turn_blocks (id TEXT PRIMARY KEY);
  `));
  f.backup();
  database(f.daily, db => db.exec(`
    ALTER TABLE material_turn_cursors ADD COLUMN optional_field TEXT;
    DROP TABLE material_turn_blocks;
    CREATE TABLE material_turn_joins(id TEXT PRIMARY KEY);
    CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO kv VALUES ('schema','12'),('process-department:readiness:root','ready'),('source-labels:github','{}');
    CREATE TABLE process_owners(pid INTEGER PRIMARY KEY);
    INSERT INTO process_owners VALUES (10);
    CREATE TABLE slot_leases(status TEXT, heartbeatAt INTEGER);
    INSERT INTO slot_leases VALUES ('available',2);
  `));
  const logs = new LogStore(logFile);
  try {
    const result = logs.append({ at: new Date().toISOString(), organizationId: 'root', organizationName: '集团',
      role: 'system', level: 'info', event: 'runtime/status', title: '已检查', summary: '服务已启动',
      traceId: 'check', refs: {}, detail: {} }, 'startup');
    assert.equal(result.inserted, true);
  } finally { logs.close(); }
  f.restore();
  assert.equal(database(f.daily, db => db.prepare('SELECT last_seq FROM material_turn_cursors').get().last_seq), 4);
});

function checkSwitch(f) {
  assert.equal(switchWithBackupCheck(f.home, 'previous', {}, () => 'permitted'), 'permitted');
}

for (const history of ['populated', 'cleared', 'absent', 'only turn_seq', 'only raw_text']) {
  test('R14-10 real Store startup can backfill legacy material joins with turns ' + history, t => {
    const f = fixture(t), store = new Store(f.daily);
    const text = "保留用户的原图 '首页'。";
    try {
      const { db } = store;
      const insert = db.prepare('INSERT INTO turns(id,value) VALUES (?,?)');
      for (const [id, conversationId, source, user] of [
        ['a', 'c', 'user', text], ['b', 'other', 'user', text],
        ['c', 'c', 'system', text], ['d', 'c', 'user', 42],
      ]) {
        insert.run(id, JSON.stringify({ id, conversationId, source, user }));
        db.prepare(`INSERT INTO material_turn_joins(conversation_id,matter_id,matter_created_at,user_message_id)
          VALUES ('c','page','created',?)`).run(id);
      }
      if (history === 'cleared') store.clear();
      if (history === 'absent') db.exec('DROP TABLE turns');
      if (history !== 'only turn_seq') db.exec('ALTER TABLE material_turn_joins DROP COLUMN turn_seq');
      if (history !== 'only raw_text') db.exec('ALTER TABLE material_turn_joins DROP COLUMN raw_text');
      if (history === 'only turn_seq') db.exec("UPDATE material_turn_joins SET turn_seq=9 WHERE user_message_id='a'");
      if (history === 'only raw_text') db.exec("UPDATE material_turn_joins SET raw_text='旧内容' WHERE user_message_id='a'");
    } finally { store.close(); }
    const columns = db => db.prepare('PRAGMA table_info(material_turn_joins)').all().map(col => col.name);
    const original = database(f.daily, columns);
    assert.equal(original.length, history.startsWith('only') ? 5 : 4);
    f.backup();
    const archive = f.saved('jarvis-state/jarvis.sqlite'), bytes = readFileSync(archive);
    const hasTurn = !['cleared', 'absent'].includes(history);
    for (let i = 0; i < 2; i++) {
      const live = new Store(f.daily);
      try {
        assert.equal(live.db.prepare('SELECT count(*) AS n FROM turns').get().n, hasTurn ? 4 : 0);
        const joins = live.db.prepare('SELECT turn_seq,raw_text FROM material_turn_joins ORDER BY user_message_id').all();
        assert.deepEqual(joins.map(row => [row.turn_seq, row.raw_text]),
          [hasTurn ? [1, text] : [0, ''], [0, ''], [0, ''], [0, '']]);
      } finally { live.close(); }
      checkSwitch(f);
    }
    if (history === 'populated') {
      const change = sql => database(f.daily, db => db.exec(sql));
      change("UPDATE material_turn_joins SET turn_seq=0 WHERE user_message_id='a'");
      f.blocked('原件和修改要求');
      change("UPDATE material_turn_joins SET turn_seq=1,raw_text='改过的要求' WHERE user_message_id='a'");
      f.blocked('原件和修改要求');
      database(f.daily, db => db.prepare("UPDATE material_turn_joins SET raw_text=? WHERE user_message_id='a'").run(text));
      change("INSERT INTO material_turn_joins VALUES ('c','page','created','e',0,'')");
      f.blocked('原件和修改要求');
      change("DELETE FROM material_turn_joins WHERE user_message_id='e'");
    }
    f.restore();
    assert.deepEqual(database(f.daily, columns), original);
    assert.deepEqual(readFileSync(archive), bytes);
    verifyPrecisionBackup(f.home, 'previous');
  });
}

test('R14-10 a cleared legacy turn can recover only the original requirements still in the backup', t => {
  const f = fixture(t), store = new Store(f.daily);
  try {
    store.db.exec(`ALTER TABLE material_turn_joins DROP COLUMN turn_seq;
      ALTER TABLE material_turn_joins DROP COLUMN raw_text;
      INSERT INTO material_turn_joins VALUES ('c','page','created','draft')`);
    const add = store.db.prepare("INSERT INTO matter_constraints VALUES ('page','created',?,?, 'signature',?)");
    for (const [id, value, superseded] of [
      ['a', '保持原图', null], ['b', '旧要求', 'later'], ['c', '保持原图', null], ['d', '保留文字', null],
    ]) add.run(id, JSON.stringify({ userMessageId: 'draft', value }), superseded);
    store.clear();
  } finally { store.close(); }
  f.backup();
  new Store(f.daily).close();
  const change = sql => database(f.daily, db => db.exec(sql));
  const expected = '保持原图。保留文字';
  assert.equal(database(f.daily, db => db.prepare('SELECT raw_text FROM material_turn_joins').get().raw_text), expected);
  checkSwitch(f);
  change("UPDATE material_turn_joins SET raw_text='保持原图'");
  f.blocked('原件和修改要求');
  database(f.daily, db => db.prepare('UPDATE material_turn_joins SET raw_text=?').run(expected));
  change(`INSERT INTO matter_constraints VALUES ('page','created','new','{"userMessageId":"draft","value":"另一个要求"}','signature',NULL)`);
  f.blocked('原件和修改要求');
});

test('R14-10 compare SQLite defaults with their storage types and still reject changes to any row', t => {
  const f = fixture(t), change = sql => database(f.daily, db => db.exec(sql));
  change(`CREATE TABLE matter_constraints (id TEXT PRIMARY KEY);
    INSERT INTO matter_constraints VALUES ('first'),('second')`);
  f.backup();
  change(`ALTER TABLE matter_constraints ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE matter_constraints ADD COLUMN reason TEXT NOT NULL DEFAULT '';
    ALTER TABLE matter_constraints ADD COLUMN superseded_by_message_id TEXT;
    ALTER TABLE matter_constraints ADD COLUMN label TEXT DEFAULT 'it''s pending';
    ALTER TABLE matter_constraints ADD COLUMN count INTEGER DEFAULT '9007199254740993';
    ALTER TABLE matter_constraints ADD COLUMN version TEXT DEFAULT 0;
    ALTER TABLE matter_constraints ADD COLUMN weight REAL DEFAULT 1;
    ALTER TABLE matter_constraints ADD COLUMN evidence BLOB DEFAULT x'00ff'`);
  checkSwitch(f);
  for (const assignment of ['attempts=1', "reason='resolved'", "superseded_by_message_id='msg-2'",
    'label=NULL', 'count=9007199254740992', "evidence=x'00fe'"]) {
    change(`UPDATE matter_constraints SET ${assignment} WHERE id='first'`);
    f.blocked('原件和修改要求');
    change("DELETE FROM matter_constraints WHERE id='first'; INSERT INTO matter_constraints(id) VALUES ('first')");
  }
  change("INSERT INTO matter_constraints(id) VALUES ('third')");
  f.blocked('原件和修改要求');
  change("DELETE FROM matter_constraints WHERE id IN ('second','third')");
  f.blocked('原件和修改要求');
  change("INSERT INTO matter_constraints(id) VALUES ('second')");
  f.restore();
  assert.deepEqual(database(f.daily, db => db.prepare('PRAGMA table_info(matter_constraints)').all().map(c => c.name)), ['id']);
});

test('R14-10 a column only in the backup must contain its default on every row', t => {
  const f = fixture(t), change = sql => database(f.hub, db => db.exec(sql));
  change(`CREATE TABLE revisions(id TEXT PRIMARY KEY, changedFileCount INTEGER NOT NULL DEFAULT 0,
    changedFiles TEXT NOT NULL DEFAULT '[]');
    INSERT INTO revisions(id) VALUES ('first'),('second');
    UPDATE revisions SET changedFileCount=1 WHERE id='second'`);
  f.backup();
  change('ALTER TABLE revisions DROP COLUMN changedFiles');
  checkSwitch(f);
  change('ALTER TABLE revisions DROP COLUMN changedFileCount');
  f.blocked('项目成果');
});

test('R14-10 startup may create an empty protected table but its first record prevents rollback', t => {
  const f = fixture(t), change = sql => database(f.daily, db => db.exec(sql));
  change('CREATE TABLE turns (id TEXT PRIMARY KEY)');
  f.backup();
  change('CREATE TABLE IF NOT EXISTS material_turn_cursors(id TEXT PRIMARY KEY, last_seq INTEGER NOT NULL DEFAULT 0)');
  checkSwitch(f);
  change("INSERT INTO material_turn_cursors(id) VALUES ('c')");
  f.blocked('原件和修改要求');
  change('DELETE FROM material_turn_cursors');
  f.restore();
  assert.equal(database(f.daily, db => db.prepare('PRAGMA table_info(material_turn_cursors)').all().length), 0);
});

test('R14-10 a new slot status applies its startup default before checking for pending recovery', t => {
  const f = fixture(t), change = sql => database(f.hub, db => db.exec(sql));
  change("CREATE TABLE slot_leases(slotPath TEXT PRIMARY KEY); INSERT INTO slot_leases VALUES ('workspace')");
  f.backup();
  change("ALTER TABLE slot_leases ADD COLUMN status TEXT NOT NULL DEFAULT 'available'");
  checkSwitch(f);
  change("UPDATE slot_leases SET status='recovery-required'");
  f.blocked('工作目录恢复');
  change("UPDATE slot_leases SET status='available'");
  f.restore();
});

function materialJoinValues(file) {
  return database(file, db => db.prepare(
    'SELECT turn_seq,raw_text FROM material_turn_joins ORDER BY user_message_id').all().map(r => [r.turn_seq, r.raw_text]));
}

for (const cleared of [false, true]) {
  test('R15-12 backfill existing empty columns from ' + (cleared ? 'saved requirements' : 'saved turns'), t => {
    const f = fixture(t), original = new Store(f.daily);
    const ids = ['a', 'b'];
    try {
      const { db } = original;
      for (const id of ids) {
        db.prepare('INSERT INTO turns(id,value) VALUES (?,?)').run(id,
          JSON.stringify({ conversationId: 'c', source: 'user', user: '用户原文 ' + id }));
        db.prepare(`INSERT INTO material_turn_joins(conversation_id,matter_id,matter_created_at,user_message_id)
          VALUES ('c','page','created',?)`).run(id);
        db.prepare("INSERT INTO matter_constraints VALUES ('page','created',?,?,'signature',NULL)").run(id,
          JSON.stringify({ userMessageId: id, value: '保留原图 ' + id }));
      }
      if (cleared) original.clear();
    } finally { original.close(); }
    const before = materialJoinValues(f.daily);
    assert.deepEqual(before, [[0, ''], [0, '']]);
    f.backup();
    const archive = f.saved('jarvis-state/jarvis.sqlite'), bytes = readFileSync(archive);
    checkSwitch(f); // No startup at all is safe too.
    const expected = ids.map((id, i) => cleared ? [0, '保留原图 ' + id] : [i + 1, '用户原文 ' + id]);
    for (let i = 0; i < 2; i++) {
      new Store(f.daily).close();
      assert.deepEqual(materialJoinValues(f.daily), expected);
      checkSwitch(f);
    }

    const change = sql => database(f.daily, db => db.exec(sql));
    const label = '原件和修改要求';
    // A mixture of original rows and backfilled rows cannot be the result
    // of the single transaction that runs at startup.
    change("UPDATE material_turn_joins SET turn_seq=0,raw_text='' WHERE user_message_id='a'");
    f.blocked(label, () => checkSwitch(f));
    f.blocked(label);
    change("UPDATE material_turn_joins SET raw_text='新要求' WHERE user_message_id='a'");
    f.blocked(label);
    change("DELETE FROM material_turn_joins WHERE user_message_id='a'");
    f.blocked(label);
    database(f.daily, db => db.prepare("INSERT INTO material_turn_joins VALUES ('c','page','created','a',?,?)")
      .run(...expected[0]));
    change("INSERT INTO material_turn_joins VALUES ('c','page','created','new',0,'')");
    f.blocked(label);
    change("DELETE FROM material_turn_joins WHERE user_message_id='new'");
    f.restore();
    assert.deepEqual(materialJoinValues(f.daily), before);
    assert.deepEqual(readFileSync(archive), bytes);
    verifyPrecisionBackup(f.home, 'previous');
  });
}

test('R15-12 startup rewrites both fields on a partial match and preserves complete joins', t => {
  const f = fixture(t), store = new Store(f.daily);
  try {
    for (const [id, seq, text] of [['a', 0, '旧文字'], ['b', 90, ''], ['c', 91, '已记录']]) {
      store.db.prepare('INSERT INTO turns(id,value) VALUES (?,?)').run(id,
        JSON.stringify({ conversationId: 'c', source: 'user', user: '原文 ' + id }));
      store.db.prepare("INSERT INTO material_turn_joins VALUES ('c','page','created',?,?,?)").run(id, seq, text);
    }
  } finally { store.close(); }
  f.backup();
  new Store(f.daily).close();
  const change = sql => database(f.daily, db => db.exec(sql));
  assert.deepEqual(materialJoinValues(f.daily), [[1, '原文 a'], [2, '原文 b'], [91, '已记录']]);
  checkSwitch(f);
  change("UPDATE material_turn_joins SET turn_seq=0 WHERE user_message_id='a'");
  f.blocked('原件和修改要求');
  change("UPDATE material_turn_joins SET turn_seq=1 WHERE user_message_id='a'");
  change("UPDATE material_turn_joins SET raw_text='' WHERE user_message_id='c'");
  f.blocked('原件和修改要求');
  change("UPDATE material_turn_joins SET raw_text='已记录' WHERE user_message_id='c'");
  change(`INSERT INTO turns(id,value) VALUES ('new','{"conversationId":"c","source":"user","user":"新消息"}')`);
  f.blocked('对话');
  change("DELETE FROM turns WHERE id='new'");
  change("UPDATE turns SET value=json_set(value,'$.user','新文字') WHERE id='a'");
  f.blocked('对话');
  change("UPDATE material_turn_joins SET raw_text='新文字' WHERE user_message_id='a'");
  f.blocked('原件和修改要求');
  change("UPDATE material_turn_joins SET raw_text='原文 a' WHERE user_message_id='a'");
  change("DELETE FROM turns WHERE id='a'");
  f.blocked('对话');
});

test('R15-12 a new requirement cannot supply the missing text of a saved join', t => {
  const f = fixture(t), store = new Store(f.daily);
  try {
    store.db.exec(`INSERT INTO material_turn_joins VALUES ('c','page','created','a',0,'');
      INSERT INTO matter_constraints VALUES ('page','created','first','{"userMessageId":"a","value":"保留图片"}','signature',NULL)`);
  } finally { store.close(); }
  f.backup();
  new Store(f.daily).close();
  checkSwitch(f);
  database(f.daily, db => db.exec(`INSERT INTO matter_constraints VALUES
    ('page','created','second','{"userMessageId":"a","value":"修改文字"}','signature',NULL)`));
  f.blocked('原件和修改要求');
  database(f.daily, db => db.exec("UPDATE material_turn_joins SET raw_text='保留图片。修改文字'"));
  f.blocked('原件和修改要求');
});

function replacementFixture(t, legacy) {
  const f = fixture(t), store = new Store(f.daily);
  try {
    const { db } = store;
    const rule = db.prepare("INSERT INTO matter_constraints VALUES ('page','day',?,?,'signature',?)");
    const block = db.prepare("INSERT INTO material_turn_blocks VALUES ('c','page','day',?,1,?,?,?,5)");
    // A signed requirement was superseded by the message resolving its block.
    rule.run('old', JSON.stringify({ userMessageId: 'a', kind: 'must_reuse', value: '必须复用原图' }), 'fix-a');
    rule.run('fixed', JSON.stringify({ userMessageId: 'fix-a', kind: 'must_reuse', value: '必须复用 logo.png' }), null);
    block.run('a', 'partial', '必须复用原图。', 'fix-a');
    // Only the first clause was ambiguous. The other clause is still active.
    block.run('b', 'ambiguous', '不得修改 logo.png和平.png。不得修改 a.png和b.png。', 'fix-b');
    rule.run('active', JSON.stringify({ userMessageId: 'b', kind: 'must_not_touch',
      value: '不得修改 a.png和b.png', paths: ['a.png', 'b.png'] }), null);
    rule.run('repair', JSON.stringify({ userMessageId: 'fix-b', kind: 'must_not_touch',
      value: '不得修改 “logo.png”、“和平.png”', paths: ['logo.png', '和平.png'] }), null);
    // A resolution of different files cannot supply a replacement.
    block.run('unrelated', 'ambiguous', '不得修改 x.png和y.png。', 'fix-b');
    if (legacy) db.exec('DROP TABLE material_rule_replacements');
  } finally { store.close(); }
  const change = sql => database(f.daily, db => db.exec(sql));
  const read = () => database(f.daily, db => db.prepare(
    'SELECT * FROM material_rule_replacements ORDER BY user_message_id').all().map(row => ({ ...row })));
  return { ...f, change, read };
}

const firstReplacement = `INSERT INTO material_rule_replacements
  VALUES ('c','page','day','a','must_reuse','必须复用原图','fix-a','must_reuse')`;

test('existing material_rule_replacements are compared directly even when a lost row could be rebuilt', t => {
  const f = replacementFixture(t, false);
  f.change(firstReplacement);
  const before = f.read();
  f.backup();
  new Store(f.daily).close();
  assert.deepEqual(f.read(), before);
  checkSwitch(f);
  f.change("UPDATE material_rule_replacements SET replacement_kind='must_not_touch'");
  f.blocked('原件和修改要求');
  f.change('DELETE FROM material_rule_replacements');
  f.blocked('原件和修改要求');
  f.change(firstReplacement);
  f.change(`INSERT INTO material_rule_replacements
    VALUES ('c','page','day','b','must_not_touch','不得修改 logo.png和平.png','fix-b','must_not_touch')`);
  f.blocked('原件和修改要求');
});

test('legacy material_rule_replacements accept only the exact signed and ambiguous startup backfills', t => {
  const f = replacementFixture(t, true);
  f.backup();
  const archive = f.saved('jarvis-state/jarvis.sqlite'), bytes = readFileSync(archive);
  const scope = { conversation_id: 'c', matter_id: 'page', matter_created_at: 'day' };
  const expected = [
    { ...scope, user_message_id: 'a', kind: 'must_reuse', instruction: '必须复用原图',
      resolved_by_message_id: 'fix-a', replacement_kind: 'must_reuse' },
    { ...scope, user_message_id: 'b', kind: 'must_not_touch', instruction: '不得修改 logo.png和平.png',
      resolved_by_message_id: 'fix-b', replacement_kind: 'must_not_touch' },
  ];
  for (let i = 0; i < 2; i++) {
    new Store(f.daily).close();
    assert.deepEqual(f.read(), expected);
    checkSwitch(f);
  }
  f.change(`INSERT INTO material_rule_replacements
    VALUES ('c','page','day','unrelated','must_not_touch','不得修改 x.png和y.png','fix-b','must_not_touch')`);
  f.blocked('原件和修改要求', () => checkSwitch(f));
  f.blocked('原件和修改要求');
  f.change("DELETE FROM material_rule_replacements WHERE user_message_id='unrelated'");
  f.change("UPDATE material_rule_replacements SET resolved_by_message_id='new' WHERE user_message_id='b'");
  f.blocked('原件和修改要求');
  f.change("UPDATE material_rule_replacements SET resolved_by_message_id='fix-b' WHERE user_message_id='b'");
  f.change("DELETE FROM material_rule_replacements WHERE user_message_id='a'");
  f.blocked('原件和修改要求');
  f.change('DELETE FROM material_rule_replacements');
  f.blocked('原件和修改要求');
  f.change('DROP TABLE material_rule_replacements');
  new Store(f.daily).close();
  assert.deepEqual(f.read(), expected);
  f.restore();
  assert.equal(database(f.daily, db => db.prepare('PRAGMA table_info(material_rule_replacements)').all().length), 0);
  assert.deepEqual(readFileSync(archive), bytes);
  verifyPrecisionBackup(f.home, 'previous');
});

test('material_rule_replacements replay also restores a backup predating the superseded column and join text', t => {
  const f = fixture(t), store = new Store(f.daily);
  try {
    store.db.exec(`DROP TRIGGER immutable_matter_constraint;
      DROP TABLE material_rule_replacements;
      ALTER TABLE matter_constraints DROP COLUMN superseded_by_message_id;
      ALTER TABLE material_turn_joins DROP COLUMN turn_seq;
      ALTER TABLE material_turn_joins DROP COLUMN raw_text;
      INSERT INTO material_turn_joins VALUES ('c','page','day','repair');
      INSERT INTO material_turn_blocks VALUES
        ('c','page','day','draft',1,'ambiguous','不得修改 logo.png和平.png。','repair',5);
      INSERT INTO matter_constraints VALUES ('page','day','digest',
        '{"userMessageId":"repair","kind":"must_not_touch","value":"不得修改 “logo.png”、“和平.png”","paths":["logo.png","和平.png"]}',
        'signature')`);
  } finally { store.close(); }
  f.backup();
  const archive = f.saved('jarvis-state/jarvis.sqlite'), bytes = readFileSync(archive);
  for (let i = 0; i < 2; i++) new Store(f.daily).close();
  assert.deepEqual(materialJoinValues(f.daily), [[0, '不得修改 “logo.png”、“和平.png”']]);
  assert.deepEqual(database(f.daily, db => db.prepare(
    'SELECT instruction FROM material_rule_replacements').all().map(row => row.instruction)), ['不得修改 logo.png和平.png']);
  checkSwitch(f);
  f.restore();
  assert.equal(database(f.daily, db => db.prepare('PRAGMA table_info(material_turn_joins)').all().length), 4);
  assert.deepEqual(readFileSync(archive), bytes);
  verifyPrecisionBackup(f.home, 'previous');
});
