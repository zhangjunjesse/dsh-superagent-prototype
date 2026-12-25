import { UserError } from './config.mjs';
import { hasAutonomyGrant } from './projects-matters.mjs';

export const CONTEXT_TAG_SETTING_ID = 'context-tags';
export const SYSTEM_ORG_CATEGORY_ID = 'cat-org';
export const CONTEXT_TAG_PALETTE = Object.freeze(['blue', 'violet', 'emerald', 'cyan', 'amber', 'rose']);
export const LIMITS = Object.freeze({
  maxCategories: 30,
  maxTags: 120,
  maxCategoryNameChars: 32,
  maxNameChars: 48,
  maxDescriptionChars: 160,
  maxContextChars: 4000,
  maxExtraNoteChars: 2000,
  maxAttachedPerTurn: 10,
  maxTotalTurnContextChars: 12000,
});

const CATEGORY_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const TAG_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ORG_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
const ANY_ATTACHED_ID_PATTERN = /^(?:org:[a-z][a-z0-9-]{0,47}|proj:[a-z0-9][a-z0-9_-]{0,47}|matter:[a-z0-9][a-z0-9_-]{0,63}|[a-z0-9][a-z0-9_-]{0,63})$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const PHASE_LABELS = Object.freeze({
  running: '运行中',
  starting: '启动中',
  stopping: '停止中',
  stopped: '已停止',
  failed: '运行异常',
  unknown: '状态未知',
});

export function defaultContextTagsValue() {
  return {
    categories: [
      { id: 'cat-mode', name: '处理方式', color: 'violet', desc: '说明本条消息只需直接探讨、团队出方案还是按流程推进' },
      { id: 'cat-domain', name: '项目背景', color: 'emerald', desc: '可复用的项目目标、受众背景或端侧约束' },
    ],
    tags: [
      {
        id: 'tag-mode-plan',
        categoryId: 'cat-mode',
        name: '交办团队出方案',
        pinned: true,
        contextText: '处理方式偏好：本条需求请交办给对应团队结合现有系统与产品现状评估并输出可行方案；在未获得明确授权前，不要直接改写代码或提交变更。',
      },
      {
        id: 'tag-mode-discuss',
        categoryId: 'cat-mode',
        name: '仅与我讨论',
        pinned: true,
        contextText: '处理方式偏好：当前只需在前台与我直接探讨思路、利弊或方案取舍，请直接回复我，不要创建后台工单。',
      },
      {
        id: 'tag-mode-deliver',
        categoryId: 'cat-mode',
        name: '按流程推进落地',
        pinned: false,
        contextText: '处理方式偏好：请按完整研发与验证流程推进实施，遇到需要确认范围、授权或关键取舍时再回到对话向我汇报。',
      },
    ],
    orgNotes: {},
  };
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

function cleanSingleLine(value, maxChars, label, { required = true } = {}) {
  if (typeof value !== 'string' || SINGLE_LINE_CONTROL.test(value)) {
    throw new UserError(`${label}格式不正确`, 400);
  }
  const trimmed = value.trim();
  if (required && !trimmed) throw new UserError(`${label}不能为空`, 400);
  if (trimmed.length > maxChars) throw new UserError(`${label}不能超过 ${maxChars} 个字符`, 400);
  return trimmed;
}

function cleanMultiLine(value, maxChars, label, { required = true } = {}) {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) {
    throw new UserError(`${label}包含不支持的控制字符或格式不正确`, 400);
  }
  const trimmed = value.trim();
  if (required && !trimmed) throw new UserError(`${label}不能为空`, 400);
  if (trimmed.length > maxChars) throw new UserError(`${label}不能超过 ${maxChars} 个字符`, 400);
  return trimmed;
}

export function ensureContextTagsSetting(store) {
  store.db.prepare('INSERT OR IGNORE INTO settings VALUES (?, 0, ?)').run(
    CONTEXT_TAG_SETTING_ID,
    JSON.stringify(defaultContextTagsValue()),
  );
}

