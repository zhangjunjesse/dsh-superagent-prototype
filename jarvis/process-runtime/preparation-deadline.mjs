import { createHash } from 'node:crypto';

const originalPrefix = 'delegation:';
const retryPrefix = 'delegation-retry:';

export const preparationSession = key => key.startsWith(originalPrefix) || key.startsWith(retryPrefix);
export const confirmsPreparation = value => value?.prepared === true && Object.keys(value).length === 1;

// The original key identifies the Session only. Every subsequent preparation
// names its own delegation and must match the digest of this exact Session.
export function continuedDelegationId(sessionKey, requestId) {
  if (typeof sessionKey !== 'string' || !sessionKey.startsWith(originalPrefix) || sessionKey.length === originalPrefix.length ||
      sessionKey.length > 200 || sessionKey.includes('\0') || typeof requestId !== 'string' || !requestId.startsWith('prepare-next:') ||
      requestId.length > 200 || requestId.includes('\0')) return;
  const prefix = 'prepare-next:' + createHash('sha256').update(JSON.stringify(sessionKey)).digest('hex') + ':';
  const id = requestId.startsWith(prefix) && requestId.slice(prefix.length);
  if (id && id !== sessionKey.slice(originalPrefix.length)) return id;
}

export function preparationRequest({ role, sessionKey, requestId }) {
  if (role !== 'jarvis') return false;
  if (sessionKey.startsWith(originalPrefix)) {
    const id = sessionKey.slice(originalPrefix.length);
    return id.length > 0 && (requestId === 'prepare:' + id || !!continuedDelegationId(sessionKey, requestId));
  }
  const attempt = sessionKey.slice(retryPrefix.length);
  return sessionKey.startsWith(retryPrefix) && /^[a-f0-9]{64}$/.test(attempt) && requestId === 'prepare-retry:' + attempt;
}

export function validSavedDeadline(receipt, row, binding) {
  if (!receipt || row.state !== 'settled' || row.result.status !== 'failed' || binding?.blocked !== true || !preparationRequest(row) ||
      receipt.sessionKey !== row.sessionKey || receipt.requestId !== row.requestId || receipt.sessionId !== binding.sessionId ||
      !Number.isSafeInteger(receipt.turn) || receipt.turn < 0) return false;
  if (receipt.kind === 'empty') return Object.keys(receipt).length === 5;
  return receipt.kind === 'prepared' && Object.keys(receipt).length === 7 && typeof receipt.callId === 'string' && receipt.callId.length > 0 &&
    typeof receipt.summary === 'string' && receipt.summary.length > 0 && receipt.summary.length <= 2000 && receipt.summary.trim() === receipt.summary;
}

function ownedTurn(bridge, active) {
  const { agent, binding } = active;
  if (agent.id !== binding.sessionId || agent.session.id !== binding.sessionId) return;
  const events = agent.session.snapshotEvents();
  const start = events.findLastIndex(event => event.type === 'turn/start');
  const turn = events[start]?.data.turn;
  if (!Number.isSafeInteger(turn) || turn < 0 || turn !== active.admittedTurn) return;
  if (!bridge.ownedTurnInputs(active, events, start)) return;
  return { turn, body: events.slice(start + 1) };
}

function argumentSummary(call) {
  try { return JSON.parse(call.data.arguments).summary; } catch { return undefined; }
}

/** Only the native dispatch of this turn's logged call may identify a business save. */
export function preparationCall(bridge, active, execution, args) {
  if (!execution.callId || execution.rootCallId !== execution.callId || execution.parent) return;
  const own = ownedTurn(bridge, active);
  if (!own) return;
  const calls = own.body.filter(event => event.type === 'tool/call' && event.data.callId === execution.callId);
  if (calls.length !== 1) return;
  const [call] = calls;
  if (call.data.turn !== own.turn || call.data.name !== 'delegation_prepare' || argumentSummary(call) !== args.summary) return;
  return { sessionId: active.binding.sessionId, turn: own.turn, callId: execution.callId };
}

