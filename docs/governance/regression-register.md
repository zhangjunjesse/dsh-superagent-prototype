# 缺陷与防复发记录

每项记录现象、根因、影响、复现方法、修复、长期防线、负责人、复验版本及结论。优先消除架构根因，其次用类型或状态限制、自动检查、回归测试，最后才补文字提醒。保留修复前反例和修复后结果。仅写规则、只改提示词或仅重试通过不得关闭。

## 运行日志 · Token 用量的工单范围与筛选恢复（sj-logs-token）

- 基线 `d2371c7` 上，工单独占 22 Token，含一笔共用 20 Token 的请求列表合计 42。选择关联工单时，界面只认原记录的主流程，导致这笔共用请求打不开。在请求列表另选归属和排序，返回后还会把工单汇总筛成 0。由侧栏选定单一工单后切回用量页也可能扩至全部工单。
- 沿用日志库的工单成员关系。业务流程与工单归属同时筛选时，按所属组织和工单号共同限定请求。查看和导出前核查当前归属，关联已撤销或仍待核对时不沿用旧结果。汇总列明所属组织、会话历史、重复次数和归属统计范围。返回时恢复原查询，切回保留流程，显式选择其他流程仍有效。
- 在隔离实例查看无用量旧记录，原来的归属标签会同时显示“用量待核实”和“未提供用量”。归属筛选和计数共用一类，名称改为“用量缺失或待核实”。单条请求按实际数据分别显示。回归测试在同一筛选中核对无用量与负值两种记录。
- 研发在隔离 Chrome 复验上述路径，另核对原生会话事件和受控边界样本、同值跨页、旧游标、旧日志与无效阈值。运行 `node --test jarvis/operation-logs/operation-logs.test.mjs jarvis/operation-logs.test.mjs jarvis/dsh/operation-logs-api.test.mjs jarvis/plain-language-copy.test.mjs`。保留[修复前](<../operation-logs/token-before.png>)与[修复后](<../operation-logs/token-after.png>)的相同操作。
- 续办时在主线 `1858b8c` 和同步后的任务分支重现跨会话事项关联失败。设置中两条事项记录共用编号时，按对话过滤后只剩一条，任务详情和日志流程仍会显示有歧义的事项。单项查询现在先核对编号是否唯一，保留按对话区分的多事项查询。日志回归覆盖两种记录顺序、不同编号的正常关联及请求明细保持 20 Token。可同时复验 `jarvis/dsh/task-visibility.test.mjs` 和 `jarvis/v2-l1-rebuild.test.mjs`。
- 详情查询在 `7b8156a` 上会为保持工单顺序先遍历所有工单。现按请求编号查找成员，再查对应工单并排序。`usage EXPLAIN QUERY PLAN` 同时核对详情内容和索引选择。2,876 条待处理记录的原耗时断言保留，单次超时单独记录。
- 全仓检查仍有基线失败，包括委派状态、界面文案及架构检查。独立验收、静态审核和两次人工确认仍待完成。未合并或上线。

## 2027-01-01 · 同步目标分支后的交接范围、并行验证提示与发布手册权限

- **现象**　按 PR #94 的提交顺序复现。拉取请求改回原基线后再追加提交，一次没有关联编号的旧推送让交付漏掉了 `first.txt`。恢复预览时，项目资料可能使用与交付不同的基线。并行验证时，一个部门的问题已经解决，父工单却仍显示它的旧提示。
- **交付范围**　先核对本次派工、仓库和分支中与交付提交相同的操作。对较早的记录，按拉取请求编号和提交去重，再按 Git 历史排除已有后续记录的祖先提交。改回原基线的记录也参与判断。直线历史的测试从 4 个文件恢复到 5 个，合并分支上的独立推送仍有效。
- **预览恢复**　工作目录恢复到 H，预览仍指向 W 时，项目提示和交付共用同一处基线判断。可写目录先核对 H 对应的操作，再查历史版本和目标分支。能确认原基线 A 时，即使 B 到 H 的记录更晚，也只读取 A 到 H 的两个文件。在 H 上继续提交且基线未变时，任务仍从 A 开始比较，新版本只记录从 H 起的改动。缺少匹配版本或无法确认基线时省略 `projectRevision`。独立运行时，请求的提交与检出不符也不提供改动清单。
- **没有可用历史的连续交付**　若 H 没有历史版本或只有 H 到 H 的空记录，也找不到更早的比较起点，旧实现会沿用另一个预览的基线 D，导致新提交 F 无法通过 Git 祖先检查。现在从 H 开始核对新提交。两种情况下只读审核都检出了 F，项目资料只列出 `followup.txt`。另测从 H 前进的 main 上完成变基，交付使用新 main，清单只含 `feature.txt`。重置到无关历史仍会被拒绝。
- **工作目录**　`prepareTicketWorkspace` 和 `NativeHost.policy()` 在首次等待前记录管理器、`workspaceRuntime`、`workspaceHub` 和两端的分配器。仅准备工作目录时，允许原运行环境首次打开存储并创建使用该存储的分配器。异步读取后和返回前再次核对。即使旧库仍可读取，切换存储或运行环境后也拒绝旧请求。
- **并行验证**　各部门分别保存自己的预检结果。质量审核部门解除草稿限制后遇到连接故障，测试部门仍需同步目标分支。实测只有质量审核部门重试，父工单当次即显示测试部门仍有效的原因。
- **挂载与发布手册**　同一工单重新挂载后，旧分支曾能配上新挂载的权限。`preparedMounts` 在进程内记录准备结果及其仓库数组对应的分配器和挂载。`ownsPreparedWorkspace` 核对原挂载仍有效，管理器浅复制并补充 `allowedProjectIds` 时保留来源，传给业务进程的字段不变。`sessionSkills` 与 `NativeHost.policy()` 返回前复查派工、挂载和发布权限，旧请求不能借用新权限。
- **复验与限制**　基于 `d2371c7`，工作区维护者用本地 Git 和 SQLite 复现 `64390f`。修复前，切换存储后旧请求仍可能拿到发布手册，换分配器或重新挂载后仍可能拿到旧分支。修复后 10/10 项定向回归通过，覆盖两种对象在三个时点的切换、三种挂载变化和首次打开存储后浅复制的正常路径。上轮首单完成记录见 `.artifacts/rebase-handoff/runbook-lazy-init/completion-final.log`。仅验证本地场景，未部署。

## 2027-01-01 · 三层委派中，方案和独立评审被要求提交拉取请求

- **现场与影响**　`sj-logs-token` 的需求分析部已提交三份方案文档，但审核时又被要求核对拉取请求。部门继续工作时又被要求自行组织独立评审，最终整项工作等待人工处理。
- **根因**　父部门保存了工作阶段，委派请求没有把该阶段和负责方案的部门绑定到具体派工。子部门沿用最终上线目标决定本轮交付要求。另一个反例表明，空的拉取请求列表曾让阶段检查误判通过。
- **修复**　由原派工或与之对应的后续审核决定工作阶段。只有原委派、任务、授权、验收要求和文档证据全部匹配时，文档部门才可交回结果。独立评审必须记录对当前方案的唯一意见。开发、测试、代码审核和最终发布继续逐项核对原版本、独立评审、全部交付要求和用户授权。
- **长期验证**　运行 `tests/delegated-stage-pipeline.spec.ts`、`tests/delegated-design-router.spec.ts`、`tests/delegated-work.spec.ts`、`tests/recover-planning-handoff.spec.ts` 和 `jarvis/process-runtime/document-handoff.test.mjs`。检查三种里程碑、驳回与修订、并行测试与审核、伪造阶段与验证文件、替换派工、断点恢复和重复申请。
- **补充材料**　并行验收时，提供材料的部门可能不参与验收。用 `tests/worker-first-flow.spec.ts` 和 `tests/parent-help.spec.ts` 检查系统能否沿有效求助记录核对原派工，单独核对提供方的工具权限，并拒绝重启后被改成方案工作的补件请求。
- **独立复查与反例**　集团把方案交给研发管理部后，曾在继续安排或确认完成时要求集团再做一次方案。现按首轮派工、每次继续的决定和唯一负责部门核对。只有旧记录可缺少下一次派工编号，仍须核对两端原始决定与评审证据。等待用户确认合并或上线时连续检查两次，审核编号和验证结果必须保持不变。证据改变时重新核对。
- **权限复查**　纯文字的高风险方案与评审只允许读取材料。兼任质量审核的部门做方案时不要求拉取请求，审核代码时仍须通过检查。上级不能通过写文件权限授权创建拉取请求、执行命令或运行验证。恢复旧委派和跨部门补充材料时重新核对派工阶段。生产发布缺少独立评审检查时，在访问远端前停止。用上述专项及 `tests/v2-risk-routing.spec.ts`、`tests/parent-help.spec.ts`、`tests/business-verification.spec.ts` 验证。
- **再次复查**　直接接单曾生成两个不同的决定编号，导致集团重复安排方案。现沿用引擎保存的编号，继续派工时逐一核对非空审核编号、说明和执行部门。未接入阶段检查时，根据原工单的方案记录拒绝高风险委派、跨部门补件和发布。每次操作都重查当前审批，旧协调部门仍能安排工作，不能代替最终评审。旧工单等待方案通过时不能启动模型验证、提出研究候选、创建拉取请求或运行命令。另运行 `tests/tools.spec.ts` 和 `tests/v2-supply-action.spec.ts` 验证真实接单和并行派工。
- **旧记录与撤销审批**　工作编号缺失或指向别处时，按工单保存的方案负责人索引核对。旧协调部门没有索引时，必须找到唯一匹配的原派工。续办双方都缺少证据编号、同时记录不同的执行部门时均拒绝审批。删除评审决定后，原会话的模型验证、草稿检查和写入也立即停止。恢复待发送的委派、授予工具权限和跨部门补件时都要核对当前参与部门，即使没有拉取请求检查结果也一样。用上述专项和 `tests/operation-scope.spec.ts` 验证。
- **派工冲突与审批缺失**　同一工单不能用另一个工作编号重复登记派工。核对原始派工时，即使已有负责人索引，也要检查是否有多条记录。发现冲突时，合并前的远端查询不得启动。方案负责人缺少独立评审标记时，仍按原委派和上线要求核对审批，无法确认时只允许读取。求助工单的执行部门不一致时，拒绝这次求助，其他工单仍能在同一轮提交或停止。用 `tests/business-verification.spec.ts`、`tests/delegated-design-router.spec.ts`、`tests/delegated-work.spec.ts` 和 `tests/parent-help.spec.ts` 验证。
- **原始评审要求与求助恢复**　评审标记丢失时，仍按同一部门、工作编号和工单的原始请求核实要求。未指定部门时也要核对负责人索引。受委派的协调部门同样必须只有一条匹配的原始派工。自动接单的叶部门没有路由会话时，核对引擎保存的接单决定。执行部门记录临时冲突时暂停补件并保留转交，恢复原目标后沿用原决定，只回复一次。父工单停止或请求方确实退出时仍要撤销补件。用上述专项和 `tests/v2-deterministic-admission.spec.ts` 验证。
- **原始接单与跨单查询**　在线和停机查询都要核对委派、触发记录、接单结果和工单。原始请求、派工、负责人索引的工作编号必须一致，后续低风险请求不能覆盖原始评审要求。旧的自动接单记录没有派工编号时，仍要核实引擎保存的原决定。用 `tests/delegation-preparation.spec.ts`、`tests/v2-deterministic-admission.spec.ts`、`tests/business-verification.spec.ts`、`tests/delegated-work.spec.ts` 和 `jarvis/process-runtime/delegation-recovery.test.mjs` 复验。
- **同一工单的后续决定**　补充要求或回答问题时，后续请求可能被拒绝或延期。只按工单编号查找原派工时，只核对已接受的派工。原决定编号或存储位置匹配时仍须核对全部字段，原派工被改成拒绝或出现第二条已接受的派工时，合并前必须停止。用 `tests/process-delegation.spec.ts` 和 `tests/v2-deterministic-admission.spec.ts` 验证。
- **停止、部门恢复与发布核对**　有工单却缺少原始接单记录时，不能确认已停止。发布前也要核对原委派、触发记录、接单结果和工单。等待部门的工单由原接单决定和首次派工证明身份，同一工作编号不能登记第二个接单决定。部分记录丢失时，仍按本地方案或负责部门索引核对独立评审。组织状态只把异常委派标为失败，其他工单仍能查询。用 `tests/process-delegation.spec.ts`、`tests/v2-deterministic-admission.spec.ts`、`tests/delegated-design-router.spec.ts`、`tests/business-verification.spec.ts` 和重启后的停机查询验证。
- **委派核对与等待部门后的方案**　接单后必须能核对请求原文、来源、验收范围、接单状态和原派工。核对失败时不能确认已停止或允许发布，其他工单仍可查看。只有原接单决定、等待记录和当时的说明一致，才可恢复延期派工。两种派工入口都要保留先写方案的要求，等待说明不能算方案。只有当前方案的审核通过后才可完成或执行，独立评审要求仍然有效。用 `process-delegation`、`v2-deterministic-admission`、`business-verification`、`delegated-design-router` 四组测试检查。
- **普通方案审核、恢复接单和停止**　要求先出方案的任务，执行和合并前都要核对原始请求、作者、报告、审核决定和后续派工。确认完成时保留当时的方案报告，重试时核对原派工到实际交付者的每一步。失败或受阻的方案只能重新提交。接手执行的部门使用已经核实的上级委派。恢复接单前核对原文、验收要求和停止记录。原委派记录丢失时，仍须通过触发索引、接单记录和工单核实是否已开始执行。用 `delegated-design-router`、`business-verification`、`process-department-waits`、`v2-deterministic-admission` 和 `process-delegation` 测试覆盖这些情况。
- **重复接单与方案证据（F18–F23）**　原委派记录丢失后，换命令编号也不能重复接单。同一委派对应多张工单时，拒绝查询、停止和发布。核对任务原文、提交人和材料，保留同一工单的正常补充、答复与停止。方案由本部门负责时，不能改成由其他部门负责来跳过检查。即使方案标记丢失，也按原派工核对报告、评审、决定的先后顺序和确认时的报告内容。回归见 `process-delegation`、`v2-deterministic-admission`、`business-verification`、`delegated-design-router`。
- **答复与方案审核（F24–F30）**　追加、回答或停止前，重新核对原委派、任务内容和目标工单。答复只能用于原问题。查询时也要逐条核对命令及其处理结果，缺少对应记录时不能确认已停止。即使只剩最初的请求，仍须遵守方案要求。确认方案时核对原审核请求或其重试记录、实际日期及报告、审核、决定和后续工作的先后顺序。回归见 `process-delegation`、`business-verification` 和 `delegated-design-router`。
- **答复记录与审核恢复（F31–F37）**　确认答复或停止前，从工单反查发送部门、原问题、对应输入和处理结果。记录缺失或不一致时，不能确认已停止。即使只剩请求，也要核对负责部门和原方案要求，逐次检查续办时间。审核超时后，只有原请求能补记已完成的决定，重复恢复只记一次。重试须对应实际失败的那次审核。回归见 `v2-deterministic-admission`、`business-verification`、`delegated-design-router`。
- **委派输入、停止与方案续办（F38–F48）**　补充消息不能替人回答问题。确认答复或停止时，核对输入身份、原问题、实际决定和工单状态。派工记录缺失时，仍按原决定的顺序索引查找负责部门。每次续办和重试都要核对报告、审核内容和起止时间。确认审核结果时，对照原会话和失败请求，保留旧版没有请求序号的重试。回归见 `v2-deterministic-admission`、`business-verification` 和 `delegated-design-router`。
- **停止、答复和方案续办（F49–F61）**　核对原始委派、停止决定、答复人和问题。按原派工确认负责部门，逐次核对报告、审核内容和起止时间。重试必须能对应上次失败，记录不一致时暂停执行和发布。旧版续办仍须核实原派工和接续关系。
- **追加、答复和策略变化（F62–F63）**　补充内容被忽略、取消或超时，或答复已过期时，上级仍能查询和停止原任务。策略变化后重新评估，超时仍按原次数重试。只有原任务的停止决定与处理结果一致，才能确认这次停止已执行。
- **重新评估前的补充消息与旧版任务恢复（F64–F65）**　策略变化后，追加内容、答复和停止请求都按实际处理结果显示。旧版任务超时后重启，仍可查询、停止或继续评估。核对补充消息的来源并保存处理结果后，再把消息移出等待队列。停止记录缺失或矛盾时，不能确认任务已停止。
- **历史任务**　`scripts/recover-planning-handoff.mjs` 只处理已核实的这次故障。先备份并停用相关服务，用 `--dry-run` 核对。获授权后用 `--apply` 登记申请，原部门下次启动再次核对并安排审核。再次查询显示 `applied` 只说明审核已经安排。原文档、历史等待记录和两端委派内容保留。
- **负责人和验证范围**　组织任务引擎维护者。以 `dfe6e0b` 为基线，在隔离目录复现原故障并验证修改。真实模型、远端仓库、4318 部署和现场恢复仍待核实。

## 2027-01-01 · 过期复核接力队列头阻塞导致后续复核永久卡死根因修复（PR #88）

- **现象与影响**：PR #87 热升级上线 `4318` 后，`unit-mwr8iikx-ckz0f` 已无报错地生成了最新复核 `5e20d1f5afc1`（`seq: 2`），但旧版遗留在 `effect` 表中的已取代复核 `f0f19490c0aa`（`seq: 1`）每 60 秒在 `authorizeRouter` 上抛出 `核对结果已经变化，请重新查看。`，因 `Effects('relay')` 采用 `ordered: true` 按 `ORDER BY seq LIMIT 1` 严格阻塞执行，导致后续所有新复核被永久卡死。
- **根因**：[sessions.ts](src/app/sessions.ts) 中 `Sessions.relay()` 入队新 `result_review` 时未取消同工单指派上已作废的旧 `review` 及对应重试队列表项；同时 `routerEnvelope()` 仍用 `resultReviews.find(...)` 接收已不是 `.at(-1)`（或已决策/已结束）的历史 `review_id`，使得过期的有序 `relay` 既不会被提前取消，也不会在重试时被安全丢弃。
- **修复与防线**：
  - 在 [sessions.ts](src/app/sessions.ts) `Sessions.relay()` 入队 `result_review` 时自动取消同指派上旧 `review.id` 及其关联重试 `relay`；在 `routerEnvelope()` 对已不是当前最新未决策非部门 WAIT 态的 `review`（包括持久化恢复的 `saved.kind === 'review'`）直接返回 `null` 使 `prompt` 幂等跳过，同时严格保留“当前最新未决策 `latestReview` 若仅因短暂传输/上下文变化不匹配仍进入 `authorizeRouter` 抛错重试”的不变式。
  - 在 [v2-scoped-router.spec.ts](tests/v2-scoped-router.spec.ts) 新增回归测试，验证历史遗留过期 `review` 自动丢弃以放行 `seq: 2`、`sessions.relay()` 主动取消同单旧复核与重试项，以及当前最新复核短暂不匹配仍保持重试。

## 2027-01-01 · 停止态子部门离线查询补齐 `remote`/`producerLineages` 与 `stalledReview` 对齐（PR #87）

- **现象与影响**：PR #86 热升级上线 `4318` 后，`unit-mwu5afwl-f7seb` 成功上浮 `TIMEOUT` 失败，但 `unit-mwr8iikx-ckz0f` 并行组内已完成审核的 `unit-sj-quality-20261127` 因空闲休眠进入停止态，离线查询其工单结果时在 [manager.mjs](jarvis/process-runtime/manager.mjs) `stoppedResults` 上抛出 `Error: this.delegated.remote is not a function`，导致并行组 `reviewContext` 混入报错，管理部复核通知 `relay:f0f19490c0aa...` 卡在 `核对结果已经变化，请重新查看。` 无法投递。
- **根因**：PR #83 为 [runtime.ts](src/process-runtime/runtime.ts) `ProcessRuntime.delegationResult()` 新增 `this.delegated.remote(ticket, item)` 与 `this.delegated.producerLineages(snapshot.ticketId)` 调用，以及 PR #86 为 [delegation-ingress.ts](src/process-runtime/delegation-ingress.ts) 新增 `stalledReview` 判定时，离线只读投影 `stoppedResults()` 与 `stoppedDelegation()` 未同步补齐对应方法与状态判定（且 `verifiedCurrentLineages` 未从 [runtime.ts](src/process-runtime/runtime.ts) 再导出到 `lib/process-runtime.js`）。
- **修复与防线**：
  - 在 [runtime.ts](src/process-runtime/runtime.ts) 再导出 `verifiedCurrentLineages`，并在 [manager.mjs](jarvis/process-runtime/manager.mjs) `stoppedResults()` 补齐与 `DelegationExecutor` 一致的 `remote` 和 `producerLineages()`，在 `stoppedDelegation()` 补齐与 `InboundDelegations.snapshot` 一致的 `stalledReview` 失败判定与诊断摘要。
  - 在 [wave1-runtime.test.mjs](jarvis/process-runtime/wave1-runtime.test.mjs) 增加停止态多轮 `continuedAfterReview`（含本地续接与远端委派前序血缘）与 `stalledReview` 耗尽的离线/在线一致性回归测试（`assert.deepEqual(projected, reference)`）。

## 2027-01-01 · 阶段验证记录结构、路由工具与质审越界及子部门超时挂死根因修复（PR #86）

- **现象与影响**：PR #84 上线后推进 `m-7045a15f253a`（`JW-082e0f4101ac`），总耗时达 ~70 分钟且测试验收部最终挂死不动：
  1. 三个叶部门全部在首次交接时被拒：研发部返工 3 轮（耗掉后 8.1 分钟）；质量审核部因写入 `verification/quality-review.json` 被静默跳过而在 `185412` 报 `交付版本与拉取请求不一致，或本部门的验证记录不完整。`；测试验收部因顶层写 `"verdict": "passed"` 且 `binding` 多出 `repository`/`headRef` 在 `184890`/`186000` 连续两次报 `验证部门或候选版本与记录不一致。`。若任务仓库不是 `SuperJarvis` 本身，外部仓库的 Worker 无法反查 `src/`，将 100% 永久卡死。
  2. 测试验收部 Router 持 `bash` 连续盲查 `hub.sqlite` 与发布产物 99 次，耗尽两轮看门狗预算并报 `TIMEOUT`（`186965`）。
  3. 质量审核部违背纯静态审查定位，重复执行克隆构建、260 项回归与浏览器测验（15 分钟、127 次工具调用），与测试验收部高度重叠。
  4. 测试验收部 Router 复核 `TIMEOUT` 耗尽重试且无 `retryAt` 后，[delegation-ingress.ts](src/process-runtime/delegation-ingress.ts) 对 `report.state === 'waiting'` 的工单仍向外汇报 `status: 'running'`，导致上级研发管理部与集团中枢无限干等。
- **根因**：
  1. [manager.mjs](jarvis/process-runtime/manager.mjs) `#stageProducers` 强依赖 `verification/(development|qa|quality|demo|completion).json` 与嵌套 `{ prNumber, binding, verdict }` 结构，而 [git-and-testing.md](skills/sj-roles/sj-developer/references/git-and-testing.md)、[e2e-verification.md](skills/sj-roles/sj-qa-verifier/references/e2e-verification.md) 与 [static-diff-audit.md](skills/sj-roles/sj-quality-reviewer/references/static-diff-audit.md) 完全未给出固定路径、嵌套结构与 6 字段约束；同时 [join-barrier.ts](src/core/join-barrier.ts)、[stage.ts](src/core/stage.ts) 与 `#stageProducers` 未透传具体文件名和字段错误。
  2. [sessions.ts](src/app/sessions.ts) 给域内（scoped）部门 Router 开放了 `bash`/`pwsh`/`job_*` 工具，使 Router 遇到核对报错时绕过退回 Worker 而自行长期盲查。
  3. 质量审核部参考文档未明文禁止独立构建与全量复测，仅写“默认不运行”。
  4. `InboundDelegations.snapshot` 未检查 `report.state === 'waiting'` 下已耗尽 `modelFailure` 重试（`!reviewRecovering`）的终态卡死情况。
- **修复与防线**：
  - 在三份角色技能参考文档补齐 `verification/{development,qa,quality}.json` 路径、嵌套结构及严格 6 字段 `binding` 规范，并在 [static-diff-audit.md](skills/sj-roles/sj-quality-reviewer/references/static-diff-audit.md) 明确禁止质量审核部自行克隆构建、重跑全量测试或启动浏览器。
  - **支柱 1（同步提交门禁 + 预填模板）**：在 [stage.ts](src/core/stage.ts) 新增 `validateStageHandoffArtifacts`（复用同一组 `CandidateBindingSchema`、`QaVerdictSchema`、`QualityVerdictSchema` 与 `verifyAcceptanceCoverage`，并保持与 `#stageProducers`/`JoinBarrier` 在重复文件/数组项与 `forbiddenChanges` 校验上的一致性），并接入 [executor.ts](src/app/tools/executor.ts) `orchestrator_report(state: "ready")` 执行边界；缺文件或格式/绑定错误时直接在 Worker 当前轮同步拦截并给出预填真值模板（`repoId`/`prNumber`/`baseRef`/`acceptanceSpecDigest`/`instanceId`），同时放行合法的 `verdict: "failed"` 缺陷报告。
  - **支柱 2（质量审核硬运行守卫与研发自测收敛）**：按用户确认的分工收敛，在 [sj-developer/SKILL.md](skills/sj-roles/sj-developer/SKILL.md) 与 [git-and-testing.md](skills/sj-roles/sj-developer/references/git-and-testing.md) 明确研发部聚焦改动范围内的定向单元/回归测试及 `typecheck`/`build`，完整仓库套件与真实浏览器端到端验证统一由 `sj-qa-verifier` 执行；在 [native-host.mjs](jarvis/process-runtime/native-host.mjs) 新增并导出按命令位置匹配的 `staticReviewShellGuard`，在 `scope.tools.guard` 中对 `sj-quality-reviewer` 放行只读 `git diff`/`show`/`log` 与文本查看命令（不误伤文件名中含工具名的 `cat`/`git diff`/`grep`），同步拦截 `pnpm`/`npm`/测试器/`git clone|archive|worktree`/浏览器启动，消除三遍重复重构建与重测试。
  - 在 [join-barrier.ts](src/core/join-barrier.ts) 新增 `handOffIssue`（`canHandOff` 复用）及 Zod 字段级提示，在 [stage.ts](src/core/stage.ts) 与 [manager.mjs](jarvis/process-runtime/manager.mjs) 透传缺失文件名、平铺 `verdict`、错误 `instanceId` 与多余 `binding` 字段名，维持全部 fail-closed 拦截。
  - 在 [sessions.ts](src/app/sessions.ts) 收紧域内 Router（`request` 与 `router/`）工具集为 `['skill', 'read', 'read_image']`，保留独立 legacy `masterId` 兼容性。
  - 在 [delegation-ingress.ts](src/process-runtime/delegation-ingress.ts) 对已耗尽 `modelFailure` 重试（`!reviewRecovering && !callbacks.recovering`）的子部门待复核工单向外上浮 `status: 'failed'` 及明确摘要，使上级委派轮询即时感知并触发补派。
  - 在 [model-surface.spec.ts](tests/model-surface.spec.ts)、[v2-role-skills.spec.ts](tests/v2-role-skills.spec.ts)、[v2-join-barrier.spec.ts](tests/v2-join-barrier.spec.ts)、[stage.spec.ts](tests/stage.spec.ts)、[v2-dynamic-prompts.spec.ts](tests/v2-dynamic-prompts.spec.ts)、[process-delegation.spec.ts](tests/process-delegation.spec.ts)、[native-host.test.mjs](jarvis/process-runtime/native-host.test.mjs) 与 [v2-multiprocess-bootstrap.test.mjs](jarvis/v2-multiprocess-bootstrap.test.mjs) 补齐对应单测、工具守卫测试与真实多进程 IPC 回归验证。

## 2027-01-01 · 初始单目标委派丢失路由目标导致管理部接单被拒（PR #84）

- **现象与影响**：PR #83 热升级到 `4318` 后重跑 `m-7045a15f253a`（`JW-29ee4d5d8f9b`），`superjarvis-研发管理部` 在执行 `orchestrator_route accept` 时连续三次被拒绝并报 `无法确认这份资料与本次工作的关系。`，导致集团中枢一直卡在 `Waiting for child admission.`。
- **根因**：PR #83 在 [manager.mjs](jarvis/process-runtime/manager.mjs) 的 `ticketPolicy` 中仅读取 `parentAssignment.executionTargets` 与 `parentAssignment.executionTarget` 校验下级接单资格。按 [model.ts](src/core/model.ts) 的领域定义，首轮单目标路由在 `assignments[0]` 上不写 `executionTarget`，而是把选中下级存在父组织数据库 `kv` 表的 `process-delegation:route:<triggerId>` 与 `process-delegation:out:*` 中，导致全部首轮单目标下级接单时 `parentTargets` 为空数组而被误拒。本地旧测试构造父工单时手工填了 `executionTarget` 和 `executionTargets`，未覆盖真实引擎首轮无该字段的路径。
- **修复与防线**：
  - 在 [manager.mjs](jarvis/process-runtime/manager.mjs) 新增 `#assignmentTargets(ownerId, ticket, assignment)`，优先读取显式 `executionTargets` / `executionTarget`，仅在首轮无后续任务的触发派工上回读父组织只读库中的 `process-delegation:route:` 与有效 `process-delegation:out:*` 记录，禁止把首轮路由漏传给续办轮次，并在 `ticketPolicy` 与 `#ticketPolicy` 两处统一复用。
  - 在 [v2-multiprocess-bootstrap.test.mjs](jarvis/v2-multiprocess-bootstrap.test.mjs) 增加真实多进程 IPC 回归测试，覆盖无 `executionTarget` 的首轮路由通过 `route` 与 `out` 放行受委派部门、拦截未委派同级部门，以及续办轮次不继承首轮路由目标。
- **验证**：Host Node v24.24.0 + 规范 `TMPDIR` 下运行 `git diff --check`、`node --test jarvis/plain-language-copy.test.mjs`、`node --test --test-timeout=90000 jarvis/v2-multiprocess-bootstrap.test.mjs` 全部通过；随后合入 PR #84 并热升级 `4318` 实单重跑验证。

## 2027-01-01 · 三层组织 pr_ready 协调器闭环、祖先血缘保留与独立核验拉取授权（PR #83）

- **现象与影响**：`JW-df028258c038`（事项 `m-7045a15f253a`，目标「提交待审 PR」）在研发部门打开 PR #82 后，上层三层协调器持续停留在 `PREFLIGHT_BLOCKED` 循环，无法继续交给独立测试部与质量审核部，也无法在验证通过后结束当前工单。
- **根因**：
  1. `bindCompletionPolicy` 与 `evaluateStage` 在 `pr_ready` 下未保留协调器与发布角色（含 `dsh-superagent-` 前缀和 `0` 个下级目标的协调器）的 `all_deliverables` 模式，且 `evaluateStage` 在显式 `merge`/`deploy` 之外阻止了协调器无下游 `follows` 时的 `pr_ready` 完结；同时绑定自身 `author` PR 时会意外把模式改回 `stage_handoff`。
  2. `pullRole` 未去掉 `dsh-superagent-` 前缀；`Tickets.create` 未按固定 `pullIdentity` 与 `decisionId` 自动绑定受限 `verifier`/`reviewer` 的 `pullGrants`，且存在绕过校验路径；`stageReview` 在 `joinBarrier` 冲突或角色不合法时曾被 `try/catch` 吞错。
  3. 协调器使用 `continuedAfterReview` 进入第 2 轮并行独立测试与质量审核后，阶段结果查询未通过 `verifiedProducerLineages` 保留第 1 轮研发产出部门血缘，导致跨轮次丢掉开发 PR 的作者身份。
  4. 多进程管理层 `manager.mjs` 未阻止作者祖先兼任核验部门、未隔离非委派与跨事项复用工单及跨分支协调器可见 PR，导致多轮与跨部门场景下出现权限串单或自审风险。
- **修复与防线**：
  - 在 [completion-policy.ts](src/core/completion-policy.ts)、[stage.ts](src/core/stage.ts)、[pull-registry.ts](src/core/pull-registry.ts)、[tickets.ts](src/core/tickets.ts) 固化单一角色完成态模型与 `pullGrants` 边界校验，`pr_ready` 必须经过已钉死的 `joinBarrier` 与 `verifiedGateReceipts` 并显式拦截 `merge`/`deploy`，非 `pr_ready` 无 `follows` 完成态需同时核实 `mergedCommit` 与 `released`。
  - 在 [delegation-contract.ts](src/process-runtime/delegation-contract.ts)、[delegation-executor.ts](src/process-runtime/delegation-executor.ts)、[original-runtime.ts](src/process-runtime/original-runtime.ts)、[runtime.ts](src/process-runtime/runtime.ts) 传播并校验 `producerLineages`，并在 `stageReview` 失败时直接报错中断，消除静默兜底。
  - 在 [manager.mjs](jarvis/process-runtime/manager.mjs) 通过 `verificationDepartments` 禁止祖先自审，在 `ticketPolicy` 校验已存在工单的 `workRef` 与委派祖先一致性，按部门分支隔离 `#publishedPulls`。
  - 修复 [system-api.test.mjs](jarvis/dsh/system-api.test.mjs) 3 处测试改用系统临时目录并清理，避免污染工作区临时产物。
