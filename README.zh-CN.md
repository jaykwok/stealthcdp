# StealthCDP

面向 AI Agent 原生设计的无痕 Chrome、Chromium 与 Edge 自动化引擎：基于 Chrome DevTools Protocol（CDP），零 WebDriver、零 `Runtime.enable`、零 `DOM.getDocument`，提供独立的 [`stealthcdp/raw`](docs/zh-CN/raw-sessions.md) 底层协议入口、6 工具正交 [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28) 服务端（`stealthcdp-mcp`），以及零 Schema Token 开销的 `stealthcdp` 命令行客户端。

[English](README.md)

如果 StealthCDP 对你有帮助，欢迎在 [GitHub](https://github.com/jaykwok/stealthcdp) 点一颗 ⭐ 支持项目持续演进。

- **静默纯净的 CDP 协议栈。** 默认路径绝不发送 `Runtime.enable`、`Runtime.addBinding`、`Console.enable`、`Debugger.enable` 或 `DOM.getDocument`。通过 `DOM.describeNode` + `DOM.resolveNode` 定位主世界与隔离世界，精准收窄 `Target.setAutoAttach` 范围而不暴露任何页面可观测的调试代理，并全程保留 Chrome 沙箱与站点隔离。
- **全帧与闭合 Shadow DOM 支持。** 同进程与跨进程 `<iframe>`（OOPIF）自动路由至独立 CDP 会话；CSS（含 `>>>` Shadow 穿透组合符）、XPath、文本与原生 ARIA `{ role, name }` 查询均可穿透 open 与 closed Shadow DOM。
- **可信且拟人的交互输入。** 动作执行前校验可见性、稳定性与坐标命中，已发出的输入绝不重放。可选 `human` 模式由 32 位 Mulberry32 种子驱动，生成可复现的 Fitts/最小加加速度曲线轨迹、微颤、HTML5 与指针拖拽及字素级键盘输入。
- **Agent 原生 6 工具 MCP 与零 Token CLI。** `stealthcdp` 收敛为 6 个正交工具（`browser_navigate`、`browser_observe`、`browser_act`、`browser_evaluate`、`browser_devtools`、`browser_handoff`），在单一 `stdio`、`/mcp` 与 `socket` 端点上自动协商 MCP `2026-07-28` 与 `2025-11-25` / `2025-06-18`，并提供 25 个本地守护进程子命令（`stealthcdp open|snap|fill|batch|...`）与 `daemon` 生命周期管理。

## 架构概览

```mermaid
flowchart TD
  app["业务代码"] --> api["stealthcdp<br/>Browser · Context · Tab · Element · Locator"]
  agent["AI 智能体"] -->|"6 工具 MCP 或 CLI"| mcp["stealthcdp / stealthcdp-mcp"]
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

- Node.js `>=24.22.0`。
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

亦可作为多租约鉴权 HTTP 服务运行，或通过本地守护进程执行零 Schema Token 的 CLI 子命令：

```sh
# 启动带鉴权的 Streamable HTTP 服务（在单一 /mcp 端点同时支持新旧版本 MCP 客户端）
export STEALTHCDP_MCP_TOKEN="$(openssl rand -hex 32)"
stealthcdp --http --port 3100 --input-mode human --remote-handoff

# 基于本地鉴权 Socket 守护进程的零 Token CLI 工作流
stealthcdp daemon start --input-mode human
stealthcdp open https://example.com --snap
stealthcdp batch '[{"action":"fill","ref":"e3","text":"hello"},{"action":"click","ref":"e5"}]' --diff
stealthcdp daemon stop
```

6 个正交 MCP 工具（`BROWSER_MCP_TOOLS`）：

1. **`browser_navigate`**：`open`、`goto`、`back`、`forward`、`reload`、`tabs`、`close_tab`、`close_browser`（支持 `snapshot: true` 单次往返取回页面快照）。
2. **`browser_observe`**：`snapshot`（`interactive`、`diff`、`viewport`、`full`，支持 `activeDialog` 弹窗锚定与首页截断时无损钉住尾部弹窗/页脚）、`find`（CSS/`>>>`/XPath/文本/ARIA `role`）、`wait`（选择器/引用/闭合 Shadow 文本/URL/加载状态）、`screenshot`（含 `marks: 'interactive' | 'all'` 视觉标注）。
3. **`browser_act`**：顺序遇错即停的 `steps: [...]` 动作序列（`click`、`click_at`、`hover`、`drag`、`fill`、`type`、`press_key`、`select`、`check`、`scroll`、`upload`、`dialog`、`wait`；遇错/导航/弹窗即停、不回滚已完成步骤），提供点击 `observedChange`、未滚动 `noMoveReason`、`pendingSteps` 及写入后控件回读值。
4. **`browser_evaluate`**：默认在 `world: 'isolated'` 隔离世界执行异步 JS（读取页面全局变量时显式传 `world: 'main'`），支持将 `ref` 绑定为 `el`（`world: 'main'` 下直接走 `Runtime.callFunctionOn`，零 `globalThis` 写入）。
5. **`browser_devtools`**：`network`、`console`、`input_policy`、`environment`、`downloads` 与 `storage_state`。
6. **`browser_handoff`**：`request`、`wait`、`cancel`（支持本地可见窗口 `elicit` 或私有远程视图 `remote`，仅在开启人工接管通道时注册）。

如需更低上下文开销（仅保留 navigate / observe / act，工具定义约减少 34%），启动 `stealthcdp-mcp` 时可传 `--disable-tool browser_evaluate,browser_devtools,browser_handoff`。详见 [MCP 与 CLI 指南](docs/zh-CN/mcp.md)。

## 协议卫生与环境一致性

- `Browser.launch()` 默认使用 `transport: 'pipe'`（不监听本地 TCP 调试端口），禁用 `AutomationControlled`，且不自动启用 `Runtime`、`Console`、`Debugger` 与全文档 `DOM` 域。
- `Tab.setEnvironment()` 在未指定 `deviceScaleFactor` 时传递 `0` 以保留宿主原生 HiDPI `devicePixelRatio`；配合 `maskHeadless: true`（在一次性独立隐身 `BrowserContext` 中采样原生 UA-CH），在页面、OOPIF 及暂停启动的 Worker 上应用 UA、UA-CH 与时区覆盖（`Emulation.setLocaleOverride` 作为渲染进程共享 ICU 状态在页面根会话应用；对齐 `SharedWorker`/`ServiceWorker` 的 `navigator.userAgent` 需使用启动级 `userAgent` 或 `nativeEnvironment`）。
- 详见[协议卫生与环境一致性](docs/zh-CN/environment.md)与[可信输入与节奏控制](docs/zh-CN/input.md)。

## 本地开发与验证

```sh
npm ci
npm run check            # 源码与测试类型检查、browser-runtime 纯净性校验与双语文档对齐校验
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
| [MCP 与 CLI](docs/zh-CN/mcp.md)（[EN](docs/mcp.md)）                      | 6 工具正交架构、单端点双时代协议自动协商、零 Token CLI 子命令、安全沙箱                                                        |
| [性能基准与审计](docs/zh-CN/benchmarks.md)（[EN](docs/benchmarks.md)）    | `bench:mcp`、`bench:audit`、`bench:worker-environment`、`bench:ax-subtree`、`test:soak`                                        |

版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

Apache-2.0，详见 [LICENSE](LICENSE)。
