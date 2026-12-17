import { randomBytes } from 'node:crypto';
import { UserError } from './config.mjs';

export const PROJECTS_MATTERS_SETTING_ID = 'projects-matters';
export const PROJECT_MODES = Object.freeze(['sj', 'external']);
export const MILESTONES = Object.freeze(['方案设计', '交互 Demo', '提交待审 PR', '合并 main', '更新生产']);
export const MATTER_STATUSES = Object.freeze(['attention', 'active', 'blocked', 'plan', 'idea', 'paused', 'done', 'cancelled']);
export const ACTION_TYPES = Object.freeze(['decide', 'clarify', 'accept']);
export const INVOLVEMENT_MODES = Object.freeze(['deep', 'auto']);

export const LIMITS = Object.freeze({
  maxProjects: 30,
  maxMatters: 200,
  maxProjectNameChars: 32,
  maxProjectGoalChars: 500,
  maxProjectGuardrailsChars: 1000,
  maxProjectDefaultTags: 5,
  maxProjectGroups: 20,
  maxGroupNameChars: 32,
  maxProjectLogs: 50,
  maxProjectLogChars: 360,
  maxUpstreamDeps: 10,
  maxMatterTitleChars: 80,
  maxMatterScopeChars: 1000,
  maxMatterNextActionChars: 1000,
  maxMatterNoteChars: 64,
  maxMatterDepIds: 10,
  maxBatchIds: 8,
  maxCriteriaChars: 500,
  maxNeedActionChars: 500,
  maxShortSubChars: 240,
  maxOptions: 5,
  maxOptionTitleChars: 100,
  maxOptionDescChars: 280,
  maxReplyTextChars: 1000,
  maxAcceptanceChecks: 8,
  maxCheckItemChars: 240,
  maxWorkRefsPerMatter: 20,
  maxTimelineEntries: 50,
  maxTimelineTextChars: 360,
  maxTrashEntries: 50,
  maxDeleteReasonChars: 240,
});

const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MATTER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TRASH_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ORG_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
const TAG_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const WORK_REF_PATTERN = /^JW-[A-Za-z0-9-]{1,196}$/;
const VALID_ARTIFACT_URL = /^\/jarvis\/api\/system\/[a-z][a-z0-9-]{0,47}\/artifacts\/[^?#]+\/[^?#]+$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const RESERVED_PROJECT_IDS = new Set(['all', 'unassigned', 'root']);
const MATTER_FENCE_RE = /(?:^|\r?\n)```jarvis-matter[ \t]*(?:\r?\n([\s\S]*?))?(?:\r?\n?```[ \t]*(?=\r?\n|$)|$)/gi;
const MATTER_FENCE_COMPLETE_RE = /(?:^|\r?\n)```jarvis-matter[ \t]*\r?\n([\s\S]*?)\r?\n?```[ \t]*(?=\r?\n|$)/gi;

export function detectExplicitInvolvementIntent(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return undefined;
  const clauses = rawText.split(/[\r\n，。；！？,.;!?]+/).map(c => c.trim()).filter(Boolean);
  let intent;
  for (const clause of clauses) {
    const negatedAuto = /(?:不要|别|勿|不能|不可|取消|关闭|退出|禁止).{0,6}(?:你直接定|直接定|切(?:为|成|到)?托管|托管(?:模式|少打扰)?|少打扰|全权定)/.test(clause);
    const positiveDeep = !/(?:不要|别|不用|无需|不必).{0,6}(?:先问我|找我确认|让我拍板|由我拍板|重点参与)/.test(clause)
      && /(?:切回重点|改回重点|重点参与|重要细节问我|先问我|找我确认|让我拍板|由我拍板)/.test(clause);
    if (positiveDeep) {
      intent = 'deep';
      continue;
    }
    if (negatedAuto) {
      if (intent === 'auto') intent = undefined;
      continue;
    }
    const positiveAuto = /(?:你直接定|切(?:为|成|到)?托管|托管少打扰|(?:别|不要|不用|无需)(?:老|事事|总是|每次都?)问我|少打扰|全权定)/.test(clause);
    if (positiveAuto) intent = 'auto';
  }
  return intent;
}

export function defaultProjectsMattersValue() {
  return { projects: [], matters: [], trash: [] };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function rejectUnknownKeys(object, allowed, message) {
  if (!isPlainObject(object) || Object.keys(object).some(key => !allowed.includes(key))) {
    throw new UserError(message, 400);
  }
}

function cleanSingleLine(value, maxChars, label, { required = true, truncate = false } = {}) {
  if (typeof value !== 'string') throw new UserError(`${label}格式不正确`, 400);
  if (!truncate && SINGLE_LINE_CONTROL.test(value)) {
    throw new UserError(`${label}包含不支持的控制字符`, 400);
  }
  const normalized = value.replace(SINGLE_LINE_CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (required && !normalized) throw new UserError(`${label}不能为空`, 400);
  if (normalized.length > maxChars) {
    if (!truncate) throw new UserError(`${label}不能超过 ${maxChars} 个字符`, 400);
    return normalized.slice(0, maxChars).trimEnd();
  }
  return normalized;
}

function cleanMultiLine(value, maxChars, label, { required = false, truncate = false } = {}) {
  if (typeof value !== 'string') throw new UserError(`${label}格式不正确`, 400);
  let normalized = value.trim();
  if (CONTROL_CHARS.test(normalized)) {
    if (!truncate) throw new UserError(`${label}包含不支持的控制字符`, 400);
    normalized = normalized.replace(CONTROL_CHARS, '');
  }
  if (required && !normalized) throw new UserError(`${label}不能为空`, 400);
  if (normalized.length > maxChars) {
    if (!truncate) throw new UserError(`${label}不能超过 ${maxChars} 个字符`, 400);
    normalized = normalized.slice(0, maxChars).trimEnd();
  }
  return normalized;
}

function makeId(prefix) {
  return `${prefix}-${randomBytes(6).toString('hex')}`;
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeDefaultTagIds(raw, store) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new UserError('项目默认标签格式不正确', 400);
  if (raw.length > LIMITS.maxProjectDefaultTags) {
    throw new UserError(`项目默认标签最多设置 ${LIMITS.maxProjectDefaultTags} 个`, 400);
  }
  const seen = new Set();
  const ids = [];
  let knownTagIds = null;
  if (store) {
    try {
      const tagSetting = store.setting('context-tags')?.value;
      knownTagIds = new Set((tagSetting?.tags || []).map(tag => tag.id));
    } catch { knownTagIds = null; }
  }
  for (const id of raw) {
    if (typeof id !== 'string' || !TAG_ID_PATTERN.test(id) || id.startsWith('org:') || id.startsWith('proj:') || id.startsWith('matter:')) {
      throw new UserError('项目默认标签标识不正确', 400);
    }
    if (seen.has(id)) throw new UserError('项目默认标签不能重复', 400);
    if (knownTagIds && !knownTagIds.has(id)) throw new UserError('项目引用的默认标签不存在', 400);
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function normalizeOptions(raw, { truncate = false } = {}) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    if (truncate) return [];
    throw new UserError('拍板选项格式不正确', 400);
  }
  const slice = truncate ? raw.slice(0, LIMITS.maxOptions) : raw;
  if (slice.length > LIMITS.maxOptions) {
    throw new UserError(`拍板选项最多 ${LIMITS.maxOptions} 项`, 400);
  }
  const seen = new Set();
  const options = [];
  for (const item of slice) {
    if (!isPlainObject(item)) {
      if (truncate) continue;
      throw new UserError('拍板选项条目格式不正确', 400);
    }
    if (truncate && typeof item.title !== 'string') continue;
    const title = cleanSingleLine(item.title ?? '', LIMITS.maxOptionTitleChars, '选项标题', { required: !truncate, truncate });
    if (truncate && !title) continue;
    const id = typeof item.id === 'string' && MATTER_ID_PATTERN.test(item.id) && !seen.has(item.id)
      ? item.id
      : `opt-${options.length + 1}`;
    seen.add(id);
    const desc = (truncate && typeof item.desc !== 'string') || item.desc === undefined
      ? ''
      : cleanSingleLine(item.desc, LIMITS.maxOptionDescChars, '选项说明', { required: false, truncate });
    const replyText = (truncate && typeof item.replyText !== 'string') || item.replyText === undefined
      ? ''
      : cleanMultiLine(item.replyText, LIMITS.maxReplyTextChars, '确认指令文案', { required: false, truncate });
    options.push({
      id,
      title,
      ...(desc ? { desc } : {}),
      recommended: Boolean(item.recommended),
      ...(replyText ? { replyText } : {}),
    });
  }
  return options;
}

function normalizeChecks(raw, { truncate = false } = {}) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    if (truncate) return [];
    throw new UserError('验收要点格式不正确', 400);
  }
  const slice = truncate ? raw.slice(0, LIMITS.maxAcceptanceChecks) : raw;
  if (slice.length > LIMITS.maxAcceptanceChecks) {
    throw new UserError(`验收要点最多 ${LIMITS.maxAcceptanceChecks} 条`, 400);
  }
  const checks = [];
  for (const item of slice) {
    if (truncate && typeof item !== 'string') continue;
    const line = cleanSingleLine(item ?? '', LIMITS.maxCheckItemChars, '验收要点', { required: !truncate, truncate });
    if (line) checks.push(line);
  }
  return checks;
}

function normalizeTimeline(raw) {
  if (!Array.isArray(raw)) return [];
  const entries = [];
  for (const item of raw.slice(0, LIMITS.maxTimelineEntries)) {
    if (!isPlainObject(item) || typeof item.text !== 'string') continue;
    const text = cleanSingleLine(item.text, LIMITS.maxTimelineTextChars, '进展记录', { required: false, truncate: true });
    if (!text) continue;
    entries.push({
      at: typeof item.at === 'string' && item.at ? item.at : nowIso(),
      text,
      wait: Boolean(item.wait),
      ...(typeof item.workRef === 'string' && WORK_REF_PATTERN.test(item.workRef) ? { workRef: item.workRef } : {}),
    });
  }
  return entries;
}

function pushTimeline(matter, text, { wait = false, workRef = undefined, at = nowIso() } = {}) {
  const cleaned = cleanSingleLine(text, LIMITS.maxTimelineTextChars, '进展记录', { required: false, truncate: true });
  if (!cleaned) return;
  const entry = { at, text: cleaned, wait: Boolean(wait), ...(workRef && WORK_REF_PATTERN.test(workRef) ? { workRef } : {}) };
  const head = matter.timeline[0];
  if (head && head.text === entry.text && head.wait === entry.wait && head.workRef === entry.workRef) return;
  matter.timeline = [entry, ...matter.timeline].slice(0, LIMITS.maxTimelineEntries);
}

function normalizeProjectGroups(raw, { truncate = false } = {}) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    if (truncate) return [];
    throw new UserError('分类模块格式不正确', 400);
  }
  const slice = truncate ? raw.slice(0, LIMITS.maxProjectGroups) : raw;
  if (slice.length > LIMITS.maxProjectGroups) {
    throw new UserError(`分类模块最多设置 ${LIMITS.maxProjectGroups} 个`, 400);
  }
  const seen = new Set();
  const list = [];
  for (const item of slice) {
    if (truncate && typeof item !== 'string') continue;
    const name = cleanSingleLine(item ?? '', LIMITS.maxGroupNameChars, '分类模块名称', { required: !truncate, truncate });
    if (!name) continue;
    if (!seen.has(name)) {
      seen.add(name);
      list.push(name);
    }
  }
  return list;
}

function normalizeProjectLogs(raw) {
  if (!Array.isArray(raw)) return [];
  const entries = [];
  for (const item of raw.slice(0, LIMITS.maxProjectLogs)) {
    if (!isPlainObject(item) || typeof item.text !== 'string') continue;
    const text = cleanSingleLine(item.text, LIMITS.maxProjectLogChars, '项目进展', { required: false, truncate: true });
    if (!text) continue;
    entries.push({
      id: typeof item.id === 'string' && item.id ? item.id : makeId('plog'),
      at: typeof item.at === 'string' && item.at ? item.at : nowIso(),
      text,
    });
  }
  return entries;
}

function pushProjectLog(project, text, { at = nowIso() } = {}) {
  if (!project) return;
  const cleaned = cleanSingleLine(text, LIMITS.maxProjectLogChars, '项目进展', { required: false, truncate: true });
  if (!cleaned) return;
  if (!Array.isArray(project.logs)) project.logs = [];
  const head = project.logs[0];
  if (head && head.text === cleaned && head.at === at) return;
  project.logs = [{ id: makeId('plog'), at, text: cleaned }, ...project.logs].slice(0, LIMITS.maxProjectLogs);
}

function normalizeDepIdList(raw, maxCount) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const list = [];
  for (const ref of raw) {
    if (typeof ref === 'string' && MATTER_ID_PATTERN.test(ref) && !seen.has(ref)) {
      seen.add(ref);
      list.push(ref);
      if (list.length >= maxCount) break;
    }
  }
  return list;
}

function normalizeWorkRefs(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const list = [];
  for (const ref of raw) {
    if (typeof ref === 'string' && WORK_REF_PATTERN.test(ref) && !seen.has(ref)) {
      seen.add(ref);
      list.push(ref);
      if (list.length >= LIMITS.maxWorkRefsPerMatter) break;
    }
  }
  return list;
}

