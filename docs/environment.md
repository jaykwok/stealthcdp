# Protocol Hygiene, Environment Consistency & Workers (`stealthcdp`)

[简体中文](./zh-CN/environment.md)

`stealthcdp` keeps default CDP traffic quiet and ensures document, HTTP Client Hints, and Worker environments stay consistent whenever emulation is enabled.

## Quick Recipe Matrix

| Goal                                      | Recommended Configuration                                                                           |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Headless Chrome without Headless UA leaks | `Browser.launch({ headless: true, maskHeadless: true })`                                            |
| Custom viewport preserving native HiDPI   | `tab.setEnvironment({ viewport: { width: 1440, height: 900 } })` (omit `deviceScaleFactor`)         |
| Match upstream proxy timezone & locale    | `ProxyForwarder` + launch `nativeEnvironment` + `tab.alignEnvironment(..., geoip)`                  |
| Headed browser on a headless Linux server | `XvfbSession.start()` + `Browser.launch({ headless: false, env: { ...process.env, ...xvfb.env } })` |
| Prevent background-tab timer throttling   | `Browser.launch({ preset: 'agent' })` (applies `AGENT_ARGS`)                                        |
| Audit document vs Worker vs WebGL state   | `tab.inspectEnvironment()` / `tab.diagnoseEnvironment()`                                            |

## Headless Masking & Per-Tab Emulation

`maskHeadless: true` probes native Client Hints inside a disposable ephemeral `BrowserContext` (never polluting persistent profile history with `chrome://version`). `tab.setEnvironment(env)` applies `Emulation.setDeviceMetricsOverride`, `Emulation.setUserAgentOverride`, `Emulation.setTimezoneOverride`, `Emulation.setLocaleOverride`, and `Emulation.setGeolocationOverride` across the main frame, OOPIFs, and paused Workers:

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true, maskHeadless: true });
const tab = await browser.newTab();
await tab.setEnvironment({
  viewport: { width: 1440, height: 900 }, // sends 0 so Chrome preserves native devicePixelRatio
  timezone: 'America/New_York',
  locale: 'en-US',
  acceptLanguage: 'en-US,en;q=0.9',
});
await tab.goto('https://example.com');
```

## Proxy, Native Environment & Linux Xvfb

For authenticated upstream HTTP/SOCKS proxies, `ProxyForwarder` handles local forwarding. Combine launch-level `nativeEnvironment` (needed for process-wide ICU/SharedWorker/ServiceWorker consistency) with `XvfbSession` on Linux when headed rendering is required without a physical display:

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

## Aligning & Verifying with GeoIP

Pass a caller-supplied `GeoIPResolver` to `tab.alignEnvironment()` to align timezone, locale, and geolocation against egress IP metadata and verify every requested field (`EnvironmentVerification`):

```ts
const aligned = await tab.alignEnvironment({
  environment: { timezone: 'America/New_York', locale: 'en-US' },
  inspect: { worker: true },
});
console.log(aligned.verification.every((item) => item.status === 'match'));
```

## Auditing an Environment (`inspectEnvironment` & `diagnoseEnvironment`)

Normal automation never runs Worker or WebGL probes automatically. Call these explicitly when auditing consistency:

```ts
const report = await tab.inspectEnvironment({ worker: true, webgl: true });
const diagnostics = await tab.diagnoseEnvironment({ worker: true, webgl: true });
console.log(report.document.timezone, report.differences, diagnostics.frames.length);
```

- `inspectEnvironment`: returns `EnvironmentReport` (`NavigatorSnapshot`, `DocumentEnvironment` including screen/viewport/focus metrics, optional Dedicated Worker snapshot, and WebGL renderer info).
- `diagnoseEnvironment`: cross-checks main document vs Worker UA/languages/timezone, Client Hints brands, viewport/DPR invariants, and optional `fontSelectors` (`EnvironmentDiagnostics`).

## Protocol Discipline & Worker Scope

| Mechanism                          | Default Path Behavior                                                                                                                                                                                                                                       |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Runtime` / `Console` / `Debugger` | Never enabled (`DOM.describeNode` + `DOM.resolveNode` + `Runtime.callFunctionOn` + `Page.createIsolatedWorld`; MCP `world: 'main'` + `ref` binds `el` without touching `globalThis`)                                                                        |
| `DOM.getDocument`                  | Never called; CSS, `>>>`, XPath, text, and ARIA queries avoid whole-document DOM mutation push overhead                                                                                                                                                     |
| `Target.setAutoAttach`             | Tracks OOPIFs & Dedicated Workers (`waitForDebuggerOnStart: true`); browser-root Shared/Service Worker auto-attach stays lazy until `maskHeadless` or `setEnvironment` runs (never disturbing manual `browser.attachSession()`)                             |
| Locale & Shared/Service Workers    | `Emulation.setLocaleOverride` applies once at the page root as shared renderer ICU state; aligning `SharedWorker` / `ServiceWorker` `navigator.userAgent` across runtime sessions requires launch-level `userAgent` (`--user-agent`) or `nativeEnvironment` |
| Launch flags                       | Adds `--disable-blink-features=AutomationControlled`; `preset: 'agent'` adds `AGENT_ARGS` to prevent background timer/rAF throttling                                                                                                                        |