function linkedResult(body, call) {
  const results = body.filter(event => event.type === 'tool/result' && event.data.turn === call.data.turn &&
    event.data.step === call.data.step && event.data.message.toolCallId === call.data.callId);
  if (results.length !== 1) return;
  const [result] = results, message = result.data.message;
  if (result.seq <= call.seq || result.sourceEventSeqs?.length !== 1 || result.sourceEventSeqs[0] !== call.seq ||
      message.role !== 'tool' || message.source?.kind !== 'tool' || message.source.callId !== call.data.callId) return;
  return result;
}

/** A durable turn/end must name the host's own timeout. An earlier native cancel keeps its own cause. */
export function preparationDeadline(bridge, active) {
  const preparation = active.preparation;
  if (!preparation?.deadlineCause || !active.drainedTurn || active.externalStop || active.drainTimedOut || bridge.closed || bridge.capabilityHold?.frozen) return;
  const { agent, binding, input } = active;
  if (agent.status !== 'idle' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length ||
      [...bridge.invocations.values()].some(item => item.active.binding.sessionId === binding.sessionId)) return;
  bridge.rememberJobs(bridge.ctx);
  for (const jobs of bridge.jobRegistries) {
    if (jobs.list(binding.sessionId).some(job => job.owner === binding.sessionId && ['running', 'stopping'].includes(job.status))) return;
  }
  const own = ownedTurn(bridge, active);
  if (!own) return;
  const ends = own.body.filter(event => event.type === 'turn/end');
  const reason = ends[0]?.data.reason;
  if (ends.length !== 1 || ends[0].data.turn !== own.turn || reason?.kind !== 'aborted' ||
      reason.reason?.kind !== 'hook' || reason.reason.reason !== preparation.deadlineCause) return;
  const body = own.body.filter(event => event.seq < ends[0].seq);
  const calls = body.filter(event => event.type === 'tool/call' && event.data.name === 'delegation_prepare');
  const identity = { sessionKey: input.sessionKey, requestId: input.requestId, sessionId: binding.sessionId, turn: own.turn };
  if (preparation.attempts === 0) {
    // The loop can append skipped calls/results while aborting. No save callback was entered.
    const skipped = calls.every(call => {
      const result = linkedResult(body, call);
      return result?.data.message.isError === true && result.seq > preparation.cutoff &&
        (call.seq > preparation.cutoff || result.data.error?.code === 'ABORTED_BEFORE_DISPATCH');
    });
    if (skipped) return { kind: 'empty', ...identity };
    return;
  }
  const saved = preparation.lastSaved;
  if (!saved || preparation.successes !== preparation.attempts || saved.turn !== own.turn) return;
  const matching = calls.filter(call => call.data.callId === saved.callId);
  if (matching.length !== 1 || argumentSummary(matching[0])?.trim() !== saved.summary) return;
  const result = linkedResult(body, matching[0]), message = result?.data.message;
  if (!result || result.seq > preparation.cutoff || message.isError !== false || result.data.error ||
      message.content.length !== 1 || message.content[0].type !== 'text') return;
  try { if (!confirmsPreparation(JSON.parse(message.content[0].text))) return; } catch { return; }
  return { kind: 'prepared', ...identity, callId: saved.callId, summary: saved.summary };
}

function idleExcept(bridge, active, execution) {
  const { agent, binding } = active;
  if (active.externalStop || active.expired || active.cancelled || active.controller.signal.aborted ||
      bridge.closed || bridge.capabilityHold?.frozen || agent.inbox.nextTurn.length || agent.inbox.nextStep.length ||
      [...bridge.invocations].some(([other, item]) => other !== execution && item.active.binding.sessionId === binding.sessionId)) return false;
  bridge.rememberJobs(bridge.ctx);
  for (const jobs of bridge.jobRegistries) {
    if (jobs.list(binding.sessionId).some(job => job.owner === binding.sessionId && ['running', 'stopping'].includes(job.status))) return false;
  }
  return true;
}