function normalizeStoredProject(raw) {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !PROJECT_ID_PATTERN.test(raw.id) || RESERVED_PROJECT_IDS.has(raw.id)) {
    return null;
  }
  const name = typeof raw.name === 'string' ? raw.name.replace(/\s+/g, ' ').trim().slice(0, LIMITS.maxProjectNameChars) : '';
  if (!name) return null;
  const mode = PROJECT_MODES.includes(raw.mode) ? raw.mode : 'sj';
  const defaultOrgId = mode === 'external'
    ? null
    : (typeof raw.defaultOrgId === 'string' && ORG_ID_PATTERN.test(raw.defaultOrgId) ? raw.defaultOrgId : null);
  const goal = typeof raw.goal === 'string' ? raw.goal.replace(CONTROL_CHARS, '').trim().slice(0, LIMITS.maxProjectGoalChars) : '';
  const guardrails = typeof raw.guardrails === 'string' ? raw.guardrails.replace(CONTROL_CHARS, '').trim().slice(0, LIMITS.maxProjectGuardrailsChars) : '';
  const groups = normalizeProjectGroups(raw.groups, { truncate: true });
  const logs = normalizeProjectLogs(raw.logs);
  const upstreamDeps = normalizeDepIdList(raw.upstreamDeps, LIMITS.maxUpstreamDeps);
  const defaultTagIds = Array.isArray(raw.defaultTagIds)
    ? [...new Set(raw.defaultTagIds.filter(id => typeof id === 'string' && TAG_ID_PATTERN.test(id) && !id.startsWith('org:') && !id.startsWith('proj:') && !id.startsWith('matter:')))].slice(0, LIMITS.maxProjectDefaultTags)
    : [];
  const stamp = typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso();
  return {
    id: raw.id,
    name,
    mode,
    defaultOrgId,
    goal,
    guardrails,
    groups,
    upstreamDeps,
    logs,
    defaultTagIds,
    createdAt: stamp,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : stamp,
  };
}

function normalizeStoredMatter(raw, validProjectIds) {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !MATTER_ID_PATTERN.test(raw.id)) return null;
  const title = typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim().slice(0, LIMITS.maxMatterTitleChars) : '';
  if (!title) return null;
  const projectId = typeof raw.projectId === 'string' && (!validProjectIds || validProjectIds.has(raw.projectId)) ? raw.projectId : null;
  const status = MATTER_STATUSES.includes(raw.status) ? raw.status : 'active';
  const actionType = status === 'attention' && ACTION_TYPES.includes(raw.actionType) ? raw.actionType : null;
  const involvement = INVOLVEMENT_MODES.includes(raw.involvement) ? raw.involvement : 'deep';
  const targetMilestone = typeof raw.targetMilestone === 'string' && MILESTONES.includes(raw.targetMilestone) ? raw.targetMilestone : '';
  const group = projectId && typeof raw.group === 'string'
    ? raw.group.replace(SINGLE_LINE_CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.maxGroupNameChars)
    : '';
  const nextAction = typeof raw.nextAction === 'string'
    ? raw.nextAction.replace(CONTROL_CHARS, '').trim().slice(0, LIMITS.maxMatterNextActionChars)
    : '';
  const note = typeof raw.note === 'string'
    ? raw.note.replace(SINGLE_LINE_CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.maxMatterNoteChars)
    : '';
  const depIds = normalizeDepIdList(raw.depIds, LIMITS.maxMatterDepIds).filter(id => id !== raw.id);
  const workRefs = normalizeWorkRefs(raw.workRefs);
  const activeWorkRef = typeof raw.activeWorkRef === 'string' && workRefs.includes(raw.activeWorkRef)
    ? raw.activeWorkRef
    : (workRefs[0] ?? null);
  const stamp = typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso();
  const doneAt = status === 'done' && typeof raw.doneAt === 'string' && raw.doneAt ? raw.doneAt : null;
  return {
    id: raw.id,
    projectId,
    title,
    group,
    scope: typeof raw.scope === 'string' ? raw.scope.replace(CONTROL_CHARS, '').trim().slice(0, LIMITS.maxMatterScopeChars) : '',
    nextAction,
    note,
    depIds,
    involvement,
    targetMilestone,
    acceptanceCriteria: typeof raw.acceptanceCriteria === 'string' ? raw.acceptanceCriteria.replace(CONTROL_CHARS, '').trim().slice(0, LIMITS.maxCriteriaChars) : '',
    status,
    actionType,
    pinned: Boolean(raw.pinned),
    priority: Number.isSafeInteger(raw.priority) && raw.priority >= 0 ? raw.priority : 0,
    needAction: typeof raw.needAction === 'string' ? raw.needAction.replace(CONTROL_CHARS, '').trim().slice(0, LIMITS.maxNeedActionChars) : '',
    shortSub: typeof raw.shortSub === 'string' ? raw.shortSub.replace(SINGLE_LINE_CONTROL, ' ').trim().slice(0, LIMITS.maxShortSubChars) : '',
    options: status === 'attention' ? (() => { try { return normalizeOptions(raw.options, { truncate: true }); } catch { return []; } })() : [],
    acceptanceChecks: status === 'attention' && actionType === 'accept' ? (() => { try { return normalizeChecks(raw.acceptanceChecks, { truncate: true }); } catch { return []; } })() : [],
    workRefs,
    activeWorkRef,
    activeQuestionId: status === 'attention' && typeof raw.activeQuestionId === 'string' && raw.activeQuestionId ? raw.activeQuestionId : null,
    conversationId: typeof raw.conversationId === 'string' && raw.conversationId ? raw.conversationId : null,
    timeline: normalizeTimeline(raw.timeline),
    doneAt,
    createdAt: stamp,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : stamp,
  };
}

function normalizeState(raw) {
  const projects = [];
  const projectIds = new Set();
  for (const item of (Array.isArray(raw?.projects) ? raw.projects : [])) {
    const clean = normalizeStoredProject(item);
    if (clean && !projectIds.has(clean.id)) {
      projectIds.add(clean.id);
      projects.push(clean);
    }
  }
  const matters = [];
  const matterIds = new Set();
  for (const item of (Array.isArray(raw?.matters) ? raw.matters : [])) {
    const clean = normalizeStoredMatter(item, projectIds);
    if (clean && !matterIds.has(clean.id)) {
      matterIds.add(clean.id);
      matters.push(clean);
    }
  }
  for (const proj of projects) {
    proj.upstreamDeps = proj.upstreamDeps.filter(id => matterIds.has(id));
  }
  for (const matter of matters) {
    matter.depIds = matter.depIds.filter(id => id !== matter.id && matterIds.has(id));
  }
  const trash = [];
  const trashIds = new Set();
  for (const entry of (Array.isArray(raw?.trash) ? raw.trash : [])) {
    const clean = normalizeStoredTrashEntry(entry);
    if (clean && !trashIds.has(clean.id)) {
      trashIds.add(clean.id);
      trash.push(clean);
      if (trash.length >= LIMITS.maxTrashEntries) break;
    }
  }
  return { projects, matters, trash };
}

function normalizeStoredTrashEntry(raw) {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !TRASH_ID_PATTERN.test(raw.id)) return null;
  if (raw.kind !== 'project' && raw.kind !== 'matter') return null;
  const deletedAt = typeof raw.deletedAt === 'string' && raw.deletedAt ? raw.deletedAt : nowIso();
  const deletedBy = raw.deletedBy === 'jarvis' ? 'jarvis' : 'user';
  const reason = typeof raw.reason === 'string'
    ? raw.reason.replace(SINGLE_LINE_CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.maxDeleteReasonChars)
    : '';
  if (raw.kind === 'matter') {
    const matter = normalizeStoredMatter(raw.matter, null);
    if (!matter) return null;
    const referencedByMatters = normalizeDepIdList(raw.referencedByMatters, LIMITS.maxMatters).filter(id => id !== matter.id);
    const referencedByProjects = Array.isArray(raw.referencedByProjects)
      ? [...new Set(raw.referencedByProjects.filter(id => typeof id === 'string' && PROJECT_ID_PATTERN.test(id)))].slice(0, LIMITS.maxProjects)
      : [];
    return { id: raw.id, kind: 'matter', deletedAt, deletedBy, reason, matter, referencedByMatters, referencedByProjects };
  }
  const project = normalizeStoredProject(raw.project);
  if (!project) return null;
  const detachedMatters = [];
  const seenDetached = new Set();
  for (const item of (Array.isArray(raw.detachedMatters) ? raw.detachedMatters : [])) {
    if (!isPlainObject(item) || typeof item.matterId !== 'string' || !MATTER_ID_PATTERN.test(item.matterId) || seenDetached.has(item.matterId)) continue;
    seenDetached.add(item.matterId);
    detachedMatters.push({
      matterId: item.matterId,
      group: typeof item.group === 'string'
        ? item.group.replace(SINGLE_LINE_CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.maxGroupNameChars)
        : '',
      prevStatus: MATTER_STATUSES.includes(item.prevStatus) ? item.prevStatus : 'plan',
      downgradedToPlan: Boolean(item.downgradedToPlan),
    });
  }
  return { id: raw.id, kind: 'project', deletedAt, deletedBy, reason, project, detachedMatters };
}

/** Seed the root-only projects-matters setting row in Store without overwriting existing user state. */
export function ensureProjectsMattersSetting(store) {
  store.db.prepare('INSERT OR IGNORE INTO settings VALUES (?, 0, ?)').run(
    PROJECTS_MATTERS_SETTING_ID,
    JSON.stringify(defaultProjectsMattersValue()),
  );
}

function readNormalized(store) {
  const row = store.setting(PROJECTS_MATTERS_SETTING_ID);
  return { revision: row.revision, state: normalizeState(row.value) };
}

export function getMatterById(store, matterId) {
  if (typeof matterId !== 'string' || !MATTER_ID_PATTERN.test(matterId)) return null;
  const { state } = readNormalized(store);
  const matter = state.matters.find(item => item.id === matterId);
  if (!matter) return null;
  const project = matter.projectId ? state.projects.find(item => item.id === matter.projectId) || null : null;
  return { matter, project };
}

export function findMatterByWorkRef(store, workRef) {
  if (typeof workRef !== 'string' || !WORK_REF_PATTERN.test(workRef)) return null;
  const { state } = readNormalized(store);
  return state.matters.find(item => item.workRefs.includes(workRef)) || null;
}

async function readOrganizationsSnapshot(readOrganizationDirectory) {
  if (typeof readOrganizationDirectory !== 'function') {
    return { organizations: [], organizationsAvailable: false };
  }
  try {
    const directory = await readOrganizationDirectory();
    if (!directory || directory.configured === false || !Array.isArray(directory.organizations)) {
      return { organizations: [], organizationsAvailable: false };
    }
    const rootId = typeof directory.rootId === 'string' && directory.rootId ? directory.rootId : 'root';
    const organizations = directory.organizations
      .filter(org => org && typeof org.id === 'string' && ORG_ID_PATTERN.test(org.id) && org.parentId === rootId)
      .map(org => ({
        id: org.id,
        name: typeof org.name === 'string' && org.name.trim() ? org.name.trim() : org.id,
        brainName: typeof org.brainName === 'string' ? org.brainName : '',
        phase: typeof org.phase === 'string' ? org.phase : 'unknown',
        description: typeof org.description === 'string' ? org.description.trim() : '',
      }));
    return { organizations, organizationsAvailable: true };
  } catch {
    return { organizations: [], organizationsAvailable: false };
  }
}

function countFilesByWorkRef(store, readTurnArtifacts) {
  const byWorkRef = new Map();
  let turns = [];
  try {
    turns = typeof readTurnArtifacts === 'function' ? readTurnArtifacts() : store.turns();
  } catch { turns = []; }
  if (!Array.isArray(turns)) return byWorkRef;
  for (const turn of turns) {
    if (!Array.isArray(turn?.artifacts) || !turn.artifacts.length) continue;
    const refs = [...new Set([
      ...(turn.workRefs || []).map(r => (typeof r === 'string' ? r : r?.workRef)),
      ...(turn.gatewayReceipts || []).map(r => r?.workRef),
    ].filter(Boolean))];
    for (const workRef of refs) {
      let urls = byWorkRef.get(workRef);
      if (!urls) { urls = new Set(); byWorkRef.set(workRef, urls); }
      for (const art of turn.artifacts) {
        if (typeof art?.url === 'string' && VALID_ARTIFACT_URL.test(art.url)) urls.add(art.url);
      }
    }
  }
  return byWorkRef;
}

export async function readProjectsMattersView(store, { readOrganizationDirectory, readTurnArtifacts } = {}) {
  const { revision, state } = readNormalized(store);
  const { organizations, organizationsAvailable } = await readOrganizationsSnapshot(readOrganizationDirectory);
  const filesByWorkRef = countFilesByWorkRef(store, readTurnArtifacts);

  const matters = state.matters.map(matter => {
    const fileUrls = new Set();
    for (const ref of matter.workRefs) {
      const urls = filesByWorkRef.get(ref);
      if (urls) for (const url of urls) fileUrls.add(url);
    }
    return {
      ...matter,
      ticketCount: matter.workRefs.length,
      fileCount: fileUrls.size,
    };
  });

  return {
    revision,
    projects: state.projects,
    matters,
    trash: state.trash,
    organizations,
    organizationsAvailable,
    milestones: MILESTONES,
    limits: LIMITS,
  };
}

function saveWithCas(store, expectedRevision, mutator) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new UserError('项目与事项版本不正确', 400);
  }
  return store.atomic(() => {
    const { revision, state } = readNormalized(store);
    if (revision !== expectedRevision) {
      throw Object.assign(new UserError('项目与事项已在其他窗口更新，请重新加载后再试', 409), { code: 'CAS_CONFLICT' });
    }
    const nextState = mutator(structuredClone(state));
    if (nextState.projects.length > LIMITS.maxProjects) {
      throw new UserError(`项目数量已达上限 (${LIMITS.maxProjects})`, 400);
    }
    if (nextState.matters.length > LIMITS.maxMatters) {
      throw new UserError(`事项数量已达上限 (${LIMITS.maxMatters})`, 400);
    }
    return store.save(PROJECTS_MATTERS_SETTING_ID, expectedRevision, nextState);
  });
}

function assertUniqueProjectName(projects, name, excludeId = null) {
  const lower = name.toLowerCase();
  if (projects.some(item => item.id !== excludeId && item.name.toLowerCase() === lower)) {
    throw new UserError('已存在同名项目，请换一个项目名称', 409);
  }
}

function validateOptionalOrgId(orgId) {
  if (orgId === undefined || orgId === null || orgId === '') return null;
  if (typeof orgId !== 'string' || !ORG_ID_PATTERN.test(orgId)) {
    throw new UserError('默认归口部门标识不正确', 400);
  }
  return orgId;
}

