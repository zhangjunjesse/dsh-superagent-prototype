# 首轮 RSI 实验 · 检查 SuperJarvis 自己的发布包

在独立的研发工作树运行。使用仓库要求的 Node、已安装的项目依赖、npm 和 tar。先运行 `pnpm build`。下列命令使用 npm 自己的打包规则，须从仓库根目录调用。

|命令|行为|
|---|---|
|`npm run rsi:package -- --check`|检查真实压缩包并启动临时页面。发现测试脚本时退出失败。|
|`npm run rsi:package`|发现测试脚本时在本次实验目录内修复并验证，不写回源码。|
|`npm run rsi:package -- --apply`|验证成功后再把递归排除规则写回工作树的 package.json。已有修复时不再写入。|
|`npm run test:rsi`|在构建后运行规则、实包、二次执行和回退测试。|

程序使用现有的测试排除规则推导修改。只有 Jarvis 的 dsh、process-runtime 和 operation-logs 目录下已存在直接排除规则且实包漏入嵌套测试时，才自动扩大对应规则的匹配深度。它不调用模型，不改源码测试，也不自动提交 Git。

每次运行都在 `.artifacts/rsi-package/run-*/` 保存独立记录。查看命令输出中的 dir 和该目录的 result.json。before 与 candidate 存放归档及解包内容。active.json 只选择本次实验使用的包，供短时进程加载。新版从自己的包里执行同一检查。页面、资源或保留文件摘要发生变化时不得写回。切换后的验证失败会恢复先前选择并重新验活。

仅在没有其他写入者的工作树使用 --apply。程序会在写回前复核源清单。若进程被强制中断，先对照 original.json、source/package.json 和工作树确认当前状态，重新运行 --check。遇到磁盘故障需先恢复写入能力。记录和副本可能占用较多磁盘空间。

本实验复用工作树依赖，只监听本机随机端口。它验证了可重复的打包规则改进和页面运行路径。它没有执行通用自主编程、常驻 DSH 换版或生产数据迁移。

## 第二轮 · 交给原生研发工单

先构建，然后运行 `npm run --silent rsi:observe`。命令只观测。正常包返回 `unchanged`，退出码为 0。发现嵌套测试时返回 `awaiting-authorization`，退出码为 2。查看输出中 `research.request.text` 的原文和观测编号。检查失败的退出码为 1。

在已接入组织的受信宿主中，调用 [researchPackage](../scripts/rsi-research.mjs)。宿主需要 npm 运行环境、独立工作树 root、当前 JarvisGateway 实例 gateway、当前会话 agent 和获准交付的研发组织 developerId。网关从已保存的用户轮次和当前会话事件核对请求原文，并检查工具开关。只传 root 时只记录请求。后台事件不能代替用户授权。

1. 观测编号绑定实包和源清单。首次派单保存原始消息标识。同一轮次重试由 Gateway 返回原工单。同一会话的新轮次再次确认相同原文时，只读取原回执并查询进展。若回执不明，保留原绑定，禁止重派。默认立即查询一次。若返回 waiting-for-work，保留原请求和回执。单次 waitMs 最多 30000 毫秒，等待超时不代表工单失败。
2. 工单完成后只接受指定研发组织登记的唯一 rsi-package.json 版本。逐项核对归属、长度、摘要和观测编号。交付只允许替换既有的测试排除规则。错误交付会被拒绝，不会切回第一轮自动修复。
3. 再次打包确认研发期间输入未改变。按第一轮标准独立验收，默认只切换实验包。实际写回独立工作树还要求宿主明确传入 apply 为 true。工单授权本身不授予写回、推送或部署权限。

运行 `npm run test:rsi:native` 可在已安装 DSH 的机器上复演。必要时通过 JARVIS_DSH_PACKAGE 指向本地 DSH 包。复演使用临时组织、测试用户轮次和受控模型，真实执行派单、委派、文件读写、版本登记和实包复验。测试覆盖正确方案及误删运行文件的错误方案。证据保存在 `.artifacts/rsi-native-*/native-result.json`。此入口没有连接日常实例或常驻监听器。
