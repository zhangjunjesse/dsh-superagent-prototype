# 组织复制与快速移动规格

状态：设计稿，等级 L0。2026-12-10 编写，已经过一轮独立评审并按评审意见修订。同日按用户决定加入「组织名称全局唯一」。未实现，未部署 4318。

本规格新增「复制组织」，并为已有的「移动组织」补一个快捷入口和完整的阻塞反馈。复制按子树进行，只复制配置，不复制工单、会话和历史。新旧组织之间的差异由一张「仓库映射」和一张「文本替换」表描述。移动沿用 #12 的安全门禁，不放宽任何检查。

## 目标记录

- **原需求。** 用户已有「superjarvis-研发管理部」，要为另一个项目再建一套相同的研发组织，区别只是仓库不同。用户希望能复制组织，也能快速移动组织。2026-12-10 用户补充：组织名称需要唯一。
- **现有缺口。** 产品没有任何组织复制能力。代码和文档中搜不到 clone、duplicate 或「复制组织」。组织名称目前只在页面上检查同一上级下不重名（`composition.js:1533`），服务端不检查，不同上级下可以重名。移动已在 main（提交 `4b21498`，#12），但入口是「组织信息」页签里的一个下拉框。遇到阻塞时，服务端只返回一段截断到 12 项的文字，用户无法直接跳到阻塞的工单。
- **新增能力。** 一次操作复制一个组织及其全部下级。复制内容包括节点配置、当前 Settings、当前 Prompts、当前机器设置和组织技能文件。仓库和项目名在复制时替换。每个新组织的名称都必须在全系统唯一，复制对话框为下级部门自动加前缀。复制后在同一对话框内连接新仓库、开启 GitHub 来源、选择上级仓库并启动。移动新增「移动到…」入口，阻塞项以完整的可点击列表展示。
- **验收证据。** 见「交付计划」各 PR 的验证项。正式功能须达到 L4，即在真实宿主上由独立验收者完成「实测场景」。
- **完成后仍有的差距。** 不支持跨宿主导出导入，不支持模板，不支持复制到已有组织之上，不支持拖拽移动。见「不做的事」。

## 现状实测

以下数据于 2026-12-10 只读读取本机 4318 的状态目录 `.artifacts/jarvis-dsh/home/jarvis-state/superjarvis`，未写入任何文件。

研发管理部是一棵 6 个组织的子树：

| 组织 | id | 技能 | Prompts 版本 | 仓库来源 |
|---|---|---|---|---|
| superjarvis-研发管理部 | `unit-mwr8iikx-ckz0f` | `sj-rd-management` | 2 | GitHub Source `zhangjunjesse/dsh-superagent-prototype` |
| 测试验收部 | `unit-mwu5afwl-f7seb` | `sj-independent-test` | 1 | 无 |
| 需求分析部 | `unit-mww85x77-haelh` | `sj-requirements` | 2 | 无 |
| 研发部 | `unit-sj-development-20261127` | `sj-development` | 1 | 上级仓库，固定提交 `9e8b519` |
| 质量审核部 | `unit-sj-quality-20261127` | `sj-quality-review` | 1 | 无 |
| 发布运维部 | `unit-sj-release-20261127` | `sj-release-ops` | 1 | 无 |

由此得出的设计约束：

1. **复制必须按子树进行。** 只复制管理部会丢掉 5 个承办部门。
2. **组织配置有四处来源。** 节点字段在 `system-config.json`。Settings、Prompts 和机器设置的当前版本在各组织的 `instances/<id>/state/orchestrator.sqlite`。技能文件在 `workspaces/<id>/.dsh/skills/`，6 个组织共 172 个文件，约 1.4 MB。首次启动后，节点上的模型和并发只作初始值，Settings 才是权威（`jarvis/process-runtime/control.mjs:371-380`）。只复制节点会丢失 Router 和 Worker 的实际模型、提示词和仓库。
3. **差异不只是仓库。** 仓库名 `dsh-superagent-prototype` 不出现在任何提示词或节点文字中。区分大小写时，项目名「SuperJarvis」在管理部的职责和能力标签中出现 4 次，在管理部 Prompts 中出现 2 次，例如「SuperJarvis 研发管理部负责人」。6 个组织的 Prompts 里另有 15 处小写的 `superjarvis-team-rollout` 标记，属于内部标识，不应替换。技能文件 `confirmed-engine-contract.md` 也提到 SuperJarvis，但那里指的是平台本身，同样不应替换。
4. **手工建组织的代价已经出现。** 现有「TTJF项目开发」（`unit-mwrvqlhq-ol455`）是手工创建的单个组织，仓库为 `zhangjunjesse/TTJF`。它没有下级部门，没有技能，Prompts 仍是默认版本。它的 GitHub `cli` 字段指向 Windows 路径 `D:\...\gh.ps1`，在本机 macOS 上无法执行。这是一个独立缺陷，本规格不修复，另行登记。
5. **移动已具备完整门禁。** 子树整体移动，身份、工作区和历史保留。阻塞时返回 409，文字列出最多 12 项（`jarvis/process-runtime/manager.mjs:172-176`）。阻塞详情在 `control.mjs:584`、`jarvis/dsh/index.mjs:260` 和 `jarvis/public/identity.js:18` 三处被丢弃，只剩文字。

## 组织由什么构成，复制什么

