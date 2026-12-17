# 缺陷与防复发记录

每项记录现象、根因、影响、复现方法、修复、长期防线、负责人、复验版本及结论。优先消除架构根因，其次用类型或状态限制、自动检查、回归测试，最后才补文字提醒。保留修复前反例和修复后结果。仅写规则、只改提示词或仅重试通过不得关闭。

## 隔离包脚本已复验的缺陷

2026-12-07 在 13d5a42 的隔离副本注入故障，证据目录见[已知限制](known-limitations.md)。第五轮由主会话修复，独立评审复验。以下关闭仅限 RSI-3 的隔离打包脚本，不得据此扩大写回权限。

| 缺陷及复现材料 | 根因与影响 | 关闭条件 |
|---|---|---|
| R1 回执写入失败后清单恢复也失败，见 `quality-review/double.json` | 只核对旧包和指针，清单未恢复仍记录回退成功 | 双故障下逐项核对，报告恢复不完整，保留备份及首个错误，阻止继续升级 |
| R2 最终回执替换失败，见 `quality-review/rename.json` | 同进程临时文件重名，第二次记录失败遮盖原错误 | 故障后能准确记录原错误、恢复结果和残留文件，重复运行安全 |
| R3 写回后立即退出，见 `quality-review/crash.json` | 进程退出绕过异常处理，重跑未修复旧回执 | 各切换点中断后重启对账，确认完成或回退，未知状态停止相关操作 |

三项已加入 `scripts/rsi-recovery.test.mjs` 和 `pnpm check:rsi`。第五轮依据如下，日志相对本地 round5 目录。

- R1 已关闭。清单未恢复或原包损坏时保留备份，标记恢复不完整，检查和后续写入先对账。独立复验见 recheck5-retry.log。
- R2 已关闭。每次替换独享临时文件，回退前记录原错。回执再次写失败保留两次错误。复验见 recheck5-review.md、undo-crash-green.log。
- R3 已关闭。切换后、清单替换后、已提交未清日志、回退中途四类退出均有回归。损坏候选和外部编辑会阻断。评审首次额外复现回退中断丢原错，修复后同一反例通过，见 recheck5-midrollback.log、recheck5-midrollback-after.log。

独立复验分批完成。初次两项遇到并发锁，原命令重跑通过。最后一次回退日志修复后独立评审复跑了新增用例和原反例。未覆盖断电、所有存储同时不可写或日常实例。若以后出现同类反例须重新打开。

## 复盘第 19 项

原先客户端等待写回结束才对源码另行打包。第五轮将重打包、文件与健康核对、子回执持久化放在写回提交之前。拒绝写入子回执时恢复旧清单和指针，提交后重启遇到损坏回执时保留事务并停止。测试见 `scripts/rsi-recovery.test.mjs`。复核器曾在删除事务标记后错误通过，现默认拒绝降级，见 `scripts/rsi-verify.test.mjs`。独立复审 20 项通过，六组变造均拒绝，详见 round5/rebuild-review.md。仅关闭隔离源码重验范围。

## 第六轮回归

- 观测器曾接受同名空测试、声明位置变化、漏项和只有错误码的异常。外部目录还可能在门禁拒绝前执行测试。现在先核对仓库根目录，复查绑定测试摘要、名称和行列。见 scripts/rsi-observation.test.mjs 和 scripts/rsi-gate.test.mjs。
- 失败或中断的尝试曾使单任务总支出或耗时超过限额，比较仍输出差值。浮点容差还会放过微小超额。见 scripts/rsi-metrics.test.mjs 的限额、十进制、差值及 CLI 原文反例。
- 操作日志曾把 GitHub CLI 环境变量值写进 SQLite。修复中发现空赋值会吞掉相邻键，限制换行又会漏掉多行值。见 jarvis/operation-logs/operation-logs.test.mjs 的归档、列表、详情、转义和跨行组合测试。仅验证合成输入和新写入的归档，未修改存量记录。

## 第七轮交办防重与授权

