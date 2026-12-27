import { extname } from 'node:path';
import { redactText } from './redact.mjs';

const VALID_ARTIFACT_URL = /^\/jarvis\/api\/system\/([a-z][a-z0-9-]{0,47})\/artifacts\/([^/?#]+)\/([^?#]+)$/;
const kinds = new Map(Object.entries({
  doc: 'md txt pdf html htm', image: 'png jpg jpeg gif webp svg', data: 'json csv yaml yml xml',
  code: 'js mjs cjs ts tsx jsx py css sh diff patch', log: 'log',
}).flatMap(([kind, extensions]) => extensions.split(' ').map(ext => [ext, kind])));

// A free-form title can include a complete local path, including spaces and
// punctuation. Use the registered basename instead of guessing where it ends.
export function artifactTitle(title, name) {
  const clean = typeof title === 'string' ? title.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim() : '';
  // A slash between words can be prose. A filename after it can also be
  // attached directly to a sentence, without a space before the path.
  const hasPath = /\\|[a-z]:\/|^\/|[^\p{L}\p{N}<]\/\S|\/(?:Users|home|var|tmp|private|etc|opt|Volumes|srv|mnt|root|usr|Library|System|Applications)\//iu.test(clean)
    || /\/[^\s/()（）【】[\]，。；：]+\.[a-z]{2,6}(?=$|[\s)）\]】>，。；：])/iu.test(clean);
  return (hasPath || !clean ? name : redactText(clean).trim() || name).slice(0, 240);
}

// Match the serving route before a browser can normalize dot segments or separators.
export function parseArtifactUrl(url) {
  const match = typeof url === 'string' && VALID_ARTIFACT_URL.exec(url);
  if (!match) return null;
  let parts;
  try { parts = [match[2], ...match[3].split('/')].map(decodeURIComponent); }
  catch { return null; }
  if (parts.some(part => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f-\u009f\u2028\u2029/\\:]/u.test(part))) return null;
  const [ticketId, prefix, assignment, digest] = parts;
  // TaskFiles escapes a literal @ in legacy paths. Do not let a legacy path
  // alias a version once the serving route decodes it.
  const versioned = prefix === '@version' && parts.length >= 5 && /^[a-f0-9]{64}$/.test(digest);
  if (versioned !== match[3].startsWith('@version/')) return null;
  const name = parts.at(-1), ext = extname(name).slice(1).toLowerCase();
  return { organizationId: match[1], ticketId, name, ext, kind: kinds.get(ext) ?? 'file',
    assignmentId: versioned ? assignment : null };
}

function matchingWork(work, at) {
  const time = Date.parse(at);
  let best = work.at(-1);
  if (work.length < 2 || !Number.isFinite(time)) return best;
  let rank = Infinity, distance = Infinity;
  for (const segment of work) {
    const start = Date.parse(segment.startedAt);
    const end = segment.endedAt == null ? Infinity : Date.parse(segment.endedAt);
    const priority = time >= start && time <= end ? 0 : time >= start - 5000 && time <= end + 5000 ? 1 : 2;
    const gap = Math.abs(end - time);
    if (priority < rank || priority === rank && gap <= distance) {
      best = segment;
      rank = priority;
      distance = gap;
    }
  }
  return best;
}

/** Enrich only the response. The log archive never stores or grants access to files. */
export function attachTimelineArtifacts(timeline, artifactsByOrg) {
  for (const lane of timeline.lanes) {
    const { segments, organizationId } = lane;
    const items = artifactsByOrg instanceof Map ? artifactsByOrg.get(organizationId) : artifactsByOrg?.[organizationId];
    lane.artifacts = [];
    for (const segment of segments) segment.artifacts = [];
    if (!Array.isArray(items) || !items.length) continue;
    const work = segments.filter(segment => segment.kind === 'work');
    const fallback = segments.findLast(segment => segment.kind !== 'wait_children') ?? segments.at(-1);
    const seen = new Set();
    for (const item of items) {
      const parsed = parseArtifactUrl(item?.url);
      if (!parsed || parsed.organizationId !== organizationId || seen.has(item.url) ||
          item.organizationId !== organizationId || item.ticketId !== parsed.ticketId ||
          parsed.assignmentId && item.assignmentId != null && parsed.assignmentId !== item.assignmentId) continue;
      seen.add(item.url);
      const artifact = { ...parsed, title: artifactTitle(item.title, parsed.name), url: item.url, downloadUrl: item.url + '?download=1',
        size: item.size ?? null, at: item.at ?? null };
      lane.artifacts.push(artifact);
      const segment = matchingWork(work, artifact.at) ?? fallback;
      segment?.artifacts.push(artifact);
      if (seen.size === 100) break;
    }
  }
  return timeline;
}