| 内容 | 位置 | 复制规则 |
|---|---|---|
| 名称 | 节点 | 不直接复制。每个新组织的名称由请求中的 `names` 明确给出，必须全局唯一，见「组织名称唯一」。 |
| 大脑名、职责、能力标签 | 节点 | 复制，应用文本替换。 |
| 并发、Worker 工具、Worker 技能选择、模型、角色模型 | 节点 | 原样复制。 |
| `engine`（旧五段归档） | 节点 | 不复制，使用默认值。非接管组织的首次初始化不会迁移旧五段（`original-runtime.ts:353`，`original-config.ts:80`）。 |
| 工作区路径 | 节点 | 不复制。新组织使用默认路径 `workspaces/<新id>`。源组织使用自定义路径时，预览给出提示。 |
| Settings `paused` | sqlite | 不复制，新组织为 `false`。源组织暂停时预览给出提示。 |
| Settings `policy.rules` | sqlite | 原样复制，不做文本替换。规则里出现替换词时，预览以「未替换」列出。 |
| Settings `policy.sources.jarvis` 和 `sources.jarvis` | sqlite | 不复制，按新组织身份重新生成。 |
| Settings `eval` 和 `executor` | sqlite | 复制。`executor.directory` 改为新工作区的真实路径。`executor.prepare` 应用文本替换。两个模型纳入提交前校验。 |
| Settings `sources.github` | sqlite | 复制观察项和轮询参数。`repository` 按仓库映射替换。删除 `cli`。`enabled` 置为 `false`，由复制后待办开启。 |
| Settings 其他来源，包括 `sources.feishu` | sqlite | 复制配置，删除 `cli` 等宿主路径，`enabled` 置为 `false`。两个组织监听同一批群会重复接单。 |
| Prompts 当前版本：团队分段和覆盖文本 | sqlite | 复制，应用文本替换。 |
| Prompts `skills` 的键、`overrides[].base` | sqlite | 原样复制，不替换。它们是技能名和内置文本指纹。 |
| Prompts 内置基线 `KV.prompts.builtIn(base)` | sqlite | 为每个 `overrides[].base` 复制对应基线，保留「升级改了哪些内置文本」的对比。 |
| 机器设置 `promptMaxChars`、`admissionContextMaxPages`、`admissionContextTimeoutMs` | sqlite | 复制当前版本。新组织必须使用与源相同的提示词长度上限，否则复制来的 Prompts 可能被拒。 |
| 技能文件 `.dsh/skills/**` | 工作区 | 逐字节复制，不做文本替换。Worker 技能选择按名称匹配，复制后保持一致。 |
| 上级仓库选择 `parent-repository.json` | 状态目录 | 不复制文件。复制后按映射重新选择，提交重新拉取。 |
| Settings、Prompts 和机器设置的历史版本 | sqlite | 不复制。新组织历史从复制版本开始。 |
| 工单、会话、派工、Mandate、Assignment、原生会话、日志 | sqlite 和状态目录 | 不复制。 |
| `process-instance.json`、`identities`、`retiredParents` | 状态目录和配置 | 不复制。身份标记复制过去会触发「belongs to another instance」。 |
| GitHub 凭据 `github-connections/`、`github-connection.json`、`worker-gitconfig`、`worker-bin` | 状态目录 | 不复制。凭据由新组织的连接流程生成，其余文件首次使用时生成。 |
| `capabilityApplications` | 配置 | 不复制。复制节点上保存的目标值，新组织首次启动即按该值生效。 |
| 工作区里的工单目录、`.git`、`.local` | 工作区 | 不复制。 |

## 方案比较

| 方案 | 做法 | 结论 |
|---|---|---|
| A. 页面拼装 | 页面依次调用现有接口：保存节点，再逐个写 Settings 和 Prompts。 | 否决。6 个组织需要 20 多次请求，中途失败会留下半配置的组织。浏览器也无法复制技能文件。 |
| B. 服务端复制并写入初始化种子 | 服务端一次 CAS 提交新节点。每个新组织的状态目录预先写入种子文件，首次初始化时由现有 `initializeOriginalConfiguration` 读取。 | **采用。** 拓扑一次提交。Settings 和 Prompts 走原有首次初始化路径，不另建写入通道。 |
| C. 模板 | 先保存为模板，再从模板创建。 | 暂不做。模板是新的持久实体，需要版本和与源组织的漂移处理。B 的种子格式可作为将来的模板格式。 |
| D. 导出导入文件 | 导出 JSON，在另一宿主导入。 | 暂不做。当前需求在同一宿主内。 |

B 内部还比较了两种种子写入时机。急切写入要为新组织打开管理进程，而 `openManagement` 要求组织已在配置中，所以只能在拓扑提交之后进行。任何一步失败，都会留下已提交但只写了一部分配置的组织。延迟写入在提交前把种子放到磁盘，首次启动或首次打开设置时，在同一个 sqlite 事务里消费。拓扑提交因此仍是单步，所以采用延迟写入。延迟写入的安全条件见「种子消费」。

## 数据形状

