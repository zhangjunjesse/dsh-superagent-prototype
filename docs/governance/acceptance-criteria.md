# 独立验收与故障恢复

### 2026-12-27 部门时间轴输出物（Wave 11）

再次复审按用户清单核对四项 P1 和 P2 第 1、3、4 项。用首次派往单部门且只在路由记录中指定目标的两层委派核对下级文件，用同一部门 100 份有效子工单统计分层查询次数。只在预览和下载时核验文件内容，时间轴只核对归属、登记、路径和文件状态，限制登记大小和检查条数。逐轮核对被替换的文件，补测带斜杠的标题、高精度数字和刷新后的清单。仍在原工作区验证，未部署。

首次复审按用户清单核对 P1 四项和 P2 第 1 至 6 项。原实现允许委派记录单独添加文件，缺少部分磁盘和归属检查，标题可能带本机路径，还会在每次刷新时逐次查询派工、反复解析登记文件。首次复验要求每个图标均有登记和可下载的文件，错误版本、缺失文件、错误目录、归属不符及本机路径不得显示。统计 100 次本地派工的委派查询次数、同一工单多次对外派工的批量查询次数和重复刷新时的登记读取次数，并测试缓存失效。

界面复验涵盖所有文字预览的大小限制、差异行数和长整数精度、键盘焦点、阶段隔离与相邻图标的位置。保持只读和原来的下载校验。继续在工作区验证，未部署。

用户要求在部门时间轴内查看、切换和下载输出物。基线 `2c6aed3` 的阶段条没有文件入口。本轮在 `feat/timeline-artifact-icons` 交付工作区改动。用本地工单库、文件登记和委派记录核对执行中、暂停、已完成及返工各轮的归属、去重和时间匹配。查询不得唤醒部门、打开管理服务或写入任务。忽略错误地址和损坏的记录，文件仍由原接口验证后提供。

用界面测试核对有无文件的行高和交接箭头、图标和清单、阶段详情、预览格式、加载中切换、焦点和定时刷新。文件内容和标题不能当作页面代码执行，HTML 预览须隔离。运行用户指定的日志接口、日志界面、日志存储、任务查询和中文文案五组测试。受控测试与实际使用分别记录，本轮不发布。

在 macOS、Node 22.23.5 下执行 `pnpm build` 和以下命令。首次分组检查时，本机不允许监听端口，任务查询有两项未能发出请求。现沿用日志测试的做法，仅在监听返回 EPERM 时用成对数据流执行原有 HTTP 请求和断言。另有两项依赖本机安装包的用例起初跳过，指定包目录后已实际执行。原有中文扩展名失败及新增反例见[防复发记录](regression-register.md)。

```sh
export TMPDIR=/private/tmp
export JARVIS_DSH_PACKAGE="$(cd ../../dsh-runtime/lib/node_modules/@deepseek-ai/dsh && pwd)"
node --test jarvis/dsh/operation-logs-api.test.mjs jarvis/operation-logs.test.mjs jarvis/operation-logs/operation-logs.test.mjs jarvis/dsh/task-visibility.test.mjs jarvis/plain-language-copy.test.mjs
```

复审前两次联合检查各通过 370 项，失败、跳过和取消均为 0。第二次用时 86.33 秒，日志与退出码在本地 `.artifacts/wave11/suites-final.log` 和 `suites-final.exit`。日志接口 22 项、界面 97 项、日志存储与统计 194 项、任务查询 27 项、中文文案 30 项。构建、改动脚本的语法检查及 `git diff --check` 通过。界面使用 JSDOM。Chrome 在启动时退出，系统权限限制使 WebKit 无法加载页面，未核对实际浏览器布局。未运行全仓 `pnpm check`。

复审修复前，后端专项 14 项中有 6 项失败，记录在 `.artifacts/wave11/review-tests-first.log`。新增界面检查也复现了预览、焦点、阶段和位置问题。修复后，独立只读复核又发现特殊换行符与损坏登记两种下载差异，已补测并修正。按上方命令重跑五组共 381 项，日志接口 25 项、界面 104 项、日志存储与统计 194 项、任务查询 28 项、中文文案 30 项全部通过。失败、跳过、取消均为 0，用时 79.43 秒。另跑 `node --test jarvis/dsh/parallel-task-visibility.test.mjs`，2 项全部通过。日志和退出码在本地 `.artifacts/wave11/` 下的 `review-suites.log`、`review-suites.exit`、`review-parallel.log` 和 `review-parallel.exit`。10 个改动脚本的 `node --check` 和 `git diff --check` 通过。

再次复审修复前的工单、文件、标题和界面反例分别见本地 `.artifacts/wave11/` 中的 `routing-before.log`、`file-bounds-before.log`、`final-titles-first.log`、`final-ui-before.log`。改动委派查询期间接口测试有 4 项失败，完成分层查询后后端两组 57 项全部通过。另补测已选本地但尚未开始执行的任务，以及清单变短且阶段编号同时改变时的焦点，首次各失败 1 项，修复后 4 项相关检查全部通过，见 `final-focus.log`。空缓存下的文件读取次数及受控计时见 `file-bounds-cold.log`。

再次复审最后一次按上方命令执行，日志接口 27 项、界面 107 项、日志存储与统计 194 项、任务查询 30 项、中文文案 30 项，合计 388 项通过，用时 77.40 秒。另跑 `node --test jarvis/dsh/parallel-task-visibility.test.mjs`，2 项通过，用时 1.37 秒。两次失败、跳过、取消均为 0。日志和退出码保存在同一目录的 `rereview-suites.log`、`rereview-suites.exit`、`rereview-parallel.log` 和 `rereview-parallel.exit`。10 个改动脚本均通过 `node --check`，`git diff --check` 通过。本次仍用成对数据流执行受端口限制的 HTTP 测试，用 JSDOM 检查交互。未运行全仓检查，未发布。下一步需在实际浏览器核对不同宽度下的图标位置、清单和键盘操作。

### 2026-12-26 标签库的分类管理与卡片删除

基于 `7b407cc` 和工作区已有的分类与标签删除改动，核对两个编辑入口、空分类删除、移动或删除分类下的标签、最后一个分类、卡片取消和确认。以实际请求、保存后的列表、当前分类和消息所选标签为准。旧列表不能覆盖新保存，旧草稿或旧确认不能借用新版本覆盖其他窗口的更新。冲突时须保留草稿，能比较、采用最新内容或在原记录删除后另建，读取失败可重试。检查键盘焦点、退出顺序、组织分类与部门标签保护。用指定 Node 分别运行标签、标签界面、运行时、中文文案和消息发送测试，只验证本地改动，不发布。

修复前曾复现后台刷新让空分类的旧确认删除新标签，首批界面回归有 6 项失败。草稿和确认现按用户看到的列表版本提交。Node 24.24.0 运行 `node --test jarvis/context-tags-ui.test.mjs` 通过 17/17。界面由 JSDOM 驱动，端口受限时 HTTP 使用成对数据流，保存使用 SQLite。证据上限 L3，仍需在实际浏览器核对键盘与指针操作。

### 2026-12-21 部门委派上下文

对照返工单首派与第九次派工，核对原话、集团交办摘要、事项与范围、补充输入、关键决策、交接版本、重派和停止边界。短备注不能替代完整交办，摘要不得授予权限。旧记录不改写。续派仅复用同工单、同目标、同权限且已安全结束的接单会话，不能串入日常对话、并发派工或隔离会话。完整历史应可按权还原，重复文件清单不得逐轮全文进入模型。检查压缩前后真实来源、伪造消息拒绝、接单失败复核和重启去重，分列原记录回放、隔离测试、实机生效与未完成部分。不得重放外部业务操作。

## 研发前锁定

按需求记录当前版本、授权范围、实际入口、成功与失败条件、业务不变量、禁止副作用、样本与对照、验证方法、预算、停止及回退条件。评审者独立取得原始需求与证据，主动挑战假设。标准变更保留原版和批准依据，不得事后迁就方案。

## 交付时实测

1. 核实真正执行者，分别标注观测、决策、研发、测试、发布、更新、回退和后续触发。构造样本、预制补丁、固定决策、模拟授权、人工搬运和会话内监视仅能证明各自实验范围。核实交付物包括所需模块，在干净环境从正式入口复演。
2. 同时检查授权范围、实际效果、回归、用户路径、性能、成本及稳定性。开放式任务不能仅以预设补丁判等。逐项核对操作权限，并独立验证最终状态。覆盖未见样本、无需改动和错误提案。工单完成后独立验收，拒绝须有具体反馈、可追踪的修订版本与停止条件，重试不得重复派单。
3. 发布要核实目标实例实际运行的版本、关键用户操作、历史状态和重启后行为。生成包、切换目录、健康探针或单次自检均不足以证明运行实例已接管。各项授权独立核对，不从任务权限推导发布权限。

## 故障与恢复

设计时按风险逐项列出正常、失败、中途退出、重启、断网、磁盘失败、重复、并发冲突、超时及回退再次失败。记录适用项的故障注入、预期和结果，不适用项说明理由。关键操作须有持久化身份与进度、防重复、并发保护、有限重试、停止条件、重启恢复、对账和完整记录，不能依赖当前进程存活。

逐项比对受影响的源码、配置、数据、文件指针、实际进程和版本、工单、执行记录。全部核实一致才能报告回退成功。任何失败标记恢复不完整，无法核实标未知。保留备份、原始异常和恢复异常，阻止依赖该状态的后续危险操作，直至重新核实。

## 第十八轮度量制品验收

暂存须能关联原授权消息、会话代次、父子工单、研发指派和固定制品。归档须能以当前受信包及原测试复核。隔离安装在同一 profile 依次验证旧模块、候选、候选重启和撤回，再以四次真实聊天、完整历史、相同 HTTP 输入、实际加载模块及进程退出证明效果。保留第一次升级记录和单独的主动撤回结果。错误归档、过时代次、修改后的宿主回执、重复操作和冲突须被拒绝，无法确认恢复时保留现场。判定组合是否通过时，沿同一受控工单的候选 SHA 串起整条证据。全仓门禁和独立审查另行留证。

## 2026-12-21 Router 故障和可见性

要求原始候选和待复核请求均能按可信消息身份识别终局错误。不得修改 Worker 的报告、人工问题、证据、授权和原截止时间。取消、过期、已决、冻结、其他工单和重复事件不能引发重派。有限重试须保留同一请求身份链，进程重启后有去重依据，超限可见。组织内唯一编辑位置须沿原模型保存机制，切换保护草稿。按截图路径在运行日志核对真实事项、续办、后到清理与模型错误，在组织状态区分休眠与手停。专项回归、现场回放、独审、全检与实际发布分列。

针对同一事项的验收误报，须区分团队报告、实测记录和用户确认。派工与复核需写清目标版本、用户角色、起点、入口、动作、刷新后读回及下游结果。后台没有实测条目时，不能自动生成「已完成更新生产」。两个验收入口均应标注待核对。文字记录本身不能证明真实操作，生产验收须另附独立证据。

复审反例为「五条结论都非空，只有上线和探活，无用户操作」。生产后台的送验请求须能把版本、角色、入口、动作、读回和证据定位逐一引回同一工单同一份结果。混用不同结果、前序工单、失败消息及集团自行编写的记录均不能作为该结果的引文。保留原始回执和人工验收权，引用完整性不等同独立实测通过。

### 继续交付核对

保留既有拒绝、手动停止、权限及超时约束。补足测试宿主与实际材料协议一致性，完整运行 pnpm check 和组织专项。发布前须核实独立复核、当前加载版本、可恢复备份及在途工作保护。发布后复查 4318 实际资源、就绪状态与原工单是否唯一续接、下发或明确报错。天天积分以普通用户分别操作提醒列表与详情弹窗，记录重启或刷新后日历、积分和状态。未经生产实测继续标记未验收。

### 恢复、日志与停止优先级

- 已确认运行的中枢在清理失败后，启动重试需先完成旧清理，再读原设置并验证模型。先前的异步清理未结束时不能恢复聊天。严禁自动转为手动停止或另派一张票。
- 工作台、组织列表、侧栏和运行详情须使用同次失败的恢复标识。手动停止、重试再次失败、其他部门、已经使用过的标识均不能使旧操作生效。普通启动与配置校验照旧。
- 委派历史索引合法为空时照常归档，不臆造授权关系，不丢同页前后记录，不重复归档。对照现场工单查看跨部门 Router 错误，历史错误不应让已结束的前序工单变成运行中。
- 4318 的安装验证覆盖实际载入目录、文件摘要、组织、原始工单、分派与交接记录。模型提供方拒绝请求仍是业务阻碍。单次评估的重试次数和 Core 过期后重新排队次数分别核对。

当远端真实失败报告触发的原复核也因模型失败时，恢复只能投递复核。需再次证明提交已接纳、各个生产方仍属于当前派工、结果为已核实的完成或失败且至少一个失败、原报告和凭据一致。拒绝普通错误报告、超时未接纳、手停、替换、交接、待人工、更新输入、未决命令、撤权、暂停和已变更结果。保留原失败、原子单和原决策权限，不代替用户发起重试或验收。

#### 2026-12-21 部门接单状态的现场复核

