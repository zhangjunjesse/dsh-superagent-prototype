# 原始需求追踪

> 公开版用一组示例编号关联同一工单、事项和项目。内部评审链接、本机目录及操作记录中的个人标识已移除。原始证据留在本机。

以[用户确认的项目目标](../../AGENTS.md)和对应工单为依据。本表先登记 RSI，其他项目需求在涉及时逐项关联，不得因未在本表列出而失效。每条保留来源、原始范围、必要环节、验收证据和未完成项。变更须保留旧范围、用户决定及日期。

| 编号 | 原始要求 | 达成依据 |
|---|---|---|
| RSI-1 | 从自身开发记录或用户指定场景观测、发现问题、决定改进方向 | 两类来源分别留存原始观测、选题理由、无需修改的对照 |
| RSI-2 | 组织研发，为自身仓库开发功能、修复问题、测试并处理失败 | 实际授权、工单、源码差异、测试、拒绝反馈、修订及停止依据 |
| RSI-3 | 在获授权的隔离实例发布、自我更新、验证并可回退 | 运行版本、状态继承、复验、故障恢复及实际效果 |
| RSI-4 | 新版持续迭代并改进进化机制本身 | 跨版本接管、下一轮决策和同条件能力对比 |
| Wave 11 | 用户要求在部门时间轴上直接查看各轮输出物。原图只能查看阶段和事件。首次复审核对十项，再次复审核对四项 P1 和 P2 第 1、3、4 项。 | 按委派关系查找各级工单，只列出已登记并核对归属、路径和文件状态的输出物。委派记录只能补标题。图中默认只放图标，支持清单、预览、切换和下载。文件内容在预览和下载时核验。批量查询、扫描限制和刷新行为见[验收记录](acceptance-criteria.md)。待实机核对布局和键盘操作，未发布。 |

每个 Goal 引用需求编号或原工单，写明当前缺口、将新增什么、证据和余项。未达到的环节转入[能力矩阵](capability-matrix.md)和后续任务。保留用户确认的完整功能、架构、质量和授权要求，AI 不得因难度或预算自行调整。

## 第十八轮目标与交付口径

RSI-2 已有固定研发工单的初稿、登记和原测试。RSI-3 需要证明同一交付可经独立选择，进入实际安装、重启和撤回，并分别给出工单身份、归档、安装、度量和对话证据。原工单研发授权、当前暂存选件和隔离执行决定分别核对。组合验收须将同一工单、指派、源与候选摘要追至同一次安装。后续仍需验证产品自行发起下一轮、处理授权变化、连续接管及按统一条件衡量改善。

## 2026-12-10 SuperJarvis Web UI/UX 与性能优化目标收口

- **原始需求**：重做 SuperJarvis Web 界面（`jarvis/public/` 及 macOS/DSH 全屏入口），采用统一浅色视觉体系，默认全屏打开 `/jarvis/`（保留返回 DSH 原生页签 `/` 入口），解决轮询卡顿与操作路径深的问题，补齐子部门安全移除入口与 `root.model` 同步，且严格保留既有 Settings/Prompts/Sources/Worker 能力门禁、CAS 冲突对比与审计机制。
- **已交付能力**：PR-1（可见性绑定、`?view=topology` 稳态轮询、15s 任务节流、`rAF` Read/Write 合批与局部更新）、PR-2（统一 `56px` 顶栏与分节导航、统一浅色设计系统与零 `backdrop-filter`、`#jarvis-fullscreen` 默认入口及 standalone `/` 跳转）、PR-3（持久化组织目录栏与筛选、拓扑/列表视图切换、行内/确认式批量启停、折叠底层技术字段与 4 项上线前自检直达）、PR-4（`SystemControl.syncRootModel` 与 `PUT /jarvis/api/model` 联动、非 `root` 子部门移除工作流与阻断/409 处理）、PR-5（宽屏经营概览抽屉与 KPI 强调、运行日志快捷筛选胶囊与 250ms 搜索防抖）。
- **验证证据**：见 [.artifacts/ui-redesign-acceptance/REPORT.md](../../.artifacts/ui-redesign-acceptance/REPORT.md) 与 [metrics.json](../../.artifacts/ui-redesign-acceptance/metrics.json)；`pnpm typecheck && pnpm build` 退出码 `0`；Batch A/B/C 合计 `375 / 381` 通过（仅 `6` 项既有基线失败，无新增回归）；Headless Chrome 150 在 `http://127.0.0.1:4318` 完成 1440px/760px/DSH 内嵌实测及 25 秒稳态 `0 management-open` 验证。
- **剩余差距与等级**：本次只读联测未在活体 9 组织上执行真实写删操作及真实模型问答轮次；写入链路由隔离自动测试验证，整体 UI/后端功能达隔离测试 + 活体只读联测水平，尚未运行全仓 `pnpm check`。

## 2026-12-12 对话上下文标签（Context Tags）验收与审查收口（已重启本地 4318 生效，仅只读冒烟）

- **原始需求**：在 SuperJarvis 日常对话页落地「上下文标签（Context Tags）」能力（固定锚点展开/收起、`#` 唤出标签库弹窗、分类与自定义标签 CRUD、直属组织实例 `org:` 标签同步及停止态一键启动、消息附带上下文预览与保持开关、SQLite + CAS 版本并发控制、气泡已附带上下文可展开抽屉、不污染 `request.quote` 原始用户输入），并在 `exit code 137` 中断后完成 17 项定向回归、无头 Chrome CDP+CSP 验收、独立只读审查及问题闭环。
- **已交付能力**：
  - 后端与存储：`jarvis/context-tags.mjs`（校验、限额、组织目录同步与同步/异步快照解析、`sameContextTagIds` 严格数组比对）、`jarvis/store.mjs`、`jarvis/server.mjs`（同步 `prepareTurn` 单飞并发锁、`2 MiB` 上下文标签请求体上限、RSI 空数组放行）、`jarvis/model.mjs`、`jarvis/dsh/index.mjs`（静态资源白名单、登录+CSRF、`2 MiB` 上限）、`jarvis/dsh/prompts.mjs` 与 `jarvis/dsh/runtime.mjs`（仅在传入当前 `turn` 时注入系统提示词，不泄漏至配置预览/保存；重放冻结原快照；非空标签拦截 RSI）、`jarvis/dsh/gateway.mjs`（补强 RSI 纵深拦截）、`package.json`（补入 `jarvis/context-tags.mjs` 打包清单）。
  - 前端与样式：`jarvis/public/index.html`、`jarvis/public/context-tags.css`（空状态 `.is-empty` 垂直锚定消除展开下推偏移）、`jarvis/public/context-tags.js`（首屏未加载完禁止以 `revision: 0` 写入、CAS `409` 保存/重载中锁定关闭、重载失败保留报错、对端更新对比与「采用最新内容」/对端删除保留草稿提示、卡片嵌套按钮键盘隔离、`#` 光标位置触发与安全悬停卡片）、`jarvis/public/chat.js`（仅以当前草稿 `contextTagIds` 拦截新建 RSI、允许重生成既有无标签 RSI 轮次、400 失效标签触发刷新、outbox 恢复字段清洗）。
- **验证证据**：
  - 17 个定向测试文件（`JARVIS_DSH_PACKAGE` 指向 `.artifacts/dsh-runtime/lib/node_modules/@deepseek-ai/dsh`）：共 `195` 项，`192` 通过 / `1` 失败 / `2` 跳过；其中新增与扩充的上下文标签专项（`context-tags.test.mjs`、`context-tags-runtime.test.mjs`、`context-tags-ui.test.mjs`）共 `9/9` 全部通过；唯一失败项为既有跨平台限制 `jarvis/dsh/lifecycle-native.test.mjs:428`（macOS 无 `pwsh` 导致 `Start-Sleep -Seconds 12` 后台任务秒退），其余 `14/15` 项及另外 `16/17` 个文件均为 `0` 失败；`2` 项跳过为 macOS 跳过 Windows 凭据库与需 opt-in 配置的 `integration.test.mjs`。另在 `prompts.test.mjs`、`tool-catalog.test.mjs`、`lifecycle-native.test.mjs` 隔离复制清单补齐既有依赖 `reply-context.mjs`、`rsi-intake.mjs`、`rsi-evidence.mjs`。
  - `jarvis/chat-send-ui.test.mjs`：`44` 通过 / `4` 失败（维持既有提交 `c3315fd` 第 `158/174/188/209` 行 `existing research ...` WIP 红测，无新增回归）。
  - `npm pack --dry-run` 确认包含 `jarvis/context-tags.mjs`（`17.2kB`）；`pnpm typecheck && pnpm build` 退出码 `0`。
  - 真实无头 Chrome CDP + CSP 隔离实例验证（本机隔离验证目录）：`delta: { dx: 0, dy: 0 }, sameSpot: true`，`stoppedNoticeHidden: true`，`sjDotRunning: true`，`persistedConcTag: true`，`msgChips: 3`，`drawerVisible: true`，`dockCollapsedAfterSendToggle: true`，`actionsHeight: 34`，`cspViolations: []`，`BROWSER ERRORS: NONE`，5 张截图（`prod-rest.png`、`prod-dock-and-stopped.png`、`prod-library.png`、`prod-preview.png`、`prod-sent-and-collapsed.png`）逐张核对无遮挡与错位。
  - 独立只读审查子代理检出的 `3` 项 Blocker、`6` 项 Important 及部分 Minor 问题已全部修复并纳入上述自动化与浏览器复验。
  - 在线 `127.0.0.1:4318` 重启与只读冒烟（用户授权重启后执行）：经 `jarvis/dsh/macos-control.mjs restart` 重启完成，`/jarvis/api/health` 返回 `ready: true`、宿主机 `pid: 53793`；认证后只读检查 `GET /jarvis/api/state`（HTTP `200`，`contextTags: true`，既有 `35` 条对话轮次保留）、`GET /jarvis/api/context-tags`（HTTP `200`，`revision: 0`，`organizationsAvailable: true`，`3` 个分类 / `5` 个标签，含直属下级 `org:unit-example-00015`「superjarvis-研发管理部」与 `org:unit-example-00016`「TTJF-研发管理部」）、`GET /jarvis/context-tags.js`（HTTP `200`，`59626` 字节）、`GET /jarvis/context-tags.css`（HTTP `200`，`26828` 字节）、`GET /jarvis/`（HTTP `200`，已引用两项静态资源）及 `GET /jarvis/api/system?view=topology`（HTTP `200`，`revision: 140`，`root` 运行 `pid: 54007`、`phase: "running"`、`startup.state: "ready"`，12 个下级组织当前为 `phase: "stopped"`）。
- **剩余差距与等级**：已达隔离自动化测试 + 独立无头 Chrome CDP+CSP 隔离实例验收 + 本地 `4318` 重启与只读 API/资源冒烟级别；尚未在 `4318` 上执行真实外部大模型带标签写操作/多轮对话/组织启停与交办实测，未在在线 `4318` 页面执行交互点击验证，未运行全仓 `pnpm check`（含 `vitest run` 与 `pnpm check:rsi`），且 `lifecycle-native.test.mjs:428` 需在具备 `pwsh` 的 Windows 环境复核。

## 2026-12-13 工单制品链路去上限、错误区分与对话流按需折叠重构（已重启本地 4318 生效，仅只读冒烟）

- **原始需求**：排查 `JW-abc000000004` 报「当前组织的任务引擎未运行」且 14:00 汇总/请示通知未投递问题后，去掉无依据的 `20` 个制品数量硬上限（保留路径/哈希/权限/RSI 安全校验），将制品验证失败与引擎掉线区分开，并在对话流中改为跨轮次去重、默认收起按需展开的交付文件抽屉以保护用户注意力。
- **已交付能力**：
  - 去除无依据的 `20` 数量硬编码上限（保留全部路径隔离、`realpathSync.native` 防符号链接逃逸、`0o400` 不可变版本与 SHA-256 校验、前缀/工单绑定及 RSI 单文件 `rsi-metrics.mjs` 约束）：[executor.ts](../../src/app/tools/executor.ts)（移除 `orchestrator_report` 的 `.max(20)`）、[task-files.ts](../../src/process-runtime/task-files.ts)（移除重加载与 `register()` 的 `.max(20)`）、[organization-gateway.mjs](../../jarvis/dsh/organization-gateway.mjs)（移除 `rememberArtifacts` 的 `artifacts.length > 20` 拦截）。
  - 错误语义解耦与去重投影：[organization-gateway.mjs](../../jarvis/dsh/organization-gateway.mjs) 的 `get()` 拆分 IPC 调用异常（`unavailable()`）与投影/制品校验异常（`invalidProjection()`），伪造链接仍返回 `status: 'unavailable'`、`canSubmit: false` 且不覆盖既有缓存，但不再误报「当前组织的任务引擎未运行」；[gateway.mjs](../../jarvis/dsh/gateway.mjs) 的 `viewTurns()` 改为仅在引用同一 `workRef` 的最新一轮挂载 `artifacts`。
  - 对话流按需折叠抽屉：[chat.js](../../jarvis/public/chat.js) 与 [ui.css](../../jarvis/public/ui.css) 将平铺 `.task-artifact` 列表重构为默认折叠的 `<details class="task-artifacts-drawer">`（显示「交付文件 · 共 N 项」，保留 `.task-artifact` 与安全外链、`jarvis.taskFilesFor()` 全量兼容、`max-height` 内滚动及通知重绘下的展开/焦点保持），并按 `url` 在前端二次去重仅挂载至最新引用轮次。
