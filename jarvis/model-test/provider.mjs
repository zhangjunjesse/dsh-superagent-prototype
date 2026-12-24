// Prices in fen per million tokens. Use peak, uncached rates for the reservation
// and the local spending ceiling, never a provider invoice or an FX estimate.
const rates = new Map([['deepseek-flash', [200, 800]], ['deepseek-v4-pro', [900, 2700]]]);
export const models = [...rates.keys()];
const contextLimit = 1048576;
const maxOutput = 393216;
const key = /^[a-zA-Z0-9_.:-]{1,160}$/;
const allowed = new Set(['model', 'messages', 'max_tokens', 'temperature', 'top_p', 'tools', 'tool_choice',
  'thinking', 'response_format', 'stream', 'frequency_penalty', 'presence_penalty', 'stop', 'reasoning_effort']);
export const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const natural = n => Number.isSafeInteger(n) && n >= 0;
export class Block extends Error {
  constructor(code) { super(code); this.code = code; }
}
export const requireThat = (condition, code = 'denied') => { if (!condition) throw new Block(code); };
export function requestLimits(body, model) {
  requireThat(object(body) && rates.has(model) && body.model === model && Object.keys(body).every(k => allowed.has(k)) &&
    (body.stream === undefined || body.stream === false) && Buffer.byteLength(JSON.stringify(body)) <= 524288 &&
    Array.isArray(body.messages) && body.messages.length > 0 && body.messages.length <= 500 &&
    body.messages.every(message => object(message) && ['system', 'user', 'assistant', 'tool'].includes(message.role) &&
      (typeof message.content === 'string' || message.role === 'assistant' && Array.isArray(message.tool_calls) && message.content == null)) &&
    body.messages.some(m => m.role === 'user') &&
    (body.tools === undefined || Array.isArray(body.tools) && body.tools.every(t =>
      t?.type === 'function' && typeof t.function?.name === 'string' && key.test(t.function.name))) &&
    (body.max_tokens === undefined || natural(body.max_tokens) && body.max_tokens > 0 && body.max_tokens <= maxOutput), 'unsupported_request');
  const output = body.max_tokens ?? maxOutput;
  const [inputRate, outputRate] = rates.get(model);
  return { input: contextLimit, output, inputRate, outputRate, reserve: contextLimit * inputRate + output * outputRate };
}
export function receipt(result, model, limit, usageOnly = false) {
  const usage = result?.usage;
  requireThat(object(result) && result.model === model && typeof result.id === 'string' && key.test(result.id) &&
    (usageOnly || result.choices?.length === 1 && result.choices[0]?.message?.role === 'assistant') && object(usage) &&
    natural(usage.prompt_tokens) && usage.prompt_tokens > 0 && usage.prompt_tokens <= limit.input &&
    natural(usage.completion_tokens) && usage.completion_tokens <= limit.output &&
    usage.total_tokens === usage.prompt_tokens + usage.completion_tokens, 'unknown');
  return { id: result.id, input: usage.prompt_tokens, output: usage.completion_tokens,
    cost: usage.prompt_tokens * limit.inputRate + usage.completion_tokens * limit.outputRate };
}
