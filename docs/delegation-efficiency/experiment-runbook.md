# 委派效率实验入口

本入口保留[实验协议](../delegation-efficiency-experiment-protocol.md)的 v1 口径。v2 按[实际成本要求](preparation-reuse-spec.md#最终验收和实际成本)分别登记整单、尝试、请求和逐笔账单。校验器只读取已经授权产生的文件，不调用模型、网络、GitHub、CI 或业务运行时，也不会创建计划或发起重放。

## 离线重放

离线账本的 `phase` 必须是 `offline-replay`，`externalCalls` 必须为 `0`，证据路径必须位于 `replay/`。它只能证明计量、配对、失败保留、缓存分层和证据完整性。报告固定为 `component-only`，不得宣称真实模型、费用或端到端收益。

## 真实校准

真实校准的 `phase` 是 `real-calibration`，必须固定 6 对和 12 次基本运行。两臂的 `conditions`、输入、权限、提示词、工具、模型、依赖、数据和机器条件必须一致，只有基线与候选提交不同。冷、热和未知缓存状态分层记录，未知状态不进入性能分母。失败、取消、超时、重试、人工介入、缺量和账单缺失都必须保留。

真实调用由获授权的隔离环境负责。校验器不持有外部凭据，也不会替实验者执行外部动作。没有完整外部回执和账单时，结果保持 `partial` 或 `inconclusive`。

## v2 运行前冻结和独立核对

运行前由独立审批方保留方案文件和原始字节的 SHA-256，向复核人单独提供获批摘要。校验器不会把汇总表内的摘要、核验状态或上次报告当作批准凭证。任何一方都不能在运行后从结果倒推、补签或重新批准本次方案。

1. 方案 JSON 固定 `schemaVersion: 2`、`approvalId`、`frozenAt`、`experimentId`、`phase`、`comparison`、`baseline`、`candidate`、`conditions`、`budget`、`stopConditions` 和 `pairs`。冻结时刻和各次尝试的 `startedAt` 同用 Unix 毫秒，冻结须早于全部尝试。两版分别绑定提交和安装包摘要。每对按原顺序登记 `{ pairId, scenario, baseline: { runId }, candidate: { runId } }`。完整场景包括原检查项、岗位、版本、操作摘要、输入与权限摘要、提示词与工具摘要、缓存分层及公共条件。
2. 公共条件含 `provider`、`model`、`environment` 和四份 SHA-256。用 `modelParametersDigest` 固定模型参数，`dependenciesDigest` 固定依赖，`dataDigest` 固定数据快照，`machineDigest` 固定机器和并发设置。方案和账本逐项一致。其余已冻结字段也须完整保留。
3. 同条件校准用 `same-conditions`，不得带 `changePlan`。整套变化用 `full-change`，另行冻结 `changePlan`，含同一个 `approvalId`、差异说明 `differences` 及 `baseline` 和 `candidate` 两组各自的 `promptDigest`、`toolsDigest`。输入和权限保持相同。整套比较始终单列，不能证明单项提速。
4. 每份原始尝试回执和每份原始业务作业回执均由实际执行方在运行时记录 `planSha256`、`comparison`、`experimentId`、`pairId`、`scenarioId`、`side`、`runId`、`workRef`、`version`、`conditions`、`cacheState` 和 `observed`。其中 `side` 为 `baseline` 或 `candidate`，`version` 是这组实际运行的提交与安装包对象。每份 `observed` 分别实录 `inputDigest`、`permissionDigest`、`promptDigest`、`toolsDigest`。保留原始请求、账单、业务操作和交付回执的校验。失败、重试和取消也需核对。

v2 只提供汇总或缺少独立冻结方案时，保留原始账务和故障统计，`conditionsVerified=false`，可比对数为零，同条件校准报告为 `inconclusive`。已记录的条件冲突直接拒收。传入冻结方案后，任一原始文件缺字段、绑定错误、晚冻结或摘要不符均拒收。历史文件不回填，v1 不接受伪装成旧格式的 v2 记录。完整对照仍需独立核查审批、计时来源和作业实况。校验器能查证文件之间的一致性，无法证明提交者拥有审批权或执行现场真实。所有报告保持 `performanceClaimAllowed=false`。

任一组最终执行未成功或未通过验收，才计入 `failedPairs`。任一组缺费用记录，才计入 `missingCostPairs`。未核实方案或缓存状态未知的样本不参与比较，仍须按实际结果统计成败和费用。费用为零的账单照常核算，基线为零时不计算相对降幅。未及执行业务操作便失败的运行，也须在该组和原始尝试回执中保留同一个非空 `workRef`。带 UTF-8 BOM 的 JSON 与普通 JSON 沿用相同的版本识别和字段核对，摘要仍覆盖文件全部原始字节。

## 校验命令

```sh
pnpm delegation:experiment /path/to/ledger.json
node scripts/delegation-experiment.mjs /path/to/ledger.json
node scripts/delegation-experiment.mjs /path/to/ledger.json /path/to/approved-plan.json "$APPROVED_PLAN_SHA256"
node --test scripts/delegation-experiment.test.mjs
```

前两条命令用于原账本与证据核对。第三条用于带审批摘要的 v2 复核，摘要取自独立审批记录。程序入口为 `evaluateExperiment(input, { directory, planFile, approvedPlanSha256 })`，`directory` 指向账本目录。单独调用 `verifyEvidenceFiles` 只核对文件，不能给汇总表授予可比资格。仓库不保存凭据、用户正文或未授权外部日志。
