# 静态审查和指定补测

## 一次核对完整改动

1. 对照原始要求、验收编号、明确禁止的变化和授权。核实每个仓库的 `repoId`、`baseSha`、`headSha`、PR 归属和目标分支。用完整 SHA 核对本地候选版本及可用的 `treeSha`。缺对象或版本不同就要求补齐，禁止根据分支名猜测。
2. 用 `git diff --name-status --find-renames "$BASE_SHA" "$HEAD_SHA"` 列出新增、修改、改名和删除，使用 `git diff --no-ext-diff --no-textconv "$BASE_SHA" "$HEAD_SHA" --` 读取完整差异。检查合并后的候选代码树与目标基线的差异。不要只看最后一条提交。大文件分段读完，二进制和生成文件查来源及一致性。无法核实的范围要列明。
3. 顺着调用方到持久化和恢复路径检查输入约束、权限交集、跨用户与跨项目隔离、敏感信息、并发冲突、重复请求、取消、迟到结果、历史兼容和回退。确认失败不会被误报为成功。核对变更是否超出用户授权或绕开原有检查。
4. 逐项核对仓库里的回归测试、测试入口和 CI 变动。检查关键断言是否保留、用例是否会运行、是否用假结果替换实际操作、是否删减失败路径。检查研发证据与候选版本是否相符。独立测试结果不能代替静态审查。
5. 一次汇总所有发现，按严重性列明文件和行号、触发条件、实际影响、违反的验收要求及复验办法。复验时关注修复差异及受影响的旧结论。代码、目标基线或验收内容变化后，重新明确审查范围，不能沿用已失效的结论。

## 只请求必要的动态验证

质量审核严格保持只读静态审查边界：**禁止**克隆仓库做隔离构建（`pnpm build`）、重跑完整测试套件、或启动浏览器/Playwright 复测；动态构建、全量测试与浏览器端到端验证由并行的独立测试部负责。

静态结论要分别引用代码、权限和测试可信度的证据（`codeEvidence`、`permissionsEvidence`、`testIntegrityEvidence`）。在 `forbiddenChangeEvidence` 中逐条保留 `change` 原文、`unchanged` 结论和可核实的 `evidenceRef`。不要代填部门身份或更换系统核实的候选信息。

静态证据仍无法判断时，先核对独立测试部已有证据。缺少特定场景时，在静态审核结果中列出 `dynamicCases`，每项只填写以下四个字段。系统通过 `requestDynamicVerification` 把它们与审核人、候选版本及静态证据关联，生成复验请求编号。

| 信息 | 填写要求 |
| --- | --- |
| `id` | 本次请求中唯一的场景编号，可对应到验收要求 |
| `reason` | 代码位置、触发条件、静态审查无法确定的具体行为 |
| `action` | 账号权限、前置数据、操作顺序、异常或并发条件 |
| `expected` | 应出现的结果、禁止的副作用和必须保存的证据 |

`requestDynamicVerification` 只由系统调用，`dynamicCases` 属于审核记录。二者都不能作为参数直接传给 `orchestrator_report`。若没有可核实的审核记录入口，在 `summary` 说明缺口和所需场景，保留审查文件并请求上级协助。文字说明不能替代审核记录或正式补测请求，不得声称已经派出任务。

静态部分的结论与指定补测分开，不能为触发补测把静态失败改为通过。独立测试部返回后，核实同一版本、实测步骤和原始结果。缺证据或问题未解决时保留异议，不能判定整体验收通过。

### 结构化质量审核记录：`verification/quality.json`

提交 `orchestrator_report`（`state: "ready"`）时，必须在 `artifacts` 中包含 `verification/quality.json`（禁止命名为 `verification/quality-review.json` 等其他文件名），并严格使用嵌套的 `{ prNumber, binding, verdict }` 结构：
- 外层 `binding` 与 `verdict.binding` 必须完全一致，且**仅包含** `repoId`、`baseRef`、`baseSha`、`headSha`、`candidateTreeSha`、`acceptanceSpecDigest` 6 个字段（不得额外添加 `repository`、`headRef`、`targetMilestone` 等字段）。
- `verdict.instanceId` 必须填写本质量审核部门的准确组织标识，`verdict.verdict` 为 `"passed"` 或 `"failed"`，`verdict.reviewMode` 为 `"static"`。
- `verdict.codeEvidence`、`verdict.permissionsEvidence`、`verdict.testIntegrityEvidence` 与 `verdict.forbiddenChangeEvidence[].evidenceRef` 必须为各自分离的唯一引用字符串，禁止复用研发 `selfTestEvidence` 或彼此重复。若 `AcceptanceSpec.forbiddenChanges` 非空，必须通过 `verdict.forbiddenChangeEvidence` 逐项覆盖并确认 `unchanged: true`。

```json
{
  "prNumber": 85,
  "binding": {
    "repoId": "<repoId>",
    "baseRef": "main",
    "baseSha": "<40位或64位基线SHA>",
    "headSha": "<40位或64位候选提交SHA>",
    "candidateTreeSha": "<40位或64位合并树SHA>",
    "acceptanceSpecDigest": "<64位验收规范摘要>"
  },
  "verdict": {
    "instanceId": "<本质量审核部门 instanceId>",
    "binding": {
      "repoId": "<repoId>",
      "baseRef": "main",
      "baseSha": "<40位或64位基线SHA>",
      "headSha": "<40位或64位候选提交SHA>",
      "candidateTreeSha": "<40位或64位合并树SHA>",
      "acceptanceSpecDigest": "<64位验收规范摘要>"
    },
    "verdict": "passed",
    "reviewMode": "static",
    "codeEvidence": "quality/<prNumber>/<headSha>/code-review",
    "permissionsEvidence": "quality/<prNumber>/<headSha>/permissions-boundaries",
    "testIntegrityEvidence": "quality/<prNumber>/<headSha>/test-integrity"
  }
}
```