function validateUpstreamDeps(state, rawDeps) {
  if (rawDeps === undefined || rawDeps === null) return [];
  if (!Array.isArray(rawDeps)) throw new UserError('项目前置依赖格式不正确', 400);
  if (rawDeps.length > LIMITS.maxUpstreamDeps) {
    throw new UserError(`项目前置依赖最多设置 ${LIMITS.maxUpstreamDeps} 项`, 400);
  }
  const validIds = new Set(state.matters.map(m => m.id));
  const seen = new Set();
  const list = [];
  for (const id of rawDeps) {
    if (typeof id !== 'string' || !MATTER_ID_PATTERN.test(id) || !validIds.has(id)) {
      throw new UserError('前置依赖指向的事项不存在，请刷新后重试', 400);
    }
    if (!seen.has(id)) {
      seen.add(id);
      list.push(id);
    }
  }
  return list;
}

function validateDepIds(state, selfId, rawDeps) {
  if (rawDeps === undefined || rawDeps === null) return [];
  if (!Array.isArray(rawDeps)) throw new UserError('事项前置依赖格式不正确', 400);
  if (rawDeps.length > LIMITS.maxMatterDepIds) {
    throw new UserError(`事项前置依赖最多设置 ${LIMITS.maxMatterDepIds} 项`, 400);
  }
  const byId = new Map(state.matters.map(m => [m.id, m]));
  const seen = new Set();
  const list = [];
  for (const id of rawDeps) {
    if (typeof id !== 'string' || !MATTER_ID_PATTERN.test(id)) {
      throw new UserError('前置依赖事项标识格式不正确', 400);
    }
    if (selfId && id === selfId) {
      throw new UserError('前置依赖不能指向事项自身', 400);
    }
    if (!byId.has(id)) {
      throw new UserError('前置依赖指向的事项不存在，请刷新后重试', 400);
    }
    if (!seen.has(id)) {
      seen.add(id);
      list.push(id);
    }
  }
  if (selfId && byId.has(selfId) && list.length) {
    const queue = [...list];
    const visited = new Set(list);
    while (queue.length) {
      const curId = queue.shift();
      if (curId === selfId) {
        throw new UserError('前置依赖不能形成循环依赖', 400);
      }
      const cur = byId.get(curId);
      for (const upstream of (cur?.depIds || [])) {
        if (upstream === selfId) {
          throw new UserError('前置依赖不能形成循环依赖', 400);
        }
        if (!visited.has(upstream)) {
          visited.add(upstream);
          queue.push(upstream);
        }
      }
    }
  }
  return list;
}

const MATTER_STATUS_LABELS = Object.freeze({
  attention: '待我处理',
  active: '正在推进',
  blocked: '卡点与待定',
  plan: '计划与需求',
  idea: '备忘与想法',
  paused: '已搁置',
  done: '已完成',
  cancelled: '已取消',
});

export async function mutateProject(store, input, options = {}) {
  const allowedKeys = ['revision', 'action', 'id', 'name', 'mode', 'defaultOrgId', 'goal', 'guardrails', 'groups', 'upstreamDeps', 'defaultTagIds', 'logText', 'reason'];
  rejectUnknownKeys(input, allowedKeys, '项目请求格式不正确');
  const { revision, action } = input;
  if (!['create', 'update', 'delete', 'add_log'].includes(action)) throw new UserError('不支持的项目操作', 400);

  saveWithCas(store, revision, state => {
    const timestamp = nowIso();
    if (action === 'create') {
      const id = input.id === undefined ? makeId('proj') : input.id;
      if (typeof id !== 'string' || !PROJECT_ID_PATTERN.test(id) || RESERVED_PROJECT_IDS.has(id)) {
        throw new UserError('项目标识格式不正确或使用了保留名称', 400);
      }
      if (state.projects.some(item => item.id === id)) throw new UserError('项目标识已存在', 409);
      const name = cleanSingleLine(input.name ?? '', LIMITS.maxProjectNameChars, '项目名称');
      assertUniqueProjectName(state.projects, name);
      const mode = input.mode === undefined ? 'sj' : input.mode;
      if (!PROJECT_MODES.includes(mode)) throw new UserError('项目推进方式不正确', 400);
      const defaultOrgId = mode === 'external' ? null : validateOptionalOrgId(input.defaultOrgId);
      const goal = input.goal === undefined ? '' : cleanMultiLine(input.goal, LIMITS.maxProjectGoalChars, '项目目标');
      const guardrails = input.guardrails === undefined ? '' : cleanMultiLine(input.guardrails, LIMITS.maxProjectGuardrailsChars, '默认约束与护栏');
      const groups = normalizeProjectGroups(input.groups);
      const upstreamDeps = validateUpstreamDeps(state, input.upstreamDeps);
      const defaultTagIds = normalizeDefaultTagIds(input.defaultTagIds, store);
      state.projects.push({
        id,
        name,
        mode,
        defaultOrgId,
        goal,
        guardrails,
        groups,
        upstreamDeps,
        logs: [{ id: makeId('plog'), at: timestamp, text: '创建项目。' }],
        defaultTagIds,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      return state;
    }

    if (typeof input.id !== 'string' || !PROJECT_ID_PATTERN.test(input.id)) {
      throw new UserError('项目标识不正确', 400);
    }
    const index = state.projects.findIndex(item => item.id === input.id);
    if (index === -1) throw new UserError('未找到目标项目，请刷新后重试', 404);

    if (action === 'delete') {
      const reason = input.reason === undefined ? '' : cleanSingleLine(input.reason, LIMITS.maxDeleteReasonChars, '删除原因', { required: false });
      const deletedProject = structuredClone(state.projects[index]);
      const detachedMatters = [];
      state.projects.splice(index, 1);
      for (const matter of state.matters) {
        if (matter.projectId === input.id) {
          const downgradedToPlan = Boolean(deletedProject?.mode === 'external' && !matter.workRefs.length && ['attention', 'active', 'blocked', 'paused'].includes(matter.status));
          detachedMatters.push({
            matterId: matter.id,
            group: matter.group || '',
            prevStatus: matter.status,
            downgradedToPlan,
          });
          matter.projectId = null;
          matter.group = '';
          if (downgradedToPlan) {
            matter.status = 'plan';
          }
          matter.updatedAt = timestamp;
        }
      }
      const trashEntry = {
        id: makeId('trash'),
        kind: 'project',
        deletedAt: timestamp,
        deletedBy: options.deletedBy === 'jarvis' ? 'jarvis' : 'user',
        reason,
        project: deletedProject,
        detachedMatters,
      };
      state.trash = [trashEntry, ...(state.trash || [])].slice(0, LIMITS.maxTrashEntries);
      return state;
    }

    const project = state.projects[index];
    if (action === 'add_log') {
      const logText = cleanSingleLine(input.logText ?? '', LIMITS.maxProjectLogChars, '项目进展记录');
      pushProjectLog(project, logText, { at: timestamp });
      project.updatedAt = timestamp;
      return state;
    }

    if (input.name !== undefined) {
      const name = cleanSingleLine(input.name, LIMITS.maxProjectNameChars, '项目名称');
      assertUniqueProjectName(state.projects, name, project.id);
      project.name = name;
    }
    if (input.mode !== undefined) {
      if (!PROJECT_MODES.includes(input.mode)) throw new UserError('项目推进方式不正确', 400);
      project.mode = input.mode;
      if (project.mode === 'external') project.defaultOrgId = null;
    }
    if (input.defaultOrgId !== undefined) {
      project.defaultOrgId = project.mode === 'external' ? null : validateOptionalOrgId(input.defaultOrgId);
    }
    if (input.goal !== undefined) {
      project.goal = cleanMultiLine(input.goal, LIMITS.maxProjectGoalChars, '项目目标');
    }
    if (input.guardrails !== undefined) {
      project.guardrails = cleanMultiLine(input.guardrails, LIMITS.maxProjectGuardrailsChars, '默认约束与护栏');
    }
    if (input.groups !== undefined) {
      project.groups = normalizeProjectGroups(input.groups);
    }
    if (input.upstreamDeps !== undefined) {
      project.upstreamDeps = validateUpstreamDeps(state, input.upstreamDeps);
    }
    if (input.defaultTagIds !== undefined) project.defaultTagIds = normalizeDefaultTagIds(input.defaultTagIds, store);
    project.updatedAt = timestamp;
    return state;
  });

  return readProjectsMattersView(store, options);
}

function assertDepsSatisfied(state, matter) {
  const unmet = (matter.depIds || [])
    .map(depId => state.matters.find(item => item.id === depId))
    .filter(dep => dep && dep.status !== 'done');
  if (unmet.length) {
    throw new UserError(`需先完成前置「${unmet[0].title}」后才能标记完成`, 409);
  }
}

function validateProjectRef(state, projectId) {
  if (projectId === undefined || projectId === null || projectId === '') return null;
  if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId) || !state.projects.some(item => item.id === projectId)) {
    throw new UserError('所属项目不存在，请刷新后重试', 400);
  }
  return projectId;
}

function validateMilestone(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || !MILESTONES.includes(value)) {
    throw new UserError('目标完成阶段不在可选范围内', 400);
  }
  return value;
}

