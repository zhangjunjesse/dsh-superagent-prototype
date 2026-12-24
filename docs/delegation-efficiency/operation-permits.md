# 同一派工复用上级授权范围

2026-12-23 · 开发与隔离验证记录 · 本地 L3 · 未更新 4318

## 这次解决什么问题

天天积分「点击加分项改为确认流程」工单 JW-abc000000006 中有 147 次 Bash 请求，142 次通过，5 次未能核实。旧代码在取资料前后各向两级上级核验一遍。按原始路径估算为 568～588 次上级请求。旧日志无法逐次还原，五次失败的具体原因仍未证实。

用户要求尽可能把重复核验降到一两次。验收按[第二版方案](../../.artifacts/worker-first-31/permission-plan-v2.md)执行。集团 → 研发管理部 → 研发部这条链上，同一有效派工首次查询每级一次。串行及三路并发均检查 147 条命令独立输出、启动次数、上级请求、累计等待和 P95。核验超时、收权、替换、资料变化、重启和切回逐次核验均不得放行旧命令。

## 命令怎样执行

| 步骤 | 执行者及数据来源 | 必须保留的约束 |
| --- | --- | --- |
| 首次有命令需要上级授权 | 共享 DSH 宿主按工单、派工、决策、执行组织、进程代次及直接委派合并相同的在途查询 | 原上级按工单、接收者及历史能力上限算出逐工具许可。每级取交集。拒绝、断连、超时和答复不匹配均不能改走其他路径争取放行 |
| 后续命令 | 宿主在内存复用上级范围。执行部门仍逐条调用 policy、authorize、taskMaterials.check | 绑定会话仍生成完整提示词，命令只取最新身份和工具范围。单次调用独立检查工具、资料、时效、取消信号和启动身份 |
| 资料和权限变化 | 部门的原有 Store 写连接通过临时触发器检查相关记录，撤销对应的本地有效标记并发送通知 | 标记是私有目录下的一次性空文件。回滚不恢复旧标记。相同工单新增必需项只失效对应工具的旧调用。补件仍逐次核验，需求失效后禁止启动 |
| 真正启动 | 宿主在已核实的本机同步进程提供方处，持有跨进程互斥锁，再检查所有相关标记、资料和身份，调用原始 spawn | 本地有文件检查和空 SQLite 锁操作。锁只覆盖同步创建或标记撤销，不等待跨进程回复，不覆盖整个命令的运行时长。已启动的任务仍走原作业登记、查停及结果恢复 |
| 用户撤单 | 原 Gateway 命令和待确认记录同事务提交。宿主先拦截，再独立持久化，确认后才允许业务层处理这条撤单 | 两个提交入口共用核验。确认丢失或重启时按相同操作号重试。未结记录阻止相关工单，新旧协议不能借机重放。业务回执和真实作业停妥仍按原机制判断 |

**边界**　两次仅指这条两级链在授权稳定期间的首次上级查询。新派工、换代、重启、撤权或明确重试需要重新核实。不同部门和不同工单不共享许可。当前加速路径限按需取资料的 Worker 本地同步 Shell。异步终端、其他执行器、旧协议、跨部门领件、远端写入、合并和发布保留各自核验。已确定为同步启动的命令中途切到异步终端会被拒绝。

**恢复与切换**　宿主内存许可不落盘。原网关的 worker_stop_intents 只保存原命令号。宿主的 operation-stops.sqlite 保存组织、操作号、工单、决策和结清状态。启动先恢复未结记录。回执迟到时健康状态报告受影响数量并重试。原工单和派工绑定仍由业务库维护。内部 disable() 会废止缓存和在途核验，下次新命令恢复逐次核验及完整策略读取，保留最终启动检查。已经启动的命令不可重放。正式切换版本前须核清两端待办与原作业，未执行线上回退。

## 复测方法