- **双路对抗复核（Adversary A + B）与修复后复验**：
  - 修复双路只读对抗发现的全部高危项（Adversary A 4 项 P1：`Tickets.create` 非 GitHub 来源绕过、空 `follows` 缺少 `mergedCommit` 校验、`stageReview` 吞错、非委派与自审防御；Adversary B 1 项 P0 与 2 项 P1：跨 `continue` 轮次丢失开发部门血缘、多部门测试选人与跨分支 PR 隔离、单协调器 `roleSkill` 剥离与绑定自身 PR 后误切模式）及跨事项 `qa-ticket` 碰撞问题。
  - 复验结果（Host Node v24.24.0 + 规范 `TMPDIR`）：`git diff --check && pnpm typecheck && pnpm build` 通过；`jarvis/plain-language-copy.test.mjs` 32/32 通过；8 组核心 Vitest 用例（[v2-completion-policy.spec.ts](tests/v2-completion-policy.spec.ts) 等，含非模拟 3 层实测与反例回归）524/524 通过；[v2-multiprocess-bootstrap.test.mjs](jarvis/v2-multiprocess-bootstrap.test.mjs) 10/10 通过；[gateway.test.mjs](jarvis/dsh/gateway.test.mjs) 99/99 通过；[system-api.test.mjs](jarvis/dsh/system-api.test.mjs) 定向 3/3 通过；5 个对抗复现脚本中 `repro1.ts` 跑通三层 `pr_ready` 完结，`repro2.ts`/`repro3.ts`/`repro3_manager.mjs` 正常退出，`repro4.ts` 在 [stage.ts](src/core/stage.ts) 第 280 行按预期拦截未独立核验的协调器自建 PR。
- **当前边界**：本地修复与对抗复验已完成；待并入 `main`（PR #83）、热升级本地 `4318` 服务，并在真实组织进程上重跑 `m-7045a15f253a` 与 `sj-logs-token`。

## 2026-12-27 · 测试范围说明与合并交办（Wave 13）

- 本轮复审覆盖 8 项 P1 和前两项 P2。限制说明中提到失败、未测核心功能或已取消时，仍须停止验收。混合通知按任务核对取消和失败，进度中的失败优先。模型提供的列表不能改派已有任务。直接交办和恢复都要核对原事项的创建时间、归属和删除记录。
- 补测时，原来一次保存一个事项会在写入冲突后留下部分更新。现在每次尝试只保存整批一次。连续三次冲突后保留原通知，重试成功时只增加一次记录版本。清空对话前先关联已交办的事项，原消息已清空时核对原始命令和会话，不恢复聊天内容。返工按事项保留原因、要求和旧报告，同组其他事项的验收不受影响。相同问题的答复同步到相关事项，不复制自动推进授权。
- 首轮八文件联测 495/496 通过。旧恢复冲突测试依靠重放已删除的任务制造重复关联，现直接写入历史冲突样本，并同时检查重放被拦截和恢复时仍拒绝冲突。补测后一次联测为 500/501，通过调整归属检查顺序保留了询问转为新任务时的隔离行为。复测旧测试及相关反例 5/5 通过。独立复核另测 29 项通过，含混合通知、单项归属和后台答复。以上仅为当前工作树的本地证据。
- 在本地基线 `6ce7fb0` 上用新增的 26 项事项和运行时测试复现，3 项通过，23 项失败。另有 1 项页面测试复现了验收按钮消失。原来把范围说明里的「未测」当作功能未测，回复中断后也可能找不到交办时选中的事项。
- 现在只在判断交付说明时区分设备、浏览器和发信环境等限制，页面保留原文。功能失败、检查未通过、取消、缺少证据仍会阻止验收。合并交办按原始选择逐项关联和核对，回复丢失时从原对话与已保存的交办记录恢复。原记录暂时无法读取时保留通知，恢复后无需重新交办。
- 首次组合测试有 3 项失败，已修复重复选择、删除后恢复冲突和明确跨项目选择的兼容问题。独立复核又发现送验后收到失败消息、删除后复用编号的情况，已补测。重试测试曾把查无消息的返回值误写为 `undefined`，按实际接口改为 `null` 后通过。
- 负责人为本轮开发与独立复核人员。验证范围见[验收标准](acceptance-criteria.md)。本地使用真实 SQLite 和交办记录，模型回复、时钟和页面环境受控，按 L3 记录。未提交、未部署，线上效果尚未验证。

## 2026-12-27 · 部门时间轴输出物（Wave 11）

- 再次复审 P1 第 1、2 项。首次交给单个部门时，目标只写在路由记录中。旧逻辑跳过了整条下级分支。现在按层和部门批量查路由，再查需要的外发记录，兼容字符串和对象两种路由。旧工单没有路由和本地执行记录时，仍须核实外发记录、快照和子工单授权。两层委派能看到两级文件。100 份有效子工单来自同一部门时，工单表查询由 101 次降为 2 次。上级只查 1 批外发记录，下级共查 1 批路由。多个上级工单在同一层交给同一部门也只需 1 批子工单查询。
- 再次复审 P1 第 3 项。时间轴只核对文件登记、归属、真实路径、可读性、普通文件类型和版本大小。文件删除、大小变化、目录替换和越界时不展示。内容被等长替换仍会列出，预览和下载由原接口重新计算 SHA-256 并返回 409。登记超过 4 MiB 时在读取前跳过。每份工单只检查最近 256 条版本记录，旧式文件列表取前 256 条，范围外的记录不参与本次检查。100 个各 8 MiB 的稀疏文件在空缓存下读取登记 1 次、读取正文 0 次，单次本地方法用时 32.35 毫秒，未测线上延迟。
- 再次复审 P1 第 4 项及 P2 第 1、3、4 项。标题能识别紧接中文的文件路径、含尖括号的目录和以空格开头的文件名，保留普通文字和分数中的斜杠。当前轮以 `currentBundle` 为准，过去每轮只展示该轮最后登记的一组文件，保留无分组的旧记录。原登记会合并内容完全相同的版本，历史记录不能还原重复发布同一组文件的先后。JSON 中的高精度小数和科学计数法按原文显示。刷新后清单更新文件、标题和下载链接，减到四项以内时关闭。补测阶段编号同时改变时焦点回到该部门的文件图标。
- 首次复审 P1 第 1 至 3 项及 P2 第 1 项。原先仅凭委派记录就能显示未登记或已替换的地址，部分图标点击后无法下载，标题还可能包含本机路径。现在只认当前工单登记，核对组织、工单、派工和执行目录。委派记录只能补充已核实文件的标题，标题含本机路径时改用文件名。接口和界面均拒绝身份缺失、归属不符及路径异常的记录。已补测登记中断和地址中的特殊换行符。文件内容的核验时机按再次复审要求调整，见上文。
- 首次复审 P1 第 4 项。修复前，含 100 次本地派工的工单刷新两次会查询外发记录 200 次。现在两次刷新均不查外发记录，每次最多查 1 批路由，登记文件共读取 1 次。明确选择本地执行的任务在开始前也不查外发记录。每个查询服务最多保留 64 份登记，每份最多保留 256 个文件的状态。每次仍检查真实路径和文件状态。
- 复审 P2 第 2 至 6 项。文字预览统一限制为 512 KB，差异预览还限制为 3000 行，超限后提供完整下载。含长整数的 JSON 按原文显示。补测刷新后第 4 个图标折入清单、键盘切换文件、隐藏再显示页面时的焦点。阶段详情只显示本阶段的文件。图标组靠得太近时调整间距，整行排不下时合为部门清单，仍可逐个打开。以上为本地受控验证，未部署。
- 独立复核用测试工单重现了委派编号在请求、快照和子工单中同时缺失仍能匹配的情况。现在读取文件前还要确认委派编号和上级决策编号都存在。编号缺失时跳过该分支。
- 首次实现误将旧目录 `@version` 里的普通文件当作版本地址。现用原下载接口的完整路径格式区分，保留旧目录，拒绝解码后会指向版本文件的歧义地址。日志接口测试同时验证实际下载、归属不明、同名多版本和登记损坏。界面测试核对下载地址、旧请求取消和刷新后焦点。
- 在基线 `2c6aed3` 上复现了普通日志标题漏出中文扩展名的问题。原文件名规则只识别拉丁字母开头的扩展名。现按 Unicode 字母判断，复跑原有文件名和版本号对照用例。以上修复仅在工作区验证。

## 2026-12-27 · 日常对话滚动与回复超时

- 基线 `1fd2bf48`。用户报告长草稿和部门停止提示出现时，滚到底后会回弹，持续调用工具的回复也会在设定秒数到达时中断。本轮仅改工作区，不提交、不发布。
- 验收要求是滚到底后持续显示最新回复，主动上滚时保留阅读位置。用页面脚本和受控尺寸重现滚动事件、重绘和输入区变高的先后顺序。用受控时钟和会话事件核对有进展时继续、无进展时按设置停止、连续进展也有总时限。保留手动停止、已保存的内容和会话隔离。
- 旧版轮询重复测量草稿，临时把输入框从 180 像素缩到 36 像素，浏览器可滚动范围随之缩短。受控布局复现了 144 像素回弹。现在草稿不变时轮询跳过测量，编辑时保持输入区原有高度直到测量结束。仅回复文字变化时原地更新。重绘前记录已发生的滚动，保留用户上滚时的阅读位置，向下到达底部容许 4 像素误差。补测了没有滚动槽的拖动、重复滚动事件和输入区在事件送达前变高或变矮。15 个布局检查点通过，原场景距底部 0 像素。
- 旧版从提交起只计时一次。现在当前轮次的模型、工具和回复有进展时重新计时。从提交起经过设定值的 5 倍或一小时，先到哪个就请求取消。设为 120 秒时，每隔 67 秒有进展的回复在第 536 秒完成，停滞 120 秒则请求取消。手动停止、断线和超时分别检查了取消后才开始执行的请求。日常聊天直接通过 HTTP 返回，独立进程的根会话已有 3,630 秒通信时限。
- 复查时重现了连续向上拖动第二次被拉回底部。现在每次都和上一次滚动位置比较，区分上滚与输入区变矮引起的位置变化。从 760 拖到 758 再到 756 时保持当前位置，反向拖到 758 时才按 4 像素的误差恢复跟随。
- 复查还重现了较早的其他轮次抢先绑定、保存跨过总时限误报超时、工具不响应取消导致页面一直等待。现在用请求标识匹配本轮的 `user/message`，据此确认原生轮次。`whenIdle()` 成功后立即关闭两个计时器，再保存会话。正常完成后的保存不受回复时限约束。
- 末轮复查发现，手动停止和断线会关闭回复计时器，却没有限制取消后的等待时间。现在超时、手动停止和断线都从首次取消起最多再等 `lifecycleDrainTimeoutMs`（默认 15 秒），重复停止不会延长等待。超时保存为 `interrupted` 和「回复超时，已停止」，手动停止和断线保存为 `stopped` 和「已停止生成」。只有收到请求标识匹配的 `user/message` 并确认原生轮次后，进展才会重置计时。
- `/api/chat` 结束等待不保证工具已经退出。结束后不再向页面追加迟到的文字。`reconcile()` 可根据匹配的会话记录重新生成正文，替换当时显示的部分文字，同时保留明确的超时状态和提示。`/api/state` 不再显示正在回复，同一会话仍禁止新回复、重新生成和清空，直到确认原生执行结束且保存成功。若反复无法确认，继续限制使用，后续停止操作可重新检查，无需重发原请求。
- Node 24.24.0 首次运行时缺少 `lib/`，两个后端测试文件无法加载。运行 `npm run build` 后原有 248 项通过。新增 16 项在原版失败 15 项，修复后全部通过。指定的首页、聊天发送、日常回复、任务交办和中文文案共 264 项通过。另跑聊天操作、富文本、上下文标签、会话启停 150 项和通信时限 1 项，均通过。命令和日志保存在本机 `.artifacts/wave10/`。
- 复查新增 5 项，覆盖上述 4 个问题和连续两次无法确认工具结束后的恢复。用实际 HTTP 请求处理函数和模拟工具核对了超时后额外等待 35 毫秒、只返回一次结束结果、阻止并发复用和恢复使用。默认 15 秒等待也单独验证。Node 24.24.0 合跑及分组复跑均通过，首页 33 项、聊天发送 61 项、日常回复 79 项、任务交办 66 项、中文文案 30 项、会话启停 14 项，共 283 项。日志见本机 `.artifacts/wave10/review/`。
- 末轮新增 3 项，修复前均失败，修复后均通过。模拟工具忽略取消，验证手动停止、重复停止和断线后等待 35 毫秒即结束回复，原生会话仍禁止并发使用。另验证匹配输入到达前的工具结果不会延长等待，并补测恢复正文后超时提示不变。Node 24.24.0 日常回复 82 项、会话启停 14 项、首页 33 项，共 129 项通过。日志见本机 `.artifacts/wave10/cancel-review/`。
- 本轮为受控验证（L2）。本机 Chrome 启动中止，WebKit 内容进程未能运行，页面用 JSDOM 和受控尺寸验证。未连接线上模型或运行全仓检查。仍需在真实浏览器不同缩放比例下复验触控板与滚动条，并以真实模型核对长回复。

## 2026-12-26 · Wave 8 两项修复合并复验

- 以 `54b9bd9` 为共同基线，合并检查 `ffc5ac9` 和 `cdca715`。子进程在启动阶段也能接收停机通知。初始化失败与并发关闭共用一次清理，等会话保存结束再关闭传输。六个自动合并文件分别与两侧补丁逐行核对，双方改动均保留。
- 管理进程断连时，退出确认和会话保存同时开始。6 秒后只对仍在运行的原进程尝试强制结束，12 秒后仍未确认退出则报告失败。即使只读句柄已释放，退出和保存两件事都确认前也不能换用新进程。`manager-lifecycle.test.mjs` 使用实际断连的子进程、受控时钟及模拟的强制结束和保存故障，检查重试不会漏掉其中一项。
- 单个子任务可能只在原始请求中指定接收方。新增断言在修复前复现了“等待中”被记作本地执行者报告的问题。委派状态、传输或核验失败、求助提问和答复转述现在都明确使用 `'executor'`。`process-delegation-races.spec.ts` 和 `parent-help.spec.ts` 检查断连、恢复和答复前后的报告归属。
- 首次本机复验使用 Node 24.24.0、DSH 0.2.1-rc.5，类型检查和构建通过。Vitest 13 个文件 722 项及求助测试 30 项、Node 10 个文件 218 项均通过，无跳过。另跑中文文案检查 30 项通过。使用本地进程、SQLite 和受控模型，未部署或调用线上模型。
- 另一次隔离全仓检查中断，未取得完整结果。路由用例超时及路径长度不足在共同基线同样复现，多级委派的用户选择用例单独复验通过。本次合并以两项修复的专项复验为准，不据此判定全仓通过。

## 2026-12-26 · Wave 8 并行委派轮询与管理进程收尾

- 在 `54b9bd9` 的独立工作树中，已完成分支等待同组任务时仍会重复查询、重写相同的等待报告。停止的接收方每次查询都会开启管理进程。初始化异常还会让外层先于内层持久化关闭传输。
- 委派执行器按当前派工、接收回执、终态证据和待处理输入判断是否等待。保留原生产者的取消和清理责任。最后一个分支返回或重启恢复时，在同一事务内核对整组证据并建立一次复核。未变的在途分支最长间隔 2 秒，控制命令与新输入唤醒原绑定。
- 进程管理器对健康停止节点复用 15 秒管理进程，每次读取仍核验原绑定。初始化失败后，关闭请求与初始化方共同等待内层清理和会话持久化。真实失败仍返回初始化调用方。
- 防复发证据来自 `tests/parallel-delegation-state.spec.ts`、`tests/process-delegation-races.spec.ts`、`tests/parent-help.spec.ts` 及 `jarvis/process-runtime/` 的管理、恢复和传输测试。受控子任务与真实本地数据库、独立进程验证覆盖重启前后 16 次到期轮询、重复查询与写入计数、并发关闭和持久化故障。未部署，线上资源消耗仍待复测。
- 复审补充了七项回归防线。交接中某一结果改变时，保留已核验的停机凭证，撤销旧复核的交接权限。普通轮询不得覆盖交接，包括迟到响应和重启后的重试窗口。旧复核仅保留历史，当前等待和退避由最新报告判定。每条曾确认消费的追加指令都须核对原始回执，缺失、拒绝或尚未交付时重新查询，禁止本地直接验收。
- 异步启动失败按挂起语义收尾，保留原委派。并发关闭和后续关闭都须收到持久化失败。管理进程退出或关闭失败时释放只读日志句柄，后续操作重新获取进程。未发起连接作业的读取不探测连接状态，已发起的作业在连续四次空闲探测失败后进入正常关闭流程，拓扑变更仍需确认作业已结束。
- 复审最初新增的 7 条委派用例在修复前全部失败。补充中断恢复和迟到响应后，`tests/parallel-delegation-state.spec.ts` 50 项通过。管理及初始化故障通过真实子进程、临时数据库和受控持久化故障验证，覆盖启动、停止、关闭、异常退出及重试。范围限本机专项，未执行线上部署、真实外部模型验收或全仓放行。
- 上一轮本机复验使用 Node 24.24.0。类型检查、构建通过。Vitest 28 个文件 557 项通过，含上述 50 项。4 个改动的 Node 测试文件 113 项全部通过。另 13 个相关文件 93 项通过、1 项失败、58 项因缺少原生宿主环境跳过。最初未跑完的批次不计入这些总数。
- `department-waits-process.test.mjs` 的部门尚未创建场景在重启时报告委派来源代次失效，基线 `54b9bd9` 同样复现。单独复跑还出现过原生回调未安装，原因待核实。已停止部门的恢复场景通过。`handoff-process.test.mjs` 常规 7 项中 6 项通过，旧协议多块交接未在等待窗口内完成，单独复跑通过。35、39、125 文件三组大规模合成交接没有完整结果，不计入通过数。

### 再次复审 · 输入回执、提问与持久化

- 委派执行器分开核验停止凭证和结果消费。Worker 中断后，已送达的输入可能重新排队。取消与关机仍核对固定绑定及真实停机证明。等待、恢复和验收则逐一核对提交、追加和历次有效回答。过期问题撤销记录不代表回答已送达。缺失、拒绝或重新排队的回执均不得支持本地完成。
- 只有当前派工中唯一匹配的问题及其定向回答允许无关分支继续等待或退避。普通追加仍唤醒各方。直接回答后完成时，仅对已核实的问题解除阻塞。保留旧版复核记录和已接收的回答映射。`tests/parallel-delegation-state.spec.ts` 本机 62 项通过，覆盖两次连续提问后首条回执损坏、真实数据库重开、取消和关机、回答后继续执行、完成及已确认停止的失败。
- 管理进程退出时先尝试会话持久化。失败后释放子进程及只读句柄，原宿主保留在管理器内重试。持久化成功前保留待清理状态，禁止删除实例。连接作业按路径识别，空闲收尾不依赖诊断日志写入成功。`control.test.mjs` 以真实子进程和受控故障验证连续两次关闭失败、排队删除、恢复后重试、查询串和日志写入失败。
- 初始化期间收到关闭时，两条调用共用保留在途工作的清理过程。长启动错误与持久化失败各自保留有界文本，传输在内层收尾后关闭。`native-transport.test.mjs` 使用独立进程阻塞启动，再注入长错误与持久化失败，检查两条错误回执和断开。范围限本机专项，未验证宿主崩溃后的跨进程持久化重试、真实外部模型或线上资源变化。上一轮未完成的大规模交接仍未计入通过范围。

### 交接验收 · 停机回执与历史结果

- 原结果与交接停机凭证分开保存。旧逻辑只核对原结果的输入回执，停机前查询失败后仍可能直接验收。现在交接必须复核停机回执，验收时再次核对两份记录的提交及各条已送达的追加和回答。交接未核实或正在重试时，保留原结果并阻止直接验收。取消和关机仍按实际执行清理凭证收尾。
- 旧停机记录存在回执矛盾时，仅向原绑定重新查询并确认停止。恢复前核对派工、求助状态与制品，保留原交付结果。测试使用模拟的子级响应与真实父级 SQLite 数据库，覆盖拒绝、缺失、重新排队、数据库重开及验证成功后恢复验收。`tests/handoff-recovery.spec.ts` 与 `tests/parallel-delegation-state.spec.ts` 新增 15 个用例，修复前均失败，修复后均通过。验证限本机专项，未部署。

## 2026-12-26 · Wave 8 Bug 1 停机恢复与进度查询

- 基线 `54b9bd9`。取消引起的空闲事件可能覆盖未完成进度，查询也可能把等待误当作新的工作。现在先通知业务进程停止，再取消原生执行。每次异步检查结束后重新核对任务、轮次和停机状态。连续重启只保留最新一条待收的恢复说明，历史仍可查。
- 查询只获取进度。原来在等人的任务继续等待。仍有工作且确认没有后台任务时，沿原授权和队列最多自动续做三次。次数耗尽、上次停止未确认或命令结果不明时暂停，保留执行者上次报告与暂停原因。通知区分最近报告、轮次用途、后台状态和是否已排队续做。
- 防复发用例在 `tests/{core-engine,worker-help,runtime-concurrency,model-surface,explicit-retry-safety}.spec.ts`、`jarvis/autonomous-delegation-closure.test.mjs` 和 `jarvis/process-runtime/{delegation-recovery,native-host,shell-recovery}.test.mjs`。核对取消顺序、停机后的 SQLite 记录和通知、重新启动后仅送达一次恢复说明、等待与继续两条路径、授权变化和旧事件迟到。
- 复验中纠正测试对技能顺序和静默复核期间会持续查询的预期。原版本可复现两项偏差。保留完整技能列表断言，使用新信息触发真实查询，验证原任务断连后受阻，再沿用原重试、取消和权限断言。默认提示词保留原职责和权限，按原长度限制验证。使用 Node 24、本机安装的 DSH 和实际临时目录，Vitest 以 runner 加载配置，避免向共享依赖写缓存。
- 复审补充了四类复现条件。原生执行在送达确认前开始，确认请求失败后重新核对原记录。状态查询和真实执行交错时，保留阻塞、错误和当前复核，按原始上下文识别过期复核。用户取消、外部等待、未答问题和结果不明的命令都不触发自动重做。旧任务尚未读取的新输入仍随恢复说明送达。
- 停机时即使子进程断连也要限时结束。后台等待超时时检查实际运行任务。同一份阻塞结果只通知一次，转述给上级的消息不冒充执行者报告。对应检查见原生进程、并发、求助、复核及通知测试。
- 证据范围为隔离工作树、实际子进程、SQLite 和受控模型。没有发布、调用线上模型、验证实际部署或执行全仓 `pnpm check`。

## 2026-12-26 · Wave 7 组织列表和批量操作

- 基线 `4b3f643` 加工作区已有改动。工作台 26/27，目录 55/56，设置 60/65。前两处为六列表头和空折叠偏好的兼容问题。设置的 5 项均因本机禁止监听而未能启动。其余四套基线测试通过。
- 新用例复现了轮询后筛选行和全选范围不一致、聚焦勾选框时遗漏删除或改名、上级迁移后仍启动下级、重复停止、退出后继续写入、集团与子部门连续保存时的版本冲突及部分保存结果丢失。独立复查还发现手动重试集团模型沿用旧版本、读取不完整时可能清空其他设置、隐藏页面未更新名称及跨版本合并上级关系的问题。已复核修复，沿用原接口和原样式。
- `jarvis/org-workbench.test.mjs` 新增 24 项，检查真实页面脚本、模型选择器及受控接口的请求顺序、版本、完整提交值、确认范围、逐项结果、焦点和退出清理。补测时修正了测试对显示名称的误判，修复了 Tab 焦点顺序。设置测试只在监听 127.0.0.1 收到 `EPERM` 时使用仓库的成对流，保留真实 HTTP 处理、原有检查和断言。首次接入漏改状态查询，3 项仍尝试直接连接，修正后 5 项均通过。另核对了正常路径和其他错误照常返回。
- 指定 Node 24.24.0 逐个执行 `node --test jarvis/<名称>.test.mjs`。最终 `org-workbench` 51、`composition` 56、`composition-runtime` 26、`composition-settings` 65、`organization-loading` 17、`instance-lifecycle-ui` 15、`plain-language-copy` 30，共 260 项通过，失败、跳过、取消及待办均为 0。独立复核了版本、页面更新和测试依赖。组织界面脚本文件对象为 `5110ff2`，工作台测试为 `8ebb77b`。
- 本机记录在 `.artifacts/wave7/`。保留基线、分项复验和最终各套日志与退出码。临时探测脚本已删除。未使用实际组织、外部模型或实机浏览器，未执行全仓检查或部署。后续在允许监听的环境复验 TCP 和真实组织的批量保存。

## 2026-12-26 · 组织拓扑默认只展开当前组织，列表按五列展示

- 基线 `7b407cc` 加工作区已有的组织视图改动。原测试直接查找下级大脑，导入草稿后会一直等到超时。现在先确认入口出现和下级收起，再点击展开。保留层级、连线、分组、配置隔离、草稿原文和写入次数检查。
- `jarvis/org-workbench.test.mjs` 新增 7 项，覆盖分支和后代数量、状态更新、唤醒、五列布局及菜单操作。另在原休眠测试核对可见短文案和完整辅助说明。修复前 4 项失败。轮询只更新了状态文字的提示，入口按钮仍显示旧状态。启动请求期间两处短文案仍按休眠显示。连续打开两个菜单时，先前排队的事件会关闭后打开的菜单。现在提示同步更新，短文案跟随当前显示状态，点击时立即关闭其他菜单。未改样式。
- 指定 Node 24.24.0 执行 `node --test jarvis/org-workbench.test.mjs` 通过 27/27，文案通过 29/29。独立复核了改前失败与修复后结果。界面使用真实页面脚本、jsdom、受控接口和轮询，按 L2 记录。现有自动检查包含文案，未核实组织工作台专项在持续集成中自动执行。
- 30 个文件逐个运行共 560 通过、25 失败、0 跳过。24 项无法监听本机端口。沿用仓库的成对流方法对其中 9 个文件另做进程内 HTTP 验证，95 通过、1 失败。未改动的基线也复现了两处断言差异，分别为组织委派拒绝原因和补测时的状态接口缓存响应头。未改这两处断言。
- 本机 `.artifacts/org-views-tests/` 下的 `results.json` 分开汇总两组结果，`baseline`、`regression`、`final`、`paired` 目录保存测试输出。临时 `paired-http.mjs` 只用于本机补测。仍需在允许本机监听的环境运行原 HTTP 及浏览器导出测试，并跟进两项基线差异。未发布。

## 2026-12-25 · 对话里简短确认，事项栏显示任务编号

- 用户问入口为什么消失时，助手把任务编号、提交哈希和排查清单都念了一遍。基线 `0ff5f92` 的固定提示词只规定如何汇报，事项栏没有编号可复制。
- 固定提示词要求刚交给部门时只说一两句，不复述原话、编号或内部步骤。默认角色和已保存的自定义角色都适用。事项栏优先显示当前任务编号，没有时取该轮首个编号。点编号复制，其他位置照常打开事项。
- 复审发现旧角色升级后可能误拦凭据。仅为凭据检查保留旧版改过的两行原文。四组测试修复前均被误拦，修复后覆盖普通对话、重试和后台反馈。无论凭据仍在使用还是已删除，修改过的角色行仍受检查。
- 复审还复现了窄栏隐藏编号、旧复制结果覆盖新结果和选中文字时出错。窄栏缩短显示，点击仍复制完整编号。连续点击只显示最后一次的结果，更换编号时取消旧计时。自动复制和选中文字都失败时仍可手动复制。
- Node 22.23.5 复验七个文件通过 237/237，含文案 29/29 和旧角色升级 4/4。事项栏专项通过 5/5。事项界面直接运行通过 58/60，两项受本机端口限制。仅将 HTTP 连接改为内存流后通过 60/60。任务展示另测 31/31，项目管理用内存流通过 16/16。样式解析无警告。当前证据为 L2，未部署。仍需在真实浏览器核对窄屏和剪贴板，并用真实模型复验原问题。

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

- **委派 `answer`/`append` 后的陈旧 `blocked`/`failed` 快照竞态（P0-1）**：在实单 `JW-abc000000007` 中，用户回复委派待答问题后 `ticket.attention.answeredBy` 已置位，但子指派在子 Worker 产出下一份报告前仍保留答复前的 `report.state: 'blocked'`。原 `ticketStage()` 未检查 `!ticket.attention.answeredBy`，且 `InboundDelegations.snapshot()` 未结合 `waitsForPerson(ticket)` 与未投递控制输入过滤陈旧报告，导致向外暴露无 `question` 的 `status: 'blocked'`，触发假 `failure` 通知、父级 `result_review` 风暴及 `confirmStopped()` 误停活跃子 Worker。现由 [stage.ts](../../src/core/stage.ts)、[delegation-ingress.ts](../../src/process-runtime/delegation-ingress.ts) 与 [delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) 协同修复；经独立评审反例验证，`DelegationExecutor.apply()` 仅在子端已建单（`!!snapshot.ticketId`）且存在未结算控制命令（`!command.settled`）时跳过陈旧非终态快照，保留准入前拒单与命令冲突（`conflict`/`denied`）后的阻塞同步。回归由 [stage.spec.ts](../../tests/stage.spec.ts)、[process-delegation-races.spec.ts](../../tests/process-delegation-races.spec.ts) 与 [followup-after-admission.spec.ts](../../tests/followup-after-admission.spec.ts) 守卫。
- **上下文标签授权与「托管少打扰」跨层丢失及防伪造/防误唤醒（P0-2）**：原上下文标签仅注入前台 `promptContent`，`matter.involvement = 'auto'` 仅存于前台 SQLite，未透传至后台 `Gateway -> Trigger -> Router -> Delegation -> 子部门 Worker`，导致托管模式下子部门仍就常规可查证细节发起 `human_action`；且 `OrganizationGateway.query({ operation: 'search' })` 返回全量制品与历史造成前台上下文膨胀。现通过宿主认证的 `origin.userContext`（严禁模型参数注入、跳过全部 `[RSI-` 轮次、保持 `source.text === source.origin.originalMessage` 原字节不变、否定句防误授 `auto`、`saveMatter` 仅向活跃未完结 `workRefs` 同步追加托管策略、超 4000 字 `user_authorization` 置顶关键策略并暴露 `trigger/<id>/authorization` 分页读取）打通全链路，并压缩 `search` 摘要投影。回归由 [delegation-user-input.spec.ts](../../tests/delegation-user-input.spec.ts)、[projects-matters-runtime.test.mjs](../../jarvis/dsh/projects-matters-runtime.test.mjs) 与 [organization-gateway.test.mjs](../../jarvis/dsh/organization-gateway.test.mjs) 守卫。
- **无外部通道委派单无效唤醒与 Router/Jarvis 压缩阈值缺失（P0-3）**：无外部 `channels` 的 `via === 'delegation'` 子工单在提问或结单时唤醒本层 Router 只会触发 `No reply channel` 异常；且 `dsh-superagent-router-preset` 在 1M 窗口模型上沿用 0.8 默认压缩比导致单次路由膨胀至 41 万 token。现于 [notices.ts](../../src/app/notices.ts) 抑制无通道委派单的 `asked`/`ended` 冗余 `reportRelay`，并在 [cordis.patch.yml](../../cordis.patch.yml) 与 [setup-local.mjs](../../jarvis/dsh/setup-local.mjs) 为 Router/Jarvis 预设接入官方 `@deepseek-ai/dsh-compaction-basic` 与 `@deepseek-ai/dsh-compaction-tool-result-pruner` 阈值策略，由 [bundle-patch.spec.ts](../../tests/bundle-patch.spec.ts) 与 [profile.test.mjs](../../jarvis/dsh/profile.test.mjs) 守卫。

## 2026-12-17 项目管理下发回滚、快照竞态与布局裁剪防线