- **验证证据**：
  - `pnpm typecheck && pnpm build`：退出码 `0`。
  - `pnpm vitest run tests/original-task-files.spec.ts tests/task-files-recovery.spec.ts`：`2` 个测试文件、`30/30` 项全部通过（含新增 25 个制品注册/重载回归，并确认越界路径仍抛错）。
  - 10 个定向 Node 测试文件（`organization-gateway.test.mjs`、`gateway.test.mjs`、`gateway-ui.test.mjs`、`task-visibility-ui.test.mjs`、`business-overview-ui.test.mjs`、`ui.test.mjs`、`context-tags-ui.test.mjs`、`task-visibility.test.mjs`、`artifact-http.test.mjs`、`artifact-verification.test.mjs`）：在 `TMPDIR=/private/tmp` 与 `JARVIS_DSH_PACKAGE` 指向 `.artifacts/dsh-runtime/lib/node_modules/@deepseek-ai/dsh` 下 **`138/138` 全部通过（`0` 失败、`0` 跳过）**，覆盖 55 个跨部门制品查询/同步/`question` 投递复核、`invalidProjection` 文案与缓存保护、`viewTurns` 跨轮次去重，以及 25 个制品默认收起抽屉与状态保持（注：macOS 默认 `TMPDIR` 下 `/var/folders` 为 `/private/var/folders` 符号链接，导致 `organization-gateway.test.mjs` 中 `3` 项既有 `ProcessManager` 测试因夹具路径未 `realpath` 而触发 `manager.mjs:44` 目录校验失败；`src/jarvis-gateway/draft-grant.ts` 未改动；Track 1/Track 2 与 `jarvis/chat-send-ui.test.mjs` 未触碰）。
  - 在线 `127.0.0.1:4318` 重启与只读核验（用户授权重启后执行）：经 `jarvis/dsh/macos-control.mjs restart` 重启完成，`/jarvis/api/health` 返回 `ready: true`、宿主机 `pid: 86529`；`GET /jarvis/api/system?view=topology` 显示 `root`（`pid: 86799`）进入 `phase: "running"` / `startup.state: "ready"`，TTJF 6 个下级组织重启后保持 `phase: "stopped"`；`GET /jarvis/chat.js` 与 `GET /jarvis/ui.css` 均 HTTP `200` 且包含 `task-artifacts-drawer`；`organization-gateway.sqlite` 同步游标由 `105` 推进至 `109`，`JW-abc000000004` 的全部 `53` 个制品同步完成；`GET /jarvis/api/tasks/JW-abc000000004` 返回 HTTP `200`、`availability: "live"`（`status: "stopped"`，因重启停机触发 `Owning organization runtime stopped.` 终止）；原积压 `question` 批次 `jb_d58e...` 因工单已停止而由 `reviewDelivery()` 清理置为 `parked`，其五阶段完整汇总回报事件（`rowid 108`）已通过新批次 `jb_051bf2a84838017319eea6d9ea9795664b015ec4da6eae8fb7a6dfb4f08b1d9c` 恢复投递为 `projected`（`totalTurns: 46`），`GET /jarvis/api/state` 确认 `JW-abc000000004` 的 `53` 个制品仅挂载于该最新通知轮次，历史轮次零重复。
- **剩余差距与等级**：已达隔离 Vitest 与 Node 单测/集成/JSDOM UI 验证 + 本地 `4318` 重启后只读 API/资源/投递恢复核验级别；尚未执行全仓 `pnpm check`，尚未在实机浏览器页面手动点击展开 `4318` 对话中的 53 项制品抽屉；因重启停机终止了原工单 `JW-abc000000004` 且 TTJF 下级组织当前处于 `stopped`，如需继续推进候选分支远程建 PR 须先启动 TTJF 相关组织并由新单或新决策承接。

## 2026-12-14 集团侧「项目与事项」视图与交互闭环（已重启本地 4318 生效，仅只读冒烟）

- **原始需求**：按用户确认方案将日常对话右侧抽屉由「经营概览」直接替换为仅集团贾维斯（`root`）侧可见的「项目与事项（Projects & Matters）」双层结构（Layer 1 `项目` / `运营` 占位 + Layer 2 动态项目 Tab 含自动显隐 `未归类` + 事项按 `需要我` / `推进中` / 折叠 `已搁置` / `已结束` 收敛），直接替换主对话旧 `.chat-task-card` 为单行 Live `.matter-anchor-bar` 并以居中自适应遮罩浮层（`.pm-matter-sheet`）承接拍板 / 验收 / 澄清 / 阶段推进 / 介入程度 / 改标题标准 / 置顶优先级 / 搁置恢复 / 提前结项 / 取消 / 重开 / 懒加载底层工单与文件抽屉，打通项目 Tab 与上下文标签（`proj:` / `matter:`）双向联动；严守子部门零侵入、纯闲聊不建事项、严禁触碰 `src/` / `tests/` / `jarvis/process-runtime/` / Track 1 文件及未经授权不重启在线 `4318`。
- **已交付能力**：
  - 后端与运行时：[projects-matters.mjs](../../jarvis/projects-matters.mjs)（SQLite `projects-matters` 设定种子与归一化、项目/事项 CRUD、CAS `409` `{ code: 'CAS_CONFLICT' }` 与同名校验区分、终态转换守卫、`jarvis-matter` 栅栏剥离与多策略容错提取、后台通知白名单防越权防重开、假 `selectedWorkRef` 防注入、合法 `/jarvis/api/system/*/artifacts/*` 计数过滤）、[store.mjs](../../jarvis/store.mjs)、[context-tags.mjs](../../jarvis/context-tags.mjs)（`proj:` 与 `matter:` 动态快照解析）、[prompts.mjs](../../jarvis/dsh/prompts.mjs)（仅活动非 RSI 轮次注入「项目与事项管理协议」，配置预览与保存完全隔离）、[runtime.mjs](../../jarvis/dsh/runtime.mjs)（暴露 `/api/projects-matters*`、`state().projectsMatters`、崩溃恢复 `reconcile()` 统一提取、完成轮次容错剥离）、[gateway.mjs](../../jarvis/dsh/gateway.mjs)（传递 `kind: 'background'` 及后台通知提取兜底）、[index.mjs](../../jarvis/dsh/index.mjs) 与 [server.mjs](../../jarvis/server.mjs)（静态资源白名单、登录与 CSRF 校验、`error.code` 透传、只读懒加载 `/audit`、完成对话提取异常兜底）、[package.json](../../package.json)（补入打包清单）及 [prompts.test.mjs](../../jarvis/dsh/prompts.test.mjs)、[tool-catalog.test.mjs](../../jarvis/dsh/tool-catalog.test.mjs)、[lifecycle-native.test.mjs](../../jarvis/dsh/lifecycle-native.test.mjs) 隔离复制清单。
  - 前端与联动：[index.html](../../jarvis/public/index.html)、[layout.js](../../jarvis/public/layout.js)（移除旧 15s 轮询「经营概览」并保留分层 `Esc` 与壳层控制）、[ui.css](../../jarvis/public/ui.css)、[identity.js](../../jarvis/public/identity.js)（透传 HTTP `error.code`）、[projects-matters.css](../../jarvis/public/projects-matters.css)、[projects-matters.js](../../jarvis/public/projects-matters.js)（右侧雷达、居中遮罩浮层、`refreshSeq` 竞态丢弃、草稿保留防刷丢、区分 `CAS_CONFLICT` 与业务 `409`、`/audit` 失败停循环并支持重试、校验 `downloadUrl`、主对话忙碌提示、`context-tags-modal` 快捷键隔离）、[context-tags.js](../../jarvis/public/context-tags.js) 与 [context-tags.css](../../jarvis/public/context-tags.css)（`#composer-context-strip` 项目/事项胶囊、跨项目切换清除旧 `proj:`、`proj:`/`matter:` 动态标签只读保护、`jarvis:matters-updated` 同步与重建）、[chat.js](../../jarvis/public/chat.js)（主对话单行 `.matter-anchor-bar` 实时同步与删除清理、未归属事项/RSI 调研轮次保留 `.task-artifacts-drawer`、`jarvis.submitFromMatter` 立即返回投递结果）。
- **独立审查与验证证据（均于最终代码修改完成后重跑）**：
  - 独立只读审查（内部复审记录）检出的 `2` 项 Blocker（`B1` `normalizeOptions`/`normalizeChecks` 异常导致完成态与后台投递崩溃；`B2` 已退役 `经营概览` 测试与非事项/RSI 轮次 `.task-artifacts-drawer` 被遮蔽）、`6` 项 Important（`I1`–`I6`）及 `6` 项 Minor（`M1`–`M6`）均已修复并由新增回归用例覆盖；经用户确认，已清理退役「经营概览」遗留测试 `jarvis/business-overview-data.test.mjs` 与 `jarvis/business-overview-ui.test.mjs`。
  - 语法与构建检查：`13` 个改动 `.mjs`/`.js` 文件 `node --check` 全部通过；`pnpm typecheck && pnpm build` 退出码 `0`；`node scripts/rsi-package-health.mjs "$(pwd)"` 通过（`23` 项前端资源全部 HTTP `200` 且 `vm.Script` 校验通过，含 `/jarvis/projects-matters.js` 与 `/jarvis/projects-matters.css`）；`npm pack --dry-run`（`158` 文件、`1.3 MB`）已包含 `jarvis/projects-matters.mjs`、`jarvis/public/projects-matters.js` 与 `jarvis/public/projects-matters.css`。
  - `20` 组定向 Node 测试（`TMPDIR=/private/tmp`、`JARVIS_DSH_PACKAGE` 指向 `.artifacts/dsh-runtime/lib/node_modules/@deepseek-ai/dsh`）：共 `206` 项，`203` 通过 / `1` 失败 / `2` 跳过；其中新增与扩充的 [projects-matters.test.mjs](../../jarvis/projects-matters.test.mjs)（`5/5`）、[projects-matters-runtime.test.mjs](../../jarvis/dsh/projects-matters-runtime.test.mjs)（`2/2`）、[projects-matters-ui.test.mjs](../../jarvis/projects-matters-ui.test.mjs)（`2/2`）共 `9/9` 全部通过，[context-tags.test.mjs](../../jarvis/context-tags.test.mjs) / [context-tags-runtime.test.mjs](../../jarvis/dsh/context-tags-runtime.test.mjs) / [context-tags-ui.test.mjs](../../jarvis/context-tags-ui.test.mjs) `9/9` 全部通过，其余 `14` 组仅存在 macOS 无 `pwsh` 的既有基线失败 `jarvis/dsh/lifecycle-native.test.mjs:428`（`2` 项跳过为 Windows 凭据库与 opt-in 集成测试）。
  - 基线对照 `jarvis/chat-send-ui.test.mjs`：`44` 通过 / `4` 失败（维持既有提交 `c3315fd` 第 `158/174/188/209` 行 WIP 红测，未改动该文件）。
  - 真实无头 Chrome CDP + CSP 隔离实例复验（本机隔离验证目录）：`ok: true`、`dx: 0, dy: 0`、`cspViolations: 0`、`consoleErrors: 0`、`pageErrors: 0`；逐张检查 `5` 张最新截图（`prod-pm-chat-anchor.png`、`prod-pm-decide-sheet.png`、`prod-pm-chat-tag.png`、`prod-pm-accept-sheet.png`、`prod-pm-1024.png`），布局、遮罩、字体与 `z-index` 分层正常。
  - `git status --short` 确认 `src/`、`tests/`、`jarvis/process-runtime/` 及 `jarvis/chat-send-ui.test.mjs` 均未被本次修订改动（工作区此前既有 `src/` / `tests/` / Track 1 改动保持原样未触碰），且已按授权删除 `jarvis/business-overview-data.test.mjs` 与 `jarvis/business-overview-ui.test.mjs`。
  - 在线 `127.0.0.1:4318` 重启与只读冒烟（用户授权重启后执行）：经 `node jarvis/dsh/macos-control.mjs restart --json` 重启完成，`/jarvis/api/health` 返回 `ready: true`、宿主机 `pid: 62369`；认证后只读核对 `GET /jarvis/api/state`（HTTP `200`，`projectsMatters: true`、`contextTags: true`，既有 `7` 条对话轮次保留）、`GET /jarvis/api/projects-matters`（HTTP `200`，`revision: 0`、`0` 项目 / `0` 事项、`organizationsAvailable: true`，包含 `2` 个直属下级 `superjarvis-研发管理部` / `TTJF-研发管理部` 及 `5` 个目标阶段）、`GET /jarvis/api/system?view=topology`（HTTP `200`，`revision: 140`，`root` 运行 `pid: 62674`、`phase: "running"`、`startup.state: "ready"`，12 个下级组织当前为 `phase: "stopped"`），以及 `/jarvis/`（`22418` 字节，已引用新版资源）、`/jarvis/projects-matters.js`（`67975` 字节）、`/jarvis/projects-matters.css`（`27026` 字节）、`/jarvis/layout.js`（`2647` 字节）、`/jarvis/chat.js`（`101013` 字节）、`/jarvis/context-tags.js`（`72419` 字节）均 HTTP `200` 且响应头携带严格 CSP `script-src 'self'`。
