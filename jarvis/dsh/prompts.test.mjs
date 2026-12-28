import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, copyFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JarvisRuntime } from './runtime.mjs';
import { MAX_PROMPT_CHARS, defaultPromptText, fixedDailyInstructions, withoutOrgManagement } from './prompts.mjs';
import { orgInspectToolName, orgManageToolName, orgControlToolName, orgManagementInstructions } from './org-management-tools.mjs';
import { fixedFrames } from './credential-guard.mjs';
import { fixedRoleInstructions } from '../../lib/process-runtime.js';

function fixture(t, { Runtime = JarvisRuntime, directory, real, getSystem } = {}) {
  const dir = directory ?? mkdtempSync(join(tmpdir(), 'jarvis-prompts-'));
  const callbacks = new Map(), agents = new Map(), sections = new Map(), cleanups = [];
  let service, responder = async () => 'synthetic reply';
  const subscribe = (name, listener) => { const set = callbacks.get(name) ?? new Set(); set.add(listener); callbacks.set(name, set); return () => set.delete(listener); };
  const ctx = { get: name => name === 'jarvisGateway' ? service : undefined, on: subscribe, tools: { get: () => undefined }, llm: { resolveCallConfig: async () => ({}) },
    sessionPersistence: { flush: async () => {} }, sessionController: {
      modelCatalog: async () => ({ groups: [], default: { provider: 'fixture', model: 'fixture' } }),
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }) => {
        const events = [], definitions = new Map(), ownSections = new Map(); sections.set(sessionId, ownSections);
        const agent = { id: sessionId, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session: { snapshotEvents: () => events }, cancel() { this.status = 'idle'; }, whenIdle: async () => {} };
        if (real) await real(agent, definitions, cleanups);
        else agent.ctx = { on: subscribe, tools: { schemas: () => [...definitions.values()], guard: () => () => {}, register: definition => { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } },
          systemPrompt: { section: definition => { ownSections.set(definition.name, definition); return () => ownSections.delete(definition.name); } } };
        agents.set(sessionId, agent);
      },
      prompt: async (input, signal) => {
        const agent = agents.get(input.sessionId), events = agent.session.snapshotEvents(), turn = events.filter(event => event.type === 'turn/start').length + 1;
        events.push({ seq: events.length, type: 'turn/start', data: { turn } }, { seq: events.length + 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId: input.requestId } } });
        const text = await responder({ agent, signal, turn, input });
        events.push({ seq: events.length, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } }, { seq: events.length + 1, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
      },
    } };
  const runtime = new Runtime(ctx, { dataFile: join(dir, 'state.sqlite'), workspace: dir }, { getSystem, readRecentReports: () => ({ items: [] }) });
  t.after(async () => { await runtime.close(); for (const cleanup of cleanups) await cleanup(); if (!directory) rmSync(dir, { recursive: true, force: true }); });
  return { runtime, ctx, dir, sections, cleanups, setResponder: value => { responder = value; }, setService: value => { service = value; },
    compose: () => sections.get(runtime.agent.id).get('jarvis-role').text() };
}

test('regenerating an ordinary reply preserves user text and scopes recovery guidance to that attempt', async t => {
  const f = fixture(t);
  await f.runtime.ready();
  const seen = [];
  f.setResponder(({ input }) => {
    seen.push({ content: input.content, system: f.compose() });
    if (seen.length === 1) throw new Error('interrupted before the answer');
    return '好的';
  });
  const chat = input => f.runtime.chat(input, () => {}, new AbortController().signal);
  const first = { id: 'ordinary-retry-001', text: '怎么查看进度？' };
  await chat(first);
  await chat({ id: first.id, retry: true });
  await chat({ id: 'ordinary-next-001', text: '谢谢' });
  assert.deepEqual(seen.map(item => item.content), [first.text, first.text, '谢谢'].map(text => [{ type: 'text', text }]));
  assert.doesNotMatch(seen[0].system, /先检查已有结果/);
  assert.match(seen[1].system, /先检查已有结果/);
  assert.doesNotMatch(seen[2].system, /先检查已有结果/);
  assert.equal(f.runtime.store.turn(first.id).status, 'complete');
});

test('role defaults initialize once; previews do not persist; saving and restoring defaults keep their own revision', async t => {
  const f = fixture(t); await f.runtime.ready();
  const first = await f.runtime.prompts(); assert.equal(first.revision, 0); assert.equal(first.text, defaultPromptText);
  assert.match(defaultPromptText, /耗时执行/);
  assert.match(defaultPromptText, /当前真实用户的授权.*request\.quote 引用当前用户原文.*queued 只表示可靠收到.*不能声称.*已开始或已完成/);
  assert.match(defaultPromptText, /1–2 句.*口语.*不念任务编号.*内部.*结束当前轮次.*不等待结果.*不反复轮询/);
  const text = '  custom role\n{{literal}}\twith whitespace  ';
  const preview = await f.runtime.previewPrompts({ text }); assert.equal(preview.text, text); assert.ok(preview.effectiveText.includes(text));
  assert.equal((await f.runtime.prompts()).revision, 0); assert.equal((await f.runtime.prompts()).text, defaultPromptText);
  const saved = await f.runtime.savePrompts({ revision: 0, text }); assert.equal(saved.revision, 1); assert.equal(saved.text, text);
  assert.equal(saved.sections.filter(section => section.editable).length, 1); assert.equal(saved.sections[0].text, text); assert.match(saved.contextNote, /仅包含.*系统提示词/);
  await assert.rejects(f.runtime.savePrompts({ revision: 0, text: 'stale' }), error => error.status === 409);
  const restored = await f.runtime.savePrompts({ revision: 1, text: first.defaultText }); assert.equal(restored.revision, 2); assert.equal(restored.text, first.defaultText);
  assert.equal((await f.runtime.state()).promptManagement, true);
});