// The authenticated business process reserves this frame (including for legacy
// free-text titles). Its digest binds the exact serialized card to this request.
// Never take a completeness claim from tool arguments, a summary or a prior turn.
function deliveredInline(active, body, message) {
  const { text, sessionKey, requestId } = active.input;
  if (text.length > 7800 || !text.startsWith('{"inlineCardComplete":true,') ||
      body.some(event => event.type === 'compaction/start' || event.data.source?.kind === 'compact-checkpoint' ||
        event.type === 'assistant/message' && event !== message)) return false;
  const input = body.find(event => event.type === 'user/message' && event.data.id === active.row.messageId);
  if (!input || input.seq >= message.seq || input.data.content?.length !== 1 ||
      input.data.content[0].type !== 'text' || input.data.content[0].text !== text) return false;
  let parsed;
  try { parsed = JSON.parse(text); } catch { return false; }
  const { inlineBinding, ...card } = parsed;
  if (card.inlineContextComplete !== true || card.card || !Array.isArray(card.ancestor_constraints) ||
      !Array.isArray(card.source_inputs ?? [])) return false;
  const full = item => typeof item?.text === 'string' && item.text.length === item.chars;
  return full(card.source) && full(card.assignment) && card.ancestor_constraints.every(link => full(link?.assignment)) &&
    (card.source_inputs ?? []).every(full) &&
    inlineBinding === createHash('sha256').update(JSON.stringify([sessionKey, requestId, card])).digest('hex');
}

/** Tool dispatch events alone omit later calls in the same step. Inspect the complete committed assistant message. */
export function concludePreparation(bridge, active, execution) {
  const { preparation, agent } = active;
  if (typeof execution.concludeTurn !== 'function' || execution.signal.aborted || agent.status !== 'running' ||
      preparation.attempts !== 1 || preparation.successes !== 1 || !idleExcept(bridge, active, execution)) return;
  const own = ownedTurn(bridge, active);
  if (!own || own.body.some(event => event.type === 'turn/end')) return;
  const calls = own.body.filter(event => event.type === 'tool/call');
  const call = calls.at(-1), message = own.body.findLast(event => event.type === 'assistant/message');
  if (!message || message.data.interrupted || !call || message.seq >= call.seq || call.data.callId !== execution.callId ||
      message.data.turn !== own.turn || message.data.step !== call.data.step || call.data.turn !== own.turn) return;
  const batch = message.data.message.content.filter(block => block.type === 'tool-call');
  if (batch.length !== 1 || batch[0].name !== 'delegation_prepare' || batch[0].id !== call.data.callId ||
      batch[0].arguments !== call.data.arguments || preparation.lastSaved.callId !== call.data.callId) return;
  // Only a complete, current delivery can skip the prior successful read requirement.
  if (calls.length === 1 && !deliveredInline(active, own.body, message)) return;
  if (!calls.slice(0, -1).every(read => {
    const result = linkedResult(own.body, read);
    return read.data.name === 'delegation_context_read' && result && result.seq < message.seq &&
      result.data.message.isError === false && !result.data.error;
  })) return;
  execution.concludeTurn();
  preparation.concluded = true;
}

/** A normal return after requesting conclusion must still contain the acknowledged, durable tool result. */
export function concludedPreparationValid(bridge, active) {
  const { agent, preparation } = active;
  if (agent.status !== 'idle' || !idleExcept(bridge, active)) return false;
  const own = ownedTurn(bridge, active);
  if (!own) return false;
  const end = own.body.filter(event => event.type === 'turn/end');
  const calls = own.body.filter(event => event.type === 'tool/call' && event.data.name === 'delegation_prepare');
  if (end.length !== 1 || end[0].data.turn !== own.turn || end[0].data.reason?.kind !== 'completed' ||
      calls.length !== 1 || calls[0].data.callId !== preparation.lastSaved.callId ||
      argumentSummary(calls[0])?.trim() !== preparation.lastSaved.summary) return false;
  const result = linkedResult(own.body, calls[0]), message = result?.data.message;
  if (!result || result.seq >= end[0].seq || own.body.some(event => event.seq > calls[0].seq &&
      ['user/message', 'assistant/message', 'tool/call'].includes(event.type)) || message.isError !== false || result.data.error ||
      message.content.length !== 1 || message.content[0].type !== 'text') return false;
  try { return confirmsPreparation(JSON.parse(message.content[0].text)); } catch { return false; }
}
