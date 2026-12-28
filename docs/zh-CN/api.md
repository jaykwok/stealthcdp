# 核心 API 指南（`stealthcdp`）

[English](../api.md)

通过 `stealthcdp` 在 Node.js 中基于 CDP 自动化操控 Chrome、Chromium 与 Edge，常规路径不发送 `Runtime.enable` 或 `DOM.getDocument`。所有高层句柄均支持 `await using`（`Symbol.asyncDispose`）自动回收资源。

## 包入口一览

| 子路径                  | 适用场景                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stealthcdp`            | 日常高层自动化：`Browser`、`BrowserContext`、`Tab`、`TabScope`、`Frame`、`Element`、`Locator`、`Network`、`Route`、`Download` 与状态加密         |
| `stealthcdp/raw`        | 底层协议精细控制（`attach: 'none'`）：`Connection`、`Session`、`TargetSession`、`IsolatedWorldPool`、`InputScope`、`parseDOMSnapshot` 与命令守卫 |
| `stealthcdp/testing`    | 零真实浏览器的确定性离线单元测试桩：`ScriptedChrome`、`NO_REPLY`、`createInputReport`                                                            |
| `stealthcdp/client`     | 本地守护进程多路复用长连接 RPC 客户端：`connectDaemon`、`ensureDaemon`、`daemonStatus`、`DaemonClient`、`ToolCallError`                          |
| `stealthcdp/mcp`        | 嵌入式 MCP 服务：`createBrowserMcpServer`、`BrowserSessionManager`、`BrowserMcpSession`、`serveBrowserMcpStdio`                                  |
| `stealthcdp/mcp/http`   | 多租约鉴权 Streamable HTTP MCP 服务（`startBrowserMcpHttpServer`）                                                                               |
| `stealthcdp/mcp/socket` | 本地 UNIX Socket / Windows 命名管道 MCP 传输（`startBrowserMcpSocketServer`、`BrowserMcpSocketClientTransport`）                                 |

## 启动、连接与配置文件

### 启动自有浏览器

`Browser.launch()` 默认通过 `transport: 'pipe'` 启动（不监听本地 TCP 调试端口），使用临时配置目录并在 `close()` 时自动清理：

```ts
import { Browser, findExecutable } from 'stealthcdp';

const executablePath = await findExecutable({ prefer: ['chrome', 'chromium', 'edge'] });
await using browser = await Browser.launch({
  executablePath,
  headless: true,
  transport: 'pipe', // 'pipe' | 'websocket'
  preset: 'agent', // 应用 AGENT_ARGS 后台渲染防节流参数
});

const tab = await browser.newTab('https://example.com');
console.log(await tab.evaluate<string>('document.title'), browser.version.product);
```

### 连接已有 Chrome 或复用持久配置目录

- **持久配置目录（`userDataDir`）**：由 `acquireProfileLock`（`.stealthcdp.lock`，自动回收同机已退出死 PID）保护。启动前可串行调用 `updateProfileSettings` 修改 Chrome `Preferences`；若希望 Node.js 退出后保留浏览器窗口，调用 `browser.release()` 移交进程所有权。
- **外部浏览器（`Browser.connect`）**：连接 `http://127.0.0.1:9222` 或 `ws://...`，关闭或释放时仅断开连接而不终止外部 Chrome。`attach` 支持 `'all'`（默认）、`'created'` 或 `'none'`（详见[原始 CDP 会话](./raw-sessions.md)）。
- **启动诊断**：使用 `getStartupDiagnostics` 排查启动异常（`StartupDiagnostics`、`ReleaseUncertainError`）。

```ts
import { Browser, updateProfileSettings, getStartupDiagnostics } from 'stealthcdp';

// 启动前写入持久配置目录的 Chrome Preferences
await updateProfileSettings('./my-profile', {
  preferences: {
    download: { default_directory: './downloads', prompt_for_download: false },
  },
});

try {
  await using persistent = await Browser.launch({
    userDataDir: './my-profile',
    headless: false,
  });
  console.log(persistent.tabs.length);
} catch (error) {
  console.error(getStartupDiagnostics(error));
  throw error;
}

// 或附着到已有 Chrome（不接管其进程生命周期）
await using attached = await Browser.connect({
  endpoint: 'http://127.0.0.1:9222',
  attach: 'created',
});
console.log(attached.tabs.length);
```

## 上下文、标签页作用域与加密存储状态

- **`BrowserContext`**：隔离 Cookie、存储、缓存、代理、`inputPolicy` 与下载目录；`storageState({ path })` 以 `0o600` 权限原子落盘。
- **`TabScope`**：约束单次任务新开的标签页与弹窗，离开 `await using` 作用域时统一关闭。
- **状态加密**：使用 32 字节密钥通过 AES-256-GCM 加密与还原存储快照（`encryptState`、`decryptState`、`isEncryptedState`）。

