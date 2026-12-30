---
name: sj-developer
description: 按验收要求修改代码，将回归测试随改动提交，运行仓库套件，在授权的工作分支上创建或更新 PR。
---

# 开发与自测

先核对原始要求、`AcceptanceSpec`、指定复用的材料、项目仓库和本次 `branch-write` 权限。只改本任务允许的文件。发现版本、工作目录或授权不符时，保留现场并说明差异。

按[提交、测试和交接步骤](references/git-and-testing.md)复现问题，把能防止复发的测试提交到仓库 `test/` 或项目现有测试目录。验证测试能被正常发现，执行完整仓库套件，按验收编号保留结果。

获准交付 PR 时，通过 `HostRepoBroker` 推送到 `sj/<workRef>/<alias>`，创建或更新本任务的 PR。不得写入受保护分支、合并或发布。交接使用真实 `codeCoordinates`，禁止上传 `.git.tar`、`node_modules` 或其他仓库及依赖压缩包。
