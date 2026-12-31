import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { defaultModel, UserError } from './config.mjs';
import { ensureContextTagsSetting, sameContextTagIds } from './context-tags.mjs';
import {
  detectExplicitInvolvementIntent, ensureProjectsMattersSetting, hasAutonomyGrant, isWorkRef,
  LIMITS, PROJECTS_MATTERS_SETTING_ID as projectsId,
} from './projects-matters.mjs';

const allowance = LIMITS.maxAutoContinuePerMatter;
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const scopeDigest = (matter, project) => digest([matter.id, matter.projectId, matter.title, matter.scope, matter.targetMilestone,
  matter.acceptanceCriteria, project?.goal, project?.guardrails, ...(project?.assets ? [project.assets] : [])]);
const messageDigest = turn => digest([turn.id, turn.source, turn.role, turn.human, turn.user, turn.createdAt,
  turn.conversationId, turn.generation, turn.contextTagIds, turn.selectedWorkRef]);

const quotedAsset = /`[^`\r\n]+`|"[^"\r\n]+"|'[^'\r\n]+'|“[^”\r\n]+”|‘[^’\r\n]+’|「[^」\r\n]+」|『[^』\r\n]+』|《[^》\r\n]+》/u;
const pathCharacter = /[\p{L}\p{M}\p{N}_./@+$~-]/u;
const fileExtension = /\.[a-z0-9]{1,16}/iu;
const filePattern = new RegExp(pathCharacter.source + '+' + fileExtension.source, 'iu');
const pathPattern = new RegExp('(?:' + filePattern.source + '|' + pathCharacter.source + '+' +
  /\/[\p{L}\p{M}\p{N}_.@+$~-]+/u.source + ')', 'iu');
const barePath = new RegExp('^' + pathPattern.source + '$', 'iu');
const pathToken = new RegExp('(?<!' + pathCharacter.source + ')' + pathPattern.source + '(?![\\w\\p{M}./@+$~-])', 'giu');
const trailingPath = new RegExp('(?:^|\\s)(' + pathPattern.source + ')$', 'iu');
const quotes = new RegExp(quotedAsset.source, 'gu');
const isQuoted = item => quotedAsset.exec(item)?.[0] === item;
const maskQuotes = item => item.replace(quotes, name => '_'.repeat(name.length));
const targetName = item => (isQuoted(item) ? item.slice(1, -1) : item).replace(/^\.\//u, '');
const quotedCleanFile = /^(?!\.+$)(?=.*[A-Za-z])[A-Za-z0-9._@+$~-]+$/u;
const nextInstruction = /^(?:请|先|再|然后|并|同时|另外)*(?:调整|添加|创建|打开|更换|替换|修改|改动|删除|编辑|更新|保留|复用|沿用|重?命名|改名|定名|另存|保存|导出|输出|不要|禁止|不得|能否|是否|可否|请问)/u;
const directivePrefix = /^(?:must_reuse|must_not_touch|(?:请|先|再|然后|并|同时|另外|务必|必须|一定要|不要|禁止|不得|严禁|不许|不能|别)+(?:调整|添加|创建|打开|更换|替换|修改|改动|删除|编辑|更新|保留|复用|沿用|触碰|碰|动|改|覆盖|更改))/iu;
function isBareAssetFilename(item) {
  const name = item.trim();
  if (isQuoted(name)) return true;
  if (!name || /[?？]|[吗么呢]$/u.test(name)) return false;
  return barePath.test(name) && !/^v?\d+(?:\.\d+)+$/i.test(name) &&
    !/^(?:请问|(?:能不能|可不可以|要不要|需不需要|行不行|好不好)(?:只|先|再|改|修改|调整|删除|替换|复用|沿用))/u.test(name);
}

// Walk the original text once. Offsets preserve the signed instruction,
// including whitespace and separators between its targets. A quoted name
// is indivisible. 和 in 和平.png is part of the name, unlike a.png和b.png.
const contrast = /(?:但是|但|不过|却|而是)/u;
const boundaries = new RegExp(quotedAsset.source + '|' + contrast.source +
  '|以及|并且|同时|另外|而且|[，,、;；和与及跟并且&。！!?？\\r\\n]|$', 'gu');
const fileTokens = new RegExp(quotedAsset.source + '|' + pathToken.source, 'giu');
const trailingJoin = /(?:以及|并且|同时|另外|而且|[、和与及跟&])[\s，,；;:：….\p{Pd}~～−]*$/u;
const brokenLine = /(?:以及|并且|同时|另外|而且|[、和与及跟&，,;；:：….\p{Pd}~～−])\s*$/u;
const listNumber = /(?:[0-9０-９]+|[一二三四五六七八九十百零〇壹贰叁肆伍陆柒捌玖拾]+|[Ⅰ-Ⅻⅰ-ⅻ]+)/u;
const dottedItem = /\.(?=[^\S\r\n]|[“"'`「『《\p{Script=Han}])/u.source;
const listMarker = new RegExp('^[^\\S\\r\\n]*(?:' + [
  /[-*+•·][^\S\r\n]+/.source,
  listNumber.source + /[^\S\r\n]*/u.source + '(?:[、．)）]|' + dottedItem + ')',
  /[（(\[]/u.source + listNumber.source + /[)）\]]/u.source,
  /[①-⑳㉑-㉟㊱-㊿⓫-⓿⑴-⒇⒈-⒛]|[A-Za-zＡ-Ｚａ-ｚ][、．)）]/u.source,
].join('|') + ')[^\\S\\r\\n]*', 'iu');
// Use the entire filename after a compact number, without guessing its
// first character. A numeric stem needs a preceding marker or introduction.
const listBasename = new RegExp(/^[^/\s?？]+/u.source + fileExtension.source + '$', 'iu');
const lineBasename = new RegExp(/^[^/\r\n?？]+/u.source + fileExtension.source + '$', 'iu');
const listSplits = new RegExp(boundaries.source + '|\\s+', 'gu');
const listFilename = name => listBasename.test(name) || barePath.test(name) && !/[吗么呢]$/u.test(name);
function listedName(line, inList, isCatalogName) {
  const raw = line.trimEnd();
  const name = raw.replace(/[。！!；;，,、\s]+$/u, '');
  if (!name || /[?？吗么呢]$/u.test(name)) return;
  if (isCatalogName(raw)) return raw;
  if (name !== raw && isCatalogName(name)) return name;
  if (!inList || !(lineBasename.test(name) || listFilename(name))) return;
  // A file may contain spaces, but two names or a separate instruction
  // on the same line still need to be parsed individually.
  if (/\s/u.test(name) && directiveHead(name, isCatalogName)) return;
  for (const part of name.matchAll(listSplits))
    if (part[0] && fileEnding.test(name.slice(0, part.index))) return;
  return name;
}
function lineMarker(line, inList, isCatalogName) {
  const standard = listMarker.exec(line);
  const marker = standard ?? /^[^\S\r\n]*\d{1,3}\./u.exec(line);
  if (!marker) return null;
  const size = marker[0].length, body = line.slice(size);
  const filename = listedName(body, inList, isCatalogName);
  if (standard || filename) return { size, filename };
  const name = /^[^\s。！？?!；;，,、]+/u.exec(body)?.[0];
  return name && (inList || !/^\d/u.test(name)) && listFilename(name) ? { size } : null;
}
const shortListLabel = /^[\p{L}\p{N}]{1,16}[、:：]/u;
const clauseJoin = /(?:并且|同时|另外|而且|以及|[，,；;并且、和与及跟&])\s*$/u;
const bareReuse = /^(?:复用|沿用|使用原有|保留原有)(?!\.)/u;
const fileEnding = new RegExp(fileExtension.source + '\\s*$', 'iu');
const concession = /^(?:无论|不管|不论).*?(?<!是否|能否|可否)(?=(?:都|也|仍然|仍)?(?:务必|必须|不得|禁止|不要|不能|不许|请务必|直接复用|直接沿用))/u;
const interrogativeWord = /能否|可否|能不能|可不可以|是否|要不要|需不需要|行不行|好不好|如何|怎么|怎样|为什么|为何|何时|什么时候|哪|谁|多少|请问/u;
const questionWord = new RegExp(interrogativeWord.source + '|可以', 'u');
const questionPrefix = /^(?:(?:请问|那么|那|另外|顺便问下|顺便|还|再|又|也|只|仅|先)\s*)*/u;
const questionOpening = new RegExp(questionPrefix.source + '(?:' + questionWord.source + ')', 'u');
const explicitQuestionMarker = /^(?:请问|能否|可否|能不能|可不可以|是否(?:可以|能|要|需要|允许)|要不要|需不需要|行不行|好不好|如何|怎么|怎样|为什么|为何|何时|什么时候)/u;
const modalOpening = new RegExp(questionPrefix.source +
  '(?:[我你您他她它咱们大家这那]|得|该|能|可|要|需要|需(?!要)|想|会|应该|应当|允许|支持|方便|准备|打算|必须|务必)(?!\\.[a-z0-9])', 'iu');
const repeatedVerb = /([A-Za-z\p{Script=Han}])不\1/iu;
// The scope of an unquoted question is resolved against published names.
const questionPredicate = /^(?:请问|那么|那|另外|顺便问下)?\s*(?:能否|可否|能不能|可以|可不可以|是否(?:可以|能够|能|要|需要|允许)?|要不要|需不需要)\s*(?:只|仅|先|再|顺便|一起)?\s*(?:把|将|修改|改动|改(?!动)|调整|替换|换|删除|删掉|复用|沿用|使用|动|碰)(?!\.)/u;
const ambiguousRequest = /^(?:能否|是否|可否)(?:只|仅|把|将|可以|能够|允许)(?:改|修改|调整|删除|替换|换|用|复用|沿用)[^.]/u;
// Relative clauses describe the object. Consume the complete verb before
// testing 的 so 改动的 cannot backtrack to the shorter imperative 改.
const editAction = /(?:修改|改动|更改|变更|编辑|替换|更换|删除|移除|覆盖|调整|触碰|碰|动|改(?!动))/u;
const editProhibitionBody = new RegExp(
  /(?:禁止|不要|不得|严禁|不许|不能|不可|不准|不允许|切勿|请勿|(?<![特分个识区判级类])别)\s*(?:去|再去|再次|再|继续|随便|随意|擅自)?\s*/u.source +
  editAction.source, 'u');
const protectedVerb = new RegExp('(?:must_not_touch\\s*[:：]|' + editProhibitionBody.source + ')(?!\\s*的)', 'iu');
const reuseAction = /(?:复用|沿用|使用原有|保留原有)(?!\s*的)/u;
const reuseVerb = new RegExp(reuseAction.source + /|基于(?!\s*的)|must_reuse\s*[:：]/u.source, 'iu');
const noRewrite = /\bno_rewrite\b(?!\s*[:：=]\s*(?:false|0))|(?:不要|别|禁止|不得|不许|不能)\s*(?:重写|重做|另起炉灶|从头(?:写|做))(?!\s*的)/iu;
const strictRetention = /(?:(?:严格|原样|完整)\s*保留|保留\s*原样)(?!\s*的)/u;
const instructionVerb = new RegExp([protectedVerb, strictRetention, reuseVerb, noRewrite].map(re => re.source).join('|'), 'iu');
const mandatory = new RegExp(/must_reuse\s*[:：]|(?:务必|一定要|必须|强制|需要|应当|直接|继续|仍然|依然|请)\s*/u.source + reuseAction.source, 'iu');
const contextualReuse = new RegExp(/^([^\r\n]*?)/u.source + reuseAction.source, 'u');
const pastPredicate = /(?<!不得|不能|不要|禁止|严禁)(?:已经|已|曾经|曾|刚才|刚刚|上次|之前|昨天|昨日|先前|原先)\s*(?:已经|已|曾)?\s*$/u;
const pastContext = /昨天|昨日|上次|之前|刚才|刚刚|曾经|原本|本来|先前|原先|已|曾/u;
const reuseModal = /(?:务必|一定要|一定|必须|强制|需要|需|应当|应该|得|该|要|还要|仍要|还得|请|麻烦|记得|记住|直接|原样|严格|继续|仍然|依然|一直|统一|固定|全部|一律|默认|优先|只|仅|先)/u;
const reuseCue = new RegExp(reuseModal.source + /(?:\s*(?:还要|仍要|还得|请|记得|记住|继续|直接|一直|统一|先|再|也|都))*\s*$/u.source, 'u');
const scopeCue = /[时里内中上下](?:\s*(?:再|也|都))*\s*$/u;
const reminder = /(?:千万|万万|一定|务必|请)?(?:(?:别|不要|切勿|请勿|勿|不可|不能)(?:忘了|忘记|漏了|漏掉|忽略|忽视)|不得不|不能不|不可不)/gu;
const reportedStatement = /(?:并|却)?(?:没说|没有说|未说|(?:没|没有|未)(?:要求|同意|允许|批准)|并非|并不是|不是说|未曾说|曾说|说过|以为|听说)/u;
const reportedReuse = new RegExp(reportedStatement.source + '|[“「『"\']', 'u');
const editAttribute = new RegExp('(?:' + editProhibitionBody.source +
  '|(?:不需要|无需|无须|不必|不用)\\s*(?:重绘|重写|' + editAction.source + '))\\s*的', 'gu');
const unchanged = new RegExp(/(?:不|未|没|无)\s*(?:(?:做|作|加|经|进行|有|任何)\s*)*/u.source +
  '(?:' + editAction.source + '|重绘|重写|裁剪|缩放|压缩|变形)(?:地|的)?', 'gu');
const matrixDenial = new RegExp([
  /严禁|禁止|切勿|请勿|千万别|千万不要|万万别|万万不要|绝不|决不|不得|不能|不可|不要|不许|不准|不允许|不应|不该|不必|不用|无需|无须|不再|并未|并非|未曾|不是要|不是说|不需要|不建议|不打算|不准备|不考虑|不希望|不强制|不要求|不想|不一定|没必要|的\s*未授权|取消|拒绝|避免|停止|放弃/u,
  /(?:不|没|未|(?<![特分个识区判级类])别|勿|禁止|严禁|不得|不要|不能|不许|不准|不允许)\s*(?:再|继续)?\s*(?:让|叫|使|令|允许|准许|容许)/u,
  /(?:^|[，,；;：:\s]|请|千万|万万)(?:别|勿)(?!忘了|忘记|漏了|漏掉|忽略|忽视)/u,
].map(re => re.source).join('|'), 'u');
const denialBeforeScope = new RegExp('(?:' + matrixDenial.source + '|^(?:请|千万|万万)?[不勿别])' +
  /\s*(?:再|继续|随意|擅自)?\s*(?:在|对|把|将|当|为|给|从|按|针对)/u.source, 'u');
const directNegation = /(?:不|没有|没|未|非|别|勿)\s*(?:(?:再|必|用|去|能|可|得|许|准|应|该|直接|原样|严格|继续|再次|重新)\s*)*$/u;
const placementResult = /(?:并且|并|且|再|然后|后|同时)?\s*(?:重?命名为|改名为|定名为|另存为|另存到|保存为|保存到|导出为|导出到|输出为|替换为|拷贝为|拷贝到|复制为|复制到|放到|放在|用于|用在)/u;
const placementResultStart = new RegExp('^\\s*' + placementResult.source, 'u');
const placementAction = new RegExp('(' + strictRetention.source + '|(?:复用|沿用)(?!\\s*的))', 'u');
const placementVerb = new RegExp(placementAction.source +
  '(?:\\s*(?:作为|当作|[到至在给于进入上为成作]|' + placementResult.source + ')\\s*[^，。！？；：\\r\\n?]+)?$', 'u');
const placedJoin = /^\s*(?:、|，|,|以及|和|与|及|跟|&)\s*/u;
// The first completed extension ends the file. Continue past dots or
// slashes inside a path, but do not consume a decimal in 按1.5倍.
const placedFile = new RegExp('^(?:' + quotedAsset.source + '|' + pathCharacter.source + '+?' +
  fileExtension.source + '(?![\\w\\p{M}./@+$~-]))', 'iu');
const modifierSpan = /^[^，,。！？；;：:\r\n?]{0,20}$/u;
const contrastCue = new RegExp('^(?:[\\s' + pathCharacter.source.slice(1, -1) + ']|、|&){0,48}?(?:[把将不未别勿没]|' +
  [reuseModal, matrixDenial, reportedReuse, instructionVerb, directivePrefix].map(re => re.source).join('|') + ')', 'iu');
const hypothetical = /如果|假如|若是|要是|比如|例如|譬如|假设|据说/u;
const preClauseSubject = /(?:(?:我|我们|咱|咱们|你|您|他|她|它|他们|她们|大家|别人|对方|客户|老板|用户)\s*(?:也|还|都|并|可|却)?\s*)?/u;
const prePathLead = new RegExp('^(?:' + hypothetical.source + '|(?:' + preClauseSubject.source +
  reportedStatement.source + '))(?![.])', 'u');
const trailingListMiddle = /^(?:(?:都|全|全部|一律|一起|一并|均|也|还|千万|万万|绝对|一定|务必|必须|强制|需要|需|应当|应该|得|该|要|请|麻烦|直接|原样|严格|继续|仍然|依然|一直|统一|只|仅)\s*)*$/u;
function extractPreVerbalFiles(before, isCatalogName) {
  const clean = before.replace(/^(?:请|务必|必须|把|将|\s)+/u, '');
  const placed = clean && placedFileList(clean, isCatalogName);
  if (placed && trailingListMiddle.test(placed.middle) &&
      placed.targets.every(name => namedFiles([name], isCatalogName).length > 0)) {
    return placed.targets;
  }
  return namedFiles([before], isCatalogName);
}
const reuse = new RegExp(/^(?:(?:请|麻烦|你|本次|此次|这次|这回|本轮|接下来|这个任务|这个事项|这项工作|修改|更新|任务|还|再|也|并|都)\s*)*(?:(?:要|需|需要|得|该|应该|应当|请|只|仅|先|继续|直接)\s*)?/u.source +
  reuseAction.source + /|(?:时|要|请|只|先)(?:复用|沿用)(?!\s*的)|沿用(?!\s*的)[^，,]{0,48}原[件稿图版]/u.source, 'iu');