原通用入口可接收短引用，换轮重提会重复派单。现保留观测消息格式，提交前复核当前用户、租约、工具状态、组织及完整请求，并由网关重建参数。组织 SQLite 在 IPC 前绑定问题与原消息。确认丢失时新消息不得重发。独立评审发现异步期间撤权、替换参数及复制第一次执行冒充复现，已通过原反例复验。对应 scripts/rsi-intake.test.mjs、scripts/rsi-intake.native.mjs 和 round7/review.md。两套测试均在必需清单，移除任一项均失败。

## 第八轮源码授权和工单归属

普通观测无源码授权。只允许原文列明的度量实现与原测试。独立评审发现仅凭原消息不能排除错工单或错主体、硬链接可把别处内容带入、委派期间组织状态可能改变、执行撤权时可能夹带源码导致停止失败。先由根实例核对实际在办委派，在交接前复核两端世代、组织关系和能力状态。跨进程传输和落盘前校验摘要，后续控制不携带源码。交付限定单一根目录候选，原始输入内容必须保持一致。对应 tests/research-source.spec.ts、scripts/rsi-intake.test.mjs、scripts/rsi-intake.native.mjs 和本机 round8/review-final.log。

## 第九轮先结单后验收

旧实现曾交付错误比较并完成工单。现以 tests/research-verification.spec.ts 验证受信边界和不同正确写法，以 tests/research-source.spec.ts 验证授权、拒收、重试上限与换包，以 tests/research-receipt.spec.ts 检查回执与真实交付的一致性。scripts/rsi-intake.native.mjs 验证错误候选未登记、原指派修订、先验收后结单和事后复查。独立评审发现新授权破坏旧单读回，scripts/rsi-intake.test.mjs 覆盖旧身份只读、禁止重提及新旧原文不能混用。

## 第十轮消除夹具指定的修订答案和失败数误读

scripts/rsi-intake.native.mjs 只按产品返回的建议替换。基底或目标摘要不符、重复命中时停止。tests/research-verification.spec.ts 覆盖两种方向、并列、等价历史和错误推荐再拒收。tests/research-source.spec.ts 覆盖旧历史缺表达式、重试上限及持久记录。独立重跑发现初稿实际失败六项，旧反馈只列前三导致误报。现在按完整测试清单核对退出码与计数，工具反馈和失败记录保留总数及全部失败项，原生用例核对第十项仍在。

## 第十一轮自动替换与授权

新旧原文不能混用。scripts/rsi-intake.test.mjs 拒绝无观测前缀的返修标记和擅自追加权限。tests/research-source.spec.ts 覆盖原生工具缺失、无写权限、第二次上报、换派、链接、输入变化、写前并发改动、错误建议再拒收。先记 attempted，写入返回后才记 applied，手工补交同摘要不得误记自动成功。tests/research-receipt.spec.ts 核对授权、时序及从登记字节重建的初稿。scripts/rsi-intake.native.mjs 同时保留建议和自动两条原生路径，后者验证只需一次初稿写入和上报。

## 第十二轮替换中断、清理重入和同摘要冲突

先持久化唯一操作标识和拒收，再取得 SQLite 写锁操作文件。修订与临时稿同一文件且原稿可核时，记录 applied 及文件身份。提交后清理，禁止用同摘要的新文件替代原修订。独立评审复现清理中断后同摘要抢占及临时稿尚在但备份消失两个漏洞，均已纳入 tests/research-repair-crash.spec.ts。tests/research-restart.spec.ts 强杀真实业务进程并重开原库，覆盖正常对账和权限、冲突阻断。tests/research-source.spec.ts 验证原生文件访问和上报重入。scripts/rsi-intake.native.mjs 经统一 RSI 门禁核对已存在的原生 Worker、有效指派与工具权限，恢复期间不派发模型任务。

## 第十三轮原指派丢失与文件替换

基线 251ec7b 在恢复文件后结束原指派并创建第二个指派。现在首任独立上报请求和拒收记录一起保存，清理后仍能续做，登记回执与报告提交时一并消费请求。重启时重新核权，读取和登记都检查原文件身份。独立评审指出核权后和登记时换入同内容文件曾误报完成，两例均已复现并修复。

