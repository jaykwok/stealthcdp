# 协议卫生、环境一致性与 Worker 对齐（`stealthcdp`）

[English](../environment.md)

`stealthcdp` 在默认路径上保持静默纯净的 CDP 协议行为，并在显式启用环境模拟时同步对齐页面、HTTP Client Hints 与各类 Worker。

## 常见场景速查

| 目标需求                          | 推荐用法                                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| 无头模式隐藏 Headless UA 特征     | `Browser.launch({ headless: true, maskHeadless: true })`                                            |
| 设置自定义视口且保留原生 HiDPI    | `tab.setEnvironment({ viewport: { width: 1440, height: 900 } })`（省略 `deviceScaleFactor`）        |
| 代理出口时区、语言与地理位置对齐  | `ProxyForwarder` + 启动级 `nativeEnvironment` + `tab.alignEnvironment(..., geoip)`                  |
| 无显示器 Linux 服务器运行有头模式 | `XvfbSession.start()` + `Browser.launch({ headless: false, env: { ...process.env, ...xvfb.env } })` |
| 防止后台 Agent 标签页定时器被节流 | `Browser.launch({ preset: 'agent' })`（附加 `AGENT_ARGS`）                                          |
| 审计页面、Worker 与 WebGL 一致性  | `tab.inspectEnvironment()` / `tab.diagnoseEnvironment()`                                            |

## 无头伪装与标签页级环境模拟

`maskHeadless: true` 在一次性独立隐身 `BrowserContext` 中采样原生 Client Hints（绝不在持久配置目录的历史记录中留下 `chrome://version`）。`tab.setEnvironment(env)` 在主帧、跨进程 OOPIF 与暂停启动的 Worker 上统一应用 `Emulation.setDeviceMetricsOverride`、`Emulation.setUserAgentOverride`、`Emulation.setTimezoneOverride`、`Emulation.setLocaleOverride` 与 `Emulation.setGeolocationOverride`：

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true, maskHeadless: true });
const tab = await browser.newTab();
await tab.setEnvironment({
  viewport: { width: 1440, height: 900 }, // 省略 deviceScaleFactor 时传 0，保留宿主原生 devicePixelRatio
  timezone: 'America/New_York',
  locale: 'en-US',
  acceptLanguage: 'en-US,en;q=0.9',
});
await tab.goto('https://example.com');
```

## 代理转发、原生启动环境与 Linux Xvfb

使用带认证的上游 HTTP/SOCKS 代理时，可通过 `ProxyForwarder` 建立本地转发。搭配启动级 `nativeEnvironment`（保障进程级 ICU 与 SharedWorker/ServiceWorker 一致性），在无显示器 Linux 服务器上可配合 `XvfbSession` 启动有头浏览器：

```ts
import { Browser, XvfbSession } from 'stealthcdp';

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

## 结合 GeoIP 对齐并验证环境

向 `tab.alignEnvironment()` 传入调用方提供的 `GeoIPResolver` 与目标 `Environment`，可自动对齐时区、语言与地理位置，并通过 `EnvironmentVerification` 核验所有请求字段是否生效：

```ts
const aligned = await tab.alignEnvironment({
  environment: { timezone: 'America/New_York', locale: 'en-US' },
  inspect: { worker: true },
});
console.log(aligned.verification.every((item) => item.status === 'match'));
```

## 环境检查与差异诊断（`inspectEnvironment` 与 `diagnoseEnvironment`）

常规操作绝不会自动注入 Worker 或 WebGL 探测；需要环境审计时按需显式调用：

```ts
const report = await tab.inspectEnvironment({ worker: true, webgl: true });
const diagnostics = await tab.diagnoseEnvironment({ worker: true, webgl: true });
console.log(report.document.timezone, report.differences, diagnostics.frames.length);
```

- `inspectEnvironment`：返回 `EnvironmentReport`（包含 `NavigatorSnapshot`、含屏幕/视口/焦点指标的 `DocumentEnvironment`、可选 Dedicated Worker 快照与 WebGL 渲染器信息）。
- `diagnoseEnvironment`：交叉校验主文档与 Worker 的 UA/语言/时区、Client Hints 品牌列表、视口/DPR 不变量与可选 `fontSelectors` 字体指标（`EnvironmentDiagnostics`）。

## 协议纪律与 Worker 作用域说明

| 机制                               | 默认路径行为                                                                                                                                                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Runtime` / `Console` / `Debugger` | 永不默认启用（通过 `DOM.describeNode` + `DOM.resolveNode` + `Runtime.callFunctionOn` + `Page.createIsolatedWorld` 执行；MCP `world: 'main'` + `ref` 直接绑定 `el` 而不写入 `globalThis`）                       |
| `DOM.getDocument`                  | 永不调用；CSS、`>>>`、XPath、文本与 ARIA 查询均避免全文档 DOM 变更推送开销                                                                                                                                      |
| `Target.setAutoAttach`             | 跟踪 OOPIF 与 Dedicated Worker（`waitForDebuggerOnStart: true`）；浏览器根 Shared/Service Worker 自动附着保持惰性，仅在配置 `maskHeadless` 或 `setEnvironment` 时启用（绝不干扰手动 `browser.attachSession()`） |
| 语言与 Shared/Service Worker       | `Emulation.setLocaleOverride` 作为渲染进程共享 ICU 状态在页面根应用一次；对齐 `SharedWorker`/`ServiceWorker` 的 `navigator.userAgent` 需使用启动级 `userAgent`（`--user-agent`）或 `nativeEnvironment`          |
| 启动参数                           | 自动附加 `--disable-blink-features=AutomationControlled`；`preset: 'agent'` 追加 `AGENT_ARGS` 避免后台标签页定时器与动画帧节流                                                                                  |