```ts
type InstanceId = string // 与现有规则相同：/^[a-z][a-z0-9-]{0,47}$/

// 用户输入。仓库映射和文本替换都是 from→to 表，不为「仓库」单设特殊字段。
interface CopyRequest {
	requestId: string                     // 页面生成的 UUID，用于响应丢失后对账
	source: InstanceId                    // 被复制子树的顶层组织，不能是 root
	parent: InstanceId                    // 新子树挂到哪个组织下，默认与源相同
	includeDescendants: boolean           // 默认 true
	names: Record<InstanceId, string>     // 源 id → 新名称，每个被复制的组织都必须给出，且全局唯一
	repositories: Record<string, string>  // 源子树中出现的每个 GitHub 仓库 → 新仓库，必须全部填写
	replacements: Array<{ from: string; to: string }> // 区分大小写的精确替换
	excludedHits?: string[]               // 预览中被用户取消的命中 id
}

// 服务端根据 CopyRequest 和源组织当前状态计算，预览和提交使用同一函数。
interface CopyPlan {
	digest: string                        // 覆盖下列全部内容及源节点、各配置版本号和技能目录摘要
	units: CopyUnit[]                     // 父在前、子在后
	hits: ReplacementHit[]                // 每一处将被替换的文本
	untouched: ReplacementHit[]           // 出现但不替换的位置：技能文件、policy 规则
	warnings: CopyWarning[]               // 自定义工作区、源组织暂停、飞书已关闭等
	followUps: FollowUp[]                 // 复制后待办
}

interface CopyUnit {
	sourceId: InstanceId
	parentRef: { kind: 'external'; id: InstanceId } | { kind: 'copied'; sourceId: InstanceId }
	node: CopiedNode                      // 节点允许字段的子集，见上表
	seed: CopySeedBody | null             // 源组织从未初始化 Settings 时为 null，走现有节点初始化
	skillsDigest: string
}

interface CopySeedBody {
	settings: unknown                     // 已通过 SettingsSchema，已移除 cli、身份和目录
	prompts: unknown                      // 已应用文本替换，已按目标长度上限通过 Prompts.validate
	promptBaselines: Record<string, string>
	machine: unknown                      // 源组织当前机器设置
}

// 写在 instances/<newId>/state/copy-seed.json，权限 0600。
interface CopySeed extends CopySeedBody {
	version: 1
	requestId: string
	instanceId: InstanceId
	digest: string                        // 本份种子正文的摘要
	origin: { sourceId: InstanceId; settingsRevision: number; promptsRevision: number; machineRevision: number }
}

type FollowUp =
	| { kind: 'connect-github'; instanceId: InstanceId; repository: string }
	| { kind: 'enable-github'; instanceId: InstanceId }
	| { kind: 'select-parent-repository'; instanceId: InstanceId; parentId: InstanceId; repository: string }
```

复制出的每个节点增加一个可选字段 `origin: { kind: 'copy'; requestId; sourceId }`。它需要四处改动，否则会被静默丢弃或阻止保存。

1. 加入 `control.mjs:12` 的允许字段表。
2. 在 `normalizeNodes` 中显式输出（`control.mjs:274-278` 逐字段重建节点）。
3. 加入页面草稿导入的允许字段表（`composition.js:1196`）。
4. 加入 `organizationDirectory` 的输出（`control.mjs:340`），供页面显示「复制自研发部」。

`origin` 不进入 `runtimeConfig`，不参与执行，修改它不会重启组织。

## 接口

1. `POST /jarvis/api/system/copy-plan`，请求体为 `CopyRequest`。只读，需要认证和 CSRF。返回 `CopyPlan`。源组织停止时，读取会经 `manager.management` 打开临时管理进程，与现有离线设置页相同。
2. 新增内部管理读取 `copy-source`。现有 `GET settings` 只返回各分块版本号，不含 `paused` 和全局版本号（`src/app/views/settings.ts:24-42`）。`copy-source` 一次返回当前 Settings 版本全文和版本号、当前 Prompts、内置基线和机器设置。它只供复制使用，不对页面开放。
3. `PUT /jarvis/api/system`，请求体为 `{ revision, copy: CopyRequest & { planDigest } }`。这是现有保存接口的第三种模式，与 `nodes` 和 `update` 并列，共用 `this.saving` 锁和 CAS。服务端重新计算计划，`digest` 不同时返回 409「源组织在预览后已修改，请重新预览」。成功返回 `saved: { effect: 'added-stopped', units: [{ sourceId, newId }], followUps }`。
4. 响应丢失时，页面不重发请求。重发会因 `revision` 已变而得到 409。页面重新读取拓扑，查找 `origin.requestId` 等于本次请求的节点，据此恢复结果。服务端因此不需要请求去重表。

## 复制提交流程

以下步骤都在 `this.saving` 锁内执行。