构建后运行 node --test --test-name-pattern="native restart rechecks" scripts/rsi-intake.native.mjs，检查原调用断线、原指派唯一、交付复验。运行 pnpm exec vitest run tests/research-restart.spec.ts，覆盖清理前后中断、重复重启、撤权和文件替换。未验证整个宿主自动恢复。原始证据见隔离仓同级 round13。

## 第十四轮开发建议、失效记录与丢回执

基线 42aa09b 不展示开发失败，转绿后的旧消息和绑定任务问题的消息仍可能创建新单。早期扫描实现还会在新记录损坏时退回旧失败，接受改写来源后重算摘要的记录，阻止同一失败再现后的原消息对账。现在按开发运行标识查唯一回执，证据不确定时不推荐；同一问题仍有效且原消息有未确认的交办记录时允许延续原幂等身份。退出任务回复后才能发起调查。页面恢复可见时刷新，迟到响应不能重新展示已解决问题。

回归入口为 scripts/rsi-intake.test.mjs、scripts/rsi-intake.native.mjs、jarvis/dsh/instance-lifecycle-api.test.mjs 和 jarvis/chat-send-ui.test.mjs。后两项新增至 scripts/rsi-gate.mjs，门禁自测验证两套均执行。隔离仓同级 round14 保存红绿日志和独立反例复验。

## 第十五轮无回执误认与恢复原单

基线 7c02d1e 的聊天页未单独标示模型声称交办却没有回执，重复授权返回 resumed 后也未在该轮次保存原工单关联。当前仅在已核实的研发交办中记录 resumed，保持原命令、编号及时间，不消耗任务回复上下文。用户消息下方只从已持久化的新建任务回执生成状态。

jarvis/chat-send-ui.test.mjs 核对中断、重放、无回执及无关消息，scripts/rsi-intake.test.mjs 检查原消息与重发消息，scripts/rsi-intake.native.mjs 核对四轮页面交互、同一观测、真实用户来源及唯一父子单。隔离仓同级 round15 保留原始记录及独立复验。

## 第十六轮开发建议的源码授权

基线 ad804b9 没有源码预览。新增入口后，独立评审还发现三个缺口。绕过页面可交办未审查版本，残缺的源码标记可按普通请求处理，页面刷新会丢失有效授权草稿。网关现复核开发快照和授权原文，页面按观测与资格保留或撤销草稿。

scripts/rsi-intake.test.mjs 检查越界时无组织调用、无源码登记及原场景兼容。jarvis/dsh/instance-lifecycle-api.test.mjs 检查身份、重复参数和过期请求。jarvis/chat-send-ui.test.mjs 检查异步切换及草稿。scripts/rsi-intake.native.mjs 分别核对仅复验与允许一次自动返修的拒收、工单、交付版本和复验结果。

## 第十七轮首任研发初稿

在基线 3c17a4b 上，首任 Worker 缺少从原输入生成初稿的工具。新增源码观测授权、原生工具和交付用例。差异测试覆盖原测试全通过、授权撤回、输入变动、运行不完整、多种语义同时通过及工具调用取消。临时环境异常允许重新生成。通过原工具生成后，仍须经写入、上报、原测试复验和父级验收。

## 干净检出的完整质量门禁（2026-12-07）

9d284be 的全量检查发现管理测试在构建网关前加载编译产物，架构清单漏记 3 个模块和 6 个测试文件。该 Windows 宿主默认同时运行 15 个测试文件，另有 41 个用例超时。3fefa16 调整根命令的构建顺序并补全架构索引，2e66d01 将 Windows 文件并发上限设为 2，保留全部断言及用例时限。

在 2e66d01 的全新检出，用 Node 24.22.3、pnpm 11.7.0 离线安装锁定依赖后，直接运行 `pnpm check`。类型检查、构建、125 个常规测试文件和 218 项 RSI 专项通过。常规测试 2128 项通过，1 项非 Windows 凭据场景因平台条件跳过。RSI 专项零失败、零跳过，metrics、worker、operation-logs 均为 clean。完整退出码为 0。两次运行分别见隔离仓同级 round17/full-check.log 和 round17/check2/full-check.log，终态见各自 full-check-status.json。

