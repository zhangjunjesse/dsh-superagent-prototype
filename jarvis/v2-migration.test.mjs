import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { migrateV2, migrationServices, verifyBackupRestore, extractPromptOverrideRunbook,
  splitSentencesPreservingQuotes } from '../scripts/migrate-v2-architecture.mjs'
import { Store as DailyStore } from './store.mjs'
import { extractAndApplyMatterUpdate } from './projects-matters.mjs'
import { ExternalOperationLedger } from './workspace-hub/repo-registry.mjs'
import { SharedTaskStore } from './workspace-hub/shared-task-store.mjs'
import { acquireUpdateLock } from './dsh/self-update.mjs'
import { LogStore } from './operation-logs/store.mjs'

const workRef = 'JW-4598cecc009f'
const { Store, Prompts, defaultPrompts, builtInParts, recordWorkerDecisions } = await migrationServices()
const input = { idempotencyKey: 'attempt', kind: 'git_push', orgId: 'qa', workRef,
  runId: 'run', assignmentId: 'a', repoId: 'repo', targetRef: 'refs/heads/qa', authorityRevision: 1, executionEpoch: 2,
  expectedBefore: { headSha: 'old', baseSha: 'main' }, expectedAfter: { headSha: 'new', baseSha: 'main' } }
const read = (file, sql) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try { return db.prepare(sql).all() } finally { db.close() }
}
const version = file => JSON.parse(read(file, "SELECT value FROM kv WHERE key='prompt-revision'")[0].value)
const review = ({ stateDir }) => migrateV2({ stateDir, reviewOnly: true })
function fixture(t, { decisions = 0 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'v2-migrate-')), stateDir = join(home, 'jarvis-state')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(stateDir, 'superjarvis'), dir = join(root, 'instances', 'root', 'state')
  const file = join(dir, 'orchestrator.sqlite'), daily = join(stateDir, 'jarvis-dsh.sqlite')
  const dataRoot = join(home, 'workspace-hub'), hub = join(dataRoot, 'hub.sqlite')
  const shared = new SharedTaskStore({ dataRoot, tmutil: false })
  new ExternalOperationLedger(shared)
  shared.close()
  const day = new DailyStore(daily)
  day.addTurn({ id: 'first', user: '迁移前', assistant: '已收到' })
  extractAndApplyMatterUpdate(day, { kind: 'user', conversationId: 'c', userText: '核对发布内容',
    gatewayReceipts: [{ operation: 'new', workRef }], turn: { assistant: '已提交' } })
  const setting = day.setting('projects-matters')
  setting.value.matters[0].status = 'done'
  setting.value.matters[0].activeWorkRef = null
  setting.value.projects.push({ id: 'proj-ttjf', name: '天天积分', mode: 'sj', defaultOrgId: 'root' })
  day.save('projects-matters', setting.revision, setting.value)
  day.close()
  const app = new Store(file), prompts = new Prompts(app, () => 100000, () => undefined, () => false)
  const prior = prompts.save({ ...defaultPrompts(), delivery: '必须核对证据。\nssh ttjf-prod\nhttps://miki.zj.cn\nSQLite 备份和恢复演练',
    overrides: { 'runtime/worker': { text: builtInParts()['runtime/worker'].text +
      '\n必须提交 pr_number\nassistant-panel.css\n{why, impact}\n交给 superjarvis-研发管理部\n保留额外要求。' } } }, 0, 'panel')
  const ticket = { id: 'ticket', origin: { triggerId: 'tr' }, assignments: [{ id: 'a', state: 'running' }], attention: { id: 'question', question: '确认发布吗？' } }
  app.db.prepare('INSERT INTO ticket(id,value) VALUES (?,?)').run(ticket.id, JSON.stringify(ticket))
  if (decisions) recordWorkerDecisions(app, ticket, { instanceId: 'root', organizationName: '测试部' },
    Array.from({ length: decisions }, (_, i) => ({ title: '核实' + i, situation: '有多个版本', chosen: '核对原提交', rationale: '只测试本次改动' })))
  app.close()
  const gw = new DatabaseSync(join(dir, 'jarvis-gateway.sqlite'))
  gw.exec('CREATE TABLE work_links(work_ref,command_id,value); CREATE TABLE commands(id,transport,value,consumption)')
  gw.prepare("INSERT INTO work_links VALUES (?,'cmd',?)").run(workRef, JSON.stringify({ commandId: 'cmd', conversationId: 'c', workRef, ticketId: ticket.id }))
  gw.prepare("INSERT INTO commands VALUES ('cmd','accepted',?,?)").run(JSON.stringify({ id: 'cmd', triggerId: 'tr',
    operation: 'new', workRef, origin: { source: 'user', conversationId: 'c' } }), JSON.stringify({ commandId: 'cmd', outcome: 'applied', ticketId: ticket.id }))
  gw.close()
  const ws = join(root, 'workspaces', 'qa')
  mkdirSync(join(ws, 'clone', '.git'), { recursive: true })
  writeFileSync(join(ws, 'clone', '.git', 'HEAD'), 'ref: refs/heads/main')
  writeFileSync(join(ws, 'evidence.txt'), '原始成果')
  writeFileSync(join(ws, 'clone', 'src.txt'), '仓库文件')
  return { home, file, daily, prior, hub, root, stateDir, ws }
}

test('migration compares original defaults, separates runbooks and rejects ambiguous project selection', async () => {
  const saved = { ...defaultPrompts(), scope: '在隔离目录里准备。\n执行 scripts/self-update-stage.mjs\n等本人确认。' }
  const delta = await extractPromptOverrideRunbook(saved, { binding: { projectId: 'p' } })
  assert.equal(delta.profile.runbook, 'superjarvis-self-update')
  assert.equal(delta.clean.scope, '在隔离目录里准备。\n等本人确认。')
  assert.equal(delta.instructions.length, 1)
  assert.ok(delta.comparisons[0].before !== delta.comparisons[0].base)
  await assert.rejects(extractPromptOverrideRunbook(saved), /唯一项目/)
  await assert.rejects(extractPromptOverrideRunbook({ ...saved, delivery: 'ssh ttjf-prod' }, { binding: { projectId: 'p' } }), /不一致/)
})

test('update lock, instance writer and unresolved operations each stop migration before any prompt write', async t => {
  const f = fixture(t)
  const release = acquireUpdateLock(f.home)
  try { await assert.rejects(migrateV2(f), /更新正在进行/) } finally { release() }
  const db = new DatabaseSync(f.file)
  db.exec('BEGIN IMMEDIATE')
  try { await assert.rejects(migrateV2(f), /独占|写入/) } finally { db.close() }
  const hub = new DatabaseSync(f.hub), ledger = new ExternalOperationLedger(hub)
  const op = ledger.prepareOperation(input)
  ledger.markSubmitted(op.operationId)
  ledger.clearSending(op.operationId)
  hub.close()
  await assert.rejects(migrateV2(f), /外部操作/)
  assert.equal(version(f.file), 1)
  assert.equal(read(f.hub, 'SELECT state FROM external_operations')[0].state, 'submitted')
})

test('13 organizations use their own version histories, restore test covers artifacts and omits Git trees', async t => {
  const f = fixture(t, { decisions: 47 })
  for (let i = 0; i < 12; i++) {
    const app = new Store(join(f.root, 'instances', 'org-' + i, 'state', 'orchestrator.sqlite'))
    new Prompts(app, () => 100000, () => undefined, () => false)
      .save({ ...defaultPrompts(), scope: '继续保留' + i + '。\n强制上传 pr_number' }, 0, 'panel')
    app.close()
  }
  new LogStore(join(f.stateDir, 'operation-logs.sqlite')).close()
  const { reviewDigest: approveReview } = await review(f)
  const result = await migrateV2({ ...f, approveReview })
  assert.equal(result.phase, 'complete')
  assert.equal(result.prompts.filter(p => p.savedRevision === 2).length, 13)
  assert.deepEqual(result.history.decisions, { scanned: 47, projected: 47, unresolved: [] })
  assert.equal(result.history.ghosts[0].workRef, workRef)
  assert.equal(result.history.ghosts[0].pendingQuestion, true)
  assert.equal(result.history.attribution.ranges, 0)
  const manifest = await verifyBackupRestore(result.backupDir, result.manifestHash)
  assert.deepEqual(manifest.checkouts, [join(f.ws, 'clone')])
  assert.ok(manifest.entries.some(e => e.source === join(f.ws, 'evidence.txt')))
  assert.ok(!manifest.entries.some(e => e.source.endsWith('src.txt')))
  const store = new Store(f.file), prompts = new Prompts(store, () => 100000, () => undefined, () => false)
  try {
    assert.deepEqual(prompts.version(1), f.prior)
    assert.equal(prompts.current().previousRevision, 1)
    assert.deepEqual(prompts.version(0).config, defaultPrompts())
    assert.match(prompts.current().config.delivery, /必须核对证据/)
    assert.match(prompts.current().config.overrides['runtime/worker'].text, /保留额外要求/)
    const text = prompts.current().config.overrides['runtime/worker'].text.slice(builtInParts()['runtime/worker'].text.length)
    assert.doesNotMatch(text, /pr_number|assistant-panel|why|superjarvis-/)
    const record = store.get('project-profile:proj-ttjf:2')
    assert.equal(record.profile.runbook, 'ttjf-prod-deploy')
    assert.equal(record.instructions.length, 3)
  } finally { store.close() }
  assert.equal(read(f.daily, "SELECT * FROM matter_decisions_projection WHERE work_ref='JW-4598cecc009f'").length, 47)
  await migrateV2(f)
  assert.equal(version(f.file), 2)
  appendFileSync(join(result.backupDir, manifest.entries[0].name), 'broken')
  await assert.rejects(verifyBackupRestore(result.backupDir, result.manifestHash), /校验失败/)
})

test('step 6 failure restores the pre-migration revision and replays arrivals and updates with original sequence', async t => {
  const f = fixture(t, { decisions: 2 })
  const { reviewDigest: approveReview } = await review(f)
  await assert.rejects(migrateV2({ ...f, approveReview, onStep(step) {
    if (step !== 6) return
    assert.equal(version(f.file), 2)
    const daily = new DailyStore(f.daily)
    daily.updateTurn({ id: 'first', user: '迁移前', assistant: '已有新回复' })
    daily.addTurn({ id: 'later', user: '不能丢失这条消息' })
    daily.close()
    throw new Error('断电演练')
  } }), /断电演练/)
  assert.equal(version(f.file), 1)
  const turns = read(f.daily, 'SELECT * FROM turns ORDER BY seq')
  assert.deepEqual(turns.map(t => [t.seq, t.id]), [[1, 'first'], [2, 'later']])
  assert.equal(JSON.parse(turns[0].value).assistant, '已有新回复')
  assert.equal(JSON.parse(turns[1].value).user, '不能丢失这条消息')
  const progress = JSON.parse(readFileSync(join(f.home, 'self-update/migration-v2/journal.json')))
  assert.equal(progress.phase, 'rolled_back')
  assert.equal(progress.restoredTurns, 2)
})

test('CLI shadow dry run leaves live files and prompt revision unchanged', t => {
  const f = fixture(t)
  const before = readdirSync(f.home, { recursive: true }).sort()
  const result = spawnSync(process.execPath, ['scripts/migrate-v2-architecture.mjs', '--state-dir', f.stateDir, '--shadow', '--dry-run'],
    { encoding: 'utf8', timeout: 60000 })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.isolated, true)
  assert.equal(report.prompts[0].savedRevision, 2)
  assert.deepEqual(readdirSync(f.home, { recursive: true }).sort(), before)
  assert.equal(version(f.file), 1)
})

test('a process exit between stages resumes from the verified backup without writing a duplicate revision', async t => {
  const f = fixture(t)
  const { reviewDigest: approveReview } = await review(f)
  const crash = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import {migrateV2} from './scripts/migrate-v2-architecture.mjs'; await migrateV2({stateDir:process.argv[1],approveReview:process.argv[2],onStep(step){if(step===4)process.exit(77)}})", f.stateDir, approveReview],
  { encoding: 'utf8', timeout: 60000 })
  assert.equal(crash.status, 77, crash.stderr)
  const seen = []
  const result = await migrateV2({ ...f, approveReview, onStep: step => seen.push(step) })
  assert.deepEqual(seen, [5, 6])
  assert.equal(result.phase, 'complete')
  assert.equal(version(f.file), 2)
  await migrateV2({ ...f, rollback: true })
  assert.equal(version(f.file), 1)
})