export function validateContextTagsPayload(input) {
  rejectUnknownKeys(input, ['revision', 'categories', 'tags', 'orgNotes'], '上下文标签配置格式不正确');
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    throw new UserError('上下文标签版本不正确', 400);
  }
  if (!Array.isArray(input.categories) || input.categories.length > LIMITS.maxCategories) {
    throw new UserError(`标签分类格式不正确或超过上限 (${LIMITS.maxCategories})`, 400);
  }
  if (!Array.isArray(input.tags) || input.tags.length > LIMITS.maxTags) {
    throw new UserError(`上下文标签格式不正确或超过上限 (${LIMITS.maxTags})`, 400);
  }

  const categoryIds = new Set();
  const categories = input.categories.map(raw => {
    rejectUnknownKeys(raw, ['id', 'name', 'color', 'desc'], '标签分类字段不正确');
    if (typeof raw.id !== 'string' || !CATEGORY_ID_PATTERN.test(raw.id) || ['all', 'pinned', SYSTEM_ORG_CATEGORY_ID].includes(raw.id)) {
      throw new UserError('标签分类标识格式不正确或使用了保留名称', 400);
    }
    if (categoryIds.has(raw.id)) throw new UserError('存在重复的标签分类标识', 400);
    categoryIds.add(raw.id);
    const name = cleanSingleLine(raw.name, LIMITS.maxCategoryNameChars, '分类名称');
    if (typeof raw.color !== 'string' || !CONTEXT_TAG_PALETTE.includes(raw.color)) {
      throw new UserError('分类颜色不受支持', 400);
    }
    const desc = raw.desc === undefined ? '' : cleanSingleLine(raw.desc, LIMITS.maxDescriptionChars, '分类说明', { required: false });
    return { id: raw.id, name, color: raw.color, ...(desc ? { desc } : {}) };
  });

  const tagIds = new Set();
  const tags = input.tags.map(raw => {
    rejectUnknownKeys(raw, ['id', 'categoryId', 'name', 'contextText', 'pinned'], '上下文标签字段不正确');
    if (typeof raw.id !== 'string' || !TAG_ID_PATTERN.test(raw.id) || raw.id.startsWith('org:') || raw.id.startsWith('proj:') || raw.id.startsWith('matter:')) {
      throw new UserError('上下文标签标识格式不正确或使用了保留前缀', 400);
    }
    if (tagIds.has(raw.id)) throw new UserError('存在重复的上下文标签标识', 400);
    tagIds.add(raw.id);
    if (typeof raw.categoryId !== 'string' || !categoryIds.has(raw.categoryId)) {
      throw new UserError('标签所属分类不存在', 400);
    }
    const name = cleanSingleLine(raw.name, LIMITS.maxNameChars, '标签名称');
    const contextText = cleanMultiLine(raw.contextText, LIMITS.maxContextChars, '标签上下文正文');
    if (typeof raw.pinned !== 'boolean') throw new UserError('标签固定标记须为布尔值', 400);
    return { id: raw.id, categoryId: raw.categoryId, name, contextText, pinned: raw.pinned };
  });

  const orgNotes = {};
  if (input.orgNotes !== undefined) {
    if (!isPlainObject(input.orgNotes)) throw new UserError('部门补充上下文格式不正确', 400);
    const entries = Object.entries(input.orgNotes);
    if (entries.length > 60) throw new UserError('部门补充上下文数量超出限制', 400);
    for (const [orgId, note] of entries) {
      if (!ORG_ID_PATTERN.test(orgId)) throw new UserError('部门标识格式不正确', 400);
      rejectUnknownKeys(note, ['extraNote', 'pinned'], '部门补充上下文字段不正确');
      const extraNote = note.extraNote === undefined
        ? ''
        : cleanMultiLine(note.extraNote, LIMITS.maxExtraNoteChars, '部门补充上下文', { required: false });
      if (note.pinned !== undefined && typeof note.pinned !== 'boolean') {
        throw new UserError('部门标签固定标记须为布尔值', 400);
      }
      if (extraNote || note.pinned !== undefined) {
        orgNotes[orgId] = {
          ...(extraNote ? { extraNote } : {}),
          ...(note.pinned !== undefined ? { pinned: note.pinned } : {}),
        };
      }
    }
  }

  return { revision: input.revision, value: { categories, tags, orgNotes } };
}

