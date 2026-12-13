# 核心 API 指南（`stealthcdp`）

[English](../api.md)

`stealthcdp` 基于 CDP 提供高层 Chrome/Chromium 自动化封装，默认路径不调用 `Runtime.enable` 或 `DOM.getDocument`。面向底层协议编排的原语（`attach: 'none'`、`TargetSession`、`IsolatedWorld`、`InputScope`、`parseDOMSnapshot`）拆分在独立的 [`stealthcdp/raw`](./raw-sessions.md) 子入口中。

## 包入口一览

| 子路径                  | 用途                                                                                                                                                                                                                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stealthcdp`            | 高层 `Browser`、`BrowserContext`、`Tab`、`Frame`、`Element`、`Locator`、`Network`、`Route`、`Download`、状态加密与错误类型                                                                                                                                                         |
| `stealthcdp/raw`        | 原始 CDP `Connection`、`Session`、`TargetSession`、`ObjectGroupScope`、`IsolatedWorld`、`IsolatedWorldPool`、`InputScope`、`Composition`、`PresentationLease`、`parseDOMSnapshot`、`hitTestPoint`、`getNodeEventListeners`、`waitForFrame`、`setWindowState`、`createCommandGuard` |
| `stealthcdp/testing`    | 无需启动真实浏览器的确定性离线测试桩 `ScriptedChrome`                                                                                                                                                                                                                              |
| `stealthcdp/mcp`        | `createBrowserMcpServer`、`BrowserSessionManager`、`BrowserMcpSession`、`serveBrowserMcpStdio`                                                                                                                                                                                     |
| `stealthcdp/mcp/http`   | `startBrowserMcpHttpServer`（带鉴权的多租约 Streamable HTTP 与远程人工接管服务）                                                                                                                                                                                                   |
| `stealthcdp/mcp/socket` | `startBrowserMcpSocketServer` 与 `BrowserMcpSocketClientTransport`（本地 UNIX 套接字 / Windows 命名管道）                                                                                                                                                                          |

## 浏览器生命周期

使用 `Browser.launch(options)` 启动受管 Chrome/Edge 进程，或使用 `Browser.connect(options)` 连接已有 DevTools 端点。两者均支持 `await using`（`Symbol.asyncDispose`）。

```ts
import { Browser, findExecutable } from 'stealthcdp';

const executablePath = await findExecutable({ prefer: ['chrome', 'chromium', 'edge'] });
await using browser = await Browser.launch({
  executablePath,
  headless: false,
  transport: 'pipe', // 'pipe' | 'websocket'
  preset: 'agent', // 启用 AGENT_ARGS 后台渲染保活参数
});

const tab = await browser.newTab('https://example.com');
console.log(await tab.evaluate<string>('document.title'), browser.version.product);
```

`Browser` 关键能力：

- **`Browser.launch(options)`**：支持一次性临时配置目录（`close()` 时自动清理）或由 `acquireProfileLock`（`.stealthcdp.lock`，支持同机失效 PID 自动回收）保护的持久化 `userDataDir`。启动前可通过 `updateProfileSettings`（需在无浏览器占用且单调用方串行下调用）修改首选项，启动异常可通过 `getStartupDiagnostics`（`StartupDiagnostics`、`ReleaseUncertainError`）读取诊断信息。
- **`Browser.connect({ endpoint, attach })`**：连接 `http://127.0.0.1:9222` 或 `ws://...`。释放连接或调用 `close()` / `disconnect()` 对外部浏览器仅断开控制而不终止进程。`attach` 支持 `'all'`（默认）、`'created'` 或 `'none'`（配合 [`stealthcdp/raw`](./raw-sessions.md) 使用）。
- **`browser.release()`**：解除当前进程对持久化浏览器的所有权，使浏览器在 Node.js 退出后继续运行。

## 上下文、标签页作用域与存储状态

`BrowserContext` 隔离 Cookie、缓存、Web Storage（`storageState({ path })` 以 `0o600` 权限原子替换写入）、代理及下载目录。`TabScope` 用于限定单次 Agent 任务打开的标签页集合，并在退出作用域时统一关闭。

```ts
import { Browser, encryptState, decryptState, isEncryptedState } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true });
await using context = await browser.newContext({
  proxy: 'http://user:pass@127.0.0.1:8080',
  inputPolicy: { mode: 'human', seed: 7 },
});

await using scope = context.tabScope();
const tab = await scope.newTab('https://example.com');

const state = await context.storageState({ include: ['indexedDB', 'sessionStorage'] });
const key = Buffer.alloc(32, 1);
const sealed = await encryptState(state, key);
if (isEncryptedState(sealed)) {
  const opened = await decryptState(sealed, key);
  await context.restoreStorage(opened, { sessionStorageTab: tab });
}

await context.clearSiteData({ allKnown: true, openTabs: 'blank' });
```

## 标签页、Frame、导航与脚本执行

每个 `Tab` 维护完整的 Frame 树（`tab.mainFrame`、`tab.frames`），通过精准收窄的 `Target.setAutoAttach` 自动跟踪跨域与嵌套 A->B->A OOPIF。