- **批量下发后置失败未回滚**：原 `chat.js` 在收到 `start` 帧时即以 `{ ok: true }` 结算 `admitted`，当上游 LLM 随后 503 失败并以 `done` 帧返回 `turn.status: 'failed'` 时，`project-hub.js` 未回滚导致事项滞留假 `active`。现由 [chat.js](../../jarvis/public/chat.js) 的 `submit` / `submitFromMatter` 返回 `settled` Promise 暴露终态结果与 `hasWork` 标识，[project-hub.js](../../jarvis/public/project-hub.js) 在 `settled.ok === false && !settled.hasWork` 时执行带 CAS 409 重试的幂等回滚。回归由 [project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs)（`failNextUpstream = true` 端到端用例）及无头 Chrome `verify.mjs` 503 回滚验收守卫。
- **陈旧 `GET` 覆盖 `PUT` 与窗口卸载异步渲染异常**：批下发后 `jarvis:turn-completed` 触发的在途 `GET /api/projects-matters` 若晚于后续 `PUT` 返回，会覆盖新保存状态；且 `projects-matters.js` / `context-tags.js` / `project-hub.js` 在标签页或 JSDOM 窗口销毁后若仍有在途请求拒绝并调用 `render()`，会抛出 `document` 已销毁的 `createElementNS` 未捕获异常。现于 [projects-matters.js](../../jarvis/public/projects-matters.js) 的 `sendMutation` 成功后递增 `refreshSeq` 作废旧请求，并在三模块全部异步回调及顶层渲染入口守卫 `typeof document !== 'undefined' && document.defaultView && root.isConnected`。回归由 [project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs) 与 [projects-matters-ui.test.mjs](../../jarvis/projects-matters-ui.test.mjs) 守卫。
- **多条 Toast 堆叠遮挡与 `.shell` 横向裁剪顶栏**：`project-hub.js` 原 `showToast` 持续追加节点在右下角堆叠遮盖 L3 抽屉与顶栏；且 `.shell` / `.workspace` 仅设 `overflow: hidden` 时，右侧「项目与事项」侧栏 `slide-in` 动画会推动 `.shell.scrollLeft` 偏移裁剪顶栏左侧品牌区。现已将 `project-hub` Toast 改为顶栏下方居中单条替换式，并在 [ui.css](../../jarvis/public/ui.css) 为 `.shell` / `.workspace` 增加 `overflow: clip`。由无头 Chrome CDP 脚本 `verify.mjs`（`shellScrollLeft === 0`、`toastCount <= 1`、`1440×900` & `1024×768` 截图目视检查）守卫。
- **跨 4 页顶部导航跳动与字重增宽偏移**：原 [index.html](../../jarvis/public/index.html) 中 `工作台`/`组织架构` 将 `<nav class="app-nav">` 包在 `.workspace-page-actions` 中而 `项目管理`/`运行日志` 置于 `justify-content: space-between` 中间槽，叠加 `.app-nav-item[aria-current="page"]` 从 `font-weight: 500` 变为 `600` 拉宽激活页签，导致跨 4 页切换时导航位置与宽度连续跳动。现统一 DOM 为顶栏居中直属子元素，并将 [ui.css](../../jarvis/public/ui.css)、[project-hub.css](../../jarvis/public/project-hub.css)、[composition.css](../../jarvis/public/composition.css)、[operation-logs.css](../../jarvis/public/operation-logs.css) 桌面端统一为三列对称 Grid（`minmax(0, 1fr) auto minmax(0, 1fr)`），选中态维持 `font-weight: 500` 并以 `text-shadow: 0 0 0.01px currentColor` 保持视觉粗细不变。由隔离与活体 `4318` 无头 Chrome CDP（跨 `#`/`#projects`/`#settings/organization`/`#logs` 四页 `.app-nav` 矩形增量全 `0`）守卫。
- **项目/事项误删不可逆与集团贾维斯后台轮次误用/缺工具防线**：原 `delete_project` / `delete_matter` 为硬删除；且若通过 Prompt 间接写项目或向 `background` 轮次开放 `jarvis_projects_write` 易在后台调度误改台账。现由 [projects-matters.mjs](../../jarvis/projects-matters.mjs) 维护可还原 `state.trash`（还原冲突自动重命名、不窃取已改派事项）并定义仅对当前 `root` 前台 `user` 轮可见且受 [runtime.mjs](../../jarvis/dsh/runtime.mjs) `gateway.origin(agent)` / `tools.guard` / 开关门禁保护的 `jarvis_projects_read` & `jarvis_projects_write`；由 [projects-matters.test.mjs](../../jarvis/projects-matters.test.mjs)、[projects-matters-runtime.test.mjs](../../jarvis/dsh/projects-matters-runtime.test.mjs)、[tool-catalog.test.mjs](../../jarvis/dsh/tool-catalog.test.mjs)、[gateway.test.mjs](../../jarvis/dsh/gateway.test.mjs) 与 [project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs) 守卫。

## 2026-12-18 终态工单续办死锁、重复失败风暴、停机断单、并行部分失败风暴与深层分页超时防线

- **已终止 `selectedWorkRef` 阻断重新交办与前序成果断链**：原 `Service.submit` 在消息携带已终止 `selectedWorkRef`（如 `JW-abc000000009`）时一律拒绝 `operation: "new"` 报错「当前消息已关联一个任务；如要新建任务，请先取消任务关联」，且重开新单会丢失旧单已归集的核验制品。现由 [service.ts](../../src/jarvis-gateway/service.ts)、[organization-gateway.mjs](../../jarvis/dsh/organization-gateway.mjs)（`predecessors` 表 + `inheritedArtifactsFor`）、[original-runtime.ts](../../src/process-runtime/original-runtime.ts) 与 [runtime.ts（process-runtime）](../../src/process-runtime/runtime.ts) 在旧单终态时放行 `operation: "new"`，自动建立同会话 `≤8` 跳已校验 `predecessorWorkRef` 制品继承链并拷入子工单 `.handoff/`；前端 [chat.js](../../jarvis/public/chat.js) 与 [projects-matters.js](../../jarvis/public/projects-matters.js) 同步基于 `isWorkTerminal` / `liveWorkRef` 自动解绑终态引用。由 [autonomous-execution-closure.spec.ts](../../tests/autonomous-execution-closure.spec.ts)、[autonomous-delegation-closure.test.mjs](../../jarvis/autonomous-delegation-closure.test.mjs) 与活体实单 `JW-abc000000002`（直接复用 `selectedWorkRef: "JW-abc000000009"` 继承 `8` 份制品）守卫。
- **单次委派阻塞/停止触发多轮重复失败通知风暴**：原 `Assignments.report` 重复落地相同报告、`DelegationExecutor` 每拍对 `!command.settled` 与 `command.rejected` 重复调用 `Assignments.fail` 触发 `ResultReview`、且 `GatewayLedger` 未过滤同 `workRef` 连续一致的非终态 `failure`/`progress` 反馈，导致 `JW-abc000000009` 连续刷出 8+ 条重复失败通知。现由 [assignments.ts](../../src/core/assignments.ts)、[delegation-executor.ts](../../src/process-runtime/delegation-executor.ts)、[ledger.ts](../../src/jarvis-gateway/ledger.ts) 与 [organization-gateway.mjs](../../jarvis/dsh/organization-gateway.mjs)（`hasProjectedEvent`）建立四层幂等去重防线；历史 `JW-abc000000002` 对话仅见两条网关轮次，不能据此证明所有重试反馈均可达。
- **宿主重启与子部门未启动导致在途委派被杀或拒单**：原 `macos-control.mjs` 仅给 `5s` 停机宽限、`DshExecutor` 启动恢复将 `resumed` 置 `false` 终止旧指派、`DelegationPreparation`/`InboundDelegations` 在 `close()` 时直接将准备中和执行中工单写成 `failed`/`stopped`，且子部门默认 `stopped` 需人工逐个点启动。现将停机宽限扩至 `30s`，接入 `pauseForShutdown()` 与 `close({ suspendInFlight: true })`（`suspendedNonce` 防 `requests` 主键冲突，同时保留运行期 `90s`/`5m` 超时保护），在 [control.mjs](../../jarvis/process-runtime/control.mjs) 开启 `autoWakeChildren: true` 按需冷唤醒 + 15 分钟空闲自动休眠 + 自底向上 `restoreRuntime()` + 手动停止 `explicitlyStopped` 离线 SQLite 排空。由 [autonomous-execution-closure.spec.ts](../../tests/autonomous-execution-closure.spec.ts) 与 [autonomous-delegation-closure.test.mjs](../../jarvis/autonomous-delegation-closure.test.mjs) 守卫。
- **并行多部门委派部分失败 `ResultReview` 重排风暴与长上下文 `90s` 分页超时**：独立审查检出并行兄弟委派（`target_instance_ids`）在 1 成 1 败且全部 settled 时，若每拍无幂等守卫重调 `stageResultReview` 会引发 Router 评审风暴；已在 [engine.ts](../../src/core/engine.ts) 增加基于 `reviewKey`（排序后 `assignmentIds + outcome + summary`）的 O(1) 幂等守卫并由 `10.5s` 多拍回归验证。另管理部第 5 次执行含 76,789 字符上下文，曾发生准备超时，未独立证明分页为唯一根因，已在 [delegation-contract.ts](../../src/process-runtime/delegation-contract.ts) / [runtime.ts（process-runtime）](../../src/process-runtime/runtime.ts) 增加 `DELEGATION_CONTEXT_MAX_PAGE_CHARS = 32000`（默认仍为 `8000`），并在 [projects-matters.mjs](../../jarvis/projects-matters.mjs) 明确 L2 后台先查 `canSubmit` 以免在活跃工单自愈期间误调 `operation: "new"`；回归由 [process-delegation.spec.ts](../../tests/process-delegation.spec.ts) 与 [projects-matters.test.mjs](../../jarvis/projects-matters.test.mjs) 守卫。

## 2026-12-18 独立复审后的增量修复（基线 deba74b）

本轮按用户要求，逐项修复已复现的 B01–B11、I01–I15，并核实实单证据。验收要求为原有类型、构建、指定 Vitest 和 Node 套件、包健康检查与新增反例全部通过。保留原有历史、权限、超时、制品版本、委派、通知、台账和恢复能力。受控时钟、受控原生会话和故障注入只作测试，不能替代生产验收。交付终点为当前分支单次本地提交，不部署、不推送。未验证生产生效及完整回退。

影响分析：历史命令通过 Gateway Source 转为 Core Trigger，人工标记决定机器授权与回答门禁。只改提示词或界面无法阻止错用权限，因此在 Source 与 Core 校验已持久化的托管命令，保留普通用户及部门授权路径。原报告只保存摘要，摘要改写会丢失部门决定，需从报告提交事务保留结构化证据并经真实委派绑定上报。制品可见性必须关联已提交的报告。其他修复限于原进程管理、委派、网关与事项交互路径。旧配置及绑定继续可读。独立工作树以同一基线按模块修改，主工作树整合并复核。

| 复现条件与根因 | 修复后的约束 | 回归入口 |
|---|---|---|
| 生成的事项指令或错误标签改变了托管授权，后台命令沿用人类身份 | 在真实用户操作中绑定事项、范围、里程碑与项目护栏。机器命令按登记内容、身份、原单和当前策略复核，不能产生 GitHub 草稿授权。已完成本地单仅允许经核实的追加恢复 | `tests/gateway.spec.ts`、`tests/policy.spec.ts`、`tests/autonomous-execution-closure.spec.ts`、`jarvis/dsh/projects-matters-runtime.test.mjs` |
| 旧失败通知、混合批次、暂停或手动终止后的通知触发续单 | 核实唯一事项、当前工单、当前问题和全部关联单状态。验收、决策、暂停和人工停止保持有效。请求原文与摘要均排除 RSI 标记 | `jarvis/autonomous-delegation-closure.test.mjs`、`jarvis/projects-matters.test.mjs` |
| 普通聊天清零额度，预占和回执落库之间可能并发或中断 | 每事项只允许一条待确认请求，每授权序号最多登记一次。第 5 次拒绝。回执不确定时按原命令确认，缺失时原子拒收迟到提交。抢占后仍记原事项和已用次数 | `tests/gateway.spec.ts`、`jarvis/autonomous-delegation-closure.test.mjs` |
| 累计缓存再被当成直接制品，跨过第九代 | 保存快照中继承项的边界，逐层取直接制品，验证所有者和会话。兼容旧缓存、重开及环路 | `jarvis/dsh/organization-gateway.test.mjs` |
| 同文重试被吞，已投影旧回报压住新失败，追加回执从 pending 转 applied 后复审失效 | 以回报与回执身份区分轮次，复审核对当前交付上下文，保留旧格式相邻去重。已合并或关闭与可追加的完成单分别判断 | `tests/process-delegation-races.spec.ts`、`jarvis/dsh/organization-gateway.test.mjs` |
| 终态打回仍带其他任务或旧问题，乱序 GET、PUT 造成版本倒退 | 更换目标时同时清理显式及隐式回复上下文。按版本和请求顺序接纳投影，保留 CAS 冲突处理 | `jarvis/gateway-ui.test.mjs`、`jarvis/projects-matters.test.mjs` |
| 保存摘要即误当成功、停机导致重试预算重置、恢复后取消找错请求 | 按原会话、请求、轮次、工具调用及宿主结论对账。挂起仅扣除有依据的停机时长。未知回执不重放，沿用原准备总截止、90 秒单次和尝试数上限，取消包含恢复序号 | `tests/delegation-suspension.spec.ts`、`tests/delegation-preparation.spec.ts` |
| 已路由未建单被遗漏，中间进程崩溃后的查询误排空孙任务 | 从原始提交与消费回执判断待恢复工作。父查询只能唤醒本绑定，恢复顺序和清理意图区分挂起与主动排空 | `jarvis/process-runtime/delegation-recovery.test.mjs` |
| 等待模型校验期间上级停止、重启与手动停止竞争、状态快照损坏 | 等待后核对进程代次、停止序号、权限和组织变更状态。单独落盘停止意图，旧清理不得确认新请求。无接单的离线停止保留拒绝再次准入的记录 | 同上及 `jarvis/process-runtime/manager-delegation-lifecycle.test.mjs` |
| 空闲检查遇维护、新输入或超大历史会误停或不眠 | 在业务进程内检查活动和冻结准入，重新核对计时器、维护和进程身份，失败释放冻结。15 分钟阈值不变 | `jarvis/process-runtime/delegation-recovery.test.mjs` |
| 用户答复被写到其他事项，生成内容覆盖决策元数据，部门报告被摘要改写或重复入账 | L3 对应答复前的真实提问或用户面板操作。L1 在报告事务内保存来源和内容，跨级核实当前及历史归属，按稳定 ID 合并，截取 50 条后重读不增版本 | `jarvis/projects-matters.test.mjs`、`tests/worker-reports-transaction.spec.ts` |
| 多个提问争用同一槽位，掉线或进程替换后答复找不到子问题 | 固定已展示的父子问题映射，逐一处理兄弟问题，回写当前被轮询的持久行。并行任务视图保留待人状态 | `tests/parallel-delegation-state.spec.ts`、`jarvis/dsh/parallel-task-visibility.test.mjs` |
| 子任务准入失败无工单，或分支只保留首条授权链 | 区分确定拒绝与缺失证据，按实际回执收尾，保留未投递输入。逐分支验证委派树，历史制品或决策路径不能授权当前等待、草稿或检查 | `tests/parallel-delegation-state.spec.ts`、`tests/parallel-lineage.spec.ts` |
| 多部门大上下文使下线查询、停止和反馈页越过 2 MiB，制品时限误加到命令工具 | 仅指定私有方法分片并核验摘要，上传、执行、下载共享原截止。超时清理迟到结果。含制品的报告调用执行 180 秒上限，前台命令恢复原 30 秒上限 | `jarvis/process-runtime/native-transport.test.mjs`、`jarvis/process-runtime/worker-execution.test.mjs` |
| 拒收的报告仍发布草稿，同名文件可遮盖登记版本 | SQLite 报告事务内写发布意图，提交后生成索引，中断时恢复。无版本链接按已提交制品包解析并核验不可变字节 | `tests/worker-reports-transaction.spec.ts`、`jarvis/process-runtime/draft-publication.test.mjs` |

独立复核追加了重启被停止抢占、回执对账时二次停机、同文阻塞的新一轮复审、超时迟到分片、跨事项标签误传授权、验收门禁被投影覆盖及 L1 满额重读等反例。已纳入上述测试。授权、效果与实单证据边界见[需求账本](product-requirements.md)、[能力矩阵](capability-matrix.md)及[已知限制](known-limitations.md)。

**复验记录**　2026-12-18，macOS、Node v22.23.5、pnpm 11.7.0，工作树基线 `deba74b`。仅在本机隔离实例和临时库中验证。沿用上轮只读核查结论，本轮未操作在线服务、日常库或远端。证据目录为本机 `.artifacts/review-closure/`，按执行批次保存输出及退出状态。

- 用户指定命令按原并发和断言执行。批次 `g2` 的 `pnpm typecheck`、`pnpm build`、6 组 Vitest（84/84）、8 组 Node（100/100）及 `node scripts/rsi-package-health.mjs "$(pwd)"` 均退出 0。包检查覆盖 25 个资源，摘要 `58b726046fb3d16a756dd95e2de06be01a3432f1baed9abfdf1d6613f3b95b27`。Node 使用 `TMPDIR=/private/tmp` 及工作树内用户指定的已安装 DSH 包。
- 最后补充网关单测后再次执行类型检查通过。补充的 7 组 Vitest（`parallel-delegation-state`、`parallel-lineage`、`worker-reports-transaction`、`process-delegation-races`、`delegation-suspension`、`gateway`、`policy`）416/416 通过。25 个变更的 JS/MJS 文件逐一通过 `node --check`。
- 保留中间失败。原代码的大帧反例报 `IPC message exceeds limit`。开发中遇到原生依赖加载阻塞、构建尚未产出或导出未同步时启动测试失败，以及高负载下冷唤醒和生命周期用例超时。新增测试初版的模拟回执、路由调用与时钟来源有误，改用正确的停止回执、真实 attach 入口和同一时钟后复跑。首次整合 `g1` 中架构文档漏列 1 个模块与 4 个测试，补入 [007](../007-architecture.md) 后复跑。均保留原超时和断言。未运行完整 `pnpm check`、外部模型、生产发布或回退演练。
- 补充 Node 套件 `parallel-task-visibility`、`native-transport`、`draft-publication`、`delegation-recovery`、`manager-delegation-lifecycle`、`worker-execution` 使用 `--test-concurrency=2`，27/27 通过，未跳过。最终补测日志前缀为 `final-`。
- **主会话交叉复核与 4318 空闲重启上线（基线 `44bfb6f`）**：逐行交叉审查 `44bfb6f` 并独立复跑 13 组 Vitest（`500/500`）与 13 组 Node 多进程/原生宿主/UI 套件，检出并闭环 3 项增量遗漏：（1）独立端 [server.mjs](../../jarvis/server.mjs) `prepareTurn` 补齐 `selectedWorkRef`/`selectedQuestionId`/`cancelReplyContext` 持久化，修复 `chat.js` `matchesSubmission` 流回执比对失败引发的 [project-hub-ui.test.mjs](../../jarvis/project-hub-ui.test.mjs) 批量下发回滚；（2）隔离夹具 [native-host-fixture.mjs](../../jarvis/process-runtime/native-host-fixture.mjs) 补入新模块 `delegation-activity.mjs`（`multilevel-native.test.mjs` 通过）；（3）[projects-matters.mjs](../../jarvis/projects-matters.mjs) 视图暴露 `autonomyGranted` 且 [projects-matters.js](../../jarvis/public/projects-matters.js) 为无核实授权的存量/护栏变更事项提供「确认托管」一键激活并在已授权事项修改阶段/范围时保持授权续签。修复后 13 组 Node 套件 `122/122` 全过、`rsi-package-health.mjs`（25 资源，摘要 `7a9f229a...`）通过；确认 `127.0.0.1:4318` 空闲后重启生效（宿主 `pid: 94270`、`root` `pid: 94632` `ready`），无头 Chrome CDP 只读巡检 `0` 控制台/异常/CSP 错误，事项 `m-abc000000010`（`64` 文件、`待验收`）保持完好。

## 2026-12-18　DSH 工作区隔离、压缩水位与跨层委派准入（基线 `94cfc48`）

用户要求保留完整 Prompts、业务仓指令、技能、上下文分页、工作历史、授权与挂起恢复，消除误载、连续压缩和冷启动显示盲区。现场事项 `example-calendar`、工单 `JW-abc000000008`。目标及本机记录位于 `.artifacts/context-1218/`。生产库只通过文件快照读取。接手时控制器已报 stopped，最后一笔日志 ID 为 23786。不得将后续启动视作本次完整停机演练。

### 触发条件与长期防线

- Router 使用状态目录，默认向上查找 `.git` 会读到宿主。现场历史 22 次 Router 指令事件均含宿主特征，最长 65,536 字节。9 次 Worker 指令事件未检出该特征，无仓目录的逃逸通过真实 DSH 隔离复现。Router 预设移除指令插件。Jarvis 和组织工作区创建、重配及 Worker 步前维护 `.jarvis-workspace-root`，最近的业务仓仍优先。独立任务目录在自身封顶。拒绝标记链接，排除越界指令、失配的旧基线及旧收件箱动态更新，同时保留有效消息和撤销校验。生成本地 profile 时沿用所装 DSH 的 standard 子 Agent 完整配置，增加同一边界。仅使用裸 bundle 的独立安装需同步 standard，升级宿主后需重新核对该预设。见 `jarvis/dsh/profile.test.mjs`、`jarvis/process-runtime/native-host.test.mjs`。
- UTC 14:40 至停机前，Router 29 步、28 次开始压缩、27 次结束，其中 16 次生成摘要，11 次未缩小，1 次开始后未见结束。TTJF-研发部 e313a 首步前连续两轮耗时 42.567 与 36.651 秒，首步距轮次开始 79.511 秒。旧 1M Router 门槛 62,914，500K 的模型覆盖项指向旧名。三角色共用 bundle 的压缩与裁剪参数，现场 profile 逐角色核对，保留自动压缩、摘要和尾部保留机制。见下表及 `tests/bundle-patch.spec.ts`。
- DSH 前台本轮系统提示和持久用户输入重复拼入标签正文。保留系统侧冻结全文、持久快照和用户侧索引，独立端仍携带正文。12,000 字样本的用户侧附加块从 12,056 降到 78 字。项目与活跃事项已有数量限制，通知有批数和单条长度限制。技能目录历史更新 14 次，未证实每步重发，保留其按需更新。Jarvis 压力裁剪阈值覆盖 32,000 字分页的六倍 JSON 转义及来源元数据，保持授权、版本摘要、读取上限及超限裁剪。见 `jarvis/dsh/context-tags-runtime.test.mjs` 和现场 DSH 插件测试。
- 有效出站绑定尚无 childTicketId 时，按双方身份、当前指派、生命周期和收件状态投影目标部门与等待唤醒、准备、重试、挂起、待确认等阶段。保留真实人工阻塞和并行分支。事项审计读取同一投影，父时间戳未变时前端也能刷新。见 `jarvis/dsh/task-visibility.test.mjs`、`parallel-task-visibility.test.mjs` 和新增 `jarvis/task-visibility.test.mjs`。旧基线没有最后这个用户指定的测试路径。
- 活跃委派和重试仍逐次检查，空闲且同连接与其他连接都无写入时跳过历史反序列化，事务内禁用跳过。原生投递按会话和状态索引，准入计数用排除 NULL 的一次集合查询。受控 400 条历史数据的 12 次空闲扫描从 4,800 次读取降为 0，平均每次 42.02 → 0.046 ms。200 条入站与 200 张工单的查询中位数 146.53 → 3.40 ms。见 `tests/process-delegation-races.spec.ts`、`native-transport.test.mjs`、`global-review/delegation-tick-*.log`、`visibility-poll.log`。这些是隔离测量，不能外推现场总耗时。
- 准备期维持 90 秒调用、10 秒排空和 5 分钟总窗。三次满额含退避共 303 秒，现有 retryFits 拒绝超窗。后续评估使用独立的 eval.timeoutSeconds。60 秒部门等待决策、180 秒带制品回报与默认 300 秒 session.run 分属不同操作，前台根对话单独使用 3,630 秒预算。原执行器的 10 分钟工作区准备和 delegation_prepare 分属不同流程。此前 restart 等待 30 秒后可能强杀，现到期拒绝重启并保留 owner，监听先关闭时启动入口也复查进程。显式停止仍需校验身份。见 `jarvis/dsh/macos-control.test.mjs`、`tests/delegation-preparation.spec.ts` 和挂起专项。
- 全文核对 tests 及 scripts 的依赖后，11 月历史发布原文迁至 [归档](historical-deliveries-2026-11.md)，根指令 104,869 → 63,978 字节。按原位置拼回的 449 行 SHA-256 为 `2523979c245a2034e8f04f72b1bea8f6266322274bbd681ba9352d4a6a9c7028`。归档内 8 处旧相对链接保留原文，档首提供从新目录可用的入口。

### 压缩预算

取所见系统提示、工具 Schema、技能目录的分项最大值。按 DSH 估算口径相加分别为 5,005、18,724、22,185 Token。再用 UTF-8 字节峰值之和向上留量作为测试预算，Worker 另计 65,536 字节指令。预算用于保守验算，实际分词随模型而变。窗口 W 分别为 1,048,576 与 500,000，现场请求输出上限 65,536。按 resolveCompactSpec 取 floor(min(W × ratio, W − 输出上限 − headroom))，减去显式保留量或 floor((W − 输出上限) × retainRatio)，再减静态预算。每条配置至少留 80,000 Token。

| 角色 | 静态预算 | Gemini 4 neon / carbon / hydrogen 水位与净余量 | GPT 6.3 Astra 水位与净余量 |
| --- | ---: | ---: | ---: |
| Jarvis | 32,768 | 209,715 / 152,371 | 150,000 / 92,656 |
| Router | 81,920 | 209,715 / 111,411 | 190,000 / 91,696 |
| Worker | 188,416 | 838,860 / 493,158 | 368,928 / 110,998 |

模型、请求上限、提示或目录规模改变时需重采样。历史会话不做删改。正常累积至阈值仍会压缩。此处不承诺任意超长配置、超大单步或外部模型延迟下永不压缩。

### 验证与边界

- macOS、Node 22.23.5、pnpm 11.7.0，隔离检出使用本机已安装的 DSH，`TMPDIR=/private/tmp`。用户指定 `pnpm typecheck`、`pnpm build`、Vitest 12 组（`--maxWorkers=2`，461/461）、Node 9 组（`--test-concurrency=2`，95/95）和 `node scripts/rsi-package-health.mjs "$(pwd)"`（25 项）通过，日志前缀 `final-`。提交前在修正缺失工作区的失败状态后复验同一组命令，5 个退出码均为 0，461/461 与 95/95，包摘要 `57ab991594debb21773c2da8a45a984e241c31f1978e15185c88dc0803eef038`。详见 `release-` 日志和退出码。隔离 profile 用现场 DSH 的 `--dump-config` 核实 standard 和 Worker 均加载双标记，Router 不含指令插件。配置同步前后逐项比较，保留模型凭据、连接、工具和权限。
- 保留中间失败。新增测试的类型错误、销毁顺序、旧动态指令和 standard 边界反例已修正复验。原启动失败用例用 rmdir 模拟空目录消失，新增标记导致 ENOTEMPTY。改用不存在的可执行文件触发真实 spawn ENOENT，原失败断言保留，另测删除标记及目录后不重建且状态 failed。补测与构建重叠曾发生 10 个找不到 lib 的失败，构建后按原并发重跑。
- 补充 `process-delegation-races` 和 `model-surface` 44/44。以下失败均在未改动的 94cfc48 复现，保留测试与原断言。9 组 Node 扩展 175/176，`manager.test.mjs` 的能力影响用例要求从未启动的子级首次共享工具变化同时计入父级，当前初始目录例外只计入子级。另一次 Vitest 142/143，`delegation-stop-fence.spec.ts:105` 的准入前停止期望一次 cancel，实得零次。另测 `instance-lifecycle-api.test.mjs` 5/10，5 项 RSI 取证夹具得到 inconclusive。详见 `supplemental.log`、`base-manager.log`、`global-review/{final-vitest,stop-fence-baseline2}.log` 和 `visibility-baseline.log`。
- 未执行全仓 pnpm check 或生产回退演练。原版本、profile、构建产物及状态快照在本机 `.artifacts/backups/context-94cfc48-20261218/`。上线仅通过 macOS 控制器，提交后根据新增 operation-logs、原工单及父子绑定单独核验。观察记录由 `observe-interval.txt`、`events*.txt`、`post*.txt` 保存。没有新步骤时不得认定提速，短时观察不能代替工单交付、跨代提升或长期稳定性验收。

### 2026-12-18　现场观察追加的已读评估恢复（基线 `779a0d0`）

- 首次经控制器启动 4318 后，13 个有效组织及 home 工作区均有正常边界文件。TTJF-研发部、研发管理部、集团中枢按深度依次就绪，原父单恢复等待，需求分析部原成果仍为完成。自 UTC 15:35:52 观察 78 秒，没有新增 Router 步骤，不能从零次压缩得出提速结论。隔离与现场构建仅 `organization.js` 的 9 行依赖路径注释不同，现场包检查通过。
- 原生会话第 28 轮的 seq 1001 确认消费了该评估的候选，调用读取工具后在压缩中断开，持久化的 turn/end 原因为 interrupted。旧逻辑保留了 delivered 和停机时剩余预算，已确认的原投递不能重发，收件箱又没有新任务。恢复后截止时刻平移至 UTC 15:44:08.214，从部门 ready 计算还需等待约 490 秒才能触发超时处理。证据见 `interrupted.txt`、`events78.txt`、`post78.txt` 与 `post300.txt`。
- 原生宿主在有序恢复事件中同时证明收件箱是否为空。仅原 Router 空闲、最后中断轮确实消费同一候选或其上一次续办提示时，Core 在恢复预算的事务中排入原 assessment 队列。按原评估、会话和中断轮次发送一次短提示，交回既有 Router 决策。执行前核对当前线程、投递、处置、时限和门禁，原生接纳时再核对。保留原工单、授权、原卡、剩余时间、超时重试次数和已完成的决策，不替模型作答。缺失证据或收件箱已有工作时维持原恢复与超时处理。
- `tests/process-delegation.spec.ts` 在真实 Core、SQLite、受控原生会话和模拟时钟下验证中断前已消耗 15 秒、停机 1 小时、重复恢复事件及三个调度周期，空收件箱仅一次续办，非空零次，预算与评估身份不变。`jarvis/process-runtime/native-host.test.mjs` 验证真实宿主上空与非空收件箱。初版在调度器恢复时钟前安排效果，假时钟下重试没有执行，改为随恢复事务排队。隔离验证日志见 `.artifacts/context-1218/wake-*` 和 `resume/`，部署成效按提交后的新日志单独判定。
- 独立复核补充一条反例。策略变更重评会保留先前 unavailable 的 decisionId。恢复要求同线程、同 Trigger、仍由新评估持有、没有最终消费回执。仅当旧决策确系另一轮对该触发的 unavailable 时容许该历史记录。经真实设置接口改变策略、原库重载的第 3 个受控用例已覆盖。另在隔离的编译副本导出原 Sessions，读取现场会话的副本，分别代入空或非空收件箱、忙碌、已有更新轮次和缺少原消息，5 项判断通过。Node 22 直接加载含 await using 的 TypeScript 失败，验证使用相同源码的构建输出。
- 现场在首版运行期间按原超时规则重试一次。原委派保持不变，原会话 28 → 29 轮，UTC 15:44:10.330 开始，首步 0.129 秒，首次 orchestrator_read 1.345 秒（先前 95.128 秒），15:44:26.210 创建唯一子单，Worker 于 15:44:32.886 启动。29 轮总计 5 步、25.998 秒，无新增宿主指令或压缩。最后两步记录 89,155、90,543 输入 Token，高于旧水位。前三步命中缓存，首次读取不能作为纯模型推理提速。此进展来自首版实际超时重试，未将恢复等待计入首步指标，也不能归因于随后修补的即时续办。见 `events130.txt` 与 `post130.txt`。
- 最终 `resume-final-` 同一组门禁全部退出 0。类型、构建、12 组 Vitest 464/464、9 组 Node 95/95、包检查 25 项通过。追加 `wake-native` 64/64。上轮发现的基线已知失败仍保留，不将专项通过外推为全仓通过。未人为中断第二张真实评估来制造验收样本。

## 2026-12-19 委派效率与 Token 治理（修订稿 2.0，待复审）

日历任务出现 28 次读图失败、9 次委派中重复序列化评审及重读、独测缺件、模型异常后重复补证、交接逐块开关管理进程。拟用[故障矩阵 T01–T18](../delegation-efficiency/verification.md)验证原文可还原、按执行者预检、真实文件工具、阶段证据、授权与重放边界。当前均为待实现的检查设计，未接入自动门禁，问题保持开放。已有工作区、压缩预算和中断评估门禁继续有效。

[第 2 版验收矩阵](../delegation-efficiency/verification.md)保留 T01–T18 原条件并增加预留与激活先后、冷开与整批预算、撤权与外部发送、后台护栏、过早待验收、会话重建等反例。原审函数复现与设计复核不代表候选通过。下步在隔离实现上逐项先红后绿。

## 2026-12-19　多级委派候选的防复发记录

- 读图声明层级和实例绑定错误使合法请求连续失败。`worker-execution.test.mjs` 回放两种参数层级，校验实际图片、路径歧义和权限变更。`handoff-process.test.mjs` 的两组冷交接按数据块与每件末尾校验分别断言，保留旧协议、哈希和越权反例。
- `task-files-recovery.spec.ts` 增加第二生产方撤权、第二链接失败、保留原文件、最后链接撤权和全组成功。修前能看到部分正式路径。`3995a93` 将提交点放在所有租约确认与最后一次同步核权之后，出现进程内异常时按文件身份撤销新链接。崩溃中间态和私有阶段件仍开放。
- `parallel-delegation-state.spec.ts` 等保留未投递输入、并行清理、退避和重试反例。`gateway.test.mjs` 覆盖同轮新投递与原授权快照。结构化历史须重建原文，同页已有内容才可引用。`operation-logs.test.mjs` 区分全局请求和单工单独占用量。
- `delegation-recovery.test.mjs` 曾在队列短时为空时关闭测试宿主，父单复审与停机冻结相撞。`6a64a61` 增加对应父工单的复审到达断言，保留错误检查及 45 秒限时。此项不证明复审途中真实停机可以恢复。
- 推送结果不明时只查来源分支会提前解锁。`github-draft-owner.spec.ts` 及历史测试核原作者、标记和发送前确认的目标版本，涵盖目标删除、变化与快进。原生隔离夹具补齐交接依赖，Unix 宿主使用受控系统路径，原断言保持。

[证据与仍开放项](../delegation-efficiency/verification-results.md)含基线复现、操作范围和失败复验。全量检查未绿。专项 Node 命令还需单独运行，未声称持续集成覆盖全部矩阵。

## 2026-12-19　独立验证材料缺失导致盲派与效率证据越界

**根因**　委派路由曾把组织配置、工具交集或父仓绑定当成子部门已经拥有指定源码和 CI 记录。冷部门、共享镜像和远程连接状态之间没有一份绑定目标、版本、观察时间和认证主体的材料契约。效率设计也缺少把离线组件测量与真实端到端收益分开的硬门禁。

