import { UserError } from '../config.mjs';
import { protectedFeedback } from './credential-guard.mjs';
import { redactText } from '../operation-logs/redact.mjs';
import { isWorkRef, LIMITS, PROJECTS_MATTERS_SETTING_ID } from '../projects-matters.mjs';

const labels = new Map(Object.entries({
  attention: '待你确认', active: '进行中', blocked: '受阻', plan: '待安排', idea: '想法',
  paused: '已暂停', done: '已完成', cancelled: '已取消', unknown: '状态待核实',
}));
const list = value => Array.isArray(value) ? value : [];
const clean = value => typeof value === 'string' ? redactText(value) : '';
const clip = (value, max) => value.slice(0, max).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').toWellFormed();
const stamp = value => typeof value === 'string' ? Date.parse(value) || 0 : 0;
const newest = (a, b) => stamp(b.updatedAt) - stamp(a.updatedAt);
const optional = read => { try { return read(); } catch { return undefined; } };

function filters(args) {
  const keys = ['query', 'projectId', 'matterId', 'workRef', 'organizationId', 'limit'];
  if (!args || typeof args !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(args)) ||
      Reflect.ownKeys(args).some(key => !keys.includes(key))) throw new UserError('查询条件不正确');
  const result = { limit: 5 };
  for (const [key, value] of Object.entries(args)) {
    if (key === 'limit') {
      if (!Number.isInteger(value)) throw new UserError('返回条数必须是整数');
      result.limit = Math.min(10, Math.max(1, value));
    } else {
      const max = key === 'query' ? 120 : 80;
      if (typeof value !== 'string' || value.length > max) throw new UserError(`查询条件须为 ${max} 字以内的文字`);
      result[key] = value.trim();
    }
  }
  result.query = result.query?.toLowerCase();
  return result;
}

// Keep the original text for credential checks. Only visible prose may
// contribute to search or the displayed summary, even with an unclosed fence.
function visibleSummary(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})[ \t]*jarvis-(?:actions|matter)\b[\s\S]*?(?:^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?\1[ \t]*\r?$|(?![\s\S]))/gim, '');
}

// Read the tail only. Never use gateway.viewTurns(), which can resolve other
// references. A combined notification cannot be attributed to one of its tasks.
function notifications(store, conversationId) {
  const turns = [];
  let partial = false;
  const rows = store?.db
    ? store.db.prepare(`SELECT value FROM turns WHERE id LIKE 'notification:%'
        AND CASE WHEN json_valid(value) THEN json_extract(value,'$.conversationId')=? ELSE 1 END
        ORDER BY seq DESC LIMIT 40`).all(conversationId)
    : list(store?.turns?.()).slice(-40).reverse();
  for (const row of rows) {
    let turn;
    try { turn = store?.db ? JSON.parse(row.value) : row; }
    catch { partial = true; continue; }
    if (turn?.conversationId !== conversationId || turn.source !== 'gateway' || list(turn.workRefs).length !== 1 ||
        !isWorkRef(turn.workRefs[0]?.workRef ?? turn.workRefs[0]) || typeof turn.assistant !== 'string') {
      partial = true;
      continue;
    }
    if (/\S/.test(visibleSummary(turn.assistant))) turns.push(turn);
    else partial = true;
  }
  return { turns, partial };
}

function notesFor(matter, ref) {
  const relevant = entry => entry && (!entry.workRef || entry.workRef === ref);
  const timeline = list(matter?.timeline).filter(relevant);
  const decisions = list(matter?.decisions).filter(relevant);
  return [...timeline, ...decisions].sort((a, b) => stamp(b.at) - stamp(a.at)).slice(0, 3)
    .map(entry => entry.text || [entry.title, entry.chosen].filter(Boolean).join('，')).filter(Boolean);
}

// TaskVisibility only exposes artifacts on verified delegation edges. Never
// trust filenames, links or paths quoted by a model in a notification.
function artifactsFor(task, departmentId) {
  const names = new Map();
  for (const hop of list(task?.delegations)) {
    for (const artifact of list(hop.artifacts)) {
      if (!artifact?.url || !artifact.title || departmentId && artifact.instanceId !== departmentId) continue;
      names.set(artifact.url, artifact.title);
    }
  }
  return { artifactCount: names.size, artifacts: [...names.values()].slice(0, 8) };
}