## 第十八轮工单制品与隔离回退

- 授权回执须关联原用户消息、当前会话代次和持久登记。测试覆盖缺少或篡改登记、重用同文、改变会话或代次、失去查询权限。见隔离仓同级 `round18/binding-http-suite.log` 和 `binding-gateway-suite.log`。
- 安装时从本检出重建受信包，逐文件核对两份归档并重跑原测试。只改无关文件却同步更新归档摘要、调换源码或原套件均有拒绝专项。见 `round18/seal-green-final.log`。
- 增加候选成功重启后仍可撤回的回归。缺入口的红测见 `round18/deliberate-rollback-red.log`。成功用例核对四次同会话对话、原 HTTP 结果、第一次升级证据保留和另一进程并发撤回拒绝。篡改重启记录时持久登记 `recovery-required`，候选指针保留。见 `round18/deliberate-rollback-race.log`、`round18/deliberate-rollback-refusal.log`。已拒候选的原恢复用例见 `round18/failure-rollback-compatibility.log`。

## 2026-12-10 UI 性能与配置一致性防线

- **后台轮询唤醒停止组织进程与同步重排**：原 `composition.js` 每 5 秒轮询全量 `/api/system` 且 `layout.js` 每 15 秒轮询全量 `/api/system`，触发管理子进程反复启停与技能扫描；`drawTopologyLinks` 在 `ResizeObserver` 下直接同步交替读写布局。现改为不可见跳过、稳态只请求 `/api/system?view=topology`、任务动态 15 秒节流，以及 `requestAnimationFrame` 合批 Read/Write。回归由 `jarvis/organization-loading.test.mjs`、`jarvis/business-overview-data.test.mjs`、`jarvis/org-workbench.test.mjs` 与活体 25 秒稳态 Chrome 验证（`0` 次全量 `/api/system`、`0` 行 `management-open`）守卫。
- **日常对话模型与 `system-config.json` `root.model` 断层 & 缺失安全删部**：原 `PUT /jarvis/api/model` 只更新 `jarvis-dsh.sqlite` 而不同步 `root.model`，导致前端换模后启动集团中枢仍报错；且前端无子部门移除入口。现新增 `SystemControl.syncRootModel`（经 `PUT /jarvis/api/model` 联动更新持久与内存配置并保留下级与 `retiredParents`），并在 `[data-org-delete-zone]` 接入下级/运行阻断、内联停机、非脏表单名称确认与 `409` 冲突处理；由 `jarvis/process-runtime/control.test.mjs`、`jarvis/dsh/system-api.test.mjs` 与 `jarvis/org-workbench.test.mjs` 守卫。
- **HTML 根路径重写与独立宿主入口守卫**：`jarvis/dsh/index.mjs` 会将静态 `index.html` 中的 `href="/` 改写为 `href="/jarvis/`。`DSH 宿主` 导航链接 `[data-dsh-host-link]` 通过 `settings.js` 动态设置 `href = '/'` 并在内嵌 iframe 中自动隐藏，由 `jarvis/ui.test.mjs` 与 `jarvis/dsh/panel/client.test.mjs` 守卫。

## 2026-12-14 跨层委派拍板快照竞态、托管授权断层与 Router 会话膨胀防线