**永久防线**

- `src/process-runtime/task-materials.ts` 定义严格的结构化要求、事实和确定性准入。仓库要求精确 `headSha`，CI 要求仓库、head、run 和 attempt。事实必须与目标实例、来源、principal、观察时间和可选摘要绑定。
- `src/process-runtime/delegation-executor.ts` 在出站根准入和重试时重新取得宿主事实。适配器缺失、返回空值、结构非法或抛错均持久阻塞父单。旧 bundle 只用于不变要求的指纹校验，不能授权旧事实。并行目标和入站都重新核对目标边界。
- `src/process-runtime/original-runtime.ts` 的本地回退只消费受管 readiness 观察。没有远程 GitHub 或 CI 适配器时不会伪造证明。`src/app/tools/main.ts`、`src/app/assessment.ts` 和运行时路由不接受模型提供的材料事实，出站边界统一调用宿主适配器签发契约。
- 子进程通过受代次校验的 `taskMaterials` IPC 请求宿主适配器，支持异步 GitHub、CI 或制品查询。适配器未返回、超时或抛错均按安全摘要持久阻塞，不能因为 IPC 结果尚未到达而误建子工单。
- `scripts/delegation-experiment.mjs` 将离线回放固定为组件级结果，并拒绝在缺少外部证据、成本、失败、缓存分层或完整 12 次校准前形成性能结论。

**回归证据**　`tests/task-materials.spec.ts`、`tests/process-delegation.spec.ts`、`scripts/delegation-experiment.test.mjs`。本轮只在隔离分支验证，未重启 4318，未改运行态数据库。

**剩余风险**　正式 GitHub、CI、制品和发布受管适配器仍需单独接入和独立授权。当前代码能可靠阻塞没有可信材料的派工，不能声称在没有这些适配器时自动取得远程源码或 CI 记录。

## 2026-12-20 GitHub 已配置但无材料前置的委派误阻塞

**根因**　实例子进程始终通过 `taskMaterials` IPC 请求宿主。宿主未配置外部 GitHub/CI 材料适配器时，IPC 返回 `undefined`，出站准入把它当成适配器故障，即使本次任务没有声明任何源码、CI 或制品前置条件，也将父单持久阻塞。部门已有 GitHub 连接不应被误报为未配置。

**永久防线**　`jarvis/process-runtime/manager.mjs` 在没有外部适配器且没有声明材料前置时签发结构化空合同。只要任务声明了材料要求，仍返回无事实合同并由下游严格阻塞，不能用空合同伪造源码或 CI 证明。`manager.test.mjs` 覆盖空前置放行与已声明前置 fail-closed 两条路径。

**边界**　这项修复只消除无材料任务的误阻塞。它没有把部门 GitHub 连接冒充为固定提交或 CI 记录。正式 GitHub/CI 材料适配器仍需独立接入，来源、版本、观察时间和认证主体必须在合同中核实。

## 2026-12-20 子部门 GitHub CLI 凭据定位失败

**根因**　业务实例由 `ProcessManager` fork 时只继承了运行时路径和临时目录，遗漏了 `HOME`。macOS/Linux 的已配置 `gh` CLI 通过 `HOME/.config/gh` 与系统钥匙串定位登录账号。子部门因此在配置页面显示 GitHub 已开启，实际执行 `gh auth status`、PR/CI 查询却返回 `gh auth login`，质量审核和发布运维同时失去读取能力。反例是 `env -i PATH=... gh auth status` 返回未登录，补入原用户主目录后，同一命令确认已登录。

**永久防线**　`jarvis/process-runtime/manager.mjs` 的业务子进程白名单继承 `HOME`，仍拒绝 `GH_TOKEN`、`GITHUB_TOKEN` 及其他凭据变量。`manager.test.mjs` 与隔离子进程夹具同时断言 `HOME` 传递、测试密钥不传递，防止以恢复 CLI 认证为由放开凭据继承。

**现场影响与复验**　修复前工单 `JW-abc000000001` 的质量审核部和发布运维部均记录 `gh auth login`。修复后需通过官方平滑重启使新业务进程加载白名单，并逐部门核对 `gh auth status`、PR/CI 读取回执。该修复恢复 CLI 认证定位，不替代固定版本 GitHub/CI 材料契约，也不代表远程 CI 失败可自动归因或放行。

## 2026-12-20 委派准备阶段耗尽普通执行预算

**根因**　工单 `JW-abc000000001` 的测试部门准备脑在读取认证分页上下文时产生约 58,421 个未缓存输入 Token，单轮 LLM 与工具耗时接近 90 秒。准备阶段复试沿用普通执行的 90 秒 DSH 门禁，三次均在保存准备摘要前超时，最终没有建立子工单。

**永久防线**　准备阶段使用独立的 `PREPARATION_RUN_TIMEOUT_MS = 120_000`，普通会话仍保持 `PROCESS_RUN_TIMEOUT_MS = 90_000`。重试可用性计算、历史接收截止时间和 DSH bridge 超时均使用同一准备预算，仍受现有 5 分钟 `PREPARATION_WINDOW_MS`、3 次 `MAX_PREPARATION_ATTEMPTS` 和 10 秒排空门禁约束，不扩大普通执行权限或总窗口。

**回归证据**　`jarvis/process-runtime/preparation-deadline.test.mjs` 覆盖准备与普通执行使用不同计时器，并保留超时、取消、排空、子进程重启和迟到回执反例。`jarvis/process-runtime/delegation-recovery.test.mjs` 验证现有 routed 恢复路径不受影响。隔离构建、类型检查和两组 Node 回归均通过。

**边界**　此修复只解决准备脑在已授权上下文读取阶段的预算误用。它不伪造 GitHub/CI 材料，也不把失败的旧入站记录直接改写为成功。在线工单需经官方平滑重启后重新走正常重派，必须以新的准备回执和子工单落库为交付证据。

## 2026-12-20 模型配额异常导致管理部交接中断（开放）

- **现象**：研发部 Worker 已提交 `ready`，管理部收到 `result_review` 后没有继续派发独立测试、质量审核、合并和生产验证，任务停在交接处。
- **根因**：管理部模型 `agy-tui/gemini-4-neon` 在收到复核消息后返回 `Antigravity quota reached`。本次记录中 `operation-logs.sqlite` 的 `93966` 是复核消息，`93969` 为模型请求失败，`93971` 记录了本轮结束。没有生成 `orchestrator_result_review` 决策。
- **系统缺口**：模型配额、限流或认证异常没有被提升为任务级阻塞状态，也没有足够的前台错误说明、自动切换到已配置模型、受控重试、负责人告警和恢复后续办机制。当前只结束模型轮次，保留了未决交接。
- **影响**：Worker 看起来像正常结束，主任务实际未完成且没有明确告诉用户卡在哪里，无法满足稳定、持续推进的要求。
- **修复进度（2026-12-20）**：当前工作区已补齐 `assistant/attempt` 失败解析、Router 健康错误、未决复核的阻塞与恢复续办、自动休眠原因展示，以及组织页 Router 模型外置入口。`tests/core-engine.spec.ts`、`jarvis/process-runtime/delegation-recovery.test.mjs` 和组织工作台回归已通过。仍需在 4318 隔离实例完成真实 QUOTA 回放、平滑发布和生产验收后关闭，当前不能把工作区补丁当成已部署。

### 2026-12-21 隔离修复与复审（现场仍开放）

本轮工作树以 `40ef445` 为基线。TTJF-研发管理部第 86 轮消费复核后以 `QUOTA` 结束。初始化配置不能代表当下使用的模型。原始设置历史第 9 版和会话事件 5218 表明后来已选 GPT，单纯切换模型没有重新交付未决复核。未更改 4318、部门配置或线上工单。

- `RouterTurn` 区分实际请求、下一次选择、同轮重试和最终失败。原评估或复核保存错误码与重试凭据，保留开发报告。默认同一模型同一请求最多两次自动重试，间隔下限分别为 30 秒和 120 秒。服从提供方更长的等待时间和原截止时间。认证错误等待换模。空闲且仍获授权才能送达，使用新的消息编号，原复核和工单不变。原有评估到期处理独立保留。
- 独立复审发现旧请求晚到会覆盖新模型、旧消息去重会吞掉重试、普通中断后再失败会漏报、重试与人工处理会相互抢占。已用同轮重复、撤权、取消、原生忙碌、暂停重启、旧收件箱、上轮编号错误和同一报告再次恢复复验。隔离副本回放只有一份符合重投条件，未选择真实模型执行。受控端到端场景只生成一单，分别由生产方和独立验证方各执行一次。
- 运行日志按实际关联展示同一事项的原单和打回续办。清理请求保留原时间及历史错误。关联不足保留原事件。浏览器用只读归档副本 92,634 条复验，原单与录音、日历两单显示完成，续办首错定位到管理部。54 组父子委派快照配合受控故障均正确归属。损坏关联、迟到候选、不同会话未误绑。聊天卡片区分 Router 与 Worker。空闲休眠、手停和重启恢复分开验证。
- 组织清单提供 Router 配置入口，组织信息复用原评估设置。评估页只跳转，独立设置仍可编辑。隔离 Chrome 真实保存后重启回读。并发改名时原版会采用新修订号覆盖别人提交的组织名称。复审修复后 Router 保存返回 200，过期组织表单返回 409，保留本页草稿和对方改名。
- 生产送验曾把合并、上线和静态检查当作可交付。当前团队结果摘要须单独写一行 `生产实测 ` 后接 JSON，六项分别为 `version`、`role`、`entry`、`action`、`observed`、`evidence`。后台从同一会话、当前工单、本批唯一结果读取。空记录、伪造的集团指令、其他工单、纯探活、混用两份结果、未答问题或同批续办均无法据此送验。原始验收权不变。只能证明回执包含团队报告，无法独立证明页面操作，也没有追认历史事项。

**本机复验记录**　macOS，Node 22.23.5，基线为 `git archive 40ef445` 隔离检出并以相同依赖构建。命令与证据目录为 `.artifacts/router-recovery/`，专项有交叉，不合并计数。

| 检查 | 结果及本机证据 |
|---|---|
| `pnpm check`，Vitest 两个并发，执行期间有源码更新 | 2029 通过、175 失败、79 跳过，后续 RSI 门禁未运行。见 `check.log`、`check.exit`。基线逐项复跑同名案例，169 项失败信息和位置相同，1 项同一断言但动态回执不同，2 项交接恢复旧用例失败原因变化，3 项为新增。见 `baseline-summary.json`。未获得全仓通过结果。 |
| 重新执行 `pnpm typecheck`、`pnpm build` 与 `pnpm exec vitest run --maxWorkers=2 tests/{handoff-session-recovery,router-turn,docs,role-models,core-engine,retry-health,class-docs,process-delegation,panel-organization}.spec.*` | 类型和构建通过，同版 9 文件 238 项通过，含上行 5 个需复验的案例。见 `final-types.log`、`rebuild.log`、`final-candidate.log`、`final-candidate.exit`。先前缺少模块索引的文档测试两项已补齐再测。 |
| Node 专项，使用本地 DSH 包，隔离 SQLite 和受控模型 | 聊天、任务、休眠与事项 79/79，见 `foreground-final.log`。补强送验来源后重跑事项、Gateway、两入口及委派 70/70，见 `final-production.log`。日志三组 69/69，见 `../router-review-logs/test-auth.log`。早期在清理构建产物时启动的 Node 测试失败，完整构建后重跑。 |
| 组织页与独立复审 | 并发冲突相关 8/8，扩展组 135/136。独立管理页旧用例期望隐藏直属上级选择框，原分支同样失败，未变更移动机制或断言。见 `router-cas.log`、`router-cas-suite.log` 与 `base-router-extra.log`。受控浏览器首测有入口时序及环境问题，修复后复验见 `browser-cas-final.log` 和 `../router-review-logs/browser-final.json`。独立复审另用 17 组正反例检验送验来源，未进行真实生产操作。 |

该项继续保持开放。需要在已授权的隔离安装上用真实模型走完管理部复核、独测、质审和用户入口，核实回退，解决全检遗留问题后再考虑发布。当前工作树无部署或自动重放旧工单的记录。

### 2026-12-21 原单恢复与全检接续

沿用前述业务要求，交付负责人为当前主会话。开发目录与本机 4318 旧目录不同。开发分支基于 `40ef445`，本地 `origin/main` 为 `bff3d94`（12 月 14 日，未向远端核验），左右各有 0 和 73 个独有提交。旧安装为 `.artifacts/eff-goal/solution` 的 `960b337` 加三份 manager 文件，已逐一与 `7dc9552` 比对一致。新候选在独立工作树 `.artifacts/finish-repair/release` 的 `verify/router-repair-20261221` 分支，基于同一 `40ef445`，按 `pnpm-lock.yaml` 离线安装。备案目录为 `.artifacts/finish-repair/`。不修改部门固定仓库版本。

| 复现和整改 | 防复发与证据 |
|---|---|
| 管理部第 86 轮收到唯一未决复核后触发 QUOTA，模型随后改为 GPT。旧收件箱中有一条已确认注入的被动通知，无法自行唤醒 | `restore-preflight.md` 和 `restore-replay.log` 以原生历史、绑定、权限及当前设置做只读回放。只允许主会话已确认、同一内容且无在途输入的被动通知伴随复核重试。普通候选、待轮次、疑似通知或未知来源仍受原限制。新增原生宿主、恢复重放正反例 |
| 在线新增部门后执行器仍读旧权限目录。同步换派错误变成异步拒绝。等待材料时重启丢单、取消后仍绑定 | 读取实时目录，在原事务检查替换，原 Effects 队列恢复未完成准入，落库前重验工单、指派与授权。手停保持停止、挂起恢复原单且只派一次、取消不交办。原失败见 `contracts-material-repro.log`，复测 `contracts-final.log` 17 组 246 项通过 |
| 投递有效生产实测后同单另报失败，旧验收卡仍可用。自定义材料适配器遗漏声明时反复等待 | 初审见 `independent-review.md`。同单冲突或未答问题暂停待验收，保留历史，防止误改已决、异会话或前序工单。声明缺失或同 ID 实质变更明确阻塞。分别见 `conflicts-1.log` 12 项和 `missing-materials.log` 22 项通过。报告内容仍须独立核实 |
| 完整检查中旧测试宿主缺少真实材料协议，Node 22 直读源码不支持原语法，macOS 临时路径别名导致来源校验拒绝，前序提交 c3315fd 有未实现的按授权范围查原单测试 | 夹具保留全部声明且 facts 为空，无宿主和无事实拒绝仍保留。保留双异常语义、字节精确校验、原超时及原安全检查。只在测试新建目录时规范化路径。研发建议按四种授权及当前会话查回执，重验权限和工单再开详情。见 `draft-runs.json`、`research-goal.txt`、`research-final.log`、`research-native.log` |
| 首轮隔离候选 `f88b01f0` 的完整检查和专项 | `check-1.log` 两项失败，2,217 通过，79 跳过。多层委派超时，gh 包装器调用失败。`jarvis-1.log` 504 通过，5 失败，28 跳过。4 项原单查回未实现，另 1 项混淆未启动与运行过的部门。补测两种生命周期。`isolated-1.log` 两次独立 DSH 启动与登录读取成功 |
| 主工作树首次独立 RSI 检查 | `rsi-first.log` 40 项失败，包括临时工程漏文件、临时目录别名、并发超时及源码变动使归档摘要不符。观测结论不确定。最初 `gate-1`、`gate-2` 复现测试名称及路径问题，`gate-3` 通过。类型检查中途发现的工作队列本地化与参数未对齐已经修正。未改门禁本体或阈值，后续在固定目录重新执行 |
| 天天积分 #49 与返修候选 | 线上匿名读取的 app.js 与 #49 一致。列表勾选可提前完成，编辑弹窗没有入口。候选 b1879ee 新增入口后暴露改期草稿和取消误删。隔离候选 0c6a268 经真实本地 SaaS、独立 SQLite、合成账号及受控时钟的 Chrome 11+3 项与扩展回归 789 项。见 `ttjf/report.md`、`ttjf/receipt.json` 和两份可逆补丁。未替代管理部签字或发布，未写线上数据 |

### 2026-12-21 原单实测补充

以下日志均在本机忽略目录 `.artifacts/finish-repair/`。具体工单标识和回执留在本机，未纳入凭据和用户对话。

| 复现 | 验证 |
|---|---|
| 第二次全检 2,224 通过、79 跳过、1 失败，短临时目录令长路径断言不成立 | 沿用原断言，使用系统临时目录真实路径。候选清单 `01ff0d6b` 的 `check-3.log` 记录完整检查通过，Vitest 2,225 通过、79 跳过，RSI 266 通过。独立 `jarvis-2.log` 564 通过、28 跳过。`isolated-2.log` 两次隔离启动 |
| 日常 4318 首次安装 | `plan-1797854787773.json`、`backup-1797854787773.json`、`installed-1797854787773.json`。旧实例优雅退出，备份比对 22 份关键文件和 18 库，切换加载目录。工作台与日志经 Chrome 读回见 `browser-live3.log`。首次启动时中枢单独恢复失败，宿主可达不能代替实例就绪 |
| 原工单恢复与后续受阻 | `initial-active.json`、`active-2.json`、`recovered-progress.json`。原评审随管理部已保存的 GPT 设置于 12:07:19 UTC 发送重试，决策为继续。原票第一次研发交接保留，第二次派给发布运维部读取 PR #50 的版本和验证材料。后者 Router 配额不足，初次加两次重试均 QUOTA。Core 在十分钟评估过期后沿原触发重新排队，每次新评估独立计算重试。不能把三次当作整单调用上限 |
| 启动修复的首次部署基线 | `start-root.log` 复现清理超时后启动返回 503。未触发手动停止，原安装优雅重启并有第二次备份，`restart.log`、`restarted-health.json`、`restarted.json` 核实中枢和两部门就绪，保留原票与派工。该次恢复依赖宿主重启 |
| 超时操作晚到、旧页面恢复覆盖新停止 | `cleanup-red.log`、`cleanup-stale-full.log` 先失败再通过，九组 130 项。跟踪实际清理的完成与阶段，按失败轮次绑定恢复请求，继续复核原策略与模型。`recovery-review.md` 记录 Chrome 和 HTTP 独审，旧请求从错误的 200 转为 409，新请求可恢复。纯 UI 夹具首次错误选择了没有组织侧栏的页面，拆至真实组织页对应测试后 `recovery-ui-3.log` 共 55 项通过 |
| 原生日常后台任务测试未找到 PowerShell，Node 22 接口取证不确定 | 仅测试进程设置 Node 24、DSH、隔离目录及核验过的 PowerShell 7.4.20。见 `powershell/verified-origin.json`、`powershell/sources.sha256` 及 `combined.log`，三组 27 项通过，未改日常 PATH |
| 委派日志跨页丢失 | `browser-ops.log` 现场仅显示等待。`replaylogs-before.log` 记录 history-in-v2 的合法空值使整页失败。归档空值且不赋予委派关联，摘要只取稳定内容。用备份日志副本和恢复后的只读业务记录回放，`replaylogs-recovered.log` 中同单可见三个路由失败、运维部及待派工原因，循环读取未重复计数。`logs-null.log` 共 49 项通过，包括 202 条跨页与值更新。对任意存储异常的自动重试仍未核实 |
| 追加修复重新冻结 | `check-4.exit` 为 143，因发现新的现场日志问题和独审竞态，在 Vitest 阶段主动终止旧候选。新的独立检出 `verify/recovery-log-20261221` 自 40ef445 按锁文件离线安装，`candidate3-receipt.txt` 包含 101 份变更清单摘要 74275dd6、候选树 4a60174f、构建摘要及双向核对的补丁。它们不表示已推送或发布 |
| 天天积分编辑与历史 | 详见 `ttjf/report.md`。对照 #49、#50 及旧页面，独立本地候选 88eb922 增加编辑保护、取消历史与旧页同步处理。真实 Chrome 19 项通过，扩展 846 项通过、缺私有游戏资源跳过 1 项，双向补丁和数据库往返另验。未对真实账户或生产执行变更 |

#### 生产方结果与复核请求分别失败

原派工未获发布运维部接纳，三次评估各三次请求均为 QUOTA。管理部的第二个派工报告失败。集团第 100 轮收到该结果的复核请求，也因 Gemini QUOTA 结束。旧实现只为 waiting 报告保存模型失败，导致复核本身无法重新送达。详见 `exhaustion.json` 和 `failed-review-replay.log`。此次复核的生产方是研发管理部，其提交早已接纳。不能把管理部向发布运维部发出的未接纳请求当成这份凭据。

- `failed-review-red.log` 和 `failed-review-green.log` 通过真实父子运行时、SQLite 和受控模型复现。原受理与失败证据逐项核对，仍以既有暂停、审批、任务归属和决策规则控制重送。报告不变，无重复派工。定向检查见 `failed-review-specific.log`。
- 独立预检对真实主会话确认唯一派工和复核、模型实际消费消息、上下文、权限与收件箱状态，内存模拟可恢复一项。未写入现场，不能推断模型服务可用。

#### 天天积分独立补审与最终本地版本

- 88eb922 在旧服务复用已取消提醒 ID 时可能导致整户读取冲突。历史时间或备注缺失时，另一页新增字段曾被原表单覆盖。ecd8db9 增加身份保护后，旧导入器仍会把新版单家庭归档中的已取消项列入推送。新增 SQLite 写保护也使原整库工具十项检查失败。未将这些中间版本交付给用户验收。
- 本地候选 acd42cc 保存冲突双方供家长核实，选择版本不代替启用或撤销删除。新旧表单双向检查变更，归档区分取消历史和活动记录。新版及兼容工具只接纳经逐项核对的固定保护对象，拒绝错误组合。Chrome 24 项与扩展回归 858 项通过，缺私有游戏资源跳过 1 项。来源见 `ttjf/report.md` 和独立的 `ttjf/review-final.md`，主会话重复校验 `ttjf/sha256.txt` 的 364 条摘要。
- 原版 #49 无法为升级后的库完成自动日备。独立兼容回退包 17bec40 的自动日备、重启、整库恢复、再升级与 72 项专项通过。保留旧 UI 和取消语义，不能将原版直接回退为该版。八份补丁按各自基线双向验证，正式验收前仍需接入原单、确认目标文件摘要、实际环境备份与恢复条件。

### 2026-12-21 中枢复核、原派工与部门栏复验

以下时间为 UTC。现场及独立工作树的证据在忽略目录 `.artifacts/finish-repair/`。没有用本机登录数据回填测试结论。

| 现场问题 | 复核证据和整改 |
|---|---|
| 第 100 轮复核被模型额度拒绝 | 第五次全检通过但未部署。按原派工生产方失败的条件重新冻结 249b0f70。`check-6.log` 2,227 通过、79 跳过，RSI 267 通过。`jarvis-4.log` 662 通过、28 跳过。`isolated-4.log` 两次冷启动通过。用户自行切换模型后 `gpt-predeploy.log` 核对两库零写入，原请求可续。 |
| 4318 中间版本 249b0f70 | 对应 `plan-1797858986528.json`、`backup-1797858986528.json`、`installed-1797858986528.json`。比对 22 份关键文件及 18 库。13:17:31 读回 13 个组织、版本 148 和 8 份静态资源。主进程 67113。中枢和管理部均就绪，7 个 Router、Worker 与用户保存的选择一致。Chrome 见 `confirm-after.log`。 |
| 仅重送原复核 | `rollout4-tickets.json`、`audit-continued4.json`、`observed-ops4.json`。13:17:34 原工单 569a43eb、派工 7c60b54c、复核 54dd3a56 仅收到一次第 100 轮的重投，GPT 第 101 轮于 13:18:27 给出继续决定并成功结束。新一轮内部派工 dee3f0c7 仍在原票下。管理部第 88 轮沿该决定接单，随后发布运维部由空闲休眠自动唤醒。 |
| 运维部未接单却显示成功 | 原 UI 对终态委派和已换派历史均给绿勾，当前委派又只能从历史模型失败推断。首个红测 `rail-red.log`，新委派红测 `rail-next-red.log`。沿真实触发、双端提交、父级决定、派工、接收回执和工具返回核实状态，列表与所选工单独立缓存。原记录 120000、120103、120399 三次投影分别显示未接单、已结束、工作目录名不合规等待派工。各保留累计 9 条报错，总状态不变。回放及 67 项回归见 `rail-final.log`。 |
| 运维部 GPT 第 20 轮提交的目录名称首段带数字 | 22 个字符、3 段，长度合规，首段违反原规则。13:20:30 工具拒绝命名，原请求 301812f5 自动在 13:30:13 到期重评，13:30:21 获接纳，13:31:18 运维 Worker 实际运行。见 `ops-refused.log`、`ops-expired.log`、`ops-accepted.log`、`active-running4.json`。这是原有超时机制。补充同轮纠正指示后，原校验和授权保持。三项红测及四组 99 项回归见 `route-name-*.log`。 |
| 列表读取回退与字符预算 | 第七次全检在检查性能问题时中止。独审比对同一只读事务内 97,183 条归档和 32 个工单，改为按需查询的两版结果无差异。25 项列表加所选链路从 1,049/661 ms 降到 327/308 ms。详见 `rail-final-review.md`。第八次发现工具和提示合计 59,159 字符，超出原 59,000 上限，复现于 `rail-budget-red.log` 后停止旧候选。压缩新增说明，保留首段及后续数字、长度与格式、英文含义、示例和同轮纠正。新候选 `rail-budget3.log` 36 项通过。未调整预算、拒绝正则、人工批准、超时和重试次数。 |

#### 运维核对和两部门的独立验收

- 用户已切换模型。原子工单 6d78a90b 于 13:38:42 UTC 交回只读运维材料，确认当时生产是 #49，#50 未合并。两版各五次工作流均失败，原日历套件在进入业务场景前发生 400。原自动检查和本地浏览器检查的覆盖差异见 `ops-receipt.json`、`ttjf-ci-evidence.md`。这些结论只对应本次采集的版本。
- 管理部在同一张票 adc71ae9 中以 c6b9ba23 并行指派，测试验收部和质量审核部均接单并实际运行。两者分别于 14:01:02、13:58:09 交回结果，均拒绝 #50 的 b1879ee1，复现两个方向的未保存改期、按钮和实际状态冲突。管理部 14:02 再次决定继续，以 5aa04b94 交研发部。实际研发票 77a1944f 于 14:06:43 开始执行。见 `parallel-workers4.json`、`review-both4.json`、`review-next4.json`、`working-development4.json` 和 `dev-progress.json`。内部子票和派工有变化，集团原票未换。此处的两个“验收不通过”是业务结论，不能当成流程异常。
- 本地 acd42cc 的回归通过没有执行 CI 原日历脚本，因而不能反证上述 400。隔离续补 8366059 更新停用的家长 PIN 设置测试，保留身份、拒绝、并发、无写入、持久记录和完整原业务断言。CI 加入独立的提前完成检查。提交后两条原命令各 9 项、新增独立命令 6 项通过，原日历和角色兼容检查另计。校验 `ttjf-ci-repair/delivery.sha256` 及独审 `ttjf-ci-repair/review.md`。未验证远端 Windows、助手分类矩阵和外部生产环境。

#### 现场负载与恢复检查

- 候选 dae71ffb 通过 2,229 项 Vitest、跳过 79 项，隔离实例两次启动成功。第九轮全检与 39 组附加检查部分重合，同时现场在跑两组业务验收。两项恢复测试到达原 45 秒限制后中止该轮。独立专项 662 通过、28 跳过，1 项父子回执测试达到 20 秒上限后取消，未计为通过。随后采用串行复验。
- 第十轮 `check-10.log` 的上述两项分别耗时 22.4、18.1 秒通过。Vitest 2,229 通过、79 跳过，RSI 265 通过、2 失败。返修授权已得到新票和原票恢复凭据，15 秒等待结束时仍为 waiting-for-work，未达到 applied。另一次 JSDOM 重新打开聊天在建议先返回时立即查下载链接，尚未渲染即读 getAttribute 失败。原脚本仅等建议按钮。独审确认下载入口按聊天历史中的成果渲染，原生完成与历史可见是两个事件。重开前在同一页面预算内从原状态接口确认持久化的原用户请求、同一回执与成果，渲染后同时要求建议按钮和真实下载入口，再逐一核实地址、内容、摘要及后续授权。没有改变业务、放宽超时或删减原始断言。第九轮与第十轮不作最终放行依据。

#### 2026-12-21 原单第二次复验、构建清单和交付文件

本节时间使用 UTC。证据保存在本机忽略目录 `.artifacts/finish-repair/`，未上传会话或运行库。

- 14:33:24 研发部提交 #50 的 31eda8eb 供复验。原 CI 中日历编辑、提醒及 SaaS 成功，13 项共 2 成功、4 失败、7 取消。14:35:56 与 14:36:04 测试和质审分别接单，交接中分别观察到 489,412,604 和 485,218,300 字节的暂存偏移总和，14:40:06、14:40:16 起实际运行。此前列表中的等待不能当成正在跑测试。见 `dev-delivery.json`、`second-accepted.json`、`transfers.log`、`second-running.json`。
- 14:51:54、14:54:26 两份复核独立报告均不放行。双向改期、改名和撤销保护已通过。上海 23:58 打开次日提醒，过零点后仍显示明天和提前完成，点击刷新为普通完成。测试还指出取消和删除未独立。管理部 14:55:46 沿原票继续，14:58:17 研发部新派工 3cec74e7 接单。见 `second-received.json`、`third-dev-pending.json`。不能把某个部门的 ready 当作业务验收通过。
- 第十一轮 f3c90341 的 Vitest 2,229 通过、79 跳过。RSI 共 267，260 通过、7 失败。故障包括隔离 DSH 健康检查中断、3 次启动 ETIMEDOUT、启动阶段失败和两次已完成的研发成果在会话原轮不可见。同期机器一分钟负载曾达 147.91，两个业务部门并行测试，未证明负载是全部原因。第十轮失败的返修授权、草稿下载均在此轮通过。随后同版隔离双启动通过，39 组专项 663 通过、28 跳过。保留 `check-11.log`、`isolated-8.log`、`jarvis-8.log` 和各退出码。此版未切换 4318。
- 独审发现先于完整构建取证的清单只有 2 项。旧清单和回执保存为 `partial-lib-8.sha256` 与 `candidate8-early-receipt.txt`。复核 4、7、8 三版均有 27 项。第 7 与 8 版 JS 一致，声明文件有三处差异。切换脚本同时核实新旧版本清单、目录全集、真实 PID、组织数、配置修订号、集团进程就绪。备份另覆盖原生会话库与 WAL。原始启动意图、未确认退出、待处理动作、运行中的派工、排队、当前对话与活动会话须先检查。上述检查不构成业务发布或数据恢复实测。
- 研发成果丢失的复现实验在真实隔离服务延后重开聊天。授权轮与通知轮的成果数从 [1] 变成 [0,1]，通知自动关联事项，原界面仅剩事项入口，四个建议按钮、零个文件抽屉。仅改为等后一个回合仍无链接。见 `probe-diagnostic.log`、`probe-confirm.log`、`probe-dom.log`。第十一轮未保存当时完整页面，不能追认全部当时失败都属于同一原因。
- 修复从持久研发申请、原会话、代次、所属组织、工单和已接纳回执确认研发交付。事项内普通文件的展示保持原规则。要求原话、唯一原回执、原请求标识和同单最后引用的唯一成果一致，展开真实文件抽屉，校验对应消息、完整制品、地址、大小和内容摘要。保留页面 10 秒预算及所有授权、阶段包和回退验证。实测通知到达与原轮仍在两种情况，Chrome 150 在延后重开时点击实际下载成功。见 `probe-fixed.log`、`mixed.log` 和 `chrome-rsi9.log`。延时探针只作诊断，正式全检仍运行仓库原入口。

#### 2026-12-21 同版复测和跨日反例

- 组合提交 3f6e227 的上海跨日复验以家庭时间为准。7073801 停留在编辑页，过零点后仍显示次日与提前完成。926be80 的初修经独审后加测，长按鼠标、空格键松开和请求送达跨日仍各误写。最终版新页面携带预期状态，服务端在写入前校验，过期返回 409，已提交请求重放先查原回执。新旧页面兼容不等于旧客户端拥有此保护。17 项 Chrome、10 项接口和 13 项模型验证通过，21 张截图。扩展集同版串行再测 859 通过，缺私有游戏资源跳过 1 项。参考 `ttjf-midnight/{report.md,review.md,sha256.txt}`、`ttjf-midnight/artifacts/complete-3f6e227/test.log`。从 9dde2caa 和 b1879ee1 的完整补丁均核对至树 62cc9ec7，反向与逐段还原见 `ttjf-midnight-bundles.log`。该交付没有进入真实部门工作区。
- 真实 PR 由研发部沿原授权推进。15:03:09 研发部 148cf5a8 开始，15:29:11 报告分支已更新到 7fe8d2b6，15:33:33 交回材料。手动取消与显式软删除分开。助手的取消草稿、旧数据迁移及旧版回退风险另列。应用和 SaaS 两项成功，4 项失败，7 项取消。首次照片上传 EPIPE、编辑测试首跑未自然收尾，部门自述重测通过。15:36:19 管理部 6b4f434a 决定并行复验，两个部门 15:38:25 和 15:38:34 接单，15:44:36 和 15:44:42 实际开工。见 `third-dev-running.json`、`third-current.json`、`third-changed.json`、`pr-latest.json`、`third-closed.json`、`third-accepted.json`、`third-running.json`。
- 3fd459e2（基线 40ef445，树 a855e60e）离线安装后第十二轮运行原 `pnpm check`。常规 2,229 通过，79 跳过。RSI 266 通过，1 失败，验证、修复与草稿三项交付均通过。15:21 左右单项回退实验启动候选进程 ETIMEDOUT，独立目录 rsi-instance-lFDMSD 的 update.json 为 recovery-required，不能宣称该次回退成功。此目录与 4318 无关，未复用其安装。独立双启动成功，40 组专项 675 通过、28 跳过，源文件 109 项、构建产物 27 项摘要核实。补查失败用例时直接调用 node 因缺少 npm_execpath 被打包门禁拒绝，随后通过 npm exec --offline 在全新实验目录 rsi-instance-nzqlqs 单项通过。保留 `check-12.log`、`isolated-9.log`、`jarvis-9.log`、`only-recovery9.log`、`only-recovery9-npm.log`。专项及单项不替代整次通过。

