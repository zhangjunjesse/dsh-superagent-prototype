import { createHmac } from 'node:crypto';

export function forms(secret) {
  const choices = new Set([secret, JSON.stringify(secret).slice(1, -1)]);
  if (secret.length >= 6) {
    choices.add(encodeURIComponent(secret));
    choices.add(Buffer.from(secret).toString('base64'));
    choices.add(Buffer.from(secret).toString('base64url'));
  }
  // A file read may number individual lines or normalize CRLF.
  if (/[\n\r]/.test(secret)) {
    const normalized = secret.replace(/\r\n?/g, '\n');
    choices.add(normalized);
    choices.add(normalized.replace(/\n+$/, ''));
    for (const line of normalized.split('\n')) if (line.trim().length >= 8) choices.add(line);
  }
  return [...choices];
}

// A diagnostic file can outlive its credential and the application process.
// Keep only keyed fingerprints for retired values. No reversible secret,
// token prefix or provider account is written to the history.
export function retiredIndex(master, history) {
  const key = createHmac('sha256', master).update('jarvis-credential-filter-v1').digest();
  const tag = value => createHmac('sha256', key).update(value, 'utf16le').digest('base64');
  // Bucket candidate windows by the first and last code units. This is only
  // an index to avoid a MAC per substring. A full MAC always decides a match.
  const cache = new Map(), starts = new Map(), byUnit = new Array(65536);
  const bucket = unit => {
    if (!cache.has(unit)) cache.set(unit, createHmac('sha256', key).update('index:' + unit).digest().readUInt16BE());
    return cache.get(unit);
  };
  const index = (text, start, length) => bucket(text.charCodeAt(start)) * 65536 + bucket(text.charCodeAt(start + length - 1));
  for (const { length, hint, digest } of history) {
    if (!Number.isSafeInteger(length) || length < 1 || !Number.isSafeInteger(hint) ||
        hint < 0 || hint > 0xffffffff || typeof digest !== 'string') throw new Error('Invalid credential history');
    const first = hint >>> 16;
    if (!starts.has(first)) starts.set(first, []);
    starts.get(first).push({ length, last: hint & 0xffff, digest });
  }
  return {
    add(secret) {
      for (const value of forms(secret)) {
        const digest = tag(value);
        if (!history.some(item => item.digest === digest))
          history.push({ length: value.length, hint: index(value, 0, value.length), digest });
      }
    },
    matches(text, visit) {
      // Scan the content once, even after many rotations. Cache negative
      // lookups as well so long conversations don't pay per length per byte.
      if (!starts.size) return false;
      let found = false;
      for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i);
        let candidates = byUnit[unit];
        if (candidates === undefined) byUnit[unit] = candidates = starts.get(bucket(unit)) ?? null;
        if (!candidates) continue;
        for (const { length, last, digest } of candidates) {
          if (i + length <= text.length && bucket(text.charCodeAt(i + length - 1)) === last &&
              tag(text.slice(i, i + length)) === digest) {
            if (!visit) return true;
            visit(i, i + length);
            found = true;
          }
        }
      }
      return found;
    },
  };
}

// Both the last-mile check and history protection use the same credential
// revision. Record the furthest end per start to merge even overlapping hits
// without retaining any matching substrings or a list of all occurrences.
export function credentialFilter(values, retired) {
  const match = text => values.some(value => text.includes(value)) || Boolean(retired?.matches(text));
  function mask(text) {
    let ends;
    const visit = (start, end) => {
      ends ??= new Uint32Array(text.length);
      ends[start] = Math.max(ends[start], end);
    };
    for (const value of values) {
      if (!value) throw new Error('Invalid empty credential');
      for (let i = text.indexOf(value); i !== -1; i = text.indexOf(value, i + 1)) visit(i, i + value.length);
    }
    retired?.matches(text, visit);
    if (!ends) return text;
    const parts = [];
    let cursor = 0;
    for (let i = 0; i < ends.length; i++) {
      if (!ends[i]) continue;
      if (i >= cursor) parts.push(text.slice(cursor, i));
      cursor = Math.max(cursor, ends[i]);
    }
    parts.push(text.slice(cursor));
    // A short credential can itself occur in a marker or span its edge.
    for (const marker of ['[凭据已隐藏]', '〈已遮盖〉', '[redacted]', '…', '■']) {
      const masked = parts.join(marker);
      if (!match(masked)) return masked;
    }
    return text;
  }
  return { match, mask };
}