test('changed external evidence stops rollback before overwriting any DB', async t => {
  const f = fixture(t)
  const { reviewDigest: approveReview } = await review(f)
  await migrateV2({ ...f, approveReview })
  const hub = new DatabaseSync(f.hub)
  new ExternalOperationLedger(hub).prepareOperation(input)
  hub.close()
  await assert.rejects(migrateV2({ ...f, rollback: true }), /外部操作记录已变化/)
  assert.equal(version(f.file), 2)
  assert.equal(progress(f).phase, 'complete')
})

function progress(f) {
  return JSON.parse(readFileSync(join(f.home, 'self-update/migration-v2/journal.json')))
}

for (const emphasis of ['', '**']) test('TTJF branch examples keep the naming prohibition in the worker override and both project previews' +
  (emphasis ? ' with Markdown bold' : ''), async t => {
  const f = fixture(t)
  const instanceId = 'unit-mxho88re-e313a', projectId = 'proj-ttjf'
  const file = join(f.root, 'instances', instanceId, 'state', 'orchestrator.sqlite')
  const example = '如 `fix/assistant-mic-fixed-right`'
  const restriction = '严禁以 `$DSH_SUPERAGENT_NAME` 作为分支末段名'
  const marked = emphasis + restriction + emphasis
  const original = '执行人员专用说明。分支命名（' + example + '，' + marked + '），请保留记录（含日期）。另一个示例（' + example + '）。'
  const prefix = builtInParts()['runtime/worker'].text + '\n<!-- ttjf-autonomous-closure:2:worker -->\n'
  const store = new Store(file)
  try {
    new Prompts(store, () => 100000, () => [], () => false).save({ ...defaultPrompts(),
      overrides: { 'runtime/worker': { text: prefix + original } } }, 0, 'panel')
  } finally { store.close() }
  const options = { stateDir: f.stateDir, bindings: { [instanceId]: { projectId } } }
  const { reviewDigest: approveReview } = await migrateV2({ ...options, reviewOnly: true })
  await migrateV2({ ...options, apply: true, approveReview })
  const reopened = new Store(file)
  try {
    const prompts = new Prompts(reopened, () => 100000, () => [], () => false)
    const { config, revision } = prompts.current()
    assert.equal(revision, 2)
    assert.equal(prompts.version(1).config.overrides['runtime/worker'].text, prefix + original)
    assert.equal(config.overrides['runtime/worker'].text, prefix +
      '执行人员专用说明。分支命名（使用本次任务获准的分支名，' + marked + '），请保留记录（含日期）。另一个示例（使用本次任务获准的分支名）。')
    const context = { roleContext: { instanceId, organizationName: 'TTJF-研发部', parentInstanceId: 'root', parentName: '总部',
      topologyRevision: 1, childNodes: [], repoRole: 'branch-write', channelProfile: 'internal_delegation' },
      projectBinding: { projectId, promptRevision: revision } }
    const preview = prompts.preview(config, context)
    for (const role of ['worker', 'orchestrator']) {
      assert.ok(preview[role].includes(restriction), role)
      assert.doesNotMatch(preview[role], /fix\/assistant-mic-fixed-right/)
      assert.equal(preview[role], prompts.compose(config, role, context))
    }
    assert.doesNotMatch(preview.orchestrator, /执行人员专用说明/)
    const { profile } = reopened.get('project-profile:proj-ttjf:2')
    assert.equal(profile.runbook, undefined)
    assert.equal(profile.verificationMethod, restriction)
  } finally { reopened.close() }
  const repeated = await migrateV2({ ...options, dryRun: true })
  assert.equal(repeated.prompts.find(org => org.instanceId === instanceId).savedRevision, undefined)
})

test('emphasized branch rules survive even when an earlier migration already replaced the example', async () => {
  for (const marker of ['*', '**', '_', '__']) {
    for (const negative of ['严禁', '禁止', '不得']) {
      const rule = negative + '以 `$DSH_SUPERAGENT_NAME` 作为分支末段名'
      const text = builtInParts()['runtime/worker'].text + '\n<!-- ttjf-autonomous-closure:2:worker -->\n' +
        '（使用本次任务获准的分支名，' + marker + rule + marker + '）'
      const delta = await extractPromptOverrideRunbook({ ...defaultPrompts(), overrides: { 'runtime/worker': { text } } },
        { binding: { projectId: 'proj-ttjf' } })
      assert.equal(delta.profile.verificationMethod, rule)
      assert.equal(delta.clean.overrides['runtime/worker'].text, text)
    }
  }
})

test('a bound project without a generated header or release recipe still carries its checks', async () => {
  const rule = '禁止以 `$DSH_SUPERAGENT_NAME` 作为分支末段名'
  const text = '命名（如 `fix/assistant-mic-fixed-right`，__' + rule + '__）。\n' +
    '执行 `systemctl status site.service` 后查看 /Users/运维员/项目/report.log前必须确认值班人签字。'
  const delta = await extractPromptOverrideRunbook({ ...defaultPrompts(), overrides: { 'runtime/worker': { text } } },
    { binding: () => ({ projectId: 'bound-project' }) })
  assert.equal(delta.profile.runbook, undefined)
  for (const value of [delta.clean.overrides['runtime/worker'].text, delta.profile.verificationMethod]) {
    assert.ok(value.includes(rule))
    assert.match(value, /按本项目手册核对服务状态 后查看 本项目受管目录前必须确认值班人签字。/)
    assert.doesNotMatch(value, /assistant-mic-fixed-right|systemctl|site\.service|Users|运维员|report\.log/)
  }
})

test('read-only previews retain service and filesystem checks without exposing commands or local paths', async t => {
  const f = fixture(t)
  const delivery = [
    'ssh ttjf-prod 后执行 systemctl restart ttjf.service，必须核对 /Users/operator/app/current，确认客户签字。',
    '执行 `systemctl reload website.service` 后核对 `/home/ops/old build`，记录时间。',
    'systemctl status ttjf.service 后检查 /var/log/app.log，确认工单编号。',
    'systemctl start api.service 前先检查备份审批编号。',
    '没有值班人批准，不得执行 sudo systemctl stop api.service。',
  ].join('\n')
  const store = new Store(f.file)
  try {
    new Prompts(store, () => 100000, () => [], () => false).save({ ...defaultPrompts(), delivery }, 1, 'panel')
  } finally { store.close() }
  const plan = await review(f)
  await migrateV2({ ...f, apply: true, approveReview: plan.reviewDigest })
  const reopened = new Store(f.file)
  try {
    const prompts = new Prompts(reopened, () => 100000, () => [], () => false)
    const { config, revision } = prompts.current()
    assert.equal(prompts.version(2).config.delivery, delivery)
    const context = { roleContext: { instanceId: 'root', organizationName: '总部', topologyRevision: 1,
      childNodes: [], repoRole: 'read-verify', channelProfile: 'internal_delegation' },
      projectBinding: { projectId: 'proj-ttjf', promptRevision: revision } }
    const preview = prompts.preview(config, context)
    const method = reopened.get('project-profile:proj-ttjf:' + revision).profile.verificationMethod
    const forbidden = /systemctl|ssh ttjf-prod|\/(Users|home|var)\/|operator|website\.service|api\.service|old build/
    assert.doesNotMatch(config.delivery, forbidden)
    for (const text of [method, preview.worker, preview.orchestrator]) {
      assert.doesNotMatch(text, forbidden)
      for (const expected of ['按本项目手册重启并核对服务状态', '核对 本项目受管目录，确认客户签字',
        '重新加载配置并核对服务状态', '`本项目受管目录`，记录时间', '本项目受管目录，确认工单编号',
        '启动并核对服务状态 前先检查备份审批编号', '没有值班人批准，不得按本项目手册停止并核对服务状态'])
        assert.ok(text.includes(expected), expected)
    }
    for (const role of ['worker', 'orchestrator']) assert.equal(preview[role], prompts.compose(config, role, context))
  } finally { reopened.close() }
})

async function checkMigratedDelivery(t, delivery, expected) {
  const f = fixture(t), projectId = 'proj-ttjf'
  const input = { ...defaultPrompts(), delivery }
  const store = new Store(f.file)
  try {
    new Prompts(store, () => 100000, () => [], () => false).save(input, 1, 'panel')
  } finally { store.close() }
  const { reviewDigest: approveReview } = await review(f)
  await migrateV2({ ...f, apply: true, approveReview })
  const reopened = new Store(f.file)
  try {
    const prompts = new Prompts(reopened, () => 100000, () => [], () => false)
    const { config, revision } = prompts.current()
    const changed = delivery !== expected
    assert.equal(prompts.version(2).config.delivery, delivery)
    assert.equal(config.delivery, expected)
    assert.equal(revision, changed ? 3 : 2)
    const extracted = await extractPromptOverrideRunbook(input, { binding: { projectId } })
    assert.equal(extracted.clean.delivery, expected)
    const method = changed ? expected : undefined
    assert.equal(extracted.profile?.verificationMethod, method)
    assert.equal(reopened.get('project-profile:' + projectId + ':' + revision)?.profile.verificationMethod, method)
    const context = { roleContext: { instanceId: 'root', organizationName: '总部', topologyRevision: 1,
      childNodes: [], repoRole: 'read-verify', channelProfile: 'internal_delegation' },
      ...(changed && { projectBinding: { projectId, promptRevision: revision } }) }
    const preview = prompts.preview(config, context)
    for (const role of ['worker', 'orchestrator']) {
      assert.equal(preview[role], prompts.compose(config, role, context))
      assert.ok(preview[role].includes(expected), role)
      assert.doesNotMatch(preview[role], /ssh ttjf-prod|\/(?:Users\/apple|home\/(?:ubuntu|deploy)|var\/(?:www|lib))\//)
      const profile = preview.parts[role].find(part => part.name === 'context/projectProfile')
      if (changed) assert.ok(profile.text.includes(JSON.stringify(expected)), role)
      else assert.equal(profile, undefined)
    }
  } finally { reopened.close() }
}

test('host path migration keeps all three branch names in a production check', async t => {
  const branches = 'feature/home/banner、`fix/var/cache` 和 chore/Users/profile'
  await checkMigratedDelivery(t,
    'ssh ttjf-prod 前必须核对分支 ' + branches + '，并检查 /Users/apple/build、/home/ubuntu/release 和 /var/www/site。',
    '按本项目手册连接生产环境 前必须核对分支 ' + branches + '，并检查 本项目受管目录、本项目受管目录 和 本项目受管目录。')
})

test('host path migration leaves a standalone feature/home/banner constraint unchanged', async t => {
  const rule = '必须使用分支 feature/home/banner。'
  await checkMigratedDelivery(t, rule, rule)
})

test('host path migration leaves the feature/news/banner control unchanged', async t => {
  const rule = '必须使用分支 feature/news/banner。'
  await checkMigratedDelivery(t, rule, rule)
})

test('Chinese branch names and quoted custom prefixes survive migration and both previews', async t => {
  const rule = '功能/home/banner、修复/var/cache、特性/Users/profile 与分支 `渠道/home/banner` 必须逐一核对。'
  await checkMigratedDelivery(t, rule, rule)
})

test('Chinese branch names stay intact next to SSH instructions and a real host path', async t => {
  await checkMigratedDelivery(t,
    'ssh ttjf-prod 前必须核对分支 功能/home/banner，并检查 /var/www/ttjf。',
    '按本项目手册连接生产环境 前必须核对分支 功能/home/banner，并检查 本项目受管目录。')
})

test('Chinese verbs touching absolute paths do not shield them or lose the following check', async t => {
  await checkMigratedDelivery(t,
    '请先检查/Users/apple/secret，备份到/var/lib/ttjf/prod.db，进入/home/ubuntu/app前必须核对。',
    '请先检查本项目受管目录，备份到本项目受管目录，进入本项目受管目录前必须核对。')
})

test('R9-08 hides both quoted host paths and preserves the quoted branch in both previews', async t => {
  await checkMigratedDelivery(t,
    '进入"/srv/ttjf/current"前请核对分支 "修复/var/cache" 并检查\'/var/log/ttjf\'。',
    '进入"本项目受管目录"前请核对分支 "修复/var/cache" 并检查\'本项目受管目录\'。')
})

test('R9-08 migrates /opt/ttjf/current and every supported POSIX and macOS root', async t => {
  const roots = 'Users home var private tmp etc opt srv usr mnt media root Volumes Library System Applications nix snap run proc sys dev'.split(' ')
  await checkMigratedDelivery(t,
    '请逐一检查' + roots.map(root => '/' + root + '/ttjf/current').join('、') + '。',
    '请逐一检查' + roots.map(() => '本项目受管目录').join('、') + '。')
})

test('R9-08 recognizes drive paths and local file URLs without changing drive-relative names or web URLs', async t => {
  await checkMigratedDelivery(t,
    '进入"C:\\Program Files\\TTJF\\app"前请检查d:/ttjf/current，核对file:///opt/ttjf/app前必须确认E:\\备份\\上线前检查表\\prod.db后请记录结果，保留C:log及https://example.org。',
    '进入"本项目受管目录"前请检查本项目受管目录，核对本项目受管目录前必须确认本项目受管目录后请记录结果，保留C:log及https://example.org。')
})

test('R9-09 preserves the full UI/UX check and the release prohibition in both previews', async t => {
  await checkMigratedDelivery(t,
    '进入/home/ubuntu/app前务必检查UI/UX验收结果，不通过不得发布。',
    '进入本项目受管目录前务必检查UI/UX验收结果，不通过不得发布。')
})

test('R9-09 preserves A/B, CI/CD, I/O and HTTP/HTTPS checks after paths', async t => {
  const checks = ['前务必核对A/B两组结果', '前务必检查CI/CD流水线', '后请确认I/O状态', '时验证HTTP/HTTPS']
  await checkMigratedDelivery(t,
    checks.map(check => '进入/home/ubuntu/app' + check).join('，') + '。',
    checks.map(check => '进入本项目受管目录' + check).join('，') + '。')
})

test('R9-09 distinguishes a branch inside a check from a directory containing 前检查', async t => {
  const checks = ['前必须核对feature/home/banner', '前请确认分支fix/var/cache', '后请检查chore/Users/profile', '前务必核对分支feature/news/banner']
  await checkMigratedDelivery(t,
    checks.map(check => '/opt/ttjf/current' + check).join('，') + '，核对/Users/运维员/上线前检查表/prod.db后请记录结果。',
    checks.map(check => '本项目受管目录' + check).join('，') + '，核对本项目受管目录后请记录结果。')
})

test('R9-09 a later path separator distinguishes directory names from slash terms in a check', async () => {
  const cases = [
    ['/Users/运维员/上线前检查UI/UX资料/prod.db后请记录结果。', '本项目受管目录后请记录结果。'],
    ['进入/home/ubuntu/app前务必核实feature/news/banner分支。', '进入本项目受管目录前务必核实feature/news/banner分支。'],
    ['进入/home/ubuntu/app前务必核对A/B两组结果。', '进入本项目受管目录前务必核对A/B两组结果。'],
    ['核对“/srv/ttjf/app前请核对UI/UX和CI/CD并确认/opt/ttjf/current”。', '核对“本项目受管目录前请核对UI/UX和CI/CD并确认本项目受管目录”。'],
  ]
  for (const [delivery, expected] of cases) {
    const { clean, profile } = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery }, { binding: { projectId: 'p' } })
    assert.equal(clean.delivery, expected, delivery)
    assert.equal(profile.verificationMethod, expected, delivery)
  }
})