#### 2026-12-21 原单复验与隔离启动复查（UTC）

- 封存清单 3fd459e2 在第十三轮 16:00:04 至 16:26:26 执行同一 `pnpm check`，Vitest 2,229 通过、79 跳过，RSI 266 通过、1 失败。上次失败的恢复项通过。本轮四轮会话回退的隔离候选启动超时，返回 recovery-required，尚未到达主动回退步骤。保留 rsi-instance-5oGLEw，不用它继续升级或认定已回退。原预算、同版、全新 rsi-instance-ztU9GR 单项通过，见 `check-13.log` 和 `verify-four-turn-rollback.log`。交叠运行的浏览器作业是环境干扰因素，无法据此排除所有启动问题。
- #50 的 7fe8d2b6 于 15:59 未通过独测及质审。助手取消丢失已读状态，旧版回退后重复提醒。研发部 16:34:09 报告 c42dc906，树 90134185。两个部门 16:37 分别接单，16:46:49 及 16:47:27 执行。17:03:59、17:04:28 回报，家长入口、刷新、重登、家庭跨日、日历、积分、取消与显式删除分离、指定兼容树回退均有隔离证据。助手与语音采用受控响应。真实助手、远端作业失败或取消仍阻断整体验收。见 `third-pair-closed.json`、`fourth-ref.json`、`fourth-pair-running.json`、`fourth-both.json`。独立候选 3f6e227 另测 859 通过、1 项缺私有资源跳过，见 `ttjf-midnight/artifacts/complete-3f6e227/test.log`，与部门 PR 分开计。
- 原工单 569a43eb 16:52:29.124 出现管理部状态查询异常，16:52:52.800 恢复为原派工等待。现场未重复交办。同期本机负载高，第十四轮全检尚未启动。见 `parent-observe.json`、`parent-recovered.json`、`parent-resumed.json` 和 `field-quiet-check.log`。17:06 管理部派工 937014da 同时交研发与运维。研发接单 ff719ccd，运维 48c75c56 在准备阶段超时，DSH 关闭工具并隔离该会话，管理部收到了失败状态。保留 `fifth-operations.json`，未解封会话或重放。

#### 原单大文件交接与授权热路径复审（UTC）

- 17:17:15 研发 ff719ccd 完成交接后启动，17:35:17 回报。原版与 #50 在助手兑换确认有相同失败。管理部 17:37 续派，运维 b2b1c5c4 已接单，17:48:59 报错 IPC artifact.authorize timed out。文件共 125 件、602,658,510 字节、2,407 个数据块。窗口 elapsed 590054 ms，总预算 600000 ms，清理预留 10000 ms，Worker 未启动。测试部同期是准备会话超时。两次均发生在第十四轮全检启动之前。证据在 `.artifacts/finish-repair/` 中的 `fifth-closed.json`、`sixth-status.json`、`transfer-evidence/volumes-first.json`。管理部后续在原单自动复核，未人为解封、删件或重派。
- 反例来自真实 SQLite、合成记录及可控回执。首次实现正常读取下降，无关外部提交却造成误拒。第二版一次重读期间又提交撤权，仍返回旧数据。最终实现对两轮均做前后版本核对，持续变化即拒绝，事务内不缓存。追加同一及不同连接、回滚、外部删除、父级、回执和引用变更等 6 项回归。测试源码 423b5357、实现 725b1116、独审及基准在 `transfer-evidence/independent.md`、`verified-9.json`、`verified-10.json`。16 次连续调用重复读取次数从 32 降至 1，实际票据、命令、触发与回执各查 16 次。中位数 81.99 至 16.10 ms，负载不同，单函数数据不能外推为整批。
- 第十四轮启动前的排队器曾等待所有业务工单关闭。在业务 Worker 均已停止、只余模型复核与历史状态时，结束自设排队器，保留其退出 143、排队记录、开工快照、原检查与所有时限。未中断业务服务。等待关停与切换仍使用独立的空闲核对。保留 `field-quiet-check.log`、`test14-before.json`、`check-14-nonexecuting.sh`、`check-repeat14.log`。本轮采用用户已切换的模型。

#### 2026-12-21 两次完整复验与已重建产物（UTC）

- 旧安装 249b0f70 下管理部自动再派，测试和运维在 18:02 各自到达 590048 和 590082 毫秒，未启动 Worker。两次与同机全检交叠。原集团工单第 3 笔派工 614d3397 后续交接，运维 02387c94 同样在 590109 毫秒失败，报错为 artifact.transfer。旧业务回执没有被覆盖。原事项目标与集团工单不变，部门内部重新接单有新票。见 `transfer-evidence/volumes-next.json`、`transfer-evidence/volumes-end15.json`、`eighth-outcome.json`。原单不是以下合成交接成功样本。
- 第十四轮 3fd459e2 于 17:49:36 至 18:14:52 执行 `pnpm check`，Vitest 2,229 通过、79 跳过，RSI 全 267 通过。退出 0。第十五轮 f13390c5 于 18:14:55 至 18:38:48 执行同一命令，Vitest 2,235 通过、79 跳过，RSI 全 267 通过。退出 0。两个外层脚本在原预构建清单复核环节均退出 1，未使用预构建清单证明通过。两轮各有三个声明文件不再匹配，完整记录见 `check-14.log`、`after-check-14.log`、`check-15.log`、`lib-rebuild10.log`。
- 第十五轮实际生成的运行脚本 15 件与预构建完全一致。12 份类型声明中 9 份相同，3 份涉及两对枚举属性排序、文件名与两处导入引用。对比原字节、已知两组历史声明与映射后的完整字节后重新封存实际产物，清单 b8afa9df，未替换产物。原始代码 111 项、构建目录 27 项、同树 a576a8aa 双向补丁与门禁均单独核验。见 `transfer-evidence/rebuild.json`、`transfer-evidence/independent.md`、`post-build10.sha256`、`candidate10-receipt.txt`。本机换链、拒绝错误版本及回退故障另做 15 组内存控制流模拟，不能计作真实服务回退。
- 上述实际构建在 Node 22 真实本机 DSH 隔离目录两次启动成功。Node 24 顺序执行原专项并追加制品 HTTP、校验、生命周期和交接进程，712 通过、28 跳过、0 失败。总时限仍为 600 秒、含 10 秒清理。实际子进程与 IPC、受控模型和合成文件，单一离线生产者，125 文件共 602,658,510 字节、2,407 数据块和 125 个 EOF 核验，一次管理进程，开批至 Worker 182526 毫秒。旧 35 件与 39 件各通过。文件数量、字节数及分块数与现场一致，文件分布、生产者数量和整条历史不同，没有由此推算实单提速比例。运行记录见 `qualification10.log`、`isolated-10.log`、`jarvis-10.log`。

#### 4318 更新前最后核实，2026-12-21 19:35 UTC

实际服务仍为 249b0f70、PID 67113、13 个组织、修订 148。集团与六部门 Router 均为用户选择的 codex/gpt-6.3-astra，Worker 和设置修订号同切换后最初快照一致。重试计数只指原 QUOTA 对应复核的已投递重试，仍为 1。集团工单 569a43eb 已累计 8 笔派工，后续失败均有新的复核与续派，不能用单次模型故障恢复推断没有反复派工。第四笔派工的管理部路由备注超过 30 词，18:55:19 后重新接单。后续两笔子委派在准备超时后复核。第七笔派工的管理部工单 ec5c93a1 交接 125 项时超时，实耗 594078 毫秒，19:32:38 内部工单终止。第八笔派工 3e28d7c6 在 19:34:26 等待子部门。集团任务仍开放。详见 `audit-8.json`、`summary-8.json`、`transfer-evidence/last.json`。

一次宿主探测返回 conflict。复查端口归属和进程仍为原服务，后续完整检查返回 running。只读切换预检在上面这笔未结束工作处停止，未调用停机或修改链接。见 `rollout10-source.json`、`rollout10-tickets.json`、`rollout10-preflight.log`。最新 f13390c5 未在 4318 生效，未手动中断任何工单。下一步须在原派工及其在途执行实际结束后重新采集现场快照，通过原门禁后再检查备份、切换、Chrome、工单和模型。原单重排可能持续，不能承诺自动切换。天天积分 #50 未获得实际发布或用户验收证明。

## 2026-12-21　返工任务停在部门接单

基线为 `40ef445` 加当前协作区既有修改。隔离工作树按基线树 `5993c9d` 比较，补丁只包含本次改动。团队分工为接单上下文、原生身份、失败恢复、会话与日志各自验证，另由独立评审核查反例。[设计和只读回放](../delegation-efficiency/context.md)说明了事故路径与证据边界。

- 来源缺失和重复清单由 `delegation-user-input`、`delegation-history`、`process-result-review` 覆盖。补充多级追加时的祖先正文复用、超长首卡、失效句柄与目录不匹配回退。首测发现短清单会抢占原同页正文引用，已恢复短派工原策略。真实记录重建前后逐项比较通过。
- 会话交叉和压缩误拒由 `delegation-preparation`、`process-delegation`、`preparation-deadline.test.mjs` 覆盖。本机 DSH 与受控模型验证压缩、伪造摘要拒绝、终态回执和重启。预设首测发现 GPT Worker 压缩后新增预算仅 42,070，调整该路线尾部预算后恢复到 80,864，保留原最低 80,000 检查。macOS 临时目录经过符号链接会被工作区边界拒绝，改用真实路径 `TMPDIR=/private/tmp` 后实装预设与接单共 37 项通过。
- 失败不复核由 `followup-after-admission`、`process-delegation-races` 覆盖。独立复核发现拒收后再经中间状态退回丢失会触发重投，修复前六种顺序均复现，修复后通过。新旧显式重试命令在回执丢失后重建执行者，停止命令内容与编号均相同。两例单独通过。
- 接单未建子票时，日志需同时核对出站、入站、父工单和派工。先收到错误时会话键已脱敏，新增组合摘要后能在接单证据到达时正确关联。运行日志测试 52 项通过。复审的不同到达顺序均保留来源。

本机证据位于忽略目录 `.artifacts/context-repair/`，包括 `metrics.json`、`replay.log`、`native-final.log`、`reuse-operations-final.log`、`verify.log`、`serial-retest.log`、`retry-legacy.log`、`typecheck-verified.log`、`final-build.log` 与 `work/.artifacts/checkpoint/identity-replay.json`。初始并发专项 245 项里 244 项通过，双层用户选择转交超出原 10 秒时限，保留首次失败记录及原时限。串行复测四个文件 68 项全过，包含原超时项及后来加入的两项停止命令兼容测试。原生旧桥 `dsh-bridge.test.mjs` 基线失败 3 项，修复日常会话工具后仍有两项要求旧桥提供已迁移的 Router 决策和 Worker 报告回调。未恢复旧授权、删除断言或视为通过。未执行全仓 `pnpm check`，未上线。

工作区同步后，逐文件比对通过。主目录重新构建的 `lib/process-runtime.js` 与隔离构建字节一致。最终在主目录按原时限串行执行 16 个测试文件，245 项全部通过，见 `main-build.log` 和 `main-focused.log`。桥接旧测试另行复跑仍有两项失败，见 `bridge-recheck.log`。

### 4318 部门接单修复换版预检（2026-12-22 UTC）

本轮用户要求更新本机 4318 后验证。目标是保留原工单、历史与授权，按原回执恢复失败复核，并让三类会话使用已验证的压缩预设。现场证据均位于忽略目录 `.artifacts/context-repair/publish/`。本轮未授权另行发布天天积分应用。

- 02:44:43 的只读预检命中一笔在途工单。实装 249b0f70、PID 67113、集团就绪、13 个组织、修订 148。集团及天天积分六部门的实际 Router 和 Worker 均为用户选择的 GPT。原配额故障的重试投递数仍为 1。一次探测报 conflict，实际监听者未变，复探通过。见 `preflight.err`、`preflight2.log`、`preflight2.err`、`evidence-start.json`。
- 集团原单第九次派工收到拒收，子级没有建立工单。集团仍标为运行中，未复核。独立核查确认现装代码只能重复查询。另三笔历史 Shell 操作没有活动进程、可执行队列或待完成的远程写入证据，保留原有不确定记录。见 `ticket-review.md` 和 `shell-audit.md`。未清理记录或重投。
- 基线 40ef445 和当前协作区变更合成候选树 ba97ec6e，124 项源文件清单 88f90530。补丁重放、旧版和新版文件比对及运行脚本逐字节核实见 `roundtrip.log`、`build-evidence.json`。预构建与重建的三份类型声明仅存在成对枚举字段排序、文件名及其引用差异。两项旧桥接测试在已安装版和候选均失败，实装 DSH 三项独立复验通过，见 `bridge-old.log`、`bridge-candidate.log` 和 `native-independent.log`。
- `preset.json` 核对宿主三类压缩配置的预期变更。独立空目录中的版本及配置切换、错误来源拒绝和原字节恢复见 `rehearse.log`。隔离副本比对 6 个文件和 4 个 SQLite 库，见 `backup-drill.json`。这些操作没有切换 4318，也不构成现场离线备份。

#### 单票停止与退出验证（2026-12-22 UTC）

- 用户允许卡死的旧单直接停止，后续由用户重派。只调用一次集团原管理接口的单工单停止操作。02:52:07 收到响应，02:52:33.721 工单才写入 `ended.by=human` 和 `ended.outcome=stopped`。原委派对应一条 applied 停止回执，执行已确认停止。保留 9 次派工，前序还是已完成。详情管理查询两次超时，实际工作台任务接口确认返工单已取消、原事项仍保留两张单。见 `single-stop-receipt.json`、`stopped.json`、`confirmed.err`、`confirmed-2.err`、`ui-before.log`。
- 02:55:19 停止通知已确认。第一次空闲验证脚本未将前序单可选空字段序列化，修正脚本后，02:58:46 两次采样通过。03:16:39 再查，集团 30 张票都已结束，58 笔委派均已结束，日常会话可用，没有在途工作。3 笔已结束的历史委派缺少新格式的执行停止凭据。停止整个集团会额外处理这些绑定，禁止以这个操作代替停宿主。见 `idle.err`、`idle-2.log`、`field.json`。
- 两次隔离关机都出现日常会话停止未确认。第二次在**隔离实例**先停止空闲集团仍复现。对照探针捕捉到后台服务已卸载，后续检查无法获取作业、子会话等信息。保留失败和退出记录。对照探针只收集异常，不用于真实实例。详见 `drill-1.log`、`drill-2.log`、`cause.log`。
- 真实 DSH 空白隔离实例 58401 以旧版启动集团，验证插件、日常会话、退出进程、备份和启动复核。故意在候选启动后让后验失败。回切原版后插件、配置、同一会话、集团就绪和聊天准入均已验证，保留备份后新增的标记。3 次原生事件序号为 9、11、13。该实验对已退出且仅剩该日常关机错误的隔离实例允许启动时再核实。不能由此推断现场旧会话已安全停止或允许在现场跳过检查。见 `drill.log` 和 `release-review.md`。

#### 交办原文与测试复核（2026-12-22 UTC）

- 树 ba97ec6e 第一次全检在临时路径长度等检查报错后终止，退出码 130。改用系统真实临时目录，以 Node 24.24.0 串行重跑，类型检查和构建通过，Vitest 2,264 通过、79 跳过、7 项超时，退出码 1，未进 RSI。隔离双启动通过。45 个 Jarvis 文件 659 通过、83 跳过、1 失败，未指定实装 DSH 路径。125 个文件共 602,658,510 字节交接在原时限内通过。见 `check.log`、`full.log`、`isolated.log` 和 `jarvis.log`。
- 全检失败的四个文件分别在 release10 参照版和新候选独立串行重跑。参照版 75 通过，路由和对话 3 项超时。新候选 78 通过。没有延长时限。该对照证明参照版也会超时，不能定位每一次超时的原因。见 `cases.txt`、`reference.log` 和 `candidate.log`。
- 旧版组织网关用例对照 24 通过，新候选 23 通过、1 失败。原断言只有用户原话，未覆盖与原话不同的交办说明。按原需求逐字验证接单、Router、Worker 收到的材料和授权边界，复核依旧仅以用户原话为据。增加相同说明去重场景，保留制品核实、重启和执行次数等断言，两例都通过。见 `reference-jarvis.log`、`candidate-jarvis.log`、`contract-case.diff`、`gateway-after.log` 及独立复核 `contract-review.md`。
- 仅同步该测试后，124 项源文件清单为 79857248，合成树 6da500db，补丁重放一致，重建前 27 项产物仍为 4d8a62a2。前一轮清单单独归档在 `evidence2/`。03:29 UTC 重新核实停止回执、模型、配置修订、重试次数和在途工单，见 `stop-recheck.json`。

- 03:32 UTC 在原版 4318 登录真实浏览器，仅允许同源 GET 和 HEAD。初次在项目列表完整载入前查找项目，断言未找到。改为等目标项目标签出现后，从项目管理进入天天积分 APP 的原事项，实查显示「审核卡点」，详情底部「保存并下发」可见且可用。未点击下发。再通过已登录接口核对原事项和两张工单仍相关联。见 `redispatch-first.err`、`redispatch-readonly.log`、`redispatch-available.png` 和 `project-access.log`。该证据只验证旧版入口。

#### 本地停机依赖的卸载顺序（2026-12-22 UTC）

旧版首次终止信号交给 DSH 后，宿主直接并发卸载服务，日常会话在读 jobs 和 subagents 时已经失去它们。用户明确此次开发环境不要自动回退，要求修复关机。保留原运行配置、离线备份、完整检查、独立复核及失败时停止发布的保护。只对已经核准的那个返工单执行过取消。

- 树 6da500db 第三轮全检常规部分 2,271 通过，79 跳过。RSI 246 通过，20 失败，4 跳过。缺少测试进程的 JARVIS_DSH_PACKAGE，原生用例找不到 DSH 包，隔离宿主在读取安装位置时失败，操作日志观测不完整。两个隔离启动通过。这轮重新构建的 27 项产物与首次独立构建逐字节相同，清单 9eeaa437。见 `.artifacts/context-repair/publish/qualified/`。
- 改动前对本地实际 DSH 注册行为的观测发现每个信号有两个处理器，只有 profile-boot 中的对应处理器归宿主。首次空白探针在完成采样后错误地假定必有集团记录，读取阶段失败；改用观测原始注册位置重试。见 `publish/signal-count.err`、`publish/signal-origin.log`。没有替换 DSH 安装包或调用外部模型。
- 初版顺序修复后在隔离实例两次启动集团、保留会话并正常退出，见 `publish/clean-cycle.log`。独立复核发现退出失败会误报端口冲突、超时可能被强杀、慢请求跨越停机以及关闭部分成功时重试重复关库的风险。新增代次校验、禁止新协议强杀、入场后读完请求体重新核实、按步骤关闭和同代重试。随后通过隔离测试启动器只向空白实例注入首次 JarvisRuntime.close 失败，确认报告 failed 且保留进程。相同启动代次重试退出，第二次启动恢复同一会话，正常退出。见 `publish/retry-cycle.log`、`publish/shutdown-review.md`。故障注入只用来验证重试。
- 新检出 `.artifacts/context-repair/work2` 从同一 HEAD 开始，离线锁文件安装，合成树 007e8e4c 在类型检查期间为修正启动中不同信号的先后次序主动终止，退出码 143。补充反例后信号测试 12 项全部通过。合成树 7d55a422，132 个变更文件清单 d03551d5，包含相对 6da500db 的 12 个退出相关文件，补丁重放一致。03:49:19 UTC 从类型检查重新执行完整检查，本次从一开始即指定实装 DSH 0.2.1-rc.5。见 `.artifacts/context-repair/publish2/` 中的 `prior/`、`signal-final.log`、`roundtrip.log`、`build-evidence.json` 和 `qualified/`。

#### 旧版切换演练和研究原文的兼容性（2026-12-22 UTC）

- 上轮 `publish/qualified` 的 Jarvis 专项另有 716 通过、28 跳过，未替代同轮失败的完整检查。以下证据均位于忽略目录 `.artifacts/context-repair/`。
- 旧版与 7d55a422 在独立的一个组织中向前切换。旧版宿主退出后，集团进程退出码为 0，但日常会话尚未确认安全停止。按实验条件完成离线备份后启动候选，核对同一会话、历史归档前缀、恢复后的聊天状态及原生事件序号 9 至 11。新宿主正常退出。另测两次正常启停、一次注入关闭失败后同代重试、27 项原生生命周期测试均通过。证据见 `publish2/forward-cycle.log`、`forward-review.md`、`clean-cycle.log`、`retry-cycle.log`、`native27.log`。该实验专门复现旧版错误，无法证明旧代内存中的工作已清空。没有把延后核实用于真实 4318。
- 树 7d55a422 的完整检查于 03:49:19 至 04:13:13 UTC 执行，退出 1。Vitest 2,271 通过、79 跳过。RSI 267 通过、3 失败、0 跳过。旧版打包观测的初次验收、越界拒绝、重新授权修订均因委派原文追加交办说明而无法读取末行数据。两次排查中首次缺少 npm_execpath，第二次保留了末行被覆盖的证据。见 `publish2/qualified/full.log`、`rsi-control.log`、`rsi-control2.log`。另做的两次隔离启动通过。
- 新检出 `work3` 从同一基线离线安装并复演补丁，合成树 6f3d5e9c，132 项清单 5e6122c1。与 7d55a422 相比仅修改原文格式处理及其测试。保留现有原文、说明、权限、独立验证器和脚本。10 项交办输入测试和失败的 3 项研究测试分别通过。见 `publish3/target.log`、`research.log`、`observation-review.md`。外形相同的普通消息也可能改变说明位置，详见[原文协议](../delegation-efficiency/context.md)。
- 04:11:41 UTC 启动 `work3` 的完整检查。主工作区和首次独立构建均为 27 个文件，清单 d43081bb。完整检查重新构建的清单为 49677864。15 个运行 JS 逐字节相同，仅飞书声明枚举的顺序、对应声明文件名和两处导入引用不同。见 `publish3/seal.py`、`build-evidence.json`、`qualified/intermediate.sha256`，本次以完整检查重建的全部文件为准。
- 上轮 `publish2/qualified/jarvis.log` 专项 753 通过、28 跳过，无失败。该轮完整检查仍以退出 1 记录。新树 `publish3/qualified/full.log` 中 Vitest 2,272 通过、79 跳过。此前失败的三项观测研究在这一轮的完整运行中均已通过。
- 在 6f3d5e9c 上再次使用本机安装的 DSH 0.2.1-rc.5 启动独立实例。两次正常退出、首次注入失败后保留同代重试、配置演练和 27 项原生测试均通过。单组织旧版到候选的实验再次复现旧版未确认停止，核实备份后重新载入同一会话，事件序号 9 至 11。候选正常退出。独立复核核对了 722 个文件、两份索引、产物、生命周期记录及隔离副本。见 `publish3/forward-review.md`、`extra.log`、`forward-cycle.log`、`native27.log`。
- 新树再次单独执行旧入口 `jarvis/process-runtime/dsh-bridge.test.mjs`，23 通过、2 失败，退出 1。与旧版一致，仍要求在旧桥提供已迁移的回调。按原时限另跑 `multilevel-native.test.mjs` 和 `native-host.test.mjs` 中的实装 DSH 双次跨组织委派、旧身份撤权和两种角色工具组装，3 通过、0 跳过。见 `publish3/bridge-separate.log`、`native3.log`。保留两处原失败和原权限边界。

#### 2026-12-22 UTC　本机 4318 更新与核实

本轮证据均在忽略目录 `.artifacts/context-repair/publish3/`。用户同意重启，明确开发环境不回退。保留一次旧宿主日常清理异常并在启动后再次核实，未接受其他停机异常。只处理原卡住的返工单，未代用户下发、修改模型、验收或发布天天积分。

1. 04:11:41 至 04:35:45，树 6f3d5e9c 在 Node 24.24.0、DSH 0.2.1-rc.5 下执行 `pnpm check` 退出 0。Vitest 2,272 通过、79 跳过，RSI 270 通过、0 跳过，后续三类检查完成。两次隔离启动退出 0。Jarvis 专项至 04:46:01，753 通过、28 跳过、无失败，含原期限内完成 125 个文件交接的受控样例。132 项源码和 27 项构建产物复核相符。单独跑的两项旧桥测试失败仍保留。见 `qualified/`、`qualified-suite.log`、`forward-review.md`。
2. 04:46:24 只读预检通过。04:47:08 再次确认空闲，旧宿主退出后集团子进程退出码为 0，但只出现预期的旧版日常会话待清理标记。历史记录与关机前一致。离线备份逐个核对 53 个文件和 49 个数据库，04:48:05 完成。保留离线副本和旧版本，不自动回切。见 `real-dry.log`、`plan-1797914812855.json`、`daily-recheck-1797914812855.json` 和对应的备份回执。
3. 04:49:13 首次启动核实失败，集团在停止原生后台任务和子会话阶段超过日常清理的 15 秒总时限。新版宿主保留，未误报就绪，也未强杀。核对同一宿主、原运行意图、无新任务、原会话和工单后，04:50:14 使用官方启动接口附本次 recoveryId 重试一次。04:50:42 返回 200，集团就绪。未修改超时、未清库。见 `apply.exit`、`failure-1797914812855.json`、`operator-check-1797914812855.json`、`recover-1.log`。
4. 04:51:32 和 04:54:05 在实际实例复核。原生事件序号 4901 至 4903，原有 76 条聊天投影及 1,170 条原生归档记录前缀保持。集团可聊，13 个组织、修订 148，设置与备份一致，无待清理项。集团及天天积分 6 个部门的 Router 和 Worker 共 14 项均为使用者选择的 GPT-6.3-Astra High。原有 30 张集团工单、58 条委派记录未变，前序完成、返工单停止、停止回执一次、原重试投递一次。运行插件为 `work3`，8 个实际 HTTP 资源与候选一致。见 `recovered-check.log`、`daily-rechecked-1797914812855.json`、`released-1797914812855.json`、`after-check-live.log`。以上为重试后实测，不覆盖首次失败。
5. Chrome 只读访问。两张工单同一事项，分别显示前序与续办。第一轮只取前 50 条历史错误，没有读到配额问题。第二轮加载至 91 条后查到 11 条，但截图选择首条记录时超时。第三轮按部门定位，核对并截图集团、发布运维部和研发管理部的历史配额错误，发布运维部显示累计 26 条错误。接着切到组织列表超时。另开浏览器从日志重进组织架构，列表显示全部 13 个组织的 Router 入口。进入发布运维部的编辑器，显示 GPT-6.3-Astra High，页面无脚本报错。项目管理中的原事项为「审核卡点」，「保存并下发」可见且可用，未点击。见 `browser-live.log`、`browser-paginated.log`、`browser-all-pages.log`、`router-visible.log`、`redispatch-readonly-live.log` 及对应的退出码和截图。
6. 04:53:01 起原工单详情返回，随后项目读取超过 60 秒。04:56:52 至 04:57:22 保留原请求及原超时串行复验，两次查询合计约 30 秒，关联事项、原工单及返工单均相符。见 `project-access-live.err`、`project-recheck.log`。首次启动超时和页面延迟须继续排查，不能将这次成功推断为稳定性达标。

#### 项目管理首屏一直显示同步（2026-12-22 05:01–05:03 UTC）

- 用户在 4318 打开项目管理，首屏只见「正在同步项目与事项数据」。沿用实装 6f3d5e9c，单独只读请求组织拓扑 16 毫秒，项目与事项 17,685 毫秒（收到响应头 17,681 毫秒），同一返工单详情 615 毫秒。实际响应为 HTTP 200，6 个项目、30 个事项、4 个不同的 activeWorkRef。组织拓扑对照请求独立于项目接口的内部组织目录读取。
- Chrome 新页面只点击一次项目管理，点击后约 13.9 秒显示项目。先发 1 次列表请求，首个响应返回前又发 6 次，每次均紧随 turn-completed 事件。同步历史消息与会话状态都会触发这个事件，项目监听器使用强制刷新绕过在途请求合并。页面展示并不等待这 7 个请求全部结束。
- 项目读取会并行获取 4 个关联工单的详情，等最慢一项完成。集团查询在返回前还须等待与后台共享的调度轮次。用关机备份的独立副本执行实装源码的 reconcileDepartmentNotices，连续三次用时 1,736、1,742、1,690 毫秒。每轮检查 30 张工单，有 5 次单派工键未命中后遍历全部 58 条委派，累计读取委派 JSON 315 次、233,691,487 字节，含重复。此计数是解码前的记录大小，不是网络流量或独占磁盘读取量，不能直接用单轮耗时乘以浏览器请求数。
- 本次仅诊断，无派单、业务变更或换版。回归需同时核实历史消息回放期间的请求次数、查询与调度等待、无关委派扫描量、正确的权限和状态、失败提示及用户实际看到首屏的时间。脱敏证据在 `.artifacts/context-repair/project-timing/` 的 `measure.log`、`first.log`、`sweep.log`。

#### 2026-12-22 UTC　项目管理打开慢

用户在 4318 点击项目管理后长时间停留在同步提示。主会话负责，基于本地 40ef4455 和此前已装树 6f3d5e9c，在隔离工作树 `.artifacts/context-repair/work4` 维护本轮 21 项差异，交付目标为本机开发实例。本地 origin/main 仍取 bff3d94，未联网复核、提交、推送或合入。证据根目录为 `.artifacts/context-repair/publish4/`，包含候选树、补丁回放、摘要和原始日志。开发者工具与受控测试均由本次 Codex 会话执行，不计作 SuperJarvis 自我修改。

- 旧版在 Chrome 的 首屏从点击前到天天积分标签显示为 13,891 ms，静态历史导致首个列表未返回时又请求 6 次。单次列表分别为 17,685、19,970、15,065 ms。最后一次在大文件测试结束 24 分钟后，通过同一服务的健康、组织、日常状态分别为 11、11、52 ms，无在途任务，集团进程多次接近单个 CPU 核心的使用上限。源日志见相邻 `project-timing/` 和本轮 `before-view.log`、`latency-live.log`。
- 页面把完整聊天快照与同一条 SQLite 查询的序号一起使用，避免历史分页误报。刷新合并，保留变更后的最后一次补读和显式刷新，隐藏页恢复补读，初次失败提供重试。复审发现旧草稿、里程碑等控件会误用已更新的版本号，现以原对象校验，阻断失效操作，保留编辑内容。回归包括撤销托管后触发旧操作、批量下发及写入返回先后。前端 6 组 124 项通过，见工作树 `.artifacts/project-ui-review/`。
- 列表按持久归属批查真实工单，不等调度、签发回复令牌或查询历史提问。保留原授权机制和详情接口。现行 Gateway 支持只读判定，只有旧查询接口的历史外接服务仍需兼容读取。通知检查用已有父工单索引。只在 SQLite 已提交版本和工单匹配时复用无等待结论，仍读取网关关联，待投递项不缓存。旧键、同连接和外部写入、回滚、重启、失败重试见 `tests/department-notice-scan.spec.ts`。旧 30 单 58 条委派备份的三轮扫描 1,736 / 1,742 / 1,690 ms 降为 145 / 1 / 0 ms，解码委派记录由每轮 315 次降为 25 / 0 / 0。相同备份的受控列表重放只读 SQLite，以进程内函数替代 IPC 传输，假定组织就绪，不读组织目录。耗时 92.8 / 25.9 / 20.8 ms，每轮 1 批 4 单、0 调度，项目、事项、附件计数和可追加性与实机摘要相符。见 `sweep.log`、`compare-snapshot.mjs` 和 `compare-snapshot.log`。
- 最初专项发现模拟时间未推进及新测试漏登架构目录，修正测试时钟和文档后复测。独立复核发现历史问答旁路、旧卡片撤销托管后重新授权风险，修正并复核。首轮全检 `qualified/full.log` 常规通过 2,276、跳过 79，RSI 通过 266、失败 4，涉及隔离宿主启动两次、关闭一次和快照未完成。与文件交接等专项并行，时间重合不足以证明因果。文件交接为程序生成的 125 个测试文件、602,658,510 字节，使用隔离本机进程，301.2 秒通过。Jarvis 专项 771 通过、28 跳过，原生专项 27 通过。第二轮 `serial/full.log` 常规 2,275 通过、79 跳过，wrongRepair 超过 10 秒限制，RSI 未启动。各轮保留同一门槛。
- 初次只读探测误把运行中预写的崩溃恢复意图当成必须清零的标记。改为核实运行期同代意图和已就绪的进程，停止后才验证清理完成。同步核验历史后健康请求曾出现 ECONNRESET。探测进程改用新 HTTP 连接，原 1.5 秒时限保持。真实双采样、独立实例双启动、正常退出、注入关闭失败后的同代重试、隔离换版及复查见 `probe3.log`、`isolated.log`、`clean-cycle.log`、`retry-cycle.log`、`rehearsal-final.log`。