- **委派 `answer`/`append` 后的陈旧 `blocked`/`failed` 快照竞态（P0-1）**：在实单 `JW-9841bb809fd5` 中，用户回复委派待答问题后 `ticket.attention.answeredBy` 已置位，但子指派在子 Worker 产出下一份报告前仍保留答复前的 `report.state: 'blocked'`。原 `ticketStage()` 未检查 `!ticket.attention.answeredBy`，且 `InboundDelegations.snapshot()` 未结合 `waitsForPerson(ticket)` 与未投递控制输入过滤陈旧报告，导致向外暴露无 `question` 的 `status: 'blocked'`，触发假 `failure` 通知、父级 `result_review` 风暴及 `confirmStopped()` 误停活跃子 Worker。现由 [stage.ts](../../src/core/stage.ts)、[delegation-ingress.ts](../../src/process-runtime/delegation-ingress.ts) 与 [delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) 协同修复；经独立评审反例验证，`DelegationExecutor.apply()` 仅在子端已建单（`!!snapshot.ticketId`）且存在未结算控制命令（`!command.settled`）时跳过陈旧非终态快照，保留准入前拒单与命令冲突（`conflict`/`denied`）后的阻塞同步。回归由 [stage.spec.ts](../../tests/stage.spec.ts)、[process-delegation-races.spec.ts](../../tests/process-delegation-races.spec.ts) 与 [followup-after-admission.spec.ts](../../tests/followup-after-admission.spec.ts) 守卫。
- **上下文标签授权与「托管少打扰」跨层丢失及防伪造/防误唤醒（P0-2）**：原上下文标签仅注入前台 `promptContent`，`matter.involvement = 'auto'` 仅存于前台 SQLite，未透传至后台 `Gateway -> Trigger -> Router -> Delegation -> 子部门 Worker`，导致托管模式下子部门仍就常规可查证细节发起 `human_action`；且 `OrganizationGateway.query({ operation: 'search' })` 返回全量制品与历史造成前台上下文膨胀。现通过宿主认证的 `origin.userContext`（严禁模型参数注入、跳过全部 `[RSI-` 轮次、保持 `source.text === source.origin.originalMessage` 原字节不变、否定句防误授 `auto`、`saveMatter` 仅向活跃未完结 `workRefs` 同步追加托管策略、超 4000 字 `user_authorization` 置顶关键策略并暴露 `trigger/<id>/authorization` 分页读取）打通全链路，并压缩 `search` 摘要投影。回归由 [delegation-user-input.spec.ts](../../tests/delegation-user-input.spec.ts)、[projects-matters-runtime.test.mjs](../../jarvis/dsh/projects-matters-runtime.test.mjs) 与 [organization-gateway.test.mjs](../../jarvis/dsh/organization-gateway.test.mjs) 守卫。
- **无外部通道委派单无效唤醒与 Router/Jarvis 压缩阈值缺失（P0-3）**：无外部 `channels` 的 `via === 'delegation'` 子工单在提问或结单时唤醒本层 Router 只会触发 `No reply channel` 异常；且 `dsh-superagent-router-preset` 在 1M 窗口模型上沿用 0.8 默认压缩比导致单次路由膨胀至 41 万 token。现于 [notices.ts](../../src/app/notices.ts) 抑制无通道委派单的 `asked`/`ended` 冗余 `reportRelay`，并在 [cordis.patch.yml](../../cordis.patch.yml) 与 [setup-local.mjs](../../jarvis/dsh/setup-local.mjs) 为 Router/Jarvis 预设接入官方 `@deepseek-ai/dsh-compaction-basic` 与 `@deepseek-ai/dsh-compaction-tool-result-pruner` 阈值策略，由 [bundle-patch.spec.ts](../../tests/bundle-patch.spec.ts) 与 [profile.test.mjs](../../jarvis/dsh/profile.test.mjs) 守卫。

## 2026-12-17 项目管理下发回滚、快照竞态与布局裁剪防线