从本地 40ef445 和当时未提交的工作区建立输入快照 8418ccf。隔离分支为 feat/operation-permit-v2，工作目录为 .artifacts/permit-v2/work。未推送或合并。使用 macOS、Node 24.24.0、pnpm 11.7.0 和本机已安装的 DSH。运行前把 JARVIS_DSH_PACKAGE 设为 DSH 的包目录，TMPDIR 设为真实路径的独立临时目录。

```sh
pnpm typecheck
pnpm build
pnpm test:operation-permits
node --test --test-concurrency=1 jarvis/process-runtime/operation-{changes,permits,recovery,stops}.test.mjs
pnpm exec vitest run --maxWorkers=2 tests/gateway.spec.ts tests/on-demand-operations.spec.ts tests/operation-scope.spec.ts tests/process-runtime-core.spec.ts tests/process-original-runtime.spec.ts tests/process-delegation.spec.ts
```

压测使用同版开关对照，关闭时恢复原四次上级查询及完整策略读取，两侧均保留最终启动保护。模型固定发起隔离任务，真实业务进程、工具注册、授权、Bash 执行和落盘均经过产品路径。每条命令追加到独立文件，核对进程创建次数与文件内容。测试从外部观察 IPC，在子进程按请求统计 SQL 时间。测量从工具请求到同步启动返回的耗时。并发时每条命令各自累计等待，整批耗时另计。不能把总降幅全部归因于上级核验，也不能据此推断线上模型调用、Token 或整张工单可节约多少。

## 复审与失败记录

- 首次实现只检查标记，复审指出检查完成到进程创建间仍可撤权。现使用同一把跨进程锁排序。关闭复用后曾复现已撤单的命令仍写入文件，保留 [失败样本](../../.artifacts/permit-v2/work/.artifacts/operation-permit-process/boundary-wEwIW1/evidence.json)。逐次路径现绑定所有原上级和启动时的撤权检查。
- 复审补充了两项保护。动态补件的最后一份需求消失时撤销其启动资格，按委派编号区分不同补件。删除本地标记失败时仍先通知宿主，未确认前不报成功。复审确认原阻断均已修复。链接插件从宿主安装位置核实实际执行器，已用真实隔离 DSH CLI 验证。
- [历史性能失败](../../.artifacts/permit-v2/work/.artifacts/operation-permit-process/check-dnNHkN/summary.json)中 17 项功能检查通过，串行 P95 从 59.81 升到 68.42 毫秒。最慢样本的额外等待多出现在授权返回后。后续分开计时作业登记、准备、等锁与持锁启动。未证明当时系统负载或某个组件是唯一原因。
- [分段计时复验](../../.artifacts/permit-v2/work/.artifacts/operation-permit-process/check-kcOmDo/summary.json)中，串行 P95 为 37.98 → 24.20 毫秒，三路并发为 90.38 → 65.04 毫秒。新版等锁 P95 分别为 0.39 和 0.37 毫秒。分段计时不能消除环境抖动。
- [强退恢复测试](../../.artifacts/permit-v2/recover9.log)从 10 项扩为 22 项，覆盖单独强退宿主、单独强退部门、同时强退、首次或最终回执丢失、事务中断、事务回滚后再次强退。使用真实 GatewayLedger、GatewayService、GatewayPump、fenceWorkerStop 和宿主撤单记录。测试程序控制重连、业务回执与时钟，不证明整体自动重连。
- 末次复审发现回执丢失后，定时重试与领取同一条撤单可能各发一次通知。[新增回归先复现](../../.artifacts/permit-v2/double-stop-repro.log)应发一次实际两次。现由重试路径处理延迟回执，领取时保留拦截。修正后[网关专项](../../.artifacts/permit-v2/target9.log) 41 项通过。

## 最终候选的实测数据

同一份隔离构建进行四组对照。[验收摘要](../../.artifacts/permit-v2/candidate/.artifacts/operation-permit-process/check-EGZ8Cx/summary.json)和[完整日志](../../.artifacts/permit-v2/check-9.log)显示 17 项通过，零失败、零跳过。下表时间均为毫秒。累计等待逐条相加，并发时可能大于整批用时。