const editOriginal = /(?:基于[^，,]{0,48}原[件稿图版文]|在(?:原稿|原件|原文|原图|原版|原文件|原有|原来|现有)[^，,]{0,32}(?:上|的基础上))[^，,]{0,32}(?:改|调整|编辑|修订|完善)/u;
const negative = /(?:不|未|无须|无需|不必|不用|不要|禁止|不能|不得|不再|不需要|没有要求|没说|没|别|请勿|切勿|严禁|并非|取消|并不要求|不要求|不建议|不想|无需再|不用再|曾说|说过|[“「『"'])\s*$/u;

function startsQuestion(item, marked) {
  const masked = maskQuotes(item);
  return questionOpening.test(masked) ||
    (marked || /[吗么呢]$/u.test(masked)) && (modalOpening.test(masked) || repeatedVerb.test(masked)) && !directiveHead(item);
}

// A word within a filename is not a separator. In particular, after 、 the
// next name has already begun unless another instruction follows the join.
function separatesItems(word, raw, before, after, initial, marked, isCatalogName) {
  if (/^\.[a-z0-9]/iu.test(after)) return false;
  if (contrast.test(word)) {
    const next = after.trimStart();
    if (!contrastCue.test(maskQuotes(next))) return false;
    if (!raw.trim()) {
      const joined = (word + after).trim();
      const candidate = joined.match(fileTokens)?.[0];
      return /[，,;；]\s*$/u.test(before) && !(candidate && joined.startsWith(candidate) && isCatalogName(candidate)) &&
        Boolean(directiveHead(next, isCatalogName));
    }
    // A contrast embedded in a literal stem is text, not a command.
    // A completed file on the left establishes a separate clause.
    const context = maskQuotes(raw);
    const head = instructionVerb.exec(context);
    const stem = head ? raw.slice(head.index + head[0].length).trimStart() : raw;
    const spelling = (stem + word + after).trim();
    const completed = fileEnding.test(stem) || pathPattern.test(maskQuotes(stem)) ||
      quotedAsset.test(stem) || Boolean(placementParts(raw, context, isCatalogName));
    if (barePath.test(spelling) && (isCatalogName(spelling) || stem && !completed &&
        !deniesReuse(context) && !instructionVerb.test(maskQuotes(next)) && !directiveHead(next, isCatalogName)))
      return false;
    return true;
  }
  if (/(?:复用|沿用|保留|保留\s*原样)(?:\s*(?:作为|当作|[到至在给于进入上为成作])\s*[^，,。！？；;：:\r\n?]*)?\s*$/u.test(raw) &&
      placementResultStart.test(word + after)) return false;
  // Splitting 并未 or 并非 at 并 would invert the user's meaning.
  if (word === '并' && /^\s*(?:未|非|不是)/u.test(after)) return false;
  // A conjunction joining locations within one prohibition is not a
  // boundary between commands (禁止在首页和活动页直接复用).
  const context = maskQuotes(raw);
  if (!instructionVerb.test(context) && deniesReuse(context.replace(reminder, '记得'))) return false;
  if (fileEnding.test(raw) || quotedAsset.test(raw)) return true;
  const next = after.trimStart();
  if (/\s$/u.test(raw) && /^\s/u.test(after) && isBareAssetFilename(next.replace(/[吗么呢]\s*$/u, ''))) return true;
  if (directiveHead(next) || marked && startsQuestion(next, true)) return true;
  if (raw.trim()) return false;
  if (!initial || /[\s，,、;；。！!?？]/u.test(initial) || isQuoted(next.trimEnd())) return true;
  if (/、\s*$/u.test(before)) return false;
  return word.length === 2;
}

function* materialSegments(text, continuingList, isCatalogName = () => false) {
  let from = 0, previous = 0, inList = false;
  let marker;
  const marks = [];
  for (const match of text.matchAll(boundaries)) {
    if (isQuoted(match[0])) continue;
    const lineStart = !from || /[\r\n]/u.test(text[from - 1]);
    if (!marks.length) {
      // Check the complete physical line before interpreting an internal
      // exclamation mark as a sentence boundary. Keep all offsets intact.
      const physical = lineStart && /^[^\r\n]*/u.exec(text.slice(from))[0];
      marker = physical ? lineMarker(physical, inList, isCatalogName) : null;
    }
    marks.push(match);
    if (marker?.filename && continuingList() && match.index < from + marker.size + marker.filename.length) continue;
    if (match[0] && !/[。！!?？\r\n]/u.test(match[0])) continue;
    // Only unquoted punctuation can scope the following question.
    const sentenceHasQuestionMark = /[?？]/u.test(match[0]);
    const sentence = [];
    // Skip the marker before tokenizing, including the 、 in a numbered
    // item. Keep all offsets in the user's original, unmodified text.
    const line = text.slice(from, match.index);
    if (lineStart) {
      if (line.trim()) inList = !!marker;
      from += marker?.size ?? 0;
      previous = from;
    }
    if (/[:：]\s*$/u.test(line)) inList = true;
    // A list can continue after punctuation or a plain line break. Look
    // past blank lines without altering the original instruction offsets.
    const rest = match.index + (/[\r\n]/u.test(match[0]) ? 0 : match[0].length);
    const lineBreak = !sentenceHasQuestionMark && /^[。！!;； \t]*(?:\r?\n[ \t]*)+/u.exec(text.slice(rest));
    const nextLine = lineBreak && /^[^\r\n]*/u.exec(text.slice(rest + lineBreak[0].length))[0];
    const nextBullet = nextLine && (lineMarker(nextLine, inList, isCatalogName) || shortListLabel.test(nextLine));
    // A continuation may contain words such as 和 or 并且 inside a
    // single stem. Only split them if a complete filename precedes them.
    if (marker && continuingList() && !sentenceHasQuestionMark) {
      const body = marker.filename ?? text.slice(from, match.index).replace(/[\s；;，,、]+$/u, '');
      const end = from + body.length;
      const literal = marker.filename || body && !/[吗么呢]$/u.test(body) && (isCatalogName(body) ||
        listFilename(body) && !marks.some(part => part.index < end && fileEnding.test(text.slice(from, part.index))));
      if (literal) {
        yield { item: body, start: from, end, separator: '', token: match[0], terminal: true,
          listedFile: true, listed: true, nextBullet };
        previous = from = match.index + match[0].length;
        marks.length = 0;
        continue;
      }
    }
    let placementFrom, protectCoalesceFrom, verbAt = 0;
    for (const [i, { 0: token, index }] of marks.entries()) {
      if (index < from || index < verbAt) continue;
      const raw = text.slice(from, index);
      // A coordinator before the predicate joins its original files, even
      // when several different separators occur in the same list.
      if (token && index < match.index && placementFrom !== from && /[把将]/u.test(raw)) {
        placementFrom = from;
        const rest = text.slice(from, match.index);
        const placed = placementParts(rest, maskQuotes(rest), isCatalogName, true);
        const endVerb = placed ? from + placed.verbStart : 0;
        if (placed && placed.targets.length && modifierSpan.test(placed.middle) &&
            !contrast.test(maskQuotes(placed.middle)) && !/[把将]/u.test(maskQuotes(placed.middle)) &&
            !marks.slice(i).some((m, offset) => m.index < endVerb && contrast.test(m[0]) &&
              !placed.targets.some(name => isCatalogName(name)) &&
              separatesItems(m[0], text.slice(from, m.index), text.slice(previous, from),
                text.slice(m.index + m[0].length, marks[i + offset + 1]?.index ?? match.index),
                text[m.index + m[0].length], sentenceHasQuestionMark, isCatalogName))) {
          verbAt = endVerb;
          if (index < verbAt) continue;
        }
      }
      if (token && index < match.index && protectCoalesceFrom !== from && /^(?:、|和|与|及|跟|&)$/u.test(token)) {
        protectCoalesceFrom = from;
        const clauseEnd = marks.slice(i).find(m => !m[0] || contrast.test(m[0]) ||
          /[，,;；。！!?？\r\n]/u.test(m[0]) || /^(?:并且|同时|另外|而且)$/u.test(m[0]))?.index ?? match.index;
        const clause = text.slice(from, clauseEnd);
        const maskedClause = maskQuotes(clause);
        const trimmedClause = clause.trimStart();
        const leadingFile = trimmedClause.match(fileTokens)?.[0];
        if (prePathLead.test(maskedClause.trimStart()) &&
            !(leadingFile && trimmedClause.startsWith(leadingFile) && isCatalogName(leadingFile))) {
          verbAt = clauseEnd;
          continue;
        }
        const tailMatch = protectedVerb.exec(maskedClause) ?? reuseVerb.exec(maskedClause);
        if (tailMatch && tailMatch.index > 0 && !instructionVerb.test(maskedClause.slice(0, tailMatch.index)) &&
            !/[?？]|[吗么呢]/u.test(clause) && !questionWord.test(clause)) {
          const restAfter = clause.slice(tailMatch.index + tailMatch[0].length).trim().replace(/^[了啊呢吧哦哈呀嘛]+$/u, '');
          const beforeSpan = clause.slice(0, tailMatch.index).trim()
            .replace(/^(?:请|务必|必须|把|将|\s)+/u, '');
          const placed = !restAfter && beforeSpan && placedFileList(beforeSpan, isCatalogName);
          if (placed && placed.targets.length > 1 && trailingListMiddle.test(placed.middle)) {
            verbAt = clauseEnd;
            continue;
          }
        }
      }
      const after = index + token.length;
      if (/^[\p{Script=Han}]+$/u.test(token)) {
        const nextIndex = contrast.test(token)
          ? (marks.slice(i + 1).find(m => !m[0] || contrast.test(m[0]) || /[，,;；。！!?？\r\n]/u.test(m[0]))?.index ?? match.index)
          : (marks[i + 1]?.index ?? match.index);
        if (!separatesItems(token, raw, text.slice(previous, from),
          text.slice(after, nextIndex), text[after], sentenceHasQuestionMark, isCatalogName)) continue;
      }
      const item = raw.trim().replace(concession, '');
      const end = from + raw.trimEnd().length, start = end - item.length;
      const terminal = i === marks.length - 1;
      if (item || terminal) {
        const listedFile = marker && !sentenceHasQuestionMark && listFilename(item);
        sentence.push({ item, start, end, separator: text.slice(previous, start), token, terminal, listedFile,
          opener: !listedFile && startsQuestion(item, sentenceHasQuestionMark) });
        previous = terminal ? after : end;
      }
      from = after;
    }
    const lastOpener = sentence.findLastIndex(part => part.opener);
    for (const [i, part] of sentence.entries()) {
      yield { ...part, sentenceHasQuestionMark, laterOpener: i < lastOpener, nextBullet, listed: !!marker };
    }
    marks.length = 0;
  }
}

// Keep the recognizable pieces of a malformed instruction as requirements
// for a restatement. They are never eligible for automatic attestation.
function embeddedDirectives(kind, item, isCatalogPath, isCatalogTitleOnly) {
  const masked = maskQuotes(item);
  const offsets = [];
  let previous;
  for (const match of masked.matchAll(new RegExp(fileExtension.source + '|$', 'giu'))) {
    if (previous) {
      const rest = masked.slice(previous, match.index).trimStart();
      if (instructionVerb.test(rest) || directivePrefix.test(rest)) offsets.push(previous);
    }
    previous = match.index + match[0].length;
  }
  if (!offsets.length) return [];
  const drafts = [];
  let start = 0;
  for (const offset of [...offsets, item.length]) {
    const part = item.slice(start, offset).trim();
    const directive = start ? directiveHead(part) : { kind, target: part };
    if (directive) drafts.push({ kind: directive.kind, files: namedFiles([directive.target], isCatalogPath, isCatalogTitleOnly), joins: [] });
    start = offset;
  }
  return drafts;
}

// A location or a topic cannot end a prohibition. Only a change of
// clause can do so. Keep reported speech and governing verbs intact
// before removing an attributive phrase such as 不可更换的.
function deniesReuse(context) {
  const clause = context.trimEnd();
  // Only a direct edit predicate immediately nominalized by 的 can
  // describe an immutable object. No intervening subject may be erased.
  const predicate = clause.replace(editAttribute, '的').replace(unchanged, '');
  return reportedReuse.test(predicate) || denialBeforeScope.test(predicate) ||
    matrixDenial.test(predicate) || directNegation.test(predicate);
}

function nonDirective(head) {
  return interrogativeWord.test(head) || /[?？]|[吗么呢]\s*$/u.test(head) ||
    repeatedVerb.test(head) || hypothetical.test(head);
}

// Delimit the source before interpreting anything between it and the
// action. For a title without an extension only the catalog can establish
// the exact boundary. Never infer an original from the destination.
function placedFileList(span, isCatalogName) {
  const targets = [];
  let rest = span;
  while (rest) {
    let target = placedFile.exec(rest)?.[0];
    if (!target) {
      // For an extensionless source the authorized catalog determines
      // where the name ends and a modifier or another name begins.
      const part = rest.split(/[、，,&]|以及|[和与及跟]/u, 1)[0].trimEnd();
      for (let i = part.length; i > 0 && modifierSpan.test(part.slice(i)); --i) {
        const title = part.slice(0, i).trimEnd();
        if (isCatalogName(title)) { target = title; break; }
      }
      const plain = maskQuotes(rest);
      if (!target && !targets.length && modifierSpan.test(plain) && !/[、，,&；;把将]/u.test(plain) &&
          !contrast.test(plain) && !quotedAsset.test(rest) && !pathPattern.test(rest) &&
          !nonDirective(rest) && !deniesReuse(rest)) target = rest;
    }
    if (!target) return;
    targets.push(target);
    rest = rest.slice(target.length);
    const join = placedJoin.exec(rest);
    if (!join) return { targets, middle: rest.trim() };
    rest = rest.slice(join[0].length);
  }
}

function placementParts(item, masked, isCatalogName, preview = false) {
  const placement = /[把将]\s*/u.exec(masked);
  if (!placement) return;
  const start = placement.index + placement[0].length;
  const literal = placedFile.exec(item.slice(start))?.[0];
  // A token ending in .png may be the destination of an unspaced
  // title. It can only be the source if the action follows that token.
  for (const after of literal ? [start + literal.length, start] : [start]) {
    const verb = (preview ? placementAction : placementVerb).exec(masked.slice(after));
    if (!verb) continue;
    const verbStart = after + verb.index;
    const sources = placedFileList(item.slice(start, verbStart).trimEnd(), isCatalogName);
    if (sources) return { ...sources, verbStart, action: verb[1],
      before: masked.slice(0, placement.index).replace(reminder, '记得').trimEnd() };
  }
}

function preposedDirective(masked, { before, targets, action, middle, verbStart }) {
  if (pastPredicate.test(before)) return;
  const predicate = maskQuotes(middle).replace(reminder, '记得').replace(unchanged, '').trim();
  if (!modifierSpan.test(predicate) || nonDirective(before + ' ' + predicate + masked.slice(verbStart)) ||
      deniesReuse(before + ' ' + predicate) || /^(?:不|未|没|勿|别)/u.test(predicate)) return;
  return { kind: strictRetention.test(action) ? 'retention' : 'must_reuse', target: targets[0], targets, preposed: true };
}

function directiveHead(item, isCatalogName = () => false) {
  const masked = maskQuotes(item);
  const marker = instructionVerb.exec(masked);
  const placement = masked.search(/[把将]/u);
  if (placement >= 0 && marker) {
    // A denied placement cannot acquire a new source from an output
    // name, even if the rest of the sentence is not a known complement.
    if (placement < marker.index && deniesReuse(masked.slice(0, placement).replace(reminder, '记得'))) return;
    const placed = placementParts(item, masked, isCatalogName);
    if (placed) return preposedDirective(masked, placed);
  }

  const head = masked.replace(pathToken, (path, index) => {
    const keepMarker = marker && index < marker.index + marker[0].length && marker.index < index + path.length
      ? marker.index + marker[0].length - index : 0;
    const prePrefix = marker && index < marker.index && !path.includes('/') && !isCatalogName(path)
      ? prePathLead.exec(path)?.[0]?.length ?? 0 : 0;
    const keep = Math.max(keepMarker, prePrefix);
    return path.slice(0, keep) + '_'.repeat(path.length - keep);
  });
  if (nonDirective(head)) return;
  const affirmative = match => match && !negative.test(head.slice(0, match.index));
  const after = verb => item.slice(verb.index + verb[0].length).trim().replace(/^[:：]\s*/u, '');
  const protect = protectedVerb.exec(head);
  if (affirmative(protect)) {
    const target = after(protect);
    if (target && !/^[了啊呢吧哦哈呀嘛]+$/u.test(target)) return { kind: 'must_not_touch', target };
    const before = item.slice(0, protect.index).trim();
    if (before && deniesReuse(head.slice(0, protect.index).replace(reminder, '记得'))) return;
    if (before) {
      const files = extractPreVerbalFiles(before, isCatalogName);
      if (files.length) return { kind: 'must_not_touch', target: files[0], targets: files };
    }
    return { kind: 'must_not_touch', target: '' };
  }
  const retention = strictRetention.exec(head);
  if (retention && retention.index === marker.index) {
    if (deniesReuse(head.slice(0, retention.index).replace(reminder, '记得'))) return;
    return { kind: 'retention', target: after(retention) };
  }
  const implicit = affirmative(noRewrite.exec(head)) || affirmative(editOriginal.exec(head));
  if (!implicit) {
    if (!marker) return;
    const prefix = contextualReuse.exec(head)?.[1];
    const explicit = mandatory.exec(head) ?? reuse.exec(head);
    if (prefix === undefined && !explicit) return;
    const context = head.slice(0, prefix?.length ?? marker.index).replace(reminder, '记得').trimEnd();
    if (deniesReuse(context)) return;
    const cueContext = context.replace(unchanged, '').trimEnd();
    const explicitUnchanged = cueContext.length < context.length && !cueContext;
    // A time or place can scope an instruction, but not turn a report
    // about earlier work (including 昨天处理时沿用) into a new request.
    if (prefix !== undefined && (pastPredicate.test(prefix) ||
        !explicitUnchanged && !reuseCue.test(cueContext) &&
        (pastContext.test(prefix) || !explicit && !scopeCue.test(cueContext)))) return;
  }
  const target = marker ? after(marker) : item;
  if ((!target || /^[了啊呢吧哦哈呀嘛]+$/u.test(target)) && marker && !implicit) {
    const before = item.slice(0, marker.index).trim();
    const files = before ? extractPreVerbalFiles(before, isCatalogName) : [];
    if (files.length) return { kind: 'must_reuse', target: files[0], targets: files };
  }
  return { kind: 'must_reuse', target, implicit: !!implicit };
}

function namedFiles(items, isCatalogPath = () => false, isCatalogTitleOnly = () => false) {
  const paths = new Set();
  for (const item of items) {
    for (const [token] of item.matchAll(fileTokens)) {
      const name = targetName(token);
      if (/^v?\d+(?:\.\d+)+$/i.test(name)) continue;
      if (barePath.test(name) || fileEnding.test(name) ||
          isQuoted(token) && (quotedCleanFile.test(name) && !isCatalogTitleOnly(name) || isCatalogPath(name))) {
        paths.add(name);
      }
    }
    const bare = item.trim();
    if (bare && !isQuoted(bare) && /^[\p{L}\p{M}\p{N}_@+$~-]+$/u.test(bare) && !/^v?\d+$/i.test(bare) && isCatalogPath(bare)) {
      paths.add(targetName(bare));
    }
  }
  return [...paths];
}

function literalTarget(item, end, separator) {
  const target = { item, end };
  if (isQuoted(item)) return target;
  const reusePrefix = bareReuse.exec(item)?.[0];
  if (reusePrefix && /、\s*$/u.test(separator) && barePath.test(item.slice(reusePrefix.length))) {
    return { ...target, bareReuse: true, unspacedJoinCandidate: item.slice(reusePrefix.length) };
  }
  // Keep both readings of a compact join for the catalog check. An explicit
  // enumeration delimiter instead makes the entire following word literal.
  const join = /^(?:\s*[，,;；]\s*)?(以及|并且|同时|另外|而且|[和与及跟])$/u.exec(separator)?.[1];
  if (join) target.unspacedJoinCandidate = join + item;
  else if (/[，,;；]\s*$/u.test(separator) && /^[和与及跟]/u.test(item) && barePath.test(item.slice(1)))
    target.unspacedJoinCandidate = item.slice(1);
  return target;
}

function sourcePath(row) {
  const ref = row?.artifact ?? row;
  return typeof ref === 'string' ? ref : ref?.version?.path ?? ref?.path ?? ref?.name ?? ref?.fileName;
}

function catalogTitlePaths(sources) {
  const map = new Map();
  for (const source of sources ?? []) {
    if (!source?.title) continue;
    const path = sourcePath(source);
    if (typeof path !== 'string' || !path) continue;
    if (!map.has(source.title)) map.set(source.title, new Set());
    map.get(source.title).add(path);
  }
  return map;
}

function parseMaterialDirectives(text, catalog, turn = {}) {
  // Discover intent without looking outside the turn. Only after verifying
  // the selected matter may its own names disambiguate a title or list.
  let needsCatalog = false, catalogReady = false, names, catalogPaths, titles, titlePaths;
  function loadCatalog() {
    if (!catalog) { needsCatalog = true; return false; }
    if (!names) {
      const sources = catalog();
      catalogReady = Array.isArray(sources);
      const list = catalogReady ? sources : [];
      catalogPaths = availablePaths(list, turn);
      names = new Set(catalogPaths);
      titles = new Set();
      titlePaths = catalogTitlePaths(list);
      for (const source of list) if (source.title) {
        names.add(source.title);
        titles.add(source.title);
      }
    }
    return catalogReady;
  }
  function isCatalogName(name) {
    return loadCatalog() && names.has(targetName(name));
  }
  function isCatalogPath(name) {
    const target = targetName(name);
    return loadCatalog() && catalogPaths.some(path => matchesPath(target, path));
  }
  function isCatalogTitleOnly(name) {
    const target = targetName(name);
    return loadCatalog() && titles.has(target) && !catalogPaths.some(path => matchesPath(target, path));
  }
  function retentionTargets(items) {
    const files = new Set(namedFiles(items, isCatalogPath, isCatalogTitleOnly));
    const titleGroups = [];
    const loaded = items.length ? loadCatalog() : false;
    if (loaded) {
      for (const item of items) {
        const name = targetName(item.trim());
        const matched = titlePaths.get(name);
        if (!matched?.size || catalogPaths.some(path => matchesPath(name, path))) continue;
        const paths = [...matched];
        if (paths.length === 1) files.add(paths[0]);
        else titleGroups.push(paths);
      }
    }
    const generic = loaded && !files.size && !titleGroups.length && items.length > 0;
    return { files: [...files], titleGroups, generic };
  }
  const rules = [], incompleteDirectives = [];
  let preambleStart, continuedHeader;
  let mode = null, active, groupStart = 0, incomplete = false;
  // A gap followed by another file requires clarification. While in a
  // question, wait for its closing punctuation before deciding that.
  let gap = false, pendingQuestionFile = false, continuedKind;
  function markIncomplete() {
    incomplete = true;
    // Only this clause is provisional. An independent instruction in the
    // same turn must keep its original signature after a correction.
    const affected = active ?? ((gap || pendingQuestionFile || continuedKind) && rules.at(-1));
    if (affected) affected.incomplete = true;
  }
  function finish() {
    if (pendingQuestionFile) markIncomplete();
    pendingQuestionFile = false;
    if (active) {
      const items = active.targets.map(entry => entry.item);
      // "严格保留" does not choose between reusing a source and leaving
      // it untouched. Keep the full list for clarification, never sign
      // a guessed action or let a continuation bypass the decision.
      if (mode === 'retention' || !items.length && !active.implicit) {
        incomplete = true;
        const target = mode === 'retention'
          ? retentionTargets(items)
          : { files: namedFiles(items, isCatalogPath, isCatalogTitleOnly), titleGroups: [], generic: false };
        const draft = { kind: mode, files: target.files, joins: [],
          ...(target.titleGroups.length && { titleGroups: target.titleGroups }),
          ...(target.generic && { generic: true }) };
        incompleteDirectives.push(draft);
        if (continuedKind === mode) continuedHeader = draft;
      } else {
        const value = text.slice(active.start, active.targets.at(-1)?.end ?? active.end);
        const rule = { kind: mode, value, items, files: namedFiles(items, isCatalogPath, isCatalogTitleOnly),
          ...(active.incomplete && { incomplete: true }) };
        rule.joins = active.targets.flatMap(({ item, unspacedJoinCandidate, bareReuse, previousKind }, index) =>
          unspacedJoinCandidate ? [{ index, item, unspacedJoinCandidate, ...(bareReuse && { bareReuse }),
            ...(previousKind && { previousKind }) }] : []);
        if (active.targets[0]?.previousKind) rule.alternateKind = active.targets[0].previousKind;
        if (active.pendingWithdrawal) rule.pendingWithdrawal = active.pendingWithdrawal;
        if (mode === 'must_not_touch') rule.paths = items.map(targetName);
        rules.push(rule);
      }
    }
    active = undefined;
    mode = null;
    groupStart = 0;
  }
  for (const { item, start, end, separator, token, terminal, opener: opening, sentenceHasQuestionMark, laterOpener,
    nextBullet, listed, listedFile } of materialSegments(text, () => !!continuedKind, isCatalogName)) {
    if ((active || gap) && (!item && trailingJoin.test(separator) || /^[:：….，,;；\p{Pd}~～−]+$/u.test(item))) markIncomplete();
    const adversative = contrast.test(separator);
    if (adversative) {
      finish();
      gap = false;
    }
    const signedStart = adversative && preambleStart != null ? preambleStart : start;
    // Preserve the user's full wording for a preamble without a separate
    // material action. A prior directive always has its own signed span.
    preambleStart = contrast.test(token) && !instructionVerb.test(maskQuotes(item)) && !active
      && !/^[把将]/u.test(text.slice(end + token.length).trimStart()) ? signedStart : undefined;
    const major = /[，,;；]/u.test(separator);
    if (active && major) groupStart = active.targets.length;
    const particle = /[吗么呢]$/u.test(item);
    const punctuated = /[?？]/u.test(token) || particle;
    const predicate = questionPredicate.test(item);
    const tail = item.replace(/[吗么呢]$/u, '').trim();
    const tailMasked = maskQuotes(tail);
    const coordinator = /(以及|[、和与及跟&])\s*$/u.exec(separator)?.[1];
    // Within a continued list, a complete name such as 禁止修改.png
    // names the file. Do not parse a second command out of its stem.
    const instruction = continuedKind && listedFile ? undefined : directiveHead(item, isCatalogName);
    // A question may name several files. Detect its predicate before a
    // final plain filename can be mistaken for confirmation of the list.
    const opener = opening || !!active && sentenceHasQuestionMark && !laterOpener &&
      questionInName(tailMasked, coordinator) && !instruction;
    const interrogative = opener && (punctuated || sentenceHasQuestionMark || /\s/u.test(item));
    const modalName = /^(?:能否|是否|可否)\p{Script=Han}{1,2}\.[a-z0-9]{1,16}\s*[吗么呢]?$/iu.test(item);
    const questionList = !terminal && (predicate || interrogative && !(modalName && laterOpener));
    const enumerated = coordinator === '、';
    const enumeratedName = enumerated && /^(?:同时|另外|而且|并且|以及)(?!\s*(?:要|还要|需要|必须|务必|请|复用|沿用|不得|禁止|不要))/u.test(item);
    const chained = !isQuoted(item) && clauseJoin.test(separator) && Boolean(instruction);
    // A direct enumeration distinguishes a literal 请问.png from a
    // potentially independent question after a clause boundary.
    const questionFilename = /^请问\.[a-z0-9]{1,16}$/iu.test(item);
    const catalogFilename = active && !isQuoted(item) && !punctuated &&
      /^[\p{L}\p{M}\p{N}_@+$~-]+$/u.test(item) && !nextInstruction.test(item) && isCatalogPath(item);
    const filename = isBareAssetFilename(item) || enumerated && questionFilename || catalogFilename;
    const literal = active && !chained && filename && (isQuoted(item) || enumeratedName ||
      !directivePrefix.test(item) && !mandatory.test(item) && !protectedVerb.test(item) &&
      !noRewrite.test(item) && !ambiguousRequest.test(item) && !questionList);
    const directive = literal ? undefined : instruction;
    if (continuedKind && item) {
      // A line break cannot authorize a guessed continuation. Retain
      // explicit names so a later correction must address them as well.
      const bareFile = !punctuated && (filename || questionFilename);
      const resolveTitle = continuedKind === 'retention' && (listedFile
        ? isCatalogTitleOnly(item) : !directive && !punctuated && (bareFile || !opener));
      const target = resolveTitle ? retentionTargets([item]) : undefined;
      const files = target ? target.files : listedFile ? [targetName(item)] :
        !directive && !punctuated && (bareFile || !opener) && namedFiles([item], isCatalogPath, isCatalogTitleOnly);
      const groups = target?.titleGroups ?? [];
      if (files && (files.length || groups.length)) {
        markIncomplete();
        if (continuedHeader?.kind === continuedKind) {
          continuedHeader.files.push(...files);
          if (groups.length) (continuedHeader.titleGroups ??= []).push(...groups);
        } else incompleteDirectives.push({ kind: continuedKind, files, joins: [],
          ...(groups.length && { titleGroups: groups }) });
      } else if (!files || item.length > 16) continuedKind = undefined;
    }
    const current = active && (!directive || !directive.preposed && barePath.test(item)) ? { kind: mode, target: item } : directive;
    const drafts = current && !punctuated && !opener && embeddedDirectives(current.kind, current.target, isCatalogPath, isCatalogTitleOnly);
    if (drafts?.length) {
      // A missing separator must not turn a second instruction into part
      // of a protected path, even when it runs directly into the extension.
      markIncomplete();
      incompleteDirectives.push(...drafts);
      finish();
    } else if (literal && !punctuated) {
      if (active.targets.at(-1)?.ambiguousLabel) markIncomplete();
      active.targets.push(literalTarget(item, end, separator));
    } else if (item && (punctuated || opener)) {
      // A question about the whole list ("a 和 b 吗") withdraws only that
      // group. A new question ("a、能否仅改 b") keeps every earlier item.
      const quoted = isQuoted(tail);
      // Quoting and punctuation do not change the meaning of a published path.
      const listEnding = quoted || barePath.test(tail) ||
        /^[\p{L}\p{M}\p{N}_@+$~-]+$/u.test(tail) && isCatalogPath(tail);
      if (active && punctuated) {
        const group = active.targets.slice(groupStart).map(entry => entry.item);
        if (listEnding && coordinator && group.length &&
            group.every(entry => isBareAssetFilename(entry) || isCatalogPath(entry))) {
          if (!quoted) {
            // Only the authorized catalog can tell whether an unquoted
            // phrase is a literal name. Keep earlier files until then.
            active.pendingWithdrawal = { groupStart, tail, coordinator, explicitQuestion: explicitQuestionMarker.test(tail),
              value: groupStart ? text.slice(active.start, active.targets[groupStart - 1].end) : '' };
          } else {
            active.targets.length = groupStart;
            if (!groupStart) active = undefined;
          }
        } else if (!directive && !opener && !listEnding && !particle) markIncomplete();
      }
      const followsRule = !!active || gap;
      if (punctuated && (!opener || listEnding && !predicate)) pendingQuestionFile = false;
      finish();
      mode = 'question';
      gap = followsRule && !sentenceHasQuestionMark && (!questionList || major && /[，,;；]/u.test(token));
      pendingQuestionFile = followsRule && !punctuated && !questionList && barePath.test(item);
    } else if (directive) {
      const previousKind = active && mode !== 'retention' ? mode : undefined;
      finish();
      mode = directive.kind;
      const { target, implicit } = directive;
      const first = { item: target, end };
      if (!directive.preposed && (chained || bareReuse.test(item)) && barePath.test(item) && barePath.test(target)) {
        first.unspacedJoinCandidate = item;
        first.bareReuse = true;
        if (chained && previousKind) first.previousKind = previousKind;
      }
      const targets = directive.targets?.map(item => ({ item, end })) ?? (target ? [first] : []);
      active = { start: signedStart, end, implicit, targets };
      gap = false;
    } else if (active && separator.includes('、') && /^[\p{L}\p{M}\p{N}_-]+$/u.test(item) && !nextInstruction.test(item)) {
      // A label may identify a folder or an original by title. Between
      // filenames, unquoted prose can also be an independent instruction.
      const previous = active.targets.at(-1);
      const ambiguousLabel = previous?.ambiguousLabel ||
        previous && isBareAssetFilename(previous.item) && !/^[\w-]+$/u.test(item);
      active.targets.push({ item, end, ambiguousLabel });
    } else if (item) {
      // Never silently truncate a mandatory list across an unexplained gap.
      if (active) {
        finish();
        gap = !nextInstruction.test(item);
      }
      if (gap && namedFiles([item], isCatalogPath, isCatalogTitleOnly).length) {
        if (mode === 'question') pendingQuestionFile = true;
        else markIncomplete();
      }
    }
    if (terminal) {
      const newline = /[\r\n]/u.test(token);
      if (nextBullet && (continuedKind || listed && active)) {
        continuedKind ??= mode;
      } else if ((active || gap || continuedKind) && newline && brokenLine.test(item || separator)) {
        markIncomplete();
        continuedKind = active ? mode : continuedKind ?? rules.at(-1)?.kind;
      } else if (!newline) continuedKind = undefined;
      if (!continuedKind) continuedHeader = undefined;
      finish();
      gap = false;
    }
  }
  return { rules, incomplete, incompleteDirectives, needsCatalog };
}

function withdrawMaterialGroup({ pendingWithdrawal, ...rule }) {
  const { groupStart, value } = pendingWithdrawal;
  if (!groupStart) return;
  const items = rule.items.slice(0, groupStart);
  const files = namedFiles(items, name => rule.files?.includes(name));
  return { ...rule, value, items, files, joins: rule.joins.filter(join => join.index < groupStart),
    ...(rule.kind === 'must_not_touch' && { paths: items.map(targetName) }) };
}

function splitRules(text, catalog) {
  return parseMaterialDirectives(text, catalog).rules;
}

function explicitFiles(text, ownerSelection, originalTurn) {
  // A short instruction can be a chained directive only in the context
  // of its preceding clause. Recover that context for an owner selection.
  const catalog = ownerSelection && (() => ownerSelection);
  const original = originalTurn && splitRules(originalTurn, catalog).find(rule => rule.kind === 'must_reuse' && rule.value === text);
  return (original ? [original] : splitRules(text, catalog)).flatMap(rule => {
    if (!ownerSelection || !rule.joins.length) return rule.files;
    // Only the owner's authenticated selection can resolve a missing space.
    // Require exactly one interpretation and still check every other item.
    const items = [...rule.items];
    for (const { index, item, unspacedJoinCandidate } of rule.joins) {
      const matches = [item, unspacedJoinCandidate].filter(name => coversOriginals([targetName(name)], ownerSelection));
      if (matches.length !== 1) requireOriginal();
      items[index] = matches[0];
    }
    return namedFiles(items, name => coversOriginals([name], ownerSelection));
  });
}

const producerKey = ({ instanceId, ticketId, assignmentId }) => JSON.stringify([instanceId, ticketId, assignmentId]);
const clarification = { status: 'unreadable', code: 'ASSET_CLARIFICATION_REQUIRED',
  reason: '请先指定要复用的原件，确认后再继续推进。' };
function requireOriginal() {
  throw Object.assign(new UserError(clarification.reason, 409), { code: clarification.code });
}
function sameReuseRequirement(rule, other) {
  return other.kind === rule.kind && other.sourceMatterId === rule.sourceMatterId &&
    other.userMessageId === rule.userMessageId && other.value === rule.value;
}
function pendingReuseRules(entries) {
  return entries.filter(rule => rule.kind === 'must_reuse' &&
    !entries.some(other => sameReuseRequirement(rule, other) && other.assets?.length));
}

function reuseAssets(entries) {
  // The grant store signs sources in the original instruction order, even
  // when the owner confirms two outstanding rules in the opposite order.
  const versions = entries.filter(entry => entry.kind === 'must_reuse').flatMap(entry => entry.assets ??
    entries.filter(other => sameReuseRequirement(entry, other)).flatMap(other => other.assets ?? []));
  return [...new Map(versions.map(asset => [JSON.stringify(asset), asset])).values()];
}

function matchesPath(name, path) {
  return name === path || !name.includes('/') && path?.endsWith('/' + name);
}

function coversOriginals(names, assets) {
  return names.every(name => assets.some(asset => matchesPath(name, asset.version.path)));
}

function availablePaths(candidates, turn, assets = []) {
  const attachments = Array.isArray(turn.attachments) ? turn.attachments : [];
  return [...candidates, ...attachments, ...assets].map(row => {
    const ref = row?.artifact ?? row;
    return typeof ref === 'string' ? ref : ref?.version?.path ?? ref?.path ?? ref?.name ?? ref?.fileName;
  }).filter(path => typeof path === 'string' && path.length);
}

const editionPrefix = /^(?:新|旧|原|老|主|副|子|大|小|横|竖|左|右|前|后|上|下|内|外|正|反|亮|暗|深|浅|中|英|日|韩)?(?:版|本|稿|图|表|单|页|端|侧|区|栏|号|款|套|份)?$/u;
const editionEnding = /(?:版|本|稿|图|表|单|页|端|侧|区|栏|号|款|套|份|模块|页面|目录|文件|文档|方案|部分|区域|样式|主题|背景|图标|封面|海报)$/u;
const editionDirectory = /^(?:新|旧|老|原|初|终)版(?=$|[^\p{Script=Han}])/u;
const folderCategory = /^(?:设计稿|(?:图片|图像|图标|静态|公共|共享|原始|默认|通用|设计|页面|活动|营销|品牌)?(?:素材|资源|目录|文件夹|图库|资产))$/u;
const requestOpening = /^(?:请|麻烦|顺便|另外|帮我|帮忙)/u;
const hanCharacter = /\p{Script=Han}/u;

function questionInName(name, coordinator) {
  if (requestOpening.test(name) || questionWord.test(name) || repeatedVerb.test(name)) return true;
  const parts = name.split('/');
  const stem = parts.pop().replace(fileEnding, '');
  // After 、 a directory alone is insufficient evidence of a separate request.
  if (coordinator !== '、' && parts.some(part => hanCharacter.test(part) && !editionDirectory.test(part))) return true;
  const han = /^\p{Script=Han}+/u.exec(stem)?.[0];
  if (!han) return false;
  if (editionPrefix.test(han) || han.length < stem.length && editionEnding.exec(han)?.[0].length > 1) return false;
  return [...han].length >= 3 || [...han].length >= 2 && han.length < stem.length;
}

function resolveListConfirmation(rule, candidates, turn) {
  const tail = rule.pendingWithdrawal?.tail;
  if (!tail || !candidates) return rule;
  const name = targetName(tail);
  const paths = availablePaths(candidates, turn);
  if (paths.some(path => matchesPath(name, path))) return withdrawMaterialGroup(rule);
  if (rule.pendingWithdrawal.explicitQuestion || questionInName(name, rule.pendingWithdrawal.coordinator)) return rule;
  // Match a known file before interpreting the leading phrase, including
  // requests attached to a relative directory such as 解读文档/README.md.
  for (const path of paths) {
    for (const suffix of [path, path.slice(path.lastIndexOf('/') + 1)]) {
      if (!suffix || !name.endsWith(suffix)) continue;
      const prefix = name.slice(0, -suffix.length);
      const leading = /^\p{Script=Han}+/u.exec(prefix)?.[0];
      if (!leading || editionDirectory.test(leading) || folderCategory.test(leading)) continue;
      if (prefix.endsWith('/') || leading === prefix && !editionPrefix.test(leading)) return rule;
    }
  }
  return withdrawMaterialGroup(rule);
}

// Only the first admission uses the catalog to decide the scope of a
// question. A later file with the same name cannot change signed wording.
function matchesInstruction(row, rule) {
  return row.value === rule.value && (row.kind === rule.kind || row.kind === rule.alternateKind);
}

function recordedInstruction(rule, entries, turn, catalog, withdrawn, legacyAdmittedWithoutBlock = false) {
  if (!rule.pendingWithdrawal) return rule;
  if (withdrawn.has(ruleKey(rule))) return withdrawMaterialGroup(rule);
  const recorded = item => entries.some(row => row.userMessageId === turn.id && matchesInstruction(row, item));
  if (recorded(rule)) return rule;
  const shorter = withdrawMaterialGroup(rule);
  if (shorter && recorded(shorter)) return shorter;
  // A legacy admission with neither a signed instruction nor a block
  // had already excluded this group. A surviving prefix is still checked.
  if (legacyAdmittedWithoutBlock) return shorter;
  return resolveListConfirmation(rule, catalog(), turn);
}

// Keep the instruction verbatim for attestation. Only replace the spelling
// at the ambiguous index, so that both protection and reuse bind the same file.
function resolveRuleJoinsWithCatalog(rule, candidates, turn, assets = []) {
  if (!rule.joins.length) return { status: 'ok', rule };
  if (!candidates) return { status: 'ambiguous', disputed: rule.joins, rule };
  const paths = availablePaths(candidates, turn, assets);
  const has = name => paths.some(path => matchesPath(targetName(name), path));
  const items = [...rule.items];
  let kind = rule.kind;
  const disputed = [];
  for (const join of rule.joins) {
    const { index, item, unspacedJoinCandidate } = join;
    const primary = has(item), alternate = has(unspacedJoinCandidate);
    if (primary && alternate || !primary && !alternate && unspacedJoinCandidate !== '以及' + item) {
      disputed.push(join);
    } else if (alternate) {
      if (join.bareReuse && join.previousKind && join.previousKind !== kind) {
        // With only the literal spelling published, this item continues
        // the preceding request. Its apparent verb is part of the name.
        if (index !== 0 || items.length !== 1) {
          disputed.push(join);
          continue;
        }
        kind = join.previousKind;
      }
      items[index] = unspacedJoinCandidate;
    }
  }
  const resolved = { ...rule, kind, items, files: namedFiles(items, name => paths.some(path => matchesPath(name, path))) };
  if (kind === 'must_not_touch') resolved.paths = items.map(targetName);
  else delete resolved.paths;
  return { status: disputed.length ? 'ambiguous' : 'ok', disputed, rule: resolved };
}

function hasMaterialIntent(parsed) {
  return parsed.incomplete || parsed.rules.length > 0;
}

function incompleteReason(parsed) {
  return parsed.incompleteDirectives.some(rule => rule.kind === 'retention') ? 'ambiguous' : 'incomplete';
}

const incompleteMaterial = '请补全要复用或保留不变的文件清单，再继续推进。';
const unrecordedMaterial = '部分事项的原件或修改要求尚未确认，请重新选中事项并说明要求。';
function rejectMaterialIssue(code) {
  if (code === 'ambiguous') throw Object.assign(
    new UserError('文件名有多种理解，请用引号标出每个文件名，再说一次哪些要复用、哪些不能改。', 409),
    { code: clarification.code });
  if (code === 'original') requireOriginal();
  if (code === 'partial') throw new UserError('有些文件的修改要求还未记录，请重新核对文件清单。', 409);
  if (code) throw new UserError(code === 'incomplete' ? incompleteMaterial : unrecordedMaterial, 409);
}

function retentionSuppliedFiles(verified, entries, turn, catalog) {
  const files = new Set();
  for (const next of verified) {
    for (const file of next.files ?? []) files.add(file);
  }
  for (const row of entries) {
    if (row.userMessageId !== turn.id) continue;
    for (const asset of row.assets ?? []) {
      const path = asset?.version?.path;
      if (typeof path === 'string' && path) files.add(path);
    }
  }
  const sources = catalog?.();
  if (Array.isArray(sources)) {
    const titles = catalogTitlePaths(sources);
    const paths = availablePaths(sources, turn);
    for (const next of verified) {
      if (next.kind !== 'must_not_touch') continue;
      for (const name of next.paths ?? []) {
        const matched = titles.get(name);
        if (matched?.size === 1 && !paths.some(path => matchesPath(name, path))) files.add([...matched][0]);
      }
    }
  }
  return files;
}

function restatesMaterialRule(rule, rules, kind = rule.kind, retentionFiles) {
  if (kind === 'retention') {
    const files = retentionFiles ?? new Set(rules.flatMap(next => next.files));
    if (!files.size) return false;
    const covers = name => files.has(name) ||
      [...files].some(supplied => matchesPath(supplied, name) || matchesPath(name, supplied));
    if (rule.files.length || rule.titleGroups?.length) {
      return rule.files.every(covers) && (rule.titleGroups ?? []).every(group => group.some(covers));
    }
    return Boolean(rule.generic);
  }
  if (!rule.files.length) return rules.some(next => next.kind === kind && next.files.length > 0);
  const matching = rules.filter(next => next.kind === kind);
  if (!matching.length) return false;
  const names = new Set(matching.flatMap(next => next.files));
  // The two readings of an adjoining directive pair a specific action
  // with a specific spelling. Never mix the action from one with the other.
  return rule.files.every(name => {
    const join = rule.joins.find(item => targetName(item.item) === name);
    if (join?.bareReuse && rule.alternateKind && rule.alternateKind !== rule.kind)
      return names.has(kind === rule.kind ? name : targetName(join.unspacedJoinCandidate));
    return names.has(name) || !!join && names.has(targetName(join.unspacedJoinCandidate));
  });
}

const ruleKey = rule => JSON.stringify([rule.kind, rule.value]);
const wasReplaced = (rule, replaced) => replaced.has(ruleKey(rule)) ||
  rule.alternateKind && replaced.has(ruleKey({ kind: rule.alternateKind, value: rule.value }));

// Only a complete replacement of the disputed part can retire a draft.
// Other instructions (even in the very same message) retain their original
// signatures. A changed compact spelling can replace that item alone.
function materialRestatement(draft, verified, entries, turn, catalog, replaced, withdrawn) {
  const retire = new Set(), changes = new Map();
  const plan = { retire, changes };
  if (!draft.raw_text && draft.reason_code === 'ambiguous' && verified.length) return plan;
  const prior = parseMaterialDirectives(draft.raw_text, catalog);
  const previous = entries.filter(row => row.userMessageId === draft.user_message_id);
  const needs = replaced.size && draft.reason_code !== 'incomplete' ? [] : prior.incompleteDirectives;
  const retentionFiles = needs.some(rule => rule.kind === 'retention')
    ? retentionSuppliedFiles(verified, entries, turn, catalog) : undefined;
  if (!needs.every(rule => restatesMaterialRule(rule, verified, rule.kind, retentionFiles))) return;
  const replaceable = ['ambiguous', 'partial', 'incomplete'].includes(draft.reason_code);
  const replace = (rule, rows, replacementKind) => {
    // A compact instruction may have been signed as a literal under
    // the previous action. Retire exactly the kind stored in SQLite.
    for (const row of rows.length ? rows : [rule])
      changes.set(ruleKey(row), { kind: row.kind, value: row.value, replacementKind });
    for (const row of rows) retire.add(row.digest);
  };
  for (const [index, original] of prior.rules.entries()) {
    const rule = recordedInstruction(original, previous, { id: draft.user_message_id }, catalog, withdrawn);
    if (!rule) continue;
    const rows = previous.filter(row => matchesInstruction(row, rule));
    if (!rows.length && wasReplaced(rule, replaced)) continue;
    const rowAssets = rows.flatMap(row => row.assets ?? []);
    const resolved = resolveRuleJoinsWithCatalog(rule, rule.joins.length ? catalog() : [], turn, rowAssets);
    const disputed = resolved.disputed ?? [];
    const complete = resolved.rule.kind === 'must_reuse' ? rows.some(row => row.assets?.length)
      : resolved.rule.paths.every(path => rows.some(row => row.paths?.includes(path)));
    if (complete && !rule.incomplete && (!disputed.length || rows.some(row => row.ownerSelected))) continue;
    // Only the disputed positions may change spelling. A compact join in
    // another rule, or elsewhere in this list, keeps its original version.
    const required = { ...resolved.rule, joins: disputed };
    let kind = required.kind;
    if (!restatesMaterialRule(required, verified)) {
      if (draft.reason_code !== 'ambiguous' || !rule.alternateKind || rowAssets.length ||
          !disputed.some(join => join.index === 0 && join.bareReuse) ||
          !restatesMaterialRule(required, verified, rule.alternateKind)) return;
      kind = rule.alternateKind;
      // The owner named the whole literal in a protection list. Fold the
      // preceding protected items into that list only if all are repeated.
      const head = prior.rules[index - 1];
      if (head?.kind === 'must_not_touch' && head.kind === kind) {
        const covered = previous.filter(row => row.kind === kind && row.value === head.value);
        const paths = new Set(verified.filter(next => next.kind === kind).flatMap(next => next.paths));
        if (covered.length && covered.every(row => row.paths.every(name => paths.has(name))))
          replace(head, covered, kind);
      }
    }
    if (!replaceable) { replace(rule, [], kind); continue; }
    const replacements = entries.filter(row => row.userMessageId === turn.id && row.kind === kind);
    if (!replacements.length) return;
    for (const row of rows) {
      for (const asset of row.assets ?? []) {
        if (replacements.some(next => next.assets?.some(other => isDeepStrictEqual(asset, other)))) continue;
        if (draft.reason_code !== 'ambiguous' || row.ownerSelected || !disputed.some(join =>
          [join.item, join.unspacedJoinCandidate].some(name => matchesPath(targetName(name), asset.version.path)))) return;
      }
    }
    replace(rule, rows, kind);
  }
  if (needs.length || changes.size) return plan;
}

// Match the requested medium against the registered file, never against
// an attachment's untrusted MIME label or display name.
function matchesMedium(value, path) {
  if (/原图|图片|图像|插图|照片|截图/u.test(value)) return /\.(?:png|jpe?g|gif|webp|avif|svg|heic|heif|bmp|tiff?|ico)$/i.test(path);
  if (/视频|影片/u.test(value)) return /\.(?:mov|mp4|m4v|webm|avi|mkv)$/i.test(path);
  if (/音频|录音/u.test(value)) return /\.(?:mp3|m4a|ogg|wav|aac|flac|opus)$/i.test(path);
  if (/表格|电子表|Excel/iu.test(value)) return /\.(?:csv|xlsx?|ods|tsv)$/i.test(path);
  return true;
}

// A single eligible publication is still only a choice. Bind by the target
// of this clause or by a matching attachment on this admitted user turn.
function selectOriginals(candidates, turn, rule, pins) {
  if (turn.attachments != null && !Array.isArray(turn.attachments)) return;
  const { items } = rule;
  const target = items.join('、');
  const named = [];
  let medium = target;
  for (const item of items) {
    const literal = quotedAsset.exec(item)?.[0] ?? trailingPath.exec(item)?.[1]
      ?? (items.length > 1 ? item : undefined);
    if (!literal) continue;
    named.push({ path: targetName(literal) });
    // A filename such as 原图_v2.webp must not narrow other explicitly
    // requested files to images. Keep any actual medium instruction.
    medium = medium.replace(literal, '');
  }
  const attachments = (turn.attachments ?? []).map(file => typeof file === 'string' ? { path: file } : file);
  if (/附件/u.test(target) && !attachments.length) return;
  const selected = new Set();
  for (const hint of [...named, ...attachments]) {
    const ref = hint?.artifact ?? hint;
    const name = ref?.version?.path ?? ref?.path ?? ref?.name ?? ref?.fileName ?? ref?.title;
    if (typeof name !== 'string' || !name) return;
    const hits = candidates.filter(({ artifact, title }) => {
      const { path } = artifact.version;
      return (matchesPath(name, path) || name === title && !barePath.test(name)) && matchesMedium(medium, path) &&
        ['bundle', 'sha256', 'size'].every(k => (ref[k] == null || ref[k] === artifact.version[k]) &&
          (ref.version?.[k] == null || ref.version[k] === artifact.version[k])) &&
        ['instanceId', 'ticketId', 'assignmentId'].every(k => ref[k] == null || ref[k] === artifact[k]);
    });
    // Repeating a filename in a correction is not permission to update
    // its version. Only choose a pin still visible to this matter.
    if (named.includes(hint)) {
      const pinned = pins.filter(pin => matchesPath(name, pin.version.path));
      if (pinned.length) {
        if (pinned.length !== 1 || hits.some(hit => hit.artifact.version.path !== pinned[0].version.path)) return;
        const original = hits.find(hit => isDeepStrictEqual(pinned[0], hit.artifact));
        if (!original) return;
        selected.add(original.artifact);
        continue;
      }
    }
    if (hits.length !== 1) return;
    if (named.length && attachments.includes(hint) && !selected.has(hits[0].artifact)) return;
    selected.add(hits[0].artifact);
  }
  if (selected.size) return [...selected];
  const matches = candidates.filter(({ title, artifact }) => {
    const path = artifact.version.path;
    return matchesMedium(target, path) && (target === path || target === path.split('/').at(-1) || title && target === title);
  });
  return matches.length === 1 ? [matches[0].artifact] : undefined;
}

// This is the exact version presented for one human decision. A PR number,
// an approval of a branch or a previous merge never authorizes a deployment.
export function releaseCandidate(input) {
  const source = input?.binding ?? input;
  const repository = input?.repository ?? source?.repoId ?? source?.repository;
  const { baseRef, baseSha, headSha, candidateTreeSha, acceptanceSpecDigest } = source ?? {};
  const { action, prNumber } = input ?? {};
  if (typeof repository !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)?$/.test(repository) ||
      repository.length > 200 || repository.split('/').some(part => /^\.{1,2}$/.test(part)) ||
      input?.binding && source?.repoId !== undefined && source.repoId !== repository ||
      !Number.isSafeInteger(prNumber) || prNumber <= 0 || !['merge', 'deploy'].includes(action) ||
      !validText(baseRef, 255) || /[\u202a-\u202e\u2066-\u2069]/u.test(baseRef) || /(?:^[-/.]|\.\.|@\{|[\s~^:?*\[\\\x00-\x1f\x7f]|\/\.|\/\/|\.lock(?:\/|$)|[/.]$)/u.test(baseRef) ||
      baseSha === headSha || ![baseSha, headSha, candidateTreeSha].every(sha => typeof sha === 'string' &&
        /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) && sha.length === baseSha.length) ||
      typeof acceptanceSpecDigest !== 'string' || !/^[a-f0-9]{64}$/.test(acceptanceSpecDigest))
    throw new UserError('缺少完整的仓库、合并请求、提交或验收版本，请刷新后核对。', 409);
  return { repository, prNumber, action, baseRef, baseSha, headSha, candidateTreeSha, acceptanceSpecDigest };
}
// The standalone Jarvis store also works without a built runtime. These are the
// stable keys used by core/ids and app/worker-decisions in the ticket stores.
const ticketKey = (...values) => digest(values).slice(0, 32);
const decisionId = row => 'dec-' + ticketKey('worker-decision', row.instanceId, row.ticketId, row.assignmentId,
  row.title, row.situation, JSON.stringify(row.options ?? []), row.chosen, row.rationale, row.evidence ?? '');
const validText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
function verifiedDecision(row) {
  return row?.tier === 'L1' && row.actorRole === 'department' && Number.isFinite(Date.parse(row.at))
    && ['actorName', 'instanceId', 'ticketId', 'assignmentId'].every(key => validText(row[key], 200))
    && validText(row.title, 120) && validText(row.situation, 400) && validText(row.chosen, 240)
    && validText(row.rationale, 400) && (row.evidence === undefined || validText(row.evidence, 200))
    && (row.options === undefined || Array.isArray(row.options) && row.options.length <= 5 &&
      row.options.every(option => validText(option, 160))) && row.id === decisionId(row);
}

function openHistory(dir, name, handles) {
  const path = join(dir, name);
  if (!existsSync(path)) return;
  if (realpathSync(path) !== resolve(dir, name)) throw new Error('Unexpected managed database path');
  const db = new DatabaseSync(path, { readOnly: true });
  handles.push(db);
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250; BEGIN');
  return db;
}

// Trace a registered assignment through its original parents, including past
// topology and parallel delegations. A current assignment is never a substitute.
function originalWork(sources, instanceId, ticket) {
  const seen = new Set();
  while (ticket && !seen.has(instanceId)) {
    seen.add(instanceId);
    const source = sources.get(instanceId);
    if (instanceId === 'root') {
      if (!source?.gateway) return;
      const links = source.gateway.prepare(`SELECT w.work_ref,w.command_id,w.value,c.value AS command,c.consumption
        FROM work_links w JOIN commands c ON w.command_id=c.id WHERE json_extract(w.value,'$.ticketId')=?`).all(ticket.id);
      if (links.length !== 1) return;
      const link = links[0], work = JSON.parse(link.value), command = JSON.parse(link.command), receipt = JSON.parse(link.consumption);
      if (!isWorkRef(work.workRef) || link.work_ref !== work.workRef || link.command_id !== work.commandId ||
          command.id !== work.commandId || command.workRef !== work.workRef || command.operation !== 'new' ||
          !work.conversationId || command.origin?.conversationId !== work.conversationId ||
          !ticket.origin?.triggerId || ticket.origin.triggerId !== command.triggerId ||
          receipt?.commandId !== command.id || receipt.outcome !== 'applied' || receipt.ticketId !== ticket.id) return;
      return work;
    }
    const basis = ticket.mandate?.basis, via = basis?.via === 'delegation' && basis.delegation;
    const parent = via && sources.get(via.parentInstanceId)?.core;
    if (!parent) return;
    const owner = JSON.parse(parent.prepare('SELECT value FROM ticket WHERE id=?').get(via.parentTicketId)?.value ?? 'null');
    const assignment = owner?.assignments?.find(item => item.id === via.parentAssignmentId);
    if (!assignment || owner.id !== via.parentTicketId || owner.decisionId !== via.parentDecisionId) return;
    const parallel = assignment.executionTargets?.length > 1;
    const key = ticketKey(owner.id, assignment.id, ...(parallel ? [instanceId] : []));
    const edge = JSON.parse(parent.prepare('SELECT value FROM kv WHERE key=?').get('process-delegation:out:' + key)?.value ?? 'null');
    const request = edge?.request;
    if (!request || edge.supply || !via.delegationId || request.delegationId !== via.delegationId ||
        request.parentDecisionId !== owner.decisionId || request.parentTicketId !== owner.id ||
        request.parentAssignmentId !== assignment.id || request.targetInstanceId !== instanceId ||
        parallel && (edge.parallelTarget !== instanceId || !assignment.executionTargets.includes(instanceId)) ||
        edge.snapshot?.ticketId && edge.snapshot.ticketId !== ticket.id) return;
    instanceId = via.parentInstanceId;
    ticket = owner;
  }
}

// The change counters are local to one open connection. A replacement can start
// with the very same counts, and a rollback does not undo total_changes().
const stateReaders = new WeakMap();
const stateColumns = `total_changes(), (SELECT data_version FROM pragma_data_version),
  (SELECT schema_version FROM pragma_schema_version)`;
function stateReader(db) {
  let reader = stateReaders.get(db);
  if (!reader) {
    reader = { id: randomUUID(), rows: new Map() };
    stateReaders.set(db, reader);
  }
  return reader;
}
function stateQuery(db, sql) {
  const statement = db.prepare(sql);
  statement.setReturnArrays(true);
  return statement;
}
function stateKey(reader, [changes, dataVersion, schemaVersion]) {
  if (![changes, dataVersion, schemaVersion].every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  return `${reader.id}:${changes}:${dataVersion}:${schemaVersion}`;
}
export function sqliteStateVersion(db) {
  try {
    if (db?.isTransaction !== false) return null;
    const reader = stateReader(db);
    reader.statement ??= stateQuery(db, `SELECT ${stateColumns}`);
    return stateKey(reader, reader.statement.get());
  } catch { return null; }
}

// A held runtime opens Store.prototype on a read-only connection without
// running the constructor. Keep statements and snapshots local to that handle.
function settingEntry(store, id) {
  const { db } = store;
  const reader = stateReader(db);
  // Grants, bindings, work links and turnEndScopes can all change without
  // advancing the settings revision. A savepoint can read a matching committed
  // snapshot (material checks nest these), but must never publish its own view.
  const committed = db.isTransaction === false;
  const previous = reader.rows.get(id);
  let version;
  if (committed || previous) {
    reader.revision ??= stateQuery(db, `SELECT ${stateColumns}, revision FROM settings WHERE id = ?`);
    const current = reader.revision.get(id);
    version = current && stateKey(reader, current);
    if (version && previous?.version === version && previous.row.revision === current[3]) return previous;
  }
  const read = () => {
    reader.row ??= db.prepare('SELECT revision, value FROM settings WHERE id = ?');
    const row = reader.row.get(id);
    const value = JSON.parse(row.value);
    // Standalone settings can be opened without a conversation. Once bound,
    // only authenticated grants survive, including on older imported profiles.
    if (id === projectsId && store.sessionBinding() && Array.isArray(value?.matters)) {
      const grants = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='autonomy_grants'").get()
        && db.prepare(`SELECT 1 FROM autonomy_grants WHERE grant_id=? AND matter_id=? AND created_at=?
          AND scope_hash=? AND revoked=0 AND user_message_id IS NOT NULL`);
      for (const matter of value.matters) {
        const grant = matter?.autonomyGrant;
        if (grant && (!validText(grant.id, 200) || !validText(grant.scopeHash, 64) ||
            !grants?.get(grant.id, matter.id, matter.createdAt || '', grant.scopeHash))) delete matter.autonomyGrant;
      }
    }
    return { revision: row.revision, value };
  };
  // Use one SQLite snapshot for the document and its grant checks. A commit
  // racing this load can only invalidate the pre-read version on the next call.
  const row = id === projectsId && committed ? store.atomic(read) : read();
  const entry = { version, row };
  if (committed && version) reader.rows.set(id, entry);
  return entry;
}

function freezeJson(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

// Ignore legacy placeholders in lookups without rewriting the document.
function isProjectRecord(row) {
  return row !== null && typeof row === 'object' && !Array.isArray(row);
}

// Writes and revision-pinned operations must look up the caller's own snapshot.
function recordInSnapshot(rows, id) {
  return rows?.find(row => isProjectRecord(row) && row.id === id);
}

function recordsById(rows, duplicateMessage) {
  const records = new Map();
  for (const row of rows) {
    if (!isProjectRecord(row)) continue;
    if (duplicateMessage && records.has(row.id)) throw new UserError(duplicateMessage, 409);
    records.set(row.id, row);
  }
  return records;
}

function projectsIndex(store) {
  const entry = settingEntry(store, projectsId);
  if (entry.index) return entry.index;
  const { matters, projects } = freezeJson(entry.row).value;
  const byMatterId = recordsById(matters, '有重复的事项编号，请检查事项。');
  const byProjectId = recordsById(projects ?? [], '有重复的项目编号，请检查项目。');
  return entry.index = { byMatterId, byProjectId, byWorkRef: new Map(), version: entry.version };
}

// Optional for older clients; new clients pin a submission to its conversation and attempt.
export function assertChatSubmission(input, binding) {
  if (input.submissionId !== undefined && (typeof input.submissionId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(input.submissionId))) throw new UserError('发送标识不正确');
  const expected = input.binding;
  if (expected === undefined) return;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).some(key => !['conversationId', 'generation'].includes(key)) ||
    typeof expected.conversationId !== 'string' || !expected.conversationId || !Number.isSafeInteger(expected.generation) || expected.generation < 0) throw new UserError('对话关联不正确');
  if (expected.conversationId !== binding?.conversationId || expected.generation !== binding?.generation || binding.status !== 'ready') throw new UserError('对话已切换，请重新读取后再发送', 409);
}

export function replaysChatTurn(turn, input) {
  if (!turn) return false;
  if ((!input.retry || input.text !== undefined) && (typeof input.text !== 'string' || input.text.trim() !== turn.user) ||
    ['selectedWorkRef', 'selectedQuestionId', 'cancelReplyContext'].some(key => (!input.retry || input[key] !== undefined) && input[key] !== turn[key]) ||
    (!input.retry || input.contextTagIds !== undefined) && !sameContextTagIds(turn.contextTagIds, input.contextTagIds)) throw new UserError('消息标识已属于其他内容，请重新读取对话', 409);
  return !input.retry || Boolean(input.submissionId && (turn.submissionId === input.submissionId || turn.submissionIds?.includes(input.submissionId)));
}

// TaskFiles can discard a staged publication without ending its assignment.
// A single file is identified by its content hash. A multi-file attempt uses
// the hash of the ordered output manifest, which also covers paths and sizes.
function reuseVersion(outputs) {
  const bundle = outputs?.[0]?.version?.bundle;
  const outputSha256 = outputs?.length === 1 ? outputs[0].version.sha256 : bundle;
  if (!Array.isArray(outputs) || !outputs.length || ![bundle, outputSha256].every(id => /^[a-f0-9]{64}$/.test(id)) ||
      outputs.some(file => file.version.bundle !== bundle)) throw new UserError('无法核实成果的版本，请重新检查。', 409);
  return { bundle, outputSha256 };
}

function ensureReuseProofs(db) {
  const columns = db.prepare('PRAGMA table_info(material_reuse_proofs)').all();
  const previous = columns.length && (!columns.some(col => col.name === 'output_sha256' && col.pk) ||
    !columns.some(col => col.name === 'bundle') ||
    db.prepare('PRAGMA index_list(material_reuse_proofs)').all().some(index => index.unique &&
      db.prepare('SELECT count(*) AS n FROM pragma_index_info(?)').get(index.name).n === 3));
  if (previous) db.exec('ALTER TABLE material_reuse_proofs RENAME TO prior_reuse_proofs');
  db.exec(`CREATE TABLE IF NOT EXISTS material_reuse_proofs (
    instance_id TEXT NOT NULL, ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
    output_sha256 TEXT NOT NULL, bundle TEXT NOT NULL, work_ref TEXT NOT NULL, mandate TEXT NOT NULL, evidence TEXT NOT NULL,
    PRIMARY KEY(instance_id,ticket_id,assignment_id,output_sha256))`);
  if (!previous) return;
  // Preserve the original evidence and its signature. Do not regenerate a
  // signature or transfer evidence from a different producer during upgrade.
  const insert = db.prepare('INSERT INTO material_reuse_proofs VALUES (?,?,?,?,?,?,?,?)');
  for (const row of db.prepare('SELECT * FROM prior_reuse_proofs').iterate()) {
    const proof = JSON.parse(row.evidence).reuseProof.evidence;
    const producer = row.producer ?? JSON.stringify([row.instance_id, row.ticket_id, row.assignment_id]);
    if (producer !== producerKey(proof) || row.mandate !== proof.signature)
      throw new UserError('无法核实原有成果的来源，请检查记录。', 409);
    const { bundle, outputSha256 } = reuseVersion(proof.outputs);
    insert.run(proof.instanceId, proof.ticketId, proof.assignmentId, outputSha256, bundle, row.work_ref, row.mandate, row.evidence);
  }
  db.exec('DROP TABLE prior_reuse_proofs');
}

// Earlier join records referenced chat rows which can be cleared. Rebuild
// only the original instructions still on file, never new attestations.
function recoverMaterialWording(db, scope, messageId) {
  const rows = db.prepare(`SELECT json_extract(value,'$.value') AS wording FROM matter_constraints
    WHERE matter_id=? AND created_at=? AND superseded_by_message_id IS NULL
      AND json_extract(value,'$.userMessageId')=? ORDER BY rowid`).all(scope[1], scope[2], messageId);
  const text = [...new Set(rows.map(row => row.wording).filter(Boolean))].join('。');
  if (text) db.prepare(`UPDATE material_turn_joins SET raw_text=? WHERE conversation_id=? AND matter_id=?
    AND matter_created_at=? AND user_message_id=? AND raw_text=''`).run(text, ...scope, messageId);
  return text;
}

function ensureMaterialHistory(db) {
  const joins = new Set(db.prepare('PRAGMA table_info(material_turn_joins)').all().map(col => col.name));
  if (!joins.has('turn_seq')) db.exec('ALTER TABLE material_turn_joins ADD COLUMN turn_seq INTEGER NOT NULL DEFAULT 0');
  if (!joins.has('raw_text')) db.exec("ALTER TABLE material_turn_joins ADD COLUMN raw_text TEXT NOT NULL DEFAULT ''");
  db.exec(`UPDATE material_turn_joins AS j SET turn_seq=t.seq,raw_text=json_extract(t.value,'$.user')
    FROM turns t WHERE t.id=j.user_message_id AND (j.raw_text='' OR j.turn_seq=0)
      AND json_extract(t.value,'$.conversationId')=j.conversation_id
      AND json_extract(t.value,'$.source')='user' AND json_type(t.value,'$.user')='text'`);
  if (!db.prepare('PRAGMA table_info(matter_constraints)').all().some(col => col.name === 'superseded_by_message_id')) {
    db.exec('ALTER TABLE matter_constraints ADD COLUMN superseded_by_message_id TEXT');
  }
  for (const row of db.prepare("SELECT * FROM material_turn_joins WHERE raw_text=''").all()) {
    recoverMaterialWording(db, [row.conversation_id, row.matter_id, row.matter_created_at], row.user_message_id);
  }
  // A turn can be corrected more than once. The block records the current
  // question, while each resolved clause keeps its own replacement link.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_rule_replacements'").get()) {
    db.exec(`CREATE TABLE material_rule_replacements (
      conversation_id TEXT NOT NULL, matter_id TEXT NOT NULL, matter_created_at TEXT NOT NULL,
      user_message_id TEXT NOT NULL, kind TEXT NOT NULL, instruction TEXT NOT NULL,
      resolved_by_message_id TEXT NOT NULL, replacement_kind TEXT NOT NULL,
      PRIMARY KEY(conversation_id,matter_id,matter_created_at,user_message_id,kind,instruction));
      INSERT OR IGNORE INTO material_rule_replacements
        SELECT b.conversation_id,c.matter_id,c.created_at,b.user_message_id,json_extract(c.value,'$.kind'),
          json_extract(c.value,'$.value'),c.superseded_by_message_id,json_extract(c.value,'$.kind')
        FROM matter_constraints c JOIN material_turn_blocks b
          ON b.matter_id=c.matter_id AND b.matter_created_at=c.created_at
          AND b.user_message_id=json_extract(c.value,'$.userMessageId')
          AND b.resolved_by_message_id=c.superseded_by_message_id`);
    // An ambiguous protection list had no admissible paths to sign on
    // older versions. Recover its resolution only from a matching repair.
    const rows = db.prepare(`SELECT value FROM matter_constraints WHERE matter_id=? AND created_at=?
      AND json_extract(value,'$.userMessageId')=?`);
    const remember = db.prepare('INSERT OR IGNORE INTO material_rule_replacements VALUES (?,?,?,?,?,?,?,?)');
    for (const draft of db.prepare(`SELECT * FROM material_turn_blocks WHERE reason_code='ambiguous'
        AND resolved_by_message_id<>user_message_id AND raw_text<>''`).all()) {
      const matter = [draft.matter_id, draft.matter_created_at];
      const recorded = id => rows.all(...matter, id).map(row => JSON.parse(row.value));
      const old = recorded(draft.user_message_id);
      const repair = recorded(draft.resolved_by_message_id).map(row => ({ ...row, files: row.paths ?? [] }));
      for (const rule of parseMaterialDirectives(draft.raw_text).rules) {
        if (rule.kind !== 'must_not_touch' || !rule.joins.length || old.some(row => ruleKey(row) === ruleKey(rule)) ||
            !restatesMaterialRule(rule, repair)) continue;
        remember.run(draft.conversation_id, ...matter, draft.user_message_id, rule.kind, rule.value,
          draft.resolved_by_message_id, rule.kind);
      }
    }
  }
  // Only the one-way link to a recorded replacement can change. Keep the
  // original payload, digest, signature and scope immutable even afterwards.
  db.exec(`DROP TRIGGER IF EXISTS immutable_matter_constraint;
    CREATE TRIGGER immutable_matter_constraint BEFORE UPDATE ON matter_constraints
    WHEN OLD.matter_id IS NOT NEW.matter_id OR OLD.created_at IS NOT NEW.created_at OR OLD.rowid IS NOT NEW.rowid
      OR OLD.digest IS NOT NEW.digest OR OLD.value IS NOT NEW.value OR OLD.signature IS NOT NEW.signature
      OR OLD.superseded_by_message_id IS NOT NULL OR NEW.superseded_by_message_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM material_turn_blocks b
        JOIN material_rule_replacements x USING(conversation_id,matter_id,matter_created_at,user_message_id,resolved_by_message_id)
        JOIN matter_constraints r
          ON r.matter_id=b.matter_id AND r.created_at=b.matter_created_at AND r.superseded_by_message_id IS NULL
          AND json_extract(r.value,'$.userMessageId')=b.resolved_by_message_id
          AND json_extract(r.value,'$.kind')=x.replacement_kind
        WHERE b.matter_id=OLD.matter_id AND b.matter_created_at=OLD.created_at
          AND b.user_message_id=json_extract(OLD.value,'$.userMessageId')
          AND x.kind=json_extract(OLD.value,'$.kind') AND x.instruction=json_extract(OLD.value,'$.value')
          AND (x.kind=x.replacement_kind OR (b.reason_code='ambiguous' AND (
               (x.kind='must_reuse' AND x.replacement_kind='must_not_touch' AND json_type(OLD.value,'$.assets') IS NULL)
               OR (x.kind='must_not_touch' AND x.replacement_kind='must_reuse'))))
          AND b.reason_code IN ('ambiguous','incomplete','partial')
          AND b.user_message_id<>b.resolved_by_message_id AND b.resolved_by_message_id=NEW.superseded_by_message_id)
    BEGIN SELECT RAISE(ABORT,'请保留用户原始要求'); END`);
}

const byOutputPath = (a, b) => a.version.path.localeCompare(b.version.path);

export class Store {
  constructor(file) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS autonomy_pending (matter_id TEXT PRIMARY KEY, message_id TEXT UNIQUE NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_control_outbox (
        request_id TEXT PRIMARY KEY, matter_id TEXT NOT NULL, action TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL, result TEXT, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS work_control_pending ON work_control_outbox(matter_id,state);
      CREATE TABLE IF NOT EXISTS work_lineage (
        work_ref TEXT PRIMARY KEY, predecessor_work_ref TEXT NOT NULL, matter_id TEXT NOT NULL,
        CHECK(work_ref<>predecessor_work_ref));
      CREATE TABLE IF NOT EXISTS work_matter_links (
        work_ref TEXT NOT NULL, conversation_id TEXT NOT NULL, matter_id TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(work_ref,conversation_id,matter_id,created_at));
      CREATE TABLE IF NOT EXISTS matter_decisions_projection (
        work_ref TEXT NOT NULL, conversation_id TEXT NOT NULL, matter_id TEXT NOT NULL, created_at TEXT NOT NULL,
        instance_id TEXT NOT NULL, ticket_id TEXT NOT NULL, assignment_id TEXT NOT NULL, decision_id TEXT NOT NULL,
        value TEXT NOT NULL, PRIMARY KEY(matter_id,created_at,work_ref,instance_id,ticket_id,assignment_id,decision_id));
      CREATE TABLE IF NOT EXISTS worker_decision_events (
        work_ref TEXT NOT NULL, conversation_id TEXT NOT NULL, decision_id TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(work_ref,conversation_id,decision_id));
      -- An event may beat the original matter save, or a shared owner may
      -- become known later. Replay from the immutable report in either case.
      CREATE TRIGGER IF NOT EXISTS decisions_on_link AFTER INSERT ON work_matter_links
      BEGIN INSERT OR IGNORE INTO matter_decisions_projection
        SELECT NEW.work_ref,NEW.conversation_id,NEW.matter_id,NEW.created_at,
          json_extract(value,'$.producer.instanceId'),json_extract(value,'$.producer.ticketId'),
          json_extract(value,'$.producer.assignmentId'),decision_id,value FROM worker_decision_events
        WHERE work_ref=NEW.work_ref AND conversation_id=NEW.conversation_id; END;
      CREATE TABLE IF NOT EXISTS matter_decision_issues (
        evidence_id TEXT PRIMARY KEY, reason TEXT NOT NULL, evidence TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS matter_attestation_key (
        id INTEGER PRIMARY KEY CHECK(id=1), value BLOB NOT NULL);
      INSERT OR IGNORE INTO matter_attestation_key VALUES(1,randomblob(32));
      CREATE TABLE IF NOT EXISTS material_dispatches (
        work_ref TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, matter_id TEXT NOT NULL, created_at TEXT NOT NULL,
        project_key TEXT NOT NULL, digests TEXT NOT NULL, signature TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS matter_constraints (
        matter_id TEXT NOT NULL, created_at TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL,
        signature TEXT NOT NULL, superseded_by_message_id TEXT, PRIMARY KEY(matter_id,created_at,digest));
      CREATE TABLE IF NOT EXISTS material_turn_blocks (
        conversation_id TEXT NOT NULL, matter_id TEXT NOT NULL, matter_created_at TEXT NOT NULL,
        user_message_id TEXT NOT NULL, turn_seq INTEGER NOT NULL, reason_code TEXT NOT NULL,
        raw_text TEXT NOT NULL, resolved_by_message_id TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY(conversation_id,matter_id,matter_created_at,user_message_id));
      CREATE TABLE IF NOT EXISTS material_turn_cursors (
        conversation_id TEXT NOT NULL, matter_id TEXT NOT NULL, matter_created_at TEXT NOT NULL,
        last_seq INTEGER NOT NULL, PRIMARY KEY(conversation_id,matter_id,matter_created_at));
      CREATE TABLE IF NOT EXISTS material_turn_joins (
        conversation_id TEXT NOT NULL, matter_id TEXT NOT NULL, matter_created_at TEXT NOT NULL,
        user_message_id TEXT NOT NULL, turn_seq INTEGER NOT NULL DEFAULT 0, raw_text TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(conversation_id,matter_id,matter_created_at,user_message_id));
      CREATE TRIGGER IF NOT EXISTS preserve_matter_constraint BEFORE DELETE ON matter_constraints
      BEGIN SELECT RAISE(ABORT,'请保留用户原始要求'); END;
      CREATE TABLE IF NOT EXISTS matter_authorizations (
        message_id TEXT PRIMARY KEY, message_digest TEXT NOT NULL, matter_id TEXT NOT NULL,
        created_at TEXT NOT NULL, scope_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS autonomy_grants (
        grant_id TEXT PRIMARY KEY, matter_id TEXT NOT NULL, created_at TEXT NOT NULL, scope_hash TEXT NOT NULL,
        user_message_id TEXT NOT NULL UNIQUE, remaining INTEGER NOT NULL CHECK(remaining BETWEEN 0 AND ${allowance}),
        reserved_message_id TEXT UNIQUE, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS autonomy_charges (
        command_id TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES autonomy_grants(grant_id));
      -- The existing Gateway reserves before sending, retains the reservation on
      -- unknown results, then removes it and saves the receipt in one savepoint.
      -- Older recovery-only entries without a grant cannot buy a new reservation.
      CREATE TRIGGER IF NOT EXISTS autonomy_check BEFORE INSERT ON autonomy_pending
      WHEN (json_extract(NEW.value,'$.origin.autonomy.grantId') IS NOT NULL OR EXISTS (
        SELECT 1 FROM settings s, json_each(s.value,'$.matters') m WHERE s.id='projects-matters'
        AND json_extract(m.value,'$.id')=NEW.matter_id)) AND NOT EXISTS (
        SELECT 1 FROM autonomy_grants g, session_binding b, settings s, json_each(s.value,'$.matters') m
        WHERE g.grant_id=json_extract(NEW.value,'$.origin.autonomy.grantId')
        AND s.id='projects-matters' AND s.revision=json_extract(NEW.value,'$.origin.autonomy.revision')
        AND json_extract(m.value,'$.id')=NEW.matter_id AND json_extract(m.value,'$.createdAt')=g.created_at
        AND json_extract(m.value,'$.autonomyGrant.id')=g.grant_id
        AND json_extract(m.value,'$.involvement')='auto' AND json_extract(m.value,'$.status') IN ('active','attention','blocked')
        AND json_extract(m.value,'$.activeWorkRef')=json_extract(NEW.value,'$.origin.autonomy.workRef')
        AND json_extract(m.value,'$.conversationId')=json_extract(b.value,'$.conversationId')
        AND json_extract(NEW.value,'$.origin.conversationId')=json_extract(b.value,'$.conversationId')
        AND json_extract(NEW.value,'$.origin.generation')=json_extract(b.value,'$.generation')
        AND json_extract(NEW.value,'$.origin.sessionId')=json_extract(b.value,'$.dshSessionId')
        AND json_extract(b.value,'$.status')='ready'
        AND g.matter_id=NEW.matter_id AND g.matter_id=json_extract(NEW.value,'$.origin.autonomy.matterId')
        AND NEW.message_id=json_extract(NEW.value,'$.origin.userMessageId')
        AND json_extract(NEW.value,'$.origin.source')='background'
        AND coalesce(json_extract(NEW.value,'$.origin.human'),0)=0
        AND g.scope_hash=json_extract(NEW.value,'$.origin.autonomy.scopeHash')
        AND g.revoked=0 AND g.remaining>0 AND g.reserved_message_id IS NULL
        AND json_extract(NEW.value,'$.origin.autonomy.ordinal')=${allowance + 1}-g.remaining)
      BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER IF NOT EXISTS autonomy_reserve AFTER INSERT ON autonomy_pending
      BEGIN UPDATE autonomy_grants SET remaining=remaining-1,reserved_message_id=NEW.message_id
        WHERE grant_id=json_extract(NEW.value,'$.origin.autonomy.grantId'); END;
      CREATE TRIGGER IF NOT EXISTS autonomy_release AFTER DELETE ON autonomy_pending
      BEGIN UPDATE autonomy_grants SET remaining=remaining+1,reserved_message_id=NULL
        WHERE reserved_message_id=OLD.message_id; END;
      CREATE TABLE IF NOT EXISTS turns (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_binding (id INTEGER PRIMARY KEY CHECK (id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_switches (id TEXT PRIMARY KEY, phase TEXT NOT NULL, value TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS session_switch_pending ON session_switches((1)) WHERE phase != 'done';`);
    this.atomic(() => ensureMaterialHistory(this.db));
    this.atomic(() => ensureReuseProofs(this.db));
    // Keep every PR under the original outbox request, including after an upgrade.
    this.atomic(() => {
      const primary = this.db.prepare('PRAGMA table_info(release_approvals)').all().filter(col => col.pk);
      const legacy = primary.length === 1 && primary[0].name === 'request_id';
      if (legacy) this.db.exec('ALTER TABLE release_approvals RENAME TO single_release_approvals');
      this.db.exec(`CREATE TABLE IF NOT EXISTS release_approvals (
        request_id TEXT NOT NULL, conversation_id TEXT NOT NULL, generation INTEGER NOT NULL,
        matter_id TEXT NOT NULL, created_at TEXT NOT NULL, work_ref TEXT NOT NULL,
        repository TEXT NOT NULL, repo_id TEXT NOT NULL, pr_number INTEGER NOT NULL, action TEXT NOT NULL CHECK(action IN ('merge','deploy')),
        base_ref TEXT NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT NOT NULL, candidate_tree_sha TEXT NOT NULL,
        acceptance_spec_digest TEXT NOT NULL, user_id TEXT NOT NULL, approved_at INTEGER NOT NULL,
        PRIMARY KEY(request_id,repo_id,pr_number))`);
      if (legacy) this.db.exec(`INSERT INTO release_approvals SELECT * FROM single_release_approvals ORDER BY rowid;
        DROP TABLE single_release_approvals`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS exact_release_approval ON release_approvals
        (conversation_id,generation,repository,pr_number,action,head_sha)`);
    });
    for (const [id, value] of [['basic', { assistantName: '贾维斯' }], ['model', { ...defaultModel, encryptedKey: '' }]]) this.db.prepare('INSERT OR IGNORE INTO settings VALUES (?, 0, ?)').run(id, JSON.stringify(value));
    ensureContextTagsSetting(this);
    ensureProjectsMattersSetting(this);
    this.atomic(() => this.indexMatterHistory(this.setting(projectsId).value));
    for (const turn of this.turns()) if (turn.status === 'streaming') this.updateTurn({ ...turn, status: 'interrupted', error: '服务已重启，此次回复未完成' });
  }
  stateVersion() { return sqliteStateVersion(this.db); }
  setting(id) { return structuredClone(settingEntry(this, id).row); }
  settingReadOnly(id) { return freezeJson(settingEntry(this, id).row); }
  matterRecord(id) { return projectsIndex(this).byMatterId.get(id); }
  projectAndMatter(projectId, matterId) {
    const { byProjectId, byMatterId } = projectsIndex(this);
    const matter = byMatterId.get(matterId);
    return { project: byProjectId.get(projectId), matter: matter?.projectId === projectId ? matter : undefined };
  }
  save(id, revision, value) {
    if (id === projectsId) return this.atomic(() => {
      const previous = this.setting(id);
      if (previous.revision !== revision) throw new UserError('事项已在其他窗口更新，请重新加载后保存', 409);
      const next = structuredClone(value);
      this.syncAutonomy(previous, next);
      const saved = this.writeSetting(id, revision, next);
      this.indexMatterHistory(saved.value, previous.value);
      return saved;
    });
    return this.writeSetting(id, revision, value);
  }
  writeSetting(id, revision, value) {
    const changed = this.db.prepare('UPDATE settings SET value = ?, revision = revision + 1 WHERE id = ? AND revision = ?').run(JSON.stringify(value), id, revision);
    if (!changed.changes) throw new UserError('设置已在其他窗口更新，请重新加载后保存', 409);
    return this.setting(id);
  }
  enqueueMatterControl({ requestId, matterId, action, payload }) {
    this.db.prepare(`INSERT INTO work_control_outbox(request_id,matter_id,action,payload,state,updated_at)
      VALUES (?,?,?,?,'pending',?)`).run(requestId, matterId, action, JSON.stringify(payload), Date.now());
  }
  indexMatterHistory(state, previous) {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO work_matter_links
      (work_ref,conversation_id,matter_id,created_at) VALUES (?,?,?,?)`);
    for (const matter of state.matters ?? []) {
      if (!matter?.id || !Array.isArray(matter.workRefs)) continue;
      for (const ref of matter.workRefs) if (isWorkRef(ref)) {
        insert.run(ref, matter.conversationId || '', matter.id, matter.createdAt || '');
      }
    }
    // A real Worker report may already have been projected into the previous
    // bounded list. Only producer-bound rows qualify, never model summaries.
    const prior = recordsById(previous?.matters ?? []);
    const seen = new Set();
    for (const matter of state.matters ?? []) {
      if (!matter?.conversationId || !Array.isArray(matter.decisions)) continue;
      const before = prior.get(matter.id);
      if (before?.createdAt === matter.createdAt && before?.conversationId === matter.conversationId &&
          JSON.stringify(before.decisions) === JSON.stringify(matter.decisions) &&
          JSON.stringify(before.workRefs) === JSON.stringify(matter.workRefs)) continue;
      for (const row of matter.decisions) {
        if (!row?.producer || row.tier !== 'L1' || !matter.workRefs?.includes(row.workRef)) continue;
        const id = JSON.stringify([row.workRef, matter.conversationId, row.id]);
        if (seen.has(id)) continue;
        seen.add(id);
        this.projectMatterDecisions(row.workRef, matter.conversationId, [{ ...row, ...row.producer }]);
      }
    }
  }
  mattersForWork(workRef, conversationId) {
    return this.matterRecordsForWork(workRef, conversationId).map(matter => matter.id);
  }
  matterRecordsForWork(workRef, conversationId) {
    const { byMatterId, byWorkRef, version } = projectsIndex(this);
    let owners = byWorkRef.get(workRef);
    if (!owners) {
      // workRefs is bounded. Consult the durable history by primary key, even
      // when a reference has fallen off the list or its link has been removed.
      const reader = stateReader(this.db);
      reader.links ??= this.db.prepare(`SELECT matter_id,created_at,conversation_id FROM work_matter_links
        WHERE work_ref=? ORDER BY matter_id`);
      const links = reader.links.all(workRef);
      const committed = this.db.isTransaction === false;
      if (committed && version && version !== sqliteStateVersion(this.db))
        return this.atomic(() => this.matterRecordsForWork(workRef, conversationId));
      owners = [];
      for (const link of links) {
        const matter = byMatterId.get(link.matter_id);
        if (matter && (matter.createdAt ?? '') === link.created_at &&
            (matter.conversationId ?? '') === link.conversation_id) owners.push(matter);
      }
      if (committed && owners.length) byWorkRef.set(workRef, owners);
    }
    return owners.filter(matter => conversationId == null || (matter.conversationId ?? '') === conversationId);
  }
  projectMatterDecisions(workRef, conversationId, entries) {
    if (!isWorkRef(workRef) || !conversationId || !Array.isArray(entries)) return 0;
    return this.atomic(() => {
      const remember = this.db.prepare('INSERT OR IGNORE INTO worker_decision_events VALUES (?,?,?,?)');
      const insert = this.db.prepare(`INSERT OR REPLACE INTO matter_decisions_projection
        SELECT l.work_ref,l.conversation_id,l.matter_id,l.created_at,?,?,?,e.decision_id,e.value FROM work_matter_links l
        JOIN worker_decision_events e USING (work_ref,conversation_id)
        WHERE l.work_ref=? AND l.conversation_id=? AND e.decision_id=? AND NOT EXISTS (
          SELECT 1 FROM matter_decisions_projection d WHERE d.matter_id=l.matter_id AND d.created_at=l.created_at
          AND d.work_ref=l.work_ref AND d.decision_id=e.decision_id)`);
      let count = 0;
      for (const entry of entries) {
        if (!verifiedDecision(entry)) continue;
        const { instanceId, ticketId, assignmentId, id, at, tier, actorName, actorRole,
          title, situation, options, chosen, rationale, evidence } = entry;
        const value = JSON.stringify({ id, at, tier, actorName, actorRole, title, situation, options, chosen, rationale,
          evidence, workRef, producer: { instanceId, ticketId, assignmentId } });
        remember.run(workRef, conversationId, id, value);
        count += insert.run(instanceId, ticketId, assignmentId, workRef, conversationId, id).changes;
      }
      return count;
    });
  }
  matterDecisions(matterId, value = this.settingReadOnly(projectsId).value) {
    const matter = recordInSnapshot(value.matters, matterId);
    if (!matter?.conversationId) return [];
    return this.db.prepare(`SELECT value FROM matter_decisions_projection
      WHERE matter_id=? AND created_at=? AND conversation_id=? ORDER BY json_extract(value,'$.at') DESC,decision_id`)
      .all(matterId, matter.createdAt || '', matter.conversationId).map(row => JSON.parse(row.value));
  }
  rebuildMatterDecisions(managerOrConfigs) {
    const configs = Array.isArray(managerOrConfigs) ? managerOrConfigs
      : Array.from(managerOrConfigs?.instances?.values() ?? [], item => item.config);
    const handles = [], sources = new Map(), issues = new Map();
    const report = { scanned: 0, projected: 0, unresolved: [] };
    const issue = (instanceId, ticketId, row, reason) => {
      const summary = { instanceId, ticketId, assignmentId: row?.assignmentId, decisionId: row?.id, reason };
      report.unresolved.push(summary);
      issues.set(digest([instanceId, ticketId, row, reason]), { reason, evidence: JSON.stringify({ ...summary, row }) });
    };
    try {
      for (const { instanceId, stateDir } of configs) {
        try {
          const core = openHistory(stateDir, 'orchestrator.sqlite', handles);
          if (core) sources.set(instanceId, { core,
            gateway: instanceId === 'root' ? openHistory(stateDir, 'jarvis-gateway.sqlite', handles) : null });
        } catch { issue(instanceId, null, null, '原任务记录暂时无法读取'); }
      }
      const verified = [];
      for (const [instanceId, { core }] of sources) {
        let records;
        try {
          records = core.prepare(`SELECT k.key,k.value,t.value AS ticket FROM kv k
            LEFT JOIN ticket t ON t.id=substr(k.key,length('worker-decisions:')+1) WHERE k.key GLOB 'worker-decisions:*'`).all();
        } catch { issue(instanceId, null, null, '无法查询任务决定'); continue; }
        for (const record of records) {
          const ticketId = record.key.slice('worker-decisions:'.length);
          let history;
          try { history = JSON.parse(record.value); } catch { /* Retain the damaged record below. */ }
          if (!Array.isArray(history)) {
            issue(instanceId, ticketId, record.value, '决定记录格式有误');
            continue;
          }
          let ticket, work;
          try {
            ticket = JSON.parse(record.ticket);
            if (ticket?.id === ticketId) work = originalWork(sources, instanceId, ticket);
          } catch { /* Retain each entry separately below. */ }
          for (const entry of history) {
            report.scanned++;
            if (!verifiedDecision(entry) || entry.instanceId !== instanceId || entry.ticketId !== ticketId ||
                !Array.isArray(ticket?.assignments) || !ticket.assignments.some(item => item?.id === entry.assignmentId)) {
              issue(instanceId, ticketId, entry, '决定与原始任务或执行记录不符');
            } else if (!work) {
              issue(instanceId, ticketId, entry, '无法核对原始任务与委派关系');
            } else verified.push({ work, entry });
          }
        }
      }
      return this.atomic(() => {
        this.indexMatterHistory(this.setting(projectsId).value);
        const linked = this.db.prepare('SELECT 1 FROM work_matter_links WHERE work_ref=? AND conversation_id=?');
        for (const { work, entry } of verified) {
          if (!linked.get(work.workRef, work.conversationId)) {
            issue(entry.instanceId, entry.ticketId, entry, '原始任务找不到关联事项');
            continue;
          }
          report.projected += this.projectMatterDecisions(work.workRef, work.conversationId, [entry]);
        }
        const save = this.db.prepare('INSERT OR IGNORE INTO matter_decision_issues VALUES (?,?,?)');
        for (const [hash, { reason, evidence }] of issues) save.run(hash, reason, evidence);
        return report;
      });
    } finally {
      for (const db of handles.reverse()) db.close();
    }
  }
  // The legacy settings document may contain a generated grant on reopening,
  // answering or advancing a milestone. None of those actions signs a new grant.
  syncAutonomy(previous, next) {
    const old = recordsById(previous.value.matters ?? []);
    const bound = this.sessionBinding();
    const find = this.db.prepare('SELECT * FROM autonomy_grants WHERE grant_id=? AND matter_id=? AND created_at=?');
    for (const matter of next.matters ?? []) {
      if (!isProjectRecord(matter)) continue;
      const prior = old.get(matter.id);
      if (prior?.autonomyGrant && matter.involvement !== 'auto') {
        this.db.prepare('UPDATE autonomy_grants SET revoked=1 WHERE grant_id=?').run(prior.autonomyGrant.id);
      }
      if (matter.involvement !== 'auto') continue;
      if (bound && matter.autonomyGrant?.id !== prior?.autonomyGrant?.id) {
        // Only grantAutonomy may install a replacement after checking the
        // admitted message, not a model directive or a settings mutation.
        delete matter.autonomyGrant;
        if (prior?.involvement === 'auto' && prior.createdAt === matter.createdAt) {
          matter.autoContinueCount = Math.max(prior.autoContinueCount ?? 0, matter.autoContinueCount ?? 0);
        }
      }
      if (prior?.involvement === 'auto' && prior.createdAt === matter.createdAt && (
        ['paused','done','cancelled'].includes(prior.status) && matter.status === 'active'
        || prior.targetMilestone !== matter.targetMilestone
        || matter.decisions?.[0]?.tier === 'L3' && matter.decisions[0].id !== prior.decisions?.[0]?.id
        || prior.autonomyGrant && find.get(prior.autonomyGrant.id, prior.id, prior.createdAt))) {
        if (prior.autonomyGrant) matter.autonomyGrant = prior.autonomyGrant;
        else delete matter.autonomyGrant;
        matter.autoContinueCount = Math.max(prior.autoContinueCount ?? 0, matter.autoContinueCount ?? 0);
      }
      const id = matter.autonomyGrant?.id;
      if (!id) continue;
      const grant = find.get(id, matter.id, matter.createdAt || '');
      if (!grant || grant.revoked) continue;
      const held = grant.reserved_message_id ? 1 : 0;
      matter.autoContinueCount = Math.max(matter.autoContinueCount ?? 0, allowance - grant.remaining - held);
      const remaining = Math.max(0, allowance - matter.autoContinueCount - held);
      if (remaining !== grant.remaining) {
        this.db.prepare('UPDATE autonomy_grants SET remaining=? WHERE grant_id=?').run(remaining, id);
        const known = new Set(prior?.countedAutonomyIds ?? []);
        for (const commandId of matter.countedAutonomyIds ?? []) if (!known.has(commandId)) {
          this.db.prepare('INSERT OR IGNORE INTO autonomy_charges VALUES (?,?)').run(commandId, id);
        }
      }
      if (!hasAutonomyGrant(matter, recordInSnapshot(next.projects, matter.projectId))) {
        this.db.prepare('UPDATE autonomy_grants SET revoked=1 WHERE grant_id=?').run(id);
      }
    }
  }
  autonomyGrant(matterId, value = this.settingReadOnly(projectsId).value) {
    const matter = recordInSnapshot(value.matters, matterId);
    if (matter?.involvement !== 'auto') return;
    const grantId = matter.autonomyGrant?.id;
    const row = grantId && this.db.prepare('SELECT * FROM autonomy_grants WHERE grant_id=? AND matter_id=? AND created_at=?')
      .get(grantId, matterId, matter.createdAt || '');
    const remaining = row?.remaining ?? 0;
    const valid = remaining > 0 && !row.revoked && row.scope_hash === matter.autonomyGrant.scopeHash &&
      hasAutonomyGrant(matter, recordInSnapshot(value.projects, matter.projectId));
    return { grantId, remaining, valid };
  }
  // Selecting an existing work can identify a unique original. It is never
  // sufficient to grant autonomy, which still needs an explicit matter tag.
  materialMatterForWork(turn) {
    if (!isWorkRef(turn?.selectedWorkRef) || !turn.conversationId) return;
    const ids = this.mattersForWork(turn.selectedWorkRef, turn.conversationId);
    return ids.length === 1 ? ids[0] : undefined;
  }
  // Validate the entire selection before accepting any member. A material
  // restriction can cover a batch, but autonomy still requires a single tag.
  #selectedMatterTurn(userMessageId, { material = false, split = false } = {}) {
    const turn = typeof userMessageId === 'string' && this.turn(userMessageId);
    const binding = this.sessionBinding();
    const invalid = () => { throw new UserError('需要你在当前对话中选中相关事项并确认。', 403); };
    if (!turn || turn.id !== userMessageId || turn.source !== 'user' || turn.human === false ||
        turn.role && turn.role !== 'user' || turn.autonomy || !validText(turn.user, 32000) ||
        binding?.status !== 'ready' || turn.conversationId !== binding.conversationId || turn.generation !== binding.generation ||
        turn.dshSessionId != null && turn.dshSessionId !== binding.dshSessionId ||
        !Number.isFinite(Date.parse(turn.createdAt)) || !['streaming','complete'].includes(turn.status)) invalid();
    const ids = (turn.contextTagIds ?? []).filter(tag => typeof tag === 'string' && tag.startsWith('matter:')).map(tag => tag.slice(7));
    if (!ids.length && material && turn.selectedWorkRef) ids.push(this.materialMatterForWork(turn));
    if (!ids.length && !split || ids.length > (material ? LIMITS.maxBatchIds : 1) || new Set(ids).size !== ids.length) invalid();
    const { byMatterId } = projectsIndex(this);
    const selected = ids.map(id => byMatterId.get(id));
    for (const matter of selected) {
      if (!matter?.createdAt || matter.conversationId && matter.conversationId !== turn.conversationId ||
          turn.selectedWorkRef && !matter.workRefs?.includes(turn.selectedWorkRef) ||
          !(Date.parse(turn.createdAt) >= Date.parse(matter.createdAt))) invalid();
    }
    return { turn, selected };
  }
  humanMatterTurn(matter, userMessageId, options) {
    const { turn, selected } = this.#selectedMatterTurn(userMessageId, options);
    if (!selected.some(item => item.id === matter?.id && item.createdAt === matter.createdAt))
      throw new UserError('需要你在当前对话中选中这个事项并确认。', 403);
    return turn;
  }
  grantAutonomy({ matterId, userMessageId }) {
    return this.atomic(() => {
      const { revision, value } = this.setting(projectsId);
      const matter = recordInSnapshot(value.matters, matterId);
      const turn = this.humanMatterTurn(matter, userMessageId);
      if (detectExplicitInvolvementIntent(turn.user) !== 'auto' || turn.status !== 'complete') {
        throw new UserError('需要你重新确认自动推进。', 403);
      }
      const used = this.db.prepare('SELECT grant_id FROM autonomy_grants WHERE user_message_id=?').get(userMessageId);
      if (used) {
        if (used.grant_id === matter.autonomyGrant?.id) return this.autonomyGrant(matterId);
        throw new UserError('这条消息已用于之前的授权，请重新确认。', 409);
      }
      const project = recordInSnapshot(value.projects, matter.projectId);
      if (matter.projectId && !project || this.db.prepare('SELECT 1 FROM autonomy_pending WHERE matter_id=?').get(matterId)) {
        throw new UserError('尚未核实上一次自动推进的结果，请稍后再确认。', 409);
      }
      const scopeHash = scopeDigest(matter, project);
      if (!this.db.prepare(`SELECT 1 FROM matter_authorizations WHERE message_id=? AND message_digest=?
          AND matter_id=? AND created_at=? AND scope_hash=?`)
        .get(userMessageId, messageDigest(turn), matter.id, matter.createdAt, scopeHash)) {
        throw new UserError('事项范围或原始消息有变化，请再次确认。', 409);
      }
      const id = 'grant-' + randomUUID().replaceAll('-', '');
      this.db.prepare('UPDATE autonomy_grants SET revoked=1 WHERE matter_id=? AND created_at=?').run(matter.id, matter.createdAt);
      matter.autonomyGrant = { id, scopeHash, revision: revision + 1, at: new Date().toISOString() };
      matter.involvement = 'auto';
      matter.autoContinueCount = 0;
      if (!hasAutonomyGrant(matter, project)) throw new UserError('事项范围已改变，请重新确认。', 409);
      this.db.prepare(`INSERT INTO autonomy_grants
        (grant_id,matter_id,created_at,scope_hash,user_message_id,remaining) VALUES (?,?,?,?,?,?)`)
        .run(id, matter.id, matter.createdAt, scopeHash, userMessageId, allowance);
      this.writeSetting(projectsId, revision, value);
      return this.autonomyGrant(matterId);
    });
  }
  consumeAutonomyGrant(grantId, commandId = randomUUID()) {
    return this.atomic(() => {
      if (!validText(grantId, 200) || !validText(commandId, 1024)) return false;
      const charged = this.db.prepare('SELECT grant_id FROM autonomy_charges WHERE command_id=?').get(commandId);
      if (charged) return charged.grant_id === grantId;
      const row = this.db.prepare('SELECT matter_id FROM autonomy_grants WHERE grant_id=?').get(grantId);
      const { revision, value } = this.setting(projectsId);
      const matter = row && recordInSnapshot(value.matters, row.matter_id);
      const grant = matter && this.autonomyGrant(matter.id, value);
      if (!grant?.valid || grant.grantId !== grantId || !['active', 'blocked', 'attention'].includes(matter.status) ||
          ['accept', 'decide'].includes(matter.actionType)) return false;
      if (!this.db.prepare(`UPDATE autonomy_grants SET remaining=remaining-1 WHERE grant_id=?
        AND revoked=0 AND remaining>0 AND reserved_message_id IS NULL`).run(grantId).changes) return false;
      this.db.prepare('INSERT INTO autonomy_charges VALUES (?,?)').run(commandId, grantId);
      matter.autoContinueCount = allowance - grant.remaining + 1;
      matter.countedAutonomyIds = [...(matter.countedAutonomyIds ?? []), commandId].slice(-16);
      this.writeSetting(projectsId, revision, value);
      return true;
    });
  }
  recordReleaseApproval(input) {
    return this.recordReleaseApprovals([input])[0];
  }
  recordReleaseApprovals(inputs) {
    const first = Array.isArray(inputs) && inputs[0];
    if (!first || inputs.some(input => !input || ['requestId', 'userId', 'matterId', 'workRef', 'action'].some(k => input[k] !== first[k])))
      throw new UserError('请逐一核对这次要合并或发布的版本。', 409);
    return this.atomic(() => {
      const binding = this.sessionBinding();
      const { userId, requestId, matterId } = first;
      const matter = this.matterRecord(matterId);
      const workRef = first.workRef ?? matter?.activeWorkRef ?? '';
      if (!validText(requestId, 160) || !validText(userId, 200) || !matter?.createdAt || binding?.status !== 'ready' ||
          matter.conversationId && matter.conversationId !== binding.conversationId ||
          workRef && (!isWorkRef(workRef) || !matter.workRefs.includes(workRef)) ||
          inputs.some(input => input.manual !== true || input.human === false || input.source && input.source !== 'user' ||
            input.conversationId !== binding.conversationId || input.generation !== binding.generation))
        throw new UserError('请在当前对话中亲自确认这次合并或上线。', 403);
      // Replays must cover exactly the same set. Never extend an earlier approval.
      const count = this.db.prepare('SELECT count(*) AS n FROM release_approvals WHERE request_id=?');
      const previous = count.get(requestId).n;
      if (previous && previous !== inputs.length) throw new UserError('这次确认的版本已经变化，请重新核对。', 409);
      const insert = this.db.prepare(`INSERT INTO release_approvals
        (request_id,conversation_id,generation,matter_id,created_at,work_ref,repository,repo_id,pr_number,action,base_ref,
         base_sha,head_sha,candidate_tree_sha,acceptance_spec_digest,user_id,approved_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(request_id,repo_id,pr_number) DO NOTHING`);
      const seen = new Set(), now = Date.now();
      const approvals = inputs.map(input => {
        const candidate = releaseCandidate(input);
        const repoId = input.repoId ?? input.binding?.repoId ?? candidate.repository;
        const key = JSON.stringify([repoId, candidate.prNumber]);
        if (!validText(repoId, 200) || seen.has(key)) throw new UserError('请核对仓库和合并请求编号。', 409);
        seen.add(key);
        insert.run(requestId, binding.conversationId, binding.generation, matterId, matter.createdAt, workRef,
          candidate.repository, repoId, candidate.prNumber, candidate.action, candidate.baseRef, candidate.baseSha,
          candidate.headSha, candidate.candidateTreeSha, candidate.acceptanceSpecDigest, userId, now);
        const approval = this.findReleaseApproval({ ...candidate, repoId, requestId, workRef, matterId });
        if (!approval || approval.userId !== userId) throw new UserError('这次确认的版本已经变化，请重新核对。', 409);
        return approval;
      });
      if (count.get(requestId).n !== inputs.length) throw new UserError('这次确认的版本已经变化，请重新核对。', 409);
      return approvals;
    });
  }
  findReleaseApproval(query) {
    let version;
    try { version = releaseCandidate(query); } catch { return; }
    const session = this.sessionBinding();
    if (session?.status !== 'ready' || query.conversationId != null && query.conversationId !== session.conversationId ||
        query.generation != null && query.generation !== session.generation) return;
    const rows = this.db.prepare(`SELECT a.* FROM release_approvals a
      LEFT JOIN work_control_outbox o ON o.request_id=a.request_id
      WHERE a.conversation_id=? AND a.generation=? AND a.repository=? AND a.pr_number=? AND a.action=?
        AND a.base_ref=? AND a.base_sha=? AND a.head_sha=? AND a.candidate_tree_sha=? AND a.acceptance_spec_digest=?
        AND (o.state IS NULL OR o.state NOT IN ('failed','superseded'))
      ORDER BY a.rowid DESC`).all(session.conversationId, session.generation, version.repository, version.prNumber, version.action,
      version.baseRef, version.baseSha, version.headSha, version.candidateTreeSha, version.acceptanceSpecDigest);
    if (!rows.length) return;
    const { matters } = this.setting(projectsId).value;
    const row = rows.find(item => (!query.requestId || query.requestId === item.request_id) &&
      (query.repoId === undefined || query.repoId === item.repo_id) &&
      (!query.matterId || query.matterId === item.matter_id) && (query.workRef == null || query.workRef === item.work_ref) &&
      matters.some(m => m.id === item.matter_id && m.createdAt === item.created_at &&
        (!m.conversationId || m.conversationId === session.conversationId)));
    if (!row) return;
    const { repository, action, prNumber, ...fields } = version;
    return { binding: { repoId: row.repo_id, ...fields }, action, userId: row.user_id, manual: true };
  }
  constraintSignature(matter, value) {
    const key = this.db.prepare('SELECT value FROM matter_attestation_key WHERE id=1').get()?.value;
    if (!key) throw new UserError('无法核实原始要求，请先检查事项记录。', 409);
    return createHmac('sha256', key).update(JSON.stringify([matter.id, matter.createdAt, value])).digest('hex');
  }
  saveConstraints(matter, entries) {
    const insert = this.db.prepare(`INSERT INTO matter_constraints(matter_id,created_at,digest,value,signature)
      VALUES (?,?,?,?,?) ON CONFLICT(matter_id,created_at,digest) DO NOTHING`);
    for (const entry of entries) {
      const value = JSON.stringify(entry);
      insert.run(matter.id, matter.createdAt, entry.digest, value, this.constraintSignature(matter, value));
    }
    return this.constraintsForMatter(matter.id);
  }
  attestHostAttestedConstraints({ matterId, userMessageId, must_reuse = [], must_not_touch = [], assets }) {
    return this.atomic(() => {
      const matter = this.matterRecord(matterId);
      const turn = this.humanMatterTurn(matter, userMessageId, { material: true });
      let candidates;
      const catalog = () => candidates ??= this.materialSources?.(matter, { bind: true }) ?? [];
      const parsed = parseMaterialDirectives(turn.user, catalog, turn);
      if (parsed.incomplete) rejectMaterialIssue(incompleteReason(parsed));
      const requested = this.#materialInstructions(matter, turn, parsed.rules, this.constraintsForMatter(matterId), catalog);
      if (!Array.isArray(must_reuse) || !Array.isArray(must_not_touch) || !must_reuse.length && !must_not_touch.length ||
          assets !== undefined && (!Array.isArray(assets) || !assets.length || must_reuse.length !== 1)) {
        throw new UserError('复用要求必须来自你对这个事项的原话。', 403);
      }
      const rules = [];
      for (const [kind, values] of Object.entries({ must_reuse, must_not_touch })) for (const value of values) {
        const rule = requested.find(item => matchesInstruction({ kind, value }, item));
        if (!rule || resolveRuleJoinsWithCatalog(rule, rule.joins.length ? catalog() : [], turn, assets).rule.kind !== kind)
          throw new UserError('请核对这个事项的原始要求。', 403);
        rules.push(rule);
      }
      this.#recordMatterConstraints(matter, turn, { rules }, assets, true);
      this.#syncMaterialTurns(matter, { turn, parsed, attested: true });
      return this.constraintsForMatter(matter.id);
    });
  }
  #recordMatterConstraints(matter, turn, parsed, assets, attesting = false) {
    const matterId = matter.id, userMessageId = turn.id, sourceTurnDigest = messageDigest(turn);
    const entries = [], existing = this.constraintsForMatter(matterId);
    let candidates, pins;
    const catalog = () => {
      if (candidates === undefined) {
        try { candidates = this.materialSources?.(matter, { bind: true }) ?? []; }
        catch { candidates = null; }
      }
      return candidates;
    };
    if (parsed.needsCatalog) parsed = parseMaterialDirectives(turn.user, catalog, turn);
    for (const instruction of this.#materialInstructions(matter, turn, parsed.rules, existing, catalog, { remember: !attesting })) {
      if (instruction.joins.length || instruction.kind === 'must_reuse') catalog();
      const resolved = resolveRuleJoinsWithCatalog(instruction, candidates, turn, assets);
      const { kind, value } = resolved.rule;
      if (resolved.status === 'ambiguous') {
        if (attesting) requireOriginal();
        // A protected path cannot be guessed. An unresolved reuse rule
        // retains the user's words so the owner can choose a version.
        if (kind === 'must_not_touch') continue;
      }
      if (!assets && existing.some(entry => entry.userMessageId === userMessageId && entry.value === value &&
          entry.kind === kind && entry.sourceTurnDigest === sourceTurnDigest)) continue;
      const rule = resolved.status === 'ok' ? resolved.rule : undefined;
      let versions;
      if (kind === 'must_reuse' && rule) {
        versions = assets;
        if (this.materialSources) {
          if (assets && !assets.every(artifact => candidates?.some(row => isDeepStrictEqual(row.artifact, artifact))))
            throw new UserError('无法核实原件的版本和查看权限。', 403);
          if (!assets && candidates) versions = selectOriginals(candidates, turn, rule, pins ??= reuseAssets(existing));
        }
        if (versions && !coversOriginals(rule.files, versions)) {
          if (assets) requireOriginal();
          versions = undefined;
        }
      }
      entries.push({ kind, value, ...(rule?.paths && { paths: rule.paths }),
        ...(kind === 'must_reuse' && rule?.files.length && { files: rule.files }),
        sourceMatterId: matterId, userMessageId, sourceTurnDigest, ...(versions && { assets: versions }),
        digest: digest([matterId, matter.createdAt, userMessageId, turn.user, kind, value, versions]) });
    }
    this.saveConstraints(matter, entries);
    return parsed;
  }
  // New siblings cannot have existed when the user spoke. The completed
  // split in this transaction is the only authority for their identities.
  recordSiblingConstraints(requestId) {
    const row = this.db.prepare("SELECT payload,result FROM work_control_outbox WHERE request_id=? AND action='split' AND state='done'").get(requestId);
    if (!row || !this.db.isTransaction) throw new UserError('无法核实新事项的来源。', 409);
    const { turnId, input, binding } = JSON.parse(row.payload);
    const parsed = parseMaterialDirectives(this.turn(turnId)?.user ?? '');
    if (!hasMaterialIntent(parsed)) return;
    const { turn, selected } = this.#selectedMatterTurn(turnId, { material: true, split: true });
    const { matterIds, revision } = JSON.parse(row.result);
    const snapshot = this.setting(projectsId);
    if (turn.status !== 'streaming' || turn.conversationId !== binding.conversationId ||
        turn.generation !== binding.generation || turn.dshSessionId !== binding.sessionId ||
        revision !== snapshot.revision || revision !== input.revision + 1 ||
        selected.some(item => item.projectId !== input.projectId) ||
        input.matterId && selected.length && !selected.some(item => item.id === input.matterId) ||
        turn.contextTagIds?.some(id => id.startsWith('proj:') && id.slice(5) !== input.projectId))
      throw new UserError('请在原对话中核对项目和事项。', 403);
    for (const id of matterIds) {
      const matter = recordInSnapshot(snapshot.value.matters, id);
      if (matter?.projectId !== input.projectId || matter.conversationId && matter.conversationId !== turn.conversationId ||
          !(Date.parse(matter.createdAt) >= Date.parse(turn.createdAt)))
        throw new UserError('无法核实新事项的来源。', 409);
      const scoped = this.#recordMatterConstraints(matter, turn, parsed);
      this.#syncMaterialTurns(matter, { turn, parsed: scoped });
    }
  }
  // A block belongs to one incarnation of one matter, even for a turn
  // addressed to several matters. It must outlive the chat projection.
  #replacedMaterialRules(scope, messageId) {
    const rows = this.db.prepare(`SELECT kind,instruction AS value FROM material_rule_replacements
      WHERE conversation_id=? AND matter_id=? AND matter_created_at=? AND user_message_id=?
        AND replacement_kind <> 'question_withdrawn'
      UNION SELECT json_extract(value,'$.kind'),json_extract(value,'$.value') FROM matter_constraints
      WHERE matter_id=? AND created_at=? AND superseded_by_message_id IS NOT NULL
        AND json_extract(value,'$.userMessageId')=?`).all(...scope, messageId, scope[1], scope[2], messageId);
    return new Set(rows.map(ruleKey));
  }
  #withdrawnMaterialRules(scope, messageId) {
    const rows = this.db.prepare(`SELECT kind,instruction AS value FROM material_rule_replacements
      WHERE conversation_id=? AND matter_id=? AND matter_created_at=? AND user_message_id=?
        AND resolved_by_message_id=user_message_id AND replacement_kind='question_withdrawn'`).all(...scope, messageId);
    return new Set(rows.map(ruleKey));
  }
  #materialInstructions(matter, turn, rules, entries, catalog, { remember, rechecking, admittedWithoutBlock } = {}) {
    if (!rules.some(rule => rule.pendingWithdrawal)) return rules;
    const scope = [turn.conversationId, matter.id, matter.createdAt];
    const withdrawn = this.#withdrawnMaterialRules(scope, turn.id);
    let replaced;
    return rules.map(rule => {
      if (!rule.pendingWithdrawal) return rule;
      const retired = rechecking && !withdrawn.has(ruleKey(rule)) &&
        wasReplaced(rule, replaced ??= this.#replacedMaterialRules(scope, turn.id));
      const instruction = recordedInstruction(rule, entries, turn, catalog, withdrawn,
        rechecking && admittedWithoutBlock && !retired);
      // A question has no signed row of its own. Preserve that decision
      // even when the file later disappears or the chat is cleared.
      if (remember && !retired && instruction !== rule && !withdrawn.has(ruleKey(rule))) {
        this.db.prepare(`INSERT OR IGNORE INTO material_rule_replacements VALUES (?,?,?,?,?,?,?,'question_withdrawn')`)
          .run(...scope, turn.id, rule.kind, rule.value, turn.id);
      }
      return instruction;
    }).filter(Boolean);
  }
  #materialIssue({ matter, turn, parsed, entries, catalog, confirmation, rechecking }, instructions, verified) {
    let prior;
    const replaced = () => prior ??= this.#replacedMaterialRules([turn.conversationId, matter.id, matter.createdAt], turn.id);
    if (parsed.incomplete && (!rechecking || !replaced().size)) return incompleteReason(parsed);
    // A signed inherited requirement retains its original matter and
    // message digest. Only the owner binding path supplies that row.
    const original = confirmation?.sourceTurnDigest ?? messageDigest(turn);
    const sourceId = confirmation?.sourceMatterId ?? matter.id;
    for (const instruction of instructions) {
      // A compact join was checked when admitted. Rechecking its catalog
      // after clear or inheritance cannot authorize a new instruction.
      const recorded = entries.filter(entry => entry.userMessageId === turn.id &&
        matchesInstruction(entry, instruction) &&
        (rechecking || entry.sourceMatterId === sourceId && entry.sourceTurnDigest === original));
      if (!recorded.length && rechecking && wasReplaced(instruction, replaced())) continue;
      const confirmed = recorded.find(entry => entry.ownerSelected && entry.assets?.length);
      const assets = recorded.flatMap(entry => entry.assets ?? []);
      let rule = instruction;
      if (!confirmed && instruction.joins.length) {
        const resolved = resolveRuleJoinsWithCatalog(instruction, catalog(), turn, assets);
        if (resolved.status !== 'ok') return 'ambiguous';
        rule = resolved.rule;
      }
      if (!recorded.length) return 'unrecorded';
      if (recorded.some(entry => entry.kind !== rule.kind)) return 'ambiguous';
      if (rule.kind === 'must_reuse') {
        if (!assets.length || !confirmed && !coversOriginals(rule.files, assets)) return 'original';
      } else if ([...rule.files, ...rule.paths].some(path => !recorded.some(entry => entry.paths?.includes(path)))) {
        return 'partial';
      }
      verified.push(rule);
    }
  }
  #reviewMaterialTurn(review) {
    const { matter, turn, seq, parsed, entries, attested, firstSeen, confirmation, rechecking } = review;
    const scope = [turn.conversationId, matter.id, matter.createdAt];
    const instructions = this.#materialInstructions(matter, turn, parsed.rules, entries, review.catalog, {
      remember: rechecking ? review.activeUserTurn : firstSeen, rechecking, admittedWithoutBlock: review.admittedWithoutBlock,
    });
    if (!rechecking && instructions.some(rule => rule.joins.length))
      this.db.prepare(`INSERT OR IGNORE INTO material_turn_joins
        (conversation_id,matter_id,matter_created_at,user_message_id,turn_seq,raw_text)
        VALUES (?,?,?,?,?,?)`).run(...scope, turn.id, seq, turn.user);
    const verified = [];
    const code = this.#materialIssue(review, instructions, verified);
    if (code) {
      this.db.prepare(`INSERT INTO material_turn_blocks
        (conversation_id,matter_id,matter_created_at,user_message_id,turn_seq,reason_code,raw_text,created_at)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET reason_code=excluded.reason_code,resolved_by_message_id=NULL
        WHERE resolved_by_message_id IS NULL OR resolved_by_message_id=excluded.user_message_id OR ?`)
        .run(...scope, turn.id, seq, code, turn.user, Date.now(), Number(rechecking));
      return code;
    }
    if (rechecking || !firstSeen && !attested) return;
    if (!verified.length) return;
    // Only an explicit confirmation can clear its own row. A new complete
    // instruction can replace a blocked draft while retaining its evidence.
    const resolve = this.db.prepare(`UPDATE material_turn_blocks SET resolved_by_message_id=?
      WHERE conversation_id=? AND matter_id=? AND matter_created_at=? AND user_message_id=?
      AND resolved_by_message_id IS NULL`);
    if (attested) resolve.run(turn.id, ...scope, turn.id);
    const prior = this.db.prepare(`SELECT * FROM material_turn_blocks WHERE conversation_id=?
      AND matter_id=? AND matter_created_at=? AND resolved_by_message_id IS NULL
      AND (turn_seq<? OR (turn_seq=0 AND raw_text=''))`).all(...scope, seq);
    for (const draft of prior) {
      if (draft.user_message_id === turn.id || confirmation && draft.raw_text) continue;
      const plan = materialRestatement(draft, verified, entries, turn, review.catalog,
        this.#replacedMaterialRules(scope, draft.user_message_id), this.#withdrawnMaterialRules(scope, draft.user_message_id));
      if (!plan) continue;
      const pending = pendingReuseRules(entries).filter(rule =>
        rule.userMessageId === draft.user_message_id && !plan.retire.has(rule.digest));
      if (pending.length) {
        // Supply a missing original only when the new message actually
        // identifies that file. Do not borrow an unrelated attachment.
        const assets = reuseAssets(entries.filter(row => row.userMessageId === turn.id && row.sourceMatterId === matter.id));
        if (!assets.length) continue;
        const replacements = [];
        for (const row of pending) {
          let names;
          try { names = explicitFiles(row.value, assets, draft.raw_text); }
          catch (error) { if (error.code === clarification.code) break; throw error; }
          if (!names.length || !coversOriginals(names, assets)) break;
          const selected = assets.filter(asset => names.some(name => matchesPath(name, asset.version.path)));
          replacements.push({ ...row, assets: selected, files: names, ownerSelected: true,
            digest: digest([row.digest, turn.id, selected]) });
        }
        if (replacements.length !== pending.length) continue;
        this.saveConstraints(matter, replacements);
      }
      if (!resolve.run(turn.id, ...scope, draft.user_message_id).changes) continue;
      for (const { kind, value, replacementKind } of plan.changes.values()) {
        this.db.prepare(`INSERT OR IGNORE INTO material_rule_replacements VALUES (?,?,?,?,?,?,?,?)`)
          .run(...scope, draft.user_message_id, kind, value, turn.id, replacementKind);
      }
      for (const id of plan.retire) {
        this.db.prepare(`UPDATE matter_constraints SET superseded_by_message_id=?
          WHERE matter_id=? AND created_at=? AND digest=? AND superseded_by_message_id IS NULL`)
          .run(turn.id, matter.id, matter.createdAt, id);
      }
    }
  }
  // Inspect legacy messages in order once per matter. A cursor never
  // substitutes for the durable blocks or the current-turn signature check.
  #syncMaterialTurns(matter, { turn, parsed, attested = false, confirmation, recheck = true, userTurn = turn } = {}) {
    const binding = this.sessionBinding();
    if (!matter?.createdAt || binding?.status !== 'ready' ||
        matter.conversationId && matter.conversationId !== binding.conversationId) return;
    const scope = [binding.conversationId, matter.id, matter.createdAt];
    // Even a plain follow-up can settle an old list question. Passive
    // reads may recognize it but must not write replacement history.
    const activeUserTurn = userTurn?.source === 'user' && userTurn.human !== false && !userTurn.autonomy &&
      (!userTurn.role || userTurn.role === 'user') && userTurn.conversationId === binding.conversationId &&
      userTurn.generation === binding.generation && (userTurn.dshSessionId == null || userTurn.dshSessionId === binding.dshSessionId) &&
      (userTurn === turn || userTurn.contextTagIds?.includes('matter:' + matter.id) ||
        userTurn.selectedWorkRef && matter.workRefs?.includes(userTurn.selectedWorkRef));
    const cursor = this.db.prepare(`SELECT last_seq FROM material_turn_cursors WHERE
      conversation_id=? AND matter_id=? AND matter_created_at=?`).get(...scope)?.last_seq ?? 0;
    const end = this.db.prepare('SELECT max(seq) AS seq FROM turns').get().seq ?? 0;
    let candidates, entries, currentIssue;
    const catalog = () => {
      try { return candidates ??= this.materialSources?.(matter, { bind: true }) ?? []; }
      catch { return null; }
    };
    const inspect = (message, seq, result, verified, join) => {
      if (result.needsCatalog) result = parseMaterialDirectives(message.user, catalog, message);
      if (!hasMaterialIntent(result)) return;
      entries ??= this.constraintsForMatter(matter.id);
      return this.#reviewMaterialTurn({ matter, turn: message, seq, parsed: result, entries, catalog,
        attested: verified, firstSeen: seq > cursor, confirmation: verified ? confirmation : undefined,
        rechecking: !!join, admittedWithoutBlock: !!join && join.block_message_id == null, activeUserTurn });
    };
    // A newly shared file can make a compact join ambiguous after the
    // original turn. Revisit only those turns, before any restatement.
    if (recheck) {
      const joins = this.db.prepare(`SELECT j.user_message_id,j.turn_seq,j.raw_text,t.value,b.user_message_id AS block_message_id
        FROM material_turn_joins j
        LEFT JOIN material_turn_blocks b USING(conversation_id,matter_id,matter_created_at,user_message_id)
        LEFT JOIN turns t ON t.id=j.user_message_id AND t.seq=j.turn_seq
        WHERE j.conversation_id=? AND j.matter_id=? AND j.matter_created_at=?
          AND (b.user_message_id IS NULL OR b.resolved_by_message_id IS NOT NULL)`).all(...scope);
      for (const row of joins) {
        // A direct recheck of the old message needs the same evidence as
        // a follow-up, before the usual full signature check below.
        if (row.user_message_id === turn?.id && !(activeUserTurn && row.block_message_id == null &&
            row.raw_text === turn.user && parsed.rules.some(rule => rule.pendingWithdrawal))) continue;
        const message = { id: row.user_message_id, conversationId: binding.conversationId,
          user: row.raw_text || recoverMaterialWording(this.db, scope, row.user_message_id),
          attachments: row.value ? JSON.parse(row.value).attachments : undefined };
        if (!message.user) {
          // Keep scanning so a later verified correction can clear this
          // block. The resolved block also retires the orphan join.
          this.db.prepare(`INSERT OR IGNORE INTO material_turn_blocks
            (conversation_id,matter_id,matter_created_at,user_message_id,turn_seq,reason_code,raw_text,created_at)
            VALUES (?,?,?,?,?,'ambiguous','',?)`).run(...scope, message.id, row.turn_seq, Date.now());
          continue;
        }
        inspect(message, row.turn_seq, parseMaterialDirectives(message.user), false, row);
      }
    }
    if (cursor < end) {
      const history = this.db.prepare(`SELECT seq,value FROM turns WHERE seq>? AND seq<=?
        AND json_extract(value,'$.conversationId')=? AND json_extract(value,'$.source')='user'
        ORDER BY seq`).all(cursor, end, binding.conversationId);
      for (const row of history) {
        const message = JSON.parse(row.value);
        if (turn?.id === message.id) {
          currentIssue = inspect(turn, row.seq, parsed, attested);
          turn = undefined;
          continue;
        }
        if (message.human === false || message.role && message.role !== 'user' || message.autonomy ||
            message.generation !== binding.generation || message.dshSessionId != null && message.dshSessionId !== binding.dshSessionId ||
            typeof message.user !== 'string' || !(Date.parse(message.createdAt) >= Date.parse(matter.createdAt))) continue;
        const tags = message.contextTagIds?.filter(tag => typeof tag === 'string' && tag.startsWith('matter:')) ?? [];
        if (tags.length ? !tags.includes('matter:' + matter.id) :
            !message.selectedWorkRef || !matter.workRefs?.includes(message.selectedWorkRef)) continue;
        inspect(message, row.seq, parseMaterialDirectives(message.user), false);
      }
      this.db.prepare(`INSERT INTO material_turn_cursors VALUES (?,?,?,?)
        ON CONFLICT DO UPDATE SET last_seq=excluded.last_seq`).run(...scope, end);
    }
    if (turn) {
      const row = this.db.prepare('SELECT seq FROM turns WHERE id=?').get(turn.id);
      if (row) currentIssue = inspect(turn, row.seq, parsed, attested);
      else if (confirmation) currentIssue = inspect(turn, cursor, parsed, true);
    }
    return currentIssue ?? this.#materialBlock(matter, binding.conversationId);
  }
  #materialBlock(matter, conversationId) {
    return this.db.prepare(`SELECT reason_code FROM material_turn_blocks WHERE conversation_id=? AND matter_id=?
      AND matter_created_at=? AND resolved_by_message_id IS NULL ORDER BY turn_seq LIMIT 1`)
      .get(conversationId, matter.id, matter.createdAt)?.reason_code;
  }
  assertMaterialTurnRecorded(origin, ids) {
    const persisted = this.turn(origin.userMessageId);
    if (persisted && origin.text != null && origin.text !== persisted.user)
      throw new UserError('请在原对话中核对这次要求。', 403);
    const machine = !persisted && origin.autonomy && origin.source === 'background' && origin.human === false;
    const parsed = parseMaterialDirectives(machine ? '' : persisted?.user ?? origin.text ?? '');
    const targets = new Map();
    if (parsed.rules.length || parsed.incomplete) {
      const { turn, selected } = this.#selectedMatterTurn(origin.userMessageId, { material: true });
      if (origin.conversationId !== turn.conversationId ||
          origin.generation != null && origin.generation !== turn.generation ||
          origin.sessionId != null && origin.sessionId !== this.sessionBinding().dshSessionId)
        throw new UserError('请在原对话中核对这次要求。', 403);
      for (const matter of selected) targets.set(matter.id, matter);
    }
    const { byMatterId } = projectsIndex(this);
    const scope = new Set([...ids, ...targets.keys()]);
    // A follow-up can contain no material verbs at all. Its saved selection
    // still identifies the matters whose drafts must be checked.
    if (persisted && persisted.conversationId === origin.conversationId) {
      for (const tag of persisted.contextTagIds ?? [])
        if (typeof tag === 'string' && tag.startsWith('matter:')) scope.add(tag.slice(7));
      if (persisted.selectedWorkRef)
        for (const id of this.mattersForWork(persisted.selectedWorkRef, origin.conversationId)) scope.add(id);
    }
    const issues = this.atomic(() => [...scope].map(id => {
      const matter = targets.get(id) ?? byMatterId.get(id);
      return this.#syncMaterialTurns(matter, targets.has(id) ? { turn: persisted, parsed }
        : { userTurn: persisted?.conversationId === origin.conversationId ? persisted : undefined });
    }));
    // Report after committing. Throwing inside the savepoint would undo
    // exactly the discovery that the next continuation needs to see.
    rejectMaterialIssue(issues.find(Boolean));
    if ([...targets.keys()].some(id => !ids.has(id))) rejectMaterialIssue('unrecorded');
  }
  constraintsForMatter(matterId) {
    const matter = this.matterRecord(matterId);
    if (!matter) throw new UserError('找不到要核对的事项。', 404);
    return this.db.prepare(`SELECT digest,value,signature FROM matter_constraints
      WHERE matter_id=? AND created_at=? AND superseded_by_message_id IS NULL ORDER BY rowid`)
      .all(matter.id, matter.createdAt ?? '').map(row => {
        if (this.constraintSignature(matter, row.value) !== row.signature) {
          throw new UserError('原始要求有变化，已暂停处理。请核对原始要求。', 409);
        }
        const entry = JSON.parse(row.value);
        if (entry.digest !== row.digest || !['must_reuse','must_not_touch'].includes(entry.kind))
          throw new UserError('原始要求与原记录不一致。', 409);
        return entry;
      });
  }
  assertOriginalsBound(matterId) {
    const matter = this.matterRecord(matterId);
    rejectMaterialIssue(this.atomic(() => this.#syncMaterialTurns(matter)));
    if (pendingReuseRules(this.constraintsForMatter(matterId)).length) requireOriginal();
  }
  reuseChoices(matterId, { bind = false, summary = false } = {}) {
    const pending = pendingReuseRules(this.constraintsForMatter(matterId));
    if (!pending.length) return [];
    const matter = this.matterRecord(matterId);
    const session = this.sessionBinding();
    if (session?.status !== 'ready' || matter.conversationId && matter.conversationId !== session.conversationId) return [];
    if (summary) return pending.map(rule => ({ ruleDigest: rule.digest, reason: clarification.reason }));
    let candidates;
    try { candidates = this.materialSources?.(matter, { bind }) ?? []; }
    catch { candidates = []; }
    return pending.map(rule => ({
      ruleDigest: rule.digest, instruction: rule.value, reason: clarification.reason,
      choices: candidates.map(({ artifact, workRef, title, finalizedAt }) => ({
        assetId: this.constraintSignature(matter, [session.conversationId, session.generation, session.dshSessionId, rule.digest, artifact]),
        workRef, title, path: artifact.version.path, bundle: artifact.version.bundle, finalizedAt,
        ...(bind && { artifact }),
      })),
    }));
  }
  bindMatterConstraintAssets({ matterId, revision, ruleDigest, assetIds }) {
    return this.atomic(() => {
      const snapshot = this.setting(projectsId);
      const matter = recordInSnapshot(snapshot.value.matters, matterId);
      if (!matter || revision !== snapshot.revision) throw new UserError('事项已变化，请刷新后重新确认。', 409);
      if (!Array.isArray(assetIds) || !assetIds.length || new Set(assetIds).size !== assetIds.length ||
          assetIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) requireOriginal();
      const pending = this.reuseChoices(matterId, { bind: true }).find(row => row.ruleDigest === ruleDigest);
      if (!pending) throw new UserError('原件要求已变化，请刷新后重新确认。', 409);
      const assets = assetIds.map(id => pending.choices.find(item => item.assetId === id)?.artifact);
      if (assets.some(asset => !asset)) throw new UserError('原件或查看权限已变化，请重新选择。', 403);
      const rule = this.constraintsForMatter(matterId).find(item => item.digest === ruleDigest);
      const conversationId = this.sessionBinding().conversationId;
      const scope = [conversationId, matter.id, matter.createdAt];
      const message = this.turn(rule.userMessageId);
      const block = this.db.prepare(`SELECT raw_text FROM material_turn_blocks WHERE conversation_id=? AND
        matter_id=? AND matter_created_at=? AND user_message_id=? AND resolved_by_message_id IS NULL`)
        .get(...scope, rule.userMessageId);
      const joined = this.db.prepare(`SELECT raw_text FROM material_turn_joins WHERE conversation_id=? AND
        matter_id=? AND matter_created_at=? AND user_message_id=?`).get(...scope, rule.userMessageId);
      // Choosing an original verifies one clause. Recheck the entire
      // recorded turn, including any other requests in either order.
      const original = message?.conversationId === conversationId && messageDigest(message) === rule.sourceTurnDigest
        ? message : undefined;
      const user = original?.user || block?.raw_text || joined?.raw_text ||
        recoverMaterialWording(this.db, scope, rule.userMessageId);
      const files = explicitFiles(rule.value, assets, user);
      if (files.length > 1 && !coversOriginals(files, assets)) requireOriginal();
      const entries = this.saveConstraints(matter, [{ ...rule, assets, ownerSelected: true,
        files: assets.map(asset => asset.version.path), digest: digest([ruleDigest, assets]) }]);
      if (user) {
        const turn = original ?? { id: rule.userMessageId, conversationId, user };
        this.#syncMaterialTurns(matter, { turn, parsed: parseMaterialDirectives(turn.user), attested: true, confirmation: rule });
      }
      return entries;
    });
  }
  inheritConstraints(fromMatterId, toMatterId = fromMatterId) {
    return this.atomic(() => {
      if (fromMatterId === toMatterId) return this.constraintsForMatter(fromMatterId);
      const { byMatterId } = projectsIndex(this);
      const source = byMatterId.get(fromMatterId);
      const target = byMatterId.get(toMatterId);
      if (!source?.createdAt || !target?.createdAt || target.projectId !== source.projectId ||
          target.conversationId && source.conversationId && target.conversationId !== source.conversationId) {
        throw new UserError('只能给同一项目、同一对话的事项沿用原要求。', 409);
      }
      this.#syncMaterialTurns(source);
      this.#syncMaterialTurns(target);
      const scope = [target.id, target.createdAt, this.sessionBinding()?.conversationId ?? '', source.id, source.createdAt];
      this.db.prepare(`INSERT OR IGNORE INTO material_turn_blocks
        SELECT conversation_id,?,?,user_message_id,max(turn_seq,coalesce((SELECT max(seq) FROM turns),0)),
          reason_code,raw_text,NULL,created_at
        FROM material_turn_blocks WHERE conversation_id=? AND matter_id=? AND matter_created_at=?
        AND resolved_by_message_id IS NULL`).run(...scope);
      this.db.prepare(`INSERT OR IGNORE INTO material_rule_replacements
        SELECT conversation_id,?,?,user_message_id,kind,instruction,resolved_by_message_id,replacement_kind
        FROM material_rule_replacements WHERE conversation_id=? AND matter_id=? AND matter_created_at=?`).run(...scope);
      this.db.prepare(`INSERT OR IGNORE INTO material_turn_joins
        (conversation_id,matter_id,matter_created_at,user_message_id,turn_seq,raw_text)
        SELECT j.conversation_id,?,?,j.user_message_id,j.turn_seq,j.raw_text FROM material_turn_joins j
        LEFT JOIN material_turn_blocks b USING(conversation_id,matter_id,matter_created_at,user_message_id)
        WHERE j.conversation_id=? AND j.matter_id=? AND j.matter_created_at=?
          AND (j.raw_text<>'' OR b.resolved_by_message_id IS NULL)`).run(...scope);
      return this.saveConstraints(target, this.constraintsForMatter(fromMatterId));
    });
  }
  // The first worker may start before the daily turn has its receipt. Bind
  // the predicted Gateway work ID before IPC, without creating a user-visible
  // work link or granting access to a new consumer.
  prepareMaterialDispatch({ workRef, matterId, conversationId }, { hostKey }) {
    const fail = () => { throw new UserError('无法核对原件和修改要求，请先核对事项。', 409); };
    this.assertOriginalsBound(matterId);
    return this.atomic(() => {
      const matter = this.matterRecord(matterId);
      const binding = this.sessionBinding();
      if (!isWorkRef(workRef) || !matter?.projectId || !matter.createdAt || binding?.status !== 'ready' ||
          binding.conversationId !== conversationId || matter.conversationId && matter.conversationId !== conversationId ||
          !(hostKey instanceof Uint8Array) || hostKey.byteLength !== 32) fail();
      rejectMaterialIssue(this.#materialBlock(matter, conversationId));
      const digests = this.constraintsForMatter(matterId).map(rule => rule.digest);
      if (!digests.length) fail();
      const values = [workRef, conversationId, matterId, matter.createdAt, matter.projectId, JSON.stringify(digests)];
      const signature = this.materialDispatchSignature(hostKey, values);
      this.db.prepare('INSERT OR IGNORE INTO material_dispatches VALUES (?,?,?,?,?,?,?)').run(...values, signature);
      const result = this.resolveMaterialConstraints({ workRef, matterId, conversationId, constraintsRequired: true }, { hostKey });
      if (result.status !== 'ok') fail();
      return { constraintsRequired: true, materialConstraints: result.constraints };
    });
  }
  materialDispatchSignature(key, values) {
    return createHmac('sha256', key).update('material.dispatch.v1\0').update(JSON.stringify(values)).digest('hex');
  }
  // Keep the initial signed dispatch intact. A missing digest is acceptable
  // only if an approved correction leads to a verified active row in this
  // conversation and matter. A signed original must still require reuse.
  #coversDispatchPins(pinned, matter, rules) {
    const ids = JSON.parse(pinned.digests);
    const covered = new Set(rules.map(({ rule }) => rule.digest));
    if (ids.every(id => covered.has(id))) return true;
    const past = this.db.prepare(`SELECT c.value,c.digest,c.signature,c.superseded_by_message_id,x.replacement_kind FROM matter_constraints c
      JOIN material_rule_replacements x ON x.matter_id=c.matter_id AND x.matter_created_at=c.created_at
        AND x.user_message_id=json_extract(c.value,'$.userMessageId') AND x.resolved_by_message_id=c.superseded_by_message_id
        AND x.instruction=json_extract(c.value,'$.value') AND x.kind=json_extract(c.value,'$.kind')
      WHERE x.conversation_id=? AND c.matter_id=? AND c.created_at=?
        AND (x.kind=x.replacement_kind OR (x.kind='must_not_touch' AND x.replacement_kind='must_reuse'))`)
      .all(pinned.conversation_id, matter.id, matter.createdAt);
    const predecessors = new Map();
    for (const row of past) {
      const rule = JSON.parse(row.value);
      if (row.digest !== rule.digest || this.constraintSignature(matter, row.value) !== row.signature) return false;
      const key = JSON.stringify([row.superseded_by_message_id, row.replacement_kind]);
      if (!predecessors.has(key)) predecessors.set(key, []);
      predecessors.get(key).push(rule);
    }
    const pending = rules.map(({ rule }) => rule);
    while (pending.length) {
      const next = pending.pop(), key = JSON.stringify([next.userMessageId, next.kind]);
      for (const old of predecessors.get(key) ?? []) {
        covered.add(old.digest);
        pending.push(old);
      }
      predecessors.delete(key);
    }
    return ids.every(id => covered.has(id));
  }
  // Only an independent host observation may attest changed bytes. Keep the
  // proof separate from the signed rules that were pinned before execution.
  recordDerivedDeliverable(input, { hostKey, grants }) {
    // Publication checks run inside a synchronous SQLite transaction. Keep
    // the optional runtime dependency lazy for standalone daily stores.
    const { enforceReuseProof } = createRequire(import.meta.url)('./workspace-hub/material-grant-store.mjs');
    const { instanceId, ticketId, assignmentId, derivedFromAsset, outputs, reuseProof } = input;
    const binding = { instanceId, ticketId, assignmentId };
    return this.atomic(() => {
      const owner = this.materialBinding?.(binding);
      const policy = grants.resolveConstraints({ ...binding, stage: 'tool', tool: 'read' });
      const mandate = policy?.attestation;
      const sources = Array.isArray(derivedFromAsset) ? derivedFromAsset : [derivedFromAsset];
      if (!owner || !mandate || !isDeepStrictEqual(mandate.constraints.assets, sources) ||
          !['workRef','matterId','projectKey'].every(key => owner[key] === mandate.constraints[key]) ||
          grants.verifyHostAttestedConstraints({ ...binding, stage: 'tool', tool: 'read', constraintsRequired: true }) !== true)
        throw new UserError('无法核实成果使用的原件，请核对原件和来源。', 409);
      enforceReuseProof(hostKey, reuseProof, { binding, signature: mandate.signature, outputs });
      const producer = producerKey(binding);
      const provenance = input.provenance;
      const evidence = JSON.stringify({ derivedFromAsset: sources, reuseProof, ...(provenance && { provenance,
        provenanceSignature: this.materialDispatchSignature(hostKey, ['reuse', producer, reuseProof.signature, provenance]) }) });
      const version = reuseVersion(reuseProof.evidence.outputs);
      const { bundle, outputSha256 } = version;
      // A new file requires a new observation. Re-reading the same call
      // history after someone replaced the file cannot prove a second edit.
      if (provenance) {
        const reused = this.db.prepare(`SELECT 1 FROM material_reuse_proofs p, json_each(p.evidence, '$.provenance') step
          WHERE instance_id=? AND ticket_id=? AND assignment_id=?
            AND json_extract(step.value,'$.stepsDigest')=? AND json_extract(step.value,'$.outputPath')=?
            AND json_extract(step.value,'$.outputSha256')<>? LIMIT 1`);
        for (const step of provenance) if (step.stepsDigest && reused.get(instanceId, ticketId, assignmentId,
          step.stepsDigest, step.outputPath, step.outputSha256)) throw new UserError('文件已变化，请重新核对修改记录。', 409);
      }
      const prior = this.#proofRow({ ...binding, outputSha256 });
      if (prior && prior.bundle !== bundle) {
        // Identical bytes may have been staged under the wrong filename.
        // Replacing that attempt must never remove published evidence.
        this.discardReuseProofs({ ...binding, bundle: prior.bundle });
      }
      this.db.prepare(`INSERT OR IGNORE INTO material_reuse_proofs
        (instance_id,ticket_id,assignment_id,output_sha256,bundle,work_ref,mandate,evidence)
        VALUES (?,?,?,?,?,?,?,?)`).run(instanceId, ticketId, assignmentId, outputSha256, bundle, owner.workRef, mandate.signature, evidence);
      const recorded = this.#proofRow({ ...binding, ...version });
      if (recorded?.evidence !== evidence || recorded.work_ref !== owner.workRef || recorded.mandate !== mandate.signature)
        throw new UserError('这份成果的来源与原记录不一致，请重新核对。', 409);
      return JSON.parse(evidence);
    });
  }
  #proofRow({ instanceId, ticketId, assignmentId, outputSha256, bundle, outputs }) {
    if (outputs !== undefined) {
      const version = reuseVersion(outputs);
      if (outputSha256 != null && outputSha256 !== version.outputSha256 || bundle != null && bundle !== version.bundle) return;
      ({ bundle, outputSha256 } = version);
    }
    // An unqualified lookup is safe only when there is exactly one attempt.
    const rows = this.db.prepare(`SELECT * FROM material_reuse_proofs WHERE instance_id=? AND ticket_id=? AND assignment_id=?
      AND (? IS NULL OR output_sha256=?) AND (? IS NULL OR bundle=?) LIMIT 2`)
      .all(instanceId, ticketId, assignmentId, outputSha256 ?? null, outputSha256 ?? null, bundle ?? null, bundle ?? null);
    if (rows.length !== 1) return;
    const row = rows[0], proof = JSON.parse(row.evidence).reuseProof.evidence;
    const version = reuseVersion(proof.outputs);
    if (proof.instanceId !== instanceId || proof.ticketId !== ticketId || proof.assignmentId !== assignmentId ||
        row.output_sha256 !== version.outputSha256 || row.bundle !== version.bundle ||
        row.mandate !== proof.signature) throw new UserError('成果版本与原记录不一致，请重新核对。', 409);
    if (outputs && !isDeepStrictEqual([...outputs].sort(byOutputPath), [...proof.outputs].sort(byOutputPath))) return;
    return row;
  }
  findReuseProof(query) {
    const row = this.#proofRow(query);
    return row && JSON.parse(row.evidence);
  }
  discardReuseProofs({ instanceId, ticketId, assignmentId, bundle }) {
    if (!/^[a-f0-9]{64}$/.test(bundle) || this.isPublishedMaterialBundle?.({ instanceId, ticketId, assignmentId, bundle }))
      throw new UserError('请只移除尚未交付的版本。', 409);
    return this.db.prepare(`DELETE FROM material_reuse_proofs WHERE instance_id=? AND ticket_id=? AND assignment_id=? AND bundle=?`)
      .run(instanceId, ticketId, assignmentId, bundle).changes;
  }
  // Called synchronously by the shared task store during dispatch, tool use,
  // publication and verification. A failed read cannot drop a requirement.
  resolveMaterialConstraints(query, { hostKey } = {}) {
    const unreadable = { status: 'unreadable', reason: '无法确认这次工作的原始要求，请检查事项和原件。' };
    try {
      const binding = this.sessionBinding();
      if (binding?.status !== 'ready' || query.conversationId && query.conversationId !== binding.conversationId) return unreadable;
      const owner = query.instanceId && query.ticketId && query.assignmentId ? this.materialBinding?.(query) : undefined;
      const workRef = owner?.workRef ?? query.workRef;
      if (owner && query.workRef && owner.workRef !== query.workRef) return unreadable;
      if (!workRef && !query.matterId) return query.constraintsRequired ? unreadable : { status: 'none' };
      const ids = isWorkRef(workRef) ? this.mattersForWork(workRef, binding.conversationId) : [];
      const askOwner = id => {
        if (query.instanceId || !this.materialSources) return { ...clarification };
        const choices = this.reuseChoices(id).flatMap(rule => rule.choices.map(item => ({ ...item, ruleDigest: rule.ruleDigest })));
        return { ...clarification, choices };
      };
      if (query.matterId && !ids.includes(query.matterId)) {
        const matter = this.matterRecord(query.matterId);
        if (matter && (!matter.conversationId || matter.conversationId === binding.conversationId) &&
            pendingReuseRules(this.constraintsForMatter(matter.id)).length) return askOwner(matter.id);
      }
      if (!isWorkRef(workRef)) return unreadable;
      const pinned = this.db.prepare('SELECT * FROM material_dispatches WHERE work_ref=?').get(workRef);
      if (pinned) {
        const { conversation_id, matter_id, created_at, project_key, digests, signature } = pinned;
        if (conversation_id !== binding.conversationId || this.materialDispatchSignature(hostKey,
          [workRef, conversation_id, matter_id, created_at, project_key, digests]) !== signature) return unreadable;
        ids.push(matter_id);
      }
      const { byMatterId } = projectsIndex(this);
      const linked = [];
      for (const matter of byMatterId.values()) {
        if (ids.includes(matter.id) || matter.workRefs?.includes(workRef) &&
            (!matter.conversationId || matter.conversationId === binding.conversationId)) linked.push(matter);
      }
      for (const matter of linked) {
        const code = this.atomic(() => this.#syncMaterialTurns(matter, {
          recheck: !query.instanceId || query.stage === 'dispatch',
        }));
        if (code === 'original' || code === 'ambiguous') return askOwner(matter.id);
        if (code) return { status: 'unreadable', reason: code === 'incomplete' ? incompleteMaterial : unrecordedMaterial };
      }
      const rules = linked.flatMap(matter => this.constraintsForMatter(matter.id).map(rule => ({ matter, rule })));
      if (pinned && (!rules.length || linked.length !== 1 || linked[0].createdAt !== pinned.created_at ||
          linked[0].projectId !== pinned.project_key || linked[0].conversationId && linked[0].conversationId !== binding.conversationId ||
          !this.#coversDispatchPins(pinned, linked[0], rules))) return unreadable;
      if (!rules.length) {
        if (query.constraintsRequired || query.matterId && !linked.some(m => m.id === query.matterId) &&
            byMatterId.has(query.matterId) && this.constraintsForMatter(query.matterId).length) return unreadable;
        return { status: 'none' };
      }
      const pending = linked.find(m => pendingReuseRules(rules.filter(item => item.matter === m).map(item => item.rule)).length);
      if (pending) return askOwner(pending.id);
      if (!(hostKey instanceof Uint8Array) || hostKey.byteLength !== 32 || linked.length !== 1) return unreadable;
      const [matter] = linked;
      if (!matter.projectId || [owner, query].some(scope => scope && (
        scope.matterId && scope.matterId !== matter.id || scope.projectKey && scope.projectKey !== matter.projectId))) return unreadable;
      const requirementsRevision = (matter.requirementsEpoch ?? 0) + 1;
      if (query.requirementsRevision !== undefined && query.requirementsRevision !== requirementsRevision) return unreadable;
      const constraints = rules.map(({ rule }) => {
        const data = { ...rule, projectKey: matter.projectId, matterId: matter.id, workRef, requirementsRevision, constraintsRequired: true,
          ...(rule.kind === 'must_reuse' && { forbidScratchRewrite: true }) };
        const signature = createHmac('sha256', hostKey).update('material.rule.v1\0').update(JSON.stringify(data)).digest('hex');
        return { ...data, signature };
      });
      if (!owner) return { status: 'ok', constraints };
      const producer = producerKey(query);
      const assets = reuseAssets(constraints);
      const { instanceId, ticketId, assignmentId } = query;
      let selection = query;
      if (assets.length && (query.stage === 'registration' || query.stage === 'verification' && !query.outputs) &&
          this.inspectDerivedDeliverable) {
        // Re-inspect *every* attempt, including retries with the same owner.
        // null means a live attempt lacked evidence. Never borrow a prior proof.
        const observed = this.inspectDerivedDeliverable({ instanceId, ticketId, assignmentId }, assets, query.stage, query.outputs);
        if (observed === null) return { status: 'ok', constraints };
        if (observed) {
          const actual = reuseVersion(observed);
          if (query.bundle != null && query.bundle !== actual.bundle ||
              query.outputSha256 != null && query.outputSha256 !== actual.outputSha256) return unreadable;
          selection = { ...query, ...actual, outputs: query.outputs ?? observed };
        }
      }
      const record = this.#proofRow(selection);
      if (!record) return { status: 'ok', constraints };
      const { derivedFromAsset, reuseProof, provenance, provenanceSignature } = JSON.parse(record.evidence);
      if ((provenance || provenanceSignature) && provenanceSignature !==
          this.materialDispatchSignature(hostKey, ['reuse', producer, reuseProof.signature, provenance])) return unreadable;
      if (record.work_ref !== workRef || record.mandate !== reuseProof.evidence.signature ||
          !isDeepStrictEqual(derivedFromAsset, assets)) return unreadable;
      return { status: 'ok', constraints, derivedFromAsset, reuseProof, ...(provenance && { provenance }) };
    } catch { return unreadable; }
  }
  // Resolve only registered immutable assets. A string from a model, a file
  // path or an unsatisfied rule can never stand in for a verified version.
  async materialConstraintsForWork(matterId, workRef, requirementsRevision, hostKey) {
    const { signHostAttestedConstraints } = await import('./workspace-hub/material-grant-store.mjs');
    const entries = this.constraintsForMatter(matterId).filter(rule => rule.kind === 'must_reuse');
    if (!entries.length) return null;
    const matter = this.matterRecord(matterId);
    if (pendingReuseRules(entries).length) requireOriginal();
    if (!matter.projectId || !matter.workRefs.includes(workRef))
      throw new UserError('无法核实要复用的原件，工作已暂停。请核对原件和来源。', 409);
    return signHostAttestedConstraints(hostKey, { matterId, workRef, projectKey: matter.projectId, requirementsRevision,
      policy: 'must_reuse', forbidScratchRewrite: true, assets: reuseAssets(entries) });
  }
  turns() { return this.db.prepare('SELECT value FROM turns ORDER BY seq').all().map(row => JSON.parse(row.value)); }
  turnSnapshot() {
    // Read the cursor and the payload from one SQLite snapshot. A separately
    // queried maximum could skip a turn committed between the two reads.
    const rows = this.db.prepare('SELECT seq, value FROM turns ORDER BY seq').all();
    return { turns: rows.map(row => JSON.parse(row.value)), notificationCursor: Number(rows.at(-1)?.seq ?? 0) };
  }
  turn(id) { const row = this.db.prepare('SELECT value FROM turns WHERE id = ?').get(id); return row ? JSON.parse(row.value) : null; }
  addTurn(turn) {
    this.atomic(() => {
      this.db.prepare('INSERT INTO turns (id, value) VALUES (?, ?)').run(turn.id, JSON.stringify(turn));
      if (turn.source !== 'user' || typeof turn.user !== 'string') return;
      const tag = turn.contextTagIds?.find(id => typeof id === 'string' && id.startsWith('matter:'));
      if (!tag && !turn.selectedWorkRef) return;
      const parsed = parseMaterialDirectives(turn.user);
      const { rules } = parsed;
      const enable = !!tag && detectExplicitInvolvementIntent(turn.user) === 'auto';
      if (!hasMaterialIntent(parsed) && !enable) return;
      // An untagged shared ticket cannot identify a recipient. Preserve the
      // message and require a selection before any attempt to dispatch it.
      if (!tag && !this.materialMatterForWork(turn)) return;
      let selected;
      try { ({ selected } = this.#selectedMatterTurn(turn.id, { material: true })); }
      catch (error) {
        if (!rules.length && !parsed.incomplete && error instanceof UserError) return;
        throw error;
      }
      if (hasMaterialIntent(parsed)) for (const matter of selected) {
        const scoped = this.#recordMatterConstraints(matter, turn, parsed);
        this.#syncMaterialTurns(matter, { turn, parsed: scoped });
      }
      if (enable && selected.length === 1) {
        const [matter] = selected;
        const project = projectsIndex(this).byProjectId.get(matter.projectId);
        this.db.prepare('INSERT INTO matter_authorizations VALUES (?,?,?,?,?)')
          .run(turn.id, messageDigest(turn), matter.id, matter.createdAt, scopeDigest(matter, project));
      }
    });
  }
  updateTurn(turn) {
    const write = () => this.db.prepare('UPDATE turns SET value = ? WHERE id = ?').run(JSON.stringify(turn), turn.id);
    if (turn.source !== 'user' || turn.status !== 'complete' || detectExplicitInvolvementIntent(turn.user) !== 'auto') {
      write();
      return;
    }
    this.atomic(() => {
      const old = this.turn(turn.id);
      write();
      if (old?.status !== 'streaming' || old.source !== 'user' || old.user !== turn.user || old.human === false ||
          old.generation !== turn.generation || old.conversationId !== turn.conversationId ||
          !sameContextTagIds(old.contextTagIds, turn.contextTagIds)) return;
      const tag = old.contextTagIds?.find(id => id.startsWith('matter:'));
      if (!tag) return;
      try { this.grantAutonomy({ matterId: tag.slice('matter:'.length), userMessageId: old.id }); }
      catch (error) {
        // A stale or ambiguous request cannot discard an already completed
        // reply. Retain the refusal on the turn and leave the grant unchanged.
        if (!(error instanceof UserError)) throw error;
        turn.autonomyError = error.message;
        write();
      }
    });
  }
  notification(turn) {
    if (turn.source !== 'gateway' || turn.role !== 'assistant' || Object.hasOwn(turn, 'user')) throw new Error('A Gateway notification must retain its assistant attribution');
    this.db.prepare('INSERT OR IGNORE INTO turns(id,value) VALUES (?,?)').run(turn.id, JSON.stringify(turn));
    return this.turn(turn.id);
  }
  messagePage(cursor = 0, limit = 20) {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new UserError('消息游标或数量不正确');
    const items = this.db.prepare('SELECT seq,value FROM turns WHERE seq>? ORDER BY seq LIMIT ?').all(cursor, limit)
      .map(row => ({ cursor: Number(row.seq), turn: JSON.parse(row.value) }));
    return { items, nextCursor: items.at(-1)?.cursor ?? cursor };
  }
  atomic(work) {
    const name = `jarvis_${this.depth || 0}`;
    this.depth = (this.depth || 0) + 1;
    this.db.exec(`SAVEPOINT ${name}`);
    try { const value = work(); this.db.exec(`RELEASE ${name}`); return value; }
    catch (error) { this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`); throw error; }
    finally { this.depth--; }
  }
  sessionBinding() {
    const row = this.db.prepare('SELECT value FROM session_binding WHERE id=1').get();
    return row ? JSON.parse(row.value) : undefined;
  }
  initializeSessionBinding() {
    return this.atomic(() => {
      let binding = this.sessionBinding();
      if (!binding) {
        const legacy = this.db.prepare("SELECT value FROM settings WHERE id='dsh-session'").get();
        const dshSessionId = legacy ? JSON.parse(legacy.value).id : 'jarvis-' + randomUUID();
        if (typeof dshSessionId !== 'string' || !dshSessionId) throw new Error('Invalid persisted Jarvis Session');
        binding = { conversationId: 'conversation-' + randomUUID(), generation: 0, dshSessionId, revision: 0, status: 'ready' };
        this.db.prepare('INSERT INTO session_binding VALUES (1,?)').run(JSON.stringify(binding));
      }
      // The binding is the only authority after importing the old setting.
      this.db.prepare("DELETE FROM settings WHERE id='dsh-session'").run();
      return binding;
    });
  }
  markGatewayManaged() {
    return this.atomic(() => {
      const binding = this.sessionBinding();
      if (!binding.gatewayManaged && binding.status === 'ready') this.writeBinding({ ...binding, gatewayManaged: true, revision: binding.revision + 1 }, binding.revision);
    });
  }
  pendingSessionSwitch() {
    const row = this.db.prepare("SELECT value FROM session_switches WHERE phase!='done' ORDER BY rowid LIMIT 1").get();
    return row ? JSON.parse(row.value) : undefined;
  }
  beginSessionSwitch() {
    return this.atomic(() => {
      const pending = this.pendingSessionSwitch();
      if (pending) return pending;
      const from = this.sessionBinding();
      if (!from || from.status !== 'ready') throw new UserError('会话正在切换，请稍后重试', 409);
      const record = { id: 'clear-' + randomUUID(), from,
        target: { ...from, generation: from.generation + 1, dshSessionId: 'jarvis-' + randomUUID() },
        phase: 'preparing', createdAt: new Date().toISOString() };
      this.db.prepare('INSERT INTO session_switches VALUES (?,?,?)').run(record.id, record.phase, JSON.stringify(record));
      this.writeBinding({ ...from, status: 'replacing', revision: from.revision + 1 }, from.revision);
      return record;
    });
  }
  switchPhase(id, phase) {
    const current = this.pendingSessionSwitch();
    if (!current || current.id !== id) throw new Error('Unknown active Session switch');
    const nextPhase = { preparing: 'new-session-ready', 'new-session-ready': 'binding-committed',
      'binding-committed': 'projection-cleared', 'projection-cleared': 'done' }[current.phase];
    if (nextPhase !== phase) throw new Error('Invalid Session switch transition');
    const next = { ...current, phase };
    this.db.prepare('UPDATE session_switches SET phase=?,value=? WHERE id=?').run(phase, JSON.stringify(next), id);
    return next;
  }
  commitSessionBinding(id) {
    return this.atomic(() => {
      const record = this.pendingSessionSwitch();
      if (record?.id !== id || record.phase !== 'new-session-ready') throw new Error('New Jarvis Session has not been verified');
      this.writeBinding({ ...record.target, revision: record.from.revision + 2, status: 'replacing' }, record.from.revision + 1);
      return this.switchPhase(id, 'binding-committed');
    });
  }
  clearSessionProjection(id) {
    return this.atomic(() => {
      const record = this.pendingSessionSwitch();
      if (record?.id !== id || record.phase !== 'binding-committed') throw new Error('Jarvis Session binding has not committed');
      this.clear();
      return this.switchPhase(id, 'projection-cleared');
    });
  }
  completeSessionSwitch(id) {
    return this.atomic(() => {
      const record = this.pendingSessionSwitch();
      if (record?.id !== id || record.phase !== 'projection-cleared') throw new Error('Jarvis projection has not been cleared');
      const binding = this.sessionBinding();
      this.writeBinding({ ...binding, revision: binding.revision + 1, status: 'ready' }, binding.revision);
      this.switchPhase(id, 'done');
      return this.sessionBinding();
    });
  }
  writeBinding(binding, expectedRevision) {
    const result = this.db.prepare("UPDATE session_binding SET value=? WHERE id=1 AND json_extract(value,'$.revision')=?")
      .run(JSON.stringify(binding), expectedRevision);
    if (!result.changes) throw new UserError('会话关联已改变，请重试', 409);
  }
  clear() { this.db.exec('DELETE FROM turns'); }
  close() { this.db.close(); }
}