1. 计算 `CopyPlan`，核对 `planDigest`、`revision`，并按「组织名称唯一」检查每个新名称。服务端已有 60 个组织上限（`control.mjs:245`），复制沿用该检查，页面在预览时提前提示。
2. 对每个单元执行与种子消费完全相同的校验函数 `validateSeed`：`SettingsSchema.parse`，以种子自带的机器设置作长度上限执行 `Prompts.validate`，检查占位符和覆盖分段。Settings 中的 `eval.model` 和 `executor.model` 与节点模型一起交给现有模型校验（`control.mjs:485`）。
3. 为每个单元生成新 id，用 `Store.ensureDirectory` 创建 `instances/<newId>/state`。在 Windows 上，这一步会为目录设置仅所有者可访问的权限。目录若已存在，`Store.ensureDirectory` 会跳过权限设置（`src/app/store.ts:59-69`），所以不能用普通的 `mkdir`。
4. 写入 `workspaces/<newId>/.dsh/skills/`，以及权限 0600 的 `instances/<newId>/state/copy-seed.json`。两者都先写临时路径，再改名到位。
5. 执行现有新增组织的完整校验：`normalizeNodes`、身份检查、`checkExecution`、`capabilities.assertUnrelated`。新组织没有 sqlite，`checkExecution` 会以新工作区为 cwd 重新扫描技能目录（`control.mjs:373, 491`），第 4 步已放好的技能因此按真实目录校验。
6. 放宽状态目录检查（`control.mjs:550-551`）。原规则要求目录为空，新规则也接受「只含一份 `copy-seed.json`，且其 `instanceId` 与 `requestId` 都与本次提交一致」。
7. 原子写入 `system-config.json`，`revision + 1`。随后走现有 `onlyAddsChildren` 热新增路径。该路径接受新组织的上级也是新组织（`manager.mjs:154-164`），运行中的组织不受影响。新组织为 `stopped`。
8. 孤儿清理在宿主启动时和每次复制前执行，删除满足以下全部条件的 `instances/<id>` 及对应工作区：
	- `id` 不在 `nodes`、`identities` 和 `retiredParents` 中；
	- 目录中只有 `copy-seed.json`。
	不满足条件的目录一律不动。被删除后可能恢复的组织仍在 `identities` 中，因此它的种子不会被清理。

## 种子消费

在 `original-runtime.ts` 的 `initialize` 中进行。业务启动和仅管理的打开都会运行它（`src/app/runtime.ts:257`）。

1. 读取 `copy-seed.json`，核对 `instanceId` 和 `digest`。
2. 在 `initializeOriginalConfiguration` 的同一个 `store.atomic` 内：
	- 检查 KV 标记 `copy-seed:applied:<requestId>`。标记已存在时，跳到第 3 步。
	- Settings 尚无版本时，以种子作为 `initialSettings` 写入第 1 版，并补上新身份、`policy.sources.jarvis.allowed` 和 `executor.directory`。
	- 写入机器设置和 Prompts 内置基线，然后以基础版本 0 保存 Prompts 第 1 版。
	- 写入标记 `copy-seed:applied:<requestId>`，内容包括种子摘要和来源组织。
	- Settings 已有版本但没有标记时，不写入任何内容，转入第 4 步。这种情况说明 Settings 由其他途径创建，例如旧版本程序先打开过该组织。
3. 标记与种子摘要一致时，把文件改名为 `copy-seed.applied.json`。
4. 失败处理。以下情况都视为种子失败：校验不通过、标记与摘要不一致、出现第 2 步最后一种情况。
	- 把种子改名为 `copy-seed.failed.json`，写入失败原因。
	- 不抛出构造错误。抛出会让业务启动和设置页都无法打开（`original-runtime.ts:396-397`），用户将无从修复。
	- 组织以默认配置完成初始化，可以打开设置页。
	- `copy-seed.failed.json` 存在时，拒绝业务启动，提示「复制配置未生效」。
	- 页面提供「重新应用复制配置」：再次执行 `validateSeed`，然后通过正常的 Settings、Prompts 和机器设置保存入口，带 CAS 写入新版本。
	- 页面也提供「放弃复制配置并使用当前设置」，用户确认后删除失败文件，允许启动。
5. 版本来源。`SettingsOrigin` 增加 `'copy'`（`src/policy.ts:110`），首次写入的 Settings、Prompts 和机器设置都记为 `'copy'`。历史页显示「复制自 <源组织名>」。

## 组织名称唯一

用户 2026-12-10 确认组织名称需要唯一。本规格将其定为全系统规则，不只用于复制。

- **范围。** 所有非 Worker 组织，包括 root「集团中枢」。名称在全系统范围内唯一，不再只限同一上级。
- **比较方式。** 去掉首尾空白，做 Unicode NFKC 归一化，英文字母不区分大小写。例如「TTJF-研发部」与「ttjf-研发部 」视为重名。
- **服务端检查。** 在 `normalizeNodes` 之后增加 `assertUniqueNames(previousNodes, nextNodes)`。新增的组织，以及名称发生变化的组织，不得与任何其他组织重名，否则返回 409「组织名称「X」已被「路径」使用」。适用于新增、改名、完整保存和复制。移动不改名称，不受影响。
- **旧数据。** 加载配置时不检查，避免已有重名的宿主无法启动。已存在的重名不阻止无关保存。用户把其中一个改成唯一名称即可消除。2026-12-10 只读核对本机 4318 的 8 个组织，没有重名。
- **页面检查。** `composition.js:1533` 的同级检查改为与服务端一致的全局检查，错误提示写明冲突组织的路径。

复制时的命名方式：

1. 顶层组织的名称由用户填写。
2. 对话框提供「下级名称前缀」。第一条文本替换存在时，默认值为其替换结果加「-」，例如「TTJF-」。没有文本替换时，默认值为顶层名称加「-」。
3. 每个下级的默认名称为前缀加源名称，例如「TTJF-研发部」「TTJF-质量审核部」。源名称不应用文本替换，以免与前缀重复。
4. 预览以表格列出全部新名称，每行可单独修改。与现有组织重名或新组织之间互相重名时，该行标红并显示冲突组织的路径，此时不能提交。
5. 页面把最终名称全部放进 `names` 发给服务端。前缀只是页面上的输入辅助，服务端不感知。
6. 名称长度沿用页面现有的 40 字符上限。加前缀后超长时，该行标红，要求用户缩短。

