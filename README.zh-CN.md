# StealthCDP

面向 AI Agent 原生设计的低痕迹 Chrome、Chromium 与 Edge 自动化引擎：基于 Chrome DevTools Protocol（CDP），零 WebDriver、零 `Runtime.enable`、零 `DOM.getDocument`，提供独立的 [`stealthcdp/raw`](docs/zh-CN/raw-sessions.md) 底层协议入口、按意图拆分的 [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28) 服务端（`stealthcdp-mcp`），以及零 Schema Token 开销的 `stealthcdp` 命令行客户端。

[English](README.md)

如果 StealthCDP 对你有帮助，欢迎在 [GitHub](https://github.com/jaykwok/stealthcdp) 点一颗 ⭐ 支持项目持续演进。

## 快速开始

### 1. Node.js API

```sh
npm install stealthcdp
```

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true });
const tab = await browser.newTab('https://example.com');
console.log(await (await tab.waitForSelector('h1')).text());
await tab.screenshot({ path: 'page.png', fullPage: true });
```

### 2. MCP 服务（Claude Code、Codex、Cursor 等）

在任意 MCP 客户端配置中接入 `stealthcdp-mcp`（单端点自动协商 `2026-07-28`、`2025-11-25` 与 `2025-06-18`）：

```json
{
  "mcpServers": {
    "browser": {
      "command": "npx",
      "args": ["-y", "--package=stealthcdp", "stealthcdp-mcp"]
    }
  }
}
```

或启动支持多租约鉴权的 Streamable HTTP 服务（`/mcp`）：

```sh
export STEALTHCDP_MCP_TOKEN="$(openssl rand -hex 32)"
npx -y --package=stealthcdp stealthcdp-mcp --http --port 3100 --input-mode human --remote-handoff
```

### 3. 零 Token CLI

具备终端能力的 Agent 可完全跳过 MCP 工具 Schema 开销，基于同一套执行内核操作本地守护进程：

```sh
stealthcdp daemon start --input-mode human
stealthcdp open https://example.com --snapshot true
stealthcdp snap --mode diff
stealthcdp shot preview.jpg
stealthcdp tools
stealthcdp daemon stop
```

## 核心特性

- **默认静默 CDP。** 默认使用 `transport: 'pipe'` 启动（不暴露本地 TCP 调试端口），禁用 `AutomationControlled`，默认路径绝不发送 `Runtime.enable`、`Runtime.addBinding`、`Console.enable`、`Debugger.enable` 或 `DOM.getDocument`。
- **完整 iframe 与闭合 Shadow DOM 穿透。** 同进程与跨进程 `<iframe>`（OOPIF）路由至独立 CDP 会话；CSS（含 `>>>` 穿透组合符）、XPath、文本与原生 ARIA `{ role, name }` 查询均支持穿透 open 与 closed Shadow DOM。
- **可信且拟人的交互输入。** 每次操作前校验可见性、稳定性与命中测试，已发出的输入绝不重放。可选 32 位 Mulberry32 种子驱动的 `human` 模式，提供可复现的 Fitts/最小加加速度曲线、微颤、HTML5/指针拖拽与字素级打字。
- **统一运行时内核 + 长连接强类型客户端 + 精简 MCP/CLI 薄壳。** 默认 10 工具 `agent` 核心加按需扩展（含原生并发 `browser_fetch`、`browser_run_script` 等），严格只读的 6 工具 `--read-only` `inspect` 模式，一等公民本地长连接客户端 `stealthcdp/client`（`connectDaemon`、`ensureDaemon`、`daemonStatus`、`DaemonClient`、`ToolCallError`）彻底消除 CLI 冷启动与 Windows `cmd.exe` 转义坑，与 Client/MCP 参数 1:1 对齐的直连 RPC CLI（`daemon ensure|status`、`open --ephemeral`、`fetch --save-as`、`run --concurrency parallel`、`act`、`call`），以及支持写者优先共享读车道的有界多标签页并行调度（`--max-concurrent-tabs`，默认 `4`）。

```mermaid
flowchart TD
  app["业务代码"] --> api["stealthcdp<br/>Browser · Context · Tab · Element · Locator"]
  agent["AI 智能体"] -->|"MCP"| mcp["stealthcdp-mcp<br/>stdio · HTTP /mcp · socket"]
  agent -->|"CLI 或长连接 IPC"| cli["stealthcdp CLI · stealthcdp/client<br/>DaemonClient · 本地直连 RPC"]
  mcp --> runtime["统一运行时内核<br/>会话 · 多页调度 · 快照 · 操作执行"]
  cli --> runtime
  runtime --> api
  rawApp["底层协议代码"] --> raw["stealthcdp/raw<br/>TargetSession · IsolatedWorld · InputScope"]
  api --> input["输入层<br/>队列 · 校验 · 状态回收"]
  api --> conn["CDP 连接层<br/>会话路由 · 超时 · 排空"]
  input --> conn
  raw --> conn
  conn -->|"Pipe 或 WebSocket"| chrome["Chrome · Chromium · Edge"]
  chrome --- pages["页面、OOPIF、Dedicated/Shared/Service Worker"]