// A replacement is never a human submission. Follow only this plugin's
// single-node rewrites back to a completed input, never a compaction,
// a tool, a relay or a new in-progress message.
function priorInput(session, event, end) {
  while (event?.type === 'user/message' && event.data.source?.kind === 'jarvis-credential-history') {
    const op = event.surfaceOp;
    if (op?.op !== 'replace' || op.startSeq !== op.endSeq || op.startSeq >= event.seq ||
        event.sourceEventSeqs?.length !== 1 || event.sourceEventSeqs[0] !== op.startSeq) return false;
    event = session.eventAt(op.startSeq);
  }
  return event?.type === 'user/message' && event.surfaceOp === 'append' && event.seq < end &&
    event.data.source?.kind === 'user' && typeof event.data.source.rpcId === 'string' && !!event.data.source.rpcId;
}

export function protectUserHistory(session, filter, authorize) {
  const boundary = session.snapshotEvents().findLast(e => e.type === 'turn/start' || e.type === 'turn/end');
  if (boundary?.type !== 'turn/end') return 0;
  let count = 0;
  for (const seq of [...session.surface.nodes]) {
    const event = session.eventAt(seq);
    if (!priorInput(session, event, boundary.seq)) continue;
    const message = session.deriveEventMessage(event);
    if (message?.role !== 'user' || message.source?.kind !== event.data.source.kind || !Array.isArray(message.content)) continue;
    let changed = false;
    const content = message.content.map(part => {
      if (part?.type !== 'text' || typeof part.text !== 'string') return part;
      const text = filter.mask(part.text);
      if (text === part.text) return part;
      changed = true;
      return { ...part, text };
    });
    if (!changed) continue;
    const replacement = { id: 'jarvis-credential-history:' + seq, role: 'user', content, source: { kind: 'jarvis-credential-history' } };
    // If metadata, another block or the mask itself matches, leave this
    // message untouched. The final stream check will still refuse it.
    if (contains(messageData({ messages: [replacement] }), filter.match)) continue;
    authorize();
    session.append('user/message', replacement, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
    });
    count++;
  }
  return count;
}