在工单的部门链路逐项核对已受理、等待受理、确定未接单与已被替换的历史失败。当前指派的提交回执确定失败且无子票时标明未接单。旧派工结束后保留可检索错误、历史标记和报错数，不覆盖当前派工。缺少双端凭据、冲突、答复中、已接单、其他事项均不能套用失败结论。沿用现有接口和读取权限，不写任务或改变工单总状态。

格式校验应在接单事务前拒绝首段带数字的名称。通过原接单工具更正时必须重新执行原有授权和校验，错误时无票，合法改名仅开一票。不得把正确动作、同批其他项、人工批准或权限错误当作可重试的命名错误。已换派、停止和迟到结果仍按原规则处理。

#### 2026-12-21 交付通知与复验补充

同一研发请求必须可从重开的聊天中下载唯一授权成果。原始用户请求和原回执保持绑定。通知到达后，文件按既有规则随同一工单的最后一条引用展示。已关联事项保留事项入口，合批不能让普通事项文件混入独立研发下载列表。缺回执、不同会话或代次、外来文件、未登记地址不能通过研发文件校验。链接展开、地址、真实下载字节、摘要、工单及派工必须分别一致。历史只读投影不得授予新的决策、发布或重试权限。

天天积分对未来提醒增加家庭本地日期跨日场景。覆盖编辑停留、已改未保存、鼠标和空格跨日期松开、请求送达才跨日、提交中继续输入和同一请求重放。提示与将写入的状态不一致时应拒绝并保留草稿，不能产生额外积分、回执或推送。只在相同构建上核验 UI、实际写入、重新打开和不变项。分开记录独立隔离候选与组织真实 PR。

本机 4318 换版须先核实旧版和新版源文件、构建产物、同版完整检查、专项、隔离双启动和独立复审。核实无在途工单、待执行动作、活跃会话及未完成外部操作，正常退出后校验离线备份。切换后验证实际插件、页面资源、集团就绪、组织数量和设置修订号、原工单及其重试次数，逐项核实用户选择的模型。以浏览器实查两张工单的同一事项、前序和续办、失败来源与 Router 入口。业务发布仍须另外核实对应构建及用户可见路径。

同一数据库内连续分块读取只允许复用不变的解码数据，接单来源、当前上级、授权、票据、派工、路径及版本仍实时检查。要求覆盖同连接和另一连接写入、事务回滚、授权上级改变、命令回执变更、切换委派、返回值突变及原始数据缺失。保留逐块前后校验和总时限，按相同条件记录读取次数和时长，现场交付与受控测试分开。

### 本地 DSH 退出时的会话清理

经本地启动器启动的 Jarvis 在集团运行状态下退出时，先阻止新写入，确认组织挂起、日常会话及原生后台任务安全停止，完成持久化及运行日志收尾，最后才通知宿主退出。保留使用者选择的模型和原运行意图，手动停单不得重放。旧协议和非本地宿主入口保持兼容。检查在途请求体、初始化和重复信号、同一进程不同启动代次、插件重载、写盘失败和重试。收到不可信状态或未确认退出时不得将其显示为成功。新本地协议不允许用强杀掩盖超时。通过独立实际 DSH 实例验证连续启动、正常退出、注入单次失败后的诊断与同代重试，再独立检查 4318 的授权和状态。

### 2026-12-22 UTC　项目管理首屏

在同一历史副本、同一真实 Chrome 操作路径对照加载用时和请求数。无业务变化时首次打开只需一次成功的列表读取，历史分页不额外刷新。实际状态变更要能刷新，有在途更新不得丢最后一次变动，慢旧响应不能覆盖写入或编辑，初次加载失败允许重试。对比原有组织、项目、事项、附件计数及关联工单是否可追加，保留旧版兼容、状态和授权判定、写入与反馈路径。列表读取无需推进调度、生成目标令牌或拉取工单详情，同一组织的读取可批量完成。通知检查只查相关绑定，覆盖无委派、历史并行、回滚和写入后的可见性。对比原 30 单 58 条委派的每轮读取量和耗时，分开报告受控测试、整套检查、独立复核和开发实例实测。

### 2026-12-22 UTC　组织模型首屏

沿用 4318 工作台进入组织架构列表，记录首次显示与最终值、耗时和接口次数，对照已保存的 Router、Worker、并发及大脑，七个受影响组织全程不能误显旧值。慢组织或慢目录不阻塞其他已确认结果。模拟空设置、旧版、读取失败、断流、过期响应、重试与导航，完整配置返回前不得写入。对照原 Store 设置及版本，检查读取无业务启动、无配置变更。验证失败保留旧版及原记录。

实测依据为[组织页复验](regression-register.md)的 live4–6 和 post-ui。另保留两次拦截请求时的异常和一次验证脚本失败记录。实机核对列表与持久化设置，故障注入、旧版兼容和多组织阻塞采用独立受控测试。没有修改真实设置进行写入试验。

## 2026-12-23　共享会话与同版准备复用的专项验收提案

[上下文 C1–C5](../delegation-efficiency/context-management-spec.md) 暂缓实施。[准备复用 P1–P6](../delegation-efficiency/preparation-reuse-spec.md) 完成[首轮独立设计评审](../delegation-efficiency/preparation-reuse-review.md)，仍有阻断项。隔离复核确认已选并行组中单个目标缺必需条件会阻止本批提交，尚未验证原 Router 另派独立职责的完整流程。两项新增验收均未执行，继续叠加在[原验收矩阵](../delegation-efficiency/verification.md)上，保持原有安全约束和样本范围。

- **C1–C4**　为不同工单放入可区分的来源标记。核实际请求、工具结果、压缩、重试与终态回执。分别检查同一组织多单交错和同一 Worker 的长任务。撤权后，摘要、原文回读、附件及旧响应续写均不能带回失效内容。
- **P1–P5**　公共准备、受权领取、独立执行按各自原始事件分别计数。用缺配置、跨环境旧证明和不可见入口作为反例。提醒样本从普通用户页面验证提前完成、刷新与重登、日历与积分流水，保留当天和逾期、取消、改期、删除、重复恢复与兑换确认等原检查。真实助手仍需真实调用证据。
- **C5、P6**　冻结同一交付终点和对照条件，沿用[实验协议](../delegation-efficiency-experiment-protocol.md)。分别核对交接开工等待、整单用时和非缓存输入。时间区间按实际依赖去重，配对降幅取各对降幅的中位数。无分母、混合归属、未完成与缺报分别列示。保留冷、热分层及全部失败样本。离线检查与六对校准都不得作为正式收益结论。

两项联合反例为换版和权限收窄同时发生。旧引用不得解锁新版本，缓存和检查点不能扩大读权，原有待处理输入不能丢失，未知外部写入不能重放。恢复不完整不得报告成功。

**#31 用户修订的执行顺序，待验。** 管理部派工不填文件、路径、阅读清单或材料条件。空目录、缺基础版本时，真实测试 Worker 先接单，再按岗位 SOP 查询。只允许本人有权查看的资料进入目录、历史回读、工作区和模型输入。验证越权、换人和撤权。逐项执行前核验依赖，不把资料齐备设为整组派工或首次投递的条件。

- 测试 Worker 查不到基础代码，立即沿原单问直属上级。质审还在进行时上级已收到求助。测试可先设计用例，依赖该版本的页面实测为零。上级协调补齐，测试自行取用、核验并续办一次，无需用户重派。重启、重复答复和迟到答复不得重复执行。
- 用 2 个和 8 个目标验证各部门独立取件。单改测试部资料需求不改变管理部派工，不要求质审持有测试专用材料。原整组派工授权、独立验收、用户路径和 P1–P6 保留。T07、T10 按[新旧流程分别复核](../delegation-efficiency/verification.md)。开工等待仍计到对应检查真正执行，禁止用 Worker 提前启动代替提速证据。

**#31 执行方案的新增待验情形，2026-12-23。** [A–E 与复验条件](../delegation-efficiency/preparation-reuse-spec.md#接入顺序与验收)叠加于 P1–P6。上级在并行期间实际处理求助。相同条件的补件仅一次研发接单，接收方分别核权。一次指派可分次领取同版材料。等待、重试、答复同时发生时不重复执行。阻塞、失败、停止和完成均需核对求助是否遗漏。真实失败报告、后台取消或旧版本证据不得进入成功验收。未运行新流程。

**#31　本地开发复验。** 沿用 P1–P6、A–E。补验换指派前已送达但未读、等待接手时上级早答复、缺件补齐前误确认、补件撤权、清理未完成、管理部冒充实际执行者、历史失败被当作当前成功、旧要求和后台取消误送验等反例。[证据与未完成项](../delegation-efficiency/verification-results.md#worker-first-31)分别列出。用户手动决定保持独立。

**#31 实现复审后的复验。** 沿用[九项关闭条件](../delegation-efficiency/worker-first-implementation-review.md)。补验部署目标与作业环境一致、未选事项不得批量关闭、验收后打回、换号重投、其余成员不变，以及对同一批作业分别检查未冻结、旧格式和带 BOM 的原件。整批初次仅一项缺证时须显示逐项进度，只重查该项，全部证据满足前不得宣布整批完成。

