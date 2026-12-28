# Core API Guide (`stealthcdp`)

[简体中文](./zh-CN/api.md)

Use `stealthcdp` to automate Chrome, Chromium, and Edge from Node.js over CDP without sending `Runtime.enable` or `DOM.getDocument` on normal paths. Every high-level handle supports `await using` (`Symbol.asyncDispose`) for leak-free teardown.

## Entry Points

| Subpath                 | When to Use It                                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stealthcdp`            | Day-to-day automation: `Browser`, `BrowserContext`, `Tab`, `TabScope`, `Frame`, `Element`, `Locator`, `Network`, `Route`, `Download`, state crypto |
| `stealthcdp/raw`        | Protocol-level control (`attach: 'none'`): `Connection`, `Session`, `TargetSession`, `IsolatedWorldPool`, `InputScope`, `parseDOMSnapshot`, guards |
| `stealthcdp/testing`    | Deterministic offline unit tests with `ScriptedChrome`, `NO_REPLY`, and `createInputReport` (zero browser launch)                                  |
| `stealthcdp/client`     | Persistent multiplexed local daemon RPC client: `connectDaemon`, `ensureDaemon`, `daemonStatus`, `DaemonClient`, `ToolCallError`                   |
| `stealthcdp/mcp`        | Embedded MCP server: `createBrowserMcpServer`, `BrowserSessionManager`, `BrowserMcpSession`, `serveBrowserMcpStdio`                                |
| `stealthcdp/mcp/http`   | Multi-lease Streamable HTTP MCP server (`startBrowserMcpHttpServer`)                                                                               |
| `stealthcdp/mcp/socket` | Local UNIX socket / Windows named pipe MCP transport (`startBrowserMcpSocketServer`, `BrowserMcpSocketClientTransport`)                            |

## Launch, Connect & Profiles

### Launch an Owned Browser

`Browser.launch()` starts Chrome over `transport: 'pipe'` by default (no open TCP debugging port) with an ephemeral profile that is deleted on `close()`:

```ts
import { Browser, findExecutable } from 'stealthcdp';

const executablePath = await findExecutable({ prefer: ['chrome', 'chromium', 'edge'] });
await using browser = await Browser.launch({
  executablePath,
  headless: true,
  transport: 'pipe', // 'pipe' | 'websocket'
  preset: 'agent', // applies AGENT_ARGS background-rendering flags
});

const tab = await browser.newTab('https://example.com');
console.log(await tab.evaluate<string>('document.title'), browser.version.product);
```

### Connect to an Existing Chrome or Reuse a Persistent Profile

- **Persistent profile (`userDataDir`)**: Protected by `acquireProfileLock` (`.stealthcdp.lock`, auto-reclaiming dead same-host PIDs). Call `updateProfileSettings` serially before launch to tweak Chrome `Preferences`, and call `browser.release()` if you want the launched browser to stay open after Node.js exits.
- **External Chrome (`Browser.connect`)**: Attach to `http://127.0.0.1:9222` or `ws://...`. Closing or disposing detaches cleanly without killing the external Chrome process. `attach` accepts `'all'` (default), `'created'`, or `'none'` (for [`stealthcdp/raw`](./raw-sessions.md)).
- **Startup diagnostics**: Inspect launch failures via `getStartupDiagnostics` (`StartupDiagnostics`, `ReleaseUncertainError`).

```ts
import { Browser, updateProfileSettings, getStartupDiagnostics } from 'stealthcdp';

// Pre-configure Chrome Preferences on a persistent profile before launching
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

// Or attach to an already-running Chrome without taking process ownership
await using attached = await Browser.connect({
  endpoint: 'http://127.0.0.1:9222',
  attach: 'created',
});
console.log(attached.tabs.length);
```

## Contexts, Tab Scopes & Encrypted Storage State

- **`BrowserContext`**: Isolates cookies, storage, cache, proxy settings, `inputPolicy`, and downloads. `storageState({ path })` writes atomically at mode `0o600`.
- **`TabScope`**: Bounds tabs (and popups) opened during a single task and closes them cleanly on `await using` exit.
- **State encryption**: Seal storage snapshots at rest with AES-256-GCM (`encryptState`, `decryptState`, `isEncryptedState`) using a 32-byte key.

```ts
import { Browser, encryptState, decryptState, isEncryptedState } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true });
await using context = await browser.newContext({
  proxy: 'http://user:pass@127.0.0.1:8080',
  inputPolicy: { mode: 'human', seed: 7 },
});

await using scope = context.tabScope();
const tab = await scope.newTab('https://example.com');

// Capture, encrypt, and restore cookies + IndexedDB + sessionStorage
const state = await context.storageState({ include: ['indexedDB', 'sessionStorage'] });
const key = Buffer.alloc(32, 1);
const sealed = await encryptState(state, key);
if (isEncryptedState(sealed)) {
  const opened = await decryptState(sealed, key);
  await context.restoreStorage(opened, { sessionStorageTab: tab });
}

await context.clearSiteData({ allKnown: true, openTabs: 'blank' });
```

## Navigation, Frames, Evaluation & Screenshots

### Navigate, Evaluate & Capture

- `tab.goto(url, { waitUntil, timeout })` supports `'commit'`, `'domcontentloaded'`, `'load'`, and `'networkidle'`.
- `tab.evaluate` defaults to the isolated world (invisible to page scripts); pass `{ world: 'main' }` when page globals are needed, or use `evaluateHandle` (`JSHandle`) for live remote references.
- `tab.fetch(url, options)` performs credentialed `fetch()` inside the tab's origin.
- `tab.screenshot()` supports `format` (`'png' | 'jpeg' | 'webp'`), `quality`, `fullPage`, `clip` (mutually exclusive with `fullPage`), `scale`, `maxWidth` (positive finite physical pixels; mutually exclusive with `scale`), `captureBeyondViewport`, and `path`; `tab.pdf()` exports PDFs.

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