## 文本替换

- 替换只作用于节点的职责和能力标签，Settings 的 `executor.prepare`，以及 Prompts 的团队分段和覆盖文本。
- 技能文件、`policy.rules`、Prompts 的 `skills` 键和 `overrides[].base` 不替换。技能文件中的 SuperJarvis 可能指平台，全文替换会改错含义。预览以「未替换」列出技能文件和规则中的出现位置，用户复制后可自行修改。
- 仓库映射的每一行自动成为一条文本替换，用户无需重复填写。
- 预览按组织和字段分组，展示每处命中的前后文，用户可取消单处命中。取消的命中 id 随提交一起发送，并计入 `digest`。
- 替换区分大小写，按字面匹配，不支持正则。`superjarvis-team-rollout` 这类小写标记因此不会被 `SuperJarvis` 误中。
- 替换后的 Prompts 必须通过第 2 步的 `validateSeed`。替换删掉了占位符或使文本超长时，预览直接报错并指出位置。

## 复制后待办

源子树中每个出现过的 GitHub 仓库都必须在 `repositories` 中给出新仓库，缺一项时无法预览。研发管理部只有一项。提交成功后，对话框按顺序执行待办：

1. **`connect-github`。** 调用现有 GitHub 连接流程。在 macOS 上只能复用本机 CLI。Token 方式只在 Windows 上可用（`src/app/github-connection.ts:189`）。连接流程校验账号和仓库权限，但不改变 `enabled`（`github-connection.ts:359-360`）。凭据从不复制。
2. **`enable-github`。** 连接成功后，调用 `PUT settings/source:github`，带 CAS 把 `enabled` 改为 `true`。上级仓库选择要求上级来源已开启并已有 `cli`（`jarvis/process-runtime/parent-repository.mjs:258-261`），所以这一步必须在第 3 步之前完成。
3. **`select-parent-repository`。** 对每个子组织调用现有 `PUT /api/system/instances/<id>/superagent/parent-repository`，提交由服务端重新拉取。
4. **启动。** 可选「启动全部新组织」，调用现有批量启动。

源组织选择的上级仓库可能属于子树之外的组织。这时新组织以新的直属上级为准。新上级有 GitHub 来源时使用其仓库，没有时不选择，并在预览中提示。

对话框中途关闭时，复制结果仍然有效。组织页根据实际状态显示「复制后待办」，判断依据是连接记录是否存在、GitHub 来源是否已开启、上级仓库是否已选择，不读取保存的标志位。重复执行任何待办都会收敛到同一结果。

## 快速移动

移动的门禁、冻结和回滚保持 #12 的实现。本次只改入口和反馈。

1. **入口。** 组织目录栏的组织菜单和组织页标题区增加「移动到…」。点开后显示组织树选择器，排除自身、自身下级和 Worker 节点。确认页写明原路径、新路径和随同移动的下级数量。提交仍调用 `PUT /jarvis/api/system` 的 `update.changes.parent`。复制对话框的「挂到哪个组织下」使用同一个选择器。
2. **阻塞反馈。** 409 响应在原 `message` 之外增加完整的 `blockers` 列表，不截断。阻塞来源有四种，形状不同：工单活动、原生执行、前台对话，以及 `topology.prepare` 返回的阻塞（`manager.mjs:422-432`）。统一为 `{ kind, instanceId?, organization?, ticketId?, title, status }`。`topologyBlocked` 只在存在阻塞时抛出，增加字段不改变放行条件。需要在三处透传：`control.mjs:584` 的错误重包装、`jarvis/dsh/index.mjs:260` 的错误响应、`jarvis/public/identity.js:18` 的客户端错误对象。
3. **页面展示。** 对话框按组织列出阻塞项。有 `ticketId` 的项可跳转到对应工单的任务动态。处理完后点「重试」，草稿保留。
4. **原下拉框保留。** 「组织信息」页签的直属上级下拉框继续可用，两处入口调用同一保存函数。

## 不做的事

- **空闲后自动移动。** 等待人工的工单可能挂几天。自动移动需要新的持久排队状态机，还要处理排队期间配置被改的情况，收益不抵成本。
- **一键取消阻塞再移动。** 会丢弃进行中的工作，违反 #12「不冻结或停止这批旧工作」的约束。
- **拖拽移动。** 拓扑图上拖拽容易误触，每次都要再弹确认框，并不比「移动到…」快。用户 2026-12-10 确认不做。
- **复制到已有组织之上。** 例如把研发管理部的配置覆盖到「TTJF项目开发」。覆盖会与目标组织的历史版本和进行中工单冲突，需要另一套语义。
- **复制 root。** root 承载集团身份和日常对话，复制没有意义。
- **模板和跨宿主导入导出。** 见方案比较。

## 不变项与禁止副作用

- 源子树的节点、Settings、Prompts、机器设置、技能文件、工单、会话和日志逐字节不变。验证时比对复制前后的文件摘要和 sqlite 行。
- 复制期间源组织不停机、不冻结、不排队，正在执行的工单不受影响。源组织停止时，复制只会为读取打开临时管理进程，不会启动业务进程。
- 运行中的其他组织不重启。新组织只在用户点击启动后运行。
- 凭据不进入种子、预览响应、页面存储或日志。
- 移动门禁的所有检查保持不变。新增的结构化 `blockers` 只增加信息，不改变放行条件。