```ts
import { Browser, encryptState, decryptState, isEncryptedState } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true });
await using context = await browser.newContext({
  proxy: 'http://user:pass@127.0.0.1:8080',
  inputPolicy: { mode: 'human', seed: 7 },
});

await using scope = context.tabScope();
const tab = await scope.newTab('https://example.com');

// 导出、加密并还原 Cookie + IndexedDB + sessionStorage
const state = await context.storageState({ include: ['indexedDB', 'sessionStorage'] });
const key = Buffer.alloc(32, 1);
const sealed = await encryptState(state, key);
if (isEncryptedState(sealed)) {
  const opened = await decryptState(sealed, key);
  await context.restoreStorage(opened, { sessionStorageTab: tab });
}

await context.clearSiteData({ allKnown: true, openTabs: 'blank' });
```

## 导航、子帧、求值与截图

### 导航、脚本求值与捕获

- `tab.goto(url, { waitUntil, timeout })` 支持 `'commit'`、`'domcontentloaded'`、`'load'` 与 `'networkidle'`。
- `tab.evaluate` 默认在隔离世界执行（对页面脚本不可见）；如需访问页面全局变量可传 `{ world: 'main' }`，需要保留远程对象引用时用 `evaluateHandle`（`JSHandle`）。
- `tab.fetch(url, options)` 在标签页同源上下文中发起带凭证的 `fetch()`。
- `tab.screenshot()` 支持 `format`（`'png' | 'jpeg' | 'webp'`）、`quality`、`fullPage`、`clip`（与 `fullPage` 互斥）、`scale`、`maxWidth`（正有限物理像素宽度，与 `scale` 互斥）、`captureBeyondViewport` 与 `path`；`tab.pdf()` 用于导出 PDF。

```ts
const tab = await browser.newTab();
await tab.goto('https://example.com', { waitUntil: 'networkidle', timeout: 15_000 });
await tab.reload({ waitUntil: 'load' });
await tab.go(-1);

const title = await tab.evaluate<string>('document.title');
const url = await tab.mainFrame.evaluate(
  (prefix: string) => `${prefix}: ${document.location.href}`,
  'URL',
  { world: 'isolated' },
);
const body = await tab.mainFrame.evaluateHandle('document.body');
console.log(title, url, await body.jsonValue());
await body.dispose();

// 整页 JPEG 截图与 PDF 导出
await tab.screenshot({ path: 'page.jpg', format: 'jpeg', quality: 80, fullPage: true });
await tab.pdf({ path: 'page.pdf', printBackground: true });
```

### 操作子 iframe 与跨进程 OOPIF

同进程与跨源 OOPIF 通过收窄范围的 `Target.setAutoAttach` 自动附着。直接从 `tab.frames` 取出目标 `Frame`，沿用与 `tab.mainFrame` 完全一致的查询与交互 API：

```ts
const checkout = tab.frames.find((f) => f.name === 'checkout' || f.url.includes('/checkout'));
if (checkout) {
  const pay = await checkout.waitForSelector({ role: 'button', name: 'Pay now' });
  await pay.screenshot({ path: 'pay-button.png', maxWidth: 800 });
  await pay.click();
}
```

## 查询、Shadow DOM、元素与定位器

全部选择器均穿透 **open 与 closed Shadow DOM**，且不发送 `DOM.getDocument`：

| 选择器写法                                           | 行为说明                                                  |
| ---------------------------------------------------- | --------------------------------------------------------- |
| `'#email'`                                           | 纯字符串始终作为 CSS 选择器解析（支持 `>>>` 穿透 Shadow） |
| `{ css: 'my-app >>> custom-card >>> button' }`       | `>>>` 组合符逐层穿透 open / closed Shadow Root            |
| `{ xpath: '//button[@type="submit"]' }`              | XPath 表达式查询（须显式传 `{ xpath }`，不支持裸字符串）  |
| `{ text: 'Sign in', exact: true }`                   | 可见文本匹配（默认子串匹配，可开启 `exact: true`）        |
| `{ role: 'button', name: 'Continue', exact: false }` | 原生 Chrome 无障碍树查询（`Accessibility.getFullAXTree`） |

动态页面优先使用 `tab.locator(...)`（`Locator`）：每次操作自动重新解析最新元素，支持链式调用（`locator()`、`filter({ visible, enabled, hasText, has })`、`first()`、`nth(i)`、`all()`、`count()`、`waitFor({ state })`）。

