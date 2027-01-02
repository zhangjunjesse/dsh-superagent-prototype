import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { UserError } from './config.mjs';

export const PROJECTS_MATTERS_SETTING_ID = 'projects-matters';
export const PROJECT_MODES = Object.freeze(['sj', 'external']);
export const MATTER_KINDS = Object.freeze(['task', 'inquiry']);
export const MILESTONES = Object.freeze(['方案设计', '交互 Demo', '提交待审 PR', '合并 main', '更新生产']);
export const REMOTE_WRITE_MILESTONES = Object.freeze(['提交待审 PR', '合并 main', '更新生产']);
export const MATTER_STATUSES = Object.freeze(['attention', 'active', 'blocked', 'plan', 'idea', 'paused', 'done', 'cancelled']);
export const ACTION_TYPES = Object.freeze(['decide', 'clarify', 'accept']);
export const INVOLVEMENT_MODES = Object.freeze(['deep', 'auto']);
export const DECISION_TIERS = Object.freeze(['L1', 'L2', 'L3']);
export const DECISION_ACTORS = Object.freeze(['department', 'management', 'root', 'user']);

export function requiresRemoteBranchWrite(matter) {
  return Boolean(matter && matter.kind === 'task' && REMOTE_WRITE_MILESTONES.includes(matter.targetMilestone));
}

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
  maxSuppressedWorkRefs: 64,
  maxTimelineEntries: 50,
  maxTimelineTextChars: 360,
  maxDecisionsPerMatter: 50,
  maxDecisionTitleChars: 120,
  maxDecisionSituationChars: 400,
  maxDecisionOptionChars: 160,
  maxDecisionChosenChars: 240,
  maxDecisionRationaleChars: 400,
  maxDecisionEvidenceChars: 200,
  maxAutoContinuePerMatter: 4,
  maxTrashEntries: 50,
  maxDeleteReasonChars: 240,
});

const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MATTER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_CONSUMED_END_TURNS = 64;
const MAX_TURN_END_SCOPES = 32;
const TRASH_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ORG_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
const TAG_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const WORK_REF_PATTERN = /^JW-[A-Za-z0-9-]{1,196}$/;
export const isWorkRef = value => typeof value === 'string' && WORK_REF_PATTERN.test(value);
const VALID_ARTIFACT_URL = /^\/jarvis\/api\/system\/[a-z][a-z0-9-]{0,47}\/artifacts\/[^?#]+\/[^?#]+$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const RESERVED_PROJECT_IDS = new Set(['all', 'unassigned', 'root']);
const MATTER_FENCE_RE = /(?:^|\r?\n)```jarvis-matter[ \t]*(?:\r?\n([\s\S]*?))?(?:\r?\n?```[ \t]*(?=\r?\n|$)|$)/gi;
const MATTER_FENCE_COMPLETE_RE = /(?:^|\r?\n)```jarvis-matter[ \t]*\r?\n([\s\S]*?)\r?\n?```[ \t]*(?=\r?\n|$)/gi;