- **剩余差距与等级**：
  - 按用户「4，直接替换，数据也无所谓，可以删」与「2，清理」确认，已移除日常对话侧「经营概览」入口与两份旧测试文件。
  - 目前达**隔离 Node 单测/运行时/JSDOM + 真实无头 Chrome CDP+CSP 隔离实例 + 本地 `4318` 重启后只读 API/资源冒烟**级别；尚未执行最终编辑后的全量 `vitest run` 与全仓 `pnpm check`，尚未在 `4318` 上执行真实点击、带 `jarvis-matter` 指令的多轮外部大模型对话或写操作实测（`lifecycle-native.test.mjs:428` 仍需在带 `pwsh` 的 Windows 环境复核）。

## 2026-12-14 运行日志（Operation Logs）去噪与多部门接力重设计（已重启本地 4318 生效，仅只读冒烟）

- **原始需求**：按用户确认的交互 Demo 重新设计并落地真实「运行日志（`#operation-logs-page`）」前后端，解决底层协议/心跳事件刷屏、`tool/call` 与 `tool/result` 割裂、缺乏任务级视角与跨部门接力脉络以及右侧详情面板常驻占宽导致效率低下等问题；后续获用户授权重启本地 `127.0.0.1:4318` 并提交合并 PR 至 `main`。
- **已交付能力**：
  - 后端与存储：[store.mjs](../../jarvis/operation-logs/store.mjs)（新增 `entries_work_summary` 部分索引、`toolCallPreview` 命令/参数单行摘要与 Keychain `-w` 凭据/`redactText` 脱敏、`mode=key|milestones|all` SQL 过滤与 `warn`/`error` 强制保留、缓存可失效的 `recentTraces()` 与 `tracePipeline()`、`tool/result.pairedCall` 配对检索以及 `rawTotal`/`foldedCount`/`supportsModes` 返回字段）与 [index.mjs](../../jarvis/operation-logs/index.mjs)（`tool/call` 入库填充脱敏预览摘要、只读关联 `projects-matters` 解析事项标题与状态）。
  - 前端与交互：[index.html](../../jarvis/public/index.html)、[operation-logs.css](../../jarvis/public/operation-logs.css) 与 [operation-logs.js](../../jarvis/public/operation-logs.js)（可折叠左侧任务与流程侧边栏 `#logs-trace-sidebar`、顶部浮动 `#logs-coverage` 弹层、3 档去噪切换 `#logs-mode-switch`、可点击多部门接力链路 `#logs-handoff-rail`、`key` 模式下无搜索词折叠配对 `tool/call + tool/result`、按需右侧详情抽屉 `#logs-detail` 同时呈现「配对输入命令 / 参数」与「输出」并严格保持单事件原始 JSON 导出与纯文本防 XSS、`ArrowUp`/`ArrowDown`/`/`/`Escape` 快捷键及窄屏工具栏自适应换行）。
  - 测试加固：[operation-logs.test.mjs（后端）](../../jarvis/operation-logs/operation-logs.test.mjs) 新增 `mode` 过滤、`toolCallPreview` Keychain 脱敏、`pairedCall` 关联、`recentTraces`/`tracePipeline` 状态口径与 `relink` 缓存失效、`EXPLAIN QUERY PLAN` 命中 `entries_work_summary` 及非法 `mode` 返回 `400` 校验；[operation-logs.test.mjs（前端）](../../jarvis/operation-logs.test.mjs) 修复第 `237` 行 `/api/chat` 陈旧夹具以回显 `request.body.id`，并补充 `supportsModes` 完整交互与 XSS 防护测试。
- **验证证据（均于最终代码编辑完成后重跑）**：
  - 语法、类型、构建与健康检查：`node --check` 校验 [store.mjs](../../jarvis/operation-logs/store.mjs)、[index.mjs](../../jarvis/operation-logs/index.mjs)、[operation-logs.js](../../jarvis/public/operation-logs.js) 通过；`pnpm typecheck && pnpm build` 退出码 `0`；`node scripts/rsi-package-health.mjs "$(pwd)"` 通过（覆盖 `23` 项资源，含 `/jarvis/operation-logs.css` 与 `/jarvis/operation-logs.js`）。
  - `13` 组定向 Node 测试文件（`jarvis/operation-logs/operation-logs.test.mjs`、`jarvis/operation-logs.test.mjs`、`jarvis/dsh/operation-logs-api.test.mjs`、`jarvis/prompts-ui.test.mjs`、`jarvis/task-visibility-ui.test.mjs`、`jarvis/composition-settings.test.mjs`、`jarvis/organization-loading.test.mjs`、`jarvis/projects-matters.test.mjs`、`jarvis/dsh/projects-matters-runtime.test.mjs`、`jarvis/projects-matters-ui.test.mjs`、`jarvis/context-tags.test.mjs`、`jarvis/context-tags-ui.test.mjs`、`jarvis/ui.test.mjs`）：**`174/174` 全部通过（`0` 失败、`0` 跳过、`0` 取消）**。
  - 其余仓内涉及改动的 `6` 组 Vitest 单测（`tests/gateway.spec.ts`、`tests/original-task-files.spec.ts`、`tests/role-models.spec.ts`、`tests/runtime-concurrency.spec.ts`、`tests/settings.spec.ts`、`tests/tools.spec.ts`）：**`6/6` 文件、`133/133` 全部通过**；另外 `5` 组 Jarvis 运行时/网关测试（`jarvis/process-runtime/native-host.test.mjs`、`jarvis/dsh/gateway.test.mjs`、`jarvis/dsh/organization-gateway.test.mjs`、`jarvis/gateway-ui.test.mjs`、`jarvis/dsh/context-tags-runtime.test.mjs`）：**`128/128` 全部通过（`0` 失败、`0` 跳过、`0` 取消）**。
  - 无头 Chrome CDP + 严格 CSP 隔离实例验收（本机隔离验证目录）：真实 `LogStore` + `OperationLogs` + `createJarvisHandler` 提供严格 CSP 响应头与真实前端静态文件，`0` 控制台/异常错误、`0` 静态资源失败、`0` CSP 违规、`1440×900` 与 `390×844` 均 `overflowX: false` 且 `clippedControls: []`；已逐张检查 4 张最新截图（`prod-logs-default.png`、`prod-logs-detail.png`、`prod-logs-raw.png`、`prod-logs-mobile.png`）。
  - 在线 `127.0.0.1:4318` 重启与只读冒烟（用户授权重启后执行）：经 `node jarvis/dsh/macos-control.mjs restart --json` 重启完成，`GET /jarvis/api/health` 返回 HTTP `200`、`ready: true`、宿主机 `pid: 94040`；认证后只读核对 `GET /jarvis/`（`24991` 字节，响应头含严格 CSP `script-src 'self'`）、`GET /jarvis/operation-logs.js`（`38811` 字节）、`GET /jarvis/operation-logs.css`（`21741` 字节）均 HTTP `200` 且含新版组件；`GET /jarvis/api/system?view=topology` 返回 HTTP `200`（`revision: 140`，`root` 运行 `pid: 94388`、`phase: "running"`、`startup.state: "ready"`，12 个下级组织当前为 `phase: "stopped"`）；`GET /jarvis/api/state` 保留 `14` 条对话轮次，`GET /jarvis/api/projects-matters` 保留已办事项 `m-abc000000011`（`TTJF 孩子端 iPad 打字适配上线`）；`GET /jarvis/api/logs?mode=key&limit=50` 返回 HTTP `200`、`supportsModes: true`，真实 `47,979` 条日志中折叠 `26,240` 条底层噪声、保留 `21,739` 条关键事件及 `25` 条 `work:` 流程，`JW-abc000000003`（映射为 `TTJF 孩子端 iPad 打字适配上线`，`5,487 → 1,930` 关键）呈现 `5` 部门按时间顺序接力链路（`集团中枢 → TTJF-研发管理部 → TTJF-研发部 → TTJF-质量审核部 → TTJF-发布运维部`），`role=worker` 筛选下 `pairedCall` 与 `commandPreview` 正常关联。
- **剩余差距与等级**：
  - 目前达**隔离 Node 后端/API/JSDOM 与受影响 Vitest 单测 + 真实无头 Chrome CDP+CSP 隔离实例 + 本地 `4318` 重启后只读接口与静态资源冒烟**级别；全仓 `126` 组 `vitest run` 在全跑阶段出现既有/环境敏感失败且未跑完（已在 `138s` 取消），故尚未宣称全仓 `pnpm check` 通过，亦尚未在实机浏览器窗口手动交互验证 `4318` 在线页面。

## 2026-12-14 多级组织委派效率、跨层拍板竞态与「托管少打扰」授权闭环

- **原始需求**　从一次托管的输入栏布局修复出发，解决多级委派慢、Token 消耗高、确认后误报失败、反复触发 `result_review` 和常规可查信息仍需用户答复的问题。原任务带有缺陷处理与生产更新授权。
- **已交付能力**：
  - **消除委派 `answer`/`append` 陈旧快照竞态（P0-1）**：[stage.ts](../../src/core/stage.ts) 仅在 `ticket.attention && !ticket.attention.answeredBy` 时返回 `person/answer`；[delegation-ingress.ts](../../src/process-runtime/delegation-ingress.ts) 结合 `waitsForPerson(ticket)` 与未投递控制输入过滤答复前陈旧 `blocked`/`failed` 报告，使子快照在消费新输入期间准确回到 `running` 并隐去已过时摘要；[delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) 在子端已建单（`!!snapshot.ticketId`）且有在途未结算控制命令（`!command.settled`）时跳过陈旧非终态回报，同时保留准入前拒单恢复与控制冲突（`conflict`/`denied`）同步。
  - **宿主认证 `userContext`（上下文标签 + `involvement: 'auto'` + `targetMilestone`）跨层透传与 `search` 投影瘦身（P0-2）**：[contracts.ts](../../src/jarvis-gateway/contracts.ts)、[source.ts](../../src/jarvis-gateway/source.ts)、[delegation-context.ts](../../src/sources/delegation-context.ts)、[delegation-preparation.ts](../../src/process-runtime/delegation-preparation.ts)、[runtime.ts（process-runtime）](../../src/process-runtime/runtime.ts)、[dsh.ts](../../src/executor/dsh.ts)、[resources.ts](../../src/app/resources.ts)、[gateway.mjs](../../jarvis/dsh/gateway.mjs)、[runtime.mjs（jarvis/dsh）](../../jarvis/dsh/runtime.mjs) 与 [projects-matters.mjs](../../jarvis/projects-matters.mjs) 打通从宿主 SQLite 到各级 Router、`delegation-brain` 及子部门 Worker 的权威授权透传（模型无法伪造、跳过全部 `[RSI-` 轮次、保持 `source.text === source.origin.originalMessage` 原字节不变、分句排除否定表达防误授 `auto`、`saveMatter` 切换托管时仅向活跃未完结 `workRefs` 同步追加托管策略、置顶 `involvement=auto` 与目标阶段并提供 `trigger/<id>/authorization` 分页读取）；[organization-gateway.mjs](../../jarvis/dsh/organization-gateway.mjs) 压缩 `query({ operation: 'search' })` 列表项体积，保留完整 SQLite 制品同步与 `get` 详情。
  - **抑制无通道委派单无效唤醒与配置 Router/Jarvis 官方压缩预算（P0-3）**：[notices.ts](../../src/app/notices.ts) 抑制无外部 `channels` 的 `via === 'delegation'` 子工单在提问或结单时的冗余 `reportRelay`；[cordis.patch.yml](../../cordis.patch.yml)、[setup-local.mjs](../../jarvis/dsh/setup-local.mjs) 及本地运行 profile 为 `dsh-superagent-router-preset` 与 `dsh-superagent-jarvis-preset` / `preset-jarvis` 配置官方 `@deepseek-ai/dsh-compaction-basic`（含本地 1M/500K 模型 `modelPolicies` ~60K–63K 压缩阈值）与 `@deepseek-ai/dsh-compaction-tool-result-pruner` 预算。