// Full-page JPEG screenshot + PDF export
await tab.screenshot({ path: 'page.jpg', format: 'jpeg', quality: 80, fullPage: true });
await tab.pdf({ path: 'page.pdf', printBackground: true });
```

### Work with Child Iframes & OOPIFs

Same-process and cross-origin out-of-process iframes (OOPIFs) automatically attach via scoped `Target.setAutoAttach`. Query any `Frame` from `tab.frames` with the exact same API as `tab.mainFrame`:

```ts
const checkout = tab.frames.find((f) => f.name === 'checkout' || f.url.includes('/checkout'));
if (checkout) {
  const pay = await checkout.waitForSelector({ role: 'button', name: 'Pay now' });
  await pay.screenshot({ path: 'pay-button.png', maxWidth: 800 });
  await pay.click();
}
```

## Queries, Shadow DOM, Elements & Locators

All selectors pierce **both open and closed Shadow DOM** without calling `DOM.getDocument`:

| Selector Form                                        | Behavior                                                               |
| ---------------------------------------------------- | ---------------------------------------------------------------------- |
| `'#email'`                                           | Plain string CSS selector (also supports `>>>` shadow piercing)        |
| `{ css: 'my-app >>> custom-card >>> button' }`       | `>>>` explicitly pierces open/closed shadow roots across each boundary |
| `{ xpath: '//button[@type="submit"]' }`              | XPath expression (pass via `{ xpath }`, not as a plain string)         |
| `{ text: 'Sign in', exact: true }`                   | Visible text match (substring by default, or exact)                    |
| `{ role: 'button', name: 'Continue', exact: false }` | Native Chrome Accessibility query (`Accessibility.getFullAXTree`)      |

Prefer `tab.locator(...)` (`Locator`) for dynamic pages: it re-resolves fresh elements on every action and supports chaining (`locator()`, `filter({ visible, enabled, hasText, has })`, `first()`, `nth(i)`, `all()`, `count()`, `waitFor({ state })`).

```ts
// Role query + visibility/enabled wait
const submit = await tab.waitForSelector(
  { role: 'button', name: 'Submit' },
  { visible: true, enabled: true },
);
await submit.click();

// Closed Shadow DOM piercing + chunked fill + readback
const email = tab.locator('form >>> input[name="email"]').filter({ visible: true });
await email.fill('agent@example.com', { cadence: 'chunked' });

// Checkbox, <select>, file upload, and HTML5/pointer drag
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

Common `Element` methods:

| Category    | Methods                                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| Actions     | `click`, `hover`, `dragTo`, `fill`, `type`, `select`, `setChecked`, `upload`, `focus`, `scrollIntoView`                |
| Reading     | `text`, `html`, `attribute`, `readControlValue`, `isVisible`, `isEnabled`, `isChecked`, `describe`, `clickablePoint`   |
| Sub-queries | `query`, `queryAll`, `screenshot` (with `captureBeyondViewport: true` & optional `maxWidth`), `evaluate`, `withObject` |

## Network Interception & Downloads

`tab.network` activates `Fetch.enable` lazily only when routes or auth handlers are installed. Call `remove()` to uninstall a route and `tab.network.disable()` to release an explicit `enable()` call.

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

Configure silent downloads per `BrowserContext` via `context.setDownloadDirectory(dir)` (deduplicating colliding filenames as ` (1)`, ` (2)`, ...), then await `tab.waitForDownload()` (`Download`: `filename`, `path()`, `saveAs()`):

```ts
await browser.defaultContext.setDownloadDirectory('./downloads');
const pending = tab.waitForDownload({ timeout: 15_000 });
await tab.locator({ role: 'button', name: 'Export CSV' }).click();
const download = await pending;
console.log(download.filename, await download.path());
await download.saveAs('./reports/latest.csv');
```

> Note: Downloads triggered before a tab attaches or after a popup closes still materialize under sanitized filenames when a single unambiguous download directory exists across live contexts, but do not fire `tab.downloads` or satisfy `tab.waitForDownload()`.

## Error Hierarchy and Offline Testing (`stealthcdp/testing`)

All domain errors extend `StealthCdpError`. Use `isContextGone(error)` and `isFrameGone(error)` to distinguish normal navigation races from real bugs:

| Error Class                                                                                                    | Meaning                                                                                       |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `ProtocolError`, `DisconnectedError`, `SessionEndedError`, `CommandBlockedError`                               | CDP transport, protocol failure, closed session, or `beforeSend` guard rejection              |
| `TimeoutError`, `UnsupportedError`, `EvaluationError`, `FetchCancelledError`                                   | Deadline expiry, unsupported target capability, JS exception, or aborted fetch                |
| `StaleElementError`, `ActionabilityError`, `InputActionError`, `InputBlockedError`                             | Detached DOM node, hidden/obscured control, partial input failure, or blocked input           |
| `ActionBlockedError`, `HandoffActiveError`, `ProfileInUseError`, `ClearSiteDataError`, `ReleaseUncertainError` | Host policy denial, active human handoff, locked profile, clear failure, or uncertain release |

For fast, deterministic unit tests without launching Chrome, use `ScriptedChrome`, `NO_REPLY`, and `createInputReport` from `stealthcdp/testing`:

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
