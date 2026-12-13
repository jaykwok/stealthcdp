# Core API Guide (`stealthcdp`)

[简体中文](./zh-CN/api.md)

`stealthcdp` provides high-level Chrome/Chromium automation over CDP without calling `Runtime.enable` or `DOM.getDocument` on normal paths. Low-level raw-session primitives (`attach: 'none'`, `TargetSession`, `IsolatedWorld`, `InputScope`, `parseDOMSnapshot`) live in the dedicated [`stealthcdp/raw`](./raw-sessions.md) entry point.

## Entry Points

| Subpath                 | Purpose                                                                                                                                                                                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stealthcdp`            | High-level `Browser`, `BrowserContext`, `Tab`, `Frame`, `Element`, `Locator`, `Network`, `Route`, `Download`, storage encryption, and errors                                                                                                                                      |
| `stealthcdp/raw`        | Raw CDP `Connection`, `Session`, `TargetSession`, `ObjectGroupScope`, `IsolatedWorld`, `IsolatedWorldPool`, `InputScope`, `Composition`, `PresentationLease`, `parseDOMSnapshot`, `hitTestPoint`, `getNodeEventListeners`, `waitForFrame`, `setWindowState`, `createCommandGuard` |
| `stealthcdp/testing`    | Deterministic offline `ScriptedChrome` harness for unit testing without launching a real browser                                                                                                                                                                                  |
| `stealthcdp/mcp`        | `createBrowserMcpServer`, `BrowserSessionManager`, `BrowserMcpSession`, `serveBrowserMcpStdio`                                                                                                                                                                                    |
| `stealthcdp/mcp/http`   | `startBrowserMcpHttpServer` (authenticated multi-lease Streamable HTTP + remote handoff service)                                                                                                                                                                                  |
| `stealthcdp/mcp/socket` | `startBrowserMcpSocketServer` and `BrowserMcpSocketClientTransport` (local UNIX socket / Windows named pipe)                                                                                                                                                                      |

## Browser Lifecycle

Use `Browser.launch(options)` to start an owned Chrome/Edge process or `Browser.connect(options)` to attach to an existing DevTools endpoint. Both support `await using` (`Symbol.asyncDispose`).

```ts
import { Browser, findExecutable } from 'stealthcdp';

const executablePath = await findExecutable({ prefer: ['chrome', 'chromium', 'edge'] });
await using browser = await Browser.launch({
  executablePath,
  headless: false,
  transport: 'pipe', // 'pipe' | 'websocket'
  preset: 'agent', // applies AGENT_ARGS background-rendering flags
});

const tab = await browser.newTab('https://example.com');
console.log(await tab.evaluate<string>('document.title'), browser.version.product);
```

Key `Browser` capabilities:

- **`Browser.launch(options)`**: Launches Chrome with an ephemeral temporary profile (deleted on `close()`) or a persistent `userDataDir` protected by `acquireProfileLock` (`.stealthcdp.lock`, with automatic dead-PID recovery on the same host). Use `updateProfileSettings` (serially, while no browser is using the profile) to configure Chrome preferences before launch and `getStartupDiagnostics` to inspect startup failures (`StartupDiagnostics`, `ReleaseUncertainError`).
- **`Browser.connect({ endpoint, attach })`**: Connects to `http://127.0.0.1:9222` or `ws://...`. Disposing or calling `close()` / `disconnect()` on an external browser detaches without killing the Chrome process. `attach` accepts `'all'` (default), `'created'`, or `'none'` (for [`stealthcdp/raw`](./raw-sessions.md)).
- **`browser.release()`**: Releases ownership of a launched persistent browser so it remains open after Node.js exits.

## Contexts, Tab Scopes, and Storage State

`BrowserContext` isolates cookies, cache, storage (with `storageState({ path })` written atomically at mode `0o600`), proxy settings, and download directories. `TabScope` bounds the tabs opened by a single agent task and closes them cleanly on disposal.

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

## Tabs, Frames, Navigation, and Evaluation