- **独立审查与验证证据**：
  - 独立对抗式只读审查（内部复审记录）检出的 `3` 项 Blocker（`hasPendingControl` 收窄防吞准入失败与冲突、`propagateMatterAutonomy` 排除 `completed` 已完结工单防误唤醒、`detectExplicitInvolvementIntent` 分句排除否定词防误授 `auto`）与 `2` 项边界加固项（多 `workRefs` 去重遍历并隔离 `userMessageId`、`user_authorization` 置顶关键策略并支持 `trigger/<id>/authorization` 分页读取）已全部修复并补充反例测试。
  - 最终代码修改后重跑：`pnpm typecheck && pnpm build` 退出码 `0`；`11` 组核心 Vitest 套件（`followup-after-admission.spec.ts`、`stage.spec.ts`、`process-delegation-races.spec.ts`、`delegation-user-input.spec.ts`、`research-source.spec.ts`、`bundle-patch.spec.ts`、`model-surface.spec.ts`、`class-docs.spec.ts`、`gateway.spec.ts`、`gateway-routing.spec.ts`、`tools.spec.ts`）全部通过；`8` 组 DSH/多级进程 Node 套件（`organization-gateway.test.mjs`、`gateway.test.mjs`、`context-tags-runtime.test.mjs`、`projects-matters-runtime.test.mjs`、`projects-matters.test.mjs`、`profile.test.mjs`、`capability-waiting-delegation.test.mjs`、`multilevel-native.test.mjs`）**`81/81` 全部通过（`0` 失败、`0` 跳过）**。
- **剩余差距与等级**：
  - 已达隔离单元/多进程原生联测 + 独立对抗审查复验 + 本地 `127.0.0.1:4318` 重启生效与只读健康核验级别；尚未执行全仓 `pnpm check`，且跨层「托管少打扰」与新压缩阈值在真实外部大模型长链路任务上的 Token 降幅需通过下一单真实业务委派对比核验。

## 2026-12-17 项目管理（工作台 + 项目视图 | 总览视图）全量实现

- **原始需求**：按用户确认方案（与 [docs/demo/index.html](../demo/index.html) 对齐），保留首页「工作台（原对话）」与右侧「项目与事项」推进栏，新增顶栏二级入口「项目管理」，并在其下提供「项目视图（多项目标签 + 推进与计划 / 进展记录 / 项目说明 / 已完成 + 待归类暂存池）」与「总览视图（当前需关注 + 全部项目）」、全局 `⌘K` 随手记、批量下发至集团贾维斯及详情抽屉闭环。
- **已交付能力**：
  - 后端与域模型：[projects-matters.mjs](../../jarvis/projects-matters.mjs)（`mode: 'sj'|'external'` 与外部项目清空 `defaultOrgId`、`goal`/`groups`/`logs`/`upstreamDeps`、扩展事项 `plan`/`idea`/`blocked`/`nextAction`/`note`/`depIds`/`doneAt`、BFS 环检测与未完成前置依赖完成校验、`assign`/`add_log`/`mark_done`/`restore_plan`/`batch_dispatch` 8 项上限、删除外部项目未派单降级为 `plan` 防雷达泄漏与删除级联清理、多 `matter:` 标签批量回执绑定）；[context-tags.mjs](../../jarvis/context-tags.mjs)（动态 `proj:`/`matter:` 上下文包含模式/目标/下一步要求）；[dsh/task-visibility.mjs](../../jarvis/dsh/task-visibility.mjs)（新增 `detailByRef` 支持会话重置后按 `workRef` 查询只读详情）与 [dsh/index.mjs](../../jarvis/dsh/index.mjs)（注册静态资源、修复 `matterAudit` 状态/摘要字段映射及跨会话回退）；[server.mjs](../../jarvis/server.mjs)（注册静态资源）。
  - 前端与交互：[index.html](../../jarvis/public/index.html)、[ui.css](../../jarvis/public/ui.css)、[settings.js](../../jarvis/public/settings.js)、[layout.js](../../jarvis/public/layout.js)、[chat.js](../../jarvis/public/chat.js)（`canSubmitFromMatter`、`submitFromMatter` 受理回执 `admitted` Promise 与 `blocked` 锚点图标/文案）、[context-tags.js](../../jarvis/public/context-tags.js)（`applyProjectAutoTags`、`setMatterContext` 自动携带项目与默认标签、`setBatchMatterContext`）、[projects-matters.js](../../jarvis/public/projects-matters.js) & [projects-matters.css](../../jarvis/public/projects-matters.css)（工作台雷达隔离外部与 `plan`/`idea` 事项、`openMatterAfterNav` 路由切换后打开浮层、`blocked` 状态与 `upstreamBlockedProjects` 徽章计数、`auditEpoch`/`openMatterSeq`/内联表单防覆盖与客户端 ID 精确匹配），以及全新 [project-hub.css](../../jarvis/public/project-hub.css) & [project-hub.js](../../jarvis/public/project-hub.js)（双子视图、项目标签与 `待归类`、多选及批量下发失败自动回滚、L3 详情抽屉含 `acceptanceCriteria` 与懒加载工单/文件明细、`isDirty()` 离页未保存确认）。
  - 测试套件：[projects-matters.test.mjs](../../jarvis/projects-matters.test.mjs)（扩展后端动作、环检测、前置拦截、级联清理、外部删除降级与动态标签测试）及新建 [project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs)（JSDOM + 真实 `createApp` SQLite + SSE 上游夹具端到端与回归测试）。
- **独立审查、实测缺陷修复与验证证据**：
  - 独立只读审查（内部复审记录）检出的 `4` 项 Blocker、`4` 项 Important 与 `M3` 已修复；随后接续实机运行与 Chrome 可视化验证又检出并修复以下问题：
    1. **下发后置失败回滚缺口**：[chat.js](../../jarvis/public/chat.js) 的 `submit` / `submitFromMatter` 补充 `settled` 终态结算 Promise；[project-hub.js](../../jarvis/public/project-hub.js) 在 `admission` 放行后继续监听 `settled`，当后端返回 `status: 'failed'` 且无新增工单回执（`!hasWork`）时幂等自动回滚并支持 CAS 409 重试。
    2. **陈旧 `GET` 覆盖 `PUT` 竞态与 JSDOM/窗口卸载渲染异常**：[projects-matters.js](../../jarvis/public/projects-matters.js) 在 `sendMutation` 成功后递增 `refreshSeq` 作废在途旧 `GET`，并在 `projects-matters.js`、`project-hub.js` 与 [context-tags.js](../../jarvis/public/context-tags.js) 补齐 `document.defaultView` / `isConnected` 卸载渲染守卫。
    3. **视觉与测试修复**：[project-hub.js](../../jarvis/public/project-hub.js) / [project-hub.css](../../jarvis/public/project-hub.css) 将 Toast 改为顶栏下方居中单条替换式以防遮挡 L3 详情抽屉与顶栏；[ui.css](../../jarvis/public/ui.css) 为 `.shell` / `.workspace` 补充 `overflow: clip` 消除侧栏展开动画期间 `.shell.scrollLeft` 偏移裁剪顶栏；[projects-matters.test.mjs](../../jarvis/projects-matters.test.mjs) 补齐 3 处 `await readProjectsMattersView(store)`，[project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs) 补齐批下发回执等待并修正 `#composer-context-strip` 与 `timeline` 断言，[projects-matters-runtime.test.mjs](../../jarvis/dsh/projects-matters-runtime.test.mjs) 补齐 `matterAudit` 真实字段与 `detailByRef` 404 回退断言。
  - **最终版本实测命令与结果**：
    - `node --check` 14 个改动 `.mjs`/`.js` 文件全部通过；`node scripts/rsi-package-health.mjs "$(pwd)"` 通过（`25` 项资源 HTTP `200` 且 `vm.Script` 校验通过，含 `/jarvis/project-hub.js` 与 `/jarvis/project-hub.css`）。
    - `pnpm typecheck && pnpm build` 退出码 `0`；`npm pack --dry-run`（`160` 文件、`1.4 MB` / 解包 `5.5 MB`）确认包含 `jarvis/projects-matters.mjs`、`jarvis/public/project-hub.js` 与 `jarvis/public/project-hub.css`。
    - `21` 组定向 Node 测试（`TMPDIR=/private/tmp`、`JARVIS_DSH_PACKAGE` 指向 `.artifacts/dsh-runtime/lib/node_modules/@deepseek-ai/dsh`）：Batch 1（`10` 文件）`51/51` 通过 + Batch 2（`11` 文件）`224/224` 通过，合计 **`275/275` 全部通过（`0` 失败、`0` 跳过、`0` 取消、`0` 未捕获异步拒绝）**；`7` 组核心 Vitest 套件（`delegation-user-input.spec.ts`、`process-delegation-races.spec.ts`、`stage.spec.ts`、`followup-after-admission.spec.ts`、`bundle-patch.spec.ts`、`gateway.spec.ts`、`tools.spec.ts`）**`7/7` 文件、`140/140` 全部通过**。
    - 真实无头 Chrome CDP + 严格 CSP 隔离实例验证（本机隔离验证目录）：`ok: true`、`cspViolations: 0`、`consoleErrors: 0`、`pageErrors: 0`、`failedRequests: 0`、`overflowX1440: 0`、`shellScrollLeft: 0`、`overflowX1024: 0`、`chatCalls: 2`，逐张目视核对 6 张最新截图（`01-workbench-radar.png` ~ `06-narrow-1024.png`）均无遮挡、裁剪或溢出。
    - 本地 `127.0.0.1:4318` 冷备份重启与只读上线核验：停机（原宿主 PID `56863` / `root` PID `57233`）并将 SQLite 与 SuperJarvis 配置冷备份至 `.artifacts/backups/2026-12-17-pre-project-hub-restart/` 后启动生效，新宿主 PID `98795`、新 `root` PID `99236`（`phase: "running"`, `startup.state: "ready"`，12 个下级实例保持 `stopped`，零 `capabilityHold`）；`GET /jarvis/`（含严格 CSP `script-src 'self'` 及 `#topbar-projects-link` / `#projects-page` / `#ph-root`）、9 项核心静态资源（含 `/jarvis/project-hub.js` `114856` 字节与 `/jarvis/project-hub.css` `23372` 字节）全部 HTTP `200`；`GET /jarvis/api/state`（`turns: 29`、`projectsMatters: true`、`contextTags: true`、`tasksAvailable: true`、`active: null`）、`GET /jarvis/api/projects-matters`（`revision: 39`、`0` 项目、`2` 事项 `m-abc000000010`/`m-abc000000011` 完整保留、`organizationsAvailable: true`）、`GET /jarvis/api/system?view=topology`（`revision: 141`、`13` 节点）及 `GET /jarvis/api/projects-matters/matters/m-abc000000010/audit`（HTTP `200`、`2` 工单、`40` 文件）均校验通过，`macos-control.mjs logs --lines 25` 无新增启动异常。
  - **二轮增强（真实数据导入 + 四页顶栏防抖 + 回收站无损恢复 + 集团贾维斯原生读写工具，2026-12-17 续）**：
    - **真实 Demo 数据导入 `4318`**：先冷备份当前项目与事项至 `.artifacts/backups/2026-12-17-pre-demo-import-projects-matters.json`，再经官方 `PUT /jarvis/api/projects-matters` 导入 `docs/demo/index.html` 中 `6` 个真实项目与 `28` 条事项，并保留关联既有 2 条活体事项（`m-abc000000010` → `p-abc000000012`、`m-abc000000011` → `p-abc000000013`），合计 `revision: 93`、`6` 项目、`30` 事项、零重复。
    - **全站 4 页顶栏三列对称对齐（0px 偏移）**：调整 [index.html](../../jarvis/public/index.html) 中 `<nav class="app-nav">` DOM 结构，并将 [ui.css](../../jarvis/public/ui.css)、[project-hub.css](../../jarvis/public/project-hub.css)、[composition.css](../../jarvis/public/composition.css) 与 [operation-logs.css](../../jarvis/public/operation-logs.css) 桌面端统一为 `grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr)`，取消选中态 `font-weight: 600` 增宽抖动（改为 `font-weight: 500` + `text-shadow: 0 0 0.01px currentColor`）。
    - **无损回收站与集团贾维斯 `jarvis_projects_read` / `jarvis_projects_write`**：[projects-matters.mjs](../../jarvis/projects-matters.mjs) 新增 `state.trash`（上限 `50` 条）、软删除关联快照（`detachedMatters` / `referencedByMatters` / `referencedByProjects`）及 `mutateTrash`（`restore` / `purge` / `empty`，支持防重名重命名与原外部项目未窃取回绑）；同时定义 `jarvis_projects_read` / `jarvis_projects_write`（扁平字符串入参、`""`/`"__unassigned__"` 归一化、`operations` 最大 20 项批处理）与 `formatProjectsMattersForPrompt`（仅前台 `user` 轮按权限提示工具，严格剔除 `background` 轮）。[runtime.mjs](../../jarvis/dsh/runtime.mjs)、[prompts.mjs](../../jarvis/dsh/prompts.mjs)、[dsh/index.mjs](../../jarvis/dsh/index.mjs) 与 [server.mjs](../../jarvis/server.mjs) 接入 `PUT /api/projects-matters/trash`、在 `decorate()` 注册并默认授权 `root`、经 `this.gateway.origin(agent)` 校验前台真实用户轮权限与开关拦截；[dsh-tools.js](../../jarvis/public/dsh-tools.js)、[projects-matters.js](../../jarvis/public/projects-matters.js) 与 [project-hub.js](../../jarvis/public/project-hub.js) 新增「项目管理」工具分组、`#ph-trash-btn`、`#ph-trash-backdrop` 回收站弹窗与 `#ph-pm-delete` 删除项目入口。
    - **最新核验**：[projects-matters.test.mjs](../../jarvis/projects-matters.test.mjs)、[tool-catalog.test.mjs](../../jarvis/dsh/tool-catalog.test.mjs)、[dsh-tools-ui.test.mjs](../../jarvis/dsh-tools-ui.test.mjs)、[projects-matters-runtime.test.mjs](../../jarvis/dsh/projects-matters-runtime.test.mjs)、[project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs) 与 [gateway.test.mjs](../../jarvis/dsh/gateway.test.mjs) 已扩充并通过；改动后复跑 Batch 1（`12` 文件）`109/109` 全过（Batch 2 `11` 文件 `175/175` 于此前完成）；`node --check` 全部改动 `.mjs`/`.js` 文件与 `node scripts/rsi-package-health.mjs`（25 资源 HTTP 200）通过；隔离 Chrome CDP `verify.mjs` 验证 `0px` 导航偏移与回收站弹窗截图（`07-trash-modal.png`）；随后冷备份至 `.artifacts/backups/2026-12-17-pre-tools-topbar-restart/` 并重启本地 `127.0.0.1:4318`（宿主 PID `3864`、`root` PID `4107`），实测 `GET /jarvis/api/tools` 已露出 `jarvis_projects_read` / `jarvis_projects_write`（`allowed: true`、`kind: "project_management"`），`GET /jarvis/api/projects-matters` 完整保留 `revision: 93` / `6` 项目 / `30` 事项 / `0` 回收站，活体 4 页只读 Chrome CDP 实测 `.app-nav` 矩形全站一致（`left: 555.8125`, `top: 8.5`, `width: 328.375`, `height: 38`，跨页增量全 `0`）且控制台/页面/CSP 错误为 `0`。
  - **剩余差距与等级**：已达**隔离 Node/Vitest 测试 + 无头 Chrome CDP+CSP 隔离实测 + 本机 `127.0.0.1:4318` 冷备份后重启生效、4 页 0 偏移只读核验与工具注册/数据保真核验**级别；剩余差距为：尚未在 `4318` 通过真实大模型对话触发一轮 `jarvis_projects_read`/`jarvis_projects_write` 写入/删除/还原实测、尚未执行全仓 `pnpm check`、PR #29（`feat/project-hub-and-delegation-hardening`）待用户确认是否合并至 `main`；另在本机 Node `v22.23.5`（缺少 Node 24 的 `event.entryFile`）与 macOS 无 `pwsh` 环境下，既有 `jarvis/dsh/instance-lifecycle-api.test.mjs` 5 项 RSI 观测返回 `inconclusive` 与 `jarvis/dsh/lifecycle-native.test.mjs:428` 失败属既有环境基线限制（`jarvis/chat-send-ui.test.mjs` 与两项基线测试均未触碰）。刻意保持未改项：[model.mjs](../../jarvis/model.mjs)。