```ts
const tab = await browser.newTab();
await tab.goto('https://example.com', { waitUntil: 'networkidle', timeout: 15_000 });
await tab.reload({ waitUntil: 'load' });
await tab.go(-1);

// 隔离世界求值（不污染页面主世界全局变量）与主世界求值
const title = await tab.evaluate<string>('document.title');
const isoValue = await tab.mainFrame.evaluate(
  (prefix: string) => `${prefix}: ${document.location.href}`,
  'URL',
  { world: 'isolated' },
);

const bodyHandle = await tab.mainFrame.evaluateHandle('document.body');
console.log(title, isoValue, await bodyHandle.jsonValue());
await bodyHandle.dispose();
```

可使用 `isContextGone(error)` 与 `isFrameGone(error)` 判断导航引起的上下文失效，使用 `JSHandle`（`evaluateHandle`）持有远端对象引用。`tab.fetch(url, options)` 在标签页源站上下文中发起携带凭据的 `fetch()` 请求。

## DOM 查询、Shadow 穿透、元素与定位器

查询无需调用 `DOM.getDocument` 即可穿透 open 与 closed Shadow DOM，避免触发 Chrome 渲染器全量 DOM 变更推送开销。支持的 `Selector` 形态：

- 普通字符串：自动识别 CSS 与 XPath（`/...`、`(//...`）
- `{ css: 'my-app >>> custom-card >>> button.primary' }`：使用 `>>>` 组合符逐层穿透 open/closed Shadow Root
- `{ xpath: '//button[@type="submit"]' }`
- `{ text: 'Sign in', exact: true }`
- `{ role: 'button', name: 'Continue', exact: false }`：基于 Chrome 原生无障碍树（`Accessibility.queryAXTree`）按 ARIA 角色与名称检索

```ts
const button = await tab.waitForSelector(
  { role: 'button', name: 'Submit' },
  { visible: true, enabled: true },
);
await button.click();

const email = tab.locator('form >>> input[name="email"]').filter({ visible: true });
await email.fill('agent@example.com', { cadence: 'chunked' });

const agree = await tab.query('input[type="checkbox"]');
if (agree) {
  await agree.setChecked(true);
  console.log(await agree.readControlValue()); // true
}

const source = await tab.waitForSelector('#card-1');
const target = await tab.waitForSelector('#drop-zone');
await source.dragTo(target, { mode: 'auto' }); // 自动识别 HTML5 draggable 与指针拖拽
```

`Element` 提供 `click`、`hover`、`dragTo`、`fill`、`type`、`select`、`setChecked`、`readControlValue`、`upload`、`focus`、`scrollIntoView`、`clickablePoint`、`text`、`html`、`attribute`、`isVisible`、`isEnabled`、`isChecked`、`describe`、`query`、`queryAll`、`screenshot`、`evaluate` 与 `withObject`。`Locator` 在每次动作前重新解析最新节点（支持 `first()`、`nth(i)`、`all()`、`count()`、`waitFor({ state })`）。

## 网络拦截与下载管理

`tab.network` 提供请求监听与路由改写（仅在注册路由或认证回调时按需启用 `Fetch.enable`；调用 `tab.network.disable()` 可释放显式 `enable()` 持有权，在无剩余监听器、内部采集、额外请求头、禁缓存或离线覆盖时发送 `Network.disable`）。`context.setDownloadDirectory(dir)` 通过 CDP `allowAndName` 启用静默下载，并在完成后于 `dir` 内按清洗后的原始文件名落盘（重名时自动追加 ` (1)`、` (2)` 等后缀），通过 `Download`（`filename`、`path()`、`saveAs()`）访问。

如果下载开始时标签页尚未附着或弹窗已经关闭，StealthCDP 仍可根据目标所属上下文的下载目录恢复文件名。若目标信息已丢失，只有在活跃上下文已配置的下载目录去重后仅有一个时才会恢复文件名。此类下载不触发 `tab.downloads` 事件，也不会使 `tab.waitForDownload()` 返回。

```ts
const remove = await tab.network.route(/\/api\/items/, async (route) => {
  if (route.request.request.method === 'POST') {
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });
  } else {
    await route.continue();
  }
});

// 按需移除路由：
await remove();
```

## 错误体系与离线测试桩（`stealthcdp/testing`）

所有领域错误均继承自 `StealthCdpError`：

- `ProtocolError`、`DisconnectedError`、`SessionEndedError`、`CommandBlockedError`、`TimeoutError`、`UnsupportedError`
- `EvaluationError`、`FetchCancelledError`、`StaleElementError`
- `ActionabilityError`、`InputActionError`、`InputBlockedError`、`ActionBlockedError`
- `ClearSiteDataError`、`ProfileInUseError`、`HandoffActiveError`、`ReleaseUncertainError`

编写无需真实 Chrome 的离线单测时，可从 `stealthcdp/testing` 导入 `ScriptedChrome`、`NO_REPLY` 与 `createInputReport`：

```ts
import { ScriptedChrome } from 'stealthcdp/testing';
import { Browser } from 'stealthcdp';

await using fake = await ScriptedChrome.start({
  pages: [{ url: 'https://example.test/', title: 'Fake Page' }],
});
await using browser = await Browser.connect({ endpoint: fake.endpoint });
console.log(browser.tabs[0]?.url);
```
