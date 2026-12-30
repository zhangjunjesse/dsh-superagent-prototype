/** Project data is scoped to one repository and one comparison. It never grants release access. */
import { z } from 'zod'
import { GithubDraftBranchSchema } from '../github-draft-refs.ts'
import { artifactPath, CodeCoordinateSchema } from '../process-runtime/artifact-contract.ts'
import { family, KV } from '../kv.ts'
import type { Store } from './store.ts'
import { loadVersionedSkills } from './skill-files.ts'

const label = z.string().min(1).max(200).refine(value => value.isWellFormed() && value.trim() === value
  && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value), '请检查项目名称或编号。')
const path = artifactPath.refine(value => value.isWellFormed() && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value),
  '请用仓库内的相对路径列出改动文件。')
const { repoId } = CodeCoordinateSchema.shape
const baseSha = CodeCoordinateSchema.shape.baseSha.refine(sha => !/^0+$/.test(sha))
const headSha = CodeCoordinateSchema.shape.headSha.refine(sha => !/^0+$/.test(sha))
const snapshot = z.object({
  projectId: label, repoId, baseSha, headSha, environment: label.optional(),
  // One source can generate many files. null denotes confirmed absence, never a missing observation.
  files: z.array(z.strictObject({ source: path, path, sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable() }).readonly()).readonly(),
}).readonly()
export type AssetSnapshot = z.infer<typeof snapshot>
const instruction = z.string().min(1).max(20000).refine(value => value.isWellFormed() && value.trim() === value
  && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value), '请填写单行测试命令或验证方法。')
const runbook = z.string().refine(name => loadVersionedSkills().get(name)?.kind === 'runbook', '找不到这个项目的操作手册。')
const project = z.object({
  projectId: label, projectName: label.optional(), repoId: repoId.optional(), environment: label.optional(),
  branch: GithubDraftBranchSchema.refine(value => value.isWellFormed() && !/[\u2028\u2029]/.test(value)).optional(),
  testCommand: instruction.optional(), verificationMethod: instruction.optional(),
  runbook: runbook.optional(), runbooks: z.array(runbook).readonly().optional(),
  baseSha: baseSha.optional(), headSha: headSha.optional(),
  changedFiles: z.array(z.string()).readonly().optional(),
  assetManifest: z.array(path).readonly().optional(),
  assetSnapshots: z.strictObject({ build: snapshot, deployed: snapshot }).readonly().optional(),
}).refine(value => value.baseSha?.length === value.headSha?.length, '请同时提供同一仓库的完整起始和目标提交编号。')
  .refine(value => !value.headSha || value.headSha !== value.baseSha || !value.changedFiles?.length,
    '起始和目标提交相同，请核对改动清单的来源。')
  .refine(value => !value.assetSnapshots || !!value.changedFiles && !!value.environment &&
    Object.values(value.assetSnapshots).every(item => item.projectId === value.projectId && item.repoId === value.repoId
      && item.environment === value.environment && item.baseSha === value.baseSha && item.headSha === value.headSha),
  '静态文件的项目、仓库、环境或版本与本次发布不符。')

/** Only the explicit project binding selects a runbook. Never infer it from an organization or a display name. */
export type ProjectProfileInput = Readonly<z.infer<typeof project>>
export type ProjectProfile = ProjectProfileInput & { readonly assetManifest: readonly string[]; readonly runbooks: readonly string[] }

const migratedProfiles = family<unknown, [string, number]>('project-profile:')
const savedProfile = z.object({
  instanceId: label, promptRevision: z.number().int().positive(), sourceRevision: z.number().int().nonnegative(),
  profile: project,
})
export interface ProjectProfileBinding { projectId: string; promptRevision: number }

function checkedProfile(store: Pick<Store, 'get'>, binding: ProjectProfileBinding) {
  const projectId = label.parse(binding.projectId)
  const promptRevision = z.number().int().positive().parse(binding.promptRevision)
  const row = savedProfile.parse(store.get(migratedProfiles(projectId, promptRevision)))
  const version = store.get(KV.prompts.version(promptRevision))
  if (row.profile.projectId !== projectId || row.promptRevision !== promptRevision ||
      version?.revision !== promptRevision || version.previousRevision !== row.sourceRevision || row.sourceRevision >= promptRevision ||
      store.get(KV.prompts.version(row.sourceRevision))?.revision !== row.sourceRevision)
    throw new Error('项目操作手册与本次部门、项目或提示词版本不一致。')
  // Never replay old Git observations, build results or private pre-migration instructions on the next assignment.
  const { baseSha, headSha, changedFiles, assetSnapshots, assetManifest, ...settings } = row.profile
  const profile = buildProjectProfile({ ...settings, ...(!baseSha && !headSha && !changedFiles && !assetSnapshots && { assetManifest }) })
  return { instanceId: row.instanceId, profile }
}

/** Read only the exact department, project and revision, including after a restore. */
export function readProjectProfile(store: Pick<Store, 'get'>, instanceId: string, binding: ProjectProfileBinding): ProjectProfile {
  const row = checkedProfile(store, binding)
  if (row.instanceId !== instanceId) throw new Error('项目操作手册与本次部门不一致。')
  return row.profile
}

/** Run inside Prompts.save, after its new revision exists. Migration may have staged a fresh binding in this transaction. */
export function inheritProjectProfiles(store: Pick<Store, 'get' | 'set' | 'keys'>, previous: number, revision: number,
  from = previous, migrating = false): void {
  const target = store.get(KV.prompts.version(revision))
  if (target?.revision !== revision || target.previousRevision !== previous ||
      (target.restoredFromRevision ?? previous) !== from || from > previous ||
      store.get(KV.prompts.version(from))?.revision !== from)
    throw new Error('找不到与这次保存对应的提示词历史版本。')
  const keys = store.keys(migratedProfiles)
  const projects = (at: number) => keys.filter(key => key.endsWith(':' + at))
    .map(key => key.slice(migratedProfiles.prefix.length, -String(at).length - 1))
  const staged = new Map<string, string>()
  for (const projectId of projects(revision)) {
    if (!migrating) throw new Error('这个版本已有项目设置，请先核对历史记录。')
    staged.set(projectId, checkedProfile(store, { projectId, promptRevision: revision }).instanceId)
  }
  // An empty source is the complete pre-migration snapshot, including when its revision is zero.
  for (const projectId of projects(from)) {
    const { instanceId, profile } = checkedProfile(store, { projectId, promptRevision: from })
    if (staged.has(projectId)) {
      if (staged.get(projectId) !== instanceId) throw new Error('历史项目设置与本次部门不一致。')
      continue
    }
    store.set(migratedProfiles(projectId, revision), { instanceId, profile, promptRevision: revision,
      sourceRevision: previous, inheritedFrom: from })
  }
}

