/** Locate a separate delivery instruction following an affirmative development assignment. */
const quoted = /\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]+\x60|“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|"(?:\\.|[^"\\])*"|(?<![\p{L}\p{N}])'(?:\\.|[^'\\])*'(?![\p{L}\p{N}])/gu
const unfinishedQuote = /[\x60"“”‘’「」『』]|(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/u
const development = /^(?:请(?:帮我|让|你)?|请)?(?:研发(?:管理)?部|开发团队)?(?:并且|并|同时)?(?:修复|修正|修改|更新|实现|添加|新增|完善|改进|优化|开发|设计|编写|补充|补上|补|测试|验证|排查|调整|重构|制作|构建)|^(?:please\s+)?(?:(?:also|and)\s+)?(?:fix|update|implement|add|improve|change|correct|write|test|verify|investigate|build|design|refactor|create)\b/iu
// A complete quoted example is task material. An introduction to a *following* example is not
// a separable task: the subsequent imperative could itself be the example.
const example = /^(?:(?:示例(?:文案|文字|文本)?|文案例子)(?:是|为|写作|写成|[:：])?|(?:the\s+)?(?:example|sample)(?:\s+(?:text|copy))?\s*(?:is|reads|:))\s*\uFFFC+$/iu
const introducesText = /写下|抄写|这句话|这段话|下(?:一句|一段|文)|内容(?:为|是)|写作\s*$|[:：]\s*$|\b(?:write\s+down|below|next\s+(?:sentence|paragraph)|this\s+(?:sentence|instruction|paragraph|phrase)|as\s+follows|to\s+(?:read|say))\b/iu
const notSeparate = /如果|若|除非|等到|待确认|待批准|以后再|之后再|方可|才可|条件|示例|举例|例如|假设|引用|下列|以下|如下|下面|转述|照抄|另(?:一[个张项]?)?(?:任务|工单)|其他(?:任务|工单)|本轮仅|只读|仅(?:用|使用|限|需|供)|只(?:用|能|可|允许|需)|不要|不得|禁止|请勿|撤销|取消|暂停|暂缓|暂不|不许|不(?:要|再|能)?(?:开|创建|推送|上传|写入)|草稿\s*PR|推送|远端已有|JW-[\da-f]{12}|\b(?:if|unless|when|once|until|after|before|pending|only|never|not|don't|without|example|sample|hypothetical|quote|following|instead|another\s+(?:task|ticket)|other\s+(?:task|ticket)|read[ -]only|draft\s+(?:pr|pull\s+request)|push|revoke|cancel|hold)\b/iu
const boundary = /[,，;；。\n]+|\.(?=\s|$)|\s+(?:and\s+(?:then\s+)?|then\s+)(?=(?:create|open|raise|make)\s+(?:a\s+)?draft\b)|并(?=(?:请)?(?:在|把这次改动开成草稿))/giu
const maskQuoted = (text: string) => text.replace(quoted, value => '\uFFFC'.repeat(value.length))

/** A model-selected excerpt can identify the actual task or draft request, never just quoted task material. */
export function quotesActualOrder(text: string, quote: string): boolean {
  if (quote.trim() === text.trim()) return true
  const masked = maskQuoted(text)
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + quote.length)) {
    const visible = masked.slice(at, at + quote.length)
    if (development.test(visible) || /草稿\s*(?:PR|拉取请求)|draft\s+(?:PR|pull\s+request)/iu.test(visible)) return true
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
      if (development.test(clause) && !notSeparate.test(clause) && !introducesText.test(clause)) hasTask = true
      else if (!hasTask || !example.test(clause)) break
    }
    start = end.index + end[0].length
  }
  return hasTask ? text.slice(start).trimStart() : text
}