- 第三轮在同一候选树 `8c3271c0a22d075d250974c78544621c900d2554` 用相同 Node 24.24.0、DSH、原套件和时限，Vitest 限单进程并发，独立执行 `pnpm check`，07:06:55 UTC 退出 0。常规 2,276 通过、79 跳过，RSI 270 通过、0 跳过，三个开发目录检查通过。27 个产物与专项使用的构建相同。原 2 个桥接断言不在本轮专项内，未宣称修复。见 `solo/full.log`、`serial-evidence.json`、`source-review.md` 和 `release-review.md`。
- 两次正式预检一致，旧宿主 26571 和集团 28093 正常停止，无强杀。按计划 72ab3370 校验离线副本 53 个关键文件、49 个 SQLite 库。切换后新宿主 23747 首次健康探测超时，实际集团第 0 代恢复时清理原生后台任务及子会话超时，未启动业务。控制器包裹了错误前缀，磁盘中是上代 1 已停妥的原始标记。独立复查后由 `recover-start.mjs` 核对完整单一错误、旧代标记与备份一致、新宿主无新增集团业务、会话与设置、原启动意图、无在途工作和正式恢复标识，调用原生启动接口一次。07:13:43 UTC 双采样核实新集团 25406 就绪，无待清理。未自动回退或重派工单。首轮探测、重试与复核分别见 `apply.err`、`after1.err`、`inspect-retry.log`、`recovered.log`、`roll/released-72ab*.json`。
- 本机 Chrome 用同一点击前标记到天天积分标签显示计时，三次 1,731 / 1,677 / 2,903 ms，中位数 1,731 ms。每次 1 个成功列表请求，显示后再等 11 秒无重复、无页面错误。请求可能在点击前即从侧栏发起，计时与单个请求耗时不同。相同列表直接请求 19,970 → 1,239 ms，后续另测 766 ms。项目、事项、组织目录、附件计数及可追加状态的摘要相同；9 项静态资源、13 组织和修订 148、30 张工单、58 条委派、76 条对话、1,171 条会话记录、模型及两张工单的原有状态保持。实看前序和续办、历史报错来源、Router 编辑器 GPT 选择和保存并下发入口，未提交新业务。见 `post-1797923611/` 八项通过、`first-2.log`、`first-3.log`、`latency-after.log` 和 `post-review.md`。
- 仍有限制。无在途工单时，复测后连续 12 秒集团 CPU 时间增加约 11 秒，宿主也有较高占用。第三轮 Chrome 的单个列表请求仍耗时 4.212 秒。组织设置读取仍可能较慢，首轮启动未自动恢复。下一轮独立采样进程热点、组织详情读取与原生会话清理各段耗时，保留原授权、原时限和停机保护。一次换版不证明长期稳定性。

#### 组织列表在执行设置返回前显示旧 Worker 模型（2026-12-22 07:38 UTC，已复现，未修复）

- 本机 4318 实装树 `8c3271c0`，Chrome 从工作台打开组织架构，选择列表视图。点击后 633 ms 出现 13 行，集团中枢与 TTJF 六个部门显示 DeepSeek-V4.1-Flash。到 30,876 ms 七行改为 GPT-6.3-Astra，错误显示持续 30,243 ms。所有大脑名称对应的模型保持不变，13 个 Router 从未同步更新为配置值。
- 前后只读比对组织修订 148、各引擎设置版本和模型标识一致。集团设置版本 18，Worker 与 Router 均已配 GPT。新 Worker 按 `src/app/sessions.ts` 的 executor.model 初始化。本轮没有发起推理或派单，不能据此推断既有会话用哪个模型。
- `jarvis/public/composition.js` 的 refreshService 先渲染拓扑，effectiveWorkerModel 在缺执行值时取初始化值或大脑模型。拓扑请求 20 ms，完整设置请求 30,552 ms。`jarvis/process-runtime/control.mjs` 的 get 分四批读取各组织执行设置和能力目录，统一返回。未测量每个子步骤的耗时。
- 验收应覆盖列表、拓扑和配置摘要初次打开、刷新、读取失败及空模型。执行值未确认时明确显示读取中或未同步，保留真实未配置状态。当前组织的模型应能独立显示，验证其余组织读取不阻塞、无额外业务启动和设置写回。仍需修复和实测。检查脚本、前后截图及采样见本机 `.artifacts/context-repair/model-inspect/`。

#### 2026-12-22 UTC　组织页初始值误显

实装 8c3271c0 的组织列表先展示初始化 Worker，30,243 ms 后集团和 TTJF 六行才纠正。核对全程显示、完整设置与权限、独立更新和错误处理。原始对照在本机 .artifacts/context-repair/model-inspect。

**2026-12-22 UTC 本机换版复验**　原配置用于初始化，前端读取执行设置前将其当成当前 Worker 展示，纠正又受全部组织和目录加载影响。树 `290bf9186b0af629583c0f540be75a2066859230` 逐组织校验原设置、先发送已确认的模型与并发。未读取时显示「读取中…」，读取失败显示「未同步」，空值和未初始化分别标识。保留旧 JSON、原管理读取和完整配置到达前的编辑保护。代码及测试由开发助手实施，独立源码与放行复审见本机 `.artifacts/context-repair/publish5/{source-review,release-review}.md`。下列证据均在该 publish5 目录，个人数据不入库。

- 同版 Node 24.24.0 的 `pnpm check` 退出 0，常规 2279 项通过、79 跳过，RSI 270 通过。组织加载等专项 77、原生专项 27、换版安全测试 5 均通过，各组有重叠。Jarvis 806 项首轮 777 通过、28 跳过、交接超时 1，单项重试仍失败。原版对照、候选单跑及完整重跑中交接均通过，完整重跑 778 通过、28 跳过，保留原时限，波动根因未确定。首次隔离 Chrome 未捕获中间状态，退出时进程未停妥，后续确认停妥。第二个隔离实例受控延迟，验证 13 行初始占位、最终模型和并发及正常退出。两次隔离换版、正常和注入关闭失败后重试的演练均通过。
- 操作者以 Node 22.23.5 执行 `roll/roll.mjs`，计划 `1a897e91…`。双预检空闲，旧版正常排空，离线备份核对 56 个文件、49 个 SQLite 库。首次 apply 在换链启动后健康探测 1613 ms 超时，首次 after 确认集团第 0 代旧会话清理超时，均退出 1。经 inspect-retry 核对同代、备份和无在途工作，显式调用一次 retry-root，10:41:32 UTC 成功，after-recovery 于 10:41:58 独立复验成功。26 个资源仅 composition.js 与 identity.js 变化。76 轮对话、1171 条记录、30 张工单、58 条委派及 12 个下级原运行意图一致。未回退、未重派。
- 4318 原始 Chrome 对照在 `../model-inspect/run1.log`，点击至显示正确 30,876 ms，633 ms 首帧起七行曾误显。换版后 live1 未捕获网络完成事件，live2 记录 ERR_ABORTED，均观察到正确显示且未误显，保留失败，不计入完整验收。live3 验证脚本漏载期望值，未计入。修正脚本后使用 Chrome 直接请求，限制同源只读并保留网络完成、完整设置、配置按钮、每次 DOM 变更和页面错误断言。live4–6 均退出 0，各一次完整请求，浏览器报告各收齐 93,763 字节正文。原对照启用了请求拦截，新三轮未启用，两者均从工作台点击进入组织列表计时。结果仅代表本机采样，拦截期间的中止原因未证实。

| Chrome 轮次 | 首帧 ms | TTJF 研发管理部确认 ms | 全部 13 行确认 ms | 完整响应结束 ms | 已核实配置按钮可用 ms | 误显与页面报错 |
|---|---:|---:|---:|---:|---:|---|
| live4 | 398 | 4285 | 4945 | 4981 | 5231 | 0 |
| live5 | 405 | 4301 | 4873 | 4884 | 5212 | 0 |
| live6 | 482 | 4609 | 4947 | 4956 | 5245 | 0 |

由 `verify-ui-direct.mjs` 采样，截图保留集团初始、最终及 TTJF 研发管理部最终卡片。post-ui 复核原设置和版本前后逐字节一致，集团 ready，12 个下级停止。未写入模型、未发起推理、未验收天天积分业务功能。外部脚本用于观察及授权换版，不随产品执行，不计作自主改进。旧版和已核备份保留，未做整库还原及逐附件核验。

#### #31　原单取件与验收，2026-12-23 UTC