**4318 消息回执与重复询问，2026-12-23 UTC。** 区分同一次重试、过期提交和其他会话。有效旧回执能消除待确认，未确认时不得误消除。可识别的通用封装应兼容，冲突及残缺流应拒绝。重复检查 127 次、重启、换序和模型别名不得绕过暂停，切换有效模型仍核验授权和投递确认。见[排查与复验](../delegation-efficiency/verification-results.md#stream-4318)。

**组织休眠图标，2026-12-23 UTC。** 普通停止、手动停止、启动、清理失败和运行不得出现休眠月牙。轮询变更状态后图标和文字应同步。保留原来按进程状态筛选、计数和启停的行为。窄栏的组织名不得因图标宽度变化移位。

## 2026-12-23 · 派工核验与应用凭据

- 同一宿主、两级上级、三业务进程。串行及三路并发分别执行 147 条独立 Bash 命令，各自对照逐次路径。复用时每级仅查一次，执行部门逐条核对，命令各启动并写入一次。两组累计等待和 P95 均须下降，保留每轮失败。撤销先于启动则零启动，执行在先只查停。超时、拒绝、迟到、资料失效、改派、回滚、强退、旧协议、关闭复用和重启均不得越权或重放。验收入口和未测组合见[专项记录](../delegation-efficiency/operation-permits.md)。
- [项目测试凭据](../delegation-efficiency/application-model-credentials.md)需在真实候选上证明一次配置、两单隔离复用、全链无明文、逐请求预算不超支、撤单后零新增请求、未知结果不重发。模型回执须与同一步骤的页面结果和业务变化对应。独立验收和 CI 分别核对。

**2026-12-23 [项目测试密钥](../delegation-efficiency/project-model-test-results.md)，发布前记录。** 按原方案核验一次配置两张工单，同一版本的真实请求、应用消费、浏览器业务变化缺一不可。错身份、错版、过期、撤销和超额不得发出新请求。结果未知不重发。仍需真实账号、隔离检查、跨平台回归与独立复核。

**2026-12-24 UTC，[4318 本机更新](../delegation-efficiency/project-model-test-results.md#local-4318)。** 实测端口、运行代次、集团接收对话状态、26 份资源、13 个组织的 39 项角色设置及实际项目入口。历史日志与命令逐项比对，区分原工单自动续办及重复执行。真实测试服务不可用时说明原因且无密钥绑定或请求。未替代真实两单与撤销、轮换、隔离和计费验收。

## 2026-12-24 UTC · 全局凭据

- 工作台由一个入口管理变量名、描述和值，无项目或组织选择。新建、搜索、改名、改描述、换值、删除、重启、旧版本冲突和失败清理可验证。请求须来自原工作台会话，值不经查询返回，禁用浏览器草稿。
- 实际贾维斯、部门委派会话、Router 和 Worker 均可查名称及描述。两级转交不提交值。管理和执行部门各自按名运行程序，核对真实环境值。其他命令以及并发的不同请求不得继承。未配置、撤销、变更或缺失宿主密钥不能放行旧凭据。
- 确认会话、模型请求、部门 IPC、任务日志、命令输出、后台任务与普通文件回读。覆盖非零退出、短值、轮换、凭据跨行、跨页和重叠分页、日常对话 JSON 及不含凭据的报告。
- 不增设凭据级鉴权，不提升命令能力，保留原收费验证与撤销约束。开发阶段在隔离环境用随机值验证，不发真实收费请求，不启停 4318。见[检查步骤及边界](../delegation-efficiency/global-credentials-results.md)。

**2026-12-24 UTC · 本机全局凭据更新**

按随后授权执行[本机 4318 更新验收](../delegation-efficiency/global-credentials-4318.md)。核对同版资源、登录工作台的菜单和空白表单、列表不返回凭据值、匿名读取被拒、组织和历史保留。写入和执行用隔离工作区的随机值验证。

### 2026-12-24 UTC · 旧消息中出现过新登记的凭据

用户在同一工作台登记曾发过的密钥，随后仅提及凭据名称的消息连续两次被拦截。验收要求同一会话保留用户原始记录和原工单，下一轮模型只看到遮盖过的历史文本，当前消息、上下文标签、请求绑定、其他历史和工具权限保持。涵盖换值、删除、进程重载、重复发送、重叠匹配、原生会话投影、权限失效和凭据提供方故障。不能把历史遮盖当作新输入、授权或派工，不能为通过测试跳过最终发送检查。用随机值和本地受控模型验证，不外发用户内容、不重放工单。

### 2026-12-26 · Wave 6（U-12）组织管理与运维

1. 只在集团的用户对话中提供三个可单独关闭的工具和相应固定说明。关闭组织管理、换会话、子作用域和后台反馈均不能越权。验证取消、重试、开关持久化和工具移除。界面分组与文案检查一起运行。
2. 从原组织管理服务核对层级、职责、模型、工具、技能及运行状态。新建不启动，提示词保存失败须保留并报告已建部门。验证复制计划、名称冲突、版本冲突、移动受阻和保存后再查。不允许通过对话修改工作目录、命令、来源或凭据。
3. 用真实任务引擎读写、预览、重开并对照历史版本。核对沟通、范围、交付、具名操作流程、指定内置段落及其原始版本，验证增删、恢复默认、占位符检查与并发冲突。集团日常提示词只影响后续轮次。分别验证分派模型与模式、规则、执行模型与并发，以及工具与技能的实际应用或等待状态。部分失败保留逐项结果。
4. 删除以外的明确变更不额外确认。删除须绑定同一对话、同一部门、准确名称和组织版本，只能在说明影响后紧接的下一条用户消息中确认，十分钟内一次有效。验证缺失、伪造、同轮、过期、重用、跨对话、改名及重新检查时状态变化。存在下级、目标或上级未完全停止时不给确认码。集团不可移除，删除后保留历史、工作目录及原上级。
5. 启动先上级后下级，停止先下级后上级，跳过已达目标的部门。禁止停止、重启集团，整组停止明确跳过集团。核验逐项状态、等待设置、失败后续办和真实进程。对照 `jarvis/dsh/org-management-tools.test.mjs`、对话、提示词、工具目录、管理接口及界面专项，区分实测、受控输入和未验证范围。

#### 本地核验环境与命令

2026-12-26，基线 `806d1cd`，使用指定 Node v24.24.0、已安装的会话服务和现有编译产物。以下命令在本轮工作树根目录执行。

```zsh
NODE="$(cd ../../worker-first-31/node_modules/node-darwin-x64/bin && pwd)/node"
export JARVIS_DSH_PACKAGE="$(cd ../../dsh-runtime/lib/node_modules/@deepseek-ai/dsh && pwd)"
export PATH="$(cd ../../finish-repair/powershell/bin && pwd):$(dirname "$NODE"):$PATH"
"$NODE" --test --test-concurrency=2 jarvis/dsh/{org-management-tools,runtime,prompts,prompts-api,tool-catalog,read-capabilities,system-api}.test.mjs jarvis/{dsh-tools-ui,plain-language-copy,prompts-ui}.test.mjs
"$NODE" --test --test-concurrency=2 jarvis/dsh/{lifecycle-native,credentials,projects-matters-runtime,recent-reports,close-retry,runtime-lifecycle,lifecycle-suspension}.test.mjs jarvis/process-runtime/scoped-save.test.mjs
"$NODE" --test scripts/rsi-gate.test.mjs
"$NODE" --test jarvis/plain-language-copy.test.mjs
"$NODE" --test jarvis/chat-send-ui.test.mjs
for file in $(git diff --name-only -- '*.js' '*.mjs') jarvis/dsh/org-management-tools{,.test}.mjs; do
  "$NODE" --check "$file" || exit 1
done
git diff --check
```

首次独立评审前，前两组分别通过 192 项与 109 项，清单测试通过 1 项。单跑文案通过 30 项，已计入第一组。这些数字只描述评审前的版本。

原生会话中，同一轮连续调用两次删除没有改动组织，下一条用户消息确认后才删除。默认版本与 21 次保存共 22 版，原接口分页返回 20 版和 2 版。复制计划生成后改变源提示词，原服务拒绝保存，组织数量和版本均不变。原生模型响应和部分状态输入受控，未调用外部模型。系统不允许监听本机端口，受影响的 HTTP 测试使用成对数据流，保留原请求、响应与权限检查。未执行会重新构建 `lib/` 的全仓检查，未部署或进行发布回退演练。

开发中组织专项一度为 17/19，首轮十组为 187/188。修正了测试环境的工具与会话清理接口，删除后改用只读方式逐版核对历史，未假设能直接用旧编号恢复。之后十组通过 190/190，再加入跨页历史和复制竞争两项。清单测试中有两次子进程运行超过 12 秒。保留原时限，单独复跑两次均通过。额外项目测试的基线与处理见[防复发记录](regression-register.md)，权限及恢复边界见[已知限制](known-limitations.md)。

### U-12 首次独立评审后的检查记录（历史）

首次独立评审发现 0 项 P0、9 项 P1、9 项 P2，结论为不通过。当时的修复范围为 P1-01 至 P1-09 以及 P2-01、02、04、05、07、09。以下记录仅对应第二次评审前的版本。

1. 删除只认同一对话与部门的最新确认码。失败、重新申请或被阻止后原码失效。签发轮次必须已完成并有可见回复，失败后重新生成不能补足授权。重试只保留组织查询，不能写入或启停。保存日常提示词前取消必须不写入。
2. 手动停止整组要把休眠部门改为明确停用，全部失败不得显示部分成功。冲突后重新查询，再处理原范围内的其余部门。
3. 当时检查了传入预览信息和版本时的冲突处理，以及先改分派、最后保存规则的顺序。第二次评审又发现省略版本和开启自动分派时的问题，现行要求见下文。
4. 读取指定提示词版本与历史分页。保留原有内置段落修改依据，核实默认内容变化。内置技能不可移除，内容未变化不新增版本。集团助手名称使用同一名称校验，核对组织、对话提示词、页面标题和并发修改。
5. 按实际开关提示能否启动、管理组织或修改项目。保留待答问题未提供文本时的默认提示。记录指定测试、额外检查和未验证范围，不依赖临时目录留存。

#### 第二次独立评审前的本地验证（历史）

| 测试范围 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|
| 组织工具、运行时、提示词、权限、管理接口及界面，共 10 个文件 | 218 | 0 | 0 |
| 原生会话、凭据、项目、汇报、恢复、启停及组织保存，共 8 个文件 | 110 | 0 | 0 |
| 自动检查清单 | 1 | 0 | 0 |
| 额外的聊天页面检查 | 61 | 0 | 0 |
| 单跑中文文案，已计入第一组 | 30 | 0 | 0 |

指定的 19 个文件共 329 项，加上聊天页面共 390 项。20 个脚本的语法检查及 `git diff --check` 通过。依赖链接目标未变，`lib/` 内 25 个文件的 SHA-256 校验值与本轮开始前一致。

用当时修改前的组织工具运行同一批 13 项测试，原版本全部失败，修复后全部通过。另有 6 项在会话与组织工具尚未接通时复现旧行为。首次联调 6/7，测试先清理了组织目录，调整关闭顺序后通过 7/7。三文件联测初次 83/84，修正文案以保留原角色标识后通过 84/84。另一次交叉检查在部门运行中交错读取职责和更新组织，原先读取旧职责却得到新版本，测试 0/1。在读取部门时同时固定版本后原场景通过 1/1，已在第一组复跑。上述专项测试未跳过用例，部分 HTTP 测试因系统限制使用原有配对数据流。没有执行发布、线上使用或外部模型质量验收。

### U-12 第二次独立评审后的验收要求（历史，复制参数按第三次评审补齐）

第二次独立评审确认 P1-02、03、04、08、09 已修复，仍有 0 项 P0、5 项 P1，其中 P1-10 为新增问题。本次还处理 P2-01、09、12、14。当时的评审结论为不通过。第三次评审结论和本轮验证见下文。

| 操作 | 必须来自本次查看的内容 |
|---|---|
| `clone` | 必须沿用 `copy_plan` 返回的三个字段。用 `revision` 核对组织版本，用 `planDigest` 核对复制内容，用 `requestId` 识别重复请求 |
| `update_info` | 改部门资料时以 `systemRevision` 填写 `revision`。集团助手改名还需 `assistantRevision`。按第四次评审要求，只改并发数时必填 `settingsRevision`，`revision` 可选 |
| `update_prompts` | 任务引擎用 `promptRevision`，日常助手用 `rootPromptRevision`，均填入 `baseRevision` |
| `update_engine` | 修改分派、规则或执行设置带上 `settingsRevision`，修改工具或技能带上 `capabilitiesRevision`，同时修改须两者齐备 |

1. **P1-01、P2-14**　签发确认码的原始回复须已完成，去掉 `jarvis-matter`、`jarvis-actions` 和空白后仍有可见文字。每项测试单独领取新码，分别验证同轮、跨对话、名称错误、过期、仅有内部指令、用户中途说“别删了”后再用旧码均无法删除。后台通知不占用下一条用户消息。失败或重发后不能沿用同一对话同一部门的旧码。
2. **P1-05、06、P2-12**　缺必填版本或复制摘要返回 400，提示先查看。版本或复制范围变化返回 409，不能擅自换成最新版本继续。集团助手改名与并发数一同提交时，若名称保存冲突，结果须用 `unapplied` 列明未处理的 `concurrency`。
3. **P1-07**　管理页按设置分项核对版本。对话工具另核对同一部门的设置总版本 `settings-revision`。只读一次设置，首次写入使用调用者提供的总版本，后续依次使用上次保存返回的总版本，同时保留原 `Settings.save` 对每一项的版本检查。从非自动切换为自动分派时先保存规则，再保存分派设置。已经自动分派或其他情况先分派再规则。之后处理执行设置，工具和技能单独核对版本。每次保存前检查取消。
4. 分别验证从观察改为自动时，规则已保存但操作被取消，或规则写入失败，两种情况下都保持观察模式。另验证先保存观察模式后，管理页抢先开启自动分派，后续规则写入须返回 409。核对每项结果，不假定已保存内容会自动撤销。
5. **P1-10、P2-01**　整组操作逐个核对从集团到目标的完整上级路径。整支迁移时，分支和直属上级未变的后代都跳过。上级启动失败或受阻，不能继续启动其下级。任何操作报错后重新查询，覆盖 503 和 409。无法核实当前层级就跳过。没有成功且有失败时整组报告失败。
6. **P2-09**　检查验收记录、防复发记录和能力矩阵，区分历史统计、本轮验证与待独立复验的结论。复跑使用上文命令和仓库内测试，不依赖临时日志。

#### 第二次独立评审后的本地验证

2026-12-26，使用上文指定的 Node v24.24.0 和现有编译产物。五次运行均正常退出，无取消或待办用例。

| 核验范围 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|
| 组织工具、对话、提示词、权限、管理接口和界面，10 个文件 | 251 | 0 | 0 |
| 原生会话、凭据、项目、汇报、恢复、启停和组织保存，8 个文件 | 110 | 0 | 0 |
| `scripts/rsi-gate.test.mjs` | 1 | 0 | 0 |
| 额外核对聊天页面 | 61 | 0 | 0 |
| 单独复跑中文文案，已计入第一组 | 30 | 0 | 0 |

指定的 19 个文件共 362 项，加上聊天页面，去重后共 423 项。对全部 21 个改动脚本执行 `node --check`，并执行 `git diff --check`，均通过。用 `readlink` 核对依赖链接目标，用 `shasum -a 256` 对照运行前后 `lib/` 的文件清单及内容，25 个文件均未变化。

真实管理服务下，规则保存后取消或规则保存失败时，部门都保持观察模式。在运行中和已停止的部门分别插入管理页改动，后续规则保存均返回 409，原规则保留。另验证重复保存相同设置不会错误地推进总版本。整组操作中移动整支部门后，原分支和下级都未启动。模拟 503 时用真实组织变更核对后续部门收到的新版本。删除测试覆盖原生会话中请求、撤回、拒绝旧确认码和重新确认的全过程。

只核验了上述本地范围。测试使用受控的模型回复和故障时机，未验证真实模型对授权的理解。未执行会重建 `lib/` 的全仓检查，未发布。下文另记第三次评审。

### U-12 第三次独立评审后的验收与验证（历史）

第三次独立评审确认上一轮五项复现通过，又报告六项并发或边界问题，以及 P2-09、P2-12。第四次评审结论见下文。下列检查使用本地工作树、指定 Node v24.24.0 和重新构建的 `lib/`。

| 问题 | 必须核实的行为 |
|---|---|
| P1-01 | 回复中只有完整或未写完的内部操作标记、空白或不可见字符时，下一轮不得使用原确认码删除部门。 |
| P1-05、P2-09 | 对话复制须带齐预览的 `revision`、`planDigest`、`requestId`。在复制中途改动技能文件，立即恢复原文件，也须在安装前识别临时副本的差异，返回 409 并清理。本次不得生成部门。 |
| P1-06 | 新建部门的初始提示词只用第 0 版保存。若管理页已保存第 1 版，保留部门和该版内容，明确报告初始提示词保存失败。修改并发数的请求排到时，再核对取消状态和组织版本，发生冲突时不发送修改。 |
| P1-07、P1-11、P2-12 | 只有从非自动切换为自动时才先保存规则。已经自动分派时，若新模型不可用，不得应用新规则。异步检查后，在 SQLite 写入前同步检查取消、设置总版本和分项版本。冲突或取消不能增加本次历史记录。成功时返回提交时的版本，避免因随后发生的编辑误报 409。重复保存相同内容也须返回检查时的版本。 |
| P1-10 | 启动下级前，按当前快照核对除集团外的每一级上级。上级停机、等待设置、仍在清理或缺少运行记录时，均跳过下级启动。 |

#### 复跑命令

```zsh
NODE="$(cd ../../worker-first-31/node_modules/node-darwin-x64/bin && pwd)/node"
export JARVIS_DSH_PACKAGE="$(cd ../../dsh-runtime/lib/node_modules/@deepseek-ai/dsh && pwd)"
export PATH="$(cd ../../finish-repair/powershell/bin && pwd):$(dirname "$NODE"):$PATH"
npm run typecheck && npm run build
"$NODE" --test --test-concurrency=2 jarvis/dsh/{org-management-tools,runtime,prompts,prompts-api,tool-catalog,read-capabilities,system-api}.test.mjs jarvis/{dsh-tools-ui,plain-language-copy,prompts-ui}.test.mjs
"$NODE" --test --test-concurrency=2 jarvis/dsh/{lifecycle-native,credentials,projects-matters-runtime,recent-reports,close-retry,runtime-lifecycle,lifecycle-suspension}.test.mjs jarvis/process-runtime/scoped-save.test.mjs
"$NODE" --test --test-concurrency=1 jarvis/process-runtime/{organization-copy,control,manager,manager-lifecycle,native-transport,transport}.test.mjs jarvis/organization-copy.e2e.test.mjs
"$NODE" --test --test-concurrency=1 jarvis/{chat-send-ui,organization-loading}.test.mjs
"$NODE" node_modules/vitest/vitest.mjs run --no-cache --configLoader runner --maxWorkers=1 tests/{settings,http,process-engine-settings,process-original-runtime,machine-settings,prompt-config,prompts}.spec.ts tests/{panel-settings,panel-prompts}.spec.tsx
"$NODE" --test scripts/rsi-gate.test.mjs
"$NODE" --test jarvis/plain-language-copy.test.mjs
git ls-files -mo --exclude-standard -- '*.js' '*.mjs' | sort -u | while IFS= read -r file; do
  "$NODE" --check "$file" || exit 1
done
git diff --check
```

#### 本轮本地结果

修改前，针对对话可见文字和上级状态的 8 项、针对新建、排队与设置保存的 9 项、针对设置保存时机和返回版本的 5 项，以及复制中途改写技能文件的单项检查均复现问题。修改后，同一批用例已通过，计入下表。

| 最终运行范围 | 文件数 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|---:|
| 组织工具、对话、提示词、权限、管理接口和界面 | 10 | 267 | 0 | 0 |
| 原生会话、凭据、项目、汇报、恢复、启停与组织保存 | 8 | 110 | 0 | 0 |
| 组织复制、进程管理、通信、六部门复制端到端流程 | 7 | 109 | 0 | 0 |
| 聊天与组织页面 | 2 | 78 | 0 | 0 |
| 设置、管理接口、任务引擎、提示词和管理页的 Vitest 专项 | 9 | 92 | 0 | 0 |
| RSI 检查脚本自身的测试 | 1 | 1 | 0 | 0 |
| **去重合计** | **37** | **657** | **0** | **0** |

单独复跑中文文案 30 项全部通过，已计入第一组。类型检查与构建通过。对当前工作树全部 31 个变更脚本执行语法检查，`git diff --check` 通过。依赖仍是指向原位置的符号链接。重新构建的 `lib/` 共 25 个文件，核对了入口文件和包含总版本检查的运行代码。依赖和构建产物均未加入版本控制。

本地环境不允许监听回环端口。受影响的 HTTP 测试使用成对数据流连接真实请求解析器和服务处理逻辑，未验证实际端口监听。模型输入和部分竞争时机由测试控制。取消必须在写入前送达保存设置的进程，已提交的改动不会被之后的取消撤销。未执行全仓 `pnpm check`，未发布，未完成最终独立复验。

### U-12 第四次独立评审后的验收与验证

用户提供的第四次评审确认 P1-05 和 P1-06A 已修复，15 个编译后的 JavaScript 文件与源码构建结果一致。本轮修复仍待独立复验。

| 项目 | 验收要求 |
|---|---|
| P1-01 | 用原始行判断内部指令的起止。结束标记后有零宽字符时不能提前结束隐藏区块。去掉不可见字符后，空白或只有分隔线的回复均不能用于删除确认。 |
| P1-06B | 修改部门资料用组织版本，修改并发数用设置版本。只改并发数时可省略组织版本，如提供则在发送前核对。两处保存互不加锁，结果须分别报告当前组织版本及本次执行设置的版本。 |
| P1-07、P2-12 | 设置写入返回 500 或连接异常时，立即查验设置总版本、分项版本和经原设置规则处理的内容。已保存时报告同步或连接异常，未变时报告没有变化。无法核实时明确说明，不能认定未保存，也不得自行重写。不得用随后出现的其他编辑版本继续保存。 |
| P1-10 | 整组启动把除集团外的完整上级列表交给运行管理服务。模型检查和旧进程清理完成后再次核对上级状态。若上级已停、等待设置或尚在清理，停止下级启动。 |
| P1-11 | 组织保存、复制、启停及执行权限保存接收当前轮次的取消信号。在模型校验或上级资料查询时取消，不得写入组织或启动下级。申请已持久保存后中断，保留原有进度供恢复。 |
| P2-16 | 仅跟踪仍在运行的取消请求。上传结束前取消不能执行操作。执行完成后才收到取消，不能留下该编号。验证普通进程通信和原生通信。 |

#### 第四轮复跑命令

在本地基线 `806d1cd` 的现有工作树运行，使用指定 Node v24.24.0。源码目录本轮未改动，沿用上轮构建。通过 `readlink` 核对依赖链接，通过 `shasum -a 256` 分别核对测试前后编译产物的文件清单和内容。

```zsh
NODE="$(cd ../../worker-first-31/node_modules/node-darwin-x64/bin && pwd)/node"
export JARVIS_DSH_PACKAGE="$(cd ../../dsh-runtime/lib/node_modules/@deepseek-ai/dsh && pwd)"
export PATH="$(cd ../../finish-repair/powershell/bin && pwd):$(dirname "$NODE"):$PATH"
"$NODE" --test --test-concurrency=2 jarvis/dsh/{org-management-tools,runtime,prompts,prompts-api,tool-catalog,read-capabilities,system-api}.test.mjs jarvis/{dsh-tools-ui,plain-language-copy,prompts-ui}.test.mjs
"$NODE" --test --test-concurrency=2 jarvis/dsh/{lifecycle-native,credentials,projects-matters-runtime,recent-reports,close-retry,runtime-lifecycle,lifecycle-suspension}.test.mjs jarvis/process-runtime/scoped-save.test.mjs
"$NODE" --test --test-concurrency=1 jarvis/process-runtime/{organization-copy,control,manager,manager-lifecycle,native-transport,transport}.test.mjs jarvis/organization-copy.e2e.test.mjs
"$NODE" --test --test-concurrency=1 jarvis/process-runtime/{capability-applications-review,capability-waiting-delegation}.test.mjs
"$NODE" --test --test-concurrency=1 jarvis/{chat-send-ui,organization-loading}.test.mjs
"$NODE" node_modules/vitest/vitest.mjs run --no-cache --configLoader runner --maxWorkers=1 tests/{settings,http,process-engine-settings,process-original-runtime,machine-settings,prompt-config,prompts}.spec.ts tests/{panel-settings,panel-prompts}.spec.tsx
"$NODE" --test jarvis/plain-language-copy.test.mjs
"$NODE" --test scripts/rsi-gate.test.mjs
git ls-files -mo --exclude-standard -- '*.js' '*.mjs' | sort -u | while IFS= read -r file; do
  "$NODE" --check "$file" || exit 1
done
git diff --check
```

#### 第四轮本地结果

修复前，隐藏文字和分隔线的 6 项反例、组织工具的 7 项复现、组织保存与复制的 8 项复现、通信层的 3 项复现均未通过。补测还复现了两处问题。权限申请已保存后再次校验时收到取消，当前操作仍会多写 4 次。连接中断且错误状态码为 0 时，工具未核实按真实规则去掉首尾空格后的内容。修复后这些场景均通过，列入以下最终统计。

| 范围 | 文件数 | 通过 | 失败 | 跳过 |
|---|---:|---:|---:|---:|
| 组织工具、对话、提示词、权限、管理接口及界面 | 10 | 284 | 0 | 0 |
| 会话、凭据、项目、汇报、恢复、启停与组织保存 | 8 | 118 | 0 | 0 |
| 组织复制、进程管理、通信及六部门复制端到端 | 7 | 114 | 0 | 0 |
| 执行权限应用和等待中委派 | 2 | 7 | 0 | 0 |
| 聊天与组织页面 | 2 | 78 | 0 | 0 |
| Vitest 设置、管理接口、任务引擎、提示词及管理页 | 9 | 92 | 0 | 0 |
| RSI 检查脚本自身的测试 | 1 | 1 | 0 | 0 |
| **去重合计** | **39** | **694** | **0** | **0** |

文案专项单独复跑 30 项通过，已计入第一组。工作树中 33 个改动脚本的语法检查和 `git diff --check` 均通过。依赖链接目标不变，`lib/` 共 25 个文件的内容和文件清单与本轮开始时一致，其中 15 个为 JavaScript。未重新构建，未提交依赖或编译产物。

HTTP 端口监听受限的用例仍以成对数据流运行真实请求和处理逻辑。使用受控模型输入和故障时机，未验证外部模型的判断能力、实际端口监听或线上运行效果。未运行全仓 `pnpm check`，未发布，待独立复验。

### 2026-12-26 · Wave 7 组织列表和批量操作

以本地 `4b3f643` 加工作区已有的 Wave 7 改动为起点。六列表头、各分支和全部折叠、重开后保留、状态筛选与轮询、选中范围及半选状态都要与当前显示一致。改名保留选中，移除后不再写入。确认后仅对所选组织按层级启停，包含休眠和停止集团的提示。每次响应后重新检查后续目标。

验证集团日常模型与组织配置各自的版本，连续保存子部门时核对实际请求和页面结果。运行中的子部门不能绕过停机检查。分派、执行及 1–16 的并发设置保留其他字段，逐项报告失败和跳过，继续处理其他组织。验证进度、关闭与焦点、重复提交、页面退出、迟到响应及动态文本。保留样式和已有检查，用指定 Node 逐个运行七项测试。受控接口不代替产品实机验收，本轮不发布。

## 2026-12-27 · 普通事项验收与并行追加

在本地基线 `f5b96a5f` 的 `fix/optional-business-gate-and-parallel-append` 工作树验证。普通生产事项须经原评审，无自动查询和虚假结论，只有当前版本的真实交付及生产实测说明才可请用户确认。显式计划仍逐项核实，缺失、失败、错版、混批串用证据均不得通过。并行追加不得唤醒已核实结束的部门，其他部门须实际收到，父级保留原话。重放和完成时冲突不能阻断后续等待。全部拒收、在办部门拒收、答复失败和前后矛盾的投递或停止记录仍须拦截。用 Node 24 检查类型、构建、运行相关 Vitest 和 Node 测试，核对调用次数、轮询间隔、持久记录与用户确认。只交付本地改动。

复审补充要求。新任务和重启后沿用同版计划约束，后续版恢复计划后能重新核验。模型验证初始化失败只阻止受影响的任务。两个独立数据库依次同步通知和最终报告，不得改写相同编号的内容或卡住后续读取。通知不能添加或掩盖生产证据，未部署、非生产及混用其他事项证据均不能送验。追加拒收丢失回复或缺少原始证明时保留失败，直接回复证实已结束且其他部门随后处理时，整个过程零次失败通知。保留其他拒收和恢复检查。

返工时，原本要求自动检查的事项缺少新计划须返回 409。单独保存退回意见后重启仍须拦截。补上新计划后，旧任务或旧证据均不能通过，新的实测可以通过。普通事项返工仍允许人工验收。升级前已送达的单项和批量报告仅补上相同正式原文时，事件编号和读取位置保持原样，真实结论更正仍须送达。

### 2026-12-27 Wave 12 编排修复

用户要求在 `feat/wave12-orchestration-fixes`（本地基线 `2c6aed3`）只改工作区，不提交、不部署。现有重启保护产生的阻塞会在内部处理期间被当成失败，已排队的旧报告在生成回复期间失效仍能改写事项。并行复核共用 600 字，长报告遮住其他部门，导致已有完成记录的工作被重复分配。

- 根据当前工单、执行记录、报告标识和复核状态决定能否向上报告。在准备生成通知及写入消息和事项前再次核实。重启后仍能安全重试，内部恢复期间用户收到零条失败通知。混合批次中旧报告不能写入文字或改变事项，其余通知保留。确需人工处理的问题、无法继续的阻塞和已确认失败各只通知一次。
- 并行首轮和重试复核都逐一展示部门、状态、工单、执行记录、证据和独立限长的摘要。用首份超过 15000 字、第二份先完成的场景检查完整结果仍可分页读取。已有结果不能仅因声称缺失被重派，新版本和缺陷复查仍可执行。
- 由本轮开发和独立评审核对。运行类型检查、构建、委派、复核、通知和事项专项。受控模型和本机测试不能证明线上已生效，发布、实单与全仓检查另计。

#### 本地验证方法和复测记录

macOS x64、Node 22.23.5、pnpm 11.7.0。基线为 `2c6aed3`，开发与独立复审均未提交或部署。运行期间本地 `origin/main` 前进两个提交至 `6ce7fb0`，仅四份治理文档与本轮路径重叠，未合并。日志保存在工作区外，以下为 zsh 复验命令。原有依赖链接指向工作区外，默认配置加载器不能写入该目录，改用 runner 并关闭测试缓存。

```sh
pnpm typecheck && pnpm build
pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{process-delegation,delegation-preparation,autonomous-execution-closure,process-result-review,parallel-delegation-state,explicit-retry-safety,gateway,worker-help,worker-local-review,process-delegation-races,model-surface,stage,tools,result-review-recovery,department-notice-scan,process-department-waits,router-turn,business-verification}.spec.ts
pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{cards,class-docs,core-delegation,core-engine,delegation-history,delegation-stop-fence,delegation-suspension,delegation-user-input,delivery,docs,executor-native,gateway-*,handoff-*,matter-batch,outbox,parallel-lineage,process-delegation-artifacts,process-handoff,process-legacy-continuation,process-multilevel-delegation,process-original-runtime,process-runtime-core,runtime,runtime-concurrency,worker-business-review,worker-first-flow,worker-reports-transaction}.spec.ts
pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{process-live-routing,delegated-draft-worker,process-github-draft,process-local-draft-recovery,research-draft-worker}.spec.ts
node --test --test-concurrency=2 jarvis/dsh/gateway.test.mjs jarvis/dsh/organization-gateway.test.mjs jarvis/autonomous-delegation-closure.test.mjs jarvis/dsh/gateway-delivery.test.mjs jarvis/dsh/projects-matters-runtime.test.mjs jarvis/projects-matters.test.mjs jarvis/projects-matters-acceptance.test.mjs jarvis/plain-language-copy.test.mjs
# 以下一项另用 Node 24.24.0
node --test scripts/rsi-gate.test.mjs
git diff --check
```

开发中曾遇到工具描述超预算、旧测试重复分配整组、混合事件分批进入通知、子任务失败后旧问题仍生效和补充要求后复核失效。已分别修正并增加断言。上轮中断的扩大检查不计入总数。本轮首组最初 606 项通过、1 项失败，测试误把尚未关联的工单当成可以核实的报告，增加关联前后断言后，单文件 46 项及整组 607 项均通过。第二组 652 项通过。第三组串行初测 51 项通过、3 项失败。基线单独对比原草稿用例 2 项通过，路由 1 项超时。按[防复发记录](regression-register.md)修正两项与本轮目标冲突的误报预期和路由测试的时间控制，独立复审确认未放宽时限或减少任务检查。

Node 22 的测试事件缺少 `entryFile`，持续检查脚本自身的测试在基线和本工作区分别为 0 项通过、1 项失败。用本机离线缓存的 Node 24.24.0 执行同一命令，1 项通过，0 项失败。未调整观察规则。受控测试不代表产品已发布，未运行全仓 `pnpm check` 或生产实单。

最终结果为类型检查和构建均成功，第三组复验 54 项通过。三组 Vitest 覆盖 54 个不同文件，合计 1,313 项通过。8 个 Jarvis 测试文件共 298 项通过。两类专项均为 0 失败、0 跳过，合计 1,611 项。另计上述持续检查脚本 1 项。新增测试内容经独立复核和标识扫描，未发现私有名称、域名、仓库、组织编号或真实工单号。`git diff --check` 通过。验收日志保存在仓库外的本机临时目录。

#### Wave 12 独立复审后的追加验收

用户要求在同一工作区修复复审指出的五项 P1 和第一项 P2。先前通过的专项未覆盖以下边界。保留原有目标和验证，不改依赖，不暂存、提交、合并、变基或部署。

- 已送达的旧问题不能遮住随后真正的失败。复核遇到认证错误或耗尽重试、委派需要重新决定时，应当通知。仍在重试或复核的报告不能提前通知。
- 消息已从队列取出但尚未被读取时发生崩溃，重启后若没有仍在处理的轮次、排队消息或待发送记录，须解除等待。仍可送达的消息继续受到保护。
- 同批无法核实的失败单独保留，不写入旧文字或更改事项。同批的正常结果和后续事件照常送达，恢复核实后保持幂等。
- 并行完成后单独返工，再次分配同一目标仍需以最新已完成结果为依据，规则对有无返工说明一致。通过正反例、跨轮及重启验证。

本次复核增加了两种重启情形。一种只剩不需要处理的提示，另一种是队列中另一条消息被取消且没有新一轮处理。恢复时由原会话确认是否仍有正在接收的消息，同时检查两个队列和待发送记录。无法读取单项任务时，只返回已知关联，保留之前的问题和制品。其他任务照常显示。签收过的旧问题、复核认证错误、第三次失败和需要重新决定的重试均有单独验证。

类型检查和构建成功。三组 Vitest 共 56 个不同文件，分别通过 635、698、54 项，共 1387 项。再次检查 8 个相关文件通过 194 项，未重复计数。Node 22.23.5 的八个消息与事项测试文件通过 306 项，原生会话通过 68 项。以上专项 0 失败、0 跳过。另用 Node 22.23.5 和 Node 24.24.0 分别执行同一个持续检查脚本测试，前者 0 通过、1 失败，后者 1 通过、0 失败，均无跳过。同一小测试的通过事件在 Node 22 缺少 `entryFile`，Node 24 有该字段且指向正确文件。保留原检查要求。

实现中先后遇到跨轮返工证据类型不完整、任务详情缺失时返回类型遗漏可选字段。已明确声明证据结构并在能核实任务时提供详情。一次合并运行中 305 项通过、1 项失败、68 项跳过。用例原先假设同次扫描的顺序，现分两次保存事件以固定失败在先。原生会话测试指定已有本地运行包后单独执行，无跳过。新测试使用合成数据，检查新增行未发现私有名称、地址、仓库、组织编号或真实工单号。测试日志保存在工作区外。仍限受控环境，未运行全仓检查、提交或部署。

复验命令如下。最后一项 Node 测试分别在两个版本中运行。

```sh
pnpm typecheck && pnpm build
pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{process-delegation,delegation-preparation,autonomous-execution-closure,process-result-review,parallel-delegation-state,explicit-retry-safety,gateway,worker-help,worker-local-review,process-delegation-races,model-surface,stage,tools,result-review-recovery,department-notice-scan,process-department-waits,router-turn,business-verification}.spec.ts
DELEGATION_TIMING_DIR="$(mktemp -d)" pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{cards,class-docs,core-delegation,core-engine,delegation-history,delegation-stop-fence,delegation-suspension,delegation-user-input,delivery,docs,executor-native,gateway-*,handoff-*,matter-batch,outbox,parallel-lineage,process-conversation,process-delegation-artifacts,process-handoff,process-legacy-continuation,process-multilevel-delegation,process-original-runtime,process-runtime-core,runtime,retry-health,runtime-concurrency,worker-business-review,worker-first-flow,worker-reports-transaction}.spec.ts
pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{process-live-routing,delegated-draft-worker,process-github-draft,process-local-draft-recovery,research-draft-worker}.spec.ts
pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{gateway,gateway-pump-idle,worker-reports-transaction,process-runtime-core,process-conversation,process-result-review,router-turn,worker-help}.spec.ts
node --test --test-concurrency=2 jarvis/dsh/gateway.test.mjs jarvis/dsh/organization-gateway.test.mjs jarvis/autonomous-delegation-closure.test.mjs jarvis/dsh/gateway-delivery.test.mjs jarvis/dsh/projects-matters-runtime.test.mjs jarvis/projects-matters.test.mjs jarvis/projects-matters-acceptance.test.mjs jarvis/plain-language-copy.test.mjs
JARVIS_DSH_PACKAGE="$(cd ../../dsh-runtime/lib/node_modules/@deepseek-ai/dsh && pwd)" node --test jarvis/process-runtime/native-host.test.mjs
node --test scripts/rsi-gate.test.mjs
git diff --check
```

#### Wave 12 最后五项边界复验

本次仅在原工作区继续修复。验证本地恢复失败后认证出错仍记录最终失败，重启时核实已取出但未读取的复核消息，同时清除已确认丢失的队列记录。保留仍在处理、仍可送达或无法判断的消息。验证同一任务的问题和失败均暂时无法核实时，其余两项先后正常送达。首次缺少任务关联时，来源恢复后无须新事件或手工补全也能重新核实。用合成数据、真实持久记录和受控时序分别覆盖成功与失败，保留原权限、历史和去重规则。未获授权提交或部署。

最终类型检查与构建通过。两批 Vitest 分别通过 647 项与 698 项。补充测试后再次运行其中 12 个文件，通过 474 项，随后再次核对 3 个文件，通过 147 项。按每个文件最后一次完整运行统计，51 个文件合计 1,347 项，0 失败、0 跳过。Node 22.23.5 的消息、事项、操作日志等 9 个测试文件首次通过 503 项，0 失败，2 项因默认路径找不到本机运行包而跳过。指定已有运行包后，两项单独重跑均通过。原生会话通过 68 项，0 失败、0 跳过。合计 1,920 项，0 失败、0 未执行。环境不允许本地端口监听，部分 HTTP 测试沿用仓库支持的成对数据流。没有进行全仓或线上验证。

独立复查补充了旧问题与认证错误并存、后续关联查询抛错和最后一条排队消息被取消三种情况。修复前均能重现，修复后均通过。一次类型检查发现队列已清空时不应再处理同一事件的取件分支，将两种事件明确分开后通过。持续检查脚本单独统计，Node 22.23.5 为 0 通过、1 失败，Node 24.24.0 为 1 通过、0 失败，均无跳过。用同一简单测试核实前者的通过事件缺少脚本要求的 `entryFile`，后者包含正确路径，未修改检查要求。核对新增测试内容未发现私有名称、地址、仓库、组织编号或真实工单号。未暂存、提交或部署。

以下是复验命令。最后的脚本测试分别在上述两个 Node 版本执行。

```sh
pnpm typecheck && pnpm build
pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{process-delegation,delegation-preparation,autonomous-execution-closure,process-result-review,parallel-delegation-state,explicit-retry-safety,gateway,worker-help,worker-local-review,process-delegation-races,model-surface,stage,tools,result-review-recovery,department-notice-scan,process-department-waits,router-turn,business-verification}.spec.ts
DELEGATION_TIMING_DIR="$(mktemp -d)" pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{cards,class-docs,core-delegation,core-engine,delegation-history,delegation-stop-fence,delegation-suspension,delegation-user-input,delivery,docs,executor-native,gateway-*,handoff-*,matter-batch,outbox,parallel-lineage,process-conversation,process-delegation-artifacts,process-handoff,process-legacy-continuation,process-multilevel-delegation,process-original-runtime,process-runtime-core,runtime,retry-health,runtime-concurrency,worker-business-review,worker-first-flow,worker-reports-transaction}.spec.ts
pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{gateway,gateway-persistence,gateway-pump-idle,worker-help,router-turn,result-review-recovery,process-runtime-core,process-conversation,process-result-review,explicit-retry-safety,stage,core-engine}.spec.ts
pnpm exec vitest run --configLoader runner --no-cache --maxWorkers=2 --reporter=verbose tests/{worker-help,result-review-recovery,router-turn}.spec.ts
node --test --test-concurrency=2 jarvis/dsh/gateway.test.mjs jarvis/dsh/organization-gateway.test.mjs jarvis/autonomous-delegation-closure.test.mjs jarvis/dsh/gateway-delivery.test.mjs jarvis/dsh/projects-matters-runtime.test.mjs jarvis/projects-matters.test.mjs jarvis/projects-matters-acceptance.test.mjs jarvis/plain-language-copy.test.mjs jarvis/operation-logs/operation-logs.test.mjs
JARVIS_DSH_PACKAGE="$(cd ../../dsh-runtime/lib/node_modules/@deepseek-ai/dsh && pwd)" node --test --test-name-pattern='real DSH steer matches|installed JSONL persistence' jarvis/operation-logs/operation-logs.test.mjs
JARVIS_DSH_PACKAGE="$(cd ../../dsh-runtime/lib/node_modules/@deepseek-ai/dsh && pwd)" node --test jarvis/process-runtime/native-host.test.mjs
node --test scripts/rsi-gate.test.mjs
git diff --check
git diff --cached --quiet
```

## 2026-12-27 · Wave 13 交付说明与合并交办

本地基线 `6ce7fb0`。用户要求交付时保留测试范围说明，合并交办后仍能逐项验收。当前限制说明可能触发「待你澄清」，回复中断时原事项可能没有关联任务，普通交付也可能只更新一项。

- 通过的交付可说明未覆盖的设备、浏览器或发信环境。消息保留原文，事项仍能点「验收通过」。正文中的功能失败、未测、不能验收，单项检查不通过、取消、待答问题、缺少生产实测或借用其他事项的证据都要拦截。
- 一次选中两到三项，分别用事项标签、已提交的范围或明确的事项列表验证。同一次交办只记一次。回复失败、超时或保存前中断后，按原对话和原交办恢复。后台交付逐项核对，不能新建多余事项、改动无关事项、覆盖后续任务或恢复已删除的事项。
- 用本地 SQLite、受控模型回复和页面测试核对。运行用户指定的五个 Node 测试文件及相关验收测试。交付限本工作树，不提交、不部署，真实线上交付和设备实测不在此次验证范围内。

复审要求在同一工作树验证以下情形，最后一起运行指定的八个测试文件。

- 限制说明不能掩盖登录失败、核心功能没测或取消。混合任务通知按归属保留负面结论，进度消息中的明确失败也要生效。
- 模型给出的列表不能跨项目或替换已有工作。单项、合并交办和重试都要核对删除记录及事项身份。整批只保存一次，写入冲突要重试整批，重试用尽后通知仍可重试。
- 清空对话后仍能按原交办恢复。已确认的答复要同步到同一任务、同一问题的所有相关事项。单项退回后，超时与正常回复保留相同的退回原因、验收要求和旧证据，旧报告不得重新送验，其他事项的验收状态保持不变。


### 2026-12-27 · 自升级、排空保护、自动回滚与网页确认验收（分支 `feat/self-update-loop`）

1. **打包预检与隔离试跑**：干净仓库经 `scripts/self-update-stage.mjs` 执行 `pnpm typecheck`、`pnpm build`、`jarvis/plain-language-copy.test.mjs`、`scripts/rsi-package-health.mjs`，在临时端口拉起真实 `@deepseek-ai/dsh` 与无头 Chrome（`--use-mock-keychain`）校验页面、登录态与截图（0 控制台/页面/CSP 违规），默认阻止修改升级器核心文件（含 `scripts/self-update-*.mjs`）。
2. **精准冷备与完整性门禁**：动态合并 Cordis 插件配置（先全量合并再过滤 `disabled`、拒绝非法非绝对路径 `stateDir`），精确排除 `system-config.json` 中已配置工作目录及 `.git` 镜像，覆盖全部状态库（含 `operation-stops.sqlite`、`github-draft-attempts.sqlite` 与独立 Gateway `@external/gateway`），备份/还原全周期持锁，拒绝孤立 `-wal`/`-shm`，切链前与还原后均在独立副本执行 SQLite `PRAGMA quick_check`。
3. **排空保护、两阶段解冻与自动回滚**：排空及未确认立即升级期间拦截新对话、新派单、部门启停、管理进程与独立网关 `pump.tick()`，同时放行在途任务自然结束与等待人工回复；候选版启动后须通过 10 秒连续健康观察（`verifying`）及本地存储就绪后的两阶段解冻（`releasing → completed`）；任一环节失败自动切回旧快照、还原冷备库、持久化 `failedPhase` 与脱敏日志；预启动拦截未完成恢复日志，支持 `scripts/self-update-control.mjs recover` 独立恢复与手动退回默认保数据。
4. **宿主机实测结果（Node `v24.24.0`、`TMPDIR=/private/tmp`、`JARVIS_DSH_PACKAGE` 指向本机已装 DSH）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - `node scripts/rsi-package-health.mjs "$(pwd)"`：退出码 `0`（包含 `/jarvis/self-update.js` 与 `/jarvis/self-update.css`）。
   - `npm run test:self-update`：**317 通过 / 0 失败 / 0 跳过**（`self-update.test.mjs` 62、`self-update-worker.test.mjs` 86、`self-update-api.test.mjs` 42、`self-update-ui.test.mjs` 59、`macos-control.test.mjs` 37、`plain-language-copy.test.mjs` 31）。
   - `node --test scripts/rsi-gate.test.mjs`：**1 通过 / 0 失败**；`tests/gateway.spec.ts` **50/50**、`tests/process-delegation.spec.ts` + `tests/runtime-concurrency.spec.ts` **113/113**、`jarvis/project-hub-ui.test.mjs` **28/28**、`jarvis/chat-send-ui.test.mjs` **61/61**。
   - **真实隔离 DSH + 无头 Chrome 三场景全链路演练**（`e2e-self-update-drill.mjs`）：场景 A（A → B 弹窗点击升级 + 精准冷备 11 文件排除 25MB 模拟工作区与 `.git` 镜像 + 10 秒观察期 + Chrome 静默重连保留输入框草稿 + 0 报错/0 CSP 违规）、场景 B（缺陷候选 C 写坏主库并启动崩溃 → 自动回滚 B + 还原 SQLite + 界面展示 `failedPhase: 'starting'`）、场景 C（手动退回 B → A 且 `restoreBackup: false` 保留升级后新数据）全部通过。

### 2026-12-28 · 效率重构 Wave 1 + Wave 2 联合验收与 14 轮独立对抗复审（分支 `feat/efficiency-wave1-wave2`）

1. **架构与多角色评审**：设计方案经 Gemini Neon XHigh、Gemini Pro 与 Codex `ultra` 三方并行评审后定稿；实现完成后历经 14 轮独立只读对抗复审（Codex `ultra` + Gemini 复审），覆盖所有 P0/P1/P2 数据保全、并发锁、权限恢复、跨进程一致性与自升级兼容反例，第 14 轮正式给出 `APPROVED FOR MERGE & 4318 UPGRADE`（0 P0、0 P1）。
2. **宿主机最终候选全量实测（Node `v24.24.0`、`JARVIS_DSH_PACKAGE` 指向 `.artifacts/dsh-runtime`）**：
   - `pnpm typecheck`、`pnpm build`、`git diff --check`：退出码 `0`。
   - `node scripts/rsi-package-health.mjs "$WORK"`：通过（30 项静态资源含 `/jarvis/workspace-hub-ui.js`）；`npm pack --dry-run` 确认包含全部 6 个 `jarvis/workspace-hub/*.mjs` 与 `jarvis/public/workspace-hub-ui.js`，0 个 `.test.mjs`。
   - `TMPDIR=/private/tmp npm run test:efficiency`：**294 通过 / 0 失败 / 0 跳过**（`wave1-runtime` 24、`workspace-hub` 113 项 / 2,132 断言、`workspace-hub-api` 86、`workspace-hub-ui` 71）。
   - `TMPDIR=/private/tmp npm run test:self-update`：**319 通过 / 0 失败 / 0 跳过**（含 `plain-language-copy.test.mjs` **32/32** 零禁词）。
   - `TMPDIR=/private/tmp npm run test:rsi`：**21 通过 / 0 失败 / 0 跳过**；`scripts/rsi-gate.test.mjs`：**3 通过 / 0 失败 / 0 跳过**。
   - Vitest 专项（默认 macOS `TMPDIR`）：最终候选复跑 `tests/wave1-efficiency.spec.ts`（25）、`tests/bundle-patch.spec.ts`（3）、`tests/docs.spec.ts`（6，含 `docs/007-architecture.md` 新测试登记）合计 **34/34 通过**；同一未改动 `src/` 下此前全跑 11 组核心 Vitest 套件合计 **212/212 通过**（1 项 Windows 平台跳过）。
   - 11 组核心 Node 回归（`TMPDIR=/private/tmp`，覆盖 `shell-recovery`、`native-host`、`control`、`manager`、`task-visibility`、`organization-gateway`、`projects-matters`、`projects-matters-ui`、`project-hub-ui`、`operation-logs`、`plain-language-copy`）：**606 通过 / 0 失败 / 0 跳过**。
   - **最终候选合计直接实跑通过 1,277 项（0 失败、0 跳过）**（含 `src/` 未改动的其余 8 组 Vitest 178 项共 1,455 项）。
3. **关键受控基准证据**：
   - Wave 1：单文件本地读 16 文件 2.8 MB 耗时 `131.83 ms`（P95 `9.69 ms`，父确认 `68× → 1×`、EOF `32× → 1×`）；O(1) 委派索引 `22.79 ms → 0.48 ms`（**47.2×**）；218 并发停机只读 `0` 次 `management-open`；Worker `cordis.patch.yml` 实测迁移 4 处超时字段且 Router 保持 `5000ms`。
   - Wave 2：热工作槽二次借用 `159–236 ms`（`0 ms` 依赖安装）；Python `pip install .` 源码变化自动触发重装、同提交再借 `0 ms` 复用。

## 2026-12-29 · v2 核心机制零补丁全面重构整体验收（分支 `feat/v2-zero-patchwork-architecture`）

| 验收维度 | 实测命令与样本规模 | 实际通过情况（`task-3650`，exit `0`） |
|---|---|---|
| TypeScript 与捆绑构建 | `pnpm typecheck && pnpm build` | 通过（`lib/client.js`、`lib/organization.js`、`lib/process-runtime.js`、`lib/core-CVniWTsX.js` 等全部重编完成） |
| Vitest 核心规范与画像脱敏 | `pnpm exec vitest run --configLoader runner --no-cache tests/v2-project-profile.spec.ts tests/prompts.spec.ts tests/docs.spec.ts tests/class-docs.spec.ts tests/role-template-purity.spec.ts tests/stage.spec.ts` | **6/6 文件，1,073/1,073 通过（0 失败）** |
| 73 项全仓门禁与打包健康 | `node scripts/verify-v2-redesign-gate.mjs --batch all`；`node scripts/rsi-package-health.mjs "$(pwd)"` | **73/73 通过，0 错误**（基线 `322/4926/249` → 工作区 `367/6260/249`，0 新增条件忽略）；30 项前端资源通过（digest `c74ae1ae1fd56051d1e54fa3c1a200f5d75fbdf2270edf4025829536fbce6c99`） |
| 原件约束、授权、迁移、人话文案与回收 | `env -u TMPDIR node --test jarvis/v2-matter-control.test.mjs jarvis/v2-host-attested-constraints.test.mjs`；`TMPDIR=/private/tmp node --test jarvis/dsh/self-update.test.mjs jarvis/v2-migration.test.mjs jarvis/plain-language-copy.test.mjs jarvis/v2-workspace-reclaim.test.mjs` | **479/479 通过** + **187/187 通过**（含人话检查 `32/32`；0 失败、0 新增条件忽略） |
| 影子预演与 Hard E2E | `shadow-rehearsal-report.json`；`run-hard-e2e.mjs`；`git diff --check` | 影子预演 **42/42 GO**；Hard E2E **4/4 场景（15/15、32/32、27/27、37/37）、111/111 检查通过**（54.0s）；格式检查通过 |
| 独立盲审签发（26 轮对抗） | Neon + Gemini Pro（Rounds 20–26；Codex Ultra 因外部配额于第 20 轮后退出） | 两位评审在 Round 26 均一致签发 **`FULL V2 APPROVED (0 P0, 0 P1)`** |

- **验收等级与部署状态**：上述实证全部在本机与受控隔离工作区跑通，严格按证据准则评定为 **L3**。在线 `4318` 实例（`.artifacts/jarvis-dsh`）保持原状未动，用户确认后可按标准自升级流程切换并开启 L4 实机验收。

### 2026-12-30 · 4318 真实数据启动修复、回退诊断与兼容预检专项验收

1. **构建与核心回归验证（修改后实测）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - `pnpm exec vitest run --maxWorkers=2 tests/v2-role-skills.spec.ts tests/v2-dynamic-prompts.spec.ts tests/prompts.spec.ts tests/v2-project-profile.spec.ts tests/docs.spec.ts tests/class-docs.spec.ts tests/role-template-purity.spec.ts`：**7/7 文件，1,080/1,080 通过**（0 失败、0 跳过）。
   - `npm run test:self-update`：**325/325 通过**（0 失败、0 跳过），覆盖打包实时兼容预检（`sj-qa-verifier` 子部门、已停止与运行中子部门提示词处理、半截 `-wal`、`-journal`、符号链接库、非法部门编号与损坏 `original-adoption.json` 拦截）及 `root` / 子部门回退失败原因脱敏保留。
   - `node --test jarvis/v2-self-update.test.mjs jarvis/self-update.test.mjs jarvis/v2-health-inspector.test.mjs jarvis/plain-language-copy.test.mjs`：**142/142 通过**（0 失败、0 跳过）。
   - `node scripts/verify-v2-redesign-gate.mjs --batch all`：**73/73 项通过，0 问题**（工作区 `367` 文件 / `6,267` 用例 / `249` 基线条件标记）；`node scripts/rsi-package-health.mjs "$(pwd)"`：30 项静态资源校验通过（digest `2d77eb9ad700fe2d3445fdb4081125bf61dfbb43927b1136b16b78b3156f9aca`）。
2. **在线数据只读预检与隔离克隆 `4391` 启动核实**：
   - `checkLiveHomeCompatibility` 只读扫描 `.artifacts/jarvis-dsh/home`：返回 `status: "passed"`（`root` 及其余 14 个部门零错误零告警，3 个已停止历史 TTJF 部门以脱敏告警提示）。
   - 隔离克隆副本 `4391`（`.artifacts/jarvis-rpr/home`，独立 `SUPERJARVIS_DATA_DIR=.artifacts/jarvis-rpr/hub`，复写克隆副本压缩会话头与目录名并恢复 `backup-6b8f02aa` 的 `processes.json`）在当前修复代码上启动成功（PID `59260`）：`hostPid` 匹配、`root.phase === "running"`、`root.startup.state === "ready"`、`root.error === null`、`/jarvis/api/health` HTTP `200`（`ready: true`）、`/jarvis/api/system?view=topology` HTTP `200`（`18` 个组织节点），随后安全停止且未影响在线 `4318`。

### 2026-12-30 · 释放超时放宽与 v2 首次启动退回兼容专项验收（分支 `fix/self-update-release-timeout-and-v2-rollback`）

1. **构建、定向与全量回归实测（最终编辑后执行 `task-4644`）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - 定向回归：`R14-10`（**10/10 通过**）、`v2-self-update` 启动/Schema 退回（**2/2 通过**）、`self-update-worker` 超时策略（**1/1 通过**）。
   - `npm run test:self-update`：**326/326 通过**（0 失败、0 跳过）。
   - `node --test jarvis/v2-self-update.test.mjs jarvis/self-update.test.mjs jarvis/plain-language-copy.test.mjs`：**129/129 通过**（0 失败、0 跳过）。
   - `node scripts/verify-v2-redesign-gate.mjs --batch all`：**73/73 项通过，0 问题**（工作区 `367` 文件 / `6,270` 用例 / `249` 基线条件标记）；`node scripts/rsi-package-health.mjs "$(pwd)"`：30 项静态资源校验通过（digest `2d77eb9ad700fe2d3445fdb4081125bf61dfbb43927b1136b16b78b3156f9aca`）。
2. **独立盲审签发**：Gemini Pro 三轮独立只读审查，Round 3 正式签收 **`APPROVED`（0 P0 / 0 P1 / 0 P2）**。

### 2026-12-30 · 协调器事件游标跨库互证恢复专项验收（分支 `fix/self-update-native-transport-cursor-rollback`）

1. **构建、定向与全量回归实测（最终编辑后执行 `task-4749`）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - 定向游标互证回归（`jarvis/v2-self-update.test.mjs` 正例与 7 项 fail-closed 反例）：**1/1 通过**（0 失败、0 跳过）。
   - `npm run test:self-update`：**326/326 通过**（0 失败、0 跳过）。
   - `node --test jarvis/v2-self-update.test.mjs jarvis/self-update.test.mjs jarvis/plain-language-copy.test.mjs`：**130/130 通过**（0 失败、0 跳过）。
   - `node scripts/verify-v2-redesign-gate.mjs --batch all`：**73/73 项通过，0 问题**（工作区 `367` 文件 / `6,271` 用例 / `249` 基线条件标记）；`node scripts/rsi-package-health.mjs "$(pwd)"`：30 项静态资源校验通过（digest `2d77eb9ad700fe2d3445fdb4081125bf61dfbb43927b1136b16b78b3156f9aca`）。
2. **独立盲审签发**：Gemini Pro 独立只读审查正式签收 **`APPROVED`（0 P0 / 0 P1 / 0 P2）**。

### 2026-12-30 · 澄清答复放行边界与已结束工单四端提示统一专项验收（分支 `fix/matter-clarify-answer-and-ended-attention-ui`）

1. **构建与回归实测（最终代码编辑后执行 `task-5013`）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - `node --test jarvis/v2-matter-control.test.mjs jarvis/v2-projects-matters-ui.test.mjs jarvis/projects-matters.test.mjs jarvis/plain-language-copy.test.mjs`：**310/310 通过**（0 失败、0 跳过），覆盖普通澄清答复放行、主动合并/发布提示（含无候选版本及 `info.question.text` 实时编号/动作冲突）fail-closed 拦截、`followup` 待安排四端呈现、无工单 `clarify` 边界、`shortSub` 与「需要你重新确认自动推进」保留与去重及项目抽屉取消确认。
   - 定向 `jarvis/projects-matters-ui.test.mjs` 纯分类与问询/工单边界用例：**11/11 通过**（0 失败、0 跳过）。
   - `node scripts/verify-v2-redesign-gate.mjs --batch all`：**73/73 项通过，0 问题**（工作区 `367` 文件 / `6,275` 用例 / `249` 基线条件标记）；`node scripts/rsi-package-health.mjs "$(pwd)"`：30 项静态资源校验通过（digest `e128262f462c18bf0362973272c69bca7723dc2a188acc03082fd77f5bbcb933`）。
2. **独立盲审签发**：Gemini Pro 三轮独立只读对抗审查，Round 3 正式签收 **`APPROVED`（0 P0 / 0 P1 / 0 P2）**。

### 2026-12-30 · 已结束委派工单查询与共享已结束工单逐一清理专项验收（分支 `fix/ended-ticket-query-and-shared-ended-cancel`）

1. **构建与回归实测（最终代码编辑后执行 `task-5657`）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - `node --test jarvis/v2-matter-control.test.mjs jarvis/v2-ghost-ticket.test.mjs jarvis/v2-projects-matters-ui.test.mjs jarvis/projects-matters.test.mjs jarvis/dsh/organization-gateway.test.mjs jarvis/plain-language-copy.test.mjs`：**361/361 通过**（0 失败），覆盖共享活跃/受阻/`unavailable`/`unknown`/`not_found` 与 `ghostWork`/`pause`/`resume`/`answer`/`review` 均返回 `409`、共享 `stopped`/`completed` 工单逐一取消或完成隔离、多工单混合防误闭、已发送停止恢复、`artifactsPreserved === true` 与本地/前序交付物合并缓存及非布尔值隔离。
   - `pnpm exec vitest run --maxWorkers=2 tests/process-delegation.spec.ts tests/v2-material-grant.spec.ts tests/autonomous-execution-closure.spec.ts tests/worker-reports-transaction.spec.ts`：**4/4 文件、78/78 用例通过**（0 失败），覆盖实时委派触发消费授权与已结束主单/已结束最新分配/取消中主单安全查询及多分配续跑、`artifactsPreserved` 保留与纯本地交付直接映射。
   - `node scripts/verify-v2-redesign-gate.mjs --batch all`：**73/73 项通过，0 问题**（工作区 `367` 文件 / `6280` 用例 / `249` 基线条件标记）；`node scripts/rsi-package-health.mjs "$(pwd)"`：30 项静态资源校验通过（digest `fe8a07b6242261623afa9db9da9663e2f261feada4efe87e37b75d4fb0e8913a`）。
2. **独立盲审签发**：Gemini Pro 两轮独立只读对抗审查，Round 2 正式签收 **`APPROVED`（0 P0 / 0 P1 / 0 P2）**。

### 2026-12-30 · 顶部提示栏范围过滤与已结束事项遗留受阻工单识别专项验收（分支 `fix/attention-bar-and-blocked-ghost-works`）

1. **构建与回归实测（最终代码编辑后执行 `task-5258`）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - `node --test jarvis/v2-projects-matters-ui.test.mjs jarvis/v2-ghost-ticket.test.mjs jarvis/v2-matter-control.test.mjs jarvis/projects-matters.test.mjs jarvis/plain-language-copy.test.mjs`：**321/321 通过**（0 失败、全部通过），覆盖顶部提示栏忽略未启动 `plan`/`idea`、无工单外部手动事项与终态自动推进提示，同时保留活跃雷达/关联工单/在途控制提示并按 `(matterId, workRef)` 精确去重；并验证 `done`/无主事项遗留 `blocked`/`failed` 有工单任务可被 `ghostWorks` 识别并经 `ghostWork: true` 安全停止且保留原 `done` 状态与签名约束/审批基线，无工单路由失败与暂停保持保持隔离。
   - 定向 `jarvis/projects-matters-ui.test.mjs` 纯分类与问询/工单边界用例：**11/11 通过**（0 失败、全部通过）。
   - `node scripts/verify-v2-redesign-gate.mjs --batch all`：**73/73 项通过，0 问题**（工作区 `367` 文件 / `6,277` 用例 / `249` 基线条件标记）；`node scripts/rsi-package-health.mjs "$(pwd)"`：30 项静态资源校验通过（digest `fe8a07b6242261623afa9db9da9663e2f261feada4efe87e37b75d4fb0e8913a`）；`pnpm exec vitest run --maxWorkers=2 tests/docs.spec.ts tests/class-docs.spec.ts`：**8/8 通过**。
2. **独立盲审签发**：Gemini Pro 三轮独立只读对抗审查，Round 3 正式签收 **`APPROVED`（0 P0 / 0 P1 / 0 P2）**。

### 2026-12-30 · 已结束委派工单查询与共享已结束工单逐一清理专项验收（分支 `fix/ended-ticket-query-and-shared-ended-cancel`）

1. **构建与回归实测（最终代码编辑后执行 `task-5657`）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - `node --test jarvis/v2-matter-control.test.mjs jarvis/v2-ghost-ticket.test.mjs jarvis/v2-projects-matters-ui.test.mjs jarvis/projects-matters.test.mjs jarvis/dsh/organization-gateway.test.mjs jarvis/plain-language-copy.test.mjs`：**361/361 通过**（0 失败），覆盖共享活跃/受阻/`unavailable`/`unknown`/`not_found` 与 `ghostWork`/`pause`/`resume`/`answer`/`review` 均返回 `409`、共享 `stopped`/`completed` 工单逐一取消或完成隔离、多工单混合防误闭、已发送停止恢复、`artifactsPreserved === true` 与本地/前序交付物合并缓存及非布尔值隔离。
   - `pnpm exec vitest run --maxWorkers=2 tests/process-delegation.spec.ts tests/v2-material-grant.spec.ts tests/autonomous-execution-closure.spec.ts tests/worker-reports-transaction.spec.ts`：**4/4 文件、78/78 用例通过**（0 失败），覆盖实时委派触发消费授权与已结束主单/已结束最新分配/取消中主单安全查询及多分配续跑、`artifactsPreserved` 保留与纯本地交付直接映射。
   - `node scripts/verify-v2-redesign-gate.mjs --batch all`：**73/73 项通过，0 问题**（工作区 `367` 文件 / `6280` 用例 / `249` 基线条件标记）；`node scripts/rsi-package-health.mjs "$(pwd)"`：30 项静态资源校验通过（digest `fe8a07b6242261623afa9db9da9663e2f261feada4efe87e37b75d4fb0e8913a`）。
2. **独立盲审签发**：Gemini Pro 两轮独立只读对抗审查，Round 2 正式签收 **`APPROVED`（0 P0 / 0 P1 / 0 P2）**。

### 2026-12-30 · 停止候选路由围栏隔离与撤销中受限查询安全降级专项验收（分支 `fix/scoped-router-stop-fence-and-query-degradation`）

1. **构建与回归实测（最终代码编辑后执行 `task-6009`）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - `node --test jarvis/v2-operation-permits.test.mjs jarvis/v2-safe-pause.test.mjs jarvis/v2-matter-control.test.mjs jarvis/v2-ghost-ticket.test.mjs jarvis/dsh/organization-gateway.test.mjs jarvis/plain-language-copy.test.mjs jarvis/process-runtime/operation-changes.test.mjs jarvis/process-runtime/operation-stops.test.mjs jarvis/v2-multiprocess-bootstrap.test.mjs`：**283/283 通过**（0 失败），覆盖 `routerStopCandidate` 在目标 `StopFences` 与工单级暂停下合法放行而实例级暂停与畸形请求拒绝、`TICKET_STOP_FENCED` 结构化错误码、真实多进程 `#policyPipe`/`policyChannel` 透传 `MATERIAL_DENIED` 与 `TICKET_STOP_FENCED` 及恢复后重新读取。
   - `pnpm exec vitest run --maxWorkers=2 tests/process-delegation.spec.ts tests/v2-material-grant.spec.ts`：**2/2 文件、72/72 用例通过**（0 失败），覆盖编码错误降级与未编码/未知错误原样抛出、在途撤销围栏查询/事件返回 `artifactsPreserved: true` 以及 `Sessions.nativeAuthority` 仅对停止候选签发 `routerStopCandidate: true`。
   - `node scripts/verify-v2-redesign-gate.mjs --batch all`：**73/73 项通过，0 问题**（工作区 `367` 文件 / `6285` 用例 / `249` 基线条件标记）；`node scripts/rsi-package-health.mjs "$(pwd)"`：30 项静态资源校验通过（digest `fe8a07b6242261623afa9db9da9663e2f261feada4efe87e37b75d4fb0e8913a`）。
2. **独立盲审签发**：Gemini Pro 两轮独立只读对抗审查，Round 2 正式签收 **`APPROVED`（0 P0 / 0 P1 / 0 P2）**。

### 2026-12-30 · 已携带回执的在途停止/验收控制指令失效自愈专项验收（分支 `fix/dead-matter-control-command-settlement`）

1. **构建与回归实测（最终代码编辑后执行 `task-6242`）**：
   - `pnpm typecheck && pnpm build`：退出码 `0`。
   - `node --test jarvis/v2-matter-control.test.mjs jarvis/v2-safe-pause.test.mjs jarvis/v2-ghost-ticket.test.mjs jarvis/dsh/organization-gateway.test.mjs jarvis/plain-language-copy.test.mjs`：**244/244 通过**（0 失败），覆盖 `resolveMatterSubmission({ readOnly: true })` 无副作用只读核对（含 `adoptedRoot`、`legacy`、异常吞吐、不写 `retired_matter_controls` 与 `0` 次 IPC）、真实 `ConsumptionOutcome`（`unavailable`/`denied`/`conflict`/`ignored`）及 `transport: 'rejected'` 对停工和 `accept_done` 在途等待的自愈释放、绑定摘要与参数一致性守卫、TOCTOU 竞态（`ended` 自动完结/`cancelling` 与短暂 `503` 保持 `waiting`）以及无 `409` 重新发起取消/验收。
   - `node scripts/verify-v2-redesign-gate.mjs --batch all`：**73/73 项通过，0 问题**（工作区 `367` 文件 / `6287` 用例 / `249` 基线条件标记）；`node scripts/rsi-package-health.mjs "$(pwd)"`：30 项静态资源校验通过（digest `fe8a07b6242261623afa9db9da9663e2f261feada4efe87e37b75d4fb0e8913a`）。
2. **独立盲审签发**：Gemini Pro 三轮独立只读对抗审查，Round 3 正式签收 **`APPROVED`（0 P0 / 0 P1 / 0 P2）**。

### 待确认版本专项验收

2026-12-30，分支 `fix/self-update-retire-superseded-staged`，基线 `bab5b45`。连续登记只保留最后一个包和在途升级目标。成功升级或手动退回后清空，失败、取消、自动退回及中断恢复后保留适用包。优先核对准备时的版本编号，旧记录缺少编号时仅凭可核实的时间判过期。重复清理必须保留回退和共享依赖。弹窗过滤当前版本及其他基线，旧包不得标为最新。

用 Node 行为测试、构建和临时副本验证。原始五条记录应在只读查询时显示零条，申请安装 `be56edcf` 返回 409，清理后副本列表为空。只复制真实状态文件，所有写入都在隔离环境中进行，不更新 4318。

**第一轮本地结果**　Node v24.24.0，pnpm 11.7.0，临时 HOME。修复前 14 项中 13 项失败，原排序测试通过。定向 19/19，文案 32/32。三个独立副本复审发现的反例已修复并复验。真实状态的临时副本在有无运行链接时均显示 0 条，申请安装旧包返回 409，未创建升级任务。连续清理两次都只保留当前和上一个版本的目录及对应资料，其他状态字段与源文件内容未变。实际命令行和接入 SelfUpdateService 的 JSDOM 弹窗也显示 0 条。

首轮八个指定测试文件共 420 项，419 通过、1 失败、0 跳过，退出码 1。首次运行有 4 项 API 用例因默认目录的数据库只读而失败，临时 HOME 下通过。剩余的 `keepCurrentData preserves WAL sidecars` 用例在 CLI 测试服务监听 `127.0.0.1` 时收到 `EPERM`，基线同样失败。中断的那次运行不计入结果。`pnpm typecheck && pnpm build` 退出码 0。

**第二轮复核**　依据[七组反例](regression-register.md#2026-12-30-系统升级的待确认列表和误降级)新增回归。修复前状态 4 项、网页 6 项、打包 1 项均复现失败。三个独立副本继续复现断开的链接、临时清单缺失、首次读取未完成即取消、确认恢复后重复切回、失败打包目录在扫描期间消失。补齐后定向 14/14，文案 32/32。旧接口按有效时间排序的原用例保持通过。该轮对可选检查的判断有误，第三轮已更正。

第二轮在 `TMPDIR=/private/tmp` 和独立 HOME 下运行八个文件，434 项中 433 通过、1 失败、0 跳过。仅上述 CLI 监听失败，重新从 `git archive main` 取出的基线也报相同错误。部分 API 测试按原有逻辑改用成对数据流传输 HTTP。`pnpm typecheck && pnpm build` 与 `git diff --check main` 退出码均为 0。重跑真实状态副本、命令行及 JSDOM 检查，五条旧记录全部隐藏，旧包返回 409，清理两次结果相同，原文件未变。

**第三轮网页升级复核**　对照[打包清单](../../jarvis/dsh/self-update-stage.mjs)和[命令行提示](../../scripts/self-update-stage.mjs)，仅页面展示的四项检查为必需项。附加检查只有 `false` 或 `failed` 才阻止网页升级，兼容对象形式的结果。回归测试验证 `chrome` 为 `skipped` 或 `unavailable`、`liveCompatibility` 或 `runningUpdater` 为 `skipped`、`packageHealth` 为 `pending` 时，其他条件满足的版本显示“可以直接升级”，点击后只向指定版本提交一次请求。修复前这五项均失败，修复后定向 7/7 通过。

第三轮在临时 HOME 下运行 `node --test jarvis/self-update-ui.test.mjs jarvis/plain-language-copy.test.mjs`，108 项通过，0 失败，0 跳过；主环境（无沙箱端口监听限制，临时 HOME 与 `TMPDIR=/private/tmp`）复跑全部 8 个核心测试文件 **439/439 通过**（含 `keepCurrentData` 本地监听恢复用例，0 失败、0 跳过），统一 7 组 `interrogate` 复现探针与可选检查正例复验全通过。`pnpm typecheck && pnpm build` 与 `git diff --check main` 均通过（退出码 `0`）。

本机 `.artifacts/self-update-retire-evidence/` 保留 `r2-commands.txt`、`blast.mjs`、`copied-ui.mjs` 和 `r2-*.log`、`r3-*.log` 原始输出。合入 `main` 后完成真实打包、Chrome 页面与在线 `4318` 实机验收（本 PR 提交前尚未运行全仓 `pnpm check`，未发布）。

### 2026-12-30 · 事项确认、安排和历史工作的处理

分支 `fix/matter-interaction-closure`，本地基线 `382588f`。修复前，确认方案只保存决定，未派工的事项仍显示进行中。多项历史工作没有当前选择时，用户无法结束事项。项目抽屉与详情对退回修改和剩余版本的处理也不同。

- 无工作历史的协作事项应先检查对话能否接收，再记录决定并带事项、项目和有效部门标签提交。失败可重试，不能重复写决定。外部手工事项和已有工作的答复不另发消息。规划目标不授权合并或发布，已有候选、明确确认要求和验收仍走版本核对。
- 对话、详情、侧栏和项目管理一致显示待安排。详情可以直接交办，对话忙时保留原草稿。项目抽屉打开原事项的修改表单，剩余版本使用与详情相同的目标和确认内容。
- 多项历史工作均已结束时可暂停、取消、完成或删除。有工作仍在执行、状态不明或核对期间权限与版本变化时不得误改。重新打开不提交任务，指定工作和共享工作的原有限制保持。
- 用 Node 24 构建，运行文案与八文件专项，用只读 SQLite 副本核对现场状态。记录受控接口、旧用例冲突和未完成的真实环境验收，不更改在线服务。

**本地复验，尚未通过全部验收。** Node 24.24.0、pnpm 11.7.0。上次检查中断后从头重跑，`pnpm typecheck && pnpm build` 退出 0，文案 32/32，新增行为用例 24/24，另测组织路由 3/3。复审发现暂停会丢失待确认版本。补测后，暂停再恢复必须核对原版本，未确认和版本不符均返回 409，确认正确版本返回 200。重复点击、跨对话、并发暂停、旧记录缺创建时间、重启恢复与权限撤销已有反例复验。

八文件合跑 534 项，通过 510，失败 24，取消和跳过均为 0，退出 1。基线分两组跑，六文件 374/374，旧界面两文件 136 项中通过 86，失败 34，超时取消 16（每项上限 8500 毫秒）。按名称比较，原用例均保留，26 项恢复通过，没有原先通过的用例转为失败。旧测试改用现行事项接口，按新要求核对待安排、退回修改和对话授权。仍有 23 项依赖先保存再通知停止，另 1 项要求单独验收共享工作，与现行先核实停止、禁止影响其他进行中事项的规则冲突。保留这些断言，需另行核对两套约定。

只读副本版本 305，共 41 个事项，仅 1 个待安排。17 个计划和 20 个已结束事项均无派单按钮。原库及 WAL 校验值不变。现场没有多条历史工作且未选当前工作的样本，该情形用隔离 SQLite 验证。界面使用 JSDOM，组织测试使用隔离进程和受控模型，未部署。仍需在真实浏览器和隔离实例核对派单、重试、剩余版本确认。命令、日志、用例对照及只读核对脚本保存在本机 `.artifacts/matter-interaction-closure/`。

### 2026-12-31 · 事项交互复审

沿用上述分支与本地基线。针对 Gemini F1–F3 和 Codex F01–F16，补充以下验收条件。

- 普通状态变更、对话修改、恢复和批量安排不能代替发布确认。范围变化后旧版本不可再批准。方案文字、实际答复和当前问题所指的版本必须一致。
- 除了检查每项历史工作是否结束，还须核实外部操作，并在提交前排除工作重新启动。无法查询时保留事项。恢复时明确选择工作，提示与实际选择一致。
- 根据执行状态判断是否需要安排。排队和正在执行的工作、手工跟进的项目、尚未加载的对话摘要都不能误导用户重复安排。
- 主对话未就绪不记录选择。已发送的内容不得重复填写，项目变化后不得沿用旧标签。等待期间保留用户修改，项目详情可直接重试，后续手动操作优先于延迟打开。
- 沿用完整八文件、文案与构建检查，补测批量查询、外部操作、重启及竞态。只读副本核对现场数据，分别记录原分支已有问题和本分支变化。

**复现与修复证据**（本地开发分支，未部署）

- 发布确认（Gemini F2，Codex F01、F02、F05、F06）。同一组请求分别调用 `main`、复审前和修复后的接口。主线保存时会丢失独立候选，批准旧 PR 返回 409。复审前，聊天修改范围或删除后修改项目目标再恢复，旧 PR 仍可获批；普通状态变化又可能丢掉确认要求。修复后，范围不变保留版本，范围变化或旧记录缺少依据时撤销候选并保留确认要求。上述旧版本和未确认请求均返回 409，批准数为 0。主线也存在选项标题与答复版本不符、当前问题的选项漏检，现已修复。当前问题和卡片摘要不一致时，按实际问题核对，历史已完成说明不妨碍普通答复。
- 多项工作（Gemini F1，Codex F03、F12、F13）。外部操作未明时，取消、删除、完成、安全暂停保持等待，强行暂停保留待核实状态。再次恢复会核对全部关联操作。真实引擎在查询第二项工作时唤醒第一项，两条读取路径的取消、完成、暂停均返回 409。无法取得同步快照时保留事项。主线缺少选择会先返回 409，一旦实际查询到未知状态，原约定为 503。复审后已选和未选的四种操作均验证为 503。选定历史任务恢复时，如有待答问题，后续答复仍发给选中的任务。
- 状态和交互（Gemini F3，Codex F04、F07–F11、F14–F16）。运行情况取自当前工作和历史工作，独立于能否追加答复。待核实的操作不允许再派单。工作状态只用于展示，未写入存储。项目移出后重新取标签。缺少对话入口时按本轮要求拒绝保存。已有草稿、正在发送的消息、等待期间的修改和后续主动导航均受保护。项目详情可重试，项目和对话共用恢复选择器。

Node 24.24.0、pnpm 11.7.0。最终 `pnpm typecheck && pnpm build` 退出 0，文案 32/32，网关 50/50，组织网关和安全暂停 78/78。三份现存 Gemini 脚本均退出 0，输出中已排除 12 项、信息记录 11 项、未解决发现 0 项。Codex 原始脚本未在现场找到，按复现条件重建行为测试和接口探针。37 项定向检查在复审前通过 8 项，修复后全部通过。各专项有重叠，未累加为总数。

**八文件验收仍有冲突。** 最后一轮共 561 项，通过 537，失败 24，取消、跳过、待办均为 0，耗时 76839.422481 毫秒，退出 1。与复审前的 534 项逐名核对，新增 27 项全部通过。F08 按本轮明确要求将缺少对话入口时的预期改为拒绝保存。与主线分组基线比较，原 510 个用例名称全部保留，新增 51 项均通过，26 项恢复通过，没有原本通过的用例转为失败。剩余失败与复审前逐名一致。23 项要求先保存后通过对话通知停止，另 1 项允许分别验收仍在共享的工作。保留原断言和现行安全检查，需先统一这两处产品约定再验收。详见 `comparison.log`、`comparison-review.log` 和 `suite-final-run.log`。

只读验证覆盖版本 305 的 6 个项目和全部 41 个事项。12 个外部事项中 2 个有工作历史，均无派单按钮。仅 `m-1787371e0a58` 待安排。17 个计划和 20 个已结束事项均不可派单。现场无多项历史工作且未选择当前工作的样本，也无正在推进且已关联工作的样本，另用隔离 SQLite 和真实引擎验证。只读副本完整性检查通过，写入数 0，原库和 WAL 校验值未变。使用 JSDOM 和隔离的 HTTP 连接，仍待在真实浏览器和隔离实例核对交互及实际派单。命令和原始输出保存在本机 `.artifacts/matter-interaction-closure/review-20261231/`。