## 2026-12-18 多级组织自主执行闭环、无损挂起唤醒、分层托管决策台账与生产验收范围

- **原始需求**：
  1. 彻底解决多部门委派任务无法自主从头跑到尾的根因——包括实单事项 `m-abc000000010`（`天天积分 APP` · `固定输入栏的语音按钮位置`，`托管少打扰`，目标 `更新生产`）在 `JW-abc000000007`、`JW-abc000000009` 半路中断、重复刷出 8+ 条失败通知、用户重新交办被拦截报错「当前消息已关联一个任务；如要新建任务，请先取消任务关联」，以及历史任务（如 `平板输入适配`）拆成十几张工单、跨数天反复人工救火的问题。
  2. 在事项开启「托管少打扰（`involvement: 'auto'`）」时支持分层自主决策：常规技术/流程决策由各级助手自主拍板不再阻塞打扰用户，同时记录重大决策人、当时情境、备选方案、最终选择与证据（「重大决策记录」），供用户事后回看审计。
  3. 方案落地后，直接在活体 `127.0.0.1:4318` 上拿「语音按钮位置修复（`m-abc000000010`）」跑通从续办接单、代码修复、并行独立测试与质量审核、PR 合并 `main` 到生产环境上线验证的端到端零人工救火闭环。
- **实现范围（增量修复未发布）**
  - **Module 1（终态工单无缝续办继承与四层通知去重）**：[contracts.ts](../../src/jarvis-gateway/contracts.ts)、[service.ts](../../src/jarvis-gateway/service.ts)、[source.ts](../../src/jarvis-gateway/source.ts)、[organization-gateway.mjs](../../jarvis/dsh/organization-gateway.mjs)、[original-runtime.ts](../../src/process-runtime/original-runtime.ts)、[runtime.ts（process-runtime）](../../src/process-runtime/runtime.ts)、[chat.js](../../jarvis/public/chat.js) 与 [projects-matters.js](../../jarvis/public/projects-matters.js) 允许在已核实不可续改的同会话终态的 `selectedWorkRef` 上直接执行 `operation: "new"` 创建续接新单，持久化 `predecessorWorkRef` 并在新工单准备期自动继承同会话 `≤8` 跳已校验前序制品至 `.handoff/` 与 `artifactsForTicket`；同时通过 [assignments.ts](../../src/core/assignments.ts) 幂等回报、[delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) 单次阻塞/拒单触发、[ledger.ts](../../src/jarvis-gateway/ledger.ts) 按回报或回执身份抑制重复反馈及 `OrganizationGateway.hasProjectedEvent` 四层防线根除重复失败通知风暴。
  - **Module 2（宿主重启无损挂起恢复、按需冷唤醒与 15 分钟空闲自动休眠）**：[macos-control.mjs](../../jarvis/dsh/macos-control.mjs)（`graceMs = 30_000`）、[dsh.ts](../../src/executor/dsh.ts)（消除启动恢复 `resumed = false` 误杀）、[evals.ts](../../src/core/evals.ts) / [engine.ts](../../src/core/engine.ts) / [runtime.ts（app）](../../src/app/runtime.ts)（`pauseForShutdown()`）、[delegation-preparation.ts](../../src/process-runtime/delegation-preparation.ts) / [delegation-ingress.ts](../../src/process-runtime/delegation-ingress.ts)（`suspendedNonce` + `suspendInFlight` 无损挂起且保留运行期 `90s`/`5m` 超时保护）、[manager.mjs](../../jarvis/process-runtime/manager.mjs)、[control.mjs](../../jarvis/process-runtime/control.mjs)、[context-tags.mjs](../../jarvis/context-tags.mjs) 与 [index.mjs](../../jarvis/dsh/index.mjs) 实现停机挂起不断单、自底向上 `restoreRuntime()`、派单按需自动拉起已停止子部门（`autoWakeChildren: true`）、空闲 15 分钟自动休眠释放内存及手动停止持久化 `explicitlyStopped` 离线排空。
  - **Module 3（L1/L2/L3 分层托管自治与事项「重大决策记录」台账）**：[executor.ts](../../src/app/tools/executor.ts) 为 `orchestrator_report` 扩展结构化 `decisions[]`（L1 部门级决策）；[projects-matters.mjs](../../jarvis/projects-matters.mjs)、[prompts.mjs](../../jarvis/dsh/prompts.mjs)、[gateway.mjs](../../jarvis/dsh/gateway.mjs) 与 [runtime.mjs（jarvis/dsh）](../../jarvis/dsh/runtime.mjs) 落地 `matter.decisions[]`（上限 50 条，按已提交的来源决策 ID 或工单、层级、主体与结论去重，防伪造等级钳制）、受 `matterAutonomyOrigin` 与 `autoContinueCount <= 4` 门禁约束的 L2 集团贾维斯后台续推（核实全部关联工单终态后方可自动开续单，单有 `canSubmit === false` 不足以证明结束），并在 [projects-matters.js](../../jarvis/public/projects-matters.js)、[project-hub.js](../../jarvis/public/project-hub.js) 与 [docs/demo/index.html](../demo/index.html) 展示「重大决策记录」。
  - **Module 4（多部门并行委派 `target_instance_ids`、阻塞期草稿制品落盘与深层委派分页扩容）**：[executor.ts](../../src/app/tools/executor.ts) 允许 `state === 'blocked'` 注册草稿制品，[native-host.mjs](../../jarvis/process-runtime/native-host.mjs) 与 [native-wire.mjs](../../jarvis/process-runtime/native-wire.mjs) 对含制品的报告调用执行端到端 IPC 时限 `180s`；[model.ts](../../src/core/model.ts)、[tickets.ts](../../src/core/tickets.ts)、[result-reviews.ts](../../src/core/result-reviews.ts)、[engine.ts](../../src/core/engine.ts)、[cards.ts](../../src/app/cards.ts)、[notices.ts](../../src/app/notices.ts)、[main.ts](../../src/app/tools/main.ts)、[explicit-retries.ts](../../src/process-runtime/explicit-retries.ts)、[department-waits.ts](../../src/process-runtime/department-waits.ts)、[task-visibility.mjs](../../jarvis/dsh/task-visibility.mjs) 与 [007-architecture.md](../007-architecture.md) 支持同一工单同时并行委派 `2..8` 个不同直属下级（如 `测试验收部 ∥ 质量审核部`），汇聚兄弟回执与制品并保证部分失败 `stageResultReview` 严格幂等；[delegation-contract.ts](../../src/process-runtime/delegation-contract.ts) 与 [runtime.ts（process-runtime）](../../src/process-runtime/runtime.ts) 保持默认 `8000` 字分页同时支持 `DELEGATION_CONTEXT_MAX_PAGE_CHARS = 32000` 大页读取。
- **历史交付记录（以下为原版本自报，后续复审核实范围单列）**
  - **三轮独立对抗式只读审查**（内部复审记录）：逐轮检出并闭环 `B1`–`B3`、`I1`–`I4`、`R2-B1`–`R2-B2`、`R2-I1`–`R2-I2`，第三轮复审正式签收「无阻断项，同意放行」。
  - **最终构建与自动化回归**：`pnpm typecheck && pnpm build` 退出码 `0`；`16` 个改动 `.mjs`/`.js` 文件 `node --check` 与 `node scripts/rsi-package-health.mjs "$(pwd)"`（`25/25` 前端资源，摘要 `5999b7ed...`）通过；`6` 组核心 Vitest 套件（`process-delegation.spec.ts`、`delegation-preparation.spec.ts`、`autonomous-execution-closure.spec.ts`、`model-surface.spec.ts`、`class-docs.spec.ts`、`docs.spec.ts`）**`83/83` 全部通过**；`8` 组 Node 后端/多进程/UI 套件（`autonomous-delegation-closure.test.mjs`、`projects-matters.test.mjs`、`gateway.test.mjs`、`organization-gateway.test.mjs`、`projects-matters-runtime.test.mjs`、`projects-matters-ui.test.mjs`、`project-hub-ui.test.mjs`、`gateway-ui.test.mjs`）**`91/91` 全部通过（`0` 失败、`0` 跳过）**。
  - **原版本 4318 发布报告**
    - 发布前全量冷备份核对 604/604 个实例文件，共 618 个文件。经管理 API 对齐业务项目的六个部门，配置版本 142。保留 GitHub 静默连接、600 秒超时、子部门隔离工作区与本地裸镜像。保留提示词全部分段和懒加载技能，版本从 1 递增至 2。
    - **历史执行报告**　2026-12-18 的续办使用前序工单与事项标签，报告记录 8,825 秒、零人工介入、继承 8 份制品。研发管理部和研发部按需启动，随后并行唤醒独立测试与质量审核。报告记录 329/329 通过、5 个视口位移均为 0、对照 5 组原生截图及 15 分钟空闲休眠。发布运维部合并业务 PR，完成 SQLite 备份还原演练、原子切换、健康检查与静态资源核对，31,745 字节的资源经 35 组宽度与输入状态检查均无位移。事项进入待验收，累计 64 份制品及 1 条 L2 决策。以下复审事实单列，报告中的零人工介入尚未获独立证实。
- **复审核实的现场事实**　上轮只读快照显示原用户消息 以 `JW-abc000000009` 续办，`JW-abc000000002` 首次交接 8 份制品。按本事项三单的 URL 去重累计 64 份，三单分别 32、8、32 份。管理部同一执行下两条并行委派各返回 4 和 2 份。根工单新增输入为零，此计数不能排除系统外人工操作。
- **异常和实际恢复者**　发布部门路径 `root → e1c9a → 48300` 共两条边。管理部第 5 次执行 `e5daf686` 委派上下文长 76,789 字符、100,693 字节，准备尝试编号 3，最终超时且未建立子工单。根 Router 于 09:24:37.961Z 通过 `ResultReview.continue` 重新安排，10:02:08.013Z 接受结果。原始数据不足以把耗时全部归因于分页。
- **托管证据**　事项为 `attention/accept`，`autoContinueCount=0`，网关无托管命令。`dec-94b6556f50e1` 记录的是被拒的续推尝试。叶级报告可见 16 项 L1 留痕，旧事项台账中 L1 为 0。不能以 Router 重排代替集团托管操作成功。
- **剩余差距与等级**　[能力矩阵](capability-matrix.md) 按环节定级。新版本未上线，尚缺新版本真实全链路验收、独立远端 PR 与生产版本核验、生产故障恢复及持续稳定性证据。原 L4 整体判定撤回。