| 执行方式 | 上级查询 | 上级 SQL get | 整批用时 | 累计等待 | 中位数 | P95 | 最大值 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 串行逐次 | 588 | 5880 | 7402.75 | 6371.44 | 41.33 | 65.28 | 108.48 |
| 串行复用 | 2 | 20 | 6201.24 | 4964.56 | 31.18 | 61.70 | 95.61 |
| 三路并发逐次 | 588 | 5880 | 5474.86 | 12711.81 | 84.13 | 128.82 | 158.66 |
| 三路并发复用 | 2 | 20 | 4822.90 | 9616.70 | 60.78 | 111.35 | 194.18 |

逐行重新核对原始文件。四组各 147 个不同输出，均只创建一次进程。每组执行部门的 policy、authorize、taskMaterials.check 各 147 次。复用组的两次上级查询分别来自管理部和集团。串行和三路并发累计等待分别下降 22.1% 和 24.3%，整批用时分别下降 16.2% 和 11.9%。并发组单条最大值上升 35.52 毫秒，同步持锁时间 P95 也有上升。测量期间另有本地测试运行，不能据此承诺所有负载下都加速。

## 回归边界与交接

- 本地输入为 8418ccf。候选目录 .artifacts/permit-v2/candidate 从隔离工作树逐文件复制，独立构建 lib，依赖复用本地安装。[构建](../../.artifacts/permit-v2/build9.log)及[类型检查](../../.artifacts/permit-v2/types9.log)通过。[宿主、变更与恢复](../../.artifacts/permit-v2/host9.log) 37 项通过。[DSH 执行入口和逐次路径](../../.artifacts/permit-v2/native-gate9.log) 12 项通过。[持续集成入口自测](../../.artifacts/permit-v2/rsi-gate9.log)通过，四项 Node 套件已列入该入口。真实 DSH 性能对照单独运行。
- [开发期间全量 Vitest](../../.artifacts/permit-v2/vitest6.log) 2366 项通过、12 项失败、79 项跳过。运行期间修改过网关和测试，此次不代表最终候选的完整检查。7 个飞书用例在仓库内临时目录生成的脚本被按 ES 模块解释，缺少 require 和 __dirname。将 TMPDIR 放到仓库外使用真实路径后，[来源模块](../../.artifacts/permit-v2/cli-tests9.log) 71 项全部通过。同次路由目录动态插入测试再次超过原 5 秒，单独运行时[原基线](../../.artifacts/permit-v2/route-base-check-9.log)和[最终候选](../../.artifacts/permit-v2/route-candidate-9.log)均通过，未修改时间限制。其他 3 项网关用例在最终候选重测通过。新增测试未登记到架构表造成的 1 项失败已补表。
- [开发期间原生集成](../../.artifacts/permit-v2/native-final.log) 176 项中 174 项通过。两项在未改动基线同样失败。[跨部门续办](../../.artifacts/permit-v2/base-delegation.log)用例中未取得预期的派工信息，仍有待交回的工作或求助。[PowerShell 后台作业](../../.artifacts/permit-v2/base-native-shell.log)因本机无 pwsh 无法启动。两项都没有计入通过。
- [最终候选专项](../../.artifacts/permit-v2/target9-all.log)将 TMPDIR 设在仓库外的独立真实路径，按上方 Vitest 命令使用 --maxWorkers=1 并增加 tests/docs.spec.ts 和 tests/class-docs.spec.ts，8 个文件共 116 项通过。全量 Vitest 的 12 个失败项均已分别通过复测。尚无最终候选的一次性全量通过记录，未完成整套 pnpm check。
- 交付终点是当前开发工作区的源文件、测试和说明。[交付清单](../../.artifacts/permit-v2/delivery.sha256)可与本地源文件逐项核对。未重建当前服务目录、更新 4318、推进真实工单、访问生产或调用付费模型。放行前仍需验证真实多部门任务在改派、补件、撤单和重连组合下的完整恢复，核清原生集成两项失败，并重新运行全套检查。没有执行发布或回退。