- Worker 换代后旧投递已被原生宿主确认，新接手者实际没读。按当前指派派生原生投递标识，保留原求助号，待启动状态不消耗上级答复。回归见 `worker-help-native-binding.test.mjs`、`worker-help.spec.ts`。
- 无实物即可确认补件的问题由接收方取件回执、实际来源和本地文件共同核实。复验见 `worker-first-flow.spec.ts`。新答复到达部门与 Worker 实读分别记录。
- 独立复核重现纯管理节点冒充执行者、作业尚未退出就接受、重启后证明消失，回归见 `worker-business-review.spec.ts`。同一句摘要分别交回失败、阻塞和放弃时，修复前 3 例误放行，修复后拒绝，见 `worker-local-review.spec.ts`。核查当前与历史报告的原始提交状态，不能借用失败指派。普通正文引用 RSI 日志不改变派工路径。
- 计量反例含缺账、重试、提前计时和错作业。详见[验证记录](../delegation-efficiency/verification-results.md#worker-first-31)。本地测试不关闭线上问题。

#### #31 实现独立复审，2026-12-23 UTC，开放

以 `40ef4455c53b` 加本地开发改动为基线。[九项复现、源码与关闭条件](../delegation-efficiency/worker-first-implementation-review.md)分别涉及错误路径送验、对话误关单、旧报告复活、批量下发丢标准、未读即停止、更新线索误停、重复补件、补件目录及实验条件。主审与独立评审已复核，修复负责人和复验版本待定。现有通过用例不关闭以上问题。

#### #31 九项修复的本地复验，2026-12-23 UTC

本轮主会话负责整合，三组子任务分别修复作业核验、补件、实验计量。另由三组未参与对应实现的子 Agent 复核。首次发现及修复中的追加反例均保留，见[实现复审](../delegation-efficiency/worker-first-implementation-review.md)与[复验记录](../delegation-efficiency/verification-results.md#review-fixes-31)。新增长期回归覆盖错环境、旧证据、非目标计划、部分成功与乱序、生产条件不同、修订期间保留、答复未读、真实取回增量及版本化计量。实单、部署与计费效果仍开放。

**#31 4318 发布复核，2026-12-23 UTC。** 保留原生取件校验和邻件拒读检查。额外宿主专项在规范目录下 52 项通过。现场对照启停意图、软链、历史摘要和浏览器显示，原生夹具的 macOS 路径别名仍待修复。见[发布记录](../delegation-efficiency/verification-results.md#release-4318-31)。

**4318 消息回执与重复询问，2026-12-23 UTC。** 旧版重试漏带取消标记，流事件冲突可能掩盖真实错误，部门就绪消息遗漏模型失败登记。前端、真实适配器、Router、SQLite 恢复及原生传输均有回归检查。保留丢失确认、撤销、提交编号不符和末轮中止的反例。宿主适配器专项需要指定受影响的 DSH 安装包，未在远程 CI 验证。见[排查与复验](../delegation-efficiency/verification-results.md#stream-4318)。

**组织休眠图标，2026-12-23 UTC。** 休眠原先与停止共用灰点，轮询写入整段文字还会删除图标。改用独立显示状态，单独更新文字。新增 jarvis/org-workbench.test.mjs 回归，覆盖休眠、启动、运行、手停、清理失败和普通停止。隔离树缺少已构建的网关导致首次路由测试无法加载，pnpm build 后重跑 node --test --test-concurrency=2 jarvis/org-workbench.test.mjs jarvis/composition{,-routing,-settings,-runtime}.test.mjs jarvis/organization-loading.test.mjs，144 项通过。Chrome 首次测试对带片段的本地拦截地址匹配失败，修正测试拦截后复验正常。证据见 .artifacts/org-sleep-icon/ 下的 node2.log、visual2.log、rail.png、badge.png 和 demo.png。

## 2026-12-23 · 授权过期与撤单回执

- [变更监听与启动保护](../adr/0003-worker-operation-permits.md)覆盖撤权发生在资料检查后、进程创建前的竞态。保留逐次路径的原始断言。新增四个 Node 测试套件并接入 scripts/rsi-gate.mjs，覆盖授权、变更、撤单和强退。运行 pnpm test:operation-permits 单独核对本机 DSH 的独立进程、真实命令输出和启动延迟，历史性能失败同样保留在[验证记录](../delegation-efficiency/operation-permits.md)。
- 回执持续失败时，重试与原网关领取可能在同一轮重复发送撤单。tests/gateway.spec.ts 先复现首次期望 1 次、实际 2 次，随后让同一轮的领取复用重试状态，检查每轮调用次数、工单拦截和恢复后只提交一次。
- [应用凭据](../delegation-efficiency/application-model-credentials.md)目前只有设计准入条件，未建立自动检查，不得将模拟结果写为真实模型通过。

**2026-12-23 [项目测试密钥](../delegation-efficiency/project-model-test-results.md)，发布前记录。** 冻结付费核验项，拒绝普通浏览器证据替代。覆盖关闭、过期、费用恢复、撤销、项目回收和重启续办。自动化入口 pnpm test:model-verification 和 pnpm test:model-verification:native，固定 Node 专项纳入 RSI 门禁。

**2026-12-24 UTC，[4318 本机更新](../delegation-efficiency/project-model-test-results.md#local-4318)。** 本次首轮网页已就绪但集团对话不可用。复核须覆盖集团 `canChat`、各组织进程及启动意图、首次健康检查耗时、未回报指派的自动恢复和历史命令不重放。隔离实测 18 秒清理及失败保留进程，通过官方重试恢复。记录了自动续办的命令与父子绑定。此次发布脚本仅为本机证据，慢清理及部门先于集团恢复的场景仍需正式回归。

## 2026-12-24 UTC · 全局凭据的错误归属和回显

- 首次试验中隔离的命令提供方与外层不同。按真实作用域绑定执行器，只在最终进程创建处提供命名环境变量，普通命令、探测、并发、停止和重新准入保留原检查。
- 复审发现 JSON 数字和字段名、多行和跨页报告有漏检，固定提示、原生读取包装和阻止反馈会误拦。对原始聊天保留全文，仅在检查副本识别固定结构。文件读取按路径、行号重组，保留单页并去除重叠的相同行。轮换和删除后继续核对。独立复审已复核原反例。
- 运行 `pnpm build` 后执行 `pnpm test:credentials`。`scripts/rsi-gate.mjs` 固定纳入目录、API、页面和内容检测测试。实际 DSH、原生工具和进程联动另有专项。旧桥的两项失败在改动前已独立复现，原断言保留。详见[环境、回执及仍有限制](../delegation-efficiency/global-credentials-results.md)。

**2026-12-24 UTC · 本机全局凭据更新**

[本机切换](../delegation-efficiency/global-credentials-4318.md)第一次在停机后检测到在途派工变化，阻止切换。修正发布检查，包含页面外的原生会话、输入、交接和引擎操作。实测变化和 13 种在途情形均被拒绝。启动器内置检查仍待接入，不能据此关闭通用重启问题。

**2026-12-24 UTC · 凭据误拦原对话**

[工作台凭据历史修复](../delegation-efficiency/credential-history-replay.md)处理登记历史中出现过的凭据后，同一对话的干净重试也遭阻止的问题。`pnpm test:credentials` 覆盖活动及已退役值、重叠命中、重复投影、原生重载、两次失败后的原轮次重试和本轮敏感输入。另用 `gateway.test.mjs` 与 `operation-logs.test.mjs` 检查历史替换不能充当真人提交、掩盖后台来源、重复归档或触发工单。

## 2026-12-24 UTC · 4318 已安装版本与主线整合

用户授权将 SuperJarvis 的全部现有改动提交 PR 并合入主线。基线为 `bff3d94`，整合分支保留 PR #29 的 `999287a` 和 `f3ed989`。目标包括工作台、项目与事项、多级委派、按需领取资料、派工权限复用、全局凭据及历史对话恢复。本次操作限于 SuperJarvis 仓库，不改变在办任务和运行实例。

- 在独立工作树按锁文件离线安装。对照已安装源树 `7ece7aac`，执行代码、配置、构建脚本和依赖相同。公开版本更新了文档、脱敏示例、末尾空行与本机状态忽略项。独立复审核对版本关系和公开范围。原始记录保留在本机忽略目录，登录状态、凭据和值班日志均不随提交分发。
- 以 Node 24.24.0、pnpm 11.7.0 和 DSH 0.2.1-rc.5 构建并用 `npm pack --ignore-scripts` 打包。两个包各 185 个文件，执行文件逐字节相同。声明文件的字面量成员顺序、由此产生的文件名与引用有差异。安装包 SHA-256 为 `f798a17859282e4faec5d9ffb8dfdd671d7c03f3b29c96af1193f14553c496d4`，本次独立构建为 `fd7d187e13215a2851ad35f9156052dfca666b5810e5ff50d1ae9f1fa7c597a7`。
- [安装前完整检查及回放证据](../delegation-efficiency/credential-history-replay.md)记录同版执行代码的全检。公开工作树另跑文档、类文档及模型验证 11 项，工单界面 31 项，`pnpm test:credentials` 19 + 3 项，原生 DSH 委派、会话角色、撤销和重试 6 项，均通过。隔离测试未使用用户凭据发起外部模型请求。
- 单独执行 `node --test --test-concurrency=1 jarvis/process-runtime/dsh-bridge.test.mjs`，主线 21/24、候选 23/25，均退出 1。两者共同失败的是旧桥中 Router 和 Worker 回调、完成回执后撤权两项。主线另有一项实例命名空间失败。原断言和检查命令均保留。现行原生路径专项的通过不能消除旧桥失败。
- 本机 `.artifacts/credential-merge-20261224/` 下保留基线与候选日志、文件比对和完整检查记录。合入时再核对远端主线可达性与目录树。用户原会话的后续实际验收仍需单独确认，仓库操作不代替验收。

## 2026-12-24 UTC · 复核恢复闭环、多级 `note` 协议与三路 CPU 性能优化

- **P0｜`ResultReview` 漏调工具实时/重启冷恢复与统一报告时序门禁**：修复 `RouterTurn` + `RouterRecovery` 在正常 `completed` 轮次漏调 `orchestrator_result_review` 时被 `omissionsOnly` 与 `INTERRUPTED` 双重截断导致工单永久沉默挂起的问题；补齐重启冷恢复（`idle`、非 `idle`、`turn/start` 与 `next-step` 消费切点、`error/UNKNOWN` 重试失败）；允许含未消费 `note` 的有效复核卡进入自动重试（同时死守 `ResultReviews.resolve()` 未消费输入禁止 `accept` 门禁）；覆盖已回答 `blocked` 工单复核恢复；统一 `ResultReviews.stage()` / `resolve()` 与 `RouterRecovery` 的 `report.at <= review.at` 一致性校验。
- **P1｜独立 `operation: 'note'` 委派协议与休眠子部门抖动治理**：新增独立 `operation: 'note'` 委派协议（旧版接收端直接 fail-closed 拒绝，绝不降级为普通 `append` Trigger；子级终态保留 `undelivered` 不吞 `note`）；收紧 `waitingForReview()` 仅对已证实终态子级停掉周期性跨进程 `query`（未结束 `failed` 与 `blocked`/`attention` 保持查询）；`manager.mjs` 经统一 `#managementOwner()` 淘汰已退出管理进程并合理复用 15s 空闲回收；`control.mjs` `executionView()` 对可信空闲休眠实例走离线只读校验。
- **P2 & B 线｜运行日志大库扫描优化、WAL 限额与严格 fail-closed 报错口径**：`sources.mjs` 将托管大库变更检测前移至 SQLite 私有只读内存逐字节比较（超限/UTF-16 回退 Zstd 无损全量比对，100% 捕获等长单字节原地修改），批量核对 `snapshots`；`store.mjs` 升级 `entries_tool_steps` 消除 `USE TEMP B-TREE FOR ORDER BY`，启用 `journal_size_limit=16MB` + 非阻塞 `PASSIVE` checkpoint，兼容 6,221 条旧 `snapshots` 平滑升级，`confirmedClosures()` 严格 fail-closed 核验同轮所有工具与独立终态快照；`index.mjs` 修复单事件短页停滞与后台 `2s → 8s` 自适应刷新；`redact.mjs` 补齐命令分段隔离与引号参数脱敏。
- **A 线 & C 线｜委派存储零无效覆写、按 Key 增量缓存与宿主代理/目录缓存**：`Store.setIfChanged()` 完整 JSON 比对跳过无变化覆写，经 TEMP Trigger + `PRAGMA data_version` 按 Key 维护全部历史已完成绑定 `this.idle` 缓存（含带 `handoff`/`replacement` 与父 `ticket` 版本校验）；等待人工答复期采用 `3_000ms` 内存温和退避（`configure()` / `targetGrants` / `deliver()` / `stop()` / `retry()` 立即清空），发 `answer` 前核对最新子级问题 ID 防止过期 `conflict` 死锁；`delegation-ingress.ts` 缓存解码后 `Incoming`；`organization-gateway.mjs` 实现空轮询 0 次 SQLite 写入与自适应退避；`runtime.mjs` + `index.mjs` 为 `modelCatalog()` 增加 10s 有限在途合并窗、15s 正缓存与 `catalogEpoch` 主动失效。
- **验证与独立对抗复验**：`pnpm typecheck && pnpm build` 全通过；构后 `vitest`（含 144/144 委派与竞态、结果复核恢复、路由轮次、自主闭环、文档/类文档校验）及 `node:test`（295/295，含 `operation-logs` 114/114、`runtime` 25/25、`manager`/`control`/`gateway`/`organization-gateway`）全绿；P0+P1 与性能优化 A、B+C 均经独立只读对抗评审复验正式给出 `GO`（0 Blocker / 0 Major），并已平滑部署至本机 4318 实测生效（集群稳态总 CPU 降约 75%、WAL 稳定封顶 16 MB、403/模型目录刷屏停止、既有阻塞工单自动恢复并正常挂出等待答复）。

## 2026-12-26 · Wave 6（U-12）组织变更与删除

- 同一用户消息重复调用或重试回复都不能确认删除。日常会话从原始用户消息取身份，清空会话时销毁确认记录。删除前再次核对层级、版本及双方停止状态。新增 `jarvis/dsh/org-management-tools.test.mjs`，与 `jarvis/dsh/tool-catalog.test.mjs` 一起加入 `scripts/rsi-gate.mjs` 必跑清单。安装环境的跨轮调用另见 `jarvis/dsh/lifecycle-native.test.mjs`。
- 当集团在等待设置时，修改运行设置可能引发自动重启。禁止在对话中通过这条路径重启集团。复制时禁止用仓库替换改写准备命令，保存须重新核对原复制计划。覆盖版本冲突、部分失败、超过一页的提示词记录、等待中的工具权限、关闭开关和后台隔离。
- 旧项目测试把待答问题当作等待验收，原提交已单独复现。保留交付验收检查，独立验证待答问题保留问题编号和回复要求，后台不能把两者改成已完成。仅在系统拒绝监听端口时改用配对数据流，仍经过原 HTTP 解析、登录和请求校验。

### U-12 首次独立评审后的回归范围（历史）

- **P1-01 至 03**　删除确认按对话和部门只保留最新一次。重新请求会使尚在复查的旧确认也失效。检查签发轮次原始回复已完成且非空。失败回复重新生成后仍不能激活旧确认。重新生成只提供组织查询，调用前再次拦截写入和启停。日常提示词在准备完成及保存前检查取消。覆盖原生会话、工具列表、重试和中断。
- **P1-04 至 07、P2-01**　已休眠部门仍执行手动停止，重开后核实不能自动唤醒。读取运行状态前同时取得组织资料及其版本，避免把新版本号配给旧职责。当时对复制预览、调用者传入的版本、分派与规则的保存顺序和冲突后续办的检查仍有遗漏，见下文。
- **P1-08、09、P2-02、04、05、07**　按页读取真实历史，修改段落时沿用原来的内置版本。无变化不保存，内置技能不可移除。集团命名按日常名称校验并同步页面，保留未保存草稿对应的旧版本。按本轮权限展示可用操作，缺少正文的待答问题保留默认提示。
- **P2-09**　移除已经失效的临时日志引用。检查入口为 `jarvis/dsh/org-management-tools.test.mjs`、`runtime.test.mjs`、`tool-catalog.test.mjs`、`lifecycle-native.test.mjs`、`prompts.test.mjs`、`projects-matters-runtime.test.mjs` 和 `jarvis/prompts-ui.test.mjs`。本地结果与独立复验分开记录，详见[验收标准](acceptance-criteria.md)。

### U-12 第二次独立评审后的防复发检查（历史）

第二次独立评审确认 P1-02、03、04、08、09 已修复。当时有五项问题待复验。主要检查入口为 `jarvis/dsh/org-management-tools.test.mjs`，对话记录及工具调用另查 `jarvis/dsh/runtime.test.mjs` 和 `jarvis/dsh/lifecycle-native.test.mjs`。

- **P1-01、P2-14**　旧用例多次使用已失效的确认码，无法证明每种拒绝原因。每项检查改用独立的新码，分别测试同轮、跨对话、错名、过期、插入其他用户消息和只有内部指令的回复。核对真实对话中已完成的原始回复确有可见文字，且确认紧接该轮。后台通知不算用户消息。
- **P1-05、06、P2-12**　省略版本时可能覆盖其他窗口的修改，省略复制摘要时可能多复制部门。缺少必需参数必须在写入前拒绝。分别核对组织、集团助手、两类提示词、任务设置及工具权限的版本。复制前同时比较预览版本与摘要。集团助手名称保存冲突后，结果须明确列出未改的并发数。
- **P1-07**　原 `Settings.save` 按分项检查版本，单独核对规则版本无法发现管理页刚改过模式。组织进程还要核对原设置历史的总版本 `settings-revision`。首次使用查看时的总版本，后续只接受上一次保存返回的版本。覆盖开启自动分派前规则失败、规则保存后取消，以及分派设置保存后另一窗口改为自动导致规则保存冲突。开启自动分派先存规则，其他情况先存分派设置，再处理执行设置。工具权限使用自己的版本。
- **P1-10、P2-01**　只看直属上级会漏掉整支迁移。逐项比较完整上级路径，目标不在原位置或上级启动失败时不得启动后代。操作失败后更新组织和运行状态，覆盖 409、503 和重新查询失败。
- **P2-09**　[验收标准](acceptance-criteria.md)记录历史数据、现行标准和本地检查，[能力矩阵](capability-matrix.md)单列证据上限。第二次评审当时未通过。

### U-12 第三次独立评审后的防复发检查（历史）

第三次独立评审确认上轮五项复现通过。当时新增六项问题和两项补充检查。第四次评审结论见下文。

- **P1-01**　`jarvis/dsh/runtime.test.mjs` 分别提交只有未写完的操作标记、引用中的标记、不可见字符、混合指令的回复。核对下一条消息不能使用原确认码，部门仍存在。
- **P1-05、P2-09**　`jarvis/process-runtime/organization-copy.test.mjs` 在复制时改动源技能文件并随即恢复。目标临时目录仍须重算摘要，不一致时拒绝提交并清理，允许重新预览后复制。对话复制还要检查预览给出的三个必填字段，避免缺少请求编号时自行生成。
- **P1-06**　`jarvis/dsh/org-management-tools.test.mjs` 在新建后抢先保存提示词，核对部门创建成功、初始提示词保存冲突、管理页的第 1 版保留。并发数修改排队期间另存组织资料或取消请求，核对出队后不会发送该修改。
- **P1-07、P1-11、P2-12**　已在自动分派时，把无效模型和新规则一起提交，规则必须不变。利用真实设置保存，在检查模型期间插入其他设置改动或取消，核对本次设置和历史均未写入。运行和停止两种状态都要验证取消传递。`tests/settings.spec.ts` 另在保存后通知会话期间插入后续写入，核对返回的是本次提交的版本，不能将已保存的内容误报为冲突。相同设置重复保存也要保留当时的版本。
- **P1-10**　在整组启动途中停止先前已运行的上级，另测上级等待设置、等待清理或运行记录缺失。原先跳过该上级不能证明它仍在运行，遇到这些情况不得启动其下级。

### U-12 第四次独立评审后的防复发检查

第四次独立评审确认复制技能文件核对和新部门初始提示词冲突保护两项通过。以下修复待独立复验。

- **P1-01**　`jarvis/dsh/runtime.test.mjs` 在结束标记后紧跟不可见字符，验证后面的隐藏文字不能被当作删除说明。单独验证分隔线、引用、未写完的指令，以及真正结束标记后的可见说明。
- **P1-06B**　`jarvis/dsh/org-management-tools.test.mjs` 分别验证只改并发数、同时改资料、另带组织版本、排队时版本变化和保存后管理页更新资料。核对返回的组织版本与执行设置版本，禁止用其中一个替代另一个。
- **P1-07、P2-12**　在真实设置写入后让 `sessions.delivery()` 抛错，另测规则和并发数保存后丢失答复。查验总版本、分项版本及按原设置规则处理后的值，区分已保存、没有变化、无法确认。另一个窗口抢先保存时不沿用它的版本继续写入。
- **P1-10**　在下级模型校验期间停止上级，`scoped-save.test.mjs` 与组织工具专项均验证没有调用下级启动。整组启动还会在清理结束后再次核对。
- **P1-11**　`jarvis/process-runtime/{scoped-save,organization-copy}.test.mjs` 分别在模型检查、复制查询上级、停止管理进程、准备启动时取消，核对取消原因、磁盘内容和未产生的提交。权限申请已保存后再次检查模型时取消，当前操作不得再改权限，原申请能按原有流程恢复。
- **P2-16**　`jarvis/process-runtime/native-transport.test.mjs` 验证上传结束、请求执行中和答复传递中收到取消的情况。普通进程通信与原生通信共用 `NativeWire`，结束后的取消记录应为空。

## 2026-12-27 · 普通事项验收与并行追加

- 基线 `f5b96a5f` 上新增用例先复现普通事项与混合批次无法通过评审、追加唤醒已结束部门及拒收后持续查询。业务测试首轮失败 2 项，并行测试首轮失败 6 项。证据在本地 `.artifacts/wave9/baseline-business.log` 和 `.artifacts/wave9-parallel-base82.log`。
- 仅显式计划查询自动实测。无计划时保留原评审、交办时的要求版本和生产实测，等待用户明确确认。旧测试中缺少计划的情况是用来拒绝自报的自动结论，断言全部保留。补测计划损坏、配置读取失败、缺少实测、混合批次与同一任务改版不能移除计划。复查发现失败后旧报告能重放，先在 `retire-repro.log` 复现，再验证旧报告作废且新报告可重新提交。
- 并行追加只跳过已核实结束且另有接收方的部门。只有同一条追加确实被其他部门处理，才能忽略结束时的冲突。保留拒收原记录，追踪拒收当时的状态。原先要求向已结束部门追加的断言改为零次调用，停止仍发给所有部门。两处检查历史投递矛盾的用例先在部门工作时追加，再结束并恢复，保留原检查。受控时钟下 15 次间隔 250 毫秒的检查仅查询工作中的部门 4 次。汇总复核能读到原话。
- 本地 Node 24.24.0 类型检查与构建通过。Vitest 36 个文件 713 项全过。Node 24 个文件共 577 项，570 项通过、5 项失败、2 项超时取消。事项验收 16 项、模型进程 1 项和中文文案 30 项均通过。单独复跑不重复计数。结果和命令见本地 `.artifacts/wave9/verification.txt`。
- 同一依赖和环境下，从 `f5b96a5f` 单独导出并构建，复现全部 7 项未通过的测试。委派工具与评审内容解析各 2 项失败。本机拒绝监听导致 HTTP 1 项失败、套接字 2 项超时。成对数据流和进程管道补测 3 项通过，仍需在允许监听的环境按原方式复验。后续单独处理原有委派测试问题，并在获授权的真实环境验证交付与负载。本轮未提交或发布。

### 2026-12-27 · 复审补测

- 首次自动计划按事项和要求版本保留，覆盖换任务、旧格式交办、首次追加、历史截断、重启和中间版本缺计划后恢复。用不可打开的测试数据库验证模型检查启动失败仅阻止对应项目。首次复现见本地 `.artifacts/wave9-review/` 下的 `matters-before.log`、`successor-before.log` 和 `model-init-repro.log`。
- 两个 SQLite 数据库同步时复现了同一编号内容改变导致后续通知读不到的问题，见 `cursor-before.log`。更正使用新编号，原文和行号保持不变。测试覆盖重复同步、会话切换、正式报告与通知矛盾、未部署、非生产和批量事项混用证据。
- 追加请求在发出前记录尝试。只认首次直接回复中的结束证明，其他部门仍在处理时暂不报错。断线、旧记录、全部拒收、在办部门拒收、答复失败和停止核对均有反例。修复前见 `parallel-before.log` 和 `parallel-missing-before.log`，修复后并行专项 92 项全部通过。
- Node 24.24.0 类型检查和构建通过。扩大回归中 Vitest 36 个文件 722 项全过，Node 24 个文件 601 项中 596 项通过、5 项失败，无取消或跳过。对照原始版本，委派工具范围 2 项、委派报告解析 2 项、拒绝监听本地端口 1 项均可复现。成对数据流补测 HTTP 通过，不替代原测试。各轮单独计数，命令和最终补测见本地 `.artifacts/wave9-review/verification.txt`。待单独处理原有委派失败并在允许监听的环境复验，尚未发布。
- 最后加入旧格式续办反例，修复前未提供要求版本也可送验。修复后重新构建，受影响的 Node 测试 15 个文件 526 项全部通过，Vitest 6 个文件 117 项全部通过。另验首次追加、原有旧任务、双库与启动失败等 6 项均通过。

### 2026-12-27 · 返工复测与旧报告升级

- 待验收、已验收两种返工在移除计划后均曾错误放行。返工现在继承自动检查要求，按新版本重新核对计划，拒绝沿用旧任务或证据。新增用例修复前 1 项通过、2 项失败，修复后 3 项通过。新任务另验缺计划、缺实测、旧记录与全新实测。
- 已送达的单项及批量自动报告仅增加相同正式原文时保持原事件和读取位置，真实变更另发更正。专项修复前 9 项通过、2 项失败，修复后 11 项全过。
- 本地 Node 24.24.0 类型检查及构建通过，Vitest 6 个文件 120 项和 Node 6 个文件 257 项均通过。独立只读复查未发现阻塞项。原始记录见本地 `.artifacts/wave9-rework/`。本轮未复跑上轮已确认的基线失败项，未部署。

## 2026-12-27 Wave 12 编排缺陷

本轮开发者负责修复，独立复审核对实现、反例和测试。基线为 `2c6aed3`，复验范围见[验收记录](acceptance-criteria.md)。

- 重启时无法确认命令是否已执行。保留禁止重复执行的检查，用原报告关联的消息、处理中复核和重试记录判断谁仍在处理。上级和通知共用同一判断。复审发现取消但未读的消息、复核期间补充要求和旧问题可能让状态判断失真，分别补了取消、重新复核和失效回答测试。
- 回复生成期间报告可能失效。发送前及写入前向原执行方核对。失效批次作废，其他事件重新生成。消息和事项一起保存，写入失败一起恢复。复审发现消息已保存但确认丢失时可能重复通知其他任务，已添加断言，重启后优先核对已保存消息。四项通知测试已加入持续检查。
- 长报告挡住后续结果，原流程允许再次安排已完成的检查。用固定委派记录逐份构造摘要，在停止旧任务前与保存决定时检查返工理由及证据。覆盖第二份先完成、首份超过五万字符、首次与重试、分页、伪造说明、旧证据、跨轮重复与明确返工。既有整组重试测试还逐个核对实际派发次数。
- 原草稿用例曾要求在管理部门复核时就把失败发给用户。现核对原因为何保留在原报告与处理中复核内。确认丢失后重试成功时，用户不会收到旧失败。确实需要选择版本时，通过原问题通道只通知一次，原因仍传到原任务。
- 基线中，动态路由测试依次等待两次定期检查和一次父级查询。第二次检查已花约 5 秒，超过整项时限。仅在该用例中用测试时钟触发真实检查，保持原 5 秒时限和全部任务绑定、完成与次数断言。独立复审确认没有降低验收条件。

### Wave 12 独立复审后的防复发检查

基线 `2c6aed3` 加本地 Wave 12 变更。由本轮开发者修改、独立复审者核对。复测结果见[追加验收](acceptance-criteria.md)。

- P1 #1　旧问题不代表执行仍能继续。先送达问题，再记录无法继续的失败。检查原问题还在、失败只通知一次、同一阻塞提问不会重复通知。
- P1 #2　待决定和可自动重试分别判断。认证失败、三次尝试均失败时通知，保留原复核证据。换模型后只有实际重新发起的那一轮才继续等待。
- P1 #3　重启前消息已取出但未被读取。根据恢复后的队列和处理状态、发送记录判断。复审补查另一消息尚在排队的场景。核实队列清空、原轮次处理结束且已经空闲，才能释放失效的等待。保留真实在途消息、未知状态和写入失败后重试。
- P1 #4　逐条核实并保留无法核实的失败。复审发现首次导入就缺少关联时仍可能挡住整页，已补测首次导入、关联丢失、执行方离线、读取异常、生成中变化、恢复后的重新核实。原来源缺失时不能借用其他来源的记录。核对同批结果和后续结果各送达一次。
- P1 #5　等待用户重新决定时仍限制替换执行者，但不再隐藏失败。以原任务、执行记录和重试编号确认归属，验证重新授权前不停止或重复执行。
- P2 #1　曾并行完成的目标单独返工后，再安排同一目标须引用最新完成证据和具体原因。直接重派、跨轮、重启、旧证据、重复调用和上次检查失败分别验证。

#### Wave 12 最后五项复验

1. 本地续办失败的复核也可能遇到认证错误。按原执行记录校验证据，最终错误可被记录。旧问题仍需回答，也不允许绕过它重试。见 `result-review-recovery.spec.ts`。
2. 已确认取出但尚未读取的复核消息可能在重启时丢失。检查精确消息、当前报告、两条队列、发送记录和会话状态。失败或受阻的任务恢复通知，等待复核的结果沿用原重试次数和间隔，按取出时的记录区分每次补送。旧确认不能算作新消息已送达。
3. 确认没有正在接收的消息时，立即清理恢复队列中已丢失的记录。其他消息处理完或直接被取消后都能继续。见 `worker-help.spec.ts` 和操作日志关联测试。
4. 同一任务的问题和失败可能同时无法查询。分别保留，核实后只送达仍然有效的内容。检查同批结果、后来新增的结果、重启、已回答的问题、查询抛错与重复状态提示。见 `gateway.spec.ts` 和 `gateway.test.mjs`。
5. 保存来源暂时缺少的任务关联，按会话分批复查。即使没有新事件，重启后也能恢复。验证来源不匹配时拒绝，前 50 条持续不可用时也能处理下一条。见 `organization-gateway.test.mjs`。


## 2026-12-27 · 自升级与自动回滚四轮独立审查及真机演练防复发记录

- **无头 Chrome 预检误拦与 macOS 钥匙串挂起**：真机隔离演练首次触发 `/favicon.ico` 404 误报和独立 `HOME` 下 `Network.setCookie` 卡死钥匙串。永久防线：`self-update-stage.mjs` 仅过滤 `network` 来源的 `/favicon.ico` 404 并输出脱敏错误详情，同时为无头 Chrome 固定追加 `--use-mock-keychain` 与 `--password-store=basic`。
- **观察期过短、验证期写入污染与两阶段解冻（B1/B3/H1）**：初版仅 2 次快速探活且验证期允许写入与组织后台执行，可能在新版启动后 1 秒崩溃或解冻失败时丢数据/重放外发。永久防线：看门狗强制 10 秒连续健康观察（`minSoakMs`）并实行 `verifying → releasing → completed` 两阶段提交；观察期冻结用户写入、独立网关 `pump.tick()`、管理子进程及组织外发执行，本地服务全部就绪后再释放执行权，失败即自动回滚。
- **冷备/还原并发写库、孤立 WAL 与自定义工作目录（B2/H3/H4/H5）**：初版仅检查主 PID、按目录名 `workspaces` 排除且先覆盖主库再验完整性。永久防线：记录子进程真实启动时间，备份/还原全程持有根锁与单组织锁，动态合并 Cordis 配置（先合并再过滤 `disabled`、独立 Gateway 固定 `@external/gateway` 桶）并按 `system-config.json` 精准排除自定义工作目录，拒绝孤立 `-wal`/`-shm`，切链前与还原后均在独立副本跑 `PRAGMA quick_check`，`launch-local.mjs` 与 `macos-control.mjs` 增加未完成恢复日志的预启动拦截。
- **并发任务防抢跑、纯只读体检与多页签防丢草稿（H6/H7/M1–M5/L1–L2）**：`state({ readOnly: true, summaryOnly: true })` 避免轮询触发 `pump.tick()` 并合并并发查询；未确认立即升级先锁排空再体检并由看门狗停机前复核新鲜探针，期间拦住部门启停；前端覆盖事项、项目补充说明、下拉草稿、标签与失败重发保护，新增 `jarvis.sessionEpoch` 防止旧轮询覆盖新 CSRF，并补齐 `failedPhase` 与恢复状态展示。所有防线已纳入 `npm run test:self-update`（317 项）并接入 `package.json` `check` 与 `scripts/rsi-gate.mjs`。

## 2026-12-28 · 效率重构 Wave 1 + Wave 2 十四轮独立复审与防复发记录

本轮开发与 14 轮独立只读对抗复审（Codex `ultra` + Gemini Neon XHigh + Gemini Pro）共同检出并永久闭环以下缺陷类别，全部防线均已固化至 `npm run test:efficiency`（294 项，接入 `scripts/rsi-gate.mjs`）及 `npm run test:self-update`（319 项）：

- **自升级白名单与外置状态目录共享库保护（R1/P0-01）**：初版 `self-update-stage.mjs` 漏列 `jarvis/workspace-hub` 且 `setup-local.mjs` 漏入 `UPDATER_PROTECTED_FILES`；外置 `stateDir` 内嵌套 `SUPERJARVIS_DATA_DIR` 时，旧备份还原可能误删共享 `hub.sqlite` 及任务库。永久防线：补齐白名单、受保护文件与 `scripts/rsi-package.mjs` 同步；`self-update.mjs` 对内外置 `stateDir`/`rootDir` 统一识别并排除共享数据目录（含新旧备份及中断重试日志），补齐外置状态目录逐字节保留测试。
- **回收目录最终删除数据保全与权限恢复防线（P0-R01/P0-R02/P0-03/P0-04/P0-05/P1-11）**：针对旧工作区与工作槽回收路径逐轮关闭了嵌套裸仓库（含无 `config` 裸仓）、忽略目录草稿（如 `.artifacts/draft.ts`）、入队后并发写改、解冻后新增/同名替换、权限恢复 `EIO` 吞错及用户主动收紧权限被误放宽等全部反例。永久防线：`containsGitRepository()` 识别裸仓与已验证干净 Git 子模块；全尺寸 64 KiB 流式 SHA-256 指纹 + 私有 `0o700` `.purge-*`/`.sink-*` 原子隔离 + 内核级只读冻结 + 三态 fail-closed `lsof` 句柄校验 + 替换文件 `linkSync` 排他归位且永不 `unlink` 隔离副本（独立 `trash_sink_entries` 表）+ 自底向上非递归 `rmdirSync`；独立 `trash_frozen_modes` 四态表记录冻结后 `fstat` 纳秒 `ctimeNs`/`mtimeNs` 并二次 FD 复核，旧表保守迁为 `pending`。
- **目录锁安全与路径规则统一（P0-09B/P1-09B-R1/R2/P1-R13-01/P2-R13-01）**：针对 `.sj-writeback.lock` 等锁期间误删普通文件、锁释放/过期回收遇 `EBUSY`/`EPERM`/`EACCES` 永久占锁、损坏 `undone.json` 误报成功及 macOS/Linux 盘符前缀不对称等问题，新增 `withFileLock(..., { directoryOnly: true })`、原子改名释放 + 6 次有限重试 + 精确 `(dirId, ownerFile, ownerId)` `abandonedLocks` 恢复、`.sj-lock-release-<uuid>` 扫描排除与双 PID 安全清理、共享 `verifyUndoneMarker()`（校验类型、真实路径、身份、`interrupted`/`recoveryRequired` 与成员集合），并在写回/撤销/验证三端统一 `relativeParts()` 路径校验。
- **前后端撤销契约、持久化状态机与跨进程快照一致（P1-01/P1-02/P1-03/P1-05/P1-06/P1-08/P1-09/P1-10/P1-12/P1-13/P2-03）**：统一 `canUndoReceipt()` 与引擎显式 `preWrite: true` 证明；`undo()` 实行 `stage: 'reversing' → 'reversed'` 两阶段独立持久化并在归档事务前落盘恢复标记；`SharedTaskStore.#reapExpired()` 独立核验归档行存在再删活动行；`history()` 走单次 `BEGIN DEFERRED` 读快照并跨进程识别 `reversing`/`reversed`；`workspace_slot_owners` 严格隔离多 profile 恢复槽位并提供 `GET /status` + `POST /slots/acknowledge` 产品入口；`identity.js` 与 `workspace-hub-ui.js` 完整透传 `interrupted`/`recoveryRequired`/`conflicts` 并在未确认中断及过期 200 快照下彻底抑制绿标与重复写/撤按钮。
- **Wave 1 运行时边界与并发竞态防线**：修复 `MaterialFetch` 重复拉取破坏 `ready`、`parent-repository-objects` 告警与共享取消传播、`manager.mjs` 停机直查不阻断按需冷唤醒恢复、`shell-recovery` JSONL 刷新竞态与 `EPERM` 显式上报、以及 `setup-local.mjs` YAML 迁移仅限 `dsh-superagent-worker`（实测 605 行真实配置 0 漂移）。

## 2026-12-29 · v2 核心机制零补丁重构防复发登记（73 项门禁 + 26 轮对抗盲审）

- **宿主机路径脱敏与复合中文指令防泄漏（`src/app/project-profile.ts` + `lib/` + 迁移双端同步）**：针对 `合并发布/etc/hosts` 被 `CONDITION_START` 切碎后误命中 `CHECKED_REF`、`app合并发布` 未接入多段分支检查、裸 `分支` / `分支：` 后接禁止模态或“动宾/文件目录名词+宿主机路径”、单字禁止动作（`动|删|写`）、禁止介词 `把`/`将` 配尾随处置动词（`上传/覆盖/泄露/删了/...`）、以及 `绝不` 无动词修饰误伤正例分支等问题，统一 `PROHIBITION_MODAL`/`PROHIBITION_COMMAND`/`PROHIBITION_SEGMENT`、`(?<!合)并`、`HOST_BOUNDARY_ACTION`、`BRANCH_HEAD_INSTRUCTION`、`DISPOSAL_TRAILING_VERB` 与 `SENSITIVE_HOST_TARGET`（含 `TOKEN_CHAR` 与 `start + head.length` 精确切片），并在每次源码修改后强制重编译 `lib/` 及执行运行时与迁移脚本一致性对照（6 文件 `1,073` 项 Vitest 全绿）。
- **原件与禁改约束语法一致性与零静默丢文件防线（`jarvis/store.mjs`）**：针对无逗号对比句（`但是封面.png不能改`）字符类范围排序错误、逗号后 `但` 被未锚定文件名吞并、后置 `<a和b都不能改/都要复用>` 静默丢失首个文件、`files: []` 澄清死锁、未登记中文泛词被 `placedFileList` 兜底误放行、句末 `marks[i + 1]` 空值读取、以及 `prePathLead` 与 `reportedReuse` 漂移导致带主语/无 `没说` 前缀否定反转等缺陷，抽取共享 `reportedStatement`、`preClauseSubject`、`trailingListMiddle` 与 `extractPreVerbalFiles`，并在 `materialSegments` 对句内假言/转述与多文件前置保护/复用统一合拢送检、`directiveHead` 恢复 `marker && index < marker.index` 避免误伤字面文件名（`v2-matter-control` + `v2-host-attested-constraints` 479/479 全绿）。
- **工作区回收跨 Unicode/NFD 误删防线（`jarvis/workspace-hub/workspace-reclaimer.mjs`）**：引入 NFC 大写确定性 `refKey` / `withRefKey(db)` 覆盖全部 6 张表并在 `PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;` 下实测拦截（`v2-workspace-reclaim` 14/14 通过），消除 `COLLATE NOCASE` 对 `café` / `cafe\u0301` / `straße` 等工单号变体的匹配漏网。
- **73 项自动化门禁防退化**：通过 [verify-v2-redesign-gate.mjs](../../scripts/verify-v2-redesign-gate.mjs) 锁定全仓 73 项关键修改与 249 项基线条件标记不扩张、无模拟替代，每次改动后强制全跑。

## 2026-12-30 · 旧版升级程序切换到 v2 时启动检查超时并自动退回

- **现象**：在线 4318（PR #60）从网页升级到 v2（`43e52691`）两次，均在「启动新版本」一步失败并自动退回（`failedPhase: starting`，错误「SuperJarvis 仍在启动中」）。数据由冷备还原，任务保留。
- **根因**：切版由运行中版本的升级程序执行，它用自己的 `startService` 判断新版是否启动成功：25 秒内在 `server.log` 中找到带令牌的登录地址。v2 为防令牌泄露，不再把令牌写进 `server.log`，改走私有通道，旧程序因此一直等不到。打包时的隔离试跑用的是新版自己的启动检查，没有覆盖「旧版升级程序 + 新版本」这个组合。
- **永久防线**：打包时改用运行中版本自己的 `startService` 启动隔离副本（`startWithRunningUpdater`，加载前核对版本目录和完整性），与正式切版的调用方式一致。启动不了时默认拒绝登记（`RUNNING_UPDATER_INCOMPATIBLE`）；显式加 `--allow-updater-bootstrap` 才登记，并标记 `requiresUpdaterBootstrap`，之后只能在终端用新版的 `scripts/self-update-control.mjs apply` 切换。新版网页对带此标记的版本不显示升级按钮，服务端返回 409 `SELF_UPDATE_NEEDS_BOOTSTRAP`；同一提交更早的登记记录不能覆盖这个标记。
- **回归测试**：`jarvis/dsh/self-update.test.mjs`（运行中版本启动成功、超时、缺少导出、语法错误、代码被改、链接指向版本目录外、链接目标缺失，以及重复登记时保留标记）、`jarvis/dsh/self-update-api.test.mjs`（网页切换返回 409，不创建切换任务）、`jarvis/self-update-ui.test.mjs`（隐藏按钮并说明原因）。Gemini Pro 独立只读复查两轮：第一轮 3 项 P1，修复后第二轮通过（0 P0 / 0 P1）。

## 2026-12-30 · v2 首次切换 4318 集团启动失败与兼容预检防线

- **现象**：在线 4318（PR #60）经终端切换至 v2（PR #61 + PR #62）时，新进程启动通过但 `verifying` 阶段自动退回 PR #60，界面与更新状态只显示泛化错误「集团启动失败，请检查运行日志。」，丢失 `root` 实际阻塞原因。
- **隔离复现与四项根因**：基于 4318 实时快照及备份 `backup-6b8f02aa` 在隔离副本 `4391`（`.artifacts/jarvis-rpr/home`，独立 `SUPERJARVIS_DATA_DIR`）完整复现，定位四类根因并全部闭环修复（不删规则、不改弱校验）：
  1. `src/app/skill-files.ts`：`readCard` / `validateReferencePath` 原仅允许单层 `references/<file>.md`，拦截了历史工作区技能卡中安全的嵌套引用（如 `references/methods/pstack/skills/...`）。已改为对已打包卡保持单层限制，对工作区本地卡放行安全的 `references/.../*.md` 嵌套路径并逐级核查目录无符号链接逃逸与硬链接唯一性。
  2. `src/app/prompts.ts`：`scopedSkills` 按映射后规范名过滤历史技能别名（如 `sj-group-intake` → `sj-coordinator`）；`checkOverride` 剥离显式否定的 `pr_number` 参数禁用句，仅对非指令式、严格受条件授权的创建/更新 PR 文本（如 `获准创建/更新PR才外发`、`在授权内建或更新 PR`、`授权终点包含创建/更新 PR`）放行，同时保持对裸命令（`git push` / `gh pr create` / `gh pr merge`）、宽泛前缀（`触发`/`条件`）及无授权 `推送`/`合并` 句式的严格拦截。
  3. `jarvis/process-runtime/manager.mjs` 与 `jarvis/dsh/self-update-worker.mjs`：`#startVerification` 异常分支保留已有 `item.error` 并补落盘新错误；`rootRunning` 与 `childReadiness` 透传脱敏后的 `error` / `startup.error` 明细，不再在退回时丢弃具体启动报错。
  4. `src/process-runtime/runtime.ts`、`jarvis/dsh/self-update-stage.mjs` 与 `scripts/self-update-stage.mjs`：新增纯只读 `checkStoredStartupPrompts`（复用 `verificationDatabase` 的只读与侧文件门禁、`settings()` 只读适配，并按 `OriginalProcess` 镜像规则将 `sj-qa-verifier`/`sj-quality-reviewer` 匹配至 `'read-verify'`）及 `checkLiveHomeCompatibility`（校验 `original-adoption.json`、`HealthInspector` SQLite/工作区/技能、`root` 与运行中子部门提示词兼容），在打包阶段即拦截不兼容，并将已停止旧版部门的自定义提示词差异列为脱敏提示。
- **独立复查结果**：Gemini Pro 两轮只读盲审：首轮检出 3 项 P1 与 6 项 P2；已修复全部 3 项 P1 及 5 项 P2（保留离线 `HealthInspector` 不接宿主机扩展目录的 fail-closed 边界），第二轮正式签收 **`APPROVED`**（0 P0 / 0 P1 / 2 非阻塞 P2）。

## 2026-12-30 · 大库首次迁移释放超时与 v2 首次启动退回兼容防线

- **现象与实单证据**：PR #63 在在线 4318 实单切换（交易 `88fafba3`，冷备 `backup-88fafba3`）中，`root` 于 1.74 秒完成启动并通过 10 秒 `verifying`，但 `releasing` 阶段因 `startLogs()` 对 276 MB `operation-logs.sqlite` 执行首次 v2 索引迁移耗时约 39 秒，超过 30 秒释放超时导致回退；二次恢复阶段又因首次启动已执行确定性数据库初始化被误拦为 `SELF_UPDATE_NEWER_RECORDS`。
- **永久防线**：
  1. `jarvis/dsh/self-update-worker.mjs`：`runUpdateTransaction` 移除硬编码 `verifyTimeoutMs: 60_000`；`verifyService` 未显式传入 `verifyTimeoutMs` 时将默认 `releaseTimeoutMs` 放宽至 `180_000`（显式传入时仍保留 `Math.min(30_000, verifyTimeoutMs)` 上限）。
  2. `jarvis/dsh/self-update.mjs`：`attachStoreReplay` 基于隔离副本 `store-replay.sqlite` 运行 `Store` 复现 `work_matter_links`、`matter_decisions_projection` 与 `worker_decision_events` 的确定性回填并按 `EXCEPT` 比对；`matter_attestation_key` 仅在冷备无此表、库中至多 1 行有效 32 字节密钥且 `attestationDependents` 全空时放行，轮换或关联写入即拒绝；`nativeStartupEvent` 配合单遍顶层及直属 `event` 键去重扫描（`hasUniqueTopLevelKeys`）、`Number.isInteger`/`bigint` 序号校验、`isNativeEvents` 跨表对称守卫与 `inspect` 的 `projected = false` 参数，仅忽略原生宿主启动 `restored` 信封与 `session/title` 事件，继续拦截普通事件、重复键、畸形 JSON 及网关 `events` 跨模式修改。
- **独立复查**：Gemini Pro 三轮只读盲审，第 3 轮正式签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-30 · 协调器事件游标与同目录宿主启动事件跨库互证防线

- **现象与实单定位**：PR #64 合并至 `main`（`3bc1189f`）后，对在线 `4318`（中断交易 `88fafba3`，冷备 `backup-88fafba3`）执行 `recover` 时，其余 63/64 个库全部核对通过，仅 `root/state/orchestrator.sqlite` 的 `kv['native-transport:events:root']` 因 `NativeTransport.consume` 消费了同目录 `native-host.sqlite` 的 2 条启动事件（`seq 3476` `restored`、`seq 3477` `session/title`）从 `'3475'` 推进至 `'3477'` 而继续触发 `SELF_UPDATE_NEWER_RECORDS`。
- **永久防线**：在 `jarvis/dsh/self-update.mjs` 新增 `verifyNativeTransportCursor` 并复用模块级 `isNativeEvents` 与 `nativeStartupEvent`：在全函数 `try/catch` fail-closed 保护下，确认 `kv(key, value)` 除单一合法规范安全整数游标推进（`liveCursor > savedCursor`）外所有受过滤行与冷备完全一致，且同目录存在真实、非符号链接的 `native-host.sqlite` 备份与现库（`checkBackupFile` 与 `PRAGMA query_only = ON`），核实冷备不存在未消费事件（`typeof(seq) != 'integer' OR seq > savedCursor`）、现库不存在非整型 `seq` 且 `(savedCursor, liveCursor]` 区间内恰好连续覆盖全部启动事件，同时在 `jarvis/v2-self-update.test.mjs` 补齐正例及 7 项 fail-closed 攻击与退化回归测试。
- **独立复查**：Gemini Pro 独立只读盲审正式签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-30 · 非发布澄清答复误拦截与无提问已结束工单展示防线

- **现象与实单定位**：v2 切版上线 4318 后出现两类交互缺陷：1）`m-83c9fd53adfb` 等目标阶段为「更新生产」的事项在提问收尾问题（文本含历史背景「已在生产上线」）时，提交普通澄清答复「同意」被客户端 `controlRequest` 与服务端 `requiresConfirmation` 无条件按发布确认拦截；2）`m-fa533b17a27b` 等原工单已停止（`activeWorkCanSubmit: false`）且 `activeQuestionId` 为空的事项仍被 `requireVerification` 标为 `clarify`、并由 `buildMatterRow` 用「需要你重新确认自动推进」覆盖原 `shortSub`。
- **永久防线**：
  1. **发布确认防绕过精准收敛**：[matter-control.mjs](../../jarvis/dsh/matter-control.mjs)（`requiresConfirmation` 与 `approvalFor`）与 [projects-matters.js](../../jarvis/public/projects-matters.js)（`controlRequest`）对称引入 `historicalRelease` 剥离已完成历史背景词，在单问澄清分支仅当回复文本或实时问题/原 `needAction` 含主动合并/发布诉求时强制要求核对发布候选版本，同时在 `runCommand` 取回实时问题后按 `info.question?.text` 二次复核PR 编号与动作冲突，不放松任何真发布门禁（无 `confirmedRelease` 或无匹配候选写入 0 条 `release_approvals`）。
  2. **四端 `followup` 待安排视图统一**：[projects-matters.js](../../jarvis/public/projects-matters.js) 结合 `hadWork` 与 `!liveWorkRef(m)` 识别已结束无提问工单为 `'followup'`，通过共享 `followupCopy` 在详情面板与 [project-hub.js](../../jarvis/public/project-hub.js) 抽屉展示「上次任务已结束，待你安排下一步」（去重 `requireVerification` 模板与已含自动推进提示的 `shortSub`，抽屉取消操作带确认与结果复核），并在 [chat.js](../../jarvis/public/chat.js) 同步卡片与顶部提示。
- **独立复查**：Gemini Pro 三轮独立只读对抗盲审，第 3 轮正式签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-30 · 已结束委派工单材料授权查询失败与共享已结束工单取消死锁防线

- **现象与实单定位**：4318 清理过时事项时复现两类阻塞：1）已结束委派工单（如 `JW-0c03ac9a43d2`，`completed`）仍持有 `material_work_bindings` 时，[delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) 的 `listFinalizedArtifacts` 继续调用 `materialGrants.listFinalizedArtifacts`，触发 `#consumerAuthority` 按非活跃消费方拒绝（`MATERIAL_DENIED` -> `503 暂时无法核实任务状态`）；2）[matter-control.mjs](../../jarvis/dsh/matter-control.mjs) 的 `checkedMatter` 对任何共享 `workRef` 的 `cancel`/`complete` 均直接拒绝为 `409`，导致两个未终结事项共享同一已停止工单（`JW-48ad0aa13c3d`）时互相死锁、无法逐一结束。
- **永久防线**：
  1. **已结束消费方按快照安全回读不触发过期授权**：[delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) 在 `listFinalizedArtifacts` 中以 `!liveTicket(ticket) || assignment.state === 'ended'` 对齐 `#consumerAuthority`，使已结束或取消中的主工单/已结束最新分配返回空授予集（不回退到未授权原始委派清单），并新增 `hasDelegatedArtifacts`；[runtime.ts](../../src/process-runtime/runtime.ts) 的 `queryArtifacts` 在 `get` 与 `events` 中对带有托管授权且非活跃消费方的受限结果附加 `artifactsPreserved: true`；[organization-gateway.mjs](../../jarvis/dsh/organization-gateway.mjs) 的 `rememberWork`、`rememberArtifacts`、`rememberProjection` 与 `importEvents` 严格识别 `artifactsPreserved === true` 并把新增本地与前序交付物按 URL 去重合并进既有 `artifact_snapshots`，同时剥离内部标记、保留缓存交付物返回给调用方。
  2. **共享工单按真实存活态区分放行与 `409` 拦截**：[matter-control.mjs](../../jarvis/dsh/matter-control.mjs) 抽出 `hasLivePeers` 并为 `!ghostWork && !command.sent` 的 `cancel`/`complete` 在 `planChange` 之前预查 `inspect`（复用 `prefetched`）：共享工单仍处于运行、受阻、等待、对象阶段态或 `unavailable`/`unknown`/`not_found` 等非终态时提前返回 `409`（不运行 `planChange` 也不改变 `assertPermission`/`assertSession` 错误语义）；共享工单已确认处于 `ended` 终态时放行单个事项逐一取消或完成，且不发送重复停止请求、不改动关联对端事项，若本事项还挂有其他未结束工单仍继续拦截。
- **独立复查**：Gemini Pro 两轮独立只读盲审，第 2 轮正式签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-30 · 顶部提示栏范围过滤与已结束事项遗留受阻工单识别防线

- **现象与实单定位**：4318 线上复核发现两类残留问题：1）[chat.js](../../jarvis/public/chat.js) 的 `renderMatterAttentionBar()` 遍历全部 `view.matters`，未排除未启动的 `plan`/`idea` 事项（含带 `autonomyGranted: false` 的计划条目）与无工单外部手动项目事项（`mode === 'external'`），导致工作台顶部长期刷出 `1/13` 误报横幅；2）当已完成事项（如 `done` 状态的 `m-83c9fd53adfb`）关联的后端工单（`JW-4598cecc009f`）在用户答复后进入无活跃提问的 `blocked`/`failed` 非终态时，[matter-control.mjs](../../jarvis/dsh/matter-control.mjs) 的 `ghostWorks()` 仅在非 `paused` 分支检查 `running`/`working`/`executing`/`queued`/`routing`，遗漏 `blocked`/`failed`，导致既不进孤儿提示，正式取消接口又因 `checkedMatter` 拦截与已结束事项校验而无法停止遗留工单。
- **永久防线**：
  1. **顶部提示栏边界与控制横幅去重**：[projects-matters.js](../../jarvis/public/projects-matters.js) 导出 `isRadarMatter`，[chat.js](../../jarvis/public/chat.js) 的 `renderMatterAttentionBar()` 仅对雷达事项且非终态（`done`/`cancelled`），或带有活跃 `control` 控制状态的事项生成顶部提示；同时将 `grant` 限定为活跃雷达事项，并按 `linked.control?.workRef === workRef` 精确合并展示控制状态（在途等待态禁用重开/停止按钮）与去重，避免横幅串扰或重复。
  2. **非暂停态 `blocked`/`failed` 遗留有工单任务纳入 `ghostWorks`**：[matter-control.mjs](../../jarvis/dsh/matter-control.mjs) 在 `!waitingHuman` 的非 `paused` 分支纳入带真实工单标识（`ticketId !== null`）的 `blocked`/`failed` 任务，保持无工单路由异常（`ticketId === null`）、已答复 `waiting` 及暂停保持隔离边界；`matterControlView()` 投影 `workRef` 并按 `(matter_id, workRef)` 过滤在途取消任务的重复孤儿提示，不拦截 `checkedMatter` 授权且停止时保留原事项 `done` 状态与约束/审批基线。
- **独立复查**：Gemini Pro 三轮独立只读对抗盲审，第 3 轮正式签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-30 · 已结束委派工单材料授权查询失败与共享已结束工单取消死锁防线

- **现象与实单定位**：4318 清理过时事项时复现两类阻塞：1）已结束委派工单（如 `JW-0c03ac9a43d2`，`completed`）仍持有 `material_work_bindings` 时，[delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) 的 `listFinalizedArtifacts` 继续调用 `materialGrants.listFinalizedArtifacts`，触发 `#consumerAuthority` 按非活跃消费方拒绝（`MATERIAL_DENIED` -> `503 暂时无法核实任务状态`）；2）[matter-control.mjs](../../jarvis/dsh/matter-control.mjs) 的 `checkedMatter` 对任何共享 `workRef` 的 `cancel`/`complete` 均直接拒绝为 `409`，导致两个未终结事项共享同一已停止工单（`JW-48ad0aa13c3d`）时互相死锁、无法逐一结束。
- **永久防线**：
  1. **已结束消费方按快照安全回读不触发过期授权**：[delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) 在 `listFinalizedArtifacts` 中以 `!liveTicket(ticket) || assignment.state === 'ended'` 对齐 `#consumerAuthority`，使已结束或取消中的主工单/已结束最新分配返回空授予集（不回退到未授权原始委派清单），并新增 `hasDelegatedArtifacts`；[runtime.ts](../../src/process-runtime/runtime.ts) 的 `queryArtifacts` 在 `get` 与 `events` 中对带有托管授权且非活跃消费方的受限结果附加 `artifactsPreserved: true`；[organization-gateway.mjs](../../jarvis/dsh/organization-gateway.mjs) 的 `rememberWork`、`rememberArtifacts`、`rememberProjection` 与 `importEvents` 严格识别 `artifactsPreserved === true` 并把新增本地与前序交付物按 URL 去重合并进既有 `artifact_snapshots`，同时剥离内部标记、保留缓存交付物返回给调用方。
  2. **共享工单按真实存活态区分放行与 `409` 拦截**：[matter-control.mjs](../../jarvis/dsh/matter-control.mjs) 抽出 `hasLivePeers` 并为 `!ghostWork && !command.sent` 的 `cancel`/`complete` 在 `planChange` 之前预查 `inspect`（复用 `prefetched`）：共享工单仍处于运行、受阻、等待、对象阶段态或 `unavailable`/`unknown`/`not_found` 等非终态时提前返回 `409`（不运行 `planChange` 也不改变 `assertPermission`/`assertSession` 错误语义）；共享工单已确认处于 `ended` 终态时放行单个事项逐一取消或完成，且不发送重复停止请求、不改动关联对端事项，若本事项还挂有其他未结束工单仍继续拦截。
- **独立复查**：Gemini Pro 两轮独立只读盲审，第 2 轮正式签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-30 · 停止候选路由围栏隔离与撤销中受限查询安全降级防线

- **现象与实单定位**：4318 对已完成事项 `m-83c9fd53adfb` 的遗留受阻工单 `JW-4598cecc009f` 发起 `ghostWork: true` 取消后，宿主 `StopFences` 已登记该工单待 settled 撤销记录（`operation-stops.sqlite`），导致两处阻断死锁：1）[native-host.mjs](../../jarvis/process-runtime/native-host.mjs) 的 `authorizeRequest` 为 `stop` 路由候选转身也绑定 `policy.attribution.ticketId` 进入 `gate.openRequest`，被 `operationStops.check` 拦截为 `该派工正在撤销，暂不能启动新命令。`，Router 停工候选连续 3 次在 5ms 内被拒；2）在途主工单处于停工围栏或暂停期间时，[matter-control.mjs](../../jarvis/dsh/matter-control.mjs) `stopWork` 发送停工后的 `inspect` 查询经 `#policyPipe` 调用 `listFinalizedArtifacts`，触发 `#consumerAuthority` 抛出 `该派工正在撤销，暂不能启动新命令。` 或 `MATERIAL_DENIED`（且原有 `#policyPipe`/`policyChannel` 未透传 `error.code`），使查询降级为 `503 暂时无法核实任务状态`。
- **永久防线**：
  1. **严格限域的停止候选许可隔离**：[runtime-ports.ts](../../src/app/runtime-ports.ts) 新增 `routerStopCandidate?: true`，[sessions.ts](../../src/app/sessions.ts) `nativeAuthority` 仅对 `binding.envelope.kind === 'candidate'` 且触发器 `dispatch.operation === 'stop'` 的条目签发 `routerStopCandidate: true`（不扩散至 `new`/`append`/`answer`/`result_review` 或 Worker）；[native-host.mjs](../../jarvis/process-runtime/native-host.mjs) 的 `policy()` 与 `authorizeRequest()` 以完全一致的正安全整数 `routerRequestSeq >= 1` 与非空请求标识校验 `routerStopCandidate`，仅在 `binding.role === 'orchestrator' && policy.routerStopCandidate === true` 时免除 `gate.openRequest` 的目标 `ticketId`/`assignmentId` 锁定，保留实例级暂停、四项修订纪元与 `attribution` 记录。
  2. **跨进程结构化授权错误码透传与快照保留降级**：[operation-changes.mjs](../../jarvis/process-runtime/operation-changes.mjs) 的 `StopFences.check` 抛出错误附带 `{ code: 'TICKET_STOP_FENCED' }`，[manager.mjs](../../jarvis/process-runtime/manager.mjs) `#policyPipe` 与 [child.mjs](../../jarvis/process-runtime/child.mjs) `policyChannel()` 严格按白名单透传 `'MATERIAL_DENIED'` 与 `'TICKET_STOP_FENCED'`；[delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) `isInactiveConsumerGrantError` 与 [runtime.ts](../../src/process-runtime/runtime.ts) `queryArtifacts` 仅在收到 `onGrantUnavailable` 时识别上述两项结构化错误码并标记 `artifactsPreserved: true`（非 `queryArtifacts` 调用及未识别或数据库异常照常抛出），由 `OrganizationGateway` 保留已有缓存交付物快照。
- **独立复查**：Gemini Pro 两轮独立只读对抗盲审，第 2 轮正式签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-30 · 已携带回执的在途停止/验收控制指令失效自愈防线

- **现象与实单定位**：4318 升级 PR #69 后，`m-83c9fd53adfb` 对 `JW-4598cecc009f` 在旧版本发起的取消记录 `3942757a-926b-42d3-bda4-930f8c08f56b` 仍永久卡在 `work_control_outbox` `state = 'waiting'`（`已请求停止，等待团队确认。`）：其对应 `jc_6a5084d64167c2730ad28187715101e7` 在升级前已因评估超时以 `consumption.outcome = 'unavailable'` 结束，但 `stopWork` 在 `command.receipt` 已存在时仅检查目标工单尚未结束便无条件覆写 `waiting`，既不在 `recoverMatterControls` 中识别已失败回执，也用 `409` 拦截后续新提交。
- **永久防线**：
  1. **只读无副作用的网关指令终态核对**：[organization-gateway.mjs](../../jarvis/dsh/organization-gateway.mjs) 的 `resolveMatterSubmission` 新增 `{ readOnly = false }` 模式，仅在保留会话与对话校验下只读查询主控账本（含 `adoptedRoot`、`legacy` 与带 `PRAGMA busy_timeout=5000` 的 `root` 数据库）并返回 `transport`/`consumption` 结果，不触发 `workAvailability` IPC、不写入 `retired_matter_controls`，且在只读故障或数据库异常时安全返回 `undefined` 不破坏现有非只读提交流程。
  2. **竞态复核后安全退回 `failed` 解锁重试**：[matter-control.mjs](../../jarvis/dsh/matter-control.mjs) 新增 `settleRejectedReceipt` 并在 `stopWork` 与 `accept_done` 即将写入 `waiting` 前核对带 `command.receipt` 的记录：仅在核实全部绑定摘要与字段一致且 `transport === 'rejected'` 或 `consumption.outcome` 非 `'applied'` 后，先再次只读 `inspect` 最新工单状态以防并发竞态——若此时已进入 `ended` 或 `cancelling` 则刷新 `info` 正常收口或保持等待（短暂 `503` 保持 `waiting`），仅当原工作确实仍未结束时才记录 `state: 'failed'`（保持原事项状态不变、重新放出 `ghostWorks` 并解除 `409` 阻塞）。
- **独立复查**：Gemini Pro 三轮独立只读对抗盲审，第 3 轮正式签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-30 · 部门上下文标签仓库未挂载、项目归属部门自动注册与角色技能泄露防线

- **现象与实单定位**：在线 4318 实单 `JW-38d34abb0224`（事项 `m-0b82d8342a6a`，选择 `@TTJF-研发管理部` 查询 `zhangjunjesse/TTJF`）暴露五项根因：1）[runtime.mjs](../../jarvis/dsh/runtime.mjs) 的 `ProjectRepositories` 未根据项目 `defaultOrgId` 或一致子部门连接自动同步 `project_repositories` 与 `org_repo_policies`；2）[slot-workspace-mount.mjs](../../jarvis/process-runtime/slot-workspace-mount.mjs) 与 [delegation-executor.ts](../../src/process-runtime/delegation-executor.ts) 在仅携带 `org:<id>` 上下文标签时未解析所属项目仓库，且缺少 `org:` 身份、环状组织树与 `work_origin_projects` 损坏防线；3）[original-runtime.ts](../../src/process-runtime/original-runtime.ts) 与 [prompts.ts](../../src/app/prompts.ts) 在单技能 `read-verify` 下未保留 `sj-coordinator`、误引导无代码权限查询拒办，且未校验 `org:` 单选场景下缺省的 `allowedProjectIds` 与显式 `proj:`/`org:` 越权；4）[sessions.ts](../../src/app/sessions.ts) 未向执行器 `nativePolicy.environment` 注入 `DSH_SUPERAGENT_DIR`/`TICKET`/`NAME`/`BLOCKED_COMMANDS`；5）[setup-local.mjs](../../jarvis/dsh/setup-local.mjs) 的 `migrateCordisPatch` 未按归一化、符号链接及历史自更新快照清理共享 `cordis.patch.yml` 中的 `skills/sj-roles`，[native-host.mjs](../../jarvis/process-runtime/native-host.mjs) 将角色技能包混入普通 Worker 技能目录导致 8 次无效加载。
- **永久防线**：
  1. **项目归属部门与默认源码受控自动同步**：`ProjectRepositories` 引入持久化 `ownersSynced` 标记与 `ownerDefaultSources`，仅从非 `external`/非 `root` 的 `defaultOrgId` 或唯一共同持有一致仓库的子部门启用连接自动登记（不自动授予本机路径与 `isDefault: true`，保留手工配置与已停用标志）；`syncProject` 在达到 8 仓上限、已有手工行或未发现提交（`stamp === 0`）时安全跳过或提前返回且不误删既有记录，并修复 `HostTaskStore.saveProjectAssets` / `deleteProjectAssets` 对 `projectKey` 的处理。
  2. **部门标签就近继承、并发防漂移与失败即关闭**：[slot-workspace-mount.mjs](../../jarvis/process-runtime/slot-workspace-mount.mjs) 与 [manager.mjs](../../jarvis/process-runtime/manager.mjs) 透传实时 `orgNodes`，仅在无显式 `project:`/`matter:` 时沿有效非外包祖先就近选择唯一有权的非 `none` 项目并按 `workRef` 固化写入 `work_origin_projects`；祖先预检遇到组织环（即使项目无 `RepoRegistry` 登记）或损坏的持久化绑定记录一律失败关闭，且 `org:root`/空 `org:` 保持未纳管；[original-runtime.ts](../../src/process-runtime/original-runtime.ts) 对受管结果强制校验 `allowedProjectIds` 与显式 `proj:` 范围并恢复 `read-verify` 下单技能 `sj-coordinator` 回退。
  3. **执行环境变量与角色技能隔离**：[sessions.ts](../../src/app/sessions.ts) 向 `nativePolicy.environment` 注入执行器归属的 `DSH_SUPERAGENT_*` 变量；[setup-local.mjs](../../jarvis/dsh/setup-local.mjs) 的 `isShippedRoleDir` 配对校验规范路径与 `realpathSync.native`（含自更新历史快照正则，保留用户同名符号链接目录），[native-host.mjs](../../jarvis/process-runtime/native-host.mjs) 默认关闭 `includeRoleSkills`，仅在 [control.mjs](../../jarvis/process-runtime/control.mjs) 管理目录显式启用。
- **验证与盲审结果**：`pnpm typecheck && pnpm build`、`pnpm exec vitest run --maxWorkers=2 tests/v2-dynamic-prompts.spec.ts tests/v2-role-skills.spec.ts tests/prompts.spec.ts tests/runtime.spec.ts tests/process-delegation.spec.ts`（5 文件 295 项全通过）、`node --test` 7 套回归（含 [code-coordinates.test.mjs](../../jarvis/process-runtime/code-coordinates.test.mjs)、[slot-mount-and-isolation.test.mjs](../../jarvis/workspace-hub/slot-mount-and-isolation.test.mjs) 与 [plain-language-copy.test.mjs](../../jarvis/plain-language-copy.test.mjs)，共 163 项全通过）、`verify-v2-redesign-gate.mjs --batch all`（73/73，0 问题）及 `rsi-package-health.mjs` 全通过；Gemini Pro 三轮独立只读对抗盲审于第 3 轮签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-31 · 部门自动恢复并发竞态、升级解冻后仓库补齐同步与受控保留当前数据恢复

- **现象与实单定位**：PR #71 实单升级在线 `4318`（交易 `ea663a80-c641-4009-bc4f-9e00c914a302`）在 `releasing` 阶段暴露三项底层缺陷：1）[control.mjs](../../jarvis/process-runtime/control.mjs) 的 `restoreRuntime()` 未在 `this.actions` 中登记在途操作，与并发委派触发的 `autoWakeInstance()` 在同一子部门（`unit-mxho88re-e313a`）相撞并在 `manager.exclusive()` 抛出 `Instance lifecycle operation already in progress`，被 [index.mjs](../../jarvis/dsh/index.mjs) 判为 `Organization recovery failed`；2）`releaseExecutionHold()` 期间写入仍处于自更新只读保护，`syncRepoRegistry` 提前退出且解冻转入 `completed` 后无回调触发补齐同步，导致 `hub.sqlite` 的 `project_repositories` 与 `org_repo_policies` 滞后；3）候选在 ~5 秒内由多个子部门写入新时间戳后，默认安全回退以 `SELF_UPDATE_NEWER_RECORDS` 正确拦停，需要为操作员显式保留当前数据切回原版提供严格门禁入口。
- **永久防线**：
  1. **恢复与自动唤醒串行化及调用方错误隔离**：[control.mjs](../../jarvis/process-runtime/control.mjs) 将 `restoreRuntime()` 纳入 `this.actions`（与 `autoWakeInstance()` 共享 `autoWake: true` 在途 Promise），`canAutoWakeTarget()` 允许复用正在执行的 `autoWake` 操作；`autoWakeInstance(id, checkSource)` 在入口、集合检查（仅 `!operation.independent` 时生效）及完成前后分别校验调用方授权；`restoreRuntime()` 汇入时标记 `existing.independent = true`，补齐 `!this.saving` 与 `!explicitlyStopped && !this.capabilities.affected(childId)` 过滤，并在调用方授权单独失败时无痕重试。
  2. **升级完全解冻后再同步真实管理仓库与权限修订**：[self-update-service.mjs](../../jarvis/dsh/self-update-service.mjs) 为 `onVerificationReleased()` 新增第三参数 `afterRelease`，复用 `settleRecord()` 调和崩溃窗口（`state.json` 已提交而 `transaction.json` 仍为 `releasing`），待写冻结彻底解除后在异步边界记录警告而不破坏校验状态；[index.mjs](../../jarvis/dsh/index.mjs) 在非停机态优先调用 `system.manager.syncRepoRegistry()` 保留触发器保护与 `repoGrantRevision` 递增。
  3. **严格受控的保留当前数据恢复入口**：[self-update.mjs](../../jarvis/dsh/self-update.mjs) 在 `recoverInterruptedUpdate()` 新增严格布尔开关 `keepCurrentData`（非布尔抛 `400`），仅当交易处于可回退阶段的中断 `apply`、按 `tx.id` 核实的失败码为 `SELF_UPDATE_NEWER_RECORDS` 且无恢复日志及未执行备份覆盖恢复时，跳过备份覆盖但继续强制执行版本/路径校验、停机排空、原子符号链接切换、`checkDatabases()` 与服务启动健康检查；[scripts/self-update-control.mjs](../../scripts/self-update-control.mjs) 仅在 `recover` 子命令开放并去重 `--keep-current-data`，并在文本摘要明确提示未从备份覆盖。
- **验证与盲审结果**：`pnpm typecheck && pnpm build`、`node --test --test-name-pattern="restoreRuntime"`（[control.test.mjs](../../jarvis/process-runtime/control.test.mjs)，2/2 通过）、`node --test` 4 套回归（[self-update.test.mjs](../../jarvis/dsh/self-update.test.mjs)、[self-update-api.test.mjs](../../jarvis/dsh/self-update-api.test.mjs)、[v2-self-update.test.mjs](../../jarvis/v2-self-update.test.mjs)、[plain-language-copy.test.mjs](../../jarvis/plain-language-copy.test.mjs)，共 191/191 通过）、`verify-v2-redesign-gate.mjs --batch all`（73/73，0 问题）与 `rsi-package-health.mjs` 全通过；Gemini Pro 两轮独立只读对抗盲审于第 2 轮签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-31 · 托管恢复校验 180 秒窗口对齐与 soak 期单次瞬时探针超时容错

- **现象与实单定位**：在线 `4318` 对 PR #72 之前的旧中断现场执行 `recover --keep-current-data` 时，宿主及 `root` + 3 个在途子部门（`unit-mxho88re-48300`、`unit-mxho88re-e1c9a`、`unit-mxho88re-e313a`）均在 ~45–50 秒内正常就绪，但 [self-update-worker.mjs](../../jarvis/dsh/self-update-worker.mjs) 的 `verifyService()` 在 `e313a` 就绪后 ~3.5 秒抛出 `服务启动后未能持续运行，服务没有正常响应。`，而宿主进程始终保持存活。根因两处：1）受管恢复模式（`!beginRelease && !release.isLegacyBaseline`）未传 `verifyTimeoutMs` 时仍受限于 60 秒默认窗口，未对齐正常发布阶段的 180 秒恢复上限；2）`get()` 仅设 2,000 ms `AbortSignal.timeout` 且一旦 `healthySamples >= 1`，任意单次客户端超时即立即硬失败。
- **永久防线**：
  1. **对齐受管恢复超时预算与客户端探针上限**：`verifyService()` 新增 `probeTimeoutMs = 5_000`，仅在受管恢复且调用方未显式传入 `deps.verifyTimeoutMs` 时默认采用 `releaseTimeoutMs`（180,000 ms），保留显式覆盖与非受管模式的 60,000 ms 默认语义。
  2. **严格限定的单次瞬时客户端超时容错**：`get(path)` 保留 `AbortSignal.timeout(...)` 引用的 `signal`，若已收到非 `200` HTTP 响应头（含响应体阻塞）先按真实状态失败处理，仅对 `TimeoutError` 或 `signal.aborted === true` 的 `AbortError` 标记瞬时超时；全 soak 窗口以只增不减的 `soakTimeouts` 最多容忍 1 次客户端超时并在恢复后重置 `firstHealthyAt` 以重新要求完整无中断 `minSoakMs`，对非 200、`ready !== true`、坏页面、子部门异常、网络断连、进程退出、外部 `AbortError` 及第 2 次超时仍立即拒绝。
- **验证与盲审结果**：`pnpm typecheck && pnpm build`、`node --test` 5 套回归（含新增 [self-update-worker.test.mjs](../../jarvis/dsh/self-update-worker.test.mjs)，共 282/282 通过）、`verify-v2-redesign-gate.mjs --batch all`（73/73，0 问题）及 `rsi-package-health.mjs` 全通过；Gemini Pro 两轮独立只读对抗盲审于第 2 轮签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-31 · 仅校验可恢复子部门与受管异常运行态恢复重启防线（PR #74）

- **现象与实单定位**：在 `4318` 对 PR #73 合入版执行 `apply --mode drain --wait` 时，已结案待休眠的 3 个闲置子部门（`unit-mxho88re-48300`、`unit-mxho88re-e1c9a`、`unit-mxho88re-e313a`）在停机前仍呈 `phase: 'running'`，[self-update-worker.mjs](../../jarvis/dsh/self-update-worker.mjs) 的 `runningChildren()` 将其全部记入 `tx.expectedChildren`；而新版本启动后 [control.mjs](../../jarvis/process-runtime/control.mjs) 的 `restoreRuntime()` 按 `hasRecoverableWork === false` 仅唤醒 `root` 并将闲置子部门保持 `stopped`，导致发布阶段与自动回退均因 `verifyService` 苦等闲置部门 180 秒而超时（末尾被 1 ms 截断超时掩盖为 `服务没有正常响应`）。随后在线实例处于已还原本机备份（`restoredBackupId === backupId`）但旧宿主仍在运行且 `needsRecovery: true`、`verificationState: "failed"` 的状态下，[self-update.mjs](../../jarvis/dsh/self-update.mjs) 的 `recoverInterruptedUpdate()` 因 `split === false && dataRestored === true` 跳过停机重启，直接在 `verifyService()` 被健康状态拦截死锁。
- **永久防线**：
  1. **共享可恢复子部门筛选并严格对齐启动策略**：[delegation-activity.mjs](../../jarvis/process-runtime/delegation-activity.mjs) 抽出纯函数 `selectRestorableChildren` 供 `restoreRuntime()` 与更新校验共用，并扩展 `hasRecoverableWork` 支持仅由离线恢复/更新路径传入的 `{ timeoutMs, throwOnError }`，实时运行态继续保持 0 毫秒阻塞；`jarvis/process-runtime/delegation-activity.mjs` 纳入 [self-update.mjs](../../jarvis/dsh/self-update.mjs) 的 `UPDATER_PROTECTED_FILES`，并修正 `autoWakeChildrenEnabled()` 对 `systemManagement === false` 的兼容。
  2. **`restorableExpectedChildren` 精简校验范围与安全防御**：`runningChildren()` 维持未受管兼容性，`launch()` 与 `recoverInterruptedUpdate()` 在切换前/后静止磁盘态计算 `restorableExpectedChildren()`——若无 `system-config.json` 保留原受控列表，若 `system-config.json` 损坏/空节点/符号链接则显式拒止；有配置时严格使用 `lstatSync` 拒绝非普通文件与（悬空）符号链接、与 `ProcessManager.restoreStartups()` 对齐 `processes.json` 首行去重与 `validRootRuntimeIntent` v1 校验、仅对活跃 `capabilityApplications` 阻断 `activeAffected`（并按 `restoreRunning` 状态补充 `desiredRunning`）、将合法或损坏异常的 `restart-intent.json` 纳入检验、仅在真实 `ERR_SQLITE_ERROR` `SQLITE_BUSY`/`SQLITE_LOCKED` 时保守保留，不让错解析 JSON 误判忙碌。
  3. **死锁自愈重启与超时诊断保留**：`recoverInterruptedUpdate()` 在覆盖写 `state.needsRecovery = true` 前，对非遗留基准且尚未持久化恢复标记的运行宿主按 `owner.pid` 只读探活 `/jarvis/api/health`，结合持久化 `needsRecovery` / `lastResult.needsRecovery` / `tx.result.needsRecovery` 对卡在失败验证态的非遗留宿主执行安全停机重启（免惊扰健康 `split: false` 或遗留基准宿主）；`verifyService()` 维护 `lastBlockerReason` 与 `timedOutLast`（仅在未跨超时的 `releasing` 健康样本清零），在验证与发布两阶段自然超时或末尾截断超时退化后仍输出真实卡点部门/集团原因。
- **验证与盲审结果**：`pnpm typecheck && pnpm build`、`node --test` 5 套回归（[self-update-worker.test.mjs](../../jarvis/dsh/self-update-worker.test.mjs)、[self-update.test.mjs](../../jarvis/dsh/self-update.test.mjs)、[self-update-api.test.mjs](../../jarvis/dsh/self-update-api.test.mjs)、[v2-self-update.test.mjs](../../jarvis/v2-self-update.test.mjs)、[plain-language-copy.test.mjs](../../jarvis/plain-language-copy.test.mjs)，共 286/286 通过，含新增子部门 0-DB 样本修复 `t-qa` 与 R1–R3 全边界复现）、`control.test.mjs --test-name-pattern="restoreRuntime"`（2/2 通过）、`verify-v2-redesign-gate.mjs --batch all`（73/73，0 问题）与 `rsi-package-health.mjs` 全通过；Gemini Pro 三轮独立只读对抗盲审于第 3 轮复核正式签收 **`APPROVED`**（0 P0 / 0 P1 / 0 P2）。

## 2026-12-31 · 事项 PR 阶段远端写入授权与订单证明

- **现象与根因**：任务推进到“提交待审 PR”及后续里程碑时，事项标签只提供上下文，未形成原始 Gateway 工单的远端分支写入授权；而验收后新建工单若继续使用已登记普通聊天消息的 `userMessageId`，`workspace_order_attestations` 会命中旧的空证明，新增授权与旧证明不符并返回 409。同时 `HostRepoBroker` 的 `parseGh` 过早用无错误码的 `denied()` 拦截不在 `allowedActions` 内或 `draftOnly` 受限的 `gh` 命令，导致拒绝事件未通过 `onDenied` 输出诊断字段。
- **永久防线**：[projects-matters.mjs](../../jarvis/projects-matters.mjs) 导出 `REMOTE_WRITE_MILESTONES` 与 `requiresRemoteBranchWrite()` 统一判定任务事项里程碑；[runtime.mjs](../../jarvis/dsh/runtime.mjs) 的 `resolveChatDeliveryAuthority()` 仅在全部 `matter:` 标签指向同会话且符合里程碑的持久任务事项时派生 `remoteWriteAuthorized: true`，显式 `remoteWriteAuthorized` / `remoteGrants` 优先、`[RSI-RESEARCH/...]` 跳过推导、同轮重试沿用原权限；[matter-control.mjs](../../jarvis/dsh/matter-control.mjs) 仅对经授权或直接前端触发的新建 `accept_advance` 赋予写入权限并改用 `matter-control:<requestId>` 隔离订单证明键；[projects-matters.js](../../jarvis/public/projects-matters.js) 与 [chat.js](../../jarvis/public/chat.js) 仅对三个 PR/发布里程碑传入该字段；[host-repo-broker.mjs](../../jarvis/process-runtime/host-repo-broker.mjs) 将 `allowedActions`/`draftOnly` 预检移至 `#gh` 查单前通过 `#authorize` 执行，确保拦截仍不发远端请求且完整保留 `.code` 与 `onDenied` 无密诊断事件。原有账号继承上限、部门权限链、单仓范围、分支保护与发布隔离继续由仓库授权链严格核验。
- **验证与盲审结果**：宿主 Node v24.24.0 已验证 `git diff --check`、`pnpm typecheck && pnpm build`、`jarvis/plain-language-copy.test.mjs`（32/32）、7 个核心宿主套件（`code-coordinates`、`gateway`、`slot-mount-and-isolation`、`v2-health-inspector`、`v2-autonomy-grant`、`projects-matters`、`projects-matters-acceptance`，共 373/373 全通过），以及 `jarvis/projects-matters-ui.test.mjs` 定向筛选（2/2 通过；全文件另有 24 项来自主分支 PR #76 的既有 UI 生命周期失败）。`jarvis/process-runtime/host-repo-broker.test.mjs` 为 96/97 通过（含全部 loopback 与新增“a persisted matter-derived work_repo_grants scope...”及诊断测试，唯一失败为既有 `:1198` macOS `/var` 临时目录符号链接检查）；`jarvis/v2-matter-control.test.mjs` 为 151/152 通过（新增 3 项 `accept_advance` 隔离与防越权测试全过，唯一失败为既有 `:2898` 环境缺少 `@deepseek-ai/dsh-credentials-local`）。两路独立只读对抗审查（安全边界与范围/生命周期/测试真实性）均签收 `APPROVED`（0 P0 / 0 P1）。待合入 PR 并经热更新部署至 4318 后完成真实事项闭环验收。


## 2026-12-30 系统升级的待确认列表和误降级

- 旧版 `bab5b45` 登记时只对相同提交和摘要去重，成功切换后只删除这次安装的包。网页与命令行沿用残留列表，首张卡片可能把旧包标为最新。真实状态副本上复现 5 条，旧包 `be56edcf` 来自上一版。
- [自升级状态](../../jarvis/dsh/self-update.mjs)统一解析当前版本和待确认条件。最新一次成功启用时间优先于同一快照的历史时间。登记前先处理意外退出，登记只保留新包和在途目标。发起升级时先核对登记及适用范围，再校验文件。成功切换清空列表，其他结果和恢复按确认过的版本筛选。清理随状态写回和快照保留策略执行，失败不撤销新包登记。
- 三个独立副本复审后重跑反例。切换未确认时，按新链接清理曾让自动退回后的重试返回 404，按新链接登记又会取代原候选。清理现以已确认版本为准，拒绝在临时版本上登记。备份写完但编号尚未保存时曾出现 ENOENT，现等备份阶段结束再回收。已结束且不需恢复的任务不再长期占用被取代的快照。旧包登记、手动退回时间和中断恢复用例均复验通过。
- [网页](../../jarvis/public/self-update.js)与摘要统一处理空白基线，空列表不提示可直接升级。弹窗打开后旧包被替换，申请安装返回 404，重新检查只读取新列表。对应回归在 `pnpm run test:self-update` 的 [状态](../../jarvis/dsh/self-update.test.mjs)、[更新任务](../../jarvis/dsh/self-update-worker.test.mjs)和[界面](../../jarvis/self-update-ui.test.mjs)测试。完整验证边界见[专项验收](acceptance-criteria.md#待确认版本专项验收)。

第二轮复审把七组反例纳入行为测试。

| 触发条件 | 防复发约束与可观察结果 |
| --- | --- |
| 创建时间为空或无效 | 两端按顺序取有效的 `createdAt`、`stagedAt`。优先核对显式基线。旧接口返回无基线且时间已过期的包时，仅显示说明。已知启用时间而候选无可靠时间时，不标“最新版本”。 |
| 过期清单替换有效包 | 登记和发起升级共用适用条件。过期清单返回 409，未改变原清单文件。 |
| 恢复前的健康探测尚未返回 | 先检查两个链接再读清单。链接分裂、目标已消失或与确认版本不符时拒绝登记，清理保护两处目标和确认版的候选。正常等待任务期间仍能登记。 |
| 等待期间登记新包后取消，系统时间回拨 | 详情用 `stagedOrder: 'registration'` 声明新登记的包在前，不修改历史包格式。没有标记的旧响应按有效时间排序。取消请求结束后重读详情，迟到的旧回复不能覆盖。 |
| 切回页面后摘要重新报出旧数量 | 当前版本、活动阶段和过滤前数量一致才沿用过滤结果。确认恢复只清除旧警告，连续切回两次仍隐藏无效提醒。实际增减按新数量更新。 |
| 把可选检查的跳过状态当成升级失败 | 按钮和空闲提示共用判断。页面展示的 `typecheck`、`build`、`plainLanguage`、`smoke` 四项必需检查如失败、跳过、不可用或待执行，均禁止网页升级。附加检查仅在明确失败时阻止升级。跳过 Chrome、未安装 Chrome 或空工作区跳过兼容性检查时，符合其他条件的包仍可升级。只能在终端切换的版本仍不显示升级按钮。 |
| 打包创建目录和清理并发 | [准备更新](../../jarvis/dsh/self-update-stage.mjs)在 `.tmp` 目录写好进程标记后才改名。发布失败保留重名目录。清理扫描前后，若打包失败已自行删除目录，首次清理仍删除其余过期包。 |

## 2026-12-31 · 跨部门只读派工误报仓库授权变化

- 在 `7b41581` 上，原工单只授权 `read-verify`、仓库未指定账号且不要求已验证账号时，第一跳就返回 `repo-grant`。[派工检查](../../jarvis/process-runtime/health-inspector.mjs)遗漏了上级工单的顶层 `revisions`，导致 `currentPermit()` 返回 `PERMIT_INVALID`。现在分别检查每个仓库请求是否自带 `current` 和 `activeOperationPermit`，只补缺失的字段。组织策略、原工单权限、账号要求、工单首次授权和数据库格式均不变。
- [健康检查回归](../../jarvis/v2-health-inspector.test.mjs)覆盖缺失、显式空值、版本错配和暂停。[两跳回归](../../jarvis/workspace-hub/slot-mount-and-isolation.test.mjs)用同一原单、真实版本和逐仓请求检查集团到管理部、管理部到研发部两跳。两级分别核对检出提交、允许读取和拒绝推送。两条新增测试在原版均失败，修复后在两个 Node 版本均通过。
- 本地验证为 L3。另用三个真实业务进程、受控模型和本地 Git 验证两跳及结果返回。在任一跳检查后改变权限版本，接收部门均未创建工单。三份独立复审未发现可复现的新增问题。未部署到 4318，未验证远端 GitHub。
- 两版类型检查及构建通过。指定六套测试在 Node v24.24.0 通过 274/281，在 v22.23.5 通过 270/281，无跳过。基线复现了全部失败。两版各有 7 项无法监听本机端口。Node 22 未发出测试需要的子进程追踪事件，另有 3 项代理检查失败，且沙箱禁止运行 `/bin/ps`，1 项工作区清理失败。需在允许本机监听与进程查询的环境复验，并单独核对 Node 22 的追踪兼容性。

## 2027-01-01 · 内部组织委派受理强制要求 `acknowledgement` 导致子部门首次派单被拒

- **现象与实单定位**：在线 `4318` 将新任务 `sj-logs-token` 从 `root` 委派至 `unit-mwr8iikx-ckz0f` 时，`unit-mwr8iikx-ckz0f` 路由调用 `orchestrator_route`（`kind: 'accept'`）未传 `acknowledgement`，被 [main.ts](../../src/app/tools/main.ts) 的 `invalid()` 直接拒绝（`refused: "accept needs acknowledgement"`），而 [replies.ts](../../src/core/replies.ts#L43-L45) 的 `acknowledgeAccepted()` 本就不会对无外部人工回复通道（`!trigger.channel || !trigger.human`）的内部委派发送确认回复；且模型看到拒绝后误判“原指令禁止重试”而中止建单。
- **永久防线**：
  1. [main.ts](../../src/app/tools/main.ts) 与 `Replies.acknowledgeAccepted` 对齐定义 `needsAcknowledgement(trigger) = !trigger || Boolean(trigger.channel && trigger.human)`：仅当触发源拥有外部人工回复通道时强制要求 `acknowledgement`，内部委派留空或 `null` 时可直接建单且传给 `engine.decide()` 时省略 `acknowledgement`；若内部委派主动填写非空 `acknowledgement`，仍沿用 `AcknowledgementSchema` 字数上限校验。
  2. 更新 `RouteItemSchema.acknowledgement` 字段描述，明确外部人工通道必填、内部委派可选。
- **行为回归与验证**：在 [tools.spec.ts](../../tests/tools.spec.ts) 新增行为回归覆盖三类场景：外部人工触发源缺少 `acknowledgement` 仍返回 `accept needs acknowledgement`；真实内部 `delegation` 触发源（`human: false`、无 `channel`）超长 `acknowledgement` 仍被 `AcknowledgementSchema` 拒绝；真实内部 `delegation` 触发源省略 `acknowledgement` 可正常建单且 `outbox` 零入队。执行 `git diff --check && pnpm typecheck && pnpm build`、`pnpm exec vitest run --maxWorkers=2 tests/tools.spec.ts tests/process-delegation.spec.ts tests/v2-scoped-router.spec.ts` 与 `node --test jarvis/plain-language-copy.test.mjs` 验证。