// Give both scanners the same independent path boundaries, then check the
// saved verification method as well as the rewritten prompt.
async function assertMigratedPaths(cases) {
  const { scanProjectReferences, scanMigrationReferences } = await migrationServices()
  const binding = { projectId: 'p' }, defaults = defaultPrompts()
  for (const [delivery, ...paths] of cases) {
    const expected = paths.reduce((text, path) => text.replace(path, '【本机路径】'), delivery)
    const runtime = scanProjectReferences(delivery)
    const migrated = scanMigrationReferences(delivery)
    assert.deepEqual(runtime, { text: expected, paths }, delivery)
    assert.deepEqual(migrated.paths, runtime.paths, delivery)
    assert.equal(migrated.text, runtime.text.replaceAll('【本机路径】', '本项目受管目录'), delivery)
    const { clean, profile } = await extractPromptOverrideRunbook({ ...defaults, delivery }, { binding })
    assert.equal(clean.delivery, migrated.text, delivery)
    assert.equal(profile?.verificationMethod, paths.length ? migrated.text : undefined, delivery)
  }
}

test('R15-13 through R15-15 distinguish quoted instructions from quoted directory names', async () => {
  await assertMigratedPaths([
    ['先“进入 /srv/ttjf/current 人工核对文档中的README.md”，失败不得发布。', '/srv/ttjf/current'],
    ['先“进入 /srv/My App 人工核对文档中的README.md”，失败不得发布。', '/srv/My App'],
    ['核对“/Users/apple/QA 人工检查项目 2026/audit.csv”后请签字。', '/Users/apple/QA 人工检查项目 2026/audit.csv'],
    ['核对“/Users/运维员/QA 未签字和盖章 2026/数据.xlsx”后请签字。', '/Users/运维员/QA 未签字和盖章 2026/数据.xlsx'],
    ['核对“/Users/apple/QA未签字和盖章/var/数据.xlsx”。', '/Users/apple/QA未签字和盖章/var/数据.xlsx'],
    ['核对“/Users/apple/private data”后请确认。', '/Users/apple/private data'],
    ['查看「/srv/ttjf/current 人工核对文档里的README.md」。', '/srv/ttjf/current'],
    ['核对“/Users/apple/QA 检查项目 2026/audit.csv”后请签字。', '/Users/apple/QA 检查项目 2026/audit.csv'],
    ['核对“/Users/运维员/QA未签字和盖章/数据.xlsx”后请签字。', '/Users/运维员/QA未签字和盖章/数据.xlsx'],
    ['核对/Users/运维员/QA未签字与盖章/数据.xlsx后请签字。', '/Users/运维员/QA未签字与盖章/数据.xlsx'],
    ['检查「/Users/运维员/QA未签字及盖章/数据.xlsx；核实订单数量」。', '/Users/运维员/QA未签字及盖章/数据.xlsx'],
  ])
})

test('R15-16 preserves multi-segment branch assignments but still hides absolute paths', async () => {
  await assertMigratedPaths([
    ['先确认远程分支为：“custom/var/cache/home/app”，再检查/etc/hosts。', '/etc/hosts'],
    ['先核对远程分支为：“custom/var/cache/home/app前核实/etc/hosts”。', '/etc/hosts'],
    ['先确认远程分支设置为：“custom/var/cache”，再检查/etc/hosts。', '/etc/hosts'],
    ['目标分支名称切换至 custom/var/cache/home/app，检查/var/log/app。', '/var/log/app'],
    ['本地分支采用「team/Users/profile/opt/tools」，再检查/etc/hosts。', '/etc/hosts'],
    ['远程分支配置为：“/Users/apple/app”。', '/Users/apple/app'],
  ])
})

test('R15-17 retains commands and Unicode repository filenames in operational checks', async () => {
  const project = '/Users/张俊/项目'
  await assertMigratedPaths([
    ['进入/Users/张俊/项目前检查docs/部署说明.md，不通过不得发布。', project],
    ['进入/Users/张俊/项目前运行pnpm test，不通过不得发布。', project],
    ['先“进入/Users/张俊/项目前运行pnpm test”，失败不得发布。', project],
    ['先「进入 /Users/张俊/项目前执行npm run check」，再签字。', project],
    ['进入/Users/张俊/项目后读取release-notes/生产/发布说明.md。', project],
    ['进入/Users/张俊/项目前编辑../配置/部署说明.md。', project],
    ['核对“/Users/运维员/上线前检查API/v2/prod.db”后请记录。', '/Users/运维员/上线前检查API/v2/prod.db'],
  ])
})

test('R14-13 and R14-14 keep quoted checks separate from multiword directory names', async () => {
  await assertMigratedPaths([
    ['先“进入 /srv/ttjf/current 人工核对README.md”，失败不得发布。', '/srv/ttjf/current'],
    ['先「进入 /srv/ttjf/current  手工打开docs/README.md」。', '/srv/ttjf/current'],
    ['核对“/Users/apple/QA 检查表 2026/audit.csv”后请签字。', '/Users/apple/QA 检查表 2026/audit.csv'],
    ['核对“/Users/apple/QA 检查报告  2026 年度.xlsx 人工核实README.md”。', '/Users/apple/QA 检查报告  2026 年度.xlsx'],
    ['核对“/Users/apple/QA 检查表.xlsx后请签字”。', '/Users/apple/QA 检查表.xlsx'],
    ['核对“/Users/apple/QA 检查报告 2026 年度.xlsx后请签名”。', '/Users/apple/QA 检查报告 2026 年度.xlsx'],
    ['先“进入 /srv/ttjf/current 上线前检查docs/config/README.md”，失败不得发布。', '/srv/ttjf/current'],
    ['核对“/Users/apple/QA 上线前检查UI/UX资料/prod.db”后请签字。', '/Users/apple/QA 上线前检查UI/UX资料/prod.db'],
  ])
})

test('R14-15 and R14-17 distinguish intermediate folders from checks of repository files', async () => {
  const project = '/Users/张俊/项目'
  await assertMigratedPaths([
    ['核对“/Users/运维员/QA未签字/数据.xlsx”后请签字。', '/Users/运维员/QA未签字/数据.xlsx'],
    ['核对“/Users/apple/QA前检查表/签名.xlsx”后请签字。', '/Users/apple/QA前检查表/签名.xlsx'],
    ['核对/Users/运维员/QA未签字/数据.xlsx后请记录。', '/Users/运维员/QA未签字/数据.xlsx'],
    ['进入/Users/张俊/项目前检查dev/prod配置和docs/README.md，不通过不得发布。', project],
    ['进入/Users/张俊/项目前核对README.md，不通过不得发布。', project],
    ['进入/Users/张俊/项目前检查docs/README.md，不通过不得发布。', project],
    ['进入/Users/张俊/项目前检查../docs/user-guide.md。', project],
    ['核对“/Users/运维员/上线前检查API/v2/prod.db”后请签字。', '/Users/运维员/上线前检查API/v2/prod.db'],
    ['/Users/运维员/发布前检查表.xlsx', '/Users/运维员/发布前检查表.xlsx'],
  ])
})

test('R14-16 allows a separator after a branch assignment while hiding absolute paths', async () => {
  await assertMigratedPaths([
    ['先确认远程分支为：“custom/var/cache”，再检查/etc/hosts。', '/etc/hosts'],
    ['目标分支名称设为 = 「团队/home/app」，核实本地分支名是: "custom/Users/test"，检查/var/log/app。', '/var/log/app'],
    ['远程分支指向：“/Users/apple/app”。', '/Users/apple/app'],
  ])
})

test('R13-12 and R13-13 distinguish quoted Chinese instructions from path segments after spaces', async () => {
  await assertMigratedPaths([
    ['先“进入 /srv/ttjf/current 人工核对签名”，失败不得发布。', '/srv/ttjf/current'],
    ['核对「/opt/My App/current   手工验证结果」。', '/opt/My App/current'],
    ['检查“/srv/app /etc/hosts”后签字。', '/srv/app', '/etc/hosts'],
    ['核对“/Users/apple/QA 检查表/audit.csv”后请签字。', '/Users/apple/QA 检查表/audit.csv'],
    ['核对“/Users/apple/QA 检查表.xlsx 再核对签名”。', '/Users/apple/QA 检查表.xlsx'],
    ['查看“/Users/apple/QA 人工核对dev/prod配置”。', '/Users/apple/QA'],
    ['核对“/Users/apple/QA 检查表/签名.xlsx”后请签字。', '/Users/apple/QA 检查表/签名.xlsx'],
    ['核对“/Users/apple/QA 上线前检查UI/UX资料/prod.db”后请签字。', '/Users/apple/QA 上线前检查UI/UX资料/prod.db'],
    ['先“打开 /Users/apple/QA 上线前检查版本/v2/My App.xlsx 人工核对签名”。', '/Users/apple/QA 上线前检查版本/v2/My App.xlsx'],
    ['核对“/Users/运维员/QA 未签字.xlsx前务必核对dev/prod配置及README.md”。', '/Users/运维员/QA 未签字.xlsx'],
    ['进入“/srv/ttjf/current 请核对新旧dev/prod配置”。', '/srv/ttjf/current'],
    ['进入“/srv/ttjf/current 手工验证dev/prod配置中的README.md”。', '/srv/ttjf/current'],
  ])
})