export async function mutateMatter(store, input, options = {}) {
  const allowedKeys = [
    'revision', 'action', 'id', 'projectId', 'title', 'scope', 'involvement', 'targetMilestone',
    'acceptanceCriteria', 'pinned', 'status', 'group', 'nextAction', 'note', 'depIds',
    'logText', 'ids', 'targetProjectId', 'targetGroup', 'targetStatus',
    'optionId', 'optionIndex', 'nextMilestone', 'reason',
  ];
  rejectUnknownKeys(input, allowedKeys, '事项请求格式不正确');
  const { revision, action } = input;
  const actions = [
    'create', 'update', 'promote', 'pause', 'resume', 'record_decision',
    'accept_done', 'accept_advance', 'close_early', 'cancel', 'reopen', 'delete',
    'add_log', 'mark_done', 'restore_plan', 'batch_dispatch', 'assign',
  ];
  if (!actions.includes(action)) throw new UserError('不支持的事项操作', 400);

  saveWithCas(store, revision, state => {
    const timestamp = nowIso();
    if (action === 'create') {
      const id = input.id === undefined ? makeId('m') : input.id;
      if (typeof id !== 'string' || !MATTER_ID_PATTERN.test(id)) throw new UserError('事项标识格式不正确', 400);
      if (state.matters.some(item => item.id === id)) throw new UserError('事项标识已存在', 409);
      const title = cleanSingleLine(input.title ?? '', LIMITS.maxMatterTitleChars, '事项标题');
      const projectId = validateProjectRef(state, input.projectId);
      const status = input.status === undefined ? 'active' : input.status;
      if (!['active', 'blocked', 'plan', 'idea'].includes(status)) {
        throw new UserError('新建事项状态不在可选范围内', 400);
      }
      const group = projectId && input.group !== undefined
        ? cleanSingleLine(input.group, LIMITS.maxGroupNameChars, '分类模块', { required: false })
        : '';
      const scope = input.scope === undefined ? '' : cleanMultiLine(input.scope, LIMITS.maxMatterScopeChars, '目标与边界');
      const nextAction = input.nextAction === undefined ? '' : cleanMultiLine(input.nextAction, LIMITS.maxMatterNextActionChars, '下一步动作');
      const note = input.note === undefined ? '' : cleanSingleLine(input.note, LIMITS.maxMatterNoteChars, '重点标注', { required: false });
      const depIds = validateDepIds(state, id, input.depIds);
      const involvement = input.involvement === undefined ? 'deep' : input.involvement;
      if (!INVOLVEMENT_MODES.includes(involvement)) throw new UserError('介入程度设置不正确', 400);
      const targetMilestone = validateMilestone(input.targetMilestone) || '方案设计';
      const acceptanceCriteria = input.acceptanceCriteria === undefined ? '' : cleanMultiLine(input.acceptanceCriteria, LIMITS.maxCriteriaChars, '验收标准');
      const defaultShortSub = status === 'plan'
        ? '待下发或推进的计划'
        : status === 'blocked'
          ? '存在阻塞卡点，待处理'
          : status === 'idea'
            ? '备忘与想法暂存'
            : '已立项，等待下一步安排';
      const shortSub = status !== 'active' && nextAction
        ? nextAction.split(/\r?\n/)[0].slice(0, LIMITS.maxShortSubChars)
        : defaultShortSub;
      const createLogText = status === 'idea'
        ? '速记入暂存或备忘'
        : status === 'plan'
          ? '记入计划清单'
          : status === 'blocked'
            ? '记为卡点与待定事项'
            : '创建事项并纳入项目跟进';
      const matter = normalizeStoredMatter({
        id,
        projectId,
        title,
        group,
        scope,
        nextAction,
        note,
        depIds,
        involvement,
        targetMilestone,
        acceptanceCriteria,
        status,
        actionType: null,
        pinned: Boolean(input.pinned),
        priority: 0,
        needAction: '',
        shortSub,
        options: [],
        acceptanceChecks: [],
        workRefs: [],
        activeWorkRef: null,
        activeQuestionId: null,
        conversationId: null,
        timeline: [{ at: timestamp, text: createLogText, wait: status === 'blocked' }],
        doneAt: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      state.matters.unshift(matter);
      return state;
    }

    if (action === 'batch_dispatch') {
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > LIMITS.maxBatchIds) {
        throw new UserError(`批量下发需选择 1–${LIMITS.maxBatchIds} 项事项`, 400);
      }
      const uniqueIds = [];
      const seen = new Set();
      for (const rawId of input.ids) {
        if (typeof rawId !== 'string' || !MATTER_ID_PATTERN.test(rawId)) {
          throw new UserError('事项标识格式不正确', 400);
        }
        if (!seen.has(rawId)) {
          seen.add(rawId);
          uniqueIds.push(rawId);
        }
      }
      const targets = [];
      for (const mid of uniqueIds) {
        const m = state.matters.find(item => item.id === mid);
        if (!m) throw new UserError('包含不存在的事项，请刷新后重试', 404);
        const proj = m.projectId ? state.projects.find(p => p.id === m.projectId) : null;
        if (!proj || proj.mode === 'external') {
          throw new UserError('只有接入 SuperJarvis 的项目事项才支持下发，请先归入对应项目', 400);
        }
        if (m.status === 'attention') {
          throw new UserError('待你拍板或验收的事项请先处理后再下发', 409);
        }
        if (['done', 'cancelled'].includes(m.status)) {
          throw new UserError('已结束或已取消的事项不能下发', 409);
        }
        targets.push({ matter: m, proj });
      }
      const groupedTitles = new Map();
      for (const { matter, proj } of targets) {
        matter.status = 'active';
        matter.actionType = null;
        matter.activeQuestionId = null;
        matter.needAction = '';
        matter.options = [];
        matter.acceptanceChecks = [];
        matter.doneAt = null;
        matter.shortSub = '已下发至集团贾维斯承接推进';
        pushTimeline(matter, '在项目管理中一键下发至集团贾维斯', { at: timestamp });
        matter.updatedAt = timestamp;
        if (!groupedTitles.has(proj.id)) groupedTitles.set(proj.id, { proj, titles: [] });
        groupedTitles.get(proj.id).titles.push(matter.title);
      }
      for (const { proj, titles } of groupedTitles.values()) {
        pushProjectLog(proj, `已下发 ${titles.length} 项需求：${titles.join('、')}`, { at: timestamp });
        proj.updatedAt = timestamp;
      }
      return state;
    }

    if (typeof input.id !== 'string' || !MATTER_ID_PATTERN.test(input.id)) throw new UserError('事项标识不正确', 400);
    const index = state.matters.findIndex(item => item.id === input.id);
    if (index === -1) throw new UserError('未找到目标事项，请刷新后重试', 404);
    const matter = state.matters[index];

    if (action === 'delete') {
      const reason = input.reason === undefined ? '' : cleanSingleLine(input.reason, LIMITS.maxDeleteReasonChars, '删除原因', { required: false });
      const deletedMatter = structuredClone(matter);
      const referencedByMatters = [];
      const referencedByProjects = [];
      state.matters.splice(index, 1);
      for (const m of state.matters) {
        if (Array.isArray(m.depIds) && m.depIds.includes(input.id)) {
          referencedByMatters.push(m.id);
          m.depIds = m.depIds.filter(d => d !== input.id);
          m.updatedAt = timestamp;
        }
      }
      for (const p of state.projects) {
        if (Array.isArray(p.upstreamDeps) && p.upstreamDeps.includes(input.id)) {
          referencedByProjects.push(p.id);
          p.upstreamDeps = p.upstreamDeps.filter(d => d !== input.id);
          p.updatedAt = timestamp;
        }
      }
      const trashEntry = {
        id: makeId('trash'),
        kind: 'matter',
        deletedAt: timestamp,
        deletedBy: options.deletedBy === 'jarvis' ? 'jarvis' : 'user',
        reason,
        matter: deletedMatter,
        referencedByMatters,
        referencedByProjects,
      };
      state.trash = [trashEntry, ...(state.trash || [])].slice(0, LIMITS.maxTrashEntries);
      return state;
    }

    if (action === 'update') {
      const notes = [];
      if (input.title !== undefined) {
        const title = cleanSingleLine(input.title, LIMITS.maxMatterTitleChars, '事项标题');
        if (title !== matter.title) { matter.title = title; notes.push('修改事项标题'); }
      }
      if (input.scope !== undefined) {
        matter.scope = cleanMultiLine(input.scope, LIMITS.maxMatterScopeChars, '目标与边界');
      }
      if (input.nextAction !== undefined) {
        matter.nextAction = cleanMultiLine(input.nextAction, LIMITS.maxMatterNextActionChars, '下一步动作');
      }
      if (input.note !== undefined) {
        matter.note = cleanSingleLine(input.note, LIMITS.maxMatterNoteChars, '重点标注', { required: false });
      }
      if (input.depIds !== undefined) {
        matter.depIds = validateDepIds(state, matter.id, input.depIds);
      }
      if (input.acceptanceCriteria !== undefined) {
        matter.acceptanceCriteria = cleanMultiLine(input.acceptanceCriteria, LIMITS.maxCriteriaChars, '验收标准');
      }
      if (input.targetMilestone !== undefined) {
        const ms = validateMilestone(input.targetMilestone);
        if (ms !== matter.targetMilestone) {
          matter.targetMilestone = ms;
          if (ms) notes.push(`目标完成阶段调整为「${ms}」`);
        }
      }
      if (input.involvement !== undefined) {
        if (!INVOLVEMENT_MODES.includes(input.involvement)) throw new UserError('介入程度设置不正确', 400);
        if (input.involvement !== matter.involvement) {
          matter.involvement = input.involvement;
          notes.push(input.involvement === 'auto' ? '切换为「托管少打扰」' : '切换回「重点参与」');
        }
      }
      if (input.pinned !== undefined) {
        if (typeof input.pinned !== 'boolean') throw new UserError('置顶标记须为布尔值', 400);
        matter.pinned = input.pinned;
      }
      if (input.projectId !== undefined) {
        const nextProjId = validateProjectRef(state, input.projectId);
        if (nextProjId !== matter.projectId) {
          const nextProjObj = nextProjId ? state.projects.find(p => p.id === nextProjId) : null;
          matter.projectId = nextProjId;
          if (input.group === undefined) {
            if (!nextProjObj || !nextProjObj.groups?.includes(matter.group)) matter.group = '';
          }
          notes.push(`归入「${nextProjObj?.name || '未归类'}」`);
        }
      }
      if (input.group !== undefined) {
        matter.group = matter.projectId
          ? cleanSingleLine(input.group, LIMITS.maxGroupNameChars, '分类模块', { required: false })
          : '';
      }
      if (input.status !== undefined) {
        if (!MATTER_STATUSES.includes(input.status)) throw new UserError('事项状态不在可选范围内', 400);
        if (input.status !== matter.status) {
          const prevStatus = matter.status;
          if (input.status === 'done') assertDepsSatisfied(state, matter);
          matter.status = input.status;
          if (input.status === 'done') {
            matter.doneAt = matter.doneAt || timestamp;
          } else if (prevStatus === 'done') {
            matter.doneAt = null;
          }
          if (input.status !== 'attention') {
            matter.actionType = null;
            matter.activeQuestionId = null;
            matter.needAction = '';
            matter.options = [];
            matter.acceptanceChecks = [];
          }
          notes.push(`状态调整为「${MATTER_STATUS_LABELS[input.status] || input.status}」`);
        }
      }
      if (notes.length) pushTimeline(matter, notes.join('；'), { at: timestamp });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'assign') {
      const nextProjId = validateProjectRef(state, input.targetProjectId);
      const nextProjObj = nextProjId ? state.projects.find(p => p.id === nextProjId) : null;
      const nextGroup = nextProjId && input.targetGroup !== undefined
        ? cleanSingleLine(input.targetGroup, LIMITS.maxGroupNameChars, '分类模块', { required: false })
        : '';
      matter.projectId = nextProjId;
      matter.group = nextGroup;
      if (input.targetStatus !== undefined) {
        if (!['plan', 'active', 'idea', 'blocked'].includes(input.targetStatus)) {
          throw new UserError('目标状态不在可选范围内', 400);
        }
        matter.status = input.targetStatus;
        matter.doneAt = null;
        if (matter.status !== 'attention') {
          matter.actionType = null;
          matter.activeQuestionId = null;
          matter.needAction = '';
          matter.options = [];
          matter.acceptanceChecks = [];
        }
      }
      pushTimeline(matter, `归入「${nextProjObj?.name || '未归类'}」`, { at: timestamp });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'add_log') {
      const logText = cleanSingleLine(input.logText ?? '', LIMITS.maxTimelineTextChars, '进展记录');
      pushTimeline(matter, logText, { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'mark_done') {
      if (['done', 'cancelled'].includes(matter.status)) {
        throw new UserError('已结束或已取消的事项不能重复完成', 409);
      }
      assertDepsSatisfied(state, matter);
      const prevStatus = matter.status;
      matter.status = 'done';
      matter.doneAt = timestamp;
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.needAction = '';
      matter.options = [];
      matter.acceptanceChecks = [];
      matter.shortSub = '已完成';
      pushTimeline(matter, `标记为已完成（原处于「${MATTER_STATUS_LABELS[prevStatus] || prevStatus}」）`, { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.updatedAt = timestamp;
      if (matter.projectId) {
        const proj = state.projects.find(p => p.id === matter.projectId);
        pushProjectLog(proj, `完成「${matter.title}」。`, { at: timestamp });
      }
      return state;
    }

    if (action === 'restore_plan') {
      if (!['done', 'cancelled', 'paused'].includes(matter.status)) {
        throw new UserError('只有已完成、已取消或已搁置的事项才能恢复到计划', 409);
      }
      matter.status = 'plan';
      matter.doneAt = null;
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.needAction = '';
      matter.options = [];
      matter.acceptanceChecks = [];
      matter.shortSub = matter.nextAction ? matter.nextAction.split(/\r?\n/)[0].slice(0, LIMITS.maxShortSubChars) : '已恢复到计划与需求';
      pushTimeline(matter, '恢复到「计划与需求」', { at: timestamp });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'promote') {
      const maxPeer = state.matters
        .filter(item => item.id !== matter.id && item.status === matter.status)
        .reduce((max, item) => Math.max(max, item.priority || 0), 0);
      matter.priority = Math.max(matter.priority || 0, maxPeer) + 1;
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'pause') {
      if (!['attention', 'active', 'blocked', 'plan'].includes(matter.status)) throw new UserError('只有进行中、计划中或待处理的事项才能搁置', 409);
      const reason = input.reason === undefined ? '' : cleanSingleLine(input.reason, LIMITS.maxShortSubChars, '搁置说明', { required: false });
      matter.status = 'paused';
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.shortSub = reason ? `已搁置：${reason}` : '已暂缓推进，可随时恢复';
      pushTimeline(matter, reason ? `用户搁置该事项（${reason}）` : '用户暂搁置该事项，等待后续恢复', { at: timestamp });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'resume') {
      if (matter.status !== 'paused') throw new UserError('只有已搁置的事项才能恢复推进', 409);
      matter.status = 'active';
      matter.actionType = null;
      matter.shortSub = '已恢复推进，等待团队接续';
      pushTimeline(matter, '用户恢复推进该事项', { at: timestamp });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'record_decision') {
      if (matter.status !== 'attention') throw new UserError('当前事项不在待拍板/待处理状态', 409);
      let chosen = null;
      if (typeof input.optionId === 'string') chosen = matter.options.find(opt => opt.id === input.optionId) || null;
      else if (Number.isSafeInteger(input.optionIndex)) chosen = matter.options[input.optionIndex] || null;
      if (matter.options.length && !chosen) throw new UserError('未找到所选方案，请刷新后重试', 400);
      const label = chosen?.title || (input.reason ? cleanSingleLine(input.reason, LIMITS.maxOptionTitleChars, '确认决定') : '用户确认推进');
      matter.status = 'active';
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.needAction = '';
      matter.options = [];
      matter.shortSub = `已确认方案：${label}`.slice(0, LIMITS.maxShortSubChars);
      pushTimeline(matter, `用户拍板：${label}`, { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.updatedAt = timestamp;
      if (matter.projectId) {
        const proj = state.projects.find(p => p.id === matter.projectId);
        pushProjectLog(proj, `已拍板「${matter.title}」→ ${label}`, { at: timestamp });
      }
      return state;
    }

    if (action === 'accept_done') {
      if (!['attention', 'active'].includes(matter.status)) {
        throw new UserError('只有待处理或推进中的事项才能执行验收操作', 409);
      }
      const doneMilestone = matter.targetMilestone || '当前阶段';
      matter.status = 'done';
      matter.doneAt = timestamp;
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.needAction = '';
      matter.options = [];
      matter.acceptanceChecks = [];
      matter.shortSub = `已验收通过「${doneMilestone}」，事项完成`;
      pushTimeline(matter, `验收通过「${doneMilestone}」，事项完成`, { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.updatedAt = timestamp;
      if (matter.projectId) {
        const proj = state.projects.find(p => p.id === matter.projectId);
        pushProjectLog(proj, `验收完成「${matter.title}」（${doneMilestone}）。`, { at: timestamp });
      }
      return state;
    }

    if (action === 'accept_advance') {
      if (!['attention', 'active'].includes(matter.status)) {
        throw new UserError('只有待处理或推进中的事项才能执行验收操作', 409);
      }
      const prev = matter.targetMilestone || '方案设计';
      const prevIdx = MILESTONES.indexOf(prev);
      const defaultNext = MILESTONES[Math.min(Math.max(prevIdx, 0) + 1, MILESTONES.length - 1)];
      const next = input.nextMilestone !== undefined ? validateMilestone(input.nextMilestone) : defaultNext;
      if (!next) throw new UserError('下一目标阶段不能为空', 400);
      matter.targetMilestone = next;
      matter.status = 'active';
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.needAction = '';
      matter.options = [];
      matter.acceptanceChecks = [];
      matter.shortSub = `已验收「${prev}」，正推进至「${next}」`;
      pushTimeline(matter, `已验收「${prev}」，继续推进至「${next}」`, { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'close_early') {
      if (['done', 'cancelled'].includes(matter.status)) {
        throw new UserError('已结束或已取消的事项不能重复结项或取消', 409);
      }
      matter.status = 'done';
      matter.doneAt = timestamp;
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.needAction = '';
      matter.options = [];
      matter.acceptanceChecks = [];
      matter.shortSub = matter.workRefs.length ? '已提前结项并请求停止关联工单' : '用户确认提前结项';
      pushTimeline(matter, matter.shortSub, { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.updatedAt = timestamp;
      if (matter.projectId) {
        const proj = state.projects.find(p => p.id === matter.projectId);
        pushProjectLog(proj, `提前结项「${matter.title}」。`, { at: timestamp });
      }
      return state;
    }

    if (action === 'cancel') {
      if (['done', 'cancelled'].includes(matter.status)) {
        throw new UserError('已结束或已取消的事项不能重复结项或取消', 409);
      }
      matter.status = 'cancelled';
      matter.doneAt = null;
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.needAction = '';
      matter.options = [];
      matter.acceptanceChecks = [];
      matter.shortSub = '已取消，后续执行终止';
      pushTimeline(matter, '用户取消该事项，终止后续排期', { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'reopen') {
      if (!['done', 'cancelled'].includes(matter.status)) throw new UserError('只有已结束或已取消的事项才能重新打开', 409);
      matter.status = 'active';
      matter.doneAt = null;
      matter.actionType = null;
      matter.shortSub = '已重新打开，等待下一步安排';
      pushTimeline(matter, '用户重新打开该事项', { at: timestamp });
      matter.updatedAt = timestamp;
      return state;
    }

    return state;
  });

  return readProjectsMattersView(store, options);
}

/** Restore, purge, or empty soft-deleted projects and matters from the persistent trash bin. */
export async function mutateTrash(store, input, options = {}) {
  const allowedKeys = ['revision', 'action', 'trashId'];
  rejectUnknownKeys(input, allowedKeys, '回收站请求格式不正确');
  const { revision, action } = input;
  if (!['restore', 'purge', 'empty'].includes(action)) throw new UserError('不支持的回收站操作', 400);

  saveWithCas(store, revision, state => {
    const timestamp = nowIso();
    if (!Array.isArray(state.trash)) state.trash = [];

    if (action === 'empty') {
      state.trash = [];
      return state;
    }

    if (typeof input.trashId !== 'string' || !TRASH_ID_PATTERN.test(input.trashId)) {
      throw new UserError('回收站条目标识不正确', 400);
    }
    const trashIdx = state.trash.findIndex(item => item.id === input.trashId);
    if (trashIdx === -1) throw new UserError('未找到可还原的回收站记录，请刷新后重试', 404);

    if (action === 'purge') {
      state.trash.splice(trashIdx, 1);
      return state;
    }

    const entry = state.trash[trashIdx];
    if (entry.kind === 'matter') {
      if (state.matters.length >= LIMITS.maxMatters) {
        throw new UserError(`事项数量已达上限 (${LIMITS.maxMatters})，请先清理后再还原`, 400);
      }
      const existingMatterIds = new Set(state.matters.map(m => m.id));
      const validProjectIds = new Set(state.projects.map(p => p.id));
      const restoredId = existingMatterIds.has(entry.matter.id) ? makeId('m') : entry.matter.id;
      const restoredProjectId = entry.matter.projectId && validProjectIds.has(entry.matter.projectId) ? entry.matter.projectId : null;
      const restoredProject = restoredProjectId ? state.projects.find(p => p.id === restoredProjectId) : null;
      const restoredGroup = restoredProject && restoredProject.groups.includes(entry.matter.group) ? entry.matter.group : '';
      const restoredMatter = normalizeStoredMatter({
        ...entry.matter,
        id: restoredId,
        projectId: restoredProjectId,
        group: restoredGroup,
        depIds: (entry.matter.depIds || []).filter(id => id !== restoredId && existingMatterIds.has(id)),
        updatedAt: timestamp,
      }, validProjectIds);
      pushTimeline(restoredMatter, '从回收站还原该事项', { at: timestamp, workRef: restoredMatter.activeWorkRef || undefined });
      state.matters.unshift(restoredMatter);

      for (const peerId of (entry.referencedByMatters || [])) {
        const peer = state.matters.find(m => m.id === peerId);
        if (!peer || peer.id === restoredMatter.id || peer.depIds.includes(restoredMatter.id)) continue;
        if (peer.depIds.length >= LIMITS.maxMatterDepIds) continue;
        try {
          peer.depIds = validateDepIds(state, peer.id, [...peer.depIds, restoredMatter.id]);
          peer.updatedAt = timestamp;
        } catch { /* Ignore cycle/invalid re-link */ }
      }
      for (const projId of (entry.referencedByProjects || [])) {
        const proj = state.projects.find(p => p.id === projId);
        if (!proj || proj.upstreamDeps.includes(restoredMatter.id)) continue;
        if (proj.upstreamDeps.length >= LIMITS.maxUpstreamDeps) continue;
        proj.upstreamDeps = [...proj.upstreamDeps, restoredMatter.id];
        proj.updatedAt = timestamp;
      }

      state.trash.splice(trashIdx, 1);
      return state;
    }

    // entry.kind === 'project'
    if (state.projects.length >= LIMITS.maxProjects) {
      throw new UserError(`项目数量已达上限 (${LIMITS.maxProjects})，请先清理后再还原`, 400);
    }
    const existingIds = new Set(state.projects.map(p => p.id));
    const restoredId = existingIds.has(entry.project.id) ? makeId('proj') : entry.project.id;
    let restoredName = entry.project.name;
    const lowerNames = new Set(state.projects.map(p => p.name.toLowerCase()));
    if (lowerNames.has(restoredName.toLowerCase())) {
      let resolved = null;
      for (let n = 1; n <= 99; n++) {
        const suffix = n === 1 ? '（已还原）' : `（已还原 ${n}）`;
        const base = restoredName.slice(0, Math.max(1, LIMITS.maxProjectNameChars - suffix.length)).trimEnd();
        const candidate = `${base}${suffix}`;
        if (!lowerNames.has(candidate.toLowerCase())) {
          resolved = candidate;
          break;
        }
      }
      if (!resolved) throw new UserError('已存在同名项目且无法自动重命名，请先重命名后再还原', 409);
      restoredName = resolved;
    }
    const validMatterIds = new Set(state.matters.map(m => m.id));
    const restoredProject = normalizeStoredProject({
      ...entry.project,
      id: restoredId,
      name: restoredName,
      upstreamDeps: (entry.project.upstreamDeps || []).filter(id => validMatterIds.has(id)),
      updatedAt: timestamp,
    });
    pushProjectLog(restoredProject, '从回收站还原项目。', { at: timestamp });
    state.projects.push(restoredProject);

    const detachByMatterId = new Map((entry.detachedMatters || []).map(d => [d.matterId, d]));
    for (const m of state.matters) {
      const det = detachByMatterId.get(m.id);
      if (!det || m.projectId !== null) continue;
      m.projectId = restoredProject.id;
      m.group = restoredProject.groups.includes(det.group) ? det.group : '';
      if (det.downgradedToPlan && m.status === 'plan') {
        if (['active', 'blocked', 'paused'].includes(det.prevStatus)) {
          m.status = det.prevStatus;
        } else if (det.prevStatus === 'attention') {
          m.status = (m.needAction || m.options?.length) ? 'attention' : 'active';
        }
      }
      pushTimeline(m, `随项目「${restoredProject.name}」从回收站还原归属`, { at: timestamp });
      m.updatedAt = timestamp;
    }

    state.trash.splice(trashIdx, 1);
    return state;
  });

  return readProjectsMattersView(store, options);
}

/** Format compact project & matter digest plus structured `jarvis-matter` output protocol for root Jarvis turns only. */
export function formatProjectsMattersForPrompt(store, { kind = 'user', canReadProjects = false, canWriteProjects = false } = {}) {
  const { state } = readNormalized(store);
  const projectMap = new Map(state.projects.map(p => [p.id, p]));
  const openMatters = state.matters.filter(m => ['attention', 'active', 'blocked', 'paused'].includes(m.status)).slice(0, 30);
  const planCount = state.matters.filter(m => m.status === 'plan').length;
  const ideaCount = state.matters.filter(m => m.status === 'idea').length;
  const unassignedCount = state.matters.filter(m => !m.projectId && !['done', 'cancelled'].includes(m.status)).length;
  const trashCount = state.trash.length;

  const projectLines = state.projects.length
    ? state.projects.map(p => {
      const modeTag = p.mode === 'external' ? '外部人工推进' : (p.defaultOrgId ? `默认部门: ${p.defaultOrgId}` : 'SuperJarvis');
      const goalPart = p.goal ? `｜目标: ${p.goal.slice(0, 100)}` : '';
      const guardPart = p.guardrails ? `｜护栏: ${p.guardrails.slice(0, 120)}` : '';
      return `- [${p.id}] ${p.name}（${modeTag}）${goalPart}${guardPart}`;
    }).join('\n')
    : '（暂无已建项目，需要时可归为未归类 null）';

  const matterLines = openMatters.length
    ? openMatters.map(m => {
      const pName = m.projectId ? (projectMap.get(m.projectId)?.name || m.projectId) : '未归类';
      const refs = m.workRefs.length ? `｜工单: ${m.workRefs.join(',')}` : '';
      return `- [${m.id}] (${pName}) ${m.title}｜状态: ${m.status}${m.actionType ? '/' + m.actionType : ''}｜介入: ${m.involvement}｜阶段: ${m.targetMilestone || '未设定'}${refs}`;
    }).join('\n')
    : '（当前无进行中或待处理事项）';

  const backgroundRules = kind === 'background'
    ? [
      '当前为后台反馈轮次约束：',
      '- 绝不可将 status 设为 done 或 cancelled；若团队已交付目标阶段，请将 status 设为 "attention"、actionType 设为 "accept"，并在 acceptanceChecks 列出 1–5 条实测交付要点供用户验收。',
      '- 绝不可修改 matter.involvement 或项目配置；只能引用本次后台反馈中真实存在的 workRef。',
    ].join('\n')
    : [
      '前台对话规则：',
      '- 纯闲聊、普通咨询、仅查进度或只读调研时，不要输出 ```jarvis-matter``` 代码块，也不要新建事项。',
      '- 当且仅当你为用户立项交办真实工作、更新已有事项阶段，或抛出需要用户拍板/澄清的决策选项时，在回复正文最末尾输出一个 ```jarvis-matter``` JSON 块。',
      '- 用户明示少打扰/全权定夺/直接推进到底时，新建或更新事项可将 involvement 设为 "auto"（托管少打扰）；该策略会自动透传给后台团队，常规实现与通用交互细节无需阻塞反问。',
      ...(canReadProjects ? [`- 用户询问项目计划、待归类暂存、依赖关系、项目进展或回收站内容时，先调用 ${projectReadToolName} 按需查询准确 ID 与详情。`] : []),
      ...(canWriteProjects ? [`- 用户要求记随手记、新建/修改/归类项目或事项、更新外部项目进展/卡点、标完成、设依赖、删除（自动移入回收站可随时还原）或从回收站还原时，直接调用 ${projectWriteToolName} 执行并在回复中简要告知结果（删除时说明已移入回收站可随时还原）；已通过 ${projectWriteToolName} 完成的维护不要再重复输出 \`\`\`jarvis-matter\`\`\` 块。${projectWriteToolName} 不派发后台部门工单，需部门执行时仍调用 jarvis_work_submit。`] : []),
    ].join('\n');

  const extraDigest = kind !== 'background' && (planCount || ideaCount || unassignedCount || trashCount)
    ? `补充概览：另有待推进计划 ${planCount} 项、备忘与想法 ${ideaCount} 项、未归类开放事项 ${unassignedCount} 项、回收站可还原 ${trashCount} 项。`
    : '';

  return [
    '仅集团贾维斯（root）负责维护用户的「项目与事项」视图，子部门无事项概念。用户在右侧「项目与事项」查看并拍板卡片，主对话只展示你的正文与一行事项锚点，不展示底层工单详情和中间文件条。',
    '',
    '当前项目列表：',
    projectLines,
    '',
    '当前活跃事项列表：',
    matterLines,
    ...(extraDigest ? ['', extraDigest] : []),
    '',
    backgroundRules,
    '',
    '如需同步事项状态，在回复正文最末尾附加唯一一个如下 JSON 代码块（仅填写需要建立或更新的字段，用户界面会自动剥离此代码块）：',
    '```jarvis-matter',
    '{"op":"upsert","matterId":"可选，更新已有事项时填写","projectId":"可选项目id或null","title":"事项标题","scope":"目标与边界","targetMilestone":"方案设计|交互 Demo|提交待审 PR|合并 main|更新生产","acceptanceCriteria":"验收标准","status":"active|attention|blocked|paused","actionType":"decide|clarify|accept","needAction":"需要用户决定的1句话","shortSub":"右侧列表1行摘要","options":[{"title":"推荐方案","desc":"简要说明","recommended":true,"replyText":"按方案1推进：..."}],"acceptanceChecks":["已验证要点1"],"workRefs":["仅填真实workRef"],"timelineNote":"本轮进展一句话"}',
    '```',
  ].join('\n');
}

/** Strip complete and streaming partial `jarvis-matter` fenced blocks from model output so raw JSON never reaches UI. */
export function stripMatterDirectiveBlock(text, { streaming = false } = {}) {
  if (typeof text !== 'string' || !text) return '';
  let out = text.replace(MATTER_FENCE_COMPLETE_RE, '');
  if (streaming) {
    out = out.replace(MATTER_FENCE_RE, '');
    // Hide trailing partial fence opener like "\n```jarvis" or "\n```jarvis-mat" mid-stream.
    const tailMatch = /(?:^|\r?\n)(```[a-z-]*)$/i.exec(out);
    if (tailMatch && '```jarvis-matter'.startsWith(tailMatch[1].toLowerCase()) && tailMatch[1].length >= 4) {
      out = out.slice(0, tailMatch.index);
    }
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function parseLastMatterDirective(assistantText) {
  if (typeof assistantText !== 'string' || !assistantText) {
    return { cleanedText: '', directive: null };
  }
  let lastValid = null;
  for (const match of assistantText.matchAll(MATTER_FENCE_COMPLETE_RE)) {
    const rawJson = (match[1] || '').trim();
    if (!rawJson || rawJson.length > 16000) continue;
    try {
      const parsed = JSON.parse(rawJson);
      if (isPlainObject(parsed)) lastValid = parsed;
    } catch { /* Ignore malformed directive JSON; deterministic fallback still reconciles real receipts/questions. */ }
  }
  return {
    cleanedText: stripMatterDirectiveBlock(assistantText, { streaming: false }),
    directive: lastValid,
  };
}

function firstMeaningfulLine(text, maxChars = LIMITS.maxNeedActionChars) {
  if (typeof text !== 'string') return '';
  const line = text
    .split(/\r?\n/)
    .map(row => row.replace(/^[#>*\-\d.\s]+/, '').trim())
    .find(Boolean) || '';
  return line.slice(0, maxChars);
}

function deriveTitleFromUser(userText) {
  const cleaned = cleanSingleLine(userText || '新交办事项', 60, '事项标题', { required: false, truncate: true });
  return cleaned || '新交办事项';
}

function resolveTargetMatterIndex(matters, { kind, directive, contextMatterTag, selectedWorkRef, authenticRefs }) {
  const directiveId = typeof directive?.matterId === 'string' && MATTER_ID_PATTERN.test(directive.matterId)
    ? directive.matterId
    : null;
  if (kind === 'background') {
    if (directiveId) {
      const idx = matters.findIndex(m => m.id === directiveId);
      if (idx !== -1 && authenticRefs.some(ref => matters[idx].workRefs.includes(ref))) return idx;
    }
    for (const ref of authenticRefs) {
      const idx = matters.findIndex(m => m.workRefs.includes(ref));
      if (idx !== -1) return idx;
    }
    return -1;
  }
  if (directiveId) {
    const idx = matters.findIndex(m => m.id === directiveId);
    if (idx !== -1) return idx;
  }
  if (contextMatterTag?.matterId) {
    const idx = matters.findIndex(m => m.id === contextMatterTag.matterId);
    if (idx !== -1) return idx;
  }
  if (selectedWorkRef) {
    const idx = matters.findIndex(m => m.workRefs.includes(selectedWorkRef));
    if (idx !== -1) return idx;
  }
  for (const ref of authenticRefs) {
    const idx = matters.findIndex(m => m.workRefs.includes(ref));
    if (idx !== -1) return idx;
  }
  return -1;
}

/** Parse directive + reconcile real gateway receipts/questions/tags cleanly on completed root turns. */
export function extractAndApplyMatterUpdate(store, {
  turn,
  kind = 'user',
  userText = '',
  contextTags = [],
  gatewayReceipts = [],
  workRefs = [],
  conversationId = null,
} = {}) {
  const rawAssistant = turn?.assistant ?? '';
  const { cleanedText, directive } = parseLastMatterDirective(rawAssistant);

  const normalizedReceipts = Array.isArray(gatewayReceipts)
    ? gatewayReceipts.filter(r => r && typeof r.workRef === 'string' && WORK_REF_PATTERN.test(r.workRef))
    : [];
  const normalizedEventRefs = Array.isArray(workRefs)
    ? workRefs
      .map(r => (typeof r === 'string' ? { workRef: r } : r))
      .filter(r => r && typeof r.workRef === 'string' && WORK_REF_PATTERN.test(r.workRef))
    : [];

  const authenticRefs = [];
  const authenticSet = new Set();
  for (const ref of [
    ...normalizedReceipts.map(r => r.workRef),
    ...normalizedEventRefs.map(r => r.workRef),
  ]) {
    if (!authenticSet.has(ref)) { authenticSet.add(ref); authenticRefs.push(ref); }
  }
  const hintWorkRef = typeof turn?.selectedWorkRef === 'string' && WORK_REF_PATTERN.test(turn.selectedWorkRef)
    ? turn.selectedWorkRef
    : null;

  const contextTagsArr = Array.isArray(contextTags) ? contextTags : [];
  const contextMatterTags = contextTagsArr.filter(t => t && t.kind === 'matter' && typeof t.matterId === 'string');
  const contextMatterTag = contextMatterTags[0] || null;
  const contextProjectTag = contextTagsArr.find(t => t && t.kind === 'project' && typeof t.projectId === 'string') || null;
  const hasNewReceipt = normalizedReceipts.some(r => r.operation === 'new');
  const hasDirectiveWork = Boolean(directive && directive.op !== 'none' && (directive.title || directive.matterId || directive.status || directive.timelineNote || directive.actionType));

  // Background notifications without verified gateway workRefs cannot create or mutate any matter.
  if (kind === 'background' && !authenticRefs.length) {
    return { assistantText: cleanedText, matterId: null, matterSummary: null };
  }
  // Fast exit for pure chitchat turns with no directive, no receipts, no workRefs, and no anchored matter tag.
  if (!hasDirectiveWork && !normalizedReceipts.length && !normalizedEventRefs.length && !contextMatterTag) {
    return { assistantText: cleanedText, matterId: null, matterSummary: null };
  }

  let appliedMatter = null;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        store.atomic(() => {
          const { revision, state } = readNormalized(store);
          const projectIds = new Set(state.projects.map(p => p.id));
          const timestamp = nowIso();
          let idx = resolveTargetMatterIndex(state.matters, {
            kind,
            directive,
            contextMatterTag,
            selectedWorkRef: hintWorkRef,
            authenticRefs,
          });

          let matter = idx !== -1 ? state.matters[idx] : null;
          const canCreate = Boolean(
            (kind === 'user' && (hasNewReceipt || (directive && directive.op === 'upsert' && directive.title)))
            || (kind === 'background' && authenticRefs.length > 0),
          );

          if (!matter && canCreate && state.matters.length < LIMITS.maxMatters) {
            const initialProjectId = kind === 'user' && typeof directive?.projectId === 'string' && projectIds.has(directive.projectId)
              ? directive.projectId
              : (kind === 'user' && contextProjectTag && projectIds.has(contextProjectTag.projectId) ? contextProjectTag.projectId : null);
            const candidateTitle = kind === 'user' && typeof directive?.title === 'string' && directive.title.trim()
              ? cleanSingleLine(directive.title, LIMITS.maxMatterTitleChars, '事项标题', { required: false, truncate: true })
              : (kind === 'background' ? `后台交办事项 ${authenticRefs[0] || ''}`.trim() : deriveTitleFromUser(userText));
            matter = normalizeStoredMatter({
              id: makeId('m'),
              projectId: initialProjectId,
              title: candidateTitle || '新事项',
              scope: kind === 'user' && typeof directive?.scope === 'string' ? directive.scope : '',
              involvement: kind === 'user' && INVOLVEMENT_MODES.includes(directive?.involvement) ? directive.involvement : 'deep',
              targetMilestone: kind === 'user' && typeof directive?.targetMilestone === 'string' && MILESTONES.includes(directive.targetMilestone) ? directive.targetMilestone : '方案设计',
              acceptanceCriteria: kind === 'user' && typeof directive?.acceptanceCriteria === 'string' ? directive.acceptanceCriteria : '',
              status: 'active',
              actionType: null,
              pinned: false,
              priority: 0,
              needAction: '',
              shortSub: hasNewReceipt ? `已交办后台（${authenticRefs[0]}）` : '已建立事项跟进',
              options: [],
              acceptanceChecks: [],
              workRefs: authenticRefs,
              activeWorkRef: authenticRefs[0] ?? null,
              activeQuestionId: null,
              conversationId: conversationId || null,
              timeline: [{
                at: timestamp,
                text: hasNewReceipt ? `已由集团贾维斯立项并交办（${authenticRefs[0]}）` : '由集团贾维斯建立事项跟进',
                wait: false,
                workRef: authenticRefs[0],
              }],
              createdAt: timestamp,
              updatedAt: timestamp,
            }, projectIds);
            state.matters.unshift(matter);
            idx = 0;
          }

          if (!matter) {
            appliedMatter = null;
            return;
          }

          // Background deliveries must never reopen or mutate a terminal (done/cancelled) matter.
          if (kind === 'background' && ['done', 'cancelled'].includes(matter.status)) {
            appliedMatter = matter;
            return;
          }

          // Union verified workRefs from this turn only (never accept unverified directive or forged selectedWorkRef).
          if (authenticRefs.length) {
            const merged = normalizeWorkRefs([...authenticRefs, ...matter.workRefs]);
            matter.workRefs = merged;
            matter.activeWorkRef = authenticRefs[0];
          }
          if (conversationId && !matter.conversationId) matter.conversationId = conversationId;

          // Apply structured directive when present and within role guardrails.
          if (hasDirectiveWork) {
            if (kind === 'user') {
              if (typeof directive.title === 'string' && directive.title.trim()) {
                const t = cleanSingleLine(directive.title, LIMITS.maxMatterTitleChars, '事项标题', { required: false, truncate: true });
                if (t) matter.title = t;
              }
              if (directive.projectId !== undefined) {
                if (directive.projectId === null) matter.projectId = null;
                else if (typeof directive.projectId === 'string' && projectIds.has(directive.projectId)) matter.projectId = directive.projectId;
              }
              if (typeof directive.scope === 'string' && directive.scope.trim()) {
                matter.scope = cleanMultiLine(directive.scope, LIMITS.maxMatterScopeChars, '目标与边界', { required: false, truncate: true });
              }
              if (typeof directive.acceptanceCriteria === 'string' && directive.acceptanceCriteria.trim()) {
                matter.acceptanceCriteria = cleanMultiLine(directive.acceptanceCriteria, LIMITS.maxCriteriaChars, '验收标准', { required: false, truncate: true });
              }
              if (typeof directive.targetMilestone === 'string' && MILESTONES.includes(directive.targetMilestone)) {
                matter.targetMilestone = directive.targetMilestone;
              }
              if (INVOLVEMENT_MODES.includes(directive.involvement)) {
                matter.involvement = directive.involvement;
              }
            }
            if (typeof directive.shortSub === 'string' && directive.shortSub.trim()) {
              matter.shortSub = cleanSingleLine(directive.shortSub, LIMITS.maxShortSubChars, '摘要', { required: false, truncate: true });
            }

            let nextStatus = MATTER_STATUSES.includes(directive.status) ? directive.status : matter.status;
            let nextAction = ACTION_TYPES.includes(directive.actionType) ? directive.actionType : null;
            if (kind === 'background') {
              if (['done', 'cancelled'].includes(nextStatus)) {
                // Background reports must NEVER close a matter autonomously; downgrade to user acceptance checkpoint.
                nextStatus = 'attention';
                nextAction = 'accept';
              } else if (nextStatus === 'paused') {
                // Background reports must NEVER pause a matter on their own.
                nextStatus = matter.status;
              }
            }
            if (nextStatus === 'attention') {
              matter.status = 'attention';
              matter.actionType = nextAction || (Array.isArray(directive.acceptanceChecks) && directive.acceptanceChecks.length ? 'accept' : 'decide');
              if (typeof directive.needAction === 'string' && directive.needAction.trim()) {
                matter.needAction = cleanMultiLine(directive.needAction, LIMITS.maxNeedActionChars, '待处理说明', { required: false, truncate: true });
              } else if (!matter.needAction) {
                matter.needAction = firstMeaningfulLine(cleanedText) || '请确认下一步推进方式';
              }
              if (Array.isArray(directive.options) && directive.options.length) {
                matter.options = normalizeOptions(directive.options, { truncate: true });
              } else if (matter.actionType !== 'accept' && !directive.options) {
                matter.options = [];
              }
              if (matter.actionType === 'accept') {
                const parsedChecks = Array.isArray(directive.acceptanceChecks) && directive.acceptanceChecks.length
                  ? normalizeChecks(directive.acceptanceChecks, { truncate: true })
                  : [];
                matter.acceptanceChecks = parsedChecks.length
                  ? parsedChecks
                  : [matter.targetMilestone ? `已完成「${matter.targetMilestone}」阶段交付，待你验收` : '已完成阶段交付，待你验收'];
              }
            } else if (nextStatus === 'active' || nextStatus === 'blocked' || (kind === 'user' && ['paused', 'done', 'cancelled'].includes(nextStatus))) {
              matter.status = nextStatus;
              matter.doneAt = nextStatus === 'done' ? (matter.doneAt || timestamp) : null;
              matter.actionType = null;
              if (nextStatus !== 'paused') matter.activeQuestionId = null;
              matter.options = [];
              matter.acceptanceChecks = [];
              if (nextStatus !== 'paused') matter.needAction = '';
            }

            if (typeof directive.timelineNote === 'string' && directive.timelineNote.trim()) {
              pushTimeline(matter, directive.timelineNote, {
                at: timestamp,
                wait: matter.status === 'attention',
                workRef: authenticRefs[0],
              });
            }
          }

          // Deterministic reconciliation for user receipts & tagged chat messages.
          if (kind === 'user') {
            const trimmedUser = (userText || '').trim();
            for (const receipt of normalizedReceipts) {
              if (receipt.operation === 'answer') {
                matter.activeQuestionId = null;
                if (matter.status === 'attention') {
                  matter.status = 'active';
                  matter.actionType = null;
                  matter.needAction = '';
                  matter.options = [];
                }
                matter.shortSub = `已回复后台问题（${receipt.workRef}），团队继续推进`;
                pushTimeline(matter, `已在主对话回复并继续推进（${receipt.workRef}）`, { at: timestamp, workRef: receipt.workRef });
              } else if (receipt.operation === 'append') {
                if (matter.status === 'attention') {
                  matter.status = 'active';
                  matter.actionType = null;
                  matter.needAction = '';
                  matter.options = [];
                }
                pushTimeline(matter, `已向后台工单追加说明（${receipt.workRef}）`, { at: timestamp, workRef: receipt.workRef });
              } else if (receipt.operation === 'stop') {
                pushTimeline(matter, `已发起停止工单请求（${receipt.workRef}）`, { at: timestamp, workRef: receipt.workRef });
              } else if (receipt.operation === 'new' && !hasDirectiveWork) {
                pushTimeline(matter, `已交办后台团队推进（${receipt.workRef}）`, { at: timestamp, workRef: receipt.workRef });
              }
            }

            if (contextMatterTag && trimmedUser) {
              if (/^打回/.test(trimmedUser) && (matter.status === 'attention' || matter.status === 'done')) {
                const reason = trimmedUser.replace(/^打回(?:修改)?[:：]?\s*/, '') || trimmedUser;
                matter.status = 'active';
                matter.doneAt = null;
                matter.actionType = null;
                matter.activeQuestionId = null;
                matter.needAction = '';
                matter.options = [];
                matter.acceptanceChecks = [];
                matter.shortSub = `已打回修改：${reason}`.slice(0, LIMITS.maxShortSubChars);
                pushTimeline(matter, `验收未通过，打回修改：「${reason.slice(0, 120)}」`, { at: timestamp, workRef: matter.activeWorkRef || undefined });
              } else if (detectExplicitInvolvementIntent(trimmedUser) === 'auto') {
                matter.involvement = 'auto';
                pushTimeline(matter, '在主对话切换为「托管少打扰」（安全护栏保持锁定）', { at: timestamp });
              } else if (detectExplicitInvolvementIntent(trimmedUser) === 'deep') {
                matter.involvement = 'deep';
                pushTimeline(matter, '在主对话切换回「重点参与」', { at: timestamp });
              } else if (!normalizedReceipts.length && !hasDirectiveWork && matter.status === 'active') {
                pushTimeline(matter, `主对话补充：「${trimmedUser.slice(0, 120)}」`, { at: timestamp });
              }
            }
          }

          // Deterministic fallback for background gateway notifications (handles unstructured plain Markdown gracefully).
          if (kind === 'background') {
            const activeQRef = normalizedEventRefs.find(r => r.questionId && !r.inactive);
            if (activeQRef) {
              matter.activeQuestionId = activeQRef.questionId;
              if (!hasDirectiveWork) {
                matter.status = 'attention';
                matter.actionType = 'clarify';
                matter.options = [];
                matter.needAction = firstMeaningfulLine(cleanedText) || '后台团队需要你的答复或确认，请在主对话回复后继续。';
                matter.shortSub = `待你确认：${matter.needAction}`.slice(0, LIMITS.maxShortSubChars);
                pushTimeline(matter, `收到待答问题（${activeQRef.workRef}）：${matter.needAction}`, { at: timestamp, wait: true, workRef: activeQRef.workRef });
              }
            } else if (!hasDirectiveWork && cleanedText) {
              const line = firstMeaningfulLine(cleanedText, 160);
              if (line) {
                if (matter.status === 'active') matter.shortSub = line.slice(0, LIMITS.maxShortSubChars);
                pushTimeline(matter, `后台回报（${authenticRefs[0] || ''}）：${line}`, { at: timestamp, workRef: authenticRefs[0] });
              }
            }
          }

          matter.updatedAt = timestamp;
          if (kind === 'user' && contextMatterTags.length > 1) {
            for (const tag of contextMatterTags) {
              if (tag.matterId === matter.id) continue;
              const peer = state.matters.find(m => m.id === tag.matterId);
              if (!peer) continue;
              if (authenticRefs.length) {
                peer.workRefs = normalizeWorkRefs([...authenticRefs, ...peer.workRefs]);
                peer.activeWorkRef = authenticRefs[0];
              }
              if (conversationId && !peer.conversationId) peer.conversationId = conversationId;
              if (normalizedReceipts.some(r => r.operation === 'new') && authenticRefs.length) {
                pushTimeline(peer, `已随批量下发交办后台团队推进（${authenticRefs.join('、')}）`, { at: timestamp, workRef: authenticRefs[0] });
              }
              peer.updatedAt = timestamp;
            }
          }
          store.save(PROJECTS_MATTERS_SETTING_ID, revision, state);
          appliedMatter = matter;
        });
        break;
      } catch (error) {
        if (error instanceof UserError && error.status === 409 && attempt < 2) continue;
        throw error;
      }
    }
  } catch (error) {
    console.error('[projects-matters] extractAndApplyMatterUpdate failed:', error?.message || error);
    return {
      assistantText: cleanedText || stripMatterDirectiveBlock(rawAssistant, { streaming: false }),
      matterId: null,
      matterSummary: null,
    };
  }

  let assistantText = cleanedText;
  if (!assistantText && appliedMatter) {
    assistantText = `已同步事项「${appliedMatter.title}」最新进展。`;
  }

  return {
    assistantText,
    matterId: appliedMatter?.id || null,
    matterSummary: appliedMatter
      ? {
        id: appliedMatter.id,
        title: appliedMatter.title,
        projectId: appliedMatter.projectId,
        status: appliedMatter.status,
        actionType: appliedMatter.actionType,
      }
      : null,
  };
}

export const projectReadToolName = 'jarvis_projects_read';
export const projectWriteToolName = 'jarvis_projects_write';
export const projectToolNames = new Set([projectReadToolName, projectWriteToolName]);

const READ_VIEWS = ['summary', 'projects', 'matters', 'project_detail', 'matter_detail', 'trash'];
const READ_ALLOWED_KEYS = ['view', 'projectId', 'matterId', 'statuses', 'query', 'includeDone', 'limit'];

const PROJECT_WRITE_OPS = [
  'create_project', 'update_project', 'add_project_log', 'delete_project',
  'create_matter', 'update_matter', 'assign_matter', 'add_matter_log',
  'mark_done', 'restore_plan', 'pause_matter', 'resume_matter',
  'close_early', 'cancel_matter', 'reopen_matter', 'delete_matter',
  'restore_trash', 'purge_trash',
];
const WRITE_OP_SET = new Set(PROJECT_WRITE_OPS);
const WRITE_OP_ALLOWED_KEYS = [
  'op', 'id', 'projectId', 'matterId', 'trashId', 'targetProjectId',
  'name', 'mode', 'defaultOrgId', 'goal', 'guardrails', 'groups', 'upstreamDeps', 'defaultTagIds',
  'title', 'status', 'group', 'targetGroup', 'targetStatus', 'scope', 'nextAction', 'note',
  'depIds', 'involvement', 'targetMilestone', 'acceptanceCriteria', 'pinned', 'logText', 'reason',
];

const writeOpSchemaProperties = {
  op: { type: 'string', enum: PROJECT_WRITE_OPS, description: '要执行的项目管理写操作。' },
  id: { type: 'string', description: '可选目标或自定义 ID（项目或事项 ID）。' },
  projectId: { type: 'string', description: '项目操作时表示目标项目 ID；事项 create/update/assign 时表示所属项目 ID（传空字符串 "" 或 "__unassigned__" 表示未归类）。' },
  matterId: { type: 'string', description: '事项操作时指定目标事项 ID。' },
  trashId: { type: 'string', description: 'restore_trash / purge_trash 必填，回收站条目 ID。' },
  targetProjectId: { type: 'string', description: 'assign_matter 目标项目 ID（传空字符串 "" 或 "__unassigned__" 表示移入待归类）。' },
  name: { type: 'string', description: '项目名称（最多 32 字）。' },
  mode: { type: 'string', enum: [...PROJECT_MODES], description: '项目推进方式：sj（SuperJarvis 组织）或 external（外部人工推进）。' },
  defaultOrgId: { type: 'string', description: 'sj 项目默认归口部门 ID（仅直属组织；传空字符串 "" 清除；external 自动清空）。' },
  goal: { type: 'string', description: '项目一句话目标（最多 500 字）。' },
  guardrails: { type: 'string', description: '项目默认约束与护栏（最多 1000 字）。' },
  groups: { type: 'array', items: { type: 'string' }, description: '项目内分类模块名称列表。' },
  upstreamDeps: { type: 'array', items: { type: 'string' }, description: '项目前置依赖事项 ID 列表。' },
  defaultTagIds: { type: 'array', items: { type: 'string' }, description: '项目默认附带上下文标签 ID 列表。' },
  title: { type: 'string', description: '事项标题（最多 80 字）。' },
  status: { type: 'string', enum: [...MATTER_STATUSES], description: '事项状态（新建仅支持 active/blocked/plan/idea）。' },
  group: { type: 'string', description: '所属项目内分类模块名。' },
  targetGroup: { type: 'string', description: 'assign_matter 目标分类模块名。' },
  targetStatus: { type: 'string', enum: ['plan', 'active', 'idea', 'blocked'], description: 'assign_matter 可选目标状态。' },
  scope: { type: 'string', description: '事项目标与边界说明。' },
  nextAction: { type: 'string', description: '事项下一步要求/动作（最多 1000 字）。' },
  note: { type: 'string', description: '事项重点标注（最多 64 字）。' },
  depIds: { type: 'array', items: { type: 'string' }, description: '事项前置依赖事项 ID 列表（不可成环）。' },
  involvement: { type: 'string', enum: [...INVOLVEMENT_MODES], description: '介入程度：deep（重点参与）或 auto（托管少打扰）。' },
  targetMilestone: { type: 'string', enum: [...MILESTONES], description: '目标完成阶段。' },
  acceptanceCriteria: { type: 'string', description: '事项验收标准。' },
  pinned: { type: 'boolean', description: '是否置顶。' },
  logText: { type: 'string', description: 'add_project_log 或 add_matter_log 的进展记录文本。' },
  reason: { type: 'string', description: 'delete_project / delete_matter / pause_matter 的可选原因说明。' },
};

export const projectToolDefinitions = Object.freeze([
  {
    name: projectReadToolName,
    description: '只读查询「项目管理」视图的项目、计划/备忘/卡点/待归类事项、前置依赖、进展日志与可还原回收站列表。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        view: { type: 'string', enum: READ_VIEWS, description: '查询视图，默认 summary。' },
        projectId: { type: 'string', description: 'project_detail 必填；matters 视图可选筛选，传 "__unassigned__" 查待归类。' },
        matterId: { type: 'string', description: 'matter_detail 必填，目标事项 ID。' },
        statuses: { type: 'array', items: { type: 'string', enum: [...MATTER_STATUSES] }, description: 'matters 视图按状态筛选。' },
        query: { type: 'string', description: '按名称/标题/目标/备注关键词模糊过滤。' },
        includeDone: { type: 'boolean', description: '是否包含 done/cancelled 事项，默认 true。' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回条数，默认 50，最大 200。' },
      },
    },
  },
  {
    name: projectWriteToolName,
    description: '维护「项目管理」视图的项目、事项、随手记、进展日志、依赖关系、删除（自动移入回收站可随时还原）与还原操作；支持单条 op 或 operations 批量顺序提交。本工具仅管理项目台账，不派发后台部门工单。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...writeOpSchemaProperties,
        operations: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: '连续执行多条操作时使用（1–20 条），不可与顶层 op 同时传入。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['op'],
            properties: writeOpSchemaProperties,
          },
        },
      },
    },
  },
]);

function summarizeProjectBrief(project, matters) {
  const own = matters.filter(m => m.projectId === project.id);
  const byStatus = {};
  for (const s of MATTER_STATUSES) byStatus[s] = 0;
  for (const m of own) byStatus[m.status] = (byStatus[m.status] || 0) + 1;
  return {
    id: project.id,
    name: project.name,
    mode: project.mode,
    defaultOrgId: project.defaultOrgId,
    groups: project.groups,
    upstreamDeps: project.upstreamDeps,
    openCount: own.filter(m => !['done', 'cancelled'].includes(m.status)).length,
    counts: byStatus,
    recentLogs: (project.logs || []).slice(0, 3),
  };
}

function summarizeMatterBrief(matter) {
  return {
    id: matter.id,
    projectId: matter.projectId,
    group: matter.group,
    title: matter.title,
    status: matter.status,
    ...(matter.actionType ? { actionType: matter.actionType } : {}),
    involvement: matter.involvement,
    targetMilestone: matter.targetMilestone,
    shortSub: matter.shortSub,
    nextAction: matter.nextAction,
    note: matter.note,
    depIds: matter.depIds,
    workRefs: matter.workRefs,
    ticketCount: matter.ticketCount ?? matter.workRefs.length,
    fileCount: matter.fileCount ?? 0,
    updatedAt: matter.updatedAt,
    ...(matter.doneAt ? { doneAt: matter.doneAt } : {}),
  };
}

function summarizeTrashBrief(entry) {
  return {
    trashId: entry.id,
    kind: entry.kind,
    id: entry.kind === 'project' ? entry.project.id : entry.matter.id,
    name: entry.kind === 'project' ? entry.project.name : undefined,
    title: entry.kind === 'matter' ? entry.matter.title : undefined,
    deletedAt: entry.deletedAt,
    deletedBy: entry.deletedBy,
    reason: entry.reason,
    ...(entry.kind === 'project'
      ? { detachedMattersCount: entry.detachedMatters.length, mode: entry.project.mode }
      : { projectId: entry.matter.projectId, status: entry.matter.status }),
  };
}

function matchesMatterQuery(matter, qLower) {
  if (!qLower) return true;
  const hay = `${matter.title} ${matter.scope || ''} ${matter.nextAction || ''} ${matter.note || ''} ${matter.group || ''} ${matter.shortSub || ''}`.toLowerCase();
  return hay.includes(qLower);
}

async function executeReadProjectTool(store, rawArgs, options) {
  const args = rawArgs === undefined ? {} : rawArgs;
  rejectUnknownKeys(args, READ_ALLOWED_KEYS, '项目查询参数不正确');
  const view = args.view === undefined ? 'summary' : args.view;
  if (!READ_VIEWS.includes(view)) throw new UserError('不支持的项目查询视图', 400);

  let limit = 50;
  if (args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200) {
      throw new UserError('limit 须为 1–200 之间的整数', 400);
    }
    limit = args.limit;
  }
  const includeDone = args.includeDone === undefined ? true : Boolean(args.includeDone);
  const qLower = typeof args.query === 'string' && args.query.trim() ? args.query.trim().toLowerCase() : '';
  const statusFilter = Array.isArray(args.statuses) && args.statuses.length ? new Set(args.statuses) : null;
  if (statusFilter && [...statusFilter].some(s => !MATTER_STATUSES.includes(s))) {
    throw new UserError('事项状态筛选值不在可选范围内', 400);
  }

  const data = await readProjectsMattersView(store, options);
  const byStatus = {};
  for (const s of MATTER_STATUSES) byStatus[s] = 0;
  for (const m of data.matters) byStatus[m.status] = (byStatus[m.status] || 0) + 1;
  const counts = {
    projects: data.projects.length,
    matters: data.matters.length,
    unassigned: data.matters.filter(m => !m.projectId && !['done', 'cancelled'].includes(m.status)).length,
    trash: data.trash.length,
    byStatus,
  };

  if (view === 'project_detail') {
    if (typeof args.projectId !== 'string' || !PROJECT_ID_PATTERN.test(args.projectId)) {
      throw new UserError('请提供有效 projectId 查询项目详情', 400);
    }
    const project = data.projects.find(p => p.id === args.projectId);
    if (!project) throw new UserError('未找到目标项目', 404);
    const filtered = data.matters.filter(m => m.projectId === project.id
      && (includeDone || !['done', 'cancelled'].includes(m.status))
      && (!statusFilter || statusFilter.has(m.status))
      && matchesMatterQuery(m, qLower));
    return {
      revision: data.revision,
      view,
      project,
      mattersTotal: filtered.length,
      matters: filtered.slice(0, limit).map(summarizeMatterBrief),
      organizations: data.organizations,
      organizationsAvailable: data.organizationsAvailable,
    };
  }

  if (view === 'matter_detail') {
    if (typeof args.matterId !== 'string' || !MATTER_ID_PATTERN.test(args.matterId)) {
      throw new UserError('请提供有效 matterId 查询事项详情', 400);
    }
    const matter = data.matters.find(m => m.id === args.matterId);
    if (!matter) throw new UserError('未找到目标事项', 404);
    const project = matter.projectId ? data.projects.find(p => p.id === matter.projectId) || null : null;
    return {
      revision: data.revision,
      view,
      matter,
      project: project ? { id: project.id, name: project.name, mode: project.mode, defaultOrgId: project.defaultOrgId } : null,
    };
  }

  if (view === 'trash') {
    const filteredTrash = data.trash.filter(entry => {
      if (!qLower) return true;
      const label = entry.kind === 'project' ? entry.project.name : entry.matter.title;
      return `${label} ${entry.reason || ''}`.toLowerCase().includes(qLower);
    });
    return {
      revision: data.revision,
      view,
      trashCount: data.trash.length,
      trash: filteredTrash.slice(0, limit).map(summarizeTrashBrief),
    };
  }

  if (view === 'projects') {
    const filteredProjects = data.projects.filter(p => !qLower || `${p.name} ${p.goal || ''} ${p.guardrails || ''}`.toLowerCase().includes(qLower));
    return {
      revision: data.revision,
      view,
      counts,
      projects: filteredProjects.slice(0, limit).map(p => summarizeProjectBrief(p, data.matters)),
      organizations: data.organizations,
      organizationsAvailable: data.organizationsAvailable,
    };
  }

  if (view === 'matters') {
    const filteredMatters = data.matters.filter(m => {
      if (args.projectId === '__unassigned__') {
        if (m.projectId !== null) return false;
      } else if (typeof args.projectId === 'string' && args.projectId) {
        if (m.projectId !== args.projectId) return false;
      }
      if (!includeDone && ['done', 'cancelled'].includes(m.status)) return false;
      if (statusFilter && !statusFilter.has(m.status)) return false;
      return matchesMatterQuery(m, qLower);
    });
    return {
      revision: data.revision,
      view,
      counts,
      totalMatched: filteredMatters.length,
      matters: filteredMatters.slice(0, limit).map(summarizeMatterBrief),
    };
  }

  // view === 'summary'
  const openMatters = data.matters.filter(m => includeDone
    ? (!statusFilter || statusFilter.has(m.status))
    : (!['done', 'cancelled'].includes(m.status) && (!statusFilter || statusFilter.has(m.status))));
  return {
    revision: data.revision,
    view,
    counts,
    projects: data.projects.map(p => summarizeProjectBrief(p, data.matters)),
    openMattersTotal: openMatters.length,
    openMatters: openMatters.slice(0, limit).map(summarizeMatterBrief),
    trash: data.trash.slice(0, 10).map(summarizeTrashBrief),
    organizations: data.organizations,
    organizationsAvailable: data.organizationsAvailable,
  };
}

function pickFields(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

const MATTER_SIMPLE_STATUS_OPS = {
  mark_done: 'mark_done',
  restore_plan: 'restore_plan',
  pause_matter: 'pause',
  resume_matter: 'resume',
  close_early: 'close_early',
  cancel_matter: 'cancel',
  reopen_matter: 'reopen',
};

function normalizeOptionalRefArg(value) {
  return value === '__unassigned__' || value === '' ? null : value;
}

async function runSingleProjectWriteOp(store, opObj, options) {
  rejectUnknownKeys(opObj, WRITE_OP_ALLOWED_KEYS, '项目管理写入操作格式不正确');
  const op = opObj.op;
  if (typeof op !== 'string' || !WRITE_OP_SET.has(op)) throw new UserError('不支持的项目管理操作类型', 400);

  const revision = store.setting(PROJECTS_MATTERS_SETTING_ID).revision;
  const toolOptions = { ...options, deletedBy: 'jarvis' };

  if (op === 'create_project') {
    const id = opObj.id !== undefined ? opObj.id : (opObj.projectId !== undefined ? opObj.projectId : makeId('proj'));
    const fields = pickFields(opObj, ['name', 'mode', 'defaultOrgId', 'goal', 'guardrails', 'groups', 'upstreamDeps', 'defaultTagIds']);
    if (fields.defaultOrgId !== undefined) fields.defaultOrgId = normalizeOptionalRefArg(fields.defaultOrgId);
    const view = await mutateProject(store, { revision, action: 'create', id, ...fields }, toolOptions);
    const created = view.projects.find(p => p.id === id);
    return { view, receipt: { op, id, name: created?.name, mode: created?.mode } };
  }

  if (op === 'update_project') {
    const id = opObj.id !== undefined ? opObj.id : opObj.projectId;
    const fields = pickFields(opObj, ['name', 'mode', 'defaultOrgId', 'goal', 'guardrails', 'groups', 'upstreamDeps', 'defaultTagIds']);
    if (fields.defaultOrgId !== undefined) fields.defaultOrgId = normalizeOptionalRefArg(fields.defaultOrgId);
    const view = await mutateProject(store, { revision, action: 'update', id, ...fields }, toolOptions);
    const updated = view.projects.find(p => p.id === id);
    return { view, receipt: { op, id, name: updated?.name, mode: updated?.mode } };
  }

  if (op === 'add_project_log') {
    const id = opObj.id !== undefined ? opObj.id : opObj.projectId;
    const view = await mutateProject(store, { revision, action: 'add_log', id, ...pickFields(opObj, ['logText']) }, toolOptions);
    return { view, receipt: { op, id } };
  }

  if (op === 'delete_project') {
    const id = opObj.id !== undefined ? opObj.id : opObj.projectId;
    const view = await mutateProject(store, { revision, action: 'delete', id, ...pickFields(opObj, ['reason']) }, toolOptions);
    const createdTrash = view.trash[0];
    return {
      view,
      receipt: {
        op,
        kind: 'project',
        id,
        name: createdTrash?.project?.name,
        deleted: true,
        trashId: createdTrash?.id,
        restorable: true,
        detachedMattersCount: createdTrash?.detachedMatters?.length ?? 0,
      },
    };
  }

  if (op === 'create_matter') {
    const id = opObj.id !== undefined ? opObj.id : (opObj.matterId !== undefined ? opObj.matterId : makeId('m'));
    const fields = pickFields(opObj, ['projectId', 'title', 'status', 'group', 'scope', 'nextAction', 'note', 'depIds', 'involvement', 'targetMilestone', 'acceptanceCriteria', 'pinned']);
    if (fields.projectId !== undefined) fields.projectId = normalizeOptionalRefArg(fields.projectId);
    const view = await mutateMatter(store, { revision, action: 'create', id, ...fields }, toolOptions);
    const created = view.matters.find(m => m.id === id);
    return { view, receipt: { op, id, projectId: created?.projectId ?? null, title: created?.title, status: created?.status } };
  }

  if (op === 'update_matter') {
    const id = opObj.id !== undefined ? opObj.id : opObj.matterId;
    const prevInvolvement = typeof id === 'string'
      ? readNormalized(store).state.matters.find(m => m.id === id)?.involvement
      : undefined;
    const fields = pickFields(opObj, ['projectId', 'title', 'status', 'group', 'scope', 'nextAction', 'note', 'depIds', 'involvement', 'targetMilestone', 'acceptanceCriteria', 'pinned']);
    if (fields.projectId !== undefined) fields.projectId = normalizeOptionalRefArg(fields.projectId);
    const view = await mutateMatter(store, { revision, action: 'update', id, ...fields }, toolOptions);
    const updated = view.matters.find(m => m.id === id);
    if (fields.involvement === 'auto' && prevInvolvement !== 'auto' && updated && !['done', 'cancelled'].includes(updated.status)) {
      await options.onInvolvementChange?.(updated, view.revision);
    }
    return { view, receipt: { op, id, projectId: updated?.projectId ?? null, title: updated?.title, status: updated?.status } };
  }

  if (op === 'assign_matter') {
    const id = opObj.id !== undefined ? opObj.id : opObj.matterId;
    const rawTarget = opObj.targetProjectId !== undefined ? opObj.targetProjectId : opObj.projectId;
    const targetProjectId = rawTarget !== undefined ? normalizeOptionalRefArg(rawTarget) : undefined;
    const payload = { revision, action: 'assign', id, ...(targetProjectId !== undefined ? { targetProjectId } : {}) };
    if (opObj.targetGroup !== undefined) payload.targetGroup = opObj.targetGroup;
    else if (opObj.group !== undefined) payload.targetGroup = opObj.group;
    if (opObj.targetStatus !== undefined) payload.targetStatus = opObj.targetStatus;
    else if (opObj.status !== undefined) payload.targetStatus = opObj.status;
    const view = await mutateMatter(store, payload, toolOptions);
    const updated = view.matters.find(m => m.id === id);
    return { view, receipt: { op, id, projectId: updated?.projectId ?? null, status: updated?.status } };
  }

  if (op === 'add_matter_log') {
    const id = opObj.id !== undefined ? opObj.id : opObj.matterId;
    const view = await mutateMatter(store, { revision, action: 'add_log', id, ...pickFields(opObj, ['logText']) }, toolOptions);
    return { view, receipt: { op, id } };
  }

  if (Object.hasOwn(MATTER_SIMPLE_STATUS_OPS, op)) {
    const mappedAction = MATTER_SIMPLE_STATUS_OPS[op];
    const id = opObj.id !== undefined ? opObj.id : opObj.matterId;
    const payload = { revision, action: mappedAction, id };
    if (mappedAction === 'pause' && opObj.reason !== undefined) payload.reason = opObj.reason;
    const view = await mutateMatter(store, payload, toolOptions);
    const updated = view.matters.find(m => m.id === id);
    return { view, receipt: { op, id, status: updated?.status } };
  }

  if (op === 'delete_matter') {
    const id = opObj.id !== undefined ? opObj.id : opObj.matterId;
    const view = await mutateMatter(store, { revision, action: 'delete', id, ...pickFields(opObj, ['reason']) }, toolOptions);
    const createdTrash = view.trash[0];
    return {
      view,
      receipt: {
        op,
        kind: 'matter',
        id,
        title: createdTrash?.matter?.title,
        deleted: true,
        trashId: createdTrash?.id,
        restorable: true,
      },
    };
  }

  if (op === 'restore_trash') {
    const trashId = opObj.trashId !== undefined ? opObj.trashId : opObj.id;
    const preEntry = typeof trashId === 'string'
      ? readNormalized(store).state.trash.find(e => e.id === trashId) || null
      : null;
    const view = await mutateTrash(store, { revision, action: 'restore', trashId }, toolOptions);
    const restoredItem = preEntry?.kind === 'project'
      ? view.projects.at(-1)
      : preEntry?.kind === 'matter'
        ? view.matters[0]
        : null;
    return {
      view,
      receipt: {
        op,
        trashId,
        restored: true,
        kind: preEntry?.kind || null,
        id: restoredItem?.id || null,
        ...(preEntry?.kind === 'project' ? { name: restoredItem?.name } : { title: restoredItem?.title }),
      },
    };
  }

  // op === 'purge_trash'
  const trashId = opObj.trashId !== undefined ? opObj.trashId : opObj.id;
  const view = await mutateTrash(store, { revision, action: 'purge', trashId }, toolOptions);
  return { view, receipt: { op, trashId, purged: true } };
}

/** Execute native root Jarvis project-management read/write tools via real domain mutations. */
export async function executeProjectTool(store, name, rawArgs, options = {}) {
  if (name === projectReadToolName) {
    return executeReadProjectTool(store, rawArgs, options);
  }
  if (name !== projectWriteToolName) {
    throw new UserError('未知的项目管理工具', 400);
  }
  if (!isPlainObject(rawArgs)) throw new UserError('项目管理写入参数格式不正确', 400);

  let opList;
  if (Object.hasOwn(rawArgs, 'operations')) {
    rejectUnknownKeys(rawArgs, ['operations'], '批量操作时只能在顶层传入 operations');
    if (!Array.isArray(rawArgs.operations) || !rawArgs.operations.length || rawArgs.operations.length > 20) {
      throw new UserError('operations 须包含 1–20 项操作', 400);
    }
    opList = rawArgs.operations;
  } else {
    opList = [rawArgs];
  }

  const results = [];
  let lastView = null;
  for (let i = 0; i < opList.length; i++) {
    const opObj = opList[i];
    if (!isPlainObject(opObj)) {
      const prefix = results.length ? `前 ${results.length} 项已保存；` : '';
      throw new UserError(`${prefix}第 ${i + 1} 项操作格式不正确`, 400);
    }
    try {
      const { view, receipt } = await runSingleProjectWriteOp(store, opObj, options);
      lastView = view;
      results.push(receipt);
    } catch (error) {
      const prefix = results.length ? `前 ${results.length} 项已保存（${results.map(r => r.op).join('、')}）；` : '';
      const message = error instanceof Error ? error.message : String(error);
      throw new UserError(`${prefix}${opList.length > 1 ? `第 ${i + 1} 项（${opObj.op || 'unknown'}）失败：` : ''}${message}`, error?.status || 400);
    }
  }

  return {
    ok: true,
    revision: lastView.revision,
    results,
    summary: {
      projectsCount: lastView.projects.length,
      mattersCount: lastView.matters.length,
      trashCount: lastView.trash.length,
    },
  };
}
