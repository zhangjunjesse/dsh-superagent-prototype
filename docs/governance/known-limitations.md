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
- 首次外部探针 p6 复制了带重放副本的候选目录，撤回纯发行包结论。p7 从原始归档独立安装，文件 147→142，见 instance-probe/README.md。与下列仓库测试的输入不同。
- 仓库内 `scripts/rsi-instance.e2e.mjs` 另造一个误收文件，143→142。installed-live1.log 首次未识别实际用户消息，修正本机回显模型后，installed-live3.log 两项通过，installed-reject1.log 五项通过。真实 DSH 宿主加载旧版、候选版，再分别重启候选版或回退旧版。两组各保留三条测试对话，见 installed-summary.log 和 installation-review.md。独立核对覆盖归档、进程记录及 SQLite 历史。模型、授权和停启编排仍受控，未证明真实工单、持久在线、强停后自动恢复、自主触发或跨代提升。
- 实例实验遇到停机或历史不明会停止并保留实验目录。恢复过程中再次中断、所有回执介质失效、身份认证和外部包安全均不在已验范围。生产实例及其凭据不参与测试。

## 第六轮（2026-12-07）

本机证据位于隔离仓库同级 round6。以 bound-dev-red.json、bound-scenario-red.json、green-*.json、verified.log 和 final-development.json 为准。旧版实现取自 a4812d0，叠加本轮测试和观测器。度量与日志各有四项失败，两次均复现。只替换两个实现文件，原用例全部通过。指定日志场景重复同一测试集，不重复计数。工单对照仅工作树换行符不同。旧版试跑记录未绑定测试清单，不能用作修复证明。

研发入口观测依赖本地受信测试，无法发现没有断言覆盖的问题，也不证明运行身份和未见任务能力。观察到的测试名会保存在本地。日志脱敏仅覆盖已验证格式，不保证任意文本保密。页面测试 jarvis/operation-logs.test.mjs 等待“正在处理”超时，旧版同样 13/14，见 operation-logs-github-ui-head.log。该页面测试独立于归档套件。本轮未执行完整 pnpm check:rsi 或 pnpm check。
