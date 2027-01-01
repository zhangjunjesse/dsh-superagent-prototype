/** Sanitize before any value reaches the durable index, including embedded JSON and command text. */
const secretKey = /^(?:authorization|proxyauthorization|cookie|setcookie|password|passwd|pwd|pin|secret|clientsecret|privatekey|credential|credentials|encryptedkey|apikey|accesstoken|refreshtoken|authtoken|targettoken|questiontoken|(?:gh|github)(?:enterprise)?token|token|csrf|xjarviscsrf|connectionstring)$/i;
const normalizedKey = key => String(key).replace(/^(?:process\.)?env\./i, '').replace(/[^a-z0-9]/gi, '');
const privateName = /(?:(?:feishu|lark)[_.-]?)?(?:app[_.-]?(?:secret|ticket)|encrypt[_.-]?key|verification[_.-]?token|(?:tenant|app|user)[_.-]?access[_.-]?token|token|secret)|dsh-auth-[\w-]+|x-jarvis-csrf|authorization|proxy-authorization|cookie|set-cookie/;
const privateField = new RegExp('\\b(?:' + privateName.source + ')$', 'i');
export const sensitiveName = name => privateField.test(name) || secretKey.test(normalizedKey(name)) || /^(?:(?:process\.)?env\.)?[a-z_][a-z0-9_]*_(?:token|secret|password|key)$/i.test(name) ||
  /(?:password|secret|credential)/i.test(name) || /modelkey$/i.test(normalizedKey(name)) ||
  /(?:api|auth|access|refresh|session|private|csrf).*?(?:key|token)(?:id)?$/i.test(normalizedKey(name));
const field = /\b(dsh-auth-[\w-]+|[a-z_][a-z0-9_.-]{0,127})(\\*["'])?[^\S\r\n]*([:=]|$)[^\S\r\n]*|\b((?:Basic|Bearer)[ \t]+)(?=(\\*["']))/gi;
const scheme = /(?:Basic|Bearer)(?:[ \t]+|$)/iy;

const nextAssignment = /(?:\$env:|export[ \t]+)?(["']?)([a-z_][a-z0-9_.-]{0,127})\1\s*[:=][ \t]*(\d+(?=\s|$))?/iy;
const assignmentValue = /[^\s,;}&\]]+/y;
const structured = /(?:\\*["']|[\[{])/y;
const mask = '[REDACTED]';
const placeholder = /(\\*["'])?(?:<REDACTED>|\[REDACTED(?: AUTHORIZATION| JWT| PRIVATE KEY)?\])\1(?=$|[\s,;}\]&。！？：，])/y;
const rawHeader = /\b(?:set-cookie|cookie|proxy-authorization|authorization)$/i;
const jsonScalar = /(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=$|[\s,}\]])/y;
const simpleScalar = /[^\s,;=}&\]]+(?=\s*[,}\]])/y;

// Only recognize complete cleanup clauses joined by recoverInterruptedUpdate.
// Punctuation inside a header never authorizes emitting arbitrary text. Any
// attached assignment must itself be a field the normal scanner will mask.
const cleanupStep = / (?:未能正常停止服务。|恢复清理未完成。|无法记录恢复进度。|无法读取服务记录。|未能停止新服务。|(?:停止服务前，)?无法核实写入数据的进程，请检查运行记录。)/g;
// Match the whole reason. Only the launcher's bounded PID notation and
// exact port-conflict sentence may introduce ASCII into diagnostic prose.
const cleanupReason = /^(?:\p{Script=Han}+(?:(?:[，、]|（PID [0-9]{1,10}）)\p{Script=Han}+)*。)+$/u;
const portConflictReason = /^[0-9]{1,5} 端口被非 SuperJarvis 进程占用，已拒绝停止外部进程。$/;
const cleanupDetail = /^(?:(?:start|stop|restore|rollback)[ \t]+)?([a-zA-Z_][\w.-]{0,127})=(?:<REDACTED>|\[REDACTED\]|[\w.+/-]+)$/;
function cleanupBoundary(text, folded = false) {
  cleanupStep.lastIndex = 0;
  let step = cleanupStep.exec(text);
  if (!step) return -1;
  const boundary = step.index;
  const before = text.slice(0, boundary).trim();
  if (/[;,=]/.test(before)) return -1;
  if (folded && before) {
    placeholder.lastIndex = 0;
    if (!placeholder.test(before) || placeholder.lastIndex !== before.length) return -1;
  }
  while (step) {
    const start = cleanupStep.lastIndex;
    step = cleanupStep.exec(text);
    const detail = text.slice(start, step?.index);
    if (!detail || cleanupReason.test(detail) || portConflictReason.test(detail)) continue;
    const assignment = cleanupDetail.exec(detail);
    if (!assignment || !sensitiveName(assignment[1])) return -1;
  }
  return boundary;
}

