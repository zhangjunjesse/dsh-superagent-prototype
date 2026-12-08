# GitHub 工单

本仓库的开发工单和规格保存在 `zhangjunjesse/dsh-superagent-prototype` 的 GitHub Issues。
技能要求发布规格或工单时，创建 Issue。要求读取工单时，读取正文、标签和评论。

## 日常操作

- 在仓库内运行 GitHub CLI。首次创建工单前，用 `gh repo view --json nameWithOwner` 核对目标。指向其他仓库时先向用户确认。
- 创建工单用 `gh issue create --title "标题" --body-file <文件>`。多行正文使用 UTF-8 文件。
- 读取用 `gh issue view <编号> --json number,title,body,labels,comments`。查找用 `gh issue list --state open`，按需加 `--label`。
- 用 `gh issue edit <编号> --add-label <标签>` 添加标签，移除时使用 `--remove-label`。
- 评论用 `gh issue comment <编号> --body-file <文件>`。需要说明关闭原因时，先发表评论，再用 `gh issue close <编号>` 关闭。

## 父子工单与阻塞关系

- 创建子工单用 `gh issue create --parent <父编号>` 并提供标题和正文。关联已有子工单用 `gh issue edit <父编号> --add-sub-issue <子编号>`。
- 登记前置依赖用 `gh issue edit <子编号> --add-blocked-by <前置编号>`。所有前置工单都关闭后才可开工。
- 旧版 CLI 可用 `gh api` 调用 GitHub 的 `sub_issues` 和 `dependencies/blocked_by` 接口，传入关联工单的数字数据库 ID。目标仓库不支持原生关联时，在子工单正文使用 `Part of #编号` 或 `Blocked by: #编号`。
- 用 `gh api repos/{owner}/{repo}/issues/<编号> --jq .issue_dependencies_summary.blocked_by` 查询尚未关闭的前置工单数。

## Wayfinder

使用带 `wayfinder:map` 标签的总工单记录笔记、决定和待查问题。子工单按类型使用 `wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling` 或 `wayfinder:task`。
按总工单顺序选择最靠前、仍开放、无人认领且没有开放前置依赖的子工单。用 `gh issue edit <编号> --add-assignee @me` 认领。完成后先评论结论，再关闭子工单，并将摘要和链接补回总工单。

PRs as a request surface: no.