test('R13-14 and R13-16 distinguish filenames from checks mentioning comparisons and documents', async () => {
  const project = '/Users/张俊/项目'
  await assertMigratedPaths([
    ['核对“/Users/运维员/QA未签字.xlsx”后请签字。', '/Users/运维员/QA未签字.xlsx'],
    ['核对/Users/运维员/v2发布前检查表.xlsx是否已签字。', '/Users/运维员/v2发布前检查表.xlsx'],
    ['/Users/运维员/发布前检查表.xlsx', '/Users/运维员/发布前检查表.xlsx'],
    ['/Users/运维员/上线前检查UI/UX资料/prod.db后请记录结果。', '/Users/运维员/上线前检查UI/UX资料/prod.db'],
    ['核对“/Users/运维员/上线前检查版本/v2/My App/audit.csv”。', '/Users/运维员/上线前检查版本/v2/My App/audit.csv'],
    ['进入/Users/张俊/项目前务必核对dev/prod配置及README.md，不通过不得发布。', project],
    ['进入/Users/张俊/项目前核对dev/prod配置及README.md，不通过不得发布。', project],
    ['进入/Users/张俊/项目前核对dev/prod配置说明.md。', project],
    ['进入/Users/张俊/项目前核对配置与README.md。', project],
  ])
})

test('R13-15 preserves assigned branch names and still extracts absolute host paths', async () => {
  await assertMigratedPaths([
    ['先确认远程分支为“custom/var/cache”，再检查/etc/hosts。', '/etc/hosts'],
    ['目标分支名称是「团队/home/app」，核实本地分支名设为“custom/Users/test”，检查/var/log/app。', '/var/log/app'],
    ['检查 branch = "custom/var/cache" 与 ref: "team/home/main"，核实/etc/hosts。', '/etc/hosts'],
    ['远程分支指向“/Users/apple/app”。', '/Users/apple/app'],
  ])
})

test('R12-07 and R12-08 keep spaces in quoted paths and stop before the next instruction', async () => {
  await assertMigratedPaths([
    ['先“打开 /Users/apple/My App/audit.csv；核实订单数量并签字”。', '/Users/apple/My App/audit.csv'],
    ['先“打开 /Users/运维员/上线前检查版本/v2/My App/audit.csv；核实订单数量并签字”。', '/Users/运维员/上线前检查版本/v2/My App/audit.csv'],
    ['核对“/Users/运维员/上线前检查版本/v2/My App/audit.csv”后请记录结果。', '/Users/运维员/上线前检查版本/v2/My App/audit.csv'],
    ['先“打开/Users/apple/audit.csv 再核对签名”，失败不得发布。', '/Users/apple/audit.csv'],
    ['先核对/Users/apple/audit.csv是否已签字，未签字不得发布。', '/Users/apple/audit.csv'],
    ['核对「文件位于 /opt/My App/config.json  OK」。', '/opt/My App/config.json'],
    ['读取“/opt/My App/current  能否通过验收”。', '/opt/My App/current'],
    ['检查/opt/backup.tar.gz大小和/etc/service.d/config.json内容。', '/opt/backup.tar.gz', '/etc/service.d/config.json'],
    ['先“打开/Users/apple/audit.csv，再核对签名”，失败不得发布。', '/Users/apple/audit.csv'],
    ['分支 "渠道/home/banner"/var/www/ttjf，核对 "完成"。', '/var/www/ttjf'],
  ])
})

test('R12-09 and R12-11 distinguish complete filenames from slash comparisons after ASCII and Chinese paths', async () => {
  const cases = []
  for (const leaf of ['发布前检查表.xlsx', '上线前检查版本/v2/prod.db', '上线前检查API/v2/prod.db',
    '上线前检查UI/UX资料/prod.db', '上线前检查表/prod.db']) {
    const path = '/Users/运维员/' + leaf
    cases.push(['核对“' + path + '”后请记录结果。', path], [path + '后请记录结果。', path])
  }
  for (const path of ['/home/ubuntu/app', '/Users/张俊/项目']) {
    for (const term of ['HTTP/2与dev/prod', 'HTTP/2与HTTP/3', 'HTTP/1.1', 'stage/prod', 'read/write',
      'true/false', 'v1/v2', 'UI/UX', 'A/B/C', 'iOS/Android/Web', '24/7', '前端/后端/移动端']) {
      cases.push(['进入' + path + '前务必核对' + term + '配置差异。', path])
    }
  }
  await assertMigratedPaths(cases)
})

test('R12-10 branch qualifiers preserve only relative refs before and after the label', async () => {
  const app = '/home/ubuntu/app'
  const cases = [
    ['进入/home/ubuntu/app前务必核实“custom/var/cache”远程分支。', app],
    ['进入/home/ubuntu/app前务必核实custom/var/cache远程分支。', app],
    ['核实"/Users/apple/app"远程分支。', '/Users/apple/app'],
    ['核实远程分支 “/Users/apple/app”。', '/Users/apple/app'],
  ]
  for (const modifier of '远程 本地 目标 当前 主 源 上游 下游 基础 基线 开发 测试 预发 发布 生产 线上 特性 功能 修复 热修 候选 临时 工作 默认 对应 指定 原 新 旧 子 父'.split(' ')) {
    const label = modifier + '分支'
    cases.push(['进入' + app + '前核实「custom/var/cache」 ' + label + '，再检查' + label + ' “团队/Users/profile”，确认自定义/var/cache' + label + '。', app])
  }
  await assertMigratedPaths(cases)
})

test('R11-07 splits at outer sentence boundaries only and keeps the exact source ranges', () => {
  for (const [open, close] of ['""', "''", '``', '“”', '‘’', '「」', '『』', '【】', '[]']) {
    const parts = ['先核对。', '打开' + open + '路径；签字。再检查;保留' + close + '；', '记录;', '最后确认']
    assert.deepEqual(splitSentencesPreservingQuotes(parts.join('')), parts, open + close)
    assert.deepEqual(splitSentencesPreservingQuotes(open + '未闭合；继续。'), [open + '未闭合；', '继续。'])
  }
  const nested = ['核对“打开「/Users/apple/My App/audit.csv；核实订单」;记录签字”。', '未通过不得发布。']
  assert.deepEqual(splitSentencesPreservingQuotes(nested.join('')), nested)
})

test('R11-06 through R11-10 preserve the full check and extract only the host path during migration', async () => {
  const { scanMigrationReferences } = await migrationServices()
  const app = '/home/ubuntu/app'
  const cases = [
    ['先“打开/Users/apple/audit.csv，再核对签名”，失败不得发布。', '/Users/apple/audit.csv'],
    ['先“打开/Users/apple/audit.csv，核对签名，不通过不得发布”。', '/Users/apple/audit.csv'],
    ['先“打开/Users/apple/My App/audit.csv；核实订单数量并签字”。', '/Users/apple/My App/audit.csv'],
    ['核对“/Users/运维员/上线前检查API/v2/prod.db”后请记录结果。', '/Users/运维员/上线前检查API/v2/prod.db'],
    ['/Users/运维员/上线前检查UI/UX资料/prod.db后请记录结果。', '/Users/运维员/上线前检查UI/UX资料/prod.db'],
    ['进入/home/ubuntu/app前务必核实“特性/Users/profile”分支。', app],
    ['进入/home/ubuntu/app前务必核实“custom/var/cache”分支。', app],
    ['进入/home/ubuntu/app前务必核对UI/UX与iOS/Android/Web验收结果。', app],
    ['进入/home/ubuntu/app前务必核对A/B/C三组结果。', app],
    ['进入/home/ubuntu/app前务必核对前端/后端/移动端验收结果。', app],
    ['进入/home/ubuntu/app前务必核实功能/新首页/banner分支。', app],
    ['进入/home/ubuntu/app前务必核实自定义/新首页/banner分支。', app],
    ['访问/home/ubuntu/app前务必核实功能/新首页/banner分支。', app],
    ['核对“访问/home/ubuntu/app前务必核实功能/新首页/banner分支”。', app],
  ]
  const binding = { projectId: 'p' }, defaults = defaultPrompts()
  for (const [delivery, path] of cases) {
    const expected = delivery.replace(path, '本项目受管目录')
    assert.deepEqual(scanMigrationReferences(delivery), { text: expected, paths: [path] }, delivery)
    const { clean, profile } = await extractPromptOverrideRunbook({ ...defaults, delivery }, { binding })
    assert.equal(clean.delivery, expected, delivery)
    assert.equal(profile?.verificationMethod, expected, delivery)
  }
})

test('R10-06 through R10-09 match runtime text and exact extracted paths for every migration clause', async () => {
  const { buildProjectProfile, renderProjectProfile, scanProjectReferences, scanMigrationReferences } = await migrationServices()
  const cases = [
    ['先“打开/Users/apple/audit.csv”，再检查/var/log/ttjf。',
      '先“打开【本机路径】”，再检查【本机路径】。', ['/Users/apple/audit.csv', '/var/log/ttjf']],
    ['发布前务必“读取/srv/ttjf/current”，核对结果。',
      '发布前务必“读取【本机路径】”，核对结果。', ['/srv/ttjf/current']],
    ['先“打开/Users/apple/My App (prod)/audit.csv”，再检查/var/log/ttjf。',
      '先“打开【本机路径】”，再检查【本机路径】。', ['/Users/apple/My App (prod)/audit.csv', '/var/log/ttjf']],
    ['“open/Users/apple/audit.csv”，保留“https://example.org/var/path”。',
      '“open【本机路径】”，保留“https://example.org/var/path”。', ['/Users/apple/audit.csv']],
    ['先「读取/var/log/ttjf」，再『打开/Users/apple/audit.csv』。',
      '先「读取【本机路径】」，再『打开【本机路径】』。', ['/var/log/ttjf', '/Users/apple/audit.csv']],
    ['/Users/运维员/上线前检查UI/UX资料/prod.db后请记录结果。',
      '【本机路径】后请记录结果。', ['/Users/运维员/上线前检查UI/UX资料/prod.db']],
    ['核对“/Users/运维员/上线前检查UI/UX资料/prod.db后请记录结果”。',
      '核对“【本机路径】后请记录结果”。', ['/Users/运维员/上线前检查UI/UX资料/prod.db']],
    ['核对「/Users/运维员/上线前检查表/prod.db」，再看"/opt/My App/log"。',
      '核对「【本机路径】」，再看"【本机路径】"。', ['/Users/运维员/上线前检查表/prod.db', '/opt/My App/log']],
    ['分支 “渠道/home/banner前必须确认「/Users/apple/My App/config.json」”，再检查/tmp/report。',
      '分支 “渠道/home/banner前必须确认「【本机路径】」”，再检查【本机路径】。',
      ['/Users/apple/My App/config.json', '/tmp/report']],
    ['分支 "渠道/home/banner"/var/www/ttjf，核对 "完成"。',
      '分支 "渠道/home/banner"【本机路径】，核对 "完成"。', ['/var/www/ttjf']],
    ['确认"C:\\Program Files\\App\\report"后请检查file:///opt/ttjf/app。',
      '确认"【本机路径】"后请检查【本机路径】。', ['C:\\Program Files\\App\\report', 'file:///opt/ttjf/app']],
  ]
  const pairs = 'A/B UI/UX CI/CD I/O HTTP/HTTPS iOS/Android macOS/Windows TCP/IP 前端/后端 线上/线下 新/旧 读/写 国内/海外'
  const conditions = [
    '前务必核实feature/news/banner分支', '前务必核实修复/var/cache分支',
    '前务必核对UI/UX和iOS/Android验收结果', '前务必核对UI/UX与前端/后端验收结果',
    ...pairs.split(' ').map(pair => '之前请检查' + pair + '两组结果'),
    ...'核对 核实 检查 确认 验证 查看 切换 比对'.split(' ').map(verb => '之后请' + verb + '修复/var/cache分支'),
  ]
  for (const condition of conditions) {
    cases.push(['进入/home/ubuntu/app' + condition + '。', '进入【本机路径】' + condition + '。', ['/home/ubuntu/app']])
  }
  const prefixes = 'feature fix bugfix hotfix chore release docs refactor test perf ci build style revert 功能 修复 优化 渠道 版本 发布 开发 测试 热修 需求 重构'
  for (const prefix of prefixes.split(' ')) {
    const branch = '核对“' + prefix + '/home/banner”。'
    cases.push([branch, branch, []])
  }
  for (const label of ['分支', 'branch', 'checkout', 'switch', 'merge', 'rebase', 'ref']) {
    const branch = label + ' 「团队/var/cache」'
    cases.push([branch + '，再读取/srv/log。', branch + '，再读取【本机路径】。', ['/srv/log']])
  }
  assert.ok(new Set(cases.map(([delivery]) => delivery)).size >= 40)
  const binding = { projectId: 'p' }, defaults = defaultPrompts()
  for (const [delivery, expected, paths] of cases) {
    const runtime = scanProjectReferences(delivery)
    const migration = scanMigrationReferences(delivery)
    assert.deepEqual(runtime.paths, paths, delivery)
    assert.equal(runtime.text, expected, delivery)
    assert.deepEqual(migration.paths, runtime.paths, delivery)
    assert.equal(migration.text, runtime.text.replaceAll('【本机路径】', '本项目受管目录'), delivery)
    const profile = buildProjectProfile({ ...binding, verificationMethod: delivery })
    const rendered = JSON.parse(renderProjectProfile(profile, false).split('\n')[1])
    assert.equal(rendered.verificationMethod, runtime.text, delivery)
    const extracted = await extractPromptOverrideRunbook({ ...defaults, delivery }, { binding })
    assert.equal(extracted.clean.delivery, migration.text, delivery)
    assert.equal(extracted.profile?.verificationMethod, paths.length ? migration.text : undefined, delivery)
  }
})