## 故障与恢复

| 场景 | 预期 |
|---|---|
| 预览后源组织配置被修改 | 提交返回 409，要求重新预览。 |
| 两个复制或「复制 + 其他保存」同时提交 | 共用保存锁和 CAS，后到的返回 409。 |
| 目标上级有未完成的 Worker 设置应用，或正在重启、重配 | 沿用现有检查返回 409（`control.mjs:562`，`manager.mjs:320-321, 1036`），页面提示稍后重试。 |
| 复制后超过 60 个组织 | 预览提示，提交返回 400，沿用 `control.mjs:245`。 |
| 新名称与现有组织重名，或新名称之间重名 | 预览标红该行，提交返回 409 并指出冲突组织的路径。 |
| 预览后、提交前有人新建了同名组织 | 该保存使 `revision` 改变，复制提交得到 CAS 409。重新预览时显示重名。 |
| 替换后的 Prompts 校验不通过 | 预览报错并指出组织、字段和位置，无法提交。 |
| 种子中的模型不可用 | 第 2 步模型校验失败，无法提交。 |
| 第 3 或第 4 步写盘失败 | 尚未提交配置。删除本次已写的临时文件，返回错误。残留由孤儿清理处理。 |
| 第 5 步校验失败 | 同上。错误指出组织和字段，例如技能不存在。 |
| 第 7 步配置写入失败 | 现有原子写入保证配置不变。种子和技能成为孤儿，由孤儿清理处理。 |
| 第 7 步写入成功但响应丢失 | 页面重新读取拓扑，按 `origin.requestId` 找回结果。 |
| 种子已在 sqlite 生效、改名前进程退出 | 下次初始化发现标记与摘要一致，只改名。 |
| 旧版本程序先打开了新组织，Settings 已存在但没有标记 | 种子转为失败文件，拒绝业务启动，页面提供重新应用或放弃。 |
| 产品升级后种子不再通过校验 | 同上。 |
| 新组织未启动就被删除 | 走现有删除路径，`retiredParents` 照常记录。种子因 id 仍在 `identities` 中而保留，恢复后照常消费。 |
| GitHub 连接失败 | 复制结果保留，GitHub 来源保持关闭。待办中显示失败原因和重试入口。 |
| 开启 GitHub 来源失败或版本冲突 | 待办中显示原因，重试时重新读取版本号。上级仓库选择保持未执行。 |
| 连接耗时超过临时管理进程的 15 秒空闲关闭 | 尚未验证（`manager.mjs:1084-1097`）。PR-3 必须在停止状态的组织上实测，失败时修复空闲关闭条件，不能缩短连接校验。 |
| 宿主在复制过程中重启 | 第 7 步之前的残留由孤儿清理处理，之后的结果完整可用。 |
| 移动遇到阻塞 | 409 带完整结构化列表，草稿保留，处理后重试。 |

## 交付计划

落地顺序为 PR-0、PR-1、PR-2、PR-5、PR-3。依赖关系如下：

```mermaid
flowchart LR
	PR0["PR-0 组织名称全局唯一"] --> PR1["PR-1 复制计划 只读"]
	PR1 --> PR2["PR-2 复制提交与种子"]
	PR5["PR-5 移动入口与阻塞列表"] --> PR3["PR-3 复制对话框与待办"]
	PR2 --> PR3
```

PR-0 和 PR-5 都从主干分出，彼此独立。PR-5 与 PR-0、PR-1、PR-2 并行。PR-3 和 PR-5 改变交互，合并前需用户评审。核心架构和自我修改相关的改动按治理要求由未参与实现的评审者独立核对。部署到 4318 需用户另行授权。

### PR-0 组织名称全局唯一

- [ ] 依赖：无。
- [ ] 文件：`jarvis/process-runtime/control.mjs`（新增 `assertUniqueNames`，在 `save()` 中调用）和 `jarvis/public/composition.js:1533`。
- [ ] 改动：见「组织名称唯一」。
- [ ] 结果：在不同上级下新建或改名为已有名称时，页面和服务端都拒绝，提示冲突组织的路径。已有重名的旧配置照常加载，无关保存不受影响。
- [ ] 测试：在 `control.test.mjs` 和 `scoped-save.test.mjs` 中覆盖以下情况：跨上级重名被拒；大小写、首尾空白和全角半角差异视为重名；改名为唯一名称通过；含历史重名的配置能加载，修改其他组织模型的保存通过；移动不触发名称检查。在 `composition-settings.test.mjs` 中断言全局检查和提示文案。
- [ ] 实测：在隔离宿主上用真实浏览器，在另一个上级下新建同名组织，确认被拒。
- [ ] 性能：不适用，60 个组织以内的名称比较开销可忽略。

### PR-1 复制计划，只读

