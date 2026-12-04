import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { JarvisRuntime } from './runtime.mjs';
import { available, nativeFixture } from '../process-runtime/native-host-fixture.mjs';

const original = '请整理承办部门需求和验收清单，可以写工单文档。联办时先列出只显示牵头部门或并列全部部门的影响，等我选择再定稿。';
const answer = '选只显示牵头部门，其他参与方不列在这个位置。';
const question = '联办时，A 只显示牵头部门便于找负责人，B 并列全部部门能看见参与方。请选择 A 或 B。';
const textOf = message => typeof message?.content === 'string' ? message.content : (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('');
function* reply(text) { yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }; yield { type: 'finish', reason: { kind: 'stop' } }; }
function* invoke(name, args) { const id = 'trusted-reply-' + randomUUID(), raw = JSON.stringify(args);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }; yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: raw };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: raw } }; yield { type: 'finish', reason: { kind: 'tool-calls' } }; }
function record(file, table, id) {
  assert.ok(['ticket','trigger','commands'].includes(table)); const db = new DatabaseSync(file, { readOnly: true });
  try { const row = db.prepare('SELECT value FROM ' + table + ' WHERE id=?').get(id); return row && JSON.parse(row.value); } finally { db.close(); }
}

for (const mode of ['foreground', 'core']) test('real Native and Core preserve trusted ' + mode + ' question/reply lineage through both delegation hops',
  { skip: !available, timeout: 55000 }, async t => {
  const directory = resolve('.artifacts/trusted-reply/native', mode + '-' + randomUUID()); mkdirSync(directory, { recursive: true });
  const save = (name, value) => writeFileSync(join(directory, name + '.json'), JSON.stringify(value, null, 2) + '\n');
  const trace = (kind, value) => appendFileSync(join(directory, 'public-tools.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind, ...value }) + '\n');
  const f = await nativeFixture(t, { managementOnly: true, realCapabilities: true, inherited: [], local: [], allowedTools: [] });
  const Manager = await f.managerClass(), ids = ['root', 'management', 'requirements'];
  const instances = ids.map((instanceId, index) => ({ instanceId, organizationName: instanceId, brainName: instanceId, maxWorkers: 1,
    model: f.config.model, workerTools: ['read', 'write'], stateDir: join(f.directory, 'organizations', instanceId, 'state'),
    workspace: join(f.directory, 'organizations', instanceId, 'work'), ...(index ? { parents: [ids[index - 1]] } : {}),
    ...(index < 2 ? { children: [ids[index + 1]] } : {}) }));
  const manager = new Manager(f.ctx, { rootDir: join(f.directory, 'organizations'), instances });
  const daily = new JarvisRuntime(f.ctx, { dataFile: join(f.directory, 'daily.sqlite'), workspace: f.config.workspace });
  daily.gateway.connectOrganization(manager, join(f.directory, 'daily-gateway.sqlite'));
  let participantsClosed = false;
  const closeParticipants = async () => { if (participantsClosed) return; participantsClosed = true; await daily.close(); await manager.close(); };
  f.beforeClose(closeParticipants);
  const stages = new Map(), workerStages = new Map(), routed = new Set(), errors = [];
  let workRef, originalReceipt, answerReceipt, leafRead, leafSourceProof, sourceInputRead, rootQuestionId, finished = false;
  const leaf = manager.instance('requirements'), coreFile = join(leaf.config.stateDir, 'orchestrator.sqlite');
  f.beforeClose(f.ctx.on('agent/error', ({ agent, error }) => { errors.push({ sessionId: agent.id, error: error.message }); trace('native-error', errors.at(-1)); }));
  const findAnswerInput = ticketId => {
    const ticket = record(coreFile, 'ticket', ticketId);
    for (const input of ticket?.inputs ?? []) if (input.kind === 'trigger') {
      const trigger = record(coreFile, 'trigger', input.triggerId); if (trigger?.text.includes(answer)) return trigger;
    }
  };
  f.setResponder(async function* (request) {
    const tools = (request.tools ?? []).map(tool => tool.name), dailySession = request.sessionId === daily.sessionId();
    const item = dailySession ? null : [...manager.instances.values()].find(owner => owner.native?.bindings.has(request.sessionId)
      || [...owner.bridge?.sessions.values() ?? []].some(binding => binding.agent?.id === request.sessionId || binding.sessionId === request.sessionId));
    assert.ok(dailySession || item); const instanceId = dailySession ? 'daily' : item.config.instanceId;
    const lastUser = [...request.messages].reverse().find(message => { if (message.role !== 'user') return false; const text = textOf(message);
      if (text === original || text === answer || text.includes('以下是后台已交办任务的反馈资料')) return true;
      try { const value = JSON.parse(text); return value.kind || value.ticket_id || value.parent_scope; } catch { return false; } });
    const text = textOf(lastUser), key = request.sessionId + ':' + text, step = stages.get(key) ?? 0; stages.set(key, step + 1);
    const lastTool = [...request.messages].reverse().find(message => message.role === 'tool');
    if (lastTool) trace('native-public-tool-result', { instanceId, sessionId: request.sessionId, callId: lastTool.source?.callId,
      isError: lastTool.isError ?? false, text: textOf(lastTool) });
    const call = function* (name, args) { trace('native-tool-choice', { instanceId, sessionId: request.sessionId, name, args }); yield* invoke(name, args); };
    if (dailySession) {
      if (text === original) {
        if (!step) return yield* call('jarvis_work_submit', { operation: 'new', request: { quote: original, summary: original,
          ...(mode === 'foreground' ? { question } : {}) } });
        originalReceipt = JSON.parse(textOf(lastTool)); assert.equal(originalReceipt.status, 'queued'); workRef = originalReceipt.workRef;
        return yield* reply(mode === 'foreground' ? '已交办，请作决定。' : '已交办，等待承办团队带回具体问题。');
      }
      if (text === answer) {
        if (!step) return yield* call('jarvis_work_query', { operation: 'get', workRef });
        if (step === 1) {
          const current = JSON.parse(textOf(lastTool));
          return yield* call('jarvis_work_submit', { operation: mode === 'core' ? 'answer' : 'append', targetToken: current.targetToken,
            ...(mode === 'core' ? { questionToken: current.question.id } : {}), request: { quote: answer, summary: answer } });
        }
        answerReceipt = JSON.parse(textOf(lastTool)); assert.equal(answerReceipt.status, 'queued'); return yield* reply('已把本次选择传回原事项。');
      }
      return yield* reply(text.includes('类型 question') ? question : '已核对原事项的实际进展。');
    }
    let card; try { card = JSON.parse(text); } catch { return yield* reply('保留原通知。'); }
    if (tools.includes('delegation_prepare')) {
      const ancestors = card.ancestor_constraints ?? [];
      if (!step) return yield* call('delegation_context_read', { section: 'source', offset: 0 });
      if (step <= ancestors.length) return yield* call('delegation_context_read', { section: 'ancestor_assignment', ancestorIndex: step - 1, offset: 0 });
      if (step === ancestors.length + 1) return yield* call('delegation_prepare', { summary: original });
      return yield* reply('保留原始人工授权及所有上级限制。');
    }
    if (tools.includes('orchestrator_route')) {
      if (card.kind === 'candidate' && !routed.has(card.trigger_id)) {
        routed.add(card.trigger_id); const target = instanceId === 'root' ? 'management' : instanceId === 'management' ? 'requirements' : undefined;
        if (card.dispatch && card.dispatch.operation !== 'new') return yield* call('orchestrator_route', { decisions: [{
          kind: card.dispatch.operation === 'stop' ? 'stop' : 'attach', trigger_id: card.trigger_id, ticket_id: card.dispatch.target_ticket_id,
        }] });
        return yield* call('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id, title: original,
          worktree_name: 'trusted-native-reply', acknowledgement: '按原文处理。', ...(target ? { target_instance_id: target } : {}) }] });
      }
      if (card.kind === 'result_review') {
        if (!leafRead) return yield* reply('这份阻塞回报仍在等原用户决定，保留原单并等待下级读取实际回复。');
        const resources = [card.read, card.original_request, card.original_assignment, card.inputs, card.history];
        if (step < resources.length) return yield* call('orchestrator_read', { resource: resources[step], offset: 0, limit: 8000 });
        if (step === resources.length) { assert.ok(leafRead?.includes(answer)); return yield* call('orchestrator_result_review', {
          ticket_id: card.ticket_id, assignment_id: card.assignment_id, review_id: card.review_id,
          decision: { kind: 'accept', summary: '原人工选择已经真实下传；需求部通过正常上下文读取原文并登记了同单成果。' } }); }
      }
      return yield* reply('保持原事项和待答问题。');
    }
    assert.equal(instanceId, 'requirements');
    const ticketId = request.sessionId.slice('worker-'.length), workerStep = workerStages.get(ticketId) ?? 0;
    if (!workerStep) {
      workerStages.set(ticketId, 1); return yield* call('orchestrator_report', { state: mode === 'core' ? 'blocked' : 'progress',
        summary: '按原要求等待用户决定后定稿。', ...(mode === 'core' ? { human_action: question } : {}) });
    }
    const actualInput = findAnswerInput(ticketId);
    if (!actualInput) return yield* reply('等待原用户决定，未自行定稿。');
    if (workerStep === 1) { workerStages.set(ticketId, 2); return yield* call('orchestrator_read', { resource: 'trigger/' + actualInput.id, offset: 0, limit: 8000 }); }
    if (workerStep === 2) {
      const trigger = JSON.parse(textOf(lastTool)); assert.equal(trigger.human, false);
      const input = trigger.delegation?.source_inputs?.find(input => input.origin?.userMessageId === mode + '-frozen-native-answer');
      assert.ok(input, 'The normal Worker read must expose the actual user source, not only machine text');
      sourceInputRead = input.read; workerStages.set(ticketId, 3);
      return yield* call('orchestrator_read', { resource: sourceInputRead, offset: 0, limit: 8000 });
    }
    if (workerStep === 3) {
      leafSourceProof = JSON.parse(textOf(lastTool)); leafRead = leafSourceProof.text;
      assert.equal(leafRead, answer); assert.equal(leafSourceProof.source_input.human, true);
      assert.equal(leafSourceProof.source_input.origin_instance_id, 'root');
      assert.equal(leafSourceProof.source_input.origin.userMessageId, mode + '-frozen-native-answer');
      assert.equal(leafSourceProof.source_input.origin.generation, daily.store.turn(mode + '-frozen-native-answer').generation);
      assert.equal(leafSourceProof.source_input.origin.sessionId, daily.sessionId()); workerStages.set(ticketId, 4);
      return yield* call('write', { file_path: 'requirements.md', content: '# 需求与验收\n\n' + answer + '\n甲牵头、乙参与时，此处只显示甲。\n' });
    }
    if (workerStep === 4) { workerStages.set(ticketId, 5); return yield* call('orchestrator_report', { state: 'ready',
      summary: '已读取本单原人工决定并按只显示牵头部门定稿。', artifacts: [{ path: 'requirements.md', title: '原决定定稿' }] }); }
    return yield* reply('原单成果已回报。');
  });
  const until = async (predicate, label) => {
    const deadline = Date.now() + 16000;
    while (Date.now() < deadline) {
      const unexpected = errors.find(row => row.error !== 'Ticket ended; new work needs a new authorized ticket'); if (unexpected) throw new Error(unexpected.error);
      if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Missing actual Native checkpoint: ' + label);
  };
  try {
    for (const id of ids) await manager.start(id); await daily.ready();
    await daily.chat({ id: mode + '-original-native-user', text: original }, () => {}, new AbortController().signal);
    await until(async () => (await manager.state('requirements')).tickets[0]?.assignments[0]?.report, 'leaf waiting');
    if (mode === 'core') {
      await until(() => daily.store.turns().some(turn => turn.source === 'gateway' && turn.workRefs?.some(ref => ref.workRef === workRef && ref.questionId)), 'leaf question actually projected in original chat');
      rootQuestionId = (await daily.gateway.service().query({ operation: 'get', workRef })).question.id;
    } else {
      assert.ok(daily.store.turn(mode + '-original-native-user').assistant.includes(question));
      assert.equal((await daily.gateway.service().query({ operation: 'get', workRef })).question, undefined);
    }
    const before = await Promise.all(ids.map(id => manager.state(id))); save('before-answer', { mode, workRef, states: before, turns: daily.store.turns() });
    await daily.chat({ id: mode + '-frozen-native-answer', text: answer }, () => {}, new AbortController().signal);
    assert.equal(answerReceipt.status, 'queued');
    await until(async () => (await manager.state('root')).tickets[0]?.ended?.outcome === 'completed', 'same original chain completed');
    const states = await Promise.all(ids.map(id => manager.state(id)));
    for (const state of states) { assert.equal(state.tickets.length, 1); assert.equal(state.tickets[0].ended.outcome, 'completed'); }
    const command = record(join(manager.instance('root').config.stateDir, 'jarvis-gateway.sqlite'), 'commands', answerReceipt.commandId);
    assert.equal(command.origin.source, 'user'); assert.equal(command.origin.text, answer); assert.equal(command.origin.selectedWorkRef, workRef);
    assert.equal(command.origin.userMessageId, mode + '-frozen-native-answer');
    assert.equal(command.origin.generation, daily.store.turn(mode + '-frozen-native-answer').generation);
    assert.equal(command.origin.sessionId, daily.sessionId());
    assert.equal(command.questionId, mode === 'core' ? rootQuestionId : undefined);
    const output = readFileSync(join(states[2].tickets[0].execution.directory, 'requirements.md'), 'utf8'); assert.ok(output.includes(answer));
    save('evidence', { mode, original, answer, question, originalReceipt, answerReceipt, command, states,
      originalConversationTurns: daily.store.turns(), actualLeafNativeRead: leafRead, actualLeafSourceProof: leafSourceProof, sourceInputRead, output, errors,
      realDshAgentLoop: true, realCoreAndBothIpcDelegationHops: true, directDatabaseBusinessWrites: 0,
      controlledAdapterCalls: f.modelCalls.length, externalModelRequests: 0, productionContacted: false });
    finished = true;
  } catch (error) {
    save('failure', { mode, error: error.stack, errors, turns: daily.store.turns(), states: await Promise.all(ids.map(id => manager.state(id).catch(error => ({ id, error: error.message })))) });
    throw error;
  } finally {
    await closeParticipants(); save('closed', { at: new Date().toISOString(), mode, finished, lifecycle: manager.status(), productionSignalSent: false });
    t.diagnostic('Durable trusted reply evidence: ' + directory);
  }
});