// Include extensionless public resources as well as assets outside conventional web roots.
const staticFile = /(?:^|\/)(?:public|static|assets)\/|\.(?:html?|css|scss|sass|less|m?js|[jt]sx|vue|svelte|wasm|map|webmanifest|ico|svgz?|png|jpe?g|gif|webp|avif|bmp|woff\d*|[ot]tf|eot|mp[34]|ogg|wav|webm|pdf)$/i
const clientModule = /(?:^|\/)(?:client|frontend|web|ui|browser|app\/client)\/.*\.[cm]?ts$/i
const testOrDeclaration = /\.(?:spec|test|d)\.[cm]?ts$/i

/** Paths from the exact base-to-head diff. For renames pass both sides (`git diff --no-renames`). */
export function buildAssetManifest(changedFiles: readonly string[]): readonly string[] {
  const files = z.array(path).parse(changedFiles)
  const assets = files.filter(file => !testOrDeclaration.test(file) && (staticFile.test(file) || clientModule.test(file)))
  return Object.freeze([...new Set(assets)].sort())
}

export function buildProjectProfile(input: ProjectProfileInput): ProjectProfile {
  // A full Git comparison supersedes any paths from settings. It never inherits observations from a different range.
  const profile = project.parse(input)
  // Keep the selected native card first. The other names are project references, not additional skill grants.
  const runbooks = Object.freeze([...new Set([...(profile.runbook ? [profile.runbook] : []), ...(profile.runbooks ?? [])])])
  const assetManifest = profile.changedFiles ? buildAssetManifest(profile.changedFiles)
    : Object.freeze([...new Set(profile.assetManifest ?? [])])
  return Object.freeze({ ...profile, ...(runbooks.length && { runbook: runbooks[0] }), runbooks, assetManifest })
}

/** Shape of a published git-tree revision from the shared task store. */
export interface ProjectRevision {
  readonly kind: string
  readonly sourceBinding: { projectId: string; repoId: string } | null
  readonly baseSha: string
  readonly headSha: string
  readonly taskBaseSha?: string
  readonly changedFileCount: number
  readonly changedFiles: readonly string[]
}

/** A single incremental revision cannot stand in for the full PR diff. */
export function resolveProjectProfile(input?: ProjectProfileInput, revision?: ProjectRevision): ProjectProfile | undefined {
  if (!revision) return input === undefined ? undefined : buildProjectProfile(input)
  const binding = revision.sourceBinding
  if (!input || revision.kind !== 'git-tree' || !binding || !binding.repoId || binding.projectId !== input.projectId ||
      (input.repoId !== undefined && binding.repoId !== input.repoId)) throw new Error('改动记录与当前项目或仓库不匹配。')
  if (!revision.baseSha || !revision.headSha || (revision.taskBaseSha !== undefined && revision.taskBaseSha !== revision.baseSha) ||
      (input.baseSha !== undefined && input.baseSha !== revision.baseSha) || (input.headSha !== undefined && input.headSha !== revision.headSha))
    throw new Error('请重新核对本次发布的起始和目标提交，并读取两者之间的全部改动。')
  if (!Array.isArray(revision.changedFiles) || revision.changedFileCount !== new Set(revision.changedFiles).size ||
      revision.changedFiles.length !== revision.changedFileCount) throw new Error('改动文件清单不完整或有重复，请重新读取。')
  return buildProjectProfile({ ...input, repoId: binding.repoId, baseSha: revision.baseSha, headSha: revision.headSha,
    changedFiles: revision.changedFiles })
}

