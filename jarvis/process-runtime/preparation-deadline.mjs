const originalPrefix = 'delegation:';
const retryPrefix = 'delegation-retry:';

export const preparationSession = key => key.startsWith(originalPrefix) || key.startsWith(retryPrefix);
export const confirmsPreparation = value => value?.prepared === true && Object.keys(value).length === 1;

export function preparationRequest({ role, sessionKey, requestId }) {
  if (role !== 'jarvis') return false;
  if (sessionKey.startsWith(originalPrefix)) {
    const id = sessionKey.slice(originalPrefix.length);
    return id.length > 0 && requestId === 'prepare:' + id;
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
  const { agent, binding, row } = active;
  if (agent.id !== binding.sessionId || agent.session.id !== binding.sessionId) return;
  const events = agent.session.snapshotEvents();
  const start = events.findLastIndex(event => event.type === 'turn/start');
  const turn = events[start]?.data.turn;
  if (!Number.isSafeInteger(turn) || turn < 0 || turn !== active.admittedTurn) return;
  const body = events.slice(start + 1), inputs = body.filter(event => event.type === 'user/message');
  if (inputs.filter(event => event.data.id === row.messageId).length !== 1 || !bridge.ownedInputs(active, inputs)) return;
  return { turn, body };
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