test('R10-06 saves the quoted instruction without the host path in the profile and both previews', async t => {
  await checkMigratedDelivery(t,
    '发布前务必“读取/srv/ttjf/current”，核对结果。',
    '发布前务必“读取本项目受管目录”，核对结果。')
})

test('R8-09 preserves 前一定要 and the whole recovery check in the profile and both previews', async t => {
  await checkMigratedDelivery(t,
    '进入/home/ubuntu/app前一定要核对恢复演练，不通过不得发布。',
    '进入本项目受管目录前一定要核对恢复演练，不通过不得发布。')
})

test('R8-09 keeps 需要 in the quoted branch prefix and hides the following host path', async t => {
  await checkMigratedDelivery(t,
    '分支 “渠道需要/home/banner”并确认/var/www/ttjf',
    '分支 “渠道需要/home/banner”并确认本项目受管目录')
})

test('R8-09 consumes the closing quote of the branch before reading the adjacent host path', async t => {
  await checkMigratedDelivery(t,
    '分支 "渠道/home/banner"/var/www/ttjf，核对 "完成"。',
    '分支 "渠道/home/banner"本项目受管目录，核对 "完成"。')
})

test('R8-09 hides an intermediate directory containing 前检查 and retains the final instruction', async t => {
  await checkMigratedDelivery(t,
    '/Users/运维员/上线前检查表/prod.db后请记录结果。',
    '本项目受管目录后请记录结果。')
})

test('R8-09 resolves conditions by path segment for quoted and unquoted branches and directories', async () => {
  for (const word of ['一定要', '一定', '千万', '务须', '绝不']) {
    const ref = '渠道' + word + '/home/上线前检查资料/banner'
    const rule = '前' + word + '核对'
    for (const [open = '', close = ''] of ['', '""', "''", '``', '“”', '‘’', '「」', '『』']) {
      const delivery = '分支 ' + open + ref + rule + '/Users/运维员/上线前检查资料/prod.db' + word + '记录结果' + close
      const expected = '分支 ' + open + ref + rule + '本项目受管目录' + word + '记录结果' + close
      const { clean, profile } = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery }, { binding: { projectId: 'p' } })
      assert.equal(clean.delivery, expected, delivery)
      assert.equal(profile.verificationMethod, expected, delivery)
    }
  }
})

test('R8-09 and R15-16 preserve a complete branch and hide a path in a following instruction inside the same quotes', async () => {
  const delivery = '分支 “渠道检查/home/banner/var/www/ttjf”，分支 “渠道检查/home/banner前核对/var/www/ttjf”，分支 渠道需要/home/banner前必须确认/Users/apple/file。'
  const expected = '分支 “渠道检查/home/banner/var/www/ttjf”，分支 “渠道检查/home/banner前核对本项目受管目录”，分支 渠道需要/home/banner前必须确认本项目受管目录。'
  const { clean, profile } = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery }, { binding: { projectId: 'p' } })
  assert.equal(clean.delivery, expected)
  assert.equal(profile.verificationMethod, expected)
})

test('R7-07 keeps the mandatory recovery drill and the release prohibition in both previews', async t => {
  await checkMigratedDelivery(t,
    '进入/home/ubuntu/app前务必核对恢复演练，不通过不得发布。',
    '进入本项目受管目录前务必核对恢复演练，不通过不得发布。')
})

test('R7-07 Chinese instructions between two unspaced host paths survive migration and both previews', async t => {
  await checkMigratedDelivery(t,
    '进入/home/ubuntu/app前必须核对/var/lib/ttjf/prod.db，查看/Users/运维员/项目/report.log后请确认签字。',
    '进入本项目受管目录前必须核对本项目受管目录，查看本项目受管目录后请确认签字。')
})

test('R7-07 quoted branch protection ends before the first condition and its host path', async t => {
  await checkMigratedDelivery(t,
    '分支 「渠道/home/banner前必须确认/Users/apple/file」，分支 “渠道/home/banner前务必核对/var/www/ttjf”。',
    '分支 「渠道/home/banner前必须确认本项目受管目录」，分支 “渠道/home/banner前务必核对本项目受管目录”。')
})

test('R7-07 quoted paths with spaces keep every condition and hide subsequent paths in both previews', async t => {
  await checkMigratedDelivery(t,
    '核对"/Users/apple/My App/config.json"和『/home/ubuntu/My App前应当检查/var/lib/ttjf/prod.db后方可重启』，不通过不得发布。',
    '核对"本项目受管目录"和『本项目受管目录前应当检查本项目受管目录后方可重启』，不通过不得发布。')
})

test('R7-07 scans inside each quote pair without treating the entire instruction as a path', async () => {
  for (const [open, close] of ['“”', '‘’', '「」', '『』', '【】', '``', "''", '""']) {
    const cases = [
      ['分支 ', '渠道/home/banner前务必核对 /var/www/ttjf', '渠道/home/banner前务必核对 本项目受管目录'],
      ['分支 ', '切换前务必检查/Users/apple/secret', '切换前务必检查本项目受管目录'],
      ['分支 ', '上线并确认/Users/apple/secret', '上线并确认本项目受管目录'],
      ['', '/Users/apple/My App/config.json前切勿重启/home/ubuntu/app后请签字', '本项目受管目录前切勿重启本项目受管目录后请签字'],
      ['', '进入/home/ubuntu/app 后查看/var/log/app.log', '进入本项目受管目录 后查看本项目受管目录'],
    ]
    for (const [label, input, output] of cases) {
      const delivery = label + open + input + close
      const expected = label + open + output + close
      const { clean, profile } = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery }, { binding: { projectId: 'p' } })
      assert.equal(clean.delivery, expected, delivery)
      assert.equal(profile.verificationMethod, expected, delivery)
    }
  }
})

test('R7-07 nested quotes and a slash inside a check preserve the instruction without leaking a filename', async t => {
  await checkMigratedDelivery(t,
    '分支 “渠道/home/banner前务必核对「/Users/apple/My App/config.json」”，进入/home/ubuntu/app前务必核对A/B两组结果。',
    '分支 “渠道/home/banner前务必核对「本项目受管目录」”，进入本项目受管目录前务必核对A/B两组结果。')
})

test('R7-07 a closing quote cannot start a second quoted path and erase the next instruction', async () => {
  const delivery = '分支 "渠道/home/banner"/var/www/ttjf，核对 "完成"。'
  const expected = '分支 "渠道/home/banner"本项目受管目录，核对 "完成"。'
  const { clean, profile } = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery }, { binding: { projectId: 'p' } })
  assert.equal(clean.delivery, expected)
  assert.equal(profile.verificationMethod, expected)
})

test('R7-07 preserves each operational condition between a branch and two host paths', async () => {
  const verbs = '务必 应当 切勿 不可 才能 方可 查看 登录 签字 演练 测试 回滚 停止 启动 重启'.split(' ')
  const conditions = ['前', '后', '时'].flatMap(when => verbs.map(verb => when + verb))
  for (const condition of [...conditions, '务必', '应当', '切勿', '不可']) {
    const delivery = '分支 渠道/home/banner' + condition + '核对/Users/apple/file' + condition + '查看/var/log/app.log。'
    const expected = '分支 渠道/home/banner' + condition + '核对本项目受管目录' + condition + '查看本项目受管目录。'
    const { clean, profile } = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery }, { binding: { projectId: 'p' } })
    assert.equal(clean.delivery, expected, condition)
    assert.equal(profile.verificationMethod, expected, condition)
  }
})

test('Chinese instructions after a branch label and inside a directory are distinguished', async t => {
  await checkMigratedDelivery(t,
    '切换分支后请先检查/Users/apple/secret，核对/Users/运维员/上线前检查表/prod.db后请记录结果。',
    '切换分支后请先检查本项目受管目录，核对本项目受管目录后请记录结果。')
})

test('Chinese branch labels and standalone prefixes protect just the ref, even beside another path', async () => {
  const prefixes = '功能 修复 特性 发布 热修 重构 测试 开发 预发 日常 需求 优化 回滚 版本 合并 实验 候选 研发 文档 杂项'
  const refs = [
    ...prefixes.split(' ').map(prefix => prefix + '/home/banner'),
    '分支：渠道/var/cache', 'branch "渠道/Users/profile"', "checkout -b '渠道/home/banner'",
    'checkout -B 渠道/home/banner', 'switch -c 渠道/var/cache', 'switch -C 渠道/Users/profile',
    '分支 `团队/渠道/home/banner`', '【修复/var/cache】', 'feature/home/banner', 'fix/var/cache', 'chore/Users/profile',
  ]
  const kept = '\uE0000\uE001 ' + refs.join('、')
  const delivery = kept + '，功能/home/banner前必须检查/var/www/ttjf，分支 渠道/var/cache后请确认/Users/apple/secret。'
  const expected = kept + '，功能/home/banner前必须检查本项目受管目录，分支 渠道/var/cache后请确认本项目受管目录。'
  const { clean, profile } = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery }, { binding: { projectId: 'p' } })
  assert.equal(clean.delivery, expected)
  assert.equal(profile.verificationMethod, expected)
})

test('Chinese branch labels never protect absolute paths or invalid Git refs', async () => {
  for (const ref of ['/home/ubuntu/app', '渠道/home/app..tmp', '渠道/home/app@{1}', '渠道/home/app//data',
    '渠道/home/app/', '渠道/home/app.lock', '渠道/home/app\x7fdata', '渠道/home/.hidden', '渠道/home/app~2']) {
    const delivery = '分支 `' + ref + '`，请先核实。'
    const { clean } = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery })
    assert.doesNotMatch(clean.delivery, /\/home\//, ref)
    assert.match(clean.delivery, /本项目受管目录/, ref)
  }
})

test('R6-07 keeps paired Chinese quotes around branch names and sanitized paths in both previews', async t => {
  const refs = '分支 “渠道/home/banner”、分支 「修复/var/cache」、branch 「功能/var/cache」、' +
    '“功能/home/banner”、「修复/var/cache」、分支 ‘渠道/Users/profile’、分支 『渠道/var/cache』'
  await checkMigratedDelivery(t,
    refs + '，核对“/Users/apple/secret”与「/var/www/ttjf」，再检查‘/home/ubuntu/old build’和『/Users/apple/old files』。',
    refs + '，核对“本项目受管目录”与「本项目受管目录」，再检查‘本项目受管目录’和『本项目受管目录』。')
})

test('R6-07 keeps the branch and both unspaced deployment conditions in both previews', async t => {
  await checkMigratedDelivery(t,
    '分支 渠道/home/banner前必须确认/Users/apple/file，进入/home/ubuntu/app前必须核对恢复演练，不通过不得发布。',
    '分支 渠道/home/banner前必须确认本项目受管目录，进入本项目受管目录前必须核对恢复演练，不通过不得发布。')
})

