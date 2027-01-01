# 提交、测试和交接步骤

## 固定工作起点

1. 逐仓库核对分配的目录、`repoId`、`alias`、目标分支和 `baseSha`。初次接手时用 `git status --short`、`git rev-parse HEAD` 核对现场，续办时另查前序 `headSha`。存在不明修改、错误版本或分支冲突时先查归属，不能重置他人工作。
2. 阅读项目开发约定、锁文件、测试发现规则和 CI 命令。按验收编号列出现状、期望、禁止变化和复验方法。先在原版本重现问题并保存输入、实际输出与退出码。缺少必要原件时向上级申请，不能自行编造。

## 让测试与修复一起进入仓库

1. 在仓库的测试目录增加回归用例。覆盖真实使用入口、边界和失败恢复。对缺陷修复，在原版重现失败并确认失败原因正是目标问题，修复后重跑同一用例。新功能同时覆盖正常和拒绝路径。
2. 采用仓库约定的运行环境和锁定依赖。聚焦本次改动文件与受影响模块，运行定向单元测试和回归测试，以及类型检查（`typecheck`，需要时含 `build`），确认新增回归用例随改动一起通过；完整历史仓库套件与多轮真实浏览器对比截图统一由独立测试部执行，研发部不重复全量复跑。不得删除旧断言、跳过测试、替换真实路径或放宽标准来制造通过结果。
3. 分别记录所用命令、版本、环境、退出码、通过、失败、跳过及未运行项。保留初次失败与重试证据。只选择本任务文件提交。核对 `git diff --cached --check` 和暂存差异，确认实现、测试、必要测试数据及测试入口一起提交。
4. 用 `git diff --name-status "$BASE_SHA" "$HEAD_SHA"` 和 `git ls-tree -r --name-only "$HEAD_SHA"` 确认最终提交可找到这些测试。对照测试发现列表和实际运行结果，排除只存在于本地、被忽略或未执行的用例。提交后代码变化要重新验证。

## 在授权范围内交付

- 先核对本次工作编号和仓库别名。仅在确认来源分支、目标分支和候选提交与授权一致后，通过受管的 Git 和 PR 入口操作。只有本地修改权限时留在本地。只准用远端已有提交时不传新提交。限定草稿时不得转正式。
- 创建前按仓库和来源分支查询现有 PR，核对归属后更新。禁止强推覆盖他人提交、借用个人凭据、改远端地址或绕过权限。超时、断线、暂停或权限变化时停止写入，先核实远端分支和原 PR 的实际结果。
- 核实远端候选 SHA、目标分支及 PR 链接。只在仓库和账号已核实、PR 归本任务负责时，及时用 `orchestrator_report` 的 `progress` 登记真实 `pr_number`，遇到多仓同号还要填 `repository`。申请补件另发请求。按仓库核对系统交接的 `codeCoordinates` 中的 `repoId`、`baseSha`、`headSha` 和实际可核实的别名、分支、`treeSha`、`prNumber`。不要把本地目录当作可交接的版本。
- 列出每条 `AcceptanceSpec` 的改动、回归文件、运行结果、脱敏证据位置及遗留风险。每项自测要保留验收编号、实际结果和唯一的证据引用，供系统核实 `selfTestEvidence`。不要在报告中添加未声明的参数或自行填写测试已提交的标记。只有文字总结、缺少可核实记录时要说明缺口。研发交接完成后仍需独立测试和质量审核，不能代替它们判断是否通过。

### 结构化交付记录：`verification/development.json`

提交 `orchestrator_report`（`state: "ready"`）时，必须在 `artifacts` 中包含 `verification/development.json`（只写此固定相对路径与标准字段，不要改名或增加未声明键）。其中：
- 外层 `binding` 必须且仅包含 `CandidateBinding` 的 6 个精确字段：`repoId`、`baseRef`、`baseSha`、`headSha`、`candidateTreeSha`、`acceptanceSpecDigest`（禁止额外加入 `repository`、`headRef` 等字段）。
- `selfTestEvidence` 必须覆盖 `AcceptanceSpec.mandatoryIds` 中的全部编号，每条包含 `criterionId`、`verdict`（`"passed"`）及互不重复的 `evidenceRef`。
- `handoff.snapshotSha` 必须严格等于 `headSha`，`handoff.snapshotRef` 为完整 `refs/heads/sj/<workRef>/<alias>`，`handoff.state` 为 `"open"`，`handoff.published` 为 `true`，`handoff.artifactRefs` 列出本次一并提交的核心制品路径（含 `"verification/development.json"`）。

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
  "selfTestEvidence": [
    { "criterionId": "<mandatoryId>", "verdict": "passed", "evidenceRef": "dev/<headSha>/<id>" }
  ],
  "handoff": {
    "snapshotSha": "<等于headSha>",
    "snapshotRef": "refs/heads/sj/<workRef>/<alias>",
    "published": true,
    "state": "open",
    "artifactRefs": ["verification/development.json", "evidence/..."]
  }
}
```