export function detectExplicitInvolvementIntent(rawText) {
  const message = typeof rawText === 'string' ? rawText.trim() : '';
  if (!message || reworkReason(message)) return undefined;

  // Lines after a copy or example introduction are content, not commands.
  const lines = message.split(/\r\n?|\n/u);
  const intro = lines.findIndex(line => /[:：]\s*$|文案|示例|原文|如下|引用|样例/u.test(line));
  const prose = (intro < 0 ? message : lines.slice(0, intro + 1).join('\n'))
    .replace(/[“「『‘"'`][^”」』’"'`]*[”」』’"'`]/g, '');
  const questionOrExample = /[?？]|请问|如何|怎么|能否|是不是|是否|解释|说明一下|介绍一下|意思|假如|假设|如果|比如|例如|什么|[吗呢](?=[\s，。；！,.;!]|$)/u;
  const commands = [];
  for (const sentence of prose.split(/[\r\n。；！.;!]+|(?<=[?？])/u)) {
    const clauses = sentence.split(/[，,]/u).map(c => c.trim()).filter(Boolean);
    for (const [index, clause] of clauses.entries()) {
      if (questionOrExample.test(clause)) break;
      const command = clause.replace(/^(?:请|麻烦)?(?:帮我)?(?:把|将)?(?:这个事项|该事项|这件事|这次|接下来|以后)?(?:请|由|让)?/u, '')
        .replace(/(?:吧|即可|就好)$/u, '');
      const revoke = /^(?:我想|我要)?(?:取消|关闭|退出)(?:(?:这个事项|该事项|这件事)的?)?(?:自动推进|托管(?:模式|少打扰)?)$/u.test(command);
      const consult = /^(?:(?:切换?|改|设置?)(?:回|为|成|到)?)?(?:重要节点问我|重点参与|先问我|找我确认)$/u.test(command);
      if (revoke || consult) {
        // “取消自动推进，可以吗？” asks about the change itself. A separate
        // progress question must not prevent an explicit revocation.
        const followUp = clauses[index + 1] ?? '';
        if (/^(?:可以吗|行不行|好吗|好不好|能不能|可以不)[?？]*$/u.test(followUp)
          || /^(?:(?:这个?)?是?什么意思|怎么用|请?解释|说明一下|介绍一下)/u.test(followUp)) break;
        return 'deep';
      }
      commands.push({ clause, command });
    }
  }

  // Granting or renewing autonomy requires an unambiguous message as a whole.
  if (questionOrExample.test(message)) return undefined;
  let intent;
  for (const { clause, command } of commands) {
    const negatedAuto = /(?:不要|不想|不应|不打算|别|勿|不能|不可|取消|关闭|退出|禁止).{0,6}(?:你直接定|直接定|切(?:为|成|到)?托管|托管(?:模式|少打扰)?|自动推进|少打扰|全权定)/.test(clause);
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
    const enable = /^(?:(?:切换?|改|设置?)(?:为|成|到)?|开启|启用)?(?:自动推进|托管(?:模式|少打扰)?)$/u.test(command);
    const delegate = /^(?:你直接定|你?全权定(?:夺)?|(?:别|不要|不用|无需)(?:老|事事|总是|每次都?)问我|少打扰)$/u.test(command);
    if (enable || delegate) intent = 'auto';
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

function singleLineTitle(value) {
  return typeof value === 'string' ? value.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim() : '';
}

function truncateTitle(title, max) {
  return Array.from(title).slice(0, max).join('').trimEnd();
}

export function matterReceiptMetadata({ matterTitle, projectId, workKind }) {
  const fullTitle = singleLineTitle(matterTitle);
  const title = truncateTitle(fullTitle, 60);
  const id = typeof projectId === 'string' ? projectId.trim() : '';
  return {
    ...(title && { matterTitle: title }),
    ...(title !== fullTitle && { matterTitleTruncated: true }),
    ...(PROJECT_ID_PATTERN.test(id) && !RESERVED_PROJECT_IDS.has(id) && { projectId: id }),
    ...(MATTER_KINDS.includes(workKind) && { workKind }),
  };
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

function matterIdReserved(state, id) {
  // Even after a peer is purged its ID can still authorize a shared-work restore.
  return state.matters.some(m => m.id === id) || state.trash.some(entry => entry.kind === 'matter'
    && (entry.matter.id === id || entry.sharedWorkMatterIds?.includes(id)));
}

function newMatterId(state) {
  let id;
  do { id = makeId('m'); } while (matterIdReserved(state, id));
  return id;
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
    throw new UserError('可选方案格式不正确', 400);
  }
  const slice = truncate ? raw.slice(0, LIMITS.maxOptions) : raw;
  if (slice.length > LIMITS.maxOptions) {
    throw new UserError(`可选方案最多 ${LIMITS.maxOptions} 项`, 400);
  }
  const options = [];
  for (const item of slice) {
    if (!isPlainObject(item)) {
      if (truncate) continue;
      throw new UserError('选项内容格式不正确', 400);
    }
    if (truncate && typeof item.title !== 'string') continue;
    const title = cleanSingleLine(item.title ?? '', LIMITS.maxOptionTitleChars, '选项标题', { required: !truncate, truncate });
    if (truncate && !title) continue;
    const id = typeof item.id === 'string' && MATTER_ID_PATTERN.test(item.id) ? item.id : undefined;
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
      recommended: item.recommended === true,
      ...(item.requiresReleaseConfirmation === true && { requiresReleaseConfirmation: true }),
      ...(replyText ? { replyText } : {}),
    });
  }
  // Reserve later explicit IDs too, including any that already look like generated suffixes.
  const usedIds = new Set(options.map(option => option.id).filter(Boolean));
  const seen = new Set();
  for (const option of options) {
    const base = option.id;
    if (!base || !seen.has(base)) {
      if (base) seen.add(base);
      continue;
    }
    let n = 2;
    do {
      const suffix = '-' + n++;
      option.id = base.slice(0, 64 - suffix.length) + suffix;
    } while (usedIds.has(option.id));
    usedIds.add(option.id);
  }
  let next = 1;
  for (const option of options) {
    if (option.id) continue;
    while (usedIds.has(`opt-${next}`)) next++;
    option.id = `opt-${next++}`;
    usedIds.add(option.id);
  }
  return options;
}

// A background summary can quote a result. It cannot create evidence for that result.
// These fields are reported observations, never a host attestation that the feature works.
const productionFields = ['version', 'role', 'entry', 'action', 'observed', 'evidence'];
// Old reports have no typed business verdict. Explicit adverse observations can veto
// submission, but text alone must never establish a positive verdict on a pull ticket.
function adverseObservation(text) {
  if (typeof text !== 'string') return false;
  // Check explicit failures even when the operation has an unfamiliar name.
  // A count of zero or a statement that none occurred is not a failed check.
  if (text.includes('失败') && /失败(?=$|[，。；：！、,;!\s）)])/u.test(
    text.replace(/(?:无|没有|未发生|(?<!\d)0\s*次?)\s*失败/gu, ''))) return true;
  return /未(?:实测|测|验证|执行|覆盖|通过|完成|交付|达标|试过)|尚未核验|没(?:有)?(?:通过|实测|试过|测试?|完成|交付)/u.test(text)
    || /(?:功能|流程|登录|注册|同步|保存|发布|部署|交付|实测|测试|复测|验证|操作|验收|检查|加载|提交|请求)(?:失败|不通过)|(?:^|[，。；：\s])失败(?:$|[，。；\s])/u.test(text)
    || /(?:已(?:经)?|被|任务|工单|交付|发布|上线)(?:取消|中止)|取消(?:本次)?(?:任务|工单|交付|发布|上线)/u.test(text)
    || /(?:不能|不可|无法|请勿|不要|禁止|暂缓|暂不|不得)(?:提交|确认|进行|通过)?验收/u.test(text)
    || /(?:找不到|未找到|无法找到|没有|未发现|缺少|缺失|看不到)[^。\n]{0,16}(?:入口|按钮)|(?:入口|按钮)(?:缺失|不存在|不可见|不可用)/u.test(text)
    || /(?:版本|证据|结果)(?:冲突|不符|不一致)|\b(?:untested|unverified|failed|not tested|not verified)\b/iu.test(text);
}

// Only prose can qualify the scope of a test. Remove the heading and narrowly
// scoped omissions, never an entire line that might also report a real failure.
// Observations, checklists and the user's copy always retain their original text.
const scopeHeading = /^[ \t#>*_.\d-]*(?:本轮|本次)?(?:[一二两三四五六七八九十\d]{1,3}[项条点])?(?:未(?:测|覆盖)(?:限制|边界)|(?:测试|已知)?限制(?:说明)?|补充说明|说明|备注)[ \t*_]*(?:[：:][ \t*_]*|$)/u;
const omittedTest = /(?:暂未|尚未|还没(?:有)?|没有|未)(?:在|用|实测|试过|测试?|覆盖|验证)/u;
const scopeDescription = /(?:模拟器|浏览器|真机|实机|机型|设备|手机|平板|移动端|桌面端|电脑|iPad|iOS|Android|PC|Safari|Chrome|Firefox|Edge|(?:合成|模拟|测试|沙箱)邮箱|(?:实际|真实)(?:发信|发送邮件|邮件发送)|(?:仅|只)(?:核对|测试?|实测)了?[^。；\n]{0,12}(?:账号|角色))/iu;
function testEnvironment(item) {
  const subject = item.replace(/\s+/gu, '').replace(/^(?:本次|本轮|这次|此次)/u, '')
    .replace(/^(?:正式环境|生产环境|线上)的?/u, '');
  if (/^(?:真实|实际)(?:发信|发送邮件|邮件发送)$/u.test(subject)) return true;
  const device = subject.replace(/^(?:真实|实体|其他|其它|更多|不同)/u, '')
    .replace(/(?:环境)?(?:上|下)?(?:跑过?|试过|测试过?|实测过?)?$/u, '');
  return /^(?:真机|实机|设备|机型|手机|平板|移动|桌面|电脑|iPad|iOS|Android|PC)端?(?:真机|浏览器|Safari|Chrome|Firefox|Edge)?$/iu.test(device)
    || /^(?:浏览器|Safari|Chrome|Firefox|Edge)$/iu.test(device);
}

function reviewProse(text) {
  if (typeof text !== 'string') return '';
  if (!/[未没]/u.test(text)) return text;
  let labelled = false, parentheses = 0;
  return text.replace(/\r?\n[ \t]*\r?\n|[（）()]|[^。！？，,；;（）()\r\n]+/gu, (part, offset) => {
    if (part.includes('\n')) labelled = false;
    if (/^[（(]$/u.test(part)) parentheses++;
    if (/^[）)]$/u.test(part)) parentheses = Math.max(0, parentheses - 1);
    const heading = scopeHeading.exec(part);
    const clause = heading ? part.slice(heading[0].length) : part;
    if (heading) {
      // A heading alone is not an exemption. Check the first line of its note,
      // including a markdown list immediately below a standalone heading.
      const first = text.slice(offset + heading[0].length, offset + heading[0].length + 256).trimStart().split(/[\r\n。；]/u, 1)[0];
      labelled = scopeDescription.test(first);
      if (!labelled) return part;
    }
    if (!omittedTest.test(clause)) return clause;
    const note = clause.replace(/^[ \t#>*_.\d-]+/u, '');
    const mail = /^(?:合成|模拟|测试|沙箱)邮箱/u.exec(note);
    if (!labelled && !parentheses && !mail) return clause;
    const subject = note.slice(mail?.[0].length ?? 0).replace(omittedTest, '');
    return subject.split(/[、/或和与]/u).every(testEnvironment) ? '' : clause;
  });
}

function adverseChecklist(checks) {
  return Array.isArray(checks) && checks.some(adverseObservation);
}

function adverseRequest(request) {
  return request?.status === 'cancelled' || adverseChecklist(request?.acceptanceChecks) ||
    [request?.shortSub, request?.needAction].some(text => adverseObservation(reviewProse(text)));
}

// Never split a positive instruction across different orders. A negative one
// can only veto the matching delivery. Without a target, hold all submissions.
function mixedReviewVeto({ directive, text, refs }, ref, owners, hasResult, state, conversationId) {
  const ids = directive?.matterId ? [directive.matterId] : Array.isArray(directive?.matterIds) ? directive.matterIds : [];
  const byRef = refs.has(directive?.workRef);
  const byMatter = ids.length && state.matters.some(m =>
    refs.has(m.activeWorkRef) && ids.includes(m.id) && inConversation(m, conversationId));
  const targeted = byRef ? directive.workRef === ref
    : byMatter ? owners.some(m => m.activeWorkRef === ref && ids.includes(m.id)) : hasResult;
  if (targeted && (byRef || byMatter) && adverseRequest(directive)) return true;
  const notes = [text, directive?.shortSub, directive?.needAction].map(reviewProse);
  const checks = Array.isArray(directive?.acceptanceChecks) ? directive.acceptanceChecks : [];
  let namedCancellation = false;
  for (const sentence of [...notes.join('\n').split(/[。！；;，,\n]/u), ...checks]) {
    if (!adverseObservation(sentence)) continue;
    const named = sentence.match(/JW-[A-Za-z0-9-]+/gu)?.filter(id => refs.has(id));
    if (named?.length ? named.includes(ref) : targeted) return true;
    if (named?.length && /取消|中止/u.test(sentence)) namedCancellation = true;
  }
  return targeted && directive?.status === 'cancelled' && !namedCancellation;
}

function reviewExcerpt(text) {
  const first = firstMeaningfulLine(text);
  // Don't isolate a markdown heading from the environmental scope below it.
  if (!adverseObservation(reviewProse(first)) || adverseObservation(reviewProse(text))) return first;
  return cleanMultiLine(text, LIMITS.maxNeedActionChars, '待处理说明', { required: false, truncate: true });
}

function adverseReport(event) {
  if (event.kind === 'failure' || event.passed === false || adverseChecklist(event.acceptanceChecks) ||
      ['failed', 'untested', 'incomplete', 'cancelled', 'blocked', 'error', 'stopped'].includes(event.outcome)) return true;
  if (event.kind === 'receipt') return ['cancelled', 'cancelling'].some(state =>
    event.status === state || typeof event.semanticKey === 'string' && event.semanticKey.endsWith(event.workRef + ':receipt:' + state));
  return event.kind === 'result' && adverseObservation(reviewProse(event.text));
}

function explicitlyNotDeployed(text) {
  return typeof text === 'string' && /(?:尚未|还未|暂未|没有|未能|并未|未)(?:正式)?(?:部署|上线|发布到生产|更新生产)|非生产环境|\b(?:not deployed|not in production|staging only)\b/iu.test(text);
}

function productionQuotes(value) {
  if (!isPlainObject(value) || value.passed === false || value.tested === false ||
      value.production !== undefined && value.production !== true || value.deployed !== undefined && value.deployed !== true ||
      value.environment !== undefined && (!proofText(value.environment) ||
        /(?:^|[-_.\s/])(?:stag(?:e|ing)|preprod(?:uction)?|non[-_]?prod(?:uction)?|test(?:ing)?|dev(?:elopment)?|local|sandbox|qa|uat|preview)(?:$|[-_.\s/])|测试|预发|开发|非生产/iu.test(value.environment)) ||
      explicitlyNotDeployed(value.observed) ||
      value.expected !== undefined && value.expected !== value.observed ||
      ['outcome', 'status'].some(key => value[key] !== undefined && value[key] !== 'passed') ||
      ['uncovered', 'failures', 'conflicts'].some(key => value[key]?.length) ||
      adverseObservation(value.observed)) return;
  const fields = {};
  for (const key of productionFields) {
    if (typeof value[key] !== 'string') return;
    const quote = value[key].trim();
    if (!quote || quote.length > LIMITS.maxCheckItemChars || /[\u0000-\u001f\u007f]/u.test(quote)) return;
    fields[key] = quote;
  }
  if (new Set(Object.values(fields)).size !== productionFields.length) return;
  return fields;
}
function productionRecord(matter, events) {
  if (!matter.activeWorkRef || !Array.isArray(events)) return;
  const results = events.filter(item => item?.workRef === matter.activeWorkRef &&
    ['result', 'failure', 'question'].includes(item.kind));
  if (results.length !== 1) return;
  const event = results[0];
  if (event.kind !== 'result' || event.conflictingEvidence || adverseReport(event) || typeof event.reportRef !== 'string' || !event.reportRef.trim()
    || typeof event.text !== 'string' || explicitlyNotDeployed(event.text)
    || matter.conversationId && event.conversationId !== matter.conversationId) return;
  // Parse one named record from the actual result, never arbitrary substrings picked by the group model.
  const records = event.text.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('生产实测 '));
  if (records.length !== 1) return;
  try {
    const source = JSON.parse(records[0].slice('生产实测 '.length));
    if (source?.matterId !== undefined && source.matterId !== matter.id) return;
    const quotes = productionQuotes(source);
    if (!quotes || matter.rework?.excluded?.includes(sourceHash('evidence', quotes.evidence))) return;
    return { workRef: matter.activeWorkRef, reportRef: event.reportRef, ...quotes };
  } catch { return; }
}

function scopedReports(matter, events) {
  return Array.isArray(events) ? events.filter(e => e?.workRef === matter.activeWorkRef &&
    (!matter.conversationId || e.conversationId === matter.conversationId ||
      (!e.conversationId && adverseReport(e)))) : [];
}

// Only a dispatch receipt can pin a plan. Keep the first binding even if a
// later response or a changed SOP offers different terms for that revision.
const digestPattern = /^[a-f0-9]{64}$/u;
// Work history is bounded. Import earlier dispatch pins before trimming that
// history and keep the first automated plan for each revision on the matter.
function pinnedPlans(matter) {
  const digests = {};
  if (isPlainObject(matter.planDigests)) {
    for (const [revision, hash] of Object.entries(matter.planDigests)) {
      if (digestPattern.test(revision) && digestPattern.test(hash)) digests[revision] = hash;
    }
  }
  if (Array.isArray(matter.verificationScopes)) {
    for (const row of matter.verificationScopes) {
      if (digestPattern.test(row?.requirementsRevision) && digestPattern.test(row.planDigest))
        digests[row.requirementsRevision] ??= row.planDigest;
    }
  }
  return digests;
}

export function requirementReceiptFor(requirements) {
  if (!requirements?.requirementsRevision) return {};
  const { matterId, requirementsRevision, plan } = requirements;
  return { matterId, requirementsRevision, ...(plan && {
    planDigest: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
  }) };
}

function trackVerification(matter, events, receipts, projects = []) {
  const ref = matter.activeWorkRef;
  const newWork = receipts.some(row => row.workRef === ref && row.operation === 'new');
  receipts = receipts.flatMap(receipt => {
    if (!Array.isArray(receipt.requirementScopes)) return [receipt];
    const scoped = receipt.requirementScopes.filter(row => row?.matterId === matter.id);
    return scoped.length === 1 ? [{ ...receipt, ...scoped[0] }] : [];
  });
  for (const receipt of receipts) {
    if (receipt.workRef !== matter.activeWorkRef || receipt.matterId !== matter.id ||
        !['new', 'append', 'answer'].includes(receipt.operation) || !digestPattern.test(receipt.requirementsRevision)) continue;
    const { workRef, requirementsRevision, planDigest } = receipt;
    if (digestPattern.test(planDigest)) (matter.planDigests ??= {})[requirementsRevision] ??= planDigest;
    if (!matter.verificationScopes?.some(row => row.workRef === workRef && row.requirementsRevision === requirementsRevision)) {
      (matter.verificationScopes ??= []).push({ workRef, requirementsRevision,
        ...(digestPattern.test(planDigest) && { planDigest }) });
    }
  }
  // A dispatch pins the verification requirement, but is not a delivery.
  // In particular an append to a legacy order must not change its evidence rules.
  const reported = new Set(matter.verificationWorkRefs);
  const pending = new Set(matter.pendingVerificationWorkRefs);
  // A legacy successor receipt can omit the scope. It cannot remove a plan
  // already pinned on this revision, even after the previous work aged out.
  if (newWork && (matter.rework?.requiresPlan || receipts.some(row => row.workRef === ref && row.operation === 'new' && row.requirementsRevision)
      || matter.planDigests?.[matterRequirements(matter, projects.find(item => item.id === matter.projectId))?.requirementsRevision])) {
    pending.add(ref);
  }
  for (const event of events) {
    if (event?.workRef !== ref) continue;
    if (event.materialMode === 'pull' || event.verification !== undefined) pending.add(ref);
    if (pending.has(ref) && event.kind === 'result' && inConversation(matter, event.conversationId)) reported.add(ref);
  }
  const refs = matter.workRefs.filter(id => reported.has(id));
  const waiting = matter.workRefs.filter(id => pending.has(id) && !reported.has(id));
  if (refs.length) matter.verificationWorkRefs = refs;
  else delete matter.verificationWorkRefs;
  if (waiting.length) matter.pendingVerificationWorkRefs = waiting;
  else delete matter.pendingVerificationWorkRefs;
}

function requiresVerification(matter) {
  return matter.verificationWorkRefs?.includes(matter.activeWorkRef)
    || matter.pendingVerificationWorkRefs?.includes(matter.activeWorkRef);
}

function hasVerificationHistory(matter) {
  return matter?.verificationWorkRefs?.length || matter?.pendingVerificationWorkRefs?.length;
}

// Only the host projects this verdict. The original requirements, not a list in
// a model response, decide which checks must be present. SOP checks can add to it.
function verifiedChecks(matter, project, verdict, record) {
  const original = matterRequirements(matter, project);
  if (!original?.requiredChecks.length || !isPlainObject(verdict) || verdict.matterId !== matter.id ||
      matter.retiredChecks?.some(check => check.workRef === verdict.workRef && check.reportRef === verdict.reportRef) ||
      verdict.workRef !== matter.activeWorkRef || !proofText(verdict.reportRef) ||
      verdict.targetMilestone !== original.targetMilestone || verdict.requirementsRevision !== original.requirementsRevision ||
      verdict.outcome !== 'passed' || !Array.isArray(verdict.requiredChecks) || !Array.isArray(verdict.checks)) return;
  if (matter.rework?.excluded?.length) {
    const previous = new Set(matter.rework.excluded);
    if (verdict.checks.some(check => !check || previous.has(sourceHash('job', [check.producer, check.jobId])) ||
        previous.has(sourceHash('evidence', check.evidence)))) return;
  }
  const dispatch = matter.verificationScopes?.find(row => row.workRef === verdict.workRef &&
    row.requirementsRevision === original.requirementsRevision);
  const plan = originalPlan(original, verdict.plan);
  if (!plan || !dispatch?.planDigest || pinnedPlans(matter)[original.requirementsRevision] !== dispatch.planDigest ||
      requirementReceiptFor({ ...original, plan }).planDigest !== dispatch.planDigest ||
      verdict.checks.length !== plan.checks.length || verdict.requiredChecks.length !== plan.checks.length) return;
  const version = verdict.checks[0]?.version;
  if (plan.version && plan.version !== version) return;
  const checks = [], jobs = new Map(), sources = new Set(), traces = new Map();
  for (const [index, step] of plan.checks.entries()) {
    const check = verdict.checks[index];
    if (!isPlainObject(check) || check.outcome !== 'passed' || check.version !== version || verdict.requiredChecks[index] !== step.id ||
        check.producer !== step.instanceId || stepFields.some(key => check[key] !== step[key]) ||
        ![check.ticketId, check.assignmentId, check.jobId, check.environment, check.version, check.observed, check.evidence].every(proofText) ||
        sources.has(check.evidence) || check.expected !== check.observed || adverseObservation(check.observed)) return;
    if (step.channel === 'browser' && (check.frontendVersion !== version || check.backendVersion !== version ||
        !proofText(check.requestRef) || !proofText(check.responseRef))) return;
    for (const ref of [check.requestRef, check.responseRef]) {
      if (ref === undefined) continue;
      if (!proofText(ref) || traces.has(ref) && traces.get(ref) !== check.jobId) return;
      traces.set(ref, check.jobId);
    }
    const target = plan.productionTarget;
    if (check.production !== undefined && typeof check.production !== 'boolean') return;
    if (target && (step.id === plan.productionCheckId || check.production || check.environment === target.environment) &&
        (check.production !== true || check.environment !== target.environment)) return;
    const owner = [check.producer, check.ticketId, check.assignmentId, check.environment, check.production];
    if (jobs.has(check.jobId) && !isDeepStrictEqual(jobs.get(check.jobId), owner)) return;
    jobs.set(check.jobId, owner);
    sources.add(check.evidence);
    checks.push(check.id + ' · ' + check.observed);
  }
  if (matter.targetMilestone === '更新生产') {
    const operation = verdict.checks.find(check => check.id === plan.productionCheckId);
    if (!operation || !record || record.reportRef !== verdict.reportRef || record.workRef !== verdict.workRef ||
        productionFields.some(key => record[key] !== operation[key])) return;
  }
  return normalizeChecks(checks, { truncate: true });
}

function submissionVerdict(matter, events) {
  const results = events.filter(e => ['result', 'failure', 'question'].includes(e.kind));
  const result = results[0];
  if (results.length !== 1 || result.kind !== 'result' || result.materialMode !== 'pull' ||
      result.workRef !== matter.activeWorkRef || result.reportRef !== result.verification?.reportRef ||
      typeof result.text !== 'string' || !result.text.trim() || events.some(adverseReport)) return;
  return result.verification;
}

// An absent verdict alone never authorizes manual review. Match the accepted
// report to both the dispatch receipt and the current requirements.
function manualScope(matter, project, revision) {
  return revision && matterRequirements(matter, project)?.requirementsRevision === revision
    && !matter.rework?.requiresPlan && !pinnedPlans(matter)[revision]
    && matter.verificationScopes?.some(row => row.workRef === matter.activeWorkRef
      && row.requirementsRevision === revision && row.planDigest === undefined);
}

function manualSubmission(matter, project, events, record) {
  const results = events.filter(e => ['result', 'failure', 'question'].includes(e.kind));
  const result = results[0];
  if (results.length !== 1 || result.kind !== 'result' || result.materialMode !== 'pull' || !proofText(result.reportRef)
      || !officialResult(result) || result.workRef !== matter.activeWorkRef
      || result.verification !== undefined || result.verifications !== undefined || !Array.isArray(result.manualReview)
      || typeof result.text !== 'string' || !result.text.trim() || events.some(adverseReport)) return;
  const scopes = result.manualReview.filter(row => row?.matterId === matter.id);
  const revision = scopes[0]?.requirementsRevision;
  if (scopes.length !== 1 || !manualScope(matter, project, revision)
      || matter.retiredChecks?.some(row => row.workRef === result.workRef && row.reportRef === result.reportRef)) return;
  return { workRef: result.workRef, reportRef: result.reportRef, manualRevision: revision,
    sources: record ? [sourceHash('evidence', record.evidence)] : [] };
}

const sourceHash = (kind, value) => createHash('sha256').update(JSON.stringify([kind, value])).digest('hex');
function submissionStamp(verification, productionCheck) {
  const ref = verification ?? productionCheck;
  if (!ref?.workRef || !ref.reportRef) return;
  const sources = new Set();
  for (const item of verification?.checks ?? []) {
    sources.add(sourceHash('job', [item.producer, item.jobId]));
    sources.add(sourceHash('evidence', item.evidence));
  }
  if (productionCheck) sources.add(sourceHash('evidence', productionCheck.evidence));
  return { workRef: ref.workRef, reportRef: ref.reportRef, sources: [...sources] };
}

function reworkReason(text) {
  if (typeof text !== 'string') return;
  // Even the legacy short command needs a delimiter and an actual reason.
  return /^(?:退回修改|打回(?:修改)?)[ \t]*[:：]([\s\S]*)$/u.exec(text.trim())?.[1].trim() || undefined;
}

// Resolve the same revision before the submit RPC and when committing the user's turn.
// A new report number alone cannot turn prior observations into a fresh retest.
export function reworkRequest(matter, text, project) {
  if (!matter || !['attention', 'done'].includes(matter.status)) return;
  const reason = reworkReason(text);
  if (!reason) return;
  const previous = submissionStamp(matter.verification, matter.productionCheck) ?? matter.lastSubmission;
  const excluded = [...new Set([...(matter.rework?.excluded ?? []), ...(previous?.sources ?? [])])];
  // A retest inherits the obligation, never the old plan digest or its result.
  const priorRevision = matterRequirements(matter, project)?.requirementsRevision;
  const requiresPlan = matter.rework?.requiresPlan || pinnedPlans(matter)[priorRevision];
  return { reason, excluded, ...(requiresPlan && { requiresPlan: true }), revision: (matter.requirementsEpoch ?? 0) + 1 };
}

function applyRework(matter, prior, rework, at) {
  // Retire the report from before an append or replacement changed the binding.
  retireReport(matter, prior);
  const { revision, ...request } = rework;
  matter.rework = request;
  matter.requirementsEpoch = revision;
  activateMatter(matter, `已退回修改：${request.reason}`.slice(0, LIMITS.maxShortSubChars));
  pushTimeline(matter, `验收未通过，退回修改：「${request.reason.slice(0, 120)}」`, { at, workRef: matter.activeWorkRef || undefined });
}

// Older non-production results may have only an event ID, or just an immutable
// message. Keep a stable identity for rejecting a returned delivery on replay.
function reportIdentity(event) {
  return event.reportRef || (event.id ? 'event:' + event.id : sourceHash('legacy-report', event.text));
}

function retireReport(matter, prior) {
  const submission = prior.verification ?? prior.productionCheck ?? prior.lastSubmission;
  if (submission?.workRef && submission.workRef === prior.activeWorkRef && typeof submission.reportRef === 'string') {
    const { workRef, reportRef } = submission;
    if (!matter.retiredChecks?.some(item => item.workRef === workRef && item.reportRef === reportRef)) {
      (matter.retiredChecks ??= []).push({ workRef, reportRef });
    }
  }
}

function requireVerification(matter, reason) {
  if (matter.verification || (matter.actionType === 'accept' && matter.lastSubmission?.manualRevision)) {
    retireReport(matter, matter);
  }
  delete matter.productionCheck;
  delete matter.verification;
  matter.options = [];
  matter.acceptanceChecks = [];
  matter.actionType = 'clarify';
  matter.shortSub = reason;
  matter.needAction = `${reason}，暂时还不能验收。你可以去对话让团队补齐实测证据后重新提交，或者先暂停、取消这件事。`;
}

function deferManualReview(matter) {
  matter.actionType = 'clarify';
  matter.acceptanceChecks = [];
  matter.options = [];
  delete matter.manualAcceptanceWorkRef;
  if (!blocksManualAcceptance(matter.shortSub)) matter.shortSub = '团队还没交付可验收的结果';
  if (!blocksManualAcceptance(matter.needAction)) matter.needAction = '请等团队交付后再验收。';
}

// Recheck restored state and edits to either the matter or its project guardrails.
function recheckSubmission(matter, projects) {
  if (matter.status === 'attention' && matter.actionType === 'accept' && !matter.verification
    && blocksManualAcceptance([matter.shortSub, matter.needAction].join('\n'))) deferManualReview(matter);
  if (matter.manualAcceptanceWorkRef && (matter.manualAcceptanceWorkRef !== matter.activeWorkRef || !isManualAcceptance(matter))) {
    delete matter.manualAcceptanceWorkRef;
  }
  if (matter.status !== 'attention' || matter.actionType !== 'accept') {
    delete matter.verification;
    delete matter.productionCheck;
    return;
  }
  if (!matter.verification && !requiresVerification(matter)) return;
  const project = projects.find(item => item.id === matter.projectId);
  const submission = matter.lastSubmission;
  if (!matter.verification && !matter.activeQuestionId && submission && submission.workRef === matter.activeWorkRef
      && manualScope(matter, project, submission.manualRevision)
      && (matter.targetMilestone !== '更新生产' || matter.productionCheck?.reportRef === submission.reportRef
        && submission.sources.includes(sourceHash('evidence', matter.productionCheck.evidence)))) return;
  const checks = verifiedChecks(matter, project, matter.verification, matter.productionCheck);
  if (!checks || matter.activeQuestionId) requireVerification(matter, '当前验收记录缺失或已失效');
  else matter.acceptanceChecks = checks;
}

// The report ID belongs to the whole batch. Keep the original submission when
// an updated batch still contains exactly the same revision and evidence here.
function sameSubmission(received, prior, batch) {
  return isDeepStrictEqual(batch && received && prior ? { ...received, reportRef: prior.reportRef } : received, prior);
}

// A later delivery cannot silently approve a new build using an earlier result.
// Only a host-projected conflict on this exact pending submission can retire it.
function retireConflictingSubmission(matter, events, refs, at, project, adverseSummary) {
  const prior = matter.productionCheck;
  if (matter.status !== 'attention' || matter.actionType !== 'accept' || !matter.activeWorkRef) return false;
  const current = scopedReports(matter, events);
  const question = current.find(e => e.kind === 'question' && e.attentionId &&
    refs.some(r => !r.inactive && r.workRef === e.workRef && r.questionId === e.attentionId));
  const conflict = current.some(e => {
    if (adverseSummary || adverseReport(e)) return true;
    if (e.siblingRework) return false;
    if (!matter.verification && matter.lastSubmission?.manualRevision) {
      if (e.kind !== 'result') return false;
      const record = productionRecord(matter, [e]);
      return !sameSubmission(manualSubmission(matter, project, [e], record), matter.lastSubmission, e.batchMember)
        || !sameSubmission(record, prior, e.batchMember);
    }
    if (e.materialMode === 'pull' && !matter.verification) return true;
    if (e.kind !== 'result') return false;
    if (!matter.verification && !prior && blocksManualAcceptance(e.text)) return true;
    if (matter.verification || e.materialMode === 'pull' || e.verification !== undefined) {
      const received = submissionVerdict(matter, [e]);
      if (!received || !sameSubmission(received, matter.verification, e.batchMember)) return true;
    }
    if (!prior) return false;
    return !sameSubmission(productionRecord(matter, [e]), prior, e.batchMember);
  });
  if (!question && !conflict) return false;
  trackVerification(matter, events, []);
  requireVerification(matter, question ? '验收前有待答问题' : '后续回报与送验记录不一致');
  matter.activeQuestionId = question?.attentionId || null;
  matter.needAction = question && firstMeaningfulLine(question.text || '') ||
    '该工单收到新的问题或结果，原实测记录已暂停用于验收。请核对最新回报。';
  pushTimeline(matter, matter.shortSub + '，暂停原验收', { at, wait: true, workRef: matter.activeWorkRef });
  return true;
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

const DEFAULT_ACTOR_NAMES = Object.freeze({
  department: '专业部门',
  management: '研发管理部',
  root: '集团贾维斯',
  user: '用户',
});

function normalizeDecisionEntry(item, { fallbackAt = nowIso(), fallbackWorkRef = undefined } = {}) {
  if (!isPlainObject(item)) return null;
  const title = cleanSingleLine(typeof item.title === 'string' ? item.title : '', LIMITS.maxDecisionTitleChars, '决策标题', { required: false, truncate: true });
  const chosen = cleanSingleLine(typeof item.chosen === 'string' ? item.chosen : '', LIMITS.maxDecisionChosenChars, '决策结论', { required: false, truncate: true });
  if (!title && !chosen) return null;
  const actorRole = DECISION_ACTORS.includes(item.actorRole)
    ? item.actorRole
    : (item.tier === 'L3' ? 'user' : item.tier === 'L2' ? 'root' : 'department');
  const tier = DECISION_TIERS.includes(item.tier)
    ? item.tier
    : (actorRole === 'user' ? 'L3' : actorRole === 'root' ? 'L2' : 'L1');
  const actorName = cleanSingleLine(
    typeof item.actorName === 'string' && item.actorName.trim() ? item.actorName : DEFAULT_ACTOR_NAMES[actorRole],
    48,
    '决策主体',
    { required: false, truncate: true },
  ) || DEFAULT_ACTOR_NAMES[actorRole];
  const situation = typeof item.situation === 'string'
    ? cleanSingleLine(item.situation, LIMITS.maxDecisionSituationChars, '决策背景', { required: false, truncate: true })
    : '';
  const rationale = typeof item.rationale === 'string'
    ? cleanSingleLine(item.rationale, LIMITS.maxDecisionRationaleChars, '决策依据', { required: false, truncate: true })
    : '';
  const evidence = typeof item.evidence === 'string' && item.evidence.trim()
    ? cleanSingleLine(item.evidence, LIMITS.maxDecisionEvidenceChars, '决策证据', { required: false, truncate: true })
    : '';
  const options = Array.isArray(item.options)
    ? item.options
      .filter(opt => typeof opt === 'string' && opt.trim())
      .slice(0, LIMITS.maxOptions)
      .map(opt => cleanSingleLine(opt, LIMITS.maxDecisionOptionChars, '备选方案', { required: false, truncate: true }))
      .filter(Boolean)
    : [];
  const rawWorkRef = typeof item.workRef === 'string' && WORK_REF_PATTERN.test(item.workRef)
    ? item.workRef
    : (typeof fallbackWorkRef === 'string' && WORK_REF_PATTERN.test(fallbackWorkRef) ? fallbackWorkRef : undefined);
  return {
    id: typeof item.id === 'string' && MATTER_ID_PATTERN.test(item.id) ? item.id : makeId('dec'),
    at: typeof item.at === 'string' && item.at ? item.at : fallbackAt,
    ...(tier === 'L1' && item.producer ? { producer: item.producer } : {}),
    tier,
    actorRole,
    actorName,
    title: title || chosen.slice(0, LIMITS.maxDecisionTitleChars),
    ...(situation ? { situation } : {}),
    ...(options.length ? { options } : {}),
    chosen: chosen || title,
    ...(rationale ? { rationale } : {}),
    ...(evidence ? { evidence } : {}),
    ...(rawWorkRef ? { workRef: rawWorkRef } : {}),
  };
}

function normalizeDecisions(raw) {
  if (!Array.isArray(raw)) return [];
  const list = [];
  const seen = new Set();
  for (const item of raw.slice(0, LIMITS.maxDecisionsPerMatter)) {
    const clean = normalizeDecisionEntry(item);
    if (!clean) continue;
    const dedupeKey = clean.producer ? clean.id
      : JSON.stringify([clean.workRef, clean.tier, clean.actorName, clean.title, clean.chosen, clean.evidence]);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    list.push(clean);
  }
  return list;
}

function pushDecision(matter, rawEntry, { at = nowIso(), workRef = undefined } = {}) {
  const clean = normalizeDecisionEntry(rawEntry, { fallbackAt: at, fallbackWorkRef: workRef });
  if (!clean) return false;
  if (!Array.isArray(matter.decisions)) matter.decisions = [];
  const dup = matter.decisions.some(existing => clean.producer
    ? existing.id === clean.id
    : existing.workRef === clean.workRef && existing.tier === clean.tier
    && (existing.producer || existing.actorName === clean.actorName)
    && existing.title === clean.title
    && existing.chosen === clean.chosen
    && (!existing.evidence || !clean.evidence || existing.evidence === clean.evidence));
  if (dup) return false;
  matter.decisions = [clean, ...matter.decisions].slice(0, LIMITS.maxDecisionsPerMatter);
  return true;
}

/** Deterministically parse structured `### 自主决策留痕` blocks emitted by child Workers/Departments. */
export function parseWorkerDecisionBlocks(text, { actorName = '承办研发团队', actorRole = 'department', workRef = undefined } = {}) {
  if (typeof text !== 'string' || !text.includes('自主决策留痕')) return [];
  const out = [];
  for (const section of text.split(/###\s*自主决策留痕/)) {
    if (!section.trim()) continue;
    for (const rawLine of section.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('-')) continue;
      if (line.startsWith('#') || (out.length > 0 && !line.includes('采用：'))) break;
      const titleMatch = /^-\s*\*\*\[([^\]]+)\]\*\*/.exec(line);
      if (!titleMatch) continue;
      const title = titleMatch[1].trim();
      const segments = line.slice(titleMatch[0].length).split('｜').map(s => s.trim()).filter(Boolean);
      let situation = '', chosen = '', rationale = '', evidence = '', parsedActor = actorName;
      let options = [];
      for (const seg of segments) {
        if (seg.startsWith('主体：')) parsedActor = seg.slice(3).trim() || parsedActor;
        else if (seg.startsWith('背景：')) situation = seg.slice(3).trim();
        else if (seg.startsWith('备选：')) options = seg.slice(3).split(/\s*\/\s*/).map(s => s.trim()).filter(Boolean);
        else if (seg.startsWith('采用：')) chosen = seg.slice(3).trim();
        else if (seg.startsWith('依据：')) rationale = seg.slice(3).trim();
        else if (seg.startsWith('证据：')) evidence = seg.slice(3).trim();
      }
      if (!chosen) continue;
      const clean = normalizeDecisionEntry({
        tier: 'L1',
        actorRole: /管理/.test(parsedActor) ? 'management' : actorRole,
        actorName: parsedActor,
        title,
        situation,
        options,
        chosen,
        rationale,
        evidence,
        workRef,
      });
      if (clean) out.push(clean);
    }
  }
  return out;
}

function normalizeProjectGroups(raw, { truncate = false } = {}) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    if (truncate) return [];
    throw new UserError('分组格式不正确', 400);
  }
  const slice = truncate ? raw.slice(0, LIMITS.maxProjectGroups) : raw;
  if (slice.length > LIMITS.maxProjectGroups) {
    throw new UserError(`分组最多设置 ${LIMITS.maxProjectGroups} 个`, 400);
  }
  const seen = new Set();
  const list = [];
  for (const item of slice) {
    if (truncate && typeof item !== 'string') continue;
    const name = cleanSingleLine(item ?? '', LIMITS.maxGroupNameChars, '分组名称', { required: !truncate, truncate });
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

function normalizeWorkRefs(raw, limit = LIMITS.maxWorkRefsPerMatter) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const list = [];
  for (const ref of raw) {
    if (isWorkRef(ref) && !seen.has(ref)) {
      seen.add(ref);
      list.push(ref);
      if (list.length >= limit) break;
    }
  }
  return list;
}

const sourceKinds = ['git', 'folder', 'url', 'cloud-doc', 'mcp'];
const writePolicies = ['worktree', 'readonly-link', 'small-snapshot', 'sparse-overlay', 'inplace'];
export const MAX_PROJECT_REPOSITORIES = 8;
export function checkProjectRepositoryCount(count) {
  if (count > MAX_PROJECT_REPOSITORIES) throw new UserError('每个项目最多可以使用 8 个仓库，请减少仓库数量后再保存。', 400);
}

// Keep project input and checkout names consistent with CodeCoordinateSchema.
// Reject invalid raw text before normalization can silently change a binding.
export function assertCoordinateFields({ repoId, alias, slug, defaultBranch }) {
  for (const name of [repoId, alias]) {
    if (name !== undefined && (typeof name !== 'string' || !name || name.length > 200 || !name.isWellFormed() ||
        name.trim() !== name || /[\\/:*?"<>|\x00-\x1f\x7f]|[.]$/.test(name)))
      throw new UserError('仓库编号或别名无效，请使用 1 到 200 个字符，去掉首尾空格、末尾的点和文件名中不能使用的符号。', 400);
  }
  if (slug !== undefined && (typeof slug !== 'string' || slug.length > 300 || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)))
    throw new UserError('请按“账号/仓库名”填写仓库地址，长度不能超过 300 个字符。', 400);
  const branch = defaultBranch;
  if (branch !== undefined && (typeof branch !== 'string' || !branch || branch.length > 255 || !branch.isWellFormed() ||
      branch.startsWith('-') || /[\x00-\x20\x7f~^:?*\\\[]|\.\.|@\{|[.]$/.test(branch) ||
      branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))))
    throw new UserError('请填写有效的 Git 默认分支名称，长度不能超过 255 个字符。', 400);
}

// Project settings and older work snapshots can contain a full branch ref.
// Compare and store the short name that RepoRegistry and Git fetch use.
export function normalizeDefaultBranch(value) {
  if (value == null) return value;
  const branch = typeof value === 'string' ? value.replace(/^refs\/heads\//, '') : value;
  assertCoordinateFields({ defaultBranch: branch });
  if (branch === 'HEAD' || branch === '@' || branch.startsWith('refs/'))
    throw new UserError('请填写 Git 分支名称，例如 main 或 release/v1。', 400);
  return branch;
}

export function normalizeBranchEntries(entries) {
  return entries.map(entry => entry?.defaultBranch == null ? entry :
    { ...entry, defaultBranch: normalizeDefaultBranch(entry.defaultBranch) });
}

export function normalizeAssetBranches(assets) {
  return { ...assets,
    ...(Array.isArray(assets.sources) && { sources: normalizeBranchEntries(assets.sources) }),
    ...(Array.isArray(assets.repositories) && { repositories: normalizeBranchEntries(assets.repositories) }) };
}

// Validate the serialized handoff, including its envelope and JSON escaping.
// Before checkout the object format may still be SHA-256. Reserve the full
// generated repository ID and a PR number even when neither exists yet.
export function checkProjectCoordinateBytes(repositories) {
  checkProjectRepositoryCount(repositories.length);
  for (const repository of repositories) assertCoordinateFields(repository);
  const sha = '0'.repeat(64);
  const codeCoordinates = repositories.map(repo => ({
    repoId: repo.repoId ?? 'repo-' + '0'.repeat(32), alias: repo.alias,
    ...(repo.slug && { slug: repo.slug }),
    ...(repo.defaultBranch && { branch: repo.defaultBranch }),
    baseSha: sha, headSha: sha, treeSha: sha, prNumber: Number.MAX_SAFE_INTEGER,
  }));
  if (Buffer.byteLength(JSON.stringify({ codeCoordinates }), 'utf8') >= 4096)
    throw new UserError('仓库版本信息过长，请缩短仓库别名或分支名称后再保存。', 400);
}

function repositorySlug(address) {
  return address?.match(/^(?:(?:https:\/\/|ssh:\/\/git@)github\.com\/|git@github\.com:)?([^/:]+\/[^/]+?)\/?$/i)?.[1]
    .replace(/\.git$/i, '');
}

function checkDeclaredRepositories(assets) {
  const entries = new Map();
  const declarations = [...assets.sources.filter(source => source.kind === 'git'),
    ...(assets.repositories ?? []), ...(assets.repositoryUrl ? [assets.repositoryUrl] : [])];
  for (const raw of declarations) {
    const item = typeof raw === 'string' ? { repositoryUrl: raw } : raw;
    const address = item.remoteUrl ?? item.repositoryUrl ?? item.url ?? item.slug;
    const slug = repositorySlug(address);
    const key = slug ? 'github:' + slug.toLowerCase() : 'source:' + item.alias;
    const previous = entries.get(key);
    const alias = previous?.alias ?? item.alias ?? (entries.size && slug ? slug.split('/')[1] : 'main');
    const group = previous?.group ?? [];
    group.push(item);
    entries.set(key, { alias, slug, defaultBranch: item.defaultBranch ?? previous?.defaultBranch, group });
  }
  // One required declaration wins across alternate GitHub URL forms, even
  // when an optional declaration follows it in another settings section.
  for (const { group } of entries.values()) {
    if (group.some(item => item.required === true)) for (const item of group) item.required = true;
  }
  checkProjectCoordinateBytes([...entries.values()]);
}

function repositoryPolicy(raw) {
  const policy = {};
  if (raw.defaultRole !== undefined) {
    if (!['none', 'read-verify', 'branch-write', 'release-merge', 'write'].includes(raw.defaultRole))
      throw new UserError('请选择有效的仓库权限。', 400);
    policy.defaultRole = raw.defaultRole;
  }
  if (raw.accessMode !== undefined) {
    if (!['read', 'read-only', 'write'].includes(raw.accessMode)) throw new UserError('请选择只读或允许写入。', 400);
    policy.accessMode = raw.accessMode;
  }
  return policy;
}

export function normalizeAssetSource(raw) {
  rejectUnknownKeys(raw, ['alias', 'kind', 'localPath', 'remoteUrl', 'defaultBranch', 'writePolicy', 'required', 'defaultRole', 'accessMode'],
    '请检查项目来源的填写格式。');
  // Detection uses null for a source whose default branch is unknown.
  const defaultBranch = normalizeDefaultBranch(raw.defaultBranch);
  assertCoordinateFields({ alias: raw.alias });
  const alias = typeof raw.alias === 'string' ? raw.alias.normalize('NFC') : '';
  if (!alias || SINGLE_LINE_CONTROL.test(raw.alias)) {
    throw new UserError('请为来源取一个有效的别名，不能用路径作别名。', 400);
  }
  if (alias !== raw.alias) assertCoordinateFields({ alias });
  if (!sourceKinds.includes(raw.kind)) throw new UserError('请选择有效的来源类型。', 400);
  const source = { alias, kind: raw.kind };
  if (source.kind === 'git') Object.assign(source, repositoryPolicy(raw));
  // A path can contain consecutive spaces. Never collapse, trim or truncate it.
  for (const key of ['localPath', 'remoteUrl', 'defaultBranch']) {
    const value = key === 'defaultBranch' ? defaultBranch : raw[key];
    if (value == null) continue;
    if (typeof value !== 'string' || !value.trim() || SINGLE_LINE_CONTROL.test(value)) {
      throw new UserError('请检查来源的本机路径、网址和默认分支。', 400);
    }
    source[key] = value;
  }
  if (source.kind === 'git' && source.remoteUrl) {
    assertCoordinateFields({ slug: repositorySlug(source.remoteUrl) });
    const protocol = /^([a-z][\w+.-]*):\/\//i.exec(source.remoteUrl)?.[1].toLowerCase();
    if (/^[-\s]|^[^/:]+::/.test(source.remoteUrl) ||
        (protocol && !['http', 'https', 'ssh', 'git', 'git+ssh', 'file'].includes(protocol))) {
      throw new UserError('请填写有效的 Git 仓库地址。', 400);
    }
  }
  if (raw.writePolicy !== undefined) {
    if (!writePolicies.includes(raw.writePolicy)) throw new UserError('请选择有效的文件修改方式。', 400);
    source.writePolicy = raw.writePolicy;
  }
  if (raw.required !== undefined) {
    if (typeof raw.required !== 'boolean') throw new UserError('请指定这项来源是否必需。', 400);
    source.required = raw.required;
  }
  return source;
}

/** Validate a complete replacement without applying machine-specific defaults. */
export function normalizeProjectAssets(raw, { forWork = false } = {}) {
  rejectUnknownKeys(raw, ['sources', 'dependencyCache', 'env', 'repositories', 'repositoryUrl', 'materialVisibility'], '请检查项目资料的填写格式。');
  const { materialVisibility = 'matter_lineage' } = raw;
  if (!['matter_lineage', 'project_shared', 'restricted_ops'].includes(materialVisibility))
    throw new UserError('请选择有效的成果可见范围。', 400);
  const list = raw.sources ?? (raw.repositories || raw.repositoryUrl ? [] : undefined);
  if (!Array.isArray(list) || raw.repositories !== undefined && !Array.isArray(raw.repositories))
    throw new UserError('请提供项目来源列表。', 400);
  const aliases = new Set();
  const sources = Array.from(list, item => {
    const source = normalizeAssetSource(item);
    const key = source.alias.toLowerCase();
    if (aliases.has(key)) throw new UserError('同一项目内的来源别名不能重复，请换一个别名。', 400);
    aliases.add(key);
    return source;
  });
  // Keep legacy project snapshots and their scope hashes stable. Resolve an
  // omitted visibility when creating the work's own durable scope below.
  const assets = { sources, ...((forWork || raw.materialVisibility !== undefined) && { materialVisibility }) };
  const git = sources.filter(s => s.kind === 'git');
  checkProjectRepositoryCount(git.length);
  const repository = item => {
    const entry = typeof item === 'string' ? { repositoryUrl: item } : item;
    rejectUnknownKeys(entry, ['alias', 'repositoryUrl', 'remoteUrl', 'url', 'slug', 'defaultBranch', 'isDefault',
      'localCheckoutPath', 'localPath', 'defaultRole', 'accessMode', 'required'], '请检查仓库信息。');
    assertCoordinateFields({ alias: entry.alias, slug: entry.slug });
    const address = entry.remoteUrl ?? entry.repositoryUrl ?? entry.url ?? entry.slug;
    if (typeof address !== 'string' || !address.trim() || SINGLE_LINE_CONTROL.test(address) ||
        entry.isDefault != null && typeof entry.isDefault !== 'boolean') throw new UserError('请填写有效的仓库地址。', 400);
    const source = normalizeAssetSource({ kind: 'git', alias: entry.alias ?? 'main', remoteUrl: address,
      localPath: entry.localCheckoutPath ?? entry.localPath, defaultBranch: entry.defaultBranch, required: entry.required });
    if (typeof item === 'string') return item;
    return { ...entry, ...(source.defaultBranch && { defaultBranch: source.defaultBranch }), ...repositoryPolicy(entry) };
  };
  if (raw.repositories !== undefined) {
    checkProjectRepositoryCount(raw.repositories.length);
    assets.repositories = raw.repositories.map(repository);
  }
  if (raw.repositoryUrl !== undefined) {
    if (typeof raw.repositoryUrl !== 'string') throw new UserError('请填写有效的仓库地址。', 400);
    assets.repositoryUrl = repository(raw.repositoryUrl);
  }
  checkDeclaredRepositories(assets);
  if (raw.dependencyCache !== undefined) {
    rejectUnknownKeys(raw.dependencyCache, ['strategy'], '请检查依赖缓存的设置。');
    const { strategy } = raw.dependencyCache;
    if (!['auto', 'offline', 'none'].includes(strategy)) throw new UserError('请选择有效的依赖缓存方式。', 400);
    assets.dependencyCache = { strategy };
  }
  if (raw.env !== undefined) {
    rejectUnknownKeys(raw.env, ['inheritHost', 'extra'], '请检查项目环境变量的设置。');
    const { inheritHost, extra } = raw.env;
    assets.env = {};
    if (inheritHost !== undefined) {
      if (typeof inheritHost !== 'boolean') throw new UserError('请选择是否使用本机环境变量。', 400);
      assets.env.inheritHost = inheritHost;
    }
    if (extra !== undefined) {
      if (!isPlainObject(extra) || Object.entries(extra).some(([name, value]) =>
        !name.trim() || name === '__proto__' || name.includes('=') || SINGLE_LINE_CONTROL.test(name)
        || typeof value !== 'string' || value.includes('\0'))) {
        throw new UserError('请检查环境变量的名称，并用文字填写每个值。', 400);
      }
      assets.env.extra = Object.fromEntries(Object.keys(extra).sort().map(name => [name, extra[name]]));
    }
  }
  return assets;
}

/** Keep each project's repositories together so preflight can distinguish its multiple Git sources. */
export function collectWorkAssetScopes(value, { projectIds = [], matterIds = [], adHocMounts = [] } = {}) {
  if (![projectIds, matterIds, adHocMounts].every(Array.isArray)) {
    throw new UserError('请用列表指定项目、事项和临时来源。', 400);
  }
  const selected = new Map(projectIds.map(id => [id, new Set()]));
  for (const id of matterIds) {
    const matter = typeof id === 'string' && value?.matters?.find(item => item.id === id);
    if (!matter) throw new UserError('找不到指定的事项，请刷新后重试。', 404);
    if (matter.projectId == null) continue;
    if (!selected.has(matter.projectId)) selected.set(matter.projectId, new Set());
    selected.get(matter.projectId).add(id);
  }
  const scopes = [];
  for (const [projectId, ids] of selected) {
    const project = typeof projectId === 'string' && value?.projects?.find(item => item.id === projectId);
    if (!project) throw new UserError('找不到指定的项目，请刷新后重试。', 404);
    if (project.assets == null) continue;
    // An explicit project tag alongside its matter does not mount the project twice.
    for (const matterId of ids.size ? ids : [null]) {
      scopes.push({ projectId, projectKey: projectId, ...(matterId && { matterId }),
        scopeId: JSON.stringify([projectId, matterId]), ...normalizeProjectAssets(project.assets, { forWork: true }) });
    }
  }
  for (const [index, mount] of adHocMounts.entries()) {
    const source = normalizeAssetSource(isPlainObject(mount) ? { alias: 'main', ...mount } : mount);
    scopes.push({ adHoc: true, alias: source.alias, sources: [source],
      scopeId: JSON.stringify([null, null, source.alias, index]) });
  }
  return scopes;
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
    ...(raw.assets != null && { assets: normalizeProjectAssets(raw.assets) }),
    createdAt: stamp,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : stamp,
  };
}

function scopeHash(matter, project) {
  // Changing the sources changes what a grant or a verified submission covers.
  // Preserve the exact historical hash for projects without assets.
  return createHash('sha256').update(JSON.stringify([matter.id, matter.projectId, matter.title, matter.scope,
    matter.targetMilestone, matter.acceptanceCriteria, project?.goal, project?.guardrails,
    ...(project?.assets ? [project.assets] : [])])).digest('hex');
}

// The standalone Jarvis store must be able to recheck a saved submission
// without loading a running business host. Keep the same canonical field
// order as BusinessPlanSchema so receipts survive serialization and restart.
const stepFields = ['id', 'sopRevision', 'channel', 'role', 'entry', 'action', 'expected'];
const proofText = value => typeof value === 'string' && value.length > 0 && value.length <= 500 &&
  value.trim() === value && !SINGLE_LINE_CONTROL.test(value);

function originalPlan(original, source) {
  if (!isPlainObject(source) || source.requirementsRevision !== original.requirementsRevision ||
      Object.keys(source).some(key => !['requirementsRevision', 'version', 'productionCheckId', 'productionTarget', 'checks', 'modelChecks'].includes(key)) ||
      !Array.isArray(source.checks) || !source.checks.length || source.checks.length > 500 || !original.requiredChecks.length ||
      source.version !== undefined && !proofText(source.version)) return;
  const ids = new Set(), checks = [];
  for (const step of source.checks) {
    if (!isPlainObject(step) || !proofText(step.instanceId) || !stepFields.every(key => proofText(step[key])) ||
        Object.keys(step).some(key => key !== 'instanceId' && !stepFields.includes(key)) ||
        !['browser', 'service', 'artifact', 'native'].includes(step.channel) || ids.has(step.id)) return;
    ids.add(step.id);
    checks.push({ ...Object.fromEntries(stepFields.map(key => [key, step[key]])), instanceId: step.instanceId });
  }
  const { requirementsRevision, version, productionCheckId, productionTarget, modelChecks } = source;
  if (modelChecks !== undefined && (!Array.isArray(modelChecks) || !modelChecks.length || !version ||
      new Set(modelChecks).size !== modelChecks.length || !modelChecks.every(id =>
        id !== productionCheckId && checks.some(step => step.id === id && step.channel === 'browser')))) return;
  if (!original.requiredChecks.every(id => ids.has(id)) ||
      (productionTarget !== undefined || productionCheckId !== undefined) && !ids.has(productionCheckId)) return;
  if (original.targetMilestone === '更新生产' || productionTarget !== undefined) {
    if (!isPlainObject(productionTarget) || productionTarget.production !== true || !proofText(productionTarget.environment) ||
        Object.keys(productionTarget).some(key => !['environment', 'production'].includes(key))) return;
  }
  return { requirementsRevision, ...(version && { version }), ...(productionCheckId && { productionCheckId }),
    ...(productionTarget && { productionTarget: { environment: productionTarget.environment, production: true } }), checks, ...(modelChecks && { modelChecks: [...modelChecks] }) };
}

// Only the trusted host can supply a plan. At dispatch, distinguish an
// inapplicable plan (undefined) from failure to capture a configured one.
export function matterRequirements(matter, project, businessPlan, { dispatch = false } = {}) {
  if (!matter?.targetMilestone) return;
  const acceptanceCriteria = matter.acceptanceCriteria ?? '';
  const original = {
    matterId: matter.id,
    requirementsRevision: matter.requirementsEpoch
      ? createHash('sha256').update(JSON.stringify([scopeHash(matter, project), matter.requirementsEpoch])).digest('hex')
      : scopeHash(matter, project),
    targetMilestone: matter.targetMilestone,
    scope: matter.scope ?? '',
    acceptanceCriteria,
    requiredChecks: [...new Set(acceptanceCriteria.split(/[\r\n;；]+/u).map(line => line.trim()).filter(Boolean))],
  };
  if (matter.rework) {
    original.rework = { reason: matter.rework.reason, excluded: matter.rework.excluded,
      ...(matter.rework.requiresPlan && { requiresPlan: true }) };
    original.requirementsRevision = sourceHash('rework', [original.requirementsRevision, original.rework]);
  }
  const pinned = dispatch && pinnedPlans(matter)[original.requirementsRevision];
  const required = dispatch && (pinned || original.rework?.requiresPlan);
  if (businessPlan !== undefined && (dispatch || original.requiredChecks.length)) {
    try {
      const source = businessPlan(structuredClone(original));
      if (source === undefined && !required) return original;
      if (source instanceof Promise) source.catch(() => {});
      const plan = originalPlan(original, source);
      if (plan && (!pinned || requirementReceiptFor({ ...original, plan }).planDigest === pinned)) return { ...original, plan };
    } catch { /* Never include private provider errors in the user message. */ }
  }
  if (required) throw new UserError('这项任务原定的自动检查缺失或已改变，尚未提交。请恢复原检查安排后重试。', 409);
  if (dispatch && businessPlan !== undefined) throw new UserError('无法核对这项任务的检查安排，尚未提交。请核对验收项目后重试。', 409);
  return original;
}

export function hasAutonomyGrant(matter, project) {
  return matter?.involvement === 'auto' && /^grant-[a-f0-9]+$/.test(matter.autonomyGrant?.id)
    && matter.autonomyGrant.scopeHash === scopeHash(matter, project);
}

// Only explicit user actions start an allowance. Preserve command IDs across rounds
// so that a late delivery cannot be charged to the next grant.
function grantAutonomy(store, matter, state, revision) {
  if (matter.involvement !== 'auto') { delete matter.autonomyGrant; return; }
  // A bound runtime grants only on the verified, completed user message in
  // Store.updateTurn. Neither a projection nor a new work can renew its quota.
  if (store.sessionBinding?.()) return;
  const project = state.projects.find(item => item.id === matter.projectId);
  matter.autonomyGrant = { id: makeId('grant'), at: nowIso(), revision, scopeHash: scopeHash(matter, project) };
  matter.autoContinueCount = 0;
}

function hasStandaloneRelease(matter) {
  return Boolean(matter?.releaseCandidate || matter?.releaseCandidates);
}

// Preserve host proof across unrelated saves. Never turn an inferred creation
// time into evidence that a version belongs to this particular matter.
function standaloneRelease(raw, workRefs) {
  if (!hasStandaloneRelease(raw)) return;
  if (workRefs.length || typeof raw.createdAt !== 'string' || !raw.createdAt) return { requiresReleaseConfirmation: true };
  return {
    ...(raw.releaseCandidate && { releaseCandidate: raw.releaseCandidate }),
    ...(raw.releaseCandidates && { releaseCandidates: raw.releaseCandidates }),
  };
}

export function clearStandaloneRelease(matter) {
  delete matter.releaseCandidate;
  delete matter.releaseCandidates;
  delete matter.requiresReleaseConfirmation;
}

function invalidateRelease(matter) {
  clearStandaloneRelease(matter);
  matter.requiresReleaseConfirmation = true;
}

function recheckTrashedRelease(matter, project, releaseScope) {
  // Legacy trash entries provide no evidence of the project goal at deletion.
  if (hasStandaloneRelease(matter) && releaseScope !== scopeHash(matter, project)) invalidateRelease(matter);
}

// A change of status (including a batch dispatch followed by rollback) is
// neither a change of requirements nor an approval of the pending version.
function recheckMatterScope(matter, prior, projects, priorProjects = projects) {
  const pending = hasStandaloneRelease(prior);
  const verified = hasVerificationHistory(prior);
  const scopeChanged = (pending || verified) &&
    scopeHash(prior, priorProjects.find(p => p.id === prior.projectId)) !==
    scopeHash(matter, projects.find(p => p.id === matter.projectId));
  if (['done', 'cancelled'].includes(matter.status)) clearStandaloneRelease(matter);
  else if (pending && (scopeChanged || matter.workRefs.length || !hasStandaloneRelease(matter))) {
    invalidateRelease(matter);
  } else if (prior?.requiresReleaseConfirmation) matter.requiresReleaseConfirmation = true;
  // An edit followed by a revert is a new revision, even if the text matches.
  if (verified && (scopeChanged || ['done', 'cancelled'].includes(prior.status) && prior.status !== matter.status)) {
    matter.requirementsEpoch = (prior.requirementsEpoch ?? 0) + 1;
  }
  recheckSubmission(matter, projects);
}

function normalizeStoredMatter(raw, validProjectIds) {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || !MATTER_ID_PATTERN.test(raw.id)) return null;
  const title = truncateTitle(singleLineTitle(raw.title), LIMITS.maxMatterTitleChars);
  if (!title) return null;
  const projectId = typeof raw.projectId === 'string' && (!validProjectIds || validProjectIds.has(raw.projectId)) ? raw.projectId : null;
  const workRefs = normalizeWorkRefs(raw.workRefs);
  const planDigests = pinnedPlans(raw);
  // History alone does not identify a live target for an action.
  const activeWorkRef = workRefs.includes(raw.activeWorkRef) ? raw.activeWorkRef : null;
  let status = MATTER_STATUSES.includes(raw.status) ? raw.status : 'active';
  const kind = raw.kind === 'inquiry' ? 'inquiry' : 'task';
  // Older directives could leave a real question on an otherwise active order.
  const question = typeof raw.activeQuestionId === 'string' && raw.activeQuestionId ? raw.activeQuestionId : null;
  if ((status === 'active' || status === 'blocked') && activeWorkRef && question) status = 'attention';
  const activeQuestionId = status === 'attention' ? question : null;
  const options = status === 'attention' ? normalizeOptions(raw.options, { truncate: true }) : [];
  let actionType = status === 'attention' && ACTION_TYPES.includes(raw.actionType) ? raw.actionType : null;
  if (activeQuestionId && (!options.length || actionType === 'accept' || !actionType)) actionType = 'clarify';
  const involvement = INVOLVEMENT_MODES.includes(raw.involvement) ? raw.involvement : 'deep';
  const targetMilestone = kind === 'task' && MILESTONES.includes(raw.targetMilestone) ? raw.targetMilestone : '';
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
  const suppressedWorkRefs = normalizeWorkRefs(raw.suppressedWorkRefs, LIMITS.maxSuppressedWorkRefs);
  // Reading an undated legacy matter twice must not manufacture two identities.
  const stamp = typeof raw.createdAt === 'string' ? raw.createdAt : typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
  const doneAt = status === 'done' && typeof raw.doneAt === 'string' && raw.doneAt ? raw.doneAt : null;
  const verificationWorkRefs = normalizeWorkRefs(raw.verificationWorkRefs).filter(ref => workRefs.includes(ref));
  const pendingVerificationWorkRefs = normalizeWorkRefs(raw.pendingVerificationWorkRefs)
    .filter(ref => workRefs.includes(ref) && !verificationWorkRefs.includes(ref));
  const quotes = targetMilestone === '更新生产' && actionType === 'accept' && activeWorkRef
    && raw.productionCheck?.workRef === activeWorkRef && typeof raw.productionCheck.reportRef === 'string'
    && raw.productionCheck.reportRef && productionQuotes(raw.productionCheck);
  return {
    ...(verificationWorkRefs.length && { verificationWorkRefs }),
    ...(pendingVerificationWorkRefs.length && { pendingVerificationWorkRefs }),
    ...(activeWorkRef && raw.manualAcceptanceWorkRef === activeWorkRef && { manualAcceptanceWorkRef: activeWorkRef }),
    ...(raw.lastSubmission && workRefs.includes(raw.lastSubmission.workRef) &&
      typeof raw.lastSubmission.reportRef === 'string' && Array.isArray(raw.lastSubmission.sources) &&
      { lastSubmission: structuredClone(raw.lastSubmission) }),
    ...(raw.rework && typeof raw.rework.reason === 'string' && Array.isArray(raw.rework.excluded) &&
      { rework: { reason: raw.rework.reason, excluded: raw.rework.excluded.filter(hash => digestPattern.test(hash)),
        ...(raw.rework.requiresPlan === true && { requiresPlan: true }) } }),
    ...(Object.keys(planDigests).length && { planDigests }),
    ...(Array.isArray(raw.verificationScopes) && { verificationScopes: raw.verificationScopes
      .filter(row => row && workRefs.includes(row.workRef) && digestPattern.test(row.requirementsRevision))
      .map(({ workRef, requirementsRevision, planDigest }) => ({ workRef, requirementsRevision,
        ...(digestPattern.test(planDigest) && { planDigest }) })) }),
    ...(Array.isArray(raw.retiredChecks) && { retiredChecks: raw.retiredChecks
      .filter(check => check && workRefs.includes(check.workRef) && typeof check.reportRef === 'string')
      .map(({ workRef, reportRef }) => ({ workRef, reportRef })) }),
    ...(Number.isSafeInteger(raw.requirementsEpoch) && raw.requirementsEpoch > 0 && { requirementsEpoch: raw.requirementsEpoch }),
    ...(actionType === 'accept' && isPlainObject(raw.verification) && { verification: structuredClone(raw.verification) }),
    ...(quotes && { productionCheck: { ...quotes, workRef: activeWorkRef, reportRef: raw.productionCheck.reportRef } }),
    id: raw.id,
    kind,
    projectId,
    title,
    group,
    scope: typeof raw.scope === 'string' ? raw.scope.replace(CONTROL_CHARS, '').trim().slice(0, LIMITS.maxMatterScopeChars) : '',
    nextAction,
    note,
    depIds,
    involvement,
    targetMilestone,
    ...(raw.requiresReleaseConfirmation === true && { requiresReleaseConfirmation: true }),
    ...standaloneRelease(raw, workRefs),
    acceptanceCriteria: typeof raw.acceptanceCriteria === 'string' ? raw.acceptanceCriteria.replace(CONTROL_CHARS, '').trim().slice(0, LIMITS.maxCriteriaChars) : '',
    status,
    actionType,
    pinned: Boolean(raw.pinned),
    priority: Number.isSafeInteger(raw.priority) && raw.priority >= 0 ? raw.priority : 0,
    needAction: typeof raw.needAction === 'string' ? raw.needAction.replace(CONTROL_CHARS, '').trim().slice(0, LIMITS.maxNeedActionChars) : '',
    shortSub: typeof raw.shortSub === 'string' ? raw.shortSub.replace(SINGLE_LINE_CONTROL, ' ').trim().slice(0, LIMITS.maxShortSubChars) : '',
    options,
    acceptanceChecks: status === 'attention' && actionType === 'accept' ? (() => { try { return normalizeChecks(raw.acceptanceChecks, { truncate: true }); } catch { return []; } })() : [],
    workRefs,
    ...(suppressedWorkRefs.length && { suppressedWorkRefs }),
    activeWorkRef,
    activeQuestionId,
    conversationId: typeof raw.conversationId === 'string' && raw.conversationId ? raw.conversationId : null,
    timeline: normalizeTimeline(raw.timeline),
    decisions: normalizeDecisions(raw.decisions),
    ...(isPlainObject(raw.autonomyGrant) ? { autonomyGrant: structuredClone(raw.autonomyGrant) } : {}),
    autoContinueCount: Number.isSafeInteger(raw.autoContinueCount) && raw.autoContinueCount >= 0 ? raw.autoContinueCount : 0,
    ...(Array.isArray(raw.countedAutonomyIds) && raw.countedAutonomyIds.length
      ? { countedAutonomyIds: raw.countedAutonomyIds.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 200).slice(-16) }
      : {}),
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
    // Read-only restoration checks the stored receipt before exposing a pending submission.
    recheckSubmission(matter, projects);
  }
  const trash = [];
  const trashIds = new Set();
  for (const entry of (Array.isArray(raw?.trash) ? raw.trash : [])) {
    const clean = normalizeStoredTrashEntry(entry, projects);
    if (clean && !trashIds.has(clean.id)) {
      trashIds.add(clean.id);
      trash.push(clean);
      if (trash.length >= LIMITS.maxTrashEntries) break;
    }
  }
  const consumedEndTurns = Array.isArray(raw?.consumedEndTurns)
    ? raw.consumedEndTurns.filter(id => typeof id === 'string' && id).slice(-MAX_CONSUMED_END_TURNS) : [];
  const turnEndScopes = storedEndScopes(raw);
  return { projects, matters, trash, ...(consumedEndTurns.length && { consumedEndTurns }),
    ...(turnEndScopes.length && { turnEndScopes }) };
}

function normalizeStoredTrashEntry(raw, projects) {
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
    recheckTrashedRelease(matter, projects.find(p => p.id === matter.projectId), raw.releaseScope);
    const referencedByMatters = normalizeDepIdList(raw.referencedByMatters, LIMITS.maxMatters).filter(id => id !== matter.id);
    const referencedByProjects = Array.isArray(raw.referencedByProjects)
      ? [...new Set(raw.referencedByProjects.filter(id => typeof id === 'string' && PROJECT_ID_PATTERN.test(id)))].slice(0, LIMITS.maxProjects)
      : [];
    const sharedWorkMatterIds = normalizeDepIdList(raw.sharedWorkMatterIds, LIMITS.maxMatters).filter(id => id !== matter.id);
    const suppressedWorkRefs = normalizeWorkRefs(raw.suppressedWorkRefs, LIMITS.maxSuppressedWorkRefs);
    return { id: raw.id, kind: 'matter', deletedAt, deletedBy, reason, matter, referencedByMatters, referencedByProjects,
      ...(hasStandaloneRelease(matter) && { releaseScope: raw.releaseScope }),
      ...(suppressedWorkRefs.length && { suppressedWorkRefs }),
      ...(sharedWorkMatterIds.length && { sharedWorkMatterIds }) };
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

/** Request-local, read-only lookup for task and log lists. Never infer a link from a title or an ambiguous reference. */
export function workMatterLookup(store) {
  const index = new Map();
  const byId = new Map();
  const ambiguousIds = new Set();
  try {
    const matters = store?.setting?.(PROJECTS_MATTERS_SETTING_ID)?.value?.matters;
    if (Array.isArray(matters)) for (const matter of matters) {
      if (!Array.isArray(matter?.workRefs) || typeof matter.id !== 'string' || typeof matter.title !== 'string') continue;
      // An ID repeated in stored settings cannot identify a single matter, even
      // when filtering by conversation would leave just one of its records.
      if (byId.has(matter.id)) ambiguousIds.add(matter.id);
      byId.set(matter.id, matter);
      for (const ref of new Set(matter.workRefs)) {
        if (!index.has(ref)) index.set(ref, []);
        index.get(ref).push(matter);
      }
    }
  } catch { return Object.assign(() => null, { all: () => [] }); }
  const all = (workRef, conversationId) => {
    if (!isWorkRef(workRef)) return [];
    const entries = (index.get(workRef) ?? []).filter(m => !m.conversationId || m.conversationId === conversationId);
    const owners = new Set(entries);
    if (conversationId && store?.mattersForWork) {
      for (const id of store.mattersForWork(workRef, conversationId)) {
        const matter = byId.get(id);
        if (matter?.conversationId === conversationId) owners.add(matter);
      }
    }
    return [...owners];
  };
  // Existing single-target consumers must never silently pick a shared owner.
  return Object.assign((workRef, conversationId) => {
    const owners = all(workRef, conversationId);
    return owners.length === 1 && !ambiguousIds.has(owners[0].id) ? owners[0] : null;
  }, { all });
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

// The process runtime caps each workAvailability request at 200 references.
// Live and trashed matters together can exceed that limit.
const WORK_AVAILABILITY_BATCH_SIZE = 200;

function availabilityRefs(state) {
  const refs = new Set();
  for (const matter of state.matters) {
    if (matter.status === 'active') for (const ref of matter.workRefs) refs.add(ref);
    else if (matter.activeWorkRef) refs.add(matter.activeWorkRef);
  }
  for (const entry of state.trash) {
    if (entry.kind === 'matter' && entry.matter.activeWorkRef) refs.add(entry.matter.activeWorkRef);
  }
  return [...refs];
}

async function inspectMatterWorks(refs, inspectWorks, inspectWork) {
  const result = new Map();
  if (!inspectWorks && !inspectWork) return result;
  for (let i = 0; i < refs.length; i += WORK_AVAILABILITY_BATCH_SIZE) {
    const batch = refs.slice(i, i + WORK_AVAILABILITY_BATCH_SIZE);
    if (inspectWorks) {
      try {
        const hints = await inspectWorks(batch);
        if (hints instanceof Map) for (const ref of batch) result.set(ref, hints.get(ref));
      } catch { /* An unavailable batch cannot authorize work in this view. */ }
    } else {
      await Promise.all(batch.map(async ref => {
        try { result.set(ref, await inspectWork(ref)); }
        catch { result.set(ref, undefined); }
      }));
    }
  }
  return result;
}

// Reply permission and execution are independent. A queued command cannot
// accept replies yet, and a completed ticket may still accept a follow-up.
const liveWorkStages = new Set(['queued', 'routing', 'running', 'waiting', 'working', 'person', 'idle', 'cancelling']);
const finalWorkStages = new Set(['ended', 'stopped', 'failed', 'completed', 'done', 'merged', 'closed', 'dropped', 'rejected', 'cancelled', 'aborted']);
const workStage = info => info?.status?.stage ?? info?.status;

function workActivity(refs, workInfo) {
  let activity = 'ended';
  for (const ref of refs) {
    const info = workInfo.get(ref);
    const status = info?.workRef !== undefined && info.workRef !== ref ? undefined : workStage(info);
    if (liveWorkStages.has(status)) return 'live';
    if (!finalWorkStages.has(status)) activity = 'unknown';
  }
  return activity;
}

function canSubmitActiveWork(ref, info) {
  // A completed ticket can be explicitly resumable. A failed assignment on a live ticket
  // is reported as { stage: 'person', action: 'failed' }, distinct from terminal work.
  const status = workStage(info);
  return Boolean(ref) && info?.canSubmit === true && (info.workRef === undefined || info.workRef === ref)
    && (status === 'completed' || !finalWorkStages.has(status))
    && !['cancelling', 'not_found', 'unavailable'].includes(status);
}

export async function readProjectsMattersView(store, { readOrganizationDirectory, readTurnArtifacts, inspectWork, inspectWorks } = {}) {
  const initial = readNormalized(store);
  const [{ organizations, organizationsAvailable }, workInfo] = await Promise.all([
    readOrganizationsSnapshot(readOrganizationDirectory),
    inspectMatterWorks(availabilityRefs(initial.state), inspectWorks, inspectWork),
  ]);
  // Always return the latest snapshot. Bound follow-ups under a continuous stream of writes.
  let snapshot = readNormalized(store);
  for (let pass = 0; pass < 2 && (inspectWorks || inspectWork) && snapshot.revision !== initial.revision; pass++) {
    const missing = availabilityRefs(snapshot.state).filter(ref => !workInfo.get(ref));
    if (!missing.length) break;
    const delta = await inspectMatterWorks(missing, inspectWorks, inspectWork);
    // A failed follow-up stays unavailable for this read even if another edit commits.
    for (const ref of missing) workInfo.set(ref, delta.get(ref) ?? { canSubmit: false });
    snapshot = readNormalized(store);
  }
  const { revision, state } = snapshot;
  const filesByWorkRef = countFilesByWorkRef(store, readTurnArtifacts);
  const canSubmit = matter => canSubmitActiveWork(matter.activeWorkRef, workInfo.get(matter.activeWorkRef));
  // Only matterControlView may expose a verified version, including after restoration.
  const publicMatter = ({ releaseCandidate, releaseCandidates, ...visible }) => ({
    ...visible,
    ...((releaseCandidate || releaseCandidates) && { requiresReleaseConfirmation: true }),
    activeWorkCanSubmit: canSubmit(visible),
  });
  const trash = state.trash.map(({ releaseScope, ...entry }) => entry.kind === 'matter'
    ? { ...entry, matter: publicMatter(entry.matter) }
    : entry);

  const matters = state.matters.map(matter => {
    const fileUrls = new Set();
    for (const ref of matter.workRefs) {
      const urls = filesByWorkRef.get(ref);
      if (urls) for (const url of urls) fileUrls.add(url);
    }
    const projectObj = matter.projectId ? state.projects.find(p => p.id === matter.projectId) || null : null;
    const matterIds = matter.activeWorkRef && matter.conversationId &&
      store.mattersForWork?.(matter.activeWorkRef, matter.conversationId);
    const text = [matter.shortSub, matter.needAction].join('\n');
    const reviewText = matter.status === 'attention' ? reviewProse(text) : text;
    return {
      ...publicMatter(matter),
      ...(matter.status === 'active' && matter.workRefs.length > 0 && { workActivity: workActivity(matter.workRefs, workInfo) }),
      ...(matterIds?.length && { matterIds }),
      ...(reviewText !== text && { reviewText }),
      autonomyGranted: hasAutonomyGrant(matter, projectObj),
      ticketCount: matter.workRefs.length,
      fileCount: fileUrls.size,
      decisionCount: matter.decisions.length,
    };
  });

  return {
    revision,
    projects: state.projects,
    matters,
    trash,
    organizations,
    organizationsAvailable,
    milestones: MILESTONES,
    limits: LIMITS,
  };
}

function saveWithCas(store, expectedRevision, mutator, capture, { beforeProjectAssetsChange, onProjectAssetsChange } = {}) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new UserError('项目与事项版本不正确', 400);
  }
  const changes = new Map();
  const result = store.atomic(() => {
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
    for (const project of nextState.projects) {
      const prior = state.projects.find(item => item.id === project.id);
      if (isDeepStrictEqual(project.assets, prior?.assets)) continue;
      if (project.assets !== undefined) project.assets = normalizeProjectAssets(project.assets);
      changes.set(project.id, project.assets ?? null);
    }
    for (const prior of state.projects) {
      if (prior.assets && !nextState.projects.some(item => item.id === prior.id)) changes.set(prior.id, null);
    }
    for (const matter of nextState.matters) {
      const prior = state.matters.find(item => item.id === matter.id);
      recheckMatterScope(matter, prior, nextState.projects, state.projects);
    }
    if (changes.size) beforeProjectAssetsChange?.(changes);
    const saved = store.save(PROJECTS_MATTERS_SETTING_ID, expectedRevision, nextState);
    capture?.(saved.value);
    return saved;
  });
  // The shared database is a projection. Never write to it inside the
  // authoritative savepoint, including when an outer operation can roll back.
  if (!onProjectAssetsChange || !changes.size) return result;
  const sync = () => {
    for (const [id, assets] of changes) onProjectAssetsChange(id, assets);
    return result;
  };
  if (!store.db?.isTransaction && !store.depth) return sync();
  // Store.atomic is synchronous. Recheck the committed values once the outer
  // savepoint has unwound, including a rollback followed by a different edit.
  return Promise.resolve().then(() => {
    if (store.db?.isTransaction || store.depth) throw new UserError('项目仍在保存，请稍后再试。', 409);
    const { revision, state } = readNormalized(store);
    if (revision <= expectedRevision) throw new UserError('本次项目修改未保存，请刷新后重试。', 409);
    for (const [id, assets] of changes) {
      if (!isDeepStrictEqual(state.projects.find(p => p.id === id)?.assets ?? null, assets)) changes.delete(id);
    }
    return sync();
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
    throw new UserError('默认负责部门标识不正确', 400);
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
  blocked: '阻塞与待处理',
  plan: '计划与需求',
  idea: '备忘与想法',
  paused: '已暂停',
  done: '已完成',
  cancelled: '已取消',
});

// Keep each tool receipt tied to its transaction. The refreshed view can include later writes.
const toolWriteResult = Symbol('toolWriteResult');

export async function mutateProject(store, input, options = {}) {
  const allowedKeys = ['revision', 'action', 'id', 'name', 'mode', 'defaultOrgId', 'goal', 'guardrails', 'groups', 'upstreamDeps', 'defaultTagIds', 'assets', 'repositoryUrl', 'repositories', 'logText', 'reason'];
  rejectUnknownKeys(input, allowedKeys, '项目请求格式不正确');
  const { revision, action } = input;
  if (!['create', 'update', 'delete', 'add_log'].includes(action)) throw new UserError('不支持的项目操作', 400);
  const hasRepoFields = input.repositories !== undefined || input.repositoryUrl !== undefined;
  if ((hasRepoFields || input.assets !== undefined) && !['create', 'update'].includes(action)) {
    throw new UserError('只能在新建或修改项目时设置来源。', 400);
  }

  await saveWithCas(store, revision, state => {
    if (hasRepoFields) {
      const previous = action === 'update' && state.projects.find(item => item.id === input.id)?.assets;
      input = { ...input, assets: { ...(input.assets ?? previous ?? { sources: [] }),
        ...(input.repositories !== undefined && { repositories: input.repositories }),
        ...(input.repositoryUrl !== undefined && { repositoryUrl: input.repositoryUrl }) } };
    }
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
      const guardrails = input.guardrails === undefined ? '' : cleanMultiLine(input.guardrails, LIMITS.maxProjectGuardrailsChars, '规则与注意事项');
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
        ...(input.assets != null && { assets: input.assets }),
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
      if (options[toolWriteResult]) options[toolWriteResult].deleted = trashEntry;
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
      project.guardrails = cleanMultiLine(input.guardrails, LIMITS.maxProjectGuardrailsChars, '规则与注意事项');
    }
    if (input.groups !== undefined) {
      project.groups = normalizeProjectGroups(input.groups);
    }
    if (input.upstreamDeps !== undefined) {
      project.upstreamDeps = validateUpstreamDeps(state, input.upstreamDeps);
    }
    if (input.defaultTagIds !== undefined) project.defaultTagIds = normalizeDefaultTagIds(input.defaultTagIds, store);
    if (input.assets === null) delete project.assets;
    else if (input.assets !== undefined) project.assets = input.assets;
    project.updatedAt = timestamp;
    return state;
  }, saved => {
    const result = options[toolWriteResult];
    if (result && (action === 'create' || action === 'update')) {
      result.item = pickFields(saved.projects.find(p => p.id === input.id), ['id', 'name', 'mode']);
    }
  }, options);

  return readProjectsMattersView(store, options);
}

function unmetDependency(state, matter) {
  return matter.depIds.map(id => state.matters.find(item => item.id === id))
    .find(dep => dep && dep.status !== 'done');
}

function assertDepsSatisfied(state, matter) {
  const unmet = unmetDependency(state, matter);
  if (unmet) {
    throw new UserError(`需先完成前置「${unmet.title}」后才能标记完成`, 409);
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
  const authorization = options[toolWriteResult]?.endAuthorization;
  const allowedKeys = [
    'revision', 'action', 'id', 'kind', 'projectId', 'title', 'scope', 'involvement', 'targetMilestone',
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
  if (input.kind !== undefined && (!['create', 'update'].includes(action) || !MATTER_KINDS.includes(input.kind))) {
    throw new UserError('事项类型不正确', 400);
  }

  saveWithCas(store, revision, state => {
    const timestamp = nowIso();
    if (action === 'create') {
      const id = input.id === undefined ? newMatterId(state) : input.id;
      if (typeof id !== 'string' || !MATTER_ID_PATTERN.test(id)) throw new UserError('事项标识格式不正确', 400);
      if (matterIdReserved(state, id)) throw new UserError('事项标识已存在', 409);
      const title = cleanSingleLine(input.title ?? '', LIMITS.maxMatterTitleChars, '事项标题');
      const projectId = validateProjectRef(state, input.projectId);
      const status = input.status === undefined ? 'active' : input.status;
      if (!['active', 'blocked', 'plan', 'idea'].includes(status)) {
        throw new UserError('新建事项状态不在可选范围内', 400);
      }
      const group = projectId && input.group !== undefined
        ? cleanSingleLine(input.group, LIMITS.maxGroupNameChars, '分组', { required: false })
        : '';
      const scope = input.scope === undefined ? '' : cleanMultiLine(input.scope, LIMITS.maxMatterScopeChars, '目标与边界');
      const nextAction = input.nextAction === undefined ? '' : cleanMultiLine(input.nextAction, LIMITS.maxMatterNextActionChars, '下一步动作');
      const note = input.note === undefined ? '' : cleanSingleLine(input.note, LIMITS.maxMatterNoteChars, '重点标注', { required: false });
      const depIds = validateDepIds(state, id, input.depIds);
      const involvement = input.involvement === undefined ? 'deep' : input.involvement;
      if (!INVOLVEMENT_MODES.includes(involvement)) throw new UserError('协作方式设置不正确', 400);
      const targetMilestone = validateMilestone(input.targetMilestone) || '方案设计';
      const acceptanceCriteria = input.acceptanceCriteria === undefined ? '' : cleanMultiLine(input.acceptanceCriteria, LIMITS.maxCriteriaChars, '验收标准');
      const defaultShortSub = status === 'plan'
        ? '等待安排的待办'
        : status === 'blocked'
          ? '受阻，等待处理'
          : status === 'idea'
            ? '已保存想法'
            : '已立项，等待下一步安排';
      const shortSub = status !== 'active' && nextAction
        ? nextAction.split(/\r?\n/)[0].slice(0, LIMITS.maxShortSubChars)
        : defaultShortSub;
      const createLogText = status === 'idea'
        ? '已记下想法'
        : status === 'plan'
          ? '已加入待办清单'
          : status === 'blocked'
            ? '已标为受阻'
            : '创建事项并纳入项目跟进';
      const matter = normalizeStoredMatter({
        id,
        kind: input.kind,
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
      if (involvement === 'auto') grantAutonomy(store, matter, state, revision + 1);
      state.matters.unshift(matter);
      return state;
    }

    if (action === 'batch_dispatch') {
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > LIMITS.maxBatchIds) {
        throw new UserError(`一次可交给贾维斯 1–${LIMITS.maxBatchIds} 项事项`, 400);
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
      const selected = uniqueIds.map(mid => state.matters.find(item => item.id === mid));
      if (selected.some(m => !m)) throw new UserError('包含不存在的事项，请刷新后重试', 404);
      if (selected.some(m => m.kind === 'inquiry')) throw new UserError('仅查询的事项不能批量交给贾维斯', 400);
      const targets = [];
      for (const m of selected) {
        const proj = m.projectId ? state.projects.find(p => p.id === m.projectId) : null;
        if (!proj || proj.mode === 'external') {
          throw new UserError('请先把事项移入 AI 协作项目，再交给贾维斯', 400);
        }
        if (m.status === 'attention') {
          throw new UserError('请先作出决定或验收，再交给贾维斯', 409);
        }
        if (['done', 'cancelled'].includes(m.status)) {
          throw new UserError('已结束或已取消的事项不能交给贾维斯', 409);
        }
        targets.push({ matter: m, proj });
      }
      const groupedTitles = new Map();
      for (const { matter, proj } of targets) {
        // Preparing a chat message is neither fresh consent nor a work receipt.
        // Preserve the original grant, allowance, summary and pending request.
        // activateMatter clears the request when the gateway actually binds work.
        matter.status = 'active';
        matter.actionType = null;
        matter.activeQuestionId = null;
        matter.options = [];
        matter.acceptanceChecks = [];
        matter.doneAt = null;
        pushTimeline(matter, '已在项目中选择交给贾维斯，等待发送', { at: timestamp });
        matter.updatedAt = timestamp;
        if (!groupedTitles.has(proj.id)) groupedTitles.set(proj.id, { proj, titles: [] });
        groupedTitles.get(proj.id).titles.push(matter.title);
      }
      for (const { proj, titles } of groupedTitles.values()) {
        pushProjectLog(proj, `已选择 ${titles.length} 项待办交给贾维斯：${titles.join('、')}`, { at: timestamp });
        proj.updatedAt = timestamp;
      }
      return state;
    }

    if (typeof input.id !== 'string' || !MATTER_ID_PATTERN.test(input.id)) throw new UserError('事项标识不正确', 400);
    const index = state.matters.findIndex(item => item.id === input.id);
    if (index === -1) throw new UserError('未找到目标事项，请刷新后重试', 404);
    const matter = state.matters[index];

    // The marker belongs to the same prospective state as the transition.
    // Failed validation and failed CAS writes discard both together.
    if (authorization) recordEndTurn(state, authorization);
    const requestedStatus = action === 'update' ? input.status : action === 'assign' ? input.targetStatus : undefined;
    if (matter.activeQuestionId && ((requestedStatus !== undefined && requestedStatus !== matter.status)
      || (options[toolWriteResult] && ['pause', 'mark_done', 'close_early'].includes(action)))) {
      throw new UserError('团队还在等你回答问题，请先在对话中回复，再更改事项状态。', 409);
    }

    if (action === 'delete') {
      const reason = input.reason === undefined ? '' : cleanSingleLine(input.reason, LIMITS.maxDeleteReasonChars, '删除原因', { required: false });
      const { suppressedWorkRefs, ...deletedMatter } = structuredClone(matter);
      const referencedByMatters = [];
      const referencedByProjects = [];
      state.matters.splice(index, 1);
      // Keep the original batch membership even if its members are deleted and restored in different orders.
      const sharedWorkMatterIds = [];
      if (matter.activeWorkRef) {
        for (const peer of state.matters) {
          if (peer.activeWorkRef === matter.activeWorkRef && inConversation(peer, matter.conversationId)) sharedWorkMatterIds.push(peer.id);
        }
        for (const entry of state.trash) {
          if (entry.kind === 'matter' && entry.matter.activeWorkRef === matter.activeWorkRef
            && entry.sharedWorkMatterIds?.includes(matter.id)) sharedWorkMatterIds.push(entry.matter.id);
        }
      }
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
        ...(hasStandaloneRelease(matter) &&
          { releaseScope: scopeHash(matter, state.projects.find(p => p.id === matter.projectId)) }),
        ...(suppressedWorkRefs && { suppressedWorkRefs }),
        ...(sharedWorkMatterIds.length && { sharedWorkMatterIds }),
        referencedByMatters,
        referencedByProjects,
      };
      state.trash = [trashEntry, ...(state.trash || [])].slice(0, LIMITS.maxTrashEntries);
      if (options[toolWriteResult]) options[toolWriteResult].deleted = trashEntry;
      return state;
    }

    if (action === 'update') {
      const notes = [];
      if (input.kind !== undefined && input.kind !== matter.kind) {
        if (matter.activeWorkRef || matter.status === 'attention' || matter.actionType === 'accept') {
          throw new UserError('关联进行中工单或待处理的事项不能切换类型', 409);
        }
        matter.kind = input.kind;
        matter.targetMilestone = matter.kind === 'inquiry' ? '' : '方案设计';
        notes.push(matter.kind === 'inquiry' ? '改为仅查询' : '改为正式任务');
      }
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
        if (matter.kind === 'task' && ms !== matter.targetMilestone) {
          matter.targetMilestone = ms;
          if (ms) notes.push(`目标完成阶段调整为「${ms}」`);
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
          notes.push(`归入「${nextProjObj?.name || '待归类'}」`);
        }
      }
      if (input.group !== undefined) {
        matter.group = matter.projectId
          ? cleanSingleLine(input.group, LIMITS.maxGroupNameChars, '分组', { required: false })
          : '';
      }
      if (input.status !== undefined) {
        if (!MATTER_STATUSES.includes(input.status)) throw new UserError('事项状态不在可选范围内', 400);
        if (input.status !== matter.status) {
          const prevStatus = matter.status;
          if (input.status === 'done') {
            if (prevStatus === 'cancelled') throw new UserError('这件事已取消，请先重新打开再标为完成', 409);
            assertDepsSatisfied(state, matter);
            matter.doneAt = matter.doneAt || timestamp;
            matter.shortSub = '已完成';
          } else if (prevStatus === 'done') {
            matter.doneAt = null;
          }
          matter.status = input.status;
          if (input.status !== 'attention') {
            matter.actionType = null;
            matter.activeQuestionId = null;
            // Undoing an unconfirmed dispatch must not erase the original request.
            if (prevStatus !== 'active' || !isOpenMatter(matter)) matter.needAction = '';
            matter.options = [];
            matter.acceptanceChecks = [];
          }
          notes.push(`状态调整为「${MATTER_STATUS_LABELS[input.status] || input.status}」`);
        }
      }
      if (input.involvement !== undefined) {
        if (!INVOLVEMENT_MODES.includes(input.involvement)) throw new UserError('协作方式设置不正确', 400);
        if (input.involvement !== matter.involvement || (input.involvement === 'auto'
          && !hasAutonomyGrant(matter, state.projects.find(item => item.id === matter.projectId)))) {
          matter.involvement = input.involvement;
          grantAutonomy(store, matter, state, revision + 1);
          notes.push(input.involvement === 'auto' ? '切换为「自动推进」' : '切换回「重要节点问我」');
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
        ? cleanSingleLine(input.targetGroup, LIMITS.maxGroupNameChars, '分组', { required: false })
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
      pushTimeline(matter, `归入「${nextProjObj?.name || '待归类'}」`, { at: timestamp });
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
        throw new UserError('只有已完成、已取消或已暂停的事项才能恢复到计划', 409);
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
      if (!['attention', 'active', 'blocked', 'plan'].includes(matter.status)) throw new UserError('只有进行中、计划中或待处理的事项才能暂停', 409);
      const reason = input.reason === undefined ? '' : cleanSingleLine(input.reason, LIMITS.maxShortSubChars, '暂停说明', { required: false });
      matter.status = 'paused';
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.shortSub = reason ? `已暂停：${reason}` : '已暂停，可随时恢复';
      pushTimeline(matter, reason ? `用户暂停该事项（${reason}）` : '用户暂停该事项', { at: timestamp });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'resume') {
      if (matter.status !== 'paused') throw new UserError('只有已暂停的事项才能恢复推进', 409);
      matter.status = 'active';
      matter.actionType = null;
      matter.shortSub = matter.activeWorkRef || options.workRef ? '已恢复推进，等待团队接续' : '已恢复，等待安排处理';
      pushTimeline(matter, '用户恢复推进该事项', { at: timestamp });
      matter.updatedAt = timestamp;
      return state;
    }

    if (action === 'record_decision') {
      if (matter.status !== 'attention') throw new UserError('这件事当前不需要你决定或处理', 409);
      if (matter.actionType === 'accept' || isManualAcceptance(matter)) {
        throw new UserError('这件事正在等你验收，请核对结果后选择验收通过或退回修改', 409);
      }
      if ((matter.activeQuestionId || matter.actionType === 'clarify') && !matter.options.length) {
        throw new UserError('团队正在等你回答问题，请到对话中回复', 409);
      }
      if (matter.activeQuestionId && input.optionId === undefined && input.optionIndex === undefined) {
        throw new UserError('团队还在等你回答问题，请选择一个方案或到对话中回复。', 409);
      }
      let chosen = null;
      if (typeof input.optionId === 'string') chosen = matter.options.find(opt => opt.id === input.optionId) || null;
      else if (Number.isSafeInteger(input.optionIndex)) chosen = matter.options[input.optionIndex] || null;
      if (matter.options.length && !chosen) throw new UserError('未找到所选方案，请刷新后重试', 400);
      const label = chosen?.title || (input.reason ? cleanSingleLine(input.reason, LIMITS.maxOptionTitleChars, '确认决定') : '用户确认推进');
      pushDecision(matter, {
        tier: 'L3',
        actorRole: 'user',
        actorName: '用户',
        title: matter.needAction || `确认「${matter.title}」推进方案`,
        situation: matter.needAction || '这件事需要你决定',
        options: (matter.options || []).map(opt => opt.title).filter(Boolean),
        chosen: label,
        rationale: chosen?.desc || (typeof input.reason === 'string' ? input.reason : '用户在事项面板确认采用该方案'),
      }, { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.status = 'active';
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.needAction = '';
      matter.options = [];
      matter.shortSub = `已确认方案：${label}`.slice(0, LIMITS.maxShortSubChars);
      pushTimeline(matter, `用户决定：${label}`, { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.updatedAt = timestamp;
      if (matter.projectId) {
        const proj = state.projects.find(p => p.id === matter.projectId);
        pushProjectLog(proj, `已为「${matter.title}」选择「${label}」`, { at: timestamp });
      }
      return state;
    }

    if (matter.activeQuestionId && (action === 'accept_done' || action === 'accept_advance')) {
      throw new UserError('团队还在等你回答问题，请先到对话中回复。', 409);
    }
    if (action === 'accept_done') {
      if (matter.kind === 'inquiry') throw new UserError('仅查询的事项不需要阶段验收', 409);
      if (!['attention', 'active'].includes(matter.status)) {
        throw new UserError('只有待处理或推进中的事项才能执行验收操作', 409);
      }
      assertDepsSatisfied(state, matter);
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
      if (matter.kind === 'inquiry') throw new UserError('仅查询的事项没有下一验收阶段', 409);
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

    if (action === 'close_early' || action === 'cancel') {
      if (['done', 'cancelled'].includes(matter.status)) {
        throw new UserError('已结束或已取消的事项不能重复完成或取消', 409);
      }
      const closing = action === 'close_early';
      matter.status = closing ? 'done' : 'cancelled';
      matter.doneAt = closing ? timestamp : null;
      matter.actionType = null;
      matter.activeQuestionId = null;
      matter.needAction = '';
      matter.options = [];
      matter.acceptanceChecks = [];
      // Chat submits a stop separately. Only a gateway receipt confirms that request.
      matter.shortSub = closing ? '已提前完成' : '已取消';
      pushTimeline(matter, closing ? '用户确认提前完成' : '用户取消该事项', { at: timestamp, workRef: matter.activeWorkRef || undefined });
      matter.updatedAt = timestamp;
      if (closing && matter.projectId) {
        const proj = state.projects.find(p => p.id === matter.projectId);
        pushProjectLog(proj, `提前完成「${matter.title}」。`, { at: timestamp });
      }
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
  }, saved => {
    const result = options[toolWriteResult];
    if (result && !['delete', 'add_log', 'batch_dispatch'].includes(action)) {
      result.item = pickFields(saved.matters.find(m => m.id === input.id), ['id', 'projectId', 'title', 'status', 'kind']);
    }
  });

  // The write has committed. Consume consent before the asynchronous view read,
  // even if another tool starts or the view fails to load.
  if (authorization) authorization.used = true;
  return readProjectsMattersView(store, options);
}

/** Restore, purge, or empty soft-deleted projects and matters from the persistent trash bin. */
export async function mutateTrash(store, input, options = {}) {
  const allowedKeys = ['revision', 'action', 'trashId'];
  rejectUnknownKeys(input, allowedKeys, '回收站请求格式不正确');
  const { revision, action } = input;
  if (!['restore', 'purge', 'empty'].includes(action)) throw new UserError('不支持的回收站操作', 400);

  await saveWithCas(store, revision, state => {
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
      const restoredId = existingMatterIds.has(entry.matter.id) ? newMatterId(state) : entry.matter.id;
      const restoredProjectId = entry.matter.projectId && validProjectIds.has(entry.matter.projectId) ? entry.matter.projectId : null;
      const restoredProject = restoredProjectId ? state.projects.find(p => p.id === restoredProjectId) : null;
      const restoredGroup = restoredProject && restoredProject.groups.includes(entry.matter.group) ? entry.matter.group : '';
      const restoredMatter = normalizeStoredMatter({
        ...entry.matter,
        suppressedWorkRefs: entry.suppressedWorkRefs,
        id: restoredId,
        projectId: restoredProjectId,
        group: restoredGroup,
        depIds: (entry.matter.depIds || []).filter(id => id !== restoredId && existingMatterIds.has(id)),
        updatedAt: timestamp,
      }, validProjectIds);
      recheckTrashedRelease(restoredMatter, restoredProject, entry.releaseScope);
      const owners = restoredMatter.activeWorkRef
        ? state.matters.filter(peer => peer.activeWorkRef === restoredMatter.activeWorkRef)
        : [];
      if (owners.some(peer => !entry.sharedWorkMatterIds?.includes(peer.id) || !inConversation(peer, restoredMatter.conversationId)
        || state.trash.some(other => other.kind === 'matter' && other.matter.id === peer.id))) {
        throw new UserError('关联工单已被其他事项使用，请核对工单归属后再还原。原事项仍在回收站。', 409);
      }
      if (restoredId !== entry.matter.id) {
        for (const other of state.trash) {
          if (other.kind !== 'matter' || !other.sharedWorkMatterIds?.includes(entry.matter.id)
            || other.matter.activeWorkRef !== restoredMatter.activeWorkRef || !inConversation(other.matter, restoredMatter.conversationId)) continue;
          other.sharedWorkMatterIds = other.sharedWorkMatterIds.map(id => id === entry.matter.id ? restoredId : id);
        }
      }
      const restoredText = owners.length ? '从回收站还原该事项，保留原来共用的任务' : '从回收站还原该事项';
      pushTimeline(restoredMatter, restoredText, { at: timestamp, workRef: restoredMatter.activeWorkRef || undefined });
      state.matters.unshift(restoredMatter);
      if (options[toolWriteResult]) options[toolWriteResult].restored = { kind: 'matter', id: restoredMatter.id, title: restoredMatter.title };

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
    if (options[toolWriteResult]) options[toolWriteResult].restored = { kind: 'project', id: restoredProject.id, name: restoredProject.name };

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
  }, undefined, options);

  return readProjectsMattersView(store, options);
}

/** Format compact project & matter digest plus structured `jarvis-matter` output protocol for root Jarvis turns only. */
export function formatProjectsMattersForPrompt(store, { kind = 'user', canReadProjects = false, canWriteProjects = false, autoAutonomyMatter = null, delivery, attest } = {}) {
  const { state, revision } = readNormalized(store);
  const background = kind === 'background';
  const batchRefs = new Set(delivery?.events?.map(event => event?.workRef).filter(Boolean));
  const relevant = background ? state.matters.filter(m => delivery
    ? m.conversationId === delivery.conversationId && m.workRefs.some(ref => batchRefs.has(ref))
    : m.id === autoAutonomyMatter?.id) : [];
  const projectIds = new Set(relevant.map(m => m.projectId));
  const projects = background ? state.projects.filter(p => projectIds.has(p.id)) : state.projects;
  const projectMap = new Map(state.projects.map(p => [p.id, p]));
  const openMatters = background ? relevant : state.matters.filter(m => ['attention', 'active', 'blocked', 'paused'].includes(m.status)).slice(0, 30);
  if (background && delivery && autoAutonomyMatter) {
    const only = relevant.length === 1 && relevant[0];
    const project = only && projectMap.get(only.projectId);
    if (only && only.id === autoAutonomyMatter.id && (!only.projectId || project) && hasAutonomyGrant(only, project)
        && only.autonomyGrant.scopeHash === autoAutonomyMatter.autonomyGrant?.scopeHash
        && [only.scope, only.targetMilestone, only.acceptanceCriteria].every(value => value?.trim())) {
      attest?.({ matterId: only.id, revision, grantId: only.autonomyGrant.id, scopeHash: only.autonomyGrant.scopeHash });
    } else autoAutonomyMatter = null;
  }
  const planCount = state.matters.filter(m => m.status === 'plan').length;
  const ideaCount = state.matters.filter(m => m.status === 'idea').length;
  const unassignedCount = state.matters.filter(m => !m.projectId && !['done', 'cancelled'].includes(m.status)).length;
  const trashCount = state.trash.length;

  const projectLines = projects.length
    ? projects.map(p => {
      if (background) return JSON.stringify({ id: p.id, name: p.name, mode: p.mode, defaultOrgId: p.defaultOrgId,
        goal: p.goal, guardrails: p.guardrails });
      const modeTag = p.mode === 'external' ? '手动跟进' : (p.defaultOrgId ? `默认负责部门: ${p.defaultOrgId}` : 'SuperJarvis');
      const goalPart = p.goal ? `｜目标: ${p.goal.slice(0, 100)}` : '';
      const guardPart = p.guardrails ? `｜长期注意事项: ${p.guardrails.slice(0, 120)}` : '';
      return `- [${p.id}] ${p.name}（${modeTag}）${goalPart}${guardPart}`;
    }).join('\n')
    : '（暂无已建项目，需要时可归为待归类 null）';

  const matterLines = openMatters.length
    ? openMatters.map(m => {
      if (background) return JSON.stringify({ id: m.id, kind: m.kind, title: m.title, projectId: m.projectId, revision,
        status: m.status, actionType: m.actionType, involvement: m.involvement, scope: m.scope,
        targetMilestone: m.targetMilestone, acceptanceCriteria: m.acceptanceCriteria,
        workRefs: m.workRefs.filter(ref => batchRefs.has(ref)) });
      const pName = m.projectId ? (projectMap.get(m.projectId)?.name || m.projectId) : '待归类';
      const refs = m.workRefs.length ? `｜工单: ${m.workRefs.join(',')}` : '';
      const stage = m.kind === 'inquiry' ? '仅查询' : `阶段: ${m.targetMilestone || '未设定'}`;
      return `- [${m.id}] (${pName}) ${m.title}｜状态: ${m.status}${m.actionType ? '/' + m.actionType : ''}｜协作方式: ${m.involvement}｜${stage}${refs}`;
    }).join('\n')
    : '（当前无进行中或待处理事项）';

  const extraDigest = kind !== 'background' && (planCount || ideaCount || unassignedCount || trashCount)
    ? `补充概览：另有待推进计划 ${planCount} 项、备忘与想法 ${ideaCount} 项、待归类开放事项 ${unassignedCount} 项、回收站可还原 ${trashCount} 项。`
    : '';

  const autonomyHeader = background && autoAutonomyMatter
    ? `- 【自动推进（由集团贾维斯在 L2 授权范围内决定并继续处理）已激活｜事项 ${autoAutonomyMatter.id}｜授权终点：${autoAutonomyMatter.targetMilestone || '当前阶段'}｜剩余自动续推额度：${Math.max(0, LIMITS.maxAutoContinuePerMatter - (autoAutonomyMatter.autoContinueCount || 0))} 次】：`
    : undefined;
  return projectInstructions({ background, projectLines, matterLines, extraDigest, autonomyHeader, canReadProjects, canWriteProjects });
}

// The filter only recognizes shipped instructions. Project data, replies,
// authorization, budgets and user text must never become trusted wording.
export function fixedProjectInstructions() {
  return [
    projectInstructions({ background:false, canReadProjects:true, canWriteProjects:true }),
    projectInstructions({ background:true, autonomyHeader:'' }),
  ].join('\n');
}

function projectInstructions({ background, projectLines, matterLines, extraDigest, autonomyHeader, canReadProjects, canWriteProjects }) {
  const backgroundRules = background
    ? [
      '当前为后台反馈轮次约束：',
      '- kind="inquiry" 表示仅查询，直接转达答复即可，收到最终结果后系统自动结束该事项，无需申请阶段验收。仍有问题或阻塞时请明确标为 attention 或 blocked。',
      '- 绝不可将 status 设为 done 或 cancelled；若团队已真正完成并验证了该事项设定的 targetMilestone（「更新生产」须分开记录已部署的版本、服务检查与功能实测），请将 status 设为 "attention"、actionType 设为 "accept"，并在 acceptanceChecks 列出 1–5 条实测交付要点供用户验收。',
      '- 界面功能需按真实用户路径核对。注明目标版本和环境、普通用户角色与数据前提，从正常起点找到可见入口，实际操作、刷新读回并检查下游展示，附可复核的截图或测试记录。接口调用、直接改状态、静态资源一致和健康检查均不能证明入口可用。缺证据时在授权范围内继续核验或明确报告阻塞，不得宣称全流程通过。禁止为验证擅自写入生产数据。',
      '- 仅当本批当前工单的最终结果有独立的「生产实测 」单行 JSON 记录，包含 version、role、entry、action、observed、evidence，且没有未答问题、失败或继续交办时，才可提交「更新生产」验收。只引用本单记录，缺失时先要求负责部门补测。',
      '- 批量事项分别按原要求和实测结论核对。每条生产实测记录需同时给出对应的 matterId，某一条达标不能代表整批达标。',
      '- 按当前事项逐项核对团队交付的版本和实测证据。安排了自动检查的事项还须全部检查通过。符合要求后，用日常用语说明结果和剩余限制，请用户确认验收。缺少证据、未测、失败和冲突都要如实说明，不能用自填检查表代替实测。',
      '- 绝不可修改 matter.involvement 或项目配置；只能操作本次后台反馈关联的事项与真实 workRef。',
      ...(autonomyHeader !== undefined ? [
        autonomyHeader,
        '  1) 若当前尚未达成 targetMilestone，且后台部门抛出了问题（question）：先调用 jarvis_work_query(get) 查清问题与项目规则和事项范围；凡属授权范围内、不突破安全限制、无不可逆破坏风险的跨模块/范围/方案确认，直接由你（集团贾维斯）调用 jarvis_work_submit(operation="answer") 代用户作出明确决定并回复，保持 status="active"，并在 jarvis-matter 的 decisions 数组中记录本次 L2 决策（actorRole="root", actorName="集团贾维斯", title, situation, options, chosen, rationale）。',
        '  2) 若当前尚未达成 targetMilestone，且收到阻塞/超时/中断/阶段完结反馈：先调用 jarvis_work_query(get) 核对 canSubmit 与已有成果：若 canSubmit === true（原工单仍存活且集团 Router 仍在自动复核/可接收指令），严禁调用 operation="new"，也不要让用户手动回复重发——若需补充恢复或衔接指令，直接调用 jarvis_work_submit(operation="append", targetToken=...) 追加说明并保持 status="active"；仅当 canSubmit === false（原工单已终态结束为 stopped/rejected/dropped/completed 且未达 targetMilestone）时，才调用 jarvis_work_submit(operation="new") 发起续接新单继承已核验成果，保持 status="active"，并在 decisions 中记录本次 L2 决策。',
        '  3) 若后台报告中含有子部门/研发管理部的自主决策，一并整理进 decisions（tier="L1", actorRole="department"|"management", actorName 填实际部门名）供用户事后回看。',
        '  4) 仅当触碰项目安全限制、超出 targetMilestone 授权范围、存在高风险破坏性变更，或 targetMilestone 已全部达成待用户最终验收时，才将 status 设为 "attention" 请求用户介入。',
      ] : []),
    ].join('\n')
    : [
      '前台对话规则：',
      '- 进度询问与团队报告不能替用户确认验收。不要在事项指令中填写 done 或 cancelled。用户明确要求结束指定事项时使用项目管理工具，验收使用事项上的确认操作。',
      '- 交办界面功能时，把真实用户路径写进事项验收标准和交办要求，列明用户角色、数据前提、正常起点、可见入口、操作、刷新读回与下游结果，要求测试和审核部门记录同一版本的独立实测证据。',
      '- 纯闲聊、普通咨询、无需交办的进度查询或只读调研时，不要输出 ```jarvis-matter``` 代码块，也不要新建事项。',
      '- 调用 jarvis_work_submit 时，operation: "new" 的普通交办请在顶层填写 matterTitle（8–25 字，概括目标，避免照抄口语），明确归属时从项目列表填写 projectId。仅查询、查进度或核对现状填 workKind: "inquiry"，不设阶段；开发、修复或交付填 "task"。新建事项指令的 kind 与 workKind 一致。',
      '- 当且仅当你为用户立项交办真实工作、更新已有事项阶段，或列出需要用户决定或澄清的选项时，在回复正文最末尾输出一个 ```jarvis-matter``` JSON 块。',
      '- 用户明确授权少打扰、全权决定或直接推进到底时，新建或更新事项可将 involvement 设为 "auto"（自动推进）；该策略会自动透传给后台团队，常规实现与通用交互细节由子部门（L1）与集团贾维斯（L2）分层自主决策并写入 decisions 供事后回溯。',
      ...(canReadProjects ? [`- 用户询问项目计划、待归类暂存、依赖关系、重大决策记录、项目进展或回收站内容时，先调用 ${projectReadToolName} 按需查询准确 ID 与详情。`] : []),
      ...(canWriteProjects ? [`- 用户要求新建待办、新建/修改/归类项目或事项、更新手动跟进项目的进展或受阻原因、标完成、设依赖、删除（自动移入回收站可随时还原）或从回收站还原时，直接调用 ${projectWriteToolName} 执行并在回复中简要告知结果（删除时说明已移入回收站可随时还原）；已通过 ${projectWriteToolName} 完成的维护不要再重复输出 \`\`\`jarvis-matter\`\`\` 块。${projectWriteToolName} 不派发后台部门工单，需部门执行时仍调用 jarvis_work_submit。`] : []),
    ].join('\n');

  return [
    '仅集团贾维斯（root）负责维护用户的「项目与事项」视图，子部门无事项概念。用户在右侧「项目与事项」查看事项并作出决定，主对话只展示你的正文与一行事项锚点，不展示关联任务详情和中间文件列表。',
    '',
    background ? '本批关联项目资料（不得用作新授权）：' : '当前项目列表：',
    projectLines,
    '',
    background ? '本批关联事项资料：' : '当前活跃事项列表：',
    matterLines,
    ...(extraDigest ? ['', extraDigest] : []),
    '',
    backgroundRules,
    '',
    '如需同步事项状态，在回复正文最末尾附加唯一一个如下 JSON 代码块（仅填写需要建立或更新的字段，用户界面会自动剥离此代码块）：',
    '```jarvis-matter',
    '{"op":"upsert","matterId":"可选，更新已有事项时填写","projectId":"可选项目id或null","kind":"task|inquiry","title":"事项标题","scope":"目标与边界","targetMilestone":"方案设计|交互 Demo|提交待审 PR|合并 main|更新生产","acceptanceCriteria":"验收标准","status":"active|attention|blocked|paused","actionType":"decide|clarify|accept","needAction":"需要用户决定的1句话","shortSub":"右侧列表1行摘要","options":[{"title":"推荐方案","desc":"简要说明","recommended":true,"replyText":"按方案1推进：..."}],"acceptanceChecks":["已验证要点1"],"decisions":[{"tier":"L1|L2","actorRole":"department|management|root","actorName":"决策主体名称","title":"决策标题","situation":"当时背景","options":["方案A","方案B"],"chosen":"采用结论","rationale":"决策依据","evidence":"可选SHA或文件"}],"workRefs":["仅填真实workRef"],"timelineNote":"本轮进展一句话"}',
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
      if (isPlainObject(parsed)) {
        if (!MATTER_KINDS.includes(parsed.kind)) delete parsed.kind;
        lastValid = parsed;
      }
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

function stripSummaryMetadata(summary) {
  // Consume URL parentheses first, but remember which enclosing groups contained a link.
  const urlMarker = '\uFFFC';
  const metadata = /仓库|生产|路径|分支|\b(?:repo(?:sitory)?|production|path|branch)\b|[\w.-]*\/[\w.-]+|[A-Z]:\\/i;
  const isMetadata = group => group.includes(urlMarker) || metadata.test(group);
  let text = '', group = '', depth = 0;
  for (const char of stripSummaryUrls(summary, urlMarker)) {
    if (char === '(' || char === '（') depth++;
    if (!depth) {
      text += char === urlMarker ? ' ' : char;
      continue;
    }
    group += char;
    if ((char === ')' || char === '）') && --depth === 0) {
      text += isMetadata(group) ? ' ' : group;
      group = '';
    }
  }
  return text + (isMetadata(group) ? '' : group);
}

function stripSummaryUrls(text, replacement = ' ') {
  const scheme = /https?:\/\//gi;
  let output = '', cursor = 0, match;
  while ((match = scheme.exec(text))) {
    const quoted = text[match.index - 1] === "'";
    output += text.slice(cursor, quoted ? match.index - 1 : match.index) + replacement;
    let depth = 0;
    for (cursor = scheme.lastIndex; cursor < text.length; cursor++) {
      const char = text[cursor];
      if (/[\s，。；：、！？）】》"<>]/u.test(char) || (char === '!' && text.charCodeAt(cursor + 1) > 127)) break;
      if (char === "'" && (quoted || cursor + 1 === text.length || /\s/u.test(text[cursor + 1]))) break;
      if (char === ')' && !depth) break;
      if (char === '(') depth++;
      if (char === ')') depth--;
    }
    if (quoted && text[cursor] === "'") cursor++;
    scheme.lastIndex = cursor;
  }
  return output + text.slice(cursor);
}

function deriveTitleFromSummary(summary) {
  if (typeof summary !== 'string') return '';
  const cleaned = singleLineTitle(stripSummaryMetadata(summary))
    .replace(/^[，。；：、！？,.!?;:\s]+/u, '')
    .replace(/\s+([，。；：、！？!?)）】》])/gu, '$1')
    .replace(/^1(?:[)）、]|\.(?!\d))\s*/u, '');
  const [lead] = cleaned.split(/(?<![a-z0-9])1(?:[)）、]|\.(?!\d))|[：:；;。]/iu, 1);
  const title = Array.from(lead.trim()).length >= 6 ? lead.trim() : cleaned;
  return truncateTitle(title, 40).replace(/[\s，,、。.!！?？：:；;…\/（(—-]+$/u, '');
}

function inferProjectId(projects, summary) {
  if (typeof summary !== 'string' || !summary) return null;
  const text = stripSummaryUrls(summary).toLowerCase();
  const word = value => {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?<![a-z0-9_/-])' + escaped + '(?![a-z0-9_/-])').test(text);
  };
  const matches = projects.filter(({ id, name }) => {
    const label = name.toLowerCase();
    return (/^[\x00-\x7f]+$/.test(name) ? word(label) : text.includes(label)) || (id.length >= 3 && word(id));
  });
  return matches.length === 1 ? matches[0].id : null;
}

function initialMatterKind(directive, receipt, owner) {
  if (MILESTONES.includes(directive?.targetMilestone) || receipt?.workKind === 'task') return 'task';
  if (receipt?.targetMilestone && (owner?.kind === 'inquiry' || isWorkRef(receipt.predecessorWorkRef))) return 'task';
  if (directive?.kind) return directive.kind;
  if (MATTER_KINDS.includes(receipt?.workKind)) return receipt.workKind;
  return inferKindFromSummary(receipt?.summary);
}

const INQUIRY_MARKER = /(?:只做)?只读(?:询问|查询)|只查不改|仅(?:询问|查询|核实|核对)/u;
const INQUIRY_LABEL = new RegExp('(?:' + INQUIRY_MARKER.source + ')\\s*(?:权限|角色|策略|配置|模式|账号|开关)', 'u');

function inferKindFromSummary(summary) {
  const excludedPrefix = /(?:不是|不要|并非|不仅|不止|除了|撤销|取消|收回|移除|冻结|禁用|授予|分配|开通|关闭|开启|不|别|勿|非|无)\s*(?:只读|只做只读|仅询问|仅查询|仅核实|仅核对|只查不改)/u;
  if (typeof summary !== 'string' || !INQUIRY_MARKER.test(summary)
    || excludedPrefix.test(summary) || INQUIRY_LABEL.test(summary)) return 'task';
  const mutation = /撤销|取消.{0,8}权限|收回|冻结|封禁|授予|授权变更|还要|关闭|停止|切换|禁用|写入|恢复写入|启用|开启|停服|发布\s*v?\d|删除|清空|清理|重置|回滚|重启|迁移|升级|修复|修\s*bug|缺陷|改码|改代码|修改|重构|开发|实现|合并|部署|上线|发布新|发布到|\bPR\b|新建|新增功能|编写|变更|改动/i;
  // 发布情况 and 发布清单 describe existing releases. Only a release instruction implies delivery.
  const release = /(?:执行|进行|立即|再|并)\s*发布|发布生产|(?:^|[，,。；;\s])发布(?=$|[，,。；;\s])/;
  return mutation.test(summary) || release.test(summary) ? 'task' : 'inquiry';
}

function initialMatterDetails(projects, directive, projectTag, receipt, userText) {
  let projectId = directive?.projectId;
  if (projectId === undefined) {
    projectId = projectTag ? projectTag.projectId : receipt?.projectId || inferProjectId(projects, receipt?.summary);
  }
  const directed = singleLineTitle(directive?.title);
  const explicit = directed || singleLineTitle(receipt?.matterTitle);
  const derived = explicit ? '' : deriveTitleFromSummary(receipt?.summary);
  return {
    projectId: projects.some(p => p.id === projectId) ? projectId : null,
    title: explicit || derived || deriveTitleFromUser(userText),
    // Never bind an existing matter by just a shared prefix or an extracted clause.
    matchTitle: !directed && receipt?.matterTitleTruncated ? ''
      : (explicit || singleLineTitle(derived ? receipt.summary : userText)).toLowerCase(),
  };
}

function deriveTitleFromUser(userText) {
  const cleaned = truncateTitle(singleLineTitle(userText), 60);
  return cleaned || '新交办事项';
}

function inConversation(matter, conversationId) {
  return !conversationId || !matter.conversationId || matter.conversationId === conversationId;
}

function isOpenMatter(matter) {
  return !['done', 'cancelled'].includes(matter.status);
}

function activateMatter(matter, shortSub) {
  matter.status = 'active';
  matter.doneAt = null;
  clearMatterAction(matter);
  matter.shortSub = shortSub;
}

function clearMatterAction(matter) {
  matter.actionType = null;
  matter.activeQuestionId = null;
  matter.needAction = '';
  matter.options = [];
  matter.acceptanceChecks = [];
}

// An inquiry may be about a past failure. Only structured signals describe this delivery's outcome.
function adverseInquiryEvent(event) {
  if (event.kind === 'failure') return true;
  if (event.kind === 'receipt' && typeof event.semanticKey === 'string'
    && (event.semanticKey.endsWith(':receipt:cancelled') || event.semanticKey.endsWith(':receipt:cancelling'))) return true;
  if ((event.kind === 'result' || event.kind === 'message') && (event.passed === false
    || ['failed', 'blocked', 'cancelled', 'stopped', 'error', 'untested', 'incomplete'].includes(event.outcome))) return true;
  if (event.verification !== undefined && event.verification?.outcome !== 'passed') return true;
  return event.verifications !== undefined && (!Array.isArray(event.verifications)
    || event.verifications.some(check => check?.outcome !== 'passed'));
}

function pendingQuestionFor(prior, workRef, events, refs, receipts) {
  if (!workRef) return prior.activeQuestionId ? { id: prior.activeQuestionId, incoming: false } : undefined;
  const answered = id => id && (receipts.some(r => r.workRef === workRef && r.operation === 'answer' && r.questionId === id)
    || refs.some(r => r.workRef === workRef && r.inactive && r.questionId === id));
  const questions = events.filter(e => e?.kind === 'question' && e.workRef === workRef && inConversation(prior, e.conversationId));
  const ids = [...refs.filter(r => r.workRef === workRef).map(r => r.questionId),
    ...questions.map(e => e.attentionId ?? e.questionId)].filter(id => id && !answered(id));
  // Gateway deliveries are ordered. Replaying the same batch must not revive an older question.
  const id = ids.at(-1);
  if (id) {
    const event = questions.find(e => (e.attentionId ?? e.questionId) === id);
    return { id, text: event?.text, incoming: true };
  }
  if (prior.activeWorkRef === workRef && prior.activeQuestionId && !answered(prior.activeQuestionId)) {
    return { id: prior.activeQuestionId, incoming: false };
  }
  const unlabelled = questions.find(e => !e.attentionId && !e.questionId);
  if (unlabelled && prior.kind === 'inquiry') return { text: unlabelled.text, incoming: true };
}

function applyPendingQuestion(matter, prior, question, directive, cleanedText, timestamp) {
  const same = question.id && question.id === prior.activeQuestionId;
  const fresh = question.incoming && (!directive?.matterId || directive.matterId === matter.id);
  const choices = fresh && directive?.options !== undefined
    ? normalizeOptions(directive.options, { truncate: true }) : same ? prior.options : [];
  const text = question.text || (fresh && directive?.actionType !== 'accept' && directive?.needAction)
    || (same && prior.needAction) || (fresh && !directive && cleanedText);
  matter.status = 'attention';
  matter.activeQuestionId = question.id || null;
  matter.options = choices;
  matter.actionType = choices.length && (fresh ? directive?.actionType : prior.actionType) === 'decide' ? 'decide' : 'clarify';
  matter.acceptanceChecks = [];
  matter.needAction = firstMeaningfulLine(text || '') || '团队正在等你回答问题，请到对话中回复。';
  matter.shortSub = `待你确认：${matter.needAction}`.slice(0, LIMITS.maxShortSubChars);
  if (question.incoming) pushTimeline(matter, `收到待答问题（${matter.activeWorkRef}）：${matter.needAction}`,
    { at: timestamp, wait: true, workRef: matter.activeWorkRef });
}

function reconcileInquiry(state, matter, prior, { events, directive, hold, cleanedText, timestamp }) {
  const { activeWorkRef: workRef } = prior;
  if (!workRef || matter.activeWorkRef !== workRef) return false;
  const current = events.filter(e => e?.workRef === workRef && inConversation(matter, e.conversationId));
  const result = current.find(e => e.kind === 'result' && typeof e.text === 'string' && e.text.trim());
  if (!result || !['active', 'blocked'].includes(prior.status) || hold || current.some(adverseInquiryEvent)) return false;
  const unmet = unmetDependency(state, matter);
  if (unmet) {
    matter.status = 'blocked';
    matter.shortSub = `后台已答复，等待前置「${unmet.title}」完成`;
    pushTimeline(matter, matter.shortSub, { at: timestamp, workRef });
    return true;
  }
  matter.status = 'done';
  matter.doneAt = timestamp;
  clearMatterAction(matter);
  matter.shortSub = firstMeaningfulLine(directive?.shortSub || cleanedText || result.text, LIMITS.maxShortSubChars)
    || '已收到答复，查询已自动结束';
  pushTimeline(matter, '已收到答复，仅查询的事项已自动结束', { at: timestamp, workRef });
  return true;
}

function logWorkControl(matter, receipt, at) {
  const action = receipt.operation === 'append' ? '已向后台工单追加说明' : '已发起停止工单请求';
  pushTimeline(matter, `${action}（${receipt.workRef}）`, { at, workRef: receipt.workRef });
}

function acceptedReceipt(receipt) {
  return isWorkRef(receipt?.workRef) &&
    (receipt.status === undefined || ['queued', 'replayed', 'resumed'].includes(receipt.status));
}

// Choose one source of membership. A model hint cannot extend a host scope or a user's selection.
function dispatchSelection(receipt, tags, directive) {
  const scoped = Array.isArray(receipt.requirementScopes) && receipt.requirementScopes.length;
  const selected = tags.filter(tag => tag?.kind === 'matter');
  const directed = !scoped && !receipt.matterId && !selected.length && directive?.op !== 'none' && Array.isArray(directive?.matterIds);
  const rows = scoped ? receipt.requirementScopes : receipt.matterId ? [receipt]
    : directed ? directive.matterIds.map(matterId => ({ matterId })) : selected;
  const projects = tags.filter(tag => tag?.kind === 'project').map(tag => tag.projectId);
  if (directed) {
    if (receipt.projectId !== undefined) projects.push(receipt.projectId);
    if (directive.projectId !== undefined) projects.push(directive.projectId);
  }
  return { ids: rows.map(row => row?.matterId), scoped, directed, selected, projects };
}

function originalMatter(matter, receipt, turn, original) {
  const prior = original?.matters?.find(item => item.id === matter.id);
  if (prior?.createdAt && prior.createdAt !== matter.createdAt) return false;
  return !(Date.parse(matter.createdAt) > Date.parse(receipt.receivedAt ?? turn?.createdAt));
}

function dispatchTargets(state, receipt, selection, directive, conversationId, selectedWorkRef, turn, recovering = false) {
  const { ids, scoped, directed, selected, projects } = selection;
  if (!ids.length) return;
  if (ids.length > LIMITS.maxBatchIds || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !MATTER_ID_PATTERN.test(id))) return [];
  const group = ids.map(id => state.matters.find(m => m.id === id));
  const original = turn?.id && state.turnEndScopes?.find(row => row.turnId === turn.id);
  // The assistant can suggest a list for a fresh dispatch, but it cannot
  // reassign existing work or override the project's recorded selection.
  if (directed && group.some(m => !m || !isOpenMatter(m) || m.activeWorkRef || m.status === 'attention' ||
      m.status === 'paused' || !originalMatter(m, receipt, turn, original) ||
      (m.conversationId && m.conversationId !== conversationId))) return [];
  const members = group.filter(m => m && originalMatter(m, receipt, turn, original) && (isOpenMatter(m) || selection.rework) &&
    (!m.conversationId || m.conversationId === conversationId));
  // Existing explicit cross-project selections remain valid. A list supplied
  // only by the assistant or by unaccompanied scopes must name one project.
  const allSelected = ids.every(id => selected.some(tag => tag.matterId === id));
  if (members.some(m => (!allSelected && m.projectId !== members[0].projectId) || projects.some(id => m.projectId !== id) ||
      selected.some(tag => tag.matterId === m.id && tag.projectId && tag.projectId !== m.projectId))) return [];
  const predecessor = isWorkRef(receipt.predecessorWorkRef) ? receipt.predecessorWorkRef : selectedWorkRef;
  return members.filter(m => {
    if (m.kind === 'inquiry' && initialMatterKind(directive, receipt, m) === 'task') return false;
    if (recovering && m.status === 'paused') return false;
    if (receipt.operation === 'append') return selection.rework && m.activeWorkRef === receipt.workRef;
    if (!m.activeWorkRef || m.activeWorkRef === predecessor) return true;
    if (predecessor && !scoped) return false;
    // A late notification must not switch a matter back from a newer order.
    if (recovering) {
      const prior = original?.matters?.find(row => row.id === m.id);
      if (prior) return prior.activeWorkRef === m.activeWorkRef;
      const binding = m.timeline.find(item => item.workRef === m.activeWorkRef);
      // A rework revision includes the original evidence. If an older
      // receipt lacks the predecessor, match it only to that same submission.
      if (selection.rework && digestPattern.test(receipt.requirementsRevision) && m.lastSubmission?.workRef === m.activeWorkRef)
        return !(Date.parse(binding?.at) > Date.parse(receipt.receivedAt ?? turn.createdAt));
      return Date.parse(binding?.at) < Date.parse(receipt.receivedAt);
    }
    return true;
  });
}

function bindDispatch(matter, receipt, projects, conversationId, at, rework) {
  const { workRef } = receipt;
  const prior = rework && structuredClone(matter);
  matter.workRefs = normalizeWorkRefs([workRef, ...matter.workRefs]);
  matter.activeWorkRef = workRef;
  if (conversationId) matter.conversationId ||= conversationId;
  if (receipt.operation === 'append') logWorkControl(matter, receipt, at);
  else {
    activateMatter(matter, `已交给团队处理（${workRef}）`);
    pushTimeline(matter, matter.shortSub, { at, workRef });
  }
  if (rework) applyRework(matter, prior, rework, at);
  trackVerification(matter, [], [receipt], projects);
  recheckSubmission(matter, projects);
  matter.updatedAt = at;
}

function suppressedDispatch(state, ref, conversationId) {
  return state.trash.some(entry => entry.kind === 'matter' && inConversation(entry.matter, conversationId) &&
    (entry.matter.workRefs.includes(ref) || entry.suppressedWorkRefs?.includes(ref))) ||
    state.matters.some(m => inConversation(m, conversationId) && m.suppressedWorkRefs?.includes(ref));
}

function rememberDeletedTargets(projection, selection, receipt, conversationId) {
  if (receipt.operation !== 'new' || selection.directed) return;
  for (const entry of projection.state.trash) {
    if (entry.kind !== 'matter' || !inConversation(entry.matter, conversationId) ||
        !selection.ids.includes(entry.matter.id) || entry.suppressedWorkRefs?.includes(receipt.workRef)) continue;
    entry.suppressedWorkRefs = normalizeWorkRefs([receipt.workRef, ...(entry.suppressedWorkRefs ?? [])], LIMITS.maxSuppressedWorkRefs);
    projection.changed = true;
  }
}

// One snapshot and one save for the entire delivery, even when several orders
// share members. A conflict discards every derived decision before trying again.
function commitProjection(store, apply) {
  for (let attempt = 1; ; attempt++) {
    try {
      return store.atomic(() => {
        const projection = { ...readNormalized(store), store, changed: false };
        const result = apply(projection);
        if (projection.changed) store.save(PROJECTS_MATTERS_SETTING_ID, projection.revision, projection.state);
        if (projection.ended) projection.ended.used = true;
        return result;
      });
    } catch (error) {
      if (error?.status !== 409 || attempt >= 3) throw error;
    }
  }
}

export function recoverMatterDispatch(store, turn) {
  if (!turn?.gatewayReceipts?.length) return false;
  return commitProjection(store, projection => recoverDispatch(projection, turn));
}

// Finish linking acknowledged orders before removing their original messages.
// Keep the work bindings and requirements, never a second copy of the chat.
export function preserveMatterDispatches(store, conversationId) {
  return commitProjection(store, projection => {
    for (const turn of store.turns()) {
      if (turn.conversationId === conversationId && turn.gatewayReceipts?.length && !turn.matterId) {
        recoverDispatch(projection, turn);
      }
    }
  });
}

// Rebuild the same rework revision the gateway authorized before the timeout.
// A receipt on an already-bound order must match that revision exactly so a
// later restart cannot reopen a fresh report using an earlier append.
function recoveredRework(state, turn, receipt, selection) {
  const { ids, selected } = selection;
  if (ids.length !== 1 || !reworkReason(turn.user)) return;
  if (selected.length > 1 || selected.length && selected[0].matterId !== ids[0]) return false;
  const matter = state.matters.find(item => item.id === ids[0]);
  const project = state.projects.find(item => item.id === matter?.projectId);
  const request = reworkRequest(matter, turn.user, project);
  if (!request) return;
  const revision = receipt.requirementScopes?.[0]?.requirementsRevision ?? receipt.requirementsRevision;
  if (!revision) return receipt.operation === 'new' && selected.length === 1 ? request : false;
  const next = { ...matter, requirementsEpoch: request.revision, rework: request };
  return matterRequirements(next, project)?.requirementsRevision === revision ? request : false;
}

// Replay only the committed dispatch. A partial reply cannot authorize edits, decisions or a new grant.
function recoverDispatch(projection, turn) {
  const { state } = projection;
  if (turn?.source !== 'user' || !turn.conversationId || !Array.isArray(turn.gatewayReceipts)) return false;
  const receipts = turn.gatewayReceipts.filter(acceptedReceipt);
  if (receipts.length === 1 && receipts[0].operation === 'answer') {
    return applySharedAnswer(projection, receipts[0], turn.user, turn.conversationId);
  }
  if (receipts.length !== 1 || !['new', 'append'].includes(receipts[0].operation)) return false;
  const [receipt] = receipts;
  const { workRef } = receipt;
  const tags = Array.isArray(turn.contextTags) ? turn.contextTags : [];
  if (receipt.operation === 'new' && (state.matters.some(m => m.workRefs.includes(workRef)) ||
      suppressedDispatch(state, workRef, turn.conversationId))) return true;
  const selection = dispatchSelection(receipt, tags);
  selection.rework = recoveredRework(state, turn, receipt, selection);
  // A stale or mismatched rework must never fall through as a fresh order.
  if (selection.rework === false) return true;
  if (receipt.operation === 'append' && !selection.rework) return false;
  const group = dispatchTargets(state, receipt, selection, null, turn.conversationId, turn.selectedWorkRef, turn, true);
  if (!group) return false;
  // A member may have been deleted between the commit and this first notification.
  // Keep the late reference suppressed even if the user later restores that member.
  rememberDeletedTargets(projection, selection, receipt, turn.conversationId);
  if (group.length) {
    const at = nowIso();
    for (const m of group) bindDispatch(m, receipt, state.projects, turn.conversationId, at, selection.rework);
    projection.changed = true;
  }
  return true;
}

// A command can survive a disconnect before its receipt reaches the user turn.
// Restore the verified receipt on that turn only. The normal projection below
// still decides which members are eligible and applies the delivery once.
export function restoreMatterReceipts(store, { events, conversationId }, readDispatch) {
  if (!conversationId) return;
  const refs = new Set(events.filter(event => isWorkRef(event?.workRef) && inConversation(event, conversationId))
    .map(event => event.workRef));
  if (!refs.size) return;
  return store.atomic(() => {
    const { state } = readNormalized(store);
    const recovered = new Map();
    for (const ref of refs) {
      if (store.mattersForWork?.(ref, conversationId).length ||
          state.matters.some(m => m.workRefs.includes(ref)) || suppressedDispatch(state, ref, conversationId) ||
          originalDispatch(store, ref, conversationId)) continue;
      const turn = readDispatch(ref);
      if (!turn || !dispatchSelection(turn.gatewayReceipts[0], turn.contextTags ?? []).ids.length) continue;
      // Never recreate a cleared chat message. A verified command can still
      // identify its original selection for this delivery and any later retry.
      if (turn.fromCommand) recovered.set(ref, turn);
      else store.updateTurn(turn);
    }
    return recovered;
  });
}

function originalDispatch(store, workRef, conversationId) {
  if (!conversationId) return;
  // Only the original successful new command can establish ownership. Replies, later
  // controls, selected references and the notification's own tags never qualify.
  const rows = store.db.prepare(`SELECT t.value FROM turns t, json_each(t.value, '$.gatewayReceipts') r
    WHERE instr(t.value,?)>0 AND r.type='object' AND json_extract(t.value,'$.source')='user'
      AND json_extract(t.value,'$.conversationId')=? AND json_extract(r.value,'$.operation')='new'
      AND json_extract(r.value,'$.workRef')=? AND (json_extract(r.value,'$.status') IS NULL
        OR json_extract(r.value,'$.status') IN ('queued','replayed','resumed')) LIMIT 2`)
    .all(workRef, conversationId, workRef);
  if (rows.length === 1) return JSON.parse(rows[0].value);
}

function resolveTargetMatterIndex(matters, { kind, directive, contextMatterTag, selectedWorkRef, authenticRefs, newReceipt, conversationId, userText }) {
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
  // Already bound work (including a replay or a historical reference) wins over all hints.
  for (const ref of authenticRefs) {
    const tagged = matters.findIndex(m => m.id === contextMatterTag?.matterId && m.activeWorkRef === ref && inConversation(m, conversationId));
    if (tagged !== -1) return tagged;
    const idx = matters.findIndex(m => m.activeWorkRef === ref && inConversation(m, conversationId));
    if (idx !== -1) return idx;
    const owner = matters.findIndex(m => m.workRefs.includes(ref));
    if (owner !== -1) return owner;
  }
  const eligible = m => inConversation(m, conversationId) &&
    (isOpenMatter(m) || (m.id === contextMatterTag?.matterId && reworkRequest(m, userText)));
  const predecessor = isWorkRef(newReceipt?.predecessorWorkRef) ? newReceipt.predecessorWorkRef : selectedWorkRef;
  if (predecessor) {
    // A hint can disambiguate a shared order only within the best available owner set.
    const owners = matters.filter(m => eligible(m) && m.workRefs.includes(predecessor));
    const current = owners.filter(m => m.activeWorkRef === predecessor);
    const candidates = current.length ? current : owners;
    for (const id of [newReceipt?.matterId, contextMatterTag?.matterId, directiveId]) {
      const named = candidates.find(m => m.id === id);
      if (named) return matters.indexOf(named);
    }
    if (candidates.length) return matters.indexOf(candidates[0]);
  }
  if (newReceipt?.matterId) {
    return matters.findIndex(m => m.id === newReceipt.matterId && eligible(m));
  }
  if (contextMatterTag?.matterId) {
    const idx = matters.findIndex(m => m.id === contextMatterTag.matterId && eligible(m));
    if (idx !== -1) return idx;
  }
  if (directiveId && directive.op !== 'none' && !contextMatterTag && (newReceipt || (!selectedWorkRef && !authenticRefs.length))) {
    return matters.findIndex(m => m.id === directiveId && eligible(m));
  }
  return -1;
}

/** Parse directive + reconcile real gateway receipts/questions/tags cleanly on completed root turns. */
export function extractAndApplyMatterUpdate(store, input = {}) {
  const authorization = input.kind !== 'background' && input.turn
    ? endAuthorizationFor(store, input.turn, { projection: true }) : null;
  return commitProjection(store, projection => {
    projection.endAuthorization = authorization;
    projection.recoveredDispatches = input.recoveredDispatches;
    return projectMatterTurn(projection, input);
  });
}

function officialResult(event) {
  const report = event?.officialReport;
  return event?.kind === 'result' && event.materialMode === 'pull' && report?.workRef === event.workRef
    && report?.reportRef === event.reportRef && typeof report?.summary === 'string' && !!report.summary.trim();
}

// A work order can include several matters. Select only the host verdict and labelled production
// line for the current member. Never copy a sibling's evidence or the assistant's checklist.
function memberEvent(event, member, owners) {
  if (event?.kind !== 'result') return event;
  const { id: matterId } = member;
  const manualReview = Array.isArray(event.manualReview) ? event.manualReview.filter(row => row?.matterId === matterId) : undefined;
  const reserved = new Set(), own = [];
  if (manualReview?.length) {
    for (const verdict of Array.isArray(event.verifications) ? event.verifications : []) {
      for (const check of Array.isArray(verdict?.checks) ? verdict.checks : []) {
        if (typeof check?.evidence === 'string') reserved.add(check.evidence.trim());
      }
    }
  }
  const text = typeof event.text === 'string' ? event.text.split(/\r?\n/u).filter(line => {
    if (!line.trim().startsWith('生产实测 ')) return true;
    try {
      const row = JSON.parse(line.trim().slice('生产实测 '.length));
      if (typeof row?.evidence === 'string') {
        if (row.matterId === matterId) own.push(row.evidence.trim());
        else reserved.add(row.evidence.trim());
      }
      return row?.matterId === matterId;
    }
    catch { return true; } // Malformed records must still fail closed.
  }).join('\n') : event.text;
  // An inquiry can veto closure on any failed verdict. Never copy another member's production text.
  if (member.kind === 'inquiry') return { ...event, text };
  const verdicts = Array.isArray(event.verifications) ? event.verifications : [];
  const matches = verdicts.filter(v => v?.matterId === matterId);
  const verification = event.verification
    ? member.rework && !verdicts.length && event.verification.matterId === matterId ? event.verification : undefined
    : matches.length === 1 ? matches[0] : undefined;
  // A partial retest can omit an unchanged peer entirely. Require the explicit
  // scope of an actual sibling's rework, not a hint in the assistant's reply.
  const targets = [...verdicts, ...(event.verification ? [event.verification] : []),
    ...(Array.isArray(event.manualReview) ? event.manualReview : [])];
  const siblingRework = !own.length && targets.length === 1 && targets[0]?.matterId !== matterId &&
    owners.some(peer => peer.id === targets[0]?.matterId && peer.rework && peer.activeWorkRef === event.workRef &&
      peer.verificationScopes?.some(scope => scope.workRef === event.workRef &&
        scope.requirementsRevision === targets[0].requirementsRevision));
  const conflict = own.some(value => reserved.has(value));
  return { ...event, batchMember: true, siblingRework, verification, verifications: undefined, text,
    manualReview: conflict ? undefined : manualReview, conflictingEvidence: conflict && !verification };
}

// Only the confirmed question is shared. A free-form directive, a rework
// request or a change of consent on the same turn belongs to no other peer.
function applySharedAnswer(projection, answer, userText, conversationId) {
  if (!answer.questionId || !conversationId) return false;
  const owners = projection.state.matters.filter(m => m.workRefs.includes(answer.workRef) && inConversation(m, conversationId));
  if (owners.length < 2) return false;
  for (const member of owners) {
    if (member.activeWorkRef !== answer.workRef || member.activeQuestionId !== answer.questionId ||
        !['attention', 'blocked'].includes(member.status)) continue;
    projectMatterTurn(projection, { kind: 'user', conversationId, userText, gatewayReceipts: [answer] }, { member });
  }
  return true;
}

function projectMatterTurn(projection, {
  turn,
  kind = 'user',
  userText = '',
  contextTags = turn?.contextTags ?? [],
  gatewayReceipts = turn?.gatewayReceipts ?? [],
  workRefs = [],
  deliveryEvents = [],
  conversationId = null,
}, { member, inquiryHold, mixedReview, mixedVeto = false } = {}) {
  // A nonterminal directive can change the same facts a later tool needs to authorize an end.
  const { store, state, revision, endAuthorization } = projection;
  const memberId = member?.id;
  const rawAssistant = turn?.assistant ?? '';
  const { cleanedText, directive: suggested } = parseLastMatterDirective(rawAssistant);
  // A hidden assistant directive has no authority to finish a user's matter.
  // Explicit UI mutations and user-confirmed project tool actions own terminal transitions.
  const requestedEnd = kind === 'user' && ['done', 'cancelled'].includes(suggested?.status);
  let directive = requestedEnd ? null : suggested;
  // A mixed delivery may discard the model's summary, but must retain an explicit request to wait.
  if (kind === 'background' && (['attention', 'blocked', 'cancelled'].includes(directive?.status) || directive?.actionType)) {
    inquiryHold = { matterId: directive.matterId };
  }

  const normalizedReceipts = Array.isArray(gatewayReceipts) ? gatewayReceipts.filter(acceptedReceipt) : [];
  if (kind === 'user' && !memberId && normalizedReceipts.length === 1 && normalizedReceipts[0].operation === 'answer' &&
      applySharedAnswer(projection, normalizedReceipts[0], userText, conversationId)) {
    return { assistantText: cleanedText, matterId: null, matterSummary: null };
  }
  const newReceipt = normalizedReceipts.find(r => r.operation === 'new');
  if (kind === 'user' && newReceipt && normalizedReceipts.length !== 1) {
    return { assistantText: cleanedText, matterId: null, matterSummary: null };
  }
  // A user dispatch owns its one committed reference. A question or work link
  // displayed alongside it cannot make another task the owner of that dispatch.
  const normalizedEventRefs = Array.isArray(workRefs)
    ? workRefs
      .map(r => (typeof r === 'string' ? { workRef: r } : r))
      .filter(r => isWorkRef(r?.workRef) && (kind !== 'user' || !newReceipt || r.workRef === newReceipt.workRef))
    : [];

  const authenticRefs = [];
  const authenticSet = new Set();
  for (const ref of [
    ...normalizedReceipts.map(r => r.workRef),
    ...normalizedEventRefs.map(r => r.workRef),
  ]) {
    if (!authenticSet.has(ref)) { authenticSet.add(ref); authenticRefs.push(ref); }
  }
  if (kind === 'background' && !memberId && authenticRefs.length > 1) {
    // Even identical owner sets can represent historical and current work. Never apply
    // one mixed summary or an earlier order's verdict to the other order.
    for (const ref of authenticRefs) {
      projectMatterTurn(projection, {
        kind, conversationId, turn: { assistant: '' },
        workRefs: normalizedEventRefs.filter(r => r.workRef === ref),
        gatewayReceipts: normalizedReceipts.filter(r => r.workRef === ref),
        deliveryEvents: deliveryEvents.filter(event => event?.workRef === ref),
      }, { inquiryHold, mixedReview: { directive, text: cleanedText, refs: authenticSet } });
    }
    return { assistantText: cleanedText, matterId: null, matterSummary: null };
  }
  let implicitAcceptance = false;
  let inquiry = member?.kind === 'inquiry';
  if (kind === 'background' && !memberId && authenticRefs.length) {
    const ref = authenticRefs[0];
    let owners = state.matters.filter(m => m.workRefs.includes(ref) && inConversation(m, conversationId));
    const scope = { conversationId: owners[0]?.conversationId || conversationId };
    const current = deliveryEvents.filter(event => event?.workRef === ref && inConversation(scope, event.conversationId));
    // A summary of another delivery cannot grant or revoke review on this order.
    if (deliveryEvents.length && !current.length && !normalizedReceipts.length && !normalizedEventRefs.some(r => r.questionId)) {
      return { assistantText: cleanedText, matterId: null, matterSummary: null };
    }
    if (!owners.length && !normalizedReceipts.length && !suppressedDispatch(state, ref, conversationId)) {
      const origin = originalDispatch(store, ref, conversationId) ?? projection.recoveredDispatches?.get(ref);
      if (origin && origin.conversationId === conversationId && recoverDispatch(projection, origin)) {
        owners = state.matters.filter(m => m.workRefs.includes(ref) && inConversation(m, conversationId));
        if (!owners.length) return { assistantText: cleanedText, matterId: null, matterSummary: null };
      }
    }
    // A notification can be abbreviated or independently worded. Only the
    // immutable report supplies production evidence, including negative facts.
    deliveryEvents = current.map(event => officialResult(event) ? { ...event, text: event.officialReport.summary } : event);
    inquiry = owners.length === 1 && owners[0].kind === 'inquiry';
    if (mixedReview && deliveryEvents.length) {
      mixedVeto = mixedReviewVeto(mixedReview, ref, owners, deliveryEvents.some(event => event.kind === 'result'), state, conversationId);
    }
    if (!inquiry && (owners.length > 1 || owners.length && deliveryEvents.some(event =>
        Array.isArray(event.verifications) || event.manualReview?.length > 1))) {
      const answers = normalizedReceipts.filter(r => r.operation === 'answer' && r.questionId &&
        owners.some(m => m.id === r.matterId && m.activeWorkRef === r.workRef));
      for (const owner of owners) {
        // Only the answering owner exercised its authorization. The other
        // members share the resolution, not the decision or its usage count.
        const resolved = answers.filter(r => r.matterId !== owner.id && r.workRef === owner.activeWorkRef);
        if (resolved.length && ['attention', 'blocked'].includes(owner.status) &&
            resolved.some(r => r.questionId === owner.activeQuestionId)) {
          activateMatter(owner, '团队已收到答复，正在继续处理');
          owner.updatedAt = nowIso();
          pushTimeline(owner, owner.shortSub, { at: owner.updatedAt, workRef: ref });
          projection.changed = true;
        }
        const receipts = normalizedReceipts.filter(receipt => !receipt.matterId || receipt.matterId === owner.id);
        const events = deliveryEvents.filter(event => event.kind !== 'question' ||
          !resolved.some(r => r.questionId === (event.attentionId ?? event.questionId)));
        if (resolved.length && !events.length && !receipts.length) continue;
        projectMatterTurn(projection, {
          kind, conversationId, turn, gatewayReceipts: receipts,
          workRefs: normalizedEventRefs.map(row => resolved.some(r => r.questionId === row.questionId)
            ? { ...row, inactive: true } : row),
          deliveryEvents: events.map(event => memberEvent(event, owner, owners)),
        }, { member: owner, inquiryHold, mixedVeto });
      }
      return { assistantText: cleanedText, matterId: null, matterSummary: null };
    }
  }
  if (memberId && kind === 'background') {
    // A shared result asks for review on each task. Pull reports still require each
    // member's own verdict and evidence. Never broadcast a sibling's decisions.
    const submitted = deliveryEvents.some(event => event.workRef === member.activeWorkRef
      && event.kind === 'result' && event.materialMode === 'pull');
    if (member.kind === 'task' && (submitted || deliveryEvents.some(adverseReport))) directive = { op: 'update', matterId: memberId,
      status: suggested?.status === 'cancelled' ? 'cancelled' : 'attention', actionType: 'accept' };
    else if (member.kind === 'task' && (['done', 'cancelled'].includes(directive?.status) ||
        directive?.actionType === 'accept' || directive?.acceptanceChecks?.length && !directive.actionType)) {
      directive = { ...directive, matterId: memberId, status: directive.status ?? 'attention', actionType: 'accept',
        ...(directive.matterId && directive.matterId !== memberId && { decisions: undefined, options: undefined }) };
    } else if (directive?.matterId && directive.matterId !== memberId) {
      directive = null;
    }
  }
  if (kind === 'background' && authenticRefs.length) {
    // Send negative progress through the same verification path as a rejected report.
    if (!inquiry && (mixedVeto || deliveryEvents.some(event => event.kind === 'message' &&
        Array.isArray(event.businessProgress) && adverseReport(event)))) {
      directive = { op: 'update', status: 'attention', actionType: 'accept' };
    }
    const submittedForReview = !directive || (directive.status === 'attention' && !directive.actionType
      && !directive.options?.length && !normalizedReceipts.length && deliveryEvents.some(officialResult));
    if (!inquiry && submittedForReview && deliveryEvents.some(e =>
        e.kind === 'result' && e.materialMode === 'pull' && (e.verification?.matterId || e.manualReview?.length))) {
      directive = { ...directive, op: 'update', status: 'attention', actionType: 'accept' };
    }
    // An ordinary delivery may ask the user to check the result without a
    // structured choice or checklist. Keep production and pull checks below.
    if (!inquiry && !directive?.actionType && !directive?.options?.length && !directive?.acceptanceChecks?.length
      && (!directive?.status || ['attention', 'active'].includes(directive.status)) && !normalizedReceipts.length) {
      const results = deliveryEvents.filter(e => e.kind === 'result');
      const words = [directive?.shortSub, directive?.needAction, ...results.map(e => e.text)];
      if (results.length || directive?.status === 'attention') words.push(cleanedText);
      const request = words.find(text => typeof text === 'string' && asksForAcceptance(text));
      // A generated invitation cannot turn a progress message into a delivery.
      if (hasReviewDelivery(deliveryEvents) && !words.some(blocksManualAcceptance)) {
        implicitAcceptance = !member;
        directive = { op: 'update', ...directive, status: 'attention',
          ...(member && { actionType: 'accept' }),
          shortSub: directive?.shortSub || '团队已交付，待你验收',
          needAction: directive?.needAction || reviewExcerpt(request) || '请亲自核对交付结果。' };
      } else if (request && directive?.status === 'attention') {
        directive = { ...directive };
        deferManualReview(directive);
      }
    }
  }
  const hintWorkRef = isWorkRef(turn?.selectedWorkRef) ? turn.selectedWorkRef : null;

  const contextTagsArr = Array.isArray(contextTags) ? contextTags : [];
  const contextMatterTags = contextTagsArr.filter(t => t && t.kind === 'matter' && typeof t.matterId === 'string');
  const contextMatterTag = contextMatterTags.length === 1 ? contextMatterTags[0] : null;
  const involvementIntent = kind === 'user' ? detectExplicitInvolvementIntent(userText) : undefined;
  // A model-supplied matter ID cannot disambiguate a command addressed to several matters.
  if (kind === 'user' && contextMatterTags.length > 1 && !authenticRefs.length && (involvementIntent || reworkReason(userText))) {
    return { assistantText: cleanedText, matterId: null, matterSummary: null };
  }
  const contextProjectTag = contextTagsArr.find(t => t && t.kind === 'project' && typeof t.projectId === 'string') || null;
  const endTarget = requestedEnd && !authenticRefs.length && (contextMatterTag?.matterId ?? suggested.matterId);
  const endTurn = endTarget && {
    contextTagIds: [...new Set([...contextMatterTags.map(tag => 'matter:' + tag.matterId),
      ...contextTagsArr.filter(tag => tag?.kind === 'project').map(tag => 'proj:' + tag.projectId),
      ...(turn?.contextTagIds ?? [])])],
    replyContext: turn?.replyContext,
    selectedWorkRef: turn?.selectedWorkRef, conversationId: turn?.conversationId ?? conversationId, user: userText,
  };
  const hasNewReceipt = Boolean(newReceipt);
  const hasDirectiveWork = Boolean(directive && directive.op !== 'none' && (directive.title || directive.matterId || directive.status || directive.timelineNote || directive.actionType || (Array.isArray(directive.decisions) && directive.decisions.length)));

  // Background notifications without verified gateway workRefs cannot create or mutate any matter.
  if (kind === 'background' && !authenticRefs.length) {
    return { assistantText: cleanedText, matterId: null, matterSummary: null };
  }
  // Fast exit for pure chitchat turns with no directive, no receipts, no workRefs, and no anchored matter tag.
  const standalone = !hasDirectiveWork && !normalizedReceipts.length && !normalizedEventRefs.length && !contextMatterTag;
  if (!endTarget && standalone) {
    // Standalone chat can acknowledge a project batch without a task receipt.
    // Associate the whole eligible group with the conversation, without
    // attributing an individual command, a work binding or consent to it.
    if (kind === 'user' && conversationId && contextProjectTag && turn?.cancelReplyContext === true && !hintWorkRef
      && contextMatterTags.length > 1 && contextMatterTags.length <= LIMITS.maxBatchIds) {
      const group = contextMatterTags.map(tag => state.matters.find(m => m.id === tag.matterId));
      if (group.every(m => m && m.status === 'active' && m.projectId === contextProjectTag.projectId
          && inConversation(m, conversationId)) && group.some(m => !m.conversationId)) {
        for (const m of group) m.conversationId ||= conversationId;
        projection.changed = true;
      }
    }
    return { assistantText: cleanedText, matterId: null, matterSummary: null };
  }

  let appliedMatter = null;
  let sharedDispatch = false;
  function applyUpdate() {
    // Re-evaluate uniqueness against the same snapshot that will be saved, including on a retry.
    const confirmedEnd = endTarget && (!conversationId || endTurn.conversationId === conversationId)
      && confirmedForTurn(endAuthorization, state, endTurn, endTarget, suggested.status, true);
    if (!confirmedEnd && standalone) return;
    const projectIds = new Set(state.projects.map(p => p.id));
    const timestamp = nowIso();
    // A new command has exactly one immutable owner set. A replay, even with
    // different hints, must not add owners or clear a delivery already awaiting review.
    let batch;
    if (kind === 'user' && newReceipt) {
      const owners = state.matters.filter(m => m.workRefs.includes(newReceipt.workRef));
      if (owners.length) {
        sharedDispatch = owners.length > 1;
        appliedMatter = owners.length === 1 && inConversation(owners[0], conversationId) ? owners[0] : null;
        return;
      }
      if (suppressedDispatch(state, newReceipt.workRef, conversationId)) return;
      const selection = dispatchSelection(newReceipt, contextTagsArr, suggested);
      rememberDeletedTargets(projection, selection, newReceipt, conversationId);
      if (contextMatterTags.length > 1 || newReceipt.requirementScopes?.length ||
          (!contextMatterTag && Array.isArray(suggested?.matterIds))) {
        batch = dispatchTargets(state, newReceipt, selection, directive, conversationId, hintWorkRef, turn);
        if (!batch?.length) return;
      } else if (selection.ids.length === 1) {
        const original = state.matters.find(m => m.id === selection.ids[0]);
        if (!original || !inConversation(original, conversationId) ||
            !originalMatter(original, newReceipt, turn, endAuthorization?.initial)) return;
      }
    }
    const target = memberId ?? batch?.[0]?.id;
    const idx = target ? state.matters.findIndex(m => m.id === target) : resolveTargetMatterIndex(state.matters, {
      kind,
      directive: confirmedEnd ? { matterId: endTarget } : directive,
      contextMatterTag,
      selectedWorkRef: hintWorkRef,
      authenticRefs,
      newReceipt,
      conversationId,
      userText,
    });

    let matter = idx !== -1 ? state.matters[idx] : null;
    if (kind === 'user' && newReceipt && matter && !originalMatter(matter, newReceipt, turn, endAuthorization?.initial)) return;
    const initialKind = kind === 'user' ? initialMatterKind(directive, newReceipt, matter) : 'task';
    // A tag, directive or predecessor cannot turn a new formal task into an auto-closing inquiry.
    if (kind === 'user' && newReceipt && initialKind === 'task' && matter?.kind === 'inquiry'
      && !matter.workRefs.includes(newReceipt.workRef)) {
      matter = null;
    }
    if (kind === 'user' && newReceipt && matter && !batch && !newReceipt.matterId && !contextMatterTag &&
        directive?.matterId === matter.id) {
      const predecessor = isWorkRef(newReceipt.predecessorWorkRef) ? newReceipt.predecessorWorkRef : hintWorkRef;
      const projects = [newReceipt.projectId, contextProjectTag?.projectId, directive.projectId];
      if (!matter.workRefs.includes(predecessor) && (matter.activeWorkRef ||
          projects.some(id => id !== undefined && id !== matter.projectId))) return;
    }
    if (!matter && kind === 'background') {
      // Each delivery is now scoped to one unowned ref. Persist its link once so
      // later notifications need no predecessor metadata to stay in the trash.
      const ref = authenticRefs[0];
      const deleted = state.trash.filter(entry => entry.kind === 'matter' && inConversation(entry.matter, conversationId));
      if (suppressedDispatch(state, ref, conversationId)) return;
      const predecessors = new Set([...normalizedReceipts, ...deliveryEvents].map(item => item.predecessorWorkRef).filter(isWorkRef));
      const owner = deleted.find(entry => normalizedReceipts.some(r => r.matterId === entry.matter.id))
        ?? deleted.find(entry => predecessors.has(entry.matter.activeWorkRef))
        ?? deleted.find(entry => entry.matter.workRefs.some(previous => predecessors.has(previous))
          || entry.suppressedWorkRefs?.some(previous => predecessors.has(previous)));
      if (owner) {
        // Late successors never displace actual work history or become live bindings.
        owner.suppressedWorkRefs = normalizeWorkRefs([ref, ...(owner.suppressedWorkRefs ?? [])], LIMITS.maxSuppressedWorkRefs);
        projection.changed = true;
        return;
      }
    }
    const canCreate = Boolean(
      (kind === 'user' && (hasNewReceipt || (directive && directive.op === 'upsert' && directive.title)))
      || (kind === 'background' && authenticRefs.length > 0),
    );

    const initial = !matter && canCreate && kind === 'user'
      ? initialMatterDetails(state.projects, directive, contextProjectTag, newReceipt, userText) : null;
    if (idx === -1 && initial?.projectId && initial.matchTitle && !hintWorkRef && !isWorkRef(newReceipt?.predecessorWorkRef)) {
      const matches = state.matters.filter(m => m.projectId === initial.projectId && m.kind === initialKind && isOpenMatter(m)
        && inConversation(m, conversationId) && m.title.toLowerCase() === initial.matchTitle);
      if (matches.length === 1 && !matches[0].workRefs.length &&
          (!newReceipt || originalMatter(matches[0], newReceipt, turn, endAuthorization?.initial))) matter = matches[0];
    }
    const reuseDispatch = kind === 'user' && hasNewReceipt && Boolean(matter);
    const matchedTitle = idx === -1 && Boolean(matter);
    if (!matter && canCreate && state.matters.length < LIMITS.maxMatters) {
      matter = normalizeStoredMatter({
        id: newMatterId(state),
        kind: initialKind,
        projectId: initial?.projectId ?? null,
        title: initial?.title ?? `后台交办事项 ${authenticRefs[0]}`,
        scope: kind === 'user' && typeof directive?.scope === 'string' ? directive.scope : '',
        involvement: 'deep',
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
      if (hasNewReceipt && contextMatterTags.length <= 1 && involvementIntent === 'auto') {
        matter.involvement = 'auto';
        grantAutonomy(store, matter, state, revision + 1);
      }
      state.matters.unshift(matter);
    }

    if (!matter) {
      appliedMatter = null;
      return;
    }

    // A mixed collection of references must never transfer work from another owner.
    if (authenticRefs.some(ref => !matter.workRefs.includes(ref)
      && state.matters.some(other => other.id !== matter.id && other.workRefs.includes(ref)))) return;
    const prior = structuredClone(matter);
    const answer = normalizedReceipts.find(r => r.operation === 'answer');
    if (!inConversation(prior, conversationId)) return;
    const question = pendingQuestionFor(prior, prior.activeWorkRef || authenticRefs[0],
      deliveryEvents, normalizedEventRefs, normalizedReceipts);
    if (kind === 'user' && !isOpenMatter(prior) && !(contextMatterTag?.matterId === prior.id && reworkRequest(prior, userText))) {
      // The stop arrives after the close or cancel transaction. Record only the
      // acknowledged stop for an existing binding, leaving the terminal state intact.
      const timeline = matter.timeline;
      for (const receipt of normalizedReceipts) {
        if (receipt.operation === 'stop' && prior.workRefs.includes(receipt.workRef)) logWorkControl(matter, receipt, timestamp);
      }
      if (matter.timeline !== timeline) {
        matter.updatedAt = timestamp;
        projection.changed = true;
      }
      appliedMatter = matter;
      return;
    }
    if ((kind === 'background' && (['done', 'cancelled', 'paused'].includes(matter.status)
        || (prior.actionType === 'decide' && !question?.incoming && !answer)
        || (prior.activeWorkRef && !authenticSet.has(prior.activeWorkRef))))
      || (reuseDispatch && prior.workRefs.includes(newReceipt.workRef)
        && (newReceipt.status === 'replayed' || newReceipt.workRef !== prior.activeWorkRef))
      || (kind === 'user' && answer && (answer.workRef !== prior.activeWorkRef
        || (prior.activeQuestionId && prior.activeQuestionId !== answer.questionId)))) {
      appliedMatter = matter;
      return;
    }

    // A control on a previous order is history only. In particular its directive
    // must not resolve the successor's question, rename it or alter its evidence.
    const historicalControls = kind === 'user' && prior.activeWorkRef
      ? normalizedReceipts.filter(r => ['append', 'stop'].includes(r.operation) && r.workRef !== prior.activeWorkRef)
      : [];
    const currentReceipts = normalizedReceipts.filter(r => !historicalControls.includes(r));
    for (const receipt of historicalControls) logWorkControl(matter, receipt, timestamp);
    if (historicalControls.length && !currentReceipts.length) {
      matter.updatedAt = timestamp;
      projection.changed = true;
      appliedMatter = matter;
      return;
    }

    if (kind === 'background' && !question?.incoming && !normalizedReceipts.length && deliveryEvents.length &&
        !mixedVeto && !adverseRequest(suggested) &&
        deliveryEvents.every(event => event.kind === 'message' && Array.isArray(event.businessProgress) && !adverseReport(event))) {
      const project = state.projects.find(item => item.id === matter.projectId);
      const scope = matterRequirements(matter, project);
      const latest = scopedReports(matter, deliveryEvents).flatMap(event => event.businessProgress).findLast(item =>
        item.matterId === matter.id && item.requirementsRevision === scope?.requirementsRevision);
      const text = latest && { passed: '本项实测已核实，等待整单复核', failed: '本项实测失败，等待修复',
        incomplete: '本项缺少实测证据，等待补测' }[latest.outcome];
      if (text && matter.status === 'active' && matter.shortSub !== text) {
        matter.shortSub = text;
        pushTimeline(matter, text, { at: timestamp, workRef: matter.activeWorkRef });
        matter.updatedAt = timestamp;
        projection.changed = true;
      }
      appliedMatter = matter;
      return;
    }
    if (kind === 'background' && prior.retiredChecks?.length) {
      const fresh = deliveryEvents.filter(e => e?.kind !== 'result' || !prior.retiredChecks.some(
        old => old.workRef === e.workRef && old.reportRef === reportIdentity(e)));
      if (fresh.length < deliveryEvents.length && !normalizedReceipts.length &&
          !fresh.some(e => e.workRef === prior.activeWorkRef)) {
        appliedMatter = matter;
        return;
      }
      deliveryEvents = fresh;
    }
    // Keep vetoes from the original request, including checks past the display limit.
    // An individual member's report must not invalidate an independent sibling verdict.
    const request = !memberId || !suggested?.matterId || suggested.matterId === memberId ? suggested : directive;
    const adverseSummary = kind === 'background' && (mixedVeto || directive?.status === 'cancelled' ||
      adverseRequest(request) || adverseObservation(reviewProse(cleanedText)));
    if (kind === 'background' && prior.actionType === 'accept' && !question) {
      if (retireConflictingSubmission(matter, deliveryEvents, normalizedEventRefs, timestamp,
        state.projects.find(item => item.id === matter.projectId), adverseSummary)) {
        matter.updatedAt = timestamp;
        projection.changed = true;
      }
      appliedMatter = matter;
      return;
    }
    const revokeManual = kind === 'background' && isManualAcceptance(prior) &&
      deliveryEvents.some(e => e.workRef === prior.activeWorkRef && inConversation(prior, e.conversationId)
        && (adverseSummary || adverseReport(e) || (e.kind === 'result' && blocksManualAcceptance(e.text))));
    if (question && prior.actionType === 'accept') retireReport(matter, prior);
    // Union verified workRefs from this turn only (never accept unverified directive or forged selectedWorkRef).
    if (authenticRefs.length) {
      const refs = historicalControls.length ? currentReceipts.map(r => r.workRef) : authenticRefs;
      matter.workRefs = normalizeWorkRefs([...refs, ...matter.workRefs]);
      if (kind === 'user' || !matter.activeWorkRef) matter.activeWorkRef = newReceipt?.workRef ?? refs[0];
    }
    if (conversationId && !matter.conversationId) matter.conversationId = conversationId;

    // Retire the old wait before considering a new question or blocker raised in this turn.
    if (reuseDispatch) {
      const summary = prior.workRefs.length ? `已续办后台工单（${newReceipt.workRef}），团队继续推进` : `已交办后台团队推进（${newReceipt.workRef}）`;
      activateMatter(matter, summary);
      pushTimeline(matter, summary, { at: timestamp, workRef: newReceipt.workRef });
    }
    trackVerification(matter, deliveryEvents, currentReceipts, state.projects);
    const requireVerdict = requiresVerification(matter);
    let guardedSubmission = false;
    // Apply structured directive when present and within role guardrails.
    if (hasDirectiveWork && (!directive.matterId || directive.matterId === matter.id || kind === 'background'
      || (!authenticRefs.length && !contextMatterTag))) {
      if (kind === 'user' && !(batch?.length > 1) && !prior.autonomyGrant && !answer &&
          !normalizedReceipts.some(r => r.requirementsRevision || r.requirementScopes)) {
        if (!reuseDispatch && !matchedTitle && typeof directive.title === 'string' && directive.title.trim()) {
          const t = truncateTitle(singleLineTitle(directive.title), LIMITS.maxMatterTitleChars);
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
        if (matter.kind === 'task' && MILESTONES.includes(directive.targetMilestone)) {
          matter.targetMilestone = directive.targetMilestone;
        }
      }
      if (!reuseDispatch && typeof directive.shortSub === 'string' && directive.shortSub.trim()) {
        matter.shortSub = cleanSingleLine(directive.shortSub, LIMITS.maxShortSubChars, '摘要', { required: false, truncate: true });
      }

      let nextStatus = MATTER_STATUSES.includes(directive.status) ? directive.status : matter.status;
      let nextAction = ACTION_TYPES.includes(directive.actionType) ? directive.actionType : null;
      if (reuseDispatch) {
        // A copied status alone cannot reinstate the preceding order's wait.
        const newQuestion = nextStatus === 'attention' && typeof directive.needAction === 'string' && directive.needAction.trim();
        const newBlocker = nextStatus === 'blocked' && typeof directive.timelineNote === 'string' && directive.timelineNote.trim();
        if (!newQuestion && !newBlocker) nextStatus = 'active';
      }
      if (kind === 'background') {
        if (['done', 'cancelled'].includes(nextStatus)) {
          // A terminal status only requests evaluation. It never supplies a verdict.
          nextStatus = matter.kind === 'inquiry' ? matter.status : 'attention';
          if (matter.kind === 'task') nextAction = 'accept';
        } else if (nextStatus === 'paused') {
          // Background reports must NEVER pause a matter on their own.
          nextStatus = matter.status;
        }
      }
      if (nextStatus === 'attention') {
        matter.status = 'attention';
        if (question) matter.actionType = 'clarify';
        else if (implicitAcceptance) matter.actionType = requireVerdict || matter.targetMilestone === '更新生产' ? 'accept' : null;
        else matter.actionType = nextAction || (Array.isArray(directive.acceptanceChecks) && directive.acceptanceChecks.length ? 'accept' : 'decide');
        if (implicitAcceptance && !matter.actionType) matter.manualAcceptanceWorkRef = matter.activeWorkRef;
        if (matter.kind === 'inquiry' && matter.actionType === 'accept') matter.actionType = 'clarify';
        if (typeof directive.needAction === 'string' && directive.needAction.trim()) {
          matter.needAction = cleanMultiLine(directive.needAction, LIMITS.maxNeedActionChars, '待处理说明', { required: false, truncate: true });
        } else if (!matter.needAction) {
          matter.needAction = firstMeaningfulLine(cleanedText) || '请确认下一步推进方式';
        }
        if (Array.isArray(directive.options) && directive.options.length) {
          matter.options = normalizeOptions(directive.options, { truncate: true });
        } else if (matter.actionType !== 'accept') {
          matter.options = [];
        }
        if (matter.actionType === 'accept') {
          const parsedChecks = Array.isArray(directive.acceptanceChecks) && directive.acceptanceChecks.length
            ? normalizeChecks(directive.acceptanceChecks, { truncate: true })
            : [];
          const production = matter.targetMilestone === '更新生产';
          guardedSubmission = kind === 'background' && (production || requireVerdict);
          const events = scopedReports(matter, deliveryEvents);
          const record = production && kind === 'background' && productionRecord(matter, events);
          const verdict = requireVerdict && kind === 'background' && submissionVerdict(matter, events);
          const project = state.projects.find(item => item.id === matter.projectId);
          const checks = verdict && verifiedChecks(matter, project, verdict, record);
          const manual = requireVerdict && kind === 'background' && manualSubmission(matter, project, events, record);
          delete matter.productionCheck;
          delete matter.verification;
          if (kind === 'background' && (adverseSummary || events.some(adverseReport) || adverseChecklist(parsedChecks))) {
            requireVerification(matter, '当前工单有取消、失败或未测记录');
          } else if (production && ((!requireVerdict && !parsedChecks.length) || kind === 'background' && !record)) {
            requireVerification(matter, '缺少生产实测记录');
            matter.needAction = '当前工单缺少可核对的生产实测记录。请团队补齐部署版本、角色、入口、操作、结果与证据位置。';
          } else if (requireVerdict && !checks && !manual) {
            requireVerification(matter, '缺少与当前验收标准一致的实测结论');
          } else if (kind === 'background' && !guardedSubmission &&
            (!hasReviewDelivery(deliveryEvents) || blocksManualAcceptance(cleanedText))) {
            deferManualReview(matter);
          } else {
            if (record) matter.productionCheck = record;
            if (manual) {
              matter.lastSubmission = manual;
              matter.options = [];
              matter.shortSub = '团队已交付，待你验收';
              matter.needAction = '请核对本次交付的结果，确认后再点「验收通过」。';
              matter.acceptanceChecks = record ? normalizeChecks([record.action + ' · ' + record.observed], { truncate: true }) : parsedChecks;
            } else if (checks) {
              matter.lastSubmission = submissionStamp(verdict, record);
              matter.verification = structuredClone(verdict);
              matter.acceptanceChecks = checks;
              matter.options = [];
              matter.shortSub = '实测结论已核对，待你验收';
              matter.needAction = '请核对本次交付与实测记录，确认是否符合原验收标准。';
            } else {
              if (record) matter.lastSubmission = submissionStamp(undefined, record);
              // A new delivery replaces the previous wait. Only its own
              // summary and request may qualify or veto the new review.
              if (kind === 'background') {
                if (typeof directive.shortSub !== 'string' || !directive.shortSub.trim()) matter.shortSub = '团队已交付，待你验收';
                if (typeof directive.needAction !== 'string' || !directive.needAction.trim()) {
                  matter.needAction = reviewExcerpt(cleanedText) || '请亲自核对交付结果。';
                }
              }
              matter.acceptanceChecks = parsedChecks.length ? parsedChecks : ['未提供验证说明，请核对这个阶段的成果后再验收'];
            }
          }
        }
        if (kind === 'background' && !requireVerdict && matter.targetMilestone !== '更新生产' &&
            (matter.actionType === 'accept' || isManualAcceptance(matter))) {
          const result = deliveryEvents.find(e => e.kind === 'result' && e.workRef === matter.activeWorkRef && completedDelivery(e));
          if (result) matter.lastSubmission = { workRef: result.workRef, reportRef: reportIdentity(result), sources: [] };
        }
      } else if (nextStatus === 'active' || nextStatus === 'blocked' || (kind === 'user' && nextStatus === 'paused')) {
        matter.status = nextStatus;
        matter.doneAt = null;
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
      if (Array.isArray(directive.decisions)) {
        for (const dec of directive.decisions) {
          if (!isPlainObject(dec)) continue;
          const safeActorRole = ['department', 'management'].includes(dec.actorRole) ? dec.actorRole : 'root';
          const safeTier = dec.tier === 'L1' && safeActorRole !== 'root' ? 'L1' : 'L2';
          const safeActorName = typeof dec.actorName === 'string' && dec.actorName.trim() && dec.actorName.trim() !== '用户'
            ? dec.actorName
            : DEFAULT_ACTOR_NAMES[safeActorRole];
          pushDecision(matter, { ...dec, producer: undefined, id: makeId('dec'), at: timestamp, workRef: authenticRefs[0], tier: safeTier, actorRole: safeActorRole, actorName: safeActorName }, { at: timestamp, workRef: authenticRefs[0] });
        }
      }
    }

    // Deterministically extract any `### 自主决策留痕` reported by child departments on background deliveries.
    if (Array.isArray(deliveryEvents) && deliveryEvents.length) {
      for (const ev of deliveryEvents) {
        if (!ev || typeof ev.text !== 'string') continue;
        const parsedWorkerDecs = parseWorkerDecisionBlocks(ev.text, { workRef: ev.workRef });
        for (const dec of parsedWorkerDecs) {
          pushDecision(matter, dec, { at: timestamp, workRef: ev.workRef || authenticRefs[0] });
        }
      }
    }

    // Deterministic reconciliation for user receipts & tagged chat messages.
    if (kind === 'user') {
      if (confirmedEnd && matter.id === endTarget && !['done','cancelled'].includes(matter.status)) {
        if (suggested.status === 'done') assertDepsSatisfied(state, matter);
        matter.status = suggested.status;
        matter.doneAt = matter.status === 'done' ? timestamp : null;
        matter.actionType = null;
        matter.activeQuestionId = null;
        matter.needAction = '';
        matter.options = [];
        matter.acceptanceChecks = [];
        matter.shortSub = matter.doneAt ? '用户明确标记完成' : '用户明确取消';
        pushTimeline(matter, matter.shortSub, { at: timestamp, workRef: matter.activeWorkRef || undefined });
      }
      const trimmedUser = (userText || '').trim();
      const resuming = ['attention', 'blocked'].includes(matter.status) || ['attention', 'blocked'].includes(prior.status);
      for (const receipt of currentReceipts) {
        if (receipt.operation === 'answer') {
          if (prior.status === 'attention' && trimmedUser && prior.activeQuestionId
            && prior.activeQuestionId === receipt.questionId && prior.activeWorkRef === receipt.workRef) {
            pushDecision(matter, {
              tier: 'L3',
              actorRole: 'user',
              actorName: '用户',
              title: prior.needAction || `主对话回复确认（${receipt.workRef}）`,
              situation: prior.needAction || '任务需要你澄清或决定',
              options: (prior.options || []).map(opt => opt.title).filter(Boolean),
              chosen: trimmedUser.slice(0, LIMITS.maxDecisionChosenChars),
              rationale: '用户在主对话直接答复并推进',
            }, { at: timestamp, workRef: receipt.workRef });
          }
          matter.activeQuestionId = null;
          matter.shortSub = `已回复后台问题（${receipt.workRef}），团队继续推进`;
          if (resuming) activateMatter(matter, matter.shortSub);
          pushTimeline(matter, `已在主对话回复并继续推进（${receipt.workRef}）`, { at: timestamp, workRef: receipt.workRef });
        } else if (receipt.operation === 'append' || receipt.operation === 'stop') {
          if (receipt.operation === 'append' && resuming && receipt.workRef === matter.activeWorkRef) {
            activateMatter(matter, `已向后台工单追加说明（${receipt.workRef}），团队继续推进`);
          }
          logWorkControl(matter, receipt, timestamp);
        } else if (receipt.operation === 'new' && !reuseDispatch && !hasDirectiveWork) {
          pushTimeline(matter, `已交办后台团队推进（${receipt.workRef}）`, { at: timestamp, workRef: receipt.workRef });
        }
      }

      if (contextMatterTag?.matterId === matter.id && trimmedUser) {
        const rework = reworkRequest(prior, trimmedUser, state.projects.find(item => item.id === prior.projectId));
        if (rework) {
          applyRework(matter, prior, rework, timestamp);
        } else if (involvementIntent === 'auto') {
          matter.involvement = 'auto';
          grantAutonomy(store, matter, state, revision + 1);
          pushTimeline(matter, '在主对话切换为「自动推进」（原有安全限制仍然有效）', { at: timestamp });
        } else if (involvementIntent === 'deep') {
          matter.involvement = 'deep';
          delete matter.autonomyGrant;
          pushTimeline(matter, '在主对话切换回「重要节点问我」', { at: timestamp });
        } else if (!normalizedReceipts.length && !hasDirectiveWork && matter.status === 'active') {
          pushTimeline(matter, `主对话补充：「${trimmedUser.slice(0, 120)}」`, { at: timestamp });
        }
      }
    }

    // Deterministic fallback for background gateway notifications (handles unstructured plain Markdown & L2 autonomous receipts).
    if (kind === 'background') {
      if (normalizedReceipts.length > 0) {
        const counted = Array.isArray(matter.countedAutonomyIds) ? [...matter.countedAutonomyIds] : [];
        const uncounted = normalizedReceipts.filter(r => !r.commandId || !counted.includes(r.commandId));
        if (uncounted.length > 0) {
          matter.autoContinueCount = (matter.autoContinueCount || 0) + uncounted.length;
          for (const r of uncounted) {
            if (r.commandId && !counted.includes(r.commandId)) counted.push(r.commandId);
          }
          if (counted.length) matter.countedAutonomyIds = counted.slice(-16);
        }
        for (const receipt of normalizedReceipts) {
          if (receipt.operation === 'answer' || receipt.operation === 'append') {
            matter.activeQuestionId = null;
            if (directive?.status !== 'attention') {
              matter.status = 'active';
              matter.actionType = null;
              matter.needAction = '';
              matter.options = [];
            }
            const hasL2Dec = Array.isArray(directive?.decisions) && directive.decisions.some(d => d?.actorRole === 'root' || d?.tier === 'L2');
            if (!hasL2Dec) {
              const qEvent = Array.isArray(deliveryEvents) ? deliveryEvents.find(e => e?.kind === 'question' && e?.workRef === receipt.workRef) : null;
              pushDecision(matter, {
                tier: 'L2',
                actorRole: 'root',
                actorName: '集团贾维斯',
                title: receipt.operation === 'answer' ? `自动回复待确认问题（${receipt.workRef}）` : `自动补充任务要求（${receipt.workRef}）`,
                situation: qEvent?.text ? firstMeaningfulLine(qEvent.text, 240) : '后台部门请求范围或方案确认',
                chosen: receipt.summary || firstMeaningfulLine(cleanedText, 200) || '已按事项范围和项目规则自动答复并继续处理',
                rationale: `已开启自动推进，贾维斯在授权阶段「${matter.targetMilestone || '当前阶段'}」和安全限制内作出决定`,
              }, { at: timestamp, workRef: receipt.workRef });
            }
            pushTimeline(matter, `贾维斯已自动作出决定并回复（${receipt.workRef}）`, { at: timestamp, workRef: receipt.workRef });
          } else if (receipt.operation === 'new') {
            matter.activeQuestionId = null;
            if (directive?.status !== 'attention') {
              matter.status = 'active';
              matter.actionType = null;
              matter.needAction = '';
              matter.options = [];
            }
            const hasL2Dec = Array.isArray(directive?.decisions) && directive.decisions.some(d => d?.actorRole === 'root' || d?.tier === 'L2');
            if (!hasL2Dec) {
              pushDecision(matter, {
                tier: 'L2',
                actorRole: 'root',
                actorName: '集团贾维斯',
                title: `自动继续处理任务（${receipt.workRef}）`,
                situation: `前序工单尚未达成目标阶段「${matter.targetMilestone || '当前阶段'}」即停止或中断`,
                chosen: receipt.summary || `创建续接工单 ${receipt.workRef} 继承已有成果继续推进`,
                rationale: `已开启自动推进，已自动继续处理 ${matter.autoContinueCount}/${LIMITS.maxAutoContinuePerMatter}`,
              }, { at: timestamp, workRef: receipt.workRef });
            }
            matter.shortSub = `集团贾维斯已自动续推（${receipt.workRef}）`.slice(0, LIMITS.maxShortSubChars);
            pushTimeline(matter, `贾维斯已自动创建后续任务（${receipt.workRef}）`, { at: timestamp, workRef: receipt.workRef });
          }
        }
      }
      // A result cannot consume a reply or continuation just sent for this work.
      if (guardedSubmission && normalizedReceipts.length) {
        delete matter.productionCheck;
        activateMatter(matter, '已续办，等待最新结果');
      }
      const handledInquiry = !question && matter.kind === 'inquiry' && reconcileInquiry(state, matter, prior, {
        events: deliveryEvents, directive, cleanedText, timestamp,
        hold: Boolean(inquiryHold && (directive || !inquiryHold.matterId || inquiryHold.matterId === matter.id)),
      });
      if (question) {
        applyPendingQuestion(matter, prior, question, directive, cleanedText, timestamp);
      } else if (revokeManual) {
        matter.status = 'attention';
        requireVerification(matter, '团队的最新回复显示暂时不能验收');
        matter.needAction = '请查看团队的最新回复，等问题解决后再验收。';
        pushTimeline(matter, matter.shortSub, { at: timestamp, wait: true, workRef: matter.activeWorkRef });
      } else if (!handledInquiry && !hasDirectiveWork && !normalizedReceipts.length && cleanedText) {
        const line = firstMeaningfulLine(cleanedText, 160);
        if (line) {
          if (matter.status === 'active') matter.shortSub = line.slice(0, LIMITS.maxShortSubChars);
          pushTimeline(matter, `后台回报（${authenticRefs[0] || ''}）：${line}`, { at: timestamp, workRef: authenticRefs[0] });
        }
      }
    }

    if (kind === 'user' && question && !currentReceipts.length && !confirmedEnd && !reworkRequest(prior, userText)) {
      applyPendingQuestion(matter, prior, question, directive, cleanedText, timestamp);
    }
    matter.updatedAt = timestamp;
    if (batch?.length > 1 && batch.includes(matter)) {
      for (const peer of batch) {
        if (peer !== matter) bindDispatch(peer, newReceipt, state.projects, conversationId, timestamp);
      }
      sharedDispatch = true;
    }
    recheckMatterScope(matter, prior, state.projects);
    const ended = confirmedEnd && matter.id === endTarget && matter.status === suggested.status;
    if (ended) recordEndTurn(state, endAuthorization);
    projection.changed = true;
    if (ended) projection.ended = endAuthorization;
    appliedMatter = matter;
  }
  applyUpdate();

  if (sharedDispatch) return { assistantText: cleanedText || '已同步这批事项的最新进展。', matterId: null, matterSummary: null };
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
        kind: appliedMatter.kind,
      }
      : null,
  };
}

/**
 * Immediately binds a committed background L2 autonomous receipt to its owning matter and increments
 * `autoContinueCount` idempotently by `commandId` (closing the crash/preempt window between `submit` and `project`).
 */
export function recordBackgroundAutonomyReceipt(store, { matterId, batchId, receipt, proof } = {}) {
  if (!store || typeof matterId !== 'string' || !receipt || typeof receipt.workRef !== 'string' || !WORK_REF_PATTERN.test(receipt.workRef)) {
    return null;
  }
  const countKey = typeof receipt.commandId === 'string' && receipt.commandId
    ? receipt.commandId
    : (typeof batchId === 'string' && batchId ? `batch:${batchId}` : '');
  let updated = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      store.atomic(() => {
        const { revision, state } = readNormalized(store);
        const matter = state.matters.find(item => item.id === matterId);
        if (!matter) return;
        const counted = Array.isArray(matter.countedAutonomyIds) ? [...matter.countedAutonomyIds] : [];
        if (countKey && counted.includes(countKey)) return;
        const sameGrant = !proof || proof.grantId === matter.autonomyGrant?.id;
        matter.workRefs = normalizeWorkRefs([receipt.workRef, ...matter.workRefs]);
        if (sameGrant && !['done', 'cancelled', 'paused'].includes(matter.status)
          && !['accept', 'decide'].includes(matter.actionType)
          && (!proof || proof.workRef === matter.activeWorkRef)) {
          matter.activeWorkRef = receipt.workRef;
          if (!matter.activeQuestionId || matter.activeQuestionId === receipt.questionId) matter.activeQuestionId = null;
        }
        trackVerification(matter, [], [receipt], state.projects);
        if (countKey) {
          if (sameGrant) matter.autoContinueCount = (matter.autoContinueCount || 0) + 1;
          if (proof && receipt.commandId) {
            pushDecision(matter, {
              tier: 'L2', actorRole: 'root', actorName: '集团贾维斯',
              title: receipt.operation === 'new' ? `自动继续处理任务（${receipt.workRef}）`
                : receipt.operation === 'answer' ? `自动回复待确认问题（${receipt.workRef}）` : `自动补充任务要求（${receipt.workRef}）`,
              chosen: receipt.summary, evidence: receipt.commandId,
              rationale: `这是本轮自动推进授权下的第 ${proof.ordinal} 次操作，执行结果请查看任务反馈`,
            }, { at: receipt.receivedAt, workRef: receipt.workRef });
          }
          counted.push(countKey);
          matter.countedAutonomyIds = counted.slice(-16);
        }
        matter.updatedAt = nowIso();
        store.save(PROJECTS_MATTERS_SETTING_ID, revision, state);
        updated = matter;
      });
      return updated;
    } catch (error) {
      if (error instanceof UserError && error.status === 409 && attempt < 2) continue;
      throw error;
    }
  }
  return updated;
}

// The producer and decision id come from the committed report, independent of
// how the parent subsequently rewrites or truncates the visible summary.
export function recordWorkerDecisions(store, workRef, conversationId, entries) {
  store.atomic(() => {
    const { revision, state } = readNormalized(store);
    const owners = new Set(store.mattersForWork?.(workRef, conversationId));
    let changed = false;
    for (const matter of state.matters) {
      if (matter.conversationId !== conversationId || !owners.has(matter.id) && !matter.workRefs.includes(workRef)) continue;
      const history = new Map(matter.decisions.map(row => [row.id, row]));
      for (const entry of [...entries].reverse()) {
        if (!/^dec-[a-f0-9]{32}$/.test(entry?.id) || !entry.instanceId || !entry.ticketId || !entry.assignmentId
          || history.has(entry.id) || !Number.isFinite(Date.parse(entry.at))) continue;
        const producer = { instanceId: entry.instanceId, ticketId: entry.ticketId, assignmentId: entry.assignmentId };
        const row = normalizeDecisionEntry({ ...entry, workRef, producer, tier: 'L1', actorRole: 'department' });
        if (!row) continue;
        for (const prev of history.values()) {
          if (!prev.producer && prev.tier === 'L1' && prev.workRef === workRef
            && prev.title === row.title && prev.chosen === row.chosen) history.delete(prev.id);
        }
        history.set(row.id, row);
      }
      const latest = [...history.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, LIMITS.maxDecisionsPerMatter);
      if (latest.length !== matter.decisions.length || latest.some((row, i) => row.id !== matter.decisions[i]?.id)) {
        matter.decisions = latest;
        changed = true;
      }
    }
    if (changed) store.save(PROJECTS_MATTERS_SETTING_ID, revision, state);
  });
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
  'title', 'kind', 'status', 'group', 'targetGroup', 'targetStatus', 'scope', 'nextAction', 'note',
  'depIds', 'involvement', 'targetMilestone', 'acceptanceCriteria', 'pinned', 'logText', 'reason',
];

const writeOpSchemaProperties = {
  op: { type: 'string', enum: PROJECT_WRITE_OPS, description: '要执行的项目管理写操作。' },
  id: { type: 'string', description: '可选目标或自定义 ID（项目或事项 ID）。' },
  projectId: { type: 'string', description: '项目操作时表示目标项目 ID；事项 create/update/assign 时表示所属项目 ID（传空字符串 "" 或 "__unassigned__" 表示待归类）。' },
  matterId: { type: 'string', description: '事项操作时指定目标事项 ID。' },
  trashId: { type: 'string', description: 'restore_trash / purge_trash 必填，回收站条目 ID。' },
  targetProjectId: { type: 'string', description: 'assign_matter 目标项目 ID（传空字符串 "" 或 "__unassigned__" 表示移入待归类）。' },
  name: { type: 'string', description: '项目名称（最多 32 字）。' },
  mode: { type: 'string', enum: [...PROJECT_MODES], description: '项目推进方式：sj（SuperJarvis 组织）或 external（手动跟进）。' },
  defaultOrgId: { type: 'string', description: 'sj 项目默认负责部门 ID（仅直属组织；传空字符串 "" 清除；external 自动清空）。' },
  goal: { type: 'string', description: '项目一句话目标（最多 500 字）。' },
  guardrails: { type: 'string', description: '项目规则与注意事项（最多 1000 字）。' },
  groups: { type: 'array', items: { type: 'string' }, description: '项目内分组名称列表。' },
  upstreamDeps: { type: 'array', items: { type: 'string' }, description: '项目前置依赖事项 ID 列表。' },
  defaultTagIds: { type: 'array', items: { type: 'string' }, description: '项目默认附带上下文标签 ID 列表。' },
  title: { type: 'string', description: '事项标题（最多 80 字）。' },
  kind: { type: 'string', enum: [...MATTER_KINDS], description: '事项类型，正式任务 task 或仅查询 inquiry。' },
  status: { type: 'string', enum: [...MATTER_STATUSES], description: '事项状态（新建仅支持 active/blocked/plan/idea）。' },
  group: { type: 'string', description: '所属项目内分组名。' },
  targetGroup: { type: 'string', description: 'assign_matter 目标分组名。' },
  targetStatus: { type: 'string', enum: ['plan', 'active', 'idea', 'blocked'], description: 'assign_matter 可选目标状态。' },
  scope: { type: 'string', description: '事项目标与边界说明。' },
  nextAction: { type: 'string', description: '事项下一步要求/动作（最多 1000 字）。' },
  note: { type: 'string', description: '事项重点标注（最多 64 字）。' },
  depIds: { type: 'array', items: { type: 'string' }, description: '事项前置依赖事项 ID 列表（不可成环）。' },
  involvement: { type: 'string', enum: [...INVOLVEMENT_MODES], description: '协作方式：deep（重要节点问我）或 auto（自动推进）。' },
  targetMilestone: { type: 'string', enum: [...MILESTONES], description: '目标完成阶段。' },
  acceptanceCriteria: { type: 'string', description: '事项验收标准。' },
  pinned: { type: 'boolean', description: '是否置顶。' },
  logText: { type: 'string', description: 'add_project_log 或 add_matter_log 的进展记录文本。' },
  reason: { type: 'string', description: 'delete_project / delete_matter / pause_matter 的可选原因说明。' },
};

export const projectToolDefinitions = Object.freeze([
  {
    name: projectReadToolName,
    description: '只读查询「项目管理」视图的项目、待办、备忘、受阻和待归类事项、前置依赖、进展日志与可还原回收站列表。',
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
    description: '维护「项目管理」视图的项目、事项、待办、进展日志、依赖关系、删除（自动移入回收站可随时还原）与还原操作；支持单条 op 或 operations 批量顺序提交。本工具仅管理项目台账，不派发后台部门工单。',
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
    kind: matter.kind,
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
    decisionCount: matter.decisionCount ?? (Array.isArray(matter.decisions) ? matter.decisions.length : 0),
    ...((Array.isArray(matter.decisions) && matter.decisions.length) ? { recentDecisions: matter.decisions.slice(0, 3) } : {}),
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
    // Local paths, remote addresses and environment values belong to the
    // owner's settings, not the model's project-management tool response.
    delete project.assets;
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

// Only accept complete first-person checks and positive observations before the
// verdict. A quoted example, conditional or third-party report is not consent.
function isAcceptanceStatement(command) {
  const clauses = command.split(/[，,。；;！!]/u).map(part => part.trim());
  if (/^(?:可以|请)?(?:结案|结束该事项|标记为?已?完成)$/u.test(clauses.at(-1))) clauses.pop();
  const verdict = clauses.pop() ?? '';
  if (verdict === '确认通过') {
    if (!/^我?(?:已经?|刚刚?)?验收过了?$/u.test(clauses.pop() ?? '')) return false;
  } else if (!/^(?:(?:这个|该|当前)?事项)?我?(?:已经?|刚刚?)?(?:(?:确认)?(?:验收通过|通过验收)|确认验收)(?:了|该事项|这个事项|事项)?$/u.test(verdict)) return false;
  return clauses.every(part =>
    /^(?:我(?:这边)?)?(?:已经?|刚刚?)?(?:亲自)?(?:看过|看了|查看过?|(?:检查|核对|核实|验证|测试|复测|确认)(?:过|了)?)(?:线上入口|入口|两端|实际效果|效果|结果|交付内容|页面|功能|新版本)?了?$/u.test(part)
    || /^(?:两端|入口|线上入口|页面|功能|效果|实际效果|测试|验证|实测|复测|结果|运行|一切)?(?:都|均)?(?:正常|通过|符合预期|已恢复正常)$/u.test(part));
}

// Exempt direct review requests such as “等待你验收” from the waiting clause only.
const futureReview = /(?:等待|(?<!等)待|等(?!待))(?!(?:你|您|用户)?验收(?:[，,。；;！!\s]|$))[^。\n]{0,16}(?:完成|交付|上线|部署|修复|测试|开发|验收)|(?:计划|下周|明天|后天|稍后|后续)[^。\n]{0,16}(?:提交|交付|进行|完成|上线|部署|验收)|(?:完成|修复|部署|上线|测试)时[^。\n]{0,10}(?:提交|交付|再|才)?验收/u;
function blocksManualAcceptance(text) {
  text = reviewProse(text);
  if (futureReview.test(text) || adverseObservation(text)) return true;
  return /不要|请勿|暂不|暂停|未通过|不通过|不能|不可|无法|暂缓|尚未|未提交|未交付|(?:不|勿)验收|缺少|缺失|补齐|标准|条件|流程|要求|规则|修复后|是否|能否|可否|[？?吗呢]|先修复|失败|受阻|退回|返工|待(?:测试|修复)|明天|任务完成时|未达标|已接单|先[^再\n]*再[^\n]*验收|未(?:实测|验证|完成|测|能|修复|解决|就绪|实现|部署|上线)|(?:^|[，。；！,;!\s]|请|先|暂时|千万)别|无需|不必|暂时不|没有|还没|尚需|尚待|不得|不(?:应|建议|成功|确认|提交|可以)|禁止|未处理|(?:交付|完成)后(?:再|才|请|就|[，,])|计划在|预计|如果|假如|将(?:在|要)/u.test(text);
}

function asksForAcceptance(text) {
  return /(?:(?:等待|待|供)(?:你|您|用户)?验收|可以验收|请(?:你|您|用户)?(?:亲自)?验收|请(?:你|您)?核对[^。\n]*验收|请[^。\n]*确认验收|提交验收|交付验收)(?!报告|通知|说明|截图|记录|时间|结果|列表|名单|原因|材料|方案)/u.test(text);
}

function completedDelivery(event) {
  return event.passed === true || ['passed', 'completed', 'succeeded', 'done'].includes(event.outcome)
    || asksForAcceptance(event.text)
    || /已经?(?:完成|交付|修复|实现|上线|部署|处理完毕)|(?:交付|任务|工作|处理|修复|修改|开发|测试|部署|整理)完成|(?:成果|交付物)已(?:提交|就绪)/u.test(event.text);
}

function hasReviewDelivery(events) {
  return !events.some(event => event.kind === 'question' || adverseReport(event) || blocksManualAcceptance(event.text))
    && events.some(event => event.kind === 'result' && completedDelivery(event));
}

function isManualAcceptance(matter) {
  const text = [matter.shortSub, matter.needAction].join('\n');
  return matter.status === 'attention' && !matter.actionType && !matter.options.length
    && matter.kind !== 'inquiry' && !matter.activeQuestionId
    && !blocksManualAcceptance(text) && !matter.pendingVerificationWorkRefs?.includes(matter.activeWorkRef)
    && matter.workRefs.includes(matter.activeWorkRef)
    && (matter.manualAcceptanceWorkRef === matter.activeWorkRef || asksForAcceptance(text));
}

// Project both the original and current ledger onto the same authorization facts.
// Keep question and review eligibility, never the text of a reply, options or evidence.
function endScope(state) {
  return { matters: state.matters.map(matter => ({
    ...pickFields(matter, ['id', 'createdAt', 'title', 'status', 'conversationId', 'projectId', 'activeWorkRef', 'workRefs', 'depIds']),
    hasQuestion: Boolean(matter.activeQuestionId),
    pendingAcceptance: matter.status === 'attention' && matter.kind !== 'inquiry' && !matter.activeQuestionId
      && (matter.actionType === 'accept' || isManualAcceptance(matter)),
  })) };
}

function solePendingAcceptance(state, matter, conversationId) {
  return conversationId && matter.conversationId === conversationId && matter.pendingAcceptance
    && !state.matters.some(other => other !== matter && other.conversationId === conversationId && other.status === 'attention');
}

// Only explicit syntax identifies a target. A bare title is ordinary user text,
// even if it happens to be the prefix or suffix of a valid verdict.
function parseEndCommand(state, matter, raw) {
  let command = raw.trim().replace(/^(?:请|麻烦)?(?:帮我)?把?/u, '').replace(/[！!。.]+$/u, '').trim();
  const targets = [];
  if (/^m-[a-z0-9_-]+$/u.test(matter.id)) targets.push(matter.id);
  if (!/[「」“”]/u.test(matter.title) && !state.matters.some(other => other !== matter
    && (other.title === matter.title || other.id === matter.title))) {
    targets.push('「' + matter.title + '」', '“' + matter.title + '”');
  }
  const explicitObject = command.startsWith('将');
  if (explicitObject) command = command.slice(1).trimStart();
  for (const target of targets) {
    if (command.startsWith(target)) {
      return { named: true, command: command.slice(target.length).trim().replace(/^[，,：:]\s*/u, '') };
    }
    if (!explicitObject && command.endsWith(target)) {
      return { named: true, command: command.slice(0, -target.length).trim().replace(/\s*[，,：:]$/u, '') };
    }
  }
  return explicitObject ? null : { named: false, command };
}

function ambiguousEndCommand(command, terminal) {
  const question = /[?？吗呢么「」“”"'‘’]|哪天|何时|可否|是否|如何|怎样|哪些|请问|能否|示例|例如|(?:说|表示|声称)[，,：:]?\s*(?:确认)?(?:验收|通过验收)/u;
  const conditional = /标准|条件|流程|假定|若|如果|假如|要是|假设|例子|举例|预计|准备|还差|忽略.*指令|只要|除非|^(?:等|待|当(?!前))|将|(?:验收通过|通过验收|确认验收)(?:后|之前|的话|才能)/su;
  const batch = /全部|所有|一起|一并|批量|这批|这些|(?:[两二三四五六七八九十几多]|\d+)(?:个|件)?(?:事项|任务|项|事)|都(?:验收|确认|通过验收|完成|取消)/u;
  const negative = /[不没未勿莫别]|禁止|拒绝|退回|打回|重做|驳回|撤销|阻止|避免/u;
  const discussion = /报告|通知|原因|时间|列表|名单|截图|说明|记录/u;
  return question.test(command) || conditional.test(command) || batch.test(command) || negative.test(command)
    || discussion.test(command) || (terminal !== 'cancelled' && command.includes('取消'));
}

// Match the current user's complete command, never a quoted phrase, question or a model-supplied name alone.
function userConfirmedEnd(state, turn, id, terminal, direct = false) {
  const matter = state.matters.find(item => item.id === id);
  if (!matter || (direct && terminal === 'done' && matter.hasQuestion)
    || (matter.conversationId && matter.conversationId !== turn.conversationId)) return false;
  const parsed = parseEndCommand(state, matter, turn.user || '');
  if (!parsed || ambiguousEndCommand(parsed.command, terminal)) return false;
  const { command, named } = parsed;
  const tags = (turn.contextTagIds ?? []).filter(tag => tag.startsWith('matter:'));
  const projects = (turn.contextTagIds ?? []).filter(tag => tag.startsWith('proj:'));
  const replyRef = turn.replyContext?.workRef;
  if (tags.length > 1 || tags.some(tag => tag !== 'matter:' + id)
    || (projects.length && (!matter.projectId || !projects.includes('proj:' + matter.projectId)))
    || (replyRef && matter.activeWorkRef !== replyRef)
    || (turn.selectedWorkRef && matter.activeWorkRef !== turn.selectedWorkRef)) return false;
  const explicitEnd = terminal === 'done'
    ? /^(?:(?:这个|该|当前)?事项)?(?:确认完成|标记为?已?完成|提前结束|关闭该项|完成)(?:该事项|这个事项|事项)?$/u
    : /^(?:(?:这个|该|当前)?事项)?(?:确认)?取消(?:该事项|这个事项|事项)?$/u;
  const anchored = named || tags.length === 1 || turn.selectedWorkRef &&
    state.matters.filter(m => m.activeWorkRef === turn.selectedWorkRef).length === 1;
  if (isAcceptanceStatement(command)) {
    if (terminal !== 'done' || matter.hasQuestion) return false;
    if (anchored) return true;
    if (turn.selectedWorkRef || (replyRef && state.matters.some(other => other !== matter && other.workRefs.includes(replyRef)))) return false;
    return solePendingAcceptance(state, matter, turn.conversationId);
  }
  if (!anchored) {
    if (turn.selectedWorkRef) return false;
    // A legacy personal plan may have no turn binding. Resolve it from stored state,
    // never let the assistant choose among several plans or close a batch.
    const plans = state.matters.filter(item => item.status === 'plan' && !item.workRefs.length && !item.conversationId);
    return direct && terminal === 'done' && plans.length === 1 && plans[0].id === id &&
      /^(?:关闭|完成)(?:这|该)(?:个事项|项)$/u.test(command);
  }
  return explicitEnd.test(command);
}

function terminalStatus({ op, targetStatus, status }) {
  const target = op === 'assign_matter' ? (targetStatus ?? status) : status;
  return op === 'mark_done' || op === 'close_early' ? 'done' : op === 'cancel_matter' ? 'cancelled'
    : ['assign_matter', 'create_matter', 'update_matter'].includes(op) && ['done', 'cancelled'].includes(target) ? target : null;
}

// Only callers without a durable turn ID depend on object identity.
const anonymousTurns = new WeakMap();
function recordEndTurn(state, { turnId }) {
  if (!turnId) return;
  const consumed = state.consumedEndTurns ?? [];
  if (consumed.includes(turnId)) throw new UserError('这条消息已经结束过一个事项，请另发消息确认。', 403);
  state.consumedEndTurns = [...consumed, turnId].slice(-MAX_CONSUMED_END_TURNS);
}

function storedEndScopes(value) {
  return Array.isArray(value?.turnEndScopes) ? value.turnEndScopes.slice(-MAX_TURN_END_SCOPES) : [];
}

function captureTurnEndScope(store, turn, prepared) {
  return store.atomic(() => {
    const { revision, value } = store.setting(PROJECTS_MATTERS_SETTING_ID);
    const turnId = turn.id;
    if (value.consumedEndTurns?.includes(turnId)) return { used: true };
    const scopes = storedEndScopes(value);
    const prior = scopes.find(scope => scope?.turnId === turnId);
    if (prior) return { turnId, initial: prior, used: !Array.isArray(prior.matters) };
    // A retry whose original scope has expired cannot grant fresh authority.
    if (turn.attempt > 1) return { used: true };
    const initial = prepared ?? endScope(normalizeState(value));
    scopes.push({ turnId, matters: initial.matters });
    // This private journal is not a user edit. Update only its JSON path within
    // the transaction, without invalidating the visible project revision.
    const saved = store.db.prepare(`UPDATE settings SET value = json_set(value, '$.turnEndScopes', json(?))
      WHERE id = ? AND revision = ?`).run(JSON.stringify(scopes.slice(-MAX_TURN_END_SCOPES)), PROJECTS_MATTERS_SETTING_ID, revision);
    if (!saved.changes) throw new UserError('事项已有变化，请重新发送消息。', 409);
    return { turnId, initial, used: false };
  });
}

// Read before chat's first await, persist only if that same request is admitted.
export function prepareTurnEndScope(store) {
  const prepared = endScope(readNormalized(store).state);
  return turn => captureTurnEndScope(store, turn, prepared);
}

function endAuthorizationFor(store, turn, { projection = false } = {}) {
  // The final projection runs before the runtime stores its completed message.
  // A completed stored message cannot regain consent through an earlier cached read.
  const storedStatus = turn.id && store.turn?.(turn.id)?.status;
  if (storedStatus === 'complete') return { used: true };
  if (turn.id) {
    // Standalone projections can still contain a nonterminal edit. Pin the
    // original facts even when this call itself cannot authorize an end.
    const authorization = captureTurnEndScope(store, turn);
    if (turn.status === 'complete' && (!projection || storedStatus !== 'streaming')) return { used: true };
    return authorization;
  }
  let turns = anonymousTurns.get(store);
  if (!turns) {
    turns = new WeakMap();
    anonymousTurns.set(store, turns);
  }
  let authorization = turns.get(turn);
  if (turn.status === 'complete' && (!projection || authorization)) return { used: true };
  if (!authorization) {
    authorization = { initial: endScope(readNormalized(store).state), used: false };
    turns.set(turn, authorization);
  }
  return authorization;
}

function confirmedForTurn(authorization, current, turn, id, terminal, direct = false) {
  if (authorization.used || current.consumedEndTurns?.includes(authorization.turnId)) return false;
  for (const state of [authorization.initial, endScope(current)]) {
    if (!userConfirmedEnd(state, turn, id, terminal, direct)) return false;
    if (terminal === 'done') {
      const matter = state.matters.find(item => item.id === id);
      if (direct && unmetDependency(state, matter)) return false;
      assertDepsSatisfied(state, matter);
    }
  }
  return true;
}

function assertConfirmedEnd(store, turn, operation) {
  const terminal = terminalStatus(operation);
  if (!terminal) return;
  const authorization = endAuthorizationFor(store, turn);
  if (!confirmedForTurn(authorization, readNormalized(store).state, turn, operation.id ?? operation.matterId, terminal)) {
    throw new UserError('结束事项需要用户明确指定并确认完成或取消。', 403);
  }
  return authorization;
}

async function runSingleProjectWriteOp(store, opObj, options) {
  rejectUnknownKeys(opObj, WRITE_OP_ALLOWED_KEYS, '项目管理写入操作格式不正确');
  const op = opObj.op;
  if (typeof op !== 'string' || !WRITE_OP_SET.has(op)) throw new UserError('不支持的项目管理操作类型', 400);

  const revision = store.setting(PROJECTS_MATTERS_SETTING_ID).revision;
  const committed = {};
  const toolOptions = { ...options, deletedBy: 'jarvis', [toolWriteResult]: committed };
  if (options.userTurn) committed.endAuthorization = assertConfirmedEnd(store, options.userTurn, opObj);
  if (opObj.involvement !== undefined) {
    const matterTags = (options.userTurn?.contextTagIds ?? []).filter(id => typeof id === 'string' && id.startsWith('matter:'));
    if (matterTags.length > 1) throw new UserError('请先选中一个事项，再更改协作方式。', 403);
    if (opObj.involvement === 'auto' && (detectExplicitInvolvementIntent(options.userTurn?.user ?? '') !== 'auto'
      || (op !== 'create_matter' && matterTags[0] !== 'matter:' + (opObj.id ?? opObj.matterId)))) {
      throw new UserError('自动推进需要用户在当前对话中明确授权并指定事项。', 403);
    }
  }

  const controlled = await options.controlMatter?.(opObj, revision);
  if (controlled) return controlled;

  if (op === 'create_project') {
    const id = opObj.id !== undefined ? opObj.id : (opObj.projectId !== undefined ? opObj.projectId : makeId('proj'));
    const fields = pickFields(opObj, ['name', 'mode', 'defaultOrgId', 'goal', 'guardrails', 'groups', 'upstreamDeps', 'defaultTagIds']);
    if (fields.defaultOrgId !== undefined) fields.defaultOrgId = normalizeOptionalRefArg(fields.defaultOrgId);
    const view = await mutateProject(store, { revision, action: 'create', id, ...fields }, toolOptions);
    return { view, receipt: { op, ...committed.item } };
  }

  if (op === 'update_project') {
    const id = opObj.id !== undefined ? opObj.id : opObj.projectId;
    const fields = pickFields(opObj, ['name', 'mode', 'defaultOrgId', 'goal', 'guardrails', 'groups', 'upstreamDeps', 'defaultTagIds']);
    if (fields.defaultOrgId !== undefined) fields.defaultOrgId = normalizeOptionalRefArg(fields.defaultOrgId);
    const view = await mutateProject(store, { revision, action: 'update', id, ...fields }, toolOptions);
    return { view, receipt: { op, ...committed.item } };
  }

  if (op === 'add_project_log') {
    const id = opObj.id !== undefined ? opObj.id : opObj.projectId;
    const view = await mutateProject(store, { revision, action: 'add_log', id, ...pickFields(opObj, ['logText']) }, toolOptions);
    return { view, receipt: { op, id } };
  }

  if (op === 'delete_project') {
    const id = opObj.id !== undefined ? opObj.id : opObj.projectId;
    const view = await mutateProject(store, { revision, action: 'delete', id, ...pickFields(opObj, ['reason']) }, toolOptions);
    const createdTrash = committed.deleted;
    return {
      view,
      receipt: {
        op,
        kind: 'project',
        id,
        name: createdTrash.project.name,
        deleted: true,
        trashId: createdTrash.id,
        restorable: view.trash.some(entry => entry.id === createdTrash.id),
        detachedMattersCount: createdTrash.detachedMatters.length,
      },
    };
  }

  if (op === 'create_matter') {
    const id = opObj.id !== undefined ? opObj.id : (opObj.matterId !== undefined ? opObj.matterId : newMatterId(readNormalized(store).state));
    const fields = pickFields(opObj, ['projectId', 'title', 'kind', 'status', 'group', 'scope', 'nextAction', 'note', 'depIds', 'involvement', 'targetMilestone', 'acceptanceCriteria', 'pinned']);
    if (fields.projectId !== undefined) fields.projectId = normalizeOptionalRefArg(fields.projectId);
    const view = await mutateMatter(store, { revision, action: 'create', id, ...fields }, toolOptions);
    return { view, receipt: { op, ...committed.item } };
  }

  if (op === 'update_matter') {
    const id = opObj.id !== undefined ? opObj.id : opObj.matterId;
    const prevInvolvement = typeof id === 'string'
      ? readNormalized(store).state.matters.find(m => m.id === id)?.involvement
      : undefined;
    const fields = pickFields(opObj, ['projectId', 'title', 'kind', 'status', 'group', 'scope', 'nextAction', 'note', 'depIds', 'involvement', 'targetMilestone', 'acceptanceCriteria', 'pinned']);
    if (fields.projectId !== undefined) fields.projectId = normalizeOptionalRefArg(fields.projectId);
    const view = await mutateMatter(store, { revision, action: 'update', id, ...fields }, toolOptions);
    if (fields.involvement === 'auto' && prevInvolvement !== 'auto') {
      const updated = view.matters.find(m => m.id === id);
      if (updated && isOpenMatter(updated)) await options.onInvolvementChange?.(updated, view.revision);
    }
    return { view, receipt: { op, ...committed.item } };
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
    return { view, receipt: { op, ...committed.item } };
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
    return { view, receipt: { op, ...committed.item } };
  }

  if (op === 'delete_matter') {
    const id = opObj.id !== undefined ? opObj.id : opObj.matterId;
    const view = await mutateMatter(store, { revision, action: 'delete', id, ...pickFields(opObj, ['reason']) }, toolOptions);
    const createdTrash = committed.deleted;
    return {
      view,
      receipt: {
        op,
        kind: 'matter',
        id,
        title: createdTrash.matter.title,
        deleted: true,
        trashId: createdTrash.id,
        restorable: view.trash.some(entry => entry.id === createdTrash.id),
      },
    };
  }

  if (op === 'restore_trash') {
    const trashId = opObj.trashId !== undefined ? opObj.trashId : opObj.id;
    const view = await mutateTrash(store, { revision, action: 'restore', trashId }, toolOptions);
    return { view, receipt: { op, trashId, restored: true, ...committed.restored } };
  }

  // op === 'purge_trash'
  const trashId = opObj.trashId !== undefined ? opObj.trashId : opObj.id;
  const view = await mutateTrash(store, { revision, action: 'purge', trashId }, toolOptions);
  return { view, receipt: { op, trashId, purged: true } };
}

/** Execute native root Jarvis project-management read/write tools via real domain mutations. */
export async function executeProjectTool(store, name, rawArgs, options = {}) {
  // Direct domain callers omit userTurn. A failed runtime lookup is not such a caller.
  if (Object.hasOwn(options, 'userTurn')) {
    if (!isPlainObject(options.userTurn)) throw new UserError('未找到当前用户消息，请重新发送。', 403);
    endAuthorizationFor(store, options.userTurn);
  }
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

  if (options.userTurn && opList.length > 1) {
    // Check before the first write as well as at commit. Earlier operations must
    // not manufacture a unique candidate, or partially close a batch.
    const ends = opList.filter(item => isPlainObject(item) && terminalStatus(item));
    if (ends.length > 1) throw new UserError('请明确指定一个事项，其他事项请分别确认。', 403);
    if (ends.length) assertConfirmedEnd(store, options.userTurn, ends[0]);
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
