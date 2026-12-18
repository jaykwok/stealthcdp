# StealthCDP

面向 AI Agent 原生设计的无痕 Chrome、Chromium 与 Edge 自动化引擎：基于 Chrome DevTools Protocol（CDP），零 WebDriver、零 `Runtime.enable`、零 `DOM.getDocument`，提供独立的 [`stealthcdp/raw`](docs/zh-CN/raw-sessions.md) 底层协议入口、按意图拆分的 [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28) 服务端（`stealthcdp-mcp`），以及零 Schema Token 开销的 `stealthcdp` 命令行客户端。

[English](README.md)

如果 StealthCDP 对你有帮助，欢迎在 [GitHub](https://github.com/jaykwok/stealthcdp) 点一颗 ⭐ 支持项目持续演进。

- **静默纯净的 CDP 协议栈。** 默认路径绝不发送 `Runtime.enable`、`Runtime.addBinding`、`Console.enable`、`Debugger.enable` 或 `DOM.getDocument`。通过 `DOM.describeNode` + `DOM.resolveNode` 定位主世界与隔离世界，精准收窄 `Target.setAutoAttach` 范围而不暴露任何页面可观测的调试代理，并全程保留 Chrome 沙箱与站点隔离。
- **全帧与闭合 Shadow DOM 支持。** 同进程与跨进程 `<iframe>`（OOPIF）自动路由至独立 CDP 会话；CSS（含 `>>>` Shadow 穿透组合符）、XPath、文本与原生 ARIA `{ role, name }` 查询均可穿透 open 与 closed Shadow DOM。
- **可信且拟人的交互输入。** 动作执行前校验可见性、稳定性与坐标命中，已发出的输入绝不重放。可选 `human` 模式由 32 位 Mulberry32 种子驱动，生成可复现的 Fitts/最小加加速度曲线轨迹、微颤、HTML5 与指针拖拽及字素级键盘输入。
- **Agent 原生 MCP 工具集与零 Token CLI。** `stealthcdp` 默认采用按意图拆分的 **`agent` 工具集**（10 个核心工具 + 按宿主能力门控的 `browser_downloads`、`browser_evaluate`、`browser_run_script`、`browser_admin` 等扩展），`--read-only` 自动收敛为严格只读的 6 工具 **`inspect` 工具集**；在单一 `stdio`、`/mcp` 与 `socket` 端点上自动协商 MCP `2026-07-28` 与 `2025-11-25` / `2025-06-18`，并基于同一执行内核提供三层本地 CLI 入口（`open|snap|find|click|fill|upload|run` 高频快捷命令、完整 `act --stdin` 与通用 `tools|describe|call|resource`）及 `daemon` 生命周期管理。

## 架构概览

```mermaid
flowchart TD
  app["业务代码"] --> api["stealthcdp<br/>Browser · Context · Tab · Element · Locator"]
  agent["AI 智能体"] -->|"MCP 工具集或 CLI"| mcp["stealthcdp / stealthcdp-mcp"]
  mcp --> api
  rawApp["底层协议代码"] --> raw["stealthcdp/raw<br/>TargetSession · IsolatedWorld · InputScope"]
  api --> input["输入层<br/>队列 · 校验 · 状态回收"]
  api --> conn["CDP 连接层<br/>会话路由 · 超时 · 排空"]
  input --> conn
  raw --> conn
  conn -->|"Pipe 或 WebSocket"| chrome["Chrome · Chromium · Edge"]
  chrome --- pages["页面、OOPIF、Dedicated/Shared/Service Worker"]
```

## 运行要求

- Node.js `>=26.15.0`。
- Windows、macOS 或 Linux 上的本地 Chrome、Chromium 或 Microsoft Edge（自动探测，或通过 `CHROME_PATH` / `executablePath` 指定）。
- 有头模式需图形显示环境；无显示器服务器可传 `headless: true`（`--headless`），Linux 亦可启用 `XvfbSession`（`--virtual-display`）。

## 快速开始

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

按子路径划分的核心能力：

- **`stealthcdp`**：高层 `Browser`、`BrowserContext`、`Tab`、`TabScope`、`Frame`、`Element`（`click`、`fill`、`type`、`select`、`setChecked`、`dragTo`、`readControlValue`）、`Locator`、`Network`、`Route`、`Download` 与 AES-256-GCM 状态加密（`encryptState` / `decryptState`）。详见[核心 API 指南](docs/zh-CN/api.md)。
- **`stealthcdp/raw`**：非托管 `attach: 'none'` 会话、`TargetSession`、`IsolatedWorldPool`（含 `withClosedShadowRoots()`）、`parseDOMSnapshot`、`hitTestPoint`、`inspectScrollContext`、`getNodeEventListeners`、`InputScope`、`Composition` 与 `createCommandGuard`。详见[原始 CDP 会话](docs/zh-CN/raw-sessions.md)。
- **`stealthcdp/testing`**：无需启动真实浏览器的确定性离线测试桩 `ScriptedChrome`。详见[核心 API 指南](docs/zh-CN/api.md)。

## MCP 服务与零 Token CLI

在任意 MCP 客户端中接入 `stealthcdp`（自动兼容并协商 `2026-07-28`、`2025-11-25` 与 `2025-06-18`）：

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

亦可作为多租约鉴权 HTTP 服务运行：

```sh
# 前台启动带鉴权的 Streamable HTTP 服务（在单一 /mcp 端点同时支持新旧版本 MCP 客户端）
export STEALTHCDP_MCP_TOKEN="$(openssl rand -hex 32)"
stealthcdp --http --port 3100 --input-mode human --remote-handoff
```

或通过后台本地守护进程执行零 Schema Token 的 CLI 子命令：

```sh
# 基于本地鉴权 Socket 守护进程的可直接运行 CLI 工作流
stealthcdp daemon start --input-mode human
stealthcdp open https://example.com --snap
stealthcdp snap --diff
stealthcdp shot example.png
stealthcdp tools
stealthcdp daemon stop

# 表单页面多步 `act` 示意命令（example.com 无搜索表单，请替换为目标页面定位器）
# stealthcdp act '{"steps":[{"action":"fill","target":{"css":"#q"},"text":"hello"},{"action":"click","target":{"role":"button","name":"Search"}}],"snapshot":{"mode":"diff"}}'
```

默认 **`agent` 工具集**（`AGENT_MCP_TOOLS`，10 个核心工具）与按宿主配置门控的扩展工具：

1. **观察工具（`INSPECT_MCP_TOOLS`，也是 `--read-only` / `toolset: 'inspect'` 的严格只读工具集）**：`browser_tabs`（默认精简输出，支持 `filter` 与含 `readyState` 的按需 `verbose: true`）、`browser_snapshot`（默认 `mode: 'interactive'`，支持严格 `frameId` 或逻辑子帧 `frame: { name?, url? }`、继承缺省过滤条件的显式 `since: 'sN'` 基线、`excludeDisabled`、`excludeReadonly`、内联 `Iframe` 尺寸/URL/名称/加载态摘要、保留 ARIA 弹层正文、折叠 `about:blank` 子帧列表，以及自动继承最近兼容过滤范围且过滤滚动伪变更的 `diff`）、`browser_find`（结构化 `target: { role | css | text | xpath }`，支持 `frameId`/`frame`）、`browser_read`（隔离世界批量读取 1–20 个引用的实时值/选中态并对密码掩码）、`browser_wait`（单文档原子锚定且默认 `state: 'visible'` 的结构化 `condition`（含 `condition.frameId`/`condition.frame`）或 `ms`）与 `browser_screenshot`（含 `marks: 'interactive' | 'all'`）。
2. **导航与交互**：`browser_navigate`（支持后台 `background: true` 的 `open`、支持 `reloadIfSameDocument` 的 `goto`、`back`、`forward`、`reload`，可选 `expect` 及统一 `snapshot: true | { mode?, root?, excludeDisabled?, excludeReadonly?, limit?, frameId?, frame? }`，并在 `expect` 命中子帧时自动跟随子帧快照）、`browser_act`（1–20 步顺序执行、遇错即停且不回滚的 `steps`，`click`/`fill`/`select`/`check` 支持动态 `target` 与逻辑子帧 `frame`，`wait` 步骤支持派发边界跨文档 `newDocument` 门控与含包装子控件身份校验的步骤级 `value`/`matchStepIndex` + `stableMs` 稳态校验，宿主门控按节点身份脱敏的 `textFile`、被动只读 `windowOpens` 观测、统一 `snapshot` 与声明式 `expect` 校验 `anyOf`/`modal`/`modalGone`/`download`/`newTab`/`ref`+`value`/`matchStepIndex`+`stableMs` 或等待条件）、`browser_dialog`（插队队列处理原生 JS 弹窗，支持统一 `snapshot`）与 `browser_close_tab`（必须传显式 `tabId`，拒绝 `"active"`）。
3. **宿主门控扩展（`--extensions`，或 `--extensions none` 仅启用核心工具）**：在满足宿主前提时默认启用 `downloads`（`browser_downloads`，区分 `wait_start`/`in_progress` 超时阶段）、`evaluate`（`browser_evaluate`，支持内联脚本或 `--script-dir` 白名单 `scriptFile`，区分 `preflight`/`exec`/`save` 失败阶段，且 `saveAs` 支持 `minBytes`/`expectedBytes` 校验，内联上限 12 MiB，大 `Blob`/`ArrayBuffer` 单次执行自动分片流式落盘最高 100 MiB）与 `handoff`（`browser_handoff`）；`run_script`（`browser_run_script`）、`network`（`browser_network` / `browser_capture` / `browser_response_body`）、`console`（`browser_console`）及严格判别联合 `admin`（`browser_admin`）为显式按需启用。

完整工具清单（`BROWSER_MCP_TOOLS`）、`expect` 声明式核验与安全沙箱详见 [MCP 与 CLI 指南](docs/zh-CN/mcp.md)。

## 协议卫生与环境一致性

- `Browser.launch()` 默认使用 `transport: 'pipe'`（不监听本地 TCP 调试端口），禁用 `AutomationControlled`，且不自动启用 `Runtime`、`Console`、`Debugger` 与全文档 `DOM` 域。
- `Tab.setEnvironment()` 在未指定 `deviceScaleFactor` 时传递 `0` 以保留宿主原生 HiDPI `devicePixelRatio`；配合 `maskHeadless: true`（在一次性独立隐身 `BrowserContext` 中采样原生 UA-CH），在页面、OOPIF 及暂停启动的 Worker 上应用 UA、UA-CH 与时区覆盖（`Emulation.setLocaleOverride` 作为渲染进程共享 ICU 状态在页面根会话应用；对齐 `SharedWorker`/`ServiceWorker` 的 `navigator.userAgent` 需使用启动级 `userAgent` 或 `nativeEnvironment`）。
- 详见[协议卫生与环境一致性](docs/zh-CN/environment.md)与[可信输入与节奏控制](docs/zh-CN/input.md)。

## 本地开发与验证

```sh
npm ci
npm run check            # 源码与测试类型检查、browser-runtime VM 隔离执行校验与双语文档对齐校验
npm test                 # 基于 ScriptedChrome 的离线单元测试
npm run test:integration # 真实 Chrome 集成测试（在 CI 或非受限环境执行）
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
| [MCP 与 CLI](docs/zh-CN/mcp.md)（[EN](docs/mcp.md)）                      | 按意图拆分的 `agent`/`inspect` MCP 工具集、`expect`、`--script-dir`/`saveAs`、零 Token CLI 与安全沙箱                          |
| [性能基准与审计](docs/zh-CN/benchmarks.md)（[EN](docs/benchmarks.md)）    | `bench:mcp`、`bench:audit`、`bench:worker-environment`、`bench:ax-subtree`、`test:soak`                                        |

版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

Apache-2.0，详见 [LICENSE](LICENSE)。