- **批量下发后置失败未回滚**：原 `chat.js` 在收到 `start` 帧时即以 `{ ok: true }` 结算 `admitted`，当上游 LLM 随后 503 失败并以 `done` 帧返回 `turn.status: 'failed'` 时，`project-hub.js` 未回滚导致事项滞留假 `active`。现由 [chat.js](../../jarvis/public/chat.js) 的 `submit` / `submitFromMatter` 返回 `settled` Promise 暴露终态结果与 `hasWork` 标识，[project-hub.js](../../jarvis/public/project-hub.js) 在 `settled.ok === false && !settled.hasWork` 时执行带 CAS 409 重试的幂等回滚。回归由 [project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs)（`failNextUpstream = true` 端到端用例）及无头 Chrome `verify.mjs` 503 回滚验收守卫。
- **陈旧 `GET` 覆盖 `PUT` 与窗口卸载异步渲染异常**：批下发后 `jarvis:turn-completed` 触发的在途 `GET /api/projects-matters` 若晚于后续 `PUT` 返回，会覆盖新保存状态；且 `projects-matters.js` / `context-tags.js` / `project-hub.js` 在标签页或 JSDOM 窗口销毁后若仍有在途请求拒绝并调用 `render()`，会抛出 `document` 已销毁的 `createElementNS` 未捕获异常。现于 [projects-matters.js](../../jarvis/public/projects-matters.js) 的 `sendMutation` 成功后递增 `refreshSeq` 作废旧请求，并在三模块全部异步回调及顶层渲染入口守卫 `typeof document !== 'undefined' && document.defaultView && root.isConnected`。回归由 [project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs) 与 [projects-matters-ui.test.mjs](../../jarvis/projects-matters-ui.test.mjs) 守卫。
- **多条 Toast 堆叠遮挡与 `.shell` 横向裁剪顶栏**：`project-hub.js` 原 `showToast` 持续追加节点在右下角堆叠遮盖 L3 抽屉与顶栏；且 `.shell` / `.workspace` 仅设 `overflow: hidden` 时，右侧「项目与事项」侧栏 `slide-in` 动画会推动 `.shell.scrollLeft` 偏移裁剪顶栏左侧品牌区。现已将 `project-hub` Toast 改为顶栏下方居中单条替换式，并在 [ui.css](../../jarvis/public/ui.css) 为 `.shell` / `.workspace` 增加 `overflow: clip`。由无头 Chrome CDP 脚本 `verify.mjs`（`shellScrollLeft === 0`、`toastCount <= 1`、`1440×900` & `1024×768` 截图目视检查）守卫。
- **跨 4 页顶部导航跳动与字重增宽偏移**：原 [index.html](../../jarvis/public/index.html) 中 `工作台`/`组织架构` 将 `<nav class="app-nav">` 包在 `.workspace-page-actions` 中而 `项目管理`/`运行日志` 置于 `justify-content: space-between` 中间槽，叠加 `.app-nav-item[aria-current="page"]` 从 `font-weight: 500` 变为 `600` 拉宽激活页签，导致跨 4 页切换时导航位置与宽度连续跳动。现统一 DOM 为顶栏居中直属子元素，并将 [ui.css](../../jarvis/public/ui.css)、[project-hub.css](../../jarvis/public/project-hub.css)、[composition.css](../../jarvis/public/composition.css)、[operation-logs.css](../../jarvis/public/operation-logs.css) 桌面端统一为三列对称 Grid（`minmax(0, 1fr) auto minmax(0, 1fr)`），选中态维持 `font-weight: 500` 并以 `text-shadow: 0 0 0.01px currentColor` 保持视觉粗细不变。由隔离与活体 `4318` 无头 Chrome CDP（跨 `#`/`#projects`/`#settings/organization`/`#logs` 四页 `.app-nav` 矩形增量全 `0`）守卫。
- **项目/事项误删不可逆与集团贾维斯后台轮次误用/缺工具防线**：原 `delete_project` / `delete_matter` 为硬删除；且若通过 Prompt 间接写项目或向 `background` 轮次开放 `jarvis_projects_write` 易在后台调度误改台账。现由 [projects-matters.mjs](../../jarvis/projects-matters.mjs) 维护可还原 `state.trash`（还原冲突自动重命名、不窃取已改派事项）并定义仅对当前 `root` 前台 `user` 轮可见且受 [runtime.mjs](../../jarvis/dsh/runtime.mjs) `gateway.origin(agent)` / `tools.guard` / 开关门禁保护的 `jarvis_projects_read` & `jarvis_projects_write`；由 [projects-matters.test.mjs](../../jarvis/projects-matters.test.mjs)、[projects-matters-runtime.test.mjs](../../jarvis/dsh/projects-matters-runtime.test.mjs)、[tool-catalog.test.mjs](../../jarvis/dsh/tool-catalog.test.mjs)、[gateway.test.mjs](../../jarvis/dsh/gateway.test.mjs) 与 [project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs) 守卫。
