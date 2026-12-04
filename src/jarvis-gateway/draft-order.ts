/** Locate a separate delivery instruction following an affirmative development assignment. */
const quoted = /\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]+\x60|“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|"(?:\\.|[^"\\])*"|(?<![\p{L}\p{N}])'(?:\\.|[^'\\])*'(?![\p{L}\p{N}])/gu
const unfinishedQuote = /[\x60"“”‘’「」『』]|(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/u
const englishAction = /^(?:please\s+)?(?:also\s+)?(?:fix|update|implement|add|improve|change|correct|write|test|verify|investigate|build|design|refactor|create)\s+/iu
const chineseAction = /^(?:请(?:帮我|让|你)?)?(?:研发(?:管理)?部|开发团队)?(?:修复|修正|修改|更新|实现|添加|新增|完善|改进|优化|开发|设计|编写|补充|补上|补|测试|验证|排查|调整|重构|制作|构建)\s*/u
// Only named software artifacts or an explicit code reference can be the object of a separable
// local action. Free prose after a verb might impose a prerequisite on the subsequent PR.
const englishArtifacts = new Set(('accessibility alignment api app application auth backend bug button cache card component config ' +
  'configuration copy crash dashboard dialog documentation dropdown editor error event exception export failure feature field file filter ' +
  'form frontend handler help import input integration interface label layout link list loading login logout menu message modal ' +
  'navigation notification page panel parser regression rendering request response route schema screen search selection service settings ' +
  'signup state style table test text title toggle tooltip typo ui unit validation view widget').split(/\s+/u))
const chineseArtifact = /^(?:可访问性|单元测试|集成测试|回归测试|测试用例|配置项|输入框|下拉框|提示框|树视图|过滤器|筛选器|服务端|客户端|登录|登陆|注销|注册|筛选|过滤|导入|导出|搜索|编辑|加载|布局|样式|对齐|提示|文案|文字|标题|拼写|错别字|异常|错误|报错|问题|缺陷|故障|按钮|组件|菜单|面板|字段|表格|表单|列表|接口|模块|函数|方法|文件|帮助|文档|页面|界面|窗口|会话|缓存|配置|设置|功能|状态|选择|渲染|输入|校验|回归|单元|集成|测试|用例|页|的)/u
const codeReference = /^(?:#\d+|\x60(?:[A-Za-z_][A-Za-z0-9_./#-]*|#\d+)\x60|(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|json|css|html|md|ya?ml))$/iu
// A complete quoted example is task material. An introduction to a *following* example is not
// a separable task: the subsequent imperative could itself be the example.
const example = /^(?:(?:示例(?:文案|文字|文本)?|文案例子)(?:是|为|写作|写成|[:：])?|(?:the\s+)?(?:example|sample)(?:\s+(?:text|copy))?\s*(?:is|reads|:))\s*\uFFFC+$/iu
const fileContents = /^(?:文件内容(?:为|是|[:：])|(?:the\s+)?file\s+contents?\s*(?:is|are|:))\s*\uFFFC+$/iu
const boundary = /[,，;；。\n]+|\.(?=\s|$)|\s+(?:and\s+(?:then\s+)?|then\s+)(?=(?:create|open|raise|make)\s+(?:a\s+)?draft\b)|并(?=(?:请)?(?:在|把这次改动开成草稿))/giu
const maskQuoted = (text: string) => text.replace(quoted, value => '\uFFFC'.repeat(value.length))
const managementDispatch = /^(?:请)?(?:让|由)?(?:研发管理部|管理部)(?:来)?(?:派给?|安排|交给|委派)(?:研发部|开发部)(?:来)?/u
const managementReview = /^(?:请)?(?:让|由)?(?:研发管理部|管理部)(?:来)?(?:验证|核验|核收|验收|核对)(?:本单|本工单|本次)?(?:的)?(?:交付结果|交付成果|研发成果)$/u
const departmentalAssignment = /^(?:请)?(?:(?:研发管理部|管理部)(?:来)?)?(?:安排|委派|指定)(?:研发部|开发部)(?:来)?(?:承办|办理|执行)$/u

function localAction(clause: string): boolean {
  if (managementReview.test(clause) || departmentalAssignment.test(clause)) return true
  const english = englishAction.exec(clause)
  if (english) {
    const words = clause.slice(english[0].length).trim().replace(/^(?:a|an|the)\s+/iu, '').split(/\s+/u)
    return words.every(word => {
      const name = word.toLowerCase()
      return codeReference.test(word) || englishArtifacts.has(name) || (name.endsWith('s') && englishArtifacts.has(name.slice(0, -1)))
    })
  }
  const chinese = chineseAction.exec(clause)
  if (!chinese) return false
  let object = clause.slice(chinese[0].length).trim()
  if (codeReference.test(object)) return true
  if (!object || object.startsWith('的') || object.endsWith('的')) return false
  while (object) {
    const word = chineseArtifact.exec(object)
    if (!word) return false
    object = object.slice(word[0].length)
  }
  return true
}

function developmentClause(text: string): boolean {
  const local = text.trim().replace(managementDispatch, '').replace(/^(?:并且|并|同时|and\s+)/iu, '')
  return local.split(/并且|并|同时|\s+and\s+/iu).every(part => localAction(part.trim()))
}

function* orderClauses(text: string, separator: RegExp): Generator<string> {
  let start = 0
  for (const match of maskQuoted(text).matchAll(separator)) {
    yield text.slice(start, match.index)
    start = match.index + match[0].length
  }
  yield text.slice(start)
}

/** Locate an imperative at a clause boundary, keeping quoted examples and file contents intact. */
export function asksForDraft(text: string, startsDraft: (clause: string) => boolean): boolean {
  for (const sentence of orderClauses(text, /[。！!？?；;，,\n]|\.(?=\s|$)/gu)) {
    if (/示例|举例|假设|\b(?:example|sample)\b/iu.test(maskQuoted(sentence))) continue
    for (const part of orderClauses(sentence, /然后|最后|\b(?:and\s+)?then\s+/giu)) {
      if (startsDraft(part.trim().replace(/^(?:做完后|完成后)\s*/u, ''))) return true
    }
  }
  return false
}

/** A model-selected excerpt can identify the actual task or draft request, never just quoted task material. */
export function quotesActualOrder(text: string, quote: string): boolean {
  if (!quote.trim()) return false
  if (quote.trim() === text.trim()) return true
  const masked = maskQuoted(text)
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + quote.length)) {
    const visible = masked.slice(at, at + quote.length)
    if (developmentClause(visible) || /草稿\s*(?:PR|拉取请求)|draft\s+(?:PR|pull\s+request)/iu.test(visible)) return true
  }
  return false
}

export function deliveryInstruction(text: string): string {
  // Preserve UTF-16 offsets. Quoted examples, code blocks, and punctuation within them can
  // never start a new delivery instruction. The actual instruction retains its original bytes.
  const masked = maskQuoted(text)
  if (unfinishedQuote.test(masked)) return text
  let start = 0, hasTask = false
  for (const end of masked.matchAll(boundary)) {
    const clause = masked.slice(start, end.index).trim()
    if (clause) {
      if (developmentClause(text.slice(start, end.index))) hasTask = true
      else if (!hasTask || !(example.test(clause) || fileContents.test(clause))) break
    }
    start = end.index + end[0].length
  }
  if (!hasTask) return text
  return text.slice(start).trimStart().replace(/^(?:做完后|完成后)(?=(?:请)?(?:把|将)(?:本次|这次|本工单)(?:的)?(?:改动|修改|变更|提交)(?:开成|开为))/u, '')
}
