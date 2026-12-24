// The rc.5 provider checks the outer SSE event name before classifying errors.
// Scope the compatibility layer to this exact build and its own parser import.
// Other providers and new DSH builds always get the native parser unchanged.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const knownAdapter = '21fedb71f8d9aafea73b35ee13bc73737a8271d7ffa261697d4208e8563196cb';
const parser = 'eventsource-parser/stream';
const bridge = new URL('./deepseek-event-source.mjs', import.meta.url).href;

export function installDeepSeekStream(dshPackage) {
  let file;
  try {
    const host = createRequire(join(dshPackage, 'package.json'));
    file = host.resolve('@deepseek-ai/dsh-llm-deepseek');
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') return;
    throw error;
  }
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== knownAdapter) return;
  const provider = pathToFileURL(file).href;
  return registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === bridge && (specifier === parser || specifier === '@deepseek-ai/dsh-llm')) {
        return next(specifier, { ...context, parentURL: provider });
      }
      if (specifier === parser) {
        if (context.parentURL === provider) return { url: bridge, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
}

const eventTypes = new Set(['message_start', 'content_block_start', 'content_block_delta',
  'content_block_stop', 'message_delta', 'message_stop', 'ping', 'error']);

export function normalizeDeepSeekFrame(frame) {
  let data;
  try { data = JSON.parse(frame.data); } catch { return frame; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return frame;
  // Some providers attach a top-level error to an otherwise valid block or
  // heartbeat. A successful native finish would discard this error silently.
  if (data.error != null && data.type !== undefined && data.type !== 'error') return null;
  // Never repair a contradiction between two named Messages events.
  if (frame.event !== undefined && !['message', 'ping', 'error'].includes(frame.event)) return frame;
  if (frame.event === 'ping' && Object.keys(data).length === 0) {
    return { ...frame, data: '{"type":"ping"}' };
  }
  // Explicit error envelopes must reach the installed adapter's providerError.
  // Never turn an error into an assistant message or a successful completion.
  if (frame.event !== 'ping' && data.type === undefined && data.error &&
    typeof data.error.message === 'string' && (typeof data.error.type === 'string' || typeof data.error.code === 'string')) {
    return { ...frame, event: 'error', data: JSON.stringify({ ...data, type: 'error' }) };
  }
  // "message" is the generic SSE envelope. The typed payload is authoritative
  // only there, and DSH must still validate every block and stream termination.
  if (frame.event === 'message' && eventTypes.has(data.type)) {
    return { ...frame, event: data.type };
  }
  return frame;
}