// Only model-visible data is compared. Protocol keys (e.g. "model", "type"),
// request IDs, schemas and provider attributes are not program output.
export function contains(value, match, seen = new WeakSet()) {
  if (typeof value === 'string') return match(value);
  if (value === null || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  if (ArrayBuffer.isView(value)) return match(Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8'));
  if (Array.isArray(value)) return value.some(item => contains(item, match, seen));
  return Object.values(value).some(item => contains(item, match, seen));
}

// The detector is given a *copy* of model data. Remove only fixed wording
// supplied by the installed application, never a whole rendered prompt.
// Unknown sections and all edits to a built-in paragraph stay in the scan.
export function fixedFrames({ paragraphs, guidance, preparationSession }, daily = '') {
  const lines = new Set([...paragraphs, ...daily.split(/\r?\n/),
    'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.',
    'Use the read tool — not shell commands like cat — to inspect text files. Use offset and limit to continue reading large files.',
    guidance.file]);
  function system(text) {
    return text.split('\n').map(line => {
      if (lines.has(line)) return '';
      // The business process adds names, task IDs and tool lists to these
      // templates. Retain every interpolation for the same strict check.
      if (line.startsWith('你是"')) return line.replace(guidance.preparation, '\n')
        .replace(guidance.chat, '\n').replace(guidance.operations, '\n');
      if (line.startsWith(guidance.materials) && line.endsWith(guidance.catalog))
        return line.slice(guidance.materials.length, -guidance.catalog.length);
      return line;
    }).join('\n');
  }
  return { system, guidance, preparationSession };
}

function protocolValue(text, source, fixed) {
  if (!text.startsWith('{') && !text.startsWith('[')) return text;
  try {
    // Retain arbitrary field names as well as numeric literals without losing
    // precision. Only protocol framing is excluded, never a user's JSON input.
    const extra = [];
    const data = JSON.parse(text, function (key, value, context) {
      if (key && !Array.isArray(this) && key !== 'text' && key !== 'type') extra.push(key);
      if (typeof value === 'number') extra.push(context?.source ?? String(value));
      return value;
    });
    if (fixed && source === 'superjarvis-process' && (data?.assignment?.read || data?.card?.read)) {
      const { authority, reading, launch } = fixed.guidance;
      if (data.authority === authority) delete data.authority;
      if (data.reading === reading || data.reading === launch) delete data.reading;
      const readers = [data.source, data.card, data.assignment, ...(data.source_inputs ?? []),
        ...(data.ancestor_constraints ?? []).map(item => item.assignment)];
      for (const reader of readers) for (const field of [reader?.read, reader?.preferred])
        if (field?.tool === 'delegation_context_read') delete field.tool;
    }
    return [data, extra];
  } catch { return text; }
}

// DSH's file tool inserts a number before each line. Inspect the original
// contiguous lines as well as the rendered output, including on replay.
function joinedLines(lines) {
  const blocks = [];
  let block = [], previous;
  for (const { number, text } of lines) {
    // A second read often starts on the last line of the previous page.
    if (number === previous && text === block.at(-1)) continue;
    if (previous !== undefined && number !== previous + 1) {
      blocks.push(block.join('\n'));
      block = [];
    }
    block.push(text);
    previous = number;
  }
  if (block.length) blocks.push(block.join('\n'));
  return blocks;
}
export const protectedFeedback = '内容含受保护的凭据或当前无法核对，已阻止发送，请使用变量名和不含凭据的结果';

// Accept only the installed file tool's exact envelope. Preserve both the
// path and the unnumbered file contents, including on a paged session replay.
function readPage(text) {
  const rows = text.split('\n');
  if (!rows[0].startsWith('<path>') || !rows[0].endsWith('</path>') ||
      rows[1] !== '<type>file</type>' || rows[2] !== '<content>' || rows.at(-1) !== '</content>') return;
  const footer = rows.at(-2);
  if (!/^\((?:End of file - total \d+ lines|Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|Output capped\. Showing lines \d+-\d+\. Use offset=\d+ to continue\.)\)$/.test(footer)) return;
  if (rows.length > 5 && (rows.length < 7 || rows.at(-3) !== '')) return;
  const lines = [];
  for (const row of rows.slice(3, -3)) {
    const match = /^([1-9]\d*): ([\s\S]*)$/.exec(row);
    if (!match) return;
    const number = Number(match[1]);
    if (!Number.isSafeInteger(number) || (lines.length && lines.at(-1).number + 1 !== number)) return;
    lines.push({ number, text: match[2] });
  }
  return { path: rows[0].slice(6,-7), lines };
}

function projected(text, source, fixed, pages) {
  if (typeof text !== 'string') return text;
  if (source === 'system-prompt' && fixed) return fixed.system(text);
  if (source === 'runtime-context') return text.replace(/^Current runtime context\. This snapshot supersedes earlier runtime-context snapshots\.\n\n/, '');
  if ((source === 'tool' || source === 'read') && text.includes('<content>')) {
    const page = readPage(text);
    if (page) {
      if (pages) {
        if (!pages.has(page.path)) pages.set(page.path, []);
        for (const line of page.lines) pages.get(page.path).push(line);
      }
      return [source === 'read' ? page.path : text, joinedLines(page.lines)];
    }
    const lines = [];
    for (const match of text.matchAll(/^(\d+): (.*)$/gm)) lines.push({ number: Number(match[1]), text: match[2] });
    return [text, joinedLines(lines)];
  }
  if (['superjarvis-process', 'dsh-superagent', 'delegation_context_read', 'jarvis_credentials_list'].includes(source))
    return protocolValue(text, source, fixed);
  return text;
}

function contents(items, source, fixed, pages) {
  const project = text => projected(text, source, fixed, pages);
  if (!Array.isArray(items)) return project(items);
  return items.map(item => {
    if (item === null || typeof item !== 'object') return project(item);
    if (item.type === 'tool-call') return item.arguments;
    if (item.type === 'tool-addition' || item.type === 'tool-removal') return;
    const { type, text, ...payload } = item;
    return [project(text), payload];
  });
}

export function toolData(result, name) {
  const lines = name === 'read' && result?.value?.lines;
  return [result?.value, Array.isArray(lines) ? joinedLines(lines) : undefined,
    contents(result?.content, name), typeof result?.error === 'string' ? result.error : result?.error?.message,
    contents(result?.feedback), result?.additionalContexts];
}

function messageSource(message, fixed, calls) {
  const { role, source } = message;
  if (role === 'tool') return calls.get(message.toolCallId ?? source?.callId) ?? 'tool';
  if (role === 'system' && source?.kind === 'system-prompt') return source.kind;
  if (role !== 'user') return;
  if (source?.kind === 'runtime-context' || (source?.kind === 'dsh-superagent' && source.form === 'relay')) return source.kind;
  if (source?.kind === 'superjarvis-process' && source.role === 'jarvis' &&
      typeof source.sessionKey === 'string' && fixed?.preparationSession?.(source.sessionKey)) return source.kind;
}

export function messageData(options, fixed) {
  const calls = new Map(), pages = new Map();
  const data = (options.messages ?? []).map(message => {
    const content = message.content;
    if (message.role === 'assistant' && Array.isArray(content)) {
      for (const part of content) if (part?.type === 'tool-call' && part.id) calls.set(part.id, part.name);
    }
    if (message.role === 'tool' && Array.isArray(content) && content.length === 1 &&
        content[0]?.type === 'text' && content[0].text === protectedFeedback) return;
    return contents(content, messageSource(message, fixed, calls), fixed, pages);
  });
  const files = Array.from(pages.values(), lines => joinedLines(lines.sort((a, b) => a.number - b.number)));
  return [options.system, data, files];
}
