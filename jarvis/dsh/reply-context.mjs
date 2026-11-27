import { createHash } from 'node:crypto';
import { UserError } from '../config.mjs';

const identity = value => 'reply-' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
const matchesBinding = (turn, binding) => turn.conversationId === binding.conversationId && turn.generation === binding.generation
  && turn.dshSessionId === binding.dshSessionId;

/** A foreground question belongs to its actual accepted command, never a search candidate or model-selected work id. */
export function foregroundQuestion(turn, receipt, text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))
    throw new UserError('待用户决定的问题须为 1–2000 个字符');
  return { id: identity([turn.id, receipt.commandId, receipt.workRef, text]), kind: 'foreground', sourceTurnId: turn.id,
    workRef: receipt.workRef, commandId: receipt.commandId, text };
}

/** Presentation bookkeeping only. Task/question authority is freshly checked again at the submit boundary. */
export function pendingReplyContexts(turns, binding) {
  const presented = new Map(), coreByWork = new Map(), consumed = new Set();
  for (const turn of turns) {
    if (!matchesBinding(turn, binding)) continue;
    if (turn.source === 'user' && turn.cancelReplyContext === true) { presented.clear(); coreByWork.clear(); }
    for (const receipt of turn.gatewayReceipts ?? []) if (receipt.replyContextId && ['queued', 'replayed'].includes(receipt.status)) consumed.add(receipt.replyContextId);
    if (turn.status !== 'complete') continue;
    if (turn.source === 'gateway' && turn.role === 'assistant') for (const ref of turn.workRefs ?? []) {
      if (!ref.workRef || !ref.questionId) continue;
      const context = { id: identity([turn.id, ref.workRef, ref.questionId]), kind: 'core', sourceTurnId: turn.id,
        workRef: ref.workRef, questionId: ref.questionId, text: turn.assistant };
      const previous = coreByWork.get(ref.workRef); if (previous) presented.delete(previous);
      coreByWork.set(ref.workRef, context.id); presented.set(context.id, context);
    }
    if (turn.source === 'user') for (const context of turn.presentedQuestions ?? []) {
      const receipt = (turn.gatewayReceipts ?? []).find(row => row.commandId === context.commandId && row.workRef === context.workRef);
      if (context.kind !== 'foreground' || context.sourceTurnId !== turn.id || !receipt || !['queued', 'replayed'].includes(receipt.status)) continue;
      presented.set(context.id, context);
    }
  }
  return [...presented.values()].filter(context => !consumed.has(context.id));
}

/** The stored canonical question is visible even if a model omits it from its final prose. */
export function showForegroundQuestions(turn) {
  if (turn.status !== 'complete') return;
  for (const context of turn.presentedQuestions ?? []) if (!turn.assistant.includes(context.text))
    turn.assistant += (turn.assistant ? '\n\n' : '') + context.text;
}