test('daily search instructions use the exact fixed line for available foreground searches only', async t => {
  const { runtime } = fixture(t); await runtime.ready();
  runtime.catalog = [...runtime.catalog, { name: 'glob' }];
  const frames = fixedFrames(fixedRoleInstructions(), fixedDailyInstructions());
  for (const kind of ['user', 'retry']) {
    const section = runtime.promptSettings.snapshot(kind, '自定义说明').sections.find(s => s.name === '查找文件');
    assert.equal(section.editable, false);
    assert.match(section.text, /先查已保存的汇报、项目和任务记录.*已知的项目目录.*超时.*不要重复.*不读取 \.git/);
    assert.equal(frames.system(section.text), '');
    assert.equal(frames.system(section.text + '修改'), section.text + '修改');
  }
  assert.doesNotMatch(runtime.promptSettings.snapshot('background').effectiveText, /glob 超时/);
});

test('organization guidance follows every switch combination, preserves role edits and stays out of background turns', async t => {
  const { runtime } = fixture(t, { getSystem: () => assert.fail('rendering instructions must not call the management service') });
  await runtime.ready();
  const tools = [orgInspectToolName, orgManageToolName, orgControlToolName];
  const frames = fixedFrames(fixedRoleInstructions(), fixedDailyInstructions());
  const role = '自定义的部门工作要求', name = '组织架构设计与运维规范';
  for (let mask = 0; mask < 8; mask++) {
    const enabled = tools.map((_, i) => Boolean(mask & (1 << i)));
    tools.forEach((tool, i) => runtime.saveTool({ name: tool, revision: runtime.tools().revision, allowed: enabled[i] }));
    for (const kind of ['user', 'retry', 'background']) {
      const allowed = enabled.map((on, i) => on && (kind === 'user' || (kind === 'retry' && i === 0)));
      const [canInspect, canManage, canControl] = allowed;
      const snapshot = runtime.promptSettings.snapshot(kind, role, { autoAutonomy: true });
      const sections = snapshot.sections.filter(section => section.name === name);
      assert.ok(frames.system(snapshot.effectiveText).includes(role));
      const identity = snapshot.sections.find(section => section.name === '身份与运行状态').text;
      const access = identity.split('\n').slice(4);
      assert.match(access[0], kind !== 'background' ? /文件只能直接读取/ : /直接操作权限：只读/);
      assert.equal(identity.includes('直接使用本轮已开启的组织工具'), canManage || canControl);
      assert.equal(identity.includes('直接使用本轮已开启的项目管理工具'), kind !== 'background');
      for (const line of access) {
        assert.equal(frames.system(line), '');
        assert.equal(frames.system(line + role), line + role);
      }
      for (const [i, tool] of tools.entries()) assert.equal(identity.includes(tool), allowed[i], tool);
      const child = withoutOrgManagement(snapshot);
      assert.doesNotMatch(child, /jarvis_org_(inspect|manage|control)|jarvis_projects_write|直接使用本轮已开启的/);
      assert.match(child, /直接操作权限：只读/);
      assert.ok(child.includes(role));
      if (kind !== 'background') assert.match(child, /jarvis_recent_reports_read/);
      if (!allowed.some(Boolean)) {
        assert.deepEqual(sections, []);
        assert.doesNotMatch(snapshot.effectiveText, /jarvis_org_(inspect|manage|control)/);
        continue;
      }
      const text = orgManagementInstructions({ canInspect, canManage, canControl });
      assert.deepEqual(sections, [{ name, editable: false, text }]);
      assert.ok(text && snapshot.effectiveText.includes(text));
      for (const [i, tool] of tools.entries()) assert.equal(text.includes(tool), allowed[i], tool);
      for (const line of text.split('\n')) {
        assert.equal(frames.system(line), '');
        assert.equal(frames.system(line + '追加内容'), line + '追加内容');
      }
    }
  }
});

