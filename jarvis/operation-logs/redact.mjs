/** Sanitize before any value reaches the durable index, including embedded JSON and command text. */
const secretKey = /^(?:authorization|proxyauthorization|cookie|setcookie|password|passwd|pwd|pin|secret|clientsecret|privatekey|credential|credentials|encryptedkey|apikey|accesstoken|refreshtoken|authtoken|targettoken|questiontoken|(?:gh|github)(?:enterprise)?token|token|csrf|xjarviscsrf|connectionstring)$/i;
const normalizedKey = key => String(key).replace(/^(?:process\.)?env\./i, '').replace(/[^a-z0-9]/gi, '');
const sensitiveName = name => secretKey.test(normalizedKey(name)) || /^(?:(?:process\.)?env\.)?[a-z_][a-z0-9_]*_(?:token|secret|password|key)$/i.test(name) ||
  /(?:password|secret|credential)/i.test(name) || /modelkey$/i.test(normalizedKey(name)) ||
  /(?:api|auth|access|refresh|session|private|csrf).*?(?:key|token)(?:id)?$/i.test(normalizedKey(name));
const textAssignment = /(?<![a-z0-9_.-])(["']?)([a-z_][a-z0-9_.-]{0,127})\1\s*[:=](\s*)/gi;
const nextAssignment = /(?:\$env:|export[ \t]+)?(["']?)([a-z_][a-z0-9_.-]{0,127})\1\s*[:=][ \t]*(\d+(?=\s|$))?/iy;
// PowerShell escapes quotes by doubling them or using a backtick, including line continuations.
const assignmentValue = /"(?:[^"\\`]|[\\`][\s\S]|"")*"|'(?:[^'\\]|\\[\s\S]|'')*'|[^\s,;}&\]]+/y;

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

function redactAssignments(text) {
  const parts=[];let cursor=0;
  for(const match of text.matchAll(textAssignment)) {
    if(!sensitiveName(match[2])||match.index<cursor)continue;
    const start = match.index + match[0].length;
    if (/[\r\n\u2028\u2029]/.test(match[3])) {
      // A blank value must not consume the next credential key. A padded value can itself contain '='.
      nextAssignment.lastIndex = start;
      const next = nextAssignment.exec(text);
      if (next && (sensitiveName(next[2]) || next[3] !== undefined)) continue;
    }
    assignmentValue.lastIndex=start;
    const value=assignmentValue.exec(text);if(!value||value[0].startsWith('[REDACTED'))continue;
    parts.push(text.slice(cursor,start),'[REDACTED]');cursor=start+value[0].length;
  }
  parts.push(text.slice(cursor));return parts.join('');
}

export function redactText(value) {
  let text = String(value);
  if (/^\s*[\[{]/.test(text)) {
    try { return JSON.stringify(redact(JSON.parse(text))); } catch { /* Embedded fragments are handled below. */ }
  }
  text = text.replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]');
  text = text.replace(/((?:^|\n)\s*(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]*/gi, '$1[REDACTED]');
  text = text.replace(/\b(?:Basic|Bearer)\s+[^\s"'<>;,}\]]+/gi, '[REDACTED AUTHORIZATION]');
  text = text.replace(/\bBearer\s+[^\s"'<>;,}\]]+/gi, 'Bearer [REDACTED]');
  text = text.replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED JWT]');
  text = text.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@');
  text = text.replace(/([?&])([^=&\s]+)=([^&#\s"'<>]*)/g, (all, separator, name) => {
    let decoded = name; try { decoded = decodeURIComponent(name); } catch { /* Keep literal malformed names. */ }
    return sensitiveName(decoded) ? `${separator}${name}=[REDACTED]` : all;
  });
  return redactAssignments(redactCommand(text));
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