test('R6-07 stops labeled and standalone branch names at adjacent quotes and operational conditions', async () => {
  const cases = [
    ['功能/home/banner并检查/Users/apple/file', '功能/home/banner并检查本项目受管目录'],
    ['checkout -b 渠道/var/cache前严禁执行/home/ubuntu/script', 'checkout -b 渠道/var/cache前严禁执行本项目受管目录'],
    ['switch -c 渠道/Users/profile时验证/var/www/ttjf', 'switch -c 渠道/Users/profile时验证本项目受管目录'],
    ['branch 渠道/home/banner必须备份/Users/apple/file', 'branch 渠道/home/banner必须备份本项目受管目录'],
    ['分支 “渠道需要/home/banner”并确认/var/www/ttjf', '分支 “渠道需要/home/banner”并确认本项目受管目录'],
    ['分支 「渠道/home/banner前必须确认/Users/apple/file」', '分支 「渠道/home/banner前必须确认本项目受管目录」'],
  ]
  for (const [open, close] of ['“”', '‘’', '「」', '『』', '【】', '``', "''", '""']) {
    const branch = '分支 ' + open + '渠道/home/banner' + close
    const path = open + '/Users/apple/old build' + close
    const safe = open + '本项目受管目录' + close
    cases.push([branch + path, branch + safe], ['功能/home/banner' + path, '功能/home/banner' + safe])
  }
  for (const [delivery, expected] of cases) {
    const { clean, profile } = await extractPromptOverrideRunbook({ ...defaultPrompts(), delivery }, { binding: { projectId: 'p' } })
    assert.equal(clean.delivery, expected, delivery)
    assert.equal(profile.verificationMethod, expected, delivery)
  }
})

test('host path migration preserves paired delimiters and punctuation around absolute paths', async t => {
  await checkMigratedDelivery(t,
    '/Users/apple/deploy，核对 `/home/deploy/app`、"/var/lib/ttjf/db.sqlite" 和 \'/home/deploy/old build\'（目录=/var/www/site，备份:/Users/apple/copy）。',
    '本项目受管目录，核对 `本项目受管目录`、"本项目受管目录" 和 \'本项目受管目录\'（目录=本项目受管目录，备份:本项目受管目录）。')
})

test('all six run-2 conditions appear in both rendered roles after migration', async t => {
  const f = fixture(t)
  const clauses = [
    '请在 ssh ttjf-prod 前确认客户已签字。',
    'ssh ttjf-prod 前需核对本月维护窗口。',
    '未取得值班人批准，不可执行 ssh ttjf-prod。',
    'ssh ttjf-prod 后必须先核对本次 SQLite 备份的审批编号。',
    'ssh ttjf-prod 前必须核对 pr_number 和维护窗口。',
    '执行 ssh ttjf-prod 的时间限定在周二下午。',
  ]
  const store = new Store(f.file)
  try {
    new Prompts(store, () => 100000, () => [], () => false)
      .save({ ...defaultPrompts(), delivery: clauses.join('\n') }, 1, 'panel')
  } finally { store.close() }
  const { reviewDigest: approveReview } = await review(f)
  await migrateV2({ ...f, apply: true, approveReview })
  const reopened = new Store(f.file)
  try {
    const prompts = new Prompts(reopened, () => 100000, () => [], () => false)
    const { config, revision } = prompts.current()
    assert.equal(revision, 3)
    const context = { roleContext: { instanceId: 'root', organizationName: '总部', topologyRevision: 1,
      childNodes: [], repoRole: 'release-merge', channelProfile: 'standalone' },
      projectBinding: { projectId: 'proj-ttjf', promptRevision: revision } }
    const preview = prompts.preview(config, context)
    for (const role of ['worker', 'orchestrator']) {
      assert.equal(preview[role], prompts.compose(config, role, context))
      const profile = preview.parts[role].find(part => part.name === 'context/projectProfile').text
      for (const clause of clauses) {
        const check = clause.replace('ssh ttjf-prod', '按本项目手册连接生产环境').replace('pr_number', '本次合并请求的编号')
        assert.ok(profile.includes(check) && preview[role].includes(check), role + ' ' + check)
      }
      assert.doesNotMatch(profile, /ssh ttjf-prod|pr_number/)
    }
  } finally { reopened.close() }
})

test('unmapped production checks survive the real project renderer, a later save and a second migration', async t => {
  const f = fixture(t)
  const { readProjectProfile, renderProjectProfile } = await migrationServices()
  const clauses = ['ssh ttjf-prod 前必须演练本周 SQLite 恢复工单。', 'ssh ttjf-prod 请核对本月维护窗口。']
  const app = new Store(f.file)
  try {
    new Prompts(app, () => 100000, () => undefined, () => false).save({
      ...f.prior.config, delivery: clauses.join('') + '\nssh ttjf-prod --token private-test-value\n',
    }, 1, 'panel')
  } finally { app.close() }
  const plan = await review(f)
  const manifest = JSON.parse(readFileSync(plan.reviewPath))
  const [root] = manifest.organizations
  assert.match(root.verificationMethod, /本周 SQLite 恢复工单/)
  assert.match(root.verificationMethod, /本月维护窗口/)
  await migrateV2({ ...f, apply: true, approveReview: plan.reviewDigest })
  const inspect = revision => {
    const store = new Store(f.file)
    try {
      const prompts = new Prompts(store, () => 100000, () => undefined, () => false)
      const current = prompts.current()
      assert.equal(current.revision, revision)
      const profile = readProjectProfile(store, 'root', { projectId: 'proj-ttjf', promptRevision: revision })
      const rendered = renderProjectProfile(profile)
      assert.doesNotMatch(rendered, /private-test-value|ssh ttjf-prod|--token/)
      assert.doesNotMatch(current.config.delivery, /private-test-value/)
      if (revision === 4) assert.equal(current.config.delivery, 'ssh ttjf-prod 请核实名单中的两名值班员。')
      else assert.doesNotMatch(current.config.delivery, /ssh ttjf-prod/)
      assert.equal(profile.runbook, 'ttjf-prod-deploy')
      assert.match(rendered, /前必须演练本周 SQLite 恢复工单。/)
      assert.match(rendered, /请核对本月维护窗口。/)
      if (revision === 3) {
        assert.equal(profile.verificationMethod, root.verificationMethod)
        assert.deepEqual(store.get('project-profile:proj-ttjf:3').instructions.slice(0, 2).map(row => row.text), clauses)
        prompts.save({ ...current.config, delivery: 'ssh ttjf-prod 请核实名单中的两名值班员。' }, revision, 'panel')
      } else if (revision === 5) assert.match(rendered, /两名值班员/)
    } finally { store.close() }
  }
  inspect(3)
  inspect(4)
  await migrateV2({ stateDir: f.stateDir, approveReview: (await review(f)).reviewDigest })
  inspect(5)
})

test('CLI and programmatic writes refuse missing previews and stale source digests, even for an unchanged diff', async t => {
  const f = fixture(t)
  const cli = (...args) => spawnSync(process.execPath, ['scripts/migrate-v2-architecture.mjs', '--state-dir', f.stateDir, ...args],
    { encoding: 'utf8', timeout: 60000 })
  const refused = cli('--apply')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /--review-only/)
  assert.equal(version(f.file), 1)
  assert.equal(read(f.file, "SELECT * FROM kv WHERE key LIKE 'project-profile:%'").length, 0)
  await assert.rejects(migrateV2(f), /--review-only/)
  const plan = await review(f)
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const reviewFile = JSON.parse(readFileSync(plan.reviewPath))
  assert.equal(plan.reviewDigest, digest(reviewFile))
  assert.equal(reviewFile.organizations[0].sourceDigest, digest(f.prior.config))
  const db = new DatabaseSync(f.file)
  try {
    db.prepare("UPDATE kv SET value=json_set(value,'$.config.communication',?) WHERE key='prompt-version:1'")
      .run('本次还需要核对值班记录。')
  } finally { db.close() }
  await assert.rejects(migrateV2({ ...f, apply: true }), /--review-only/)
  await assert.rejects(migrateV2({ ...f, approveReview: plan.reviewDigest }), /--review-only/)
  assert.equal(version(f.file), 1)
  const next = await review(f)
  assert.notEqual(next.reviewDigest, plan.reviewDigest)
  rmSync(next.reviewPath)
  const missing = cli('--apply', '--approve-review', next.reviewDigest)
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /--review-only/)
  await assert.rejects(migrateV2({ ...f, approveReview: next.reviewDigest }), /--review-only/)
  assert.equal(version(f.file), 1)
  const verified = await review(f)
  assert.equal(verified.reviewDigest, next.reviewDigest)
  const applied = cli('--apply', '--approve-review', verified.reviewDigest)
  assert.equal(applied.status, 0, applied.stderr)
  const result = JSON.parse(applied.stdout)
  assert.equal(result.approvedReview, next.reviewDigest)
  assert.equal(digest(JSON.parse(readFileSync(result.reviewPath))), next.reviewDigest)
  assert.equal(version(f.file), 2)
})

test('only the exact digest of an existing review authorizes apply, never all or a partial digest', async t => {
  const f = fixture(t)
  const cli = (...args) => spawnSync(process.execPath, ['scripts/migrate-v2-architecture.mjs', '--state-dir', f.stateDir, ...args],
    { encoding: 'utf8', timeout: 60000 })
  assert.equal(cli('--review-only', '--approve-review', 'all').status, 1)
  const plan = await review(f)
  const wrong = (plan.reviewDigest[0] === '0' ? '1' : '0') + plan.reviewDigest.slice(1)
  for (const token of ['all', plan.reviewDigest.slice(1), 'z'.repeat(64), wrong]) {
    const rejected = cli('--apply', '--approve-review', token)
    assert.equal(rejected.status, 1, rejected.stderr)
    assert.match(rejected.stderr, /--review-only/)
    await assert.rejects(migrateV2({ ...f, approveReview: token }), /--review-only/)
  }
  assert.equal(cli('--apply').status, 1)
  await assert.rejects(migrateV2({ ...f, apply: true }), /--approve-review/)
  await assert.rejects(migrateV2(f), /--approve-review/)
  assert.equal(version(f.file), 1)
  const applied = cli('--apply', '--approve-review', plan.reviewDigest)
  assert.equal(applied.status, 0, applied.stderr)
  const result = JSON.parse(applied.stdout)
  assert.match(result.approvedReview, /^[0-9a-f]{64}$/)
  assert.equal(result.approvedReview, result.reviewDigest)
  assert.equal(result.reviewDigest, progress(f).reviewDigest)
  assert.equal(version(f.file), 2)
  assert.equal(cli('--apply', '--approve-review', plan.reviewDigest).status, 1, 'a consumed review cannot be reused')
})

test('CLI review preserves bespoke release conditions in a per-org diff and saves them only on explicit application', async t => {
  const f = fixture(t)
  const app = new Store(f.file)
  const clause = 'ssh ttjf-prod 前必须检查本月维护窗口。'
  const delivery = clause + '先核对排班表。\nssh ttjf-prod --token private-test-value\n'
  new Prompts(app, () => 100000, () => undefined, () => false).save({ ...f.prior.config, delivery }, 1, 'panel')
  app.close()
  const second = new Store(join(f.root, 'instances', 'qa', 'state', 'orchestrator.sqlite'))
  new Prompts(second, () => 100000, () => undefined, () => false)
    .save({ ...defaultPrompts(), scope: '核对记录。\n提交 pr_number' }, 0, 'panel')
  second.close()
  const cli = (...args) => spawnSync(process.execPath, ['scripts/migrate-v2-architecture.mjs', '--state-dir', f.stateDir, ...args],
    { encoding: 'utf8', timeout: 60000 })
  assert.match(cli().stderr, /--apply/)
  await assert.rejects(migrateV2({ ...f, reviewOnly: true, apply: true }), /--apply/)
  const preview = cli('--review-only')
  assert.equal(preview.status, 0, preview.stderr)
  const plan = JSON.parse(preview.stdout)
  assert.equal(version(f.file), 2)
  assert.equal(plan.isolated, true)
  assert.match(plan.reviewPath, /prompt-migration-review\.json$/)
  const text = readFileSync(plan.reviewPath, 'utf8')
  assert.doesNotMatch(text + preview.stdout, /private-test-value/)
  const { organizations } = JSON.parse(text)
  assert.deepEqual(organizations.map(row => row.instanceId).sort(), ['qa', 'root'])
  const root = organizations.find(row => row.instanceId === 'root')
  const diff = root.changes.find(row => row.part === 'delivery')
  assert.ok(diff.before.includes(clause))
  assert.match(diff.after, /前必须检查本月维护窗口。先核对排班表。/)
  assert.ok(root.instructions.some(i => i.text === clause))
  assert.equal(read(f.file, "SELECT * FROM kv WHERE key LIKE 'project-profile:%'").length, 0)
  await assert.rejects(migrateV2({ ...f, apply: true, approveReview: plan.reviewDigest, onStep(step) {
    if (step === 5) writeFileSync(plan.reviewPath, JSON.stringify({ organizations: [] }))
  } }), /--review-only/)
  assert.equal(version(f.file), 2)
  writeFileSync(plan.reviewPath, text)
  const applied = cli('--apply', '--approve-review', plan.reviewDigest)
  assert.equal(applied.status, 0, applied.stderr)
  const report = JSON.parse(applied.stdout)
  assert.equal(report.phase, 'complete')
  assert.equal(report.reviewDigest, plan.reviewDigest)
  assert.equal(readFileSync(report.reviewPath, 'utf8'), text)
  assert.equal(version(f.file), 3)
  const record = JSON.parse(read(f.file, "SELECT value FROM kv WHERE key='project-profile:proj-ttjf:3'")[0].value)
  assert.equal(record.sourceRevision, 2)
  assert.deepEqual(record.instructions, root.instructions)
  assert.equal(record.instructions[0].text, clause)
  const { start, length } = record.instructions[0]
  assert.equal(delivery.slice(start, start + length), clause)
  assert.doesNotMatch(JSON.stringify(record), /private-test-value/)
})