```

## 常见用法

### 表单、Shadow DOM 与跨帧操作

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true });
const tab = await browser.newTab('https://example.com');
await tab.locator({ role: 'textbox', name: 'Email' }).fill('alice@example.com');
await tab.locator('my-modal >>> button.confirm').click();
```

### 截图与 Set-of-Marks 标注

```sh
# 轻量视觉预览（默认：jpeg q80、maxWidth 1280）与无损原图归档
stealthcdp shot preview.jpg
stealthcdp shot report.png --preset original
stealthcdp shot full.jpg --full-page

# 按 CSS/ARIA 定位器截取单个元素（支持子 iframe 及超出视口高度的长元素）
stealthcdp shot card.png --css "#pricing-card" --frame-name billing

# 仅在服务端 downloadDir 落盘，零 Base64 图像回传（自动 returnImage=false）
stealthcdp shot --save-as archive.png --preset original

# Set-of-Marks 标注截图（高对比 5x7 字体与防重叠标签排版，仅支持 PNG）
stealthcdp shot marks.png --marks interactive --include-frames
```

## 包入口与 MCP 工具集

| 入口 / 命令          | 用途说明                                                                                                                                             | 详细指南                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `stealthcdp`         | 高层 `Browser`、`BrowserContext`、`Tab`、`TabScope`、`Frame`、`Element`、`Locator`、`Network`、`Route`、`Download`、`encryptState`/`decryptState`    | [核心 API 指南](docs/zh-CN/api.md)                                     |
| `stealthcdp/raw`     | 非托管 `attach: 'none'`、`TargetSession`、`IsolatedWorldPool`、`parseDOMSnapshot`、`hitTestPoint`、`InputScope`、`Composition`、`createCommandGuard` | [原始 CDP 会话](docs/zh-CN/raw-sessions.md)                            |
| `stealthcdp/testing` | 无需启动浏览器的离线测试桩 `ScriptedChrome`                                                                                                          | [离线测试](docs/zh-CN/api.md#错误体系与离线测试stealthcdptesting)      |
| `stealthcdp/client`  | 本地守护进程多路复用长连接客户端（`connectDaemon`、`ensureDaemon`、`daemonStatus`、`DaemonClient`、`ToolCallError`）                                 | [长连接客户端](docs/zh-CN/mcp.md#长连接守护进程客户端stealthcdpclient) |
| `stealthcdp-mcp`     | 双时代 MCP 服务端（`stdio`、Streamable HTTP `/mcp`、本地 `socket`）                                                                                  | [MCP 与 CLI 指南](docs/zh-CN/mcp.md)                                   |
| `stealthcdp`（CLI）  | 共用同一 MCP 内核的零 Token 本地终端与守护进程管理工具                                                                                               | [MCP 与 CLI 指南](docs/zh-CN/mcp.md)                                   |

默认 **`agent` 工具集**（`AGENT_MCP_TOOLS` 与 `BROWSER_MCP_TOOLS` 宿主门控扩展）：

- **观察工具（`INSPECT_MCP_TOOLS`，也是 `--read-only` / `toolset: 'inspect'` 的独立只读工具集）**：`browser_tabs`、`browser_snapshot`、`browser_find`、`browser_read`、`browser_wait`、`browser_screenshot`。
- **导航与交互**：`browser_navigate`、`browser_act`、`browser_dialog`、`browser_close_tab`。
- **按需扩展（`--extensions`，或 `--extensions none` 仅核心）**：满足宿主前提时默认启用 `downloads`（`browser_downloads`）、`evaluate`（`browser_evaluate`）与 `handoff`（`browser_handoff`）；`fetch`（`browser_fetch`）、`run_script`（`browser_run_script`）、`network`（`browser_network`、`browser_capture`、`browser_response_body`）、`console`（`browser_console`）与 `admin`（`browser_admin`）按需开启。

## 运行要求

- Node.js `>=26.15.0`。
- Windows、macOS 或 Linux 上的本地 Chrome、Chromium 或 Microsoft Edge（自动探测，或通过 `CHROME_PATH` / `executablePath` 指定）。
- 有头模式需图形显示环境；无显示器服务器可传 `headless: true`（`--headless`），Linux 亦可启用 `XvfbSession`（`--virtual-display`）。

## 本地开发与验证

```sh
npm ci
npm run check            # 源码与测试类型检查、browser-runtime 隔离校验、架构边界校验与双语文档对齐校验
npm test                 # 基于 ScriptedChrome 的离线单元测试
npm run test:integration # 真实 Chrome 集成测试
npm run test:dist        # 构建产物打包验证与 HTTP / 原始会话冒烟测试
npm run format:check
```

## 文档导航

所有指南均同步维护英文与简体中文版本，并由构建闸门自动核验结构一致性：

| 指南                                                                      | 内容概要                                                                                                                       |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [核心 API](docs/zh-CN/api.md)（[EN](docs/api.md)）                        | `Browser`、`BrowserContext`、`Tab`、`TabScope`、`Frame`、`>>>` 与 ARIA 查询、`Element`、`Locator`、`Network`、`ScriptedChrome` |
| [可信输入](docs/zh-CN/input.md)（[EN](docs/input.md)）                    | `InputPolicy`、Mulberry32 拟人轨迹、`Mouse`、`Keyboard`、IME `Composition`、`PresentationLease`                                |
| [环境与 Worker](docs/zh-CN/environment.md)（[EN](docs/environment.md)）   | 协议卫生、HiDPI 视口、三类 Worker 统一对齐、`ProxyForwarder`、`XvfbSession`、一致性诊断                                        |
| [原始 CDP 会话](docs/zh-CN/raw-sessions.md)（[EN](docs/raw-sessions.md)） | `stealthcdp/raw`、`attach: 'none'`、`TargetSession`、`IsolatedWorldPool`、闭合 Shadow DOM、`DOMSnapshot`、`hitTestPoint`       |
| [MCP 与 CLI](docs/zh-CN/mcp.md)（[EN](docs/mcp.md)）                      | 快速上手配方、`browser_screenshot` 与 Set-of-Marks、`open` 退出自恢复、零 Token CLI 与安全沙箱                                 |
| [性能基准与审计](docs/zh-CN/benchmarks.md)（[EN](docs/benchmarks.md)）    | `bench:mcp`、`bench:audit`、`bench:worker-environment`、`bench:ax-subtree`、`test:soak`                                        |

版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

Apache-2.0，详见 [LICENSE](LICENSE)。
