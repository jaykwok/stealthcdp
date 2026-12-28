# StealthCDP

Agent-native, low-trace Chrome, Chromium, and Edge automation over the Chrome DevTools Protocol (CDP) — with zero WebDriver, zero `Runtime.enable`, zero `DOM.getDocument`, a clean [`stealthcdp/raw`](docs/raw-sessions.md) subpath, an intent-split [Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28) server (`stealthcdp-mcp`), and a zero-token `stealthcdp` CLI.

[简体中文](README.zh-CN.md)

If you like StealthCDP, please give it a ⭐ on [GitHub](https://github.com/jaykwok/stealthcdp).

## Quick Start

### 1. Node.js API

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

### 2. MCP Server (Claude Code, Codex, Cursor, ...)

Add `stealthcdp-mcp` to your MCP client config (`2026-07-28`, `2025-11-25`, and `2025-06-18` negotiate automatically on one endpoint):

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

Or run a multi-lease authenticated Streamable HTTP server on `/mcp`:

```sh
export STEALTHCDP_MCP_TOKEN="$(openssl rand -hex 32)"
npx -y --package=stealthcdp stealthcdp-mcp --http --port 3100 --input-mode human --remote-handoff
```

### 3. Zero-Token CLI

Agents with shell access can skip MCP tool schemas completely and drive a persistent local daemon over the exact same execution kernel:

```sh
stealthcdp daemon start --input-mode human
stealthcdp open https://example.com --snapshot true
stealthcdp snap --mode diff
stealthcdp shot preview.jpg
stealthcdp tools
stealthcdp daemon stop
```

## Why StealthCDP

- **Quiet CDP by default.** Launches over `transport: 'pipe'` (no open TCP debugging port), disables `AutomationControlled`, and never sends `Runtime.enable`, `Runtime.addBinding`, `Console.enable`, `Debugger.enable`, or `DOM.getDocument` on default paths.
- **Full iframe & closed Shadow DOM support.** Same-process and out-of-process iframes (OOPIFs) route through dedicated CDP sessions. CSS (including `>>>` shadow piercing), XPath, text, and native ARIA `{ role, name }` queries pierce both open and closed Shadow DOM.
- **Trusted, realistic input.** Every action checks visibility, stability, and hit-testing before dispatching and never replays already-dispatched input. Optional seeded `human` mode generates reproducible Mulberry32 Fitts/minimum-jerk mouse paths, micro-tremor, HTML5/pointer drags, and grapheme-aware typing.
- **Unified Runtime Kernel + Typed Daemon Client + Compact MCP/CLI Shells.** Ships a 10-tool `agent` core plus opt-in extensions (`browser_fetch`, `browser_run_script`, etc.), a strict 6-tool `--read-only` `inspect` mode, a persistent multiplexed `stealthcdp/client` (`connectDaemon`, `ensureDaemon`, `daemonStatus`, `DaemonClient`, `ToolCallError`) that eliminates CLI cold start and Windows `cmd.exe` escaping, a 1:1 parameter-aligned direct-RPC CLI (`daemon ensure|status`, `open --ephemeral`, `fetch --save-as`, `run --concurrency parallel`, `act`, `call`), and bounded per-tab concurrency (`--max-concurrent-tabs`, default `4`) with a writer-preferring shared read lane for concurrent same-tab `fetch` and `run_script` calls.

```mermaid
flowchart TD
  app["Your code"] --> api["stealthcdp<br/>Browser · Context · Tab · Element · Locator"]
  agent["AI agent"] -->|"MCP"| mcp["stealthcdp-mcp<br/>stdio · HTTP /mcp · socket"]
  agent -->|"CLI or IPC"| cli["stealthcdp CLI · stealthcdp/client<br/>DaemonClient · direct local RPC"]
  mcp --> runtime["Unified runtime kernel<br/>sessions · scheduler · snapshots · ops"]
  cli --> runtime
  runtime --> api
  rawApp["Protocol code"] --> raw["stealthcdp/raw<br/>TargetSession · IsolatedWorld · InputScope"]
  api --> input["Input layer<br/>queue · checks · cleanup"]
  api --> conn["CDP connection<br/>sessions · deadlines · drain"]
  input --> conn
  raw --> conn
  conn -->|"Pipe or WebSocket"| chrome["Chrome · Chromium · Edge"]
  chrome --- pages["Pages, OOPIFs, Dedicated/Shared/Service Workers"]
```

## Common Tasks

### Forms, Shadow DOM & Iframes

```ts
import { Browser } from 'stealthcdp';

await using browser = await Browser.launch({ headless: true });
const tab = await browser.newTab('https://example.com');
await tab.locator({ role: 'textbox', name: 'Email' }).fill('alice@example.com');
await tab.locator('my-modal >>> button.confirm').click();
```

### Screenshots & Set-of-Marks

```sh
# Compact visual preview (default: jpeg q80, maxWidth 1280) vs full-resolution local archive
stealthcdp shot preview.jpg
stealthcdp shot report.png --preset original
stealthcdp shot full.jpg --full-page

# Capture a single element by CSS/ARIA locator (even inside an iframe or taller than viewport)
stealthcdp shot card.png --css "#pricing-card" --frame-name billing

# Save inside server downloadDir with zero base64 image transfer (auto returnImage=false)
stealthcdp shot --save-as archive.png --preset original

# Set-of-Marks (5x7 high-contrast badges with collision avoidance, PNG only)
stealthcdp shot marks.png --marks interactive --include-frames
```

## Package Entrypoints & MCP Toolsets

| Entrypoint / Binary  | Purpose                                                                                                                                                 | Guide                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `stealthcdp`         | High-level `Browser`, `BrowserContext`, `Tab`, `TabScope`, `Frame`, `Element`, `Locator`, `Network`, `Route`, `Download`, `encryptState`/`decryptState` | [Core API](docs/api.md)                                                              |
| `stealthcdp/raw`     | Unmanaged `attach: 'none'`, `TargetSession`, `IsolatedWorldPool`, `parseDOMSnapshot`, `hitTestPoint`, `InputScope`, `Composition`, `createCommandGuard` | [Raw CDP Sessions](docs/raw-sessions.md)                                             |
| `stealthcdp/testing` | Offline `ScriptedChrome` harness for deterministic unit tests without launching Chrome                                                                  | [Offline Testing](docs/api.md#error-hierarchy-and-offline-testing-stealthcdptesting) |
| `stealthcdp/client`  | Persistent multiplexed local daemon RPC client (`connectDaemon`, `ensureDaemon`, `daemonStatus`, `DaemonClient`, `ToolCallError`)                       | [Daemon Client & CLI](docs/mcp.md#persistent-daemon-client-stealthcdpclient)         |
| `stealthcdp-mcp`     | Dual-era MCP server (`stdio`, Streamable HTTP `/mcp`, local `socket`)                                                                                   | [MCP & CLI Guide](docs/mcp.md)                                                       |
| `stealthcdp` (CLI)   | Zero-token shell client + local daemon manager sharing the exact MCP kernel                                                                             | [MCP & CLI Guide](docs/mcp.md)                                                       |

Default **`agent` toolset** (`AGENT_MCP_TOOLS` + host-gated extensions in `BROWSER_MCP_TOOLS`):

- **Observation (`INSPECT_MCP_TOOLS`, also used standalone for `--read-only` / `toolset: 'inspect'`)**: `browser_tabs`, `browser_snapshot`, `browser_find`, `browser_read`, `browser_wait`, `browser_screenshot`.
- **Navigation & interaction**: `browser_navigate`, `browser_act`, `browser_dialog`, `browser_close_tab`.
- **Extensions (`--extensions`, or `--extensions none` for core-only)**: `downloads` (`browser_downloads`), `evaluate` (`browser_evaluate`), and `handoff` (`browser_handoff`) enable automatically when host prerequisites exist; `fetch` (`browser_fetch`), `run_script` (`browser_run_script`), `network` (`browser_network`, `browser_capture`, `browser_response_body`), `console` (`browser_console`), and `admin` (`browser_admin`) are opt-in.

## Requirements

- Node.js `>=26.15.0`.
- Chrome, Chromium, or Microsoft Edge on Windows, macOS, or Linux (auto-detected or configured via `CHROME_PATH` / `executablePath`).
- A display for headed mode, `headless: true` (`--headless`) on headless servers, or `XvfbSession` (`--virtual-display`) on Linux.

## Development

```sh
npm ci
npm run check            # tsc (src + test), browser-runtime VM check, architecture guard, bilingual docs check
npm test                 # offline unit tests powered by ScriptedChrome
npm run test:integration # real Chrome integration suite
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
| [MCP & CLI](docs/mcp.md) ([中文](docs/zh-CN/mcp.md))                             | Quick-start recipes, `browser_screenshot` & Set-of-Marks, controlled `open` recovery, zero-token CLI, security sandboxes         |
| [Benchmarks & Audits](docs/benchmarks.md) ([中文](docs/zh-CN/benchmarks.md))     | `bench:mcp`, `bench:audit`, `bench:worker-environment`, `bench:ax-subtree`, `test:soak`                                          |

Release history is recorded in [CHANGELOG.md](CHANGELOG.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