function scalarValueEnd(text, start, header, jsonKey) {
  // A quoted key can introduce either a JSON value or a raw Cookie pair.
  // Only a delimited scalar may end early in the latter case.
  const patterns = !header ? [assignmentValue] : jsonKey ? [jsonScalar, simpleScalar] : [];
  for (const pattern of patterns) {
    pattern.lastIndex = start;
    if (pattern.test(text)) return pattern.lastIndex;
  }
}

// A stream can end a line inside an embedded value. Track only delimiters so
// direct redaction and streaming agree without buffering the credential.
function structuredValueScanner() {
  const closing = [];
  let quote = '', delimiter = '', shell = false, credential = false;
  return {
    get active() { return !!quote || closing.length > 0; },
    get inContainer() { return closing.length > 0; },
    reset() { quote = delimiter = ''; closing.length = 0; },
    // A shell word can alternate between literal text and quoted fragments
    // in any order. Only unquoted separators end the assignment.
    wordEnd(text, start) {
      let end = start;
      while (end < text.length) {
        if (this.active || /["']/.test(text[end])) {
          end = this.scan(text, end);
        } else if (/[\s,;|&}\]]/.test(text[end])) break;
        else end += text[end] === '\\' && end + 1 < text.length ? 2 : 1;
      }
      return end;
    },
    scan(text, start, jsonKey = false, standalone = false) {
      structured.lastIndex = start;
      if (!this.active && !structured.test(text)) return;
      let slashes = 0;
      for (let i = start; i < text.length; ++i) {
        const ch = text[i];
        if (ch === '\\') { slashes++; continue; }
        if (quote) {
          // In stringified JSON, \" delimits a string and \\\" escapes a quote.
          const width = delimiter.length;
          if (shell && ch === '`' && slashes % (2 * width) === 0) {
            // PowerShell permits both a backtick escape and a doubled quote.
            if (text.startsWith(delimiter, i + 1)) i += width;
            else if (text[i + 1] === '`') i++;
          } else if (ch === quote && (slashes + 1) % (2 * width) === width) {
            if (text.startsWith(delimiter, i + 1)) i += width;
            // A standalone Basic/Bearer value ends at a delimited quote.
            // A shell assignment, in contrast, may join adjacent fragments.
            else if (!credential || i + 1 === text.length || /[\s,;|&)}\]]/.test(text[i + 1])) quote = delimiter = '';
          }
        } else if (ch === '"' || ch === "'") {
          quote = ch;
          delimiter = '\\'.repeat(slashes) + ch;
          // Backticks in JSON are literal, including just before the closing quote.
          shell = !jsonKey && !closing.length;
          credential = standalone && !closing.length;
        } else if (ch === '[' || ch === '{') closing.push(ch === '[' ? ']' : '}');
        else if (ch === closing.at(-1)) closing.pop();
        if (!this.active) return i + 1;
        slashes = 0;
      }
      return text.length;
    },
  };
}

// Keep the option, never the shell word. Quoted fragments and escaped spaces
// may be part of the same argument. An unterminated quote must not leak its tail.
const keychainAdd = /\badd-(?:generic|internet)-password\b/i;
const passwordFlag = /^(?:-(?:password|token|secret)|--(?:password|passwd|token|(?:api|private)-key|(?:access|auth)-token|(?:client-)?secret))$/i;
const shellSeparator = /[;&|\r\n]/;
function shellWordEnd(text,start) {
  let quote = '';
  for (let i=start; i<text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && quote !== "'") { i++; continue; }
    if (quote) { if (ch === quote) quote = ''; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (/[\s;&|]/.test(ch)) return i;
  }
  return text.length;
}