test('a stale field and an unrelated release restriction in the same sentence keep the restriction in the active role', async () => {
  const scope = '提交 pr_number 前必须检查本月维护窗口。更新 assistant-panel.css 后需核对移动端。填写 {why, impact} 后须等待确认。'
  const { clean } = await extractPromptOverrideRunbook({ ...defaultPrompts(), scope })
  assert.doesNotMatch(clean.scope, /pr_number|assistant-panel|why|impact/)
  assert.match(clean.scope, /前必须检查本月维护窗口。/)
  assert.match(clean.scope, /后需核对移动端。/)
  assert.match(clean.scope, /后须等待确认。/)
})

function diagnostic(file, name) {
  const logs = new LogStore(file)
  try {
    const result = logs.append({ at: new Date().toISOString(), organizationId: 'root', organizationName: '集团',
      role: 'system', level: 'info', event: 'runtime/status', title: name, summary: '已检查',
      traceId: 'check-' + name, refs: {}, detail: { phase: name } }, 'diagnostic-' + name)
    assert.equal(result.inserted, true)
    logs.db.prepare('INSERT INTO metadata(key,value) VALUES (?,?)').run('check-' + name, name)
  } finally { logs.close() }
}

test('failed migration compensates changed indexes while keeping newer diagnostics, turns and unrelated org records', async t => {
  const f = fixture(t, { decisions: 1 })
  const file = join(f.stateDir, 'operation-logs.sqlite')
  diagnostic(file, '原记录')
  const dirty = () => read(file, "SELECT value FROM metadata WHERE key='attribution-dirty'")[0].value
  assert.equal(dirty(), '1')
  const { reviewDigest: approveReview } = await review(f)
  await assert.rejects(migrateV2({ ...f, approveReview, onStep(step) {
    if (step === 5) diagnostic(file, '准备期间')
    if (step !== 6) return
    assert.equal(dirty(), '0')
    diagnostic(file, '启动检查')
    const app = new Store(f.file)
    app.set('runtime:extra', '运行中')
    app.close()
    const daily = new DailyStore(f.daily)
    daily.addTurn({ id: 'new-turn', user: '新消息' })
    daily.close()
    throw new Error('模拟启动失败')
  } }), /模拟启动失败/)
  assert.equal(progress(f).phase, 'rolled_back')
  assert.equal(version(f.file), 1)
  assert.equal(dirty(), '1')
  assert.deepEqual(read(file, 'SELECT id,title FROM entries ORDER BY id').map(row => [row.id, row.title]),
    [[1, '原记录'], [2, '准备期间'], [3, '启动检查']])
  assert.equal(read(file, "SELECT * FROM metadata WHERE key LIKE 'check-%'").length, 3)
  assert.equal(JSON.parse(read(f.file, "SELECT value FROM kv WHERE key='runtime:extra'")[0].value), '运行中')
  assert.equal(read(f.daily, "SELECT * FROM turns WHERE id='new-turn'").length, 1)
  assert.equal(read(f.daily, 'SELECT * FROM matter_decisions_projection').length, 0)
  assert.equal((await migrateV2({ ...f, approveReview })).phase, 'complete')
})

test('a later corrupt database or conflicting revision blocks the entire run before any live publication', async t => {
  const f = fixture(t, { decisions: 1 })
  const bad = join(f.stateDir, 'zz-last.sqlite')
  writeFileSync(bad, 'damaged database')
  const before = readdirSync(f.home, { recursive: true }).sort()
  await assert.rejects(migrateV2(f))
  assert.deepEqual(readdirSync(f.home, { recursive: true }).sort(), before)
  assert.equal(version(f.file), 1)
  rmSync(bad)
  const { reviewDigest: approveReview } = await review(f)
  await migrateV2({ ...f, approveReview })
  const daily = new DatabaseSync(f.daily)
  daily.exec('DELETE FROM matter_decisions_projection')
  daily.prepare("UPDATE settings SET value=json_set(value,'$.extra',1) WHERE id='projects-matters'").run()
  daily.close()
  await assert.rejects(migrateV2({ ...f, rollback: true }), /保护新记录/)
  assert.equal(version(f.file), 2)
  assert.equal(progress(f).phase, 'complete')
})

test('old external operation evidence survives a missing sendingUntil, but a changed deadline blocks rollback', async t => {
  const f = fixture(t)
  const db = new DatabaseSync(f.hub)
  const { operationId } = new ExternalOperationLedger(db).prepareOperation(input)
  db.exec("UPDATE external_operations SET state='aborted_before_submit', observedAt=100; ALTER TABLE external_operations DROP COLUMN sendingUntil")
  db.close()
  const { reviewDigest: approveReview } = await review(f)
  const result = await migrateV2({ ...f, approveReview })
  assert.equal(result.phase, 'complete')
  const live = new DatabaseSync(f.hub)
  try {
    new ExternalOperationLedger(live)
    assert.equal(live.prepare('SELECT sendingUntil FROM external_operations WHERE operationId=?').get(operationId).sendingUntil, null)
    live.exec('UPDATE external_operations SET sendingUntil=1234')
  } finally { live.close() }
  await assert.rejects(migrateV2({ ...f, rollback: true }), /外部操作记录已变化/)
  assert.equal(progress(f).phase, 'complete')
  const checked = new DatabaseSync(f.hub)
  checked.exec('UPDATE external_operations SET sendingUntil=NULL')
  checked.close()
  assert.equal((await migrateV2({ ...f, rollback: true })).phase, 'rolled_back')
  assert.equal(read(f.hub, 'SELECT operationId FROM external_operations')[0].operationId, operationId)
})

function legacyPush(f, details) {
  const db = new DatabaseSync(f.hub)
  try {
    db.exec(`DROP TABLE external_operations;
      CREATE TABLE external_operations (
        operationId TEXT PRIMARY KEY, idempotencyKey TEXT NOT NULL, kind TEXT NOT NULL, orgId TEXT NOT NULL,
        workRef TEXT NOT NULL, runId TEXT NOT NULL, assignmentId TEXT NOT NULL, repoId TEXT NOT NULL,
        targetRef TEXT NOT NULL, environment TEXT, expectedBeforeJson TEXT NOT NULL, expectedAfterJson TEXT NOT NULL,
        authorityRevision ANY NOT NULL, executionEpoch INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('prepared','submitted','observed','conflict','unknown','not_applied','aborted_before_submit')),
        errorText TEXT, resultJson TEXT, issuedAt INTEGER NOT NULL, submittedAt INTEGER, observedAt INTEGER,
        lease_id TEXT, batchId TEXT, refOutcome TEXT, refDetailsJson TEXT
      ) STRICT`)
    db.prepare(`INSERT INTO external_operations VALUES (
      'old-id','old-key','git_push','qa',?,'run','a','repo','refs/heads/qa',NULL,?,?,1,2,
      'conflict','legacy error',NULL,1,2,3,'lease','batch','failed',?)`)
      .run(workRef, JSON.stringify(input.expectedBefore), JSON.stringify(input.expectedAfter), JSON.stringify(details))
  } finally { db.close() }
}

test('confirmed legacy ng is the same operation before and after the real registry upgrade, including rollback', async t => {
  const f = fixture(t)
  legacyPush(f, { report: 'ng', reason: 'branch policy' })
  const original = read(f.hub, 'SELECT * FROM external_operations')
  const plan = await review(f)
  assert.deepEqual(read(f.hub, 'SELECT * FROM external_operations'), original)
  const result = await migrateV2({ ...f, apply: true, approveReview: plan.reviewDigest })
  assert.equal(result.phase, 'complete')
  assert.equal(result.operations, plan.operations)
  assert.notEqual(result.operations, result.legacyOperations)
  const db = new DatabaseSync(f.hub)
  try {
    const op = new ExternalOperationLedger(db).getOperation('old-id')
    assert.equal(op.state, 'failed')
    assert.equal(op.refDetails.report, 'ng')
    assert.equal(op.leaseId, 'lease')
  } finally { db.close() }
  assert.equal((await migrateV2({ ...f, rollback: true })).phase, 'rolled_back')
  assert.equal(version(f.file), 1)
  assert.equal(read(f.hub, 'SELECT state FROM external_operations')[0].state, 'failed')
})

test('legacy normalization cannot conceal an intervening write to the old error or an unconfirmed conflict', async t => {
  const f = fixture(t)
  legacyPush(f, { status: 'ng' })
  const { reviewDigest: approveReview } = await review(f)
  await assert.rejects(migrateV2({ ...f, approveReview, onStep(step) {
    if (step !== 2) return
    const db = new DatabaseSync(f.hub)
    try { db.exec("UPDATE external_operations SET errorText='new remote evidence'") } finally { db.close() }
  } }), /外部操作记录已变化/)
  assert.equal(version(f.file), 1)
  assert.equal(read(f.hub, 'SELECT errorText FROM external_operations')[0].errorText, 'new remote evidence')
  legacyPush(f, { status: 'diverged', report: 'ng' })
  await assert.rejects(migrateV2({ ...f, approveReview }), /核实外部操作结果/)
  assert.equal(version(f.file), 1)
  assert.equal(read(f.hub, 'SELECT state FROM external_operations')[0].state, 'conflict')
})

test('reconciliation keeps its receipt but never adopts a concurrent operation as reviewed evidence', async t => {
  const f = fixture(t)
  const hub = new DatabaseSync(f.hub)
  try {
    const ledger = new ExternalOperationLedger(hub)
    const op = ledger.prepareOperation(input)
    ledger.markSubmitted(op.operationId)
    ledger.clearSending(op.operationId)
  } finally { hub.close() }
  const { reviewDigest: approveReview } = await migrateV2({ ...f, reviewOnly: true, observeOperation: op => op.expectedAfter })
  await assert.rejects(migrateV2({ ...f, approveReview, async observeOperation(op) {
    const peer = new DatabaseSync(f.hub)
    try {
      new ExternalOperationLedger(peer).prepareOperation({
        ...input, idempotencyKey: 'other', targetRef: 'refs/heads/other',
      })
    } finally { peer.close() }
    return op.expectedAfter
  } }), /核实期间外部操作记录已变化/)
  assert.equal(version(f.file), 1)
  assert.deepEqual(read(f.hub, 'SELECT state FROM external_operations ORDER BY rowid').map(row => row.state), ['observed', 'prepared'])
})