const closingQuote: Record<string, string> = { '"': '"', "'": "'", '`': '`', '“': '”', '‘': '’', '「': '」', '『': '』', '【': '】', '[': ']' }
const SEPARATOR = /[\s\x60'"“”‘’「」『』【】\[\]，。；、！？：,;:（）()|&]/u
const HOST_SEGMENT = /\/(?:Users|home|var|private|tmp|etc|opt|srv|usr|mnt|media|root|Volumes|Library|System|Applications|nix|snap|run|proc|sys|dev)\//i
const HOST_ROOT = new RegExp(HOST_SEGMENT.source + '|' + /file:\/\/(?:\/?[a-z]:[\\/])?|[a-z]:[\\/]/.source, 'iy')
const BRANCH_MODIFIER = '(?:远程|本地|目标|当前|主|源|上游|下游|基础|基线|开发|测试|预发|发布|生产|线上|特性|功能|修复|热修|候选|临时|工作|默认|对应|指定|原|新|旧|子|父)?分支'
const BRANCH_ASSIGN = '(?:(?:设置|配置|指定|设定|修改|更新|切换|选定|更改|调整|保持|默认|命名|固定|绑定)?(?:为|是|成|到|至|叫|指向)|设为|定为|改为|切到|使用|采用)'
const BRANCH_EXPLICIT_ASSIGN = new RegExp(String.raw`^(?:${BRANCH_MODIFIER}(?:(?:名称|名)?\s*${BRANCH_ASSIGN}\s*[=:：]?\s*|(?:名称|名)?\s*[=:：]\s*)|branch|merge|rebase|ref|checkout|switch)`, 'iu')
const BRANCH_LABEL = new RegExp([
  String.raw`${BRANCH_MODIFIER}(?:(?:名称|名)?\s*${BRANCH_ASSIGN}\s*[=:：]?\s*|(?:名称|名)?\s*[=:：]\s*|\s+|(?=["'\x60“‘「『【\[]))`,
  /\b(?:branch|merge|rebase|ref)\b(?:\s*[=:：])?\s*/.source,
  /\b(?:checkout\b(?:\s+-b)?|switch\b(?:\s+-c)?)\s*[:：]?\s*/.source,
].join('|'), 'iuy')
const BRANCH_SUFFIX = new RegExp(String.raw`\s*${BRANCH_MODIFIER}`, 'uy')
const BRANCH_SUFFIX_ONLY = new RegExp(String.raw`${BRANCH_SUFFIX.source}(?!(?:名称|名)?\s*(?:${BRANCH_ASSIGN}|[=:：]))`, 'uy')
const BRANCH_HEAD = new RegExp(/([^\s\x60'"“”‘’「」『』【】\[\]，。；、！？：,;:（）()|&]+?)/.source + HOST_SEGMENT.source, 'iuy')
const BRANCH_TOKEN = new RegExp(String.raw`(?:(?!${SEPARATOR.source}).)+`, 'uy')
const BRANCH_PREFIX = /^(?:feature|feat|fix|bugfix|hotfix|chore|release|rel|docs|doc|refactor|test|tests|perf|ci|build|style|revert|功能|修复|特性|发布|热修|重构|测试|开发|预发|日常|需求|优化|渠道|回滚|版本|合并|实验|候选|研发|文档|杂项)$/i
const REF_BEFORE_LABEL = new RegExp(/([^\s\\\x60'"“”‘’「」『』【】\[\]，。；、！？：,;:（）()|&]+?)/.source + BRANCH_SUFFIX.source, 'uy')
const CHECKED_REF = /(?<=分支|核对|核实|检查|确认|验证|查看|切换|比对|测试|比较|对比|切换到|使用|合并|推送)([^\s/\\\x60'"“”‘’「」『』【】\[\]，。；、！？：,;:（）()|&]+)\/(?=[^/\s])/uy
// Verbs describe actions. Their modifiers, objects and filenames are parsed independently.
const CHECK_VERB = /(?:[核复检查校验审阅比对确认巡抽过测](?:[对实查验核检阅看读比照认收证试定准审测校览]|一下)|[排筛清自详互][查检]|点[检验核]|[检审巡]视|研读|浏览|过目|读取|打开|修改|编辑|运行|执行)/
const ACTION_VERB = new RegExp('(?:' + CHECK_VERB.source + '|测试|比较|进入|备份|恢复|删除|删掉|改动|更改|签字|签名|清理|复制|拷贝|同步|移动|访问|切换|挂载|写入)')
const SHORT_VERB = /[看读查改]/
const REF_VERB = new RegExp('(?:' + ACTION_VERB.source + '|加载|保存|移除|创建|生成|备份到|切换到|切换至|跳转|记录|演练|回滚|停止|启动|重启|登录|构建|编译|打包|安装|部署|发布|推送|拉取|合并|提交|刷新|导出到?|导入|迁移|升级|审批)')
const CLAUSE_VERB = new RegExp('(?:' + REF_VERB.source + '|' + SHORT_VERB.source + ')')
const CHECK_PREFIX = new RegExp('^[\\p{Script=Han}\\s]{0,16}?' + ACTION_VERB.source, 'u')
const POST_CHECK = new RegExp('(?:之前|之后|[前后时])(?:' + CHECK_VERB.source + '|' + SHORT_VERB.source + ')', 'uy')
const PROHIBITION_MODAL = /(?:不得|严禁|禁止|不要|请勿|切勿|不可|不能|不许|不准|不允许|切不可|千万别|千万不要|绝不|决不|(?<![特分个识区判级类])别|(?<![请切])勿)/u
const CONDITION_MODIFIER = '(?:请|先|再|去|帮我|帮忙|顺便|顺手|继续|直接|重新|仔细)*'
const PROHIBITION_ACTION = '(?:' + PROHIBITION_MODAL.source + '(?:直接|原样|随意|擅自|再次|继续|去)*(?:[把将]$|(?:把|将|再)*(?:' + CLAUSE_VERB.source + '|配置|删掉|改掉|碰|动|删|写)))'
const PROHIBITION_COMMAND = new RegExp('^(?:' + CONDITION_MODIFIER + '|未[\\p{Script=Han}A-Za-z0-9_]{1,12}[前后时])?' + PROHIBITION_ACTION, 'u')
const PROHIBITION_SEGMENT = new RegExp('(?:' + PROHIBITION_ACTION + '|' + PROHIBITION_MODAL.source + '(?:直接|原样|随意|擅自|再次|继续|去)*[把将]$)', 'u')
const STRONG_CLAUSE_START = new RegExp('(?:(?:之前|之后|[前后时])(?:请|先|再|须|才能|方可|务必|必须|一定要|一定|应当|需要|千万|务须|' + PROHIBITION_MODAL.source + ')|' + PROHIBITION_MODAL.source + '|务必|必须|一定要|千万|务须|请务必|请先)', 'uy')
const CONDITION_START = new RegExp([
  STRONG_CLAUSE_START.source,
  POST_CHECK.source,
  '(?:之前|之后|[前后时])' + CONDITION_MODIFIER + '(?:须|才能|方可|[把将](?=[^/\\\\\\s]{0,8}[/\\\\])|' + CLAUSE_VERB.source + '|删掉|改掉|碰)',
  /一定|应当|不可|务须|需要/.source,
  '(?:再|先|(?<!合)并|且|同时|然后|随后|接着|以及|并且)' + CONDITION_MODIFIER + '(?:[把将](?=[^/\\\\\\s]{0,8}[/\\\\])|' + CLAUSE_VERB.source + '|删掉|改掉|碰)',
  '(?:是否|能否|可否|有无)(?:已经|已|未|没有|有|存在|完成|通过|一致|' + ACTION_VERB.source + ')',
  '(?:未|(?:若|如|一旦)(?:已经|已|未|没有)?)(?:经|有|能|通过|完成|' + ACTION_VERB.source + ')',
].join('|'), 'uy')
const REF_CONDITION = new RegExp(CONDITION_START.source, 'u')
const INSTRUCTION_MODIFIER = '(?:[\\s请先再去]|务必|必须|再次|重新|继续|逐一|逐条|人工|手动|仔细|立即|马上|顺便|帮我|帮忙|顺手|直接)*'
const PATH_INSTRUCTION = new RegExp('^(?:(?:之前|之后|[前后时请先再并且]|务必|必须|一定要|需要|然后|随后|接着|同时|并且|以及)' + INSTRUCTION_MODIFIER + CLAUSE_VERB.source + '\\p{Script=Han}{0,10}|(?:' + ACTION_VERB.source + '|备份到|切换到|切换至|登录|' + SHORT_VERB.source + '))$|(?:之前|之后|[前后时请先再并且]|务必|必须|一定要|需要|然后|随后|接着|同时|并且|以及)' + INSTRUCTION_MODIFIER + '(?:' + CLAUSE_VERB.source + ')$', 'u')
const BRANCH_HEAD_INSTRUCTION = new RegExp('^(?:' + INSTRUCTION_MODIFIER + ')(?:[把将]$|(?:' + REF_VERB.source + '|配置|(?:看|读|查|改|删|动|碰)(?:一下|下|过|完|掉)?)(?:到|至|下|过|掉)?\\p{Script=Han}{0,12})|(?:文件|目录|路径|位置|地址|源码|密钥|凭据|私钥|密码|证书)$', 'u')
const DISPOSAL_TRAILING_VERB = new RegExp('(?:先|直接|全部|一起|立刻|马上|顺便)?(?:' + REF_VERB.source + '|上传|下载|覆盖|泄露|删除|改动|修改|改掉|删掉|去掉|清空|清掉|删了|改了|动了|丢了|清了|发给|传到|传给|提交|动|删|碰|写)(?:了|掉)?(?=$|[\\s\\x60\'"“”‘’「」『』【】\\[\\]，。；、！？：,;:（）()|&])', 'uy')
const HOST_BOUNDARY_ACTION = new RegExp('(?:(?<=[A-Za-z0-9])(?:(?:合并(?:发布|到|至)?|' + REF_VERB.source + ')(?:到|至)?)|合并(?:发布|到|至))$', 'u')
const TOKEN_CHAR = /[^\s\x60'"“”‘’「」『』【】\[\]，。；、！？：,;:（）()|&/\\]/
const SENSITIVE_HOST_TARGET = new RegExp('^\\/(?:etc\\/(?:hosts|passwd|shadow|sudoers|fstab|nginx|ssh|ssl|systemd)(?=$|[/\\\\]|' + SEPARATOR.source + ')|var\\/(?:log|www|lib|run|spool)\\/|Users\\/' + TOKEN_CHAR.source + '+\\/|home\\/' + TOKEN_CHAR.source + '+\\/)', 'i')
const VERB_BRANCH_PREFIX = /^(?:合并|发布)$/u
const NON_VERB_BRANCH_LEAD = /^(?:功能|特性|热修|开发|预发|日常|需求|优化|渠道|版本|实验|候选|研发|文档|杂项|首页|订单)/u
const LINKED_ACTION = new RegExp('(?:并且|然后|随后|接着|同时|(?<!合)并|[再且，；])(?:[\\p{Script=Han}\\s]{0,10}?' + REF_VERB.source + '\\p{Script=Han}{0,10}|' + INSTRUCTION_MODIFIER + SHORT_VERB.source + '\\p{Script=Han}{0,6})$', 'u')
const REF_NOUN_END = /(?:表|单|项|项目|目录|模块|文档|手册|规范|流程|方案|报告|记录|分支|版本|环境|配置|阶段|任务|中心|系统|平台|服务|测试|研发|开发|运维|产品|设计|质量|验收|审核)$/u
const ADDITIONAL_ACTION = new RegExp('(?<=[a-zA-Z0-9])(?:以及|及)(?:[\\p{Script=Han}\\s]{0,10}?' + REF_VERB.source + '\\p{Script=Han}{0,10}|' + INSTRUCTION_MODIFIER + SHORT_VERB.source + '\\p{Script=Han}{0,6})$', 'u')
const BRANCH_SUFFIX_INSTRUCTION = new RegExp(String.raw`${BRANCH_MODIFIER}(?=${PATH_INSTRUCTION.source.slice(1)})`, 'u')
const COMMAND_CLAUSE = /(?:之前|之后|[前后时])(?:运行|执行)[a-z][a-z0-9_.-]*\s+/iy
const CLAUSE_BOUNDARY = /[，。；！？：\r\n;|]|&&|[,:](?=[\s\p{Script=Han}]|$)/uy
const NEXT_BOUNDARY = new RegExp(CLAUSE_BOUNDARY.source, 'gu')
const FIRST_TOKEN = new RegExp(String.raw`(?:(?!${CLAUSE_BOUNDARY.source})\S)+`, 'uy')
const CLAUSE_LINK = /[及与和或、]/u
const ASCII_SEGMENT = /^[A-Za-z0-9._~+@%:-]+$/
const ASCII_NAME = /^[A-Za-z0-9._~+@%:-]+(?:[ \t]+[A-Za-z0-9._~+@%:-]+)*$/
const FILE_EXTENSION = /\.[A-Za-z][A-Za-z0-9]{0,9}(?![A-Za-z0-9._-])/y
const FILE_SUFFIX = new RegExp(String.raw`[^/\\]${FILE_EXTENSION.source}(?=$|[)）\]]|\s|\p{Script=Han})`, 'u')
const STEM_SUFFIX = new RegExp('([^\\s/\\\\，。；！？：;|]{1,20}?)(?:' + FILE_EXTENSION.source + '|[/\\\\](?=[^\\s/\\\\]))', 'uy')
const POSSESSIVE = /中的|里的|内的|上的|下的/u
const ACTION_BEFORE_POSSESSIVE = new RegExp(ACTION_VERB.source + '[^/\\\\]+?(?:' + POSSESSIVE.source + ')', 'u')
const VERSION_TAG = /[vV]?\d+(?:[._-]\d+)*(?:[-_][0-9A-Za-z._-]+)?(?:\+[0-9A-Za-z._-]+)?/uy
const REPO_ROOT = /(?:^|(?<=[\s\p{Script=Han}、]))(?:docs?|src|scripts?|tests?|packages?|apps?|jarvis|configs?|public|\.github|lib|dist|build|server|client|bin|cmd|pkg|internal|web|ui|db|sql|migrations|文档|\.\.?)(?:[-_.][\w-]+)?$/iu
const REPO_EXTENSION = /\.[A-Za-z0-9]{1,12}(?![A-Za-z0-9_.-])/y
const PAIRS: Record<string, string> = { '(': ')', '（': '）', '[': ']', '【': '】', '《': '》', '「': '」', '『': '』', '〔': '〕' }
const CLOSERS = new Set(Object.values(PAIRS))
const ARTIFACT_NOUN = /(?:表|单|清单|报告|记录|日志|台账|手册|文档|数据|目录|文件|结果|库|包|项目?|工程|专题|归档|备份|配置|资料|资产|方案)/
const ARTIFACT_FOLDER = new RegExp(ACTION_VERB.source + ARTIFACT_NOUN.source + '$', 'u')
const BRACKETED_EDITION = /(?:\([^()\r\n/\\]+\)|（[^（）\r\n/\\]+）|\[[^\[\]\r\n/\\]+\]|【[^【】\r\n/\\]+】)/u
const FOLDER_EDITION = new RegExp('[\\t ]*[-_.]?(?:[vV]?\\d+(?:[._-]\\d+)+[\\w.+_-]*|[vV]\\d[\\w.+_-]*|\\d{2,4}[-_.+年季度上下半A-Za-z0-9]*|' + BRACKETED_EDITION.source + ')', 'uy')
const ARTIFACT_EDITION = '(?:[-_.\\t ]*' + BRACKETED_EDITION.source + ')*(?:[-_.\\t ]*(?:[vV]?\\d[\\w.+_-]*|[\\p{Script=Han}A-Za-z0-9_-]{1,12}))?(?:[-_.\\t ]*' + BRACKETED_EDITION.source + ')*'
const ARTIFACT_FILE = new RegExp(ARTIFACT_NOUN.source + '(' + ARTIFACT_EDITION + ')' + FILE_EXTENSION.source, 'uy')
const ARTIFACT_SUBDIR = new RegExp('(' + ARTIFACT_NOUN.source + ')(?:' + FOLDER_EDITION.source + ')+(?:[\\t ]+[A-Za-z][\\w.-]*)?[/\\\\]', 'uy')
const STRONG_IN_CLAUSE = new RegExp(STRONG_CLAUSE_START.source, 'u')
const SLASH_TERM = /(?<![\w.-])[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*(?:\/[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*)+(?![\w.-])|(?<=核对|核实|检查|确认|验证|查看|切换|比对|测试|比较|对比|与|和|及|或|的|、)\p{Script=Han}{1,4}(?:\/\p{Script=Han}{1,4})+(?!\p{Script=Han}*\/[A-Za-z0-9_.-]+\.[A-Za-z0-9]+)/uy
const SERVICE_COMMAND = /(?:\bsudo\s+)?(?:\/(?:usr\/)?bin\/)?\bsystemctl\b(?:\s+--?[\w.=:-]+)*(?:\s+\w[\w-]*(?:\s+--?[\w.=:-]+)*(?:\s+(?:"[^"]*"|'[^']*'|[\w@.*:-]+))?)?(?:\s+["']?[\w@.*:-]+\.service["']?)*/iy

function matchAt(pattern: RegExp, text: string, index: number) {
  pattern.lastIndex = index
  return pattern.exec(text)
}

// An instruction must lead into the next root. Interior words like 前端
// and 发布前检查项目 are part of the ref, even if they contain a verb.
function instructionInSegment(segment: string) {
  // 研发及测试 is a coordinated name. A modifier after a Latin ref,
  // as in app及手动复制, instead introduces a separate instruction.
  if (/^\p{Script=Han}+$/u.test(segment) && REF_NOUN_END.test(segment) && !PROHIBITION_SEGMENT.test(segment)) return -1
  // The connector needs a ref on its left. A segment can itself start
  // with 并, as in 并行并再次核查, so search past the first character.
  const linked = LINKED_ACTION.exec(segment.slice(1))
  if (linked && !(segment[linked.index] === '合' && segment[linked.index + 1] === '并')) return linked.index + 1
  const additional = ADDITIONAL_ACTION.exec(segment)
  if (additional) return additional.index
  const afterBranch = BRANCH_SUFFIX_INSTRUCTION.exec(segment)
  if (afterBranch) return afterBranch.index + afterBranch[0].length
  if (matchAt(PROHIBITION_SEGMENT, segment, 0)) return 0
  const boundary = HOST_BOUNDARY_ACTION.exec(segment)
  if (boundary) return boundary.index
  const condition = REF_CONDITION.exec(segment)
  if (!condition || !condition.index) return -1
  const prohibitionAfterHan = matchAt(PROHIBITION_SEGMENT, segment, condition.index)
  if (/\p{Script=Han}/u.test(segment[condition.index - 1]!) && !prohibitionAfterHan) return -1
  if (REF_NOUN_END.test(segment) && !matchAt(STRONG_CLAUSE_START, segment, condition.index)) return -1
  return condition.index
}

function hasBranchSuffix(text: string, index: number) {
  const ref = matchAt(REF_BEFORE_LABEL, text, index)?.[1]
  if (!ref?.includes('/')) return false
  // In “访问/home/app前核实功能/首页分支”, the label belongs to the second reference.
  return !ref.split('/').slice(1, -1).some(segment => instructionInSegment(segment) >= 0)
    && GithubDraftBranchSchema.safeParse(ref).success
}

function checkedRefAt(text: string, index: number) {
  const prefix = matchAt(CHECKED_REF, text, index)?.[1]
  if (prefix === undefined) return false
  // Never match a verb+verb compound such as 合并发布/etc/hosts or bare 分支+verb 分支合并/etc/hosts.
  if (index >= 2 && text.slice(index - 2, index) === '合并' && VERB_BRANCH_PREFIX.test(prefix)) return false
  if (text.endsWith('分支', index)) {
    return /^[A-Za-z0-9._-]+$/u.test(prefix)
      || (BRANCH_PREFIX.test(prefix) && !VERB_BRANCH_PREFIX.test(prefix) && !ACTION_VERB.test(prefix))
  }
  return BRANCH_PREFIX.test(prefix) || hasBranchSuffix(text, index)
}

// Recognize a file by its extension and balanced delimiters, not a list of
// letters allowed in its name. A closing bracket outside the path ends it.
function hasFileLeaf(text: string, start: number) {
  const stack: string[] = []
  let leaf = start
  for (let i = start; i < text.length; i++) {
    const c = text[i]!
    if (/[\p{Cc}"'“”‘’;；。！？，、<>|:*?]/u.test(c)) return false
    if (c === '/' || c === '\\') {
      if (i === leaf || stack.length) return false
      leaf = i + 1
    } else if (c === ' ') {
      if (i === leaf || !text[i + 1] || /[\s/\\]/u.test(text[i + 1]!)) return false
    } else if (PAIRS[c]) stack.push(PAIRS[c]!)
    else if (CLOSERS.has(c) && stack.pop() !== c) return false
    else if (c === '.' && !stack.length && i > leaf && matchAt(REPO_EXTENSION, text, i)) return true
  }
  return false
}

function continuesFileStem(text: string, index: number, segmentStart: number, enteredDir = false, quotedPath = false) {
  const stem = matchAt(STEM_SUFFIX, text, index)?.[1]
  // A version tag qualifies the entire name. The artifact after 检查,
  // rather than a particular stage name, distinguishes it from a command.
  const post = matchAt(POST_CHECK, text, index)
  if (post) {
    const prefix = text.slice(segmentStart, index)
    const version = matchAt(VERSION_TAG, prefix, 0)?.[0] ?? ''
    if (enteredDir || !post[0].endsWith('检查') || !/^(?:\p{Script=Han}+|[A-Z]+)$/u.test(prefix.slice(version.length))) return false
    const edition = matchAt(ARTIFACT_FILE, text, index + post[0].length)?.[1]
    if (edition !== undefined) return !STRONG_IN_CLAUSE.test(edition) && !ROOT_IN_CLAUSE.test(edition)
    const subdir = quotedPath ? matchAt(ARTIFACT_SUBDIR, text, index + post[0].length)?.[1] : undefined
    if (subdir && !REPO_ROOT.test(subdir)) return true
    if (!stem) return false
    const target = stem.slice(post[0].length)
    const nested = /^[A-Z0-9]+$/u.test(target) && (!REPO_ROOT.test(target)
      || /^[/\\][A-Z0-9]/u.test(text.slice(index + stem.length)))
    return nested || (!REPO_ROOT.test(target) && (ARTIFACT_FOLDER.test(stem) || target === '版本'))
  }
  if (!stem || matchAt(STRONG_CLAUSE_START, stem, 0)) return false
  const end = index + stem.length
  if (text[end] === '.') return !CLAUSE_LINK.test(stem)
  if (CLAUSE_LINK.test(stem)) return !/^(?:之前|之后|[前后时])/u.test(stem) && !REPO_ROOT.test(stem)
  if (matchAt(HOST_ROOT, text, end)) return false
  if (ARTIFACT_FOLDER.test(stem)) return true
  for (let i = index; i < end; i++) {
    if (matchAt(SLASH_TERM, text, i) || checkedRefAt(text, i)) return false
  }
  return true
}

const SERVICE_IN_CLAUSE = new RegExp(SERVICE_COMMAND.source, 'iu')
const ROOT_IN_CLAUSE = new RegExp(HOST_ROOT.source, 'iu')
const SLASH_IN_CLAUSE = new RegExp(SLASH_TERM.source, 'u')

// Resolve the first slash as a file argument, comparison or directory.
// Modifiers and object nouns do not need to appear in a dictionary.
function checkBeforeSlash(clause: string, slash: number, enteredDir: boolean, afterExtension: boolean) {
  const head = clause.slice(0, slash)
  if (matchAt(HOST_ROOT, clause, slash) && LINKED_ACTION.test(head)) return true
  const check = CHECK_PREFIX.exec(head)
  const term = SLASH_IN_CLAUSE.exec(clause)
  const comparison = term && term.index < slash && !FILE_SUFFIX.test(term[0])
  if (!check) return afterExtension && (!!comparison || ACTION_VERB.test(head))
  const target = head.slice(check[0].length)
  if (ACTION_BEFORE_POSSESSIVE.test(head)) return true
  // A comparison inside a compound directory has another hierarchy after it.
  if (/^[A-Z0-9]+$/u.test(target) && /^[^/\\\s]*\p{Script=Han}[/\\]/u.test(clause.slice(slash + 1))) return false
  // In 核验文档 docs/... the words before docs are the object of the
  // instruction. In 检查项目 2026-Q4 docs/... they describe one folder.
  const root = REPO_ROOT.exec(target)
  if (root) {
    const object = target.slice(0, root.index).trim()
    return /^[\p{Script=Han}\s、]{0,10}$/u.test(object)
      && !(ARTIFACT_NOUN.test(object) && /\s/u.test(object))
  }
  const post = head.search(/之前|之后|[前后时]/u)
  if (post > 0 && continuesFileStem(clause, post, 0, enteredDir, true)) return false
  if (!target || ARTIFACT_FOLDER.test(head) || target.search(POSSESSIVE) === 0) return false
  if (CLAUSE_LINK.test(target) && /\p{Script=Han}$/u.test(target) && hasFileLeaf(clause, slash + 1)) return false
  if (comparison) return true
  // After entering a directory a standalone file is a check argument.
  // Otherwise a space within the folder does not imply a particular date format.
  if (/\s/u.test(target)) return enteredDir && hasFileLeaf(clause, slash + 1)
  if (CLAUSE_LINK.test(target) && /\p{Script=Han}$/u.test(target)) return false
  return hasFileLeaf(clause, slash + 1)
}

// Only strip a complete sequence of editions from the directory being
// classified. The original text, including the editions, remains the path.
function directoryName(head: string) {
  const core = /^[\p{Script=Han}、]+/u.exec(head)?.[0]
  if (!core) return head
  let cursor = core.length
  while (cursor < head.length) {
    const edition = matchAt(FOLDER_EDITION, head, cursor)
    if (!edition) return head
    cursor += edition[0].length
  }
  return core
}

// Connectors inside a quoted directory join words, unless they introduce
// the argument of a check. Do not borrow a slash from a later instruction.
function continuesQuotedDirectoryAtCondition(text: string, index: number, clauseEnd: number, enteredDir: boolean) {
  if (enteredDir || /^(?:之前|[前时])/u.test(text.slice(index, index + 2))) return false
  if (/^(?:之后|后)/u.test(text.slice(index, index + 2))) {
    // A state can be part of a folder label (未签字…后必须复查).
    // Existing folders also name completed steps like 签字 and 归档.
    const start = Math.max(text.lastIndexOf('/', index), text.lastIndexOf('\\', index)) + 1
    const state = text.slice(start, index)
    if (!/[未没无待已非]|(?:签字|归档)$/u.test(state)) return false
  }
  const rest = text.slice(index, clauseEnd)
  const slash = rest.search(/[/\\]/)
  if (slash < 1 || SERVICE_IN_CLAUSE.test(rest)) return false
  const head = directoryName(rest.slice(0, slash))
  if (/\s/u.test(head) || REPO_ROOT.test(head) || /[和与及或、][A-Za-z0-9_.-]+$/u.test(head)) return false
  // A second root after an instruction (data前签字确认/var/...) starts
  // another reference. A nested root in a quoted folder is still a child.
  if (ROOT_IN_CLAUSE.test(rest) && (!matchAt(HOST_ROOT, rest, slash)
    || LINKED_ACTION.test(head) || head.endsWith('登录')
    || /[A-Za-z0-9]/u.test(text[index - 1] ?? '') && ACTION_VERB.test(head))) return false
  if (CLAUSE_LINK.test(head) && /\p{Script=Han}$/u.test(head))
    return hasFileLeaf(rest, slash + 1) || (ACTION_VERB.test(head.slice(head.search(CLAUSE_LINK) + 1))
      && !ACTION_VERB.test(rest.slice(slash + 1)))
  if (checkBeforeSlash(rest, slash, false, false)) return false
  const term = SLASH_IN_CLAUSE.exec(rest)
  return !term || term.index >= slash
}

// The last segment of a quoted hierarchy can itself contain a space (版本/v2/My App.xlsx).
function hasSpacedFilename(text: string, index: number, word: string) {
  if (word.indexOf('/') === word.lastIndexOf('/')) return false
  const end = index + word.length
  const space = matchAt(/[^\S\r\n]+/y, text, end)
  return !!space && FILE_SUFFIX.test(matchAt(FIRST_TOKEN, text, end + space[0].length)?.[0] ?? '')
}

// Quoting protects spaces in all folder names, including names which look
// like instructions. Resolve the argument before interpreting the verb.
function continuesQuotedPath(text: string, next: number, clauseEnd: number, enteredDir: boolean, asciiSegment: boolean, afterExtension = false) {
  const clause = text.slice(next, clauseEnd)
  if (!clause || /^--\S/u.test(clause) || matchAt(HOST_ROOT, clause, 0) || matchAt(SERVICE_COMMAND, clause, 0)) return false
  const slash = clause.search(/[/\\]/)
  const file = FILE_SUFFIX.exec(clause)
  if (slash > 0 && (!file || slash < file.index)) {
    const head = clause.slice(0, slash)
    if (/\s$/u.test(head) || SERVICE_IN_CLAUSE.test(head)) return false
    if (matchAt(CONDITION_START, clause, 0) && continuesQuotedDirectoryAtCondition(text, next, clauseEnd, enteredDir)) return true
    if (checkBeforeSlash(clause, slash, enteredDir, afterExtension)) return false
    return !matchAt(STRONG_CLAUSE_START, clause, 0) && !matchAt(POST_CHECK, clause, 0)
  }
  // Release.Debug 2/audit.csv has another segment after the dot.
  // Do not count slashes from a new instruction after an actual filename.
  if (file && file.index < slash) {
    const suffix = clause.slice(file.index + file[0].length, slash).trimStart()
    if (suffix && !CHECK_PREFIX.test(suffix) && !matchAt(CONDITION_START, suffix, 0)
      && !matchAt(HOST_ROOT, clause, slash) && !matchAt(SERVICE_COMMAND, suffix, 0)) return true
  }
  if (afterExtension) return false
  const first = matchAt(FIRST_TOKEN, clause, 0)?.[0] ?? ''
  if (asciiSegment && ASCII_NAME.test(first)) return true
  if (!file) return false
  const stem = clause.slice(0, file.index + 1)
  if (ACTION_BEFORE_POSSESSIVE.test(stem) || matchAt(STRONG_CLAUSE_START, stem, 0)) return false
  const check = CHECK_PREFIX.exec(stem)
  if (!check || matchAt(CONDITION_START, clause, 0) && continuesFileStem(clause, 0, 0, false, true)) return true
  const object = stem.slice(check[0].length)
  return ARTIFACT_NOUN.test(object) && !/\s+[A-Za-z][\w.-]*$/u.test(object)
}

// A nested host root in a quoted hierarchy can just be a folder name.
function separateQuotedRoot(text: string, start: number, index: number) {
  return index === start || /\s/u.test(text[index - 1]!) || LINKED_ACTION.test(text.slice(start, index))
}

function quotedFolderAfterExtension(text: string, end: number, clauseEnd: number, enteredDir: boolean) {
  const space = matchAt(/[^\S\r\n]+/y, text, end)
  if (space) return continuesQuotedPath(text, end + space[0].length, clauseEnd, enteredDir, false, true)
  return !matchAt(CONDITION_START, text, end) && /[/\\]/.test(matchAt(FIRST_TOKEN, text, end)?.[0] ?? '')
}

function referenceEnd(text: string, tail: number, quote: 'none' | 'name' | 'sentence' = 'none', enteredDir = false, disposal = false) {
  const quotedPath = quote !== 'none'
  const quotedName = quote === 'name'
  const clauseEnd = quotedPath ? matchAt(NEXT_BOUNDARY, text, tail)?.index ?? text.length : 0
  const closers: string[] = []
  let segmentStart = tail, preserveSlashesUntil = tail
  let pending: number | undefined
  for (let i = tail; i < text.length; i++) {
    if (text.startsWith('\\ ', i)) { i++; continue }
    const character = text[i]!
    if (quotedPath) {
      // Quotes protect spaces in a filename, not the next instruction.
      if (matchAt(CLAUSE_BOUNDARY, text, i)) return pending ?? i
      if (character === '、' && !continuesQuotedDirectoryAtCondition(text, i, clauseEnd, enteredDir)) return pending ?? i
      if (PAIRS[character]) closers.push(PAIRS[character]!)
      else if (CLOSERS.has(character) && closers.pop() !== character) return pending ?? i
      if (/\s/.test(character)) {
        let next = i + 1
        while (/[^\S\r\n]/.test(text[next] ?? '')) next++
        if (!continuesQuotedPath(text, next, clauseEnd, enteredDir, ASCII_NAME.test(text.slice(segmentStart, i)))) return pending ?? i
        segmentStart = next
        i = next - 1
        continue
      }
    } else if (SEPARATOR.test(character)) return pending ?? i
    if (disposal && i > segmentStart && /[A-Za-z0-9]$/u.test(text.slice(segmentStart, i))
      && matchAt(DISPOSAL_TRAILING_VERB, text, i)) return pending ?? i
    if (i > tail && matchAt(HOST_ROOT, text, i)
      && (!quotedPath || pending !== undefined || separateQuotedRoot(text, tail, i))) {
      if (pending !== undefined) return pending
      const boundary = !quotedPath && HOST_BOUNDARY_ACTION.exec(text.slice(segmentStart, i))
      if (boundary) return segmentStart + boundary.index
      return i
    }
    if (i > segmentStart && matchAt(CONDITION_START, text, i)) {
      if (matchAt(COMMAND_CLAUSE, text, i)) return pending ?? i
      const strong = matchAt(STRONG_CLAUSE_START, text, i)
      const inStem = !strong && continuesFileStem(text, i, segmentStart, enteredDir, quotedPath)
      if (!inStem && matchAt(POST_CHECK, text, i)) return pending ?? i
      if (pending === undefined) {
        if (inStem) continue
        if (quotedPath && continuesQuotedDirectoryAtCondition(text, i, clauseEnd, enteredDir)) continue
        if (strong || ASCII_SEGMENT.test(text.slice(segmentStart, i))) return i
        pending = i
      } else if (strong) return pending
    }
    if (pending !== undefined && CLAUSE_LINK.test(character)) return pending
    if (character === '.' && i > segmentStart) {
      const extension = matchAt(FILE_EXTENSION, text, i)
      if (extension) {
        // In v2.1-rc.preview上线前检查表.md the first lettered suffix belongs to the version.
        const stage = matchAt(VERSION_TAG, text, segmentStart)
        if (stage && segmentStart + stage[0].length > i) continue
        const end = i + extension[0].length
        if (pending !== undefined && (preserveSlashesUntil > pending || CHECK_VERB.test(text.slice(pending, end)))) return pending
        pending = undefined
        preserveSlashesUntil = i
        if ((matchAt(/\p{Script=Han}/uy, text, end) || quotedPath && /\s/.test(text[end] ?? ''))
          && !(quotedPath && quotedFolderAfterExtension(text, end, clauseEnd, enteredDir))) return end
        i = end - 1
        continue
      }
    }
    if (pending !== undefined && i >= preserveSlashesUntil) {
      // Only protect slashes within a comparison or ref. A file such as
      // API/v2/prod.db supplies real directory separators.
      const word = matchAt(!quotedName && checkedRefAt(text, i) ? FIRST_TOKEN : SLASH_TERM, text, i)?.[0]
      if (word && !FILE_SUFFIX.test(word) && !(quotedPath && hasSpacedFilename(text, i, word)))
        preserveSlashesUntil = i + word.length
    }
    if (character === '/' || character === '\\') {
      segmentStart = i + 1
      if (i >= preserveSlashesUntil) pending = undefined
    }
  }
  return pending ?? text.length
}
function refBeforeInstruction(text: string, start: number, tail: number, end: number) {
  // Examine the whole segment before each possible root. A valid branch
  // may itself contain multiple root names and clauses with spaces can
  // extend beyond the first token.
  let segment = tail
  for (let i = tail; i < text.length; i++) {
    if (matchAt(HOST_ROOT, text, i)) {
      const action = instructionInSegment(text.slice(segment, i))
      if (action >= 0 && segment + action < end) {
        return text.slice(start, action === 0 && segment > tail ? segment - 1 : segment + action)
      }
    }
    if (text[i] === '/') {
      if (i >= end) break
      segment = i + 1
    } else if (i >= end && !/[\s\p{Script=Han}:]/u.test(text[i]!)) break
  }
  return text.slice(start, end)
}

function branchEnd(text: string, start: number, labeled: boolean, bareLabel = false) {
  if (matchAt(HOST_ROOT, text, start)) return
  const match = matchAt(BRANCH_HEAD, text, start)
  if (!match) return
  const head = match[1]!
  const tail = start + match[0].length
  if (PROHIBITION_COMMAND.test(head)) return
  if (VERB_BRANCH_PREFIX.test(head) && (bareLabel || SENSITIVE_HOST_TARGET.test(text.slice(start + head.length)))) return
  if (bareLabel && !head.includes('/') && SENSITIVE_HOST_TARGET.test(text.slice(start + head.length))
    && !/^[A-Za-z0-9._-]+$/u.test(head) && !BRANCH_PREFIX.test(head) && !NON_VERB_BRANCH_LEAD.test(head)) return
  // The first root may itself follow an action, e.g. custom/topic并复查/etc/hosts.
  if ((!head.includes('/') && !BRANCH_PREFIX.test(head)
    && (PATH_INSTRUCTION.test(head) || BRANCH_HEAD_INSTRUCTION.test(head)))
    || instructionInSegment(head.slice(head.lastIndexOf('/') + 1)) >= 0) return
  if (!labeled && !BRANCH_PREFIX.test(head.split('/', 1)[0]!) && !hasBranchSuffix(text, start)) return
  // Validate the entire relative ref before considering any internal root.
  // A condition followed by an absolute path starts a separate instruction.
  const token = matchAt(BRANCH_TOKEN, text, start)?.[0]
  if (token) {
    const ref = refBeforeInstruction(text, start, tail, start + token.length)
    if (GithubDraftBranchSchema.safeParse(ref).success) return start + ref.length
  }
  const end = referenceEnd(text, tail)
  if (end > tail && GithubDraftBranchSchema.safeParse(text.slice(start, end)).success) return end
}

/** The migration and low-privilege prompts consume the same path spans.
 * Raw paths are for comparison only. Only the neutral text belongs in a prompt. */
export function scanProjectReferences(input: string, replacement = '【本机路径】') {
  const paths: string[] = []
  function scan(text: string, quoted = false, labeled = false, bareLabelQuote = false): string {
    let output = '', cursor = 0, labelEnd = labeled ? 0 : -1, adjacentRoot = -1, labelExplicit = labeled && !bareLabelQuote
    // A recognized ref consumes its root below. Otherwise even an ASCII verb
    // touching a path inside quotes must not shield it from the scanner.
    const quotedRoot = quoted ? matchAt(BRANCH_HEAD, text, 0)?.[1]?.length : undefined
    while (cursor < text.length) {
      const previous = text[cursor - 1] ?? ''
      const command = !/\w/.test(previous) && matchAt(SERVICE_COMMAND, text, cursor)
      if (command) {
        output += '【服务操作】'
        cursor += command[0].length
        continue
      }
      const open = text[cursor]!, close = closingQuote[open]
      const end = close ? text.indexOf(close, cursor + 1) : -1
      if (end !== -1) {
        // Consume both delimiters so a closing quote cannot start another span.
        const suffix = matchAt(BRANCH_SUFFIX_ONLY, text, end + 1)
        const fromBareLabel = cursor === labelEnd && !labelExplicit && !suffix && !matchAt(BRANCH_SUFFIX, text, end + 1)
        const isLabeledQuote = cursor === labelEnd || !!matchAt(BRANCH_SUFFIX, text, end + 1)
        output += open + scan(text.slice(cursor + 1, end), true, isLabeledQuote, fromBareLabel) + close
        cursor = end + 1
        if (suffix) {
          output += suffix[0]
          cursor += suffix[0].length
        }
        continue
      }
      const label = matchAt(BRANCH_LABEL, text, cursor)
      if (label) {
        output += label[0]
        cursor += label[0].length
        labelEnd = cursor
        labelExplicit = BRANCH_EXPLICIT_ASSIGN.test(label[0])
        continue
      }
      if (!cursor || cursor === labelEnd || SEPARATOR.test(previous) || checkedRefAt(text, cursor)) {
        const bareLabel = (cursor === labelEnd && !labelExplicit) || (cursor === 0 && bareLabelQuote)
        const end = branchEnd(text, cursor, cursor === labelEnd, bareLabel)
        if (end !== undefined) {
          output += text.slice(cursor, end)
          adjacentRoot = cursor = end
          const suffix = matchAt(BRANCH_SUFFIX_ONLY, text, cursor)
          if (suffix) {
            output += suffix[0]
            adjacentRoot = cursor += suffix[0].length
          }
          continue
        }
      }
      const root = (cursor === adjacentRoot || cursor === quotedRoot || !/[/\w.-]/.test(previous)) && matchAt(HOST_ROOT, text, cursor)
      if (root) {
        const before = text.slice(0, cursor)
        const enteredDir = /(?:进入|访问|切换到|切换至|登录)\s*$/u.test(before)
        const disposal = /(?:把|将)\s*$/u.test(before)
        const quote = !quoted ? 'none' : /(?:^|[（(])\s*$/u.test(before) ? 'name' : 'sentence'
        const end = referenceEnd(text, cursor + root[0].length, quote, enteredDir, disposal)
        paths.push(text.slice(cursor, end))
        output += replacement
        adjacentRoot = cursor = end
        continue
      }
      output += text[cursor++]
    }
    return output
  }
  return { text: scan(input), paths }
}

export function renderProjectProfile(profile: ProjectProfile, release = true): string {
  const { projectId, projectName, repoId, branch, testCommand, verificationMethod, environment, runbooks,
    baseSha, headSha, changedFiles, assetManifest } = profile
  return [
    '项目名称和路径仅供核对。请按本次授权范围工作。',
    JSON.stringify({ projectId, projectName, repoId, branch, testCommand,
      verificationMethod: !release && verificationMethod ? scanProjectReferences(verificationMethod).text : verificationMethod,
      environment, baseSha, headSha }),
    release && runbooks.length > 0 && `本次操作手册为 ${runbooks[0]}。请按需阅读手册及其中的检查表。`,
    release && runbooks.length > 1 && `项目还列出了 ${runbooks.slice(1).join('、')}，本次未开放这些手册。`,
    !changedFiles && assetManifest.length > 0 && `项目列出的静态文件为 ${JSON.stringify(assetManifest)}。`,
    changedFiles === undefined ? '还没有本次改动清单，不能判断哪些静态文件需要检查。'
      : `本次改动涉及的静态文件（仓库路径）为 ${JSON.stringify(assetManifest)}。`,
    release && (!repoId || !headSha || !environment) && '发布目标或版本尚未核实，不能据此确认发布结果。',
    release && '核对发布版本和完整差异，按构建清单找出每个改动对应的实际文件，逐项比对内容摘要。改名或删除后还要核实旧路径。',
  ].filter(Boolean).join('\n')
}

/** Compare the build's changed outputs to independent deployed observations for the same Git range. */
export function verifyAssetManifest(input: ProjectProfileInput, build: AssetSnapshot, deployed: AssetSnapshot): true {
  const profile = buildProjectProfile(input)
  if (!profile.changedFiles || !profile.repoId || !profile.headSha || !profile.environment)
    throw new Error('请先核实发布环境、仓库版本和完整改动清单。')
  const changed = new Set(profile.changedFiles)
  function index(snapshotInput: AssetSnapshot) {
    const data = snapshot.parse(snapshotInput)
    if (data.projectId !== profile.projectId || data.repoId !== profile.repoId || data.environment !== profile.environment ||
        data.baseSha !== profile.baseSha || data.headSha !== profile.headSha) throw new Error('静态文件的项目、仓库、环境或版本与本次发布不符。')
    const outputs = new Map<string, string | null>(), checks = new Map<string, string | null>()
    const missing = new Set(profile.assetManifest)
    for (const file of data.files) {
      // A build may map other changed sources (e.g. components) to generated bundles as well.
      if (!changed.has(file.source)) throw new Error('清单包含本次改动以外的文件。')
      const key = JSON.stringify([file.source, file.path])
      if (checks.has(key) || (outputs.has(file.path) && outputs.get(file.path) !== file.sha256))
        throw new Error('静态文件记录重复或内容不一致。')
      missing.delete(file.source)
      outputs.set(file.path, file.sha256)
      checks.set(key, file.sha256)
    }
    if (missing.size) throw new Error(`还没有核实这些静态文件 ${JSON.stringify([...missing])}。`)
    return checks
  }
  const expected = index(build), actual = index(deployed)
  if (actual.size !== expected.size || [...expected].some(([key, digest]) => actual.get(key) !== digest))
    throw new Error('发布后的静态文件与构建清单不一致，请检查路径、内容和已删除的文件。')
  return true
}