// Shell quoting may split a single option into several adjacent fragments.
// Normalize only for comparison and retain the spelling of the option in logs.
function secretOption(word,keychain) {
  const equal = word.indexOf('=');
  const flag = (equal < 0 ? word : word.slice(0,equal)).replace(/["']/g,'');
  if (passwordFlag.test(flag) || (keychain && flag === '-w')) {
    if (equal < 0 || equal === word.length-1) return { next:true };
    return { masked:word.slice(0,equal+1)+'[REDACTED]' };
  }
  if (keychain && flag.startsWith('-w')) return { masked:'-w[REDACTED]' };
}
function redactCommand(text) {
  if (!text.includes('-') || (!keychainAdd.test(text) && !/-(?:[-"'pts])/i.test(text))) return text;
  const parts = [];
  let cursor = 0, keychain = false, maskNext = false;
  for (let start=0; start<text.length;) {
    const ch = text[start];
    if (shellSeparator.test(ch)) { keychain = maskNext = false; start++; continue; }
    if (/\s/.test(ch)) { start++; continue; }
    if (ch === '\\' && /[\r\n]/.test(text[start+1])) {
      start += text[start+1] === '\r' && text[start+2] === '\n' ? 3 : 2;
      continue;
    }
    const end = shellWordEnd(text,start), word = text.slice(start,end);
    let masked;
    if (maskNext) {
      masked = '[REDACTED]';
      maskNext = false;
    } else {
      const option = secretOption(word,keychain);
      maskNext = !!option?.next;
      masked = option?.masked;
      const quoted = !option && /\s/.test(word) && /^(?:[a-zA-Z_]\w*=)?(["'])/.exec(word);
      if (quoted && word.at(-1) === quoted[1]) {
        // Strip both delimiters on every recursion, preserving any assignment prefix.
        const inner = word.slice(quoted[0].length,-1), clean = redactCommand(inner);
        if (inner !== clean) masked = quoted[0]+clean+quoted[1];
      } else if (keychainAdd.test(word)) keychain = true;
    }
    if (masked) {
      parts.push(text.slice(cursor,start),masked);
      cursor = end;
    }
    start = end;
  }
  return cursor ? parts.join('') + text.slice(cursor) : text;
}

// One scanner per stream. An archive record uses a fresh scanner. Only
// the header kind and delimiters survive a line break, never the value.
export function assignmentFilter({ markPending = false } = {}) {
  const scanner = structuredValueScanner();
  let pending = '', folded = false, jsonKey = false, header = false, assignment = false;
  function filter(line) {
    if (/^[ \t]+at (?:.* \()?(?:file:|node:|\/|[a-z]:\\).+:\d+:\d+\)?$/i.test(line)) {
      folded = false;
      pending = '';
      scanner.reset();
    }
    let separator;
    if (pending === 'separator') {
      if (!line.trim()) return line;
      separator = /^\s*[:=]\s*/.exec(line);
      assignment = separator?.[0].trim() === '=';
      jsonKey &&= separator?.[0].trim() === ':';
      header &&= separator?.[0].trim() === ':';
      pending = separator ? 'value' : '';
    }
    // A blank shell assignment must not consume the next diagnostic or
    // credential. Cookies, by contrast, can start with a name=value pair.
    if (pending === 'value' && !header) {
      nextAssignment.lastIndex = line.search(/\S|$/);
      const next = nextAssignment.exec(line);
      if (next && (sensitiveName(next[2]) || next[3] !== undefined)) pending = '';
    }
    let continuation = pending || scanner.active;
    folded &&= !!continuation || /^[ \t]/.test(line);
    let prefix = '', cursor = 0, match;
    // A permitted cleanup clause only releases this line, never the next
    // indented line of a potentially folded header.
    let hidden = folded && (continuation || cleanupBoundary(line, true) < 0) ? mask : undefined;
    // Only inspect surrounding quotes for ambiguous standalone schemes.
    // Each prior string is visited at most once, using the value scanner's
    // escape rules. A completed earlier label cannot close this value.
    // A contraction or possessive such as can't or users' cannot open a string.
    const quotes = /\\*(?:"|(?<![\p{L}\p{N}_])')/gu;
    let context, prose;
    function closesMessage(start, delimiter) {
      // Preserve offsets, but keep contractions out of the quote grammar.
      // Never apply this transformation to shell assignments or JSON fields.
      prose ??= line.replace(/(?<=[\p{L}\p{N}_])'(?=[\p{L}\p{N}_])/gu, '’');
      context ??= structuredValueScanner();
      // Never reinterpret a consumed credential as part of the prose.
      quotes.lastIndex = Math.max(cursor, quotes.lastIndex);
      let opening;
      while ((opening = quotes.exec(prose))) {
        if (opening.index >= start) {
          quotes.lastIndex = opening.index;
          return false;
        }
        quotes.lastIndex = context.scan(prose, opening.index, true);
        if (quotes.lastIndex > start) return !context.active && quotes.lastIndex === start + delimiter.length;
      }
      return false;
    }
    pending = '';
    field.lastIndex = 0;
    while (continuation || (match = field.exec(line))) {
      const standalone = match?.[4];
      if (match && !standalone && !sensitiveName(match[1])) continue;
      let start = continuation ? separator?.[0].length ?? line.search(/\S|$/) : field.lastIndex;
      // In a message ending in "Missing Bearer ", the quote closes the
      // enclosing text. It does not introduce a quoted credential.
      if (standalone && closesMessage(start, match[5])) continue;
      continuation = false;
      prefix += line.slice(cursor, standalone ? match.index : start);
      if (match) {
        assignment = match[3] === '=';
        header = !standalone && match[3] === ':' && rawHeader.test(match[1]);
        jsonKey = !!match[2] && match[3] !== '=';
        if (!standalone && !match[3]) {
          header = rawHeader.test(match[1]);
          pending = 'separator';
          return hidden ?? prefix;
        }
      }
      scheme.lastIndex = start;
      const withScheme = !scanner.active && scheme.test(line);
      if (withScheme) start = scheme.lastIndex;
      if (start === line.length) {
        pending = 'value';
        return hidden ?? prefix + (markPending ? mask : '');
      }
      // A rendered marker isn't an array. It can be just the first item
      // of a partially sanitized header, followed by more credentials.
      placeholder.lastIndex = start;
      const marked = !scanner.active && placeholder.test(line);
      const container = scanner.active ? scanner.inContainer : !marked && (line[start] === '[' || line[start] === '{');
      let end;
      if (marked) end = placeholder.lastIndex;
      else if (assignment && !container && !withScheme && line[start] !== '\\') end = scanner.wordEnd(line, start);
      else end = scanner.scan(line, start, jsonKey, !!standalone || withScheme);
      if (end === undefined) end = scalarValueEnd(line, start, header, jsonKey);
      if (header) {
        const rest = end === undefined ? '' : line.slice(end);
        const raw = !jsonKey && (!container || withScheme);
        // A quoted header name alone does not make a bare mask a closed
        // JSON field. Without a delimiter the next line can still be folded.
        const markerContinuation = marked && !/^[ \t]*[,}\]]/.test(rest);
        const morePairs = !scanner.active && /^\s*(?:;|,\s*[\w.-]+=)/.test(rest);
        if (raw || markerContinuation || end === undefined || morePairs) {
          folded = true;
          const diagnostic = marked ? cleanupBoundary(rest) : -1;
          if (diagnostic >= 0) {
            // Discard any residual credential before the sentence and scan
            // the sentence itself for independent sensitive assignments.
            end += diagnostic;
          } else {
            hidden ??= prefix + mask;
          }
        }
      }
      if (end !== undefined) {
        cursor = end;
        prefix += mask;
        field.lastIndex = cursor;
      } else cursor = start;
    }
    return hidden ?? prefix + line.slice(cursor);
  }
  return { filter, get active() { return scanner.active || !!pending || folded; } };
}

export function redactText(value) {
  let text = String(value);
  if (/^\s*[\[{]/.test(text)) {
    try { return JSON.stringify(redact(JSON.parse(text))); } catch { /* Embedded fragments are handled below. */ }
  }
  return redactLogText(text, assignmentFilter());
}

export function redactLogText(text, values) {
  // Do not rewrite Bearer words inside an escaped string before finding
  // its closing quote and the end of its containing array or object.
  text = text.replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]');
  text = redactCommand(text).replace(/[^\r\n\u2028\u2029]+/g, values.filter);
  text = text.replace(/\b(?:Basic|Bearer)\s+(?!\\*["'])[^\s"'<>;,}\]]+/gi, '[REDACTED AUTHORIZATION]');
  text = text.replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED JWT]');
  text = text.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@');
  text = text.replace(/([?&])([^=&\s]+)=([^&#\s"'<>]*)/g, (all, separator, name) => {
    let decoded = name; try { decoded = decodeURIComponent(name); } catch { /* Keep literal malformed names. */ }
    return sensitiveName(decoded) ? `${separator}${name}=[REDACTED]` : all;
  });
  return text;
}

export function redact(value, ancestors = new Set()) {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'bigint') return String(value);
  if (value === undefined) return null;
  if (typeof value !== 'object') return String(value);
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      let keychain = false, maskNext = false;
      return value.map(item => {
        if (maskNext) { maskNext = false; return '[REDACTED]'; }
        if (typeof item === 'string') {
          if (/^(?:&&?|\|\|?|;|\r?\n)$/.test(item)) keychain = false;
          if (keychainAdd.test(item) && !/\s/.test(item)) keychain = true;
          const option = secretOption(item,keychain);
          if (option?.masked) return option.masked;
          maskNext = !!option?.next;
        }
        return redact(item, ancestors);
      });
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      sensitiveName(key) ? '[REDACTED]' : redact(item, ancestors)]));
  } finally { ancestors.delete(value); }
}