function projectReport({ task, matter, ref, turn }, projects, phases, departmentId, query) {
  const executor = task?.execution?.instanceId ? task.execution : task?.organization;
  const contains = value => clean(value).toLowerCase().includes(query);
  // The main projection selects one executor. Other departments may have
  // reported on the same task in parallel or in an earlier assignment.
  const hop = list(task?.delegations).findLast(edge => edge.report?.summary && (departmentId
    ? edge.to?.instanceId === departmentId && (!edge.report.organizationId || edge.report.organizationId === departmentId)
    : query && edge.to?.instanceId !== executor?.instanceId && (contains(edge.to?.name) || contains(visibleSummary(edge.report.summary)))));
  const author = departmentId && task?.progress?.organizationId === departmentId
    ? [executor, task.organization, task.owner].find(org => org?.instanceId === departmentId) : null;
  const department = hop?.to ?? author ?? executor;
  if (departmentId && department?.instanceId !== departmentId) return;
  const projectName = projects.get(matter?.projectId);
  const matterTitle = matter?.title || task?.title || turn?.matterSummary?.title;
  const notes = notesFor(matter, ref);
  const progress = hop?.report ?? task?.progress;
  const progressText = departmentId && progress?.organizationId && progress.organizationId !== departmentId ? '' : progress?.summary;
  const acceptance = !hop && (!departmentId || departmentId === task?.organization?.instanceId) ? task?.acceptance?.summary : '';
  const visibleProgress = visibleSummary(progressText);
  const preferProgress = departmentId || (query && contains(visibleProgress));
  const report = (preferProgress ? [progressText, acceptance] : [acceptance, progressText])
    .find(text => /\S/.test(visibleSummary(text))) || turn?.assistant;
  const summary = report || matter?.shortSub || matter?.needAction || notes[0] || '';
  if (query && ![matterTitle, projectName, department?.name, ref, visibleSummary(summary), matter?.shortSub, visibleProgress, ...notes].some(contains)) return;

  const status = hop?.status || task?.status || matter?.status || 'unknown';
  const updated = Math.max(stamp(progress?.at), stamp(acceptance && task?.acceptance?.at), stamp(task?.updatedAt), stamp(task?.receivedAt), stamp(turn?.createdAt))
    || stamp(matter?.updatedAt || matter?.createdAt);
  const phase = phases.get(department?.instanceId);
  const live = task?.availability === 'live' && (!phase || phase === 'running');
  return {
    workRef: ref, matterId: matter?.id, matterTitle, projectId: matter?.projectId, projectName, department: department?.name,
    status, statusLabel: hop?.statusLabel || task?.statusLabel || labels.get(status) || labels.get('unknown'),
    updatedAt: updated ? new Date(updated).toISOString() : null,
    availability: live ? 'live' : task || turn ? 'stored' : 'matter-only',
    reportSummary: summary, ...artifactsFor(task, departmentId), recentNotes: notes,
  };
}

// Check entire values, including paths, before any lossy formatting. The
// ordinary post-execute hook still checks the final structured/rendered result.
async function protect(reports, partial, includesSecret) {
  let safe = false;
  try { safe = await includesSecret(reports) === false; } catch { /* Fail closed without forwarding provider errors. */ }
  if (!safe) throw Object.assign(new UserError(protectedFeedback, 403), { code: 'JARVIS_CREDENTIAL_PROTECTED' });
  return formatReports(reports, partial);
}

function formatReports(reports, partial) {
  const items = [];
  for (const row of reports) {
    const summary = clean(visibleSummary(row.reportSummary)).trim();
    const item = {
      workRef: clean(row.workRef) || null, matterId: clip(clean(row.matterId), 80) || null, matterTitle: clip(clean(row.matterTitle), 200),
      projectId: clip(clean(row.projectId), 80) || null, projectName: clip(clean(row.projectName), 100), department: clip(clean(row.department), 120),
      status: clip(clean(row.status), 60), statusLabel: clip(clean(row.statusLabel), 200),
      updatedAt: clean(row.updatedAt) || null, availability: clean(row.availability),
      reportSummary: clip(summary, 1200), ...(summary.length > 1200 && { truncated: true }),
      artifactCount: row.artifactCount, artifacts: row.artifacts.map(title => clip(clean(title).split(/[\\/]/).at(-1), 120)),
      recentNotes: row.recentNotes.map(note => clip(clean(note), 200)),
    };
    if (JSON.stringify({ items: [...items, item], partial: true }).length > 16000) { partial = true; break; }
    items.push(item);
  }
  return { items, ...(partial && { partial }) };
}

