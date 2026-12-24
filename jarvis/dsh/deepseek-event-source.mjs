// Resolved by installDeepSeekStream from the installed provider's dependency tree.
import { EventSourceParserStream as NativeParser } from 'eventsource-parser/stream';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { normalizeDeepSeekFrame } from './deepseek-sse.mjs';

export class EventSourceParserStream {
  constructor(options) {
    const native = new NativeParser(options);
    this.writable = native.writable;
    this.readable = native.readable.pipeThrough(new TransformStream({
      transform(frame, controller) {
        const next = normalizeDeepSeekFrame(frame);
        if (next === null) throw new LlmError('DeepSeek Messages SSE error conflicts with event type', 'MALFORMED_RESPONSE');
        controller.enqueue(next);
      },
    }));
  }
}
