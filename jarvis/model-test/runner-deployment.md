# 通用模型验证运行器

## 运行边界

宿主运行 `runVerification`，从当前授权定位项目仓库、完整提交、验收项、模型和两个可信 Linux 镜像的本机 SHA-256 ID。只有宿主转发函数可以向提供方发请求。候选应用和浏览器在不同容器运行，共用本轮[仅回环的网络](https://docs.docker.com/engine/network/drivers/none/)。浏览器容器采用 Docker 的[共享网络命名空间](https://docs.docker.com/engine/network/#container-networks)。两容器均使用只读根文件系统、独立临时目录、非特权用户，没有宿主文件挂载、宿主端口或外部网络。

主机要求可用的本机 Docker、Linux 容器、可信的 Git 和 Node 24。镜像内部需要 Node 24、Debian 的 timeout。浏览器还需要可用的 Chromium 沙箱和匹配的 puppeteer-core。宿主未提供相应能力时停止实测。不得向 Worker 开放 Docker 套接字、受信镜像构建目录或凭据服务。运维应将执行账号与候选及 Worker 的系统身份隔开，避免把 Docker 或密钥管理权限间接交给项目脚本。Chromium 沙箱启动失败时按[官方排错说明](https://pptr.dev/troubleshooting)修复受信运行节点，保留隔离约束。

## 准备镜像

由受信运维在独立环境准备两个专用构建目录。构建上下文不得使用待测仓库、项目数据目录或私有账号配置。下列文件需经人工或已有发布机制审查，依赖通过锁文件固定，禁止放入真实密钥或用户数据。

| 目录 | 内容 |
| --- | --- |
| `application/` | 审核过的依赖清单与锁文件，及从 [runner-start.mjs](runner-start.mjs) 安装为 `start.mjs` 的启动模块。非标准应用提供相同接口的启动适配器。 |
| `observer/` | 独立的依赖清单与锁文件，包含运行时依赖 puppeteer-core。把 [runner-scenarios.mjs](runner-scenarios.mjs) 安装为 `scenarios.mjs`，另放入经审核的 `cases.json`。 |

从本目录运行以下命令。设置 `BASE` 为已经确认的含摘要 Node Debian 基础镜像名称，`CONTEXT` 为准备好的可信目录。构建不涉及付费模型。记录两个镜像的实际 ID，选用已审核版本并控制其生命周期。

```sh
docker build --build-arg "BASE=$BASE" -f runner.Dockerfile --target application --iidfile application.id "$CONTEXT/application"
docker build --build-arg "BASE=$BASE" -f runner.Dockerfile --target observer --iidfile observer.id "$CONTEXT/observer"
```

独立观察镜像的 ID 填入宿主 `image`，应用镜像 ID 填入宿主 `scenario.applicationImage`。两者必须不同。验收项必须由可信派工记录匹配，不能让模型自行指定脚本、镜像、仓库、分支或环境。

## 应用侧

宿主用 Git 对象读取 `scenario.files` 列出的确切提交文件。文件名使用普通相对路径，不接收目录、软链接、隐藏路径、敏感文件名或二进制依赖目录。每项需审查实际内容，文件名检查无法识别写在源码中的个人信息。当前一次支持 1 到 1000 个文件，合计 Git 对象批响应上限 32 MiB。超限或缺失会停止验证，应据实处理依赖和资源，不能静默删减。

应用容器解包到 `/tmp/app`，通过镜像中 `/opt/verification/start.mjs` 的 `start({id,root})` 启动真实应用。默认调用候选 `server.mjs` 暴露的 `createServer({acceptanceId,model,baseURL,origin,dataDirectory})`，应返回标准 Node HTTP 服务器。自有启动模块需要等待服务监听后再返回，启动日志不要写入标准输出。合成用户、数据和临时库只在本次验证中使用。

- 页面监听 `MODEL_TEST_ORIGIN` 指定的回环地址，端口 3030。
- 实际应用通过 `MODEL_TEST_BASE_URL` 对应的回环端口 3031 向 `/chat/completions` 发送非流式 JSON POST。模型由 `MODEL_TEST_MODEL` 指定。候选中没有具备授权能力的密钥。若 SDK 要求非空值，适配器只能使用无授权作用的占位值。
- 观察端只接收批准的正文。目标地址、认证信息及费用由宿主决定。应用传入的请求头不会传给提供方。当前只支持合成输入及模型转发环节支持的协议。首次调用前还须核对授权范围、模型和费用额度。

## 浏览器侧

宿主 `scenario` 包含下方 `step` 的全部字段，另有 `applicationImage` 和 `files`。可信镜像加载 `cases.json` 并逐项匹配这七个字段。以下为独立示例，仅说明配置格式，未声称该示例是任何实际项目的验收。

```json
[
  {
    "step": {
      "id": "compose.confirm",
      "sopRevision": "reviewed-1",
      "channel": "browser",
      "role": "编辑",
      "entry": "工作区",
      "action": "提交合成文本并确认保存",
      "expected": "已保存"
    },
    "prepare": [{"type": "type", "selector": "#input", "value": "示例"}],
    "submit": "#submit",
    "path": "/api/compose",
    "request": {"text": "示例"},
    "messages": [{"role": "user", "content": "示例"}],
    "output": ["text"],
    "receipt": ["providerRequestId"],
    "rendered": "#preview",
    "confirm": [{"type": "click", "selector": "#save"}],
    "persisted": "#saved-content",
    "status": "#status"
  }
]
```

默认适配器检查完整用户请求、真实转发回复的内容和请求编号、页面结果、确认操作和刷新后的业务状态。请求及响应只保留绑定本步骤的摘要。模型调用未发生、回复与页面不符、回执错配、重放或缺少业务变化证据均不能通过。

多轮工具、结构化返回、不同登录流程等场景由受信镜像的 `scenarios.mjs` 默认导出以验收项 ID 为键的对象。每个场景提供 `step`、`maxRounds`、`path`、`method`，以及下列方法。需逐项独立审核业务断言。不得导入候选脚本或用其自报结果代替观察。

| 方法 | 要求 |
| --- | --- |
| `prepare({page,origin})`、`trigger({page,origin})` | 在真实浏览器准备合成数据并触发用户操作。 |
| `match(request)` | 同步核对操作的实际浏览器请求和已允许数据，仅明确返回 true 才打开本次转发。 |
| `approve({request,body,transcript})` | 每轮同步核对模型输入和此前工具结果，仅允许本次业务操作和合成输入。 |
| `consumed(response)` | 从真实业务 HTTP 响应提取已消费的模型正文或完整工具调用数组 `[{name,args}]`，与提供方最后一轮逐项比对。 |
| `trace({request,response,transcript})` | 核对真实请求标识、工具副作用及前后次序，返回布尔值。原运行器另检查各轮工具 ID 和参数连续性。 |
| `verify({page,origin,request,response,transcript})` | 独立观察提交前后页面和真实业务数据，返回实测文字。不得直接返回预填的 expected。 |

## 验证与停用

`node --test jarvis/model-test/runner.test.mjs` 离线核对 Git 提取、容器参数、错误隔离、跨步骤回执、模型错配和持久化观察。测试使用临时仓库、受控消息和浏览器替身，不能证明容器、真实页面或真实提供方通过。部署前需在目标环境实测两张同一项目的授权工单，保留脱敏回执并独立确认取消、错版、预算、同一调用重复、容器退出清理和服务重启行为。先用受控凭据验证无泄露。真实调用另需授权的测试账户与预算。停用时先撤销连接和任务，核清未结算请求，再按作业确认两个容器已退出。禁止在未知结果时重新付费调用。