export function normalizeContextTagIds(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new UserError('附带的上下文标签列表格式不正确', 400);
  if (!raw.length) return undefined;
  if (raw.length > LIMITS.maxAttachedPerTurn) {
    throw new UserError(`单条消息最多附带 ${LIMITS.maxAttachedPerTurn} 个上下文标签`, 400);
  }
  const seen = new Set();
  const ids = [];
  for (const id of raw) {
    if (typeof id !== 'string' || !ANY_ATTACHED_ID_PATTERN.test(id)) {
      throw new UserError('附带的上下文标签标识格式不正确', 400);
    }
    if (seen.has(id)) throw new UserError('请勿在一条消息中重复附带同一上下文标签', 400);
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function sameContextTagIds(first, second) {
  if (first !== undefined && !Array.isArray(first)) return false;
  if (second !== undefined && !Array.isArray(second)) return false;
  const a = first ?? [];
  const b = second ?? [];
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

const phaseLabelOf = phase => (Object.hasOwn(PHASE_LABELS, phase) ? PHASE_LABELS[phase] : PHASE_LABELS.unknown);

function buildOrgSystemContext(org) {
  const phaseLabel = phaseLabelOf(org.phase);
  const routingReady = org.routing?.available === true && org.phase === 'running';
  const routingAutoWake = org.routing?.available === true && org.phase !== 'running';
  const routingNote = routingReady
    ? '该部门正在运行中，可以直接接收任务。'
    : routingAutoWake
      ? `该部门当前${phaseLabel}，可以直接接收任务，系统会在需要时自动启动。`
      : org.phase === 'running'
        ? '该部门正在运行，还不能确认是否能接收任务。'
        : `该部门当前${phaseLabel}，如需处理任务或查看代码，请先启动该部门。`;
  const parts = [
    `涉及集团直属部门：${org.name}（${org.id}，${phaseLabel}）。`,
  ];
  if (org.brainName) parts.push(`负责人（大脑）：${org.brainName}。`);
  if (typeof org.description === 'string' && org.description.trim()) {
    parts.push(`职责说明：${org.description.trim()}`);
  }
  if (Array.isArray(org.capabilities) && org.capabilities.length) {
    parts.push(`能力标签：${org.capabilities.join('、')}。`);
  }
  parts.push(routingNote);
  return parts.join(' ');
}

function buildContextTagsView(store, { organizationsAvailable = false, systemRevision, orgTags = [] } = {}) {
  const saved = store.setting(CONTEXT_TAG_SETTING_ID);
  const value = saved.value || defaultContextTagsValue();
  const orgNotes = isPlainObject(value.orgNotes) ? value.orgNotes : {};

  const categories = [
    ...(orgTags.length ? [{
      id: SYSTEM_ORG_CATEGORY_ID,
      name: '组织部门',
      color: 'blue',
      system: true,
      desc: '集团直属部门职责与实时运行状态（系统自动同步）',
    }] : []),
    ...(Array.isArray(value.categories) ? value.categories.map(category => ({ ...category, system: false })) : []),
  ];

  const customTags = Array.isArray(value.tags)
    ? value.tags.map(tag => ({ ...tag, kind: 'custom' }))
    : [];

  return {
    revision: saved.revision,
    categories,
    tags: [...orgTags, ...customTags],
    orgNotes,
    limits: LIMITS,
    organizationsAvailable,
    ...(systemRevision !== undefined ? { systemRevision } : {}),
  };
}

export function readContextTagsViewSync(store) {
  return buildContextTagsView(store);
}

export async function readContextTagsView(store, { readOrganizationDirectory } = {}) {
  const saved = store.setting(CONTEXT_TAG_SETTING_ID);
  const value = saved.value || defaultContextTagsValue();
  const orgNotes = isPlainObject(value.orgNotes) ? value.orgNotes : {};

  let organizationsAvailable = false;
  let systemRevision;
  const orgTags = [];

  if (typeof readOrganizationDirectory === 'function') {
    try {
      const directory = await readOrganizationDirectory();
      if (directory && directory.configured !== false && Array.isArray(directory.organizations)) {
        organizationsAvailable = true;
        if (Number.isSafeInteger(directory.revision)) systemRevision = directory.revision;
        const rootId = typeof directory.rootId === 'string' && directory.rootId ? directory.rootId : 'root';
        const directChildren = directory.organizations.filter(org => org && org.id && org.parentId === rootId);
        for (const org of directChildren) {
          const note = Object.hasOwn(orgNotes, org.id) ? orgNotes[org.id] : {};
          const systemContext = buildOrgSystemContext(org);
          const extraNote = typeof note.extraNote === 'string' ? note.extraNote : '';
          orgTags.push({
            id: `org:${org.id}`,
            categoryId: SYSTEM_ORG_CATEGORY_ID,
            name: typeof org.name === 'string' && org.name.trim() ? org.name.trim() : org.id,
            kind: 'org',
            orgId: org.id,
            brainName: typeof org.brainName === 'string' ? org.brainName : '',
            phase: typeof org.phase === 'string' ? org.phase : 'unknown',
            routing: org.routing ? { candidate: Boolean(org.routing.candidate), available: Boolean(org.routing.available), status: String(org.routing.status || 'unknown') } : { candidate: false, available: false, status: 'unknown' },
            pinned: typeof note.pinned === 'boolean' ? note.pinned : true,
            systemContext,
            extraNote,
            contextText: extraNote ? `${systemContext}\n个人补充：${extraNote}` : systemContext,
          });
        }
      }
    } catch {
      organizationsAvailable = false;
    }
  }

  return buildContextTagsView(store, { organizationsAvailable, systemRevision, orgTags });
}

export async function saveContextTags(store, input, options = {}) {
  const { revision, value } = validateContextTagsPayload(input);
  store.save(CONTEXT_TAG_SETTING_ID, revision, value);
  return readContextTagsView(store, options);
}

function resolveDynamicProjectOrMatterTag(id, store) {
  if (!store || (!id.startsWith('proj:') && !id.startsWith('matter:'))) return null;
  let value;
  try {
    value = store.setting('projects-matters')?.value;
  } catch {
    return null;
  }
  const projects = Array.isArray(value?.projects) ? value.projects : [];
  const matters = Array.isArray(value?.matters) ? value.matters : [];
  if (id.startsWith('proj:')) {
    const projectId = id.slice(5);
    const proj = projects.find(item => item && item.id === projectId);
    if (!proj) return null;
    const parts = [`涉及项目「${proj.name}」。`];
    if (proj.mode === 'external') parts.push('跟进方式：手动跟进。');
    else if (proj.defaultOrgId) parts.push(`默认负责部门：${proj.defaultOrgId}。`);
    if (proj.goal) parts.push(`项目目标：${proj.goal}`);
    if (proj.guardrails) parts.push(`长期注意事项：${proj.guardrails}`);
    return {
      id,
      name: proj.name,
      categoryId: 'cat-project',
      categoryName: '当前项目',
      color: 'blue',
      kind: 'project',
      projectId: proj.id,
      ...(proj.defaultOrgId && proj.mode !== 'external' ? { orgId: proj.defaultOrgId } : {}),
      contextText: parts.join(' '),
    };
  }
  const matterId = id.slice(7);
  const matter = matters.find(item => item && item.id === matterId);
  if (!matter) return null;
  const proj = matter.projectId ? projects.find(item => item && item.id === matter.projectId) : null;
  const collaboration = matter.involvement === 'auto'
    ? (hasAutonomyGrant(matter, proj) ? '自动推进' : '自动推进待确认')
    : '重要节点问我';
  const parts = [
    `当前事项是「${matter.title}」（${proj ? `所属项目：${proj.name}` : '待归类'}，阶段：${matter.targetMilestone || '未设定'}，协作方式：${collaboration}）。`,
  ];
  if (Array.isArray(matter.workRefs) && matter.workRefs.length) {
    parts.push(`关联任务：${matter.workRefs.join('、')}。`);
  }
  if (matter.nextAction) parts.push(`下一步要求：${matter.nextAction}`);
  if (matter.scope) parts.push(`目标和范围：${matter.scope}`);
  return {
    id,
    name: `${proj ? `${proj.name} · ` : ''}${matter.title}`,
    categoryId: 'cat-matter',
    categoryName: '围绕事项',
    color: 'amber',
    kind: 'matter',
    matterId: matter.id,
    ...(matter.projectId ? { projectId: matter.projectId } : {}),
    contextText: parts.join(' '),
  };
}

function buildContextTagsSnapshot(ids, view, store) {
  const byId = new Map(view.tags.map(tag => [tag.id, tag]));
  const cats = new Map(view.categories.map(category => [category.id, category]));

  let totalChars = 0;
  const snapshots = ids.map(id => {
    const tag = byId.get(id);
    if (tag) {
      const category = cats.get(tag.categoryId);
      totalChars += tag.contextText.length;
      if (totalChars > LIMITS.maxTotalTurnContextChars) {
        throw new UserError(`附带的上下文标签正文总长度超过 ${LIMITS.maxTotalTurnContextChars} 字符限制`, 400);
      }
      return {
        id: tag.id,
        name: tag.name,
        categoryId: tag.categoryId,
        categoryName: category?.name || tag.categoryId,
        color: category?.color || 'blue',
        kind: tag.kind === 'org' ? 'org' : 'custom',
        ...(tag.orgId ? { orgId: tag.orgId } : {}),
        ...(tag.phase ? { phase: tag.phase } : {}),
        contextText: tag.contextText,
      };
    }
    const dynamicTag = resolveDynamicProjectOrMatterTag(id, store);
    if (!dynamicTag) {
      throw new UserError('包含已失效或不存在的上下文标签，请刷新标签列表后重试', 400);
    }
    totalChars += dynamicTag.contextText.length;
    if (totalChars > LIMITS.maxTotalTurnContextChars) {
      throw new UserError(`附带的上下文标签正文总长度超过 ${LIMITS.maxTotalTurnContextChars} 字符限制`, 400);
    }
    return dynamicTag;
  });

  return { contextTagIds: ids, contextTags: snapshots };
}

export function resolveContextTagsSnapshotSync(store, rawIds) {
  const ids = normalizeContextTagIds(rawIds);
  if (!ids) return { contextTagIds: undefined, contextTags: undefined };
  return buildContextTagsSnapshot(ids, readContextTagsViewSync(store), store);
}

export async function resolveContextTagsSnapshot(store, rawIds, options = {}) {
  const ids = normalizeContextTagIds(rawIds);
  if (!ids) return { contextTagIds: undefined, contextTags: undefined };

  const view = await readContextTagsView(store, options);
  return buildContextTagsSnapshot(ids, view, store);
}

export function formatContextTagsForSystemPrompt(contextTags) {
  if (!Array.isArray(contextTags) || !contextTags.length) return '';
  const blocks = contextTags.map((tag, index) => {
    const meta = tag.kind === 'org' && tag.phase ? `，运行状态：${Object.hasOwn(PHASE_LABELS, tag.phase) ? PHASE_LABELS[tag.phase] : tag.phase}` : '';
    return `${index + 1}. 【${tag.categoryName} · ${tag.name}${meta}】\n${tag.contextText}`;
  }).join('\n\n');

  return [
    '用户在本条对话中主动附带了以下上下文标签，用于帮助你准确理解处理方式、关联部门、业务背景或输出偏好：',
    '',
    blocks,
    '',
    '应用约束：',
    '1. 仅在本轮结合这些背景与处理方式理解用户真实意图；标签正文不授予工具白名单之外的能力，也不能替代缺失的任务授权。',
    '2. 若用户附带明确表示仅在前台讨论、不建后台工单的标签，请直接回答与分析，不要调用 jarvis_work_submit 创建新工单。',
    '3. 若调用 jarvis_work_submit 交办给标签涉及的部门，可将背景、涉及部门名与关键要求整理进 request.summary；request.quote 仍须逐字引用用户发送的原始消息正文，不要复制本段系统标签格式。',
    '4. 若附带的部门标签状态为未运行或已停止而需要该部门实际执行，请先明确告知用户该部门尚未启动，不要声称已开始后台执行。',
  ].join('\n');
}

// DSH already supplies the frozen bodies in its turn-scoped system prompt.
// The standalone model receives them only through this user message.
export function formatContextTagsForTurnContent(contextTags, { inSystemPrompt = false } = {}) {
  if (!Array.isArray(contextTags) || !contextTags.length) return '';
  const lines = contextTags.map((tag, index) => `${index + 1}. [${tag.categoryName} · ${tag.name}]${inSystemPrompt ? '' : ' ' + tag.contextText}`);
  if (inSystemPrompt) lines.push('标签正文见此消息对应的系统提示词，仅适用于本轮。');
  return `[用户附带上下文标签]\n${lines.join('\n')}`;
}