async function roleFixture(t) {
  const f = fixture(t)
  const { ensureWorkspaceBoundary } = await import('./process-runtime/workspace-boundary.mjs')
  const system = join(f.root, 'system-config.json'), legacy = join(f.stateDir, 'system.json')
  const selections = [
    ['root', ['sj-group-intake', 'team-notes', 'sj-rd-management', 'sj-coordinator'], ['sj-coordinator', 'team-notes']],
    ['management', ['sj-rd-management'], ['sj-coordinator']],
    ['dev', ['.dsh/skills/sj-development/SKILL.md', 'sj-development', 'sj-developer'], ['sj-developer']],
    ['test', ['.agents/skills/sj-independent-test', 'sj-independent-test'], ['sj-qa-verifier']],
    ['review', ['sj-quality-review', 'old\\sj-quality-review\\SKILL.md'], ['sj-quality-reviewer']],
    ['ops', ['sj-ops', 'sj-release', 'sj-release-ops'], ['sj-release-ops']],
    ['analysis', ['skills/sj-requirements/SKILL.md'], ['sj-requirements']],
    ['local', ['sj-developer', '.dsh/skills/sj-development/SKILL.md', 'sj-development'], ['sj-development']],
    ['unchanged', ['sj-requirements'], ['sj-requirements']],
  ]
  const nodes = [], files = new Map(), expected = new Map(), originals = new Map()
  const model = { provider: 'local', model: 'test' }
  for (const [id, workerSkills, canonical] of selections) {
    const workspace = join(f.root, 'workspaces', id)
    mkdirSync(workspace, { recursive: true })
    ensureWorkspaceBoundary(workspace)
    if (id === 'root' || id === 'local') {
      const directory = join(workspace, '.dsh', 'skills', id === 'root' ? 'team-notes' : 'sj-development')
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'SKILL.md'), '# 本部门的专用步骤\n请保留原文。\n')
    }
    nodes.push({ id, kind: id === 'root' ? 'root' : 'instance', parent: id === 'root' ? null : 'root',
      workspace, workerTools: ['read'], workerSkills, model, roleModels: { router: model, worker: model } })
    const file = join(f.root, 'instances', id, 'state', 'orchestrator.sqlite')
    files.set(id, file)
    expected.set(id, canonical)
    const store = new Store(file)
    try {
      const config = { workerSkills, description: 'sj-development', unrelated: { skills: ['sj-ops'] } }
      store.saveSettings({ sources: { team: { enabled: false, config } } },
        { source: 'panel', block: 'source:team', policyVersion: 'original-policy', policyChanged: false, notified: [] })
      originals.set(id, store.settingsHistory()[0])
      store.set('process-runtime:worker-capabilities:old-ticket', { version: 2, tools: ['read'], skills: ['sj-development'] })
    } finally { store.close() }
  }
  const config = { version: 1, revision: 17, nodes, identities: Object.fromEntries(nodes.map(n => [n.id, n.workspace])),
    capabilityApplications: [
      { instanceId: 'dev', state: 'waiting', skills: ['sj-development'], previous: { skills: ['sj-independent-test'] } },
      { instanceId: 'dev', state: 'applied', skills: ['sj-development'] },
    ] }
  writeFileSync(system, JSON.stringify(config) + '\r\n')
  writeFileSync(legacy, JSON.stringify({ nodes: [{ id: 'dev', skills: ['sj-development'], roleSkills: ['sj-ops', 'sj-release'],
    execution: { roleSkill: 'sj-quality-review', workerSkills: ['sj-independent-test'] } },
    { id: 'local', workspace: 'retired', workerSkills: ['sj-development'] }] }))
  const state = () => ({ system: readFileSync(system, 'utf8'), legacy: readFileSync(legacy, 'utf8'),
    kv: [...files].map(([id, file]) => [id, read(file, 'SELECT key,value FROM kv ORDER BY key')]) })
  return { ...f, system, legacy, files, expected, originals, state }
}

test('V1 role selections migrate once across system files and Store histories, preserving local overrides and every startup check', async t => {
  const { HealthInspector } = await import('./process-runtime/health-inspector.mjs')
  const f = await roleFixture(t), before = f.state()
  let approveReview
  for (const mode of ['shadow', 'dryRun', 'reviewOnly']) {
    const plan = await migrateV2({ stateDir: f.stateDir, [mode]: true })
    if (mode === 'reviewOnly') approveReview = plan.reviewDigest
    assert.equal(plan.isolated, true)
    assert.equal(plan.roleSkills.filter(row => row.file === 'orchestrator.sqlite').length, 8)
    assert.deepEqual(f.state(), before)
  }
  const result = await migrateV2({ stateDir: f.stateDir, apply: true, approveReview })
  assert.equal(result.phase, 'complete')
  assert.deepEqual(JSON.parse(readFileSync(result.reviewPath)).roleSkills, result.roleSkills)
  const config = JSON.parse(readFileSync(f.system))
  assert.equal(config.version, 1)
  assert.equal(config.revision, 18)
  assert.deepEqual(config.capabilityApplications, [
    { instanceId: 'dev', state: 'waiting', skills: ['sj-developer'], previous: { skills: ['sj-independent-test'] } },
    { instanceId: 'dev', state: 'applied', skills: ['sj-development'] },
  ])
  assert.deepEqual(JSON.parse(readFileSync(f.legacy)).nodes, [{ id: 'dev', skills: ['sj-developer'],
    roleSkills: ['sj-release-ops'], execution: { roleSkill: 'sj-quality-reviewer', workerSkills: ['sj-qa-verifier'] } },
    { id: 'local', workspace: 'retired', workerSkills: ['sj-development'] }])
  const inspector = new HealthInspector({ modelCatalog: { groups: [{ id: 'local', models: [{ id: 'test' }] }] },
    probeModel: async () => true })
  assert.equal((await inspector.checkSave({ nodes: config.nodes })).ok, true)
  assert.equal(config.nodes.length, 9)
  for (const node of config.nodes) {
    const { id } = node, store = new Store(f.files.get(id)), expected = f.expected.get(id)
    const revision = id === 'unchanged' ? 1 : 2
    try {
      assert.deepEqual(node.workerSkills, expected)
      assert.deepEqual(store.settings().sources.team.config, { workerSkills: expected,
        description: 'sj-development', unrelated: { skills: ['sj-ops'] } })
      assert.equal(store.get('settings-revision'), revision)
      assert.equal(store.blockRevision('source:team'), revision)
      assert.equal(store.settingsHistory().length, revision)
      assert.deepEqual(store.settingsHistory().at(-1), f.originals.get(id))
      assert.equal(store.settingsHistory()[0].policyVersion, 'original-policy')
      assert.deepEqual(store.get('process-runtime:worker-capabilities:old-ticket').skills, ['sj-development'])
    } finally { store.close() }
    const health = await inspector.checkStartup({ node: { ...node, stateDir: join(f.root, 'instances', id, 'state') } })
    assert.equal(health.checks.find(check => check.code === 'role-skills')?.ok, true, id)
    assert.deepEqual(health.issues, [])
  }
  assert.equal(readFileSync(join(f.root, 'workspaces/local/.dsh/skills/sj-development/SKILL.md'), 'utf8'),
    '# 本部门的专用步骤\n请保留原文。\n')
  const first = f.state()
  const repeated = await migrateV2({ stateDir: f.stateDir })
  assert.deepEqual(repeated.roleSkills, [])
  assert.deepEqual(repeated.changes, {})
  assert.ok(repeated.prompts.every(row => !row.savedRevision))
  assert.deepEqual(f.state(), first)
})

test('a failed application restores the exact V1 JSON bytes, settings versions and block counters without removing later records', async t => {
  const f = await roleFixture(t), original = f.state()
  const { reviewDigest: approveReview } = await review(f)
  await assert.rejects(migrateV2({ stateDir: f.stateDir, approveReview, onStep(step) {
    if (step !== 6) return
    assert.equal(JSON.parse(readFileSync(f.system)).revision, 18)
    const app = new Store(f.files.get('dev'))
    try {
      assert.deepEqual(app.settings().sources.team.config.workerSkills, ['sj-developer'])
      app.set('runtime:unrelated', '新增记录')
    } finally { app.close() }
    throw new Error('模拟技能迁移后启动失败')
  } }), /模拟技能迁移后启动失败/)
  assert.equal(progress(f).phase, 'rolled_back')
  const restored = f.state()
  const dev = restored.kv.find(([id]) => id === 'dev')[1]
  assert.equal(JSON.parse(dev.find(row => row.key === 'runtime:unrelated').value), '新增记录')
  dev.splice(dev.findIndex(row => row.key === 'runtime:unrelated'), 1)
  assert.deepEqual(restored, original)
})

test('standalone legacy settings survive step 4 resume, explicit rollback and an unrelated custom skill', async t => {
  const f = fixture(t)
  const system = join(f.root, 'system-config.json')
  const original = JSON.stringify({ nodes: [{ id: 'root', workerSkills: ['sj-rd-management'] }] })
  writeFileSync(system, original)
  const store = new Store(f.file)
  try {
    store.set('settings', { executor: { skills: ['sj-development', 'sj-developer', 'custom'] } })
    store.set('superagent/settings', { settings: { roleSkills: ['sj-independent-test'], execution: { roleSkill: 'sj-ops' } } })
  } finally { store.close() }
  const capture = () => Object.fromEntries(read(f.file, 'SELECT key,value FROM kv ORDER BY key').map(r => [r.key, JSON.parse(r.value)]))
  const before = capture()
  const { reviewDigest: approveReview } = await review(f)
  const crash = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import {migrateV2} from './scripts/migrate-v2-architecture.mjs'; await migrateV2({stateDir:process.argv[1],approveReview:process.argv[2],onStep(step){if(step===4)process.exit(77)}})", f.stateDir, approveReview],
  { encoding: 'utf8', timeout: 60000 })
  assert.equal(crash.status, 77, crash.stderr)
  assert.deepEqual(capture(), before)
  assert.equal(readFileSync(system, 'utf8'), original)
  const seen = []
  await migrateV2({ ...f, approveReview, onStep: step => seen.push(step) })
  assert.deepEqual(seen, [5, 6])
  assert.deepEqual(JSON.parse(readFileSync(system)).nodes[0].workerSkills, ['sj-coordinator'])
  assert.deepEqual(capture().settings.executor.skills, ['sj-developer', 'custom'])
  assert.deepEqual(capture()['superagent/settings'].settings, { roleSkills: ['sj-qa-verifier'], execution: { roleSkill: 'sj-release-ops' } })
  assert.equal((await migrateV2({ ...f, rollback: true })).phase, 'rolled_back')
  assert.equal(readFileSync(system, 'utf8'), original)
  assert.deepEqual(capture(), before)
})

test('a changed system config or newly installed override stops skill migration before publishing any candidate', async t => {
  const f = fixture(t), system = join(f.root, 'system-config.json')
  const config = { revision: 9, nodes: [{ id: 'root', workerSkills: ['sj-development'] }] }
  writeFileSync(system, JSON.stringify(config))
  const { reviewDigest: approveReview } = await review(f)
  await assert.rejects(migrateV2({ ...f, approveReview, onStep(step) {
    if (step === 5) writeFileSync(system, JSON.stringify({ ...config, revision: 10 }))
  } }), /保护新记录/)
  assert.equal(JSON.parse(readFileSync(system)).revision, 10)
  await assert.rejects(migrateV2({ ...f, approveReview, onStep(step) {
    if (step !== 5) return
    const dir = join(f.root, 'workspaces/root/.dsh/skills/sj-development')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '# 新增的本地技能')
  } }), /本地技能已变化/)
  assert.equal(version(f.file), 1)
  assert.deepEqual(JSON.parse(readFileSync(system)).nodes, config.nodes)
})

test('settings-only migration checks the workspace binding and ignores stale executor roots outside the snapshot', async t => {
  const f = fixture(t), system = join(f.root, 'system-config.json')
  const config = { revision: 2, nodes: [{ id: 'root', workerSkills: ['sj-developer'] }] }
  writeFileSync(system, JSON.stringify(config))
  const retired = join(f.home, 'retired'), current = join(f.root, 'workspaces/root/current')
  for (const [root, name] of [[retired, 'sj-development'], [current, 'sj-release']]) {
    const dir = join(root, '.agents/skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '# 自定义技能')
  }
  const store = new Store(f.file)
  try {
    store.set('settings', { executor: { directory: retired, skills: ['sj-development'] } })
    store.set('superagent/settings', { settings: { execution: { directory: 'current', roleSkills: ['sj-release', 'sj-ops'] } } })
  } finally { store.close() }
  const values = () => read(f.file, "SELECT key,value FROM kv WHERE key IN ('settings','superagent/settings') ORDER BY key")
    .map(row => JSON.parse(row.value))
  const before = values(), changed = JSON.stringify({ ...config, revision: 3 })
  const { reviewDigest: approveReview } = await review(f)
  await assert.rejects(migrateV2({ ...f, approveReview, onStep(step) {
    if (step === 5) writeFileSync(system, changed)
  } }), /保护新记录/)
  assert.deepEqual(values(), before)
  assert.equal(version(f.file), 1)
  const result = await migrateV2({ ...f, approveReview })
  assert.deepEqual(result.roleSkills.map(row => row.file), ['orchestrator.sqlite'])
  assert.equal(readFileSync(system, 'utf8'), changed)
  assert.deepEqual(values(), [
    { executor: { directory: retired, skills: ['sj-developer'] } },
    { settings: { execution: { directory: 'current', roleSkills: ['sj-release'] } } },
  ])
  assert.deepEqual((await migrateV2(f)).changes, {})
})
