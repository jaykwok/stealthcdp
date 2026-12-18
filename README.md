# StealthCDP

Agent-native, low-trace Chrome, Chromium, and Edge automation over the Chrome DevTools Protocol (CDP), with zero WebDriver, zero `Runtime.enable`, zero `DOM.getDocument`, a clean [`stealthcdp/raw`](docs/raw-sessions.md) subpath, an intent-split [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28) server (`stealthcdp-mcp`), and a zero-token `stealthcdp` CLI.

[简体中文](README.zh-CN.md)

If you like StealthCDP, please give it a ⭐ on [GitHub](https://github.com/jaykwok/stealthcdp): it helps others find the project and keeps it going.

- **Quiet CDP.** Never sends `Runtime.enable`, `Runtime.addBinding`, `Console.enable`, `Debugger.enable`, or `DOM.getDocument` on default paths. Resolves main and isolated execution worlds via `DOM.describeNode` + `DOM.resolveNode`, scopes `Target.setAutoAttach` without leaking page-observable inspector agents, and leaves Chrome's sandbox and site isolation on.
- **Frames and Shadow DOM.** Same-process and out-of-process iframes (OOPIFs) route through dedicated CDP sessions. CSS (including the `>>>` shadow-piercing combinator), XPath, text, and native ARIA `{ role, name }` queries pierce open and closed Shadow DOM.
- **Trusted, realistic input.** Actions verify visibility, stability, and hit-testing without replaying already-dispatched input. Optional seeded `human` mode drives Mulberry32 reproducible Fitts/minimum-jerk trajectories, micro-tremor, HTML5 & pointer drags, and grapheme-segmented keyboard typing.
- **Agent-native MCP toolsets & zero-token CLI.** `stealthcdp` defaults to the intent-split **`agent` toolset** (10 core tools + host-gated extensions such as `browser_downloads`, `browser_evaluate`, `browser_run_script`, and `browser_admin`), auto-switches `--read-only` to the strict 6-tool **`inspect` toolset**, automatically negotiates both MCP `2026-07-28` and `2025-11-25` / `2025-06-18` on `stdio`, `/mcp`, and `socket`, and provides a unified three-tier local CLI (high-frequency shortcuts like `open|snap|find|click|fill|upload|run`, full `act --stdin`, and generic `tools|describe|call|resource`) plus `daemon` lifecycle controls over the exact same MCP execution kernel.

## Architecture

```mermaid
flowchart TD
  app["Your code"] --> api["stealthcdp<br/>Browser · Context · Tab · Element · Locator"]
  agent["AI agent"] -->|"MCP toolsets or CLI"| mcp["stealthcdp / stealthcdp-mcp"]
  mcp --> api
  rawApp["Protocol code"] --> raw["stealthcdp/raw<br/>TargetSession · IsolatedWorld · InputScope"]
  api --> input["Input layer<br/>queue · checks · cleanup"]
  api --> conn["CDP connection<br/>sessions · deadlines · drain"]
  input --> conn
  raw --> conn
  conn -->|"Pipe or WebSocket"| chrome["Chrome · Chromium · Edge"]
  chrome --- pages["Pages, OOPIFs, Dedicated/Shared/Service Workers"]
```

## Requirements

- Node.js `>=26.15.0`.
- Chrome, Chromium, or Microsoft Edge on Windows, macOS, or Linux (auto-detected or configured via `CHROME_PATH` / `executablePath`).
- A display for headed mode, `headless: true` (`--headless`) on headless servers, or `XvfbSession` (`--virtual-display`) on Linux.

## Quick Start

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

Key capabilities across package subpaths:

- **`stealthcdp`**: High-level `Browser`, `BrowserContext`, `Tab`, `TabScope`, `Frame`, `Element` (`click`, `fill`, `type`, `select`, `setChecked`, `dragTo`, `readControlValue`), `Locator`, `Network`, `Route`, `Download`, and AES-256-GCM state encryption (`encryptState` / `decryptState`). See [Core API Guide](docs/api.md).
- **`stealthcdp/raw`**: Unmanaged `attach: 'none'` sessions, `TargetSession`, `IsolatedWorldPool` (with `withClosedShadowRoots()`), `parseDOMSnapshot`, `hitTestPoint`, `inspectScrollContext`, `getNodeEventListeners`, `InputScope`, `Composition`, and `createCommandGuard`. See [Raw CDP Sessions](docs/raw-sessions.md).
- **`stealthcdp/testing`**: Offline `ScriptedChrome` harness for deterministic unit tests without launching Chrome. See [Core API Guide](docs/api.md#error-hierarchy-and-offline-testing-stealthcdptesting).

## MCP Server & Zero-Token CLI

Configure `stealthcdp` for any MCP client (`2026-07-28`, `2025-11-25`, or `2025-06-18` are negotiated automatically):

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

Or run as a multi-lease authenticated HTTP server:

```sh
# Foreground Streamable HTTP service (serves both modern and legacy MCP clients on /mcp)
export STEALTHCDP_MCP_TOKEN="$(openssl rand -hex 32)"
stealthcdp --http --port 3100 --input-mode human --remote-handoff
```

Or drive a background zero-token local CLI daemon:

```sh
# Runnable local CLI workflow backed by an authenticated local socket daemon
stealthcdp daemon start --input-mode human
stealthcdp open https://example.com --snap
stealthcdp snap --diff
stealthcdp shot example.png
stealthcdp tools
stealthcdp daemon stop

# Illustrative multi-step `act` on a page with a search form (replace locators for your target page)
# stealthcdp act '{"steps":[{"action":"fill","target":{"css":"#q"},"text":"hello"},{"action":"click","target":{"role":"button","name":"Search"}}],"snapshot":{"mode":"diff"}}'
```

The default **`agent` toolset** (`AGENT_MCP_TOOLS`, 10 core tools) plus host-gated extensions:

1. **Observation (`INSPECT_MCP_TOOLS`, also used standalone for `--read-only` / `toolset: 'inspect'`)**: `browser_tabs` (compact by default with `filter` and opt-in `verbose: true` including `readyState`), `browser_snapshot` (defaults to `mode: 'interactive'`, supports strict `frameId` or logical `frame: { name?, url? }`, `since: 'sN'` explicit baselines inheriting omitted filters, `excludeDisabled`, `excludeReadonly`, inline `Iframe` size/URL/name/loading summaries, ARIA modal body text retention, folded `about:blank` frame summaries, and scroll-churn-free `diff` inheriting the latest compatible interactive scope), `browser_find` (structured `target: { role | css | text | xpath }` with optional `frameId`/`frame`), `browser_read` (batch-reads live values/checked/selected state for 1–20 refs with password masking), `browser_wait` (single-document pinned structured `condition` defaulting to `state: 'visible'` with optional `condition.frameId`/`condition.frame`, or `ms`), and `browser_screenshot` (`marks: 'interactive' | 'all'`).
2. **Navigation & interaction**: `browser_navigate` (`open` with optional `background: true`, `goto` with `reloadIfSameDocument`, `back`, `forward`, `reload`, optional `expect`, and unified `snapshot: true | { mode?, root?, excludeDisabled?, excludeReadonly?, limit?, frameId?, frame? }` with automatic child-frame follow from `expect`), `browser_act` (1–20 sequential, fail-fast, non-rolling-back `steps` with dynamic `target` + logical `frame` on `click`/`fill`/`select`/`check`, dispatch-boundary `newDocument` cross-document reload gating, step-level `value`/`matchStepIndex` + `stableMs` verification with wrapper edited-child identity, host-gated node-redacted `textFile`, passive `windowOpens` observation, unified `snapshot`, and declarative `expect` for `anyOf`, `modal`, `modalGone`, `download`, `newTab`, `ref`+`value`/`matchStepIndex`+`stableMs`, or wait conditions), `browser_dialog` (interrupt-queue JS dialog handling with unified `snapshot`), and `browser_close_tab` (explicit `tabId`, rejects `"active"`).
3. **Host-gated extensions (`--extensions`, or `--extensions none` for core-only)**: `downloads` (`browser_downloads` with `wait_start`/`in_progress` timeout diagnostics), `evaluate` (`browser_evaluate`, supporting inline JS or sandboxed `--script-dir` `scriptFile` with `preflight`/`exec`/`save` failure phases and `saveAs` `minBytes`/`expectedBytes` bounds up to 12 MiB inline or 100 MiB chunked binary `Blob`/`ArrayBuffer` streaming), and `handoff` (`browser_handoff`) are enabled by default when their host prerequisites exist; `run_script` (`browser_run_script`), `network` (`browser_network` / `browser_capture` / `browser_response_body`), `console` (`browser_console`), and discriminated-union `admin` (`browser_admin`) are opt-in.

See [MCP & CLI Guide](docs/mcp.md) for the complete tool reference (`BROWSER_MCP_TOOLS`), `expect` verification, and security sandboxes.

## Protocol Hygiene & Environment Consistency

- Default launches use `transport: 'pipe'` (no open TCP debugging port), disable `AutomationControlled`, and keep `Runtime`, `Console`, `Debugger`, and whole-document `DOM` domains off.
- `Tab.setEnvironment()` preserves native HiDPI `devicePixelRatio` when `deviceScaleFactor` is omitted (`0`) and—together with `maskHeadless: true` (probing native UA-CH in a disposable ephemeral `BrowserContext`)—applies UA, UA-CH, and timezone overrides to pages, OOPIFs, and paused Workers (`Emulation.setLocaleOverride` applies at the page root as shared renderer ICU state; aligning `SharedWorker`/`ServiceWorker` `navigator.userAgent` requires launch-level `userAgent` or `nativeEnvironment`).
- See [Environment & Protocol Hygiene](docs/environment.md) and [Trusted Input & Pacing](docs/input.md).

## Development

```sh
npm ci
npm run check            # tsc (src + test), browser-runtime VM isolation check, and bilingual docs check
npm test                 # offline unit tests powered by ScriptedChrome
npm run test:integration # real Chrome integration suite (run in CI or non-locked workstations)
npm run test:dist        # package build + smoke & HTTP/raw-session verification
npm run format:check
```

## Documentation

All guides are maintained in English and [Simplified Chinese](README.zh-CN.md) with automated parity checks:

| Guide                                                                            | Topics                                                                                                                           |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| [Core API](docs/api.md) ([中文](docs/zh-CN/api.md))                              | `Browser`, `BrowserContext`, `Tab`, `TabScope`, `Frame`, `>>>` & ARIA queries, `Element`, `Locator`, `Network`, `ScriptedChrome` |
| [Trusted Input](docs/input.md) ([中文](docs/zh-CN/input.md))                     | `InputPolicy`, Mulberry32 `human` trajectories, `Mouse`, `Keyboard`, IME `Composition`, `PresentationLease`                      |
| [Environment & Workers](docs/environment.md) ([中文](docs/zh-CN/environment.md)) | Protocol hygiene, HiDPI viewport, Dedicated/Shared/Service Worker alignment, `ProxyForwarder`, `XvfbSession`, diagnostics        |
| [Raw CDP Sessions](docs/raw-sessions.md) ([中文](docs/zh-CN/raw-sessions.md))    | `stealthcdp/raw`, `attach: 'none'`, `TargetSession`, `IsolatedWorldPool`, closed Shadow DOM, `DOMSnapshot`, `hitTestPoint`       |
| [MCP & CLI](docs/mcp.md) ([中文](docs/zh-CN/mcp.md))                             | Intent-split `agent`/`inspect` MCP toolsets, `expect`, `--script-dir`/`saveAs`, zero-token CLI, security guards                  |
| [Benchmarks & Audits](docs/benchmarks.md) ([中文](docs/zh-CN/benchmarks.md))     | `bench:mcp`, `bench:audit`, `bench:worker-environment`, `bench:ax-subtree`, `test:soak`                                          |

Release history is recorded in [CHANGELOG.md](CHANGELOG.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
