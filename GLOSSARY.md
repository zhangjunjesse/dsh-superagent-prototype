# SuperJarvis

这里记录 SuperJarvis 组织派工使用的术语。任务引擎已有的业务术语见[领域模型](docs/001-domain.md#glossary)。

## Language

**全局凭据**　在一个 SuperJarvis 工作区内由所有项目和组织共用的密码、令牌或密钥。模型只查询变量名和描述。受信任的程序按变量名在本次执行时获得值。详见[全局凭据决策](docs/adr/0005-global-credentials.md)。

**直属下级**：从当前 SuperJarvis 往下一层的完整 SuperJarvis 实例，有自己的职责和 Worker。

**Agent Worker**：当前组织中直接执行所分配任务的 Worker。

**虚拟 SuperJarvis Worker**：当前组织中代表某个直属下级的派工入口。任务经这个入口交给下级实例后，由下级在自己的 Worker 中选择执行者。

**组织名称全系统唯一**：除普通 Worker 外，整个 SuperJarvis 拓扑内（含集团中枢 `root`）所有组织的名称在去除首尾空白、Unicode NFKC 归一化并忽略英文字母大小写后不可重复；加载历史遗留配置时保留兼容，新建、复制及后续改名均受此唯一性约束。

**复制种子（Copy Seed）**：复制组织时写入新组织状态目录的 `copy-seed.json`（仅包含经净化校验的 Settings/Prompts/Machine 配置与 `origin` 元数据，不包含任何认证凭据或 CLI 绝对路径），在副本首次启动或离线打开管理配置时按 `requestId` 幂等消费；消费失败时转为 `copy-seed.failed.json` 阻止业务启动并允许重新应用或放弃。

**复制计划摘要（Copy Plan Digest）**：由 `POST /jarvis/api/system/copy-plan` 基于源配置状态、名称映射、仓库映射、替换规则及取消勾选的命中项 ID 集合计算的规范 SHA-256 摘要，提交创建时由服务端重新核验并校验修订号，防止预览与实际提交结果漂移。

**结构化移动阻塞项（Structured Move Blockers）**：更换组织直属上级遭遇进行中工作（`topology.activity`、原生/Bridge/宿主周期 `capabilityActivity`、前台 `foregroundRequests` 与 `topology.prepare`）时返回给客户端的完整无截断对象数组（`{ kind, instanceId, organization, ticketId, title, status }`），供前端按组织分组展示并跳转核查。
