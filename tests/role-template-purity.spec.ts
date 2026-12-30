import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { packagePath } from '../src/infra/paths.ts'
import { builtInParts } from '../src/app/prompts.ts'
import { DecisionRecordSchema } from '../src/app/worker-decisions.ts'

const read = (path: string) => readFileSync(packagePath(path), 'utf8')

// Read the actual vocabulary, without running the separate Node test suite inside Vitest.
function vocabulary() {
  const path = 'jarvis/plain-language-copy.test.mjs'
  const file = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const field of statement.declarationList.declarations) {
      if (field.name.getText(file) !== 'banned' || !field.initializer || !ts.isArrayLiteralExpression(field.initializer)) continue
      const words = field.initializer.elements.map(element => {
        if (!ts.isStringLiteral(element)) throw new Error('请核对界面用词检查中的词表格式。')
        return element.text
      })
      if (words.length) return words
    }
  }
  throw new Error('未找到界面用词检查中的词表。')
}
const terms = vocabulary()
const language = terms.map(term => [term,
  new RegExp(term.replaceAll(' ', '\\s*').replaceAll('-', '\\s*(?:-\\s*)?'), 'gu')] as const)
const forbidden = [
  ['项目专用规则', /assistant-panel\.css|miki\.zj\.cn|ttjf-prod|ttjf\.service|\b4318\b|superjarvis-self-update/giu],
  ['固定部门名称', /(?:superjarvis|ttjf)\s*[-－]\s*研发(?:管理)?部/giu],
  ['错误的决策字段', /(?:["'`]|\b)(?:why|impact)(?:["'`])?\s*:/giu],
] as const

function inspect(path: string, text: string) {
  const problems = new Set<string>()
  function scan(data: string, firstLine: number) {
    for (const [name, pattern] of [...forbidden, ...language]) {
      for (const match of data.normalize('NFKC').matchAll(pattern)) {
        const line = firstLine + data.slice(0, match.index).split('\n').length - 1
        problems.add(path + ':' + line + ' ' + name)
      }
    }
  }
  if (!/\.tsx?$/.test(path)) scan(text, 1)
  else {
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    // In addition to the literal source, check cooked values, including strings split across constants.
    const literal = (node: ts.Node): string | undefined => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) return node.text
      if (ts.isParenthesizedExpression(node)) return literal(node.expression)
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = literal(node.left), right = literal(node.right)
        if (left !== undefined && right !== undefined) return left + right
      }
      return undefined
    }
    function visit(node: ts.Node): void {
      const value = literal(node)
      if (value === undefined) return ts.forEachChild(node, visit)
      // Preserve the existing storage identifier used to reopen a draft. It is never displayed.
      if (path === 'src/client/prompts.tsx' && ts.isTemplateHead(node) && value === 'dsh-superagent/prompts/'
        && ts.isPropertyAssignment(node.parent.parent) && node.parent.parent.name.getText(file) === 'key') return
      scan(value, file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1)
    }
    if (!path.endsWith('.tsx')) scan(text, 1)
    ts.forEachChild(file, visit)
  }
  return [...problems]
}

const directory = 'skills/sj-roles'
const files = readdirSync(packagePath(directory), { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name).slice(packagePath().length + 1))
const templates = ['src/app/prompts.ts', 'src/process-runtime/role-guidance.ts', 'src/client/prompts.tsx', ...files]

describe('shared role instructions', () => {
  it('checks every card and reference against the current language rules', () => {
    expect(terms).toEqual(expect.arrayContaining(['回执', '准入', 'dsh-superagent']))
    expect(files.filter(path => path.endsWith('SKILL.md')).length).toBeGreaterThanOrEqual(5)
    expect(files.filter(path => path.endsWith('.md') && !path.endsWith('SKILL.md')).length).toBeGreaterThanOrEqual(5)
    expect(templates.flatMap(path => inspect(path, read(path)))).toEqual([])
  })

  it.each(['assistant-panel.css', 'https://miki.zj.cn', 'ssh ttjf-prod', '4318', 'superjarvis-研发管理部',
    'TTJF-研发部', '{"why": "x"}', '"impact": 2', '主\tSession', '底层工单'])('rejects %s even in a reference', value => {
    expect(inspect('references/test.md', '第一行\n' + value)[0]).toContain('test.md:2')
  })

  it('detects forbidden words in escaped and concatenated source strings and displayed labels', () => {
    expect(inspect('role.ts', 'const a = "拍" + "\\u677f"')).toHaveLength(1)
    expect(inspect('src/client/prompts.tsx', '<i title="准入">打回</i>')).toHaveLength(2)
  })

  it('validates the packaged Markdown examples as well as the generated prompt code', () => {
    const examples = Object.values(builtInParts()).flatMap(part =>
      [...part.text.matchAll(/decisions\[\][^{}\n]*?(\{[^{}\n]+\})/g)].map(match => JSON.parse(match[1]!)))
    expect(examples.length).toBeGreaterThan(0)
    for (const example of examples) expect(DecisionRecordSchema.parse(example)).toEqual(example)
  })
})
