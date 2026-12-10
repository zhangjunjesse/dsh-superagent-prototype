# RSI 换机开发交接 · 2026-12-08

从分支 `codex/rsi-handoff-20261208` 接续。总目标和验收标准见 [AGENTS.md](../../AGENTS.md)。[24 项跟踪表](rsi-review-tracker.md)保留全部开放问题。当前工作停在第 19 轮 TDD 红测。

## 已有进度

| 提交 | 在原环境核实的结果 |
|---|---|
| `2e66d01` | 最近一次完整门禁通过。常规测试 2128 项通过、1 项按平台跳过，RSI 测试 218 项通过。 |
| `9e6ac57` | 工单 `JW-4dc79b0cd15c` 的同一候选在隔离安装中经历旧版、候选、重启、回退，四次为同一会话。同一预算输入的比较结果依次为否、是、是、否。版本选择和发布操作由操作者控制。此提交的完整门禁退出 1，常规测试 2127 项通过、1 项跳过、1 项超时，后续 RSI 门禁未运行。超时项在 `tests/process-live-routing.spec.ts`，用例名以 `adds a target before an existing catalog entry` 开头，限时 5 秒。超时原因待查。 |
| `22b0a3b` | 修复宿主回执的原始字节校验。改动末尾换行的专项先失败、后通过，独立审查核对了四份原回执。本提交尚无独立全检通过记录。 |
| `c3315fd` | 第 19 轮的界面、HTTP 与原生接续测试。重新打开同一会话和数据库后，原工单仍存在，开发建议缺少对应工单引用。原生红测已复现。服务端和界面实现待接续。 |

## 新环境起步

原机使用 Windows、Node.js 24.22.3 和 pnpm 11.7.0。已安装的 DSH 包为 `@deepseek-ai/dsh@0.2.1-rc.5`。原生测试使用独立临时实例。`JARVIS_DSH_PACKAGE` 可指向新机上已安装的 DSH 包目录。浏览器实测另需 Chrome 和 Playwright，相关选项见 [RSI 运行说明](../rsi-package.md)。

```sh
pnpm install --frozen-lockfile
pnpm build
node --test --test-name-pattern="RSI suggestions recover only readable receipts" jarvis/dsh/instance-lifecycle-api.test.mjs
node --test --test-name-pattern="existing research" jarvis/chat-send-ui.test.mjs
node --test --test-name-pattern="chat submits a discovered failure" scripts/rsi-intake.native.mjs
```

让开发建议读回当前会话中已受理的工单，并按调查、复验、起稿、返修分别匹配。点击已有工单应打开详情。切换会话、代次或失去查询权限时，应停止显示原工单。重复发送相同请求必须仍只有一张父单和一张子单。专项通过后，从干净检出运行 `pnpm check` 并记录退出码。完整跨代接力仍待独立验收。

原机的逐轮原始日志在工作区 `.runtime/rsi-first-20261204/round18` 和 `round19`。其中第 18 轮有 `audit-final.md` 和 `check/full-check-status.json`，第 19 轮有 `native-history-red.log` 和 `server-red.log`。这些本机日志、DSH profile、会话数据库和凭据均独立于 Git。新环境开发使用隔离实例。