test('file access, project changes and organization permissions agree in default, legacy and custom roles', async t => {
  const { runtime } = fixture(t, { getSystem: () => assert.fail('display only') });
  await runtime.ready();
  const frames = fixedFrames(fixedRoleInstructions(), fixedDailyInstructions());
  const legacyLine = '你直接使用的工具只用于读取资料、查询和确定性计算。写文件、修改资料、执行命令等操作均交给 Worker，包括看起来很小的修改。一次短阅读可以直接完成；需要大量文件或反复搜索的调查也应交办，保持前台能够继续对话。';
  const legacy = defaultPromptText.replace(/^你可以直接阅读资料.*$/m, legacyLine);
  assert.notEqual(legacy, defaultPromptText);
  assert.equal(frames.system(legacyLine), '');
  assert.equal(frames.system(legacyLine + '自定义'), legacyLine + '自定义');
  await runtime.savePrompts({ revision: 0, text: legacy });
  for (const projects of [true, false]) for (const departments of [true, false]) {
    for (const [name, allowed] of [['jarvis_projects_write', projects], [orgManageToolName, departments], [orgControlToolName, departments]]) {
      runtime.saveTool({ name, allowed, revision: runtime.tools().revision });
    }
    for (const role of [undefined, defaultPromptText, legacy.replace(/\r?\n/g, '\r\n')]) {
      const snapshot = runtime.promptSettings.snapshot('user', role);
      const prepared = await runtime.promptSettings.prepare(snapshot, runtime.agent, { turn: { source: 'user' } });
      assert.equal(snapshot.text, role ?? legacy);
      assert.equal(prepared.effectiveText.includes('直接使用本轮已开启的项目管理工具'), projects);
      assert.equal(prepared.effectiveText.includes('直接使用本轮已开启的组织工具'), departments);
      assert.equal(prepared.effectiveText.includes('jarvis_projects_write'), projects);
      if (projects || departments) {
        assert.doesNotMatch(prepared.effectiveText, /直接操作权限：只读|直接使用的工具只用于/);
        assert.match(prepared.effectiveText, /文件只能直接读取.*执行命令要交给执行助手/);
      } else assert.match(prepared.effectiveText, /直接操作权限：只读/);
      const child = withoutOrgManagement(prepared);
      assert.doesNotMatch(child, /jarvis_projects_write|jarvis_org_(inspect|manage|control)|直接使用本轮已开启的/);
      assert.match(child, /直接操作权限：只读/);
    }
    const edited = legacy + '保留我的补充要求';
    const custom = await runtime.previewPrompts({ text: edited });
    assert.equal(custom.text, edited);
    assert.ok(custom.effectiveText.includes(edited));
    assert.ok(frames.system(custom.effectiveText).includes('保留我的补充要求'));
  }
  assert.deepEqual(runtime.store.setting('dsh-prompts'), { revision: 1, value: { text: legacy } });
  // A tool enabled after the snapshot must not appear in its later project guidance.
  const readOnly = runtime.promptSettings.snapshot();
  runtime.saveTool({ name: 'jarvis_projects_write', allowed: true, revision: runtime.tools().revision });
  const prepared = await runtime.promptSettings.prepare(readOnly, runtime.agent, { turn: { source: 'user' } });
  assert.doesNotMatch(prepared.effectiveText, /jarvis_projects_write/);
  assert.match(runtime.promptSettings.snapshot().effectiveText, /jarvis_projects_write/);
});

test('fixed briefing puts short spoken handoffs first and keeps task numbers and internal checklists out of replies', async t => {
  const { runtime } = fixture(t); await runtime.ready();
  const { text } = runtime.promptSettings.snapshot().sections.find(section => section.name === '表达与汇报规范');
  assert.match(text, /^日常对话与派活口语规范.*最高优先级/);
  assert.match(text, /面对面正常聊天.*简短.*直白.*禁止书面往来腔/);
  assert.match(text, /正文绝不念任务编号（JW-\.\.\.）或内部工单号.*底部.*事项卡片.*展示编号/);
  assert.match(text, /交给部门时.*只回 1–2 句.*20–50 字.*哪个部门.*有结果马上.*缺关键信息/);
  assert.match(text, /绝不复述用户刚说过的话.*排查清单.*详细步骤.*commit 哈希.*内部方案/);
  assert.match(text, /好，我让研发部去查一下，有结果马上跟你说。对了，你是在哪个页面没看到？/);
  assert.match(text, /对话正文、表格状态、折叠标题和 jarvis-actions 按钮文字.*讲人话/);
  assert.doesNotMatch(text, /只读核查|只读询问|卡点|拍板|下发|承接|护栏|归口|收口|搁置|结项|打回|回执|技术证据|推进中/);
  const fixed = fixedDailyInstructions();
  const frames = fixedFrames(fixedRoleInstructions(), fixed);
  for (const section of [text, defaultPromptText, runtime.promptSettings.snapshot('retry').sections.find(s => s.name === '重新生成回复').text]) {
    assert.ok(fixed.includes(section));
    for (const line of section.split('\n')) assert.equal(frames.system(line), '');
  }
});

test('acceptance goes to the matter card, never a prompt action or an unconfirmed ledger update', async t => {
  const { runtime } = fixture(t); await runtime.ready();
  const { text } = runtime.promptSettings.snapshot().sections.find(section => section.name === '表达与汇报规范');
  const rule = text.split('\n9. ')[1];
  assert.match(rule, /待用户验收.*核对实际效果.*直接点击事项卡片上的「验收通过」.*绝不生成.*「验收通过」「确认完成」.*"kind":"prompt".*输入框/);
  assert.match(rule, /ledger_sync 仅用于同步用户已确认.*记录还没更新.*不能代替验收/);
  assert.match(rule, /本轮明确说验收通过.*唯一确定事项.*按权限用项目管理工具.*保存成功.*不要让用户再点一次/);
  const frames = fixedFrames(fixedRoleInstructions(), fixedDailyInstructions());
  const priorLine = '绝不编造 matterId。每项更新只填有证据的变更，status、note、nextAction 均可选，status 仅限 plan|active|blocked|paused|done。不能把部门完成一项工作当作整个事项已通过验收。';
  for (const line of [priorLine, ...rule.trim().split('\n').slice(-2)]) {
    assert.equal(frames.system(line), '');
    assert.equal(frames.system(line + '自定义补充'), line + '自定义补充');
  }
});

