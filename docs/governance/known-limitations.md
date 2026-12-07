# 已知限制与证据边界

每条记录版本、适用环境、事实或风险、影响、复验条件及关联任务。区分已复现缺陷、静态风险、未验证能力和已声明限制，过期结论重新核对。

2026-12-07，RSI 实验分支 13d5a42 及此前四轮。下列本地材料相对 SuperJarvis 工作区的 `.runtime/rsi-first-20261204/`。未随 Git 交付，其他机器缺失时须标未核实并重跑，不得用历史结论代替现状。

- 首轮至第四轮报告分别在 `RESULT.md`、`round2/RESULT.md`、`round3/RESULT.md`、`round4/RESULT.md`。第四轮工单复核见 `quality-review/recheck.json`。同一类问题上的环节验证没有证明无人值守、跨代提升或领先水平。
- 实验写回只支持单写者，强停后须人工对账。例外恢复见[缺陷登记](regression-register.md)。写回后的额外复验失败能否完整恢复仍需故障验证。
- 受信本地通道的文件摘要证明内容一致，不能单独证明模型身份。候选包不含完整实验客户端，无法据此认定产品可自主重跑该流程。
- 该版本默认测试配置不收集 RSI 专项。专项曾单独运行，完整检查未据此通过。后续必须统一接入并在干净检出复验，记录环境、缺依赖和跳过项。

## 第五轮更新（2026-12-07）

以下仅适用于隔离研发工作树，前四轮记录仍按当时版本解释。证据在上述工作区的 round5 目录。

- [R1–R3](regression-register.md) 已按包级故障复验。多进程互斥只覆盖经同一工作树打包入口启动的调用，不能锁住编辑器。写回归档和健康复验纳入回退范围。独立客户端在提交后另做审计，审计失败不能假定已自动撤销。b8d9daf 新检出复用现有依赖，类型检查、构建和当时的恢复专项 13 项通过，见 clean-recovery-summary.json。此记录不含后续新增的两项源码复验。
- 后续受控试验见 bound-feedback-verified.json、source-rebuild-red.log、source-rebuild-green.log 和 source-resume-green.log。旧回执和新回执不可混用，见[复核说明](../rsi-package.md)。
- 真实模型只参与由测试程序给出错误起稿后的修订，见 revision1-proof.json 和 verify-review-replay.log。独立授权的第二组工单使用受控提案，见 revision-after-green2.log 和 revision-final-proof.json。两组各有一次结束后请求被拒。未证实生产授权、无人值守或自由源码开发。绑定已创建但提交无回执时禁止自动重派，仍需核对原工单。
- 默认检查已串接 RSI 专项。空文件和跳过的反例见 empty-red.log、empty-green.log。归档、权限及旧格式反例见 gate-review5.md。专项通过不代表干净检出、全仓或发布检查通过。
- 升级仍缺少实际运行实例的版本、历史和任务接管证据，见 instance-plan.md。跨代数据收集和可比基准仍缺失。