Each `Tab` manages its frame tree (`tab.mainFrame`, `tab.frames`), including cross-origin and nested A->B->A OOPIFs via scoped `Target.setAutoAttach`.

```ts
const tab = await browser.newTab();
await tab.goto('https://example.com', { waitUntil: 'networkidle', timeout: 15_000 });
await tab.reload({ waitUntil: 'load' });
await tab.go(-1);

// Isolated world evaluation (invisible to page globals) vs main world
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

Use `isContextGone(error)` and `isFrameGone(error)` to classify expected navigation races, and `JSHandle` (`evaluateHandle`) for live remote object references. `tab.fetch(url, options)` executes credentialed `fetch()` calls inside the tab's origin context.

## DOM Queries, Shadow Piercing, Elements, and Locators

Queries pierce open and closed Shadow DOM without calling `DOM.getDocument` (keeping Chrome's renderer free of document-wide DOM mutation push overhead). Supported `Selector` shapes:

- Plain string: auto-detects CSS vs XPath (`/...`, `(//...`)
- `{ css: 'my-app >>> custom-card >>> button.primary' }`: `>>>` explicitly pierces open/closed shadow roots at each boundary
- `{ xpath: '//button[@type="submit"]' }`
- `{ text: 'Sign in', exact: true }`
- `{ role: 'button', name: 'Continue', exact: false }`: queries Chrome's native Accessibility tree (`Accessibility.queryAXTree`)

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
await source.dragTo(target, { mode: 'auto' }); // auto-detects HTML5 draggable vs pointer drag
```

`Element` methods include `click`, `hover`, `dragTo`, `fill`, `type`, `select`, `setChecked`, `readControlValue`, `upload`, `focus`, `scrollIntoView`, `clickablePoint`, `text`, `html`, `attribute`, `isVisible`, `isEnabled`, `isChecked`, `describe`, `query`, `queryAll`, `screenshot`, `evaluate`, and `withObject`. `Locator` re-resolves fresh elements on every action (`first()`, `nth(i)`, `all()`, `count()`, `waitFor({ state })`).

## Network Interception and Downloads

`tab.network` enables request observation and interception (`Fetch.enable` is activated lazily only when routes or auth handlers are installed; `tab.network.disable()` releases an explicit `enable()` call and sends `Network.disable` once no listeners, internal captures, extra headers, cache-disable, or offline overrides remain). `context.setDownloadDirectory(dir)` configures silent downloads (via CDP `allowAndName`) and materializes completed files under sanitized original filenames inside `dir` (appending ` (1)`, ` (2)`, ... on collision), exposed through `Download` (`filename`, `path()`, `saveAs()`).

If a download starts before a tab attaches or after a popup closes, StealthCDP can still restore the suggested filename using the target's configured directory. With no target information, it only does so when the live contexts have a single distinct configured directory. These downloads do not emit a `tab.downloads` event or satisfy `tab.waitForDownload()`.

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

// Later:
await remove();
```

## Error Hierarchy and Offline Testing (`stealthcdp/testing`)

All domain errors extend `StealthCdpError`:

- `ProtocolError`, `DisconnectedError`, `SessionEndedError`, `CommandBlockedError`, `TimeoutError`, `UnsupportedError`
- `EvaluationError`, `FetchCancelledError`, `StaleElementError`
- `ActionabilityError`, `InputActionError`, `InputBlockedError`, `ActionBlockedError`
- `ClearSiteDataError`, `ProfileInUseError`, `HandoffActiveError`, `ReleaseUncertainError`

For fast, deterministic unit tests without launching Chrome, import `ScriptedChrome`, `NO_REPLY`, and `createInputReport` from `stealthcdp/testing`:

```ts
import { ScriptedChrome } from 'stealthcdp/testing';
import { Browser } from 'stealthcdp';

await using fake = await ScriptedChrome.start({
  pages: [{ url: 'https://example.test/', title: 'Fake Page' }],
});
await using browser = await Browser.connect({ endpoint: fake.endpoint });
console.log(browser.tabs[0]?.url);
```