## 2026-12-19 委派效率与 Token 治理（修订稿 2.0，待复审）

用户希望一次解决多级组织交付的耗时与 Token 浪费，先提交完整设计供其组织评审。本地任务 `JW-abc000000008` 显示独测准备不足、断点补证、重复传递历史和制品开销。拟由现有 Router、宿主和执行方协同做实际能力预检、按版本复用、上下文投影、交接与故障对账。原目标、授权、完整历史、独审、独测及生产验收保持。[设计与验收提案](../delegation-efficiency-design.md)以 `e92d6ae` 为实施对照，历史事故不作为新增收益。当前只交设计，待独立评审、DSH 能力证明、实施、配对试验及另行放行。

用户要求合并三位评审与外评意见，评估并解决。修订稿 2.0 分开验证本仓改动和依赖原生 DSH 的能力，保留完整目标及组合验收。先可预留、建单后核读，未知外部写按影响范围对账。当前仅设计，不批准改权、费用、发布或下调验收。

## 2026-12-19　多级委派效率的实现与独立评审

用户要求综合外评，完整实施、安排子 Agent 复核并以实际交付衡量。基线 `e92d6ae` 的隔离候选已接入原管理进程、读图、准备、委派、后台通知、草稿持有人与运行日志。[执行核对](../delegation-efficiency/verification-results.md)逐项对应 T01–T18。整体 Goal 保持开放，仍需可信独测契约、私有阶段件授权、受管外部动作、原生请求与消费支持、真实原始材料和配对验证。不能用本轮组件用例替代整单耗时、成本或生产验收。

## 2026-12-21 研发管理部复核停滞与工单辨认（接续）

在 SuperJarvis 的 `feat/autonomous-execution-and-delegation-closure` 工作树接续 `40ef445` 和 12 月 20 日未提交补丁。由当前会话负责本地修复和验证。原需求为看到部门实际使用的 Router、模型报错和休眠原因，在运行日志区分同一事项的前后工单、执行与历史清理，避免研发交回成果后静默停住。旧补丁会覆盖报告、误及其他复核，重投还会命中原消息去重。拟由真实会话事件定位失败请求，原引擎保存故障，沿原消息系统有界续办。核验隔离测试、原始只读事件和组织设置。保留部署、现场模型实测与天天积分前台真实用户路径验收缺口。

原需求还包括 #49 所示的错误验收。管理部、测试验收部和质量审核部需要从普通用户可见入口准备验证，区分接口、服务探活和用户实测。SuperJarvis 负责交办、复核及报告展示。本轮不会修改天天积分生产数据，也未对其页面验收签字。

### 继续交付与原单恢复

用户要求继续完成。当前缺口为全检失败、4318 仍加载旧目录、原复核停滞及天天积分用户路径缺证。目标是同一管理部在模型可用后安全续办原复核，用户在 4318 看清前后关联、失败、休眠及 Router，并能区分用户入口与探活。以独立复审、完整检查、本机版本与原单日志、天天积分原版和候选浏览器对照为证。禁止代签、伪造回执、另开工单或修改线上用户数据。候选验证、4318 生效、天天积分生产验收分别记账。

### 本机恢复期间发现的同类故障

第一轮安装后，原管理部沿原复核继续。但日常会话清理超时、再点启动被设置读取拦住，发布运维部的派工失败也未出现在对应工单。用户需要看清哪个部门受阻，恢复时保留原委派，且旧页面操作不得覆盖后来的停止。由原 SystemControl、进程管理器和日常会话管理清理及重试，日志仍只读原记录。对照原始快照、先失败再通过的进程回归和多页面点击结果。模型配额、实际派工、天天积分生产验收分开确认。

#### 2026-12-21 用户切换 GPT 后续接实测

用户已自行设置集团与天天积分六个部门的 Router。目标是恢复同一工单并看清每个部门的真实进度，避免多个工单和模糊提示造成误判。新版首次接续时发现，未接单的部门仍显示成功图标，运维部新一次接单也因工作目录名首段含数字被拒。要求由现有日志按原委派、派工和当前回执分开显示历史、等待与失败。工具格式校验要在原条目说明纠正办法，保持目标、授权、校验和事务不变。用三个真实日志时点、受控工具及原单后续记录分别核实。模型是否在一次请求内自行纠正和本轮业务上线另行记录。

#### 2026-12-21 同一事项的续办、独立复验与产物查找

沿同一用户事项区分首次交付、打回后的续办、部门内换派和历史错误。原集团工单 569a43eb 在 GPT 第 101 轮继续。研发管理部原票 adc71ae9 多次按结果回到研发或并行交测试和质审。关联文件必须按原会话和真实研发登记显示，包含通知晚于用户请求到达的情况。要求保留普通事项入口、用户原回执、独立审核、合并发布证据和最终用户决定权。验收时分别取证当前业务版本、实际操作、重开后的记录和未变账本。另记取消、显式删除和跨日的独立反例。不得把人工提交的隔离补丁、部门回执或通过某个 CI 作业算作上线与用户验收。

本次排查还要求分开呈现部门回复、准备接单、派工、真正执行及历史失败，避免把进程存活、累计错误、当前任务和单次回执相互混淆。观察到真实派工从接单到启动需数分钟。验证时按原始派工编号及事件确认，以当前工作有无推进和异常是否恢复判断。天天积分实际 PR 的同版本结论与 Codex 隔离补丁分账，均不得替用户验收。

#### 实单交接超时复发

用户要求工单能稳定推进。12 月 21 日原链路在发布运维部接收 125 份材料时耗尽 590 秒有效预算，原单重派后材料没有减少。先限定同一场景，目标是降低逐块重复解码开销并保全所有原始历史和权限。用同等大小的合成入站记录对照、SQLite 变更反例、原专项和整体验证核实，现场是否成功交接单列。不能通过放宽原时限、裁剪材料、复用授权结论、跳过文件验证或手动重派来证明恢复。交接优化不代表修复所有 DSH 会话超时。

2026-12-21 19:35 UTC，4318 已采用 249b0f70，实际配置回读与原单一次恢复有记录。最新 f13390c5 在本机隔离机制中通过全检、双启动和同量合成交接。原工单经历多次失败复核后仍在派工，换版预检阻断，尚未更新该服务。仍须核实真实多部门长历史交接、重复复核与业务闭环，见[回归记录](regression-register.md)。

## 2026-12-21　部门接单丢失交办说明、重复读取与拒收后停滞

原需求来自提醒功能返工单。集团贾维斯的交办说明没有进入部门接单原始材料，文件清单在九次派工中反复出现。第九次现场原文 715,398 个 UTF-16 单位，接单在压缩后遇到身份误拒，父级有失败报告却没有安排复核。用户本轮要求先处理已有问题。部门直聊属于后续设想。

本轮对照[验收条件](acceptance-criteria.md)修复材料传递、会话续用与隔离、原生压缩校验、拒收复核和日志关联。复测步骤、数据及尚未部署的边界见[上下文实施记录](../delegation-efficiency/context.md)和[缺陷登记](regression-register.md)。未改变原业务工单、天天积分的代码和验收决定。

### 2026-12-22 UTC　更新本机 4318 并保留原记录

用户要求在开发环境解决问题，明确本次不用回退。经另行授权，已在旧版通过原管理接口取消卡住的返工单。前序工单仍为已完成，关联事项仍可打开，未代用户重派。取消返工单不构成业务验收。

旧版可能在确认日常会话、后台作业与子会话停止前卸载相关服务。新版应先停接新请求，保留处理依赖直到核对并写盘成功，失败时保留进程、报告错误并允许重试。换版须分别核实旧版实际退出、新版启动、原工单、聊天、组织和模型。实验与本机实际运行结果单列。详见[回归记录](regression-register.md)。

现场回执更新。4318 已实际加载 6f3d5e9c，首次恢复超时后通过原管理接口重试成功。核对范围、两项旧桥失败、页面等待及没有重派的边界见[本机更新与核实](regression-register.md)及[已知限制](known-limitations.md)。

### 2026-12-22 UTC　项目管理首屏和后台扫描

用户在本机 4318 看到项目管理长时间显示「正在同步项目与事项数据」，要求优化。实装 6f3d5e9c 单点访问产生 7 次列表读取，项目接口单次耗时 17.685 秒，后台每轮通知检查累计解码约 234 MB 委派 JSON。目标是避免历史重放引起的多余请求，将列表状态查询与任务调度分离，消除无关委派扫描。对照[首屏验收](acceptance-criteria.md)在同一环境核验。不变更用户模型、工单操作权限、项目内容和聊天历史。真实任务交付及自动恢复时限另行评估。

### 2026-12-22 07:13 UTC　项目管理首屏复验

4318 已实装树 `8c3271c0`。原先点击后等待 13.891 秒，三次实测 1.677–2.903 秒，列表请求从 7 次降为 1 次，数据摘要一致。真实工单、委派、模型与记录保持。仍须跟踪后台 CPU、延迟波动与冷启动首次清理失败。详见[防复发记录](regression-register.md)。

### 2026-12-22 UTC　组织模型首屏

组织列表、拓扑和配置摘要必须区分当前执行模型、空设置、读取中、未同步和未初始化。4318 上集团和 TTJF 共七个组织首屏误显示 DeepSeek 约 30 秒。目标是各组织执行设置可独立展示，慢目录不拖住已确认的模型，保留原始设置版本、完整目录、编辑及所有写入保护。

本机 4318 已更新到树 `290bf918`。三次从工作台进入组织列表，13 个组织加载期间均未误显，确认全部模型耗时中位 4945 ms，原设置未改。拓扑和配置摘要另有受控测试，未对已有会话发起新推理。详见[防复发记录](regression-register.md)，用户验收待确认。

## 2026-12-23　长任务上下文与跨部门准备（规格进度）

用户要求先登记以下两项需求。现场返修中出现共享调度会话带入长历史、同一工单反复携带工具输出，以及多部门重复准备版本和较晚发现环境缺配置。原来已实现的交接去重、压缩水位和材料准入仍须保留。历史执行未到最终验收，不能用整段会话用量推断浪费或节省。

