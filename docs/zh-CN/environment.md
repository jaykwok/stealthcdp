# 协议卫生、环境一致性与 Worker 对齐（`stealthcdp`）

[English](../environment.md)

`stealthcdp` 通过严格的 CDP 协议约束消除不必要的调试副作用，并在显式配置环境模拟时保持文档主线程、HTTP Client Hints 与各类 Worker 环境的一致性。

## 协议卫生约定

在默认自动化路径上，`stealthcdp` 不启用会产生页面可观测副作用或高频事件推送的 CDP 域：

- **零 `Runtime.enable` / `Runtime.addBinding` / `Console.enable` / `Debugger.enable`**：主世界与隔离世界求值统一通过 `DOM.describeNode` + `DOM.resolveNode` + `Runtime.callFunctionOn` + `Page.createIsolatedWorld` 完成（MCP `browser_evaluate` 组合 `world: 'main'` 与 `ref` 时直接经 `Runtime.callFunctionOn` 绑定 `el`，零 `globalThis` 写入）。
- **零 `DOM.getDocument`**：CSS、`>>>` Shadow 穿透、XPath、文本与 ARIA 角色查询均基于 `DOM.describeNode` 与 `Accessibility.queryAXTree` 解析节点，不触发渲染器全文档节点追踪与变更推送。
- **收窄的 `Target.setAutoAttach`**：Frame 会话在精准跟踪跨域 OOPIF 与 Dedicated Worker 的同时显式排除 `browser`、`tab`、`page`、`shared_worker` 与 `service_worker`（`waitForDebuggerOnStart: true` 下保留 Dedicated Worker 附着以确保 Chromium 发出事件并及时放行）；浏览器根级 Shared/Service Worker 自动附着仅在配置 `maskHeadless` 或 `setEnvironment` 时按需启用。
- **干净的启动参数**：启动默认添加 `--disable-blink-features=AutomationControlled`。选用 `preset: 'agent'` 时，`AGENT_ARGS` 启用 `--disable-background-timer-throttling`、`--disable-backgrounding-occluded-windows` 与 `--disable-renderer-backgrounding`，防止后台标签页冻结 `requestAnimationFrame` 或定时器。

## 标签页环境模拟与三类 Worker 统一对齐

`tab.setEnvironment(env)` 在主 Frame、跨域子 OOPIF 与 Worker 目标上同步应用 CDP 覆盖（`Emulation.setDeviceMetricsOverride`、`Emulation.setUserAgentOverride`、`Emulation.setTimezoneOverride`、`Emulation.setLocaleOverride`、`Emulation.setGeolocationOverride`）：

- **保留原生 HiDPI 缩放比**：未显式指定 `viewport.deviceScaleFactor` 时，`stealthcdp` 向 `Emulation.setDeviceMetricsOverride` 传递 `0`，保持宿主显示器原生 `window.devicePixelRatio`，避免被强制重置为 `1`。
- **Dedicated / Shared / Service Worker 环境对齐**：在 `Browser.launch({ maskHeadless: true })`（在一次性独立隐身 `BrowserContext` 中采样原生 Client Hints，不会向持久化配置目录写入 `chrome://version` 浏览历史）或调用 `tab.setEnvironment(...)` 时，自动在浏览器根会话与页面会话启用 Worker 暂停挂载（`waitingForDebugger: true`），准确匹配默认上下文与独立 `BrowserContext`，在 Worker 脚本首行执行前应用 `Emulation.setUserAgentOverride`（含结构化 `UserAgentMetadata` Client Hints）与 `Emulation.setTimezoneOverride`。在 Chromium 中，`Emulation.setLocaleOverride` 属于渲染进程共享 ICU 状态，统一在页面根会话应用（对同进程 Worker 重复下发会返回 `Another locale override is already in effect`）；若需保证 `SharedWorker` / `ServiceWorker` 的 `navigator.userAgent` 一致，需在启动时配置 `userAgent`（`--user-agent`）或 `nativeEnvironment`。调用方手动发起的 `browser.attachSession(workerTargetId)`（`waitingForDebugger: false`）不会被误分离。

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true, maskHeadless: true });
const tab = await browser.newTab();
await tab.setEnvironment({
  viewport: { width: 1440, height: 900 }, // 省略 deviceScaleFactor 时保留系统原生 DPR
  timezone: 'America/New_York',
  locale: 'en-US',
  acceptLanguage: 'en-US,en;q=0.9',
});
await tab.goto('https://example.com');
```

## 代理转发、原生进程环境与 Xvfb

通过上游 HTTP/SOCKS 代理出网时，`ProxyForwarder` 负责本地无感认证转发；启动前自行解析代理出口时区并传入 `nativeEnvironment`，运行时可用 `tab.alignEnvironment` 配合调用方提供的 `GeoIPResolver` 将时区、语言与地理位置对齐至出口 IP：

```ts
import { Browser, XvfbSession } from 'stealthcdp';

// Linux 无显示器服务器上可按需启动虚拟 X11 显示器运行有头渲染
await using xvfb =
  process.platform === 'linux' ? await XvfbSession.start({ screen: '1920x1080x24' }) : undefined;

const proxyServer = 'http://127.0.0.1:8080';

await using browser = await Browser.launch({
  proxyServer,
  nativeEnvironment: { timezone: 'Europe/London', locale: 'en-GB' },
  headless: !xvfb,
  env: xvfb ? { ...process.env, ...xvfb.env } : undefined,
});
```

## 环境快照检查与一致性诊断

审计页面环境时可显式调用 `tab.inspectEnvironment`、`tab.diagnoseEnvironment` 与 `tab.alignEnvironment`（常规浏览操作绝不自动运行 Worker 或 WebGL 探测）：

```ts
const report = await tab.inspectEnvironment({ worker: true, webgl: true });
const diagnostics = await tab.diagnoseEnvironment({ worker: true, webgl: true });
console.log(report.document.timezone, report.differences, diagnostics.frames.length);
```

- `inspectEnvironment`：采集 `EnvironmentReport`（`NavigatorSnapshot`、包含屏幕/视口、纯事实 `window` 几何、`visibilityState` 与 `hasFocus` 的 `DocumentEnvironment`、可选 Dedicated Worker 快照及 WebGL 渲染器信息）。
- `diagnoseEnvironment`：交叉核对文档主线程与 Worker 的 UA/语言/时区、Client Hints 品牌列表、视口/DPR 不变量及可选 `fontSelectors` 字体排版指标（`EnvironmentDiagnostics`）。
- `alignEnvironment`：应用 `Environment` 覆盖（可结合 `GeoIPResolver`）并返回 `EnvironmentVerification` 验证各项指标已生效。