test('user, retry and background turns retain one fixed briefing across default and custom roles without exempting custom text', async t => {
  const { runtime } = fixture(t); await runtime.ready();
  const prompts = runtime.promptSettings, custom = '  自定义角色\n{{literal}}\t原样保留  ';
  const briefing = prompts.snapshot().sections.find(section => section.name === '表达与汇报规范');
  assert.ok(briefing && !briefing.editable && Object.isFrozen(briefing));
  assert.match(defaultPromptText, /白话.*结论.*Markdown 表格.*折叠块/);
  assert.match(defaultPromptText, /后台反馈本身.*不授权新增交办、修改代码、合并或部署.*独立核验.*L2 托管授权仍有效.*专属托管协议/);
  assert.match(briefing.text, /表达与汇报规范.*后台任务反馈或部门报告.*归纳结果.*内部代号.*实际影响.*不照搬技术日志/);
  assert.match(briefing.text, /1–2 句.*250 字以内/);
  assert.match(briefing.text, /2 项及以上.*3–4 列.*Markdown 表格.*已上线、已完成、进行中、待确认、受阻、待安排、失败/);
  assert.match(briefing.text, /业务含义.*实际影响.*未解释.*G1–G4.*ORIG-1~8/);
  assert.match(briefing.text, /原始记录.*折叠块.*\n<details>\n<summary>查看详细过程<\/summary>[\s\S]+<\/details>/);
  assert.match(briefing.text, /用户决定.*1–3 个.*建议.*仅查询.*直接收尾/);
  assert.match(briefing.text, /失败、阻塞、未测限制和待核对项.*不得编造.*越权新增交办/);
  assert.match(briefing.text, /1500 字符.*截断.*….*脱敏的文件或制品引用.*jarvis_work_query.*只读核对完整证据.*再下结论.*待核对.*不得猜测/);
  assert.match(briefing.text, /反馈本身不授予新权限.*不得据此新增交办、修改代码、合并或部署.*独立核验.*L2 托管授权仍有效.*本轮已激活.*专属协议.*否则只查询.*不得新增交办/);
  assert.match(briefing.text, /1–3 个明确.*已核实的部门成果.*最末尾.*一个.*```jarvis-actions.*闲聊时绝不输出/);
  assert.match(briefing.text, /最多 3 项.*"kind":"prompt".*"label".*"text".*"kind":"ledger_sync".*"updates".*"matterId"/);
  assert.match(briefing.text, /label 最多 32 字.*text 最多 500 字.*updates 包含 1–10 项更新.*note 必须为单行且最多 64 字.*nextAction 最多 200 字/);
  assert.match(briefing.text, /绝不编造 matterId.*status、note、nextAction.*plan\|active\|blocked\|paused\|done/);
  const fixed = fixedDailyInstructions(), frames = fixedFrames(fixedRoleInstructions(), fixed);
  assert.ok(fixed.includes(briefing.text));
  assert.equal(frames.system(briefing.text).trim(), '');
  const editedLine = briefing.text.split('\n')[0] + '个人附加内容';
  assert.equal(frames.system(editedLine), editedLine);

  for (const [revision, role] of [[0, defaultPromptText], [1, custom]]) {
    if (revision) await runtime.savePrompts({ revision: 0, text: role });
    for (const kind of ['user', 'retry', 'background']) {
      const snapshot = prompts.snapshot(kind);
      const turn = { source: kind === 'background' ? 'gateway' : 'user' };
      const prepared = await prompts.prepare(snapshot, runtime.agent, { turn, kind });
      assert.ok(prepared.sections.some(section => section.name === '项目与事项管理协议'));
      for (const view of [snapshot, prepared]) {
        const lookup = view.sections.find(section => section.name === '查询近期汇报');
        if (kind === 'background') {
          assert.equal(lookup, undefined);
          assert.doesNotMatch(view.effectiveText, /jarvis_recent_reports_read/);
        } else {
          assert.equal(lookup.editable, false);
          assert.match(lookup.text, /近期进展.*之前怎么答复.*上次汇报.*务必先调用 jarvis_recent_reports_read.*不要直接新建后台查询/);
          assert.equal(frames.system(lookup.text), '');
        }
        assert.equal(view.revision, revision);
        assert.equal(view.text, role);
        assert.deepEqual(view.sections.filter(section => section.editable), [{ name: '角色提示词', text: role, editable: true }]);
        assert.deepEqual(view.sections.filter(section => section.name === briefing.name), [briefing]);
        assert.equal(view.effectiveText.split(briefing.text).length, 2);
        assert.ok(view.effectiveText.includes(role));
        if (revision) assert.ok(frames.system(view.effectiveText).includes(custom));
      }
    }
    assert.deepEqual(runtime.store.setting('dsh-prompts'), { revision, value: { text: role } });
  }
});

test('strict text, shape, control characters and safe revision validation preserve all settings on rejection', async t => {
  const f = fixture(t); await f.runtime.ready();
  const rows = () => f.runtime.store.db.prepare('SELECT * FROM settings ORDER BY id').all(); const before = rows();
  for (const text of ['', ' \n\t', 'x'.repeat(MAX_PROMPT_CHARS + 1), 'a\0b', 'a\u0085b', 42, null]) await assert.rejects(f.runtime.savePrompts({ revision: 0, text }), error => error.status === 400);
  for (const revision of [-1, 0.1, Number.MAX_SAFE_INTEGER + 1, '0', undefined]) await assert.rejects(f.runtime.savePrompts({ revision, text: 'valid' }), error => error.status === 400);
  for (const input of [null, [], {}, { revision: 0, text: 'valid', permissions: true }]) await assert.rejects(f.runtime.savePrompts(input), error => error.status === 400);
  for (const input of [undefined, null, {}, { text: 'valid', revision: 0 }]) await assert.rejects(f.runtime.previewPrompts(input), error => error.status === 400);
  assert.deepEqual(rows(), before);
  const saved = await f.runtime.savePrompts({ revision: 0, text: 'x'.repeat(MAX_PROMPT_CHARS) }); assert.equal(saved.text.length, MAX_PROMPT_CHARS);
  const after = rows().filter(row => row.id !== 'dsh-prompts'); assert.deepEqual(after, before.filter(row => row.id !== 'dsh-prompts'));
});

test('saved role text survives restart and never gets replaced by the default resource', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-prompts-restart-'));
  const first = fixture(t, { directory }); await first.runtime.ready(); await first.runtime.savePrompts({ revision: 0, text: 'persisted custom role' });
  await first.runtime.close(); first.runtime.close = async () => {};
  const second = fixture(t, { directory }); second.cleanups.push(() => rmSync(directory, { recursive: true, force: true })); await second.runtime.ready();
  const saved = await second.runtime.prompts(); assert.equal(saved.revision, 1); assert.equal(saved.text, 'persisted custom role');
});

test('failed preparation never commits, and CAS plus closing are rechecked after asynchronous preparation', async t => {
  const f = fixture(t); await f.runtime.ready(); const prepare = f.runtime.promptSettings.prepare.bind(f.runtime.promptSettings);
  f.runtime.promptSettings.prepare = async () => { throw new Error('synthetic assembly failure'); };
  await assert.rejects(f.runtime.savePrompts({ revision: 0, text: 'must not commit' }), /assembly failure/);
  assert.equal(f.runtime.store.setting('dsh-prompts').revision, 0);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(); let first = true;
  f.runtime.promptSettings.prepare = async (...args) => { if (first) { first = false; entered.resolve(); await release.promise; } return prepare(...args); };
  const stale = f.runtime.savePrompts({ revision: 0, text: 'stale pending save' }); await entered.promise;
  await f.runtime.savePrompts({ revision: 0, text: 'concurrent winner' }); release.resolve(); await assert.rejects(stale, error => error.status === 409);
  assert.equal(f.runtime.store.setting('dsh-prompts').value.text, 'concurrent winner');
  f.runtime.promptSettings.prepare = async (...args) => { f.runtime.closing = true; return prepare(...args); };
  await assert.rejects(f.runtime.savePrompts({ revision: 1, text: 'closing draft' }), error => error.status === 409); f.runtime.closing = false;
  assert.equal(f.runtime.store.setting('dsh-prompts').revision, 1);
  f.runtime.promptSettings.prepare = async snapshot => { await f.runtime.clear(); return snapshot; };
  await assert.rejects(f.runtime.savePrompts({ revision: 1, text: 'previous session draft' }), error => error.status === 409);
  assert.equal(f.runtime.store.setting('dsh-prompts').revision, 1);
});

test('cancelling daily prompt changes during preparation or at the last session check leaves the stored role untouched', async t => {
  const { runtime } = fixture(t);
  await runtime.ready();
  const before = runtime.store.setting('dsh-prompts'), input = { revision: before.revision, text: '不会保存的修改' };
  const prompts = runtime.promptSettings, prepare = prompts.prepare.bind(prompts);
  const save = t.mock.method(runtime.store, 'save');
  const inFlight = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const hold = t.mock.method(prompts, 'prepare', async (...args) => {
    const prepared = await prepare(...args);
    entered.resolve();
    await release.promise;
    return prepared;
  });
  const pending = runtime.savePrompts(input, { signal: inFlight.signal });
  await entered.promise;
  inFlight.abort();
  release.resolve();
  await assert.rejects(pending, error => error === inFlight.signal.reason);
  hold.mock.restore();
  const late = new AbortController(), binding = runtime.store.sessionBinding.bind(runtime.store);
  t.mock.method(prompts, 'prepare', async (...args) => {
    const prepared = await prepare(...args);
    t.mock.method(runtime.store, 'sessionBinding', () => { late.abort(); return binding(); });
    return prepared;
  });
  await assert.rejects(runtime.savePrompts(input, { signal: late.signal }), error => error === late.signal.reason);
  assert.equal(save.mock.callCount(), 0);
  assert.deepEqual(runtime.store.setting('dsh-prompts'), before);
});

test('active user multi-step role remains fixed while editing and previewing; the next user turn uses the new revision', async t => {
  const f = fixture(t); await f.runtime.ready(); await f.runtime.savePrompts({ revision: 0, text: 'role before turn' });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), observed = [];
  f.setResponder(async () => { observed.push(f.compose()); entered.resolve(); await release.promise; observed.push(f.compose()); return 'synthetic reply'; });
  const running = f.runtime.chat({ id: 'prompt-turn-one', text: 'synthetic input' }, () => {}, new AbortController().signal); await entered.promise;
  try {
    await f.runtime.savePrompts({ revision: 1, text: 'role after save' });
    const preview = await f.runtime.previewPrompts({ text: 'draft only preview' }); assert.match(preview.effectiveText, /draft only preview/);
    assert.match(f.compose(), /role before turn/); assert.doesNotMatch(f.compose(), /role after save|draft only preview/);
  } finally { release.resolve(); await running; }
  assert.equal(observed[0], observed[1]); assert.equal(f.runtime.store.turn('prompt-turn-one').promptRevision, 1);
  f.setResponder(async () => { assert.match(f.compose(), /role after save/); return 'next reply'; });
  await f.runtime.chat({ id: 'prompt-turn-two', text: 'second synthetic input' }, () => {}, new AbortController().signal);
  assert.equal(f.runtime.store.turn('prompt-turn-two').promptRevision, 2);
});

test('background expression also freezes the role and restricts its fact list to the existing query-only guard', async t => {
  const f = fixture(t); await f.runtime.ready(); await f.runtime.savePrompts({ revision: 0, text: 'background old role' });
  let reserved = false; const binding = f.runtime.store.sessionBinding(), manifest = { batchId: 'background-batch', deliveryId: 'background-delivery', generation: binding.generation, sessionId: binding.dshSessionId, events: [] };
  f.setService({ submit() {}, query() {}, ledger: { reserve: () => reserved ? null : (reserved = true, manifest), saveDelivery() {}, pendingCount: () => 0, deliveries: () => [] } });
  f.runtime.refreshGatewayTools();
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), observed = [];
  f.runtime.gateway.delivery.inspect = async () => { observed.push(f.compose()); entered.resolve(); await release.promise; observed.push(f.compose()); return { admitted: true, pending: false, state: 'completed', assistantCommitted: true, assistantText: 'synthetic feedback' }; };
  const running = f.runtime.gateway.kick(); await entered.promise;
  try { await f.runtime.savePrompts({ revision: 1, text: 'background new role' }); assert.match(f.compose(), /background old role/); assert.match(f.compose(), /后台任务反馈/); assert.match(f.compose(), /\["jarvis_work_query"\]/); }
  finally { release.resolve(); await running; }
  assert.equal(observed[0], observed[1]); assert.match((await f.runtime.prompts()).effectiveText, /background new role/);
});

test('reconcile preserves explicit timeout and manual stop labels while recovering genuine interrupted completions', async t => {
  const f = fixture(t); await f.runtime.ready(); const events = f.runtime.agent.session.snapshotEvents();
  for (const [index, status, error, reason] of [[0, 'interrupted', '回复超时，已停止', 'aborted'], [1, 'stopped', '已停止生成', 'aborted'], [2, 'interrupted', '服务已重启，此次回复未完成', 'completed']]) {
    const id = 'recover-' + index, offset = events.length;
    f.runtime.store.addTurn({ id, user: 'synthetic', assistant: '', status, error, requestId: id, dshSessionId: f.runtime.agent.id, dshStartSeq: offset });
    events.push({ seq: offset, type: 'turn/start', data: { turn: index + 1 } }, { seq: offset + 1, type: 'user/message', data: { source: { rpcId: id } } },
      { seq: offset + 2, type: 'assistant/message', data: { turn: index + 1, message: { content: [{ type: 'text', text: 'canonical-' + index }] } } }, { seq: offset + 3, type: 'turn/end', data: { turn: index + 1, reason: { kind: reason } } });
  }
  f.runtime.reconcile();
  assert.equal(f.runtime.store.turn('recover-0').status, 'interrupted'); assert.equal(f.runtime.store.turn('recover-0').error, '回复超时，已停止');
  assert.equal(f.runtime.store.turn('recover-1').status, 'stopped'); assert.equal(f.runtime.store.turn('recover-1').error, '已停止生成');
  assert.equal(f.runtime.store.turn('recover-2').status, 'complete'); assert.equal(f.runtime.store.turn('recover-2').error, '');
  for (let index = 0; index < 3; index++) assert.equal(f.runtime.store.turn('recover-' + index).assistant, 'canonical-' + index);
});

const host = process.env.JARVIS_DSH_PACKAGE ?? join(homedir(), 'AppData/Roaming/npm/node_modules/@deepseek-ai/dsh');
test('installed DSH composes the sole role with official read guidance, tool schemas, contexts and concurrent preview isolation', { skip: !existsSync(join(host, 'package.json')) }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'jarvis-prompts-installed-')); const dependencies = createRequire(join(host, 'package.json'));
  const load = async name => import(pathToFileURL(dependencies.resolve(name)));
  const { Context, Service } = await load('@deepseek-ai/cordis'), { SystemPrompt, renderPrompt } = await load('@deepseek-ai/dsh-system-prompt'), { createScope } = await load('@deepseek-ai/dsh-scope');
  const nativeFs = await load('@deepseek-ai/dsh-tool-fs');
  // The copied package resolves exactly the host's peer instances; no live host is imported or connected.
  symlinkSync(join(host, 'node_modules'), join(directory, 'node_modules'), 'junction');
  symlinkSync(new URL('../../lib/', import.meta.url), join(directory, 'lib'), 'junction');
  for (const name of ['dsh/runtime.mjs', 'dsh/self-update-service.mjs', 'dsh/credentials.mjs', 'dsh/credential-guard.mjs', 'dsh/read-capabilities.mjs', 'dsh/org-management-tools.mjs', 'dsh/prompts.mjs', 'dsh/prompts/jarvis.md', 'dsh/gateway.mjs', 'dsh/reply-context.mjs', 'dsh/rsi-intake.mjs', 'dsh/rsi-evidence.mjs', 'dsh/organization-gateway.mjs', 'dsh/gateway-delivery.mjs', 'dsh/model-discovery.mjs',
    'dsh/desktop-model-client.mjs', 'dsh/desktop-entry/model-protocol.mjs', 'context-tags.mjs', 'projects-matters.mjs', 'store.mjs', 'config.mjs']) {
    const target = join(directory, 'jarvis', name); mkdirSync(dirname(target), { recursive: true }); copyFileSync(new URL('../' + name, import.meta.url), target);
  }
  symlinkSync(fileURLToPath(new URL('../process-runtime/', import.meta.url)), join(directory, 'jarvis', 'process-runtime'), 'junction');
  const { JarvisRuntime: HostRuntime } = await import(pathToFileURL(join(directory, 'jarvis/dsh/runtime.mjs')));
  const roots = []; const real = async (agent, definitions, cleanups) => {
    const root = new Context(), prompt = new SystemPrompt(root, { personaPrefix: 'You are a coding agent. Coding persona must be replaced.', personaSuffix: 'Inherited coding suffix.' }); roots.push(root);
    class Tools extends Service { constructor() { super(root, 'tools'); } schemas() { return [...definitions.values()]; } get(name, scope) { return scope === agent ? definitions.get(name) : undefined; } guard() { return () => {}; } register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); } }
    new Tools(); const presetKey = {}, preset = createScope(root, presetKey), own = createScope(root, agent, { parent: presetKey }), foreign = createScope(root, {}); agent.ctx = own.ctx;
    nativeFs.apply(preset.ctx, { read: true, readImage: false, write: false, edit: false,
      readLimit: 2000, readMaxLineLength: 2000, readMaxBytes: 51200, readStreamMinSize: 1024 * 1024 });
    preset.ctx.systemPrompt.tools(() => ({ schemas: [...definitions.values()] }));
    own.ctx.systemPrompt.context({ name: 'fixture-runtime', order: 1, required: true, text: 'Synthetic runtime context remains outside the system prompt.' });
    foreign.ctx.systemPrompt.section({ name: 'tool:foreign', order: 1000, text: 'Foreign Session instructions must stay isolated.' });
    agent.compose = () => prompt.assemble({ agent, scope: agent }); cleanups.push(() => foreign.dispose(), () => own.dispose(), () => preset.dispose());
  };
  const f = fixture(t, { Runtime: HostRuntime, directory, real, getSystem: () => assert.fail('assembly does not operate departments') });
  // Register removal after fixture shutdown, so Windows has no open SQLite handles.
  f.cleanups.push(() => rmSync(directory, { recursive: true, force: true })); await f.runtime.ready();
  const first = await f.runtime.prompts(); const read = first.sections.find(section => section.name === 'tool:read'); assert.ok(read); assert.match(read.text, /Use the read tool/);
  assert.doesNotMatch(first.effectiveText, /coding agent|Inherited coding suffix|Foreign Session instructions/);
  const removeBad = f.runtime.agent.ctx.systemPrompt.section({ name: 'tool:bad-variable', order: 1001, text: '{{missing_variable}}' });
  await assert.rejects(f.runtime.savePrompts({ revision: 0, text: 'must not persist if native assembly fails' })); removeBad();
  assert.equal(f.runtime.store.setting('dsh-prompts').revision, 0);
  await f.runtime.savePrompts({ revision: 0, text: 'Installed DSH original {{literal}}' });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), actual = [];
  f.setResponder(async ({ agent }) => { actual.push(await agent.compose()); entered.resolve(); await release.promise; actual.push(await agent.compose()); return 'synthetic native reply'; });
  const running = f.runtime.chat({ id: 'installed-turn-one', text: 'synthetic native input' }, () => {}, new AbortController().signal); await entered.promise;
  try {
    const preview = await f.runtime.previewPrompts({ text: 'Parallel draft {{literal}}' }); assert.match(preview.effectiveText, /Parallel draft \{\{literal\}\}/);
    await f.runtime.savePrompts({ revision: 1, text: 'Installed DSH next role' });
    const during = await f.runtime.agent.compose(); assert.equal(renderPrompt(during), f.runtime.active.promptSnapshot.effectiveText);
    assert.match(renderPrompt(during), /Installed DSH original \{\{literal\}\}/); assert.doesNotMatch(renderPrompt(during), /Parallel draft|Installed DSH next role|coding agent|Foreign Session/);
  } finally { release.resolve(); await running; }
  assert.equal(renderPrompt(actual[0]), renderPrompt(actual[1])); assert.equal(actual[0].sections.length, 1); assert.equal(actual[0].sections[0].name, 'jarvis-role');
  assert.ok(actual[0].tools.some(tool => tool.name === 'read' && tool.description.includes('UTF-8'))); assert.ok(actual[0].contexts.some(context => context.name === 'fixture-runtime'));
  assert.match(renderPrompt(actual[0]), /Use the read tool/);
  f.setResponder(async ({ agent }) => { assert.match(renderPrompt(await agent.compose()), /Installed DSH next role/); return 'next native reply'; });
  await f.runtime.chat({ id: 'installed-turn-two', text: 'second native input' }, () => {}, new AbortController().signal);
  const retryPrompts = [];
  f.setResponder(async ({ agent, input }) => {
    retryPrompts.push({ system: renderPrompt(await agent.compose()), content: input.content });
    if (retryPrompts.length === 1) throw new Error('interrupted before reply');
    return 'recovered reply';
  });
  await f.runtime.chat({ id: 'installed-retry-turn', text: '查看当前进度' }, () => {}, new AbortController().signal);
  await f.runtime.chat({ id: 'installed-retry-turn', retry: true }, () => {}, new AbortController().signal);
  assert.deepEqual(retryPrompts[1].content, retryPrompts[0].content);
  assert.doesNotMatch(retryPrompts[0].system, /先检查已有结果/);
  assert.match(retryPrompts[1].system, /先检查已有结果/);
  assert.match(retryPrompts[1].system, /只能核对组织状态，不能修改或启停部门/);
  assert.match(retryPrompts[1].system, /jarvis_org_inspect/);
  assert.doesNotMatch(retryPrompts[1].system, /jarvis_org_(manage|control)|confirmationToken/);
  assert.match(retryPrompts[0].system, /jarvis_org_manage/);
  assert.match(retryPrompts[0].system, /jarvis_org_control/);
  let reserved = false; const binding = f.runtime.store.sessionBinding();
  const manifest = { batchId: 'native-background-batch', deliveryId: 'native-background-delivery', generation: binding.generation, sessionId: binding.dshSessionId, events: [] };
  f.setService({ submit() {}, query() {}, ledger: { reserve: () => reserved ? null : (reserved = true, manifest), saveDelivery() {}, pendingCount: () => 0, deliveries: () => [] } });
  f.runtime.refreshGatewayTools();
  const backgroundEntered = Promise.withResolvers(), backgroundRelease = Promise.withResolvers(), background = [];
  f.runtime.gateway.delivery.inspect = async agent => { background.push(await agent.compose()); backgroundEntered.resolve(); await backgroundRelease.promise;
    background.push(await agent.compose()); return { admitted: true, pending: false, state: 'completed', assistantCommitted: true, assistantText: 'synthetic native feedback' }; };
  const expressing = f.runtime.gateway.kick(); await backgroundEntered.promise;
  try {
    await f.runtime.previewPrompts({ text: 'Background concurrent draft' }); await f.runtime.savePrompts({ revision: 2, text: 'Saved during native background' });
    assert.match(renderPrompt(await f.runtime.agent.compose()), /Installed DSH next role/);
  } finally { backgroundRelease.resolve(); await expressing; }
  assert.equal(renderPrompt(background[0]), renderPrompt(background[1])); assert.match(renderPrompt(background[0]), /后台任务反馈/);
  assert.match(renderPrompt(background[0]), /\["jarvis_work_query"\]/); assert.match(renderPrompt(background[0]), /Use the read tool/);
  assert.ok(actual[0].tools.some(tool => tool.name === 'jarvis_recent_reports_read'));
  assert.ok(!background[0].tools.some(tool => tool.name === 'jarvis_recent_reports_read'));
  assert.doesNotMatch(renderPrompt(background[0]), /jarvis_recent_reports_read/);
  for (const name of [orgInspectToolName, orgManageToolName, orgControlToolName]) {
    assert.ok(actual[0].tools.some(tool => tool.name === name));
    assert.ok(renderPrompt(actual[0]).includes(name));
    assert.ok(!background[0].tools.some(tool => tool.name === name));
    assert.ok(!renderPrompt(background[0]).includes(name));
  }
  const briefing = first.sections.find(section => section.name === '表达与汇报规范');
  for (const assembly of [actual[0], background[0]]) assert.ok(renderPrompt(assembly).includes(briefing.text));
  assert.doesNotMatch(renderPrompt(background[0]), /Background concurrent draft|Saved during native background|coding agent/);
  assert.match((await f.runtime.prompts()).effectiveText, /Saved during native background/);
});