- [#30](https://github.com/zhangjunjesse/dsh-superagent-prototype/issues/30) · [上下文规格](../delegation-efficiency/context-management-spec.md)。保留组织级 Router 的调度连续性，Worker 按原工单和执行阶段控制重复输入。以实际模型请求、原文回读和恢复后的决定为证。
- [#31](https://github.com/zhangjunjesse/dsh-superagent-prototype/issues/31) · [准备复用规格](../delegation-efficiency/preparation-reuse-spec.md)。同版公共准备按权复用，开工前核验实际执行条件。以准备、领取、执行的独立记录和同版用户路径为证。

本次仅登记 L0 规格。[实施对照](../delegation-efficiency/goal.md)与[验收条件](acceptance-criteria.md)列出后续工作。尚无新实现、独立验收、性能结论或发布。按返工次数自动暂停继续搁置。

**后续决定**　#30 先搁置，保持现有代码、配置和验收范围。待正常任务在当前模型约 30 万 Token 的估算水位附近自然触发时，依据实际压缩事件检查前后输入、摘要开销和任务连续性。新内部工单使用新 Worker 会话，同单续办保留原会话。继续讨论 #31，独立测试和质量审核仍分别执行。

**#31 交接范围复核，2026-12-23。** 开发与测试规范、发布流程、部门仓库地址沿用原有来源。需求、验收项和授权沿原工单追溯。拟按接收方关联本次所需的实际版本、交付件、缺件、环境核验和独立执行证据。详见[交接范围与现有来源](../delegation-efficiency/goal.md)。当前仅修订设计说明，保持 L0，未实施或发布，P1–P6 仍待验证。

**#31 接收部门自行取材，2026-12-23。** 用户明确管理部只负责整体 SOP，按原要求派工、核对阶段结果并协调阻塞。各接收部门按本部门 SOP 自行查找和领取获准资料。管理部及其 Router 不逐件指定或审批文件。详见[职责与取件顺序](../delegation-efficiency/goal.md)。本地设计仍为 L0，未实施或发布。

**#31 第二轮评审，2026-12-23。** [三方独立评审及隔离反例](../delegation-efficiency/receiver-pull-review.md)支持接收部门自行取材的分工。当前设计暂不通过，须明确开工前取件顺序、按部门核实条件、补取与换版边界、历史和副本授权，并复验多缺口恢复。保持 L0，未改产品或启动 4318。

**#31 用户修订，2026-12-23。** [先启动 Worker，再按岗位自己取资料](../delegation-efficiency/preparation-reuse-spec.md)。撤下派工和首投前的资料齐备要求。缺件立即沿原单向直属上级求助，其他工作继续，补齐只续办缺项。资料使用、换版、权限和验收仍按原要求核实。修订限本地设计，GitHub 原登记未同步，产品尚未实施。

**#31 第三轮严格评审，2026-12-23。** [六方评审与隔离实验](../delegation-efficiency/worker-first-review.md)建议保留 Worker 先启动、自行取件、缺件求助直属上级的顺序。当前设计暂不通过。待验证并行期间上级可协调补件、同版分次领取、恢复与权限隔离、按原业务要求拒绝缺证验收和费用超额拦截。实验限当前接口与离线账本，保持 L0。本轮只更新本地评审记录。

**#31 方案与复审，2026-12-23。** [原单求助、分次领取与恢复方案](../delegation-efficiency/preparation-reuse-spec.md#测试部缺基础代码时怎么协作)按五位评审的 15 项意见修订，见[处置及再审记录](../delegation-efficiency/worker-help-review.md)。保留 Worker 先接单、自己查取、缺件向直属上级求助的顺序。接收、实际处理、取件核实和业务通过分别留证。仅本地方案，L0，产品尚未实施，远端登记未更新。

**#31　本地开发，2026-12-23 UTC。** 用户授权开发“接单即启动、按岗位自己取件、缺件沿原单找直属上级”。新委派保留原角色、工单和授权边界，旧单沿用原交接。测试先领增量包再问基础版本，质审同时工作。业务通过仍需原事项要求和实测证据。见[本轮接入记录](../delegation-efficiency/verification-results.md#worker-first-31)。未接真实业务观测源、未做 P3 和付费对照，未更新 4318。#30 上下文策略与跨部门反复失败自动暂停继续搁置。

**#31 实现复审，2026-12-23 UTC。** [独立复核与主审复现](../delegation-efficiency/worker-first-implementation-review.md)确认普通派工可先启动再取文件，补件、逐事项验收和同条件成本验证仍有缺口。原需求和验收范围不变，九项问题待修复和复验，未部署。

**#31 用户要求解决九项复审发现，2026-12-23 UTC。** 本地调整验收、打回与关闭，保留用户一次批量交办一个工单，每个事项各自核验。部门按职责自行取件，保持求助和补件连续，实验条件须可独立核实。详见[九项复验](../delegation-efficiency/verification-results.md#review-fixes-31)。未启动 4318，未部署。

**#31 4318 发布复核，2026-12-23 UTC。** 用户授权的本机开发环境更新已完成。工作台和项目数据可读。为延续先前停机要求，集团自动恢复已关闭，须手动启动。原工单仍保留，业务验收未执行。见[发布记录](../delegation-efficiency/verification-results.md#release-4318-31)。

**4318 消息回执与重复询问，2026-12-23 UTC。** 修复带标签的对话重试误报，明确提示模型失败，控制集团中枢重复询问部门的消耗。保留历史、模型和停止意图。用户仅授权一次简短模型探测，不重发原消息或原单。见[排查与复验](../delegation-efficiency/verification-results.md#stream-4318)。

**4318 本机复验，2026-12-23 UTC。** 新版已在本机加载。隔离浏览器核对原对话正确回执和错误编号，未重发。原工单保持阻塞，13 个组织保持停止。健康和历史检查通过。见[部署与证据](../delegation-efficiency/verification-results.md#stream-4318)。

**组织休眠图标，2026-12-23 UTC。** 用户要求用图标区分空闲休眠与停止。组织目录及状态徽标用靛紫月牙标识休眠，停止保留灰点。窄栏显示“空闲休眠”，提示和辅助文字保留按需唤醒说明。仅修改本地源码与[唯一原型](../demo/index.html#org-status)，按用户要求不更新 4138 或 4318。

## 2026-12-23 · 研发派工的重复核验与应用实测凭据

用户要求尽量把同一次派工的上级核验降到一两次。JW-abc000000006 的 147 次 Bash 请求中曾有 5 次核验未完成。同一有效派工按上级层数各核实一次，跨部门、变更、逐条资料检查和撤单的权限边界保留。[权限复用验证](../delegation-efficiency/operation-permits.md)记录对照、失败与重试，尚无 4318 实单验收。

天天积分应用在隔离验证时缺少 DeepSeek 配置。用户要求设计解决办法。[项目测试密钥方案](../delegation-efficiency/application-model-credentials.md)提出按项目和环境绑定专用测试连接，获准部门按验收项调用，受信服务保管凭据、核算费用，独立核实页面与模型回执。尚未开发、授权付费或调用真实模型。

**2026-12-23 [项目测试密钥](../delegation-efficiency/project-model-test-results.md)，发布前记录。** 项目测试连接应跨本项目多单复用，业务应用与组织推理账号独立。已接入原项目设置、派工、隔离验证、用量、停用和审计。原应用缺凭据的实单未重跑。

**2026-12-24 UTC，[4318 本机更新](../delegation-efficiency/project-model-test-results.md#local-4318)。** 用户要求将现有开发成果更新到本机 4318。新插件、权限复用及项目测试环境入口已加载，保留了组织设置和历史工单。共享研发宿主未启用付费验证，真实凭据复用与两单验收仍待专用环境。没有发布天天积分业务应用。

## 2026-12-24 UTC · 通用密码和密钥全局共用

用户要求一个全局入口，只设变量名、描述和值，所有 AI 和子部门按需使用，凭据值不能进入模型上下文，不新增逐项目、逐部门或逐次凭据授权。原项目实测将专用账号、独立评估服务和费用验收绑定，不能满足这项日常需求。

已在工作台增加「⋯ → 凭据管理」，由原 DSH 宿主保存。可运行命令的角色按名取得程序所需的环境变量，其余角色可查目录并转交名称。仅原来配置的收费验证和历史记录保留专用入口。已有项目密钥不会自动共享。见[决策](../adr/0005-global-credentials.md)与[隔离实测](../delegation-efficiency/global-credentials-results.md)。最初开发阶段在隔离环境验收，随后按用户指令更新本机 4318。

**2026-12-24 UTC · 本机全局凭据更新**

用户随后要求更新本机供验收。[4318 工作台已接入](../delegation-efficiency/global-credentials-4318.md)，通过「⋯ → 凭据管理」管理全局变量。保留既有登录与工具范围，待用户验收。该次更新未发布天天积分。

**2026-12-24 UTC · 凭据误拦原对话**

用户只在全局凭据中登记密钥，用原对话和原事项继续工作。[工作台凭据历史修复](../delegation-efficiency/credential-history-replay.md)只遮盖发给模型的历史输入中命中的敏感片段，保留原始记录、工作台标签和工单。当前消息中出现受保护值仍须明确阻止，历史替换不产生用户授权。

### 2026-12-26 · Wave 6（U-12）集团贾维斯管理组织

用户要求按方案 A 在日常对话里设计和管理部门。原来只能查分工，变更依赖管理页。新增查看、管理、启停三个独立开关。只有集团贾维斯能在当前用户对话中按明确请求办理，用户只问方案时只给方案。后台反馈、部门报告和工具内容都不能授权变更。明确要求直接办理，沿用原权限、运行状态检查和版本冲突处理，只有删除部门需要下一轮确认。

- 设计前核对组织层级、已有分工、运行状态和模型目录。明确每项工作的负责人、职责以外的事项、所需输入、交付证据、交接对象和必须请示的条件。为各部门编写可执行的操作流程和验收标准。
- 通过原组织管理服务新建、调整、移动、复制和移除部门，保留身份与历史。日常提示词与任务引擎分开，保留完整预览、技能、内置分段和真实历史版本。大脑、任务分派和执行分别选模型。并发数和分派规则分别由原执行设置、策略设置保存。只给执行助手必要的工具和技能，说明何时生效。
- 支持单个部门和整组启停，逐个汇报结果。禁止从对话停止或重启集团。删除前必须没有直属下级，目标和上级都已完全停止。集团运行时无法从对话移除其直属部门，不能替用户停掉集团绕过检查。

基线为本地 `806d1cd`，工作树 `.artifacts/wave6-org-management/work`，分支 `feat/jarvis-org-management-ops`。本轮由 Codex 实现并按[验收标准](acceptance-criteria.md)在隔离目录验证，不涉及部署、真实业务数据或外部模型质量验收。

四次独立评审后继续按方案 A 修复。提示词支持查看旧版、保留修改依据并避免无效版本。集团改名须同步日常名称和页面标题。重新生成回复时只能核对组织。整组停用包括正在休眠的部门。

- 删除须先向用户说明影响。只有原回复已完成、先按原始行识别隐藏的完整或未写完的指令，再去除不可见字符后仍有文字，不能只有分隔线，且用户在同一对话紧接的下一条消息中明确确认，才能继续。同一部门在同一对话只保留最新确认码。其他用户消息不能延续授权。
- 复制须提供预览时的请求编号、组织版本和复制摘要。写入目标前核对实际复制的技能文件。新部门的初始提示词只能从第 0 版保存。修改组织资料、助手名称、提示词、任务设置或执行权限须提供查看时的相应版本。冲突后重新核对，明确报告已保存和未处理的内容。
- 仅从非自动切换为自动分派时先保存本次规则，其他情况先保存本次分派设置，再保存规则。并发数由执行设置保存，只改并发数时必须提供设置版本。另提供组织版本时，发送修改前也核对该版本。两处分别保存，分别返回版本和结果。设置写入前须再次检查取消请求和版本。每步沿用上一步返回的设置总版本，保留各项原有版本检查。整组启停时核对全部上级是否仍在原位置，遇错重新查询。除集团外，任一上级未正常运行时跳过其下级的启动。

- 设置保存后若会话同步失败或连接中断，重新核对版本和实际保存值。核对成功时说明已经保存及仍需确认的事项，无法确认时不得重复写入。整组启动在模型检查后、下级启动前再次核对上级状态。取消传至组织保存、复制、权限申请和启停的实际执行处。

第四次独立评审确认 P1-05、P1-06A 已修复。本轮新增修复等待独立复验。具体检查与证据见[验收标准](acceptance-criteria.md)。

## 2026-12-26 · Wave 7 组织列表和批量操作

用户要求核查已有列表和批量操作，修复会误选、误写、误报或中断操作的问题，并补齐组织工作台测试。原测试仍按五列检查，未覆盖筛选后轮询、批量保存及退出期间的状态变化。目标是让所见范围、版本、逐项结果和实际操作保持一致，保留现有视觉设计。按[验收标准](acceptance-criteria.md)核对七项本地测试，结果和实机验证缺口见[防复发记录](regression-register.md)。

## 2026-12-27 · 普通事项验收与并行追加

普通事项即使有独立测试和生产实测，缺少自动计划仍会被拦截。用户要求只对明确安排自动检查的事项强制核验，让其他事项经团队复核后交给用户确认。并行任务中，追加要求会唤醒已经结束的部门，拒收后还会让整个任务反复查询。要求只发给仍在工作的部门，保留原话供汇总复核，区分结束时的冲突与真实投递失败。按[验收标准](acceptance-criteria.md)在本地验证，未要求发布或测量线上负载。

2026-12-27 复审后继续修复。同一事项同一版的计划不能因换任务或模型服务初始化失败而消失。已经发出的事件必须保持原样，验收只认正式报告，批量更新逐项核对生产证据。并行追加不能用后来的完成状态解释早先的拒收，也不能在其他部门还没回复时误报失败。按[验收标准](acceptance-criteria.md)增加反例及恢复测试。本轮仍只做本地修改和复验。

用户要求待验收或已验收的事项退回修改时，沿用原有的自动检查要求。新版本须重新安排检查并实测。升级时，已通知的自动检查结果只增加正式报告字段，不应再次打扰用户。

## 2026-12-27 Wave 12 任务恢复和并行复核

用户要求同时解决两处线上问题，限本地修改和验证。重启后的内部检查曾被当成需要用户处理的失败，旧消息甚至能在任务恢复后改写事项。现在由持有工单的服务核对当前报告和恢复进度，生成消息前与保存前都检查，旧消息失效时保留同批其他任务。需要用户回答的问题和确实无法继续的失败仍要通知。

并行复核过去只展示整份结果的前 600 个字符。现在首次和重试均按部门分别提供状态、摘要及完整结果位置。重复安排已完成的检查必须指明原证据，并说明版本变更、检查失败或验收缺口。原授权和停止确认仍有效。详见[本轮验收](acceptance-criteria.md)和[证据等级](capability-matrix.md)。不提交、不部署，未验证线上效果。

### Wave 12 独立复审后的六项修复

用户要求处理五项严重缺陷及一项跨轮返工问题。之前未回答的问题会遮住后来的失败，重试耗尽、重启丢失消息和等待重新决定也会被当成仍在自动处理。一条无法核实的通知会挡住其他任务，曾并行检查的部门单独返工后还可能被盲目重派。现在按每份证据的实际状态处理通知和返工。保留原权限、问题、停止确认、重试条件和历史。按[追加验收](acceptance-criteria.md)在当前分支验证，未发布或验证生产实单。

本轮追加修复本地续办失败后认证错误被遗漏、重启丢失复核消息、过期消息阻止重试，以及单项任务无法查询或缺少来源关联时影响其他通知的问题。保留原重试限制、人工问题、来源归属和完整记录。验证范围见[最后五项边界复验](acceptance-criteria.md)，未发布。


## 2026-12-27 自升级、排空保护、独立看门狗自动回滚与网页确认闭环（分支 `feat/self-update-loop`，尚未部署 4318）

- **原始需求**：支持用户在运行中的 SuperJarvis 内直接开发并迭代 SuperJarvis 自身代码（涵盖前端界面样式、后端逻辑、核心引擎与提示词），通过网页界面手动确认升级、保护正在运行中的子部门任务不被误中断，并在新版本启动或探活失败时自动回滚至上一可用版本（同时提供升级后一键手动退回）。用户明确不需要临时端口交互式预览，保留自动化隔离启动检查与截图确认。
- **已交付能力**：
  - **不可变快照打包与隔离预检**（[self-update-stage.mjs](../../jarvis/dsh/self-update-stage.mjs)、[scripts/self-update-stage.mjs](../../scripts/self-update-stage.mjs)）：校验干净 Git 工作区、默认拦截对升级器核心文件的自我修改（需显式授权）、按锁文件依赖哈希自动决策共享或独立安装、执行 `pnpm typecheck` / `pnpm build` / `plain-language-copy.test.mjs` / `rsi-package-health.mjs`，并在临时隔离端口拉起真实 DSH + 无头 Chrome（`--use-mock-keychain`，精确过滤 `/favicon.ico` 404）完成页面渲染与截图登记。
  - **独立外部守护进程、精准冷备与自动回滚**（[self-update.mjs](../../jarvis/dsh/self-update.mjs)、[self-update-worker.mjs](../../jarvis/dsh/self-update-worker.mjs)、[scripts/self-update-control.mjs](../../scripts/self-update-control.mjs)、[macos-control.mjs](../../jarvis/dsh/macos-control.mjs)、[launch-local.mjs](../../jarvis/dsh/launch-local.mjs)）：脱离 4318 进程树执行排空等待/停止旧服务/持锁精准冷备（动态解析 Cordis 配置并排除组织工作目录、`.git` 镜像与锁文件，APFS 写时复制，拒绝孤立 WAL 并在切链前以独立副本执行 `PRAGMA quick_check`）/原子软链切换/固定 Node 24 启动/10 秒连续健康观察与两阶段解冻（`verifying → releasing → completed`）；任一环节失败自动切回旧快照、按日志恢复备份并记录 `failedPhase` 与脱敏日志；提供预启动恢复拦截与 `recover` 独立恢复命令；保留手动一键退回（默认保留升级后数据，可选恢复备份）。
  - **服务端体检、排空锁与验证期执行冻结**（[self-update-service.mjs](../../jarvis/dsh/self-update-service.mjs)、[index.mjs](../../jarvis/dsh/index.mjs)、[runtime.mjs](../../jarvis/dsh/runtime.mjs)、[gateway.mjs](../../jarvis/dsh/gateway.mjs)、[control.mjs](../../jarvis/process-runtime/control.mjs)、[manager.mjs](../../jarvis/process-runtime/manager.mjs)、[runtime.ts](../../src/process-runtime/runtime.ts)、[src/jarvis-gateway/index.ts](../../src/jarvis-gateway/index.ts)）：所有升级接口执行同源 + DSH 登录 + 浏览器负责人 + CSRF 校验；纯只读轻量活跃体检（不触发 `pump.tick()`、不唤醒已停部门、区分执行中任务与等待人工回复）；排空及未确认立即升级期间拦截新对话、新派单、部门启停与管理子进程；验证观察期冻结写入与后台外发并在本地服务全部就绪后再释放执行。
  - **网页「系统升级」界面体验**（[self-update.js](../../jarvis/public/self-update.js)、[self-update.css](../../jarvis/public/self-update.css)、[index.html](../../jarvis/public/index.html)、[identity.js](../../jarvis/public/identity.js)、[chat.js](../../jarvis/public/chat.js)、[project-hub.js](../../jarvis/public/project-hub.js)）：右侧栏「更多 → 系统升级」入口与提示圆点、待确认版本卡片与截图放大、实时活跃部门体检、等任务完成自动升级 / 立即暂停升级 / 退回上一版本确认、重启断连静默重连、草稿与全页面未保存态保护、跨标签 `BroadcastChannel` 同步与 CSRF 刷新、失败重发保留。
- **验证证据与剩余差距**：详见[能力矩阵](capability-matrix.md)、[验收记录](acceptance-criteria.md)、[防复发记录](regression-register.md)与[已知限制](known-limitations.md)。当前已通过本地全量专项、四轮独立只读复审整改及真实隔离 DSH + 无头 Chrome 三场景全链路演练（L3），尚未部署本机 `4318`，亦未在 `4318` 实机上由真实组织完成一轮自举开发与升级（L4）。

## 2026-12-28 效率重构 Wave 1（运行时瓶颈）与 Wave 2（共享工作区中枢）（分支 `feat/efficiency-wave1-wave2`）

- **原始需求**：排查多部门任务动辄耗时 1 小时以上及磁盘告急（500 GB SSD 仅剩 87 GB）问题，按用户明确决策：**保留多进程骨架**，先不动组织拆分/SOP（问题二延后），清理废旧调试备份释放磁盘，并完整实施 Wave 1（5 项核心运行时效率瓶颈）+ Wave 2（零安全开销全场景项目资产、托管 Bare Hub、热工作槽池、非 Git 三层目录叠加与三路安全写回、共享 SQLite 中枢、API、人话 Web UI 及自升级兼容），经多角色子 Agent 对抗复审闭环后合入 `main` 并升级在线 `4318`。
- **已交付能力**：
  - **磁盘清理与在途清理**：清理 11 份废旧 `.artifacts/` 调试目录、`/private/tmp/` 测试残余及 37 个失效 worktree，回收 **+187 GB**（可用空间由 87 GB 升至 274 GB，占用率由 82% 降至 43%）。
  - **Wave 1 运行时与核心提速**（[material-fetch.ts](../../src/process-runtime/material-fetch.ts)、[delegation-executor.ts](../../src/process-runtime/delegation-executor.ts)、[original-runtime.ts](../../src/process-runtime/original-runtime.ts)、[delegation-ingress.ts](../../src/process-runtime/delegation-ingress.ts)、[delegation-preparation.ts](../../src/process-runtime/delegation-preparation.ts)、[parent-repository.ts](../../src/process-runtime/parent-repository.ts)、[parent-repository-objects.ts](../../src/process-runtime/parent-repository-objects.ts)、[manager.mjs](../../jarvis/process-runtime/manager.mjs)、[native-host.mjs](../../jarvis/process-runtime/native-host.mjs)、[shell-recovery.mjs](../../jarvis/process-runtime/shell-recovery.mjs)、[worker-execution.mjs](../../jarvis/process-runtime/worker-execution.mjs)、[cordis.patch.yml](../../cordis.patch.yml)、[setup-local.mjs](../../jarvis/dsh/setup-local.mjs)、[launch-local.mjs](../../jarvis/dsh/launch-local.mjs)、[macos-control.mjs](../../jarvis/dsh/macos-control.mjs)）：单文件材料快路径（父端确认 `68× → 1×`、EOF 检查 `32× → 1×`）、O(1) 委派索引查找（`22.79 ms → 0.48 ms`，**47.2×**）、停机部门只读 SQLite 直查（`0` 次 `management-open` 唤醒）、稳定 51 KB 系统提示词（剥离 568 KB `shell.notice` 重复膨胀至 `agent/pre-step` 去重通知）、Worker `bash-sandbox`/`pwsh-sandbox`/`tool-jobs` 超时由 `5000ms` 提至 `60000ms / 600000ms`（Router 保持 `5000ms`）并支持存量 `cordis.patch.yml` 幂等迁移、仓库检索/批量读取/树列表新工具与 32 KB 上限、确定性 `delegation_prepare` 快路径、以及基于 `SUPERJARVIS_RUN_TOKEN` + `startTime` + PGID 的孤儿进程清理。
  - **Wave 2 全场景共享工作区中枢**（[jarvis/workspace-hub/](../../jarvis/workspace-hub/index.mjs)、[projects-matters.mjs](../../jarvis/projects-matters.mjs)、[runtime.mjs](../../jarvis/dsh/runtime.mjs)、[index.mjs](../../jarvis/dsh/index.mjs)、[self-update.mjs](../../jarvis/dsh/self-update.mjs)、[self-update-service.mjs](../../jarvis/dsh/self-update-service.mjs)、[self-update-stage.mjs](../../jarvis/dsh/self-update-stage.mjs)、[workspace-hub-ui.js](../../jarvis/public/workspace-hub-ui.js)、[identity.js](../../jarvis/public/identity.js)、[project-hub.js](../../jarvis/public/project-hub.js)、[projects-matters.js](../../jarvis/public/projects-matters.js)）：项目资产零配置自动识别与多配置隔离持久化、托管 Bare Hub（本地 `git fetch` 不碰用户 IDE `.git`、脏工作区 `git stash create` 捕获、`refs/sj/tasks/<workRef>/rN`、累计 diff/合并/撤销与并发检出恢复）、固定路径热工作槽池（`--detach`、`pnpm/uv --offline` 依赖复用、Python `pip install .` 源码失效检测、干净 Git 子模块复用、运行端口/目录隔离与 `recovery-required` 恢复确认入口）、非 Git 三层目录叠加与三路安全写回/冲突另存/备份撤销、共享 `hub.sqlite`（WAL + `BEGIN IMMEDIATE` + 磁盘水位 GC + 原子隔离只读冻结/非递归清理）、全部 10 个 `/jarvis/api/workspace-hub/*` 鉴权路由、人话 Web UI（项目资产、代码/文件交付与撤销栏、待核对工作目录与旧工作区空间清理），以及自升级全链路保护（含外置 `stateDir` 嵌套共享库新旧备份兼容）。
- **验证证据与诚实剩余差距**：详见[能力矩阵](capability-matrix.md)、[验收记录](acceptance-criteria.md)、[防复发记录](regression-register.md)与[已知限制](known-limitations.md)。Wave 1 全部优化在上线后立即生效；Wave 2 引擎、API、UI 与自升级集成已通过 14 轮独立对抗复审及 1,277 项宿主机最终联合测试（0 失败），但 `OriginalProcess` / `src/executor/dsh.ts` 常规自主任务自动借槽与自动发布版本留作 **Wave 2C** 接入，尚未在真实外部大模型整单中端到端自动触发。

## 2026-12-29 · v2 核心机制零补丁全面重构（分支 `feat/v2-zero-patchwork-architecture`）

- **目标与范围**：一次性闭合全面审计识别的全部 **73 项核心问题**（50 项子缺陷、18 项对抗红线、5 项用户裁定），用单一真相源、宿主机强签发边界与人话交互契约重构组织派单、权限、原件约束、Prompt 净化、工作区隔离回收、自升级备份边界及日志/演示契约（含唯一整站原型 [docs/demo/index.html](../demo/index.html) 对齐）。
- **核心架构交付**：
  - **组织与项目画像脱敏（`A`/`R` 路径边界）**：[project-profile.ts](../../src/app/project-profile.ts) 与 [migrate-v2-architecture.mjs](../../scripts/migrate-v2-architecture.mjs) 共用统一 `scanProjectReferences`，区分合法中英文 Git 分支引用与宿主机敏感路径，闭合禁止模态、处置短语、多段分支后置动作与复合词边界，并在编译产物 `lib/` 同步生效；
  - **原件与禁改约束真相源**：[store.mjs](../../jarvis/store.mjs) 统一 `reportedStatement`、前置多文件保护/复用合拢（含全称强调副词）、假言/转述拒收、对比从句拆分与字面文件名保护，空规则清单可经完整同名澄清解锁，非用户/机器或未授权输入严格阻断（409 fail-closed）；
  - **工作区中枢回收与并发隔离**：[workspace-reclaimer.mjs](../../jarvis/workspace-hub/workspace-reclaimer.mjs) 通过 NFC 大写确定性 `ref_key` 与只读 `trusted_schema=OFF` SQLite 拦截跨租约/在途操作/未决出版物/外部操作回收，避免非 ASCII 或变体工单号误删；
  - **全仓门禁与自动化检验**：[verify-v2-redesign-gate.mjs](../../scripts/verify-v2-redesign-gate.mjs) 固化 73 项生产代码与边界门禁；完成 42/42 影子预演与 4 场景 111/111 严苛端到端（Hard E2E）验证。
- **当前位置与诚实上限**：全部 73 项本地测试、门禁与盲审已以 0 P0 / 0 P1 闭环并记为 **L3**；在线 `4318` 实例（`.artifacts/jarvis-dsh`）保持原状未动，待用户确认后再按发布步骤切换；**L4** 真实业务压测留待用户确认升级 `4318` 后验证。

## 2026-12-30 系统升级只列出适用于当前版本的更新

用户报告 4318 仍列出五个旧包，第一项被标成最新版本，点击可能降级。目标是让新登记替换未执行的旧包，保护正在切换的目标，让提醒数量、详情和服务端可执行判断一致。已安装版本、上一个版本和可恢复的备份继续独立保护。按[专项验收](acceptance-criteria.md#待确认版本专项验收)核对，范围止于本地修复和隔离验证，未授权改动在线数据或部署。

取消等待后立即显示新登记的更新。即使系统时间回拨，也不能把先登记的包排到新包前面。旧服务仍返回过期包时，缺少准备时版本编号的旧包可以查看，但已知过期就不能从网页安装。只有可在网页发起升级的版本才能触发“可以直接升级”的提示。恢复确认期间和打包中途都要保护尚在使用的文件。