- [ ] 依赖：PR-0。
- [ ] 文件：新增 `jarvis/process-runtime/organization-copy.mjs`。修改 `control.mjs`、`jarvis/dsh/index.mjs` 的路由。在原 Runtime 的管理接口中新增 `copy-source` 读取。新增共享的 `validateSeed`，供 PR-2 的提交和消费复用。
- [ ] 改动：`buildCopyPlan(request, sourceState) → CopyPlan`，纯函数，完成子树遍历、名称检查、仓库映射、文本替换、命中列表、提示、种子校验和 `digest`。名称检查复用 PR-0 的比较函数。
- [ ] 结果：以 `SuperJarvis → TTJF` 和前缀「TTJF-」生成的名称调用 `copy-plan`，得到 6 个单元、节点文字 4 处和 Prompts 2 处命中、技能文件的未替换列表，以及 `connect-github`、`enable-github`、`select-parent-repository` 各 1 条。15 处 `superjarvis-team-rollout` 标记不出现在命中中。
- [ ] 单元测试：以研发管理部状态的脱敏副本为夹具，断言上述数量。另测以下情况：`names` 缺少某个单元被拒；新名称与现有组织或彼此重名被拒；缺少仓库映射被拒；自定义工作区给出提示；源组织从未初始化时 `seed` 为 `null`；取消单处命中会改变 `digest`；替换删掉占位符时预览报错；源组织的 `promptMaxChars` 高于默认值时，种子仍通过校验。
- [ ] 实测：在隔离宿主上，对一份 4318 状态目录的冷备份调用接口。确认响应不含凭据，源目录摘要不变。
- [ ] 性能：指标为 `copy-plan` 的耗时。探针为在隔离宿主上对 6 个组织的子树连续调用 20 次，分别在源组织运行和停止两种状态下测量。没有主干基线，以首次测量为基线。p95 超过 2 秒即视为失败。

### PR-2 复制提交与种子消费

- [ ] 依赖：PR-1。
- [ ] 文件：`control.mjs`，包括 `copy` 模式、状态目录检查、孤儿清理和 `origin` 字段。`composition.js` 的草稿导入允许字段表。`src/process-runtime/original-runtime.ts` 和 `original-config.ts` 的种子消费。`src/policy.ts` 的 `SettingsOrigin`，以及历史页标签。`manager.mjs` 仅在热新增路径确有需要时修改。
- [ ] 改动：按「复制提交流程」和「种子消费」实现。
- [ ] 结果：提交后新增 6 个停止状态的组织。启动后，新组织的 Settings 与源一致，只有 `cli`、身份、目录、仓库、`paused` 和各来源的 `enabled` 不同。Prompts 与源一致，只有替换处不同。机器设置一致。技能目录摘要相同。历史页显示「复制自」。
- [ ] 单元测试：新增 `jarvis/process-runtime/organization-copy.test.mjs`。在第 3、4、7 步和种子消费的每个写入点注入失败和进程退出。覆盖：并发 CAS；孤儿清理跳过 `identities` 和 `retiredParents`；无标记的已有 Settings 转为失败文件；失败文件阻止业务启动但允许打开设置；「重新应用」和「放弃」两条路径。断言源状态逐字节不变。在 Windows 上断言新状态目录具有仅所有者权限。
- [ ] 实测：新增 `jarvis/organization-copy.e2e.test.mjs`，链路为真实 HTTP、SystemControl、原子文件、启动新组织、读取 Settings 和 Prompts、Router 候选。验证管理部复制品的 Router 列出 5 个下级。
- [ ] 回归：`reparent.test.mjs`、`control.test.mjs`、`scoped-save.test.mjs`、`composition-settings.test.mjs` 以及新增组织相关专项全部通过。
- [ ] 性能：指标为提交耗时，从请求到响应。探针与 PR-1 相同。p95 超过 3 秒即视为失败。

### PR-5 移动入口与结构化阻塞

- [ ] 依赖：无。
- [ ] 文件：`manager.mjs` 的 `topologyBlocked` 及四种阻塞来源；`control.mjs:584` 的错误重包装；`jarvis/dsh/index.mjs:260` 的错误响应；`jarvis/public/identity.js:18`；`jarvis/public/composition.js`，包括组织树选择器、「移动到…」入口和阻塞列表。
- [ ] 改动：见「快速移动」。选择器写成可复用组件，供 PR-3 使用。
- [ ] 结果：从组织菜单发起移动，三次点击内完成。有阻塞时显示完整列表，有工单的项可跳转，草稿保留。
- [ ] 测试：在 `reparent.test.mjs` 中断言 13 项以上的阻塞完整返回，四种来源都有 `kind`，放行条件不变。在 `composition-settings.test.mjs` 中断言选择器排除自身和下级，并断言阻塞列表的渲染和重试。
- [ ] 实测：在隔离宿主上用真实浏览器做一次空闲移动，以及一次被等待人工工单阻塞的移动。
- [ ] 性能：不适用，交互不新增后台请求。

### PR-3 复制对话框与复制后待办

- [ ] 依赖：PR-2、PR-5。
- [ ] 文件：`jarvis/public/composition.js`，可能新增 `jarvis/public/organization-copy.js`。若停止状态的组织连接 GitHub 时被空闲关闭打断，同时修改 `manager.mjs` 的空闲关闭条件。
- [ ] 改动：组织菜单增加「复制…」。对话框分四步：填写顶层名称、下级名称前缀、上级、仓库映射和文本替换；查看名称表、预览和命中；确认提交；按顺序执行复制后待办。组织页显示由实际状态得出的「复制后待办」。
- [ ] 结果：用户从研发管理部出发，填写新名称、新仓库和一条「SuperJarvis → 新项目名」替换，在一个对话框内得到可运行的新研发组织。
- [ ] 测试：在 `composition-settings.test.mjs` 中断言前缀默认值、名称表逐行修改、重名和超长标红并禁止提交、预览渲染、取消命中、409 后重新预览、关闭对话框后的待办显示、待办顺序为先开启来源再选上级仓库。
- [ ] 实测：完成下节「实测场景」，并在停止状态的新组织上实测 GitHub 连接不会被 15 秒空闲关闭打断。

