# Protocol Hygiene, Environment Consistency, and Workers (`stealthcdp`)

[简体中文](./zh-CN/environment.md)

`stealthcdp` minimizes unnecessary DevTools side effects through clean protocol discipline and keeps document, HTTP Client Hints, and Worker environments internally consistent when emulation is explicitly configured.

## Protocol Discipline

On default automation paths, `stealthcdp` avoids enabling leaky or noisy CDP domains:

- **Zero `Runtime.enable` / `Runtime.addBinding` / `Console.enable` / `Debugger.enable`**: Main-world and isolated-world evaluations run via `DOM.describeNode` + `DOM.resolveNode` + `Runtime.callFunctionOn` + `Page.createIsolatedWorld` (MCP `browser_evaluate` with `world: 'main'` and `ref` binds `el` directly through `Runtime.callFunctionOn` with zero `globalThis` writes).
- **Zero `DOM.getDocument`**: CSS, `>>>` shadow-piercing, XPath, text, and ARIA role queries resolve nodes via `DOM.describeNode` and `Accessibility.queryAXTree`, avoiding Chrome's whole-document node tracking and mutation events.
- **Scoped `Target.setAutoAttach`**: Frame sessions exclude `browser`, `tab`, `page`, `shared_worker`, and `service_worker` targets while tracking OOPIFs and Dedicated Workers cleanly (Dedicated Workers remain included under `waitForDebuggerOnStart: true` so Chromium always emits `Target.attachedToTarget` for immediate resumption); browser-root Shared/Service Worker auto-attach remains lazy until `maskHeadless` or `setEnvironment` is configured.
- **Clean launch flags**: Launch adds `--disable-blink-features=AutomationControlled`. When `preset: 'agent'` is selected, `AGENT_ARGS` adds `--disable-background-timer-throttling`, `--disable-backgrounding-occluded-windows`, and `--disable-renderer-backgrounding` so background agent tabs do not stall `requestAnimationFrame` or timers.

## Per-Tab Environment Emulation and Worker Consistency

`tab.setEnvironment(env)` applies CDP emulation overrides (`Emulation.setDeviceMetricsOverride`, `Emulation.setUserAgentOverride`, `Emulation.setTimezoneOverride`, `Emulation.setLocaleOverride`, `Emulation.setGeolocationOverride`) across the main frame, child OOPIFs, and Worker targets:

- **HiDPI preservation**: When `viewport.deviceScaleFactor` is omitted, `stealthcdp` passes `0` to `Emulation.setDeviceMetricsOverride` so Chrome preserves the host display's native `window.devicePixelRatio` instead of forcing `1`.
- **Dedicated, Shared, and Service Worker alignment**: Enabling `maskHeadless: true` on `Browser.launch()` (which samples native Client Hints in a disposable ephemeral `BrowserContext` so persistent profiles never record `chrome://version` in history) or calling `tab.setEnvironment(...)` automatically enables browser-root and page-level Worker auto-attach (`waitingForDebugger: true`), matching both the default browser context and isolated `BrowserContext`s to apply `Emulation.setUserAgentOverride` (with structured `UserAgentMetadata` Client Hints) and `Emulation.setTimezoneOverride` before Worker script evaluation begins. In Chromium, `Emulation.setLocaleOverride` is shared renderer-process ICU state applied at the page root (calling it again on same-process Workers fails with `Another locale override is already in effect`), and aligning `SharedWorker` / `ServiceWorker` `navigator.userAgent` across runtime sessions requires launch-level `userAgent` (`--user-agent`) or `nativeEnvironment`. Manual `browser.attachSession(workerTargetId)` calls (`waitingForDebugger: false`) are never disturbed.

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true, maskHeadless: true });
const tab = await browser.newTab();
await tab.setEnvironment({
  viewport: { width: 1440, height: 900 }, // preserves native DPR when deviceScaleFactor is omitted
  timezone: 'America/New_York',
  locale: 'en-US',
  acceptLanguage: 'en-US,en;q=0.9',
});
await tab.goto('https://example.com');
```

## Proxy Alignment, Native Environment, and Xvfb

When routing traffic through an upstream HTTP/SOCKS proxy, `ProxyForwarder` handles authenticated upstream forwarding; resolve the proxy timezone beforehand into `nativeEnvironment`, and use `tab.alignEnvironment` to align timezone, locale, and geolocation with the egress IP using a caller-supplied `GeoIPResolver`:

```ts
import { Browser, XvfbSession } from 'stealthcdp';

// Optional virtual X11 display on Linux servers for headed rendering without physical monitors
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

## Environment Inspection and Diagnostics

Use `tab.inspectEnvironment`, `tab.diagnoseEnvironment`, and `tab.alignEnvironment` explicitly when auditing an environment (normal operations never run Worker or WebGL probes automatically):

```ts
const report = await tab.inspectEnvironment({ worker: true, webgl: true });
const diagnostics = await tab.diagnoseEnvironment({ worker: true, webgl: true });
console.log(report.document.timezone, report.differences, diagnostics.frames.length);
```

- `inspectEnvironment`: Captures `EnvironmentReport` (`NavigatorSnapshot`, `DocumentEnvironment` including screen/viewport metrics, factual `window` geometry, `visibilityState`, and `hasFocus`, optional Dedicated Worker snapshot, and optional WebGL renderer info).
- `diagnoseEnvironment`: Cross-checks main document vs Worker UA/languages/timezone, Client Hints brands, viewport/DPR invariants, and optional `fontSelectors` metrics (`EnvironmentDiagnostics`).
- `alignEnvironment`: Applies `Environment` overrides (and optional `GeoIPResolver` lookup) and returns `EnvironmentVerification` confirming all requested fields took effect.