export function readRecentReports({ tasks, store, conversationId, organizationId, includesSecret }, args = {}) {
  const deadline = performance.now() + 35;
  const filter = filters(args);
  // The root daily assistant can see its delegated work. A narrower caller
  // cannot change its own department by supplying a different tool argument.
  const scope = organizationId && organizationId !== 'root' ? organizationId : undefined;
  if (scope && filter.organizationId && scope !== filter.organizationId) return { items: [] };
  const departmentId = scope || filter.organizationId;
  const state = optional(() => store.setting(PROJECTS_MATTERS_SETTING_ID).value);
  const projects = new Map(list(state?.projects).filter(p => p?.id).map(p => [p.id, p.name]));
  const allMatters = list(state?.matters);
  const links = new Map(), rows = new Map();
  let partial = false;
  // Match workMatterLookup's unique ownership rule across the entire
  // snapshot, before applying project, matter or conversation filters.
  for (const matter of allMatters) {
    for (const ref of new Set(list(matter?.workRefs).filter(isWorkRef))) {
      links.set(ref, links.has(ref) ? null : matter);
    }
  }
  const matters = allMatters.filter(m => typeof m?.id === 'string' && m.id.trim() &&
    typeof m.title === 'string' && m.title.trim()).sort(newest);
  const validMatters = new Set(matters);
  const selected = matter => (!filter.matterId || filter.matterId === matter?.id) &&
    (!filter.projectId || filter.projectId === matter?.projectId);
  const matches = ref => isWorkRef(ref) && (!filter.workRef || filter.workRef === ref);
  const current = (ref, task) => {
    const matter = links.get(ref);
    if (!validMatters.has(matter)) return null;
    if (task?.matter && task.matter.id !== matter?.id) return null;
    return !matter?.conversationId || matter.conversationId === conversationId ? matter : null;
  };
  if (conversationId) {
    // An exact reference needs just one scoped read. Project and matter
    // filters already supply their complete set of candidate references.
    if (!filter.matterId && !filter.projectId) {
      const exact = filter.workRef && typeof tasks?.detail === 'function';
      const page = optional(() => exact
        ? { items: [tasks.detail(filter.workRef, { conversationId }).item] }
        : tasks?.list({ conversationId, limit: 20, ...(filter.workRef && { workRef: filter.workRef }) }));
      partial = page?.nextCursor != null;
      for (const task of list(page?.items)) {
        if (task?.conversationId !== conversationId || !matches(task.workRef)) continue;
        rows.set(task.workRef, { ref: task.workRef, task, matter: current(task.workRef, task) });
      }
    }
    const recent = optional(() => notifications(store, conversationId));
    if (!recent || recent.partial) partial = true;
    for (const turn of recent?.turns ?? []) {
      const ref = turn.workRefs[0]?.workRef ?? turn.workRefs[0];
      if (!matches(ref)) continue;
      if (!rows.has(ref)) rows.set(ref, { ref, matter: current(ref) });
      rows.get(ref).turn ??= turn;
    }
  }
  const phases = new Map(list(optional(() => tasks?.system?.manager?.status?.().instances)).map(row => [row.instanceId, row.phase]));
  const reports = [], reported = new Set();
  let remaining = LIMITS.maxWorkRefsPerMatter;
  // The list alone has no verified artifacts. Always read the first detail,
  // even on a cold start, then bound extra opens and report partial coverage.
  const canReadDetail = () => remaining === LIMITS.maxWorkRefsPerMatter ||
    (remaining > 0 && performance.now() < deadline);
  const append = row => {
    const item = projectReport(row, projects, phases, departmentId, filter.query);
    if (item) reports.push(item);
    if (row.matter) reported.add(row.matter);
  };
  for (const row of rows.values()) {
    if (!selected(row.matter)) continue;
    if (tasks && (!row.task || row.task.execution?.kind === 'delegated' && !row.task.delegations)) {
      if (canReadDetail()) {
        remaining--;
        const detail = optional(() => tasks.detail(row.ref, { conversationId }).item);
        if (detail?.workRef === row.ref && detail.conversationId === conversationId) {
          row.task = detail;
          row.matter = current(row.ref, detail);
        } else if (!row.task && row.matter) {
          // A current notification cannot override a conflicting historical
          // binding. Never take report content from this unscoped check.
          const binding = optional(() => tasks.detailByRef(row.ref));
          if (binding && (binding.workRef !== row.ref || binding.conversationId !== conversationId ||
              binding.matter?.id !== row.matter.id)) row.matter = null;
        }
      } else {
        if (!row.task) row.matter = null;
        partial = true;
      }
    }
    if (selected(row.matter)) append(row);
  }
  for (const matter of matters) {
    if (!selected(matter)) continue;
    const linked = list(matter.workRefs);
    const refs = linked.filter(ref => matches(ref) && links.get(ref) === matter && !rows.has(ref));
    const missing = [];
    // Only an unambiguous persisted link authorizes a historical lookup.
    for (const ref of refs) {
      if (!tasks) { missing.push(ref); continue; }
      if (!canReadDetail()) { partial = true; break; }
      remaining--;
      const task = optional(() => tasks.detailByRef(ref));
      if (!task) { missing.push(ref); continue; }
      if (task.workRef !== ref || task.matter?.id !== matter.id || !task.conversationId ||
          matter.conversationId && task.conversationId !== matter.conversationId) continue;
      append({ task, ref, matter });
    }
    // A missing database must not turn one matter into many identical records.
    const conflict = conversationId && matter.conversationId && matter.conversationId !== conversationId;
    if (!conflict && !reported.has(matter) && (missing.length || !filter.workRef && !linked.length)) {
      const ref = missing.includes(matter.activeWorkRef) ? matter.activeWorkRef : missing[0];
      append({ matter, ref });
    }
  }
  const result = reports.sort(newest).slice(0, filter.limit);
  return includesSecret ? protect(result, partial, includesSecret) : formatReports(result, partial);
}