```ts
// ARIA 角色查询 + 可见且可用等待
const submit = await tab.waitForSelector(
  { role: 'button', name: 'Submit' },
  { visible: true, enabled: true },
);
await submit.click();

// 穿透闭合 Shadow DOM + 分块填写 + 值回读
const email = tab.locator('form >>> input[name="email"]').filter({ visible: true });
await email.fill('agent@example.com', { cadence: 'chunked' });

// 复选框、<select> 下拉框、文件上传与 HTML5/指针拖拽
const agree = await tab.query('input[type="checkbox"]');
if (agree) {
  await agree.setChecked(true);
  console.log(await agree.readControlValue()); // true
}
const country = await tab.query('select[name="country"]');
if (country) await country.select('US');
const fileInput = await tab.query('input[type="file"]');
if (fileInput) await fileInput.upload(['./invoice.pdf']);

const card = await tab.waitForSelector('#card-1');
const dropZone = await tab.waitForSelector('#drop-zone');
await card.dragTo(dropZone, { mode: 'auto' });
```

常用 `Element` 方法速查：

| 分类   | 方法                                                                                                                 |
| ------ | -------------------------------------------------------------------------------------------------------------------- |
| 交互   | `click`、`hover`、`dragTo`、`fill`、`type`、`select`、`setChecked`、`upload`、`focus`、`scrollIntoView`              |
| 读取   | `text`、`html`、`attribute`、`readControlValue`、`isVisible`、`isEnabled`、`isChecked`、`describe`、`clickablePoint` |
| 子操作 | `query`、`queryAll`、`screenshot`（默认 `captureBeyondViewport: true`，支持 `maxWidth`）、`evaluate`、`withObject`   |

## 网络拦截与文件下载

`tab.network` 仅在注册路由或鉴权处理器时才惰性开启 `Fetch.enable`。调用返回的 `remove()` 卸载路由，调用 `tab.network.disable()` 释放显式 `enable()`。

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

// 清理拦截器：
await remove();
```

通过 `context.setDownloadDirectory(dir)` 开启上下文静默下载（同名冲突自动追加 ` (1)`、` (2)` 后缀），再通过 `tab.waitForDownload()` 接收 `Download`（`filename`、`path()`、`saveAs()`）：

```ts
await browser.defaultContext.setDownloadDirectory('./downloads');
const pending = tab.waitForDownload({ timeout: 15_000 });
await tab.locator({ role: 'button', name: 'Export CSV' }).click();
const download = await pending;
console.log(download.filename, await download.path());
await download.saveAs('./reports/latest.csv');
```

> 说明：在标签页尚未附着或瞬态弹窗关闭后触发的下载，只要存活上下文仅配置了单一明确的下载目录，仍会自动恢复清洗后的文件名；但此类下载不会触发 `tab.downloads` 事件，也不会命中 `tab.waitForDownload()`。

## 错误体系与离线测试（`stealthcdp/testing`）

所有领域异常均继承自 `StealthCdpError`。使用 `isContextGone(error)` 与 `isFrameGone(error)` 区分正常的导航竞态与真实故障：

| 错误类型                                                                                                       | 典型含义                                                       |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `ProtocolError`、`DisconnectedError`、`SessionEndedError`、`CommandBlockedError`                               | CDP 传输/协议错误、连接或会话关闭、`beforeSend` 拦截           |
| `TimeoutError`、`UnsupportedError`、`EvaluationError`、`FetchCancelledError`                                   | 超时、目标不支持、页面脚本抛出异常或请求取消                   |
| `StaleElementError`、`ActionabilityError`、`InputActionError`、`InputBlockedError`                             | 节点脱离文档、控件不可见/被遮挡、部分输入失败或输入锁死        |
| `ActionBlockedError`、`HandoffActiveError`、`ProfileInUseError`、`ClearSiteDataError`、`ReleaseUncertainError` | 宿主策略拒绝、人工接管中、配置锁占用、清理失败或移交结果不确定 |

无需启动真实浏览器即可编写快速、确定性的单元测试——从 `stealthcdp/testing` 导入 `ScriptedChrome`、`NO_REPLY` 与 `createInputReport`：

```ts
import { ScriptedChrome, NO_REPLY, createInputReport } from 'stealthcdp/testing';
import { Browser } from 'stealthcdp';

await using fake = await ScriptedChrome.start({
  pages: [{ url: 'https://example.test/', title: 'Fake Page' }],
});
fake.handleNavigation();
fake.handle('Page.captureScreenshot', () => ({ data: Buffer.from('fake').toString('base64') }));

await using browser = await Browser.connect({ endpoint: fake.endpoint });
console.log(browser.tabs[0]?.url, typeof NO_REPLY, createInputReport().status);
```