## 实测场景

这是 L4 验收的通过条件，由未参与实现的验收者执行。

1. 准备隔离宿主，数据取自 4318 状态目录的冷备份。不在 4318 上执行写操作。
2. 在页面上复制「superjarvis-研发管理部」。新名称为「TTJF-研发管理部」，下级名称前缀为「TTJF-」，仓库映射为 `zhangjunjesse/dsh-superagent-prototype → zhangjunjesse/TTJF`，文本替换为 `SuperJarvis → TTJF`。
3. 通过条件：
	- 新增 6 个组织，层级与源相同，名称分别为「TTJF-研发管理部」及「TTJF-测试验收部」等 5 个下级，全系统无重名。
	- 源子树的文件摘要和 sqlite 行与复制前一致。
	- 新管理部通过现有流程以本机 CLI 连接 GitHub 成功，GitHub 来源已开启。新研发部选中 `zhangjunjesse/TTJF` 作为上级仓库。
	- 启动全部新组织后，向集团发送一条只读任务，例如「列出 TTJF 仓库 README 的标题」。任务经新管理部派给新研发部，后者通过 `read_project_repository` 读到 TTJF 的内容。
4. 记录执行者、版本、命令、日志位置，以及所有失败和重试。

## 用户决定

2026-12-10 用户确认：

- 组织名称需要唯一。本规格定为全系统唯一，见「组织名称唯一」。
- 文本替换默认勾选全部命中，用户可逐处取消。
- 不做拓扑图拖拽移动。

## 待确认

1. 复制出新研发组织后，「TTJF项目开发」保留还是删除。本规格不自动处理它。它的名称与新组织不冲突，不影响复制。

## 账本更新

实现时同步更新以下账本：

- 在 `docs/governance/capability-matrix.md` 增加「组织复制」「移动入口」和「组织名称全局唯一」三项，按实际证据定级。
- 在 `GLOSSARY.md` 或 `docs/001-domain.md` 记录「组织名称全系统唯一」这条业务规则。
- 在 `docs/governance/known-limitations.md` 登记「不支持模板和跨宿主复制」和「macOS 上 GitHub 连接只能复用本机 CLI」。
- 另开工单登记「TTJF项目开发的 GitHub `cli` 指向 Windows 路径」。

## 评审记录

2026-12-10 由未参与设计的评审者对照代码核对初稿，提出 4 项阻断问题，均已在本版处理：

- 连接 GitHub 不会开启来源，导致上级仓库选择必然失败。本版新增 `enable-github` 待办。
- 种子消费失败会让组织既不能启动也不能打开设置。本版增加 `validateSeed` 预检和失败文件。
- 只凭「Settings 已有版本」无法区分已消费和从未消费的种子。本版改用 sqlite 标记。
- 预建状态目录会跳过 Windows 私有权限设置。本版改用 `Store.ensureDirectory`。

评审同时指出初稿「60 个上限只在页面检查」有误，服务端已有该检查，本版已更正。补充的复制范围、故障行和 PR-5 文件清单也已并入。

## 实现与验证记录（2026-12-10 · feat/organization-copy-move）

- PR-0（`d51a2b2`）：服务端与前端全局组织名称唯一性（NFKC + 小写折叠 + 旧配置兼容 + 无关移动放行）。
- PR-1（`ba1113e`）：`GET /jarvis/api/system/:id/copy-context`、`POST /jarvis/api/system/copy-plan`、共享 `copy-seed` 校验器与外网 404 屏蔽 `copy-source`。
- PR-2（`9a54b82`）：原子子树复制提交（`origin` 追溯、私有权限与 `0o600` 种子文件、`.dsh/skills` 原字节复制、孤儿种子安全清理）、SQLite 幂等消费、`copy-seed.failed.json` 启动守卫与离线 `reapply`/`discard`、`copy` 历史标签及「复制自」。
- PR-5（`1f10975`）：`manager.mjs`、`control.mjs`、`dsh/index.mjs`、`identity.js` 与 `composition.js` 全量结构化阻塞透传、可复用组织树选择器、目录/列表/编辑器「移动到…」入口与分组阻塞跳转。
- PR-3（`8811c7e`）：`manager.mjs` `idleManagement` 连接期防误关、`organization-copy.js` 四步复制向导、失联按 `origin.requestId` 自动衔接、按依赖顺序引导 `connect-github -> enable-github -> select-parent-repository`、批量启动与失败种子恢复横幅。
- 冷备份隔离性能与端到端核验见 `.artifacts/organization-copy-verify/REPORT.md`（6 个组织 / 172 个技能文件冷备份实测：`copy-plan` p95 在停止/运行态分别为 68.95ms / 63.32ms，原子提交耗时 312.43ms，活体 `.artifacts/jarvis-dsh/` 哈希未变且 4318 尚未部署）。上节「实测场景」中的真实 Chrome + 外部模型工单端到端链路仍为待完成 L4 验收项。
